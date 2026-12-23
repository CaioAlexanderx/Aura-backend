// ============================================================
// AURA. — Listagem e detalhes de vendas (Item 3 Eryca)
//
// GET    /companies/:id/sales              -> lista paginada + stats agregados
// GET    /companies/:id/sales/:sale_id     -> detalhes completos + items (+ troca breakdown + fiscal)
// PATCH  /companies/:id/sales/:sale_id     -> Editar venda: forma, vendedor(a), cliente (09/11/2026)
// GET    /companies/:id/sales/:sale_id/edit-context -> travas e formas atuais para a edicao
// POST   /companies/:id/sales/:sale_id/cancel  -> cancela venda inteira (troca-aware)
// POST   /companies/:id/sales/:sale_id/hide    -> tira a venda CANCELADA da lista (exclusao logica, migration 439)
//
// 11/05/2026 — cancel deleta sale_payments (auditoria caixa).
// 29/05/2026 — Listagem expõe s.type (sale/troca).
//
// 02/06/2026 — Troca em Vendas:
//   - GET /:sale_id devolve bloco `troca` quando type='troca':
//     returned_items, returned_value, new_value, net_amount, payments,
//     exchange_of_sale_id. (Antes só mostrava os itens novos como faturados.)
//   - Lista expõe net_amount/returned_value; receita agregada conta troca
//     pelo LÍQUIDO (novos - devolvidos), nao pelo valor cheio.
//   - POST /:sale_id/cancel agora reverte troca POR COMPLETO: re-baixa os
//     itens devolvidos, apaga as transações pdv-troca-v2-*, reverte payouts
//     (estorno/crédito) e limpa as NF-e de devolução nao autorizadas (avisa
//     as autorizadas pra cancelamento manual na SEFAZ). Antes o cancel só
//     repunha os itens novos + apagava sale_payments (deixava resíduo).
//
// 02/06/2026 (b) — GET /:sale_id devolve bloco `fiscal`: emissoes
//   nfce_emissions da venda (tipo nfce / nfe / nfe_devolucao) com status,
//   numero, chave, pdf/qr/url_consulta e error_message. Alimenta a seção
//   de Nota Fiscal no detalhe (botao Emitir NFC-e / Reprocessar NF-e).
//   Filtra SO por sale_id (uuid unico) — nao por company_id — senao troca
//   cross-filial (emissao gravada na empresa de ORIGEM, venda na empresa
//   FISICA) apareceria sem nota no detalhe.
//
// 11/06/2026 — cancel de venda no CREDIARIO reverte o crediario (relato #3):
//   o cancel generico so apagava pdv-sale-<id> + sale_payments e tratava troca;
//   uma venda fiada tem debit no ledger + 'A Receber' (pdv-credit-receivable-<id>)
//   + credit_installments que ficavam de pe. Agora, quando a venda tem debit de
//   crediario, chamamos creditLedger.cancelCreditSale (apaga debit + A Receber +
//   splits + cancela parcelas + recalcula credit_used).
//
// 19/06/2026 — REVERT do #221: a pagina Vendas volta a ser POR EMPRESA.
//   Cada CNPJ ve apenas suas proprias vendas aqui. A visibilidade cross-CNPJ
//   fica SOMENTE no sistema de trocas (pdv.js sales-for-troca /
//   sales-by-product-barcode), que ja era group-aware.
//
// 29/08/2026 — sale_number (migration 310): a lista e o detalhe expoem o
//   numero sequencial da venda por empresa, do lado do id. O UUID continua
//   sendo a chave (nenhum campo foi renomeado ou removido); o sale_number e
//   o que a operadora le em voz alta. Vem NULL enquanto a migration nao
//   rodou — a probe de coluna evita 42703 nesse intervalo.
//
// 24/06/2026 — stats NaN-safe: um único numeric 'NaN' (ex.: unit_price de um
//   returned_item vindo de payload invalido) envenenava o SUM e a receita por
//   empresa virava NaN -> JSON null -> crash/zero na tela de Vendas. Agora o
//   SQL usa NULLIF(x,'NaN'::numeric) (uma linha ruim contribui 0, nao zera o
//   total) e o JS aplica `|| 0` em revenue/avg_ticket/net_amount. Raiz (nao
//   persistir NaN) tratada no trocaV2.js.
//
// 23/09/2026 — Matcon M1: lista e detalhe expoem `has_pending_delivery`
//   (selo "saldo a entregar" do SaleDetailModal), calculado com EXISTS
//   DENTRO do SELECT que ja existia — nenhuma ida a mais ao banco (backend
//   nos EUA, banco em SP: ~190 ms cada). O cancel chama
//   matconSaleHooks.afterSaleCancel: entregas da venda saem da esteira e o
//   orcamento volta a poder virar pedido.
//
// 17/11/2026 (b-troca-prazo-nfce) — a nota da venda no cancelamento:
//   - GET /:sale_id: cada nota autorizada (NFC-e ou NF-e de venda) traz
//     `cancelamento` { uf, prazo_minutos, ate, dentro } — o MESMO prazo por UF
//     do POST /nfce/:id/cancel (services/nfcePrazoCancelamento.js).
//   - POST /:sale_id/cancel com `cancelar_nota: true`: depois do COMMIT da
//     venda, cancela a nota na SEFAZ pelo mesmo servico da rota da nota
//     (services/nfceCancelamento.js), so DENTRO do prazo. Fora do prazo nao
//     tenta. Sem o campo, nada fiscal acontece (como antes). A resposta traz
//     `nota` { situacao, mensagem, ... } quando a venda tem nota autorizada:
//     'cancelada' | 'nao_cancelada' | 'mantida' | 'fora_do_prazo'. Nada e
//     emitido sozinho: a NF-e de devolucao continua pelo Caixa (Trocar).
//
// 09/12/2026 (lucro por venda) — opt-in, sem ele a resposta nao muda (o app
//   da Aura no ChatGPT le listarVendas e nao passa lucro):
//   - GET / ?lucro=1: pode_ver_custo; com permissao, sales[i].lucro e
//     stats.lucro (filtro inteiro). ?itens=1 traz sales[i].itens. ?todas=1
//     sobe o teto do limit de 200 para 5000 (planilha).
//   - GET /:sale_id?lucro=1: pode_ver_custo; com permissao, sale.lucro e
//     items[i].lucro (null em troca, cancelada e devolucao).
//   Quem nao ve custo (lerConsulta: ocultarCusto) recebe pode_ver_custo:false
//   e nenhum campo de lucro. Regras e consultas em services/lucroDasVendas.js.
// ============================================================

const router = require('express').Router({ mergeParams: true });
const pool = require('../config/database');
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const creditLedger = require('../services/creditLedger');
const valePresente = require('../services/valePresente');
const { cancelDevolucao, activeReturnsOf } = require('../services/credit/refund');
const { recusaPorDevolucaoAtiva } = require('../utils/recusaPorDevolucaoAtiva');
const { hasSaleNumberColumn, saleNumberSelect } = require('../utils/saleNumber');
const { hasSaleHiddenColumn, visibleInListCond } = require('../utils/saleHidden');
const matconSaleHooks = require('../services/matconSaleHooks');
const comandaSaleHooks = require('../services/comandaSaleHooks');
const condicionalVenda = require('../services/condicionalVenda');
const kits = require('../services/kits');
const editarVenda = require('../services/editarVenda');
const { prazoDeCancelamento } = require('../services/nfcePrazoCancelamento');
const nfceCancelamento = require('../services/nfceCancelamento');
const { descartarPendente } = require('../services/ncmDaNota');
const { TEXTOS_PRAZO_NFCE } = require('../services/textosPrazoNfce');
// 25/11/2026 (RA-10): Pix pelo Recebe na Aura da venda cancelada.
const recebeVendaPix = require('../services/recebeVendaPix');
// 17/11/2026 (B5a): a venda que concluiu um pedido do balcao nao se cancela.
const { recusaDoCancelamento } = require('../services/pedidoSaleHooks');
// 09/12/2026: lucro por venda (opt-in por ?lucro=1).
const lucroDasVendas = require('../services/lucroDasVendas');
const { lerConsulta } = require('../middleware/estoqueSoConsulta');

