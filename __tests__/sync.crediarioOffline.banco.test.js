// ============================================================
// AURA. — Crediário na venda offline (ap-12c, decisão D6) — Postgres real
//
//   1. venda a prazo 3x: débito, A Receber e parcelas com a hora real e o
//      1º vencimento do aparelho; caixa e receita só com a entrada; reenvio
//      não duplica nada
//   2. passou do limite: entra igual, pendência LIMITE_CREDIARIO
//   3. crédito bloqueado: entra igual, pendência CLIENTE_BLOQUEADO
//   4. crédito a favor não usado: entra igual, CREDITO_A_FAVOR_NAO_USADO
//   5. juros do aparelho (juros_pct) e mais parcelas que o teto da loja
//      (PARCELAS_ACIMA_DO_MAXIMO)
//   6. cliente apagada no servidor / venda sem cliente: entra sem o
//      lançamento, valor a prazo fora do caixa, CREDIARIO_SEM_CLIENTE
//   7. a venda online no crediário continua recusando cliente bloqueada
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
// Depois do COMMIT: aviso, trial e passo do cadastro saem sem await e não
// fazem parte do que este teste confere.
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
jest.mock('../src/services/trialRegra', () => ({ iniciarTrialPelaPrimeiraVenda: jest.fn() }));
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
const userId = uuid();
const empresa = uuid();
const produto = uuid();
const maria = uuid();
const joana = uuid();
const bia = uuid();
const carla = uuid();
const rita = uuid();
const aparelho = 'dev_01JDDDDDDDDDDDDDDDDDDDDDDD';
const q = (sql, params) => client.query(sql, params);

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  process.env.PDV_SALE_TIMING = 'off';
  lic._limparCache();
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
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings)
           VALUES ($1, $2, 'Loja', 'negocio', '{"caixa_enabled": true}'::jsonb)`, [empresa, userId]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty)
           VALUES ($1, $2, 'Vestido', 39.80, 10, 1000)`, [produto, empresa]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $2, 'Caixa 1', 'windows', now() - interval '30 days')`, [aparelho, empresa]);
  for (const [id, nome] of [[maria, 'Maria'], [joana, 'Joana'], [bia, 'Bia'], [carla, 'Carla'], [rita, 'Rita']]) {
    await q('INSERT INTO customers (id, company_id, name) VALUES ($1, $2, $3)', [id, empresa, nome]);
  }
  await q(`INSERT INTO customer_credit_profiles (company_id, customer_id, credit_limit, credit_score, status, blocked_reason)
           VALUES ($1, $2, 100, 500, 'active', NULL), ($1, $3, 20, 500, 'active', NULL), ($1, $4, 0, 500, 'blocked', 'Atrasou 3 meses')`,
    [empresa, maria, joana, bia]);
  // Carla tem R$ 15 de crédito de troca na loja.
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount, payment_method, notes)
           VALUES ($1, $2, 'payment', 15, 'crediario_credito', 'Troca')`, [empresa, carla]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: userId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const url = `/companies/${empresa}/sync/push`;
const FEITO_EM = '2026-12-05T14:32:10.512-03:00';
const HORA = '2026-12-05T17:32:10.512Z';
let seq = 0;

function venda({ saleId = uuid(), customerId = null, pagamentos, ...resto } = {}) {
  return {
    sale_id: saleId,
    itens: [{ product_id: produto, variant_id: null, quantidade: 1, preco_unit: 39.80 }],
    pagamentos: pagamentos || [
      { method: 'dinheiro', value: 9.80 },
      { method: 'crediario', value: 30, crediario: { parcelas: 3, primeiro_vencimento: '2027-01-05', juros_pct: 0 } },
    ],
    customer_id: customerId, customer_local_id: null, seller_id: null, notes: null,
    ...resto,
  };
}
function op(payload, extra = {}) {
  seq += 1;
  return {
    op_id: uuid(), device_seq: seq, tipo: 'venda.criar', feito_em: FEITO_EM,
    fuso: 'America/Sao_Paulo', sessao_local_id: null, user_id: userId, payload, ...extra,
  };
}
const enviar = (ops) =>
  request(app).post(url).set('X-Aura-Device', aparelho).set('X-Aura-App', 'desktop/1.4.0').send({ device_id: aparelho, ops });

async function debitos(saleId) {
  const { rows } = await q(`SELECT customer_id, amount::float AS amount, created_at FROM customer_credit_transactions
                             WHERE sale_id = $1 AND type = 'debit' ORDER BY created_at`, [saleId]);
  return rows;
}

