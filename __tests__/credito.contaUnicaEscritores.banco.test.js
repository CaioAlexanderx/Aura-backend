// ============================================================
// AURA CRÉDITO — a conta do cliente pelos escritores de verdade
// (Postgres real, 29/11/2026)
//
// Tudo entra pelas rotas e funções que o app chama: lançamento manual,
// recebimento, renegociação, junção, excluir lançamento, excluir carnê, venda
// no crediário (createCreditSale), devolução e cancelar devolução. A única
// coisa feita à mão é a parcela órfã do M2: nenhum escritor de hoje cria uma,
// então o débito é apagado como o "Excluir" antigo apagava (só a linha).
//
//   A1. a view não é legível por anon/authenticated (migration 479)
//   M1. cancelar devolução grava credit_used certo
//   M2. excluir carnê: órfão puro sai; com compra descoberta fora dele, não
//   M3. encargo pago e depois renegociação com desconto: conta = carnê
//   Prova viva. excluir lançamento, cancelar venda renegociada ou depois de
//       "Parcelar saldo", juros fora do débito: a conta é o razão, nunca some
//       com crédito e nenhuma parcela muda além do que já mudava
//   Alarme: encargo pago não conta como "razão abaixo dos carnês"
//
// Valores fictícios e redondos. Uma transação revertida no afterAll.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
let ledger;
let conta;
let carneAuto;
let integrity;

