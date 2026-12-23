// ============================================================
// AURA. — Chave de repetição na sangria e na entrada de estoque (ap-36b,
// migration 533) — Postgres real
//
// O app para PC manda a tentativa online com Idempotency-Key. Se o prazo
// estoura (o servidor gravou, a resposta se perdeu), a mesma operação vai
// para a fila com chave_online = aquela chave. Nada conta duas vezes:
//   1. sangria online repetida com a mesma chave: 200, a mesma linha
//   2. caixa.sangria da fila com a chave da online que gravou: aplicada,
//      nenhuma linha nova; com chave nova: grava (com a chave)
//   3. sangria da fila primeiro, online com a mesma chave depois: 200
//   4. chave_online que não é UUID: rejeitada
//   5. entrada online repetida com a mesma chave: 200, estoque somado 1 vez
//   6. estoque.entrada da fila (grade: 2 ops) com a chave da online que
//      gravou: aplicadas, estoque intacto; com chave que não gravou: soma
//   7. a descida leva stock_min
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
jest.mock('../src/services/trialRegra', () => ({ iniciarTrialPelaPrimeiraVenda: jest.fn() }));
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');
const caixaService = require('../src/services/caixaService');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
const dona = uuid();
const empresa = uuid();
const produto = uuid();
const comGrade = uuid();
const varP = uuid();
const varM = uuid();
const pc = 'dev_01JKKKKKKKKKKKKKKKKKKKKKKK';
let seq = 0;
const q = (sql, params) => client.query(sql, params);
const iso = (msAtras) => new Date(Date.now() - msAtras).toISOString();

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  process.env.PDV_SALE_TIMING = 'off';
  lic._limparCache();
  caixaService._resetCache();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN') { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT') return client.query(`RELEASE SAVEPOINT rota_${sp}`);
      if (s === 'ROLLBACK') return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`);
      return client.query(sql, params);
    },
    release: () => {},
  }));

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`,
    [dona, `fixture-${dona}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings, is_active)
           VALUES ($1, $2, 'Loja', 'negocio', '{"caixa_enabled": true}'::jsonb, true)`, [empresa, dona]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty, stock_min)
           VALUES ($1, $2, 'Vestido', 39.80, 10, 10, 3), ($3, $2, 'Camiseta', 20, 5, 0, 0)`,
    [produto, empresa, comGrade]);
  await q(`INSERT INTO product_variants (id, product_id, sku_suffix, stock_qty, is_active)
           VALUES ($1, $3, 'P', 2, true), ($2, $3, 'M', 1, true)`, [varP, varM, comGrade]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $2, 'Caixa 1', 'windows', now() - interval '30 days')`, [pc, empresa]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: dona }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  app.use('/companies/:id/caixa', require('../src/routes/caixa'));
  app.use('/companies/:id/products', require('../src/routes/productSuppliers'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

function op(tipo, payload, { sessaoLocal = null } = {}) {
  seq += 1;
  return {
    op_id: uuid(), device_seq: seq, tipo, feito_em: iso(60 * 1000),
    fuso: 'America/Sao_Paulo', sessao_local_id: sessaoLocal, user_id: dona, payload,
  };
}
const enviar = (ops) =>
  request(app).post(`/companies/${empresa}/sync/push`).set('X-Aura-Device', pc).set('X-Aura-App', 'desktop/1.6.0').send({ device_id: pc, ops });
const um = async (o) => {
  const r = await enviar([o]);
  expect(r.status).toBe(200);
  return r.body.resultados[0];
};
const movimentar = (corpo, chave) => {
  const r = request(app).post(`/companies/${empresa}/caixa/movimentos`);
  return (chave ? r.set('Idempotency-Key', chave) : r).send(corpo);
};
const linhas = async () => (await q(
  'SELECT id, tipo, valor::float AS valor, chave FROM caixa_movimentos WHERE company_id = $1 ORDER BY created_at, id', [empresa])).rows;
const saldo = async (id) => Number((await q('SELECT stock_qty FROM products WHERE id = $1', [id])).rows[0].stock_qty);
const saldoVar = async (id) => Number((await q('SELECT stock_qty FROM product_variants WHERE id = $1', [id])).rows[0].stock_qty);

let sessaoId;

test('1. sangria online repetida com a mesma chave: 200, a mesma linha', async () => {
  const abrir = await request(app).post(`/companies/${empresa}/caixa/abrir`).send({ troco_inicial: 200 });
  expect(abrir.status).toBe(201);
  sessaoId = (await q(`SELECT id FROM caixa_sessoes WHERE company_id = $1 AND status = 'aberta'`, [empresa])).rows[0].id;
  const chave = uuid();
  const a = await movimentar({ tipo: 'sangria', valor: 50, motivo: 'banco' }, chave);
  expect(a.status).toBe(201);
  expect(a.body).toMatchObject({ sangrias: 50, dinheiro_em_caixa: 150 });
  const b = await movimentar({ tipo: 'sangria', valor: 50, motivo: 'banco' }, chave);
  expect(b.status).toBe(200);
  expect(b.body).toMatchObject({ idempotent_replay: true, sangrias: 50, dinheiro_em_caixa: 150 });
  expect(b.body.movimento.id).toBe(a.body.movimento.id);
  expect(await linhas()).toEqual([{ id: a.body.movimento.id, tipo: 'sangria', valor: 50, chave }]);
  // Sem chave, como sempre: grava de novo.
  const semChave = await movimentar({ tipo: 'suprimento', valor: 10 });
  expect(semChave.status).toBe(201);
  expect((await linhas()).map((l) => l.chave).sort()).toEqual([chave, null].sort());
});

test('2. caixa.sangria da fila com a chave da online que gravou: nada novo; chave nova grava', async () => {
  const chave = uuid();
  const online = await movimentar({ tipo: 'sangria', valor: 30 }, chave);
  expect(online.status).toBe(201);
  const antes = (await linhas()).length;
  const r = await um(op('caixa.sangria', { valor: 30, chave_online: chave }, { sessaoLocal: String(sessaoId) }));
  expect(r).toMatchObject({ status: 'aplicada', server_id: online.body.movimento.id, pendencias: [] });
  expect((await linhas()).length).toBe(antes);

  const nova = uuid();
  const r2 = await um(op('caixa.suprimento', { valor: 5, chave_online: nova }, { sessaoLocal: String(sessaoId) }));
  expect(r2.status).toBe('aplicada');
  const gravada = (await linhas()).find((l) => l.id === r2.server_id);
  expect(gravada).toMatchObject({ tipo: 'suprimento', valor: 5, chave: nova });
});

test('3. sangria da fila primeiro, online com a mesma chave depois: 200, sem linha nova', async () => {
  const chave = uuid();
  const r = await um(op('caixa.sangria', { valor: 7, chave_online: chave }, { sessaoLocal: String(sessaoId) }));
  expect(r.status).toBe('aplicada');
  const antes = (await linhas()).length;
  const online = await movimentar({ tipo: 'sangria', valor: 7 }, chave);
  expect(online.status).toBe(200);
  expect(online.body).toMatchObject({ idempotent_replay: true });
  expect(online.body.movimento.id).toBe(r.server_id);
  expect((await linhas()).length).toBe(antes);
});

test('4. chave_online que não é UUID: rejeitada; Idempotency-Key torta é ignorada', async () => {
  const r = await um(op('caixa.sangria', { valor: 1, chave_online: 'abc' }, { sessaoLocal: String(sessaoId) }));
  expect(r).toMatchObject({ status: 'rejeitada', erro: { code: 'PAYLOAD_INVALIDO', campo: 'chave_online' } });
  const e = await um(op('estoque.entrada', { product_id: produto, delta: 1, chave_online: 42 }));
  expect(e).toMatchObject({ status: 'rejeitada', erro: { code: 'PAYLOAD_INVALIDO', campo: 'chave_online' } });
  const torta = await movimentar({ tipo: 'suprimento', valor: 1 }, 'nao-e-uuid');
  expect(torta.status).toBe(201);
  expect((await linhas()).find((l) => l.id === torta.body.movimento.id).chave).toBeNull();
});

test('5. entrada online repetida com a mesma chave: 200, estoque somado uma vez', async () => {
  const chave = uuid();
  const url = `/companies/${empresa}/products/${produto}/stock-entries`;
  const a = await request(app).post(url).set('Idempotency-Key', chave).send({ quantity: 5 });
  expect(a.status).toBe(201);
  expect(await saldo(produto)).toBe(15);
  const b = await request(app).post(url).set('Idempotency-Key', chave).send({ quantity: 5 });
  expect(b.status).toBe(200);
  expect(b.body).toMatchObject({ idempotent_replay: true, quantity: 5, after: { stock_qty: 15 } });
  expect(await saldo(produto)).toBe(15);
  const { rows } = await q(`SELECT reference_id FROM stock_movements WHERE product_id = $1 AND reference_type = 'entrada'`, [produto]);
  expect(rows.map((r) => r.reference_id)).toEqual([chave]);
});

test('6. estoque.entrada da fila (grade) com a chave da online que gravou: nada soma; chave que não gravou soma', async () => {
  const chave = uuid();
  const url = `/companies/${empresa}/products/${comGrade}/stock-entries`;
  const online = await request(app).post(url).set('Idempotency-Key', chave)
    .send({ items: [{ variant_id: varP, quantity: 3 }, { variant_id: varM, quantity: 4 }] });
  expect(online.status).toBe(201);
  expect([await saldoVar(varP), await saldoVar(varM)]).toEqual([5, 5]);

  const res = (await enviar([
    op('estoque.entrada', { product_id: comGrade, variant_id: varP, delta: 3, chave_online: chave }),
    op('estoque.entrada', { product_id: comGrade, variant_id: varM, delta: 4, chave_online: chave }),
  ])).body.resultados;
  expect(res.map((r) => r.status)).toEqual(['aplicada', 'aplicada']);
  expect([await saldoVar(varP), await saldoVar(varM)]).toEqual([5, 5]);

  const naoGravou = uuid();
  const r = await um(op('estoque.entrada', { product_id: comGrade, variant_id: varP, delta: 2, chave_online: naoGravou }));
  expect(r).toMatchObject({ status: 'aplicada', pendencias: [] });
  expect(await saldoVar(varP)).toBe(7);
});

test('6b. entrada da fila primeiro, online com a mesma chave depois: 200, nada soma', async () => {
  const chave = uuid();
  const antes = await saldo(produto);
  const r = await um(op('estoque.entrada', { product_id: produto, delta: 2, chave_online: chave }));
  expect(r.status).toBe('aplicada');
  expect(await saldo(produto)).toBe(antes + 2);
  const online = await request(app).post(`/companies/${empresa}/products/${produto}/stock-entries`)
    .set('Idempotency-Key', chave).send({ quantity: 2 });
  expect(online.status).toBe(200);
  expect(online.body).toMatchObject({ idempotent_replay: true, quantity: 2 });
  expect(await saldo(produto)).toBe(antes + 2);

  // Grade pela fila com a mesma chave: uma linha não faz a outra parecer repetida.
  const k = uuid();
  const [p0, m0] = [await saldoVar(varP), await saldoVar(varM)];
  const res = (await enviar([
    op('estoque.entrada', { product_id: comGrade, variant_id: varP, delta: 1, chave_online: k }),
    op('estoque.entrada', { product_id: comGrade, variant_id: varM, delta: 1, chave_online: k }),
  ])).body.resultados;
  expect(res.map((x) => x.status)).toEqual(['aplicada', 'aplicada']);
  expect([await saldoVar(varP), await saldoVar(varM)]).toEqual([p0 + 1, m0 + 1]);
});

test('6c. chave reaproveitada com outro conteúdo: 409, nada some nem soma', async () => {
  const chave = uuid();
  const a = await movimentar({ tipo: 'sangria', valor: 4 }, chave);
  expect(a.status).toBe(201);
  const outra = await movimentar({ tipo: 'sangria', valor: 9 }, chave);
  expect(outra.status).toBe(409);
  expect(outra.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  const k = uuid();
  const e1 = await request(app).post(`/companies/${empresa}/products/${produto}/stock-entries`).set('Idempotency-Key', k).send({ quantity: 1 });
  expect(e1.status).toBe(201);
  const antes = await saldoVar(varP);
  const e2 = await request(app).post(`/companies/${empresa}/products/${comGrade}/stock-entries`).set('Idempotency-Key', k)
    .send({ items: [{ variant_id: varP, quantity: 1 }] });
  expect(e2.status).toBe(409);
  expect(e2.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  expect(await saldoVar(varP)).toBe(antes);
});

test('7. a descida leva o estoque mínimo do produto', async () => {
  const descida = require('../src/services/sync/descida');
  const db = require('../src/config/database');
  const r = await descida.snapshot(db, { companyId: empresa, entidade: 'produtos', limite: 50 });
  const item = r.itens.find((i) => i.id === produto);
  expect(item.dados.stock_min).toBe(3);
  expect(r.itens.find((i) => i.id === comGrade).dados.stock_min).toBe(0);
});