// Quem pode ver custo nesta loja. Falha ao ler a permissao: nao ve (a lista
// segue; so o lucro fica de fora).
async function podeVerCustoNaLoja(req) {
  try {
    const consulta = await lerConsulta(req);
    return !consulta.ocultarCusto;
  } catch (err) {
    console.error('[sales] permissao de custo:', err.message);
    return false;
  }
}

// Prazo de cancelamento de uma nota autorizada da venda (null nos outros casos).
function cancelamentoDaNota(r, now) {
  if (!r || r.status !== 'autorizada' || (r.tipo !== 'nfce' && r.tipo !== 'nfe')) return null;
  const p = prazoDeCancelamento(r, { uf: r.config_uf, now: now });
  return { uf: p.uf, prazo_minutos: p.minutos, ate: p.ate, dentro: p.dentro };
}

// Lancamento financeiro da venda, pra UI abrir "Editar lancamento".
//
// 28/08/2026 (relato Eryca #1): so olhava 'pdv-sale-<id>'. A venda 100% fiada
// NAO tem essa linha — pdv.js so insere a receita quando entrou dinheiro
// (cashAmount > 0); o lancamento dela e o 'A Receber' do crediario,
// 'pdv-credit-receivable-<id>' (ou '...-rest-<ts>' quando houve pagamento
// parcial). Sem o fallback, transaction_id vinha null justamente nas vendas
// no crediario e o botao sumia.
//
// Range (>= / < ...||'z') em vez de LIKE de proposito: o LIKE com padrao
// montado em runtime nao usa o indice de idempotency_key e o subselect virava
// bitmap scan (medido em prod: 98ms/30 linhas contra 2.7ms com o range).
// Os sufixos possiveis comecam em '-', sempre < 'z'.
const TX_ID_SUBQUERY =
  '       COALESCE( ' +
  "         (SELECT t.id FROM transactions t WHERE t.idempotency_key = 'pdv-sale-' || s.id AND t.company_id = s.company_id LIMIT 1), " +
  '         (SELECT t.id FROM transactions t ' +
  '           WHERE t.company_id = s.company_id ' +
  "             AND t.idempotency_key >= 'pdv-credit-receivable-' || s.id " +
  "             AND t.idempotency_key <  'pdv-credit-receivable-' || s.id || 'z' " +
  '           ORDER BY t.idempotency_key LIMIT 1) ' +
  '       ) AS transaction_id ';

// Constroi clausula WHERE dinamica baseada nos filtros recebidos.
function buildWhere(companyId, filters) {
  const conds = ['s.company_id = $1'];
  const vals = [companyId];
  let i = 2;

  if (filters.date_from) {
    conds.push('s.created_at >= $' + (i++) + '::timestamptz');
    vals.push(filters.date_from);
  }
  if (filters.date_to) {
    conds.push('s.created_at <= $' + (i++) + '::timestamptz');
    vals.push(filters.date_to);
  }
  if (filters.status === 'active') {
    conds.push("COALESCE(s.status, 'completed') != 'cancelled'");
  } else if (filters.status === 'cancelled') {
    conds.push("s.status = 'cancelled'");
  }

  if (filters.seller_id) {
    conds.push('(s.seller_id = $' + i + ' OR s.employee_id = $' + i + ')');
    vals.push(filters.seller_id);
    i++;
  }
  if (filters.customer_id) {
    conds.push('s.customer_id = $' + (i++));
    vals.push(filters.customer_id);
  }
  if (filters.q) {
    conds.push('(c.name ILIKE $' + i + ' OR COALESCE(s.seller_name, e.name) ILIKE $' + i + ')');
    vals.push('%' + filters.q + '%');
    i++;
  }

  if (filters.product_barcode) {
    conds.push(
      'EXISTS (' +
      '  SELECT 1 FROM sale_items si ' +
      '  LEFT JOIN products p ON p.id = si.product_id ' +
      '  LEFT JOIN product_variants pv ON pv.id = si.variant_id ' +
      '  WHERE si.sale_id = s.id ' +
      '    AND (p.barcode = $' + i + ' OR pv.barcode = $' + i + ')' +
      ')'
    );
    vals.push(filters.product_barcode);
    i++;
  }

  return { conds: conds.join(' AND '), vals: vals };
}

// GET /companies/:id/sales
// 07/12/2026: o corpo virou listarVendas (abaixo) para o app da Aura no
// ChatGPT ler a MESMA lista (services/mcp/ferramentas.js). Resposta igual.
// 09/12/2026: com ?lucro=1 a rota decide se a pessoa ve custo e passa a
// resposta para listarVendas; sem ele, nenhuma leitura de permissao a mais.
router.get('/', asyncHandler(async (req, res) => {
  const opts = {};
  if (lucroDasVendas.ligado(req.query.lucro)) opts.podeVerCusto = await podeVerCustoNaLoja(req);
  res.json(await listarVendas(req.params.id, req.query, opts));
}));

