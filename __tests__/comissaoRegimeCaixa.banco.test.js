// ============================================================
// AURA. — Comissão: crediário pelo que a cliente PAGA (regime de caixa),
// períodos livres e freelancer (14/12/2026)
//
// Banco do CI, tudo numa transação revertida (padrão de
// relatorioLongo.banco.test.js). Cenário em novembro/2026, horário de SP:
//
//   Ana (CLT, 10%):
//     V1  à vista 100 (05/11)                                    -> 100
//     V2  CANCELADA 999 (06/11)                                  -> 0
//     V3  crediário 300 vendido em 20/10; recebe 100 em 25/10
//         (fora), 100 em 10/11 no caixa da OUTRA loja (dentro),
//         50 em 29/11 às 23h de SP (dentro), 50 em 02/12 (fora)  -> 150
//         + devolução de 100 e troca com diferença -100 da V3:
//           não contam (abatem a dívida, já está no recebido)
//     V4  entrada 100 + crediário 400 (15/11); recebe 150 em
//         20/11; a linha 'crediario' de 400 não é dinheiro        -> 250
//     V5  crediário 200 vendido em setembro; recebe 250 em 12/11
//         (recebimento a mais, dado antigo) — teto da venda       -> 200
//     V8  à vista 200 em outubro; troca em 18/11: levou 150,
//         devolveu 200                                           -> -50
//     V9  à vista 70 em 30/11 às 23h30 de SP (02:30 UTC de 01/12) -> 70
//     V10 à vista 40 em 31/10 às 22h de SP (01:00 UTC de 01/11)   -> 0
//     Base novembro = 720 -> comissão 72,00
//     Dezembro: multa/juros pagos (sale_payments.is_charge) não contam.
//
//   Bia (freelancer, 5%): à vista 1000 (03/11) -> 50,00
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let svc;

const dono = uuid();
const A = uuid();
const B = uuid();
const ANA = uuid();
const BIA = uuid();
const CLI = uuid();

async function q(sql, params) { return client.query(sql, params); }

