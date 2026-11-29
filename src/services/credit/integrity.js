// ============================================================
// AURA -- Crediario: razao e parcelas contam a mesma historia?
//
// Incidente Valen / jackson ICL (07/10/2026): o cliente tinha R$4.770 em
// parcelas abertas e saldo de -R$140 no razao. Os debitos tinham sido
// apagados (o "Excluir" antigo da timeline, corrigido em 10/09) e as parcelas
// ficaram. Como a lista de em aberto saia do saldo, ele sumiu da tela -- e
// ninguem soube ate o lojista nao conseguir receber. O levantamento achou 36
// clientes em 7 lojas na mesma situacao, acumulados em silencio desde agosto.
//
// A regra que este modulo confere:
//   parcelas abertas (amount_due - covered_amount) <= saldo do razao
// O contrario e normal (fiado 1x nao gera parcela); parcela aberta ACIMA do
// saldo nao e -- alguem vai cobrar um valor que o razao nao reconhece.
//
// So leitura. Quem decide o que fazer com cada caso e gente: parcela orfa
// pode ser divida real (repoe o debito) ou lancamento refeito (cancela).
// ============================================================
'use strict';

const TOLERANCE = 0.009;
const { CONTA_VIEW } = require('./conta');

const MISMATCH_SQL = `
  WITH inst AS (
    SELECT company_id, customer_id,
           SUM(GREATEST(amount_due - COALESCE(covered_amount, 0), 0)) AS open_installments,
           COUNT(*) AS open_count
      FROM credit_installments
     WHERE status IN ('pending','overdue')
     GROUP BY company_id, customer_id
  )
  SELECT i.company_id,
         COALESCE(co.trade_name, co.legal_name) AS company_name,
         i.customer_id,
         c.name                                 AS customer_name,
         i.open_installments,
         i.open_count,
         COALESCE(cb.balance, 0)                AS balance,
         i.open_installments - COALESCE(cb.balance, 0) AS gap
    FROM inst i
    JOIN companies co ON co.id = i.company_id
    JOIN customers c  ON c.id  = i.customer_id
    LEFT JOIN customer_credit_balances cb
           ON cb.customer_id = i.customer_id AND cb.company_id = i.company_id
   WHERE i.open_installments - COALESCE(cb.balance, 0) > ${TOLERANCE}
     AND co.is_active = true
   ORDER BY gap DESC
   LIMIT $1`;

/**
 * Clientes cujas parcelas abertas somam mais que o saldo do razao.
 * @returns {Promise<Array<{company_id, company_name, customer_id, customer_name,
 *   open_installments:number, open_count:number, balance:number, gap:number,
 *   hidden:boolean}>>}  hidden = saldo <= 0 (fora da lista ate 07/10/2026)
 */
async function findLedgerMismatches(db, { limit = 500 } = {}) {
  const { rows } = await db.query(MISMATCH_SQL, [limit]);
  return rows.map((r) => {
    const balance = parseFloat(r.balance) || 0;
    return {
      company_id:        r.company_id,
      company_name:      r.company_name,
      customer_id:       r.customer_id,
      customer_name:     r.customer_name,
      open_installments: parseFloat(r.open_installments) || 0,
      open_count:        parseInt(r.open_count, 10) || 0,
      balance,
      gap:               parseFloat(r.gap) || 0,
      hidden:            balance <= 0,
    };
  });
}

/** Agrupa por loja para o log: uma linha por loja, a maior diferenca primeiro. */
function summarizeByCompany(mismatches) {
  const byCompany = new Map();
  for (const m of mismatches) {
    if (!byCompany.has(m.company_id)) {
      byCompany.set(m.company_id, {
        company_id: m.company_id, company_name: m.company_name,
        customers: 0, hidden: 0, gap: 0,
      });
    }
    const s = byCompany.get(m.company_id);
    s.customers += 1;
    if (m.hidden) s.hidden += 1;
    s.gap = Math.round((s.gap + m.gap) * 100) / 100;
  }
  return [...byCompany.values()].sort((a, b) => b.gap - a.gap);
}