// opts.podeVerCusto: so vale com query.lucro=1 (a rota decide; ausente = nao ve).
async function listarVendas(companyId, query, opts) {
  const {
    date_from, date_to, status, seller_id, customer_id,
    q, product_barcode, limit, offset,
  } = query || {};
  const comLucro = lucroDasVendas.ligado(query && query.lucro);
  const veCusto = comLucro && !!(opts && opts.podeVerCusto === true);

  const filters = { date_from, date_to, status, seller_id, customer_id, q, product_barcode };
  const { conds, vals } = buildWhere(companyId, filters);

  // 09/12/2026: ?todas=1 (planilha) sobe o teto de 200 para 5000.
  const teto = lucroDasVendas.ligado(query && query.todas) ? 5000 : 200;
  const limitNum = Math.min(parseInt(limit) || 50, teto);
  const offsetNum = parseInt(offset) || 0;

  // Matcon M1: has_pending_delivery vem dentro do listQuery. As sondagens
  // rodam juntas e ficam em cache: nenhuma ida extra em regime.
  // 10/11/2026 (migration 439): a venda cancelada que a pessoa excluiu
  // (hidden_at) sai da LISTA e da contagem da paginacao. Os stats abaixo
  // continuam com `conds` puro: excluir da lista nao muda nenhum total.
  const [withSaleNumber, comMatcon, comOculta] = await Promise.all([
    hasSaleNumberColumn(pool),
    matconSaleHooks.tabelasMatconExistem(pool),
    hasSaleHiddenColumn(pool),
  ]);
  const listConds = conds + visibleInListCond(comOculta);

  const countQuery =
    'SELECT COUNT(*)::int AS total FROM sales s ' +
    'LEFT JOIN customers c ON c.id = s.customer_id ' +
    'LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id ' +
    'WHERE ' + listConds;
  const { rows: countRows } = await pool.query(countQuery, vals);
  const total = countRows[0].total;

  // 02/06/2026: lista expoe net_amount/returned_value pra troca (lista mostra liquido).
  // net = total_amount (novos) - SUM(troca_returned_items) quando type='troca'.
  // 24/06/2026: NULLIF(...,'NaN') no subselect — um numeric 'NaN' nao polui o returned_value.

  const listQuery =
    'SELECT s.id, ' + saleNumberSelect(withSaleNumber) + ', ' +
    '       s.total_amount, s.discount_amount, s.payment_method, s.status, ' +
    "       COALESCE(s.type, 'sale') AS type, s.exchange_of_sale_id, " +
    "       to_jsonb(s)->>'vale_presente_vendido' AS vale_presente_vendido, " +
    '       s.cancelled_at, s.created_at, ' +
    '       ' + matconSaleHooks.pendingDeliverySelect(comMatcon) + ', ' +
    '       s.customer_id, c.name AS customer_name, ' +
    '       s.seller_id, COALESCE(s.seller_name, e.name) AS seller_name, s.employee_id, ' +
    '       (SELECT COUNT(*)::int FROM sale_items WHERE sale_id = s.id) AS items_count, ' +
    "       (SELECT COALESCE(SUM(NULLIF(tri.quantity,'NaN'::numeric) * NULLIF(tri.unit_price,'NaN'::numeric)), 0) FROM troca_returned_items tri WHERE tri.troca_sale_id = s.id) AS returned_value, " +
    TX_ID_SUBQUERY +
    'FROM sales s ' +
    'LEFT JOIN customers c ON c.id = s.customer_id ' +
    'LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id ' +
    'WHERE ' + listConds + ' ' +
    'ORDER BY s.created_at DESC ' +
    'LIMIT $' + (vals.length + 1) + ' OFFSET $' + (vals.length + 2);
  const { rows } = await pool.query(listQuery, [...vals, limitNum, offsetNum]);

  // Stats agregados: receita conta troca pelo LIQUIDO (novos - devolvidos),
  // venda normal pelo total_amount. (Antes somava total_amount cheio da troca.)
  // 24/06/2026: NULLIF(...,'NaN'::numeric) em cada termo — um único valor NaN
  // (ex.: unit_price corrompido) deixa de envenenar o SUM/AVG inteiro (uma
  // linha ruim contribui 0/NULL em vez de zerar a receita da empresa toda).
  const statsQuery =
    'SELECT ' +
    "  COUNT(*) FILTER (WHERE COALESCE(s.type, 'sale') <> 'vale_presente')::int AS total_sales, " +
    "  COUNT(*) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled' AND COALESCE(s.type, 'sale') <> 'vale_presente')::int AS active_sales, " +
    "  COUNT(*) FILTER (WHERE s.status = 'cancelled')::int AS cancelled_sales, " +
    "  COALESCE(SUM( " +
    "    CASE WHEN COALESCE(s.type,'sale') = 'troca' " +
    "         THEN COALESCE(NULLIF(s.total_amount,'NaN'::numeric),0) - (SELECT COALESCE(SUM(NULLIF(tri.quantity,'NaN'::numeric)*NULLIF(tri.unit_price,'NaN'::numeric)),0) FROM troca_returned_items tri WHERE tri.troca_sale_id = s.id) " +
    "         ELSE COALESCE(NULLIF(s.total_amount,'NaN'::numeric),0) END " +
    "  ) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled'), 0)::numeric AS revenue, " +
    "  COALESCE(AVG(NULLIF(s.total_amount,'NaN'::numeric)) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled' AND COALESCE(s.type,'sale')='sale'), 0)::numeric AS avg_ticket " +
    'FROM sales s ' +
    'LEFT JOIN customers c ON c.id = s.customer_id ' +
    'LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id ' +
    'WHERE ' + conds;
  const { rows: statsRows } = await pool.query(statsQuery, vals);
  const stats = statsRows[0];

  const resposta = {
    total: total,
    limit: limitNum,
    offset: offsetNum,
    sales: rows.map(function(r) {
      const type = r.type || 'sale';
      // 24/06/2026: `|| 0` defende contra um total_amount/returned_value NaN
      // (numeric 'NaN' serializa como string "NaN" -> parseFloat = NaN).
      const newValue = parseFloat(r.total_amount) || 0;
      const returnedValue = parseFloat(r.returned_value) || 0;
      const isTroca = type === 'troca';
      return {
        id: r.id,
        // 310: numero legivel da venda por empresa. null em base antiga.
        sale_number: r.sale_number == null ? null : parseInt(r.sale_number, 10),
        total_amount: newValue,
        discount_amount: parseFloat(r.discount_amount || 0) || 0,
        payment_method: r.payment_method,
        status: r.status || 'completed',
        type: type,
        // 532: vale-presente vendido junto; nao faz parte de total_amount.
        ...(parseFloat(r.vale_presente_vendido) > 0 ? { vale_presente_vendido: parseFloat(r.vale_presente_vendido) } : {}),
        exchange_of_sale_id: r.exchange_of_sale_id || null,
        // troca: liquido = novos - devolvidos; venda normal: net = total
        returned_value: isTroca ? returnedValue : 0,
        net_amount: isTroca ? parseFloat((newValue - returnedValue).toFixed(2)) : newValue,
        cancelled_at: r.cancelled_at,
        created_at: r.created_at,
        customer: r.customer_id ? { id: r.customer_id, name: r.customer_name } : null,
        seller: { id: r.seller_id || r.employee_id || null, name: r.seller_name || null },
        items_count: r.items_count,
        transaction_id: r.transaction_id,
        has_pending_delivery: r.has_pending_delivery === true,
      };
    }),
    stats: {
      total_sales: stats.total_sales,
      active_sales: stats.active_sales,
      cancelled_sales: stats.cancelled_sales,
      revenue: parseFloat(stats.revenue) || 0,
      avg_ticket: parseFloat(stats.avg_ticket) || 0,
    },
  };
  if (!comLucro) return resposta;

  // 09/12/2026: lucro por venda. Sem permissao, so o aviso.
  resposta.pode_ver_custo = veCusto;
  if (!veCusto) return resposta;
  const totais = await lucroDasVendas.anexarLucro(pool, {
    sales: resposta.sales,
    companyIds: [companyId],
    conds: conds,
    vals: vals,
    comItens: lucroDasVendas.ligado(query.itens),
  });
  resposta.stats.lucro = totais.total;
  return resposta;
}

