// ============================================================
// AURA — WhatsApp: token que expira e "precisa reconectar" (28/11/2026)
//
// Caso real: a Kondei conectou em 25/08 e o token morreu em 14/09
// ("Session has expired"). Nada avisou: a marca wa_token_invalid_at só
// era posta quando um envio esbarrava no erro 190.
//
// Prova:
//  (1) debug_token: expires_at 0 = não expira; > 0 = data.
//  (2) a conexão grava a validade e avisa quando o token expira; sem
//      debug_token (ou com erro) a conexão segue igual.
//  (3) o job marca token inválido/expirado e não marca por erro que não é
//      do token; sem debug_token, testa por leitura da WABA (190 marca).
//  (4) a marca é nova → UM aviso no sino (dedupe do dia); já marcada → nada.
//  (5) marcada: enqueue não reserva saldo (skipped PRECISA_RECONECTAR),
//      simulate recusa, as automáticas não enfileiram nada.
//  (6) /whatsapp/status devolve precisa_reconectar.
//  Nada disso imprime token.
// ============================================================
'use strict';

process.env.DOJO_BAAS_ENC_KEY = process.env.DOJO_BAAS_ENC_KEY || 'a'.repeat(64);
process.env.WA_APP_ID = '1496711532094674';
process.env.WA_ES_CONFIG_ID = 'CFG-ES-TESTE';

jest.mock('../src/config/database');
// E1a: a loja destes testes tem o envio pago liberado e a conexao livre (as recusas tem teste proprio em waHubFundacao.banco.test.js).
jest.mock('../src/services/waSaldo', () => ({
  ...jest.requireActual('../src/services/waSaldo'),
  pagoLiberado: async () => true,
  bloqueioDeEnvioPago: async () => null,
  foraDaRegraDoNumero: async () => true,
}));
jest.mock('../src/services/whatsapp', () => {
  const real = jest.requireActual('../src/services/whatsapp');
  return {
    lerDebugToken: real.lerDebugToken, graphError: real.graphError,
    debugToken: jest.fn(), graphGet: jest.fn(),
    exchangeCodeForToken: jest.fn(), getPhoneInfo: jest.fn(), listPhoneNumbers: jest.fn(),
    subscribeApp: jest.fn(), unsubscribeApp: jest.fn(), registerPhone: jest.fn(),
    getPhoneOnboarding: jest.fn(), shareCreditLine: jest.fn(), createTemplate: jest.fn(),
    listTemplates: jest.fn(), sendTemplate: jest.fn(), sendText: jest.fn(),
  };
});
jest.mock('../src/services/lojaEvents', () => ({ emitLojaEvent: jest.fn().mockResolvedValue({ id: 'n1' }) }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const db = require('../src/config/database');
const wa = require('../src/services/whatsapp');
const lojaEvents = require('../src/services/lojaEvents');
const waOutbox = require('../src/services/waOutbox');
const saude = require('../src/services/waTokenSaude');
const job = require('../src/jobs/waTokenSaudeJob');

const COMPANY = 'company-uuid-wa-token-saude';
const TOKEN = 'EAAtokenSecretoQueNuncaPodeIrParaOLog123456';
const jwtAdmin = jwt.sign({ id: 'user-admin', role: 'admin', plan: 'essencial' }, 'aura-test-secret-2026', { expiresIn: '1h' });
const AGORA = new Date('2026-11-28T15:00:00Z').getTime();
const metaErro = (msg, meta) => Object.assign(new Error(msg), { meta, httpStatus: 400 });

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  if (typeof db.query.mockReset === 'function') db.query.mockReset();
  Object.values(wa).forEach((f) => f && f.mockReset && f.mockReset());
  lojaEvents.emitLojaEvent.mockClear();
});

function logs() {
  return [...console.error.mock.calls, ...console.warn.mock.calls, ...console.log.mock.calls].map((c) => c.join(' ')).join('\n');
}

describe('(1) leitura do debug_token', () => {
  test('expires_at 0 = não expira; > 0 vira data; is_valid', () => {
    expect(wa.lerDebugToken({ data: { type: 'SYSTEM_USER', is_valid: true, expires_at: 0 } }))
      .toEqual({ tipo: 'SYSTEM_USER', valido: true, expira_em: null, nunca_expira: true, erro: null });
    const r = wa.lerDebugToken({ data: { type: 'USER', is_valid: false, expires_at: 1789408800, error: { message: 'Session has expired' } } });
    expect(r.tipo).toBe('USER');
    expect(r.valido).toBe(false);
    expect(r.nunca_expira).toBe(false);
    expect(r.expira_em.toISOString()).toBe('2026-09-14T18:00:00.000Z');
    expect(r.erro).toBe('Session has expired');
  });
});

