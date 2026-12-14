// ============================================================
// AURA. — Descida do modo offline (ap-09) — Postgres real, com COMMIT
//
//   1. carga inicial paginada: só ativo e visível, cursor na 1ª página,
//      produto e variante já com o saldo
//   2. pull depois da carga: preço mudou → upsert com dados e saldo; venda
//      (só saldo) → entrada "saldo"; arquivado → remover; cliente apagado →
//      remover; várias linhas do mesmo item viram uma
//   3. rota: X-Aura-Device ausente → 400, de outra empresa → 404,
//      bloqueado → 403; entidade inválida → 400
//
// O pull só entrega transação terminada (cursor seguro), então os dados são
// gravados com COMMIT de verdade e apagados no afterAll. Outra suíte com
// transação aberta segura o horizonte: o que deve aparecer é esperado com
// repetição (até 20 s).
// ============================================================
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'segredo-de-teste-descida';
process.env.SYNC_ENABLED = 'true';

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
let descida;
const dono = uuid();
const empresa = uuid();
const outra = uuid();
const [p1, p2, p3] = [uuid(), uuid(), uuid()];
const p4 = uuid();
const v4 = uuid();
const v1 = uuid();
const cat = uuid();
const cli = uuid();
const func = uuid();
const aparelho = 'dev_01JDDDDDDDDDDDDDDDDDDDDDDD';
const bloqueado = 'dev_01JEEEEEEEEEEEEEEEEEEEEEEE';
const q = (sql, params) => pool.query(sql, params);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  jest.doMock('../src/config/database', () => ({
    query: (sql, params) => pool.query(sql, params),
    connect: () => pool.connect(),
  }));
  descida = require('../src/services/sync/descida');
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [dono, `fixture-${dono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $3, 'Loja', 'negocio'), ($2, $3, 'Outra', 'negocio')`, [empresa, outra, dono]);
  await q(`INSERT INTO products (id, company_id, name, price, stock_qty, is_active, barcode)
           VALUES ($1, $4, 'Camiseta', 50, 3, true, '789001'), ($2, $4, 'Arquivado', 10, 1, false, NULL),
                  ($3, $4, 'Boné', 30, 5, true, '789002')`, [p1, p2, p3, empresa]);
  await q(`INSERT INTO products (id, company_id, name, price, stock_qty, is_active) VALUES ($1, $2, 'Tênis', 200, 0, true)`, [p4, empresa]);
  await q(`INSERT INTO product_variants (id, product_id, sku_suffix, stock_qty, is_active) VALUES ($1, $2, 'P', 2, true), ($3, $4, '38', 4, true)`, [v1, p1, v4, p4]);
  await q(`INSERT INTO product_categories (id, company_id, name) VALUES ($1, $2, 'Roupas')`, [cat, empresa]);
  await q(`INSERT INTO customers (id, company_id, name, phone) VALUES ($1, $2, 'Maria', '11999990000')`, [cli, empresa]);
  await q(`INSERT INTO employees (id, company_id, name) VALUES ($1, $2, 'Ana')`, [func, empresa]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em, revogado_em)
           VALUES ($1, $3, 'Caixa 1', 'windows', now(), NULL), ($2, $3, 'Velho', 'windows', now(), now())`, [aparelho, bloqueado, empresa]);

  app = express();
  app.use((req, _res, next) => { req.user = { id: dono }; next(); });
  app.use('/companies/:id/sync', require('../src/routes/syncDescida'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (!pool) return;
  for (const sql of [
    'DELETE FROM sync_devices WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE company_id = ANY($1::uuid[]))',
    'DELETE FROM products WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM product_categories WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM customers WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM employees WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM sync_changes WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM companies WHERE id = ANY($1::uuid[])',
  ]) await q(sql, [[empresa, outra]]).catch(() => {});
  await q('DELETE FROM users WHERE id = $1', [dono]).catch(() => {});
  await pool.end();
});

const get = (url, device = aparelho) => {
  const r = request(app).get(url).set('X-Aura-App', 'desktop/1.4.0');
  return device ? r.set('X-Aura-Device', device) : r;
};

let cursor;

test('1. carga inicial paginada, só ativo, cursor na 1ª página, saldo junto', async () => {
  const a = await get(`/companies/${empresa}/sync/snapshot?entidade=produtos&limite=2`);
  expect(a.status).toBe(200);
  expect(a.body.cursor).toEqual(expect.any(String));
  expect(a.body.itens).toHaveLength(2);
  expect(a.body.proxima_pagina).toEqual(expect.any(String));
  cursor = a.body.cursor;
  const b = await get(`/companies/${empresa}/sync/snapshot?entidade=produtos&limite=2&pagina=${a.body.proxima_pagina}`);
  expect(b.body.cursor).toBeUndefined();
  expect(b.body.proxima_pagina).toBeNull();
  const todos = [...a.body.itens, ...b.body.itens];
  expect(todos.map((i) => i.id).sort()).toEqual([p1, p3, p4].sort());
  const camiseta = todos.find((i) => i.id === p1);
  expect(camiseta.dados).toMatchObject({ name: 'Camiseta', price: 50, stock_qty: 3, barcode: '789001' });

  const v = await get(`/companies/${empresa}/sync/snapshot?entidade=variantes`);
  expect(v.body.itens.map((i) => i.id).sort()).toEqual([v1, v4].sort());
  expect(v.body.itens.find((i) => i.id === v1).dados).toMatchObject({ product_id: p1, stock_qty: 2 });
  for (const [ent, id] of [['categorias', cat], ['clientes', cli], ['vendedores', func]]) {
    const r = await get(`/companies/${empresa}/sync/snapshot?entidade=${ent}`);
    expect(r.body.itens.map((i) => i.id)).toEqual([id]);
  }
});

test('2. pull depois da carga: upsert com dados e saldo, saldo da venda, remover', async () => {
  await q('UPDATE products SET price = 55 WHERE id = $1', [p1]);
  await q('UPDATE products SET price = 56 WHERE id = $1', [p1]);
  await q('UPDATE product_variants SET stock_qty = 1 WHERE id = $1', [v1]);
  await q('UPDATE products SET is_active = false WHERE id = $1', [p3]);
  await q('DELETE FROM customers WHERE id = $1', [cli]);

  let r;
  const ate = Date.now() + 20000;
  for (;;) {
    r = await get(`/companies/${empresa}/sync/pull?cursor=${encodeURIComponent(cursor)}`);
    expect(r.status).toBe(200);
    const vistos = r.body.mudancas.map((m) => `${m.entidade}:${m.acao}:${m.id}`);
    if (vistos.includes(`cliente:remover:${cli}`) || Date.now() > ate) break;
    await dormir(500);
  }
  const m = r.body.mudancas;
  const de = (ent, id) => m.filter((x) => x.entidade === ent && x.id === id);
  expect(de('produto', p1)).toEqual([expect.objectContaining({ acao: 'upsert', dados: expect.objectContaining({ price: 56, stock_qty: 3 }) })]);
  expect(de('saldo', `product:${p1}|variant:${v1}`)).toEqual([{ entidade: 'saldo', acao: 'upsert', id: `product:${p1}|variant:${v1}`, dados: { stock_qty: 1 } }]);
  expect(de('produto', p3)).toEqual([{ entidade: 'produto', acao: 'remover', id: p3 }]);
  expect(de('cliente', cli)).toEqual([{ entidade: 'cliente', acao: 'remover', id: cli }]);
  expect(r.body).toHaveProperty('licenca');
  expect(r.body.tem_mais).toBe(false);

  // O cursor novo não repete o que já desceu.
  const de2 = await get(`/companies/${empresa}/sync/pull?cursor=${encodeURIComponent(r.body.cursor)}`);
  expect(de2.body.mudancas).toEqual([]);
});

test('3. aparelho: sem cabeçalho 400, de outra empresa 404, bloqueado 403; entidade inválida 400', async () => {
  expect((await get(`/companies/${empresa}/sync/pull`, null)).status).toBe(400);
  const fora = await get(`/companies/${outra}/sync/pull`);
  expect([fora.status, fora.body.code]).toEqual([404, 'DEVICE_NOT_FOUND']);
  const b = await get(`/companies/${empresa}/sync/snapshot?entidade=produtos`, bloqueado);
  expect([b.status, b.body.code]).toEqual([403, 'DEVICE_REVOKED']);
  const e = await get(`/companies/${empresa}/sync/snapshot?entidade=pedidos`);
  expect([e.status, e.body.code]).toEqual([400, 'ENTIDADE_INVALIDA']);
});

test('4. unidade: página torta → 400 PAGINA_INVALIDA; id do saldo', () => {
  expect(() => descida.lerPagina('xx')).toThrow(expect.objectContaining({ statusCode: 400 }));
  expect(descida.lerPagina(descida.tokenDaPagina(p1))).toBe(p1);
  expect(descida.idDoSaldo(p1, null)).toBe(`product:${p1}|variant:null`);
});

async function puxarAte(cur, cond) {
  let r;
  const ate = Date.now() + 20000;
  for (;;) {
    r = await get(`/companies/${empresa}/sync/pull?cursor=${encodeURIComponent(cur)}`);
    if (cond(r.body.mudancas) || Date.now() > ate) return r;
    await dormir(500);
  }
}

test('5. produto arquivado e reativado: variante volta; ordem pai antes do filho; produto de outra empresa', async () => {
  const inicio = (await get(`/companies/${empresa}/sync/snapshot?entidade=produtos&limite=1`)).body.cursor;
  await q('UPDATE products SET is_active = false WHERE id = $1', [p4]);
  const arq = await puxarAte(inicio, (m) => m.some((x) => x.entidade === 'produto' && x.id === p4));
  expect(arq.body.mudancas.filter((x) => x.id === p4)).toEqual([{ entidade: 'produto', acao: 'remover', id: p4 }]);

  await q('UPDATE products SET is_active = true WHERE id = $1', [p4]);
  const volta = await puxarAte(arq.body.cursor, (m) => m.some((x) => x.entidade === 'variante' && x.id === v4));
  const m = volta.body.mudancas;
  const iProd = m.findIndex((x) => x.entidade === 'produto' && x.id === p4);
  const iVar = m.findIndex((x) => x.entidade === 'variante' && x.id === v4);
  expect(iProd).toBeGreaterThanOrEqual(0);
  expect(iVar).toBeGreaterThan(iProd);
  expect(m[iVar]).toMatchObject({ acao: 'upsert', dados: expect.objectContaining({ product_id: p4, stock_qty: 4 }) });

  // Produto que foi para outra empresa: remover nesta.
  await q('UPDATE products SET company_id = $2 WHERE id = $1', [p4, outra]);
  const foi = await puxarAte(volta.body.cursor, (m2) => m2.some((x) => x.id === p4));
  expect(foi.body.mudancas.filter((x) => x.id === p4)).toEqual([{ entidade: 'produto', acao: 'remover', id: p4 }]);
});

test('6. entidade herdada do objeto (constructor) → 400', async () => {
  const r = await get(`/companies/${empresa}/sync/snapshot?entidade=constructor`);
  expect([r.status, r.body.code]).toEqual([400, 'ENTIDADE_INVALIDA']);
});
