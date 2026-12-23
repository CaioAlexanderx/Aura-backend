// ============================================================
// AURA. -- PDV-01: Caixa de Vendas Touch
// Venda atomica: sale + items + estoque + metricas + cupom + financeiro
// 17/05/2026 (TROCA v2): POST /troca detecta body.original_sale_ids.
// 25/05/2026 (Polish v3): GET /pdv/sales-by-product-barcode.
// 26/05/2026 (crediario): POST /sale -- bloco crediario agora atomico.
// 29/05/2026 (F1 unificacao credito):
//   - 422 CREDIARIO_REQUIRES_CUSTOMER quando crediario sem customer_id.
//   - createCreditSale chamado DENTRO da transacao principal (atomico).
//   - DELETE /sale cancela credit_installments via UPDATE.
// 29/05/2026 (fix double-count metricas cliente):
//   - Removido UPDATE customers manual (venda e cancelamento). A metrica
//     total_purchases/total_spent agora e mantida UNICAMENTE pelo trigger
//     trg_sale_update_customer (migration 137), que recalcula via COUNT/SUM
//     ignorando canceladas. O UPDATE manual duplicava (trigger + codigo).
// 02/06/2026 (reemitir-fiscal): filtro de status inclui 'rejeitada'/'erro'
//   alem de 'falha'/'pendente'. O placeholder nfe_devolucao vira 'rejeitada'
//   pos-COMMIT quando a SEFAZ rejeita (trocaV2 grava result.status), entao
//   sem isso o botao de reprocessar nunca pegava uma nota rejeitada.
// 07/06/2026 (crediario Hub F1.4.1):
//   - createCreditSale agora barra bloqueio MANUAL (status=blocked) lancando
//     erro 422; POST /sale propaga 422 { code:CUSTOMER_BLOCKED, reason } em vez
//     de 500. Score NUNCA bloqueia: aviso sai em credit.warnings[].
// 11/06/2026 (auditoria C2-BE):
//   - DELETE /sale agora reverte o crediario via cancelCreditSale (remove os
//     -rest- de pagamento parcial, antes orfaos). O bloco inline so cuidava da
//     A Receber com a key exata.
// 19/06/2026 (troca-de-troca):
//   - sales-for-troca e sales-by-product-barcode deixam de exigir
//     type='sale': uma troca nao-cancelada agora e origem elegivel (cliente
//     troca de novo um item recebido numa troca anterior). O motor trocaV2
//     ja aceita origem type='troca'. Ambos expoem origin_type/is_troca_origin
//     pra UI avisar antes de confirmar.
// 02/08/2026 (cupom nominal):
//   - POST /sale passa a comparar coupons.customer_id com o customer_id da
//     venda (services/couponPolicy). Blindar so o /coupons/validate nao
//     resolvia: e AQUI que o cupom e gravado e o current_uses incrementado,
//     entao o /sale era um bypass completo do cupom de aniversario.
// 17/08/2026 (F2 venda com sinal):
//   - POST /sale extraido em handleSale(req,res,opts) e POST /sale-com-sinal
//     normaliza o body e delega -- precificacao, estoque, cupom, caixa e NFC-e
//     ficam num lugar so (mesmo idioma do POST /troca -> trocaV2.handle).
//   - O saldo e DERIVADO do total calculado no servidor (total - sinal), entao
//     `sinal + saldo = total` por construcao: nao e split, e forma de pagamento
//     propria. splitIsBalanced (app) nao se aplica.
// 29/08/2026 (numero da venda): GET /sales expoe s.sale_number (migration
//   310). POST /sale e GET /sale/:saleId ja usam RETURNING * / SELECT s.*,
//   entao recebem o campo sem mudanca de codigo. Nenhum campo foi renomeado:
//   `id` (uuid) continua sendo a chave que o app usa nas rotas.
// 04/08/2026 (fix syntax error json_build_object): sales-for-troca e
//   sales-by-product-barcode tinham virgula faltando entre
//   'original_sale_item_id',si.id e 'total_price',si.total_price (patch
//   manual mal aplicado), MAIS virgula sobrando antes do ')' de fechamento --
//   Postgres rejeitava a query inteira com "syntax error at or near ")"" e
//   os dois endpoints de busca de venda pra troca caiam 100% (500) no PDV.
// 23/09/2026 (Matcon M1): POST /sale aceita `quote_id` (venda que nasceu de
//   um orcamento) e o DELETE /sale cancela as entregas da venda. A logica
//   mora em services/matconSaleHooks.js, chamada DENTRO da transacao; sem
//   quote_id o gancho nao toca o banco. GET /sale/:saleId e GET /sales
//   expoem has_pending_delivery (selo "saldo a entregar"), calculado DENTRO
//   do SELECT que ja existia — nenhuma ida a mais ao banco.
// 17/10/2026 (tq-15, migration 390): POST /sale (e /sale-com-sinal) aceita o
//   cabecalho Idempotency-Key. A mesma chave da mesma empresa devolve a venda
//   ja registrada sem gravar de novo (services/vendaIdempotente.js). Sem a
//   chave, ou sem a 390 no banco, a rota e a de sempre.
// ============================================================
const router      = require('express').Router({ mergeParams: true });
const db          = require('../config/database');
const { urlPublicaDoApp } = require('../utils/urlPublicaDoApp');
const trocaV2     = require('../services/trocaV2');
const { ncmsDosAvulsos } = require('../services/preencherNcm');
const { resolveManualDiscount } = require('../services/descontoManual');
const { buscarPedidosParaTroca, juntarComPedidos } = require('../services/trocaPedidoOnline');
const { createCreditSale, cancelCreditSale } = require('../services/creditLedger');
// 10/10/2026: um carne por compra (services/credit/carneAuto.js).
const carneAuto = require('../services/credit/carneAuto');
const { checkCouponOwner } = require('../services/couponPolicy');
const { hasSaleNumberColumn, saleNumberSelect } = require('../utils/saleNumber');
// 16/09/2026: cliente de outra loja do mesmo dono vale (utils/customerScope.js).
const { findOwnerScopedCustomer, CUSTOMER_NOT_FOUND_BODY } = require('../utils/customerScope');
// 23/09/2026 (Matcon M1): ganchos da venda — ver cabecalho do servico.
const matconSaleHooks = require('../services/matconSaleHooks');
// 09/10/2026 (migration 368): venda com `comanda_id` fecha a comanda do Caixa.
const comandaSaleHooks = require('../services/comandaSaleHooks');
// 21/12/2026 (qa-me-01): a venda que cobra uma ordem de servico nasce ligada a ela.
const ordemDaVendaHooks = require('../services/ordemDaVendaHooks');
// C11 (26/11/2026): cobrar peças de uma condicional na venda (services/condicionalVenda.js).
const condicionalVenda = require('../services/condicionalVenda');
const { condicionalLiberada } = require('../services/condicional');
// 17/11/2026 (B5a / p-62c): venda com `order_id` conclui o pedido do balcao.
// Sem order_id nada do gancho roda (venda de hoje, byte a byte).
const pedidoSaleHooks = require('../services/pedidoSaleHooks');
// 06/10/2026: chave "vender sem estoque" — ver cabecalho do util.
const { vendaSemEstoqueLiberada, lerVendaSemEstoque } = require('../utils/vendaSemEstoque');
const { productVisibilityWhere } = require('../utils/companyGroup');
// INC-2026-11-18-02: servico (unit 'srv') nunca e barrado nem baixado por saldo.
const { ehUnidadeServico } = require('../services/notaDoItem');
const { iniciarTrialPelaPrimeiraVenda } = require('../services/trialRegra');
const { avancarSemEsperar } = require('../services/onboardingProgress');
// 17/10/2026 (migration 390): Idempotency-Key — ver cabecalho do servico.
const vendaIdempotente = require('../services/vendaIdempotente');
// p-92 (08/11/2026, migration 428): o item guarda se saiu na promocao De/Por.
const vendaNaPromocao = require('../services/vendaNaPromocao');
// 04/11/2026: venda realizada e orçamento que virou venda avisam o celular.
const lojaEvents = require('../services/lojaEvents');
// 09/11/2026 (migration 435): endereco de entrega da venda com frete.
const entregaDaVenda = require('../services/entregaDaVenda');
const { parseCustomerAddress } = require('../services/customerAddress');
const { normalizarTelefone } = require('../utils/telefone');
// 10/11/2026 (migration 438): NFS-e automatica da venda com servico.
const nfseAutomatica = require('../services/nfseAutomatica');
// 10/11/2026 (migration 440): tomador da NFS-e (nfse_tomador) gravado na venda.
const nfseAutomaticaRepo = require('../services/nfseAutomaticaRepo');
// 12/11/2026: prazo do vale-troca da loja da venda (pdv_settings).
const { prazoDoValeEmDias } = require('../utils/valeTrocaPrazo');
// 17/11/2026 (b-troca-prazo-nfce): previa do caminho fiscal da troca por venda.
const { previaFiscalDaTroca, SQL_NFCE_DA_TROCA } = require('../services/nfcePrazoCancelamento');
// 19/11/2026 (INC-2026-11-19-01): valor pago por item na busca da troca.
const { comValorPago } = require('../services/valorPagoNaTroca');
// 17/11/2026 (p-140): uma linha de log por venda com o tempo de cada etapa.
const vendaTiming = require('../services/vendaTiming');
// 17/11/2026 (p-141 a p-144): a venda com menos idas ao banco. O caminho de
// sempre continua aqui, em cada `else` (PDV_VENDA_CAMINHO=fila volta a ele).
const vendaRapida = require('../services/vendaRapida');
// 17/11/2026 (INC-2026-11-17-03): credito da cliente usado na venda.
const creditoDaCliente = require('../services/creditoDaCliente');
// 22/12/2026 (migration 532): vender e usar vale-presente no Caixa.
const valePresente = require('../services/valePresente');
const { activeReturnsOf } = require('../services/credit/refund');
const { recusaPorDevolucaoAtiva } = require('../utils/recusaPorDevolucaoAtiva');
// 25/11/2026 (RA-10): Pix pelo Recebe na Aura da venda (cancelamento).
const recebeVendaPix = require('../services/recebeVendaPix');
// 17/12/2026 (Perfumaria fase 0, migration 515): tester (nao_vende) e custo
// proprio da apresentacao (cost_override).
const apresentacoes = require('../services/apresentacoes');
// 18/12/2026 (Perfumaria fase 2, migration 517): kits.
const kits = require('../services/kits');
// 18/12/2026 (Perfumaria fase 1, migration 516): trava do produto vencido
// (409 PRODUTO_VENCIDO), so com pdv_settings.vencido_no_caixa = 'trava'.
const lotes = require('../services/lotes');

const fmt = (v) => parseFloat(v || 0).toFixed(2);
const SP_DATE_NOW = "(NOW() AT TIME ZONE 'America/Sao_Paulo')::date";
const SP_DATE_COL = (col) => `(${col} AT TIME ZONE 'America/Sao_Paulo')::date`;

function calcCreditAmount({ payment_method, payments, totalAmount }) {
  if (Array.isArray(payments) && payments.length > 0) {
    let credit = 0;
    for (const p of payments) {
      if ((p.method || '').toLowerCase() === 'crediario') {
        credit += parseFloat(p.value ?? p.amount ?? 0);
      }
    }
    return parseFloat(credit.toFixed(2));
  }
  if ((payment_method || '').toLowerCase() === 'crediario') return totalAmount;
  return 0;
}

const CAIXA_REQUIRED_BODY = () => ({ error: 'Abra o caixa antes de finalizar a venda.', code: 'CAIXA_REQUIRED' });

async function assertCaixaOpenOrAllowed(client, companyId) {
  try {
    const { rows: cfgRows } = await client.query(
      `SELECT pdv_settings FROM companies WHERE id = $1`, [companyId]
    );
    const caixaRequired = !!(cfgRows[0]?.pdv_settings?.caixa_enabled);
    // 516: o pdv_settings lido volta junto (a trava do vencido usa sem reler).
    const pdvSettings = cfgRows[0] ? (cfgRows[0].pdv_settings || {}) : undefined;
    if (!caixaRequired) return { ok: true, pdvSettings };
    const { rows: sessoes } = await client.query(
      `SELECT id FROM caixa_sessoes WHERE company_id = $1 AND status = 'aberta' LIMIT 1`,
      [companyId]
    );
    if (sessoes.length > 0) return { ok: true, pdvSettings };
    return { ok: false, status: 409, body: CAIXA_REQUIRED_BODY() };
  } catch (e) {
    console.warn('[PDV] assertCaixaOpenOrAllowed fail-open:', e.message);
    return { ok: true };
  }
}

let _exchangeColsCheckedAt = 0;
let _exchangeColsAvailable = null;
async function hasExchangeCols(client) {
  const now = Date.now();
  if (_exchangeColsAvailable !== null && (now - _exchangeColsCheckedAt) < 60000) return _exchangeColsAvailable;
  try {
    const r = await client.query(
      `SELECT COUNT(*) AS n FROM information_schema.columns
        WHERE table_name='sales' AND column_name IN ('exchange_seller_id','exchange_employee_id')`
    );
    _exchangeColsAvailable = parseInt(r.rows[0]?.n || '0', 10) === 2;
  } catch (e) { _exchangeColsAvailable = false; }
  _exchangeColsCheckedAt = now;
  return _exchangeColsAvailable;
}

// ── F2 (17/08/2026): venda com sinal ─────────────────────────
// Formas aceitas no SINAL: dinheiro de verdade entrando no caixa hoje.
// 'crediario' fica de fora de proposito -- sinal pago no crediario seria
// so mais saldo devedor, nao sinal.
const SIGNAL_METHODS = ['dinheiro', 'pix', 'cartao', 'debito'];
// p-205: teto das parcelas do saldo da venda com sinal (ver /sale-com-sinal).
const SALDO_INSTALLMENTS_MAX = 24;

const isValidISODate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

// Resolve o cliente da venda DENTRO da transacao: se a venda falhar adiante,
// o cadastro criado aqui volta atras junto.
//
// Regra de produto: a venda NUNCA trava por falta de cadastro. Com
// customer_id, usa. Sem ele, procura por CPF/CNPJ ou telefone e, se nao
// achar, cria na hora. Espelha o fallback de conflito do
// POST /credit/quick-customer (routes/creditPreview.js).
//
// 17/08/2026 (F5): deixou de ser exclusivo da venda com sinal. Qualquer
// venda que mande `customer` inline passa por aqui -- e o que permite o PDV
// do Studio parar de enfiar o nome do cliente em `seller_name`.
//
// `required` separa os dois casos: na venda com sinal o saldo e de ALGUEM,
// entao sem identificador e 422. Na venda comum o cliente e opcional desde
// sempre, entao devolve null e a venda segue sem vinculo.
//
// 16/09/2026: com customer_id, vale cliente de QUALQUER loja ativa do mesmo
// dono -- o seletor do PDV lista a carteira do dono inteira (ownerScope.js).
// Cliente de outro dono continua 404.
async function resolveInlineCustomer(client, companyId, body, { required = false } = {}) {
  if (body?.customer_id) {
    const found = await findOwnerScopedCustomer(client, companyId, body.customer_id);
    if (!found) {
      const err = new Error('Cliente não encontrado nesta empresa.');
      err.statusCode = 404;
      err.code = 'CUSTOMER_NOT_FOUND';
      throw err;
    }
    return found.id;
  }

  const c     = body?.customer || {};
  const name  = String(c.name     || body?.customer_name     || '').trim() || null;
  const phoneBruto = String(c.phone || body?.customer_phone || '').trim() || null;
  const cpf   = String(c.cpf_cnpj || body?.customer_cpf_cnpj || '').trim() || null;
  // 10/11/2026: +55 sai antes de buscar/gravar; digitos a mais, 422 (nunca corta).
  const tel = normalizarTelefone(phoneBruto);
  if (!tel.ok) {
    const err = new Error(tel.error);
    err.statusCode = 422;
    err.code = tel.code;
    throw err;
  }
  const phone = tel.valor;

  if (!name && !phone && !cpf) {
    if (!required) return null;
    const err = new Error('Informe o cliente: nome, telefone ou CPF.');
    err.statusCode = 422;
    err.code = 'SINAL_REQUIRES_CUSTOMER';
    throw err;
  }

  // Busca so por identificador FORTE (CPF/CNPJ ou telefone). Nome sozinho
  // NAO casa: um homonimo herdaria o saldo devedor do cliente errado.
  const findSql =
    `SELECT id FROM customers
      WHERE company_id = $1
        AND ( ($2::text IS NOT NULL AND cpf_cnpj = $2)
           OR ($3::text IS NOT NULL AND phone    = $3) )
      ORDER BY (cpf_cnpj = $2) DESC NULLS LAST
      LIMIT 1`;

  // 09/11/2026 (entrega): o cadastro novo ja nasce com o endereco, quando
  // ele vem no cliente inline (mesmas chaves do POST /customers). Sem
  // endereco no body o INSERT e o de sempre.
  const addr = parseCustomerAddress(c);
  if (!addr.ok) {
    const err = new Error(addr.error);
    err.statusCode = 422;
    err.code = 'INVALID_DELIVERY_ADDRESS';
    throw err;
  }
  const addrCols = Object.entries(addr.values).filter(([, v]) => v !== null);

  if (cpf || phone) {
    const { rows } = await client.query(findSql, [companyId, cpf, phone]);
    if (rows.length) return rows[0].id;
  }

  try {
    const { rows } = await client.query(
      `INSERT INTO customers (company_id, name, phone, cpf_cnpj${addrCols.map(([k]) => ', ' + k).join('')})
       VALUES ($1, $2, $3, $4${addrCols.map((_, i) => ', $' + (i + 5)).join('')}) RETURNING id`,
      [companyId, name || phone || cpf, phone, cpf, ...addrCols.map(([, v]) => v)]
    );
    return rows[0].id;
  } catch (insertErr) {
    // Unique de CPF/CNPJ -- corrida ou cadastro pre-existente: usa o que ha.
    if (insertErr.code !== '23505') throw insertErr;
    const { rows } = await client.query(findSql, [companyId, cpf, phone]);
    if (!rows.length) throw insertErr;
    return rows[0].id;
  }
}

