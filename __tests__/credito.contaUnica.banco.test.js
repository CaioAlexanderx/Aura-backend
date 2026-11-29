// ============================================================
// AURA CRÉDITO — a conta do cliente de uma fonte só (Postgres real, 28/11/2026)
//
// Decisão do Caio: "o número 'a bater' é o que foi inserido pelo lojista; se
// não está batendo é erro de cálculo da engine". A conta sai da view
// customer_credit_conta (migration 479, services/credit/conta.js):
//
//   conta = razão + encargos pagos + o que os carnês cobram acima do razão
//
// Casos reconstruídos de produção (formas de 28/11/2026, valores reais, sem
// nome de cliente), cada um num cliente próprio:
//   Layali    1. junção + devolução: a venda devolvida tinha ido para o
//                cronograma do carnê junto; a conta fica no razão (e, com o
//                #1164, as parcelas encolhem junto)
//             2. cancelamento com recebimento: o crédito da cliente fica
//             3. venda sem débito no razão juntada no carnê: a conta segue
//                as parcelas
//   Valen     4. lançamento manual antigo: débito pelo principal, parcela
//                com 30% (renegociada): a conta é a parcela
//             5. parcela sem débito (o "Excluir" antigo) e um pagamento
//   Jenniffer 6. recebimento livre (FIFO) + parcela empurrada pelo lápis +
//                devolução parcial de venda parcelada: a conta é o razão
//   Juros     7. venda com juros de hoje (tq-22): conta = razão = parcelas
//             8. venda com juros de antes do tq-22: conta = parcelas; pagar
//                abate o que foi pago
//   e mais:   9. fiado sem carnê, 10. encargos pagos, 11. parcelas acima da
//             conta, 12. desconto de renegociação sobre parcela órfã,
//             13. excluir carnê divergente só de cálculo, 14. alarme,
//             15. credit_used segue a conta
//
// Nenhum teste muda parcela, débito ou pagamento para "consertar": só a
// leitura muda. Tudo numa transação revertida no afterAll.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let ledger;
let refund;
let conta;
let integrity;
let deleteCarne;

const userId    = uuid();
const companyId = uuid();

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  ledger = require('../src/services/credit/ledger');
  refund = require('../src/services/credit/refund');
  conta = require('../src/services/credit/conta');
  integrity = require('../src/services/credit/integrity');
  ({ deleteCarne } = require('../src/services/credit/deleteCarne'));

  // Colunas de produção que o CI não tem (ver credito.vendaComJurosDebitaTotal).
  await client.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payment_method TEXT`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS is_installment BOOLEAN`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS total_installments INTEGER`);
  await client.query(`ALTER TABLE sales ADD COLUMN IF NOT EXISTS credit_plan_snapshot JSONB`);

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Conta')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, is_active) VALUES ($1, $2, 'Fixture Loja Conta', true)`,
    [companyId, userId]
  );
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

// ── fixtures ────────────────────────────────────────────────────────────────