test('1. venda a prazo 3x: lançada com a hora real e o vencimento do aparelho; reenvio não duplica', async () => {
  const o = op(venda({ customerId: maria }));
  const saleId = o.payload.sale_id;
  const r = await enviar([o]);
  expect(r.status).toBe(200);
  expect(r.body.resultados).toEqual([{ op_id: o.op_id, status: 'aplicada', server_id: saleId, pendencias: [] }]);

  const { rows: [s] } = await q('SELECT customer_id, total_amount::float AS total, created_at, is_installment, total_installments FROM sales WHERE id = $1', [saleId]);
  expect(s).toMatchObject({ customer_id: maria, total: 39.8, is_installment: true, total_installments: 3 });
  expect(new Date(s.created_at).toISOString()).toBe(HORA);

  const d = await debitos(saleId);
  expect(d.map((x) => [x.customer_id, x.amount, new Date(x.created_at).toISOString()])).toEqual([[maria, 30, HORA]]);
  const { rows: parcelas } = await q(`SELECT installment_number AS n, amount_due::float AS v, to_char(due_date, 'YYYY-MM-DD') AS venc, created_at
                                       FROM credit_installments WHERE sale_id = $1 ORDER BY installment_number`, [saleId]);
  expect(parcelas.map((p) => [p.n, p.v, p.venc])).toEqual([[1, 10, '2027-01-05'], [2, 10, '2027-02-05'], [3, 10, '2027-03-05']]);
  expect(parcelas.every((p) => new Date(p.created_at).toISOString() === HORA)).toBe(true);
  const { rows: [aReceber] } = await q(`SELECT amount::float AS v, status, created_at FROM transactions WHERE idempotency_key = $1`, ['pdv-credit-receivable-' + saleId]);
  expect(aReceber).toMatchObject({ v: 30, status: 'pending' });
  expect(new Date(aReceber.created_at).toISOString()).toBe(HORA);
  // Caixa e receita: só a entrada em dinheiro. O a prazo não é dinheiro no caixa.
  const { rows: pags } = await q('SELECT method, amount::float AS v FROM sale_payments WHERE sale_id = $1', [saleId]);
  expect(pags).toEqual([{ method: 'dinheiro', v: 9.8 }]);
  const { rows: [receita] } = await q(`SELECT amount::float AS v FROM transactions WHERE idempotency_key = $1`, ['pdv-sale-' + saleId]);
  expect(receita.v).toBe(9.8);

  // Reenvio (mesmo op_id) e a mesma venda com outro op_id: nada duplica.
  const de = await enviar([o]);
  expect(de.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: saleId });
  const outroOp = await enviar([{ ...o, op_id: uuid(), device_seq: ++seq }]);
  expect(outroOp.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: saleId });
  expect(await debitos(saleId)).toHaveLength(1);
  const { rows: [n] } = await q('SELECT count(*)::int AS n FROM credit_installments WHERE sale_id = $1', [saleId]);
  expect(n.n).toBe(3);
});

