// ============================================================
// AURA. — GET /companies/:id/obligations/mei e das/preview (F1-1)
//
// Rotas com o banco simulado: a empresa sai da consulta de companies e o
// faturamento do ano vem de resultadoDoPeriodo (simulado aqui; o banco real
// está em meiAnual.banco.test.js).
// ============================================================
'use strict';

jest.mock('../src/services/resultadoDoPeriodo', () => ({
  resultadoDoPeriodo: jest.fn(async () => ({ faturamento: 99000 })),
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
  db.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (/cnae_principal, cnaes/.test(s)) return { rows: empresa ? [empresa] : [] };
    return { rows: [{ role: 'owner' }] };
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
    // Ano-calendário: de 1º de janeiro do ano de São Paulo, só esta empresa.
    const args = resultado.resultadoDoPeriodo.mock.calls[0][0];
    expect(args.empresas).toEqual(['c1']);
    expect(args.de).toBe(`${res.body.ano}-01-01`);
    expect(args.ate).toBe(res.body.hoje);
  });

  test('loja fora do MEI: números do ano, sem faturamento', async () => {
    empresa = { ...empresa, tax_regime: 'simples_nacional' };
    const res = await request(app).get('/api/v1/companies/c1/obligations/mei').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ e_mei: false, faturamento_do_ano: null, situacao: null });
    expect(resultado.resultadoDoPeriodo).not.toHaveBeenCalled();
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
    expect(res.body.das).toMatchObject({ atividade: 'ambos', icms: 1, iss: 5 });
  });
});

afterEach(() => resultado.resultadoDoPeriodo.mockClear());
