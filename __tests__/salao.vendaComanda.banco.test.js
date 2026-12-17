// ============================================================
// AURA. — Salão (fase 1): venda de comanda sem trava de estoque — Postgres
// real, pelo POST /pdv/sale
//
//   1. venda com comanda_id e estoque insuficiente PASSA: a baixa fica
//      negativa e a resposta traz avisos_estoque ({product_id, nome,
//      faltou}), somando as linhas do mesmo produto; produto com saldo
//      sobrando não gera aviso; variação também (caminho rápido)
//   2. o mesmo pelo caminho de sempre (PDV_VENDA_CAMINHO=fila)
//   3. com estoque sobrando: a resposta não traz avisos_estoque
//   4. venda SEM comanda continua com 409 de estoque e não grava nada
//   5. comanda de outra loja não isenta nada e continua revertendo a venda
//      inteira (o comanda_id não serve de atalho para vender sem estoque)
//   6. a isenção vale só até a quantidade pendente na comanda; o excedente
//      segue a regra de sempre (nos dois caminhos)
//   7. com comanda_item_ids, só os itens cobrados isentam
//   8. couvert: sem a linha, a venda que fecharia a comanda é 409
//      COUVERT_FORA_DA_VENDA (nada gravado); com a linha fecha e marca o
//      couvert pago; cancelar a venda (DELETE /pdv/sale) reabre com o
//      couvert por cobrar
//
// Precisa de COMMIT de verdade (a venda abre a própria transação), como o
// caixa.comandas.cancelamentoVenda: fixtures com uuid próprio, apagadas no
// fim.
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
const loja = uuid();
const outra = uuid();
const EMPRESAS = [loja, outra];
const P = { gin: uuid(), agua: uuid(), camiseta: uuid(), varP: uuid() };
const base = `/companies/${loja}`;

async function limpar() {
  const { rows } = await pool.query(
    `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'company_id' AND t.table_type = 'BASE TABLE'`
  );
  const filhas = [
    `DELETE FROM pdv_comanda_envios WHERE company_id = ANY($1)`,
    `UPDATE pdv_comandas SET sale_id = NULL WHERE company_id = ANY($1)`,
    `DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE company_id = ANY($1))`,
    `DELETE FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE company_id = ANY($1))`,
  ];
  // Varias passadas: a ordem das chaves estrangeiras se resolve sozinha.
  for (let passada = 0; passada < 6; passada++) {
    let falhou = false;
    for (const sql of filhas) {
      try { await pool.query(sql, [EMPRESAS]); } catch (_) { falhou = true; }
    }
    for (const { table_name: t } of rows) {
      try { await pool.query(`DELETE FROM "${t}" WHERE company_id = ANY($1)`, [EMPRESAS]); } catch (_) { falhou = true; }
    }
    try { await pool.query(`DELETE FROM companies WHERE id = ANY($1)`, [EMPRESAS]); } catch (_) { falhou = true; }
    if (!falhou) break;
  }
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
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Dono Bar')`,
    [donoId, `fixture-${donoId}@example.test`]
  );
  await pool.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings) VALUES
       ($1, $3, 'Fixture Bar Venda', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($2, $3, 'Fixture Bar Outro', 'negocio', '{"comanda_enabled": true}'::jsonb)`,
    [loja, outra, donoId]
  );
  const produto = (id, nome, preco, estoque) => pool.query(
    `INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1, $2, $3, $4, 1, $5)`,
    [id, loja, nome, preco, estoque]
  );
  await produto(P.gin, 'Gin da casa', 25, 1);
  await produto(P.agua, 'Água sem gás', 5, 50);
  await produto(P.camiseta, 'Camiseta do bar', 60, 0);
  await pool.query(
    `INSERT INTO product_variants (id, product_id, sku_suffix, stock_qty) VALUES ($1, $2, 'P', 0)`,
    [P.varP, P.camiseta]
  );

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
});

afterAll(async () => {
  delete process.env.PDV_VENDA_CAMINHO;
  if (pool) {
    await limpar();
    await pool.end();
  }
});

async function saldo(id, tabela = 'products') {
  const { rows } = await pool.query(`SELECT stock_qty::float AS s FROM ${tabela} WHERE id = $1`, [id]);
  return rows[0].s;
}

async function vendas() {
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM sales WHERE company_id = $1`, [loja]);
  return rows[0].n;
}

