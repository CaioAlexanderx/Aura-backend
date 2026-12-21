// ============================================================
// AURA. — GET /companies/:id/obligations/mei e das/preview (F1-1)
//
// Rotas com o banco simulado: a empresa sai da consulta de companies e o
// faturamento do ano vem de resultadoDoPeriodo.faturamentoPorMes (simulado
// aqui, com os 12 meses do F1-3; o banco real
// está em meiAnual.banco.test.js).
// ============================================================
'use strict';

jest.mock('../src/services/resultadoDoPeriodo', () => ({
  resultadoDoPeriodo: jest.fn(async () => ({ faturamento: 99000 })),
  // F1-3: 12 meses que somam 99.000.
  faturamentoPorMes: jest.fn(async () => ({
    por_mes: [8000, 7000, 9000, 8500, 9500, 7500, 8000, 9000, 8500, 9000, 7000, 8000],
    faturamento: 99000,
  })),
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');

const token = jwt.sign({ id: 'u1', role: 'client' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const auth = { Authorization: `Bearer ${token}` };

let app;
let db;
let resultado;
let empresa;

beforeAll(() => {
  ({ app } = require('../src/index'));
  db = require('../src/config/database');
  resultado = require('../src/services/resultadoDoPeriodo');
});

beforeEach(() => {
  empresa = { id: 'c1', tax_regime: 'mei', cnae_principal: '4781400', cnaes: null, opening_date: null };
  db.query.mockReset();
  // Acesso: o usuário u1 só é dono da c1 (company_members vazio). Outra
  // empresa não devolve papel e o requireCompanyAccess responde 403.
  db.query.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (/owner_id = \$2/.test(s)) {
      return { rows: params[0] === 'c1' && params[1] === 'u1' ? [{ role: 'owner', is_sandbox: false }] : [] };
    }
    if (/cnae_principal, cnaes/.test(s)) return { rows: empresa ? [empresa] : [] };
    return { rows: [] };
  });
});

describe('GET /companies/:id/obligations/mei', () => {
  test('200: limite, boleto pela atividade e faturamento do ano-calendário', async () => {
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ company_id: 'c1', e_mei: true, atividade: 'comercio', faturamento_do_ano: 99000 });
    expect(res.body.numeros).toHaveProperty('limite');
    expect(res.body.boleto).toHaveProperty('boleto_confirmado');
    expect(res.body.situacao).toHaveProperty('faixa');
    // F1-3: os 12 meses do ano, somando o faturamento do ano.
    expect(res.body.faturamento_por_mes).toHaveLength(12);
    expect(res.body.faturamento_por_mes.reduce((a, b) => a + b, 0)).toBe(res.body.faturamento_do_ano);
    // Ano-calendário: de 1º de janeiro do ano de São Paulo, só esta empresa.
    const args = resultado.faturamentoPorMes.mock.calls[0][0];
    expect(args.empresa).toBe('c1');
    expect(args.de).toBe(`${res.body.ano}-01-01`);
    expect(args.ate).toBe(res.body.hoje);
  });

  test('loja fora do MEI: números do ano, sem faturamento', async () => {
    empresa = { ...empresa, tax_regime: 'simples_nacional' };
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ e_mei: false, faturamento_do_ano: null, faturamento_por_mes: null, situacao: null });
    expect(resultado.faturamentoPorMes).not.toHaveBeenCalled();
  });

  test('atividade não confirmada (CNAE 56, alimentação): serviço, com o sinal para o app', async () => {
    empresa = { ...empresa, cnae_principal: '5611201' };
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(auth);
    expect(res.body).toMatchObject({ atividade: 'servico', atividade_confirmada: false });
    expect(res.body.boleto).toMatchObject({ atividade: 'servico', atividade_confirmada: false });
    empresa = { ...empresa, cnae_principal: '4781400' };
    const ok = await request(app).get('/api/v1/companies/c1/obligations/mei').set(auth);
    expect(ok.body).toMatchObject({ atividade: 'comercio', atividade_confirmada: true });
  });

  test('outra empresa (sem vínculo com o usuário): 403, sem ler vendas nem a empresa', async () => {
    const res = await request(app).get('/api/v1/companies/c2/obligations/mei').set(auth);
    expect(res.status).toBe(403);
    expect(resultado.faturamentoPorMes).not.toHaveBeenCalled();
    const leuEmpresa = db.query.mock.calls.some(([sql]) => /cnae_principal, cnaes/.test(String(sql)));
    expect(leuEmpresa).toBe(false);
  });

  test('404: empresa não encontrada', async () => {
    empresa = null;
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(auth);
    expect(res.status).toBe(404);
  });
});

describe('GET /companies/:id/obligations/das/preview (MEI)', () => {
  test('limite contra as vendas do ano, não contra companies.annual_revenue', async () => {
    const res = await request(app).get('/api/v1/companies/c1/obligations/das/preview').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.limit_check.annual_revenue).toBe(99000);
    expect(res.body.das.atividade).toBe('comercio');
  });

  test('activity_type do app continua mandando na atividade', async () => {
    const res = await request(app).get('/api/v1/companies/c1/obligations/das/preview?activity_type=both').set(auth);
    expect(res.body.das).toMatchObject({ atividade: 'ambos', icms: 1, iss: 5, atividade_confirmada: true });
  });

  test('CNAE incerto: das/preview e auto-preview avisam (atividade_confirmada false)', async () => {
    empresa = { ...empresa, cnae_principal: '1091102' };
    const res = await request(app).get('/api/v1/companies/c1/obligations/das/preview').set(auth);
    expect(res.body.das).toMatchObject({ atividade: 'servico', atividade_confirmada: false });
    const auto = await request(app).get('/api/v1/companies/c1/obligations/das/auto-preview').set(auth);
    expect(auto.body.das).toMatchObject({ atividade: 'servico', atividade_confirmada: false });
    expect(auto.body.das.aviso_atividade).toBe('O valor de ICMS ou ISS depende da atividade da loja. Confira no portal do MEI antes de pagar.');
  });
});

