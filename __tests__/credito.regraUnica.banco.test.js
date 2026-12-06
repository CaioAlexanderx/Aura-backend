// ============================================================
// AURA CREDITO -- a REGRA UNICA entre o saldo e as parcelas
// (Postgres real, 06/12/2026)
//
// services/credit/equilibrio.js: nenhuma escrita pode deixar as parcelas
// abertas somando MAIS do que a cliente deve, nem deixar SEM parcela uma
// divida que tinha parcela. Cada cenario abaixo e um caminho de escrita que,
// antes, quebrava a regra -- com clientes e valores ficticios:
//
//   1. compra juntada ao carne (unificar) e depois cancelada: so o valor dela
//      sai das parcelas; a divida antiga continua com parcela
//   2. recebimento desfeito depois de renegociar: o valor volta a ser devido
//      E ganha uma parcela nova ("Recebimento desfeito")
//   3. renegociar "pelo saldo": as parcelas novas somam o que a cliente deve
//      (sem a opcao, a renegociacao continua igual a de sempre)
//   4. cliente com credito compra parcelado: o credito abate as primeiras
//      parcelas
//   5. lancamento excluido que tinha recebimento: o recebimento vai para as
//      parcelas de outro carne, em vez de virar parcela cobrando a mais
//   6. devolucao de compra que estava dentro do cronograma de outra: as
//      parcelas perdem o valor devolvido
//   7. unificar que chega duas vezes: a segunda nao dobra o valor nas parcelas
//   8. credito que cobriu parcela e depois foi desfeito: a parcela volta
//   9. conferir: fiado e desenho, parcela perdida e defeito
//  10. acertar: a lojista escolhe o numero certo e o outro acompanha
//  11. lancamento manual de cliente com credito: abate as parcelas novas
//
// Uma transacao revertida no afterAll -- zero residuo. NUMERIC chega como
// string neste Pool cru: toda leitura passa por Number().
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let ledger;
let refund;
let reschedule;
let equilibrio;
let undoPayment;
let undoManualEntry;

const userId    = uuid();
const companyId = uuid();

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

  ledger = require('../src/services/credit/ledger');
  refund = require('../src/services/credit/refund');
  reschedule = require('../src/services/credit/reschedule');
  equilibrio = require('../src/services/credit/equilibrio');
  ({ undoPayment } = require('../src/services/credit/undoPayment'));
  ({ undoManualEntry } = require('../src/services/credit/undoManualEntry'));

  await client.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_method TEXT`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS credit_plan_snapshot JSONB`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS refund_abatement JSONB`);
  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture regra unica')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, pdv_settings)
     VALUES ($1, $2, 'Fixture Loja regra unica', '{"crediario_enabled":"true"}'::jsonb)`,
    [companyId, userId]
  );
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

// -- fixtures -----------------------------------------------------------------

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = { id: userId }; next(); });
  a.use('/companies/:id/credit', require('../src/routes/credit'));
  a.use('/companies/:id/credit', require('../src/routes/creditUnify'));
  a.use('/companies/:id/credit', require('../src/routes/creditReschedule'));
  a.use('/companies/:id/credit', require('../src/routes/creditConferencia'));
  return a;
}
const base = () => `/companies/${companyId}/credit`;
const daqui = (dias) => new Date(Date.now() + dias * 86400000).toISOString().slice(0, 10);

// Cada teste num savepoint proprio: um que falha nao derruba os seguintes.
beforeEach(() => client.query('SAVEPOINT teste'));
afterEach(() => client.query('ROLLBACK TO SAVEPOINT teste'));