// Taxa da maquininha: regra em services/taxaDaMaquininha.js (o Editar venda
// recalcula a taxa com a mesma funcao).
const { CARD_FEE_KEY, insertCardFeeExpense } = require('../services/taxaDaMaquininha');

async function fetchCustomerPhone(customerId) {
  if (!customerId) return null;
  try {
    const { rows } = await db.query(`SELECT phone FROM customers WHERE id=$1`, [customerId]);
    return rows[0]?.phone || null;
  } catch (_) { return null; }
}

// 10/10/2026: o GET /scan/:code que morava aqui foi removido. Ele nunca
// respondia — scanner.js e montado antes em /pdv (private.js) — e a copia
// morta divergiu: tinha a regra do grupo que faltava no scanner.js, e por
// isso o bug da Davi Calcados parecia ja corrigido. O bipe vive so em
// routes/scanner.js.

// ===== POST /sale =====
// 17/08/2026 (F2): corpo extraido em handleSale pra ser reusado pelo
// POST /sale-com-sinal. `opts.signalSale` liga o desenho da venda com sinal.
// Desconto manual (contrato do seletor R$ / % do PDV):
//   { discount_type: 'fixed' | 'percent', discount_value: number }
// Regra em services/descontoManual.js (29/10/2026: a troca usa a mesma).
async function handleSale(req, res, opts = {}) {
  // ap-12a (12/12/2026): venda que chegou do aparelho offline pelo
  // POST /sync/push (services/sync/vendaOffline.js). null = a venda de sempre:
  // nenhum trecho abaixo muda sem ele. Com ele: id e hora vêm do aparelho,
  // a sessão do caixa vem do sessao_local_id, não há 409 de caixa fechado nem
  // de estoque (D5), sempre o laço de sempre (sem o caminho rápido) e nenhuma
  // nota sai daqui (NFC-e da venda offline é o ap-38b; NFS-e também não).
  const offline = opts.offline || null;
  const {
    customer_id, employee_id, payment_method,
    coupon_code, notes, seller_id, payments,
    sale_date, seller_name,
  } = req.body;
  let { items } = req.body;
  // 532: vales-presente vendidos (body.vales_presente) e usados (payments com
  // method 'vale_presente'). Venda sem nenhum dos dois: listas vazias e nada
  // do vale roda. Regras em services/valePresente.js.
  let valesVendidos = [];
  let valesUsados = [];
  try {
    valesVendidos = valePresente.vendidosDoCorpo(req.body);
    valesUsados = valePresente.usosDoCorpo(req.body);
    const temProduto = !!items?.length;
    if ((valesVendidos.length || valesUsados.length) && (offline || opts.signalSale)) {
      throw valePresente.erro(422, 'VALE_FORA_DESTA_VENDA', offline
        ? 'Vale-presente precisa de internet'
        : 'A venda com sinal não aceita vale-presente.');
    }
    if (valesVendidos.length) {
      const b = req.body;
      if (b.order_id || b.quote_id || b.comanda_id || b.condicional_id || b.service_order_ids?.length) {
        throw valePresente.erro(422, 'VALE_FORA_DESTA_VENDA', 'Para vender um vale-presente, faça uma venda no Caixa.');
      }
      if (!temProduto && coupon_code) {
        throw valePresente.erro(422, 'VALE_SEM_DESCONTO', 'Cupom de desconto não se aplica a vale-presente.');
      }
    }
  } catch (e) {
    if (!e.statusCode) throw e;
    return res.status(e.statusCode).json({ error: e.message, code: e.code });
  }
  const valorDosVales = parseFloat(valesVendidos.reduce((soma, v) => soma + v.valor, 0).toFixed(2));
  // Venda SÓ de vale-presente: nenhuma linha de produto, total 0.
  const soVale = valesVendidos.length > 0 && !items?.length;
  if (soVale) items = [];
  if (!items?.length && !soVale) return res.status(400).json({ error: 'items obrigatorio' });

  // C11: condicional_id + condicional_item_ids. Ausente = a venda de sempre.
  // Trava CONDICIONAL_LIBERADA: desligada, o lojista nao sabe que existe.
  const condPedido = condicionalVenda.lerPedido(req.body);
  if (condPedido) {
    if (!condicionalLiberada(req)) return res.status(404).json({ error: 'Não encontrado' });
    if (condPedido.erro) return res.status(condPedido.erro.status).json({ error: condPedido.erro.message, code: condPedido.erro.code });
  }

  // F2: cliente pode ser resolvido/criado dentro da transacao -- por isso
  // customerId e mutavel, e nao o `customer_id` cru do body.
  let customerId = customer_id || null;

  const signalAmount  = opts.signalSale ? parseFloat(req.body?.sinal?.amount ?? 0) : 0;
  const signalMethod  = opts.signalSale ? String(req.body?.sinal?.method || 'dinheiro').toLowerCase() : null;
  const signalDueDate = opts.signalSale ? (req.body?.saldo_due_date || null) : null;
  // p-205 (23/11/2026): o saldo do sinal pode virar N parcelas. 1 (o padrao)
  // e exatamente a venda com sinal de sempre; o /sale-com-sinal ja validou.
  const signalInstallments = opts.signalSale ? (parseInt(req.body?.saldo_installments, 10) || 1) : 1;

  // F1 (29/05/2026): 422 quando crediario sem customer_id
  // Nao pode virar venda a vista silenciosa (bug #4 do plano).
  // F2: nao vale pra venda com sinal -- ali o cliente e resolvido (ou criado)
  // logo apos o BEGIN, entao exigir cadastro previo travaria a venda.
  const hasCreditInPayments = Array.isArray(payments) &&
    payments.some(p => (p.method || '').toLowerCase() === 'crediario');
  const isCrediario = (payment_method || '').toLowerCase() === 'crediario' || hasCreditInPayments;
  // ap-12c: venda a prazo offline cuja cliente sumiu no servidor (ou que
  // chegou sem cliente) não é recusada: entra sem o lançamento do crediário,
  // com pendência CREDIARIO_SEM_CLIENTE (services/sync/vendaOffline.js).
  const crediarioSuspenso = !!(offline && offline.crediarioSemCliente);
  if (!opts.signalSale && isCrediario && !customerId && !crediarioSuspenso) {
    return res.status(422).json({
      error: 'Cliente obrigatorio para venda no crediario.',
      code: 'CREDIARIO_REQUIRES_CUSTOMER',
    });
  }

  // 10/11/2026 (migration 440): nfse_tomador { doc, nome? } opcional -- quem
  // contratou o servico, digitado no Caixa. Vale mais que o cadastro do
  // cliente na NFS-e automatica. Documento invalido NUNCA recusa a venda: e
  // ignorado com aviso no log (sem o documento). Ausente: nada muda.
  const nfseTomador = nfseAutomatica.tomadorDaVendaDoCorpo(req.body?.nfse_tomador);
  if (nfseTomador.aviso) {
    console.warn('[pdv] nfse_tomador ignorado na venda:', nfseTomador.aviso, { companyId: req.params.id });
  }

  // 17/11/2026 (B5a): order_id = a venda conclui um pedido do balcao. null =
  // venda comum (o caminho de sempre, sem nenhuma consulta a mais). Com
  // comanda, orcamento ou sinal junto: 422; trava desligada: 404.
  let orderIdDaVenda = null;
  try {
    orderIdDaVenda = pedidoSaleHooks.pedidoDoCorpo(req, { signalSale: !!opts.signalSale });
  } catch (e) {
    return res.status(e.statusCode).json({ error: e.message, code: e.code });
  }

  // A conclusao e de hoje: data anterior pularia o caixa aberto e o estoque e
  // poderia deixar a venda antes do sinal.
  if (orderIdDaVenda && sale_date) {
    return res.status(422).json({
      error: 'O pedido é concluído com a data de hoje. Tire a data da venda e conclua de novo.',
      code: 'PEDIDO_COM_OUTRO_VINCULO',
    });
  }
  // A condicional tambem fecha outra coisa: nao cabe na venda de um pedido.
  if (orderIdDaVenda && condPedido) {
    return res.status(422).json({
      error: 'A venda que conclui um pedido não pode cobrar uma condicional ao mesmo tempo. Conclua o pedido sozinho.',
      code: 'PEDIDO_COM_OUTRO_VINCULO',
    });
  }

  // 17/10/2026 (tq-15): null = venda sem chave, exatamente como antes.
  const idemKey = await vendaIdempotente.chaveDaVenda(req);

  // p-140: so mede. `client` conta as consultas e repassa cada uma, igual,
  // para a conexao do pool (services/vendaTiming.js).
  const timing = vendaTiming.iniciar(req);
  timing.dado({
    company_id: req.params.id,
    // `items` que nao e array passa na guarda la de cima (`items?.length`):
    // a medicao nao pode lancar antes do try da venda.
    itens: Array.isArray(items) ? items.length : 0,
    itens_com_variante: Array.isArray(items) ? items.filter((i) => i && i.variant_id).length : 0,
    metodo: vendaTiming.rotuloDoMetodo(payment_method || payments?.[0]?.method || 'dinheiro'),
    pagamentos: Array.isArray(payments) ? payments.length : 0,
    cliente: !!(customer_id || req.body?.customer || req.body?.customer_name),
    vendedora: !!employee_id,
    cupom: !!coupon_code,
    crediario: !!isCrediario,
    sinal: !!opts.signalSale,
    retroativa: !!sale_date,
    chave_idempotencia: !!idemKey,
  });
  const conexao = await db.connect();
  const client = timing.contar(conexao);
  timing.etapa('conexao');
  // p-141 a p-144: decidido uma vez por venda. `contexto` (pdv_settings +
  // sessao do caixa, lidos na abertura) so existe quando a abertura em um
  // envio aconteceu; sem ele cada trecho le o que precisa, como sempre.
  const rapido = !offline && vendaRapida.caminhoRapido();
  let contexto = null;
  // 516: pdv_settings lido no caminho de sempre (assertCaixaOpenOrAllowed).
  let settingsDaFila;
  try {
    // p-144/p-143: BEGIN + trava e busca da chave + pdv_settings + sessao do
    // caixa num envio so. null = nao abriu por ali (nada ficou aberto).
    const aberta = rapido
      ? await vendaRapida.abrir(client, { companyId: req.params.id, idemKey })
      : null;
    timing.dado({ caminho: rapido ? 'rapido' : 'fila', abertura: aberta ? 'um_envio' : 'fila' });
    if (aberta) {
      contexto = aberta.contexto;
      // Mesma chave ja gerou venda: devolve a venda registrada, sem gravar nada.
      if (aberta.jaFeita) {
        await client.query('ROLLBACK');
        const respondeu = await vendaIdempotente.responderRepeticao(res, { companyId: req.params.id, key: idemKey, itens: items, valorDosVales });
        if (respondeu) return;
        return res.status(500).json({ error: 'Erro ao registrar venda' });
      }
      if (!sale_date && vendaRapida.caixaFechado(contexto)) {
        await client.query('ROLLBACK');
        return res.status(409).json(CAIXA_REQUIRED_BODY());
      }
    } else {
    await client.query('BEGIN');
    // Mesma chave ja gerou venda: devolve a venda registrada, sem gravar
    // nada. A trava faz a segunda requisicao simultanea esperar a primeira.
    if (idemKey) {
      const jaFeita = await vendaIdempotente.travarEBuscar(client, req.params.id, idemKey);
      if (jaFeita) {
        await client.query('ROLLBACK');
        const respondeu = await vendaIdempotente.responderRepeticao(res, { companyId: req.params.id, key: idemKey, itens: items, valorDosVales });
        if (respondeu) return;
        return res.status(500).json({ error: 'Erro ao registrar venda' });
      }
    }
    if (!sale_date && !offline) {
      const caixaCheck = await assertCaixaOpenOrAllowed(client, req.params.id);
      if (!caixaCheck.ok) {
        await client.query('ROLLBACK');
        return res.status(caixaCheck.status).json(caixaCheck.body);
      }
      settingsDaFila = caixaCheck.pdvSettings;
    }
    }
    if ((valesVendidos.length || valesUsados.length) && !(await valePresente.disponivel(client))) {
      throw valePresente.INDISPONIVEL();
    }
    // C11: trava a condicional e os itens (nesta ordem) na transacao da venda;
    // 409 se alguma peca ja foi cobrada. Venda comum: nao toca o banco.
    let condCtx = null;
    if (condPedido) {
      condCtx = await condicionalVenda.travar(client, { companyId: req.params.id, pedido: condPedido, items });
    }
    // B5a: trava o pedido (FOR UPDATE: mesma loja, aberto) e le o sinal pago,
    // do servidor. Venda sem order_id nao passa aqui.
    let pedidoDaVenda = null;
    let clienteDoPedido = false;
    if (orderIdDaVenda) {
      pedidoDaVenda = await pedidoSaleHooks.travarPedido(client, { companyId: req.params.id, orderId: orderIdDaVenda });
      // A venda e da cliente do pedido quando o Caixa nao mandou outra (a
      // mesma conferencia de dono do customer_id do corpo).
      if (!customerId && !req.body?.customer && !req.body?.customer_name && pedidoDaVenda.customer_id) {
        const doPedido = await findOwnerScopedCustomer(client, req.params.id, pedidoDaVenda.customer_id);
        if (doPedido) { customerId = doPedido.id; clienteDoPedido = true; }
      }
    }
    // F2: resolvido DENTRO da transacao -- se a venda falhar adiante, o
    // cadastro criado aqui volta atras junto. Antes do cupom, que precisa
    // do dono pra validar cupom nominal.
    // F5 (17/08/2026): tambem resolve na venda comum quando vem `customer`
    // inline. Sem esse bloco, a unica saida do PDV do Studio era mandar o
    // nome em seller_name -- que e o campo do VENDEDOR. Resultado: a venda
    // aparecia como "Consumidor" e o nome do cliente saia na posicao de quem
    // vendeu, e o cliente nunca existia no cadastro.
    // 16/09/2026: o customer_id sozinho tambem passa aqui. Antes ele ia
    // direto pro INSERT sem conferencia nenhuma -- um id de cliente de outro
    // dono virava venda (e divida no crediario) desta loja.
    if (!clienteDoPedido && (opts.signalSale || customerId || req.body?.customer || req.body?.customer_name)) {
      customerId = await resolveInlineCustomer(client, req.params.id, req.body, {
        required: !!opts.signalSale,
      });
    }
    // 09/11/2026 (entrega, migration 435): venda com frete precisa de para
    // onde vai. Sem frete e sem delivery_address nao toca o banco. A trava
    // (422) so vale com delivery_check -- ver services/entregaDaVenda.js.
    const entrega = await entregaDaVenda.prepararEntrega(client, { customerId, body: req.body, items });
    if (entrega && entrega.erro) {
      await client.query('ROLLBACK');
      return res.status(422).json(entrega.erro);
    }
    timing.etapa('abertura');
    let subtotal = 0;
    const enrichedItems = [];
    const productNames = [];
    // 06/10/2026 (vender sem estoque): consultada no maximo uma vez por venda,
    // e so quando falta saldo em algum item — venda com estoque nao paga a ida
    // ao banco. undefined = ainda nao consultada.
    let semEstoqueLiberado;
    // p-92: produtos ja validados para a empresa (so eles ganham a marcacao
    // de promocao no sale_items).
    const produtosVisiveis = new Set();
    // 16/12/2026 (Salao, Adegas e Bares fase 1): venda que cobra uma comanda
    // nao da 409 por estoque no que JA FOI CONSUMIDO — recusar a cobranca so
    // deixaria a conta aberta. A isencao vale ate a quantidade pendente
    // daquele produto/variacao na comanda (comandaSaleHooks.
    // pendentesPorProduto, so os itens cobrados quando vem comanda_item_ids);
    // o que o carrinho levar alem disso segue a regra de sempre (o excedente
    // precisa de saldo, ou da chave "vender sem estoque"). A baixa pode ficar
    // negativa e a resposta leva `avisos_estoque` ({product_id, variant_id,
    // nome, faltou}) para o app avisar. Vale nos dois caminhos (o laco abaixo
    // e o mesmo). A comanda invalida (de outra loja, fechada) continua
    // revertendo a venda inteira no gancho. Sem comanda_id nada muda.
    const vendaDeComanda = !!(req.body && req.body.comanda_id);
    // chave produto:variacao → { product_id, variant_id, nome, saldo, qtd }
    const consumoDaComanda = vendaDeComanda ? new Map() : null;
    // chave produto:variacao → quantidade pendente na comanda (a isencao)
    const isencaoDaComanda = consumoDaComanda && !sale_date && !offline
      ? await comandaSaleHooks.pendentesPorProduto(client, { companyId: req.params.id, body: req.body })
      : null;
    // p-141: todos os produtos e variacoes da venda numa consulta (com a
    // promocao De/Por e a vendedora junto). null = algum id foge do formato
    // comum e a venda le item a item, como sempre. As regras abaixo (ordem
    // dos itens, mensagens, 409) sao as mesmas nos dois casos: so muda de
    // onde vem a linha lida.
    let comPromocao = false;
    let leitura = null;
    if (rapido && !soVale) {
      comPromocao = !sale_date
        && await vendaNaPromocao.colunasPresentes((sql, params) => client.query(sql, params));
      leitura = await vendaRapida.lerProdutos(client, {
        companyId: req.params.id, items, employeeId: employee_id, comPromocao,
      });
    }
    let kitsDaVenda = null; // kit -> componentes lidos nesta venda
    for (const [idx, item] of items.entries()) {
      const lido = leitura ? leitura.porItem[idx] : null;
      const qty = parseFloat(item.quantity);
      const unitPrice = parseFloat(item.unit_price);
      // Desconto por item (lapis do PDV): unit_price mantem o preco de tabela
      // do estoque e item_discount (total da linha) traz a diferenca. O total
      // da linha desconta o item_discount, sem nunca ficar negativo.
      const grossLine = parseFloat((qty * unitPrice).toFixed(2));
      const itemDiscount = Math.min(Math.max(parseFloat(item.item_discount || 0), 0), grossLine);
      const lineTotal = parseFloat((grossLine - itemDiscount).toFixed(2));
      subtotal += lineTotal;
      let productName = item.product_name_snapshot || '';
      let costPrice = 0;
      let stockCompanyId = req.params.id;
      // INC-2026-11-18-02: servico (unit 'srv') nao tem saldo. Nunca e barrado
      // por estoque nem gera baixa/stock_movements. So o TIPO decide: item que
      // sai em NFS-e com unit de mercadoria segue controlando estoque.
      let semBaixaDeEstoque = false;
      let kitDaLinha = null;
      if (item.product_id) {
        // 02/11/2026: mesma regra de visibilidade do Estoque (bidirecional no
        // grupo, utils/companyGroup.js). Antes só matriz → filial: a matriz
        // vendia o compartilhado da filial sem achar o produto aqui, e o
        // stock_company_id caía na própria matriz (baixa no lugar errado).
        // Produto compartilhado é UMA linha para o grupo: a baixa vai na
        // linha da dona (stock_company_id), nos dois sentidos.
        const { rows: p } = lido ? { rows: lido.p } : await client.query(
          `SELECT p.name, p.cost_price, p.stock_qty, p.company_id AS stock_company_id, p.unit, p.kit_modo
           FROM products p JOIN companies c ON c.id=$2
           WHERE p.id=$1 AND ${productVisibilityWhere('$2', 'p.')}`,
          [item.product_id, req.params.id]
        );
        if (p.length) {
          produtosVisiveis.add(String(item.product_id));
          productName = productName || p[0].name;
          costPrice = parseFloat(p[0].cost_price || 0);
          stockCompanyId = p[0].stock_company_id;
          semBaixaDeEstoque = ehUnidadeServico(p[0].unit);
          let stockAvailable = parseFloat(p[0].stock_qty);
          let stockLabel = p[0].name;
          if (item.variant_id) {
            const { rows: v } = lido ? { rows: lido.v } : await client.query(
              `SELECT stock_qty, sku_suffix, cost_override, nao_vende FROM product_variants WHERE id=$1 AND product_id=$2`,
              [item.variant_id, item.product_id]
            );
            if (v.length) {
              // 17/12/2026 (Perfumaria fase 0): o tester nao e vendido. So a
              // venda offline passa: ela ja aconteceu no aparelho e a sync
              // nunca recusa venda feita (services/sync/vendaOffline.js, D5);
              // o Caixa ja nao deixa o tester entrar no carrinho.
              if (!offline && apresentacoes.ehTester(v[0])) {
                await client.query('ROLLBACK');
                return res.status(409).json(apresentacoes.corpoNaoVende({
                  product_id: item.product_id, variant_id: item.variant_id,
                }));
              }
              stockAvailable = parseFloat(v[0].stock_qty);
              stockLabel = p[0].name + (v[0].sku_suffix ? ` (${v[0].sku_suffix})` : ' (variante)');
              // unit_cost = COALESCE(v.cost_override, p.cost_price)
              costPrice = apresentacoes.custoDaLinha(p[0].cost_price, v[0].cost_override);
            }
          }
          // 18/12/2026 (Perfumaria fase 2): kit. Nos dois modos a linha leva o
          // kit aberto (nota fiscal). No 'na_hora' o saldo conferido e o "da
          // para montar", o custo e o dos componentes agora e a baixa e dos
          // componentes (services/kits.js), nunca do kit.
          if (!item.variant_id && kits.ehKit(p[0])) {
            kitsDaVenda = kitsDaVenda || new Map();
            const lk = await kits.prepararLinha(client, { kitId: item.product_id, cache: kitsDaVenda });
            kitDaLinha = kits.marcaDoKit(item.product_id, p[0].name, p[0].kit_modo, lk);
            if (kitDaLinha && kitDaLinha.modo === 'na_hora') {
              // Componente arquivado ou que virou tester depois de o kit
              // existir: o kit na hora nao vende (a offline passa: ja aconteceu).
              const recusa = offline ? null : kits.recusaDoKitNaHora(item.product_id, p[0].name, lk);
              if (recusa) {
                await client.query('ROLLBACK');
                return res.status(409).json(recusa);
              }
              stockAvailable = lk.daParaMontar;
              costPrice = lk.custo;
            }
          }
          // Venda de comanda: so o que passa da quantidade pendente na
          // comanda (somando as linhas do mesmo produto) precisa de saldo.
          // Sem comanda: exatamente a conta de sempre (stockAvailable < qty).
          let precisaDeSaldo = qty;
          let isento = false;
          if (isencaoDaComanda && !semBaixaDeEstoque) {
            const chave = `${item.product_id}:${item.variant_id || ''}`;
            const c = consumoDaComanda.get(chave)
              || { product_id: item.product_id, variant_id: item.variant_id || null, nome: stockLabel, saldo: stockAvailable, qtd: 0 };
            c.qtd += Number.isFinite(qty) ? qty : 0;
            consumoDaComanda.set(chave, c);
            precisaDeSaldo = Math.round((c.qtd - (isencaoDaComanda.get(chave) || 0)) * 1000) / 1000;
            isento = precisaDeSaldo <= 0;
          }
          if (!sale_date && !offline && !semBaixaDeEstoque && !isento && stockAvailable < precisaDeSaldo) {
            if (semEstoqueLiberado === undefined) {
              // p-143: com o pdv_settings ja lido na abertura, nao rele.
              semEstoqueLiberado = contexto
                ? lerVendaSemEstoque(contexto.pdvSettings)
                : await vendaSemEstoqueLiberada(client, req.params.id);
            }
            if (!semEstoqueLiberado) {
              await client.query('ROLLBACK');
              return res.status(409).json({
                error: `Estoque insuficiente para "${stockLabel}". Disponivel: ${stockAvailable}`,
                product_id: item.product_id, variant_id: item.variant_id || null,
              });
            }
            // Liberado: a baixa la embaixo nao tem piso, o saldo pode ficar negativo (D5).
          }
        }
      }
      productNames.push(productName);
      enrichedItems.push({ ...item, product_name_snapshot: productName, cost_price: costPrice, item_discount: itemDiscount, line_total: lineTotal, stock_company_id: stockCompanyId, sem_baixa_de_estoque: semBaixaDeEstoque || !!(kitDaLinha && kitDaLinha.modo === 'na_hora'), ...(kitDaLinha ? { _kit: kitDaLinha } : {}) });
    }
    // 18/12/2026 (Perfumaria fase 1, 516): produto vencido. So no modo
    // 'trava' e nunca na venda offline (ja aconteceu) nem na retroativa (o
    // lote nao estava vencido no dia). Com o pdv_settings ja lido (abertura
    // em um envio ou assertCaixaOpenOrAllowed), a loja que nao escolheu
    // 'trava' (o padrao) ou desligou o controle nao vai ao banco; sem ele,
    // uma leitura de companies antes dos lotes. Na venda de
    // comanda so conta o que passa do pendente (o lancado ja foi conferido
    // na comanda).
    if (!offline && !sale_date) {
      const itensDoLote = [];
      // 517: o kit montado na hora vai com a marca (`kit`): a trava confere
      // os componentes, que e de onde sai o estoque.
      const kitDoItem = (it) => (it && it._kit && it._kit.modo === 'na_hora' ? it._kit : null);
      if (consumoDaComanda) {
        const kitsDaComanda = new Map();
        for (const it of enrichedItems) {
          if (kitDoItem(it) && !it.variant_id) kitsDaComanda.set(String(it.product_id), it._kit);
        }
        for (const [chave, c] of consumoDaComanda) {
          const q = Math.round((c.qtd - ((isencaoDaComanda && isencaoDaComanda.get(chave)) || 0)) * 1000) / 1000;
          if (q > 0) {
            const kit = c.variant_id ? null : (kitsDaComanda.get(String(c.product_id)) || null);
            itensDoLote.push({ product_id: c.product_id, variant_id: c.variant_id, quantidade: q, ...(kit ? { kit } : {}) });
          }
        }
      } else {
        for (const it of enrichedItems) {
          const kit = kitDoItem(it);
          if (!it.product_id || (it.sem_baixa_de_estoque && !kit) || !produtosVisiveis.has(String(it.product_id))) continue;
          itensDoLote.push({ product_id: it.product_id, variant_id: it.variant_id || null, quantidade: parseFloat(it.quantity), ...(kit ? { kit } : {}) });
        }
      }
      const vencido = await lotes.checarVencidoNaVenda(client, {
        companyId: req.params.id,
        itens: itensDoLote,
        pdvSettings: contexto ? (contexto.pdvSettings || {}) : settingsDaFila,
      });
      if (vencido) {
        await client.query('ROLLBACK');
        return res.status(409).json(vencido);
      }
    }
    // Salao: o que a baixa desta venda de comanda deixa negativo. `faltou` =
    // o que saiu alem do saldo positivo que havia.
    const avisosEstoque = [];
    if (consumoDaComanda) {
      for (const c of consumoDaComanda.values()) {
        const saldo = Number.isFinite(c.saldo) ? c.saldo : 0;
        if (saldo - c.qtd < 0) {
          avisosEstoque.push({
            product_id: c.product_id,
            variant_id: c.variant_id,
            nome: c.nome,
            faltou: Math.round((c.qtd - Math.max(saldo, 0)) * 1000) / 1000,
          });
        }
      }
    }
    timing.etapa('itens_validacao');
    // Cupom e desconto manual SOMAM. O PDV mostra `subtotal - manual - cupom`
    // na tela e manda os dois campos no mesmo body; enquanto isto aqui era
    // if/else-if, o backend descartava o desconto manual em silencio e gravava
    // um total MAIOR que o combinado com o cliente -- sobra no fechamento de
    // caixa na venda a vista, e debito a maior no crediario.
    let couponDiscount = 0;
    let manualDiscount = 0;
    let couponId = null;
    let couponCodeUsed = null;
    if (coupon_code) {
      const upperCode = String(coupon_code).toUpperCase().trim();
      const { rows: coupons } = await client.query(
        `SELECT c.*, cust.name AS owner_name
           FROM coupons c
           LEFT JOIN customers cust ON cust.id = c.customer_id
          WHERE c.company_id=$1 AND c.code=$2 AND c.is_active=true`,
        [req.params.id, upperCode]
      );
      if (!coupons.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Cupom nao encontrado' }); }
      const coupon = coupons[0];
      const couponOwner = checkCouponOwner(coupon, customerId);
      if (!couponOwner.ok) { await client.query('ROLLBACK'); return res.status(400).json({ error: couponOwner.error, code: couponOwner.code }); }
      if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Cupom expirado' }); }
      if (coupon.max_uses !== null && coupon.current_uses >= coupon.max_uses) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Cupom esgotado' }); }
      if (coupon.min_order_value > 0 && subtotal < parseFloat(coupon.min_order_value)) { await client.query('ROLLBACK'); return res.status(400).json({ error: `Valor minimo: R$ ${Number(coupon.min_order_value).toFixed(2).replace('.',',')}` }); }
      couponDiscount = coupon.discount_type === 'percent'
        ? Math.round(subtotal * parseFloat(coupon.discount_value) / 100 * 100) / 100
        : Math.min(parseFloat(coupon.discount_value), subtotal);
      couponId = coupon.id;
      couponCodeUsed = upperCode;
    }
    const manualDiscountResult = resolveManualDiscount(req.body, subtotal);
    if (manualDiscountResult.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: manualDiscountResult.error, code: 'INVALID_MANUAL_DISCOUNT' });
    }
    manualDiscount = manualDiscountResult.amount;
    // Teto no subtotal: a soma nunca pode produzir total negativo. O front ja
    // faz Math.max(0, ...) na tela -- aqui e a mesma regra do outro lado.
    const discountAmt = Math.min(
      parseFloat((couponDiscount + manualDiscount).toFixed(2)),
      subtotal
    );
    const totalAmount = parseFloat((subtotal - discountAmt).toFixed(2));
    if (employee_id) {
      // p-141: a leitura dos produtos ja trouxe se a vendedora e da empresa.
      const empCheck = (leitura && leitura.vendedora !== undefined)
        ? (leitura.vendedora ? [{ id: employee_id }] : [])
        : (await client.query(
          `SELECT id FROM employees WHERE id=$1 AND company_id=$2`, [employee_id, req.params.id]
        )).rows;
      if (!empCheck.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Funcionario nao encontrado nesta empresa' }); }
    }
    // F2: no sinal o saldo e DERIVADO do total calculado aqui no servidor,
    // nunca de um valor mandado pelo cliente -- assim `sinal + saldo = total`
    // por construcao. Sem piso de sinal (decisao de produto): so 0 < sinal < total.
    let creditAmount;
    // B5a: os valores da conclusao do pedido (o sinal vem do servidor).
    let valoresDoPedido = null;
    if (pedidoDaVenda) {
      valoresDoPedido = pedidoSaleHooks.valoresDaConclusao({
        pedido: pedidoDaVenda, totalAmount, payment_method, payments, customerId,
      });
      creditAmount = valoresDoPedido.creditAmount;
    } else if (opts.signalSale) {
      if (!(signalAmount > 0) || signalAmount >= totalAmount) {
        await client.query('ROLLBACK');
        return res.status(422).json({
          error: `O sinal deve ser maior que zero e menor que o total da venda (R$ ${fmt(totalAmount)}).`,
          code: 'SINAL_INVALIDO',
          total_amount: totalAmount,
          sinal: signalAmount,
        });
      }
      creditAmount = parseFloat((totalAmount - signalAmount).toFixed(2));
      // p-205: parcela de zero centavo nunca quitaria (o FIFO pula parcela sem
      // valor) e ficaria "em aberto" para sempre no carne.
      if (signalInstallments > 1 && Math.floor((creditAmount / signalInstallments) * 100) < 1) {
        await client.query('ROLLBACK');
        return res.status(422).json({
          error: `O saldo (R$ ${fmt(creditAmount)}) nao da ${signalInstallments} parcelas. Use menos parcelas.`,
          code: 'SALDO_INSTALLMENTS_INVALIDO',
        });
      }
    } else {
      const rawCreditAmount = calcCreditAmount({ payment_method, payments, totalAmount });
      // ap-12c: no crediário suspenso (offline sem cliente) o valor a prazo
      // continua fora do caixa e da receita; só não vira lançamento.
      creditAmount = (rawCreditAmount > 0 && (customerId || crediarioSuspenso)) ? rawCreditAmount : 0;
    }
    // INC-2026-11-17-03: o credito a favor da cliente (troca, devolucao, sobra
    // de pagamento) abate a venda como forma de pagamento 'credito_cliente'.
    // A venda continua pelo valor cheio; o que entra hoje (sale_payments e a
    // receita pdv-sale) e so o resto. Sem a forma no corpo, creditoUsado e 0
    // e nada aqui consulta o banco: a venda e a de sempre.
    // B5a: na conclusao do pedido o credito (e o dinheiro) pagam o SALDO: o
    // sinal ja entrou. Venda comum: aPagarHoje e o totalAmount de sempre.
    const aPagarHoje = valoresDoPedido ? valoresDoPedido.saldo : totalAmount;
    // 532: a compra paga com vale-presente. Trava a linha do vale e confere
    // saldo, loja e validade. Vem antes do credito da cliente, que paga so o
    // que o vale nao cobriu.
    let usoDoVale = { total: 0, itens: [] };
    if (valesUsados.length) {
      usoDoVale = await valePresente.conferirUso(client, {
        companyId: req.params.id, userId: req.user?.id || null, usos: valesUsados,
        aPagar: parseFloat((aPagarHoje - creditAmount).toFixed(2)),
      });
    }
    const comVale = valorDosVales > 0 || usoDoVale.total > 0;
    const creditoPedido = creditoDaCliente.valorPedido({ payment_method, payments, totalAmount: aPagarHoje });
    let creditoUsado = 0;
    let creditoSaldoAntes = 0;
    let creditoConferido = null;
    if (creditoPedido > 0) {
      creditoConferido = await creditoDaCliente.conferir(client, {
        companyId: req.params.id, customerId, amount: creditoPedido,
        // 532: o vale usado ja pagou a parte dele, e a soma dos pagamentos com
        // vale na venda e conferida logo abaixo.
        totalAmount: comVale ? parseFloat((aPagarHoje - usoDoVale.total).toFixed(2)) : aPagarHoje,
        crediarioAmount: creditAmount, payments: comVale ? null : payments, signalSale: !!opts.signalSale,
      });
      creditoUsado = creditoConferido.amount;
      creditoSaldoAntes = creditoConferido.saldoAntes;
    }
    // J (17/11, aprovado pelo Caio): crediario de quem tem credito de troca ou
    // devolucao sobrando e recusado ate o credito ser usado. So consulta quando
    // a venda vai no crediario (e nao e venda com sinal).
    if (creditAmount > 0 && !opts.signalSale && !crediarioSuspenso) {
      try {
        await creditoDaCliente.exigirCreditoAntesDoCrediario(client, {
          companyId: req.params.id, customerId, crediarioAmount: creditAmount,
          restante: creditoConferido ? parseFloat((creditoConferido.saldoAntes - creditoUsado).toFixed(2)) : undefined,
        });
      } catch (e) {
        // ap-12c (D6): a venda offline já aconteceu; crédito a favor que o
        // aparelho não usou vira pendência, não recusa.
        if (!(offline && e && e.code === 'CREDITO_ANTES_DO_CREDIARIO')) throw e;
        offline.pendencias = offline.pendencias || [];
        offline.pendencias.push({
          tipo: 'CREDITO_A_FAVOR_NAO_USADO', customer_id: String(customerId),
          saldo_a_favor: e.extra ? e.extra.saldo_a_favor : null, valor_crediario: creditAmount,
        });
      }
    }
    const cashAmount = parseFloat((aPagarHoje - creditAmount - creditoUsado - usoDoVale.total).toFixed(2));
    // 532: com vale na venda, o dinheiro de hoje tem de fechar com o que falta
    // dos produtos + os vales vendidos. O que pagou os vales sai da lista
    // (dinheiro, Pix, cartao, nesta ordem) e vai em vale_presente_pagamentos;
    // sale_payments fica com o total dos produtos, que e o que a nota leva.
    // Sem vale: a lista e a do corpo, intocada.
    let pagamentosDaVenda = payments;
    let pagamentosDosVales = [];
    if (comVale) {
      const lista = Array.isArray(payments) && payments.length > 0
        ? valePresente.dinheiroDeHoje(payments)
        : valePresente.dinheiroDeHoje([{ method: (payment_method || 'dinheiro').toLowerCase(), value: cashAmount + valorDosVales }]);
      const hoje = parseFloat(lista.reduce((soma, p) => soma + p.amount, 0).toFixed(2));
      const falta = parseFloat((cashAmount + valorDosVales).toFixed(2));
      if (cashAmount < -0.01 || hoje < valorDosVales - 0.01) {
        throw valePresente.erro(422, 'VALE_PAGO_EM_DINHEIRO', 'O vale-presente é pago em dinheiro, Pix ou cartão.', { falta_pagar: falta });
      }
      if (Math.abs(hoje - falta) > 0.01) {
        throw valePresente.erro(422, 'VALE_PAGAMENTOS_NAO_BATEM',
          `Os pagamentos não fecham com o que falta pagar (R$ ${falta.toFixed(2).replace('.', ',')}).`, { falta_pagar: falta });
      }
      const partes = valePresente.separarPagamentos(lista, valorDosVales);
      pagamentosDosVales = partes.dosVales;
      pagamentosDaVenda = partes.daVenda.map((p) => ({ method: p.method, value: p.amount }));
    }
    // Revisao da Celia (17/11): o credito de TROCA ja saiu como despesa
    // ("Troca - Devolucao") quando nasceu, entao a parte da venda paga com ele
    // entra na receita pdv-sale. O de devolucao do crediario nao saiu (so
    // abateu divida): fica fora, como o sinal. sale_payments e o caixa seguem
    // so com o dinheiro de hoje (cashAmount). Sem credito: receitaAmount = cashAmount.
    // 532: a parte paga com vale-presente ENTRA na receita: o vale nao foi
    // receita quando foi vendido (parecer fiscal de 22/12/2026, secao 2).
    const receitaAmount = creditoConferido || usoDoVale.total > 0
      ? parseFloat((cashAmount + (creditoConferido ? creditoConferido.naReceita : 0) + usoDoVale.total).toFixed(2))
      : cashAmount;
    timing.etapa('cupom_vendedora');
    // tq-15: com chave, ela entra no MESMO INSERT (o indice unico parcial da
    // 390 e a garantia final). Sem chave, o SQL e o de sempre.
    const idemCol = idemKey ? ',idempotency_key' : '';
    const idemVal = idemKey ? `,$${sale_date ? 13 : 12}` : '';
    // ap-12a: a venda offline nasce com o id do aparelho (sale_id, a chave de
    // idempotência) e com created_at = feito_em, a hora real da venda. O
    // sale_date que vem junto é só a data dela em São Paulo (receita, carnê,
    // taxa da maquininha caem no mesmo dia que a venda — armadilha 6).
    const { rows: sales } = await client.query(
      offline
        ? `INSERT INTO sales (company_id,customer_id,seller_id,employee_id,seller_name,total_amount,discount_amount,payment_method,notes,coupon_id,coupon_code,status,id,created_at,feito_em,sync_device_id${idemCol})
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed',$12,$13::timestamptz,$14::timestamptz,$15${idemKey ? ',$16' : ''}) RETURNING *`
        : sale_date
        ? `INSERT INTO sales (company_id,customer_id,seller_id,employee_id,seller_name,total_amount,discount_amount,payment_method,notes,coupon_id,coupon_code,status,created_at${idemCol})
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed',$12::date + INTERVAL '3 hours'${idemVal}) RETURNING *`
        : `INSERT INTO sales (company_id,customer_id,seller_id,employee_id,seller_name,total_amount,discount_amount,payment_method,notes,coupon_id,coupon_code,status${idemCol})
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'completed'${idemVal}) RETURNING *`,
      [
        // 532: venda so de vale-presente nao conta como compra da cliente
        // (total_purchases, ultima compra): quem comprou fica em
        // vales_presente.comprador_id.
        req.params.id, (soVale ? null : customerId)||null,
        seller_id||req.user?.id||null, employee_id||null, seller_name||null,
        totalAmount, discountAmt,
        payment_method||(payments?.[0]?.method)||'dinheiro',
        notes||null, couponId, couponCodeUsed,
        ...(offline
          // ap-30: a venda da fila também guarda a chave (= sale_id). Uma
          // tentativa online com a mesma chave que chegar DEPOIS acha esta
          // venda e não grava outra.
          ? [offline.saleId, offline.criadoEm, offline.feitoEm, offline.deviceId, ...(idemKey ? [idemKey] : [])]
          : [...(sale_date ? [sale_date] : []), ...(idemKey ? [idemKey] : [])]),
      ]
    );
    const sale = sales[0];

    // K1 (18/08/2026): prazo prometido de entrega. UPDATE separado em vez de
    // entrar no INSERT por dois motivos -- o INSERT ja tem parametros
    // condicionais por causa do sale_date, e a coluna pode faltar em deploy
    // parcial, onde o 42703 e absorvido sem derrubar a venda.
    //
    // Opcional de proposito: sem prazo combinado a venda segue igual e o card
    // do Kanban usa a idade do pedido, como sempre fez.
    const promisedDate = String(req.body?.promised_date || '').trim();
    if (promisedDate && isValidISODate(promisedDate)) {
      try {
        await client.query(
          `UPDATE sales SET promised_date = $1::date WHERE id = $2 AND company_id = $3`,
          [promisedDate, sale.id, req.params.id]
        );
        sale.promised_date = promisedDate;
      } catch (e) {
        if (e.code !== '42703') throw e;
      }
    }

    // 10/11/2026 (migration 440): o tomador da NFS-e fica NA VENDA, dentro
    // desta transacao -- sobrevive se o processo cair entre o COMMIT e o
    // agendamento da emissao. SAVEPOINT: sem a 440 a venda segue igual.
    if (nfseTomador.tomador) {
      await nfseAutomaticaRepo.gravarTomadorDaVenda(client, {
        companyId: req.params.id, saleId: sale.id, tomador: nfseTomador.tomador,
      });
    }

    // 09/11/2026: retrato do endereco na venda + cadastro do cliente.
    if (entrega) {
      const retrato = await entregaDaVenda.gravarEntrega(client, {
        companyId: req.params.id, saleId: sale.id, customerId, entrega,
      });
      if (retrato) sale.delivery_address = retrato;
    }
    timing.etapa('insert_venda');

    // p-92 (migration 428): preco_lista ("De") e em_promocao de cada item,
    // pela regra do preco efetivo no relogio do servidor. So grava: o
    // unit_price e os totais continuam os que o app mandou. Venda com data
    // retroativa fica sem marcacao (NULL = nao sabemos). Base sem as colunas:
    // null aqui e o INSERT e o de sempre (services/vendaNaPromocao.js).
    // p-141: no caminho novo a marcacao ja veio com a leitura dos produtos
    // (mesma conta, vendaNaPromocao.marcacaoDoItem).
    let marcacoes;
    // ap-12a: na venda offline o "De" e a promoção são os que o aparelho viu
    // na hora (null = base sem as colunas da 428).
    if (offline) marcacoes = offline.marcacoes || null;
    else if (sale_date) marcacoes = null;
    else if (leitura) marcacoes = comPromocao ? enrichedItems.map((_, idx) => leitura.porItem[idx]?.marcacao || vendaNaPromocao.NULO) : null;
    else marcacoes = await vendaNaPromocao.marcarItens((sql, params) => client.query(sql, params), enrichedItems, { visiveis: produtosVisiveis });
    // p-142: sale_items, baixa do estoque, stock_movements, contador da
    // vendedora e uso do cupom num comando so. Devolve os itens ja no formato
    // da resposta (p-143). null = o caso pede o laco de sempre (nada gravado).
    const itensGravados = soVale ? [] : rapido
      ? await vendaRapida.gravarItens(client, {
        saleId: sale.id, companyId: req.params.id, itens: enrichedItems, marcacoes,
        employeeId: employee_id || null, totalAmount, couponId,
      })
      : null;
    if (!itensGravados) {
    for (const [idx, item] of enrichedItems.entries()) {
      const marca = marcacoes ? marcacoes[idx] : null;
      await client.query(
        marca
          ? `INSERT INTO sale_items (sale_id,product_id,variant_id,quantity,unit_price,unit_cost,discount,total_price,product_name_snapshot,preco_lista,em_promocao)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`
          : `INSERT INTO sale_items (sale_id,product_id,variant_id,quantity,unit_price,unit_cost,discount,total_price,product_name_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [sale.id, item.product_id||null, item.variant_id||null,
         item.quantity, item.unit_price, item.cost_price,
         item.item_discount||0, item.line_total, item.product_name_snapshot,
         ...(marca ? [marca.preco_lista, marca.em_promocao] : [])]
      );
      if (item.product_id && !item.sem_baixa_de_estoque) {
        // ap-12b: na venda offline a baixa devolve o saldo que ficou, para a
        // pendência ESTOQUE_NEGATIVO (services/sync/vendaOffline.js). Sem
        // `offline` o SQL é exatamente o de sempre.
        const depois = offline ? ' RETURNING stock_qty' : '';
        let baixa;
        if (item.variant_id) {
          // A variante só baixa se o produto dela é o validado acima, na
          // empresa dona (mesma trava do produto sem variante): variante de
          // produto fora do grupo não mexe em estoque.
          baixa = await client.query(
            `UPDATE product_variants SET stock_qty=stock_qty-$1,updated_at=NOW()
             WHERE id=$2 AND product_id IN (SELECT id FROM products WHERE id=$3 AND company_id=$4)${depois}`,
            [item.quantity, item.variant_id, item.product_id, item.stock_company_id]
          );
        } else {
          baixa = await client.query(`UPDATE products SET stock_qty=stock_qty-$1,updated_at=NOW() WHERE id=$2 AND company_id=$3${depois}`, [item.quantity, item.product_id, item.stock_company_id]);
        }
        if (offline && baixa && baixa.rows && baixa.rows.length) {
          offline.baixas = offline.baixas || [];
          offline.baixas.push({
            product_id: String(item.product_id), variant_id: item.variant_id ? String(item.variant_id) : null,
            nome: item.product_name_snapshot || null,
            quantidade: Number(item.quantity), saldo_depois: Number(baixa.rows[0].stock_qty),
          });
        }
        await client.query(
          `INSERT INTO stock_movements (product_id,company_id,type,quantity,reference_id,reference_type,notes)
           VALUES ($1,$2,'out',$3,$4,'sale','Venda PDV') ON CONFLICT DO NOTHING`,
          [item.product_id, item.stock_company_id, item.quantity, sale.id]
        );
      }
    }
    // NOTA (29/05/2026): metricas do cliente (total_purchases/total_spent) sao
    // mantidas pelo trigger trg_sale_update_customer (migration 137). NAO fazer
    // UPDATE customers aqui -- duplicaria a contagem (trigger + codigo = 2x).
    if (employee_id) {
      await client.query(
        `UPDATE employees SET total_sales=COALESCE(total_sales,0)+1,
           total_revenue=COALESCE(total_revenue,0)+$1, updated_at=NOW()
         WHERE id=$2 AND company_id=$3`,
        [totalAmount, employee_id, req.params.id]
      );
    }
    if (couponId) {
      await client.query(`UPDATE coupons SET current_uses=current_uses+1,updated_at=NOW() WHERE id=$1`, [couponId]);
    }
    }
    // 18/12/2026 (Perfumaria fase 2): kit aberto e baixa dos componentes do
    // 'na_hora'. Venda sem kit: nada (nenhuma ida ao banco).
    if (kitsDaVenda) {
      const baixasDeKit = await kits.registrarKitsDaVenda(client, { itens: enrichedItems, saleId: sale.id });
      if (offline && baixasDeKit.length) offline.baixas = (offline.baixas || []).concat(baixasDeKit);
    }
    timing.etapa('itens_estoque');

    // F1 (29/05/2026): crediario atomico DENTRO da transacao principal.
    // createCreditSale grava debit + A Receber + agenda parcelas (se installments>1).
    // Erro aqui REVERTE a venda (comportamento correto).
    // Hub F1.4.1: createCreditSale barra bloqueio MANUAL (status=blocked) lancando
    //   erro com .statusCode=422 / .code='CUSTOMER_BLOCKED' -> propagado abaixo no
    //   catch. Score NUNCA bloqueia: vira creditSaleResult.warnings[].
    //
    // 10/10/2026 -- um carne por compra. A venda no crediario passa a nascer
    // num carne proprio ("Compra de DD/MM"), com o debito e as parcelas dela.
    // Antes nenhuma venda do Caixa caia em carne: tudo ia para "Sem carne".
    //   - body.credit_account_id: a lojista escolheu JUNTAR a venda a um carne
    //     que ja existe (fluxo de unificar). Ai nao nasce carne novo; o debito
    //     ja entra no carne escolhido. Carne de outro cliente/loja ou fechado
    //     e erro explicito (422), nunca troca silenciosa.
    //   - sem o campo: carne novo. Se a criacao falhar (schema antigo, erro
    //     qualquer) a venda SEGUE sem carne -- ver carneAuto.withSavepoint.
    //   - venda com sinal (Studio) fica fora: o saldo da encomenda e baixado
    //     pelo card do pedido (applyPayment com saleId), nao e fiado de ficha.
    let creditSaleResult = null;
    let creditAccount = null; // { id, name, created }
    if (creditAmount > 0 && !opts.signalSale && !crediarioSuspenso) {
      const chosenAccountId = req.body?.credit_account_id || null;
      if (chosenAccountId) {
        const acc = await carneAuto.findCustomerCarne(client, {
          companyId: req.params.id, customerId, accountId: chosenAccountId,
        });
        if (acc === null || (acc && acc.status !== 'open')) {
          await client.query('ROLLBACK');
          return res.status(422).json({
            error: acc ? 'Este carne ja foi fechado. Escolha outro ou venda em carne novo.'
                       : 'Carne nao encontrado para este cliente.',
            code: acc ? 'CREDIT_ACCOUNT_CLOSED' : 'CREDIT_ACCOUNT_NOT_FOUND',
          });
        }
        // undefined = nao deu para conferir (tabela ausente): segue sem carne.
        if (acc) creditAccount = { id: acc.id, name: acc.name, created: false };
      } else {
        const novo = await carneAuto.createAutoCarne(client, {
          companyId: req.params.id, customerId, prefix: 'Compra', date: sale_date || null,
        });
        if (novo) creditAccount = { id: novo.id, name: novo.name, created: true };
      }
    }
    if (creditAmount > 0 && !crediarioSuspenso) {
      creditSaleResult = await createCreditSale(client, {
        companyId:    req.params.id,
        customerId,
        saleId:       sale.id,
        amount:       creditAmount,
        accountId:    creditAccount ? creditAccount.id : null,
        // F2: o saldo do sinal e sempre 1x na data combinada, com juros ZERO
        // explicito -- e reserva, nao financiamento. Sem o 0 explicito o saldo
        // herdaria o juros do crediario da empresa (ver ledger.js).
        // p-205: com saldo_installments > 1 o saldo vira N parcelas, a 1a na
        // data combinada e as outras de 30 em 30 dias (dias corridos, nao o
        // periodo do crediario da loja), sempre com juros zero. Com 1, os
        // parametros sao os de sempre (periodo null: nada muda na gravacao).
        installments: opts.signalSale ? signalInstallments : parseInt(req.body?.installments || 1),
        firstDueDate: opts.signalSale ? signalDueDate : (req.body?.first_due_date || null),
        // ap-12c: venda offline com juros_pct leva a taxa que o aparelho
        // mostrou à cliente (null = a da loja, como online).
        interestRate: opts.signalSale ? 0 : (offline && offline.jurosCrediario != null ? offline.jurosCrediario : undefined),
        ...(opts.signalSale && signalInstallments > 1 ? { periodUnit: 'day', periodCount: 30 } : {}),
        // Venda com sinal nao e fiado: bloqueio de credito do cliente nao
        // pode derrubar uma venda em que a lojista ja recebeu o sinal.
        // ap-12c (D6): na venda offline nem o bloqueio nem o teto de
        // parcelas da loja recusam; viram pendência (vendaOffline.js).
        enforceCreditBlock: !opts.signalSale && !offline,
        respeitarMaximoDaLoja: !offline,
        productNames,
        createdBy:    req.user?.id || null,
      });
    }
    // INC-2026-11-17-03: baixa do credito da cliente, presa a venda (o
    // cancelamento da venda apaga o debito e o credito volta para a ficha).
    if (creditoUsado > 0) {
      await creditoDaCliente.baixar(client, {
        companyId: req.params.id, customerId, saleId: sale.id, saleNumber: sale.sale_number,
        deTroca: creditoConferido.deTroca, deDevolucao: creditoConferido.deDevolucao,
        createdBy: req.user?.id || null,
      });
    }
    if (offline) offline.crediario = creditSaleResult;
    timing.etapa('crediario');

    let activeSessaoId = null;
    if (offline) {
      // ap-12a: a sessão ligada ao sessao_local_id do aparelho, nunca a que
      // está aberta na hora em que a venda chega (null = sem sessão).
      activeSessaoId = offline.sessaoId || null;
    } else if (contexto) {
      // p-143: a sessao aberta ja foi lida na abertura da transacao.
      activeSessaoId = contexto.sessaoId;
    } else {
    try {
      const sessRes = await client.query(
        `SELECT id FROM caixa_sessoes WHERE company_id=$1 AND status='aberta' LIMIT 1`,
        [req.params.id]
      );
      activeSessaoId = sessRes?.rows?.[0]?.id || null;
    } catch (sessErr) {}
    }
    // Base da taxa da maquininha: acumulada a partir dos sale_payments que
    // realmente entraram, cada forma na sua aliquota. 'pix' entra na base
    // sempre; so vira taxa se a empresa preencheu card_fee_pix_pct.
    const cardBase = { cartao: 0, debito: 0, pix: 0 };
    if (rapido) {
      // p-143: as mesmas linhas de sale_payments e a mesma receita, num
      // comando so. As regras (quem entra, em que ordem, base da taxa, texto
      // do lancamento) sao as do bloco de sempre, logo abaixo.
      const pagamentos = [];
      if (Array.isArray(pagamentosDaVenda) && pagamentosDaVenda.length > 0) {
        for (const p of pagamentosDaVenda) {
          const m = (p.method || '').toLowerCase();
          if (m === 'crediario' || m === creditoDaCliente.METODO) continue;
          const amt = parseFloat(p.value ?? p.amount ?? 0);
          if (amt <= 0) continue;
          pagamentos.push({ method: p.method, amount: amt });
          if (m === 'cartao' || m === 'debito' || m === 'pix') cardBase[m] += amt;
        }
      } else if (cashAmount > 0) {
        const fallbackMethod = (payment_method || 'dinheiro').toLowerCase();
        if (fallbackMethod !== 'crediario') {
          pagamentos.push({ method: fallbackMethod, amount: cashAmount });
          if (fallbackMethod === 'cartao' || fallbackMethod === 'debito' || fallbackMethod === 'pix') {
            cardBase[fallbackMethod] += cashAmount;
          }
        }
      }
      let receita = null;
      if (receitaAmount > 0) {
        const itemsSummary = productNames.slice(0, 3).join(', ');
        let payLabel = payment_method || 'dinheiro';
        if (Array.isArray(payments) && payments.length > 0) {
          const nonCredit = payments.find(p => !['crediario', creditoDaCliente.METODO, ...(cashAmount > 0 ? [valePresente.METODO] : [])].includes((p.method || '').toLowerCase()));
          if (nonCredit) payLabel = nonCredit.method;
        }
        payLabel = valePresente.nomeNaDescricao(payLabel);
        receita = {
          amount: receitaAmount,
          description: sale_date
            ? `Venda (retroativa) - ${itemsSummary} (${payLabel})`
            : `Venda PDV - ${itemsSummary} (${payLabel})`,
          createdBy: req.user?.id || null,
          idempotencyKey: 'pdv-sale-' + sale.id,
          saleDate: sale_date || null,
          spDateNow: SP_DATE_NOW,
        };
      }
      await vendaRapida.gravarPagamentos(client, {
        saleId: sale.id, companyId: req.params.id, sessaoId: activeSessaoId, pagamentos, receita,
      });
    } else {
    if (Array.isArray(pagamentosDaVenda) && pagamentosDaVenda.length > 0) {
      for (const p of pagamentosDaVenda) {
        const m = (p.method || '').toLowerCase();
        if (m === 'crediario' || m === creditoDaCliente.METODO) continue;
        const amt = parseFloat(p.value ?? p.amount ?? 0);
        if (amt <= 0) continue;
        await client.query(
          `INSERT INTO sale_payments (sale_id,company_id,method,amount,sessao_id)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [sale.id, req.params.id, p.method, amt, activeSessaoId]
        );
        if (m === 'cartao' || m === 'debito' || m === 'pix') cardBase[m] += amt;
      }
    } else if (cashAmount > 0) {
      const fallbackMethod = (payment_method || 'dinheiro').toLowerCase();
      if (fallbackMethod !== 'crediario') {
        await client.query(
          `INSERT INTO sale_payments (sale_id,company_id,method,amount,sessao_id)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [sale.id, req.params.id, fallbackMethod, cashAmount, activeSessaoId]
        );
        if (fallbackMethod === 'cartao' || fallbackMethod === 'debito' || fallbackMethod === 'pix') {
          cardBase[fallbackMethod] += cashAmount;
        }
      }
    }
    if (receitaAmount > 0) {
      const itemsSummary = productNames.slice(0, 3).join(', ');
      let payLabel = payment_method || 'dinheiro';
      if (Array.isArray(payments) && payments.length > 0) {
        const nonCredit = payments.find(p => !['crediario', creditoDaCliente.METODO, ...(cashAmount > 0 ? [valePresente.METODO] : [])].includes((p.method || '').toLowerCase()));
        if (nonCredit) payLabel = nonCredit.method;
      }
      payLabel = valePresente.nomeNaDescricao(payLabel);
      const txDesc = offline
        ? `Venda offline - ${itemsSummary} (${payLabel})`
        : sale_date
        ? `Venda (retroativa) - ${itemsSummary} (${payLabel})`
        : `Venda PDV - ${itemsSummary} (${payLabel})`;
      const dueDateExpr = sale_date ? `$6::date` : SP_DATE_NOW;
      const txParams = [req.params.id, receitaAmount, txDesc, req.user?.id||null, 'pdv-sale-'+sale.id];
      if (sale_date) txParams.push(sale_date);
      await client.query(
        `INSERT INTO transactions
           (company_id,type,status,amount,description,category,due_date,paid_at,created_by,idempotency_key)
         VALUES ($1,'income','confirmed',$2,$3,'Vendas',${dueDateExpr},NOW(),$4,$5)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        txParams
      );
    }
    }

    // 532: os vales vendidos (saldo, forma em que o dinheiro entrou, entrada
    // "Vale-presente vendido") e a baixa dos usados, na MESMA transacao. O
    // cartao que pagou o vale tambem paga a taxa da maquininha.
    let valesCriados = [];
    let valesBaixados = [];
    if (valesVendidos.length) {
      let settingsDoVale = contexto ? contexto.pdvSettings : settingsDaFila;
      if (settingsDoVale === undefined) {
        settingsDoVale = (await client.query('SELECT pdv_settings FROM companies WHERE id = $1', [req.params.id])).rows[0]?.pdv_settings;
      }
      const configDoVale = valePresente.configDaLoja(settingsDoVale);
      if (!configDoVale.ligado) {
        throw valePresente.erro(422, 'VALE_PRESENTE_DESLIGADO', 'A venda de vale-presente está desligada nas Configurações do Caixa.');
      }
      valesCriados = await valePresente.gravarVendidos(client, {
        companyId: req.params.id, userId: req.user?.id || null, sale, vendidos: valesVendidos,
        pagamentos: pagamentosDosVales, sessaoId: activeSessaoId, compradorId: customerId,
        validadeMeses: configDoVale.validadeMeses, soVale, dataDaVenda: sale_date || null,
      });
      for (const p of pagamentosDosVales) {
        const m = String(p.method).toLowerCase();
        if (m === 'cartao' || m === 'debito' || m === 'pix') cardBase[m] += p.amount;
      }
      if (soVale) productNames.push('Vale-presente');
    }
    if (usoDoVale.total > 0) {
      valesBaixados = await valePresente.gravarUso(client, {
        companyId: req.params.id, userId: req.user?.id || null, saleId: sale.id, uso: usoDoVale,
      });
    }

    // Taxa da maquininha: despesa propria, logo apos a receita da venda.
    // Fica DENTRO da transacao -- a despesa nasce e morre junto com a venda.
    const cardFee = await insertCardFeeExpense(client, {
      companyId:    req.params.id,
      saleId:       sale.id,
      cardBase,
      createdBy:    req.user?.id || null,
      saleDate:     sale_date || null,
      itemsSummary: productNames.slice(0, 3).join(', '),
      // p-143: pdv_settings ja lido na abertura (undefined = le la, como sempre).
      pdvSettings:  contexto ? contexto.pdvSettings : undefined,
    });
    timing.dado({ caixa_sessao: !!activeSessaoId, taxa_maquininha: !!cardFee });
    timing.etapa('pagamento_financeiro');

    // Matcon M1: venda que nasceu de um orcamento (body.quote_id) grava o
    // vinculo e cria a 1a entrega. Sem quote_id nao faz nada. Erro aqui
    // (orcamento de outra loja, ja convertido) reverte a venda inteira.
    const matconResult = await matconSaleHooks.afterSaleInsert(client, {
      companyId: req.params.id,
      sale,
      body: req.body,
      userId: req.user?.id || null,
    });
    if (matconResult) sale.quote_id = matconResult.quote_id;

    // Comandas (368): venda que cobra uma comanda (body.comanda_id) fecha a
    // comanda aqui dentro. Sem comanda_id nao faz nada. Comanda ja fechada ou
    // de outra loja reverte a venda inteira (cobrar duas vezes e pior).
    const comandaResult = await comandaSaleHooks.afterSaleInsert(client, {
      companyId: req.params.id,
      sale,
      body: req.body,
    });
    if (comandaResult) {
      sale.comanda_id = comandaResult.comanda_id;
      sale.comanda_number = comandaResult.comanda_number;
      // 392 (tc-04): cobranca parcial — a comanda continua aberta com o resto.
      if (comandaResult.comanda_open) sale.comanda_open = true;
    }
    // 21/12/2026 (qa-me-01): ordem de servico posta no carrinho (body.
    // service_order_ids) fica com sale_id = esta venda; entregar segue
    // opcional. Sem o campo nao faz nada. Ordem ja cobrada em outra venda
    // reverte a venda inteira (offline nunca: so fica sem vinculo).
    const ordensResult = await ordemDaVendaHooks.afterSaleInsert(client, {
      companyId: req.params.id, sale, body: req.body, offline: !!offline,
    });
    if (ordensResult) sale.service_order_ids = ordensResult.service_order_ids;
    // C11: pecas da condicional viram cobradas e a condicional encerra se nao sobrou peca fora.
    let condResumo = null;
    if (condCtx) {
      condResumo = await condicionalVenda.gravar(client, { companyId: req.params.id, userId: req.user?.id || null, sale, ctx: condCtx });
    }

    // B5a: o pedido vira 'delivered' com a venda, a venda leva o order_id e a
    // conta a receber vai a 'cancelled' (quitada pela venda). Sem pedido,
    // nada.
    const pedidoResult = pedidoDaVenda
      ? await pedidoSaleHooks.afterSaleInsert(client, {
        companyId: req.params.id, sale, pedido: pedidoDaVenda, valores: valoresDoPedido,
      })
      : null;
    timing.etapa('ganchos');

    // ap-12a: o registro da operação (sync_ops) entra na MESMA transação da
    // venda: ou as duas existem, ou nenhuma.
    if (offline && offline.antesDoCommit) await offline.antesDoCommit(client, sale);

    await client.query('COMMIT');
    timing.dado({ sale_id: sale.id });
    timing.etapa('commit');

    // 13/10/2026: a primeira venda dispara o trial do self-service
    // (services/trialRegra). Sem await e sem lancar: nunca atrasa nem derruba
    // a venda.
    Promise.resolve().then(() => iniciarTrialPelaPrimeiraVenda(req.params.id)).catch(() => {});
    // 17/10/2026 (t2-04): a primeira venda avança o passo do cadastro
    // ('venda'). Mesmo molde: sem await, sem lançar, em memória depois da 1ª.
    avancarSemEsperar(req.params.id, 'venda');
    // 04/11/2026: aviso no celular de quem cuida do dinheiro (dono, acesso
    // total, Financeiro), nunca de quem passou a venda. Sai DEPOIS da
    // resposta (setImmediate): o aviso faz as suas consultas e nunca entra
    // entre a venda e o recibo. A repetição por Idempotency-Key não chega
    // aqui. Venda que nasceu de orçamento do Matcon avisa também "orçamento
    // aprovado", uma vez por orçamento (aceite pelo link cai na dedupe).
    const avisoDaVenda = {
      id: sale.id, company_id: req.params.id,
      total: valorDosVales > 0 ? parseFloat((Number(sale.total_amount) + valorDosVales).toFixed(2)) : sale.total_amount,
      sale_number: sale.sale_number, payment_method: sale.payment_method,
      customer_id: sale.customer_id,
    };
    const quoteDaVenda = matconResult && matconResult.quote_id ? matconResult.quote_id : null;
    const quemVendeu = req.user?.id || null;
    setImmediate(() => {
      lojaEvents.emit('loja_venda_realizada', avisoDaVenda, { exceto: quemVendeu });
      if (quoteDaVenda) {
        lojaEvents.emit('loja_orcamento_aprovado', {
          id: quoteDaVenda, company_id: req.params.id, vertical: 'matcon', origem: 'venda',
        }, { exceto: quemVendeu });
      }
    });
    // 10/11/2026 (migration 438): venda com servico emite a NFS-e sozinha
    // (services/nfseAutomatica). So agenda (setImmediate), nunca lanca:
    // com NFSE_AUTOMATICA_ENABLED desligada nao faz nem uma consulta.
    // nfse_tomador da venda (440) vai junto, em memoria.
    // ap-12a: a venda offline não emite nota por aqui (D3; ap-38b).
    // 532: vender vale-presente nao e prestar servico: sem nota.
    if (!offline && !soVale) nfseAutomatica.aoFinalizarVenda({ companyId: req.params.id, saleId: sale.id, tomador: nfseTomador.tomador });

    // p-143: os itens da resposta vieram do comando que os gravou (mesmas
    // colunas da releitura, na ordem do carrinho). Sem eles, rele como sempre.
    const saleItems = itensGravados || (await timing.foraDaTransacao(db.query(
      `SELECT si.*, p.name AS product_name FROM sale_items si
       LEFT JOIN products p ON p.id=si.product_id WHERE si.sale_id=$1`, [sale.id]
    ))).rows;
    let creditInfo = null;
    if (creditAmount > 0 && !crediarioSuspenso) {
      const { rows: bal } = await timing.foraDaTransacao(db.query(
        `SELECT balance FROM customer_credit_balances WHERE customer_id=$1 AND company_id=$2`,
        [customerId, req.params.id]
      ));
      creditInfo = {
        debited: creditAmount,
        new_balance: parseFloat(bal[0]?.balance || 0),
        // Hub F1.4.1: aviso de score NAO-impeditivo (vazio quando nao ha aviso).
        warnings: creditSaleResult?.warnings || [],
        // 10/10/2026: carne em que a venda entrou (null = sem carne).
        // account_created=false quando a lojista juntou a um carne existente.
        account_id:      creditAccount ? creditAccount.id : null,
        account_name:    creditAccount ? creditAccount.name : null,
        account_created: creditAccount ? creditAccount.created : false,
        installments:    creditSaleResult?.schedule || [],
      };
    }
    const corpo = {
      sale: { ...sale, items: saleItems },
      coupon_applied: couponCodeUsed ? { code: couponCodeUsed, discount: discountAmt } : null,
      credit: creditInfo,
      // Taxa da maquininha lancada (null quando o toggle esta desligado,
      // nao houve cartao na venda ou a aliquota e zero).
      card_fee: cardFee,
      // F2: o que o PDV do Studio precisa mostrar no comprovante do sinal.
      signal: opts.signalSale ? {
        amount:           signalAmount,
        method:           signalMethod,
        balance:          creditAmount,
        balance_due_date: signalDueDate,
        customer_id:      customerId,
        installment:      creditSaleResult?.schedule?.[0] || null,
        // p-205: a agenda inteira (1 item quando o saldo e 1x).
        installments:     creditSaleResult?.schedule || [],
      } : undefined,
      receipt_url: `/companies/${req.params.id}/print/receipt/${sale.id}`,
      // K3 (18/08/2026): URL de acompanhamento, pronta pro app colar na
      // mensagem do cliente. O token vem do RETURNING * do INSERT -- e
      // gerado por DEFAULT no banco (migration 286), entao ja chega aqui
      // sem consulta extra. null enquanto a migration nao rodou.
      track_url: sale.tracker_token
        ? `${urlPublicaDoApp()}/acompanhar/${sale.tracker_token}`
        : null,
      // Matcon M1: so aparece quando a venda veio de um orcamento.
      ...(matconResult ? { matcon: matconResult } : {}),
      // C11: so aparece quando a venda cobrou pecas de uma condicional.
      ...(condResumo ? { condicional: condResumo } : {}),
      // INC-2026-11-17-03: so aparece quando a venda usou credito da cliente.
      ...(creditoUsado > 0 ? {
        credito_cliente: {
          usado: creditoUsado,
          saldo_antes: creditoSaldoAntes,
          saldo_depois: parseFloat((creditoSaldoAntes - creditoUsado).toFixed(2)),
        },
      } : {}),
      // 532: so aparece quando a venda vendeu ou usou vale-presente.
      ...(comVale ? { vale_presente: { vendidos: valesCriados, usados: valesBaixados } } : {}),
      // B5a: so aparece quando a venda concluiu um pedido do balcao.
      ...(pedidoResult ? { pedido: pedidoResult } : {}),
      // Salao (16/12/2026): so aparece na venda de comanda que deixou saldo
      // negativo (a venda passou mesmo assim).
      ...(avisosEstoque.length ? { avisos_estoque: avisosEstoque } : {}),
    };
    // tq-15: a repeticao da mesma chave devolve este mesmo corpo.
    if (idemKey) vendaIdempotente.guardarResposta({ companyId: req.params.id, saleId: sale.id, corpo });
    res.status(201).json(corpo);
    timing.etapa('resposta');
  } catch (e) {
    await client.query('ROLLBACK');
    // ap-12a: o /sync/push precisa do erro cru (23505 no sales_pkey = mesma
    // venda chegando duas vezes) para responder por operação.
    if (offline) offline.erro = e;
    // tq-15: outra requisicao com a mesma chave gravou primeiro (o indice
    // unico barrou esta): devolve a venda dela.
    if (idemKey && vendaIdempotente.ehColisaoDaChave(e)) {
      try {
        const respondeu = await vendaIdempotente.responderRepeticao(res, { companyId: req.params.id, key: idemKey, itens: items, valorDosVales });
        if (respondeu) return;
      } catch (replayErr) {
        console.error('[PDV] Repeticao da venda idempotente falhou:', replayErr.message);
      }
      return res.status(500).json({ error: 'Erro ao registrar venda' });
    }
    // Hub F1.4.1: bloqueio MANUAL e o UNICO impeditivo. createCreditSale lanca
    // erro com .statusCode=422 / .code='CUSTOMER_BLOCKED' -> propaga 422 (nao 500).
    if (e && e.statusCode === 422 && e.code === 'CUSTOMER_BLOCKED') {
      return res.status(422).json({
        error: e.message,
        code: 'CUSTOMER_BLOCKED',
        reason: e.reason || null,
      });
    }
    // F2: resolveInlineCustomer sinaliza 404 CUSTOMER_NOT_FOUND /
    // 422 SINAL_REQUIRES_CUSTOMER do mesmo jeito -- propaga em vez de virar 500.
    if (e && e.statusCode && e.code) {
      return res.status(e.statusCode).json({ error: e.message, code: e.code, ...(e.extra || {}) });
    }
    // ap-12a: a mesma venda offline chegando de novo (sales_pkey) não é erro.
    if (!(offline && e && e.code === '23505')) console.error('[PDV] Erro ao registrar venda:', e.message);
    res.status(500).json({ error: 'Erro ao registrar venda' });
  } finally {
    conexao.release();
    // p-140: depois da resposta e da conexao devolvida; nunca lanca.
    timing.emitir(res);
  }
}

