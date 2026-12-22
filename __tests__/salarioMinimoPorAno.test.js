// ============================================================
// AURA. — Salário mínimo pelo ano, da TABELA do MEI (services/meiAnual.js)
//
// O piso do pró-labore e a prévia da guia GPS tinham R$ 1.518 fixo. Agora
// vêm da mesma tabela por ano do F1-1, pelo ano da competência. Ano com o
// salário ainda não confirmado (null) usa o último confirmado antes dele,
// marcado como não confirmado: nunca um número inventado.
// ============================================================
'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const M = require('../src/services/meiAnual');

describe('salarioMinimoDoAno', () => {
  test('2026: o valor da própria linha (1.621), confirmado', () => {
    expect(M.salarioMinimoDoAno(2026)).toEqual({ valor: 1621, ano_da_tabela: 2026, confirmado: true });
  });

  test('2027 na tabela de hoje (salário null): o de 2026, marcado como não confirmado', () => {
    expect(M.TABELA[2027].salario_minimo).toBeNull();
    expect(M.salarioMinimoDoAno(2027)).toEqual({ valor: 1621, ano_da_tabela: 2026, confirmado: false });
  });

  test('2026 e 2027 pegam cada um o seu valor quando os dois estão na tabela', () => {
    const tabela = { 2026: { salario_minimo: 1621 }, 2027: { salario_minimo: 1700 } };
    expect(M.salarioMinimoDoAno(2026, tabela)).toEqual({ valor: 1621, ano_da_tabela: 2026, confirmado: true });
    expect(M.salarioMinimoDoAno(2027, tabela)).toEqual({ valor: 1700, ano_da_tabela: 2027, confirmado: true });
  });

  test('ano fora da tabela segue anoDaTabela: depois, o último; antes ou inválido, o primeiro', () => {
    const tabela = { 2026: { salario_minimo: 1621 }, 2027: { salario_minimo: 1700 } };
    expect(M.salarioMinimoDoAno(2031, tabela).valor).toBe(1700);
    expect(M.salarioMinimoDoAno(2024, tabela).valor).toBe(1621);
    expect(M.salarioMinimoDoAno('x', tabela).valor).toBe(1621);
  });
});

describe('GET /obligations/gps/pdf sem pró-labore lançado nem valor fixo', () => {
  const token = jwt.sign({ id: 'u1', role: 'client', plan: 'negocio' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  let app;
  let db;

  beforeAll(() => {
    ({ app } = require('../src/index'));
    db = require('../src/config/database');
  });

  beforeEach(() => {
    db.query.mockReset();
    db.query.mockImplementation(async (sql, params = []) => {
      const s = String(sql);
      if (/owner_id = \$2/.test(s)) return { rows: params[0] === 'c1' && params[1] === 'u1' ? [{ role: 'owner', is_sandbox: false }] : [] };
      if (/FROM companies WHERE id=\$1/.test(s)) return { rows: [{ legal_name: 'Loja Teste', trade_name: '', cnpj: '', tax_regime: 'simples_nacional' }] };
      return { rows: [] };
    });
  });

  afterEach(() => jest.restoreAllMocks());

  test('usa o salário mínimo do ano da competência (2026 e 2027 cada um o seu)', async () => {
    const espiao = jest.spyOn(M, 'salarioMinimoDoAno').mockImplementation((ano) => ({ valor: ano === 2027 ? 1700 : 1621, ano_da_tabela: ano, confirmado: true }));
    const de2026 = await request(app).get('/api/v1/companies/c1/obligations/gps/pdf?month=2026-12').set({ Authorization: `Bearer ${token}` });
    expect(de2026.status).toBe(200);
    expect(de2026.text).toContain('1.621,00');
    const de2027 = await request(app).get('/api/v1/companies/c1/obligations/gps/pdf?month=2027-01').set({ Authorization: `Bearer ${token}` });
    expect(de2027.status).toBe(200);
    expect(de2027.text).toContain('1.700,00');
    expect(espiao.mock.calls.map((c) => c[0])).toEqual([2026, 2027]);
  });

  test('sem espião: 2026 sai com R$ 1.621, não mais o 1.518 fixo', async () => {
    const res = await request(app).get('/api/v1/companies/c1/obligations/gps/pdf?month=2026-06').set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    expect(res.text).toContain('1.621,00');
    expect(res.text).not.toContain('1.518,00');
  });
});