async function cliente(nome) {
  const id = uuid();
  await client.query(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, $3)`, [id, companyId, nome]);
  await ledger._getOrCreateProfile(client, companyId, id);
  return id;
}

async function carne(customerId, nome) {
  const id = uuid();
  await client.query(
    `INSERT INTO credit_accounts (id, company_id, customer_id, name, status) VALUES ($1, $2, $3, $4, 'open')`,
    [id, companyId, customerId, nome]
  );
  return id;
}

/** Venda no crediario pelo caminho de verdade (createCreditSale). */
async function vender(customerId, accountId, amount, installments, firstDueDate = null) {
  const saleId = uuid();
  await client.query(
    `INSERT INTO sales (id, company_id, customer_id, total_amount, payment_method, status, type)
     VALUES ($1, $2, $3, $4, 'crediario', 'completed', 'sale')`,
    [saleId, companyId, customerId, amount]
  );
  const itemId = uuid();
  await client.query(
    `INSERT INTO sale_items (id, sale_id, quantity, unit_price, total_price, product_name_snapshot)
     VALUES ($1, $2, 1, $3, $3, 'Item')`,
    [itemId, saleId, amount]
  );
  const r = await ledger.createCreditSale(client, {
    companyId, customerId, saleId, amount, installments, accountId, createdBy: userId, firstDueDate,
  });
  return { saleId, itemId, r };
}

/** A compra nova que vai ser juntada ao carne: o PDV unifica em seguida. */
async function venderParaUnificar(customerId, accountId, amount) {
  const v = await vender(customerId, accountId, amount, 1, daqui(30));
  await client.query(
    `UPDATE credit_installments SET status = 'cancelled' WHERE company_id = $1 AND sale_id = $2`,
    [companyId, v.saleId]
  );
  return v;
}

async function receber(customerId, amount, accountId = null) {
  return ledger.applyPayment(client, { companyId, customerId, amount, method: 'dinheiro', accountId, createdBy: userId });
}

async function fiado(customerId, amount) {
  await client.query(
    `INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount, notes, source)
     VALUES ($1, $2, 'debit', $3, 'Fiado', 'sale')`,
    [companyId, customerId, amount]
  );
}

async function creditoNaLoja(customerId, amount) {
  const { rows } = await client.query(
    `INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount, payment_method, notes, source)
     VALUES ($1, $2, 'payment', $3, 'crediario_credito', 'Credito de troca', 'credito_troca') RETURNING id`,
    [companyId, customerId, amount]
  );
  return rows[0].id;
}

/** Lancamento manual gravado como a rota grava: debito + parcelas com transaction_id. */
async function lancar(customerId, accountId, parcelas) {
  const total = parcelas.reduce((a, b) => a + b, 0);
  const { rows } = await client.query(
    `INSERT INTO customer_credit_transactions
       (company_id, customer_id, type, amount, notes, source, created_by, account_id, created_at)
     VALUES ($1, $2, 'debit', $3, 'Lancamento manual', 'manual', $4, $5, NOW() - interval '2 days') RETURNING id`,
    // (no banco de verdade o lancamento e de outro dia; aqui tudo roda numa
    // transacao so e NOW() e o mesmo instante para todo mundo)
    [companyId, customerId, total, userId, accountId]
  );
  for (let i = 0; i < parcelas.length; i++) {
    await client.query(
      `INSERT INTO credit_installments
         (company_id, sale_id, customer_id, installment_number, total_installments,
          amount_due, due_date, status, covered_amount, account_id, transaction_id, created_at)
       VALUES ($1, NULL, $2, $3, $4, $5, CURRENT_DATE + ($3::int * 30), 'pending', 0, $6, $7, NOW() - interval '2 days')`,
      [companyId, customerId, i + 1, parcelas.length, parcelas[i], accountId, rows[0].id]
    );
  }
  return rows[0].id;
}

const conta = async (customerId) => {
  const m = await equilibrio.medir(client, companyId, customerId);
  return { saldo: m.saldo, abertas: m.abertas };
};

const abertasDe = async (customerId) => {
  const { rows } = await client.query(
    `SELECT amount_due, covered_amount, notes, sale_id, account_id
       FROM credit_installments
      WHERE company_id = $1 AND customer_id = $2 AND status IN ('pending','overdue')
      ORDER BY due_date, installment_number`,
    [companyId, customerId]
  );
  return rows.map((r) => ({
    falta: Math.round((Number(r.amount_due) - Number(r.covered_amount || 0)) * 100) / 100,
    notes: r.notes, sale_id: r.sale_id, account_id: r.account_id,
  }));
};

const ultimoPagamento = async (customerId) => {
  const { rows } = await client.query(
    `SELECT id FROM customer_credit_transactions
      WHERE company_id = $1 AND customer_id = $2 AND type = 'payment'
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [companyId, customerId]
  );
  return rows[0].id;
};

// -- 1 ------------------------------------------------------------------------

