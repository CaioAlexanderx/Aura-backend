// ============================================================
// AURA. — Crediário da cliente na descida (ap-30b, migration 530) — Postgres real, com COMMIT
//
//   1. carga: a cliente desce com `crediario` (limite, saldo devedor,
//      bloqueio) desta loja; sem perfil = limite 0 e não bloqueada
//   2. gatilho 530: lançamento no razão e mudança de limite/bloqueio gravam
//      upsert da cliente; UPDATE só de credit_used/score não grava; cliente
//      de outra loja (carteira do dono) não grava na lista desta loja
//   3. pull: a cliente desce de novo com o saldo novo; o fim do pull traz
//      `crediario_loja` (máximo de parcelas e juros da loja)
//
// O pull só entrega transação terminada (cursor seguro): dados com COMMIT de
// verdade, apagados no afterAll.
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
const maria = uuid(); // limite 500, deve 100
const joana = uuid(); // bloqueada
const rita = uuid(); // sem perfil
const bia = uuid(); // cliente da OUTRA loja do mesmo dono
const aparelho = 'dev_01JFFFFFFFFFFFFFFFFFFFFFFF';
const q = (sql, params) => pool.query(sql, params);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
let semGatilho = false;

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  jest.doMock('../src/config/database', () => ({
    query: (sql, params) => pool.query(sql, params),
    connect: () => pool.connect(),
  }));
  descida = require('../src/services/sync/descida');
  const { rows } = await q(`SELECT 1 FROM pg_trigger WHERE tgname = 'trg_sync_crediario_razao'`);
  semGatilho = !rows.length;
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [dono, `fixture-${dono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $3, 'Loja', 'negocio'), ($2, $3, 'Outra', 'negocio')`, [empresa, outra, dono]);
  await q(`INSERT INTO customers (id, company_id, name) VALUES ($1, $4, 'Maria'), ($2, $4, 'Joana'), ($3, $4, 'Rita')`, [maria, joana, rita, empresa]);
  await q(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Bia')`, [bia, outra]);
  await q(`INSERT INTO customer_credit_profiles (company_id, customer_id, credit_limit, status, blocked_reason)
           VALUES ($1, $2, 500, 'active', NULL), ($1, $3, 0, 'blocked', 'Atrasou 3 parcelas')`, [empresa, maria, joana]);
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount)
           VALUES ($1, $2, 'debit', 120), ($1, $2, 'payment', 20)`, [empresa, maria]);
  // Saldo da Maria na OUTRA loja não conta nesta.
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', 999)`, [outra, maria]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em) VALUES ($1, $2, 'Caixa 1', 'windows', now())`, [aparelho, empresa]);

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
    'DELETE FROM customer_credit_transactions WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM customer_credit_profiles WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM credit_plan_configs WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM customers WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM sync_changes WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM companies WHERE id = ANY($1::uuid[])',
  ]) await q(sql, [[empresa, outra]]).catch(() => {});
  await q('DELETE FROM users WHERE id = $1', [dono]).catch(() => {});
  await pool.end();
});

const get = (url) => request(app).get(url).set('X-Aura-App', 'desktop/1.5.0').set('X-Aura-Device', aparelho);

async function puxarAte(cur, cond) {
  let r;
  const ate = Date.now() + 20000;
  for (;;) {
    r = await get(`/companies/${empresa}/sync/pull?cursor=${encodeURIComponent(cur)}`);
    expect(r.status).toBe(200);
    if (cond(r.body.mudancas) || Date.now() > ate) return r;
    await dormir(500);
  }
}

let cursor;

test('1. carga: a cliente desce com o crediário desta loja', async () => {
  const r = await get(`/companies/${empresa}/sync/snapshot?entidade=clientes`);
  expect(r.status).toBe(200);
  cursor = r.body.cursor;
  const de = (id) => r.body.itens.find((i) => i.id === id).dados;
  expect(de(maria).crediario).toEqual({ limite: 500, saldo_devedor: 100, bloqueado: false, motivo_bloqueio: null });
  expect(de(joana).crediario).toEqual({ limite: 0, saldo_devedor: 0, bloqueado: true, motivo_bloqueio: 'Atrasou 3 parcelas' });
  expect(de(rita).crediario).toEqual({ limite: 0, saldo_devedor: 0, bloqueado: false, motivo_bloqueio: null });
  // As colunas de apoio não vão para o aparelho.
  expect(de(maria)).not.toHaveProperty('credito_perfil');
  expect(de(maria)).not.toHaveProperty('credito_saldo');
});

test('2. gatilho 530: razão e perfil gravam upsert da cliente; contador e outra loja não', async () => {
  if (semGatilho) throw new Error('Aplique migrations/530_sync_crediario_da_cliente.sql no banco de teste.');
  const linhas = async (cid, cli) => Number((await q(
    `SELECT count(*)::int AS n FROM sync_changes WHERE company_id = $1 AND entidade = 'cliente' AND entidade_id = $2`, [cid, cli])).rows[0].n);

  const antes = await linhas(empresa, rita);
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', 40)`, [empresa, rita]);
  expect(await linhas(empresa, rita)).toBe(antes + 1);

  const antesMaria = await linhas(empresa, maria);
  await q('UPDATE customer_credit_profiles SET credit_used = 100, credit_score = 610, updated_at = now() WHERE company_id = $1 AND customer_id = $2', [empresa, maria]);
  expect(await linhas(empresa, maria)).toBe(antesMaria);
  await q('UPDATE customer_credit_profiles SET credit_limit = 150 WHERE company_id = $1 AND customer_id = $2', [empresa, maria]);
  expect(await linhas(empresa, maria)).toBe(antesMaria + 1);

  // Bia é cliente da outra loja: o fiado dela nesta loja não entra na lista
  // desta (ela não desce aqui).
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', 10)`, [empresa, bia]);
  expect(await linhas(empresa, bia)).toBe(0);
});