// GET /companies/:id/sales/:sale_id
router.get('/:sale_id', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const saleId = req.params.sale_id;

  // Matcon M1: has_pending_delivery no MESMO SELECT (sondagem em cache).
  const comMatcon = await matconSaleHooks.tabelasMatconExistem(pool);
  const saleRes = await pool.query(
    'SELECT s.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, ' +
    '       COALESCE(s.seller_name, e.name) AS seller_name_eff, ' +
    '       ' + matconSaleHooks.pendingDeliverySelect(comMatcon) + ', ' +
    TX_ID_SUBQUERY +
    'FROM sales s ' +
    'LEFT JOIN customers c ON c.id = s.customer_id ' +
    'LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id ' +
    'WHERE s.id = $1 AND s.company_id = $2',
    [saleId, companyId]
  );
  if (!saleRes.rows.length) throw new AppError('Venda nao encontrada', 404);
  const sale = saleRes.rows[0];

  // 09/12/2026: ?lucro=1 — a consulta do lucro corre junto com as do detalhe.
  // O erro fica guardado (sem rejeicao solta) e sobe no fim.
  const comLucro = lucroDasVendas.ligado(req.query.lucro);
  const veCusto = comLucro ? await podeVerCustoNaLoja(req) : false;
  const lucroPromise = veCusto
    ? lucroDasVendas.lucroDoDetalhe(pool, { saleId: saleId, companyId: companyId })
      .then(function(v) { return { v: v }; }, function(e) { return { e: e }; })
    : null;

  const itemsRes = await pool.query(
    'SELECT si.id, si.product_id, si.variant_id, si.quantity, si.unit_price, ' +
    '       si.discount, si.total_price, si.product_name_snapshot, ' +
    '       p.name AS product_name, p.image_url ' +
    'FROM sale_items si ' +
    'LEFT JOIN products p ON p.id = si.product_id ' +
    'WHERE si.sale_id = $1 ' +
    'ORDER BY si.id',
    [saleId]
  );

  // 16/09/2026 (caso MHT / Karina Quadros): devolucao e troca nao apagam o
  // sale_item -- ancoram outra venda. Sem expor isso, a tela de Vendas
  // mostrava o Vans 42/43 como vendido depois de devolvido ("o 42
  // permanece"). Mesma conta do Editar lancamento (transactionSale.js).
  const returnedByItem = new Map();
  let activeReturns = [];
  try {
    const retQty = await pool.query(
      'SELECT tri.original_sale_item_id AS item_id, COALESCE(SUM(tri.quantity), 0) AS qty ' +
      'FROM troca_returned_items tri JOIN sales ts ON ts.id = tri.troca_sale_id ' +
      "WHERE tri.original_sale_id = $1 AND COALESCE(ts.status, 'completed') <> 'cancelled' " +
      'GROUP BY tri.original_sale_item_id',
      [saleId]
    );
    retQty.rows.forEach(function(r) { returnedByItem.set(r.item_id, parseFloat(r.qty) || 0); });
    activeReturns = (await activeReturnsOf(pool, { companyId: companyId, saleId: saleId })).map(function(r) {
      return { id: r.id, sale_number: r.sale_number || null, type: r.type };
    });
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
  }

  const items = itemsRes.rows.map(function(r) {
    const qty = parseFloat(r.quantity) || 0;
    const returnedQty = returnedByItem.get(r.id) || 0;
    return {
      id: r.id,
      product_id: r.product_id,
      variant_id: r.variant_id,
      quantity: qty,
      unit_price: parseFloat(r.unit_price) || 0,
      discount: parseFloat(r.discount || 0) || 0,
      total_price: parseFloat(r.total_price) || 0,
      product_name: r.product_name || r.product_name_snapshot || 'Item',
      image_url: r.image_url,
      returned_quantity: returnedQty,
      available_quantity: Math.max(0, parseFloat((qty - returnedQty).toFixed(3))),
    };
  });

  // Venda type='devolucao' nao tem sale_items: o que voltou vive em
  // troca_returned_items. Sem este bloco o detalhe abria com 0 itens.
  let devolucao = null;
  if ((sale.type || 'sale') === 'devolucao') {
    try {
      const devRes = await pool.query(
        'SELECT tri.product_id, tri.variant_id, tri.quantity, tri.unit_price, ' +
        '       COALESCE(p.name, tri.product_name_snapshot) AS product_name, ' +
        '       o.sale_number AS original_sale_number ' +
        'FROM troca_returned_items tri ' +
        'LEFT JOIN products p ON p.id = tri.product_id ' +
        'LEFT JOIN sales o ON o.id = tri.original_sale_id ' +
        'WHERE tri.troca_sale_id = $1 ORDER BY tri.id',
        [saleId]
      );
      devolucao = {
        original_sale_id: sale.exchange_of_sale_id || null,
        original_sale_number: devRes.rows[0] ? devRes.rows[0].original_sale_number : null,
        refund_value: Math.abs(parseFloat(sale.total_amount) || 0),
        items: devRes.rows.map(function(r) {
          return {
            product_id: r.product_id,
            variant_id: r.variant_id,
            quantity: parseFloat(r.quantity) || 0,
            unit_price: parseFloat(r.unit_price) || 0,
            product_name: r.product_name || 'Item',
          };
        }),
      };
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }
  }

  // 02/06/2026: bloco `troca` quando type='troca' — lado devolvido + liquido + pagamentos.
  let troca = null;
  if ((sale.type || 'sale') === 'troca') {
    const retRes = await pool.query(
      'SELECT tri.product_id, tri.variant_id, tri.quantity, tri.unit_price, ' +
      '       tri.product_name_snapshot, tri.original_sale_id, ' +
      '       p.name AS product_name, p.image_url ' +
      'FROM troca_returned_items tri ' +
      'LEFT JOIN products p ON p.id = tri.product_id ' +
      'WHERE tri.troca_sale_id = $1 ORDER BY tri.id',
      [saleId]
    );
    const payRes = await pool.query(
      'SELECT method, amount FROM sale_payments WHERE sale_id = $1 ORDER BY id',
      [saleId]
    );
    const returnedValue = retRes.rows.reduce(function(acc, r) {
      return acc + (parseFloat(r.quantity) || 0) * (parseFloat(r.unit_price) || 0);
    }, 0);
    const newValue = items.reduce(function(acc, r) { return acc + r.total_price; }, 0);
    troca = {
      exchange_of_sale_id: sale.exchange_of_sale_id || null,
      returned_value: parseFloat(returnedValue.toFixed(2)),
      new_value: parseFloat(newValue.toFixed(2)),
      net_amount: parseFloat((newValue - returnedValue).toFixed(2)),
      returned_items: retRes.rows.map(function(r) {
        return {
          product_id: r.product_id,
          variant_id: r.variant_id,
          quantity: parseFloat(r.quantity) || 0,
          unit_price: parseFloat(r.unit_price) || 0,
          product_name: r.product_name || r.product_name_snapshot || 'Item',
          image_url: r.image_url,
          original_sale_id: r.original_sale_id,
        };
      }),
      payments: payRes.rows.map(function(r) {
        return { method: r.method, amount: parseFloat(r.amount) || 0 };
      }),
    };
  }

  // 02/06/2026 (b): bloco `fiscal` — emissoes da venda (NFC-e 65 / NF-e 55 devolucao).
  // Filtra SO por sale_id (uuid unico). NAO por company_id: numa troca cross-filial
  // a emissao e gravada na empresa de ORIGEM, enquanto a venda da troca pertence a
  // empresa FISICA — com filtro de company_id o detalhe mostraria "sem nota".
  // Defensivo (schema pre-migration): nfce_emissions/colunas podem faltar em deploy antigo.
  let fiscal = [];
  try {
    const fRes = await pool.query(
      'SELECT ne.id, ne.tipo, ne.status, ne.numero, ne.serie, ne.chave_acesso, ne.pdf_url, ne.qr_code, ' +
      '       ne.url_consulta, ne.error_message, ne.created_at, ne.authorized_at, nc.uf AS config_uf ' +
      'FROM nfce_emissions ne LEFT JOIN nfce_config nc ON nc.company_id = ne.company_id ' +
      'WHERE ne.sale_id = $1 ORDER BY ne.created_at DESC',
      [saleId]
    );
    const agora = Date.now();
    fiscal = fRes.rows.map(function(r) {
      return {
        id: r.id,
        tipo: r.tipo,
        status: r.status,
        numero: r.numero,
        serie: r.serie,
        chave_acesso: r.chave_acesso,
        pdf_url: r.pdf_url,
        qr_code: r.qr_code,
        url_consulta: r.url_consulta,
        error_message: r.error_message,
        created_at: r.created_at,
        authorized_at: r.authorized_at,
        // 17/11/2026: prazo de cancelamento por UF (so nota autorizada).
        cancelamento: cancelamentoDaNota(r, agora),
      };
    });
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
  }

  // 09/11/2026 (Editar venda): formas da venda em pilulas (a dividida e a
  // entrada + crediario apareciam como uma forma so) e a ultima edicao
  // ("Editada em dd/mm por Fulano"). As duas consultas vao juntas.
  const [formasRes, lastEdit] = await Promise.all([
    pool.query(
      "SELECT (SELECT COALESCE(json_agg(json_build_object('method', sp.method, 'amount', sp.amount, 'sessao_id', sp.sessao_id, 'created_at', sp.created_at) ORDER BY sp.created_at, sp.id), '[]'::json) FROM sale_payments sp WHERE sp.sale_id = $1) AS pagamentos, " +
      "       (SELECT COALESCE(json_agg(json_build_object('id', d.id, 'account_id', d.account_id)), '[]'::json) FROM customer_credit_transactions d WHERE d.sale_id = $1 AND d.company_id = $2 AND d.type = 'debit' AND d.payment_method IS DISTINCT FROM 'credito_cliente') AS debitos, " +
      "       (SELECT COALESCE(SUM(d.amount), 0) FROM customer_credit_transactions d WHERE d.sale_id = $1 AND d.company_id = $2 AND d.type = 'debit' AND d.payment_method = 'credito_cliente') AS credito_cliente, " +
      "       (SELECT COALESCE(json_agg(json_build_object('amount', t.amount, 'status', t.status, 'key', t.idempotency_key)), '[]'::json) FROM transactions t WHERE t.company_id = $2 AND t.idempotency_key >= 'pdv-credit-receivable-' || $1::text AND t.idempotency_key < 'pdv-credit-receivable-' || $1::text || 'z') AS recebiveis, " +
      "       (SELECT COALESCE(json_agg(json_build_object('total', ci.total_installments, 'due_date', to_char(ci.due_date, 'YYYY-MM-DD'), 'status', ci.status, 'covered', ci.covered_amount) ORDER BY ci.installment_number), '[]'::json) FROM credit_installments ci WHERE ci.sale_id = $1 AND ci.company_id = $2 AND ci.status <> 'cancelled') AS parcelas",
      [saleId, companyId]
    ).catch(function(e) { if (e.code === '42P01' || e.code === '42703') return { rows: [] }; throw e; }),
    editarVenda.ultimaEdicao(pool, saleId),
  ]);
  // 532: vales vendidos e usados nesta venda (null quando nao ha).
  // Leitura extra: se falhar, o detalhe da venda abre sem o bloco do vale.
  const valeDaVenda = await valePresente.daVenda(pool, { companyId: companyId, saleId: saleId })
    .catch(function(e) { console.error('[sales] vale-presente do detalhe:', e.message); return null; });
  let payments = [];
  if (formasRes.rows && formasRes.rows[0]) {
    const f = formasRes.rows[0];
    payments = editarVenda.derivarPagamentos({
      total: sale.total_amount, pagamentos: f.pagamentos, debitos: f.debitos, recebiveis: f.recebiveis, parcelas: f.parcelas,
      creditoCliente: f.credito_cliente,
      valePresente: valeDaVenda ? valeDaVenda.usados.reduce(function(a, v) { return a + v.usado; }, 0) : 0,
    }).lista;
  }

  const corpo = {
    sale: {
      id: sale.id,
      sale_number: sale.sale_number == null ? null : parseInt(sale.sale_number, 10),
      total_amount: parseFloat(sale.total_amount) || 0,
      discount_amount: parseFloat(sale.discount_amount || 0) || 0,
      payment_method: sale.payment_method,
      status: sale.status || 'completed',
      type: sale.type || 'sale',
      exchange_of_sale_id: sale.exchange_of_sale_id || null,
      cancelled_at: sale.cancelled_at,
      created_at: sale.created_at,
      notes: sale.notes,
      cash_tendered: sale.cash_tendered ? parseFloat(sale.cash_tendered) : null,
      coupon_code: sale.coupon_code,
      transaction_id: sale.transaction_id,
      has_pending_delivery: sale.has_pending_delivery === true,
    },
    customer: sale.customer_id ? {
      id: sale.customer_id,
      name: sale.customer_name,
      phone: sale.customer_phone,
      email: sale.customer_email,
    } : (valeDaVenda && valeDaVenda.comprador) || null,
    seller: {
      // 09/11/2026: o vendedor(a) e o funcionario (employee_id, o que a
      // comissao le). seller_id e quem operou o Caixa (users.id).
      id: sale.employee_id || sale.seller_id,
      employee_id: sale.employee_id || null,
      name: sale.seller_name_eff,
    },
    payments: payments,
    last_edit: lastEdit,
    items: items,
    troca: troca,
    devolucao: devolucao,
    // Devolucoes/trocas ativas desta venda (cancelar a venda exige desfaze-las).
    returns: activeReturns,
    fiscal: fiscal,
    ...(valeDaVenda ? { vale_presente: valeDaVenda } : {}),
  };

  // 09/12/2026: lucro por venda (so com ?lucro=1).
  if (comLucro) {
    corpo.pode_ver_custo = veCusto;
    if (veCusto) {
      const res1 = await lucroPromise;
      if (res1.e) throw res1.e;
      const det = res1.v;
      corpo.sale.lucro = det.lucro;
      const anulada = !det.lucro || lucroDasVendas.FORA_DO_LUCRO.includes(det.lucro.situacao);
      corpo.items.forEach(function(it) {
        it.lucro = anulada ? null : (det.porItem.get(String(it.id)) || null);
      });
    }
  }

  res.json(corpo);
}));

