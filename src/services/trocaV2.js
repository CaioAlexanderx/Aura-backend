// ============================================================
// AURA. — services/trocaV2.js
// Handler do contrato v2 do POST /pdv/troca.
// Doc: Aura/AUDITORIA_TROCA_PDV_2026-05-17.docx
//
// 27/10/2026 (troca de pedido da loja online — migration 415):
//   - Origem pode ser pedido da loja online: original_digital_order_ids[]
//     e, em returned_items, original_digital_order_id +
//     original_digital_order_item_id (no lugar de original_sale_id/_item_id).
//     original_sale_ids[] pode vir vazio quando so ha pedido online.
//   - Elegivel: pedido do mesmo grupo (billing_owner_company_id, mesmo
//     criterio da venda), status != 'cancelled' e stock_deducted = TRUE —
//     ou seja, a baixa de estoque da confirmacao aconteceu
//     (digitalOrderConfirmation.onOrderConfirmed). Sem baixa nao ha o que
//     repor. payment_status NAO entra: pedido "pagar na entrega" entregue
//     fica com payment_status='pending' para sempre.
//   - Linha do pedido travada (FOR UPDATE) durante a troca: serializa com
//     outra troca do mesmo pedido e com o cancelamento do pedido.
//   - Estoque: a devolucao repoe pelo mesmo adjustStock da venda, com
//     produto/variante tirados do item do pedido (nao do payload). Guarda
//     contra devolver duas vezes: SUM por original_digital_order_item_id em
//     trocas nao canceladas, igual a de original_sale_item_id.
//   - Fiscal: pedido online nao tem NFC-e -> estrategia 'none' sempre.
//   - Venda do Caixa: caminho identico ao de antes.
//
// 12/08/2026 (auditoria troca fiscal — 3 fixes):
//   - UPDATE pos-COMMIT da emissao pendente (e o da reemissao manual)
//     virou NON-FATAL: um erro de banco nesse UPDATE nao pode mais
//     reclassificar o resultado fiscal REAL como 'falha'. Caso concreto:
//     a coluna updated_at nao existia em nfce_emissions (42703, corrigido
//     na migration 278) e TODA devolucao aparecia como falha pro lojista
//     com "column updated_at does not exist" — mesmo quando a SEFAZ
//     respondia.
//   - decideFiscalPerOrigin: cancel_reissue automatico agora exige
//     nuvemfiscal_id na NFC-e original (o pre-cancelamento e via gateway).
//     NFC-e emitida pela engine propria (primaria desde 17/07) nao tem
//     esse id — antes o preCancelNfces PULAVA o cancelamento em silencio
//     e a troca reportava sucesso com a nota original ainda autorizada.
//     Nota da engine cai em devolucao_55 (valida em qualquer idade).
//   - preCancelNfces: pedido EXPLICITO de cancel_reissue pra nota da
//     engine agora falha com 409 CANCEL_REISSUE_ENGINE_UNSUPPORTED em vez
//     do skip silencioso.
// 23/06/2026 (fix travamento de pool): client.release() movido pra LOGO APOS
//   o COMMIT. Antes o release so ocorria no finally, no fim de tudo — entao a
//   conexao ficava presa durante a fase pos-COMMIT (chamada SEFAZ sem timeout +
//   db.query extras). Com pool max baixo, poucas trocas com SEFAZ lenta prendiam
//   todas as conexoes e travavam o app inteiro. O trabalho pos-commit usa
//   db.query (pool), nao precisa do client da transacao.
// 25/05/2026 (fix sem-NFC-e): removido bloco needsDevolucao55 ->
//   CUSTOMER_ADDRESS_REQUIRED. SEFAZ FAQ MG #7 — dest NF-e 55
//   devolucao varejo e o proprio emitente.
// 26/05/2026 (fix customer_phone): response inclui customer_phone
//   no sale pra Step5Success habilitar botao WhatsApp do NfceActions.
// 29/05/2026 (fase1-refactor):
//   - Idempotencia via troca_idempotency (antes do BEGIN)
//   - Lock atomico de estoque (UPDATE ... WHERE stock_qty >= qty RETURNING)
//   - SEFAZ desacoplado do COMMIT: INSERT pendente dentro da tx,
//     chamada real pos-COMMIT, falha grava last_error/retry_count
//   - Shape fiscal.per_origin[] canonico para o frontend
// 29/05/2026 (C2): advisory lock pg_advisory_xact_lock + idempotencia
//   movida para DENTRO da transacao; fecha race condition de duplo-clique.
// 29/05/2026 (C6.1): reemitirEmissao exportada para endpoint de reemissao
//   manual POST /companies/:id/troca/:trocaSaleId/reemitir-fiscal.
// 29/05/2026 (fix 42P18): placeholders separados ($1-based) para
//   sale_items e nfce_emissions em lookupOriginSales — $1 orfao
//   causava "could not determine data type of parameter $1".
// 29/05/2026 (fix splits NAO-bloqueante): a divergencia entre payment_splits
//   e o valor liquido da troca NAO bloqueia mais a operacao. computeAndValidate
//   Totals agora RECONCILIA os splits (deriva do metodo unico legado quando
//   vazios, ajusta quando nao batem) e so loga aviso. Causa do bug Davi:
//   o adapter v1 (pdv.js) mandava payment_method_legacy mas nao payment_splits,
//   e a validacao rodava ANTES da derivacao do split -> 400 "Soma dos
//   payment_splits (0.00) nao bate com diferenca a pagar".
// 01/06/2026 (fix tx poison): TODA query best-effort DENTRO da transacao
//   (insert de emissao pendente, idempotencia) agora roda sob SAVEPOINT.
//   Um erro num desses INSERT/UPDATE abortava a transacao inteira do Postgres;
//   o catch "non-fatal" era ilusao — o COMMIT seguinte virava ROLLBACK e a
//   troca toda (sale + estoque + pagamentos) sumia silenciosamente, com o
//   frontend recebendo "sucesso" + DANFE 404. Causa concreta: schema da
//   nfce_emissions sem `notes`, `numero` NOT NULL e `tipo` varchar(10)
//   (corrigido pela migration 142). O SAVEPOINT isola a falha: ela reverte
//   so o passo opcional, e a troca persiste.
// 01/06/2026 (fix status fiscal real): o pos-COMMIT da devolucao_55 reflete
//   o status REAL retornado por trocaDevolucao55 (autorizada/rejeitada/
//   processando) + grava last_error; antes forcava 'autorizada' fixo e usava
//   result.chave_acesso (inexistente -> era devolucao_chave).
// 29/10/2026 (desconto na troca — Davi Calcados nao conseguia dar desconto
//   nem mudar o preco do item novo): o item novo aceita item_discount (lapis
//   do Caixa: unit_price = preco de tabela, item_discount = diferenca no total
//   da linha) e o corpo aceita o desconto manual do POST /sale
//   (discount_type/discount_value ou os legados discount_amount/discount_pct),
//   com a MESMA regra (services/descontoManual.js) e o mesmo teto (subtotal).
//   O desconto sai do valor dos itens novos: total da venda de troca,
//   diferenca a pagar/devolver, financeiro ("Troca - Venda") e cupom ja
//   refletem. sales.discount_amount = desconto manual; sale_items.discount =
//   desconto do item (igual a venda comum). Sem desconto, tudo como antes.
// 24/06/2026 (fix NaN -> receita zerada): um unit_price invalido no payload
//   (parseFloat("") = NaN) era persistido como numeric 'NaN' em
//   troca_returned_items e envenenava o SUM da receita no relatorio de Vendas
//   (zerava/quebrava). toFiniteNum() + backfill do preco original em
//   validateReturnedItems + guarda nos INSERTs e em computeAndValidateTotals.
//
// 19/11/2026 (INC-2026-11-19-01 — credito da troca pelo preco de tabela):
//   o item devolvido vale o que a cliente PAGOU por ele, calculado aqui a
//   partir da linha original (services/valorPagoNaTroca.js): total da linha
//   com o lapis, menos a parte do desconto da venda rateada como na NFC-e,
//   por unidade. O unit_price do payload nao vale mais para dinheiro (o app
//   mandava o preco de tabela: blusa de 79,90 com 25,00 de desconto na venda
//   virava 79,90 de credito). Vale para troca_returned_items.unit_price,
//   returnedValue (credito/estorno, financeiro "Troca - Devolucao", sale_payments
//   negativa) e para a NF-e 55 de devolucao. Pedido online: o desconto do
//   pedido (Pix) entra no rateio do mesmo jeito. A soma das devolucoes de uma
//   linha nunca passa do que foi pago por ela.
//
// 17/11/2026 (b-troca-prazo-nfce): a troca usa o MESMO prazo do cancelamento
//   da NFC-e, por UF (services/nfcePrazoCancelamento.js; 30 min em SP, AP, RJ
//   e MG). Antes escolhia cancel_reissue com NFC-e de ate 24 h e o
//   cancelamento era recusado entre 30 min e 24 h. Agora:
//   - per_origin: cancel_reissue so com NFC-e do gateway DENTRO do prazo;
//     fora dele (ou NFC-e da emissao propria) -> devolucao_55, sem tentar
//     cancelar;
//   - cancel_reissue EXPLICITO (app antigo manda com venda de menos de 24 h):
//     fora do prazo ou NFC-e da emissao propria vira devolucao_55 em vez de
//     409/502. Quem pediu devolucao_55 ou none continua recebendo o que pediu.
// ============================================================

const db = require('../config/database');
const nuvemfiscal = require('./nuvemfiscal');
const trocaDevolucao55 = require('./trocaDevolucao55');
const { CODIGO_SEM_NCM } = require('./ncmDaNota');
const { resolveManualDiscount } = require('./descontoManual');
// 22/12/2026 (532): o vale-presente paga a diferenca da troca, e a devolucao
// de compra paga com vale volta para o mesmo vale.
const valePresente = require('./valePresente');
const { productVisibilityWhere } = require('../utils/companyGroup');
// INC-2026-11-18-02: servico (unit 'srv') nunca e barrado nem baixado por saldo.
const { ehUnidadeServico } = require('./notaDoItem');
// p-92 (08/11/2026, migration 428): item novo da troca guarda se saiu na promocao.
const vendaNaPromocao = require('./vendaNaPromocao');
// 17/12/2026 (Perfumaria fase 0, migration 515): o tester nao sai na troca e
// o custo da linha nova e o da apresentacao.
const apresentacoes = require('./apresentacoes');
// 18/12/2026 (Perfumaria fase 2, migration 517): kits.
const kits = require('./kits');
// 18/12/2026 (Perfumaria fase 1, 516): o item NOVO da troca e uma venda:
// produto vencido trava (409 PRODUTO_VENCIDO) so no modo 'trava'.
const lotes = require('./lotes');
const { estrategiaDaTroca, prazoDeCancelamento } = require('./nfcePrazoCancelamento');
const { findOwnerScopedCustomer, CUSTOMER_NOT_FOUND_BODY } = require('../utils/customerScope');
// INC-2026-11-19-01: o item devolvido vale o que a cliente pagou (servidor).
const { valorPagoDasLinhas, aplicarValorPago } = require('./valorPagoNaTroca');

const SP_DATE_NOW = "(NOW() AT TIME ZONE 'America/Sao_Paulo')::date";