test('1. compra juntada ao carne e cancelada: so o valor dela sai das parcelas', async () => {
  const c = await cliente('Cliente Um');
  const k = await carne(c, 'Carne');
  await vender(c, k, 600, 1, daqui(30));
  expect(await conta(c)).toEqual({ saldo: 600, abertas: 600 });

  // Compra nova de 240 no mesmo carne, unificada em 2x de 420.
  const nova = await venderParaUnificar(c, k, 240);
  await ledger.applyUnify(client, {
    companyId, customerId: c, accountId: k, newAmount: 240, installments: 2, saleId: nova.saleId,
  });
  expect(await conta(c)).toEqual({ saldo: 840, abertas: 840 });

  // A lojista cancela a compra nova.
  await ledger.cancelCreditSale(client, { companyId, saleId: nova.saleId });

  // Antes: as DUAS parcelas saiam (R$ 840) e os R$ 600 antigos ficavam sem parcela.
  expect(await conta(c)).toEqual({ saldo: 600, abertas: 600 });
});

// -- 2 ------------------------------------------------------------------------

test('2. recebimento desfeito depois de renegociar: o valor volta com parcela', async () => {
  const c = await cliente('Cliente Dois');
  const k = await carne(c, 'Carne');
  await vender(c, k, 1500, 3);
  await receber(c, 300, k);
  const pagamento = await ultimoPagamento(c);
  expect(await conta(c)).toEqual({ saldo: 1200, abertas: 1200 });

  await reschedule.applyReschedule(client, {
    companyId, customerId: c, accountId: k, total: null, installments: 3, createdBy: userId,
  });
  expect(await conta(c)).toEqual({ saldo: 1200, abertas: 1200 });

  const r = await undoPayment(client, { companyId, transactionId: pagamento });

  // Antes: saldo 1.500 com parcelas de 1.200 -- R$ 300 sem parcela.
  expect(await conta(c)).toEqual({ saldo: 1500, abertas: 1500 });
  expect(r.rescheduled).toBeTruthy();
  const abertas = await abertasDe(c);
  const nova = abertas.find((p) => p.notes && /Recebimento desfeito/.test(p.notes));
  expect(nova.falta).toBe(300);
  expect(nova.account_id).toBe(k);
});

test('2b. recebimento desfeito com a parcela ainda la: reabre a parcela, sem parcela nova', async () => {
  const c = await cliente('Cliente Dois B');
  const k = await carne(c, 'Carne');
  await vender(c, k, 300, 3);
  await receber(c, 100, k);
  const r = await undoPayment(client, { companyId, transactionId: await ultimoPagamento(c) });
  expect(await conta(c)).toEqual({ saldo: 300, abertas: 300 });
  expect(r.rescheduled).toBeFalsy();
  expect((await abertasDe(c)).length).toBe(3);
});

// -- 3 ------------------------------------------------------------------------

async function clienteComParcelaPerdida() {
  const c = await cliente('Cliente Tres');
  const k = await carne(c, 'Carne');
  const v = await vender(c, k, 1000, 2);
  // O defeito antigo, fabricado: uma parcela de 500 se perdeu.
  await client.query(
    `UPDATE credit_installments SET status = 'cancelled'
      WHERE id = (SELECT id FROM credit_installments WHERE company_id = $1 AND sale_id = $2
                   ORDER BY installment_number DESC LIMIT 1)`,
    [companyId, v.saleId]
  );
  return { c, k };
}

test('3. renegociar sem a opcao continua igual: parte das parcelas do carne', async () => {
  const { c, k } = await clienteComParcelaPerdida();
  expect(await conta(c)).toEqual({ saldo: 1000, abertas: 500 });
  await reschedule.applyReschedule(client, {
    companyId, customerId: c, accountId: k, total: null, installments: 2, createdBy: userId,
  });
  expect(await conta(c)).toEqual({ saldo: 1000, abertas: 500 });
});

test('3b. renegociar pelo saldo: as parcelas novas somam o que a cliente deve', async () => {
  const { c, k } = await clienteComParcelaPerdida();
  const r = await reschedule.applyReschedule(client, {
    companyId, customerId: c, accountId: k, total: null, installments: 4,
    createdBy: userId, ajustarAoSaldo: true,
  });
  expect(r.ajustado_ao_saldo).toBe(true);
  expect(r.target_total).toBe(1000);
  // O razao nao muda: a divida era 1.000 e continua 1.000.
  expect(await conta(c)).toEqual({ saldo: 1000, abertas: 1000 });
  expect((await abertasDe(c)).map((p) => p.falta)).toEqual([250, 250, 250, 250]);
});

