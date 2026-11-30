// ============================================================
// AURA Studio · marcar o orçamento como enviado: UMA regra, duas portas
// (30/11/2026).
//
//   - POST /studio/quotes/:qid/marcar-enviado: a lojista mandou pelo WhatsApp
//     dela (compartilhar, wa.me, baixar).
//   - Conversa do hub (services/hubOrcamentos.js): a Aura mandou.
//
// Sem token (decisão do PO, 28/09). A validade conta a partir do envio; no
// reenvio depois de "Cliente pediu ajuste" (362) a versão sobe e o selo sai;
// o cliente do orçamento entra em Clientes (nunca derruba o envio).
// O UPDATE só pega orçamento ainda em aberto: se o cliente aceitou no mesmo
// instante, o aceite não volta para "enviado".
// ============================================================
'use strict';

const db = require('../config/database');
const { garantirClienteDoOrcamento } = require('./clienteDoOrcamento');

function diasDeValidade(q) {
  return Math.max(1, parseInt(q && q.validity_days, 10) || 7);
}

/**
 * @param {object} q  linha de studio_quotes (id, company_id, validity_days, ajuste_pedido_em)
 * @param {string|null} canal
 * @returns {Promise<object|null>} a linha atualizada, ou null se já não estava em aberto
 */
async function marcarOrcamentoEnviado(q, canal) {
  // Reenvio depois de "Cliente pediu ajuste" (362): a versão sobe e o
  // selo sai. Sem ajuste pendente (ou sem a 362) nada disso é tocado.
  const reenvioDeAjuste = q.ajuste_pedido_em != null;
  const upd = await db.query(
    `UPDATE studio_quotes
        SET status      = 'sent',
            sent_at     = NOW(),
            expires_at  = NOW() + ($1 || ' days')::interval,
            canal_envio = $2,${reenvioDeAjuste ? `
            versao           = versao + 1,
            ajuste_pedido_em = NULL,` : ''}
            updated_at  = NOW()
      WHERE id = $3 AND company_id = $4 AND status IN ('draft', 'sent')
      RETURNING *`,
    [String(diasDeValidade(q)), canal, q.id, q.company_id]
  );
  const enviado = upd.rows[0];
  if (!enviado) return null;
  // C4: o cliente do orcamento entra em Clientes ao enviar (ver clienteDoOrcamento.js).
  const cli = await garantirClienteDoOrcamento(db, enviado);
  if (cli.customer_id) enviado.customer_id = cli.customer_id;
  return enviado;
}

module.exports = { marcarOrcamentoEnviado, diasDeValidade };
