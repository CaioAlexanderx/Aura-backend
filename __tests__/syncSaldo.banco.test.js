// ============================================================
// AURA. — sync_changes: gatilho unico de saldo (ap-10, migration 502) — Postgres real
//
//   1. a baixa da venda (gravarItens do caminho rapido) gera 1 linha 'saldo'
//      por produto/variante, mesmo com o produto repetido no carrinho
//   2. UPDATE que nao muda o saldo nao gera linha
//   3. mudar o nome gera so 'cadastro'; mudar so o saldo gera so 'saldo'
//   4. variante pega a empresa do produto (pai_id = produto)
//   5. saldo negativo (D5) funciona e gera linha
//   6. stock_fraction tambem conta; INSERT com saldo gera, sem saldo nao
// Tudo dentro de UMA transacao revertida no afterAll.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const { gravarItens } = require('../src/services/vendaRapida');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;

const userId = uuid();
const empresa = uuid();

const q = (sql, params) => client.query(sql, params);

async function mudancas(tipo) {
  const { rows } = await q(
    `SELECT company_id, entidade, entidade_id, pai_id, acao, tipo
       FROM sync_changes WHERE company_id = $1 AND ($2::text IS NULL OR tipo = $2) ORDER BY seq`,
    [empresa, tipo || null]
  );
  return rows;
}

const limpar = () => q(`DELETE FROM sync_changes WHERE company_id = $1`, [empresa]);

async function produto(nome, estoque = 10) {
  const { rows: [p] } = await q(
    `INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, $2, 10, $3) RETURNING id`,
    [empresa, nome, estoque]);
  return p.id;
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Saldo')`,
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name) VALUES ($1, $2, 'Saldo LTDA', 'Saldo')`,
    [empresa, userId]);
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

beforeEach(limpar);

const saldo = (entidade, id, pai = null) =>
  ({ company_id: empresa, entidade, entidade_id: id, pai_id: pai, acao: 'upsert', tipo: 'saldo' });

describe('venda', () => {
  test('baixa da venda gera 1 linha saldo por item, sem cadastro', async () => {
    const p = await produto('Camiseta', 5);
    const { rows: [s] } = await q(
      `INSERT INTO sales (company_id, total_amount) VALUES ($1, 30) RETURNING id`, [empresa]);
    await limpar();
    const item = (quantity) => ({
      product_id: p, variant_id: null, quantity, unit_price: 10, cost_price: 4,
      item_discount: 0, line_total: 10 * quantity, product_name_snapshot: 'Camiseta', stock_company_id: empresa,
    });
    const gravados = await gravarItens(client, {
      saleId: s.id, companyId: empresa, itens: [item(1), item(2)], marcacoes: null, totalAmount: 30,
    });
    expect(gravados).toHaveLength(2);
    expect(await mudancas()).toEqual([saldo('produto', p)]);
    const { rows: [r] } = await q(`SELECT stock_qty FROM products WHERE id = $1`, [p]);
    expect(Number(r.stock_qty)).toBe(2);
  });

  test('saldo negativo (D5) funciona e gera linha', async () => {
    const p = await produto('Boné', 1);
    await limpar();
    await q(`UPDATE products SET stock_qty = stock_qty - 3, updated_at = NOW() WHERE id = $1`, [p]);
    const { rows: [r] } = await q(`SELECT stock_qty FROM products WHERE id = $1`, [p]);
    expect(Number(r.stock_qty)).toBe(-2);
    expect(await mudancas()).toEqual([saldo('produto', p)]);
  });
});

describe('so quando muda de fato', () => {
  test('UPDATE que nao muda o saldo nao gera linha', async () => {
    const p = await produto('Meia', 4);
    await limpar();
    await q(`UPDATE products SET stock_qty = stock_qty WHERE id = $1`, [p]);
    await q(`UPDATE products SET stock_qty = stock_qty - 0, updated_at = NOW() WHERE id = $1`, [p]);
    await q(`UPDATE products SET stock_qty = 4.000 WHERE id = $1`, [p]);
    expect(await mudancas()).toEqual([]);
  });

  test('mudar o nome gera so cadastro; mudar nome e saldo juntos gera os dois', async () => {
    const p = await produto('Calça', 3);
    await limpar();
    await q(`UPDATE products SET name = 'Calça jeans' WHERE id = $1`, [p]);
    expect((await mudancas()).map((m) => m.tipo)).toEqual(['cadastro']);
    await limpar();
    await q(`UPDATE products SET name = 'Calça preta', stock_qty = 7 WHERE id = $1`, [p]);
    expect((await mudancas()).map((m) => m.tipo).sort()).toEqual(['cadastro', 'saldo']);
  });

  test('stock_fraction tambem e saldo', async () => {
    const p = await produto('Tintura', 0);
    await limpar();
    await q(`UPDATE products SET stock_fraction = 450.5 WHERE id = $1`, [p]);
    expect(await mudancas()).toEqual([saldo('produto', p)]);
  });

  test('INSERT com saldo gera saldo; sem saldo, so cadastro', async () => {
    const com = await produto('Com saldo', 3);
    const sem = await produto('Sem saldo', 0);
    expect((await mudancas()).map((m) => [m.entidade_id, m.tipo])).toEqual([
      [com, 'cadastro'], [com, 'saldo'], [sem, 'cadastro'],
    ]);
  });

  test('arquivar e apagar nao geram saldo', async () => {
    const p = await produto('Velho', 2);
    await limpar();
    await q(`UPDATE products SET is_active = false WHERE id = $1`, [p]);
    await q(`DELETE FROM products WHERE id = $1`, [p]);
    expect(await mudancas('saldo')).toEqual([]);
  });
});

describe('variante', () => {
  test('empresa vem do produto; pai_id = produto; negativo ok', async () => {
    const p = await produto('Vestido', 0);
    const { rows: [v] } = await q(
      `INSERT INTO product_variants (product_id, sku_suffix, stock_qty) VALUES ($1, 'M', 1) RETURNING id`, [p]);
    expect(await mudancas('saldo')).toEqual([saldo('variante', v.id, p)]);
    await limpar();
    await q(`UPDATE product_variants SET stock_qty = stock_qty - 2 WHERE id = $1`, [v.id]);
    await q(`UPDATE product_variants SET stock_qty = stock_qty WHERE id = $1`, [v.id]);
    await q(`UPDATE product_variants SET sku_suffix = 'G' WHERE id = $1`, [v.id]);
    expect((await mudancas()).map((m) => [m.entidade, m.tipo, m.pai_id])).toEqual([
      ['variante', 'saldo', p],
      ['variante', 'cadastro', p],
    ]);
  });
});
