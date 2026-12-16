// ============================================================
// AURA. — Liberacao do WhatsApp por loja (28/11/2026), sem banco.
// waSaldo.emTeste / liberacaoDe / lerLiberacao e o campo whatsapp_loja
// do /auth/me. A prova no banco esta em waSaldo.banco.test.js.
// ============================================================
'use strict';

const waSaldo = require('../src/services/waSaldo');

const AGORA = new Date('2026-12-01T12:00:00Z');
const futuro = '2026-12-10T12:00:00Z';
const passado = '2026-11-20T12:00:00Z';

describe('emTeste', () => {
  test('trial no futuro, sem assinatura e sem cobranca ativa', () => {
    expect(waSaldo.emTeste({ trial_ends_at: futuro }, AGORA)).toBe(true);
  });
  test('sandbox (Aura QA) e equipe nao sao teste: seguem pelo plano', async () => {
    expect(waSaldo.emTeste({ trial_ends_at: futuro, is_sandbox: true }, AGORA)).toBe(false);
    expect(waSaldo.emTeste({ trial_ends_at: futuro, dono_staff: true }, AGORA)).toBe(false);
    const q = (extra) => ({ query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'expansao', trial_ends_at: futuro, ...extra }] }) });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({ is_sandbox: true }) })).toMatchObject({ liberado: true, fase: 'plano' });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({ dono_staff: true }) })).toMatchObject({ liberado: true, fase: 'plano' });
  });
  test('trial vencido ou com cobranca paga nao e teste', () => {
    expect(waSaldo.emTeste({ trial_ends_at: passado }, AGORA)).toBe(false);
    expect(waSaldo.emTeste({ trial_ends_at: futuro, billing_status: 'active' }, AGORA)).toBe(false);
    expect(waSaldo.emTeste({ trial_ends_at: futuro, billing_status: 'overdue', last_payment_date: '2026-11-01' }, AGORA)).toBe(false);
    expect(waSaldo.emTeste({}, AGORA)).toBe(false);
  });
  test('gerar o Pix (pending), cupom de dias gratis (trial com assinatura) ou overdue de quem nunca pagou NAO tira do teste', () => {
    expect(waSaldo.emTeste({ trial_ends_at: futuro, billing_status: 'pending', asaas_subscription_id: 'sub_1' }, AGORA)).toBe(true);
    expect(waSaldo.emTeste({ trial_ends_at: futuro, billing_status: 'trial', asaas_subscription_id: 'sub_1' }, AGORA)).toBe(true);
    expect(waSaldo.emTeste({ trial_ends_at: futuro, billing_status: 'overdue', asaas_subscription_id: 'sub_1' }, AGORA)).toBe(true);
    expect(waSaldo.emTeste({ trial_ends_at: futuro, asaas_subscription_id: 'sub_1' }, AGORA)).toBe(true);
  });
});

describe('testeVencido (50 lojas reais)', () => {
  const base = { billing_status: 'trial', trial_ends_at: passado };
  test('billing trial + trial vencido + sem assinatura: fecha', () => {
    expect(waSaldo.testeVencido(base, AGORA)).toBe(true);
  });
  test('ficam como hoje: active, overdue, valor personalizado, assinatura, equipe, sandbox, trial valendo', () => {
    expect(waSaldo.testeVencido({ ...base, billing_status: 'active' }, AGORA)).toBe(false);
    expect(waSaldo.testeVencido({ ...base, billing_status: 'overdue', last_payment_date: '2026-11-01' }, AGORA)).toBe(false);
    expect(waSaldo.testeVencido({ ...base, custom_subscription_value: 99 }, AGORA)).toBe(false);
    expect(waSaldo.testeVencido({ ...base, last_payment_date: '2026-11-01' }, AGORA)).toBe(false);
    expect(waSaldo.testeVencido({ ...base, dono_staff: true }, AGORA)).toBe(false);
    expect(waSaldo.testeVencido({ ...base, is_sandbox: true }, AGORA)).toBe(false);
    expect(waSaldo.testeVencido({ ...base, trial_ends_at: futuro }, AGORA)).toBe(false);
  });
  test('overdue SEM nenhum pagamento (Pix que venceu) tambem vence como teste', () => {
    expect(waSaldo.testeVencido({ ...base, billing_status: 'overdue' }, AGORA)).toBe(true);
  });
  test('pending (Pix nunca pago) e trial com assinatura de cupom vencidos tambem fecham; assinatura nao prova pagamento', () => {
    expect(waSaldo.testeVencido({ ...base, billing_status: 'pending' }, AGORA)).toBe(true);
    expect(waSaldo.testeVencido({ ...base, asaas_subscription_id: 'sub' }, AGORA)).toBe(true);
    expect(waSaldo.testeVencido({ ...base, billing_status: 'pending', last_payment_date: '2026-11-01' }, AGORA)).toBe(false);
  });
  test('lerLiberacao: plan=negocio vencido fica fechado; as demais seguem o plano', async () => {
    const q = (extra) => ({ query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'negocio', ...base, ...extra }] }) });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({}) })).toMatchObject({ liberado: false, fase: 'encerrado' });
    for (const extra of [{ billing_status: 'active' }, { billing_status: 'overdue', last_payment_date: '2026-11-01' }, { custom_subscription_value: 50 }, { dono_staff: true }, { is_sandbox: true }]) {
      expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q(extra) })).toMatchObject({ liberado: true, fase: 'plano' });
    }
  });
});

