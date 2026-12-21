// ============================================================
// AURA. — Ordem de Serviço: a venda do Caixa nasce ligada à ordem
//
// 21/12/2026 (QA qa-me-01). A ordem pronta (carro da Mecânica, óculos sem
// sinal da Ótica) vai ao carrinho pelo "Pôr no carrinho" / "Lançar no
// carrinho". Antes, a venda só se ligava à ordem quando alguém tocava em
// "Entregar e imprimir" na tela final; sem esse toque a ordem continuava
// pronta, sem venda, e o Caixa oferecia cobrar de novo.
//
// Agora o Caixa manda `service_order_ids` no POST /pdv/sale e este gancho,
// DENTRO da transação da venda, grava service_orders.sale_id. A ordem
// continua com o status que tinha: entregar (e imprimir) segue opcional,
// pelo OsActions, que entrega vinculando esta mesma venda.
//
//   afterSaleInsert(client, { companyId, sale, body, offline })
//     Sem service_order_ids: retorna null SEM tocar o banco.
//     Com: confere cada ordem (desta loja, não cancelada, sem outra venda,
//     ótica sem sinal, mesmo cliente da venda) e grava o vínculo. Conflito
//     reverte a venda inteira (cobrar a mesma ordem duas vezes é pior),
//     com a mensagem para o toast do Caixa. Venda offline nunca é recusada
//     (já aconteceu no aparelho): a ordem com conflito só fica sem vínculo.
//
//   afterSaleCancel(client, { companyId, saleId })
//     A ordem ainda não entregue perde o vínculo e volta a aparecer no
//     Caixa para ser cobrada. A já entregue fica como está (o rastro da
//     entrega não se apaga com o cancelamento).
// ============================================================
'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ORDENS = 10;

const MSG = {
  INVALIDA: 'Ordem de serviço inválida no carrinho.',
  NAO_ENCONTRADA: 'A ordem de serviço do carrinho não foi encontrada nesta loja.',
  CANCELADA: (n) => `A ordem ${n} foi cancelada. Tire os itens dela do carrinho.`,
  JA_COBRADA: (n) => `A ordem ${n} já foi cobrada em outra venda. Tire os itens dela do carrinho.`,
  JA_TEM_VENDA: 'Esta OS de óculos já tem venda. Receba o saldo pela OS, sem uma venda nova.',
  OUTRO_CLIENTE: 'A venda é de outro cliente. Escolha o cliente da OS na venda.',
};

function erro(statusCode, code, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.code = code;
  return e;
}

// Lista limpa (sem repetição) ou null quando o corpo não traz ordens.
// Lança 400 para o que não é id de ordem: o Caixa sempre manda uuid.
function ordensDoCorpo(body) {
  const bruto = body && body.service_order_ids;
  if (bruto === undefined || bruto === null) return null;
  if (!Array.isArray(bruto)) throw erro(400, 'OS_INVALIDA', MSG.INVALIDA);
  if (bruto.length === 0) return null;
  const ids = [];
  for (const v of bruto) {
    const id = String(v || '');
    if (!UUID_RE.test(id)) throw erro(400, 'OS_INVALIDA', MSG.INVALIDA);
    if (!ids.includes(id.toLowerCase())) ids.push(id.toLowerCase());
  }
  if (ids.length > MAX_ORDENS) throw erro(400, 'OS_INVALIDA', MSG.INVALIDA);
  return ids;
}

// Motivo de recusa de uma ordem para esta venda, ou null quando pode ligar.
function recusaDaOrdem(os, sale) {
  const n = os.os_number != null ? `#${os.os_number}` : '';
  if (os.status === 'cancelada') return erro(409, 'OS_CANCELADA', MSG.CANCELADA(n));
  if (os.sale_id && String(os.sale_id) !== String(sale.id)) return erro(409, 'OS_JA_COBRADA', MSG.JA_COBRADA(n));
  // p-208: a de óculos com sinal já tem a venda dela; o saldo é parcela.
  if (os.kind === 'otica' && os.deposit_sale_id) return erro(409, 'OS_JA_TEM_VENDA', MSG.JA_TEM_VENDA);
  if (String(sale.customer_id || '') !== String(os.customer_id || '')) {
    return erro(409, 'VENDA_DE_OUTRO_CLIENTE', MSG.OUTRO_CLIENTE);
  }
  return null;
}

async function afterSaleInsert(client, { companyId, sale, body, offline }) {
  let ids;
  try {
    ids = ordensDoCorpo(body);
  } catch (e) {
    if (offline) return null;
    throw e;
  }
  if (!ids) return null;

  const { rows } = await client.query(
    `SELECT id, os_number, kind, status, customer_id, sale_id, deposit_sale_id
       FROM service_orders
      WHERE company_id = $1 AND id = ANY($2::uuid[])
      FOR UPDATE`,
    [companyId, ids]
  );

  const ligar = [];
  for (const id of ids) {
    const os = rows.find((r) => String(r.id).toLowerCase() === id);
    const recusa = os ? recusaDaOrdem(os, sale) : erro(404, 'OS_NAO_ENCONTRADA', MSG.NAO_ENCONTRADA);
    if (recusa) {
      if (offline) {
        console.warn('[ordemDaVenda] venda offline: ordem sem vinculo', { companyId, saleId: sale.id, osId: id, code: recusa.code });
        continue;
      }
      throw recusa;
    }
    ligar.push(id);
  }
  if (!ligar.length) return null;

  await client.query(
    `UPDATE service_orders SET sale_id = $1, updated_at = NOW()
      WHERE company_id = $2 AND id = ANY($3::uuid[])`,
    [sale.id, companyId, ligar]
  );
  return { service_order_ids: ligar };
}

async function afterSaleCancel(client, { companyId, saleId }) {
  await client.query(
    `UPDATE service_orders SET sale_id = NULL, updated_at = NOW()
      WHERE company_id = $1 AND sale_id = $2 AND status <> 'entregue'`,
    [companyId, saleId]
  );
}

module.exports = { afterSaleInsert, afterSaleCancel, ordensDoCorpo, recusaDaOrdem, MSG, MAX_ORDENS };