test('3. pull: a cliente desce com o saldo e o limite novos; fim do pull com crediario_loja', async () => {
  if (semGatilho) throw new Error('Aplique migrations/530_sync_crediario_da_cliente.sql no banco de teste.');
  await q(`INSERT INTO credit_plan_configs (company_id, max_installments, interest_rate) VALUES ($1, 12, 0.025)
           ON CONFLICT (company_id) DO UPDATE SET max_installments = 12, interest_rate = 0.025`, [empresa]);
  const r = await puxarAte(cursor, (m) => m.some((x) => x.id === rita) && m.some((x) => x.id === maria));
  const de = (id) => r.body.mudancas.filter((x) => x.id === id);
  expect(de(rita)).toEqual([expect.objectContaining({ entidade: 'cliente', acao: 'upsert' })]);
  expect(de(rita)[0].dados.crediario).toMatchObject({ saldo_devedor: 40, limite: 0 });
  expect(de(maria)[0].dados.crediario).toMatchObject({ saldo_devedor: 100, limite: 150 });
  expect(r.body.tem_mais).toBe(false);
  expect(r.body.crediario_loja).toEqual({ max_parcelas: 12, juros_pct: 2.5 });
});

test('4. unidade: crediário sem perfil; loja sem configuração usa o teto geral', async () => {
  expect(descida.crediarioDaCliente(null, null)).toEqual({ limite: 0, saldo_devedor: 0, bloqueado: false, motivo_bloqueio: null });
  expect(descida.crediarioDaCliente({ limite: '80.5', status: 'suspended', motivo: 'x' }, '-12.3'))
    .toEqual({ limite: 80.5, saldo_devedor: -12.3, bloqueado: false, motivo_bloqueio: null });
  expect(await descida.crediarioDaLoja(pool, outra)).toEqual({ max_parcelas: 500, juros_pct: 0 });
  const semTabela = { query: async () => { const e = new Error('x'); e.code = '42P01'; throw e; } };
  expect(await descida.crediarioDaLoja(semTabela, empresa)).toBeNull();
});