// O carrinho que o Caixa monta da comanda.
function carrinhoDa(comanda) {
  return comanda.items.map((i) => ({
    product_id: i.product_id, variant_id: i.variant_id, quantity: i.quantity,
    unit_price: i.unit_price, product_name_snapshot: i.name,
  }));
}

describe('venda de comanda sem trava de estoque', () => {
  test('1. caminho rápido: passa, baixa negativa e avisos_estoque somando as linhas', async () => {
    await pool.query(`UPDATE products SET stock_qty = 1 WHERE id = $1`, [P.gin]);
    await request(app).post(`${base}/comandas/20/items`).send({ items: [
      { product_id: P.gin, name: 'Gin da casa', quantity: 2, unit_price: 25 },
      { product_id: P.agua, name: 'Água sem gás', quantity: 1, unit_price: 5 },
    ] });
    const r2 = await request(app).post(`${base}/comandas/20/items`).send({ items: [
      { product_id: P.gin, name: 'Gin da casa', quantity: 1, unit_price: 25 },
      { product_id: P.camiseta, variant_id: P.varP, name: 'Camiseta do bar (P)', quantity: 1, unit_price: 60 },
    ] });
    const comanda = r2.body.comanda;

    const v = await request(app).post(`${base}/pdv/sale`)
      .send({ items: carrinhoDa(comanda), payment_method: 'pix', comanda_id: comanda.id });
    expect(v.status).toBe(201);
    const avisos = [...v.body.avisos_estoque].sort((a, b) => a.nome.localeCompare(b.nome));
    expect(avisos).toEqual([
      { product_id: P.camiseta, variant_id: P.varP, nome: 'Camiseta do bar (P)', faltou: 1 },
      { product_id: P.gin, variant_id: null, nome: 'Gin da casa', faltou: 2 },
    ]);
    expect(await saldo(P.gin)).toBe(-2);
    expect(await saldo(P.agua)).toBe(49);
    expect(await saldo(P.varP, 'product_variants')).toBe(-1);
    const { rows: [c] } = await pool.query(`SELECT status FROM pdv_comandas WHERE id = $1`, [comanda.id]);
    expect(c.status).toBe('closed');
  });

  test('2. caminho de sempre (fila): o mesmo, com saldo já negativo', async () => {
    process.env.PDV_VENDA_CAMINHO = 'fila';
    try {
      const a = await request(app).post(`${base}/comandas/21/items`).send({ items: [
        { product_id: P.gin, name: 'Gin da casa', quantity: 1, unit_price: 25 },
      ] });
      const v = await request(app).post(`${base}/pdv/sale`)
        .send({ items: carrinhoDa(a.body.comanda), payment_method: 'dinheiro', comanda_id: a.body.comanda.id });
      expect(v.status).toBe(201);
      // Saldo -2 antes: tudo o que saiu faltou.
      expect(v.body.avisos_estoque).toEqual([{ product_id: P.gin, variant_id: null, nome: 'Gin da casa', faltou: 1 }]);
      expect(await saldo(P.gin)).toBe(-3);
    } finally {
      delete process.env.PDV_VENDA_CAMINHO;
    }
  });

  test('3. com estoque sobrando: sem avisos_estoque na resposta', async () => {
    const a = await request(app).post(`${base}/comandas/22/items`).send({ items: [
      { product_id: P.agua, name: 'Água sem gás', quantity: 2, unit_price: 5 },
    ] });
    const v = await request(app).post(`${base}/pdv/sale`)
      .send({ items: carrinhoDa(a.body.comanda), payment_method: 'pix', comanda_id: a.body.comanda.id });
    expect(v.status).toBe(201);
    expect(v.body).not.toHaveProperty('avisos_estoque');
  });

  test('4. venda sem comanda: 409 de estoque como sempre, nada gravado', async () => {
    const antes = await vendas();
    const v = await request(app).post(`${base}/pdv/sale`).send({
      items: [{ product_id: P.gin, quantity: 1, unit_price: 25 }], payment_method: 'pix',
    });
    expect(v.status).toBe(409);
    expect(v.body.error).toMatch(/Estoque insuficiente/);
    expect(await vendas()).toBe(antes);
    expect(await saldo(P.gin)).toBe(-3);
  });

  test('5. comanda de outra loja: não isenta nada e a venda volta inteira', async () => {
    const o = await request(app).post(`/companies/${outra}/comandas/5/items`)
      .send({ items: [{ product_id: P.gin, name: 'Gin da casa', quantity: 1, unit_price: 25 }] });
    const antes = await vendas();
    // Sem saldo: a comanda de outra loja não dá isenção (409 de estoque).
    const semSaldo = await request(app).post(`${base}/pdv/sale`).send({
      items: [{ product_id: P.gin, quantity: 1, unit_price: 25 }], payment_method: 'pix', comanda_id: o.body.comanda.id,
    });
    expect(semSaldo.status).toBe(409);
    expect(semSaldo.body.error).toMatch(/Estoque insuficiente/);
    // Com saldo: o gancho recusa a comanda (404).
    const v = await request(app).post(`${base}/pdv/sale`).send({
      items: [{ product_id: P.agua, quantity: 1, unit_price: 5 }], payment_method: 'pix', comanda_id: o.body.comanda.id,
    });
    expect(v.status).toBe(404);
    expect(v.body.code).toBe('COMANDA_NOT_FOUND');
    expect(await vendas()).toBe(antes);
    expect(await saldo(P.gin)).toBe(-3);
  });
});