describe('(2) na conexão', () => {
  function capturar() {
    const gravado = { validade: undefined };
    db.query.mockImplementation((sql, params) => {
      if (String(sql).includes('-- wa:token-validade')) { gravado.validade = params[1]; }
      return Promise.resolve({ rows: [] });
    });
    return gravado;
  }

  test('token de sistema (não expira): grava validade nula e não avisa', async () => {
    const g = capturar();
    wa.debugToken.mockResolvedValue({ tipo: 'SYSTEM_USER', valido: true, expira_em: null, nunca_expira: true });
    const r = await saude.registrarNaConexao(COMPANY, TOKEN);
    expect(r.aviso).toBeNull();
    expect(g.validade).toBeNull();
    expect(wa.debugToken).toHaveBeenCalledWith(TOKEN);
  });

  test('token que expira: grava a data e devolve aviso; o log aponta a configuração, sem token', async () => {
    const g = capturar();
    const exp = new Date('2027-01-27T15:00:00Z');
    wa.debugToken.mockResolvedValue({ tipo: 'USER', valido: true, expira_em: exp, nunca_expira: false });
    const r = await saude.registrarNaConexao(COMPANY, TOKEN);
    expect(g.validade).toEqual(exp);
    expect(r.aviso).toBe('A conexão do WhatsApp vale até 27/01/2027. Depois disso, será preciso reconectar.');
    expect(logs()).toMatch(/WA_ES_CONFIG_ID/);
    expect(logs()).toMatch(/System-user access token/);
    expect(logs()).not.toMatch(/EAAtoken/);
  });

  test('debug_token falha: não lança, limpa a validade antiga e não avisa', async () => {
    const g = capturar();
    wa.debugToken.mockRejectedValue(new Error('rede'));
    await expect(saude.registrarNaConexao(COMPANY, TOKEN)).resolves.toEqual({ info: null, aviso: null });
    expect(g.validade).toBeNull();
  });

  test('o /whatsapp/connect inclui o aviso em warnings e segue conectando', async () => {
    db.query.mockImplementation(() => Promise.resolve({ rows: [] }));
    wa.exchangeCodeForToken.mockResolvedValue(TOKEN);
    wa.subscribeApp.mockResolvedValue({ success: true });
    wa.registerPhone.mockResolvedValue({ success: true });
    wa.getPhoneOnboarding.mockResolvedValue({ is_on_biz_app: false });
    wa.getPhoneInfo.mockResolvedValue({ display_phone_number: '+55 11 99999-0000' });
    wa.debugToken.mockResolvedValue({ tipo: 'USER', valido: true, expira_em: new Date('2027-01-27T15:00:00Z'), nunca_expira: false });
    jest.spyOn(require('../src/services/waAutomaticas/modelosStore'), 'prepararPadroesSeguro').mockResolvedValue({ ok: true });
    const app = express();
    app.use(express.json());
    app.use('/companies/:id', require('../src/routes/whatsappCloud'));
    const res = await request(app).post(`/companies/${COMPANY}/whatsapp/connect`)
      .set('Authorization', 'Bearer ' + jwtAdmin)
      .send({ code: 'CODE', waba_id: 'WABA1', phone_number_id: 'PN1' });
    expect(res.status).toBe(200);
    expect(res.body.connected).toBe(true);
    expect(res.body.warnings).toContain('A conexão do WhatsApp vale até 27/01/2027. Depois disso, será preciso reconectar.');
    expect(JSON.stringify(res.body)).not.toMatch(/EAAtoken/);
  });
});