router.post('/sale', (req, res) => handleSale(req, res));

// ===== POST /sale-com-sinal =====
// F2 (17/08/2026) -- venda com sinal. A lojista fecha a venda recebendo parte
// agora e o restante numa data combinada. Motivador: Sheid Mania (camisas
// personalizadas), onde a venda fecha na entrega mas o sinal entra hoje.
//
// Body:
//   items[]         -- igual ao POST /sale
//   sinal           -- { method: dinheiro|pix|cartao|debito, amount }
//   saldo_due_date  -- 'YYYY-MM-DD', vencimento do saldo
//   saldo_installments -- opcional (p-205), 1 a 24; padrao 1. Com N, o saldo
//                      vira N parcelas: a 1a em saldo_due_date, as outras de
//                      30 em 30 dias, juros zero.
//   customer_id     -- opcional; sem ele, find-or-create por
//   customer        -- { name, phone, cpf_cnpj }
//   ...demais campos do POST /sale (discount, coupon, seller, notes, sale_date)
//
// Numa transacao so (a do handleSale):
//   1. sales pelo valor CHEIO -- a NFC-e sai aqui, na conclusao
//   2. sale_payments do sinal na forma escolhida -> entra no caixa hoje
//   3. createCreditSale do saldo: 1x (ou N, p-205), na data combinada, juros 0
//      -> debit + A Receber pending + parcela(s) 1/N (regua de cobranca e Pix)
//
// O estorno do sinal sai pelo cancelamento na aba Vendas, que ja apaga a
// transacao pdv-sale-<id>, os sale_payments e reverte o crediario.
router.post('/sale-com-sinal', async (req, res) => {
  const b = req.body || {};
  if (!b.items?.length) return res.status(400).json({ error: 'items obrigatorio' });

  const sinal  = b.sinal || {};
  const amount = parseFloat(sinal.amount ?? sinal.value ?? 0);
  const method = String(sinal.method || '').toLowerCase();

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(422).json({
      error: 'Informe o valor do sinal.',
      code: 'SINAL_INVALIDO',
    });
  }
  if (!SIGNAL_METHODS.includes(method)) {
    return res.status(422).json({
      error: `Forma de pagamento do sinal invalida. Use: ${SIGNAL_METHODS.join(', ')}.`,
      code: 'SINAL_METHOD_INVALIDO',
    });
  }
  const dueDate = String(b.saldo_due_date || '').trim();
  if (!isValidISODate(dueDate)) {
    return res.status(422).json({
      error: 'Informe a data de vencimento do saldo no formato YYYY-MM-DD.',
      code: 'SALDO_DUE_DATE_INVALIDA',
    });
  }

  // p-205 (23/11/2026, OS de otica): `saldo_installments` divide o saldo em N
  // parcelas no crediario (1a na data combinada, as outras de 30 em 30 dias).
  // Ausente = 1, a venda com sinal de sempre. Inteiro de 1 a 24: acima disso
  // nao e "saldo do oculos", e financiamento, e vai pelo crediario normal.
  let saldoInstallments = 1;
  if (b.saldo_installments !== undefined && b.saldo_installments !== null && b.saldo_installments !== '') {
    const n = Number(b.saldo_installments);
    if (!Number.isInteger(n) || n < 1 || n > SALDO_INSTALLMENTS_MAX) {
      return res.status(422).json({
        error: `Parcelas do saldo: informe um numero inteiro de 1 a ${SALDO_INSTALLMENTS_MAX}.`,
        code: 'SALDO_INSTALLMENTS_INVALIDO',
      });
    }
    saldoInstallments = n;
  }

  // Mesmo idioma do POST /troca -> trocaV2.handle: normaliza o body pro
  // formato que o handleSale ja entende e delega. O sinal vira o UNICO
  // sale_payments; o saldo o handleSale deriva de total - sinal.
  req.body = {
    ...b,
    sinal: { method, amount },
    saldo_due_date: dueDate,
    saldo_installments: saldoInstallments,
    payments: [{ method, value: amount }],
    payment_method: b.payment_method || 'sinal',
  };
  return handleSale(req, res, { signalSale: true });
});