// ── Editar venda (09/11/2026) ────────────────────────────────
// GET   /:sale_id/edit-context  -> o que a tela de edição precisa: formas
//                                  atuais (com o crediário), travas e o
//                                  porquê, NFC-e, caixa e permissões.
// PATCH /:sale_id               -> forma de pagamento, vendedor(a) e cliente.
//                                  dry_run: true devolve o plano sem gravar.
// Regra toda em services/editarVenda.js.
//
// Antes este PATCH só trocava o vendedor e gravava NULL quando o seller_id não
// vinha no corpo -- o Editar venda do Studio mandava items/discount_amount,
// o backend ignorava os itens, zerava o vendedor e respondia ok. Agora:
// campo ausente não mexe; campo desconhecido é 400 com a lista.
router.get('/:sale_id/edit-context', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const ctx = await editarVenda.carregarContexto(pool, { companyId, saleId: req.params.sale_id });
  if (!ctx) throw new AppError('Venda nao encontrada', 404);
  const perms = await editarVenda.permissoesDeEdicao(pool, { companyId, user: req.user, companyRole: req.companyRole });
  res.json(editarVenda.resumoParaEdicao(ctx, perms));
}));

router.patch('/:sale_id', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const saleId = req.params.sale_id;
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Corpo inválido.', code: 'INVALID_BODY' });
  }
  const desconhecidos = Object.keys(body).filter(function(k) { return editarVenda.CAMPOS_ACEITOS.indexOf(k) === -1; });
  if (desconhecidos.length) {
    return res.status(400).json({
      error: 'Campo não aceito na edição da venda: ' + desconhecidos.join(', ') +
        '. Aqui mudam só a forma de pagamento, o vendedor(a) e o cliente. Produtos e valores não mudam por aqui.',
      code: 'UNKNOWN_FIELD',
      fields: desconhecidos,
    });
  }
  if (!['seller_id', 'customer_id', 'payments'].some(function(k) { return Object.prototype.hasOwnProperty.call(body, k); })) {
    return res.status(400).json({ error: 'Nada para mudar: envie seller_id, customer_id ou payments.', code: 'NOTHING_TO_EDIT' });
  }
  if (!editarVenda.UUID_RE.test(String(saleId || ''))) throw new AppError('Venda nao encontrada', 404);
  const dryRun = body.dry_run === true || body.dry_run === 'true';

  const perms = await editarVenda.permissoesDeEdicao(pool, { companyId, user: req.user, companyRole: req.companyRole });
  // Toda edição fica registrada: sem a tabela (migration 431) não grava.
  if (!dryRun && !(await editarVenda.registroDisponivel())) {
    return res.status(503).json({ error: 'O registro de edições ainda não está disponível. Tente de novo em instantes.', code: 'EDIT_LOG_UNAVAILABLE' });
  }
  let userName = null;
  if (!dryRun && req.user && req.user.id) {
    try {
      const u = await pool.query('SELECT full_name FROM users WHERE id = $1', [req.user.id]);
      userName = (u.rows[0] && u.rows[0].full_name) || null;
    } catch (e) { userName = null; }
  }

  const client = await pool.connect();
  try {
    // dry_run numa transação READ ONLY: o próprio Postgres garante que nada grava.
    await client.query(dryRun ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN');
    const ctx = await editarVenda.carregarContexto(client, { companyId, saleId, lock: !dryRun });
    if (!ctx) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Venda não encontrada.', code: 'SALE_NOT_FOUND' });
    }
    const plan = await editarVenda.planejar(client, ctx, body, perms);
    if (dryRun) {
      await client.query('ROLLBACK');
      return res.json({ dry_run: true, plan: plan });
    }
    if (!plan.changes.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Nada mudou: os dados enviados são os que a venda já tem.', code: 'NO_CHANGES', plan: plan });
    }
    const result = await editarVenda.aplicar(client, ctx, plan, {
      userId: (req.user && req.user.id) || null,
      userName: userName,
      reason: body.reason || null,
    });
    await client.query('COMMIT');
    const vend = plan.after.seller;
    res.json({
      ok: true,
      sale_id: saleId,
      // Compatível com a resposta antiga (só vendedor).
      seller_id: vend ? vend.id : null,
      seller_name: vend ? vend.name : null,
      plan: plan,
      result: result,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexão perdida */ }
    if (err instanceof editarVenda.EdicaoError) return res.status(err.status).json(err.body);
    // createCreditSale / cancelCreditSale lançam com statusCode + code (bloqueio, teto de parcelas).
    if (err && err.statusCode && err.code && err.statusCode < 500) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    throw err;
  } finally {
    client.release();
  }
}));

