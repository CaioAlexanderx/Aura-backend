// ============================================================
// AURA. — sync_changes: gatilhos de cadastro (ap-08a, migration 496) — Postgres real
//
//   1. inserir, editar e apagar produto, variante, categoria, cliente e
//      vendedor gera upsert/remover com a empresa certa
//   2. UPDATE so de saldo, contador ou updated_at NAO gera linha de cadastro
//      (o saldo tem gatilho proprio, ap-10/502: syncSaldo.banco.test.js)
//   3. arquivar (is_active=false) e 'remover'; desarquivar e 'upsert';
//      nascer arquivado nao gera nada
//   4. a cascata: apagar o produto remove o produto; a variante levada junto
//      nao gera linha (nao ha mais produto para achar a empresa)
//   5. trocar de empresa: remover na antiga, upsert na nova
//   6. xid e a transacao que gravou
// Tudo dentro de UMA transacao revertida no afterAll.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;

const userId = uuid();
const empresa = uuid();
const outra = uuid();

const q = (sql, params) => client.query(sql, params);

async function mudancas() {
  const { rows } = await q(
    `SELECT company_id, entidade, entidade_id, pai_id, acao, tipo
       FROM sync_changes WHERE company_id = ANY($1::uuid[]) AND tipo = 'cadastro' ORDER BY seq`,
    [[empresa, outra]]
  );
  return rows;
}

