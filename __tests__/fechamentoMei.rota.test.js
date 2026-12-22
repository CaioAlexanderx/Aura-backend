// ============================================================
// AURA. — GET /companies/:id/mei/fechamento (F1-5) — rota com banco simulado
//
// O total do mês vem de resultadoDoPeriodo.faturamentoPorMes (simulado) e
// as vendas da consulta do serviço (db.query simulado). O banco real está
// em fechamentoMei.banco.test.js.
// ============================================================
'use strict';

jest.mock('../src/services/resultadoDoPeriodo', () => {
  const real = jest.requireActual('../src/services/resultadoDoPeriodo');
  return { ...real, faturamentoPorMes: jest.fn(async () => ({ por_mes: new Array(12).fill(0).map((_, i) => (i === 0 ? 150 : 0)), faturamento: 150 })) };
});

const request = require('supertest');
const jwt = require('jsonwebtoken');

const token = jwt.sign({ id: 'u1', role: 'client' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const auth = { Authorization: `Bearer ${token}` };

let app;
let db;
let empresa;

beforeAll(() => {
  ({ app } = require('../src/index'));
  db = require('../src/config/database');
});

beforeEach(() => {
  empresa = { id: 'c1', tax_regime: 'mei', cnae_principal: '4781400', cnaes: null, opening_date: null };
  db.query.mockReset();
  db.query.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (/owner_id = \$2/.test(s)) {
      return { rows: params[0] === 'c1' && params[1] === 'u1' ? [{ role: 'owner', is_sandbox: false }] : [] };
    }
    if (/cnae_principal, cnaes/.test(s)) return { rows: empresa ? [empresa] : [] };
    if (/nfse_automatica/.test(s)) {
      const ano = String(params[1]).slice(0, 4);
      return {
        rows: [
          { mes: `${ano}-01`, total: '100.00', bruto_itens: '100', bruto_servico: '0', com_nota: true, para_empresa: false },
          { mes: `${ano}-01`, total: '50.00', bruto_itens: '50', bruto_servico: '50', com_nota: false, para_empresa: true },
        ],
      };
    }
    return { rows: [] };
  });
});

describe('GET /companies/:id/mei/fechamento', () => {
  test('200: meses em centavos, a conta fecha', async () => {
    const res = await request(app).get('/api/v1/companies/c1/mei/fechamento?ano=2026').set(auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ e_mei: true, ano: 2026, unidade: 'centavos' });
    expect(res.body.meses).toHaveLength(12);
    const jan = res.body.meses[0];
    expect(jan).toMatchObject({ total: 15000, vendas: 2 });
    expect(jan.com_nota).toEqual({ total: 10000, vendas: 1, mercadoria: 10000, servico: 0 });
    expect(jan.sem_nota).toEqual({ total: 5000, vendas: 1, pf: { total: 0, mercadoria: 0, servico: 0 }, empresa: 5000 });
    expect(jan.para_empresa).toEqual({ total: 5000, vendas: 1, com_nota: 0 });
  });

  test('loja fora do MEI: 200 com e_mei false e nenhum número', async () => {
    empresa = { ...empresa, tax_regime: 'simples_nacional' };
    const res = await request(app).get('/api/v1/companies/c1/mei/fechamento').set(auth);
    expect(res.status).toBe(200);
    expect(res.body.e_mei).toBe(false);
    expect(res.body.meses).toBeUndefined();
  });

  test('ano inválido: 400', async () => {
    const res = await request(app).get('/api/v1/companies/c1/mei/fechamento?ano=abc').set(auth);
    expect(res.status).toBe(400);
  });

  test('empresa de outro dono: 403', async () => {
    const res = await request(app).get('/api/v1/companies/c2/mei/fechamento').set(auth);
    expect(res.status).toBe(403);
  });
});