// 24/06/2026: coage para número finito; NaN/Infinity/inválido → fallback.
// Um valor inválido vindo do payload (ex.: parseFloat("") === NaN) era gravado
// como numeric 'NaN' em troca_returned_items/sale_items e envenenava o SUM da
// receita (relatorio de Vendas zerava/quebrava). Usado nos INSERTs e nos
// cálculos de total; o preço de item devolvido ainda é recuperado da linha
// original em validateReturnedItems (valor correto, não 0).
function toFiniteNum(v, fallback = 0) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

// 17/11/2026 (p-165): credito na conta precisa de cliente. Antes o erro
// saia so no INSERT do payout -- depois do pre-cancelamento das NFC-e de
// origem -- com status 400 e texto tecnico. Agora a troca confere logo
// depois de calcular os totais, antes de tocar a SEFAZ, e devolve um codigo
// para o app.
const CREDITO_EXIGE_CLIENTE_BODY = Object.freeze({
  error: 'Para deixar o valor como crédito, a troca precisa de um cliente cadastrado. Escolha o cliente ou devolva o valor de outra forma.',
  code:  'CREDITO_EXIGE_CLIENTE',
});

function temCreditoNaConta(refundSplits) {
  return (refundSplits || []).some((r) => r && r.method === 'crediario_credito' && parseFloat(r.amount) > 0);
}

// Cliente da troca: o do corpo (caso do presente: o credito vai para outra
// pessoa) ou o da venda original. O do corpo passa pela mesma conferencia da
// venda (cliente do mesmo dono, utils/customerScope.js); o da venda original
// ja foi gravado por uma venda conferida.
async function resolverClienteDaTroca(client, companyId, bodyCustomerId, primarySale) {
  const daVenda = primarySale?.customer_id || null;
  if (bodyCustomerId && bodyCustomerId !== daVenda) {
    const found = await findOwnerScopedCustomer(client, companyId, bodyCustomerId);
    if (!found) throw new TrocaV2Error(404, { ...CUSTOMER_NOT_FOUND_BODY });
    return bodyCustomerId;
  }
  return bodyCustomerId || daVenda;
}

class TrocaV2Error extends Error {
  constructor(status, body) {
    super(body && body.error ? body.error : 'troca v2 error');
    this.status = status;
    this.body = body;
    this.isTrocaV2Error = true;
  }
}

// Executa uma query "best-effort" DENTRO da transacao sob um SAVEPOINT.
// Se a query falhar, reverte SO ate o savepoint (sem abortar a transacao
// inteira) e retorna null. Use para passos opcionais cujo erro NAO deve
// derrubar a operacao principal. Sem isso, qualquer erro envenena a tx e o
// COMMIT vira ROLLBACK (caso Davi 01/06).
async function bestEffort(client, label, fn) {
  const sp = 'sp_' + label;
  try {
    await client.query('SAVEPOINT ' + sp);
    const result = await fn();
    await client.query('RELEASE SAVEPOINT ' + sp);
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK TO SAVEPOINT ' + sp); } catch (_) {}
    console.warn('[trocaV2] best-effort "' + label + '" falhou (non-fatal):', err.message);
    return null;
  }
}

async function assertCaixaOpenOrAllowed(client, companyId) {
  try {
    const { rows: cfgRows } = await client.query(
      `SELECT pdv_settings FROM companies WHERE id = $1`,
      [companyId]
    );
    const caixaRequired = !!(cfgRows[0]?.pdv_settings?.caixa_enabled);
    // 516: o pdv_settings lido volta junto (a trava do vencido usa sem reler).
    const pdvSettings = cfgRows[0] ? (cfgRows[0].pdv_settings || {}) : undefined;
    if (!caixaRequired) return { ok: true, pdvSettings };

    const { rows: sessoes } = await client.query(
      `SELECT id FROM caixa_sessoes WHERE company_id = $1 AND status = 'aberta' LIMIT 1`,
      [companyId]
    );
    if (sessoes.length > 0) return { ok: true, sessaoId: sessoes[0].id, pdvSettings };
    return {
      ok: false,
      status: 409,
      body: { error: 'Abra o caixa antes de registrar a troca.', code: 'CAIXA_REQUIRED' },
    };
  } catch (e) {
    console.warn('[trocaV2] assertCaixaOpenOrAllowed fail-open:', e.message);
    return { ok: true };
  }
}

async function getActiveSessaoId(client, companyId) {
  try {
    const r = await client.query(
      `SELECT id FROM caixa_sessoes WHERE company_id = $1 AND status = 'aberta' LIMIT 1`,
      [companyId]
    );
    return r.rows[0]?.id || null;
  } catch (_) { return null; }
}

async function fetchCustomerPhone(customerId) {
  if (!customerId) return null;
  try {
    const { rows } = await db.query(
      `SELECT phone FROM customers WHERE id = $1`,
      [customerId]
    );
    return rows[0]?.phone || null;
  } catch (_) { return null; }
}

async function lookupOriginSales(client, currentCompanyId, originalSaleIds) {
  if (!Array.isArray(originalSaleIds) || originalSaleIds.length === 0) {
    throw new TrocaV2Error(400, { error: 'original_sale_ids[] obrigatorio (array nao vazio)' });
  }

  // Placeholders para a query principal (usa $1 = currentCompanyId)
  const placeholders = originalSaleIds.map((_, i) => `$${i + 2}`).join(',');
  const { rows: salesRows } = await client.query(
    `SELECT s.id, s.status, s.company_id, s.seller_id, s.employee_id, s.created_at, s.total_amount, s.customer_id,
            s.discount_amount
       FROM sales s
       JOIN companies c ON c.id = $1
      WHERE s.id IN (${placeholders})
        AND (
          s.company_id = $1
          OR EXISTS (
            SELECT 1 FROM companies c2
             WHERE c2.id = s.company_id
               AND COALESCE(NULLIF(c2.billing_owner_company_id, c2.id), c2.id)
                 = COALESCE(NULLIF(c.billing_owner_company_id, c.id), c.id)
          )
        )`,
    [currentCompanyId, ...originalSaleIds]
  );

  if (salesRows.length !== originalSaleIds.length) {
    const found = new Set(salesRows.map((r) => r.id));
    const missing = originalSaleIds.filter((id) => !found.has(id));
    throw new TrocaV2Error(404, {
      error: 'Algumas vendas originais nao foram encontradas (mesma empresa ou grupo)',
      missing_sale_ids: missing,
    });
  }
  const cancelled = salesRows.filter((s) => s.status === 'cancelled');
  if (cancelled.length) {
    throw new TrocaV2Error(409, {
      error: 'Vendas canceladas nao podem ser trocadas',
      cancelled_sale_ids: cancelled.map((s) => s.id),
    });
  }

  // Placeholders $1-based para queries que NAO usam currentCompanyId
  const idPlaceholders = originalSaleIds.map((_, i) => `$${i + 1}`).join(',');

  const itemsResp = await client.query(
    `SELECT id, sale_id, product_id, variant_id, quantity, unit_price, product_name_snapshot,
            discount, total_price
       FROM sale_items WHERE sale_id IN (${idPlaceholders})
      ORDER BY sale_id, id`,
    originalSaleIds
  );
  const itemsBySale = new Map();
  for (const it of itemsResp.rows) {
    if (!itemsBySale.has(it.sale_id)) itemsBySale.set(it.sale_id, []);
    itemsBySale.get(it.sale_id).push(it);
  }

  const nfceResp = await client.query(
    `SELECT DISTINCT ON (ne.sale_id) ne.sale_id, ne.id, ne.nuvemfiscal_id, ne.chave_acesso, ne.authorized_at, ne.numero, ne.status,
            nc.uf AS config_uf
       FROM nfce_emissions ne
       LEFT JOIN nfce_config nc ON nc.company_id = ne.company_id
      WHERE ne.sale_id IN (${idPlaceholders}) AND ne.tipo = 'nfce' AND ne.status = 'autorizada'
      ORDER BY ne.sale_id, ne.created_at DESC`,
    originalSaleIds
  );
  const nfceBySale = new Map();
  for (const n of nfceResp.rows) nfceBySale.set(n.sale_id, n);

  const enriched = salesRows.map((s) => ({
    ...s,
    items: itemsBySale.get(s.id) || [],
    nfce: nfceBySale.get(s.id) || null,
    is_cross_filial: s.company_id !== currentCompanyId,
  }));

  return enriched;
}

// INC-2026-11-19-01: pago por unidade de cada linha das vendas de origem
// (total da linha com o lapis, menos o rateio do desconto da venda — a mesma
// regra da NFC-e, services/valorPagoNaTroca.js). Chave = sale_items.id.
function pagoDasVendas(originSales) {
  const pagoPorChave = new Map();
  for (const s of originSales || []) {
    const itens = s.items || [];
    const pagos = valorPagoDasLinhas(itens, s.discount_amount);
    itens.forEach((it, i) => pagoPorChave.set(String(it.id), pagos[i]));
  }
  return pagoPorChave;
}