const userId    = uuid();
const companyId = uuid();

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  // A rota abre a própria transação: aqui ela vira savepoint da do teste.
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = String(sql || '').trim();
      if (/^BEGIN/i.test(s)) return client.query('SAVEPOINT rota');
      if (/^COMMIT$/i.test(s)) return client.query('RELEASE SAVEPOINT rota');
      if (/^ROLLBACK$/i.test(s)) return client.query('ROLLBACK TO SAVEPOINT rota');
      return client.query(sql, params);
    },
    release: () => {},
  }));

  ledger = require('../src/services/credit/ledger');
  conta = require('../src/services/credit/conta');
  carneAuto = require('../src/services/credit/carneAuto');
  integrity = require('../src/services/credit/integrity');

  // Colunas que a produção tem e o CI não (diretório legado de migrations).
  await client.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_method TEXT`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS is_installment BOOLEAN`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS total_installments INTEGER`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS credit_plan_snapshot JSONB`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS refund_abatement JSONB`);

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Escritores')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, is_active, pdv_settings)
     VALUES ($1, $2, 'Loja A', true, '{"crediario_enabled":"true"}'::jsonb)`,
    [companyId, userId]
  );

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: userId }; req.companyRole = 'owner'; next(); });
  const credito = express.Router({ mergeParams: true });
  for (const r of ['credit', 'creditInstallments', 'creditRefund', 'creditReschedule', 'creditMerge']) {
    credito.use(require(`../src/routes/${r}`));
  }
  app.use('/companies/:id/credit', credito);
  app.use('/companies/:id/sales', require('../src/routes/sales'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

beforeEach(async () => { await client.query('SAVEPOINT caso'); });
afterEach(async () => { await client.query('ROLLBACK TO SAVEPOINT caso'); });

// ── escritores ──────────────────────────────────────────────────────────────

const VENCE = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);

async function cliente() {
  const id = uuid();
  await client.query(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Cliente')`, [id, companyId]);
  await ledger._getOrCreateProfile(client, companyId, id);
  return id;
}

async function chama(metodo, rota, corpo, esperado = [200, 201]) {
  const r = await request(app)[metodo](`/companies/${companyId}${rota}`).send(corpo || {});
  if (esperado && ![].concat(esperado).includes(r.status)) {
    throw new Error(`${metodo} ${rota} -> ${r.status} ${JSON.stringify(r.body)}`);
  }
  return r;
}

/** Lançamento manual num carnê novo. Devolve { txId, accountId }. */
async function lancar(cid, amount, installments = 1, extra = {}) {
  await chama('post', '/credit/manual-entry', {
    customer_id: cid, amount, installments, interest_rate: 0, first_due_date: VENCE, new_account: true,
    // Tudo aqui roda numa transação só (NOW() igual): a data separa o
    // lançamento da renegociação, como em produção.
    entry_date: '2026-11-01', ...extra,
  });
  const { rows } = await client.query(
    `SELECT t.id, t.account_id FROM customer_credit_transactions t
      WHERE t.company_id = $1 AND t.customer_id = $2 AND t.type = 'debit' AND t.source = 'manual'
        AND NOT (t.id = ANY($3::uuid[]))
      ORDER BY t.created_at DESC, t.id`,
    [companyId, cid, lancados]
  );
  lancados.push(rows[0].id);
  return { txId: rows[0].id, accountId: rows[0].account_id };
}
const lancados = [];

const receber = (cid, amount, extra = {}) =>
  chama('post', `/credit/customer/${cid}/payment`, { amount, payment_method: 'pix', ...extra });

const renegociar = (cid, accountId, total, installments = 1) =>
  chama('post', `/credit/customers/${cid}/accounts/${accountId}/reschedule`,
    { total, installments, first_due_date: VENCE });

const juntar = (cid, ids, installments = 1) =>
  chama('post', `/credit/customers/${cid}/accounts/merge`,
    { account_ids: ids, installments, first_due_date: VENCE });

/** Fiado 1x do Caixa: createCreditSale com o carnê automático, como o PDV. */
async function fiado(cid, amount, { installments = 1, firstDueDate = null, interestRate = 0, accountId = null } = {}) {
  const saleId = uuid();
  await client.query(
    `INSERT INTO sales (id, company_id, customer_id, total_amount, payment_method, status, type)
     VALUES ($1, $2, $3, $4, 'crediario', 'completed', 'sale')`,
    [saleId, companyId, cid, amount]
  );
  const itemId = uuid();
  await client.query(
    `INSERT INTO sale_items (id, sale_id, quantity, unit_price, total_price, product_name_snapshot)
     VALUES ($1, $2, 1, $3, $3, 'Item')`,
    [itemId, saleId, amount]
  );
  const carne = accountId ? { id: accountId }
    : await carneAuto.createAutoCarne(client, { companyId, customerId: cid, prefix: 'Compra', date: '2026-11-29' });
  await ledger.createCreditSale(client, {
    companyId, customerId: cid, saleId, amount, installments, firstDueDate,
    interestRate, accountId: carne ? carne.id : null, productNames: ['Item'], createdBy: userId,
  });
  return { saleId, itemId, accountId: carne ? carne.id : null };
}

const fiadoNoCarne = (cid, amount, accountId) => fiado(cid, amount, { accountId });

const carneVazio = async (cid) => {
  const r = await chama('post', `/credit/customer/${cid}/accounts`, { name: 'Carnê K' });
  const { rows } = await client.query(
    `SELECT id FROM credit_accounts WHERE company_id = $1 AND customer_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [companyId, cid]);
  return (r.body && (r.body.id || (r.body.account && r.body.account.id))) || rows[0].id;
};

/** Parcela órfã: o lançamento entra pela rota e o débito sai como no "Excluir" antigo. */
async function carneOrfao(cid, amount) {
  const l = await lancar(cid, amount);
  await client.query(`DELETE FROM customer_credit_transactions WHERE id = $1`, [l.txId]);
  return l.accountId;
}

const excluirCarne = (cid, accountId) =>
  request(app).delete(`/companies/${companyId}/credit/customers/${cid}/accounts/${accountId}`);

const ver = (cid) => conta.contaDoCliente(client, companyId, cid);

const creditUsed = async (cid) => {
  const { rows } = await client.query(
    `SELECT credit_used FROM customer_credit_profiles WHERE company_id = $1 AND customer_id = $2`, [companyId, cid]);
  return Number(rows[0].credit_used);
};

// ── A1 ──────────────────────────────────────────────────────────────────────

describe('A1. quem lê a view', () => {
  const PAPEIS = ['anon', 'authenticated'];
  const migration = fs.readFileSync(
    path.join(__dirname, '..', 'migrations/479_crediario_conta_do_cliente.sql'), 'utf8');

  const podeLer = async (papel) => (await client.query(
    `SELECT has_table_privilege($1, 'public.customer_credit_conta', 'SELECT') AS ok`, [papel])).rows[0].ok;

  test('com os papéis do Supabase e os privilégios padrão, a 479 deixa a view fechada', async () => {
    // O CI não tem os papéis: criados aqui e revertidos no SAVEPOINT. Sem
    // permissão de criar papel, o que se confere é o banco como está.
    await client.query('SAVEPOINT papeis');
    try {
      for (const p of PAPEIS) {
        await client.query(`DO $$ BEGIN CREATE ROLE ${p}; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
      }
    } catch (e) {
      if (e.code !== '42501') throw e;
      await client.query('ROLLBACK TO SAVEPOINT papeis');
    }
    const { rows } = await client.query(`SELECT rolname FROM pg_roles WHERE rolname = ANY($1)`, [PAPEIS]);
    expect(rows.length).toBeGreaterThan(0);

    for (const { rolname } of rows) {
      // O que o Supabase dá sozinho a toda tabela nova de public.
      await client.query(`GRANT ALL ON customer_credit_conta TO ${rolname}`);
      expect(await podeLer(rolname)).toBe(true);
    }
    await client.query(migration);
    for (const { rolname } of rows) expect(await podeLer(rolname)).toBe(false);
  });

  test('sem os papéis (CI), a 479 roda sem erro', async () => {
    await client.query(migration);
    const { rows } = await client.query(`SELECT to_regclass('public.customer_credit_conta') IS NOT NULL AS ok`);
    expect(rows[0].ok).toBe(true);
  });
});

