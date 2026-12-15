// ============================================================
// AURA CLIENTES -- Excluir cliente que tem historico na loja (14/12/2026)
//
// Caso real: a lojista tentava excluir uma cliente com crediario e a tela so
// dizia "Erro ao deletar cliente". O DELETE batia na FK de credit_installments
// (sem cascata, de proposito: o historico de compras e recebimentos fica) e a
// rota devolvia 500 generico.
//
// A REGRA NAO MUDA: cliente com crediario continua sem poder ser excluido.
// O que muda e a resposta -- 409 com o motivo, em texto que vai direto para o
// aviso da tela (o app mostra `error` do corpo):
//   - CLIENTE_TEM_CREDIARIO: tem parcela de crediario (aberta ou ja quitada).
//     Com saldo em aberto, o texto diz quanto.
//   - CLIENTE_TEM_HISTORICO: qualquer outra FK que trava (ordem de servico,
//     garantia, pontos do barbeiro, odonto...). Pego pelo 23503 do proprio
//     DELETE, sem listar tabela por tabela.
// ============================================================
'use strict';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function reais(n) {
  return 'R$ ' + round2(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Texto do aviso quando o cliente tem crediario. Puro. */
function mensagemCrediario(saldoEmAberto) {
  const saldo = round2(saldoEmAberto);
  if (saldo > 0.005) {
    return `Este cliente ainda tem ${reais(saldo)} em aberto no crediário, por isso não pode ser excluído. `
      + 'O histórico de compras e pagamentos dele fica guardado na ficha do crediário.';
  }
  return 'Este cliente tem histórico no crediário (compras e pagamentos), por isso não pode ser excluído. '
    + 'Esse histórico fica guardado na ficha do crediário.';
}

const MENSAGEM_HISTORICO =
  'Este cliente tem registros ligados a ele na loja (como ordens de serviço ou garantias), por isso não pode ser excluído.';

/**
 * Le o que impede a exclusao. `null` quando o cliente nao existe nas lojas do
 * dono (a rota responde 404 como sempre).
 * @returns {Promise<null | { parcelas:number, saldo:number }>}
 */
async function lerCrediarioDoCliente(db, customerId, ownerCompanyIds) {
  const { rows } = await db.query(
    `SELECT
       EXISTS (SELECT 1 FROM customers WHERE id = $1 AND company_id = ANY($2)) AS existe,
       (SELECT COUNT(*) FROM credit_installments WHERE customer_id = $1)::int AS parcelas,
       COALESCE((SELECT SUM(GREATEST(balance, 0)) FROM customer_credit_balances
                  WHERE customer_id = $1 AND company_id = ANY($2)), 0) AS saldo`,
    [customerId, ownerCompanyIds]
  );
  const r = rows[0];
  if (!r || !r.existe) return null;
  return { parcelas: Number(r.parcelas) || 0, saldo: round2(r.saldo) };
}

module.exports = { mensagemCrediario, MENSAGEM_HISTORICO, lerCrediarioDoCliente, reais };