async function validateReturnedItems(client, originSales, returnedItems) {
  if (!Array.isArray(returnedItems)) {
    throw new TrocaV2Error(400, { error: 'returned_items deve ser array' });
  }
  const originIdSet = new Set(originSales.map((s) => s.id));
  const itemsBySale = new Map(originSales.map((s) => [s.id, s.items]));

  const requestedByItem = new Map();

  for (const ret of returnedItems) {
    if (!ret.original_sale_id) throw new TrocaV2Error(400, { error: 'returned_item.original_sale_id obrigatorio em todas as linhas' });
    if (!originIdSet.has(ret.original_sale_id)) {
      throw new TrocaV2Error(400, { error: `returned_item aponta pra original_sale_id ${ret.original_sale_id} que nao esta em original_sale_ids[]` });
    }
    if (!ret.original_sale_item_id) throw new TrocaV2Error(400, { error: 'returned_item.original_sale_item_id obrigatorio (sale_items.id da linha original)' });
    const saleItems = itemsBySale.get(ret.original_sale_id) || [];
    const origItem = saleItems.find((i) => i.id === ret.original_sale_item_id);
    if (!origItem) throw new TrocaV2Error(400, { error: `sale_items.${ret.original_sale_item_id} nao pertence a venda ${ret.original_sale_id}` });
    // 24/06/2026: payload com unit_price invalido (NaN/vazio) recupera o preco
    // da linha ORIGINAL — evita persistir numeric 'NaN' (que zera a receita).
    if (!Number.isFinite(parseFloat(ret.unit_price))) {
      ret.unit_price = toFiniteNum(origItem.unit_price);
    }
    const qty = parseFloat(ret.quantity);
    if (!qty || qty <= 0) throw new TrocaV2Error(400, { error: 'returned_item.quantity deve ser > 0' });
    if (qty > parseFloat(origItem.quantity)) {
      throw new TrocaV2Error(400, { error: `quantity ${qty} excede a quantidade original ${origItem.quantity} de "${origItem.product_name_snapshot}"` });
    }
    requestedByItem.set(ret.original_sale_item_id, (requestedByItem.get(ret.original_sale_item_id) || 0) + qty);
  }

  const itemIds = Array.from(requestedByItem.keys());
  if (itemIds.length === 0) return;

  const placeholders = itemIds.map((_, i) => `$${i + 1}`).join(',');
  const { rows: prev } = await client.query(
    `SELECT tri.original_sale_item_id, SUM(tri.quantity) AS already_returned,
            SUM(tri.quantity * tri.unit_price) AS already_value
       FROM troca_returned_items tri
       JOIN sales ts ON ts.id = tri.troca_sale_id
      WHERE tri.original_sale_item_id IN (${placeholders})
        AND COALESCE(ts.status, 'completed') != 'cancelled'
      GROUP BY tri.original_sale_item_id`,
    itemIds
  );
  const alreadyByItem = new Map(prev.map((r) => [r.original_sale_item_id, parseFloat(r.already_returned) || 0]));
  const alreadyValueCByItem = new Map(prev.map((r) => [String(r.original_sale_item_id), Math.round((parseFloat(r.already_value) || 0) * 100)]));

  for (const ret of returnedItems) {
    const qty = parseFloat(ret.quantity);
    const already = alreadyByItem.get(ret.original_sale_item_id) || 0;
    const saleItems = itemsBySale.get(ret.original_sale_id) || [];
    const origItem = saleItems.find((i) => i.id === ret.original_sale_item_id);
    const origQty = parseFloat(origItem.quantity);
    const stillAvailable = origQty - already;
    const totalNow = requestedByItem.get(ret.original_sale_item_id) || 0;
    if (totalNow > stillAvailable + 0.0001) {
      throw new TrocaV2Error(409, {
        error: `Tentando devolver ${totalNow} de "${origItem.product_name_snapshot}", mas so restam ${stillAvailable} (ja foram devolvidos ${already} em trocas anteriores).`,
        code: 'DOUBLE_RETURN_BLOCKED',
        original_sale_item_id: ret.original_sale_item_id,
        already_returned: already,
        original_qty: origQty,
        attempting: totalNow,
      });
    }
  }

  // INC-2026-11-19-01: o valor devolvido e o que a cliente pagou pela linha
  // original, nunca o unit_price do payload (o app mandava o preco de tabela,
  // sem o desconto do item nem o da venda). Teto: o que ainda nao voltou da
  // linha em trocas anteriores.
  aplicarValorPago(returnedItems, {
    chave: (ret) => String(ret.original_sale_item_id),
    pagoPorChave: pagoDasVendas(originSales),
    jaDevolvidoCPorChave: alreadyValueCByItem,
  });
}

// ── Pedido da loja online como origem (27/10/2026, migration 415) ──
// Nome legivel do item do pedido: "Vestido · M / Azul" quando ha variante.
function digitalItemName(it) {
  const base = it.product_name || '';
  return it.variant_label ? `${base} · ${it.variant_label}` : base;
}

// Carrega e trava os pedidos online de origem. Mesmo criterio de grupo da
// venda (billing_owner_company_id). Elegivel: nao cancelado e com baixa de
// estoque feita (stock_deducted) — ver cabecalho.
async function lookupOriginDigitalOrders(client, currentCompanyId, orderIds) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) return [];
  const placeholders = orderIds.map((_, i) => `$${i + 2}`).join(',');
  const { rows: orders } = await client.query(
    `SELECT o.id, o.order_number, o.status, o.payment_status, o.stock_deducted,
            o.company_id, o.customer_id, o.total, o.created_at, o.nfce_id,
            o.discount_amount
       FROM digital_orders o
       JOIN companies c ON c.id = $1
      WHERE o.id IN (${placeholders})
        AND (
          o.company_id = $1
          OR EXISTS (
            SELECT 1 FROM companies c2
             WHERE c2.id = o.company_id
               AND COALESCE(NULLIF(c2.billing_owner_company_id, c2.id), c2.id)
                 = COALESCE(NULLIF(c.billing_owner_company_id, c.id), c.id)
          )
        )
      FOR UPDATE OF o`,
    [currentCompanyId, ...orderIds]
  );

  if (orders.length !== orderIds.length) {
    const found = new Set(orders.map((o) => o.id));
    throw new TrocaV2Error(404, {
      error: 'Pedido da loja online nao encontrado (mesma empresa ou grupo)',
      code: 'DIGITAL_ORDER_NOT_FOUND',
      missing_digital_order_ids: orderIds.filter((id) => !found.has(id)),
    });
  }
  const notEligible = orders.filter((o) => o.status === 'cancelled' || o.stock_deducted !== true);
  if (notEligible.length) {
    const o = notEligible[0];
    const why = o.status === 'cancelled'
      ? 'esta cancelado'
      : 'ainda nao foi confirmado (o estoque nao saiu)';
    throw new TrocaV2Error(409, {
      error: `O pedido #${o.order_number} da loja online ${why} e nao pode ser trocado.`,
      code: 'DIGITAL_ORDER_NOT_ELIGIBLE',
      not_eligible_digital_order_ids: notEligible.map((x) => x.id),
    });
  }

  const idPlaceholders = orderIds.map((_, i) => `$${i + 1}`).join(',');
  const { rows: items } = await client.query(
    `SELECT id, order_id, product_id, variant_id, quantity, unit_price, product_name, variant_label,
            subtotal
       FROM digital_order_items WHERE order_id IN (${idPlaceholders})
      ORDER BY order_id, id`,
    orderIds
  );
  const itemsByOrder = new Map();
  for (const it of items) {
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
    itemsByOrder.get(it.order_id).push({ ...it, product_name_snapshot: digitalItemName(it) });
  }

  return orders.map((o) => ({
    ...o,
    kind: 'digital_order',
    seller_id: null,
    employee_id: null,
    items: itemsByOrder.get(o.id) || [],
    nfce: null,
    is_cross_filial: o.company_id !== currentCompanyId,
  }));
}

// Valida os itens devolvidos que apontam para pedido online. Produto e
// variante vem do ITEM DO PEDIDO (sobrescreve o payload): e o que garante que
// o estoque volta para a mesma variante que a confirmacao baixou.
async function validateDigitalReturnedItems(client, originDigitalOrders, returnedItems) {
  if (!returnedItems.length) return;
  const orderIdSet = new Set(originDigitalOrders.map((o) => o.id));
  const itemsByOrder = new Map(originDigitalOrders.map((o) => [o.id, o.items]));
  const requestedByItem = new Map();
  const origByItem = new Map();

  for (const ret of returnedItems) {
    if (!orderIdSet.has(ret.original_digital_order_id)) {
      throw new TrocaV2Error(400, { error: `returned_item aponta pro pedido ${ret.original_digital_order_id} que nao esta em original_digital_order_ids[]` });
    }
    if (ret.original_digital_order_item_id == null || ret.original_digital_order_item_id === '') {
      throw new TrocaV2Error(400, { error: 'returned_item.original_digital_order_item_id obrigatorio (digital_order_items.id da linha do pedido)' });
    }
    const key = String(ret.original_digital_order_item_id);
    const origItem = (itemsByOrder.get(ret.original_digital_order_id) || []).find((i) => String(i.id) === key);
    if (!origItem) {
      throw new TrocaV2Error(400, { error: `digital_order_items.${key} nao pertence ao pedido ${ret.original_digital_order_id}` });
    }
    ret.product_id = origItem.product_id || null;
    ret.variant_id = origItem.variant_id || null;
    if (!ret.product_name_snapshot) ret.product_name_snapshot = origItem.product_name_snapshot;
    if (!Number.isFinite(parseFloat(ret.unit_price))) ret.unit_price = toFiniteNum(origItem.unit_price);
    const qty = parseFloat(ret.quantity);
    if (!qty || qty <= 0) throw new TrocaV2Error(400, { error: 'returned_item.quantity deve ser > 0' });
    if (qty > parseFloat(origItem.quantity)) {
      throw new TrocaV2Error(400, { error: `quantity ${qty} excede a quantidade original ${origItem.quantity} de "${origItem.product_name_snapshot}"` });
    }
    requestedByItem.set(key, (requestedByItem.get(key) || 0) + qty);
    origByItem.set(key, origItem);
  }

  const itemIds = Array.from(requestedByItem.keys());
  const { rows: prev } = await client.query(
    `SELECT tri.original_digital_order_item_id AS item_id, SUM(tri.quantity) AS already_returned,
            SUM(tri.quantity * tri.unit_price) AS already_value
       FROM troca_returned_items tri
       JOIN sales ts ON ts.id = tri.troca_sale_id
      WHERE tri.original_digital_order_item_id = ANY($1::text[])
        AND COALESCE(ts.status, 'completed') != 'cancelled'
      GROUP BY tri.original_digital_order_item_id`,
    [itemIds]
  );
  const alreadyByItem = new Map(prev.map((r) => [String(r.item_id), parseFloat(r.already_returned) || 0]));
  const alreadyValueCByItem = new Map(prev.map((r) => [String(r.item_id), Math.round((parseFloat(r.already_value) || 0) * 100)]));

  for (const key of itemIds) {
    const origItem = origByItem.get(key);
    const origQty = parseFloat(origItem.quantity);
    const already = alreadyByItem.get(key) || 0;
    const stillAvailable = origQty - already;
    const totalNow = requestedByItem.get(key);
    if (totalNow > stillAvailable + 0.0001) {
      throw new TrocaV2Error(409, {
        error: `Tentando devolver ${totalNow} de "${origItem.product_name_snapshot}", mas so restam ${stillAvailable} (ja foram devolvidos ${already} em trocas anteriores).`,
        code: 'DOUBLE_RETURN_BLOCKED',
        original_digital_order_item_id: key,
        already_returned: already,
        original_qty: origQty,
        attempting: totalNow,
      });
    }
  }

  // INC-2026-11-19-01: mesma regra da venda do Caixa. O pedido nao tem
  // desconto por item; o desconto do pedido (digital_orders.discount_amount,
  // hoje o do Pix) e rateado pelos itens (subtotal de cada um). Frete nao e
  // item do pedido (delivery_fee), entao fica fora sozinho.
  aplicarValorPago(returnedItems, {
    chave: (ret) => String(ret.original_digital_order_item_id),
    pagoPorChave: pagoDosPedidos(originDigitalOrders),
    jaDevolvidoCPorChave: alreadyValueCByItem,
  });
}

// Pago por unidade de cada item dos pedidos online. Chave = digital_order_items.id.
function pagoDosPedidos(originDigitalOrders) {
  const pagoPorChave = new Map();
  for (const o of originDigitalOrders || []) {
    const itens = (o.items || []).map((it) => ({ ...it, total_price: it.subtotal }));
    const pagos = valorPagoDasLinhas(itens, o.discount_amount);
    itens.forEach((it, i) => pagoPorChave.set(String(it.id), pagos[i]));
  }
  return pagoPorChave;
}