describe('add-on: so o pago garante a franquia (a query filtra price_cents > 0 e source <> trial)', () => {
  test('o SELECT da empresa so conta add-on pago', async () => {
    const runner = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'negocio', billing_status: 'trial', trial_ends_at: passado, addon: false }] }) };
    await waSaldo.lerLiberacao('c', { agora: AGORA, runner });
    const sql = runner.query.mock.calls[0][0];
    expect(sql).toMatch(/price_cents, 0\) > 0/);
    expect(sql).toMatch(/source, ''\) <> 'trial'/);
  });
  test('add-on pago libera por plano; sem add-on pago e teste vencido, fecha', async () => {
    const q = (addon) => ({ query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'negocio', billing_status: 'trial', trial_ends_at: passado, addon }] }) });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q(true) })).toMatchObject({ liberado: true, fase: 'plano' });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q(false) })).toMatchObject({ liberado: false, fase: 'encerrado' });
  });
});

describe('liberacaoDe (contrato da E1a: uma linha por fase)', () => {
  test('teste: o hub inteiro, qualquer plano; override false fecha; override true nao abre nada a mais', () => {
    expect(waSaldo.liberacaoDe({ origem: 'teste', testeAte: '2026-12-10T12:00:00.000Z' }))
      .toEqual({ liberado: true, fase: 'teste', teste_ate: '2026-12-10T12:00:00.000Z', bonus_ate: null, coexistencia: false, pago_liberado: false });
    expect(waSaldo.liberacaoDe({ origem: 'teste', waOverride: true })).toMatchObject({ liberado: true, fase: 'teste' });
    expect(waSaldo.liberacaoDe({ origem: 'teste', waOverride: false })).toMatchObject({ liberado: false, fase: 'fechado' });
  });
  test('Negocio (plano, add-on, vertical) e conta da equipe: fase plano, liberado', () => {
    for (const origem of ['plano', 'addon', 'vertical']) {
      expect(waSaldo.liberacaoDe({ origem })).toMatchObject({ liberado: true, fase: 'plano' });
    }
    expect(waSaldo.liberacaoDe({ origem: 'essencial', equipe: true })).toMatchObject({ liberado: true, fase: 'plano' });
  });
  test('bonus libera; Essencial que nunca teve os 15 dias fecha; 15 dias acabados e teste vencido encerram', () => {
    expect(waSaldo.liberacaoDe({ origem: 'bonus', bonusFim: '2026-12-16T02:59:59.000Z' })).toMatchObject({ liberado: true, fase: 'bonus', bonus_ate: '2026-12-16T02:59:59.000Z' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial' })).toMatchObject({ liberado: false, fase: 'fechado' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial', encerrada: true })).toMatchObject({ liberado: false, fase: 'encerrado' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial', testeEncerrado: true })).toMatchObject({ liberado: false, fase: 'encerrado' });
  });
  test('pago_liberado: so dojo/federacao e equipe que nao e sandbox (Negocio, add-on e sandbox: false)', () => {
    expect(waSaldo.liberacaoDe({ origem: 'plano', pagoLiberadoPorConta: true }).pago_liberado).toBe(true);
    for (const origem of ['plano', 'addon', 'teste', 'bonus']) expect(waSaldo.liberacaoDe({ origem }).pago_liberado).toBe(false);
  });
});

describe('lerLiberacao', () => {
  const linha = (extra) => ({ rows: [{ plan: 'negocio', trial_ends_at: futuro, ...extra }] });
  test('em teste: liberado com ou sem override true; assinando (active), passa para o plano', async () => {
    for (const extra of [{}, { module_overrides: { whatsapp: true } }, { module_overrides: '{"whatsapp":true}' }, { plan: 'essencial' }]) {
      const runner = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce(linha(extra)) };
      expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner })).toMatchObject({ liberado: true, fase: 'teste', pago_liberado: false });
    }
    const r2 = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce(linha({ billing_status: 'active' })) };
    expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner: r2 })).toMatchObject({ liberado: true, fase: 'plano', pago_liberado: false });
  });
  test('pending (Pix gerado), cupom de dias gratis e overdue sem pagamento seguem em teste', async () => {
    for (const extra of [{ billing_status: 'pending' }, { billing_status: 'trial', asaas_subscription_id: 'sub' }, { billing_status: 'overdue' }]) {
      const runner = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce(linha(extra)) };
      expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner })).toMatchObject({ liberado: true, fase: 'teste' });
    }
  });
  test('override false (loja) fecha o teste; true que nao e booleano nao muda nada', async () => {
    const runner = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce(linha({ module_overrides: { whatsapp: false } })) };
    expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner })).toMatchObject({ liberado: false, fase: 'fechado' });
    const r2 = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce(linha({ module_overrides: { whatsapp: 'true' } })) };
    expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner: r2 })).toMatchObject({ liberado: true, fase: 'teste' });
  });
  test('dojo e dono da equipe: pago_liberado; sandbox nao', async () => {
    const q = (extra) => ({ query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'essencial', billing_status: 'active', ...extra }] }) });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({ vertical: 'karate_dojo' }) })).toMatchObject({ liberado: true, fase: 'plano', pago_liberado: true });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({ vertical_active: 'karate_federation' }) })).toMatchObject({ pago_liberado: true });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({ dono_staff: true }) })).toMatchObject({ liberado: true, fase: 'plano', pago_liberado: true });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({ dono_staff: true, is_sandbox: true }) })).toMatchObject({ pago_liberado: false });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: q({}) })).toMatchObject({ liberado: false, fase: 'fechado', pago_liberado: false });
  });
  test('overrideWhatsapp: false (loja ou matriz) vence; true (loja ou matriz) vale; o resto e nulo', () => {
    const o = waSaldo.overrideWhatsapp;
    expect(o({ whatsapp: true }, { whatsapp: false })).toBe(false);
    expect(o({ whatsapp: false }, { whatsapp: true })).toBe(false);
    expect(o({}, { whatsapp: true })).toBe(true);
    expect(o({ whatsapp: true }, null)).toBe(true);
    expect(o(null, undefined)).toBeNull();
    expect(o({ whatsapp: 'true' }, {})).toBeNull();
  });
  test('true fora do teste nao abre: Essencial pago continua fechado', async () => {
    const runner = { query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'essencial', billing_status: 'active', module_overrides: { whatsapp: true } }] }) };
    expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner })).toMatchObject({ liberado: false, fase: 'fechado' });
  });
  test('erro de banco: null (o app cai no plano)', async () => {
    const runner = { query: jest.fn().mockRejectedValueOnce(new Error('x')) };
    expect(await waSaldo.lerLiberacao('c1', { agora: AGORA, runner })).toBeNull();
  });
});