// ── M1 ──────────────────────────────────────────────────────────────────────

test('M1. cancelar devolução grava credit_used = conta, sem inflar', async () => {
  const cid = await cliente();
  const v = await fiado(cid, 300, { installments: 3, firstDueDate: VENCE });
  // Devolve 100 de 300: 1/3 do item.
  await client.query(`UPDATE sale_items SET quantity = 3, unit_price = 100 WHERE id = $1`, [v.itemId]);
  await chama('post', `/credit/sales/${v.saleId}/refund`, { items: [{ sale_item_id: v.itemId, quantity: 1 }] });
  expect((await ver(cid)).saldo).toBe(200);
  expect(await creditUsed(cid)).toBe(200);

  const { rows } = await client.query(
    `SELECT id FROM sales WHERE company_id = $1 AND customer_id = $2 AND type = 'devolucao'`, [companyId, cid]);
  await chama('post', `/sales/${rows[0].id}/cancel`, {});
  expect((await ver(cid)).saldo).toBe(300);
  expect(await creditUsed(cid)).toBe(300);
});

// ── M2 ──────────────────────────────────────────────────────────────────────

describe('M2. excluir carnê com outro carnê órfão no cliente', () => {
  async function recusado(cid, k) {
    const antes = await ver(cid);
    const r = await excluirCarne(cid, k);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CARNE_DIVERGENTE');
    const depois = await ver(cid);
    expect(depois.saldo).toBe(antes.saldo);
    expect(depois.razao).toBe(antes.razao);
    expect(depois.parcelas_abertas).toBe(antes.parcelas_abertas);
  }

  test('fiado 900 parcelado no carnê K + carnê órfão de 1.000: excluir K é recusado e nada muda', async () => {
    const cid = await cliente();
    await fiado(cid, 900);
    const k = await carneVazio(cid);
    await renegociar(cid, k, 900, 3); // "Parcelar saldo"
    await carneOrfao(cid, 1000);
    const c = await ver(cid);
    expect(c.razao).toBe(900);
    expect(c.saldo).toBe(900); // o órfão não prova dívida
    await recusado(cid, k);
  });

  test('fiado em carnê com cronograma solto já pago: a cobertura não soma, recusado', async () => {
    const cid = await cliente();
    const a = await lancar(cid, 300, 3);
    await renegociar(cid, a.accountId, 300, 1);
    await receber(cid, 300);
    // Fiado de 900 no MESMO carnê A (venda 1x sem data).
    await fiadoNoCarne(cid, 900, a.accountId);
    const k = await carneVazio(cid);
    await renegociar(cid, k, 900, 3);
    await carneOrfao(cid, 1000);
    const c = await ver(cid);
    expect(c.razao).toBe(900);
    expect(c.saldo).toBe(900);
    await recusado(cid, k);
  });

  test('razão 0 porque o pagamento caiu no órfão: não encerra a checagem, recusado', async () => {
    const cid = await cliente();
    await fiado(cid, 900);
    await carneOrfao(cid, 1000);
    const k = await carneVazio(cid);
    // Parcelar saldo com órfão aberto não existe pela rota (saldo sem parcela
    // = 0); o cronograma de K entra como a rota o gravaria sem o órfão.
    await client.query(
      `INSERT INTO credit_installments (company_id, customer_id, installment_number, total_installments,
                                        amount_due, due_date, status, covered_amount, account_id)
       VALUES ($1, $2, 1, 1, 900, CURRENT_DATE + 60, 'pending', 0, $3)`, [companyId, cid, k]);
    await receber(cid, 900);
    const c = await ver(cid);
    expect(c.razao).toBe(0);
    expect(c.saldo).toBe(0);
    await recusado(cid, k);
  });

  test('K com débito próprio menor que o cronograma (fiado dele + de outra compra): recusado', async () => {
    const cid = await cliente();
    await fiado(cid, 900);
    const proprio = await fiado(cid, 200);
    await renegociar(cid, proprio.accountId, 1100, 2);
    await client.query(
      `UPDATE customer_credit_transactions SET sale_id = NULL, source = 'manual' WHERE account_id = $1 AND type = 'debit'`,
      [proprio.accountId]);
    await carneOrfao(cid, 1000);
    await recusado(cid, proprio.accountId);
  });

  test('órfão puro: exclui, as parcelas saem e o saldo não mexe', async () => {
    const cid = await cliente();
    const orfao = await carneOrfao(cid, 1000);
    expect((await ver(cid)).saldo).toBe(0);
    const r = await excluirCarne(cid, orfao);
    expect(r.status).toBe(200);
    expect(r.body.new_balance).toBe(0);
    const c = await ver(cid);
    expect(c.saldo).toBe(0);
    expect(c.parcelas_abertas).toBe(0);
  });

  test('órfão ao lado de carnê em dia e de carnê renegociado: exclui só ele', async () => {
    const cid = await cliente();
    await lancar(cid, 300, 3);
    const b = await lancar(cid, 200, 2);
    await renegociar(cid, b.accountId, 220, 2);
    const orfao = await carneOrfao(cid, 1000);
    expect((await ver(cid)).saldo).toBe(520);
    const r = await excluirCarne(cid, orfao);
    expect(r.status).toBe(200);
    const c = await ver(cid);
    expect(c.saldo).toBe(520);
    expect(c.razao).toBe(520);
    expect(c.parcelas_abertas).toBe(520);
  });

  test('limite: órfão de quem tem fiado sem parcela, mesmo quitado, fica travado', async () => {
    const cid = await cliente();
    await fiado(cid, 100);
    await receber(cid, 100);
    const orfao = await carneOrfao(cid, 1000);
    expect((await ver(cid)).saldo).toBe(0);
    await recusado(cid, orfao);
  });

  test('juros fora do débito (parcelas do próprio lançamento): exclui e a conta cai o aberto', async () => {
    const cid = await cliente();
    await fiado(cid, 900);
    const l = await lancar(cid, 1000, 2, { interest_rate: 0.3 });
    // Como o lançamento antigo gravava: o débito só com o principal.
    await client.query(`UPDATE customer_credit_transactions SET amount = 1000 WHERE id = $1`, [l.txId]);
    expect((await ver(cid)).saldo).toBe(2200);
    const r = await excluirCarne(cid, l.accountId);
    expect(r.status).toBe(200);
    const c = await ver(cid);
    expect(c.saldo).toBe(900);
    expect(c.razao).toBe(900);
  });
});