test('3c. pela rota: a previa mostra a divida sem parcela e o POST refaz pelo saldo', async () => {
  const { c, k } = await clienteComParcelaPerdida();
  const previa = await request(app())
    .get(`${base()}/customers/${c}/accounts/${k}/reschedule/preview?installments=2`);
  expect(previa.status).toBe(200);
  expect(previa.body.saldo_sem_parcela).toBe(500);
  expect(previa.body.base_pelo_saldo).toBe(1000);
  expect(previa.body.target_total).toBe(500);

  const feito = await request(app())
    .post(`${base()}/customers/${c}/accounts/${k}/reschedule`)
    .send({ installments: 2, ajustar_ao_saldo: true });
  expect(feito.status).toBe(200);
  expect(await conta(c)).toEqual({ saldo: 1000, abertas: 1000 });
});

test('3d. renegociar pelo saldo com parcelas A MAIS: as novas somam so o que e devido', async () => {
  const c = await cliente('Cliente Tres D');
  const k = await carne(c, 'Carne');
  await vender(c, k, 600, 2);
  // Defeito antigo fabricado: o debito encolheu e as parcelas nao.
  await client.query(
    `UPDATE customer_credit_transactions SET amount = 400 WHERE company_id = $1 AND customer_id = $2 AND type = 'debit'`,
    [companyId, c]
  );
  expect(await conta(c)).toEqual({ saldo: 400, abertas: 600 });
  await reschedule.applyReschedule(client, {
    companyId, customerId: c, accountId: k, total: null, installments: 2,
    createdBy: userId, ajustarAoSaldo: true,
  });
  expect(await conta(c)).toEqual({ saldo: 400, abertas: 400 });
});

// -- 4 ------------------------------------------------------------------------

test('4. cliente com credito compra parcelado: o credito abate as primeiras parcelas', async () => {
  const c = await cliente('Cliente Quatro');
  const k = await carne(c, 'Carne');
  await creditoNaLoja(c, 230);
  await vender(c, k, 600, 3);
  // Antes: saldo 370 com parcelas de 600.
  expect(await conta(c)).toEqual({ saldo: 370, abertas: 370 });
  expect((await abertasDe(c)).map((p) => p.falta)).toEqual([170, 200]);
});

// -- 5 ------------------------------------------------------------------------

test('5. lancamento excluido que tinha recebimento: o valor vai para outro carne', async () => {
  const c = await cliente('Cliente Cinco');
  const k1 = await carne(c, 'Carne 1');
  const k2 = await carne(c, 'Carne 2');
  await vender(c, k1, 300, 3);
  const tx = await lancar(c, k2, [100, 100]);
  await receber(c, 100, k2);
  expect(await conta(c)).toEqual({ saldo: 400, abertas: 400 });

  await undoManualEntry(client, { companyId, transactionId: tx });

  // Antes: saldo 200 (300 - 100 recebidos) com parcelas de 300.
  expect(await conta(c)).toEqual({ saldo: 200, abertas: 200 });
});

test('5b. lancamento excluido depois de renegociado: as parcelas novas acompanham', async () => {
  const c = await cliente('Cliente Cinco B');
  const k = await carne(c, 'Carne');
  await vender(c, k, 300, 3);
  const tx = await lancar(c, k, [100, 100]);
  await reschedule.applyReschedule(client, {
    companyId, customerId: c, accountId: k, total: null, installments: 5, createdBy: userId,
  });
  expect(await conta(c)).toEqual({ saldo: 500, abertas: 500 });

  await undoManualEntry(client, { companyId, transactionId: tx });
  expect(await conta(c)).toEqual({ saldo: 300, abertas: 300 });
});

// -- 6 ------------------------------------------------------------------------

test('6. devolucao de compra que estava no cronograma de outra', async () => {
  const c = await cliente('Cliente Seis');
  const k = await carne(c, 'Carne');
  const antiga = await vender(c, k, 400, 2);
  const nova = await venderParaUnificar(c, k, 200);
  await ledger.applyUnify(client, {
    companyId, customerId: c, accountId: k, newAmount: 200, installments: 3, saleId: nova.saleId,
  });
  expect(await conta(c)).toEqual({ saldo: 600, abertas: 600 });

  // Devolve a compra ANTIGA inteira: as parcelas dela agora levam a marca da nova.
  await refund.refundCreditSale(client, {
    companyId, saleId: antiga.saleId, items: [{ sale_item_id: antiga.itemId, quantity: 1 }],
    reason: 'Devolucao',
  });
  expect(await conta(c)).toEqual({ saldo: 200, abertas: 200 });
});

// -- 7 ------------------------------------------------------------------------