describe('isenção só até o que está na comanda', () => {
  test('6. o que passa da quantidade pendente segue a regra de estoque (nos dois caminhos)', async () => {
    for (const caminho of ['rapido', 'fila']) {
      if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
      try {
        await pool.query(`UPDATE products SET stock_qty = 0 WHERE id = $1`, [P.gin]);
        const numero = caminho === 'fila' ? 31 : 30;
        const a = await request(app).post(`${base}/comandas/${numero}/items`).send({ items: [
          { product_id: P.gin, name: 'Gin da casa', quantity: 1, unit_price: 25 },
        ] });
        const comanda = a.body.comanda;
        const antes = await vendas();
        // 2 no carrinho, 1 na comanda, saldo 0: o excedente (1) não tem saldo.
        const demais = await request(app).post(`${base}/pdv/sale`).send({
          items: [{ product_id: P.gin, quantity: 1, unit_price: 25 }, { product_id: P.gin, quantity: 1, unit_price: 25 }],
          payment_method: 'pix', comanda_id: comanda.id,
        });
        expect(demais.status).toBe(409);
        expect(demais.body).toMatchObject({ product_id: P.gin });
        expect(await vendas()).toBe(antes);
        expect(await saldo(P.gin)).toBe(0);

        // Só o que está na comanda: passa, saldo -1, com aviso.
        const certo = await request(app).post(`${base}/pdv/sale`)
          .send({ items: carrinhoDa(comanda), payment_method: 'pix', comanda_id: comanda.id });
        expect(certo.status).toBe(201);
        expect(certo.body.avisos_estoque).toEqual([{ product_id: P.gin, variant_id: null, nome: 'Gin da casa', faltou: 1 }]);
        expect(await saldo(P.gin)).toBe(-1);
      } finally {
        delete process.env.PDV_VENDA_CAMINHO;
      }
    }
  });

  test('7. com comanda_item_ids, só os itens cobrados isentam; o excedente com saldo passa', async () => {
    await pool.query(`UPDATE products SET stock_qty = 0 WHERE id = $1`, [P.gin]);
    const a = await request(app).post(`${base}/comandas/32/items`).send({ items: [
      { product_id: P.gin, name: 'Gin da casa', quantity: 1, unit_price: 25 },
      { product_id: P.gin, name: 'Gin da casa', quantity: 1, unit_price: 25 },
    ] });
    const [g1, g2] = a.body.comanda.items;
    // Cobra só o primeiro, mas o carrinho leva 2: 409 (o segundo não isenta).
    const dois = await request(app).post(`${base}/pdv/sale`).send({
      items: [{ product_id: P.gin, quantity: 2, unit_price: 25 }],
      payment_method: 'pix', comanda_id: a.body.comanda.id, comanda_item_ids: [g1.id],
    });
    expect(dois.status).toBe(409);
    // Com saldo para o excedente (1): passa.
    await pool.query(`UPDATE products SET stock_qty = 1 WHERE id = $1`, [P.gin]);
    const ok = await request(app).post(`${base}/pdv/sale`).send({
      items: [{ product_id: P.gin, quantity: 2, unit_price: 25 }],
      payment_method: 'pix', comanda_id: a.body.comanda.id, comanda_item_ids: [g1.id],
    });
    expect(ok.status).toBe(201);
    expect(await saldo(P.gin)).toBe(-1);
    // O segundo gin segue pendente e a comanda aberta.
    const { rows } = await pool.query(
      `SELECT i.sale_id, c.status FROM pdv_comanda_items i JOIN pdv_comandas c ON c.id = i.comanda_id WHERE i.id = $1`, [g2.id]
    );
    expect(rows[0]).toEqual({ sale_id: null, status: 'open' });
  });
});