// ── M3 ──────────────────────────────────────────────────────────────────────

describe('M3. encargo pago e renegociação', () => {
  async function comEncargo(cid) {
    await ledger._getOrCreatePlanConfig(client, companyId);
    await client.query(
      `UPDATE credit_plan_configs SET late_charges_enabled = true, late_grace_days = 0,
              late_fee_rate = 0.02, late_interest_daily = 0 WHERE company_id = $1`, [companyId]);
    const l = await lancar(cid, 1000, 1, { first_due_date: '2026-01-10', entry_date: '2026-01-01' });
    await receber(cid, 120); // 20 de multa (2%) + 100 de principal
    return l;
  }

  test('sem desconto: conta e carnê batem', async () => {
    const cid = await cliente();
    const l = await comEncargo(cid);
    let c = await ver(cid);
    expect(c.encargos).toBe(20);
    expect(c.saldo).toBe(900);
    expect(c.parcelas_abertas).toBe(900);
    await renegociar(cid, l.accountId, 900, 3);
    c = await ver(cid);
    expect(c.saldo).toBe(900);
    expect(c.parcelas_abertas).toBe(900);
  });

  test('com desconto: o desconto inteiro vai ao razão e a conta segue o carnê', async () => {
    const cid = await cliente();
    const l = await comEncargo(cid);
    await renegociar(cid, l.accountId, 800, 2);
    const c = await ver(cid);
    expect(c.parcelas_abertas).toBe(800);
    expect(c.saldo).toBe(800);
  });

  test('o alarme não conta o encargo como razão abaixo dos carnês', async () => {
    const cid = await cliente();
    await comEncargo(cid);
    const divs = await integrity.findContaDivergences(client, { limit: 100000 });
    expect(divs.find((d) => d.customer_id === cid)).toBeUndefined();
  });
});