test('7. unificar que chega duas vezes nao dobra o valor nas parcelas', async () => {
  const c = await cliente('Cliente Sete');
  const k = await carne(c, 'Carne');
  await vender(c, k, 500, 1, daqui(30));
  const nova = await venderParaUnificar(c, k, 300);
  const corpo = { amount: 300, installments: 2, sale_id: nova.saleId };
  const url = `${base()}/customers/${c}/accounts/${k}/unify`;

  const um = await request(app()).post(url).send(corpo);
  expect(um.status).toBe(200);
  expect(um.body.equilibrio).toBeUndefined();
  expect(await conta(c)).toEqual({ saldo: 800, abertas: 800 });

  const dois = await request(app()).post(url).send(corpo);
  expect(dois.status).toBe(200);
  // Antes: parcelas de 1.100 para uma divida de 800.
  expect(dois.body.equilibrio.tipo).toBe('encolher');
  expect(await conta(c)).toEqual({ saldo: 800, abertas: 800 });
});

// -- 8 ------------------------------------------------------------------------

test('8. credito que entra abate as parcelas; desfeito, as parcelas voltam', async () => {
  const c = await cliente('Cliente Oito');
  const k = await carne(c, 'Carne');
  await vender(c, k, 300, 3);

  const antes = await equilibrio.medir(client, companyId, c);
  const creditoId = await creditoNaLoja(c, 150);
  const eq = await equilibrio.manter(client, {
    companyId, customerId: c, caminho: 'credito_de_troca', antes,
    seSobrar: 'cobrir', transactionId: creditoId, faltaPermitida: Infinity,
  });
  expect(eq.ajuste.tipo).toBe('cobrir');
  expect(await conta(c)).toEqual({ saldo: 150, abertas: 150 });
  expect((await abertasDe(c)).map((p) => p.falta)).toEqual([50, 100]);

  // A troca e cancelada: o credito sai e as parcelas voltam ao que eram.
  await equilibrio.descobrir(client, { companyId, transactionId: creditoId });
  await client.query(`DELETE FROM customer_credit_transactions WHERE id = $1`, [creditoId]);
  expect(await conta(c)).toEqual({ saldo: 300, abertas: 300 });
  expect((await abertasDe(c)).map((p) => p.falta)).toEqual([100, 100, 100]);
});

test('8b. a regra olha a VARIACAO: divergencia antiga nao e consertada de carona', async () => {
  const { c, k } = await clienteComParcelaPerdida();          // 1.000 de saldo, 500 em parcelas
  await vender(c, k, 200, 2);
  expect(await conta(c)).toEqual({ saldo: 1200, abertas: 700 });
  await receber(c, 100, k);
  expect(await conta(c)).toEqual({ saldo: 1100, abertas: 600 });
});

// -- 9 ------------------------------------------------------------------------

test('9. conferir: fiado e por desenho; parcela perdida e defeito; parcela a mais', async () => {
  const semParcela = await cliente('Cliente Nove A');
  await fiado(semParcela, 150);
  const a = await equilibrio.conferir(client, companyId, semParcela);
  expect(a).toMatchObject({ classe: 'fiado', por_desenho: true, diferenca: 0, sem_parcela: 150, acoes: ['parcelar_saldo'] });

  const { c: perdida } = await clienteComParcelaPerdida();
  const b = await equilibrio.conferir(client, companyId, perdida);
  expect(b).toMatchObject({
    classe: 'parcelas_a_menos', por_desenho: false, saldo: 1000, parcelas_abertas: 500, diferenca: 500,
    acoes: ['refazer_parcelas', 'baixar_do_saldo'],
  });

  // Fiado + parcelado no mesmo cliente: o fiado nao vira alarme.
  const misto = await cliente('Cliente Nove C');
  const k = await carne(misto, 'Carne');
  await vender(misto, k, 300, 3);
  await fiado(misto, 80);
  expect((await equilibrio.conferir(client, companyId, misto)).classe).toBe('fiado');

  const emDia = await cliente('Cliente Nove D');
  await vender(emDia, await carne(emDia, 'Carne'), 300, 3);
  expect(await equilibrio.conferir(client, companyId, emDia)).toMatchObject({ classe: 'ok', diferenca: 0, acoes: [] });
});

// -- 10 -----------------------------------------------------------------------

async function clienteComParcelaAMais() {
  const c = await cliente('Cliente Dez');
  const k = await carne(c, 'Carne');
  await vender(c, k, 600, 3);
  await client.query(
    `UPDATE customer_credit_transactions SET amount = 450 WHERE company_id = $1 AND customer_id = $2 AND type = 'debit'`,
    [companyId, c]
  );
  return { c, k };
}