async function cliente() {
  const id = uuid();
  await client.query(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Cliente')`, [id, companyId]);
  await ledger._getOrCreateProfile(client, companyId, id);
  return id;
}

async function carne(customerId) {
  const { rows } = await client.query(
    `INSERT INTO credit_accounts (company_id, customer_id, name, status)
     VALUES ($1, $2, 'Carnê', 'open') RETURNING id`,
    [companyId, customerId]
  );
  return rows[0].id;
}

async function venda(customerId, total, { itens = null } = {}) {
  const saleId = uuid();
  await client.query(
    `INSERT INTO sales (id, company_id, customer_id, total_amount, payment_method, status, type)
     VALUES ($1, $2, $3, $4, 'crediario', 'completed', 'sale')`,
    [saleId, companyId, customerId, total]
  );
  const itemIds = [];
  for (const preco of itens || [total]) {
    const pid = uuid();
    await client.query(
      `INSERT INTO products (id, company_id, name, price, stock_qty) VALUES ($1, $2, 'Perfume', $3, 5)`,
      [pid, companyId, preco]
    );
    const iid = uuid();
    await client.query(
      `INSERT INTO sale_items (id, sale_id, product_id, quantity, unit_price, total_price, product_name_snapshot)
       VALUES ($1, $2, $3, 1, $4, $4, 'Perfume')`,
      [iid, saleId, pid, preco]
    );
    itemIds.push(iid);
  }
  return { saleId, itemIds };
}

async function razao(customerId, type, amount, { saleId = null, accountId = null, source = null } = {}) {
  const { rows } = await client.query(
    `INSERT INTO customer_credit_transactions
       (company_id, customer_id, sale_id, type, amount, notes, source, created_by, account_id)
     VALUES ($1, $2, $3, $4, $5, 'Fixture', $6, $7, $8) RETURNING id`,
    [companyId, customerId, saleId, type, amount,
     source || (type === 'payment' ? 'sale' : (saleId ? 'sale' : 'manual')), userId, accountId]
  );
  return rows[0].id;
}

async function parcela(customerId, amount, {
  saleId = null, accountId = null, txId = null, status = 'pending', covered = 0, n = 1, de = 1, due = '2026-12-10',
} = {}) {
  const { rows } = await client.query(
    `INSERT INTO credit_installments
       (company_id, sale_id, customer_id, installment_number, total_installments,
        amount_due, due_date, status, covered_amount, account_id, transaction_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [companyId, saleId, customerId, n, de, amount, due, status, covered, accountId, txId]
  );
  return rows[0].id;
}

const receber = (customerId, amount, extra = {}) =>
  ledger.applyPayment(client, { companyId, customerId, amount, method: 'pix', ...extra });

const ver = (customerId) => conta.contaDoCliente(client, companyId, customerId);

async function retrato(customerId) {
  const { rows } = await client.query(
    `SELECT
       (SELECT COALESCE(SUM(amount), 0) FROM customer_credit_transactions WHERE company_id = $1 AND customer_id = $2) AS razao_soma,
       (SELECT COUNT(*) FROM customer_credit_transactions WHERE company_id = $1 AND customer_id = $2)               AS razao_qtd,
       (SELECT COALESCE(SUM(amount_due), 0) + COALESCE(SUM(covered_amount), 0) FROM credit_installments
         WHERE company_id = $1 AND customer_id = $2)                                                            AS parcelas_soma,
       (SELECT string_agg(status, ',' ORDER BY id) FROM credit_installments WHERE company_id = $1 AND customer_id = $2) AS parcelas_status`,
    [companyId, customerId]
  );
  return rows[0];
}

// ── casos ───────────────────────────────────────────────────────────────────

describe('conta do cliente (customer_credit_conta)', () => {
  test('Layali 1. junção + devolução: a venda devolvida estava no cronograma junto; a conta é o razão', async () => {
    const cid = await cliente();
    const cA = await carne(cid);
    const cB = await carne(cid);
    const v1 = await venda(cid, 580);
    const v2 = await venda(cid, 630);
    await razao(cid, 'debit', 580, { saleId: v1.saleId, accountId: cA });
    await razao(cid, 'debit', 630, { saleId: v2.saleId, accountId: cB });
    // A junção cancelou as parcelas da venda e montou o cronograma no carnê
    // (sale_id nulo), como mergeCarnes grava.
    await parcela(cid, 290, { saleId: v1.saleId, accountId: cA, status: 'cancelled', n: 1, de: 2 });
    await parcela(cid, 290, { saleId: v1.saleId, accountId: cA, status: 'cancelled', n: 2, de: 2 });
    for (const [n, v] of [[1, 193.33], [2, 193.33], [3, 193.34]]) {
      await parcela(cid, v, { accountId: cA, n, de: 3 });
    }
    for (let n = 1; n <= 3; n++) await parcela(cid, 210, { saleId: v2.saleId, accountId: cB, n, de: 3 });

    // Devolução real da venda 1 inteira: não acha parcela da venda para abater.
    await refund.refundCreditSale(client, {
      companyId, saleId: v1.saleId, items: [{ sale_item_id: v1.itemIds[0], quantity: 1 }], reason: 'Devolução',
    });

    const c = await ver(cid);
    expect(c.razao).toBe(630);
    expect(c.saldo).toBe(630);           // a devolução vale; o carnê junto não
    expect(c.ajuste_calculo).toBe(0);
    // Desde o Aura-backend#1164 a devolução também encolhe o carnê junto, e as
    // parcelas batem com a conta. Antes dele ficavam 1.210 em parcelas
    // (580 acima da conta, o caso Layali de produção).
    expect(c.parcelas_abertas).toBe(630);
    expect(c.sem_parcela).toBe(0);
  });

  test('Layali 2. cancelamento de venda com recebimento: o crédito da cliente fica', async () => {
    const cid = await cliente();
    const cA = await carne(cid);
    const v = await venda(cid, 400);
    await razao(cid, 'debit', 400, { saleId: v.saleId, accountId: cA });
    await parcela(cid, 200, { saleId: v.saleId, accountId: cA, n: 1, de: 2, due: '2026-12-20' });
    await parcela(cid, 200, { saleId: v.saleId, accountId: cA, n: 2, de: 2, due: '2027-01-20' });
    await receber(cid, 360);
    await ledger.cancelCreditSale(client, { companyId, saleId: v.saleId });
    await client.query(`UPDATE sales SET status = 'cancelled' WHERE id = $1`, [v.saleId]);

    const cB = await carne(cid);
    const v2 = await venda(cid, 28);
    await razao(cid, 'debit', 28, { saleId: v2.saleId, accountId: cB });
    await parcela(cid, 14, { saleId: v2.saleId, accountId: cB, n: 1, de: 2 });
    await parcela(cid, 14, { saleId: v2.saleId, accountId: cB, n: 2, de: 2 });

    const c = await ver(cid);
    expect(c.razao).toBe(-332);
    expect(c.saldo).toBe(-332);
    expect(c.ajuste_calculo).toBe(0);
  });

  test('Layali 3. venda sem débito no razão, juntada no carnê: a conta segue as parcelas', async () => {
    const cid = await cliente();
    const cA = await carne(cid);
    const semDebito = await venda(cid, 350);
    const v2 = await venda(cid, 189);
    const v3 = await venda(cid, 1090);
    await razao(cid, 'debit', 189, { saleId: v2.saleId, accountId: cA });
    await razao(cid, 'debit', 711, { saleId: v3.saleId, accountId: cA });
    for (let n = 1; n <= 3; n++) {
      await parcela(cid, n === 3 ? 116.68 : 116.66, { saleId: semDebito.saleId, status: 'cancelled', n, de: 3 });
    }
    await parcela(cid, 189, { saleId: v2.saleId, accountId: cA, status: 'cancelled' });
    await parcela(cid, 639.5, { saleId: v3.saleId, accountId: cA, n: 1, de: 2 });
    await parcela(cid, 639.5, { saleId: v3.saleId, accountId: cA, n: 2, de: 2 });

    const antes = await retrato(cid);
    const c = await ver(cid);
    expect(c.razao).toBe(900);
    expect(c.saldo).toBe(1279);
    expect(c.ajuste_calculo).toBe(379);
    expect(c.sem_parcela).toBe(0);
    expect(await retrato(cid)).toEqual(antes); // só leitura
  });

  test('Valen 4. lançamento manual antigo: débito pelo principal, parcela com 30%: a conta é a parcela', async () => {
    const cid = await cliente();
    const tx = await razao(cid, 'debit', 500);
    await parcela(cid, 650, { txId: tx, status: 'cancelled', due: '2026-09-18' });
    await parcela(cid, 650, { due: '2026-09-02' }); // renegociada: sem transaction_id

    const c = await ver(cid);
    expect(c.razao).toBe(500);
    expect(c.saldo).toBe(650);
    expect(c.ajuste_calculo).toBe(150);
  });

  test('Valen 5. parcela sem débito (o "Excluir" antigo) e um pagamento livre', async () => {
    const cid = await cliente();
    await razao(cid, 'payment', 200);
    await parcela(cid, 1500, { status: 'overdue', due: '2026-10-07' });

    const c = await ver(cid);
    expect(c.razao).toBe(-200);
    expect(c.saldo).toBe(1300);
    expect(c.ajuste_calculo).toBe(1500);
  });

  test('Jenniffer 6. recebimento livre, parcela empurrada e devolução parcial: a conta é o razão', async () => {
    const cid = await cliente();
    const tx = await razao(cid, 'debit', 919);
    const p919 = await parcela(cid, 919, { txId: tx, due: '2026-07-16' });
    // R$180 por mês pelo "Receber pagamento" livre, com data retroativa.
    for (const dia of ['2026-07-07', '2026-08-07']) await receber(cid, 180, { paidAt: dia });
    // O lápis empurra o vencimento (só a data muda).
    await client.query(`UPDATE credit_installments SET due_date = '2027-01-08' WHERE id = $1`, [p919]);

    const v = await venda(cid, 358, { itens: [179, 179] });
    await razao(cid, 'debit', 358, { saleId: v.saleId });
    for (let n = 1; n <= 4; n++) await parcela(cid, 89.5, { saleId: v.saleId, n, de: 4 });
    await refund.refundCreditSale(client, {
      companyId, saleId: v.saleId, items: [{ sale_item_id: v.itemIds[0], quantity: 1 }], reason: 'Devolução',
    });

    const c = await ver(cid);
    expect(c.razao).toBe(919 - 360 + 358 - 179);
    expect(c.saldo).toBe(c.razao);
    expect(c.devolvido_das_parcelas).toBe(179);
    expect(c.ajuste_calculo).toBe(0);
    expect(c.parcelas_abertas).toBe(c.saldo);
  });

  test('Juros 7. venda com juros de hoje (tq-22): conta = razão = parcelas', async () => {
    const cid = await cliente();
    const v = await venda(cid, 1000);
    await ledger.createCreditSale(client, {
      companyId, customerId: cid, saleId: v.saleId, amount: 1000, installments: 4,
      interestRate: 0.1, firstDueDate: '2026-12-10', productNames: ['Perfume'], createdBy: userId,
    });

    const c = await ver(cid);
    expect(c.razao).toBe(1100);
    expect(c.saldo).toBe(1100);
    expect(c.parcelas_abertas).toBe(1100);
    expect(c.ajuste_calculo).toBe(0);
  });

  test('Juros 8. venda com juros de antes do tq-22: conta = parcelas; o pagamento abate', async () => {
    const cid = await cliente();
    const v = await venda(cid, 1000);
    await razao(cid, 'debit', 1000, { saleId: v.saleId }); // principal, como era
    for (let n = 1; n <= 4; n++) {
      await parcela(cid, 275, { saleId: v.saleId, n, de: 4, due: `2026-1${n % 3}-10` });
    }
    let c = await ver(cid);
    expect(c.saldo).toBe(1100);
    expect(c.ajuste_calculo).toBe(100);

    await receber(cid, 275);
    c = await ver(cid);
    expect(c.razao).toBe(725);
    expect(c.saldo).toBe(825);
    expect(c.parcelas_abertas).toBe(825);
  });

  test('9. fiado sem carnê: a conta é o razão e fica toda "sem parcela"', async () => {
    const cid = await cliente();
    const v = await venda(cid, 200);
    await razao(cid, 'debit', 200, { saleId: v.saleId });
    const c = await ver(cid);
    expect(c.saldo).toBe(200);
    expect(c.sem_parcela).toBe(200);
    expect(c.ajuste_calculo).toBe(0);
  });

  test('10. encargos pagos não abatem a dívida', async () => {
    const cid = await cliente();
    const tx = await razao(cid, 'debit', 200);
    await parcela(cid, 100, { txId: tx, status: 'paid', covered: 100, n: 1, de: 2 });
    await parcela(cid, 100, { txId: tx, n: 2, de: 2 });
    // R$110 pagos: R$100 de parcela + R$10 de multa carimbada na parcela.
    await razao(cid, 'payment', 110);
    await client.query(
      `UPDATE credit_installments SET late_fee = 10 WHERE customer_id = $1 AND installment_number = 1`, [cid]
    );
    const c = await ver(cid);
    expect(c.razao).toBe(90);
    expect(c.encargos).toBe(10);
    expect(c.saldo).toBe(100);
  });

  test('11. pagamento que não abateu parcela: a conta fica no razão, as parcelas acima dela', async () => {
    const cid = await cliente();
    const tx = await razao(cid, 'debit', 344.7);
    for (let n = 1; n <= 3; n++) await parcela(cid, 114.9, { txId: tx, n, de: 3 });
    await razao(cid, 'payment', 114.9); // gravado sem cobrir parcela
    const c = await ver(cid);
    expect(c.saldo).toBe(229.8);
    expect(c.parcelas_abertas).toBe(344.7);
    expect(c.sem_parcela).toBe(-114.9);
  });

  test('12. desconto de renegociação sobre parcela órfã: o crédito falso some', async () => {
    const cid = await cliente();
    await razao(cid, 'refund', 2128.9, { source: 'reschedule' });
    await razao(cid, 'payment', 1);
    await parcela(cid, 1, { status: 'paid', covered: 1 });
    const c = await ver(cid);
    expect(c.razao).toBe(-2129.9);
    expect(c.saldo).toBe(0);
  });

  test('13. excluir carnê divergente só de cálculo: exclui e a conta cai o aberto dele', async () => {
    const cid = await cliente();
    const cA = await carne(cid);
    const cB = await carne(cid);
    const tx = await razao(cid, 'debit', 500, { accountId: cA });
    await parcela(cid, 650, { accountId: cA, txId: tx });
    const txB = await razao(cid, 'debit', 90, { accountId: cB });
    await parcela(cid, 90, { accountId: cB, txId: txB });
    expect((await ver(cid)).saldo).toBe(740);

    const r = await deleteCarne(client, { companyId, customerId: cid, accountId: cA });
    expect(r.deleted).toBe(true);
    expect(r.removed_amount).toBe(650);
    const c = await ver(cid);
    expect(c.saldo).toBe(90);
    expect(r.new_balance).toBe(90);
  });

  test('13b. "Parcelar saldo" de outras compras continua travado e nada muda', async () => {
    const cid = await cliente();
    await razao(cid, 'debit', 400);
    const cA = await carne(cid);
    await parcela(cid, 400, { accountId: cA });
    const antes = await retrato(cid);
    let erro = null;
    try { await deleteCarne(client, { companyId, customerId: cid, accountId: cA }); } catch (e) { erro = e; }
    expect(erro && erro.code).toBe('CARNE_DIVERGENTE');
    expect(await retrato(cid)).toEqual(antes);
    expect((await ver(cid)).saldo).toBe(400);
  });

  test('14. o alarme diário vê o razão atrás dos carnês e as parcelas acima da conta', async () => {
    const atras = await cliente();
    await razao(atras, 'debit', 500);
    await parcela(atras, 650);
    const acima = await cliente();
    const tx = await razao(acima, 'debit', 100);
    await parcela(acima, 100, { txId: tx });
    await razao(acima, 'payment', 40);

    const divs = (await integrity.findContaDivergences(client, { limit: 100000 }))
      .filter((d) => d.company_id === companyId);
    const a = divs.find((d) => d.customer_id === atras);
    const b = divs.find((d) => d.customer_id === acima);
    expect(a).toMatchObject({ ledger_balance: 500, balance: 650, ajuste: 150, parcelas_acima: 0 });
    expect(b).toMatchObject({ ledger_balance: 60, balance: 60, ajuste: 0, parcelas_acima: 40 });

    const lojas = integrity.summarizeContaByCompany(divs);
    expect(lojas[0].company_id).toBe(companyId);
    expect(lojas[0].ajuste).toBeGreaterThanOrEqual(150);
  });

  test('15. credit_used (limite do Caixa) segue a conta', async () => {
    const cid = await cliente();
    const tx = await razao(cid, 'debit', 500);
    await parcela(cid, 650, { txId: tx });
    await ledger._updateCreditUsed(client, companyId, cid);
    const { rows } = await client.query(
      `SELECT credit_used FROM customer_credit_profiles WHERE company_id = $1 AND customer_id = $2`,
      [companyId, cid]
    );
    expect(Number(rows[0].credit_used)).toBe(650);
  });
});