// Ajusta uma lista de splits para somar exatamente `target`, preservando ao
// maximo os splits informados. Se somam menos, acrescenta um split de ajuste
// com fallbackMethod; se somam mais, reduz a partir do ultimo ate bater.
// Helper puro (sem efeitos colaterais) — usado por computeAndValidateTotals.
function balanceSplits(splits, target, fallbackMethod) {
  const round = (n) => parseFloat(parseFloat(n || 0).toFixed(2));
  const list = (splits || []).map((p) => ({
    method: p.method || fallbackMethod,
    amount: round(p.amount),
    notes: p.notes,
  }));
  const total = round(list.reduce((s, p) => s + p.amount, 0));
  const delta = round(target - total);
  if (Math.abs(delta) <= 0.01) return list;
  if (delta > 0) {
    // Falta valor — acrescenta split de ajuste com o metodo de fallback.
    list.push({ method: fallbackMethod, amount: delta });
    return list;
  }
  // Sobra valor — reduz do ultimo split pro primeiro ate bater no target.
  let excess = round(-delta);
  for (let i = list.length - 1; i >= 0 && excess > 0.005; i--) {
    const take = Math.min(list[i].amount, excess);
    list[i].amount = round(list[i].amount - take);
    excess = round(excess - take);
  }
  return list.filter((p) => p.amount > 0.005);
}

// Linha do item novo, mesma conta do POST /sale: total bruto da linha menos o
// desconto do item (lapis), nunca negativo.
function newItemLine(n) {
  const qty = toFiniteNum(n && n.quantity);
  const unitPrice = toFiniteNum(n && n.unit_price);
  const gross = parseFloat((qty * unitPrice).toFixed(2));
  const itemDiscount = parseFloat(Math.min(Math.max(toFiniteNum(n && n.item_discount), 0), Math.max(gross, 0)).toFixed(2));
  const lineTotal = parseFloat((gross - itemDiscount).toFixed(2));
  return { qty, unitPrice, gross, itemDiscount, lineTotal };
}

// Calcula os totais da troca e RECONCILIA os splits de pagamento/estorno.
// IMPORTANTE: a divergencia entre splits e valor liquido NUNCA bloqueia a
// troca. Quando os splits vem vazios (cliente v1/legado, que so manda o metodo
// unico via legacyMethod) ou nao batem, derivamos/ajustamos automaticamente.
// O split serve apenas para registrar a forma de pagamento no caixa — uma
// divergencia de UI/cliente legado nao pode impedir o lojista de concluir.
// Retorna tambem paymentSplits/refundSplits ja normalizados e somando certo.
function computeAndValidateTotals({ returned_items, new_items, payment_splits, refund_splits, legacyMethod, discount }) {
  // 24/06/2026: toFiniteNum evita que um unit_price/quantity invalido (NaN)
  // contamine os totais (e, downstream, os numeric persistidos).
  const returnedValue = (returned_items || []).reduce((acc, r) => acc + toFiniteNum(r.quantity) * toFiniteNum(r.unit_price), 0);
  if ((returned_items || []).length === 0 && (new_items || []).length === 0) {
    throw new TrocaV2Error(400, { error: 'Informe pelo menos um returned_item ou new_item' });
  }

  // 29/10/2026: subtotal dos itens novos ja com o desconto do item (lapis) e,
  // por cima, o desconto manual da troca — mesma regra e teto do POST /sale.
  const newSubtotal = parseFloat((new_items || []).reduce((acc, n) => acc + newItemLine(n).lineTotal, 0).toFixed(2));
  const manual = resolveManualDiscount(discount || {}, newSubtotal);
  if (manual.error) throw new TrocaV2Error(400, { error: manual.error, code: 'INVALID_MANUAL_DISCOUNT' });
  const discountAmount = parseFloat(Math.min(manual.amount || 0, Math.max(newSubtotal, 0)).toFixed(2));
  const newValue = parseFloat((newSubtotal - discountAmount).toFixed(2));
  const netAmount = parseFloat((newValue - returnedValue).toFixed(2));

  const fallbackMethod = legacyMethod || 'dinheiro';
  let paymentSplits = Array.isArray(payment_splits) ? payment_splits.filter((p) => p && parseFloat(p.amount) > 0) : [];
  let refundSplits = Array.isArray(refund_splits) ? refund_splits.filter((p) => p && parseFloat(p.amount) > 0) : [];
  const sum = (arr) => parseFloat(arr.reduce((s, p) => s + parseFloat(p.amount || 0), 0).toFixed(2));

  if (netAmount > 0.005) {
    // Cliente paga a diferenca — garante que paymentSplits some exatamente netAmount.
    const target = netAmount;
    if (paymentSplits.length === 0) {
      paymentSplits = [{ method: fallbackMethod, amount: target }];
    } else if (Math.abs(sum(paymentSplits) - target) > 0.01) {
      console.warn(`[trocaV2] payment_splits (${sum(paymentSplits).toFixed(2)}) != diferenca a pagar (${target.toFixed(2)}) — auto-ajustado (nao bloqueante)`);
      paymentSplits = balanceSplits(paymentSplits, target, fallbackMethod);
    }
    refundSplits = [];
  } else if (netAmount < -0.005) {
    // Loja devolve saldo ao cliente — garante que refundSplits some |netAmount|.
    const target = parseFloat(Math.abs(netAmount).toFixed(2));
    if (refundSplits.length === 0) {
      refundSplits = [{ method: fallbackMethod, amount: target }];
    } else if (Math.abs(sum(refundSplits) - target) > 0.01) {
      console.warn(`[trocaV2] refund_splits (${sum(refundSplits).toFixed(2)}) != saldo a devolver (${target.toFixed(2)}) — auto-ajustado (nao bloqueante)`);
      refundSplits = balanceSplits(refundSplits, target, fallbackMethod);
    }
    paymentSplits = [];
  } else {
    // Troca par-a-par (netAmount ~ 0): sem pagamento nem estorno.
    paymentSplits = [];
    refundSplits = [];
  }

  return {
    returnedValue: parseFloat(returnedValue.toFixed(2)),
    newSubtotal,
    discountAmount,
    newValue,
    netAmount,
    saleTotal: newValue,
    paymentSplits,
    refundSplits,
  };
}

function decideFiscalPerOrigin(originSales, returnedItems, requestedStrategy, opts = {}) {
  const strategyMap = new Map();
  if (requestedStrategy === 'none') {
    for (const s of originSales) strategyMap.set(s.id, 'none');
    return strategyMap;
  }
  const involvedIds = new Set((returnedItems || []).map((r) => r.original_sale_id));
  const now = opts.now != null ? opts.now : Date.now();
  for (const s of originSales) {
    if (!involvedIds.has(s.id)) { strategyMap.set(s.id, 'none'); continue; }
    if (requestedStrategy === 'devolucao_55') { strategyMap.set(s.id, 'devolucao_55'); continue; }
    // 12/08/2026: cancel_reissue exige nuvemfiscal_id — o pre-cancelamento
    // (preCancelNfces) e feito via gateway. NFC-e da engine propria (primaria
    // desde 17/07) cai em devolucao_55, que vale em qualquer idade.
    // 17/11/2026: e so DENTRO do prazo de cancelamento da UF (30 min em SP,
    // AP, RJ e MG) — o mesmo do POST /nfce/:id/cancel. Antes eram 24 h.
    // cancel_reissue explicito segue a mesma regra: fora do prazo nao tenta.
    if (requestedStrategy === 'cancel_reissue') {
      strategyMap.set(s.id, s.nfce ? estrategiaDaTroca(s.nfce, { uf: s.nfce.config_uf, now, env: opts.env }) : 'cancel_reissue');
      continue;
    }
    if (!s.nfce) { strategyMap.set(s.id, 'none'); continue; }
    strategyMap.set(s.id, estrategiaDaTroca(s.nfce, { uf: s.nfce.config_uf, now, env: opts.env }));
  }
  return strategyMap;
}

async function preCancelNfces(originSales, strategyMap) {
  const cancelled = [];
  for (const s of originSales) {
    if (strategyMap.get(s.id) !== 'cancel_reissue') continue;
    if (!s.nfce) continue;
    if (!s.nfce.nuvemfiscal_id) {
      // 12/08/2026: NFC-e da engine propria — o gateway nao tem como
      // cancela-la. So chega aqui com nfce_strategy='cancel_reissue'
      // EXPLICITO (o per_origin ja desvia pra devolucao_55). Antes era um
      // `continue` silencioso: a original ficava autorizada e a troca
      // reportava sucesso com a chave antiga.
      throw new TrocaV2Error(409, {
        error: 'A NFC-e original foi emitida pela engine propria (Aura Notas) e o cancelamento via troca ainda nao esta disponivel para ela. Use nfce_strategy="devolucao_55" ou "per_origin".',
        code: 'CANCEL_REISSUE_ENGINE_UNSUPPORTED',
        original_sale_id: s.id,
        original_chave: s.nfce.chave_acesso || null,
      });
    }

    // 17/11/2026: guarda de seguranca — decideFiscalPerOrigin ja manda para a
    // devolucao o que passou do prazo da UF. So chega aqui se o prazo vencer
    // entre a decisao e esta linha.
    const prazo = prazoDeCancelamento(s.nfce, { uf: s.nfce.config_uf });
    if (!prazo.dentro) {
      throw new TrocaV2Error(409, {
        error: `A NFC-e da venda ${s.id} passou do prazo de cancelamento (${prazo.minutos} min). Use nfce_strategy='devolucao_55' ou 'per_origin'.`,
        code: 'NFCE_PRAZO_CANCELAMENTO_VENCIDO',
        original_sale_id: s.id,
        original_chave: s.nfce.chave_acesso,
        cancelavel_ate: prazo.ate,
      });
    }

    try {
      await nuvemfiscal.cancelNfce(s.nfce.nuvemfiscal_id, `Troca de mercadoria — emissao de nova NFC-e (troca v2)`);
      cancelled.push({ originalSaleId: s.id, origNfce: s.nfce });
    } catch (sefazErr) {
      console.error('[trocaV2] SEFAZ cancel error:', sefazErr.message);
      throw new TrocaV2Error(502, {
        error: 'SEFAZ rejeitou cancelamento da NFC-e original: ' + sefazErr.message,
        original_sale_id: s.id, sefaz_payload: sefazErr.payload || null,
        cancelled_so_far: cancelled.map((c) => c.originalSaleId),
      });
    }
  }
  return cancelled;
}

async function undoCancellations(cancelled) {
  for (const c of cancelled) {
    try {
      if (nuvemfiscal.uncancelNfce) {
        await nuvemfiscal.uncancelNfce(c.origNfce.nuvemfiscal_id);
        console.log('[trocaV2] undo cancel OK', c.originalSaleId);
      } else {
        console.warn('[trocaV2] nuvemfiscal.uncancelNfce nao implementado:', c.originalSaleId);
      }
    } catch (e) {
      console.error('[trocaV2] undo cancel failed:', c.originalSaleId, e.message);
    }
  }
}