// ===== GET /sale/:saleId =====
// ===== GET /clientes/:cid/credito =====
// INC-2026-11-17-03: saldo a favor da cliente NESTA loja, para o Caixa
// mostrar e abater na venda. Mora no /pdv (e nao no /credit, que exige o
// plano Negocio): o credito de troca existe em qualquer plano e com o
// crediario desligado. Cliente de outro dono: 404, como na venda.
router.get('/clientes/:cid/credito', async (req, res) => {
  try {
    const uuidOk = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(req.params.cid || ''));
    const found = uuidOk ? await findOwnerScopedCustomer(db, req.params.id, req.params.cid) : null;
    if (!found) return res.status(404).json({ ...CUSTOMER_NOT_FOUND_BODY });
    let saldo = 0;
    try {
      saldo = await creditoDaCliente.saldoAFavor(db, { companyId: req.params.id, customerId: req.params.cid });
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }
    res.json({ customer_id: req.params.cid, saldo_a_favor: saldo });
  } catch (e) {
    console.error('[PDV] credito da cliente:', e.message);
    res.status(500).json({ error: 'Erro ao buscar o credito da cliente' });
  }
});

// ===== GET /vale-presente/:codigo =====
// 532 (22/12/2026): consulta do vale-presente antes de usar, NESTA loja. Aceita
// o codigo como foi digitado ou bipado. Os motivos de recusa sao os mesmos que
// a venda usa: 404 VALE_NAO_ENCONTRADO, 409 VALE_DE_OUTRA_LOJA (com o nome da
// loja, so do mesmo dono), 409 VALE_SEM_SALDO, 429 VALE_MUITAS_TENTATIVAS.
// Vencido responde 200 com `vencido: true`: a loja decide se aceita.
router.get('/vale-presente/:codigo', async (req, res) => {
  try {
    if (!(await valePresente.disponivel(db))) throw valePresente.INDISPONIVEL();
    const vale = await valePresente.buscar(db, {
      companyId: req.params.id, codigo: req.params.codigo, userId: req.user?.id || null,
    });
    res.set('Cache-Control', 'no-store');
    res.json({ vale_presente: valePresente.paraResposta(vale) });
  } catch (e) {
    if (e.statusCode) return res.status(e.statusCode).json({ error: e.message, code: e.code, ...(e.extra || {}) });
    console.error('[PDV] consulta do vale-presente:', e.message);
    res.status(500).json({ error: 'Erro ao consultar o vale-presente' });
  }
});