afterEach(() => resultado.faturamentoPorMes.mockClear());

// Revisão M8: a virada do ano pelo relógio (só o Date é falso; timers reais
// para o supertest), exercitando o padrão da rota, sem passar o ano à mão.
describe('virada do ano pelo relógio (São Paulo)', () => {
  const SO_DATE = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate',
    'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'];
  afterEach(() => jest.useRealTimers());
  // O token é assinado com o relógio falso (senão expira "no futuro").
  const authAgora = () => ({ Authorization: `Bearer ${jwt.sign({ id: 'u1', role: 'client' }, process.env.JWT_SECRET, { expiresIn: '1h' })}` });

  test('31/12/2026 23h30 em São Paulo (01/01 em UTC): ano de 2026, limite de R$ 81 mil', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-31T23:30:00-03:00'), doNotFake: SO_DATE });
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(authAgora());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ano: 2026, hoje: '2026-12-31' });
    expect(res.body.limite.valor).toBe(81000);
    const args = resultado.faturamentoPorMes.mock.calls[0][0];
    expect(args).toMatchObject({ de: '2026-01-01', ate: '2026-12-31' });
  });

  test('10/01/2027: boleto da competência dez/2026 (valores de 2026); limite pelo ano-calendário de 2027', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-10T12:00:00-03:00'), doNotFake: SO_DATE });
    const mei = await request(app).get('/api/v1/companies/c1/obligations/mei').set(authAgora());
    expect(mei.body.competencia).toEqual({ ano: 2026, mes: 12, vencimento: '2027-01-20' });
    expect(mei.body.boleto).toMatchObject({ ano: 2026, inss: 81.05, cbs_ibs: 0, total: 82.05, boleto_confirmado: true });
    expect(mei.body.limite.valor).toBe(110000);
    const prev = await request(app).get('/api/v1/companies/c1/obligations/das/preview').set(authAgora());
    expect(prev.body.das).toMatchObject({ ano: 2026, total: 82.05 });
    expect(prev.body.limit_check.annual_limit).toBe(110000);
    const auto = await request(app).get('/api/v1/companies/c1/obligations/das/auto-preview').set(authAgora());
    expect(auto.body.das).toMatchObject({ ano: 2026, total: 82.05 });
    expect(auto.body.due_date).toBe('2027-01-20');
  });

  test('10/02/2027: competência jan/2027, INSS a confirmar e CBS + IBS de R$ 1', async () => {
    jest.useFakeTimers({ now: new Date('2027-02-10T12:00:00-03:00'), doNotFake: SO_DATE });
    const mei = await request(app).get('/api/v1/companies/c1/obligations/mei').set(authAgora());
    expect(mei.body.boleto).toMatchObject({ ano: 2027, inss: null, cbs_ibs: 1, total: null, boleto_confirmado: false });
  });

  test('obrigação mensal que vence em jan/2027 sai com o boleto de 2026', async () => {
    empresa = { ...empresa, cnae_principal: '9602501' };
    const { generateMonthlyObligations } = require('../src/services/fiscalObligations');
    const obs = await generateMonthlyObligations('c1', '2027-01-15T12:00:00-03:00');
    expect(obs.find((o) => o.code === 'DAS_MEI').estimated_amount).toBe(86.05);
    const fev = await generateMonthlyObligations('c1', '2027-02-15T12:00:00-03:00');
    expect(fev.find((o) => o.code === 'DAS_MEI').estimated_amount).toBeNull();
  });

  test('DASN-SIMEI só em maio, com "prazo até 31/05"', async () => {
    const { generateMonthlyObligations } = require('../src/services/fiscalObligations');
    const abr = await generateMonthlyObligations('c1', '2027-04-15T12:00:00-03:00');
    expect(abr.find((o) => o.code === 'DASN_SIMEI')).toBeUndefined();
    const mai = await generateMonthlyObligations('c1', '2027-05-15T12:00:00-03:00');
    const dasn = mai.find((o) => o.code === 'DASN_SIMEI');
    expect(dasn.description).toContain('prazo até 31/05');
    expect(dasn.reference_period).toBe('2026');
  });

  test('01/01/2027 00h10 em São Paulo: ano de 2027, limite de R$ 110 mil', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-01T00:10:00-03:00'), doNotFake: SO_DATE });
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(authAgora());
    expect(res.body).toMatchObject({ ano: 2027, hoje: '2027-01-01' });
    expect(res.body.limite.valor).toBe(110000);
    const lim = await request(app).get('/api/v1/companies/c1/obligations/das/preview').set(authAgora());
    expect(lim.body.limit_check).toMatchObject({ ano: 2027, annual_limit: 110000 });
  });
});
