// ============================================================
// AURA. — Lucro por venda (09/12/2026) — Postgres real
//
// As consultas de services/lucroDasVendas.js contra o schema das migrations.
// Dados fictícios. Loja A:
//   V1  subtotal 319,80 fechado em 287,82: Legging (variante Preto/M)
//       179,90 custo 98 + Top 139,90 custo 70 → receitas 161,91 / 125,91,
//       lucro 119,82, margem 41,6
//   V2  100: Saia 60 custo 20 + Meia 40 sem custo → parcial
//   V3  50: Meia com custo 0 → sem_custo
//   V4  cancelada (500, com custo) → cancelada, fora dos totais
//   T1  troca: entrou 200, voltou 150 → faturamento 50, fora dos totais
// Loja B: venda 40 com custo 10.
// Tudo numa transação revertida no afterAll (padrão dos *.banco).
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const L = require('../src/services/lucroDasVendas');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;

const dono = uuid();
const A = uuid();
const B = uuid();
const PL = uuid(); // Legging
const VL = uuid(); // variante da Legging
const PT = uuid(); // Top
const PS = uuid(); // Saia
const PM = uuid(); // Meia
const PB = uuid(); // Bolsa (loja B)
const ids = {};

async function venda(empresa, { total, status = 'completed', type = 'sale', itens }) {
  const id = uuid();
  await client.query(
    `INSERT INTO sales (id, company_id, total_amount, payment_method, status, type, created_at)
     VALUES ($1, $2, $3, 'pix', $4, $5, '2026-12-05T14:00:00-03:00')`,
    [id, empresa, total, status, type]
  );
  for (const it of itens) {
    await client.query(
      `INSERT INTO sale_items (id, sale_id, product_id, variant_id, quantity, unit_price, unit_cost, total_price, product_name_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [uuid(), id, it.produto, it.variante || null, it.qtd, it.preco, it.custo, it.qtd * it.preco, it.nome]
    );
  }
  return id;
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona Fixture')`,
    [dono, `lucro-${dono.slice(0, 8)}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, is_primary)
     VALUES ($1, $3, 'A LTDA', 'Loja A', true), ($2, $3, 'B LTDA', 'Loja B', false)`,
    [A, B, dono]
  );
  await client.query(
    `INSERT INTO products (id, company_id, name, price, stock_qty, is_active) VALUES
       ($1, $6, 'Legging Teste', 179.90, 10, true), ($2, $6, 'Top Teste', 139.90, 10, true),
       ($3, $6, 'Saia Teste', 60, 10, true), ($4, $6, 'Meia Teste', 40, 10, true),
       ($5, $7, 'Bolsa Teste', 40, 10, true)`,
    [PL, PT, PS, PM, PB, A, B]
  );
  await client.query(
    `INSERT INTO product_variants (id, product_id, sku_suffix, color_name, stock_qty) VALUES ($1, $2, 'PRETO-M', 'Preto', 5)`,
    [VL, PL]
  );
  await client.query(
    `INSERT INTO product_variant_values (variant_id, attribute_name, value) VALUES ($1, 'Cor', '#000000'), ($1, 'Tamanho', 'M')`,
    [VL]
  );

  ids.V1 = await venda(A, { total: 287.82, itens: [
    { produto: PL, variante: VL, qtd: 1, preco: 179.90, custo: 98, nome: 'Legging Teste' },
    { produto: PT, qtd: 1, preco: 139.90, custo: 70, nome: 'Top Teste' },
  ] });
  ids.V2 = await venda(A, { total: 100, itens: [
    { produto: PS, qtd: 1, preco: 60, custo: 20, nome: 'Saia Teste' },
    { produto: PM, qtd: 1, preco: 40, custo: null, nome: 'Meia Teste' },
  ] });
  ids.V3 = await venda(A, { total: 50, itens: [
    { produto: PM, qtd: 1, preco: 50, custo: 0, nome: 'Meia Teste' },
  ] });
  ids.V4 = await venda(A, { total: 500, status: 'cancelled', itens: [
    { produto: PS, qtd: 5, preco: 100, custo: 20, nome: 'Saia Teste' },
  ] });
  ids.T1 = await venda(A, { total: 200, type: 'troca', itens: [
    { produto: PS, qtd: 2, preco: 100, custo: 20, nome: 'Saia Teste' },
  ] });
  await client.query(
    `INSERT INTO troca_returned_items (troca_sale_id, original_sale_id, product_id, quantity, unit_price, product_name_snapshot)
     VALUES ($1, $2, $3, 1, 150, 'Top Teste')`,
    [ids.T1, ids.V1, PT]
  );
  ids.VB = await venda(B, { total: 40, itens: [
    { produto: PB, qtd: 1, preco: 40, custo: 10, nome: 'Bolsa Teste' },
  ] });
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

describe('lucroDasVendas — banco real', () => {
  test('lucro por venda: ok com rateio, parcial, sem_custo, cancelada e troca', async () => {
    const m = await L.lucroPorVenda(client, { saleIds: [ids.V1, ids.V2, ids.V3, ids.V4, ids.T1], companyIds: [A] });
    expect(m.get(ids.V1)).toEqual({
      situacao: 'ok', faturamento: 287.82, custo: 168, lucro: 119.82, margem_pct: 41.6,
      receita_com_custo: 287.82, receita_sem_custo: 0, itens_sem_custo: 0,
    });
    expect(m.get(ids.V2)).toEqual({
      situacao: 'parcial', faturamento: 100, custo: 20, lucro: 40, margem_pct: 66.7,
      receita_com_custo: 60, receita_sem_custo: 40, itens_sem_custo: 1,
    });
    expect(m.get(ids.V3)).toMatchObject({ situacao: 'sem_custo', faturamento: 50, custo: null, lucro: null, receita_sem_custo: 50, itens_sem_custo: 1 });
    expect(m.get(ids.V4)).toMatchObject({ situacao: 'cancelada', faturamento: 500, custo: null, lucro: null });
    expect(m.get(ids.T1)).toMatchObject({ situacao: 'troca', faturamento: 50, custo: null, lucro: null, margem_pct: null });
  });

  test('venda de outra loja não entra pelo id', async () => {
    const m = await L.lucroPorVenda(client, { saleIds: [ids.VB], companyIds: [A] });
    expect(m.size).toBe(0);
  });

  test('itens: receita rateada, variação pelo nome da cor, sem custo marcado', async () => {
    const m = await L.itensPorVenda(client, { saleIds: [ids.V1, ids.V2, ids.V4, ids.T1], companyIds: [A] });
    const v1 = m.get(ids.V1).map(L.itemDaLista).sort((a, b) => a.nome.localeCompare(b.nome));
    expect(v1).toEqual([
      { nome: 'Legging Teste', variacao: 'Preto · M', quantidade: 1, receita: 161.91, custo_unitario: 98, custo: 98, lucro: 63.91, margem_pct: 39.5, sem_custo: false },
      { nome: 'Top Teste', variacao: null, quantidade: 1, receita: 125.91, custo_unitario: 70, custo: 70, lucro: 55.91, margem_pct: 44.4, sem_custo: false },
    ]);
    const meia = m.get(ids.V2).map(L.itemDaLista).find((i) => i.nome === 'Meia Teste');
    expect(meia).toMatchObject({ receita: 40, sem_custo: true, custo: null, lucro: null });
    // Troca e cancelada não trazem itens.
    expect(m.has(ids.V4)).toBe(false);
    expect(m.has(ids.T1)).toBe(false);
  });

  test('detalhe: lucro da venda e de cada item pelo id do item', async () => {
    const d = await L.lucroDoDetalhe(client, { saleId: ids.V1, companyId: A });
    expect(d.lucro).toMatchObject({ situacao: 'ok', lucro: 119.82 });
    expect([...d.porItem.values()].map((x) => x.receita).sort()).toEqual([125.91, 161.91]);
  });

  test('totais do filtro: só venda não cancelada; troca fora', async () => {
    const t = await L.totaisDoFiltro(client, { conds: 's.company_id = $1', vals: [A] });
    expect(t.total).toEqual({
      n_vendas: 3, faturamento: 437.82, custo: 188, lucro: 159.82, margem_pct: 45.9,
      receita_com_custo: 347.82, receita_sem_custo: 90, itens_sem_custo: 2,
    });
  });

  test('totais com a busca (joins de cliente e vendedor) e por loja no consolidado', async () => {
    const t = await L.totaisDoFiltro(client, {
      conds: "s.company_id = ANY($1) AND (c.name ILIKE $2 OR COALESCE(s.seller_name, e.name) ILIKE $2 OR $2 = '%%')",
      vals: [[A, B], '%%'],
    });
    expect(t.porEmpresa.get(A)).toMatchObject({ n_vendas: 3, lucro: 159.82 });
    expect(t.porEmpresa.get(B)).toEqual({
      n_vendas: 1, faturamento: 40, custo: 10, lucro: 30, margem_pct: 75,
      receita_com_custo: 40, receita_sem_custo: 0, itens_sem_custo: 0,
    });
    expect(t.total).toMatchObject({ n_vendas: 4, faturamento: 477.82, custo: 198, lucro: 189.82 });
  });

  test('filtro status=cancelled: tudo 0, lucro e margem null', async () => {
    const t = await L.totaisDoFiltro(client, { conds: "s.company_id = $1 AND s.status = 'cancelled'", vals: [A] });
    expect(t.total).toEqual({
      n_vendas: 0, faturamento: 0, custo: 0, lucro: null, margem_pct: null,
      receita_com_custo: 0, receita_sem_custo: 0, itens_sem_custo: 0,
    });
  });
});
