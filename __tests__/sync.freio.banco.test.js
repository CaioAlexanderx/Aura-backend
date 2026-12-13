// ============================================================
// AURA. — Freio da sincronização por empresa (ap-14, migration 499) — Postgres real
//
//   1. empresa nova nasce ligada (colunas nulas)
//   2. a equipe Aura desliga: grava quando, por quê e quem; cadastro de
//      aparelho → 423 SYNC_DISABLED escopo empresa; a outra empresa segue
//   3. desligar de novo não muda o "desde quando"
//   4. religar limpa as três colunas e o cadastro volta a dar 201
//   5. lojista (dono) não liga nem desliga: 403
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');
const freio = require('../src/services/sync/freio');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
let usuarioAtual;
const dona = uuid();
const equipe = uuid();
const empresa = uuid();
const outra = uuid();
const q = (sql, params) => client.query(sql, params);

beforeAll(async () => {
  delete process.env.SYNC_ENABLED;
  delete process.env.MIN_CLIENT_VERSION;
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  lic._limparCache();
  freio._limparCache();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  require('../src/config/database').query.mockImplementation((sql, params) => client.query(sql, params));

  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES
             ($1, $2, 'x', 'Dona da Loja', false), ($3, $4, 'x', 'Equipe Aura', true)`,
    [dona, `fixture-${dona}@example.test`, equipe, `fixture-${equipe}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $3, 'Loja', 'negocio'), ($2, $3, 'Outra', 'negocio')`,
    [empresa, outra, dona]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: usuarioAtual }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  app.use('/companies/:id/sync/estado', require('../src/routes/syncEstado'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const estado = (id) => `/companies/${id}/sync/estado`;
const aparelhos = (id) => `/companies/${id}/sync/devices`;
const cadastro = { nome: 'Caixa 1', plataforma: 'windows' };
const colunas = async (id) => (await q(
  'SELECT sync_desligado_em, sync_desligado_motivo, sync_desligado_por FROM companies WHERE id = $1', [id])).rows[0];

test('1. empresa nova nasce ligada', async () => {
  usuarioAtual = dona;
  expect(await colunas(empresa)).toEqual({ sync_desligado_em: null, sync_desligado_motivo: null, sync_desligado_por: null });
  const r = await request(app).get(estado(empresa));
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ sync_ligada: true, empresa_ligada: true, min_version: '0.0.0' });
});

let desde;
test('2. a equipe desliga: 423 só para esta empresa', async () => {
  usuarioAtual = equipe;
  const r = await request(app).put(estado(empresa)).send({ ligada: false, motivo: 'versão 0.1.0 duplicando venda' });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ sync_ligada: false, empresa_ligada: false, motivo: 'versão 0.1.0 duplicando venda' });
  const c = await colunas(empresa);
  expect(c.sync_desligado_em).not.toBeNull();
  expect(c.sync_desligado_por).toBe(equipe);
  desde = c.sync_desligado_em.getTime();

  usuarioAtual = dona;
  const bloqueado = await request(app).post(aparelhos(empresa)).set('X-Aura-App', 'desktop/0.1.0').send(cadastro);
  expect(bloqueado.status).toBe(423);
  expect(bloqueado.body).toMatchObject({ code: 'SYNC_DISABLED', escopo: 'empresa' });
  expect((await request(app).get(aparelhos(empresa))).status).toBe(200);
  expect((await request(app).post(aparelhos(outra)).send(cadastro)).status).toBe(201);
});

test('3. desligar de novo mantém o "desde quando"', async () => {
  usuarioAtual = equipe;
  await request(app).put(estado(empresa)).send({ ligada: false, motivo: 'outro motivo' });
  const c = await colunas(empresa);
  expect(c.sync_desligado_em.getTime()).toBe(desde);
  expect(c.sync_desligado_motivo).toBe('outro motivo');
});

test('4. religar limpa tudo e o cadastro volta', async () => {
  usuarioAtual = equipe;
  const r = await request(app).put(estado(empresa)).send({ ligada: true });
  expect(r.body).toMatchObject({ sync_ligada: true, empresa_ligada: true, motivo: null });
  expect(await colunas(empresa)).toEqual({ sync_desligado_em: null, sync_desligado_motivo: null, sync_desligado_por: null });
  usuarioAtual = dona;
  expect((await request(app).post(aparelhos(empresa)).send(cadastro)).status).toBe(201);
});

test('5. a dona da loja não liga nem desliga', async () => {
  usuarioAtual = dona;
  const r = await request(app).put(estado(empresa)).send({ ligada: false });
  expect(r.status).toBe(403);
  expect((await colunas(empresa)).sync_desligado_em).toBeNull();
});