test('10. acertar parcelas a mais pelo saldo: as ultimas parcelas perdem a diferenca', async () => {
  const { c } = await clienteComParcelaAMais();
  const ficha = await request(app()).get(`${base()}/customer/${c}`);
  expect(ficha.status).toBe(200);
  expect(ficha.body.conferencia).toMatchObject({ classe: 'parcelas_a_mais', diferenca: 150 });

  const r = await request(app()).post(`${base()}/customers/${c}/conferencia/acertar`).send({ lado: 'saldo' });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ acertado: true, acao: 'tirar_das_parcelas', valor: 150 });
  expect(r.body.depois.classe).toBe('ok');
  expect(await conta(c)).toEqual({ saldo: 450, abertas: 450 });
  expect((await abertasDe(c)).map((p) => p.falta)).toEqual([200, 200, 50]);

  // Repetir o pedido nao repete o acerto.
  const deNovo = await request(app()).post(`${base()}/customers/${c}/conferencia/acertar`).send({ lado: 'saldo' });
  expect(deNovo.body).toMatchObject({ acertado: false, motivo: 'NADA_A_ACERTAR' });
  expect(await conta(c)).toEqual({ saldo: 450, abertas: 450 });
});

test('10b. acertar parcelas a mais pelas parcelas: o saldo ganha a diferenca', async () => {
  const { c } = await clienteComParcelaAMais();
  const r = await request(app()).post(`${base()}/customers/${c}/conferencia/acertar`).send({ lado: 'parcelas' });
  expect(r.body).toMatchObject({ acertado: true, acao: 'somar_ao_saldo', valor: 150 });
  expect(await conta(c)).toEqual({ saldo: 600, abertas: 600 });
});

test('10c. acertar parcelas a menos pelas parcelas: o saldo perde a diferenca', async () => {
  const { c } = await clienteComParcelaPerdida();
  const r = await request(app()).post(`${base()}/customers/${c}/conferencia/acertar`).send({ lado: 'parcelas' });
  expect(r.body).toMatchObject({ acertado: true, acao: 'baixar_do_saldo', valor: 500 });
  expect(await conta(c)).toEqual({ saldo: 500, abertas: 500 });
});

test('10d. parcelas a menos pelo saldo pede a renegociacao; fiado nao tem o que acertar', async () => {
  const { c } = await clienteComParcelaPerdida();
  const r = await request(app()).post(`${base()}/customers/${c}/conferencia/acertar`).send({ lado: 'saldo' });
  expect(r.status).toBe(422);
  expect(r.body.code).toBe('USE_RENEGOCIAR');
  expect(await conta(c)).toEqual({ saldo: 1000, abertas: 500 });

  const f = await cliente('Cliente Dez D');
  await fiado(f, 90);
  const semAcerto = await request(app()).post(`${base()}/customers/${f}/conferencia/acertar`).send({ lado: 'parcelas' });
  expect(semAcerto.body).toMatchObject({ acertado: false, motivo: 'NADA_A_ACERTAR' });
  expect(await conta(f)).toEqual({ saldo: 90, abertas: 0 });

  const ruim = await request(app()).post(`${base()}/customers/${f}/conferencia/acertar`).send({ lado: 'x' });
  expect(ruim.status).toBe(400);
});

// -- 11 -----------------------------------------------------------------------

test('11. lancamento manual de cliente com credito: o credito abate as parcelas novas', async () => {
  const c = await cliente('Cliente Onze');
  await creditoNaLoja(c, 230);
  const r = await request(app()).post(`${base()}/manual-entry`).send({ customer_id: c, amount: 900, installments: 3 });
  expect(r.status).toBe(201);
  expect(r.body.credito_abatido).toBe(230);
  expect(r.body.new_balance).toBe(670);
  expect(await conta(c)).toEqual({ saldo: 670, abertas: 670 });
  expect((await abertasDe(c)).map((p) => p.falta)).toEqual([70, 300, 300]);

  // Sem credito, o lancamento nasce como sempre.
  const d = await cliente('Cliente Onze B');
  const s = await request(app()).post(`${base()}/manual-entry`).send({ customer_id: d, amount: 300, installments: 3 });
  expect(s.status).toBe(201);
  expect(s.body.credito_abatido).toBeUndefined();
  expect(await conta(d)).toEqual({ saldo: 300, abertas: 300 });
});