test('2. passou do limite: entra igual, pendência LIMITE_CREDIARIO', async () => {
  const o = op(venda({ customerId: joana }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente', server_id: o.payload.sale_id });
  expect(r.body.resultados[0].pendencias).toEqual([{
    tipo: 'LIMITE_CREDIARIO', customer_id: joana, limite: 20, valor: 30, saldo_antes: 0, saldo_depois: 30, excedente: 10,
  }]);
  expect(await debitos(o.payload.sale_id)).toHaveLength(1);
  // A segunda compra parte do saldo que ficou.
  const o2 = op(venda({ customerId: joana, pagamentos: [{ method: 'crediario', value: 39.8 }] }));
  const r2 = await enviar([o2]);
  expect(r2.body.resultados[0].pendencias).toEqual([expect.objectContaining({
    tipo: 'LIMITE_CREDIARIO', saldo_antes: 30, saldo_depois: 69.8, excedente: 49.8 })]);
  const { rows: [g] } = await q('SELECT status, pendencias FROM sync_ops WHERE company_id = $1 AND op_id = $2', [empresa, o2.op_id]);
  expect(g.status).toBe('pendente');
  expect(g.pendencias[0].tipo).toBe('LIMITE_CREDIARIO');
});

test('3. crédito bloqueado: entra igual, pendência CLIENTE_BLOQUEADO', async () => {
  const o = op(venda({ customerId: bia }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente' });
  expect(r.body.resultados[0].pendencias).toEqual([{ tipo: 'CLIENTE_BLOQUEADO', customer_id: bia, motivo: 'Atrasou 3 meses' }]);
  expect(await debitos(o.payload.sale_id)).toHaveLength(1);
});

test('4. crédito a favor não usado: entra igual, CREDITO_A_FAVOR_NAO_USADO', async () => {
  const o = op(venda({ customerId: carla }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente' });
  expect(r.body.resultados[0].pendencias).toEqual([{
    tipo: 'CREDITO_A_FAVOR_NAO_USADO', customer_id: carla, saldo_a_favor: 15, valor_crediario: 30 }]);
  expect(await debitos(o.payload.sale_id)).toHaveLength(1);
});

test('5. juros do aparelho e parcelas acima do teto da loja', async () => {
  await q(`INSERT INTO credit_plan_configs (company_id, max_installments, interest_rate) VALUES ($1, 2, 0.05)
           ON CONFLICT (company_id) DO UPDATE SET max_installments = 2, interest_rate = 0.05`, [empresa]);
  // juros_pct 10 (o que o aparelho mostrou), não os 5% de hoje na loja.
  const o = op(venda({ customerId: rita, pagamentos: [
    { method: 'dinheiro', value: 9.8 },
    { method: 'crediario', value: 30, crediario: { parcelas: 4, juros_pct: 10 } },
  ] }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente' });
  expect(r.body.resultados[0].pendencias).toEqual([{ tipo: 'PARCELAS_ACIMA_DO_MAXIMO', customer_id: rita, parcelas: 4, maximo: 2 }]);
  const d = await debitos(o.payload.sale_id);
  expect(d.map((x) => x.amount)).toEqual([33]);
  const { rows: parcelas } = await q(`SELECT amount_due::float AS v, to_char(due_date, 'YYYY-MM-DD') AS venc
                                       FROM credit_installments WHERE sale_id = $1 ORDER BY installment_number`, [o.payload.sale_id]);
  // Sem primeiro_vencimento: um mês depois do dia da venda (05/12), não da chegada.
  expect(parcelas.map((p) => p.v)).toEqual([8.25, 8.25, 8.25, 8.25]);
  expect(parcelas[0].venc).toBe('2027-01-05');
  // Sem juros_pct: a taxa da loja, como online.
  const o2 = op(venda({ customerId: rita, pagamentos: [{ method: 'crediario', value: 39.8, crediario: { parcelas: 2 } }] }));
  const r2 = await enviar([o2]);
  expect(r2.body.resultados[0]).toMatchObject({ status: 'aplicada' });
  expect((await debitos(o2.payload.sale_id)).map((x) => x.amount)).toEqual([41.79]);
  await q('DELETE FROM credit_plan_configs WHERE company_id = $1', [empresa]);
});

test('6. cliente apagada no servidor ou venda sem cliente: entra sem o lançamento, CREDIARIO_SEM_CLIENTE', async () => {
  const sumiu = uuid();
  const o = op(venda({ customerId: sumiu }));
  const semCliente = op(venda());
  const r = await enviar([o, semCliente]);
  expect(r.body.resultados.map((x) => x.status)).toEqual(['pendente', 'pendente']);
  expect(r.body.resultados[0].pendencias).toEqual([
    { tipo: 'CLIENTE_APAGADO', customer_id: sumiu },
    { tipo: 'CREDIARIO_SEM_CLIENTE', customer_id: sumiu, valor: 30, parcelas: 3 },
  ]);
  expect(r.body.resultados[1].pendencias).toEqual([{ tipo: 'CREDIARIO_SEM_CLIENTE', customer_id: null, valor: 30, parcelas: 3 }]);
  for (const x of [o, semCliente]) {
    const saleId = x.payload.sale_id;
    const { rows: [s] } = await q('SELECT customer_id, total_amount::float AS total FROM sales WHERE id = $1', [saleId]);
    expect(s).toEqual({ customer_id: null, total: 39.8 });
    expect(await debitos(saleId)).toHaveLength(0);
    // O a prazo não vira dinheiro no caixa nem receita.
    const { rows: pags } = await q('SELECT method, amount::float AS v FROM sale_payments WHERE sale_id = $1', [saleId]);
    expect(pags).toEqual([{ method: 'dinheiro', v: 9.8 }]);
    const { rows: [receita] } = await q(`SELECT amount::float AS v FROM transactions WHERE idempotency_key = $1`, ['pdv-sale-' + saleId]);
    expect(receita.v).toBe(9.8);
  }
});

test('7. a venda online no crediário continua recusando cliente bloqueada (nada mudou fora da fila)', async () => {
  const { handleSale } = require('../src/routes/pdv');
  const antes = process.env.PDV_VENDA_CAMINHO;
  process.env.PDV_VENDA_CAMINHO = 'fila';
  await q(`UPDATE companies SET pdv_settings = '{}'::jsonb WHERE id = $1`, [empresa]);
  const res = {
    statusCode: 200, corpo: undefined, headersSent: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.corpo = b; this.headersSent = true; return this; },
    setHeader() { return this; }, set() { return this; },
  };
  await handleSale({
    params: { id: empresa }, user: { id: userId }, headers: {},
    body: { items: [{ product_id: produto, quantity: 1, unit_price: 39.8 }], customer_id: bia,
      payments: [{ method: 'crediario', value: 39.8 }], payment_method: 'crediario' },
  }, res);
  if (antes === undefined) delete process.env.PDV_VENDA_CAMINHO; else process.env.PDV_VENDA_CAMINHO = antes;
  expect(res.statusCode).toBe(422);
  expect(res.corpo.code).toBe('CUSTOMER_BLOCKED');
});
