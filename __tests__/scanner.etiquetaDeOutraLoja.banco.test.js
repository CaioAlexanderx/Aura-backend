// ============================================================
// AURA. — Bipe da etiqueta de outra loja do grupo (24/12/2026) — Postgres real
//
// Caso Finesse: duas lojas do mesmo grupo com estoque separado e cadastro
// proprio. A peca chega no Caixa com a etiqueta da outra loja e o bipe dizia
// "nao achei", mesmo com o produto e a variante cadastrados ali.
//
// O que este arquivo trava:
//   1. a etiqueta da outra loja acha o produto e a variante DESTA loja, com
//      preco e estoque desta loja (nunca o produto da outra)
//   2. sem variante igual, volta o produto com as variantes (seletor aberto)
//   3. na duvida (nome repetido, produto simples com outro preco) segue 404
//   4. master_sku manda no nome; empresa de fora do grupo nunca entra
//   5. o codigo da propria loja continua ganhando, sem a marca nova
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, res, next) => next(),
  requireCompanyAccess: () => (req, res, next) => next(),
  requirePlan: () => (req, res, next) => next(),
  requireRole: () => (req, res, next) => next(),
}));

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let app;
const userId = uuid();
const loja = uuid();
const irma = uuid();
const deFora = uuid();
const ids = {};

