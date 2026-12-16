// ============================================================
// Limite de clientes por empresa (companies.customer_limit) -- sobrepoe o plano
//   1. helper: sem override = plano; override > 0 vale; invalido cai no plano
//   2. POST /customers: Essencial barra o 1001o; com override 3000 deixa criar
//   3. multi-CNPJ: vale o limite da empresa principal do grupo
//   4. migration pendente (42703) = plano
//   5. GET /customers e GET /me/customers mostram o limite efetivo
//   6. migration 488 aditiva
// Banco mockado (tests/jest.setup.js), SQL inspecionado por regex.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.user = req.user || { id: 'u1', plan: 'essencial' }; next(); },
  requireCompanyAccess: () => (req, res, next) => next(),
  requirePlan: () => (req, res, next) => next(),
  requireRole: () => (req, res, next) => next(),
}));
jest.mock('../src/services/matconProfessionals', () => ({
  attachProfessionalsToCustomers: jest.fn(async () => {}),
}));

const db = require('../src/config/database');
const customersRouter = require('../src/routes/customers');
const meRouter = require('../src/routes/meAggregates');
const { limiteDeClientes, limiteDeClientesDaEmpresa } = require('../src/services/limiteDeClientes');

const CO_A = '11111111-1111-4111-8111-111111111111';
const CO_B = '22222222-2222-4222-8222-222222222222';

const app = express();
app.use(express.json());
app.use('/companies/:id/customers', (req, res, next) => { req.user = { id: 'u1', plan: 'essencial' }; next(); });
app.use('/companies/:id/customers', customersRouter);
app.use('/me', (req, res, next) => { req.user = { id: 'u1', plan: 'essencial' }; next(); });
app.use('/me', meRouter);

const ownerScope = (sql) => /owner_id = \(SELECT owner_id FROM companies WHERE id = \$1\)/.test(sql);
const leLimite = (sql) => /SELECT id, is_primary, customer_limit FROM companies/.test(sql);

// empresas: [{id, is_primary, customer_limit}]; existentes = clientes ja cadastrados
function mockBanco({ empresas, existentes, erroLimite = null }) {
  db.query.mockImplementation(async (sql, params) => {
    if (ownerScope(sql)) return { rows: empresas.map(e => ({ id: e.id })) };
    if (leLimite(sql)) {
      if (erroLimite) throw erroLimite;
      return { rows: empresas.filter(e => params[0].includes(e.id)) };
    }
    if (/SELECT COUNT\(\*\) AS total FROM customers/.test(sql)) return { rows: [{ total: String(existentes) }] };
    if (/INSERT INTO customers/.test(sql)) return { rows: [{ id: 'novo', name: 'Cliente' }] };
    if (/FROM company_members|FROM companies c/.test(sql)) {
      return { rows: empresas.map(e => ({ ...e, legal_name: 'X', trade_name: 'X', created_at: new Date('2026-01-01') })) };
    }
    return { rows: [{ total: '0' }] };
  });
}
const postar = () => request(app).post(`/companies/${CO_A}/customers`).send({ name: 'Cliente' });

beforeEach(() => { jest.resetAllMocks(); });

describe('limiteDeClientes (helper)', () => {
  it('sem override vale o plano', () => {
    expect(limiteDeClientes({ plan: 'essencial' })).toBe(1000);
    expect(limiteDeClientes({ plan: 'trial', customerLimit: null })).toBe(1000);
    expect(limiteDeClientes({ plan: 'negocio' })).toBe(5000);
    expect(limiteDeClientes({ plan: 'expansao' })).toBe(999999);
    expect(limiteDeClientes({ plan: 'personalizado' })).toBe(999999);
    expect(limiteDeClientes({})).toBe(1000);
  });
  it('override positivo manda, para cima ou para baixo', () => {
    expect(limiteDeClientes({ plan: 'essencial', customerLimit: 3000 })).toBe(3000);
    expect(limiteDeClientes({ plan: 'negocio', customerLimit: '200' })).toBe(200);
  });
  it('override zero, negativo ou lixo cai no plano', () => {
    expect(limiteDeClientes({ plan: 'essencial', customerLimit: 0 })).toBe(1000);
    expect(limiteDeClientes({ plan: 'essencial', customerLimit: -5 })).toBe(1000);
    expect(limiteDeClientes({ plan: 'essencial', customerLimit: 'abc' })).toBe(1000);
  });
  it('migration pendente (42703) = plano', async () => {
    const e = new Error('column "customer_limit" does not exist'); e.code = '42703';
    db.query.mockRejectedValue(e);
    expect(await limiteDeClientesDaEmpresa({ plan: 'essencial', companyId: CO_A, companyIds: [CO_A] })).toBe(1000);
  });
});