// POST /companies/:id/sales/:sale_id/hide  (10/11/2026, migration 439)
//
// "Excluir" a venda CANCELADA da lista. Exclusao LOGICA: grava hidden_at e
// hidden_by e mais nada. Nenhum DELETE, nenhum status, estoque, lancamento,
// nota ou comissao muda — a venda ja foi desfeita pelo /cancel; aqui ela so
// deixa de aparecer na lista. Os stats do GET / nao filtram hidden_at, entao
// nenhum total muda.
//
// Mesmo escopo e permissao do /cancel: router montado em
// /companies/:id/sales atras de requireAuth + requireCompanyAccess, e o
// WHERE amarra a venda a empresa da rota (no consolidado o app chama com o
// company_id da propria venda, igual ao cancelar).
//
// Venda nao cancelada: 409 SALE_NOT_CANCELLED. Ja oculta: 200 idempotente.
// Coluna ainda nao existe (backend antes da migration): 503.
router.post('/:sale_id/hide', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const saleId = req.params.sale_id;

  if (!(await hasSaleHiddenColumn(pool))) {
    return res.status(503).json({
      error: 'Ainda não dá para excluir vendas da lista. Tente de novo em alguns minutos.',
      code: 'SALE_HIDE_UNAVAILABLE',
    });
  }

  const userId = req.user && req.user.id ? req.user.id : null;
  // UPDATE com a guarda no WHERE: so a cancelada, so desta empresa, so se
  // ainda nao saiu. Atomico — sem janela entre conferir e gravar.
  const upd = await pool.query(
    'UPDATE sales SET hidden_at = NOW(), hidden_by = $1 ' +
    "WHERE id = $2 AND company_id = $3 AND status = 'cancelled' AND hidden_at IS NULL " +
    'RETURNING id, hidden_at',
    [userId, saleId, companyId]
  );
  if (upd.rows.length) {
    return res.json({ ok: true, sale_id: saleId, hidden_at: upd.rows[0].hidden_at });
  }

  // Nada foi gravado: explica o porque.
  const cur = await pool.query(
    'SELECT id, status, hidden_at FROM sales WHERE id = $1 AND company_id = $2',
    [saleId, companyId]
  );
  if (!cur.rows.length) throw new AppError('Venda nao encontrada', 404);
  const sale = cur.rows[0];
  if (sale.status !== 'cancelled') {
    return res.status(409).json({
      error: 'Só dá para excluir da lista uma venda cancelada. Esta venda continua valendo; se for o caso, cancele-a primeiro.',
      code: 'SALE_NOT_CANCELLED',
    });
  }
  // Ja estava fora da lista (duplo toque, outra aba): nada a fazer.
  res.json({ ok: true, sale_id: saleId, hidden_at: sale.hidden_at, already_hidden: true });
}));

// 17/11/2026: o que acontece com a nota autorizada no cancelar venda.
async function notaNoCancelamento(n, { cancelarNota, reason, companyId, userId }) {
  const p = prazoDeCancelamento(n, { uf: n.config_uf });
  const base = {
    id: n.id, tipo: n.tipo, numero: n.numero,
    rotulo: n.tipo === 'nfe' ? 'NF-e' : 'NFC-e',
    uf: p.uf, prazo_minutos: p.minutos, cancelavel_ate: p.ate,
  };
  // Sem authorized_at nao da para afirmar o prazo: trata como dentro e deixa
  // a SEFAZ decidir (habilitar, nunca bloquear).
  const dentro = p.dentro || p.desconhecido;
  if (!dentro) {
    return { ...base, situacao: 'fora_do_prazo', caminho: 'devolucao', mensagem: TEXTOS_PRAZO_NFCE.notaForaDoPrazo(n, p) };
  }
  if (!cancelarNota) {
    return { ...base, situacao: 'mantida', mensagem: TEXTOS_PRAZO_NFCE.notaMantidaNoPrazo(n, p) };
  }
  try {
    const r = await nfceCancelamento.cancelarEmissao(pool, {
      companyId: companyId, nfceId: n.id, userId: userId,
      reason: TEXTOS_PRAZO_NFCE.motivoDaNotaNaVendaCancelada(reason),
    });
    if (r.status === 200) {
      return { ...base, situacao: 'cancelada', mensagem: TEXTOS_PRAZO_NFCE.vendaENotaCanceladas(n) };
    }
    const code = r.body && r.body.code;
    if (code === 'NFCE_PRAZO_CANCELAMENTO_VENCIDO' || code === 'NFE_PRAZO_CANCELAMENTO_VENCIDO') {
      return { ...base, situacao: 'fora_do_prazo', caminho: 'devolucao', mensagem: TEXTOS_PRAZO_NFCE.notaForaDoPrazo(n, p) };
    }
    const cStat = r.body && r.body.cStat ? 'código ' + r.body.cStat : null;
    return { ...base, situacao: 'nao_cancelada', erro: (r.body && r.body.error) || null, mensagem: TEXTOS_PRAZO_NFCE.notaNaoCancelada(n, cStat) };
  } catch (e) {
    console.error('[sales] cancelar nota da venda:', e && e.message);
    return { ...base, situacao: 'nao_cancelada', erro: (e && e.message) || null, mensagem: TEXTOS_PRAZO_NFCE.notaNaoCancelada(n, null) };
  }
}