describe('(3) o job diário', () => {
  const loja = { id: COMPANY, wa_waba_id: 'WABA1', wa_access_token: TOKEN };
  function capturar(lojas = [loja]) {
    const marcas = [];
    db.query.mockImplementation((sql, params) => {
      const s = String(sql);
      if (s.includes('-- wa:token-saude-lojas')) return Promise.resolve({ rows: lojas });
      if (s.includes('-- wa:token-invalido')) { marcas.push(params); return Promise.resolve({ rows: [{ novo: true }] }); }
      return Promise.resolve({ rows: [] });
    });
    return marcas;
  }

  test('token recusado pelo debug_token: marca', async () => {
    const marcas = capturar();
    wa.debugToken.mockResolvedValue({ tipo: 'USER', valido: false, expira_em: new Date('2026-09-14T18:00:00Z'), nunca_expira: false, erro: 'Session has expired' });
    const r = await saude.conferirTodas({ agora: AGORA });
    expect(r).toEqual({ lojas: 1, ok: 0, marcadas: 1, sem_resposta: 0 });
    expect(marcas[0][0]).toBe(COMPANY);
    expect(marcas[0][1]).toMatch(/Session has expired/);
    expect(logs()).not.toMatch(/EAAtoken/);
  });

  test('ainda válido mas a data passou: marca; válido e sem expirar: ok', async () => {
    let marcas = capturar();
    wa.debugToken.mockResolvedValue({ tipo: 'USER', valido: true, expira_em: new Date(AGORA - 1000), nunca_expira: false });
    expect((await saude.conferirTodas({ agora: AGORA })).marcadas).toBe(1);
    expect(marcas).toHaveLength(1);

    marcas = capturar();
    wa.debugToken.mockResolvedValue({ tipo: 'SYSTEM_USER', valido: true, expira_em: null, nunca_expira: true });
    expect(await saude.conferirTodas({ agora: AGORA })).toEqual({ lojas: 1, ok: 1, marcadas: 0, sem_resposta: 0 });
    expect(marcas).toHaveLength(0);
  });

  test('sem debug_token: lê a WABA; 190 marca, erro que não é do token não marca', async () => {
    let marcas = capturar();
    wa.debugToken.mockResolvedValue(null);
    wa.graphGet.mockRejectedValue(metaErro('Error validating access token: Session has expired on Monday, 14-Sep-26 11:00:00 PDT.', { code: 190, error_subcode: 463 }));
    expect((await saude.conferirTodas({ agora: AGORA })).marcadas).toBe(1);
    expect(wa.graphGet).toHaveBeenCalledWith('/WABA1?fields=id', TOKEN);

    marcas = capturar();
    wa.graphGet.mockReset().mockRejectedValue(new Error('socket hang up'));
    expect(await saude.conferirTodas({ agora: AGORA })).toEqual({ lojas: 1, ok: 0, marcadas: 0, sem_resposta: 1 });
    expect(marcas).toHaveLength(0);

    marcas = capturar();
    wa.graphGet.mockReset().mockResolvedValue({ id: 'WABA1' });
    expect((await saude.conferirTodas({ agora: AGORA })).ok).toBe(1);
  });

  test('a busca só pega loja conectada e ainda não marcada', async () => {
    let sqlLojas = '';
    db.query.mockImplementation((sql) => {
      if (String(sql).includes('-- wa:token-saude-lojas')) sqlLojas = String(sql);
      return Promise.resolve({ rows: [] });
    });
    await saude.conferirTodas();
    expect(sqlLojas).toMatch(/wa_access_token IS NOT NULL/);
    expect(sqlLojas).toMatch(/wa_token_invalid_at IS NULL/);
  });

  test('o tick do job chama conferirTodas e não roda duas vezes ao mesmo tempo', async () => {
    let soltar;
    const fake = { conferirTodas: jest.fn(() => new Promise((r) => { soltar = () => r({ lojas: 0 }); })) };
    const a = job.tick(fake);
    const b = await job.tick(fake);
    expect(b).toBeNull();
    soltar();
    await a;
    expect(fake.conferirTodas).toHaveBeenCalledTimes(1);
  });
});

describe('(4) sino: um aviso por detecção', () => {
  test('marca nova avisa uma vez, com dedupe do dia; já marcada não avisa', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ novo: true }] });
    await expect(waOutbox.markTokenInvalid(COMPANY, 'x')).resolves.toBe(true);
    expect(lojaEvents.emitLojaEvent).toHaveBeenCalledTimes(1);
    const [tipo, payload, opts] = lojaEvents.emitLojaEvent.mock.calls[0];
    expect(tipo).toBe('loja_wa_precisa_reconectar');
    expect(payload).toEqual({ company_id: COMPANY });
    expect(opts.dedupeSuffix).toMatch(new RegExp(`^${COMPANY}:\\d{4}-\\d{2}-\\d{2}$`));

    lojaEvents.emitLojaEvent.mockClear();
    db.query.mockResolvedValueOnce({ rows: [{ novo: false }] });
    await expect(waOutbox.markTokenInvalid(COMPANY, 'x')).resolves.toBe(false);
    expect(lojaEvents.emitLojaEvent).not.toHaveBeenCalled();
  });

  test('o texto do sino é o combinado', () => {
    const real = jest.requireActual('../src/services/lojaEvents');
    const spec = real.EVENTS.loja_wa_precisa_reconectar;
    expect(real.TYPES).toContain('loja_wa_precisa_reconectar');
    expect(spec.body({})).toBe('O WhatsApp da loja precisa ser reconectado. Leva um minuto.');
  });
});

