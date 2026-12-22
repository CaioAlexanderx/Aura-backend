// ============================================================
// AURA. — Troca: busca pelo número do cupom (21/12/2026) — Postgres real
//
// O cupom imprime "Venda: #545" (sales.sale_number). Antes, "#545" na busca
// da troca só casava com um pedaço do id (uuid) e trazia OUTRAS vendas cujo
// id tinha "545"; "545" ia para o texto livre e não achava a venda.
//
//   1. "#545" (order_number) acha só a venda 545, nunca a do id com "545"
//   2. "545" (q, texto livre) acha a venda 545
//   3. pedaço hex do id continua achando pelo id
//   4. número de 6+ dígitos vale para os dois (sale_number ou pedaço do id)
//   5. a resposta traz sale_number para o cartão mostrar o mesmo número
//   6. numeroDaVenda: só 1–9 dígitos, maior que zero
//
// Tudo numa transação revertida no afterAll.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;

const donoId = uuid();
const loja = uuid();
// a venda certa e uma venda cujo id contém "545"
const VENDA_545 = 'aaaaaaaa-0000-4000-8000-000000000001';
const VENDA_ID_COM_545 = 'bbbbbbbb-0000-4545-8000-000000000002';
const VENDA_123456 = 'cccccccc-0000-4000-8000-000000000003';
const VENDA_ID_COM_123456 = 'dddddddd-0000-4000-8000-000000123456';

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  db.connect.mockImplementation(async () => ({ query: (sql, params) => client.query(sql, params), release: () => {} }));

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Dono Troca')`,
    [donoId, `fixture-${donoId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $2, 'Fixture Loja Troca', 'negocio')`,
    [loja, donoId]
  );
  const venda = async (id, numero, total) => {
    await client.query(
      `INSERT INTO sales (id, company_id, total_amount, payment_method, status, seller_name, sale_number)
       VALUES ($1, $2, $3, 'debito', 'completed', 'Vendedor Teste', $4)`,
      [id, loja, total, numero]
    );
    await client.query(
      `INSERT INTO sale_items (sale_id, product_name_snapshot, quantity, unit_price, total_price)
       VALUES ($1, 'Capa de celular', 1, $2, $2)`,
      [id, total]
    );
  };
  await venda(VENDA_545, 545, 289.8);
  await venda(VENDA_ID_COM_545, 128, 50);
  await venda(VENDA_123456, 123456, 10);
  await venda(VENDA_ID_COM_123456, 77, 20);

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

async function buscar(params) {
  const qs = new URLSearchParams({ days: '90', limit: '50', ...params }).toString();
  const r = await request(app).get(`/companies/${loja}/pdv/sales-for-troca?${qs}`);
  expect(r.status).toBe(200);
  return r.body.filter((v) => v.origin_kind !== 'digital_order');
}
const ids = (rows) => rows.map((r) => r.id).sort();

describe('troca: busca pelo número do cupom', () => {
  test('"#545" acha só a venda 545 (antes trazia a venda do id com "545")', async () => {
    const rows = await buscar({ order_number: '#545' });
    expect(ids(rows)).toEqual([VENDA_545]);
    expect(Number(rows[0].sale_number)).toBe(545);
  });

  test('"545" no texto livre acha a venda 545', async () => {
    const rows = await buscar({ q: '545' });
    expect(ids(rows)).toEqual([VENDA_545]);
  });

  test('"#545" no texto livre também acha', async () => {
    expect(ids(await buscar({ q: '#545' }))).toEqual([VENDA_545]);
  });

  test('pedaço hex do id continua achando pelo id', async () => {
    expect(ids(await buscar({ order_number: '#bbbbbbbb' }))).toEqual([VENDA_ID_COM_545]);
  });

  test('número de 6+ dígitos vale para sale_number e para pedaço do id', async () => {
    expect(ids(await buscar({ order_number: '123456' }))).toEqual([VENDA_123456, VENDA_ID_COM_123456].sort());
  });

  test('texto livre de sempre (vendedor, produto) segue igual', async () => {
    expect(ids(await buscar({ q: 'capa de celular' })).length).toBe(4);
  });

  test('a lista sem filtro traz sale_number em cada venda', async () => {
    const rows = await buscar({});
    const v = rows.find((r) => r.id === VENDA_545);
    expect(Number(v.sale_number)).toBe(545);
  });
});

describe('numeroDaVenda', () => {
  const { numeroDaVenda } = require('../src/routes/pdv');
  test('só 1–9 dígitos, maior que zero', () => {
    expect(numeroDaVenda('545')).toBe(545);
    expect(numeroDaVenda(' 0545 ')).toBe(545);
    expect(numeroDaVenda('0')).toBeNull();
    expect(numeroDaVenda('2d7c106c')).toBeNull();
    expect(numeroDaVenda('1234567890')).toBeNull();
    expect(numeroDaVenda('')).toBeNull();
    expect(numeroDaVenda(null)).toBeNull();
  });
});
