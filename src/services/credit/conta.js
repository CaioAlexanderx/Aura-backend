// ============================================================
// AURA -- Crediario: a CONTA do cliente, de uma fonte so (28/11/2026)
//
// Decisao do Caio: "o numero 'a bater' e o que foi inserido pelo lojista; se
// nao esta batendo e erro de calculo da engine". A conta sai da view
// customer_credit_conta (migration 479):
//
//   conta = saldo do razao + encargos pagos + juros provados fora do debito
//
// Regra da prova viva (29/11): parcela sozinha nao prova divida. So sobe do
// razao o que esta ligado a lancamento que existe ou a venda nao cancelada.
//
// O razao (customer_credit_transactions) continua sendo gravado por todos os
// caminhos e continua sendo a trilha de auditoria; so deixa de ser a fonte do
// "em aberto". Desenho completo, leitores e escritores em
// docs/crediario-fonte-unica.md.
//
// A view tem as mesmas colunas da customer_credit_balances (balance,
// total_debited, total_paid, last_activity_at), entao quem le SQL troca so o
// nome da relacao: `FROM ${conta.CONTA_VIEW} cb`. A migration roda no
// preDeploy da Railway (scripts/migrate.js) antes do codigo novo subir; sem
// ela o deploy para e a versao anterior segue no ar.
// ============================================================
'use strict';

const CONTA_VIEW  = 'customer_credit_conta';
const RAZAO_VIEW  = 'customer_credit_balances';
const TOLERANCE   = 0.009;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

/**
 * Monta o resultado a partir de uma linha da view (ou vazio).
 * Pura: testada sem banco.
 */
function fromRow(r) {
  const row = r || {};
  const saldo  = round2(num(row.balance));
  const razao  = row.ledger_balance === undefined ? saldo : round2(num(row.ledger_balance));
  const abertas = round2(num(row.open_installments));
  return {
    saldo,
    razao,
    ajuste_calculo:     round2(saldo - razao),
    parcelas_abertas:   abertas,
    parcelas_abertas_qtd: parseInt(row.open_installments_count, 10) || 0,
    // Quanto da conta nao esta em parcela (fiado sem carne). Negativo quando
    // as parcelas abertas cobram MAIS que a conta: o alarme olha isso.
    sem_parcela:        round2(saldo - abertas),
    juros_provados:     round2(num(row.proven_interest)),
    encargos:           round2(num(row.late_charges)),
    total_debited:      round2(num(row.total_debited)),
    total_paid:         round2(num(row.total_paid)),
    last_activity_at:   row.last_activity_at || null,
  };
}

/**
 * A conta de UM cliente numa empresa. `db` e o pool ou um client em
 * transacao (le o que a transacao ja escreveu).
 */
async function contaDoCliente(db, companyId, customerId) {
  const { rows } = await db.query(
    `SELECT * FROM ${CONTA_VIEW} WHERE company_id = $1 AND customer_id = $2`,
    [companyId, customerId]
  );
  return fromRow(rows[0]);
}

/** So o numero: o "em aberto" do cliente. */
async function saldo(db, companyId, customerId) {
  return (await contaDoCliente(db, companyId, customerId)).saldo;
}

module.exports = {
  CONTA_VIEW, RAZAO_VIEW, TOLERANCE,
  contaDoCliente, saldo, fromRow,
};
