// ============================================================
// AURA. — Impressao de Cupom via window.print() (INF-04 + PDV-01)
// P0 #6 FIX: seller_name now shows employee name (cashier), not owner
// 29/05/2026: GET /danfe/devolucao/:saleId — baixa o PDF do DANFE da
//   NF-e (modelo 55) de devolucao emitida pra troca, via Nuvem Fiscal.
// 07/06/2026: GET /print/credit/:cid/carne — carnê/extrato imprimível
//   do crediário do cliente (agrupado por carnê + Pix estático manual).
// 11/06/2026: GET /print/credit/receipts/:transactionId — recibo de
//   pagamento de crediário (B5): empresa, cliente, encargos, saldo,
//   crédito a favor + texto WhatsApp.
// 18/07/2026: cupom não-fiscal, carnê e recibo passam a usar
//   autoPrintScript (sem window.onload) + botão manual SEMPRE, e nenhum
//   recurso remoto em documento de impressão: QR Pix via qrInline local
//   (era api.qrserver.com) e QRs do carnê inline (era cdnjs/qrcodejs).
//   Mesmo tratamento do back#391 (DANFE) — pendência declarada lá.
// 10/10/2026: carnê ganha "O que foi comprado" por carnê, pagas separadas
//   das a pagar, e o formato A4 com a marca da loja (?format=a4).
// 22/10/2026: cupom não fiscal do Caixa mostra a logo da loja (companies.logo_url)
//   no canto superior esquerdo quando cadastrada. Sem logo o HTML é idêntico
//   ao de antes (travado por __tests__/cupom.logoDaLoja.test.js).
// 14/11/2026: a variante no cupom sai com o nome da cor e o tamanho
//   ("Off White · M", services/nomeDaCor.js), nao com o sku_suffix.
// 09/11/2026: papel de entrega (utils/buildDeliverySlipHtml.js).
//   - /receipt/:saleId e /preview com ?entrega=1 acrescentam o papel depois
//     do cupom, separado por uma linha de corte. Sem o parametro a rota e a
//     de sempre e o HTML e identico byte a byte (__tests__/papelDeEntrega).
//   - GET /delivery/:saleId?format=80|58|a4[&autoprint=1]: o papel sozinho.
//   Endereco: o retrato da venda (sales.delivery_address, migration 435) e,
//   na venda sem retrato, o cadastro atual do cliente.
// 25/11/2026 (C8): GET /print/condicional/:cid (bobina 80 mm) e /a4 — comprovante
//   da venda condicional (utils/buildCondicionalHtml.js).
// ============================================================
const creditoDaCliente = require('../services/creditoDaCliente');
const express = require('express');
const router  = express.Router({ mergeParams: true });
const db      = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const nuvemfiscal = require('../services/nuvemfiscal');
const { buildStaticBrCode, validatePixKey } = require('../services/staticPixService');
const { autoPrintScript } = require('../utils/autoPrintScript');
const { nomeDaLoja } = require('../utils/nomeDaLoja');
// 16/09/2026: cliente de outra loja do mesmo dono tambem vale (utils/customerScope.js).
const { findOwnerScopedCustomer, CUSTOMER_NOT_FOUND_BODY } = require('../utils/customerScope');
const { qrInlineSvg } = require('../utils/qrInline');
const { buildServiceOrderHtml } = require('../utils/buildServiceOrderHtml');
// p-206 (23/11/2026): folha A4 da OS de otica, duas vias iguais.
const { buildOticaOsHtml } = require('../utils/buildOticaOsHtml');
// 14/11/2026: nome da cor da variante no cupom (CP2a da revisao de cores).
const { rotuloDaVariante } = require('../services/nomeDaCor');
const condicionalService = require('../services/condicional');
const { buildCondicionalHtml } = require('../utils/buildCondicionalHtml');
const { buildWarrantyHtml } = require('../utils/buildWarrantyHtml');
const { buildCarneA4Html, classifyInstallments } = require('../utils/buildCarneA4Html');
const { buildCarne58Html } = require('../utils/buildCarne58Html');
const { purchasesByGroup, NO_ACCOUNT_KEY } = require('../services/credit/carnePurchases');
const { CONTA_VIEW } = require('../services/credit/conta');
const {
  dadosDoPapel, blocoDaBobina, comPapelDeEntrega, documentoDoPapel, temEnderecoNoPapel,
} = require('../utils/buildDeliverySlipHtml');

// E5 (29/11/2026): QR do WhatsApp no cupom e no carne, so com ?wa_qr=1 (services/waQrPapeis.js).
const waQr = require('../services/waQrPapeis');

const NUVEM_URL = process.env.NUVEM_FISCAL_URL || 'https://api.sandbox.nuvemfiscal.com.br';

function fmt(v) { return parseFloat(v || 0).toFixed(2); }

// A1-BE: sanitize all user-controlled values before embedding in HTML
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 29/08/2026 (migration 310): o cupom passa a imprimir o numero sequencial da
// venda -- o MESMO numero que a tela de sucesso do PDV mostra e que a
// operadora fala em voz alta. Os ultimos 8 do UUID ficam como fallback pras
// vendas anteriores ao backfill (e pro intervalo entre deploy e migration):
// melhor um codigo velho do que um cupom sem identificacao.
function saleLabel(sale) {
  if (sale && sale.sale_number != null && sale.sale_number !== '') {
    return String(sale.sale_number);
  }
  return String(sale && sale.id ? sale.id : '').slice(-8).toUpperCase();
}

// 22/10/2026: logo no cabecalho do cupom. So aceita https:// -- http:,
// javascript:, data: e caminho relativo contam como "sem logo" e o cupom sai
// exatamente como sempre saiu. O valor volta SEM escape; quem monta o atributo
// passa por esc().
function receiptLogoUrl(raw) {
  if (typeof raw !== 'string') return null;
  const u = raw.trim();
  if (!u || u.length > 2048 || /[\s\u0000-\u001f]/.test(u)) return null;
  try {
    return new URL(u).protocol === 'https:' ? u : null;
  } catch (e) {
    return null;
  }
}

// 19/11/2026 (INC-2026-11-19-01): troca com credito na ficha. A troca so de
// credito (sem item novo) saia com TOTAL R$ 0,00 e nada do credito. Agora,
// depois dos totais, as duas linhas aprovadas pelo Caio (texto exato):
//   Crédito da troca: R$ 54,90   (o que esta troca lancou na ficha)
//   Saldo para usar: R$ 54,90    (saldo a favor da cliente na loja, agora)
// Sem credito (venda comum, troca com diferenca paga ou devolvida de outra
// forma) o bloco e vazio e o HTML e o de sempre, byte a byte
// (__tests__/trocaValorPago.cupom.test.js).
function _reais(v) { return `R$ ${fmt(v).replace('.', ',')}`; }

function trocaCreditoHTML(trocaCredito) {
  if (!trocaCredito || !(parseFloat(trocaCredito.valor) > 0)) return '';
  return `
  <div class="divider"></div>
  <div class="bold">Crédito da troca: ${_reais(trocaCredito.valor)}</div>
  <div>Saldo para usar: ${_reais(trocaCredito.saldo)}</div>`;
}