router.get('/sale/:saleId', async (req, res) => {
  try {
    // Matcon M1: has_pending_delivery vem no MESMO SELECT (sondagem da
    // tabela em cache — sem ida extra ao banco em regime).
    const comMatcon = await matconSaleHooks.tabelasMatconExistem(db);
    const { rows } = await db.query(
      `SELECT s.*, u.full_name AS user_seller_name, c.name AS customer_name, e.name AS employee_name,
              ${matconSaleHooks.pendingDeliverySelect(comMatcon)}
       FROM sales s LEFT JOIN users u ON u.id=s.seller_id LEFT JOIN customers c ON c.id=s.customer_id
       LEFT JOIN employees e ON e.id=s.employee_id
       WHERE s.id=$1 AND s.company_id=$2`,
      [req.params.saleId, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Venda nao encontrada' });
    const { rows: items } = await db.query(
      `SELECT si.*, COALESCE(p.name, si.product_name_snapshot) AS product_name
       FROM sale_items si LEFT JOIN products p ON p.id=si.product_id WHERE si.sale_id=$1`,
      [req.params.saleId]
    );
    // Auditoria 12/06: refunded_quantity por item -- fonte: troca_returned_items
    // (mesma guarda anti-dupla-devolucao do motor de devolucao B4 e da troca),
    // ignorando trocas/devolucoes canceladas. Defensivo 42P01 (deploy parcial).
    const refundedByItem = {};
    try {
      const { rows: refRows } = await db.query(
        `SELECT tri.original_sale_item_id, COALESCE(SUM(tri.quantity),0) AS refunded
           FROM troca_returned_items tri
           JOIN sales ts ON ts.id = tri.troca_sale_id
          WHERE tri.original_sale_id = $1
            AND COALESCE(ts.status,'completed') != 'cancelled'
          GROUP BY tri.original_sale_item_id`,
        [req.params.saleId]
      );
      for (const r of refRows) refundedByItem[r.original_sale_item_id] = parseFloat(r.refunded) || 0;
    } catch (refErr) {
      if (refErr.code !== '42P01' && refErr.code !== '42703') throw refErr;
    }
    res.json({
      ...rows[0],
      has_pending_delivery: rows[0].has_pending_delivery === true,
      items: items.map(it => ({ ...it, refunded_quantity: refundedByItem[it.id] || 0 })),
    });
  } catch (e) { res.status(500).json({ error: 'Erro ao buscar venda' }); }
});

// ===== GET /sales =====
router.get('/sales', async (req, res) => {
  const { date, limit=50, offset=0, include_cancelled, product_barcode, date_from, date_to, status } = req.query;
  const cond = ['s.company_id=$1'];
  const vals = [req.params.id];
  let i = 2;
  if (date) { cond.push(`${SP_DATE_COL('s.created_at')}=$${i++}`); vals.push(date); }
  if (date_from) { cond.push(`s.created_at>=$${i++}`); vals.push(date_from); }
  if (date_to)   { cond.push(`s.created_at<=$${i++}`); vals.push(date_to); }
  if (status === 'active') cond.push("s.status!='cancelled'");
  else if (!include_cancelled) cond.push("s.status!='cancelled'");
  if (product_barcode) {
    cond.push(`EXISTS (SELECT 1 FROM sale_items si2 JOIN products p2 ON p2.id=si2.product_id
      WHERE si2.sale_id=s.id AND p2.barcode=$${i})`);
    vals.push(product_barcode); i++;
  }
  try {
    // As duas sondagens em paralelo (ambas em cache na maioria das vezes).
    const [withSaleNumber, comMatcon] = await Promise.all([
      hasSaleNumberColumn(db),
      matconSaleHooks.tabelasMatconExistem(db),
    ]);
    const { rows } = await db.query(
      `SELECT s.id, ${saleNumberSelect(withSaleNumber)}, s.total_amount, s.discount_amount,
              s.payment_method, s.coupon_code, s.status,
              s.seller_name, s.created_at,
              ${matconSaleHooks.pendingDeliverySelect(comMatcon)},
              u.full_name AS user_seller_name, c.name AS customer_name, c.cpf_cnpj,
              e.name AS employee_name, COUNT(si.id) AS items_count
       FROM sales s LEFT JOIN users u ON u.id=s.seller_id LEFT JOIN customers c ON c.id=s.customer_id
       LEFT JOIN employees e ON e.id=s.employee_id LEFT JOIN sale_items si ON si.sale_id=s.id
       WHERE ${cond.join(' AND ')} GROUP BY s.id,u.full_name,c.name,c.cpf_cnpj,e.name
       ORDER BY s.created_at DESC LIMIT $${i} OFFSET $${i+1}`,
      [...vals, limit, offset]
    );
    res.json({ sales: rows.map(r => ({ ...r, has_pending_delivery: r.has_pending_delivery === true })) });
  } catch (e) { res.status(500).json({ error: 'Erro ao listar vendas' }); }
});

// ===== GET /summary =====
router.get('/summary', async (req, res) => {
  const date = req.query.date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  try {
    const { rows } = await db.query(
      `SELECT COUNT(*) AS total_sales, COALESCE(SUM(total_amount),0) AS gross_revenue,
              COALESCE(SUM(discount_amount),0) AS total_discounts,
              ROUND(AVG(total_amount)::NUMERIC,2) AS avg_ticket,
              json_object_agg(payment_method, cnt) AS by_payment_method
       FROM (SELECT s.total_amount, s.discount_amount, s.payment_method,
                    COUNT(*) OVER (PARTITION BY s.payment_method) AS cnt
             FROM sales s WHERE s.company_id=$1 AND ${SP_DATE_COL('s.created_at')}=$2
               AND COALESCE(s.type, 'sale') <> 'vale_presente'
               AND s.status!='cancelled') sub`,
      [req.params.id, date]
    );
    res.json({ date, ...rows[0] });
  } catch (e) { res.status(500).json({ error: 'Erro ao buscar resumo' }); }
});

// ===== GET /employee-ranking =====
router.get('/employee-ranking', async (req, res) => {
  const { period='30d' } = req.query;
  const days = period==='7d' ? 7 : period==='90d' ? 90 : 30;
  try {
    const { rows } = await db.query(
      `SELECT e.id, e.name, e.role,
              COUNT(s.id) AS sales_count,
              COALESCE(SUM(s.total_amount),0) AS total_revenue,
              ROUND(COALESCE(AVG(s.total_amount),0)::NUMERIC,2) AS avg_ticket,
              MAX(s.created_at) AS last_sale_at
       FROM employees e
       LEFT JOIN sales s ON s.employee_id=e.id
         AND s.created_at>=NOW()-INTERVAL '${days} days' AND s.status!='cancelled'
         AND COALESCE(s.type, 'sale') <> 'vale_presente'
       WHERE e.company_id=$1 AND e.status='active'
       GROUP BY e.id,e.name,e.role ORDER BY total_revenue DESC`,
      [req.params.id]
    );
    res.json({ period, employees: rows });
  } catch (e) { res.status(500).json({ error: 'Erro ao buscar ranking' }); }
});

// ===== DELETE /sale/:saleId =====
router.delete('/sale/:saleId', async (req, res) => {
  const client = await db.connect();
  let resposta = null;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, customer_id, employee_id, total_amount, coupon_id, status, type,
              to_jsonb(sales)->>'order_id' AS order_id
       FROM sales WHERE id=$1 AND company_id=$2`,
      [req.params.saleId, req.params.id]
    );
    if (!rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Venda nao encontrada' }); }
    const sale = rows[0];
    if (sale.status === 'cancelled') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Esta venda ja foi cancelada' }); }
    // B5a (revisao da Celia): a venda que concluiu um pedido nao se cancela
    // por aqui (o pedido ficaria entregue e o sinal sem destino). B5b reabre.
    const recusaDoPedido = pedidoSaleHooks.recusaDoCancelamento(sale.order_id);
    if (recusaDoPedido) { await client.query('ROLLBACK'); return res.status(409).json(recusaDoPedido); }
    // 22/12/2026: a mesma recusa de POST /sales/:id/cancel. Com devolucao ou
    // troca ativa, cancelar repunha de novo o item ja devolvido.
    if (sale.type !== 'troca' && sale.type !== 'devolucao') {
      const ativas = await activeReturnsOf(client, { companyId: req.params.id, saleId: req.params.saleId });
      if (ativas.length) { await client.query('ROLLBACK'); return res.status(409).json(recusaPorDevolucaoAtiva(ativas)); }
    }
    // 532: vale vendido so se estorna com o saldo intacto; o vale usado nesta
    // compra recebe o saldo de volta.
    const valeDesfeito = await valePresente.desfazerDaVenda(client, {
      companyId: req.params.id, saleId: req.params.saleId, userId: req.user?.id || null,
    });
    // C11: condicional -> itens ANTES do estoque (a ordem da venda; evita deadlock).
    const condCtx = await condicionalVenda.travarAoCancelar(client, { companyId: req.params.id, saleId: req.params.saleId });
    const { rows: items } = await client.query(
      `SELECT si.product_id, si.variant_id, si.quantity, si.product_name_snapshot,
              COALESCE(p.company_id,$2) AS stock_company_id, p.kit_modo
       FROM sale_items si LEFT JOIN products p ON p.id=si.product_id WHERE si.sale_id=$1`,
      [req.params.saleId, req.params.id]
    );
    // 18/12/2026 (Perfumaria fase 2): kit vendido na hora devolve os
    // componentes que saíram (services/kits.js), nunca o kit.
    const kitsDevolvidos = items.some((i) => i.kit_modo)
      ? await kits.devolverComponentes(client, { referenceId: req.params.saleId })
      : new Set();
    for (const item of items) {
      if (!item.product_id) continue;
      if (!item.variant_id && kitsDevolvidos.has(String(item.product_id))) continue;
      const qty = parseFloat(item.quantity);
      const stockCompanyId = item.stock_company_id || req.params.id;
      if (item.variant_id) {
        await client.query(`UPDATE product_variants SET stock_qty=stock_qty+$1,updated_at=NOW() WHERE id=$2`, [qty, item.variant_id]);
      } else {
        await client.query(`UPDATE products SET stock_qty=stock_qty+$1,updated_at=NOW() WHERE id=$2 AND company_id=$3`, [qty, item.product_id, stockCompanyId]);
      }
      await client.query(
        `INSERT INTO stock_movements (product_id,company_id,type,quantity,reference_id,reference_type,notes)
         VALUES ($1,$2,'in',$3,$4,'sale_cancel',$5)`,
        [item.product_id, stockCompanyId, qty, req.params.saleId, 'Cancelamento - '+(item.product_name_snapshot||'Produto')]
      );
    }
    // NOTA (29/05/2026): metricas do cliente sao recalculadas pelo trigger
    // trg_sale_update_customer (migration 137) ao mudar status para cancelled.
    // NAO fazer UPDATE customers manual aqui -- o trigger ja cuida (e o UPDATE
    // manual duplicava/dessincronizava a contagem).
    // 532: a venda so de vale nunca somou no contador da vendedora.
    if (sale.employee_id && sale.type !== valePresente.TIPO_DA_VENDA) {
      await client.query(
        `UPDATE employees SET total_sales=GREATEST(0,COALESCE(total_sales,0)-1),
           total_revenue=GREATEST(0,COALESCE(total_revenue,0)-$1), updated_at=NOW()
         WHERE id=$2 AND company_id=$3`,
        [sale.total_amount, sale.employee_id, req.params.id]
      );
    }
    if (sale.coupon_id) {
      await client.query(`UPDATE coupons SET current_uses=GREATEST(0,current_uses-1),updated_at=NOW() WHERE id=$1`, [sale.coupon_id]);
    }
    // Reverte a parte de caixa (venda a vista): transacao pdv-sale-<id>.
    // 17/08/2026: a taxa da maquininha (pdv-card-fee-<id>) sai JUNTO. Sem
    // isso, cancelar a venda deixava a despesa orfa: a receita sumia e o
    // custo ficava -- prejuizo fantasma no fechamento.
    await client.query(
      `DELETE FROM transactions WHERE idempotency_key = ANY($1) AND company_id=$2`,
      [['pdv-sale-'+req.params.saleId, CARD_FEE_KEY(req.params.saleId)], req.params.id]
    );
    // C2-BE (auditoria 11/06): reverte o crediario via cancelCreditSale, que
    // remove o debit, a A Receber exata, OS -rest- de pagamento parcial (antes
    // orfaos como "A Receber" eterno), cancela as parcelas e recalcula credit_used.
    // Defensivo a deploy parcial (42P01/42703).
    try {
      await cancelCreditSale(client, { companyId: req.params.id, saleId: req.params.saleId });
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }
    await client.query(
      `UPDATE sales SET status='cancelled', cancelled_at=NOW(), cancelled_by=$1,
         notes=CONCAT(COALESCE(notes,''),' [CANCELADA]'), updated_at=NOW() WHERE id=$2`,
      [req.user?.id||null, req.params.saleId]
    );
    // Matcon M1: entregas da venda saem da esteira; o orcamento volta a
    // poder virar pedido. Venda sem Matcon: so a sondagem da tabela.
    await matconSaleHooks.afterSaleCancel(client, { companyId: req.params.id, saleId: req.params.saleId });
    // Comandas (368): a comanda que esta venda fechou volta a ficar aberta.
    await comandaSaleHooks.afterSaleCancel(client, { companyId: req.params.id, saleId: req.params.saleId });
    // qa-me-01: a ordem ainda nao entregue perde o vinculo e volta ao Caixa.
    await ordemDaVendaHooks.afterSaleCancel(client, { companyId: req.params.id, saleId: req.params.saleId });
    // C11: as pecas da condicional voltam a 'ficou' sem venda; a condicional reabre.
    await condicionalVenda.voltarAoCancelar(client, { companyId: req.params.id, saleId: req.params.saleId, userId: req.user?.id || null, ctx: condCtx });
    await client.query('COMMIT');
    resposta = { ok: true, cancelled: req.params.saleId, items_restored: items.filter(i => i.product_id).length, amount_reversed: parseFloat(sale.total_amount), ...(valeDesfeito ? { vale_presente: valeDesfeito } : {}) };
  } catch (e) {
    await client.query('ROLLBACK');
    if (e && e.isRefundError) return res.status(e.status).json(e.body);
    return res.status(500).json({ error: 'Erro ao cancelar venda' });
  } finally { client.release(); }
  // 25/11/2026 (RA-10): Pix pelo Recebe da venda, DEPOIS de devolver a
  // conexão (a chamada à Asaas não segura o pool). Aguardando → cancelado na
  // Asaas; já pago → marcado para a lojista (nunca estorna). Flag desligada:
  // null sem tocar o banco, e a resposta fica a de sempre. Nunca lança.
  const recebePix = await recebeVendaPix.depoisDeCancelarVendaSemFalhar(req.params.id, req.params.saleId, req.user?.id);
  res.json({ ...resposta, ...(recebePix ? { recebe_pix: recebePix } : {}) });
});

// ===== POST /troca =====
router.post('/troca', async (req, res) => {
  const b = req.body || {};
  // 27/10/2026: original_digital_order_ids[] (pedido da loja online) tambem e v2.
  if (Array.isArray(b.original_sale_ids) || Array.isArray(b.original_digital_order_ids)) return trocaV2.handle(req, res);
  if (!b.original_sale_id) return res.status(400).json({ error: 'original_sale_id obrigatorio' });
  const returned = Array.isArray(b.returned_items) ? b.returned_items : [];
  const resolvedReturned = await Promise.all(
    returned.map(async (r) => {
      if (r.original_sale_item_id) return r;
      try {
        const { rows } = await db.query(
          `SELECT id FROM sale_items WHERE sale_id=$1 AND product_id=$2
           AND ($3::uuid IS NULL OR variant_id=$3) ORDER BY id LIMIT 1`,
          [b.original_sale_id, r.product_id, r.variant_id||null]
        );
        return { ...r, original_sale_item_id: rows[0]?.id||null };
      } catch (_) { return { ...r, original_sale_item_id: null }; }
    })
  );
  console.warn('[troca] payload v1 adaptado para v2', { companyId: req.params.id, sale: b.original_sale_id });
  req.body = {
    original_sale_ids: [b.original_sale_id],
    returned_items: resolvedReturned.map((r) => ({
      original_sale_id: b.original_sale_id,
      original_sale_item_id: r.original_sale_item_id,
      product_id: r.product_id, variant_id: r.variant_id||null,
      quantity: r.quantity, unit_price: r.unit_price,
      product_name_snapshot: r.product_name_snapshot,
    })),
    new_items: Array.isArray(b.new_items) ? b.new_items : [],
    payment_method_legacy: b.payment_method||'dinheiro',
    customer_id: b.customer_id, employee_id: b.employee_id,
    seller_name: b.seller_name, nfce_strategy: b.nfce_strategy||'none',
    customer_address: b.customer_address, idempotency_key: b.idempotency_key,
    // 29/10/2026: desconto da troca (mesmo contrato do POST /sale). Os
    // new_items ja passam inteiros, com o item_discount do lapis.
    discount_type: b.discount_type, discount_value: b.discount_value,
    discount_amount: b.discount_amount, discount_pct: b.discount_pct,
  };
  return trocaV2.handle(req, res);
});

// ===== POST /troca/:trocaSaleId/reemitir-fiscal =====
router.post('/troca/:trocaSaleId/reemitir-fiscal', async (req, res) => {
  const { trocaSaleId } = req.params;
  try {
    const avulsos = ncmsDosAvulsos(req.body && req.body.ncm_avulsos);
    if (avulsos.recusa) return res.status(avulsos.recusa.status).json(avulsos.recusa.body);
    const { rows: emissions } = await db.query(
      `SELECT id, company_id, sale_id, tipo, status, notes
         FROM nfce_emissions
        WHERE sale_id=$1 AND tipo='nfe_devolucao' AND status IN ('falha','pendente','rejeitada','erro')
        ORDER BY created_at`,
      [trocaSaleId]
    );
    if (!emissions.length) return res.json({ success: true, fiscal: { per_origin: [] }, message: 'Nenhuma emissao pendente.' });
    const perOrigin = [];
    for (const em of emissions) {
      const r = await trocaV2.reemitirEmissao(em, avulsos);
      perOrigin.push({ origin_sale_id: r.origin_sale_id, strategy: 'devolucao_55', status: r.status, chave_acesso: r.chave_acesso, error: r.error, produtos: r.produtos, nfce_id: em.id });
    }
    return res.json({ success: true, fiscal: { per_origin: perOrigin } });
  } catch (e) {
    console.error('[PDV] reemitir-fiscal error:', e.message);
    return res.status(500).json({ error: 'Erro ao reemitir notas fiscais' });
  }
});

// ===== GET /sales-for-troca =====
// 19/06/2026: removido o filtro type='sale' -> uma troca nao-cancelada agora e
// origem elegivel (cliente troca de novo um item recebido em troca anterior).
// origin_type/is_troca_origin alimentam o aviso na UI.
// 12/11/2026: cada venda traz `vale_troca_prazo_dias` -- o prazo do vale-troca
// da loja QUE VENDEU (pdv_settings.vale_troca_prazo_dias, 1-365, ausente = 30).
// No grupo multi-CNPJ a venda pode ser de outra filial, e o app nao le o
// pdv_settings dela. Campo novo, nada renomeado; pedido da loja online nao traz.
// 17/11/2026 (b-troca-prazo-nfce): cada venda traz a previa fiscal da troca
// (nfce_troca_estrategia 'cancel_reissue' | 'devolucao_55' | 'none',
// nfce_cancelavel_ate, nfce_prazo_minutos, nfce_uf, nfce_authorized_at) com o
// MESMO prazo por UF que o POST /troca usa. Campos novos; nada renomeado.
// 19/11/2026 (INC-2026-11-19-01): cada item traz `valor_pago_unit` e
// `valor_pago_total` -- o que a cliente pagou (total da linha com o lapis,
// menos o rateio do desconto da venda, a mesma regra que o POST /troca grava,
// services/valorPagoNaTroca.js). A venda traz `discount_amount`. Campos
// novos; nada renomeado.
function comPreviaFiscal(r) {
  Object.assign(r, previaFiscalDaTroca(r.has_nfce ? r.nfce_da_troca : null));
  delete r.nfce_da_troca;
  comValorPago(r, r.discount_amount);
  return r;
}

// 532: quanto da venda volta para um vale-presente se ela for devolvida (e
// para qual), para a tela nao oferecer dinheiro ou Pix nessa parte. Campo novo,
// so na venda paga com vale; falha aqui nunca derruba a busca.
async function comValePresente(rows) {
  if (!rows.length) return;
  try {
    const volta = await valePresente.voltaPorVenda(db, rows.map((r) => r.id));
    for (const r of rows) {
      const v = volta.get(String(r.id));
      if (v) r.vale_presente_devolve = v;
    }
  } catch (e) {
    console.error('[PDV] vale-presente na busca da troca:', e.message);
  }
}

/** "545" -> 545; qualquer outra coisa (hex, letras, 0, mais de 9 dígitos) -> null. */
function numeroDaVenda(txt) {
  const t = String(txt == null ? '' : txt).trim();
  if (!/^\d{1,9}$/.test(t)) return null;
  const n = parseInt(t, 10);
  return n > 0 ? n : null;
}

router.get('/sales-for-troca', async (req, res) => {
  const { q, customer_id, order_number, nfce_chave, days=90, limit=50 } = req.query;
  const winDays = Math.max(1, Math.min(parseInt(days,10)||90, 365));
  const lim = Math.max(1, Math.min(parseInt(limit,10)||50, 200));
  const cond = [
    "s.status!='cancelled'",
    // 532: a venda so de vale-presente nao tem peca para devolver.
    "COALESCE(s.type,'sale')<>'vale_presente'",
    `s.created_at>=NOW()-INTERVAL '${winDays} days'`,
    `(s.company_id=$1 OR EXISTS (
       SELECT 1 FROM companies c2 WHERE c2.id=s.company_id
         AND COALESCE(NULLIF(c2.billing_owner_company_id,c2.id),c2.id)
           =COALESCE(NULLIF((SELECT billing_owner_company_id FROM companies WHERE id=$1),$1),$1)))`,
  ];
  const vals = [req.params.id];
  let i = 2;
  const temNumero = await hasSaleNumberColumn();
  if (customer_id) { cond.push(`s.customer_id=$${i++}`); vals.push(customer_id); }
  let nfceJoin = '';
  if (nfce_chave && String(nfce_chave).trim()) {
    nfceJoin = `JOIN nfce_emissions ne ON ne.sale_id=s.id AND ne.tipo='nfce' AND ne.status='autorizada'`;
    cond.push(`ne.chave_acesso=$${i++}`); vals.push(String(nfce_chave).trim());
  }
  // 21/12/2026: o número que o cupom imprime ("Venda: #545") é
  // sales.sale_number. Antes, "#545" só casava com um pedaço do id (uuid) e
  // trazia OUTRAS vendas cujo id tinha "545"; "545" ia para o texto livre e
  // não achava nada. Número puro agora casa EXATO com sale_number; o pedaço
  // do id continua valendo para hex e para números longos (6+ dígitos).
  if (order_number && String(order_number).trim()) {
    const num = String(order_number).trim().replace(/^[#vV-]+/,'');
    const n = temNumero ? numeroDaVenda(num) : null;
    if (n != null && num.length < 6) {
      cond.push(`s.sale_number=$${i++}`); vals.push(n);
    } else if (n != null) {
      cond.push(`(s.sale_number=$${i} OR s.id::text ILIKE $${i + 1})`); vals.push(n, '%'+num+'%'); i += 2;
    } else {
      cond.push(`s.id::text ILIKE $${i++}`); vals.push('%'+num+'%');
    }
  }
  if (q && String(q).trim()) {
    const like = `%${String(q).trim()}%`;
    const nq = temNumero ? numeroDaVenda(String(q).trim().replace(/^#/,'')) : null;
    const porNumero = nq != null ? `
      OR s.sale_number=$${i + 1}` : '';
    cond.push(`(LOWER(COALESCE(cust.name,'')) LIKE LOWER($${i})
      OR LOWER(COALESCE(cust.cpf_cnpj,'')) LIKE LOWER($${i})
      OR LOWER(COALESCE(s.seller_name,'')) LIKE LOWER($${i})
      OR EXISTS (SELECT 1 FROM sale_items si2 WHERE si2.sale_id=s.id
        AND LOWER(COALESCE(si2.product_name_snapshot,'')) LIKE LOWER($${i}))${porNumero})`);
    vals.push(like); i++;
    if (nq != null) { vals.push(nq); i++; }
  }
  try {
    const { rows } = await db.query(
      `SELECT s.id, s.total_amount, s.discount_amount, s.payment_method, s.status, s.created_at,
              ${temNumero ? 's.sale_number,' : ''}
              s.company_id, COALESCE(comp.trade_name,comp.legal_name) AS company_name,
              s.customer_id, cust.name AS customer_name, cust.cpf_cnpj,
              s.seller_id, s.seller_name,
              (s.company_id!=$1) AS is_cross_filial,
              COALESCE(s.type,'sale') AS origin_type,
              (COALESCE(s.type,'sale')='troca') AS is_troca_origin,
              EXISTS (SELECT 1 FROM nfce_emissions nf WHERE nf.sale_id=s.id AND nf.tipo='nfce' AND nf.status='autorizada') AS has_nfce,
              ${SQL_NFCE_DA_TROCA},
              MAX(comp.pdv_settings->>'vale_troca_prazo_dias') AS vale_troca_prazo_raw,
              COUNT(si.id) AS item_count,
              COALESCE(json_agg(json_build_object(
                'product_id',si.product_id,'variant_id',si.variant_id,
                'product_name_snapshot',si.product_name_snapshot,
                'quantity',si.quantity,'unit_price',si.unit_price,
                'original_sale_item_id',si.id,
                'total_price',si.total_price
              ) ORDER BY si.id) FILTER (WHERE si.id IS NOT NULL),'[]'::json) AS items
         FROM sales s ${nfceJoin}
         LEFT JOIN companies comp ON comp.id=s.company_id
         LEFT JOIN customers cust ON cust.id=s.customer_id
         LEFT JOIN sale_items si ON si.sale_id=s.id
        WHERE ${cond.join(' AND ')}
        GROUP BY s.id,comp.trade_name,comp.legal_name,cust.name,cust.cpf_cnpj
        ORDER BY s.created_at DESC LIMIT ${lim}`,
      vals
    );
    for (const r of rows) {
      r.vale_troca_prazo_dias = prazoDoValeEmDias(r.vale_troca_prazo_raw);
      delete r.vale_troca_prazo_raw;
      comPreviaFiscal(r);
    }
    await comValePresente(rows);
    // 27/10/2026: pedidos elegiveis da loja online entram na mesma lista
    // (origin_kind='digital_order'). Best-effort: falha nao derruba a busca.
    res.json(await juntarComPedidos(rows, () => buscarPedidosParaTroca(db, req.params.id, {
      q, customer_id, order_number, nfce_chave, days: winDays, limit: lim,
    }), lim));
  } catch (e) {
    console.error('[PDV] Erro ao buscar vendas para troca:', e.message);
    res.status(500).json({ error: 'Erro ao buscar vendas elegiveis' });
  }
});

// ===== GET /sales-by-product-barcode =====
// 19/06/2026: removido o filtro type='sale' no eligible_sales -> trocas nao-
// canceladas tambem elegiveis. origin_type/is_troca_origin alimentam o aviso.
router.get('/sales-by-product-barcode', async (req, res) => {
  const { barcode, days=90, limit=50 } = req.query;
  const raw = String(barcode||'').trim();
  if (!raw) return res.status(400).json({ error: 'barcode obrigatorio' });
  const winDays = Math.max(1, Math.min(parseInt(days,10)||90, 365));
  const lim = Math.max(1, Math.min(parseInt(limit,10)||50, 200));
  const candidates = new Set([raw]);
  if (/^\d{12}$/.test(raw)) candidates.add('0'+raw);
  if (/^\d{13}$/.test(raw) && raw.startsWith('0')) candidates.add(raw.slice(1));
  const alts = [...candidates];
  try {
    const { rows } = await db.query(
      `WITH matched_products AS (
         SELECT p.id AS product_id, NULL::uuid AS variant_id
           FROM products p WHERE p.barcode=ANY($2::text[])
         UNION ALL
         SELECT pv.product_id, pv.id AS variant_id
           FROM product_variants pv WHERE pv.barcode=ANY($2::text[])
       ),
       eligible_sales AS (
         SELECT DISTINCT s.id FROM sales s
         JOIN sale_items si ON si.sale_id=s.id
         JOIN matched_products mp ON mp.product_id=si.product_id
           AND (mp.variant_id IS NULL OR mp.variant_id=si.variant_id)
         WHERE s.status!='cancelled'
           AND s.created_at>=NOW()-INTERVAL '${winDays} days'
           AND (s.company_id=$1 OR EXISTS (
             SELECT 1 FROM companies c2 WHERE c2.id=s.company_id
               AND COALESCE(NULLIF(c2.billing_owner_company_id,c2.id),c2.id)
                 =COALESCE(NULLIF((SELECT billing_owner_company_id FROM companies WHERE id=$1),$1),$1)))
       )
       SELECT s.id, s.total_amount, s.discount_amount, s.payment_method, s.status, s.created_at,
              s.company_id, COALESCE(comp.trade_name,comp.legal_name) AS company_name,
              s.customer_id, cust.name AS customer_name, cust.cpf_cnpj,
              s.seller_id, s.seller_name, (s.company_id!=$1) AS is_cross_filial,
              COALESCE(s.type,'sale') AS origin_type,
              (COALESCE(s.type,'sale')='troca') AS is_troca_origin,
              EXISTS (SELECT 1 FROM nfce_emissions nf WHERE nf.sale_id=s.id AND nf.tipo='nfce' AND nf.status='autorizada') AS has_nfce,
              ${SQL_NFCE_DA_TROCA},
              COUNT(si.id) AS item_count,
              COALESCE(json_agg(json_build_object(
                'product_id',si.product_id,'variant_id',si.variant_id,
                'product_name_snapshot',si.product_name_snapshot,
                'quantity',si.quantity,'unit_price',si.unit_price,
                'original_sale_item_id',si.id,
                'total_price',si.total_price
              ) ORDER BY si.id) FILTER (WHERE si.id IS NOT NULL),'[]'::json) AS items
         FROM sales s JOIN eligible_sales es ON es.id=s.id
         LEFT JOIN companies comp ON comp.id=s.company_id
         LEFT JOIN customers cust ON cust.id=s.customer_id
         LEFT JOIN sale_items si ON si.sale_id=s.id
        GROUP BY s.id,comp.trade_name,comp.legal_name,cust.name,cust.cpf_cnpj
        ORDER BY s.created_at DESC LIMIT ${lim}`,
      [req.params.id, alts]
    );
    rows.forEach(comPreviaFiscal);
    await comValePresente(rows);
    // 27/10/2026: pedidos da loja online com o item bipado (ver acima).
    res.json(await juntarComPedidos(rows, () => buscarPedidosParaTroca(db, req.params.id, {
      barcodes: alts, days: winDays, limit: lim,
    }), lim));
  } catch (e) {
    console.error('[PDV] Erro em sales-by-product-barcode:', e.message);
    res.status(500).json({ error: 'Erro ao buscar vendas por barcode' });
  }
});

module.exports = router;
module.exports.fetchCustomerPhone = fetchCustomerPhone;
// ap-12a: a venda offline (services/sync/vendaOffline.js) passa pelo mesmo caminho.
module.exports.handleSale = handleSale;
module.exports.numeroDaVenda = numeroDaVenda;
module.exports.insertCardFeeExpense = insertCardFeeExpense;
module.exports.CARD_FEE_KEY = CARD_FEE_KEY;
