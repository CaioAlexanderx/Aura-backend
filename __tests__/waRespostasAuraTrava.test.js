// ============================================================
// AURA — Trava das Respostas da Aura (E10, 30/11/2026). Sem banco: db mockado. Nada e enviado a ninguem.
// Cobre os DOIS estados da env WA_RESPOSTAS_AURA_LIBERADA (lida a cada chamada): desligada (padrao) = nada gravado, nada
// enviado, rotas 404, papeis sem QR; ligada = o fluxo de antes. Aurinha, produtoGrade e documentos da gaveta nao mudam.
// ============================================================
'use strict';

process.env.DOJO_BAAS_ENC_KEY = process.env.DOJO_BAAS_ENC_KEY || 'a'.repeat(64);

jest.mock('../src/config/database');
jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: 'u' }; next(); },
  requireCompanyAccess: () => (_req, _res, next) => next(),
  requirePlan: () => (_req, _res, next) => next(),
  requireRole: () => (_req, _res, next) => next(),
}));
jest.mock('../src/services/whatsapp', () => ({
  sendTemplate: jest.fn(), sendText: jest.fn(), graphPost: jest.fn(), graphError: jest.fn((d) => new Error(JSON.stringify(d))),
}));
jest.mock('../src/services/hubWhatsappMidia', () => ({
  ...jest.requireActual('../src/services/hubWhatsappMidia'),
  subirParaMeta: jest.fn(async () => 'MEDIA1'),
  guardar: jest.fn(async () => null),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const db = require('../src/config/database');
const wa = require('../src/services/whatsapp');
const midia = require('../src/services/hubWhatsappMidia');
const trava = require('../src/services/waRespostasAuraTrava');
const respostas = require('../src/services/waRespostasAura');
const waQr = require('../src/services/waQrPapeis');
const outbox = require('../src/services/waOutbox');
const aurinhaLiberada = require('../src/services/aurinhaLiberada');

const LOJA = '11111111-1111-4111-8111-111111111111';
const CONV = '22222222-2222-4222-8222-222222222222';
const RESP = '33333333-3333-4333-8333-333333333333';

const app = express();
app.use(express.json());
app.use('/companies/:id', require('../src/routes/waRespostasAura'));
app.use('/companies/:id', require('../src/routes/waPapeis'));

const ANTES = process.env.WA_RESPOSTAS_AURA_LIBERADA;
const desligar = () => { delete process.env.WA_RESPOSTAS_AURA_LIBERADA; };
const ligar = () => { process.env.WA_RESPOSTAS_AURA_LIBERADA = '1'; };
afterAll(() => { if (ANTES === undefined) delete process.env.WA_RESPOSTAS_AURA_LIBERADA; else process.env.WA_RESPOSTAS_AURA_LIBERADA = ANTES; });
beforeEach(() => { jest.clearAllMocks(); db.query.mockReset(); db.query.mockResolvedValue({ rows: [] }); desligar(); });

const sqls = () => db.query.mock.calls.map(([q]) => String(q)).join('\n');
const msgTexto = { id: 'wamid.X1', type: 'text', text: { body: 'quanto devo?' }, timestamp: String(Math.floor(Date.now() / 1000)), from: '5511999990001' };

describe('a env', () => {
  test.each([[undefined, false], ['', false], ['0', false], ['nao', false], ['talvez', false], ['1', true], ['true', true], ['SIM', true], [' on ', true]])(
    'valor %p = ligada %p (lida a cada chamada)', (v, esperado) => {
      if (v === undefined) delete process.env.WA_RESPOSTAS_AURA_LIBERADA; else process.env.WA_RESPOSTAS_AURA_LIBERADA = v;
      expect(trava.ligada()).toBe(esperado);
    });
  test('a Aurinha nao depende desta env', () => {
    process.env.AURINHA_WA_LIBERADA = '1'; desligar();
    expect(aurinhaLiberada.ligada()).toBe(true);
    delete process.env.AURINHA_WA_LIBERADA;
    ligar();
    expect(aurinhaLiberada.ligada()).toBe(false);
  });
});

describe('desligada: tratar()', () => {
  test('sai no comeco: nada lido nem gravado, mesmo na loja da propria Aura (AURA_COMPANY_ID)', async () => {
    process.env.AURA_COMPANY_ID = LOJA;
    try {
      const r = await respostas.tratar({ companyId: LOJA, msg: msgTexto, conversationId: CONV });
      expect(r).toEqual({ resultado: 'IGNORADA', motivo: 'RESPOSTAS_AURA_DESLIGADAS' });
    } finally { delete process.env.AURA_COMPANY_ID; }
    expect(db.query).not.toHaveBeenCalled();
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(midia.subirParaMeta).not.toHaveBeenCalled();
  });
  test('a imagem do comprovante nunca sai, nem chamando o envio direto', async () => {
    await expect(respostas.enviarImagem({ companyId: LOJA, conv: { id: CONV }, buffer: Buffer.from('x'), legenda: 'x', respostaId: RESP, agora: new Date() }))
      .rejects.toMatchObject({ code: 'RESPOSTAS_AURA_DESLIGADAS' });
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(midia.subirParaMeta).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
  test('ligada: o fluxo segue (le a config da loja)', async () => {
    ligar();
    const r = await respostas.tratar({ companyId: LOJA, msg: msgTexto, conversationId: CONV });
    expect(r).toEqual({ resultado: 'IGNORADA', motivo: 'DESLIGADA' }); // loja sem opcao ligada
    expect(sqls()).toMatch(/wa_respostas_aura_config/);
  });
});

describe('desligada: rotas de respostas e papeis', () => {
  test('GET e PUT /whatsapp/respostas-aura = 404 RESPOSTAS_AURA_INDISPONIVEIS, nada gravado', async () => {
    const rs = [await request(app).get(`/companies/${LOJA}/whatsapp/respostas-aura`),
      await request(app).put(`/companies/${LOJA}/whatsapp/respostas-aura`).send({ parcelas: true })];
    for (const r of rs) {
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('RESPOSTAS_AURA_INDISPONIVEIS');
    }
    expect(db.query).not.toHaveBeenCalled();
  });
  test('os servicos salvar() tambem recusam sem gravar', async () => {
    await expect(respostas.salvar(LOJA, { parcelas: true })).rejects.toMatchObject({ status: 404, code: 'RESPOSTAS_AURA_INDISPONIVEIS' });
    await expect(waQr.salvar(LOJA, { cupom: true })).rejects.toMatchObject({ status: 404, code: 'RESPOSTAS_AURA_INDISPONIVEIS' });
    expect(db.query).not.toHaveBeenCalled();
  });
  test('PUT /whatsapp/papeis (cupom, carne, textos) = 404, nada gravado', async () => {
    for (const corpo of [{ cupom: true }, { carne: false }, { texto_cupom: 'Oi' }, { texto_carne: null }]) {
      const r = await request(app).put(`/companies/${LOJA}/whatsapp/papeis`).send(corpo);
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('RESPOSTAS_AURA_INDISPONIVEIS');
    }
    expect(db.query).not.toHaveBeenCalled();
  });
  test('GET /whatsapp/papeis: cupom e carne null, o cartaz segue', async () => {
    jest.spyOn(respostas, 'exigirRespostas').mockResolvedValue();
    const r = await request(app).get(`/companies/${LOJA}/whatsapp/papeis`);
    respostas.exigirRespostas.mockRestore();
    expect(r.status).toBe(200);
    expect(r.body.cupom).toBeNull();
    expect(r.body.carne).toBeNull();
    expect(r.body.cartaz).toBeDefined();
    expect(sqls()).not.toMatch(/INSERT|UPDATE/i);
  });
});

describe('desligada: o QR no papel', () => {
  test('podeImprimir devolve null e os blocos saem vazios, sem consulta nem codigo criado', async () => {
    expect(await waQr.podeImprimir(LOJA, 'cupom')).toBeNull();
    expect(await waQr.podeImprimir(LOJA, 'carne')).toBeNull();
    expect(await waQr.blocoDoCupom(LOJA, { id: RESP, created_at: new Date() })).toBe('');
    expect(await waQr.blocoDoCarneBobina(LOJA)).toBe('');
    expect(await waQr.blocosDasParcelas(LOJA, [{ id: RESP }])).toBeFalsy();
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('linha que ja estava na fila', () => {
  const linha = {
    id: 'o1', company_id: LOJA, to_phone: '5511999990001', kind: 'text', text_body: 'oi', source_type: 'resposta_aura', source_id: RESP,
    hub_conversation_id: CONV, created_at: new Date().toISOString(), attempts: 0, dedupe_key: 'resp-aura:x:a',
  };
  function fila(row) {
    const atualizacoes = [];
    db.query.mockImplementation(async (sql, params) => {
      const s = String(sql);
      if (/wa:outbox-pick/.test(s)) return { rows: [row] };
      if (/wa:creds/.test(s)) return { rows: [{ wa_phone_number_id: 'P1', wa_access_token: 'enc' }] };
      if (/wa:hub-conv/.test(s)) return { rows: [{ last_inbound_at: new Date().toISOString(), status: 'precisa_humano', ultima_mensagem_humana_em: null }] };
      if (/wa:contact-get/.test(s)) return { rows: [] };
      if (/UPDATE wa_outbox SET/.test(s) && /RETURNING source_type/.test(s)) { atualizacoes.push(params); return { rows: [{ source_type: row.source_type }] }; }
      if (/waaura:nao-saiu/.test(s)) return { rows: [{ source_id: RESP, skip_reason: 'RESPOSTAS_AURA_DESLIGADAS', last_error: null }] };
      if (/waaura:recusada/.test(s)) return { rows: [{ conversation_id: CONV, aguardando_antes: '2026-11-30T10:00:00Z' }] };
      return { rows: [] };
    });
    return atualizacoes;
  }
  test('desligada: nao sai, skip RESPOSTAS_AURA_DESLIGADAS, resposta recusada, conversa volta a "Para responder"', async () => {
    const upd = fila(linha);
    const spy = jest.spyOn(outbox, 'decryptToken').mockReturnValue('tok');
    const out = await outbox.processBatch(5);
    spy.mockRestore();
    expect(out.skipped).toBe(1);
    expect(out.sent).toBe(0);
    expect(upd.flat()).toContain('RESPOSTAS_AURA_DESLIGADAS');
    expect(sqls()).toMatch(/waaura:recusada/);
    expect(sqls()).toMatch(/waaura:restaura-aguardando/);
    expect(wa.sendText).not.toHaveBeenCalled();
    expect(wa.graphPost).not.toHaveBeenCalled();
  });
  test('motivoDeNaoEnviar: desligada = motivo; ligada sem impedimento = null', async () => {
    await expect(respostas.motivoDeNaoEnviar({ row: linha, hubConv: { status: 'ia' }, contact: null })).resolves.toBe('RESPOSTAS_AURA_DESLIGADAS');
    ligar();
    await expect(respostas.motivoDeNaoEnviar({ row: { ...linha, hub_conversation_id: null }, hubConv: { status: 'ia' }, contact: null })).resolves.toBeNull();
  });
  test('outras origens (Aurinha) seguem a regra de sempre com a trava desligada', async () => {
    fila({ ...linha, id: 'o2', source_type: 'aurinha', source_id: null });
    db.query.mockImplementationOnce(async () => ({ rows: [{ ...linha, id: 'o2', source_type: 'aurinha', source_id: null }] }));
    const spy = jest.spyOn(outbox, 'decryptToken').mockReturnValue('tok');
    await outbox.processBatch(5);
    spy.mockRestore();
    // conversa em status "precisa_humano" nao e assumida: a Aurinha passa pela regra dela, sem o motivo desta trava
    expect(sqls()).not.toMatch(/RESPOSTAS_AURA_DESLIGADAS/);
  });
});

describe('ligada: rotas como antes', () => {
  test('GET /whatsapp/respostas-aura passa pela trava', async () => {
    ligar();
    jest.spyOn(respostas, 'exigirRespostas').mockResolvedValue();
    jest.spyOn(respostas, 'estado').mockResolvedValue({ opcoes: { parcelas: { ligada: false } } });
    const r = await request(app).get(`/companies/${LOJA}/whatsapp/respostas-aura`);
    respostas.exigirRespostas.mockRestore(); respostas.estado.mockRestore();
    expect(r.status).toBe(200);
    expect(r.body.opcoes).toBeDefined();
  });
  test('GET /whatsapp/papeis traz cupom e carne (objetos)', async () => {
    ligar();
    jest.spyOn(respostas, 'exigirRespostas').mockResolvedValue();
    const r = await request(app).get(`/companies/${LOJA}/whatsapp/papeis`);
    respostas.exigirRespostas.mockRestore();
    expect(r.status).toBe(200);
    expect(r.body.cupom).toEqual(expect.objectContaining({ ligado: false }));
    expect(r.body.carne).toEqual(expect.objectContaining({ ligado: false }));
  });
});

describe('o que a trava NAO toca', () => {
  test.each(['services/aurinhaLiberada.js', 'services/produtoGrade.js', 'services/hubDocumentos.js', 'services/waAutomaticas/trava.js'])(
    '%s nao le a trava das respostas', (f) => {
      const p = path.join(__dirname, '..', 'src', f);
      if (!fs.existsSync(p)) return;
      expect(fs.readFileSync(p, 'utf8')).not.toMatch(/WA_RESPOSTAS_AURA_LIBERADA|waRespostasAuraTrava/);
    });
});