function receiptHTML({ company, sale, items, payments, installments = [], trocaCredito = null, options = {} }) {
  const { autoprint = false, width80 = true, waQr: waQrHtml = '' } = options;
  const date = new Date(sale.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });

  const itemsHTML = items.map(i => {
    // 14/11/2026: o rotulo agora traz o nome que a lojista escreveu: escapado.
    const variantLabel = i.variant_label ? ` <small>(${esc(i.variant_label)})</small>` : '';
    const itemDiscount = parseFloat(i.discount || 0);
    return `<tr>
      <td>${i.product_name || i.product_name_snapshot}${variantLabel}</td>
      <td style="text-align:center">${i.quantity}</td>
      <td style="text-align:right">R$${fmt(i.unit_price)}</td>
      <td style="text-align:right">${itemDiscount > 0 ? `<s style="color:#999">R$${fmt(i.total_price + itemDiscount)}</s><br>` : ''}R$${fmt(i.total_price)}</td>
    </tr>`;
  }).join('');

  let paymentsHTML = '';
  if (payments?.length > 1) {
    paymentsHTML = payments.map(p =>
      `<tr><td>${_payLabel(p.method)}</td><td style="text-align:right">R$${fmt(p.amount)}</td></tr>`
    ).join('');
  } else {
    const method = sale.payment_method || 'outro';
    paymentsHTML = `<tr><td>${_payLabel(method)}</td><td style="text-align:right">R$${fmt(sale.total_amount)}</td></tr>`;
  }

  const isCash = (sale.payment_method === 'dinheiro');
  const cash   = payments?.find(p => p.method === 'dinheiro');
  const cashAmt= cash ? parseFloat(cash.amount) : (isCash && sale.cash_tendered ? parseFloat(sale.cash_tendered) : 0);
  const change = cashAmt > parseFloat(sale.total_amount) ? (cashAmt - parseFloat(sale.total_amount)).toFixed(2) : null;

  // 18/07: QR Pix gerado LOCAL e embutido como SVG (qrInline) — era <img>
  // do api.qrserver.com. Imagem remota em documento de impressão segura o
  // `load` pra sempre se a rede da loja dropa o request.
  const pixQr = sale.pix_payload ? qrInlineSvg(sale.pix_payload, { size: '24mm', margin: 1, ecc: 'M' }) : '';
  const pixSection = pixQr
    ? `<div style="text-align:center;margin:6px 0">
         <div style="font-size:10px;margin-bottom:3px">Pix para pagamento:</div>
         ${pixQr}
       </div>` : '';

  // 14/09/2026: venda no crediario imprime o cronograma das parcelas no
  // cupom (numero, vencimento, valor), no mesmo formato do carne.
  let installmentsHTML = '';
  if (installments?.length) {
    const instRows = installments.map(i => `<tr>
      <td>${i.installment_number}/${i.total_installments}</td>
      <td style="text-align:center">${esc(i.due_date_br)}</td>
      <td style="text-align:right">R$${fmt(i.amount_due)}</td>
    </tr>`).join('');
    const instTotal = installments.reduce((s, i) => s + parseFloat(i.amount_due || 0), 0);
    installmentsHTML = `<div class="divider"></div>
  <div class="bold">Crediario - ${installments.length}x</div>
  <table>
    <thead><tr>
      <th style="text-align:left">Parcela</th>
      <th style="text-align:center">Vencimento</th>
      <th style="text-align:right">Valor</th>
    </tr></thead>
    <tbody>${instRows}</tbody>
    <tr class="bold"><td colspan="2">Total parcelado</td><td style="text-align:right">R$${fmt(instTotal)}</td></tr>
  </table>`;
  }

  const w = width80 ? '72mm' : '100%';

  // Logo da loja (so https). Caixa fixa: 18mm na bobina de 80mm (72mm uteis),
  // 30mm no A4. Tamanho fixo evita o layout pular quando a imagem carrega.
  // O filtro e pra termica: sem ele o colorido sai borrado/manchado.
  const logoUrl = receiptLogoUrl(company.logo_url);
  const logoBox = width80 ? '18mm' : '30mm';
  const logoCss = logoUrl
    ? `
    .head-logo { display:flex; align-items:center; gap:2mm; }
    .head-logo-img { flex:none; width:${logoBox}; height:${logoBox}; }
    .head-logo-img img { display:block; width:${logoBox}; height:${logoBox}; object-fit:contain; filter:grayscale(1) contrast(1.2); }
    .head-logo-txt { flex:1 1 auto; min-width:0; text-align:left; word-break:break-word; }`
    : '';

  const cnpjLine   = company.cnpj ? `<div>CNPJ: ${company.cnpj}</div>` : '';
  const phoneLine  = company.phone ? `<div>Tel: ${company.phone}</div>` : '';
  const streetLine = company.address_street ? `<div>${company.address_street}${company.address_number ? ', '+company.address_number : ''}</div>` : '';
  const cityLine   = company.address_city ? `<div>${company.address_city}${company.address_state ? ' - '+company.address_state : ''}</div>` : '';
  const headerHTML = logoUrl
    ? `<div class="head-logo">
    <div class="head-logo-img"><img src="${esc(logoUrl)}" alt=""></div>
    <div class="head-logo-txt">
      <div class="company-name">${nomeDaLoja(company)}</div>
      ${cnpjLine}
      ${phoneLine}
      ${streetLine}
      ${cityLine}
    </div>
  </div>`
    : `<div class="center">
    <div class="company-name">${nomeDaLoja(company)}</div>
    ${cnpjLine}
    ${phoneLine}
    ${streetLine}
    ${cityLine}
  </div>`;

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Cupom - ${nomeDaLoja(company)}</title>
  <style>
    @page { margin: 4mm 5mm; size: ${width80 ? '80mm' : 'A4'} auto; }
    * { margin:0; padding:0; box-sizing:border-box; }
    /* 14/09/2026: Courier New tem traco de 1 ponto na cabeca termica de 203dpi
       e as letras saem falhadas (a pagina de teste do Windows, em fonte mais
       grossa, sai legivel na mesma impressora). Consolas segura o traco. */
    body { font-family:Consolas,'Lucida Console',Menlo,'Courier New',monospace; font-size:11px; width:${w}; color:#000; }
    .center { text-align:center; }
    .bold { font-weight:bold; }
    .divider { border-top:1px dashed #000; margin:4px 0; }
    .company-name { font-size:14px; font-weight:bold; }
    table { width:100%; border-collapse:collapse; }
    th { font-size:10px; border-bottom:1px solid #000; padding:2px 0; }
    td { padding:2px 0; vertical-align:top; font-size:11px; }
    .total-row td { font-weight:bold; font-size:13px; border-top:1px solid #000; padding-top:4px; }
    .discount-row td { color:#555; }
    .footer { font-size:9px; text-align:center; margin-top:6px; }
    .sale-id { font-size:9px; color:#666; }${logoCss}
    @media print { body { -webkit-print-color-adjust:exact; } button { display:none; } }
  </style>
</head>
<body>
  ${headerHTML}
  <div class="divider"></div>
  <div class="center bold">CUPOM NAO FISCAL</div>
  <div class="divider"></div>
  <div>Data: ${date}</div>
  <div class="sale-id">Venda: #${saleLabel(sale)}</div>
  ${sale.seller_name ? `<div>Vendedor: ${sale.seller_name}</div>` : ''}
  ${sale.customer_name ? `<div>Cliente: ${sale.customer_name}</div>` : ''}
  <div class="divider"></div>
  <table>
    <thead><tr>
      <th style="text-align:left">Produto</th>
      <th style="text-align:center">Qtd</th>
      <th style="text-align:right">Unit.</th>
      <th style="text-align:right">Total</th>
    </tr></thead>
    <tbody>${itemsHTML}</tbody>
  </table>
  <div class="divider"></div>
  <table>
    <tr><td>Subtotal</td><td style="text-align:right">R$${fmt(parseFloat(sale.total_amount) + parseFloat(sale.discount_amount || 0))}</td></tr>
    ${parseFloat(sale.discount_amount||0) > 0
      ? `<tr class="discount-row"><td>Desconto</td><td style="text-align:right">-R$${fmt(sale.discount_amount)}</td></tr>` : ''}
    <tr class="total-row"><td>TOTAL</td><td style="text-align:right">R$${fmt(sale.total_amount)}</td></tr>
    ${paymentsHTML}
    ${change ? `<tr><td>Troco</td><td style="text-align:right">R$${change}</td></tr>` : ''}
  </table>${trocaCreditoHTML(trocaCredito)}
  ${pixSection}
  ${installmentsHTML}
  <div class="divider"></div>
  ${sale.notes ? `<div style="font-size:10px">Obs: ${sale.notes}</div><div class="divider"></div>` : ''}
  <div class="footer">Obrigado pela preferencia!<br>${nomeDaLoja(company)}<br><small>Powered by Aura. - getaura.com.br</small></div>${waQrHtml}
  <br><button onclick="window.print()" style="width:100%;padding:8px;margin-top:8px;cursor:pointer">Imprimir</button>
  ${autoprint ? (logoUrl ? autoPrintScript({ bailMs: 2000 }) : autoPrintScript()) : ''}
</body>
</html>`;
}

function _payLabel(method) {
  const m = {
    pix: 'Pix', dinheiro: 'Dinheiro', cartao: 'Cartao',
    debito: 'Cartao Debito', credito: 'Cartao Credito',
    fiado: 'Fiado', crediario: 'Crediario', outro: 'Outro',
    // INC-2026-11-17-03: credito da cliente usado na venda.
    credito_cliente: 'Credito da cliente'
  };
  return m[method] || method;
}

// 17/11/2026 (p-162): as consultas do cupom saem juntas. Cada ida ao banco
// custa ~190 ms (Railway us-west x Supabase Sao Paulo, config/database.js);
// em fila eram 4 idas antes do HTML (5 no crediario). Agora as 4 saem numa
// rodada so; as parcelas continuam depois, so na venda no crediario (venda
// comum nao consulta credit_installments). O resultado e o mesmo de antes,
// campo a campo -- o HTML do cupom nao muda (cupom.logoDaLoja.test.js trava
// byte a byte).
async function _loadSaleData(saleId, companyId) {
  const companyQ = db.query(
    `SELECT legal_name, trade_name, cnpj, phone, logo_url,
            address_street, address_number, address_city, address_state
     FROM companies WHERE id=$1`, [companyId]
  );
  // P0 #6 FIX: prefer employee name (cashier) over user name (owner)
  const saleQ = db.query(
    `SELECT s.*,
            COALESCE(e.name, u.full_name) AS seller_name,
            c.name AS customer_name
     FROM sales s
     LEFT JOIN employees e ON e.id = s.employee_id
     LEFT JOIN users u ON u.id = s.seller_id
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE s.id=$1 AND s.company_id=$2`, [saleId, companyId]
  );
  const itemsQ = db.query(
    `SELECT si.*,
            COALESCE(p.name, si.product_name_snapshot) AS product_name,
            pv.sku_suffix AS variant_label,
            pv.color_name AS variant_color_name,
            (SELECT json_agg(json_build_object('attribute', pvv.attribute_name, 'value', pvv.value)
                             ORDER BY pvv.attribute_name)
               FROM product_variant_values pvv WHERE pvv.variant_id = pv.id) AS variant_attrs
     FROM sale_items si
     LEFT JOIN products p ON p.id=si.product_id
     LEFT JOIN product_variants pv ON pv.id=si.variant_id
     WHERE si.sale_id=$1`, [saleId]
  );
  const paymentsQ = db.query(
    `SELECT method, amount FROM sale_payments WHERE sale_id=$1`, [saleId]
  );
  // Promise.allSettled: nenhuma rejeicao fica solta (unhandledRejection)
  // quando outra consulta falha primeiro.
  const settled = await Promise.allSettled([companyQ, saleQ, itemsQ, paymentsQ]);
  const firstErr = settled.find((r) => r.status === 'rejected');
  if (firstErr) throw firstErr.reason;
  const [companyRes, saleRes, itemsRes, paymentsRes] = settled.map((r) => r.value);

  const companyRows = companyRes.rows;
  const saleRows = saleRes.rows;
  if (!saleRows.length) return null;
  const itensLidos = itemsRes.rows;
  // 14/11/2026 (decisao do Caio): o cupom sai com o NOME da cor ("Off White
  // · M"), o mesmo do Caixa, da nota e da vitrine (services/nomeDaCor.js),
  // e nao com o sku_suffix ("OFF WHITE-M"). Variante sem atributo segue com o
  // sufixo, como sempre.
  const items = itensLidos.map((i) => {
    const { variant_color_name, variant_attrs, ...resto } = i;
    if (!i.variant_id || !Array.isArray(variant_attrs) || !variant_attrs.length) return resto;
    const rotulo = rotuloDaVariante({ color_name: variant_color_name, sku_suffix: i.variant_label, attributes: variant_attrs });
    return rotulo ? { ...resto, variant_label: rotulo } : resto;
  });
  let payments = paymentsRes.rows;
  // INC-2026-11-17-03: a venda que usou credito da cliente tem sale_payments
  // menor que o total (o credito nao entra no caixa). So nesse caso le o
  // credito no razao e o poe na lista de formas do cupom; venda comum nao
  // ganha consulta nem muda o HTML.
  const somaDasFormas = payments.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0);
  const metodoDaVenda = String(saleRows[0].payment_method || '').toLowerCase();
  const podeTerCredito = saleRows[0].customer_id
    && (metodoDaVenda === 'credito_cliente' || (payments.length > 0 && somaDasFormas + 0.005 < (parseFloat(saleRows[0].total_amount) || 0)));
  if (podeTerCredito) {
    const usado = await creditoDaCliente.usadoNaVenda(db, { companyId, saleId });
    if (usado > 0) payments = [...payments, { method: 'credito_cliente', amount: usado }];
  }
  let installments = [];
  const isCrediario = String(saleRows[0].payment_method || '').toLowerCase() === 'crediario'
    || payments.some(p => String(p.method || '').toLowerCase() === 'crediario');
  // 14/09/2026: parcelas do crediario para o cupom. So consulta quando a
  // venda (ou parte dela) foi no crediario -- credit_installments guarda o
  // sale_id. Data ja formatada no SQL para nao depender do fuso do Node.
  if (isCrediario) {
    try {
      const { rows } = await db.query(
        `SELECT installment_number, total_installments, amount_due,
                to_char(due_date, 'DD/MM/YYYY') AS due_date_br
           FROM credit_installments
          WHERE sale_id = $1 AND company_id = $2 AND status <> 'cancelled'
          ORDER BY installment_number ASC`,
        [saleId, companyId]
      );
      installments = rows;
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }
  }
  // 19/11/2026 (INC-2026-11-19-01): so a venda de troca consulta o credito
  // que ela lancou na ficha. Venda comum: nenhuma ida a mais, HTML igual.
  const trocaCredito = String(saleRows[0].type || '') === 'troca'
    ? await _loadTrocaCredito(saleId)
    : null;
  const out = { company: companyRows[0] || {}, sale: saleRows[0], items, payments, installments };
  if (trocaCredito) out.trocaCredito = trocaCredito;
  return out;
}

// Credito lancado na ficha pela troca (trocaV2.insertTrocaPayouts: 'payment'
// crediario_credito com sale_id = a venda de troca) e o saldo a favor da
// cliente na loja onde o credito ficou (company_id do lancamento -- no
// multi-CNPJ e a loja do Caixa que fez a troca, nao necessariamente a da
// venda). Falha aqui nunca derruba o cupom: sai o de sempre.
async function _loadTrocaCredito(saleId) {
  try {
    const { rows } = await db.query(
      `SELECT company_id, customer_id, COALESCE(SUM(amount), 0) AS amount
         FROM customer_credit_transactions
        WHERE sale_id = $1 AND type = 'payment' AND payment_method = 'crediario_credito'
        GROUP BY company_id, customer_id`,
      [saleId]
    );
    const r = rows && rows[0];
    const valor = r ? Math.round((parseFloat(r.amount) || 0) * 100) / 100 : 0;
    if (!(valor > 0)) return null;
    const saldo = await creditoDaCliente.saldoAFavor(db, { companyId: r.company_id, customerId: r.customer_id });
    return { valor, saldo };
  } catch (e) {
    console.error('[print] credito da troca no cupom:', e.message);
    return null;
  }
}

// 09/11/2026: para onde vai a entrega. O retrato gravado na venda vale
// primeiro (o papel reimpresso nao muda se o cadastro mudar); sem ele, o
// cadastro atual do cliente. null = venda sem endereco.
async function _loadEntrega(sale) {
  let e = sale && sale.delivery_address;
  if (typeof e === 'string') { try { e = JSON.parse(e); } catch (_) { e = null; } }
  if (e && typeof e === 'object' && temEnderecoNoPapel(e)) return e;
  if (!sale || !sale.customer_id) return null;
  const cols = 'name, phone, zip_code, street, number, complement, neighborhood, city, state';
  let rows;
  try {
    ({ rows } = await db.query(`SELECT ${cols}, address_reference FROM customers WHERE id=$1`, [sale.customer_id]));
  } catch (err) {
    if (err.code !== '42703') throw err;
    ({ rows } = await db.query(`SELECT ${cols} FROM customers WHERE id=$1`, [sale.customer_id]));
  }
  const c = rows && rows[0];
  return c && temEnderecoNoPapel(c) ? c : null;
}

// ?entrega=1: o cupom de sempre + o papel de entrega depois da linha de
// corte. Se a venda nao tem endereco, ou algo falha aqui, sai o cupom so.
async function _cupomComEntrega(html, data) {
  try {
    const entrega = await _loadEntrega(data.sale);
    if (!entrega) return html;
    return comPapelDeEntrega(html, blocoDaBobina(dadosDoPapel({ ...data, entrega })));
  } catch (err) {
    console.error('[print] papel de entrega no cupom:', err.message);
    return html;
  }
}

// E5: bloco do QR do WhatsApp so com ?wa_qr=1 (e so se a loja pode: numero, plano, papel e resposta ligados).
// Sem o parametro nem toca no banco: '' e o cupom e o de sempre, byte a byte. Nunca lanca e nunca passa de 1,5 s.
async function _waQrCupom(req, data, opts) {
  if (String(req.query.wa_qr) !== '1') return '';
  return waQr.blocoDoCupom(req.params.id, data.sale, opts);
}

// GET /print/receipt/:saleId
router.get('/receipt/:saleId', requireAuth, async (req, res) => {
  try {
    const data = await _loadSaleData(req.params.saleId, req.params.id);
    if (!data) return res.status(404).json({ error: 'Venda nao encontrada' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const html = receiptHTML({ ...data, options: { autoprint: false, waQr: await _waQrCupom(req, data) } });
    res.send(req.query.entrega === '1' ? await _cupomComEntrega(html, data) : html);
  } catch (err) { console.error('[print] receipt error:', err.message); res.status(500).json({ error: 'Erro ao gerar cupom' }); }
});

// GET /print/receipt/:saleId/preview — autoprint
router.get('/receipt/:saleId/preview', requireAuth, async (req, res) => {
  try {
    const data = await _loadSaleData(req.params.saleId, req.params.id);
    if (!data) return res.status(404).json({ error: 'Venda nao encontrada' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const html = receiptHTML({ ...data, options: { autoprint: true, waQr: await _waQrCupom(req, data) } });
    res.send(req.query.entrega === '1' ? await _cupomComEntrega(html, data) : html);
  } catch (err) { console.error('[print] preview error:', err.message); res.status(500).json({ error: 'Erro ao gerar cupom' }); }
});

// GET /print/delivery/:saleId?format=80|58|a4[&autoprint=1]
// O papel de entrega sozinho. Bobina de 80 mm por padrao.
router.get('/delivery/:saleId', requireAuth, async (req, res) => {
  try {
    const pedido = String(req.query.format || '80').toLowerCase();
    const formato = ['80', '58', 'a4'].includes(pedido) ? pedido : '80';
    const data = await _loadSaleData(req.params.saleId, req.params.id);
    if (!data) return res.status(404).json({ error: 'Venda nao encontrada' });
    const entrega = await _loadEntrega(data.sale);
    if (!entrega) {
      return res.status(422).json({ error: 'Esta venda não tem endereço de entrega.', code: 'NO_DELIVERY_ADDRESS' });
    }
    const logoUrl = formato === 'a4' ? receiptLogoUrl(data.company.logo_url) : null;
    const autoprint = req.query.autoprint === '1'
      ? (logoUrl ? autoPrintScript({ bailMs: 2000 }) : autoPrintScript())
      : '';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(documentoDoPapel(dadosDoPapel({ ...data, entrega }), { format: formato, autoprintScript: autoprint, logoUrl }));
  } catch (err) { console.error('[print] delivery error:', err.message); res.status(500).json({ error: 'Erro ao gerar o papel de entrega' }); }
});

// GET /print/receipt/:saleId/a4
router.get('/receipt/:saleId/a4', requireAuth, async (req, res) => {
  try {
    const data = await _loadSaleData(req.params.saleId, req.params.id);
    if (!data) return res.status(404).json({ error: 'Venda nao encontrada' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(receiptHTML({ ...data, options: { autoprint: false, width80: false, waQr: await _waQrCupom(req, data, { a4: true }) } }));
  } catch (err) { console.error('[print] a4 error:', err.message); res.status(500).json({ error: 'Erro ao gerar cupom' }); }
});

// ============================================================
// GET /print/os/:osId — Ordem de Servico em A4
//
// Documento da LOJA, nao da Aura: logo e cor vem da marca do lojista, e a
// Aura fica so numa linha do rodape (pedido de 31/08/2026).
//
// Sem gate de os_enabled aqui, de proposito: se a loja desligar o toggle, as
// OS que ela ja imprimiu e entregou ao cliente continuam precisando de segunda
// via. Mesmo raciocinio do GET em serviceOrders.js.
//
// ?autoprint=1 abre ja no dialogo de impressao.
// ============================================================
// p-206: dados da folha da otica. Cada leitura extra e best-effort (42P01 /
// 42703 = deploy parcial): a folha sai sem a linha que faltar, nunca 500.
async function lerOuVazio(sql, params) {
  try {
    const { rows } = await db.query(sql, params);
    return rows;
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return [];
    throw e;
  }
}

async function folhaDaOtica(req, companyId, os) {
  const [companyRows, brandRows, customerRows, parcelas, sinalRows] = await Promise.all([
    // Armadilha #2: companies nao tem coluna `name`.
    db.query(
      `SELECT trade_name, legal_name, cnpj, phone, logo_url, otica_settings,
              address_street, address_number, address_district,
              address_city, address_state, address_zip
         FROM companies WHERE id = $1`,
      [companyId]
    ).then((r) => r.rows).catch((e) => {
      if (e.code !== '42703') throw e;
      return db.query(
        `SELECT trade_name, legal_name, cnpj, phone, logo_url,
                address_street, address_number, address_district,
                address_city, address_state, address_zip
           FROM companies WHERE id = $1`,
        [companyId]
      ).then((r) => r.rows);
    }),
    lerOuVazio(`SELECT logo_url FROM digital_channel_config WHERE company_id = $1`, [companyId]),
    // Cliente da OS: CPF e endereco so no papel (dado que a folha precisa).
    lerOuVazio(
      `SELECT cpf_cnpj, phone, street, number, complement, neighborhood, city, state, zip_code
         FROM customers WHERE id = $1`,
      [os.customer_id]
    ),
    os.deposit_sale_id
      ? lerOuVazio(
        `SELECT amount_due, covered_amount, status, due_date
           FROM credit_installments
          WHERE company_id = $1 AND sale_id = $2
          ORDER BY installment_number, due_date`,
        [companyId, os.deposit_sale_id]
      )
      : Promise.resolve([]),
    // A forma do sinal: o PRIMEIRO pagamento da venda do sinal. Os seguintes
    // sao o saldo recebido depois (p-208), que nao e sinal.
    os.deposit_sale_id
      ? lerOuVazio(
        `SELECT method FROM sale_payments WHERE sale_id = $1 AND company_id = $2
          ORDER BY created_at ASC LIMIT 1`,
        [os.deposit_sale_id, companyId]
      )
      : Promise.resolve([]),
  ]);
  const company = companyRows[0] || {};
  const settings = (company.otica_settings && typeof company.otica_settings === 'object') ? company.otica_settings : {};

  const umaVia = String(req.query.vias || '') === '1';
  const via = req.query.via === 'laboratorio' ? 'laboratorio' : 'cliente';
  return buildOticaOsHtml({
    os,
    company,
    brand: brandRows[0] || {},
    customer: customerRows[0] || {},
    settings,
    parcelas,
    formaDoSinal: (sinalRows[0] && sinalRows[0].method) || null,
    vias: umaVia ? [via] : ['laboratorio', 'cliente'],
    autoprint: req.query.autoprint === '1',
  });
}

router.get('/os/:osId', requireAuth, async (req, res) => {
  try {
    const companyId = req.params.id;

    // Otica (334): laboratorio e venda do sinal entram no documento. Com a
    // migration pendente o join em optical_labs da 42P01 — cai pro SELECT
    // original, e a OS de reparo imprime como sempre imprimiu.
    let osRows;
    try {
      ({ rows: osRows } = await db.query(
        `SELECT so.*,
                c.name  AS customer_name,
                c.phone AS customer_phone,
                e.name  AS technician_name,
                l.name  AS lab_name,
                ds.total_amount AS deposit_sale_total
           FROM service_orders so
           JOIN customers c ON c.id = so.customer_id
           LEFT JOIN employees e ON e.id = so.technician_id
           LEFT JOIN optical_labs l ON l.id = so.lab_id
           LEFT JOIN sales ds ON ds.id = so.deposit_sale_id
          WHERE so.id = $1 AND so.company_id = $2`,
        [req.params.osId, companyId]
      ));
    } catch (e) {
      // So cai pro SELECT original quando o que falta e da 334 (o nome do
      // objeto vem na mensagem). 42P01 de service_orders (313 pendente) segue
      // pro catch de baixo, que responde 503.
      const falta334 = (e.code === '42P01' || e.code === '42703')
        && /optical_labs|lab_id|deposit_sale_id/i.test(String(e.message || ''));
      if (!falta334) throw e;
      ({ rows: osRows } = await db.query(
        `SELECT so.*,
                c.name  AS customer_name,
                c.phone AS customer_phone,
                e.name  AS technician_name
           FROM service_orders so
           JOIN customers c ON c.id = so.customer_id
           LEFT JOIN employees e ON e.id = so.technician_id
          WHERE so.id = $1 AND so.company_id = $2`,
        [req.params.osId, companyId]
      ));
    }
    if (!osRows.length) return res.status(404).json({ error: 'Ordem de servico nao encontrada' });

    // p-206 (23/11/2026): a OS de otica sai na folha A4 propria, em duas vias
    // iguais (laboratorio e cliente). ?vias=1&via=cliente|laboratorio imprime
    // uma so. A OS de reparo segue abaixo, sem nenhuma mudanca.
    if (osRows[0].kind === 'otica') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(await folhaDaOtica(req, companyId, osRows[0]));
    }

    // Saldo do sinal (otica): soma das parcelas em aberto da venda do sinal.
    // Best-effort — sem crediario o documento sai sem a linha de saldo.
    if (osRows[0].kind === 'otica' && osRows[0].deposit_sale_id) {
      try {
        const { rows } = await db.query(
          `SELECT COALESCE(SUM(ci.amount_due - COALESCE(ci.covered_amount, 0)), 0)::numeric AS saldo
             FROM credit_installments ci
            WHERE ci.company_id = $1 AND ci.sale_id = $2
              AND ci.status NOT IN ('paid', 'cancelled')`,
          [companyId, osRows[0].deposit_sale_id]
        );
        osRows[0].deposit_balance = rows[0] ? Number(rows[0].saldo) : 0;
      } catch (e) {
        if (e.code !== '42P01' && e.code !== '42703') throw e;
      }
    }

    const { rows: items } = await db.query(
      `SELECT kind, description, quantity, unit_price, total_price
         FROM service_order_items
        WHERE service_order_id = $1
        ORDER BY sort_order, created_at`,
      [req.params.osId]
    );

    // Armadilha #2: companies nao tem coluna `name`.
    const { rows: companyRows } = await db.query(
      `SELECT trade_name, legal_name, cnpj, inscricao_estadual, phone, logo_url,
              address_street, address_number, address_district,
              address_city, address_state, address_zip
         FROM companies WHERE id = $1`,
      [companyId]
    );

    // Marca do lojista. Mesma fonte da vitrine e do orcamento do Studio.
    // Best-effort: se digital_channel_config nao existir neste deploy, o
    // documento sai com o logo de companies e a cor neutra — melhor que 500.
    let brand = {};
    try {
      const { rows } = await db.query(
        `SELECT logo_url, primary_color, whatsapp
           FROM digital_channel_config WHERE company_id = $1`,
        [companyId]
      );
      if (rows.length) brand = rows[0];
    } catch (e) {
      if (e.code !== '42P01') throw e;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildServiceOrderHtml({
      os: osRows[0],
      items,
      company: companyRows[0] || {},
      brand,
      autoprint: req.query.autoprint === '1',
    }));
  } catch (err) {
    // 42P01: migration 313 ainda nao aplicada.
    if (err.code === '42P01') {
      return res.status(503).json({ error: 'Modulo de Ordem de Servico ainda nao instalado neste ambiente' });
    }
    console.error('[print] os error:', err.message);
    res.status(500).json({ error: 'Erro ao gerar ordem de servico' });
  }
});

// ============================================================
// GET /print/warranty/:warrantyId — Certificado de garantia em A4
//
// Mesmo desenho do /print/os: sem gate de os_enabled (segunda via de um
// documento que o cliente ja tem), marca do lojista no topo. ?autoprint=1
// abre ja no dialogo de impressao.
// ============================================================
router.get('/warranty/:warrantyId', requireAuth, async (req, res) => {
  try {
    const companyId = req.params.id;
    if (!/^[0-9a-f-]{36}$/i.test(req.params.warrantyId)) {
      return res.status(404).json({ error: 'Garantia nao encontrada' });
    }
    const { rows } = await db.query(
      `SELECT w.*, s.sale_number
         FROM warranties w LEFT JOIN sales s ON s.id = w.sale_id
        WHERE w.id = $1 AND w.company_id = $2`,
      [req.params.warrantyId, companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Garantia nao encontrada' });
    const { rows: items } = await db.query(
      `SELECT product_name, serial, quantity, unit_price, days,
              to_char(starts_on, 'YYYY-MM-DD') AS starts_on,
              to_char(expires_on, 'YYYY-MM-DD') AS expires_on
         FROM warranty_items WHERE warranty_id = $1
        ORDER BY sort_order, product_name`,
      [req.params.warrantyId]
    );
    const { rows: companyRows } = await db.query(
      `SELECT trade_name, legal_name, cnpj, phone, logo_url,
              address_street, address_number, address_district,
              address_city, address_state, address_zip
         FROM companies WHERE id = $1`,
      [companyId]
    );
    let brand = {};
    try {
      const { rows: b } = await db.query(
        `SELECT logo_url, primary_color, whatsapp
           FROM digital_channel_config WHERE company_id = $1`,
        [companyId]
      );
      if (b.length) brand = b[0];
    } catch (e) {
      if (e.code !== '42P01') throw e;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(buildWarrantyHtml({
      warranty: rows[0],
      items,
      company: companyRows[0] || {},
      brand,
      autoprint: req.query.autoprint === '1',
    }));
  } catch (err) {
    if (err.code === '42P01') {
      return res.status(503).json({ error: 'Modulo de Garantia ainda nao instalado neste ambiente' });
    }
    console.error('[print] warranty error:', err.message);
    res.status(500).json({ error: 'Erro ao gerar garantia' });
  }
});

// ============================================================
// GET /print/danfe/devolucao/:saleId
// Baixa o PDF do DANFE da NF-e (modelo 55) de devolucao emitida para a
// troca cujo sale_id = :saleId. Localiza a emissao autorizada com
// nuvemfiscal_id em nfce_emissions e baixa o PDF na Nuvem Fiscal.
//
// requireAuth: o frontend chama via fetch autenticado + blob (mesmo
// padrao de NfceActions), entao o Bearer chega no header normalmente.
//
// 14/11/2026 (CP3 da NF-e 55): a devolucao emitida pela engine propria
// (xml_signed gravado) sai com o DANFE A4 da Aura (services/
// nfe55Documentos.js) — a Nuvem Fiscal nao existe mais. A nota antiga do
// gateway (so nuvemfiscal_id) segue o caminho de antes.
// ============================================================
router.get('/danfe/devolucao/:saleId', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT *
         FROM nfce_emissions
        WHERE sale_id = $1 AND company_id = $2
          AND tipo IN ('nfe', 'nfe_devolucao')
          AND (nuvemfiscal_id IS NOT NULL OR xml_signed IS NOT NULL)
        ORDER BY (status = 'autorizada') DESC, created_at DESC
        LIMIT 1`,
      [req.params.saleId, req.params.id]
    );
    const em = rows[0];
    if (em && em.xml_signed && ['autorizada', 'cancelada'].includes(em.status)) {
      const pdf = await require('../services/nfe55Documentos').danfePdf(em);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="danfe-devolucao-${req.params.saleId}.pdf"`);
      return res.send(pdf);
    }
    if (!em || !em.nuvemfiscal_id) {
      return res.status(404).json({
        error: 'NF-e de devolucao ainda nao autorizada para esta troca. Reemita a nota antes de imprimir o DANFE.',
        code: 'NFE_DEVOLUCAO_NOT_FOUND',
      });
    }

    const token = await nuvemfiscal.getToken();
    const nfResp = await fetch(`${NUVEM_URL}/nfe/${em.nuvemfiscal_id}/pdf`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/pdf' },
    });
    if (!nfResp.ok) {
      const detail = await nfResp.text().catch(() => '');
      console.error('[print] danfe devolucao Nuvem Fiscal error:', nfResp.status, String(detail).slice(0, 300));
      return res.status(502).json({
        error: 'Nao foi possivel obter o DANFE na Nuvem Fiscal.',
        status: nfResp.status,
      });
    }
    const arrayBuf = await nfResp.arrayBuffer();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="danfe-devolucao-${req.params.saleId}.pdf"`);
    res.send(Buffer.from(arrayBuf));
  } catch (err) {
    console.error('[print] danfe devolucao error:', err.message);
    res.status(500).json({ error: 'Erro ao gerar DANFE de devolucao' });
  }
});

// ============================================================
// GET /print/credit/:cid/carne
// Gera HTML imprimível do carnê/extrato de crediário do cliente,
// agrupado por carnê (credit_accounts), com bloco Pix estático manual
// se a loja tiver pix_key em digital_channel_config.
//
// requireAuth: frontend deve chamar via fetch com Authorization header
// e renderizar via document.write (mesmo padrão das outras rotas /print/*).
//
// 3T3 (11/06/2026): cada parcela EM ABERTO ganha Pix copia-e-cola + QR
//   POR PARCELA, reusando buildStaticBrCode (mesmo gerador do B2). O valor
//   do Pix da parcela e o PRINCIPAL restante (amount_due - covered_amount);
//   encargos lazy (mora/multa) NAO entram no papel pois mudam diariamente —
//   uma nota fixa avisa que atrasos sao calculados no pagamento. As somas
//   impressas batem com customer_credit_balances (sem encargos).
//
// 18/07/2026: QRs renderizados server-side via qrInline (SVG embutido) —
//   antes dependiam do qrcodejs via cdnjs (recurso remoto em documento de
//   impressão). Disparo via autoPrintScript, não window.onload.
//
// 10/10/2026:
//   - ?format=a4 -> folha A4 com a marca da loja (utils/buildCarneA4Html.js):
//     logo, endereço, resumo Comprou/Já pagou/Falta pagar e cada parcela a
//     pagar como cupom destacável. Sem o parâmetro (ou ?format=thermal) sai
//     o cupom de sempre — a bobina de quem já imprime não muda de desenho.
//   - Os dois formatos ganham "O que foi comprado" por carnê
//     (services/credit/carnePurchases.js) e separam parcelas pagas das a
//     pagar. Parcela CANCELADA sai do papel: antes ela entrava no "Saldo em
//     aberto" do carnê e ganhava até bloco Pix (status != 'paid').
//   - "Atrasada" passa a sair da DATA (vencimento < hoje em São Paulo), não
//     do status persistido, que fica congelado (services/credit/overdue.js).
//
// 29/11/2026: ?format=58 -> bobina de 58 mm (utils/buildCarne58Html.js). A tabela
//   de 5 colunas não cabe nela e a página saía encolhida. Sem o parâmetro a
//   bobina de sempre não muda um byte.
// ============================================================
router.get('/credit/:cid/carne', requireAuth, async (req, res) => {
  const companyId  = req.params.id;
  const customerId = req.params.cid;
  const formatA4   = String(req.query.format || '').toLowerCase() === 'a4';
  const format58   = String(req.query.format || '') === '58';

  try {
    // 1. Dados da empresa (companies NÃO tem coluna `name`)
    // 10/10/2026: o A4 precisa de logo e endereço completo. Se alguma dessas
    // colunas faltar neste ambiente (42703), cai no SELECT de sempre — o
    // carnê sai sem logo/endereço, que é melhor do que não sair.
    let companyRows;
    try {
      ({ rows: companyRows } = await db.query(
        `SELECT COALESCE(trade_name, legal_name) AS display_name,
                legal_name, trade_name, cnpj, phone, logo_url, address,
                address_street, address_number, address_district,
                address_city, address_state
           FROM companies WHERE id = $1`,
        [companyId]
      ));
    } catch (e) {
      if (e.code !== '42703') throw e;
      ({ rows: companyRows } = await db.query(
        `SELECT COALESCE(trade_name, legal_name) AS display_name,
                legal_name, trade_name, cnpj, phone,
                address_city, address_state
           FROM companies WHERE id = $1`,
        [companyId]
      ));
    }
    if (!companyRows.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const company = companyRows[0];
    // 21/11/2026: nome da loja pela regra unica (utils/nomeDaLoja.js). O
    // COALESCE do SQL imprimia vazio com nome fantasia gravado em branco.
    company.display_name = nomeDaLoja(company, company.display_name);

    // 2. Dados do cliente
    const customer = await findOwnerScopedCustomer(db, companyId, customerId, 'id, name, phone, cpf_cnpj');
    if (!customer) return res.status(404).json(CUSTOMER_NOT_FOUND_BODY);

    // 3. Saldo total em aberto (view customer_credit_balances)
    let totalBalance = 0;
    try {
      const { rows: balRows } = await db.query(
        `SELECT COALESCE(balance, 0) AS balance
           FROM ${CONTA_VIEW}
          WHERE customer_id = $1 AND company_id = $2`,
        [customerId, companyId]
      );
      totalBalance = parseFloat(balRows[0]?.balance || 0);
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/carne] balance warn:', e.message);
    }

    // 4. Parcelas (todas, não só em aberto) para montar o cronograma
    let allInstallments = [];
    try {
      const r = await db.query(
        `SELECT id, installment_number, total_installments,
                amount_due, covered_amount, due_date, status, account_id,
                paid_at,
                to_char(due_date, 'DD/MM/YYYY') AS due_date_br,
                (due_date < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) AS past_due
           FROM credit_installments
          WHERE customer_id = $1 AND company_id = $2
          ORDER BY due_date ASC`,
        [customerId, companyId]
      );
      allInstallments = r.rows;
    } catch (instErr) {
      if (instErr.code === '42703') {
        // account_id ainda não existe — fallback sem a coluna
        try {
          const r = await db.query(
            `SELECT id, installment_number, total_installments,
                    amount_due, covered_amount, due_date, status,
                    paid_at,
                    to_char(due_date, 'DD/MM/YYYY') AS due_date_br,
                    (due_date < (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) AS past_due
               FROM credit_installments
              WHERE customer_id = $1 AND company_id = $2
              ORDER BY due_date ASC`,
            [customerId, companyId]
          );
          allInstallments = r.rows.map(i => ({ ...i, account_id: null }));
        } catch (_) {}
      } else if (instErr.code !== '42P01') {
        console.warn('[print/carne] installments warn:', instErr.message);
      }
    }
    // 10/10/2026: cancelada não vai para o papel (nem cronograma, nem saldo,
    // nem Pix). Filtrada aqui para os dois formatos partirem da mesma lista.
    allInstallments = allInstallments.filter(i => i.status !== 'cancelled');

    // 5. Carnês cadastrados
    let accounts = [];
    try {
      const { rows: accRows } = await db.query(
        `SELECT id, name, status FROM credit_accounts
          WHERE company_id = $1 AND customer_id = $2
          ORDER BY created_at ASC`,
        [companyId, customerId]
      );
      accounts = accRows;
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/carne] accounts warn:', e.message);
    }

    // 5b. ?account=<uuid> | none — imprime UM carnê só (10/10/2026).
    //     O produto passa a criar um carnê por compra e a ficha imprime carnê
    //     a carnê. Sem o parâmetro, saem todos os grupos do cliente (como
    //     sempre). Com ele, TUDO no papel passa a ser do carnê:
    //       - só as parcelas (e as compras) daquele grupo;
    //       - "saldo" e o Pix "pagar tudo de uma vez" = soma do PRINCIPAL
    //         restante (amount_due - covered_amount) das parcelas a pagar do
    //         carnê — a mesma soma dos Pix por parcela impressos acima dele.
    //         Não dá para usar customer_credit_balances aqui: a view é o
    //         saldo do CLIENTE no razão, não do carnê.
    //     O carnê é conferido na lista já filtrada por empresa + cliente
    //     (passo 5): UUID inválido, carnê de outro cliente ou de outra
    //     empresa -> 404, sem distinguir os casos.
    let onlyAccount = null; // { key, name }
    const accountParam = req.query.account != null ? String(req.query.account).trim() : '';
    if (accountParam) {
      if (accountParam.toLowerCase() === 'none') {
        onlyAccount = { key: NO_ACCOUNT_KEY, name: 'Sem carnê' };
      } else {
        const acc = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountParam)
          ? accounts.find(a => String(a.id).toLowerCase() === accountParam.toLowerCase())
          : null;
        if (!acc) return res.status(404).json({ error: 'Carne nao encontrado', code: 'CREDIT_ACCOUNT_NOT_FOUND' });
        onlyAccount = { key: acc.id, name: acc.name };
      }
      allInstallments = allInstallments.filter(i => (i.account_id || NO_ACCOUNT_KEY) === onlyAccount.key);
      totalBalance = classifyInstallments(allInstallments).open.reduce((s, i) => s + i.remaining, 0);
    }

    // 6. Chave Pix da loja (digital_channel_config). Captura pixSetup p/ reuso
    //    no bloco global E nos blocos por parcela (3T3).
    let pixSetup = null;   // { pixKey, name, city }
    let pixPayload = null; // bloco global (saldo total)
    try {
      const { rows: cfgRows } = await db.query(
        `SELECT pix_key, pix_key_type, pix_holder_name, pix_holder_city, site_name, address
           FROM digital_channel_config WHERE company_id = $1`,
        [companyId]
      );
      const cfg = cfgRows[0];
      if (cfg && cfg.pix_key && String(cfg.pix_key).trim()) {
        const validation = validatePixKey(cfg.pix_key, cfg.pix_key_type);
        if (validation.valid) {
          let city = cfg.pix_holder_city;
          if (!city && cfg.address) {
            const parts = String(cfg.address).split(',').map(s => s.trim());
            city = parts[parts.length - 2] || parts[parts.length - 1] || '';
          }
          pixSetup = {
            pixKey: validation.normalized,
            name:   cfg.pix_holder_name || cfg.site_name || company.display_name || 'AURA NEGOCIO',
            city:   city || company.address_city || 'BRASIL',
          };
          // Se saldo > 0 inclui o valor; senão gera sem valor fixo (comprador digita)
          pixPayload = buildStaticBrCode({
            pixKey:          pixSetup.pixKey,
            amount:          totalBalance > 0 ? totalBalance : undefined,
            beneficiaryName: pixSetup.name,
            beneficiaryCity: pixSetup.city,
            // Carnê avulso: txid do carnê, para a loja achar no extrato
            // qual carnê aquele Pix quitou.
            txid:            `CRED${String(onlyAccount && onlyAccount.key !== NO_ACCOUNT_KEY ? onlyAccount.key : customerId).replace(/-/g, '').slice(0, 20)}`,
          });
        }
      }
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/carne] pix warn:', e.message);
    }

    // 6b. "O que foi comprado" (10/10/2026). A parcela muitas vezes não
    //     aponta para a venda (sale_id nulo: vendeu no Caixa, parcelou na
    //     renegociação); quem sabe o produto é o DÉBITO do razão. A escolha
    //     de quais débitos cada carnê cobre é função pura em
    //     services/credit/carnePurchases.js.
    //     Escopo: company_id da URL, como as parcelas acima — a dívida é da
    //     loja que vendeu, mesmo quando o cadastro é de outra loja do dono
    //     (utils/customerScope.js). Venda cancelada não entra.
    //     Tolerante a schema: sem a tabela/coluna o carnê sai sem a lista.
    let purchases = {};
    if (allInstallments.length) {
      try {
        let debitRows;
        try {
          ({ rows: debitRows } = await db.query(
            `SELECT t.id, t.sale_id, t.account_id, t.amount, t.notes, t.created_at
               FROM customer_credit_transactions t
               LEFT JOIN sales s ON s.id = t.sale_id AND s.company_id = t.company_id
              WHERE t.customer_id = $1 AND t.company_id = $2 AND t.type = 'debit'
                AND COALESCE(s.status, 'active') <> 'cancelled'
              ORDER BY t.created_at DESC
              LIMIT 500`,
            [customerId, companyId]
          ));
        } catch (e) {
          if (e.code !== '42703') throw e;
          // account_id ainda não existe no razão — tudo é "Sem carnê".
          ({ rows: debitRows } = await db.query(
            `SELECT t.id, t.sale_id, t.amount, t.notes, t.created_at
               FROM customer_credit_transactions t
              WHERE t.customer_id = $1 AND t.company_id = $2 AND t.type = 'debit'
              ORDER BY t.created_at DESC
              LIMIT 500`,
            [customerId, companyId]
          ));
          debitRows = debitRows.map(d => ({ ...d, account_id: null }));
        }

        const saleIds = [...new Set(debitRows.map(d => d.sale_id).filter(Boolean))];
        const itemsBySale = {};
        if (saleIds.length) {
          try {
            const { rows: itemRows } = await db.query(
              `SELECT si.sale_id,
                      COALESCE(si.product_name_snapshot, p.name) AS product_name,
                      si.quantity, si.unit_price, si.total_price
                 FROM sale_items si
                 JOIN sales s ON s.id = si.sale_id AND s.company_id = $2
                 LEFT JOIN products p ON p.id = si.product_id
                WHERE si.sale_id = ANY($1::uuid[])
                ORDER BY si.sale_id, si.id`,
              [saleIds, companyId]
            );
            for (const it of itemRows) {
              (itemsBySale[it.sale_id] = itemsBySale[it.sale_id] || []).push(it);
            }
          } catch (e) {
            // Sem os itens a compra ainda aparece, numa linha só (valor do débito).
            if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/carne] sale items warn:', e.message);
          }
        }
        purchases = purchasesByGroup({ installments: allInstallments, debits: debitRows, itemsBySale });
      } catch (e) {
        if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/carne] purchases warn:', e.message);
      }
    }

    // 7. Montar grupos de parcelas por carnê
    // Agrupa: account_id null → "Sem carnê"
    const accountMap = {};
    for (const acc of accounts) accountMap[acc.id] = acc;

    const groups = {}; // key: account_id ou NO_ACCOUNT_KEY ('__none__')
    for (const inst of allInstallments) {
      const key = inst.account_id || NO_ACCOUNT_KEY;
      if (!groups[key]) groups[key] = [];
      groups[key].push(inst);
    }

    // Ordem: carnês cadastrados primeiro, depois "Sem carnê"
    const orderedKeys = [
      ...accounts.map(a => a.id),
      ...(groups[NO_ACCOUNT_KEY] ? [NO_ACCOUNT_KEY] : []),
    ].filter(k => groups[k]);

    // 3T3: Pix por parcela (só em aberto, com valor de PRINCIPAL restante).
    // 10/10/2026: extraído para os dois formatos gerarem o MESMO copia-e-cola.
    function installmentPix(inst, remaining) {
      if (!pixSetup || !(remaining > 0.005)) return null;
      return buildStaticBrCode({
        pixKey:          pixSetup.pixKey,
        amount:          remaining,
        beneficiaryName: pixSetup.name,
        beneficiaryCity: pixSetup.city,
        txid:            `CRED${String(inst.id).replace(/-/g, '').slice(0, 20)}`,
      });
    }

    // E5: QR do WhatsApp so com ?wa_qr=1, Pix na loja e ao menos uma parcela em aberto. Qualquer falha ou mais de
    // 1,5 s = carne sem QR. A4: um QR por parcela (codigo da parcela, uma consulta para todas). Bobina: UM bloco so,
    // depois das parcelas a pagar, sem codigo (economiza papel).
    let waQrMap = null;
    let waQrBobina = '';
    if (String(req.query.wa_qr) === '1' && pixSetup) {
      const abertas = [];
      for (const key of orderedKeys) abertas.push(...classifyInstallments(groups[key]).open);
      if (abertas.length) {
        if (formatA4) waQrMap = await waQr.blocosDasParcelas(companyId, abertas);
        else waQrBobina = await waQr.blocoDoCarneBobina(companyId);
      }
    }

    // ── Formato A4: a rota só consulta e despacha (builder puro) ──
    if (formatA4) {
      // Marca do lojista: mesma fonte da OS e da vitrine. Best-effort.
      let brand = {};
      try {
        const { rows } = await db.query(
          `SELECT logo_url, primary_color
             FROM digital_channel_config WHERE company_id = $1`,
          [companyId]
        );
        if (rows.length) brand = rows[0];
      } catch (e) {
        if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/carne] brand warn:', e.message);
      }

      const a4Groups = orderedKeys.map((key) => {
        const acc = key === NO_ACCOUNT_KEY ? null : accountMap[key];
        return {
          key,
          name: acc ? acc.name : 'Sem carnê',
          closed: !!acc && acc.status === 'closed',
          purchases: purchases[key] || null,
          installments: groups[key].map((inst) => {
            const remaining = Math.max(0, parseFloat(inst.amount_due) - parseFloat(inst.covered_amount || 0));
            const aberta = inst.status !== 'paid' && remaining > 0.005;
            return { ...inst, pix_payload: aberta ? installmentPix(inst, remaining) : null, wa_qr: aberta && waQrMap ? (waQrMap.get(String(inst.id)) || null) : null };
          }),
        };
      });

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(buildCarneA4Html({
        company,
        brand,
        customer,
        groups: a4Groups,
        // Carnê avulso: o nome dele vai no cabeçalho (com um grupo só o
        // builder não imprime título de grupo).
        carneName: onlyAccount && onlyAccount.key !== NO_ACCOUNT_KEY ? onlyAccount.name : null,
        // Como o térmico: abre direto no diálogo. ?autoprint=0 só mostra.
        autoprint: req.query.autoprint !== '0',
      }));
    }

    // ── Bobina de 58 mm: idem. Mesmos dados e os mesmos copia-e-cola da bobina de sempre ──
    if (format58) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(buildCarne58Html({
        company,
        customer,
        totalBalance,
        pixPayload,
        avulso: !!onlyAccount,
        waQrHtml: waQrBobina,
        groups: orderedKeys.map((key) => {
          const acc = key === NO_ACCOUNT_KEY ? null : accountMap[key];
          return {
            name: acc ? acc.name : 'Sem carne',
            closed: !!acc && acc.status === 'closed',
            purchases: purchases[key] || null,
            installments: groups[key].map((inst) => {
              const { open } = classifyInstallments([inst]);
              return { ...inst, pix_payload: open.length ? installmentPix(inst, open[0].remaining) : null };
            }),
          };
        }),
      }));
    }

    // 14/09/2026: so preto. Impressora termica transforma cor e cinza em
    // pontilhado claro — o status saia apagado no papel.
    // 10/10/2026: só as parcelas a pagar passam por aqui (as pagas têm tabela
    // própria), e o atraso vem da data (`late`, ver classifyInstallments).
    function statusLabel(inst) {
      return inst.late ? '<strong>Atrasada</strong>' : 'Pendente';
    }

    // Instante (timestamptz) -> dia em São Paulo. Para "pago em" e data da compra.
    function fmtDaySP(d) {
      if (!d) return '—';
      const dt = new Date(d);
      if (isNaN(dt.getTime())) return '—';
      return dt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    }

    function fmtDate(d) {
      if (!d) return '—';
      const dt = new Date(d);
      return dt.toLocaleDateString('pt-BR', { timeZone: 'UTC' });
    }

    // 18/07: QRs inline (SVG server-side, sem CDN). 30mm ≈ os 116px antigos.
    const QR_CARNE_OPTS = { size: '30mm', margin: 1, ecc: 'M' };

    let accountsHTML = '';
    if (orderedKeys.length === 0) {
      accountsHTML = '<p style="font-size:12px">Nenhuma parcela registrada.</p>';
    } else {
      for (const key of orderedKeys) {
        const instList = groups[key] || [];
        const acc = key === NO_ACCOUNT_KEY ? null : accountMap[key];
        const accName = acc ? acc.name : 'Sem carne';
        const accStatus = acc ? acc.status : null;
        // 10/10/2026: pagas separadas das a pagar (canceladas já saíram da lista).
        const { paid: paidList, open: openList } = classifyInstallments(instList);
        const accBalance = openList.reduce((s, i) => s + i.remaining, 0);

        // "O que foi comprado" neste carnê.
        const compras = purchases[key];
        let comprasHTML = '';
        if (compras && compras.lines.length) {
          const linhas = compras.lines.map(l => `<tr>
            <td style="padding:3px 4px">${fmtDaySP(l.date)}</td>
            <td style="padding:3px 4px">${l.quantity && l.quantity !== 1 ? esc(String(l.quantity).replace('.', ',')) + 'x ' : ''}${esc(l.description)}</td>
            <td style="padding:3px 4px;text-align:right">R$${fmt(l.amount)}</td>
          </tr>`).join('');
          comprasHTML = `
            <div style="font-weight:bold;font-size:12px;margin:6px 0 2px">O que foi comprado</div>
            <table style="width:100%;border-collapse:collapse;font-size:12px">
              <thead>
                <tr style="border-bottom:1px solid #000">
                  <th style="text-align:left;padding:3px 4px">Data</th>
                  <th style="text-align:left;padding:3px 4px">Produto</th>
                  <th style="text-align:right;padding:3px 4px">Valor</th>
                </tr>
              </thead>
              <tbody>${linhas}</tbody>
            </table>`;
        }

        // Parcelas pagas: sem Pix, com a data do pagamento.
        let pagasHTML;
        if (paidList.length) {
          const linhas = paidList.map(inst => `<tr>
            <td style="padding:3px 4px">${inst.installment_number}/${inst.total_installments}</td>
            <td style="padding:3px 4px">${fmtDate(inst.due_date)}</td>
            <td style="padding:3px 4px">${fmtDaySP(inst.paid_at)}</td>
            <td style="padding:3px 4px;text-align:right">R$${fmt(inst.amount_due)}</td>
          </tr>`).join('');
          pagasHTML = `
            <table style="width:100%;border-collapse:collapse;font-size:12px">
              <thead>
                <tr style="border-bottom:1px solid #000">
                  <th style="text-align:left;padding:3px 4px">Parcela</th>
                  <th style="text-align:left;padding:3px 4px">Vencimento</th>
                  <th style="text-align:left;padding:3px 4px">Pago em</th>
                  <th style="text-align:right;padding:3px 4px">Valor</th>
                </tr>
              </thead>
              <tbody>${linhas}</tbody>
            </table>`;
        } else {
          pagasHTML = '<div style="font-size:12px;padding:3px 4px">Nenhuma parcela paga.</div>';
        }

        const rowsHTML = openList.map(inst => {
          const remaining = inst.remaining;

          // 3T3: Pix por parcela (so em aberto, com valor de PRINCIPAL restante).
          let pixRow = '';
          const instPix = installmentPix(inst, remaining);
          if (instPix) {
            pixRow = `<tr><td colspan="5" style="padding:2px 4px 10px">
              <div style="border:1px solid #000;padding:6px;page-break-inside:avoid">
                <div style="font-size:11px;font-weight:bold;margin-bottom:3px">
                  Pix da parcela ${inst.installment_number}/${inst.total_installments} — R$${fmt(remaining)}
                </div>
                <div style="font-family:Consolas,'Lucida Console',Menlo,'Courier New',monospace;font-size:9px;word-break:break-all;
                            border:1px solid #000;padding:4px;margin-bottom:5px;
                            user-select:all">${instPix}</div>
                <div style="text-align:center">${qrInlineSvg(instPix, QR_CARNE_OPTS)}</div>
              </div>
            </td></tr>`;
          }

          return `<tr>
            <td style="padding:3px 4px">${inst.installment_number}/${inst.total_installments}</td>
            <td style="padding:3px 4px">${fmtDate(inst.due_date)}</td>
            <td style="padding:3px 4px;text-align:right">R$${fmt(inst.amount_due)}</td>
            <td style="padding:3px 4px;text-align:right">R$${fmt(remaining)}</td>
            <td style="padding:3px 4px;text-align:center">${statusLabel(inst)}</td>
          </tr>${pixRow}`;
        }).join('');

        const aPagarHTML = openList.length
          ? `
            <table style="width:100%;border-collapse:collapse;font-size:12px">
              <thead>
                <tr style="border-bottom:1px solid #000">
                  <th style="text-align:left;padding:3px 4px">Parcela</th>
                  <th style="text-align:left;padding:3px 4px">Vencimento</th>
                  <th style="text-align:right;padding:3px 4px">Valor</th>
                  <th style="text-align:right;padding:3px 4px">Restante</th>
                  <th style="text-align:center;padding:3px 4px">Status</th>
                </tr>
              </thead>
              <tbody>${rowsHTML}</tbody>
            </table>`
          : '<div style="font-size:12px;padding:3px 4px">Nenhuma parcela a pagar.</div>';

        accountsHTML += `
          <div style="margin-bottom:16px">
            <div style="font-weight:bold;font-size:13px;margin-bottom:4px">
              ${esc(accName)}${accStatus === 'closed' ? ' <span style="font-size:11px">(encerrado)</span>' : ''}
            </div>
            ${comprasHTML}
            <div style="font-weight:bold;font-size:12px;margin:6px 0 2px">Parcelas pagas</div>
            ${pagasHTML}
            <div style="font-weight:bold;font-size:12px;margin:6px 0 2px">Parcelas a pagar</div>
            ${aPagarHTML}
            <div style="text-align:right;font-size:12px;margin-top:4px">
              Saldo em aberto: <strong>R$${fmt(accBalance)}</strong>
            </div>
          </div>`;
      }
    }

    // 8. Bloco Pix global (pagar tudo de uma vez)
    let pixHTML = '';
    if (pixPayload) {
      const balLabel = totalBalance > 0 ? ` — R$ ${fmt(totalBalance)}` : '';
      pixHTML = `
        <div style="border:1px solid #000;padding:10px;margin-top:12px;page-break-inside:avoid">
          <div style="font-weight:bold;font-size:13px;margin-bottom:6px">${onlyAccount ? 'Pagar este carne de uma vez via Pix' : 'Pagar tudo de uma vez via Pix'}${balLabel}</div>
          <div style="font-size:11px;margin-bottom:6px">
            Copie o codigo abaixo ou escaneie o QR Code com o app do seu banco.
          </div>
          <div style="font-family:Consolas,'Lucida Console',Menlo,'Courier New',monospace;font-size:10px;word-break:break-all;
                      padding:6px;border:1px solid #000;margin-bottom:8px;
                      user-select:all">${pixPayload}</div>
          <div style="text-align:center">${qrInlineSvg(pixPayload, QR_CARNE_OPTS)}</div>
          <div style="font-size:10px;margin-top:6px;text-align:center">
            Pagamento confirmado manualmente pela loja.
          </div>
        </div>`;
    } else {
      pixHTML = `
        <div style="border:1px dashed #000;padding:8px;margin-top:12px;font-size:11px;text-align:center">
          Pagamento confirmado manualmente pela loja. Nenhuma chave Pix configurada.
        </div>`;
    }

    // 9. Montar HTML final
    const printDate = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Carne - ${esc(company.display_name)}</title>
  <style>
    /* 14/09/2026: size:auto — o papel vem da impressora. Com A4 fixo, a bobina
       termica de 80mm encolhia a pagina inteira (~0,36x) e o carne saia miudo
       e fraco. Em A4 nada muda: a impressora ja e A4. */
    @page { margin: 10mm 12mm; size: auto; }
    * { margin:0; padding:0; box-sizing:border-box; }
    /* 14/09/2026: Courier New tem traco de 1 ponto na cabeca termica de 203dpi
       e as letras saem falhadas (a pagina de teste do Windows, em fonte mais
       grossa, sai legivel na mesma impressora). Consolas segura o traco. */
    body { font-family:Consolas,'Lucida Console',Menlo,'Courier New',monospace; font-size:12px; color:#000; max-width:700px; margin:0 auto; }
    .center { text-align:center; }
    .bold { font-weight:bold; }
    .divider { border-top:1px dashed #000; margin:8px 0; }
    .company-name { font-size:18px; font-weight:bold; }
    .section-title { font-size:14px; font-weight:bold; border-bottom:2px solid #000; padding-bottom:3px; margin-bottom:8px; }
    @media print { body { -webkit-print-color-adjust:exact; print-color-adjust:exact; } button { display:none !important; } }
    /* Bobina termica (58/80mm): margem curta, sem coluna de 700px, e a tabela
       um ponto menor para as 5 colunas caberem sem encolher a pagina. */
    @media print and (max-width: 120mm) {
      @page { margin: 4mm 3mm; }
      body { max-width:none; }
      table { font-size:11px !important; }
      th, td:not([colspan]) { padding:3px 2px !important; }
    }
  </style>
</head>
<body>
  <div class="center" style="margin-bottom:8px">
    <div class="company-name">${esc(company.display_name)}</div>
    ${company.cnpj ? '<div>CNPJ: ' + company.cnpj + '</div>' : ''}
    ${company.phone ? '<div>Tel: ' + esc(company.phone) + '</div>' : ''}
    ${company.address_city ? '<div>' + esc(company.address_city) + (company.address_state ? ' - ' + esc(company.address_state) : '') + '</div>' : ''}
  </div>
  <div class="divider"></div>
  <div class="center bold" style="font-size:15px;margin-bottom:4px">CARNE / EXTRATO DE CREDIARIO</div>
  <div style="font-size:11px;text-align:center;margin-bottom:8px">Emitido em: ${printDate}</div>
  <div class="divider"></div>
  <div style="margin-bottom:8px">
    <div><strong>Cliente:</strong> ${esc(customer.name)}</div>
    ${customer.phone ? '<div><strong>Telefone:</strong> ' + esc(customer.phone) + '</div>' : ''}
    ${customer.cpf_cnpj ? '<div><strong>CPF/CNPJ:</strong> ' + esc(customer.cpf_cnpj) + '</div>' : ''}
  </div>
  <div class="divider"></div>
  <div class="section-title">Cronograma de Parcelas</div>
  <div style="font-size:11px;margin-bottom:10px">
    Os valores exibidos sao de <strong>principal</strong>. Parcelas em atraso estao sujeitas a
    multa e mora, calculadas no momento do pagamento.
  </div>
  ${accountsHTML}
  <div class="divider"></div>
  <div style="text-align:right;font-size:13px;font-weight:bold;margin-bottom:8px">
    ${onlyAccount ? 'SALDO DESTE CARNE' : 'SALDO TOTAL EM ABERTO'}: R$${fmt(totalBalance)}
  </div>
  ${pixHTML}${waQrBobina}
  <div class="divider"></div>
  <div style="font-size:10px;text-align:center;margin-top:6px">
    ${esc(company.display_name)} &mdash; Powered by Aura. &mdash; getaura.com.br
  </div>
  <br>
  <button onclick="window.print()" style="width:100%;padding:10px;cursor:pointer;font-size:14px">Imprimir</button>
  ${autoPrintScript({ delayMs: 350 })}
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    console.error('[print] carne error:', err.message);
    res.status(500).json({ error: 'Erro ao gerar carne de crediario' });
  }
});