describe('pagoLiberado e bloqueioDeEnvioPago (nao dependem de WA_SALDO_ATIVO)', () => {
  const q = (extra) => ({ query: jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [{ plan: 'negocio', billing_status: 'active', ...extra }] }) });
  beforeEach(() => { delete process.env.WA_SALDO_ATIVO; delete process.env.AURA_COMPANY_ID; });
  afterAll(() => { delete process.env.AURA_COMPANY_ID; });
  test('Negocio e sandbox: false; dojo e equipe: true; a propria Aura: true', async () => {
    expect(await waSaldo.pagoLiberado('c', { agora: AGORA, runner: q({}) })).toBe(false);
    expect(await waSaldo.pagoLiberado('c', { agora: AGORA, runner: q({ is_sandbox: true }) })).toBe(false);
    expect(await waSaldo.pagoLiberado('c', { agora: AGORA, runner: q({ vertical: 'karate_dojo' }) })).toBe(true);
    expect(await waSaldo.pagoLiberado('c', { agora: AGORA, runner: q({ dono_staff: true }) })).toBe(true);
    process.env.AURA_COMPANY_ID = 'aura-x';
    expect(await waSaldo.pagoLiberado('aura-x', { agora: AGORA, runner: { query: jest.fn() } })).toBe(true);
  });
  test('erro de leitura lanca (quem chama recusa); a rota devolve 503 e nada sai', async () => {
    const runner = { query: jest.fn().mockRejectedValue(new Error('x')) };
    await expect(waSaldo.pagoLiberado('c', { agora: AGORA, runner })).rejects.toThrow();
    expect(await waSaldo.bloqueioDeEnvioPago('c', { agora: AGORA, runner })).toMatchObject({ status: 503, code: 'SALDO_INDISPONIVEL' });
  });
  test('bloqueio: 409 ENVIO_PAGO_INDISPONIVEL com o texto do contrato; liberado = null', async () => {
    expect(await waSaldo.bloqueioDeEnvioPago('c', { agora: AGORA, runner: q({}) })).toEqual({
      status: 409, code: 'ENVIO_PAGO_INDISPONIVEL', error: 'Este envio não está disponível. Para chamar a cliente, use o WhatsApp do celular.',
    });
    expect(await waSaldo.bloqueioDeEnvioPago('c', { agora: AGORA, runner: q({ vertical: 'karate_dojo' }) })).toBeNull();
  });
});