describe('POST /customers — limite por empresa', () => {
  it('sem override: Essencial barra o 1001o com o limite do plano', async () => {
    mockBanco({ empresas: [{ id: CO_A, is_primary: true, customer_limit: null }], existentes: 1000 });
    const r = await postar();
    expect(r.status).toBe(403);
    expect(r.body.limit).toBe(1000);
    expect(r.body.current).toBe(1000);
  });
  it('override 3000 no Essencial deixa criar o 1001o', async () => {
    mockBanco({ empresas: [{ id: CO_A, is_primary: true, customer_limit: 3000 }], existentes: 1000 });
    const r = await postar();
    expect(r.status).toBe(201);
  });
  it('override 3000 barra no 3001o, com 3000 na mensagem', async () => {
    mockBanco({ empresas: [{ id: CO_A, is_primary: true, customer_limit: 3000 }], existentes: 3000 });
    const r = await postar();
    expect(r.status).toBe(403);
    expect(r.body.limit).toBe(3000);
    expect(r.body.error).toContain('3000');
  });
  it('multi-CNPJ: vale o override da empresa principal, mesmo criando na filial', async () => {
    mockBanco({
      empresas: [
        { id: CO_A, is_primary: false, customer_limit: null },
        { id: CO_B, is_primary: true, customer_limit: 3000 },
      ],
      existentes: 1500, // soma das duas lojas
    });
    const r = await postar();
    expect(r.status).toBe(201);
  });
  it('multi-CNPJ: override so na filial nao vale; a principal sem valor = plano', async () => {
    mockBanco({
      empresas: [
        { id: CO_A, is_primary: false, customer_limit: 3000 },
        { id: CO_B, is_primary: true, customer_limit: null },
      ],
      existentes: 1500,
    });
    const r = await postar();
    expect(r.status).toBe(403);
    expect(r.body.limit).toBe(1000);
  });
  it('coluna ainda nao existe (42703): segue o plano', async () => {
    const e = new Error('column does not exist'); e.code = '42703';
    mockBanco({ empresas: [{ id: CO_A, is_primary: true }], existentes: 1000, erroLimite: e });
    const r = await postar();
    expect(r.status).toBe(403);
    expect(r.body.limit).toBe(1000);
  });
});

describe('listagens mostram o limite efetivo', () => {
  it('GET /customers devolve plan_limit do override', async () => {
    mockBanco({ empresas: [{ id: CO_A, is_primary: true, customer_limit: 3000 }], existentes: 0 });
    const r = await request(app).get(`/companies/${CO_A}/customers`);
    expect(r.status).toBe(200);
    expect(r.body.plan_limit).toBe(3000);
  });
  it('GET /me/customers devolve plan_limit do override da principal', async () => {
    mockBanco({
      empresas: [
        { id: CO_B, is_primary: true, customer_limit: 3000 },
        { id: CO_A, is_primary: false, customer_limit: null },
      ],
      existentes: 0,
    });
    const r = await request(app).get('/me/customers');
    expect(r.status).toBe(200);
    expect(r.body.plan_limit).toBe(3000);
  });
});

describe('migration 488', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '488_companies_customer_limit.sql'), 'utf8');
  it('e aditiva e idempotente', () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS customer_limit integer/);
    expect(sql).toMatch(/CHECK \(customer_limit IS NULL OR customer_limit > 0\)/);
    expect(sql).not.toMatch(/CONCURRENTLY|DROP TABLE|\bSET LOCAL\b|\bSET SESSION\b/i);
  });
});
