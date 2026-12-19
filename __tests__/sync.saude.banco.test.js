// ============================================================
// AURA. — Saúde de cada aparelho (ap-15, migration 508) — Postgres real
//
//   1. push guarda a hora, o resumo do lote, a fila contada e a versão
//   2. lote recusado inteiro (SEQ_GAP) guarda o code; push bom depois apaga
//   3. snapshot/pull guarda a hora da descida e a fila (?fila=)
//   4. pull ocioso não regrava a linha antes de 1 min; fila nova regrava
//   5. lista do dono traz `saude` com as contagens de sync_ops; vendedor não
//   6. aparelho antigo (sem `fila`) não apaga a fila já contada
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
const saude = require('../src/services/sync/saudeAparelhos');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
let papel = 'owner';
const userId = uuid();
const empresa = uuid();
const caixa = 'dev_01JSAAAAAAAAAAAAAAAAAAAAAA';
const outro = 'dev_01JSBBBBBBBBBBBBBBBBBBBBBB';
const q = (sql, params) => client.query(sql, params);

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  lic._limparCache();
  saude._resetarParaTeste();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`,
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $2, 'Loja', 'negocio')`, [empresa, userId]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, app_version, criado_em)
           VALUES ($1, $3, 'Caixa 1', 'windows', '1.0.0', now() - interval '3 days'),
                  ($2, $3, 'Caixa 2', 'windows', NULL, now() - interval '3 days')`,
    [caixa, outro, empresa]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: userId }; req.companyRole = papel; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  app.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  app.use('/companies/:id/sync', require('../src/routes/syncDescida'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const push = (corpo, versao = 'desktop/1.5.0') =>
  request(app).post(`/companies/${empresa}/sync/push`).set('X-Aura-Device', caixa).set('X-Aura-App', versao).send(corpo);
const linha = async (id = caixa) => (await q('SELECT * FROM sync_devices WHERE id = $1', [id])).rows[0];
const opDe = (seq, tipo) => ({ op_id: uuid(), device_seq: seq, tipo, feito_em: '2026-12-15T10:00:00-03:00', payload: {} });

test('1. push guarda hora, resumo do lote, fila e versão', async () => {
  // ap-13b: caixa.abrir é aplicado; aqui ele simula uma falha temporária (adiar).
  const espiao = jest.spyOn(require('../src/services/sync/caixaOffline'), 'abrir')
    .mockResolvedValue({ status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 30 } });
  const r = await push({ device_id: caixa, fila: 7, fila_desde: '2026-12-15T09:00:00-03:00', ops: [opDe(1, 'tipo.inexistente'), opDe(2, 'caixa.abrir'), opDe(3, 'caixa.abrir')] });
  espiao.mockRestore();
  expect(r.status).toBe(200);
  expect(r.body.resultados.map((x) => x.status)).toEqual(['rejeitada', 'adiar', 'adiar']);
  const l = await linha();
  expect(l.ultimo_push_em).not.toBeNull();
  expect(l.ultimo_push_resumo).toEqual({ aplicada: 0, repetida: 0, pendente: 0, rejeitada: 1, adiar: 2 });
  expect(l.fila_reportada).toBe(7);
  expect(l.fila_reportada_em).not.toBeNull();
  expect(new Date(l.fila_mais_antiga_em).toISOString()).toBe('2026-12-15T12:00:00.000Z');
  expect(l.app_version).toBe('1.5.0');
});

test('2. lote recusado (SEQ_GAP) guarda o code; aparece até um push bom', async () => {
  const r = await push({ device_id: caixa, fila: 9, ops: [opDe(10, 'tipo.inexistente')] });
  expect(r.status).toBe(409);
  let l = await linha();
  expect(l.ultimo_erro_code).toBe('SEQ_GAP');
  expect(l.fila_reportada).toBe(9);
  papel = 'owner';
  let lista = (await request(app).get(`/companies/${empresa}/sync/devices`)).body.aparelhos;
  expect(lista.find((a) => a.device_id === caixa).saude.ultimo_erro).toMatchObject({ code: 'SEQ_GAP' });

  await q(`UPDATE sync_devices SET ultimo_erro_em = now() - interval '1 minute' WHERE id = $1`, [caixa]);
  expect((await push({ device_id: caixa, fila: 2, ops: [opDe(2, 'tipo.inexistente')] })).status).toBe(200);
  l = await linha();
  expect(l.fila_reportada).toBe(2);
  expect(l.fila_mais_antiga_em).toBeNull(); // contou fila sem fila_desde
  lista = (await request(app).get(`/companies/${empresa}/sync/devices`)).body.aparelhos;
  expect(lista.find((a) => a.device_id === caixa).saude.ultimo_erro).toBeNull();
});

test('3. snapshot guarda a descida e a fila do ?fila=', async () => {
  const r = await request(app).get(`/companies/${empresa}/sync/snapshot?entidade=produtos&fila=4`)
    .set('X-Aura-Device', outro).set('X-Aura-App', 'desktop/1.6.0');
  expect(r.status).toBe(200);
  const l = await linha(outro);
  expect(l.ultimo_pull_em).not.toBeNull();
  expect(l.fila_reportada).toBe(4);
  expect(l.app_version).toBe('1.6.0');
  expect(l.ultimo_push_em).toBeNull();
});

test('4. pull ocioso não regrava antes de 1 min; fila nova regrava', async () => {
  await q(`UPDATE sync_devices SET ultimo_pull_em = now() - interval '10 seconds', fila_reportada = 4 WHERE id = $1`, [outro]);
  const antes = (await linha(outro)).ultimo_pull_em;
  const mesma = await saude.registrarContato({ companyId: empresa, deviceId: outro, tipo: 'pull', fila: '4', appVersion: '1.6.0' });
  expect(mesma).toBe(false);
  expect((await linha(outro)).ultimo_pull_em).toEqual(antes);
  const nova = await saude.registrarContato({ companyId: empresa, deviceId: outro, tipo: 'pull', fila: '0', appVersion: '1.6.0' });
  expect(nova).toBe(true);
  expect((await linha(outro)).fila_reportada).toBe(0);
  // Outra empresa não mexe na linha.
  expect(await saude.registrarContato({ companyId: uuid(), deviceId: outro, tipo: 'pull', fila: 3 })).toBe(false);
});

test('5. lista do dono traz contagens de sync_ops; vendedor não vê saúde', async () => {
  await q(`INSERT INTO sync_ops (company_id, op_id, device_id, device_seq, tipo, status, conteudo_hash, recebido_em)
           VALUES ($1, $2, $3, 50, 'venda.criar', 'aplicada', 'h1', now()),
                  ($1, $4, $3, 51, 'venda.criar', 'pendente', 'h2', now()),
                  ($1, $5, $3, 52, 'venda.criar', 'pendente', 'h3', now() - interval '10 days')`,
    [empresa, uuid(), caixa, uuid(), uuid()]);
  papel = 'owner';
  const r = await request(app).get(`/companies/${empresa}/sync/devices`);
  expect(r.status).toBe(200);
  const s = r.body.aparelhos.find((a) => a.device_id === caixa).saude;
  expect(s.operacoes).toMatchObject({ aplicadas: 1, pendentes: 2, rejeitadas: 2, pendentes_7d: 1, rejeitadas_7d: 2 });
  expect(s.fila_reportada).toBe(2);
  expect(s.ultima_sincronizacao_em).not.toBeNull();
  expect(s.ultimo_lote).toMatchObject({ rejeitada: 1 });
  const s2 = r.body.aparelhos.find((a) => a.device_id === outro).saude;
  expect(s2.operacoes.aplicadas).toBe(0);
  expect(s2.ultimo_push_em).toBeNull();

  papel = 'vendedor';
  const v = await request(app).get(`/companies/${empresa}/sync/devices`);
  expect(v.status).toBe(200);
  expect(v.body.aparelhos.every((a) => a.saude === undefined)).toBe(true);
  papel = 'owner';
});

test('6. aparelho antigo (sem fila) não apaga a fila já contada', async () => {
  const r = await push({ device_id: caixa, ops: [opDe(3, 'tipo.inexistente')] });
  expect(r.status).toBe(200);
  expect((await linha()).fila_reportada).toBe(2);
});