// ── Prova viva ──────────────────────────────────────────────────────────────

describe('prova viva: parcela sozinha não sobe a conta', () => {
  const excluir = (txId) => chama('delete', `/credit/transaction/${txId}`);
  const cancelar = (saleId) => chama('post', `/sales/${saleId}/cancel`, {});

  async function confere(cid, { razao, saldo, parcelas }) {
    const c = await ver(cid);
    expect({ razao: c.razao, saldo: c.saldo, parcelas: c.parcelas_abertas })
      .toEqual({ razao, saldo, parcelas });
  }

  test('B1. cancelar venda depois de "Parcelar saldo": a conta não sobe', async () => {
    const cid = await cliente();
    const v = await fiado(cid, 900);
    const k = await carneVazio(cid);
    await renegociar(cid, k, 900, 3);
    await confere(cid, { razao: 900, saldo: 900, parcelas: 900 });
    await cancelar(v.saleId);
    await confere(cid, { razao: 0, saldo: 0, parcelas: 900 }); // parcela solta: alarme
    const divs = await integrity.findContaDivergences(client, { limit: 100000 });
    expect(divs.find((d) => d.customer_id === cid).parcelas_acima).toBe(900);
  });

  test('B2. venda 300 renegociada, paga 300 e cancelada: -300; com outro carnê de 500: 200', async () => {
    const cid = await cliente();
    const v = await fiado(cid, 300, { installments: 3, firstDueDate: VENCE });
    await renegociar(cid, v.accountId, 300, 2);
    await receber(cid, 300);
    await confere(cid, { razao: 0, saldo: 0, parcelas: 0 });
    await cancelar(v.saleId);
    let c = await ver(cid);
    expect(c.razao).toBe(-300);
    expect(c.saldo).toBe(-300);
    await lancar(cid, 500, 5);
    c = await ver(cid);
    expect(c.razao).toBe(200);
    expect(c.saldo).toBe(200);
  });

  test('excluir lançamento com parcela paga: o que ela pagou é crédito', async () => {
    const cid = await cliente();
    const l = await lancar(cid, 300, 3);
    await receber(cid, 100);
    await excluir(l.txId);
    await confere(cid, { razao: -100, saldo: -100, parcelas: 0 });
  });

  test('excluir lançamento renegociado (300 -> 330): a conta é o razão e nenhuma parcela muda', async () => {
    const cid = await cliente();
    const l = await lancar(cid, 300, 3);
    await renegociar(cid, l.accountId, 330, 3);
    await excluir(l.txId);
    await confere(cid, { razao: 30, saldo: 30, parcelas: 330 });
  });

  test('excluir lançamento renegociado e pago em parte: o crédito aparece', async () => {
    const cid = await cliente();
    const l = await lancar(cid, 300, 3);
    await renegociar(cid, l.accountId, 300, 2, );
    await receber(cid, 150);
    await excluir(l.txId);
    const c = await ver(cid);
    expect(c.razao).toBe(-150);
    expect(c.saldo).toBe(-150);
  });

  test('X e Y juntados no mesmo carnê, excluir X: a conta fica em Y e o cronograma junto não muda', async () => {
    const cid = await cliente();
    const x = await lancar(cid, 300, 3);
    const y = await lancar(cid, 200, 2);
    await juntar(cid, [x.accountId, y.accountId], 5);
    await excluir(x.txId);
    await confere(cid, { razao: 200, saldo: 200, parcelas: 500 });
  });

  test('X e Y lançados no mesmo carnê, excluir X: só as parcelas de X saem', async () => {
    const cid = await cliente();
    const x = await lancar(cid, 300, 3);
    await lancar(cid, 200, 2, { new_account: undefined, account_id: x.accountId });
    await excluir(x.txId);
    await confere(cid, { razao: 200, saldo: 200, parcelas: 200 });
  });

  test('fiado no carnê de uma parcela solta já paga: conta e razão', async () => {
    const cid = await cliente();
    const a = await lancar(cid, 300, 3);
    await renegociar(cid, a.accountId, 300, 1);
    await receber(cid, 300);
    await fiadoNoCarne(cid, 900, a.accountId);
    await confere(cid, { razao: 900, saldo: 900, parcelas: 0 });
  });

  test('parcela órfã paga em parte e renegociada: a conta é o razão', async () => {
    const cid = await cliente();
    const orfao = await carneOrfao(cid, 1000);
    await receber(cid, 200);
    await renegociar(cid, orfao, 800, 4);
    await confere(cid, { razao: -200, saldo: -200, parcelas: 800 });
  });

  test('venda com juros de antes do tq-22 (débito do principal): a conta sobe só os juros do snapshot', async () => {
    const cid = await cliente();
    const v = await fiado(cid, 1000, { installments: 4, firstDueDate: VENCE, interestRate: 0.1 });
    await confere(cid, { razao: 1100, saldo: 1100, parcelas: 1100 });
    await client.query(`UPDATE customer_credit_transactions SET amount = 1000 WHERE sale_id = $1 AND type = 'debit'`, [v.saleId]);
    await confere(cid, { razao: 1000, saldo: 1100, parcelas: 1100 });
    // Cancelada, a prova acaba.
    await cancelar(v.saleId);
    await confere(cid, { razao: 0, saldo: 0, parcelas: 0 });
  });

  test('limite: os mesmos juros, depois de renegociar, ficam no razão', async () => {
    const cid = await cliente();
    const l = await lancar(cid, 1000, 2, { interest_rate: 0.3 });
    await client.query(`UPDATE customer_credit_transactions SET amount = 1000 WHERE id = $1`, [l.txId]);
    await confere(cid, { razao: 1000, saldo: 1300, parcelas: 1300 });
    await renegociar(cid, l.accountId, 1300, 4);
    await confere(cid, { razao: 1000, saldo: 1000, parcelas: 1300 });
  });

  test('unificar compra nova no carnê não conta o saldo antigo duas vezes', async () => {
    const cid = await cliente();
    const v1 = await fiado(cid, 600, { installments: 3, firstDueDate: VENCE });
    const v2 = await fiado(cid, 400, { installments: 2, firstDueDate: VENCE, accountId: v1.accountId });
    await ledger.applyUnify(client, {
      companyId, customerId: cid, accountId: v1.accountId, newAmount: 0, installments: 4,
      firstDueDate: VENCE, interestRate: 0, saleId: v2.saleId,
    });
    const c = await ver(cid);
    expect(c.razao).toBe(1000);
    expect(c.saldo).toBe(1000);
  });

  test('devolução parcial de venda com juros fora do débito: fica no razão', async () => {
    const cid = await cliente();
    const v = await fiado(cid, 300, { installments: 3, firstDueDate: VENCE, interestRate: 0.1 });
    await client.query(`UPDATE customer_credit_transactions SET amount = 300 WHERE sale_id = $1 AND type = 'debit'`, [v.saleId]);
    await client.query(`UPDATE sale_items SET quantity = 3, unit_price = 100 WHERE id = $1`, [v.itemId]);
    await chama('post', `/credit/sales/${v.saleId}/refund`, { items: [{ sale_item_id: v.itemId, quantity: 1 }] });
    const c = await ver(cid);
    expect(c.razao).toBe(200);
    expect(c.saldo).toBe(200);
  });
});
