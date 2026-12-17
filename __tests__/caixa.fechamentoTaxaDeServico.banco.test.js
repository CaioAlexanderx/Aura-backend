// ============================================================
// AURA. — Caixa: taxa de serviço (10%) no fechamento — Postgres real
//
// Adegas e Bares, fase 0, item 1 (16/12/2026): o 10% da comanda já entra na
// venda como uma linha sem produto, "Taxa de serviço (10%)". O fechamento
// só mostra quanto disso entrou no período (total_taxa_servico):
//   1. soma a linha da taxa das vendas do período
//   2. item avulso sem produto com outro nome não conta
//   3. venda cancelada, troca e venda fora da janela não contam
//   4. o mesmo número sai no detalhe da sessão fechada (reimpressão)
//
// Mesmo padrão de caixa.fechamentoTrocas.banco.test.js: tudo dentro de UMA
// transação revertida no afterAll.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let caixaService;

const userId = uuid();
const companyId = uuid();
const productId = uuid();

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN')    { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT')   { return client.query(`RELEASE SAVEPOINT rota_${sp}`); }
      if (s === 'ROLLBACK') { return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`); }
      return client.query(sql, params);
    },
    release: () => {},
  }));
  caixaService = require('../src/services/caixaService');
  caixaService._resetCache();

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Bar')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, pdv_settings)
     VALUES ($1, $2, 'Fixture Bar', '{"caixa_enabled": true, "comanda_enabled": true}'::jsonb)`,
    [companyId, userId]
  );
  await client.query(`INSERT INTO products (id, company_id, name, price) VALUES ($1, $2, 'Chopp 300 ml', 12)`, [productId, companyId]);
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

async function vendaComItens(total, itens, extra = {}) {
  const { rows } = await client.query(
    `INSERT INTO sales (company_id, total_amount, payment_method, status, type, created_at)
     VALUES ($1, $2, 'pix', $3, $4, COALESCE($5::timestamptz, NOW())) RETURNING id`,
    [companyId, total, extra.status || 'completed', extra.type || 'sale', extra.created_at || null]
  );
  const id = rows[0].id;
  for (const it of itens) {
    await client.query(
      `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price, product_name_snapshot)
       VALUES ($1, $2, 1, $3, $3, $4)`,
      [id, it.product_id || null, it.valor, it.nome]
    );
  }
  return id;
}

test('fechar soma a linha "Taxa de serviço" das vendas do período', async () => {
  const sessao = await caixaService.abrir(companyId, userId, 0);

  // 1. duas comandas fechadas com 10%: 36 + 3,60 e 48 + 4,80.
  await vendaComItens(39.6, [
    { product_id: productId, valor: 36, nome: 'Chopp 300 ml' },
    { valor: 3.6, nome: 'Taxa de serviço (10%)' },
  ]);
  await vendaComItens(52.8, [
    { product_id: productId, valor: 48, nome: 'Chopp 300 ml' },
    { valor: 4.8, nome: 'Taxa de serviço (10%)' },
  ]);
  // 2. item avulso sem produto: não é taxa.
  await vendaComItens(15, [{ valor: 15, nome: 'Porção de fritas' }]);
  // 3. cancelada, troca e venda de antes da abertura: fora.
  await vendaComItens(13.2, [{ valor: 1.2, nome: 'Taxa de serviço (10%)' }], { status: 'cancelled' });
  await vendaComItens(2, [{ valor: 2, nome: 'Taxa de serviço (10%)' }], { type: 'troca' });
  await vendaComItens(5, [{ valor: 5, nome: 'Taxa de serviço (10%)' }], { created_at: new Date(Date.now() - 86400000).toISOString() });

  const f = await caixaService.fechar(companyId, userId, 0, null);
  expect(f.total_taxa_servico).toBe(8.4);

  // 4. reimpressão: o detalhe da sessão fechada traz o mesmo número.
  const det = await caixaService.getSessao(companyId, sessao.id);
  expect(det.total_taxa_servico).toBe(8.4);
});

test('sem comanda com taxa, o total é 0', async () => {
  // Outra loja: dentro da transação o NOW() é o mesmo, e as vendas do teste
  // de cima cairiam na janela desta sessão.
  const outra = uuid();
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, pdv_settings)
     VALUES ($1, $2, 'Fixture Loja sem taxa', '{"caixa_enabled": true}'::jsonb)`,
    [outra, userId]
  );
  await caixaService.abrir(outra, userId, 0);
  const { rows } = await client.query(
    `INSERT INTO sales (company_id, total_amount, payment_method) VALUES ($1, 12, 'pix') RETURNING id`,
    [outra]
  );
  await client.query(
    `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price, product_name_snapshot)
     VALUES ($1, NULL, 1, 12, 12, 'Porção de fritas')`,
    [rows[0].id]
  );
  const f = await caixaService.fechar(outra, userId, 0, null);
  expect(f.total_taxa_servico).toBe(0);
});
