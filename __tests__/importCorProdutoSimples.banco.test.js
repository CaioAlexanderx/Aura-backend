// ============================================================
// AURA. — Importação: cor de produto SEM grade (15/12/2026). Postgres real.
//
// products.color é varchar(7) em produção (hex). A importação gravava o
// nome cru da planilha ("Azul delicado") no produto simples: estourava a
// coluna e o lote de 100 linhas caía com 500. Agora a cor passa pela
// paleta (a mesma da grade); nome sem amostra entra sem cor, com aviso na
// prévia. O modelo de planilha novo (Referência/Cor/Tamanho) torna esse
// caso comum: produto de uma linha com cor e tamanho.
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
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let app;
// Em produção color é varchar(7); o banco de CI não tem as colunas.
const COLUNAS = { color: 'VARCHAR(7)', size: 'VARCHAR(100)', ncm: 'TEXT', import_batch_id: 'UUID' };
const criadas = [];
let criouImportLogs = false;

const dono = uuid();
const loja = uuid();
const q = (sql, params) => pool.query(sql, params);
const post = (body) => request(app).post(`/companies/${loja}/products/import`).send(body);

const LINHAS = [
  { 'Nome do produto': 'Body cor teste A', 'Preço de venda': '49,90', Cor: 'Azul delicado', Tamanho: 'M', Estoque: '1' },
  { 'Nome do produto': 'Body cor teste B', 'Preço de venda': '49,90', Cor: 'Preto', Tamanho: 'P', Estoque: '1' },
  { 'Nome do produto': 'Body cor teste C', 'Preço de venda': '59,90', Cor: 'Rosa', Tamanho: '', Estoque: '2' },
  { 'Nome do produto': 'Body cor teste D', 'Preço de venda': '59,90', Cor: '', Tamanho: 'G', Estoque: '1' },
];

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 4 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.queryRetry = (sql, params) => pool.query(sql, params);
  db.connect.mockImplementation(async () => {
    const c = await pool.connect();
    return { query: (...a) => c.query(...a), release: (...a) => c.release(...a) };
  });
  const tem = new Set((await q(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products'`)).rows.map((c) => c.column_name));
  for (const [c, tipo] of Object.entries(COLUNAS)) {
    if (!tem.has(c)) { await q(`ALTER TABLE products ADD COLUMN ${c} ${tipo}`); criadas.push(c); }
  }
  const { rows: temLogs } = await q(`SELECT to_regclass('public.import_logs') AS t`);
  if (!temLogs[0].t) {
    await q(`CREATE TABLE import_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), company_id UUID NOT NULL, module TEXT, format TEXT,
      total_rows INT, imported_rows INT, error_rows INT, batch_id UUID, created_by UUID, meta JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(), reverted_at TIMESTAMPTZ)`);
    criouImportLogs = true;
  }
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Cor')`, [dono, `fixture-${dono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $2, 'Loja Cor', 'negocio')`, [loja, dono]);

  app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, res, next) => { req.user = { id: dono, plan: 'negocio' }; next(); });
  app.use('/companies/:id', require('../src/routes/importData'));
}, 30000);

afterAll(async () => {
  if (!pool) return;
  for (const sql of [
    `DELETE FROM import_logs WHERE company_id = $1`,
    `DELETE FROM stock_movements WHERE company_id = $1`,
    `DELETE FROM product_category_links WHERE product_id IN (SELECT id FROM products WHERE company_id = $1)`,
    `DELETE FROM category_migration_staging WHERE company_id = $1`,
    `DELETE FROM products WHERE company_id = $1`,
    `DELETE FROM product_categories WHERE company_id = $1`,
    `DELETE FROM companies WHERE id = $1`,
  ]) { try { await q(sql, [loja]); } catch (e) { /* banco de CI e descartavel */ } }
  try { await q(`DELETE FROM users WHERE id = $1`, [dono]); } catch (e) { /* idem */ }
  if (criouImportLogs) { try { await q(`DROP TABLE IF EXISTS import_logs`); } catch (e) { /* idem */ } }
  for (const c of criadas) { try { await q(`ALTER TABLE products DROP COLUMN IF EXISTS ${c}`); } catch (e) { /* idem */ } }
  await pool.end();
}, 30000);

test('prévia: cor sem amostra vira aviso, nada é gravado', async () => {
  const r = await post({ rows: LINHAS, dry_run: true });
  expect(r.status).toBe(200);
  const aviso = (r.body.avisos_grade || []).find((a) => a.tipo === 'cor_sem_amostra_simples');
  expect(aviso).toBeDefined();
  expect(aviso.mensagem).toBe('Cor "Azul delicado" não reconhecida: o produto entra sem cor.');
  expect(aviso.linhas).toEqual([0]);
  const { rows } = await q(`SELECT count(*)::int n FROM products WHERE company_id = $1`, [loja]);
  expect(rows[0].n).toBe(0);
});

test('importação: grava as 4 linhas; cor vira hex da paleta ou fica vazia, tamanho fica', async () => {
  const r = await post({ rows: LINHAS });
  expect(r.status).toBe(201);
  const { rows } = await q(
    `SELECT name, color, size, stock_qty FROM products WHERE company_id = $1 ORDER BY name`, [loja]);
  expect(rows.map((p) => [p.name, p.color, p.size, Number(p.stock_qty)])).toEqual([
    ['Body cor teste A', null, 'M', 1],
    ['Body cor teste B', '#000000', 'P', 1],
    ['Body cor teste C', '#EC4899', null, 2],
    ['Body cor teste D', null, 'G', 1],
  ]);
  // nenhuma virou grade (uma linha por produto)
  const { rows: v } = await q(
    `SELECT count(*)::int n FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE company_id = $1)`, [loja]);
  expect(v[0].n).toBe(0);
});