async function produto(companyId, nome, { price = 100, stock = 3, barcode = null, master = null, ativo = true } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO products (company_id, name, price, stock_qty, barcode, master_sku, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [companyId, nome, price, stock, barcode, master, ativo]
  );
  return rows[0].id;
}
async function variante(pid, attrs, { barcode = null, stock = 2 } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO product_variants (product_id, sku_suffix, stock_qty, barcode) VALUES ($1, $2, $3, $4) RETURNING id`,
    [pid, Object.values(attrs).join('-'), stock, barcode]
  );
  for (const [k, v] of Object.entries(attrs)) {
    await pool.query(
      `INSERT INTO product_variant_values (variant_id, attribute_name, value) VALUES ($1, $2, $3)`, [rows[0].id, k, v]
    );
  }
  return rows[0].id;
}
const bipar = (empresa, code) => request(app).get(`/companies/${empresa}/pdv/scan/${code}`);

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 4 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));

  await pool.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Etiqueta')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await pool.query(`INSERT INTO companies (id, owner_id, legal_name) VALUES ($1, $2, 'Loja Fixture'), ($3, $2, 'Fora Fixture')`, [loja, userId, deFora]);
  await pool.query(
    `INSERT INTO companies (id, owner_id, legal_name, billing_owner_company_id) VALUES ($1, $2, 'Irma Fixture', $3)`,
    [irma, userId, loja]
  );

  // Mesmo vestido nas duas lojas: codigo e preco proprios, nome com espaco e
  // caixa diferentes, atributos em outra ordem.
  ids.vestido = await produto(loja, 'Vestido Longo Festa', { price: 199 });
  ids.rosaM = await variante(ids.vestido, { Cor: 'Rosa', Tamanho: 'M' }, { barcode: '2000000000015', stock: 4 });
  ids.rosaG = await variante(ids.vestido, { Cor: 'Rosa', Tamanho: 'G' }, { barcode: '2000000000022' });
  const vIrma = await produto(irma, ' vestido  longo festa ', { price: 210 });
  await variante(vIrma, { Tamanho: 'M', Cor: 'rosa' }, { barcode: '2100000000014', stock: 9 });
  await variante(vIrma, { Tamanho: 'P', Cor: 'Azul' }, { barcode: '2100000000021' });

  // Nome repetido na loja: nao da para saber qual.
  await produto(loja, 'Blusa'); await produto(loja, 'Blusa');
  await produto(irma, 'Blusa', { barcode: '2100000000038' });

  // Simples: mesmo preco casa; preco diferente nao.
  ids.cinto = await produto(loja, 'Cinto', { price: 50 });
  await produto(irma, 'Cinto', { price: 50, barcode: '2100000000045' });
  await produto(loja, 'Vale presente', { price: 100 });
  await produto(irma, 'Vale presente', { price: 120, barcode: '2100000000052' });

  // master_sku manda no nome.
  ids.master = await produto(loja, 'Saia midi', { price: 80, master: 'M-1' });
  await produto(loja, 'Saia', { price: 90 });
  await produto(irma, 'Saia', { price: 90, master: 'M-1', barcode: '2100000000069' });

  // Fora do grupo, e inativo na loja.
  await produto(deFora, 'Cinto', { price: 50, barcode: '2200000000012' });
  await produto(loja, 'Lenco', { price: 10, ativo: false });
  await produto(irma, 'Lenco', { price: 10, barcode: '2100000000076' });

  app = express();
  app.use(express.json());
  app.use('/companies/:id/pdv', require('../src/routes/scanner'));
});

afterAll(async () => {
  if (!pool) return;
  const empresas = [irma, deFora, loja];
  await pool.query(`DELETE FROM products WHERE company_id = ANY($1)`, [empresas]);
  for (const id of empresas) await pool.query(`DELETE FROM companies WHERE id = $1`, [id]);
  await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await pool.end();
});

describe('bipe — etiqueta de outra loja do grupo', () => {
  test('acha a variante desta loja, com preco e estoque desta loja', async () => {
    const res = await bipar(loja, '2100000000014');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ match: 'exact', source: 'variant_barcode', etiqueta_de_outra_loja: true });
    expect(res.body.variant_id).toBe(ids.rosaM);
    expect(res.body.product.id).toBe(ids.vestido);
    expect(res.body.product.stock_company_id).toBe(loja);
    expect(Number(res.body.effective_price)).toBe(199);
    expect(Number(res.body.product.variant_stock)).toBe(4);
  });

  test('vale nos dois sentidos', async () => {
    const res = await bipar(irma, '2000000000015');
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('variant_barcode');
    expect(res.body.product.stock_company_id).toBe(irma);
    expect(Number(res.body.effective_price)).toBe(210);
  });

  test('sem variante igual, volta o produto com as variantes para escolher', async () => {
    const res = await bipar(loja, '2100000000021');
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('barcode');
    expect(res.body.variant_id).toBeUndefined();
    expect(res.body.product.id).toBe(ids.vestido);
    expect(res.body.product.variants.map((v) => v.id).sort()).toEqual([ids.rosaM, ids.rosaG].sort());
  });

  test('nome repetido nesta loja: continua 404', async () => {
    expect((await bipar(loja, '2100000000038')).status).toBe(404);
  });

  test('produto simples: so com o mesmo preco', async () => {
    const res = await bipar(loja, '2100000000045');
    expect(res.status).toBe(200);
    expect(res.body.product.id).toBe(ids.cinto);
    expect((await bipar(loja, '2100000000052')).status).toBe(404);
  });

  test('master_sku manda no nome', async () => {
    const res = await bipar(loja, '2100000000069');
    expect(res.status).toBe(200);
    expect(res.body.product.id).toBe(ids.master);
  });

  test('fora do grupo e produto inativo nao entram', async () => {
    expect((await bipar(loja, '2200000000012')).status).toBe(404);
    expect((await bipar(deFora, '2100000000045')).status).toBe(404);
    expect((await bipar(loja, '2100000000076')).status).toBe(404);
  });

  test('o codigo da propria loja segue igual, sem a marca nova', async () => {
    const res = await bipar(loja, '2000000000022');
    expect(res.status).toBe(200);
    expect(res.body.variant_id).toBe(ids.rosaG);
    expect(res.body).not.toHaveProperty('etiqueta_de_outra_loja');
  });

  test('falha na busca nova nao derruba o bipe: 404 como antes', async () => {
    const db = require('../src/config/database');
    const normal = db.query.getMockImplementation();
    const calado = jest.spyOn(console, 'error').mockImplementation(() => {});
    db.query.mockImplementation((sql, params) => (/WITH irmas AS/.test(sql) ? Promise.reject(new Error('x')) : normal(sql, params)));
    try { expect((await bipar(loja, '2100000000014')).status).toBe(404); } finally {
      db.query.mockImplementation(normal); calado.mockRestore();
    }
  });
});