// ------------------------------------------------------------
// 28/11/2026 -- razao x carne x conta (docs/crediario-fonte-unica.md)
//
// A conta do cliente passou a sair de uma fonte so (customer_credit_conta).
// O razao e as parcelas continuam sendo gravados cada um por conta propria,
// e as duas diferencas que importam para a equipe sao:
//   ajuste           conta - razao - encargos pagos > 0: o razao lancou menos do que os carnes
//                    cobram (juros fora do debito, debito apagado com a parcela
//                    viva, renegociacao sem o acrescimo). A conta ja corrige;
//                    o alarme diz onde o razao esta atras.
//   parcelas_acima   parcelas abertas - conta > 0: os carnes cobram MAIS do
//                    que a conta reconhece (pagamento que nao abateu parcela,
//                    cronograma duplicado, devolucao de carne renegociado). A
//                    conta nao muda; quem cobrar pela parcela cobra a mais.
// So leitura. Vai para o log da equipe, nunca para a lojista.
// ------------------------------------------------------------
const CONTA_DIVERGENCE_SQL = `
  SELECT v.company_id,
         COALESCE(co.trade_name, co.legal_name) AS company_name,
         v.customer_id,
         v.ledger_balance, v.balance, v.open_installments,
         v.balance - v.ledger_balance - v.late_charges AS ajuste,
         v.open_installments - v.balance     AS parcelas_acima
    FROM ${CONTA_VIEW} v
    JOIN companies co ON co.id = v.company_id
   WHERE co.is_active = true
     AND (v.balance - v.ledger_balance - v.late_charges > ${TOLERANCE}
          OR v.open_installments - v.balance > ${TOLERANCE})
   ORDER BY co.id, v.customer_id
   LIMIT $1`;

/**
 * Clientes cuja conta difere do razao ou das parcelas abertas.
 * @returns {Promise<Array<{company_id, company_name, customer_id,
 *   ledger_balance:number, balance:number, open_installments:number,
 *   ajuste:number, parcelas_acima:number}>>}
 */
async function findContaDivergences(db, { limit = 2000 } = {}) {
  const { rows } = await db.query(CONTA_DIVERGENCE_SQL, [limit]);
  const n = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
  return rows.map((r) => ({
    company_id:        r.company_id,
    company_name:      r.company_name,
    customer_id:       r.customer_id,
    ledger_balance:    n(r.ledger_balance),
    balance:           n(r.balance),
    open_installments: n(r.open_installments),
    ajuste:            Math.max(0, n(r.ajuste)),
    parcelas_acima:    Math.max(0, n(r.parcelas_acima)),
  }));
}

/** Uma linha por loja: quantos clientes e quanto em cada tipo de diferenca. */
function summarizeContaByCompany(divs) {
  const by = new Map();
  for (const d of divs) {
    if (!by.has(d.company_id)) {
      by.set(d.company_id, {
        company_id: d.company_id, company_name: d.company_name,
        customers: 0, ajuste_clientes: 0, ajuste: 0, acima_clientes: 0, parcelas_acima: 0,
      });
    }
    const s = by.get(d.company_id);
    s.customers += 1;
    if (d.ajuste > TOLERANCE) { s.ajuste_clientes += 1; s.ajuste = Math.round((s.ajuste + d.ajuste) * 100) / 100; }
    if (d.parcelas_acima > TOLERANCE) {
      s.acima_clientes += 1;
      s.parcelas_acima = Math.round((s.parcelas_acima + d.parcelas_acima) * 100) / 100;
    }
  }
  return [...by.values()].sort((a, b) => (b.ajuste + b.parcelas_acima) - (a.ajuste + a.parcelas_acima));
}

module.exports = {
  findLedgerMismatches, summarizeByCompany, MISMATCH_SQL,
  findContaDivergences, summarizeContaByCompany, CONTA_DIVERGENCE_SQL,
};