async function adjustStock(client, returnedItems, newItems, currentCompanyId, trocaSaleId, kitsNaHora = null) {
  // Devolver estoque dos itens retornados (incremento simples — produto volta ao estoque)
  for (const ret of returnedItems) {
    const qty = parseFloat(ret.quantity);
    if (!ret.product_id) continue;
    const { rows: pInfo } = await client.query('SELECT company_id, kit_modo FROM products WHERE id=$1', [ret.product_id]);
    const stockCompanyId = pInfo[0]?.company_id || currentCompanyId;
    // 18/12/2026 (Perfumaria fase 2): kit vendido na hora volta como
    // componentes (o que saiu na venda, na parte dos kits devolvidos).
    if (pInfo[0]?.kit_modo && !ret.variant_id && ret.original_sale_id) {
      const devolvidos = await kits.devolverComponentes(client, {
        referenceId: ret.original_sale_id, kitProductId: ret.product_id, quantidadeDeKits: qty,
        referenceType: 'troca', prefixo: 'Troca v2 - devolucao - ',
      });
      if (devolvidos.has(String(ret.product_id))) continue;
    }
    if (ret.variant_id) {
      await client.query(`UPDATE product_variants SET stock_qty=stock_qty+$1, updated_at=NOW() WHERE id=$2`, [qty, ret.variant_id]);
    } else {
      await client.query(`UPDATE products SET stock_qty=stock_qty+$1, updated_at=NOW() WHERE id=$2 AND company_id=$3`, [qty, ret.product_id, stockCompanyId]);
    }
    await client.query(
      `INSERT INTO stock_movements (product_id,company_id,type,quantity,reference_id,reference_type,notes)
       VALUES ($1,$2,'in',$3,$4,'troca','Troca v2 - devolucao') ON CONFLICT DO NOTHING`,
      [ret.product_id, stockCompanyId, qty, trocaSaleId]
    );
  }

  // Decrementar estoque dos novos itens — lock atomico
  for (const item of newItems) {
    if (!item.product_id) continue;
    // Kit na hora: a baixa foi dos componentes (kits.registrarKitsDaVenda).
    if (!item.variant_id && kitsNaHora && kitsNaHora.has(String(item.product_id))) continue;
    const qty = parseFloat(item.quantity);
    let stockLabel = item.product_name_snapshot || item.product_id;
    let stockCompanyId = currentCompanyId;

    if (item.variant_id) {
      // Busca stock_company_id sem decrementar ainda
      // 02/11/2026: mesma regra de visibilidade do Estoque (bidirecional no
      // grupo). Antes a variante nao checava empresa nenhuma.
      const { rows: vr } = await client.query(
        `SELECT p.company_id AS stock_company_id, pv.sku_suffix, p.unit, pv.nao_vende
           FROM product_variants pv JOIN products p ON p.id = pv.product_id
          WHERE pv.id=$1 AND pv.product_id=$2 AND ${productVisibilityWhere('$3', 'p.')}`,
        [item.variant_id, item.product_id, currentCompanyId]
      );
      if (vr.length && apresentacoes.ehTester(vr[0])) {
        throw new TrocaV2Error(409, apresentacoes.corpoNaoVende({ product_id: item.product_id, variant_id: item.variant_id }));
      }
      if (vr.length) {
        stockLabel += vr[0].sku_suffix ? ` (${vr[0].sku_suffix})` : ' (variante)';
        stockCompanyId = vr[0].stock_company_id || currentCompanyId;
        // INC-2026-11-18-02: servico nao tem saldo: nao baixa nem movimenta.
        if (ehUnidadeServico(vr[0].unit)) continue;
      }
      // Lock atomico. Produto fora do grupo nao baixa (cai no
      // INSUFFICIENT_STOCK, como o produto sem variante).
      const { rows: stkRows } = await client.query(
        `UPDATE product_variants SET stock_qty = stock_qty - $1, updated_at = NOW()
         WHERE id = $2 AND stock_qty >= $1
           AND product_id IN (SELECT id FROM products WHERE id = $3 AND company_id = $4)
         RETURNING stock_qty`,
        [qty, item.variant_id, item.product_id, stockCompanyId]
      );
      if (!stkRows.length) {
        throw Object.assign(
          new Error(`INSUFFICIENT_STOCK:${item.product_id}:${item.variant_id}`),
          { code: 'INSUFFICIENT_STOCK', product_id: item.product_id, variant_id: item.variant_id }
        );
      }
    } else {
      // Busca stock_company_id
      const { rows: pr } = await client.query(
        `SELECT p.company_id AS stock_company_id, p.unit
           FROM products p
          WHERE p.id = $1 AND ${productVisibilityWhere('$2', 'p.')}`,
        [item.product_id, currentCompanyId]
      );
      if (pr.length) stockCompanyId = pr[0].stock_company_id || currentCompanyId;
      // INC-2026-11-18-02: servico nao tem saldo: nao baixa nem movimenta.
      if (pr.length && ehUnidadeServico(pr[0].unit)) continue;
      // Lock atomico
      const { rows: stkRows } = await client.query(
        `UPDATE products SET stock_qty = stock_qty - $1, updated_at = NOW()
         WHERE id = $2 AND company_id = $3 AND stock_qty >= $1 RETURNING stock_qty`,
        [qty, item.product_id, stockCompanyId]
      );
      if (!stkRows.length) {
        throw Object.assign(
          new Error(`INSUFFICIENT_STOCK:${item.product_id}`),
          { code: 'INSUFFICIENT_STOCK', product_id: item.product_id, variant_id: null }
        );
      }
    }
    await client.query(
      `INSERT INTO stock_movements (product_id,company_id,type,quantity,reference_id,reference_type,notes)
       VALUES ($1,$2,'out',$3,$4,'troca','Troca v2 - saida novo item') ON CONFLICT DO NOTHING`,
      [item.product_id, stockCompanyId, qty, trocaSaleId]
    );
  }
}