async function limpar() {
  await q(`DELETE FROM sync_changes WHERE company_id = ANY($1::uuid[])`, [[empresa, outra]]);
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Sync')`,
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name) VALUES ($1, $3, 'Sync LTDA', 'Sync'), ($2, $3, 'Outra LTDA', 'Outra')`,
    [empresa, outra, userId]);
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

beforeEach(limpar);

describe('produto', () => {
  test('inserir, editar e apagar', async () => {
    const { rows: [p] } = await q(
      `INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, 'Boné', 49.9, 3) RETURNING id`, [empresa]);
    await q(`UPDATE products SET price = 59.9 WHERE id = $1`, [p.id]);
    await q(`DELETE FROM products WHERE id = $1`, [p.id]);
    expect(await mudancas()).toEqual([
      { company_id: empresa, entidade: 'produto', entidade_id: p.id, pai_id: null, acao: 'upsert', tipo: 'cadastro' },
      { company_id: empresa, entidade: 'produto', entidade_id: p.id, pai_id: null, acao: 'upsert', tipo: 'cadastro' },
      { company_id: empresa, entidade: 'produto', entidade_id: p.id, pai_id: null, acao: 'remover', tipo: 'cadastro' },
    ]);
  });

  test('so saldo (a venda) e updated_at nao geram linha', async () => {
    const { rows: [p] } = await q(
      `INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, 'Meia', 9.9, 10) RETURNING id`, [empresa]);
    await limpar();
    await q(`UPDATE products SET stock_qty = stock_qty - 3, updated_at = NOW() WHERE id = $1`, [p.id]);
    await q(`UPDATE products SET stock_qty = -2 WHERE id = $1`, [p.id]);
    await q(`UPDATE products SET name = name WHERE id = $1`, [p.id]);
    expect(await mudancas()).toEqual([]);
  });

  test('arquivar remove, desarquivar volta; nascer arquivado nao gera nada', async () => {
    const { rows: [p] } = await q(
      `INSERT INTO products (company_id, name, price) VALUES ($1, 'Cinto', 30) RETURNING id`, [empresa]);
    await q(`INSERT INTO products (company_id, name, price, is_active) VALUES ($1, 'Velho', 1, false)`, [empresa]);
    await limpar();
    await q(`UPDATE products SET is_active = false WHERE id = $1`, [p.id]);
    await q(`UPDATE products SET description = 'mexeu arquivado' WHERE id = $1`, [p.id]);
    await q(`UPDATE products SET is_active = true WHERE id = $1`, [p.id]);
    expect((await mudancas()).map((m) => m.acao)).toEqual(['remover', 'upsert']);
  });

  test('trocar de empresa: remover na antiga, upsert na nova', async () => {
    const { rows: [p] } = await q(
      `INSERT INTO products (company_id, name, price) VALUES ($1, 'Mochila', 120) RETURNING id`, [empresa]);
    await limpar();
    await q(`UPDATE products SET company_id = $2 WHERE id = $1`, [p.id, outra]);
    expect((await mudancas()).map((m) => [m.company_id, m.acao])).toEqual([[empresa, 'remover'], [outra, 'upsert']]);
  });

  test('xid e a transacao que gravou', async () => {
    await q(`INSERT INTO products (company_id, name, price) VALUES ($1, 'Xid', 1)`, [empresa]);
    const { rows: [r] } = await q(
      `SELECT (xid = pg_current_xact_id()) AS mesma FROM sync_changes WHERE company_id = $1`, [empresa]);
    expect(r.mesma).toBe(true);
  });
});

describe('variante', () => {
  test('empresa vem do produto; saldo nao gera linha; cascata nao gera linha da variante', async () => {
    const { rows: [p] } = await q(
      `INSERT INTO products (company_id, name, price) VALUES ($1, 'Vestido', 200) RETURNING id`, [empresa]);
    const { rows: [v] } = await q(
      `INSERT INTO product_variants (product_id, sku_suffix, stock_qty) VALUES ($1, 'M', 2) RETURNING id`, [p.id]);
    await q(`UPDATE product_variants SET stock_qty = stock_qty - 1 WHERE id = $1`, [v.id]);
    await q(`UPDATE product_variants SET is_active = false WHERE id = $1`, [v.id]);
    await q(`DELETE FROM products WHERE id = $1`, [p.id]);
    expect((await mudancas()).map((m) => [m.entidade, m.acao, m.pai_id])).toEqual([
      ['produto', 'upsert', null],
      ['variante', 'upsert', p.id],
      ['variante', 'remover', p.id],
      ['produto', 'remover', null],
    ]);
  });

  test('apagar so a variante gera remover', async () => {
    const { rows: [p] } = await q(
      `INSERT INTO products (company_id, name, price) VALUES ($1, 'Saia', 80) RETURNING id`, [empresa]);
    const { rows: [v] } = await q(
      `INSERT INTO product_variants (product_id, sku_suffix) VALUES ($1, 'P') RETURNING id`, [p.id]);
    await limpar();
    await q(`DELETE FROM product_variants WHERE id = $1`, [v.id]);
    expect(await mudancas()).toEqual([
      { company_id: empresa, entidade: 'variante', entidade_id: v.id, pai_id: p.id, acao: 'remover', tipo: 'cadastro' },
    ]);
  });
});

describe('categoria, cliente e vendedor', () => {
  test('categoria: inserir e apagar', async () => {
    const { rows: [c] } = await q(
      `INSERT INTO product_categories (company_id, name) VALUES ($1, 'Acessórios') RETURNING id`, [empresa]);
    await q(`DELETE FROM product_categories WHERE id = $1`, [c.id]);
    expect((await mudancas()).map((m) => [m.entidade, m.acao])).toEqual([['categoria', 'upsert'], ['categoria', 'remover']]);
  });

  test('cliente: contadores de compra nao geram linha; telefone novo gera', async () => {
    const { rows: [c] } = await q(
      `INSERT INTO customers (company_id, name, phone) VALUES ($1, 'Maria', '11999990000') RETURNING id`, [empresa]);
    await limpar();
    await q(`UPDATE customers SET total_purchases = COALESCE(total_purchases, 0) + 1, total_spent = COALESCE(total_spent, 0) + 50,
                                  last_purchase_at = NOW() WHERE id = $1`, [c.id]);
    expect(await mudancas()).toEqual([]);
    await q(`UPDATE customers SET phone = '11988887777' WHERE id = $1`, [c.id]);
    await q(`UPDATE customers SET is_active = false WHERE id = $1`, [c.id]);
    expect((await mudancas()).map((m) => [m.entidade, m.acao])).toEqual([['cliente', 'upsert'], ['cliente', 'remover']]);
  });

  test('vendedor: inserir gera upsert', async () => {
    const { rows: [e] } = await q(
      `INSERT INTO employees (company_id, name) VALUES ($1, 'Ana') RETURNING id`, [empresa]);
    expect(await mudancas()).toEqual([
      { company_id: empresa, entidade: 'vendedor', entidade_id: e.id, pai_id: null, acao: 'upsert', tipo: 'cadastro' },
    ]);
  });
});