describe('(5) marcada: nada enfileira, nada de saldo', () => {
  function mockFila({ marcada }) {
    const sqls = [];
    db.query.mockImplementation((sql, params) => {
      const s = String(sql);
      sqls.push({ s, params });
      if (s.includes('-- wa:guard-template')) return Promise.resolve({ rows: [{ status: 'APPROVED' }] });
      if (s.includes('-- wa:guard-paused')) {
        return Promise.resolve({ rows: [{ wa_paused_reason: null, wa_token_invalid_at: marcada ? '2026-11-28T12:00:00Z' : null }] });
      }
      if (s.includes('-- wa:guard-count-today')) return Promise.resolve({ rows: [{ n: 0 }] });
      if (s.includes('-- wa:outbox-enqueue')) return Promise.resolve({ rows: [{ id: 'ob-1', status: params[7] }] });
      return Promise.resolve({ rows: [] });
    });
    return sqls;
  }

  test('enqueue grava skipped PRECISA_RECONECTAR e nunca passa pela reserva de saldo', async () => {
    const sqls = mockFila({ marcada: true });
    const r = await waOutbox.enqueue({ companyId: COMPANY, toPhone: '11988887777', templateName: 'aura_cred_antes_pix', sourceType: 'crediario' });
    expect(r.queued).toBe(false);
    expect(r.reason).toBe('PRECISA_RECONECTAR');
    expect(sqls.some((x) => x.s.includes('-- wa:outbox-enqueue-saldo'))).toBe(false);
    expect(sqls.some((x) => /wa_saldo/.test(x.s))).toBe(false);
  });

  test('simulate recusa com PRECISA_RECONECTAR; sem marca segue', async () => {
    mockFila({ marcada: true });
    expect(await waOutbox.simulate({ companyId: COMPANY, toPhone: '11988887777', templateName: 'aura_cred_antes_pix' }))
      .toEqual({ ok: false, reason: 'PRECISA_RECONECTAR' });
    mockFila({ marcada: false });
    expect((await waOutbox.simulate({ companyId: COMPANY, toPhone: '11988887777', templateName: 'aura_cred_antes_pix' })).ok).toBe(true);
  });

  test('loadGuardaDaConexao: pausa continua valendo quando não há marca', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ wa_paused_reason: 'QUALIDADE_BAIXA', wa_token_invalid_at: null }] });
    expect(await waOutbox.loadGuardaDaConexao(COMPANY)).toBe('QUALIDADE_BAIXA');
    db.query.mockResolvedValueOnce({ rows: [{ wa_paused_reason: 'MANUAL', wa_token_invalid_at: '2026-11-28T12:00:00Z' }] });
    expect(await waOutbox.loadGuardaDaConexao(COMPANY)).toBe('PRECISA_RECONECTAR');
  });
});

describe('(6) /whatsapp/status', () => {
  test('marcada: precisa_reconectar true e o conectado cai; devolve a validade do token', async () => {
    db.query.mockImplementation((sql) => {
      const s = String(sql);
      if (s.includes('-- wa:token-validade-get')) return Promise.resolve({ rows: [{ wa_token_expires_at: '2026-09-14T18:00:00.000Z' }] });
      if (/SELECT wa_token_invalid_at/.test(s)) return Promise.resolve({ rows: [{ wa_token_invalid_at: '2026-11-28T12:00:00Z' }] });
      if (/FROM companies WHERE id/.test(s)) {
        return Promise.resolve({ rows: [{ wa_waba_id: 'WABA1', wa_phone_number_id: 'PN1', wa_phone_display: '+55', wa_connected_at: '2026-08-25T04:07:12Z', has_token: true }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const app = express();
    app.use(express.json());
    app.use('/companies/:id', require('../src/routes/whatsappCloud'));
    const res = await request(app).get(`/companies/${COMPANY}/whatsapp/status`).set('Authorization', 'Bearer ' + jwtAdmin);
    expect(res.status).toBe(200);
    expect(res.body.precisa_reconectar).toBe(true);
    expect(res.body.token_expired).toBe(true);
    expect(res.body.connected).toBe(false);
    expect(res.body.token_expira_em).toBe('2026-09-14T18:00:00.000Z');
  });
});