describe('dojo, teste sem data e filial da matriz (decisoes da Nina)', () => {
  const q = (linha, matriz) => {
    const m = jest.fn().mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [linha] });
    if (matriz) m.mockResolvedValueOnce({ rows: [matriz] });
    return { query: m };
  };

  test('dojo Negocio com teste vencido fica na vertical (franquia, nao fecha)', async () => {
    const run = q({ plan: 'negocio', vertical: 'karate_dojo', billing_status: 'trial', trial_ends_at: passado });
    expect(await waSaldo.lerLiberacao('c', { agora: AGORA, runner: run })).toMatchObject({ liberado: true, fase: 'plano' });
    const e = await waSaldo.lerEmpresa(q({ plan: 'negocio', vertical: 'karate_dojo', billing_status: 'trial', trial_ends_at: passado }), 'c', AGORA);
    expect(e.origem).toBe('vertical');
  });

  test('trial sem data: fim = created_at + 14 dias', () => {
    const TETO = 14;
    const criada = new Date(AGORA.getTime() - 20 * 86400000).toISOString();
    expect(waSaldo.fimDoTeste({ billing_status: 'trial', created_at: criada }).getTime())
      .toBe(new Date(criada).getTime() + TETO * 86400000);
    expect(waSaldo.testeVencido({ billing_status: 'trial', created_at: criada }, AGORA)).toBe(true);
    const recente = new Date(AGORA.getTime() - 3 * 86400000).toISOString();
    expect(waSaldo.emTeste({ billing_status: 'trial', created_at: recente }, AGORA)).toBe(true);
  });

  test('active ou overdue sem data sao pagantes', () => {
    const criada = new Date(AGORA.getTime() - 90 * 86400000).toISOString();
    for (const billing_status of ['active', 'overdue']) {
      expect(waSaldo.fimDoTeste({ billing_status, created_at: criada })).toBeNull();
      expect(waSaldo.testeVencido({ billing_status, created_at: criada }, AGORA)).toBe(false);
      expect(waSaldo.emTeste({ billing_status, created_at: criada }, AGORA)).toBe(false);
    }
  });

  test('filial de matriz pagante herda a matriz: franquia cheia, nao saldo 0', async () => {
    const filial = { billing_owner_company_id: 'matriz', plan: 'essencial', billing_status: 'trial', trial_ends_at: passado };
    const matriz = { plan: 'negocio', billing_status: 'active', asaas_subscription_id: 'sub_m', trial_ends_at: null };
    const e = await waSaldo.lerEmpresa(q(filial, matriz), 'filial', AGORA);
    expect(e.origem).toBe('plano');
    expect(e.renova).toBe(true);
    expect(await waSaldo.lerLiberacao('filial', { agora: AGORA, runner: q(filial, matriz) })).toMatchObject({ liberado: true, fase: 'plano' });
  });

  test('filial de matriz com teste vencido sem assinatura fecha junto com a matriz', async () => {
    const filial = { billing_owner_company_id: 'matriz', plan: 'negocio', billing_status: 'active' };
    const matriz = { plan: 'negocio', billing_status: 'trial', trial_ends_at: passado };
    expect(await waSaldo.lerLiberacao('filial', { agora: AGORA, runner: q(filial, matriz) })).toMatchObject({ liberado: false, fase: 'encerrado' });
  });
});