describe('couvert na venda de verdade', () => {
  test('8. sem a linha do couvert a comanda não fecha (Caixa antigo); com a linha fecha e marca pago; cancelar libera', async () => {
    const a = await request(app).post(`${base}/comandas/40/items`).send({ items: [
      { product_id: P.agua, name: 'Água sem gás', quantity: 2, unit_price: 5 },
    ], pessoas: 2 });
    const cv = await request(app).put(`${base}/comandas/40/couvert`).send({ unit: 15 });
    expect(cv.body.comanda.couvert).toMatchObject({ unit: 15, pessoas: 2, total: 30, pago: false });
    const comanda = a.body.comanda;
    const antes = await vendas();
    const aguaAntes = await saldo(P.agua);

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    let velho;
    try {
      velho = await request(app).post(`${base}/pdv/sale`)
        .send({ items: carrinhoDa(comanda), payment_method: 'pix', comanda_id: comanda.id });
    } finally {
      warn.mockRestore();
    }
    expect(velho.status).toBe(409);
    expect(velho.body.code).toBe('COUVERT_FORA_DA_VENDA');
    expect(velho.body.error).toBe('Esta comanda tem um couvert que não está nesta venda. Cancele a cobrança e cobre a comanda de novo. Se repetir, atualize o Caixa.');
    expect(await vendas()).toBe(antes);
    expect(await saldo(P.agua)).toBe(aguaAntes); // a baixa voltou junto

    const novo = await request(app).post(`${base}/pdv/sale`).send({
      items: [...carrinhoDa(comanda), { quantity: 1, unit_price: 30, product_name_snapshot: 'Couvert artístico (2 × R$ 15,00)' }],
      payment_method: 'pix', comanda_id: comanda.id,
    });
    expect(novo.status).toBe(201);
    const saleId = (novo.body.sale || novo.body).id;
    const { rows: [c] } = await pool.query(`SELECT status, couvert_sale_id FROM pdv_comandas WHERE id = $1`, [comanda.id]);
    expect(c).toEqual({ status: 'closed', couvert_sale_id: saleId });

    // Cancelar a venda reabre a comanda com o couvert por cobrar.
    const del = await request(app).delete(`${base}/pdv/sale/${saleId}`);
    expect(del.status).toBe(200);
    const { rows: [d] } = await pool.query(`SELECT status, couvert_sale_id FROM pdv_comandas WHERE id = $1`, [comanda.id]);
    expect(d).toEqual({ status: 'open', couvert_sale_id: null });
    const g = await request(app).get(`${base}/comandas/40`);
    expect(g.body.comanda.couvert).toMatchObject({ total: 30, pago: false });
  });
});

const AGUA_SOLTA = { name: 'Água', quantity: 1, unit_price: 5 };