// POST /companies/:id/sales/:sale_id/cancel  (troca-aware)
router.post('/:sale_id/cancel', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const saleId = req.params.sale_id;
  const reason = ((req.body && req.body.reason) || '').toString().trim().slice(0, 200);
  // 17/11/2026: so com pedido explicito da lojista (escolha no app).
  const cancelarNota = !!(req.body && (req.body.cancelar_nota === true || req.body.cancelar_nota === 'true'));
  let notaDaVenda = null;
  let resposta = null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const saleRes = await client.query(
      "SELECT id, total_amount, status, COALESCE(type,'sale') AS type, to_jsonb(sales)->>'order_id' AS order_id FROM sales WHERE id = $1 AND company_id = $2 FOR UPDATE",
      [saleId, companyId]
    );
    if (!saleRes.rows.length) throw new AppError('Venda nao encontrada', 404);
    if (saleRes.rows[0].status === 'cancelled') {
      throw new AppError('Venda ja esta cancelada', 400);
    }
    // B5a (revisao da Celia): a venda que concluiu um pedido nao se cancela
    // por aqui (o pedido ficaria entregue e o sinal sem destino). B5b reabre.
    const recusaDoPedido = recusaDoCancelamento(saleRes.rows[0].order_id);
    if (recusaDoPedido) {
      const e = new Error(recusaDoPedido.error);
      e.isRefundError = true;
      e.status = 409;
      e.body = recusaDoPedido;
      throw e;
    }
    const isTroca = saleRes.rows[0].type === 'troca';
    const isDevolucao = saleRes.rows[0].type === 'devolucao';

    // 16/09/2026 (caso MHT / Karina Quadros): venda com devolucao ou troca
    // ATIVA nao pode ser cancelada direto -- o cancel repoe TODOS os itens
    // (inclusive o ja devolvido, somando duas vezes) e o credito da
    // devolucao ficava solto no ledger. Desfaz a devolucao/troca primeiro.
    if (!isTroca && !isDevolucao) {
      const ativas = await activeReturnsOf(client, { companyId: companyId, saleId: saleId });
      if (ativas.length) {
        const corpo = recusaPorDevolucaoAtiva(ativas);
        const e = new Error(corpo.error);
        e.isRefundError = true;
        e.status = 409;
        e.body = corpo;
        throw e;
      }
    }

    // 532: vale vendido so se estorna com o saldo intacto (409
    // VALE_JA_USADO); a compra paga com vale devolve o saldo; a troca que
    // devolveu ao vale tira de novo.
    const valeDesfeito = await valePresente.desfazerDaVenda(client, {
      companyId: companyId, saleId: saleId, userId: (req.user && req.user.id) || null,
    });

    // Devolucao do crediario: desfaz estoque, credito, parcelas e A Receber
    // (services/credit/refund.js). O cancel generico abaixo nao acha nada
    // dela (nao tem sale_items, receita nem debito) -- so marca a linha.
    let devolucaoUndo = null;
    if (isDevolucao) {
      devolucaoUndo = await cancelDevolucao(client, { companyId: companyId, devolucaoSaleId: saleId });
    }

    // 17/11/2026: nota autorizada da venda comum (NFC-e ou NF-e de venda).
    // Troca e devolucao tem caminho fiscal proprio (abaixo / NF-e de devolucao).
    if (!isTroca && !isDevolucao) {
      try {
        const nRes = await client.query(
          'SELECT ne.id, ne.tipo, ne.status, ne.numero, ne.chave_acesso, ne.authorized_at, nc.uf AS config_uf ' +
          'FROM nfce_emissions ne LEFT JOIN nfce_config nc ON nc.company_id = ne.company_id ' +
          "WHERE ne.sale_id = $1 AND ne.tipo IN ('nfce', 'nfe') AND ne.status = 'autorizada' " +
          'ORDER BY ne.created_at DESC LIMIT 1',
          [saleId]
        );
        notaDaVenda = (nRes && nRes.rows && nRes.rows[0]) || null;
      } catch (e) {
        if (e.code !== '42P01' && e.code !== '42703') throw e;
      }
    }

    // C11: condicional -> itens ANTES do estoque (a ordem da venda; evita deadlock).
    const condCtx = await condicionalVenda.travarAoCancelar(client, { companyId: companyId, saleId: saleId });
    // Repoe estoque dos itens da venda (na troca = itens NOVOS levados)
    const itemsRes = await client.query(
      'SELECT si.product_id, si.variant_id, si.quantity, p.kit_modo FROM sale_items si ' +
      'LEFT JOIN products p ON p.id = si.product_id WHERE si.sale_id = $1',
      [saleId]
    );
    // 18/12/2026 (Perfumaria fase 2): kit vendido na hora devolve os
    // componentes que sairam (services/kits.js), nunca o kit.
    const kitsDevolvidos = itemsRes.rows.some((i) => i.kit_modo)
      ? await kits.devolverComponentes(client, { referenceId: saleId })
      : new Set();
    for (let idx = 0; idx < itemsRes.rows.length; idx++) {
      const item = itemsRes.rows[idx];
      const qty = parseFloat(item.quantity);
      if (!item.variant_id && item.product_id && kitsDevolvidos.has(String(item.product_id))) continue;
      if (item.variant_id) {
        await client.query(
          'UPDATE product_variants SET stock_qty = COALESCE(stock_qty, 0) + $1, updated_at = NOW() WHERE id = $2',
          [qty, item.variant_id]
        );
      } else if (item.product_id) {
        await client.query(
          'UPDATE products SET stock_qty = COALESCE(stock_qty, 0) + $1, updated_at = NOW() WHERE id = $2 AND company_id = $3',
          [qty, item.product_id, companyId]
        );
      }
    }

    await client.query(
      "UPDATE sales SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = $1, updated_at = NOW(), " +
      "                notes = COALESCE(notes, '') || CASE WHEN $2::text != '' THEN E'\\nCancelada: ' || $2::text ELSE '' END " +
      'WHERE id = $3',
      [req.user && req.user.id ? req.user.id : null, reason, saleId]
    );

    // Transacao da venda normal
    const txRes = await client.query(
      'SELECT id, amount FROM transactions WHERE idempotency_key = $1 AND company_id = $2',
      ['pdv-sale-' + saleId, companyId]
    );
    let refundedAmount = 0;
    let txRemoved = false;
    if (txRes.rows.length) {
      refundedAmount = parseFloat(txRes.rows[0].amount);
      await client.query('DELETE FROM transactions WHERE id = $1', [txRes.rows[0].id]);
      txRemoved = true;
    }

    // Taxa da maquininha (17/08/2026): a despesa pdv-card-fee-<id> tem que
    // sair JUNTO com a receita da venda. Senao cancelar a venda deixava a
    // despesa orfa -- a receita sumia e o custo ficava, virando prejuizo
    // fantasma no fechamento. Este cancel apaga transacao por transacao,
    // por idempotency_key: a chave nova precisa estar listada aqui.
    const cardFeeDel = await client.query(
      'DELETE FROM transactions WHERE idempotency_key = $1 AND company_id = $2 RETURNING amount',
      ['pdv-card-fee-' + saleId, companyId]
    );
    const cardFeeRemoved = cardFeeDel.rows.length > 0;

    const paymentsDel = await client.query(
      'DELETE FROM sale_payments WHERE sale_id = $1 RETURNING id, amount',
      [saleId]
    );
    const paymentsRemoved = paymentsDel.rows.length;
    const paymentsAmount = paymentsDel.rows.reduce(function(acc, r) {
      return acc + parseFloat(r.amount || 0);
    }, 0);

    // ── Crediario: reverte debito + A Receber + parcelas (relato #3) ──
    // O cancel generico (acima) so apaga pdv-sale-<id> (venda a vista) +
    // sale_payments. Uma venda no CREDIARIO tem, em vez disso, um 'debit' no
    // ledger + 'A Receber' (pdv-credit-receivable-<id> + splits) + credit_installments.
    // Sem isso, o saldo/parcelas do cliente ficavam de pe apos o cancelamento.
    // cancelCreditSale apaga debit + A Receber + splits, cancela as parcelas e
    // recalcula credit_used. Defensivo a schema pre-migration (42P01/42703).
    let creditReversed = false;
    try {
      const credRes = await client.query(
        "SELECT 1 FROM customer_credit_transactions WHERE sale_id = $1 AND company_id = $2 AND type = 'debit' LIMIT 1",
        [saleId, companyId]
      );
      if (credRes.rows.length) {
        await creditLedger.cancelCreditSale(client, { companyId: companyId, saleId: saleId });
        creditReversed = true;
      }
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }

    // ── Troca: reversao adicional (o cancel generico nao desfaz a troca) ──
    let trocaReturnedDecremented = 0;
    let trocaTxRemoved = 0;
    let payoutsReversed = 0;
    const fiscalWarnings = [];
    if (isTroca) {
      // 1) Re-baixa os itens DEVOLVIDOS (a troca tinha somado de volta ao estoque)
      const retRows = await client.query(
        'SELECT tri.product_id, tri.variant_id, tri.quantity, tri.original_sale_id, p.kit_modo ' +
        'FROM troca_returned_items tri LEFT JOIN products p ON p.id = tri.product_id WHERE tri.troca_sale_id = $1',
        [saleId]
      );
      for (let k = 0; k < retRows.rows.length; k++) {
        const ri = retRows.rows[k];
        const rq = parseFloat(ri.quantity);
        // 18/12/2026 (517): kit na hora devolvido na troca voltou como
        // componentes; cancelar a troca retira os componentes de novo.
        if (ri.kit_modo && ri.product_id && !ri.variant_id && ri.original_sale_id) {
          const retirados = await kits.devolverComponentes(client, {
            referenceId: ri.original_sale_id, kitProductId: ri.product_id, quantidadeDeKits: rq,
            referenceType: 'troca_cancel', prefixo: 'Cancelamento de troca - ', sinal: -1,
          });
          if (retirados.has(String(ri.product_id))) { trocaReturnedDecremented++; continue; }
        }
        if (ri.variant_id) {
          await client.query(
            'UPDATE product_variants SET stock_qty = COALESCE(stock_qty,0) - $1, updated_at = NOW() WHERE id = $2',
            [rq, ri.variant_id]
          );
        } else if (ri.product_id) {
          await client.query(
            'UPDATE products SET stock_qty = COALESCE(stock_qty,0) - $1, updated_at = NOW() WHERE id = $2',
            [rq, ri.product_id]
          );
        }
        if (ri.product_id) {
          await client.query(
            'INSERT INTO stock_movements (product_id, company_id, type, quantity, reference_id, reference_type, notes) ' +
            "VALUES ($1, $2, 'out', $3, $4, 'troca_cancel', 'Cancelamento de troca - retira item devolvido') ON CONFLICT DO NOTHING",
            [ri.product_id, companyId, rq, saleId]
          );
        }
        trocaReturnedDecremented++;
      }

      // 2) Remove as transacoes da troca (financeiro)
      const trocaTxDel = await client.query(
        'DELETE FROM transactions WHERE company_id = $1 AND idempotency_key IN ($2, $3) RETURNING id',
        [companyId, 'pdv-troca-v2-' + saleId + '-sale', 'pdv-troca-v2-' + saleId + '-return']
      );
      trocaTxRemoved = trocaTxDel.rows.length;

      // 3) Reverte payouts (estorno/credito) da troca
      try {
        const poRows = await client.query(
          'SELECT id, credit_transaction_id FROM troca_payouts WHERE troca_sale_id = $1',
          [saleId]
        );
        for (let k = 0; k < poRows.rows.length; k++) {
          const cid = poRows.rows[k].credit_transaction_id;
          if (cid) {
            await client.query('DELETE FROM customer_credit_transactions WHERE id = $1', [cid]);
          }
        }
        const poDel = await client.query('DELETE FROM troca_payouts WHERE troca_sale_id = $1 RETURNING id', [saleId]);
        payoutsReversed = poDel.rows.length;
      } catch (e) {
        if (e.code !== '42P01') throw e;
      }

      // 4) NF-e da devolucao: apaga as NAO autorizadas; avisa as autorizadas
      try {
        const autRows = await client.query(
          "SELECT numero, chave_acesso FROM nfce_emissions WHERE sale_id = $1 AND tipo IN ('nfe','nfe_devolucao') AND status = 'autorizada'",
          [saleId]
        );
        for (let k = 0; k < autRows.rows.length; k++) {
          fiscalWarnings.push('NF-e ' + (autRows.rows[k].numero || '?') + ' de devolucao autorizada — cancelar na SEFAZ: ' + (autRows.rows[k].chave_acesso || ''));
        }
        await client.query(
          "DELETE FROM nfce_emissions WHERE sale_id = $1 AND tipo IN ('nfe','nfe_devolucao') AND status <> 'autorizada'",
          [saleId]
        );
      } catch (e) {
        if (e.code !== '42P01' && e.code !== '42703') throw e;
      }
    }

    // Matcon M1: entregas da venda saem da esteira; o orcamento que virou
    // esta venda volta a poder virar pedido (continua approved).
    const matconUndo = await matconSaleHooks.afterSaleCancel(client, { companyId: companyId, saleId: saleId });
    // Comandas (368): a comanda que esta venda fechou volta a ficar aberta.
    await comandaSaleHooks.afterSaleCancel(client, { companyId: companyId, saleId: saleId });
    // C11: pecas da condicional voltam a 'ficou' sem venda; a condicional reabre.
    await condicionalVenda.voltarAoCancelar(client, { companyId: companyId, saleId: saleId, userId: req.user && req.user.id ? req.user.id : null, ctx: condCtx });

    await client.query('COMMIT');

    // 17/11/2026: a nota depois do COMMIT (a conexao da transacao nao fica
    // presa na chamada a SEFAZ). Falha aqui nao desfaz o cancelamento da venda.
    let nota = null;
    // A nota que esperava o NCM nunca saiu: some junto com a venda.
    await descartarPendente((sql, p) => pool.query(sql, p), saleId);
    if (notaDaVenda) {
      nota = await notaNoCancelamento(notaDaVenda, { cancelarNota, reason, companyId, userId: req.user && req.user.id });
    }

    resposta = {
      ok: true,
      sale_id: saleId,
      type: saleRes.rows[0].type,
      refunded_amount: refundedAmount,
      mirror_created: false,
      tx_removed: txRemoved,
      card_fee_removed: cardFeeRemoved,
      credit_reversed: creditReversed,
      items_returned: itemsRes.rows.length,
      payments_removed: paymentsRemoved,
      payments_amount: paymentsAmount,
      troca_returned_decremented: trocaReturnedDecremented,
      troca_tx_removed: trocaTxRemoved,
      payouts_reversed: payoutsReversed,
      fiscal_warnings: fiscalWarnings,
      nota: nota,
      devolucao_undo: devolucaoUndo,
      deliveries_cancelled: matconUndo.deliveries_cancelled,
      ...(valeDesfeito ? { vale_presente: valeDesfeito } : {}),
    };
  } catch (err) {
    await client.query('ROLLBACK');
    // Recusas com code (o handler global so repassa a mensagem).
    if (err.isRefundError) return res.status(err.status).json(err.body);
    throw err;
  } finally {
    client.release();
  }
  // 25/11/2026 (RA-10): Pix pelo Recebe da venda, depois de devolver a
  // conexão. Flag desligada: null sem banco e a resposta é a de sempre.
  const recebePix = await recebeVendaPix.depoisDeCancelarVendaSemFalhar(companyId, saleId, req.user && req.user.id);
  res.json({ ...resposta, ...(recebePix ? { recebe_pix: recebePix } : {}) });
}));

module.exports = router;
module.exports.listarVendas = listarVendas;
