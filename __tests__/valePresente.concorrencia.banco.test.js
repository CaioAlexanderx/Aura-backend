// ============================================================
// AURA. — Dois caixas, o mesmo vale-presente — Postgres real (22/12/2026)
//
// Duas vendas ao mesmo tempo, em duas conexões de verdade, não gastam o mesmo
// saldo: a baixa trava a linha do vale na transação da venda. Aqui os dados
// são gravados (é preciso mais de uma conexão) e apagados no fim.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const mockDono = uuid();
jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: mockDono, role: 'client' }; next(); },
  requireCompanyAccess: () => (_req, _res, next) => next(),
  requirePlan: () => (_req, _res, next) => next(),
  requireRole: () => (_req, _res, next) => next(),
}));
jest.mock('../src/config/database', () => {
  const query = jest.fn();
  return { query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() };
});

const express = require('express');
const request = require('supertest');
const { CONN } = require('./helpers/bancoRevertido');
const db = require('../src/config/database');
const vale = require('../src/services/valePresente');

jest.setTimeout(60000);
const loja = uuid(); const blusa = uuid();
let pool; let app;
const q = async (sql, params) => (await pool.query(sql, params)).rows;

async function limpar() {
  for (const sql of [
    'DELETE FROM vale_presente_movimentos WHERE company_id = $1', 'DELETE FROM vale_presente_pagamentos WHERE company_id = $1',
    'DELETE FROM vales_presente WHERE company_id = $1', 'DELETE FROM sale_payments WHERE company_id = $1',
    'DELETE FROM transactions WHERE company_id = $1', 'DELETE FROM stock_movements WHERE company_id = $1',
    'DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE company_id = $1)', 'DELETE FROM sales WHERE company_id = $1',
    'DELETE FROM products WHERE company_id = $1', 'DELETE FROM companies WHERE id = $1',
  ]) await pool.query(sql, [loja]).catch(() => {});
  await pool.query('DELETE FROM users WHERE id = $1', [mockDono]).catch(() => {});
}

beforeAll(async () => {
  for (const m of ['log', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 10 });
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [mockDono, `fx-${mockDono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $2, 'Loja Teste', 'essencial')`, [loja, mockDono]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1, $2, 'Blusa', 60, 20, 500)`, [blusa, loja]);
  app = express();
  app.use(express.json());
  app.use('/c/:id', require('../src/middleware/auth').requireAuth);
  app.use('/c/:id/pdv', require('../src/routes/pdv'));
  app.use('/c/:id/sales', require('../src/routes/sales'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
});
afterAll(async () => { await new Promise((r) => setTimeout(r, 200)); await limpar(); await pool.end(); });
beforeEach(() => vale._resetCache());

const vender = (corpo, chave) => request(app).post(`/c/${loja}/pdv/sale`).set(chave ? { 'Idempotency-Key': chave } : {}).send(corpo);
const novo = async (valor) => {
  const r = await vender({ items: [], vales_presente: [{ valor }], payment_method: 'pix' });
  return { ...r.body.vale_presente.vendidos[0], saleId: r.body.sale.id };
};
const compra = (codigo, valor) => ({ items: [{ product_id: blusa, quantity: 1, unit_price: valor }], payments: [{ method: 'vale_presente', value: valor, codigo }] });
const saldo = async (v) => Number((await q(
  `SELECT SUM(m.valor)::float AS s FROM vale_presente_movimentos m JOIN vales_presente v ON v.id = m.vale_id WHERE v.sale_id = $1`, [v.saleId]))[0].s);

test('6 vendas de R$ 60 ao mesmo tempo num vale de R$ 100: passa uma só, o saldo nunca fica negativo', async () => {
  const v = await novo(100);
  const rs = await Promise.all(Array.from({ length: 6 }, () => vender(compra(v.codigo, 60))));
  expect(rs.map((r) => r.status).sort()).toEqual([201, 422, 422, 422, 422, 422]);
  for (const r of rs.filter((x) => x.status !== 201)) expect([r.body.code, r.body.saldo]).toEqual(['VALE_SALDO_INSUFICIENTE', 40]);
  expect(await saldo(v)).toBe(40);
  // as recusadas não deixaram venda nem baixa de estoque
  const [{ n }] = await q(`SELECT COUNT(*)::int AS n FROM sales WHERE company_id = $1 AND payment_method = 'vale_presente' OR id IN (SELECT sale_id FROM vale_presente_movimentos WHERE company_id = $1 AND tipo = 'uso')`, [loja]);
  expect(n).toBe(1);
  expect((await q('SELECT stock_qty::float AS e FROM products WHERE id = $1', [blusa]))[0].e).toBe(499);
});

test('o mesmo clique duas vezes (mesma chave): uma venda, uma baixa', async () => {
  const v = await novo(100);
  const chave = uuid();
  const [a, b] = await Promise.all([vender(compra(v.codigo, 30), chave), vender(compra(v.codigo, 30), chave)]);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.body.sale.id).toBe(b.body.sale.id);
  expect(await saldo(v)).toBe(70);
});

test('usar e estornar a venda do vale ao mesmo tempo: um dos dois perde, nunca os dois passam', async () => {
  const v = await novo(50);
  const [uso, estorno] = await Promise.all([
    vender(compra(v.codigo, 50)),
    request(app).post(`/c/${loja}/sales/${v.saleId}/cancel`).send({ reason: 'teste' }),
  ]);
  expect([uso.status === 201, estorno.status === 200].filter(Boolean)).toHaveLength(1);
  expect(await saldo(v)).toBe(0);
});

test('a trava do banco: o saldo só anda por movimento, e o código não se repete', async () => {
  const v = await novo(20);
  const [{ id, codigo }] = await q('SELECT id, codigo FROM vales_presente WHERE sale_id = $1', [v.saleId]);
  await expect(q(`INSERT INTO vales_presente (company_id, codigo, valor_inicial, valido_ate, sale_id) VALUES ($1, $2, 10, CURRENT_DATE, $3)`, [loja, codigo, v.saleId]))
    .rejects.toMatchObject({ code: '23505' });
  await expect(q(`INSERT INTO vale_presente_movimentos (company_id, vale_id, tipo, valor, sale_id) VALUES ($1, $2, 'uso', 10, $3)`, [loja, id, v.saleId]))
    .rejects.toMatchObject({ code: '23514' }); // uso é sempre negativo
});