async function insertSalePayments(client, trocaSaleId, companyId, sessaoId, totals, paymentSplits, refundSplits, semDinheiro = false) {
  if (totals.returnedValue > 0) {
    const negativeMethod = (refundSplits && refundSplits[0]?.method) || (paymentSplits && paymentSplits[0]?.method)
      || (semDinheiro ? valePresente.METODO : 'dinheiro');
    const normalized = normalizeMethodForSalePayments(negativeMethod);
    await client.query(
      `INSERT INTO sale_payments (sale_id, company_id, method, amount, sessao_id)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [trocaSaleId, companyId, normalized, -parseFloat(totals.returnedValue.toFixed(2)), sessaoId]
    );
  }
  for (const p of (paymentSplits || [])) {
    if (parseFloat(p.amount) <= 0) continue;
    const normalized = normalizeMethodForSalePayments(p.method);
    await client.query(
      `INSERT INTO sale_payments (sale_id, company_id, method, amount, sessao_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [trocaSaleId, companyId, normalized, parseFloat(parseFloat(p.amount).toFixed(2)), sessaoId]
    );
  }
}

function normalizeMethodForSalePayments(method) {
  if (!method) return 'dinheiro';
  const m = String(method).toLowerCase();
  if (m === 'cartao_credito') return 'cartao';
  if (m === 'cartao_debito') return 'debito';
  if (m === 'cartao_estorno') return 'cartao';
  if (m === 'crediario_credito') return 'crediario';
  return m;
}

/**
 * 532: a tela aberta antes do vale-presente (ou a troca v1) manda devolver em
 * dinheiro ou Pix também a parte paga com o vale. Acertar os splits em
 * silêncio faria a caixa entregar o dinheiro e a cliente ficar com o saldo. O
 * app novo manda em refund_splits só o que resta depois do vale ([] quando não
 * resta nada), então o pedido é recusado quando o dinheiro passa do resto.
 * Crédito na loja não sai da gaveta: segue acertado, como antes.
 */
function recusarDinheiroDoVale({ refund_splits, formaLegada, resto, volta }) {
  const splits = Array.isArray(refund_splits) ? refund_splits : [{ method: formaLegada, amount: resto + volta }];
  const emDinheiro = splits
    .filter((p) => p && p.method !== 'crediario_credito' && parseFloat(p.amount) > 0)
    .reduce((s, p) => s + parseFloat(p.amount), 0);
  if (emDinheiro <= resto + 0.05) return;
  const brl = (n) => 'R$ ' + n.toFixed(2).replace('.', ',');
  throw new TrocaV2Error(409, {
    error: `Esta compra foi paga com vale-presente. ${brl(volta)} voltam para o vale-presente.`,
    code: 'VALE_NAO_VOLTA_EM_DINHEIRO',
    volta_ao_vale: volta, resto,
  });
}

async function insertTrocaPayouts(client, trocaSaleId, companyId, sessaoId, customerId, refundSplits, userId) {
  if (!refundSplits || !refundSplits.length) return [];
  const inserted = [];
  for (const r of refundSplits) {
    if (parseFloat(r.amount) <= 0) continue;
    const amount = parseFloat(parseFloat(r.amount).toFixed(2));
    let creditTxId = null;
    if (r.method === 'crediario_credito') {
      if (!customerId) throw new TrocaV2Error(422, { ...CREDITO_EXIGE_CLIENTE_BODY });
      const { rows: txRows } = await client.query(
        `INSERT INTO customer_credit_transactions
           (company_id, customer_id, sale_id, type, amount, payment_method, notes, created_by)
         VALUES ($1, $2, $3, 'payment', $4, 'crediario_credito', $5, $6)
         RETURNING id`,
        [companyId, customerId, trocaSaleId, amount, `Credito de troca (sale ${trocaSaleId.slice(0, 8)})`, userId || null]
      );
      creditTxId = txRows[0]?.id || null;
    }
    const { rows: poRows } = await client.query(
      `INSERT INTO troca_payouts
         (troca_sale_id, company_id, customer_id, method, amount, sessao_id,
          credit_transaction_id, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [trocaSaleId, companyId, customerId || null, r.method, amount, sessaoId, creditTxId, r.notes || null, userId || null]
    );
    inserted.push({ id: poRows[0].id, method: r.method, amount, credit_transaction_id: creditTxId });
  }
  return inserted;
}

function trocaSummary(originalSaleIds, digitalOrderNumbers = []) {
  if (!digitalOrderNumbers.length) {
    return originalSaleIds.length === 1
      ? `Troca PDV — venda ${originalSaleIds[0].slice(0, 8)}`
      : `Troca PDV — ${originalSaleIds.length} vendas originais`;
  }
  const pedidos = `pedido da loja online #${digitalOrderNumbers.join(', #')}`;
  return originalSaleIds.length
    ? `Troca PDV — ${originalSaleIds.length} venda(s) + ${pedidos}`
    : `Troca PDV — ${pedidos}`;
}

async function insertAggregateTransactions(client, trocaSaleId, primaryCompanyId, totals, originalSaleIds, userId, digitalOrderNumbers = []) {
  const summary = trocaSummary(originalSaleIds, digitalOrderNumbers);
  if (totals.returnedValue > 0) {
    await client.query(
      `INSERT INTO transactions
         (company_id, type, status, amount, description, category, due_date, paid_at, created_by, idempotency_key)
       VALUES ($1,'expense','confirmed',$2,$3,'Troca - Devolucao',${SP_DATE_NOW},NOW(),$4,$5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [primaryCompanyId, parseFloat(totals.returnedValue.toFixed(2)), summary, userId || null, 'pdv-troca-v2-' + trocaSaleId + '-return']
    );
  }
  if (totals.newValue > 0) {
    await client.query(
      `INSERT INTO transactions
         (company_id, type, status, amount, description, category, due_date, paid_at, created_by, idempotency_key)
       VALUES ($1,'income','confirmed',$2,$3,'Troca - Venda',${SP_DATE_NOW},NOW(),$4,$5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [primaryCompanyId, parseFloat(totals.newValue.toFixed(2)), summary, userId || null, 'pdv-troca-v2-' + trocaSaleId + '-sale']
    );
  }
}

/**
 * Reemite uma entrada de nfce_emissions que esta em falha/pendente.
 * Suporta apenas strategy='devolucao_55' (cancel_reissue nao gera row pendente).
 * Reutilizado pelo endpoint POST /companies/:id/troca/:trocaSaleId/reemitir-fiscal
 * e pode ser chamado por workers de retry futuros.
 *
 * O origin_sale_id e extraido do campo notes com o padrao "devolucao_55 origem={uuid}".
 * Parametros adicionais (returnedItems, returnedValue, customerAddress) sao
 * relidos do banco a partir da troca_sale_id + origin_sale_id.
 *
 * @param {object} emission - linha de nfce_emissions: { id, company_id, sale_id, tipo, notes }
 * @returns {{ status: 'autorizada'|'falha'|'none', chave_acesso: string|null, origin_sale_id: string|null, error: string|null }}
 */
// 22/12/2026: produto sem NCM nao e falha de envio. A nota nem foi montada:
// fica 'pendente', com o produto que falta em error_message (o detalhe da
// venda e a lista de notas leem essa coluna) e em last_error.
const situacaoDoErro = (err) => (err && err.body && err.body.code === CODIGO_SEM_NCM ? 'pendente' : 'falha');

async function reemitirEmissao(emission, { ncmDe } = {}) {
  // Extrair origin_sale_id do campo notes: "devolucao_55 origem={uuid}"
  const match = String(emission.notes || '').match(/origem=([a-f0-9-]{36})/i);
  const originSaleId = match ? match[1] : null;

  if (emission.tipo !== 'nfe_devolucao' || !originSaleId) {
    return { status: 'none', chave_acesso: null, origin_sale_id: originSaleId, error: null };
  }

  const trocaSaleId = emission.sale_id;
  const saleCompanyId = emission.company_id;

  // Reler itens devolvidos desta origem a partir do banco
  let returnedItems = [];
  let returnedValue = 0;
  try {
    const { rows: retRows } = await db.query(
      `SELECT product_id, variant_id, quantity, unit_price, product_name_snapshot
         FROM troca_returned_items
        WHERE troca_sale_id = $1 AND original_sale_id = $2`,
      [trocaSaleId, originSaleId]
    );
    // Item digitado: o NCM preenchido na tela vale so para esta nota.
    returnedItems = retRows;
    if (ncmDe) {
      const { rows: cad } = await db.query(
        `SELECT id FROM products WHERE id = ANY($1::uuid[]) AND ${productVisibilityWhere('$2')}`,
        [retRows.map((r) => r.product_id).filter(Boolean), saleCompanyId]
      );
      const noCadastro = new Set(cad.map((p) => p.id));
      returnedItems = retRows.map((r) => ({ ...r, ncm: ncmDe(r, (id) => noCadastro.has(id)) || undefined }));
    }
    returnedValue = retRows.reduce((acc, r) => acc + parseFloat(r.quantity) * parseFloat(r.unit_price), 0);
  } catch (e) {
    console.warn('[trocaV2.reemitirEmissao] erro ao reler returned_items (non-fatal):', e.message);
  }

  try {
    const result = await trocaDevolucao55.handle(null, {
      saleCompanyId,
      originalSaleId: originSaleId,
      trocaSaleId,
      returnedItems,
      returnedValue,
      customerAddress: null,
      notes: null,
      userId: null,
    });
    // 12/08/2026: o UPDATE da linha pendente e NON-FATAL — o resultado
    // fiscal REAL ja esta persistido pela trocaDevolucao55 (row tipo='nfe').
    // Antes, updated_at inexistente (42703, migration 278) jogava a
    // execucao no catch e a reemissao AUTORIZADA era devolvida como falha.
    const reStatus = result.status || 'autorizada';
    const reChave = result.devolucao_chave || result.chave_acesso || null;
    try {
      await db.query(
        `UPDATE nfce_emissions SET status=$1, chave_acesso=COALESCE($2, chave_acesso), last_error=$3, error_message=$3, updated_at=NOW() WHERE id=$4`,
        [reStatus, reChave, result.error_message || null, emission.id]
      );
    } catch (updErr) {
      console.warn('[trocaV2.reemitirEmissao] update da emissao pendente falhou (non-fatal, resultado fiscal preservado):', updErr.message);
    }
    return { status: reStatus, chave_acesso: reChave, origin_sale_id: originSaleId, error: result.error_message || null };
  } catch (err) {
    const situacao = situacaoDoErro(err);
    await db.query(
      `UPDATE nfce_emissions SET status='${situacao}', last_error=$1, error_message=$1, retry_count=retry_count+1, next_retry_at=NOW()+INTERVAL '5 minutes', updated_at=NOW() WHERE id=$2`,
      [err.message, emission.id]
    ).catch((updErr) => {
      console.warn('[trocaV2.reemitirEmissao] update de falha nao persistiu (non-fatal):', updErr.message);
    });
    return { status: situacao, chave_acesso: null, origin_sale_id: originSaleId, error: err.message, produtos: err.body?.produtos };
  }
}

async function handle(req, res) {
  const {
    original_sale_ids, original_digital_order_ids, returned_items = [], new_items = [],
    payment_splits = [], refund_splits = [],
    customer_id, employee_id, seller_name,
    nfce_strategy = 'per_origin',
    customer_address,
    idempotency_key,
  } = req.body || {};

  const companyId = req.params.id;

  const client = await db.connect();
  let clientReleased = false;
  let preCancelled = [];
  try {
    await client.query('BEGIN');

    // ── A) Idempotencia + advisory lock DENTRO da transacao (C2: fecha race condition) ──
    // O advisory lock e seguro (nao falha). O acesso a troca_idempotency roda sob
    // SAVEPOINT (bestEffort) pra que um erro nessa tabela NAO aborte a transacao
    // inteira da troca (fix tx-poison 01/06).
    if (idempotency_key) {
      try {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idempotency_key]);
      } catch (lockErr) {
        console.warn('[trocaV2] advisory lock fail-open:', lockErr.message);
      }
      const idempRows = await bestEffort(client, 'idem_check', async () => {
        await client.query(
          'INSERT INTO troca_idempotency (idempotency_key, company_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [idempotency_key, companyId]
        );
        const r = await client.query(
          'SELECT troca_sale_id FROM troca_idempotency WHERE idempotency_key=$1 AND company_id=$2 AND troca_sale_id IS NOT NULL',
          [idempotency_key, companyId]
        );
        return r.rows;
      });
      if (idempRows && idempRows.length > 0) {
        await client.query('ROLLBACK');
        const { rows: [s] } = await db.query('SELECT * FROM sales WHERE id=$1', [idempRows[0].troca_sale_id]);
        return res.json({ success: true, troca: s, idempotent_hit: true, fiscal: { per_origin: [] } });
      }
    }

    const caixaCheck = await assertCaixaOpenOrAllowed(client, companyId);
    if (!caixaCheck.ok) { await client.query('ROLLBACK'); return res.status(caixaCheck.status).json(caixaCheck.body); }
    const sessaoId = caixaCheck.sessaoId || (await getActiveSessaoId(client, companyId));

    // 27/10/2026: origem pode ser venda do Caixa e/ou pedido da loja online.
    // So pedido online -> original_sale_ids vem vazio e a busca de vendas
    // nao roda. Sem nenhuma das duas, o 400 de sempre.
    const digitalIds = Array.isArray(original_digital_order_ids) ? original_digital_order_ids.filter(Boolean) : [];
    const saleIds = Array.isArray(original_sale_ids) ? original_sale_ids : [];
    const originSales = (digitalIds.length && saleIds.length === 0)
      ? []
      : await lookupOriginSales(client, companyId, original_sale_ids);
    const originDigital = await lookupOriginDigitalOrders(client, companyId, digitalIds);
    const digitalReturns = (returned_items || []).filter((r) => r && r.original_digital_order_id);
    const saleReturns = (returned_items || []).filter((r) => !(r && r.original_digital_order_id));
    await validateReturnedItems(client, originSales, saleReturns);
    await validateDigitalReturnedItems(client, originDigital, digitalReturns);
    // Reconciliacao de splits NAO bloqueante: deriva do metodo unico legado
    // (payment_method_legacy / payment_method) quando os splits vem vazios e
    // auto-ajusta quando nao batem. Resolve o bug Davi (adapter v1 mandava
    // payment_method_legacy mas nenhum split -> 400 antes da derivacao).
    const legacyMethod = (req.body && (req.body.payment_method_legacy || req.body.payment_method)) || 'dinheiro';
    // 532: a linha 'vale_presente' (com o codigo) sai dos splits antes da
    // reconciliacao: ela nao e dinheiro e nao pode ser ajustada sozinha.
    const usosDoVale = valePresente.usosDoCorpo({ payments: payment_splits });
    const splitsSemVale = (Array.isArray(payment_splits) ? payment_splits : [])
      .filter((p) => String((p && p.method) || '').toLowerCase() !== valePresente.METODO);
    const formaLegada = String(legacyMethod).toLowerCase() === valePresente.METODO ? 'dinheiro' : legacyMethod;
    const totals = computeAndValidateTotals({ returned_items, new_items, payment_splits: splitsSemVale, refund_splits, legacyMethod: formaLegada, discount: req.body });
    let _paymentSplits = totals.paymentSplits;
    let _refundSplits = totals.refundSplits;
    // Diferenca a pagar: o vale entra aqui e so aqui. Quando a devolucao ja
    // cobre tudo, ele nao e tocado (vale_presente.nao_usado na resposta).
    let usoDoVale = { total: 0, itens: [] };
    const valeNaoUsado = usosDoVale.length > 0 && !(totals.netAmount > 0.005);
    if (usosDoVale.length && !valeNaoUsado) {
      if (!(await valePresente.disponivel(client))) throw valePresente.INDISPONIVEL();
      usoDoVale = await valePresente.conferirUso(client, {
        companyId, userId: req.user?.id || null, usos: usosDoVale, aPagar: totals.netAmount,
      });
      const resto = parseFloat((totals.netAmount - usoDoVale.total).toFixed(2));
      _paymentSplits = resto > 0.005 ? balanceSplits(splitsSemVale.filter((p) => p && parseFloat(p.amount) > 0), resto, formaLegada || 'dinheiro') : [];
    }
    // Saldo a devolver: o que foi pago com vale-presente volta para o mesmo
    // vale, sem opcao de dinheiro ou Pix; so o resto segue a forma escolhida.
    // Por venda de origem, ate o valor devolvido dela.
    const voltaAoVale = { total: 0, itens: [] };
    if (totals.netAmount < -0.005 && originSales.length) {
      const porVenda = new Map();
      for (const r of saleReturns) {
        porVenda.set(r.original_sale_id, (porVenda.get(r.original_sale_id) || 0) + toFiniteNum(r.quantity) * toFiniteNum(r.unit_price));
      }
      let falta = Math.abs(totals.netAmount);
      for (const [vendaId, valor] of [...porVenda].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
        const plano = await valePresente.planejarDevolucao(client, { saleIds: [vendaId], valor: Math.min(falta, valor), jaPlanejado: voltaAoVale.itens });
        voltaAoVale.itens.push(...plano.itens);
        voltaAoVale.total = parseFloat((voltaAoVale.total + plano.total).toFixed(2));
        falta = parseFloat((falta - plano.total).toFixed(2));
      }
      if (voltaAoVale.total > 0) {
        recusarDinheiroDoVale({ refund_splits: (req.body || {}).refund_splits, formaLegada, resto: falta, volta: voltaAoVale.total });
        _refundSplits = falta > 0.005 ? balanceSplits(_refundSplits, falta, formaLegada || 'dinheiro') : [];
      }
    }
    const soNoVale = usoDoVale.total > 0 || voltaAoVale.total > 0;

    // Pedido online so vira "primario" quando nao ha venda do Caixa na troca.
    const primarySale = originSales[0] || originDigital[0];
    // 17/11/2026 (p-165): cliente conferido e credito sem cliente recusado
    // ANTES do pre-cancelamento das NFC-e de origem.
    const effectiveCustomerId = await resolverClienteDaTroca(client, companyId, customer_id, primarySale);
    if (!effectiveCustomerId && temCreditoNaConta(_refundSplits)) {
      throw new TrocaV2Error(422, { ...CREDITO_EXIGE_CLIENTE_BODY });
    }

    const strategyMap = decideFiscalPerOrigin(originSales, returned_items, nfce_strategy);

    preCancelled = await preCancelNfces(originSales, strategyMap);

    const saleCompanyId = primarySale.company_id;
    const isCrossFilial = originSales.some((s) => s.is_cross_filial) || originDigital.some((o) => o.is_cross_filial);
    const digitalOrderNumbers = originDigital.map((o) => o.order_number);
    const trocaNotes = digitalOrderNumbers.length
      ? `Troca v2 — ${trocaSummary(saleIds, digitalOrderNumbers).replace(/^Troca PDV — /, '')}`
      : `Troca v2 — ${saleIds.length} venda(s) original(is)`;

    const { rows: colCheck } = await client.query(
      `SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE table_name = 'sales' AND column_name IN ('exchange_seller_id','exchange_employee_id')`
    );
    const hasExchangeCols = parseInt(colCheck[0]?.n || '0', 10) === 2;
    const trocaSellerId   = isCrossFilial ? primarySale.seller_id : (req.user?.id || null);
    const trocaEmployeeId = isCrossFilial ? primarySale.employee_id : (employee_id || null);
    const exchangeSellerId   = isCrossFilial ? (req.user?.id || null) : null;
    const exchangeEmployeeId = isCrossFilial ? (employee_id || null) : null;

    if (isCrossFilial && !hasExchangeCols) {
      await client.query('ROLLBACK');
      return res.status(503).json({ error: 'Troca cross-filial v2 indisponivel: migration 111 nao aplicada', code: 'MIGRATION_111_PENDING' });
    }

    const trocaPaymentMethod = (_paymentSplits[0]?.method || _refundSplits[0]?.method || (soNoVale ? valePresente.METODO : 'dinheiro'));

    let trocaSaleRow;
    if (hasExchangeCols) {
      const r = await client.query(
        `INSERT INTO sales
           (company_id, customer_id, seller_id, employee_id, seller_name,
            exchange_seller_id, exchange_employee_id,
            total_amount, discount_amount, payment_method, notes,
            status, type, exchange_of_sale_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed','troca',$12) RETURNING *`,
        [
          saleCompanyId, effectiveCustomerId,
          trocaSellerId, trocaEmployeeId, seller_name || null,
          exchangeSellerId, exchangeEmployeeId,
          totals.saleTotal,
          totals.discountAmount,
          trocaPaymentMethod,
          trocaNotes,
          saleIds[0] || null,
        ]
      );
      trocaSaleRow = r.rows[0];
    } else {
      const r = await client.query(
        `INSERT INTO sales
           (company_id, customer_id, seller_id, employee_id, seller_name,
            total_amount, discount_amount, payment_method, notes,
            status, type, exchange_of_sale_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'completed','troca',$10) RETURNING *`,
        [
          saleCompanyId, effectiveCustomerId,
          trocaSellerId, trocaEmployeeId, seller_name || null,
          totals.saleTotal,
          totals.discountAmount,
          trocaPaymentMethod,
          trocaNotes,
          saleIds[0] || null,
        ]
      );
      trocaSaleRow = r.rows[0];
    }

    // p-92: mesma marcacao do Caixa (preco_lista/em_promocao), so gravada;
    // nenhum valor da troca muda. Base sem as colunas: null, INSERT de sempre.
    const marcacoes = (new_items || []).length
      ? await vendaNaPromocao.marcarItens((sql, params) => client.query(sql, params), new_items, { companyId })
      : null;
    const kitsNaHora = new Set();
    // A marca de cada kit na hora (componentes ja lidos): a trava de vencido
    // confere os componentes.
    const marcasNaHora = new Map();
    const kitsDaTroca = [];
    for (const [idx, item] of new_items.entries()) {
      const marca = marcacoes ? marcacoes[idx] : null;
      const { qty, unitPrice, itemDiscount, lineTotal } = newItemLine(item);
      let costPrice = 0;
      let productName = item.product_name_snapshot || '';
      if (item.product_id) {
        // 17/12/2026 (515): unit_cost = COALESCE(v.cost_override, p.cost_price).
        const { rows: pr } = await client.query(
          `SELECT p.name, p.cost_price, p.kit_modo,
                  (SELECT pv.cost_override FROM product_variants pv
                    WHERE pv.id = $3::uuid AND pv.product_id = p.id) AS variante_cost_override
             FROM products p
            WHERE p.id = $1 AND ${productVisibilityWhere('$2', 'p.')}`,
          [item.product_id, companyId, item.variant_id || null]
        );
        if (pr.length) {
          productName = productName || pr[0].name;
          costPrice = apresentacoes.custoDaLinha(pr[0].cost_price, pr[0].variante_cost_override);
          // 18/12/2026 (Perfumaria fase 2): kit levado na troca. Na hora:
          // confere o "da para montar", custo do kit e baixa dos componentes.
          if (!item.variant_id && kits.ehKit(pr[0])) {
            const lk = await kits.prepararLinha(client, { kitId: item.product_id });
            const marca = kits.marcaDoKit(item.product_id, pr[0].name, pr[0].kit_modo, lk);
            if (marca) {
              if (marca.modo === 'na_hora') {
                const recusa = kits.recusaDoKitNaHora(item.product_id, pr[0].name, lk);
                if (recusa) throw new TrocaV2Error(409, recusa);
                if (lk.daParaMontar < qty) {
                  throw Object.assign(new Error(`INSUFFICIENT_STOCK:${item.product_id}`),
                    { code: 'INSUFFICIENT_STOCK', product_id: item.product_id, variant_id: null });
                }
                costPrice = lk.custo;
                kitsNaHora.add(String(item.product_id));
                marcasNaHora.set(String(item.product_id), marca);
              }
              kitsDaTroca.push({ _kit: marca, quantity: qty, total_price: lineTotal });
            }
          }
        }
      }
      await client.query(
        marca
          ? `INSERT INTO sale_items
           (sale_id, product_id, variant_id, quantity, unit_price, unit_cost, discount, total_price, product_name_snapshot, preco_lista, em_promocao)
         VALUES ($1,$2,$3,$4,$5,$6,$9,$7,$8,$10,$11)`
          : `INSERT INTO sale_items
           (sale_id, product_id, variant_id, quantity, unit_price, unit_cost, discount, total_price, product_name_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$9,$7,$8)`,
        [trocaSaleRow.id, item.product_id || null, item.variant_id || null, qty, unitPrice, costPrice, lineTotal, productName, itemDiscount,
         ...(marca ? [marca.preco_lista, marca.em_promocao] : [])]
      );
    }

    if (kitsDaTroca.length) {
      await kits.registrarKitsDaVenda(client, { itens: kitsDaTroca, saleId: trocaSaleRow.id, referenceType: 'troca' });
    }

    for (const ret of saleReturns) {
      await client.query(
        `INSERT INTO troca_returned_items
           (troca_sale_id, original_sale_id, original_sale_item_id,
            product_id, variant_id, quantity, unit_price, product_name_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [trocaSaleRow.id, ret.original_sale_id, ret.original_sale_item_id, ret.product_id || null, ret.variant_id || null, toFiniteNum(ret.quantity), toFiniteNum(ret.unit_price), ret.product_name_snapshot || null]
      );
    }
    // 27/10/2026: item de pedido da loja online (migration 415) — sem
    // original_sale_id; a guarda anti-dupla-devolucao le
    // original_digital_order_item_id.
    for (const ret of digitalReturns) {
      await client.query(
        `INSERT INTO troca_returned_items
           (troca_sale_id, original_sale_id, original_sale_item_id,
            original_digital_order_id, original_digital_order_item_id,
            product_id, variant_id, quantity, unit_price, product_name_snapshot)
         VALUES ($1,NULL,NULL,$2,$3,$4,$5,$6,$7,$8)`,
        [trocaSaleRow.id, ret.original_digital_order_id, String(ret.original_digital_order_item_id), ret.product_id || null, ret.variant_id || null, toFiniteNum(ret.quantity), toFiniteNum(ret.unit_price), ret.product_name_snapshot || null]
      );
    }

    // 516: item novo vencido no modo 'trava' (a loja que nao escolheu
    // 'trava' nao vai ao banco). O lancado na troca nao e venda offline.
    if (Array.isArray(new_items) && new_items.length) {
      const vencido = await lotes.checarVencidoNaVenda(client, {
        companyId,
        itens: new_items.map((it) => {
          const kit = !it.variant_id && it.product_id ? marcasNaHora.get(String(it.product_id)) : null;
          return { product_id: it.product_id, variant_id: it.variant_id || null, quantidade: parseFloat(it.quantity), ...(kit ? { kit } : {}) };
        }),
        pdvSettings: caixaCheck.pdvSettings,
      });
      if (vencido) throw new TrocaV2Error(409, vencido);
    }

    // ── B) Lock de estoque atomico (dentro da transacao) ──
    await adjustStock(client, returned_items, new_items, companyId, trocaSaleRow.id, kitsNaHora);

    await insertSalePayments(client, trocaSaleRow.id, companyId, sessaoId, totals, _paymentSplits, _refundSplits, soNoVale);
    const valesUsados = usoDoVale.total > 0
      ? await valePresente.gravarUso(client, { companyId, userId: req.user?.id || null, saleId: trocaSaleRow.id, uso: usoDoVale })
      : [];
    const valesDevolvidos = voltaAoVale.total > 0
      ? await valePresente.gravarDevolucao(client, { plano: voltaAoVale, saleId: trocaSaleRow.id, userId: req.user?.id || null })
      : [];
    const payoutsInserted = await insertTrocaPayouts(client, trocaSaleRow.id, companyId, sessaoId, effectiveCustomerId, _refundSplits, req.user?.id);
    await insertAggregateTransactions(client, trocaSaleRow.id, saleCompanyId, totals, saleIds, req.user?.id, digitalOrderNumbers);

    for (const c of preCancelled) {
      await client.query(
        `UPDATE nfce_emissions SET status = 'cancelada', cancelled_at = NOW(), cancel_reason = $1 WHERE id = $2`,
        ['Troca v2 — cancel_reissue sale_troca=' + trocaSaleRow.id, c.origNfce.id]
      );
    }

    // ── C) Desacoplar SEFAZ do COMMIT:
    //    Para cada origem com devolucao_55, INSERT nfce_emissions pendente DENTRO da tx,
    //    chamada real SEFAZ vai ocorrer pos-COMMIT.
    const pendingEmissions = [];

    for (const s of originSales) {
      const strat = strategyMap.get(s.id);
      if (strat !== 'devolucao_55') continue;
      const itemsForThis = returned_items.filter((r) => r.original_sale_id === s.id);
      const valueForThis = itemsForThis.reduce((acc, r) => acc + toFiniteNum(r.quantity) * toFiniteNum(r.unit_price), 0);

      // INSERT pendente — referencia suficiente para o worker de retry tambem.
      // SOB SAVEPOINT (bestEffort): um drift de schema na nfce_emissions (ex: o
      // bug do Davi 01/06 — coluna `notes` inexistente / `numero` NOT NULL /
      // `tipo` varchar(10), corrigido na migration 142) NAO pode abortar a
      // transacao inteira da troca. Sem isso, a tx ficava poisoned e o COMMIT
      // virava ROLLBACK silencioso (troca toda perdida).
      const emRows = await bestEffort(client, 'emission_pendente', async () => {
        const r = await client.query(
          `INSERT INTO nfce_emissions
             (company_id, sale_id, tipo, status, notes)
           VALUES ($1, $2, 'nfe_devolucao', 'pendente', $3)
           RETURNING id`,
          [s.company_id, trocaSaleRow.id, `devolucao_55 origem=${s.id}`]
        );
        return r.rows;
      });
      const emissionId = (emRows && emRows[0]?.id) || null;

      pendingEmissions.push({
        emission_id: emissionId,
        origin_sale_id: s.id,
        strategy: 'devolucao_55',
        saleCompanyId: s.company_id,
        trocaSaleId: trocaSaleRow.id,
        returnedItems: itemsForThis,
        returnedValue: valueForThis,
      });
    }

    // cancel_reissue ja tratado acima (cancelamento pre-commit) — registrar no resultado
    for (const c of preCancelled) {
      pendingEmissions.push({
        emission_id: null,
        origin_sale_id: c.originalSaleId,
        strategy: 'cancel_reissue',
        original_chave_cancelada: c.origNfce.chave_acesso,
        saleCompanyId: null,
      });
    }

    // ── Gravar troca_sale_id na idempotencia antes do COMMIT (sob SAVEPOINT) ──
    if (idempotency_key) {
      await bestEffort(client, 'idem_update', async () => {
        await client.query(
          'UPDATE troca_idempotency SET troca_sale_id=$1 WHERE idempotency_key=$2',
          [trocaSaleRow.id, idempotency_key]
        );
        return true;
      });
    }

    await client.query('COMMIT');

    // Libera a conexão IMEDIATAMENTE após o COMMIT. Todo o trabalho pós-commit
    // abaixo (chamadas SEFAZ via trocaDevolucao55 + db.query de atualização e
    // leitura) usa o POOL (db.query), NÃO este client da transação. Antes o
    // release só ocorria no finally, no fim de tudo — então a conexão ficava
    // PRESA durante a chamada à SEFAZ (rede, potencialmente lenta), esgotando o
    // pool (max) e travando o app inteiro (incidente 23/06). A flag clientReleased
    // evita double-release no finally e o ROLLBACK em conexão já devolvida.
    client.release();
    clientReleased = true;

    // ── C cont.) Chamar SEFAZ pos-COMMIT para devolucao_55 ──
    const fiscalResults = [];

    for (const emission of pendingEmissions) {
      if (emission.strategy === 'cancel_reissue') {
        fiscalResults.push({
          origin_sale_id: emission.origin_sale_id,
          strategy: 'cancel_reissue',
          status: 'autorizada',
          chave_acesso: emission.original_chave_cancelada || null,
          error: null,
        });
        continue;
      }

      if (emission.strategy === 'devolucao_55') {
        try {
          const result = await trocaDevolucao55.handle(null, {
            saleCompanyId: emission.saleCompanyId,
            originalSaleId: emission.origin_sale_id,
            trocaSaleId: emission.trocaSaleId,
            returnedItems: emission.returnedItems,
            returnedValue: emission.returnedValue,
            customerAddress: customer_address,
            notes: req.body.notes,
            userId: req.user?.id,
          });
          // 01/06/2026: reflete o status REAL retornado (autorizada/rejeitada/
          // processando) — antes gravava 'autorizada' fixo mesmo quando a SEFAZ
          // rejeitava, e usava result.chave_acesso (inexistente; o campo e
          // devolucao_chave). Agora grava status + last_error tambem na row
          // pendente, consistente com a row 'nfe' do trocaDevolucao55.
          const devStatus = result.status || 'processando';
          const devChave = result.devolucao_chave || result.chave_acesso || null;
          if (emission.emission_id) {
            // 12/08/2026: NON-FATAL. O resultado fiscal REAL ja esta
            // persistido pela trocaDevolucao55 (row tipo='nfe'); um erro de
            // banco AQUI (ex.: updated_at inexistente antes da migration
            // 278 — 42703) nao pode reclassificar a devolucao como 'falha'
            // pro lojista. Era exatamente o que acontecia: toda devolucao
            // voltava "column updated_at does not exist" na UI.
            try {
              await db.query(
                `UPDATE nfce_emissions SET status=$1, chave_acesso=COALESCE($2, chave_acesso),
                    last_error=$3, error_message=$3, updated_at=NOW() WHERE id=$4`,
                [devStatus, devChave, result.error_message || null, emission.emission_id]
              );
            } catch (updErr) {
              console.warn('[trocaV2] update da emissao pendente falhou (non-fatal, resultado fiscal preservado):', updErr.message);
            }
          }
          fiscalResults.push({
            origin_sale_id: emission.origin_sale_id,
            strategy: 'devolucao_55',
            status: devStatus,
            chave_acesso: devChave,
            error: result.error_message || null,
          });
        } catch (err) {
          const situacao = situacaoDoErro(err);
          if (emission.emission_id) {
            await db.query(
              `UPDATE nfce_emissions SET status='${situacao}', last_error=$1, error_message=$1, retry_count=retry_count+1, next_retry_at=NOW()+INTERVAL '5 minutes' WHERE id=$2`,
              [err.message, emission.emission_id]
            ).catch((updErr) => {
              console.warn('[trocaV2] update de falha nao persistiu (non-fatal):', updErr.message);
            });
          }
          fiscalResults.push({
            origin_sale_id: emission.origin_sale_id,
            strategy: 'devolucao_55',
            status: situacao,
            chave_acesso: null,
            error: err.message,
            produtos: err.body?.produtos,
            nfce_id: emission.emission_id || null,
          });
        }
        continue;
      }
    }

    // Origens sem emissao fiscal
    for (const s of originSales) {
      const strat = strategyMap.get(s.id);
      if (strat === 'none') {
        fiscalResults.push({
          origin_sale_id: s.id,
          strategy: 'none',
          status: 'none',
          chave_acesso: null,
          error: null,
        });
      }
    }
    // 27/10/2026: pedido da loja online nao tem NFC-e — sempre 'none'.
    for (const o of originDigital) {
      fiscalResults.push({
        origin_sale_id: null,
        origin_digital_order_id: o.id,
        origin_order_number: o.order_number,
        strategy: 'none',
        status: 'none',
        chave_acesso: null,
        error: null,
      });
    }

    const { rows: respNewItems } = await db.query(
      `SELECT si.*, COALESCE(p.name, si.product_name_snapshot) AS product_name
         FROM sale_items si LEFT JOIN products p ON p.id=si.product_id
        WHERE si.sale_id=$1`, [trocaSaleRow.id]
    );
    const { rows: respRetItems } = await db.query(
      `SELECT tri.*, COALESCE(p.name, tri.product_name_snapshot) AS product_name
         FROM troca_returned_items tri LEFT JOIN products p ON p.id=tri.product_id
        WHERE tri.troca_sale_id=$1`, [trocaSaleRow.id]
    );

    const respCustomerPhone = await fetchCustomerPhone(trocaSaleRow.customer_id);

    // ── E) Shape de retorno canonico ──
    return res.status(201).json({
      version: 'v2',
      sale: { ...trocaSaleRow, items: respNewItems, customer_phone: respCustomerPhone },
      returned_items: respRetItems, new_items: respNewItems,
      net_amount: totals.netAmount,
      returned_value: totals.returnedValue,
      new_value: totals.newValue,
      // 29/10/2026: subtotal dos itens novos (ja com o desconto do item) e o
      // desconto manual da troca. new_value = subtotal - desconto.
      new_subtotal: totals.newSubtotal,
      discount_amount: totals.discountAmount,
      cross_filial: isCrossFilial,
      origin_company_id: saleCompanyId,
      origin_company_ids: Array.from(new Set([...originSales, ...originDigital].map((s) => s.company_id))),
      physical_company_id: companyId,
      payouts: payoutsInserted,
      // 532: so aparece quando a troca envolveu um vale-presente.
      ...(soNoVale || valeNaoUsado
        ? { vale_presente: { usados: valesUsados, devolvidos: valesDevolvidos, nao_usado: valeNaoUsado } } : {}),
      fiscal: {
        strategy: nfce_strategy,
        per_origin: fiscalResults,
        // Cada item: { origin_sale_id, strategy, status ('autorizada'|'pendente'|'falha'|'none'), chave_acesso, error }
      },
      original_sale_ids: saleIds,
      original_digital_order_ids: originDigital.map((o) => o.id),
      receipt_url: `/companies/${companyId}/print/receipt/${trocaSaleRow.id}`,
    });
  } catch (err) {
    if (!clientReleased) { try { await client.query('ROLLBACK'); } catch (_) {} }
    if (preCancelled.length) await undoCancellations(preCancelled);
    if (err.isTrocaV2Error) return res.status(err.status).json(err.body);
    // Recusas do vale-presente (saldo, loja, vencido, codigo).
    if (err.statusCode && err.code) return res.status(err.statusCode).json({ error: err.message, code: err.code, ...(err.extra || {}) });
    // ── B) Estoque insuficiente — codigo padrao para pdv.js capturar ──
    if (err.code === 'INSUFFICIENT_STOCK' || (err.message && err.message.startsWith('INSUFFICIENT_STOCK'))) {
      return res.status(409).json({
        error: 'Estoque insuficiente para concluir a troca.',
        code: 'INSUFFICIENT_STOCK',
        product_id: err.product_id || null,
        variant_id: err.variant_id || null,
      });
    }
    console.error('[trocaV2] internal error:', err);
    return res.status(500).json({ error: 'Erro interno na troca v2' });
  } finally {
    if (!clientReleased) client.release();
  }
}

module.exports = {
  handle,
  reemitirEmissao,
  TrocaV2Error,
  _internal: { resolverClienteDaTroca, temCreditoNaConta, CREDITO_EXIGE_CLIENTE_BODY, adjustStock, computeAndValidateTotals, newItemLine, balanceSplits, decideFiscalPerOrigin, normalizeMethodForSalePayments, bestEffort, toFiniteNum, lookupOriginDigitalOrders, validateDigitalReturnedItems, trocaSummary, validateReturnedItems, pagoDasVendas, pagoDosPedidos },
};
