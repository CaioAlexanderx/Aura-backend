// ============================================================
// AURA. — Aparelhos do modo offline (ap-07, migration 497) — Postgres real
//
//   1. cadastrar grava a linha com a validade da licença e quem cadastrou
//   2. listar mostra o nome de quem cadastrou e os bloqueados por último
//   3. renovar empurra visto_em e a validade; bloqueado → 403
//   4. aparelho de outra empresa → 404 (nem lista, nem renova, nem bloqueia)
//   5. o banco recusa id fora do formato, plataforma estranha e nome vazio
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

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
const userId = uuid();
const empresa = uuid();
const outra = uuid();
const q = (sql, params) => client.query(sql, params);

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  lic._limparCache();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  require('../src/config/database').query.mockImplementation((sql, params) => client.query(sql, params));

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona da Loja')`,
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $3, 'Loja', 'negocio'), ($2, $3, 'Outra', 'essencial')`,
    [empresa, outra, userId]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: userId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const base = `/companies/${empresa}/sync/devices`;
let caixa1;
let caixa2;

test('1. cadastrar grava a linha com a validade da licença', async () => {
  const r = await request(app).post(base).send({ nome: 'Caixa 1', plataforma: 'windows', app_version: '1.0.0' });
  expect(r.status).toBe(201);
  caixa1 = r.body.device_id;
  const { rows } = await q('SELECT * FROM sync_devices WHERE id = $1', [caixa1]);
  expect(rows[0]).toMatchObject({ company_id: empresa, nome: 'Caixa 1', plataforma: 'windows', cadastrado_por: userId, revogado_em: null });
  const p = lic.conferirLicenca(r.body.licenca, r.body.chave_publica_servidor);
  expect(p.plano).toBe('negocio');
  expect(new Date(rows[0].licenca_expira_em).getTime()).toBe(new Date(p.expira_em).getTime());
  caixa2 = (await request(app).post(base).send({ nome: 'Caixa 2', plataforma: 'mac' })).body.device_id;
});

test('2. bloquear e listar: bloqueados por último, com quem cadastrou', async () => {
  const b = await request(app).delete(`${base}/${caixa1}`);
  expect(b.status).toBe(200);
  const r = await request(app).get(base);
  expect(r.status).toBe(200);
  expect(r.body.aparelhos.map((a) => [a.device_id, a.bloqueado])).toEqual([[caixa2, false], [caixa1, true]]);
  expect(r.body.aparelhos[0]).toMatchObject({ nome: 'Caixa 2', cadastrado_por: 'Dona da Loja' });
  expect(r.body.aparelhos[0].licenca_expira_em).toMatch(/-03:00$/);
});

test('3. renovar: bloqueado → 403; o outro empurra visto_em', async () => {
  const negado = await request(app).post(`${base}/${caixa1}/renovar`).send({});
  expect(negado.status).toBe(403);
  expect(negado.body.code).toBe('DEVICE_REVOKED');
  await q(`UPDATE sync_devices SET visto_em = now() - interval '2 days', licenca_expira_em = now() WHERE id = $1`, [caixa2]);
  const ok = await request(app).post(`${base}/${caixa2}/renovar`).send({ app_version: '1.1.0' });
  expect(ok.status).toBe(200);
  const { rows } = await q(`SELECT app_version, licenca_expira_em > now() + interval '6 days' AS sete_dias FROM sync_devices WHERE id = $1`, [caixa2]);
  expect(rows[0]).toEqual({ app_version: '1.1.0', sete_dias: true });
});

test('4. aparelho de outra empresa → 404 em tudo', async () => {
  const ob = `/companies/${outra}/sync/devices`;
  expect((await request(app).get(ob)).body.aparelhos).toEqual([]);
  expect((await request(app).post(`${ob}/${caixa2}/renovar`).send({})).status).toBe(404);
  expect((await request(app).delete(`${ob}/${caixa2}`)).status).toBe(404);
});

test('5. o banco recusa dado torto', async () => {
  const tenta = async (id, plataforma, nome) => {
    await q('SAVEPOINT t');
    try {
      await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma) VALUES ($1, $2, $3, $4)`, [id, empresa, nome, plataforma]);
      await q('RELEASE SAVEPOINT t');
      return 'ok';
    } catch (e) { await q('ROLLBACK TO SAVEPOINT t'); return e.code; }
  };
  expect(await tenta('dev_curto', 'windows', 'A')).toBe('23514');
  expect(await tenta('dev_01JZZZZZZZZZZZZZZZZZZZZZZZ', 'beos', 'A')).toBe('23514');
  expect(await tenta('dev_01JZZZZZZZZZZZZZZZZZZZZZZZ', 'windows', '  ')).toBe('23514');
  expect(await tenta('dev_01JZZZZZZZZZZZZZZZZZZZZZZZ', 'windows', 'A')).toBe('ok');
});
