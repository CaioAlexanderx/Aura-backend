// ============================================================
// AURA. — Comanda (511): venda de verdade e envio simultaneo — Postgres real
//
//   1. a comanda com um item cancelado vira venda pelo POST /pdv/sale (o
//      caminho de sempre do Caixa, app antigo: carrinho montado do GET, sem
//      comanda_item_ids): a venda tem so os itens valendo, o total nao conta
//      o cancelado, o cancelado fica sem sale_id e a comanda fecha
//   2. app novo pedindo o cancelado pelo id: 409 COMANDA_ITEM_CANCELLED e
//      nenhuma venda fica gravada
//   3. duas requisicoes AO MESMO TEMPO com a mesma chave, em duas conexoes:
//      um lancamento so, e as duas respostas falam da mesma comanda
//
// Precisa de COMMIT de verdade (duas conexoes), como o
// pdv.vendaRapida.banco: fixtures com uuid proprio, apagadas no fim.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let app;

const donoId = uuid();
const companyId = uuid();
const base = `/companies/${companyId}/comandas`;

async function limpar() {
  const q = (sql) => pool.query(sql, [companyId]).catch(() => {});
  await q(`DELETE FROM pdv_comanda_envios WHERE company_id = $1`);
  await q(`UPDATE pdv_comandas SET sale_id = NULL WHERE company_id = $1`);
  await q(`DELETE FROM pdv_comanda_items WHERE company_id = $1`);
  await q(`DELETE FROM sale_payments WHERE sale_id IN (SELECT id FROM sales WHERE company_id = $1)`);
  await q(`DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE company_id = $1)`);
  await q(`DELETE FROM transactions WHERE company_id = $1`);
  await q(`DELETE FROM sales WHERE company_id = $1`);
  await q(`DELETE FROM pdv_comandas WHERE company_id = $1`);
  // O resto que a venda grava (trial, avisos etc.) sai junto com a empresa.
  await q(`DELETE FROM companies WHERE id = $1`);
  await pool.query(`DELETE FROM users WHERE id = $1`, [donoId]).catch(() => {});
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 6 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  require('../src/services/comandaSaleHooks')._resetCache();
  require('../src/routes/comandas')._resetCache();

  await limpar();
  await pool.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Dono Comanda')`,
    [donoId, `fixture-${donoId}@example.test`]
  );
  await pool.query(
    `INSERT INTO companies (id, owner_id, legal_name, pdv_settings) VALUES ($1, $2, 'Fixture Adega Venda', '{"comanda_enabled": true}'::jsonb)`,
    [companyId, donoId]
  );

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
});

afterAll(async () => {
  if (pool) {
    await limpar();
    await pool.end();
  }
});

const COPAO = { name: 'Copão Gin + Energético', unit: 'un', quantity: 2, unit_price: 25 };
const DOSE  = { name: 'Dose Whisky', quantity: 1, unit_price: 18.5 };
const AGUA  = { name: 'Água', quantity: 1, unit_price: 5 };

// O que o Caixa faz ao cobrar: o carrinho e o que o GET da comanda devolve.
function carrinhoDa(comanda) {
  return comanda.items.map((i) => ({ quantity: i.quantity, unit_price: i.unit_price, product_name_snapshot: i.name }));
}

describe('comanda com item cancelado vira venda (POST /pdv/sale)', () => {
  test('1. app antigo, cobrar tudo: venda so com os itens valendo; o cancelado fica fora', async () => {
    const a = await request(app).post(`${base}/7/items`).send({ items: [COPAO, DOSE, AGUA] });
    expect(a.status).toBe(201);
    const dose = a.body.comanda.items.find((i) => i.name === 'Dose Whisky');
    expect((await request(app).delete(`${base}/7/items/${dose.id}`)).status).toBe(200);

    const { body: { comanda } } = await request(app).get(`${base}/7`);
    expect(comanda).toMatchObject({ items_count: 2, subtotal: 55 });

    const v = await request(app).post(`/companies/${companyId}/pdv/sale`)
      .send({ items: carrinhoDa(comanda), payment_method: 'pix', comanda_id: comanda.id });
    expect(v.status).toBe(201);
    const saleId = (v.body.sale || v.body).id;

    const { rows: [sale] } = await pool.query(`SELECT total_amount, comanda_id FROM sales WHERE id = $1`, [saleId]);
    expect(Number(sale.total_amount)).toBe(55);
    expect(sale.comanda_id).toBe(comanda.id);
    const { rows: itens } = await pool.query(
      `SELECT product_name_snapshot AS nome FROM sale_items WHERE sale_id = $1`, [saleId]
    );
    // Ordem dos dois lados no JS: a collation do banco do CI põe "Água" antes.
    expect(itens.map((i) => i.nome).sort()).toEqual(['Copão Gin + Energético', 'Água'].sort());

    const { rows: linhas } = await pool.query(
      `SELECT name, sale_id, cancelled_at FROM pdv_comanda_items WHERE comanda_id = $1 ORDER BY seq`, [comanda.id]
    );
    expect(linhas.find((l) => l.name === 'Dose Whisky')).toMatchObject({ sale_id: null });
    expect(linhas.find((l) => l.name === 'Dose Whisky').cancelled_at).not.toBeNull();
    expect(linhas.filter((l) => l.sale_id === saleId)).toHaveLength(2);
    const { rows: [c] } = await pool.query(`SELECT status FROM pdv_comandas WHERE id = $1`, [comanda.id]);
    expect(c.status).toBe('closed');
  });

  test('2. app novo pedindo o cancelado pelo id: 409 e nenhuma venda gravada', async () => {
    const a = await request(app).post(`${base}/8/items`).send({ items: [COPAO, DOSE] });
    const [copao, dose] = a.body.comanda.items;
    await request(app).post(`${base}/8/items/${dose.id}/cancel`).send({ reason: 'Saiu errado' });
    const antes = (await pool.query(`SELECT COUNT(*)::int AS n FROM sales WHERE company_id = $1`, [companyId])).rows[0].n;

    const v = await request(app).post(`/companies/${companyId}/pdv/sale`).send({
      items: [
        { quantity: 2, unit_price: 25, product_name_snapshot: copao.name },
        { quantity: 1, unit_price: 18.5, product_name_snapshot: dose.name },
      ],
      payment_method: 'pix', comanda_id: a.body.comanda.id, comanda_item_ids: [copao.id, dose.id],
    });
    expect(v.status).toBe(409);
    expect(v.body.code).toBe('COMANDA_ITEM_CANCELLED');
    const depois = (await pool.query(`SELECT COUNT(*)::int AS n FROM sales WHERE company_id = $1`, [companyId])).rows[0].n;
    expect(depois).toBe(antes);
  });
});

describe('reenvio simultaneo com a mesma chave', () => {
  test('3. duas conexoes ao mesmo tempo: um lancamento so', async () => {
    const k = uuid();
    const mandar = () => request(app).post(`${base}/9/items`).set('Idempotency-Key', k).send({ items: [COPAO, AGUA] });
    const [a, b] = await Promise.all([mandar(), mandar()]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.comanda.id).toBe(b.body.comanda.id);
    const repetida = a.status === 200 ? a : b;
    expect(repetida.body).toMatchObject({ repeated: true, added: 2 });
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM pdv_comanda_items WHERE comanda_id = $1`, [a.body.comanda.id]
    );
    expect(rows[0].n).toBe(2);
  });
});