// ============================================================
// GET /print/credit/receipts/:transactionId  (B5)
// Recibo de pagamento de crediário — HTML imprimível.
//
// Fonte: customer_credit_transactions WHERE id=:transactionId
//        AND company_id=:id AND type='payment'.
// Encargos: transactions WHERE idempotency_key='credit-charges-<txId>'
//           (defensivo a 42703/42P01 — campo opcional).
// Parcelas: credit_payment_allocations (migration 335) — quais parcelas
//           ESTE pagamento cobriu. Pagamento anterior a ela sai sem o bloco.
//
// 15/09/2026: saiu o "Saldo restante" / "Credito a favor". Era o saldo do
//   cliente NA HORA DA IMPRESSAO, nao o do pagamento: o cliente quitava,
//   comprava mais, e o recibo reimpresso mostrava um numero sem relacao
//   com aquele pagamento.
//
// Frontend chama via fetch + Authorization header + document.write
// (mesmo padrão /print/credit/:cid/carne).
// ============================================================
router.get('/credit/receipts/:transactionId', requireAuth, async (req, res) => {
  const companyId     = req.params.id;
  const transactionId = req.params.transactionId;

  try {
    // 1. Dados da empresa
    const { rows: companyRows } = await db.query(
      `SELECT COALESCE(trade_name, legal_name) AS display_name,
              trade_name, legal_name,
              cnpj, phone, address_city, address_state
         FROM companies WHERE id = $1`,
      [companyId]
    );
    if (!companyRows.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const company = companyRows[0];
    company.display_name = nomeDaLoja(company, company.display_name);

    // 2. Transação de pagamento
    const { rows: txRows } = await db.query(
      `SELECT id, customer_id, amount, payment_method, created_at, account_id
         FROM customer_credit_transactions
        WHERE id = $1 AND company_id = $2 AND type = 'payment'`,
      [transactionId, companyId]
    );
    if (!txRows.length) return res.status(404).json({ error: 'Transacao nao encontrada' });
    const tx = txRows[0];

    // 3. Cliente
    const customer = (await findOwnerScopedCustomer(db, companyId, tx.customer_id, 'name, phone, cpf_cnpj'))
      || { name: 'Cliente', phone: null, cpf_cnpj: null };

    // 4. Encargos vinculados (mora/multa) — opcional, defensivo
    let chargesAmount = 0;
    try {
      const { rows: chRows } = await db.query(
        `SELECT amount FROM transactions
          WHERE idempotency_key = $1
            AND company_id = $2
            AND category LIKE 'Crediario - Encargos%'
          LIMIT 1`,
        ['credit-charges-' + transactionId, companyId]
      );
      if (chRows.length) chargesAmount = Math.abs(parseFloat(chRows[0].amount || 0));
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/recibo] charges warn:', e.message);
    }

    // 5. Parcelas que este pagamento cobriu — defensivo (migration 335)
    let allocations = [];
    try {
      const { rows: allocRows } = await db.query(
        `SELECT ci.installment_number, ci.total_installments,
                to_char(ci.due_date, 'DD/MM/YYYY') AS due_date_br,
                a.principal_paid, a.charges_paid, a.status_after
           FROM credit_payment_allocations a
           JOIN credit_installments ci ON ci.id = a.installment_id
          WHERE a.transaction_id = $1 AND a.company_id = $2
          ORDER BY ci.due_date ASC, ci.installment_number ASC`,
        [transactionId, companyId]
      );
      allocations = allocRows;
    } catch (e) {
      if (e.code !== '42P01' && e.code !== '42703') console.warn('[print/recibo] allocations warn:', e.message);
    }

    // 6. Montar HTML
    const payDate = new Date(tx.created_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const amountPaid = parseFloat(tx.amount || 0);

    const payMethodLabel = _payLabel(tx.payment_method || 'outro');

    const chargesRow = chargesAmount > 0
      ? '<tr><td style="padding:3px 0">Encargos (mora/multa)</td>' +
        '<td style="text-align:right;padding:3px 0">R$' + fmt(chargesAmount) + '</td></tr>'
      : '';

    // Situacao da parcela logo apos ESTE pagamento (retrato, nao estado atual).
    const allocSituation = (a) => {
      if (a.status_after === 'paid') return 'Quitada';
      if (parseFloat(a.principal_paid || 0) <= 0.005) return 'Encargos';
      return 'Parcial';
    };
    const allocPaid = (a) => parseFloat(a.principal_paid || 0) + parseFloat(a.charges_paid || 0);

    let allocHTML = '';
    if (allocations.length) {
      allocHTML =
        '  <div class="divider"></div>\n' +
        '  <div class="bold" style="margin-bottom:4px">Parcelas pagas</div>\n' +
        '  <table>\n' +
        '    <tr><th style="text-align:left">Parcela</th><th style="text-align:center">Vencimento</th>' +
        '<th style="text-align:right">Pago</th><th style="text-align:right">Situacao</th></tr>\n' +
        allocations.map(a =>
          '    <tr><td>' + a.installment_number + '/' + a.total_installments + '</td>' +
          '<td style="text-align:center">' + esc(a.due_date_br) + '</td>' +
          '<td style="text-align:right">R$' + fmt(allocPaid(a)) + '</td>' +
          '<td style="text-align:right">' + allocSituation(a) + '</td></tr>\n'
        ).join('') +
        '  </table>\n';
    }

    // Bloco WhatsApp (texto pré-formatado — trivial pois é só concatenar)
    const waLines = [
      '*Recibo de Pagamento — Crediario*',
      company.display_name,
      '',
      'Cliente: ' + customer.name,
      'Data: ' + payDate,
      'Valor pago: R$' + fmt(amountPaid),
      'Metodo: ' + payMethodLabel,
    ];
    if (chargesAmount > 0) waLines.push('Encargos: R$' + fmt(chargesAmount));
    if (allocations.length) {
      waLines.push('', 'Parcelas pagas:');
      for (const a of allocations) {
        waLines.push(
          'Parcela ' + a.installment_number + '/' + a.total_installments +
          ' (venc. ' + a.due_date_br + '): R$' + fmt(allocPaid(a)) + ' - ' + allocSituation(a).toLowerCase()
        );
      }
    }
    waLines.push('', 'Powered by Aura. - getaura.com.br');
    const waText = waLines.join('\n');

    const html = '<!DOCTYPE html>\n' +
      '<html lang="pt-BR">\n' +
      '<head>\n' +
      '  <meta charset="UTF-8">\n' +
      '  <title>Recibo Crediario - ' + esc(company.display_name) + '</title>\n' +
      '  <style>\n' +
      '    @page { margin: 10mm 12mm; size: auto; }\n' +
      '    * { margin:0; padding:0; box-sizing:border-box; }\n' +
      '    body { font-family:Consolas,\'Lucida Console\',Menlo,\'Courier New\',monospace; font-size:12px; color:#000; max-width:500px; margin:0 auto; }\n' +
      '    .center { text-align:center; }\n' +
      '    .bold { font-weight:bold; }\n' +
      '    .divider { border-top:1px dashed #000; margin:8px 0; }\n' +
      '    .company-name { font-size:16px; font-weight:bold; }\n' +
      '    table { width:100%; border-collapse:collapse; }\n' +
      '    td { vertical-align:top; font-size:12px; padding:3px 0; }\n' +
      '    th { font-size:11px; font-weight:bold; border-bottom:1px solid #000; padding:2px 0; }\n' +
      '    .total-row td { font-weight:bold; font-size:14px; border-top:2px solid #000; padding-top:5px; }\n' +
      '    .footer { font-size:10px; text-align:center; margin-top:8px; }\n' +
      '    .wa-block { background:#f0fdf4; border:1px solid #86efac; border-radius:4px; padding:10px; margin-top:12px; }\n' +
      '    .wa-block textarea { width:100%; font-family:monospace; font-size:11px; border:none; background:transparent; resize:none; outline:none; }\n' +
      '    @media print { body { -webkit-print-color-adjust:exact; print-color-adjust:exact; } button, .wa-block { display:none !important; } }\n' +
      '    @media print and (max-width: 120mm) { @page { margin: 4mm 3mm; } body { max-width:none; } }\n' +
      '  </style>\n' +
      '</head>\n' +
      '<body>\n' +
      '  <div class="center" style="margin-bottom:8px">\n' +
      '    <div class="company-name">' + esc(company.display_name) + '</div>\n' +
      (company.cnpj ? '    <div>CNPJ: ' + company.cnpj + '</div>\n' : '') +
      (company.phone ? '    <div>Tel: ' + esc(company.phone) + '</div>\n' : '') +
      (company.address_city ? '    <div>' + esc(company.address_city) + (company.address_state ? ' - ' + esc(company.address_state) : '') + '</div>\n' : '') +
      '  </div>\n' +
      '  <div class="divider"></div>\n' +
      '  <div class="center bold" style="font-size:14px;margin-bottom:4px">RECIBO DE PAGAMENTO — CREDIARIO</div>\n' +
      '  <div class="divider"></div>\n' +
      '  <div style="margin-bottom:8px">\n' +
      '    <div><strong>Cliente:</strong> ' + esc(customer.name) + '</div>\n' +
      (customer.phone ? '    <div><strong>Telefone:</strong> ' + esc(customer.phone) + '</div>\n' : '') +
      (customer.cpf_cnpj ? '    <div><strong>CPF/CNPJ:</strong> ' + esc(customer.cpf_cnpj) + '</div>\n' : '') +
      '  </div>\n' +
      '  <div class="divider"></div>\n' +
      '  <table>\n' +
      '    <tr><td style="padding:3px 0">Data</td><td style="text-align:right;padding:3px 0">' + payDate + '</td></tr>\n' +
      '    <tr><td style="padding:3px 0">Metodo</td><td style="text-align:right;padding:3px 0">' + payMethodLabel + '</td></tr>\n' +
      chargesRow +
      '    <tr class="total-row"><td>Valor pago</td><td style="text-align:right">R$' + fmt(amountPaid) + '</td></tr>\n' +
      '  </table>\n' +
      allocHTML +
      '  <div class="divider"></div>\n' +
      '  <div class="footer">Powered by Aura. - getaura.com.br</div>\n' +
      '  <br>\n' +
      '  <button onclick="window.print()" style="width:100%;padding:10px;cursor:pointer;font-size:14px">Imprimir</button>\n' +
      '  <div class="wa-block" style="margin-top:12px">\n' +
      '    <div style="font-size:11px;font-weight:bold;margin-bottom:6px;color:#166534">Texto para WhatsApp</div>\n' +
      '    <textarea rows="' + waLines.length + '" readonly onclick="this.select()">' + waText.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') + '</textarea>\n' +
      '  </div>\n' +
      '  ' + autoPrintScript() + '\n' +
      '</body>\n' +
      '</html>';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (err) {
    console.error('[print] recibo crediario error:', err.message);
    res.status(500).json({ error: 'Erro ao gerar recibo de crediario' });
  }
});

// ============================================================
// GET /print/condicional/:cid[/a4] — comprovante da condicional (C8, 25/11/2026)
// Bobina de 80 mm por padrao; /a4 para folha A4. ?autoprint=1 abre ja no
// dialogo de impressao. Mesma trava das rotas de /condicionais: desligada,
// 404 para o lojista (staff passa). Escopo: so condicional desta loja.
// ============================================================
async function _comprovanteDaCondicional(req, res, format) {
  try {
    if (!condicionalService.condicionalLiberada(req)) return res.status(404).json({ error: 'Não encontrado' });
    const cid = String(req.params.cid || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cid)) {
      return res.status(404).json({ error: 'Condicional não encontrada.', code: 'COND_NAO_ENCONTRADA' });
    }
    const companyId = req.params.id;
    const [cond, { rows }] = await Promise.all([
      condicionalService.lerCondicionalCompleta(db, companyId, cid, { comPrecoDeHoje: false }),
      db.query(
        `SELECT legal_name, trade_name, cnpj, phone, logo_url,
                address_street, address_number, address_city, address_state
           FROM companies WHERE id = $1`, [companyId]
      ),
    ]);
    if (!cond || !rows.length) return res.status(404).json({ error: 'Condicional não encontrada.', code: 'COND_NAO_ENCONTRADA' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(buildCondicionalHtml(cond, rows[0], { format, autoprint: req.query.autoprint === '1' }));
  } catch (err) {
    if (err && (err.code === '42703' || err.code === '42P01')) {
      return res.status(503).json({ error: 'As condicionais ainda não estão disponíveis. Tente de novo em instantes.', code: 'COND_INDISPONIVEL' });
    }
    console.error('[print] condicional error:', err && err.message);
    return res.status(500).json({ error: 'Não deu para gerar o comprovante agora. Tente de novo em instantes.' });
  }
}
router.get('/condicional/:cid', requireAuth, (req, res) => _comprovanteDaCondicional(req, res, '80'));
router.get('/condicional/:cid/a4', requireAuth, (req, res) => _comprovanteDaCondicional(req, res, 'a4'));

module.exports = router;