async function venda({ empresa = A, total, funcionario = ANA, status = 'completed', quando, tipo = 'sale', origem = null, pagamento = 'pix' }) {
  const id = uuid();
  await q(`INSERT INTO sales (id, company_id, customer_id, employee_id, total_amount, payment_method, status, type, exchange_of_sale_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
  [id, empresa, CLI, tipo === 'sale' ? funcionario : null, total, pagamento, status, tipo, origem, quando]);
  return id;
}
async function fiado(saleId, valor, quando) {
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, sale_id, type, amount, created_at)
           VALUES ($1, $2, $3, 'debit', $4, $5)`, [A, CLI, saleId, valor, quando]);
}
async function pago(saleId, valor, quando, { metodo = 'pix', empresa = A } = {}) {
  await q(`INSERT INTO sale_payments (sale_id, company_id, method, amount, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [saleId, empresa, metodo, valor, quando]);
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const db = require('../src/config/database');
  let fila = Promise.resolve();
  db.query.mockImplementation((sql, params) => {
    const p = fila.then(() => client.query(sql, params));
    fila = p.catch(() => {});
    return p;
  });
  svc = require('../src/services/commission');
  require('../src/utils/vinculoDoFuncionario')._resetCache();

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`,
    [dono, `dono-${dono.slice(0, 8)}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name) VALUES ($1, $3, 'A LTDA', 'Loja A'), ($2, $3, 'B LTDA', 'Loja B')`, [A, B, dono]);
  await q(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Cliente')`, [CLI, A]);
  await q(`INSERT INTO employees (id, company_id, name, is_active, commission_enabled, commission_rate, employment_type, commission_period)
           VALUES ($1, $3, 'Ana', true, true, 10, 'clt', 'mensal'),
                  ($2, $3, 'Bia', true, true, 5, 'freelancer', 'semanal')`, [ANA, BIA, A]);

  // V1 à vista
  await venda({ total: 100, quando: '2026-11-05T15:00:00Z' });
  // V2 cancelada
  await venda({ total: 999, status: 'cancelled', quando: '2026-11-06T15:00:00Z' });
  // V3 crediário vendido em outubro
  const V3 = await venda({ total: 300, pagamento: 'crediario', quando: '2026-10-20T15:00:00Z' });
  await fiado(V3, 300, '2026-10-20T15:00:00Z');
  await pago(V3, 100, '2026-10-25T15:00:00Z');
  await pago(V3, 100, '2026-11-10T15:00:00Z', { metodo: 'dinheiro', empresa: B });
  await pago(V3, 50, '2026-11-30T02:00:00Z');
  await pago(V3, 50, '2026-12-02T15:00:00Z');
  const DEV = await venda({ total: -100, tipo: 'devolucao', origem: V3, pagamento: 'crediario', quando: '2026-11-21T15:00:00Z' });
  await q(`INSERT INTO troca_returned_items (troca_sale_id, original_sale_id, quantity, unit_price) VALUES ($1, $2, 1, 100)`, [DEV, V3]);
  const T2 = await venda({ total: 0, tipo: 'troca', origem: V3, quando: '2026-11-22T15:00:00Z' });
  await q(`INSERT INTO troca_returned_items (troca_sale_id, original_sale_id, quantity, unit_price) VALUES ($1, $2, 1, 100)`, [T2, V3]);
  // V4 entrada + crediário
  const V4 = await venda({ total: 500, quando: '2026-11-15T15:00:00Z' });
  await fiado(V4, 400, '2026-11-15T15:00:00Z');
  await pago(V4, 100, '2026-11-15T15:00:00Z');
  await pago(V4, 400, '2026-11-15T15:00:00Z', { metodo: 'crediario' });
  await pago(V4, 150, '2026-11-20T15:00:00Z');
  // V5 crediário antigo com recebimento a mais
  const V5 = await venda({ total: 200, pagamento: 'crediario', quando: '2026-09-10T15:00:00Z' });
  await fiado(V5, 200, '2026-09-10T15:00:00Z');
  await pago(V5, 250, '2026-11-12T15:00:00Z');
  // V8 à vista em outubro + troca em novembro (levou 150, devolveu 200)
  const V8 = await venda({ total: 200, quando: '2026-10-10T15:00:00Z' });
  const T1 = await venda({ total: 150, tipo: 'troca', origem: V8, quando: '2026-11-18T15:00:00Z' });
  await q(`INSERT INTO troca_returned_items (troca_sale_id, original_sale_id, quantity, unit_price) VALUES ($1, $2, 1, 200)`, [T1, V8]);
  // V9 / V10 fronteira de fuso
  await venda({ total: 70, quando: '2026-12-01T02:30:00Z' });
  await venda({ total: 40, quando: '2026-11-01T01:00:00Z' });
  // Bia freelancer
  await venda({ total: 1000, funcionario: BIA, quando: '2026-11-03T15:00:00Z' });
}, 60000);

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

test('novembro: crediário pelo recebido, sem cancelada, fuso de SP, troca líquida', async () => {
  const lista = await svc.getCommissionSummary(A, { from: '2026-11-01', to: '2026-11-30' });
  const ana = lista.find(e => e.employee_id === ANA);
  expect(ana.breakdown).toEqual({
    a_vista: 170,
    a_vista_qtd: 2,
    crediario_vendido: 500,
    crediario_vendido_qtd: 1,
    crediario_recebido: 600,
    crediario_recebido_vendas: 3,
    trocas_ajuste: -50,
    trocas_qtd: 1,
  });
  expect(ana.commission_base).toBe(720);
  expect(ana.total_revenue).toBe(720);
  expect(ana.total_sales).toBe(3);
  expect(ana.commission_amount).toBe(72);
  expect(ana.employment_type).toBe('clt');
  expect(ana.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
});

test('compatível com ?month=YYYY-MM (tela antiga)', async () => {
  const lista = await svc.getCommissionSummary(A, '2026-11');
  const ana = lista.find(e => e.employee_id === ANA);
  expect(ana.commission_base).toBe(720);
  expect(ana.reference_month).toBe('2026-11');
});

test('período quebrado: 10 a 16/11 só pega o que entrou nesses dias', async () => {
  const ana = await svc.calculateEmployeeCommission(A, ANA, { from: '2026-11-10', to: '2026-11-16' });
  // V3: 100 (10/11, outra loja) · V4: entrada 100 (15/11) · V5: 200 (12/11, teto)
  expect(ana.breakdown.crediario_recebido).toBe(400);
  expect(ana.breakdown.a_vista).toBe(0);
  expect(ana.commission_base).toBe(400);
  expect(ana.commission_amount).toBe(40);
});

test('dezembro: o resto do crediário entra quando é pago', async () => {
  const ana = await svc.calculateEmployeeCommission(A, ANA, { from: '2026-12-01', to: '2026-12-31' });
  // V9 (23h30 de 30/11 em SP) é de novembro, não de dezembro.
  expect(ana.breakdown.crediario_recebido).toBe(50);
  expect(ana.breakdown.a_vista).toBe(0);
  expect(ana.commission_base).toBe(50);
});

test('estorno de recebimento: a base cai junto', async () => {
  await q(`DELETE FROM sale_payments WHERE created_at = '2026-11-20T15:00:00Z' AND amount = 150`);
  const ana = await svc.calculateEmployeeCommission(A, ANA, { from: '2026-11-01', to: '2026-11-30' });
  expect(ana.commission_base).toBe(570);
});

test('freelancer: mesma regra de comissão, vínculo devolvido', async () => {
  const bia = await svc.calculateEmployeeCommission(A, BIA, '2026-11');
  expect(bia.employment_type).toBe('freelancer');
  expect(bia.commission_period).toBe('semanal');
  expect(bia.commission_amount).toBe(50);
});

test('folha CLT (FGTS/eSocial/guias) deixa o freelancer de fora', async () => {
  const { consultaSoClt } = require('../src/utils/vinculoDoFuncionario');
  const { rows } = await consultaSoClt(f => `SELECT name FROM employees WHERE company_id = $1${f} ORDER BY name`, [A]);
  expect(rows.map(r => r.name)).toEqual(['Ana']);
});

test('multa e juros do crediário ficam fora da comissão (decisão do Caio, 14/12)', async () => {
  // V11: crediário de 500 vendido em 01/12. Em 05/12 a cliente paga uma
  // parcela atrasada: 100 de principal + 30 de multa/juros (is_charge).
  const V11 = await venda({ total: 500, pagamento: 'crediario', quando: '2026-12-01T15:00:00Z' });
  await fiado(V11, 500, '2026-12-01T15:00:00Z');
  await pago(V11, 100, '2026-12-05T15:00:00Z');
  await q(`INSERT INTO sale_payments (sale_id, company_id, method, amount, created_at, is_charge)
           VALUES ($1, $2, 'pix', 30, '2026-12-05T15:00:00Z', true)`, [V11, A]);
  const ana = await svc.calculateEmployeeCommission(A, ANA, { from: '2026-12-01', to: '2026-12-31' });
  // 50 da V3 (02/12) + 100 de principal da V11; os 30 de encargos não contam.
  expect(ana.breakdown.crediario_recebido).toBe(150);
  expect(ana.commission_base).toBe(150);
  expect(ana.commission_amount).toBe(15);
});
