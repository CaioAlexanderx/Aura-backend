// ============================================================================
// AURA. — DANFE NFC-e em folha A4 (retrato)
//
// Mesmo conteúdo legal do cupom térmico de 80 mm (buildDanfeNfceHtml.js):
// emitente, itens, totais, formas de pagamento, consumidor, chave de acesso,
// QR Code, protocolo e as faixas de homologação/contingência. Só muda a forma:
// folha A4 com margem de 12 mm, colunas mais largas e letra maior.
//
// É uma ação a mais, nunca troca o cupom: o térmico segue igual.
// ============================================================================
'use strict';

const { qrInlineSvg } = require('./qrInline');
const { autoPrintScript } = require('./autoPrintScript');
const {
  escapeHtml, formatBRL, formatCnpj, formatCpf, formatChaveAcesso, formatDateBR,
  getInitials, parsePayments, paymentLabel, consultaUrlByUf,
} = require('./buildDanfeNfceHtml');

// QR de 38 mm na folha (o do cupom é 28 mm): mesmo ECC e quiet zone.
const QR_OPTS_A4 = { size: '38mm', margin: 1, ecc: 'M' };

function buildDanfeNfceA4Html({ emission, company }) {
  if (!emission) throw new Error('emission obrigatório');
  if (!company) throw new Error('company obrigatório');

  let items = [];
  try {
    items = typeof emission.items === 'string' ? JSON.parse(emission.items) : (emission.items || []);
  } catch {}
  if (!Array.isArray(items)) items = [];

  const payments = parsePayments(emission);
  const totalQty = items.reduce((s, i) => s + (Number(i.quantity) || 1), 0);
  const totalProducts = Number(emission.total_products) || 0;
  const totalDiscount = Number(emission.total_discount) || 0;
  const totalNfce = Number(emission.total_nfce) || 0;

  const empresaNome = company.trade_name || company.legal_name || 'Emitente';
  const ie = company.inscricao_estadual || '';
  const end1 = [company.address_street, company.address_number].filter(Boolean).join(', ');
  const end2 = company.address_district || '';
  const end3 = [company.address_city, company.address_state].filter(Boolean).join(' — ');
  const cep = company.address_zip ? `CEP ${company.address_zip}` : '';

  const chave = emission.chave_acesso || '';
  const protocolo = emission.protocolo || '';
  const numero = emission.numero || '';
  const serie = emission.serie || '';
  const dataEmissao = formatDateBR(emission.authorized_at || emission.created_at);
  const cpfNota = emission.customer_cpf ? formatCpf(emission.customer_cpf) : null;
  const nomeCliente = emission.customer_name || '';
  const consultaUrl = consultaUrlByUf(company.address_state);
  const qrText = emission.qr_code || chave || consultaUrl;
  const isHomologacao = String(protocolo).startsWith('HOMOLOG-')
    || /homologacao\./.test(String(emission.qr_code || ''));
  const isContingencia = Number(emission.tp_emis) === 9;
  const qrSvg = qrInlineSvg(qrText, QR_OPTS_A4);

  const logoHtml = company.logo_url
    ? `<img class="logo-img" src="${escapeHtml(company.logo_url)}" alt="">`
    : `<div class="logo-fallback">${escapeHtml(getInitials(empresaNome))}</div>`;

  let rows = '';
  items.forEach((it, i) => {
    const idx = String(i + 1).padStart(3, '0');
    const code = escapeHtml(String(it.product_id || it.code || '').slice(-6));
    const name = escapeHtml(String(it.product_name || it.name || '').slice(0, 60));
    const qty = Number(it.quantity) || 1;
    const unit = escapeHtml(it.unit || 'UN');
    const unitPrice = Number(it.unit_price || it.price) || 0;
    rows += `<tr><td>${idx}</td><td>${code}</td><td>${name}</td>`
      + `<td class="r">${qty}</td><td>${unit}</td>`
      + `<td class="r">${formatBRL(unitPrice)}</td><td class="r">${formatBRL(qty * unitPrice)}</td></tr>`;
  });

  const totalChange = payments.reduce((s, p) => s + (Number(p.change) || 0), 0);
  let paymentsHtml = '';
  payments.forEach((p) => {
    paymentsHtml += `<div class="row"><span>${escapeHtml(paymentLabel(p.method))}</span>`
      + `<span>R$ ${formatBRL(Number(p.value) || 0)}</span></div>`;
  });
  if (totalChange > 0) {
    paymentsHtml += `<div class="row"><span>Troco</span><span>R$ ${formatBRL(totalChange)}</span></div>`;
  }

  const grupos = formatChaveAcesso(chave);

  let html = '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">';
  html += `<title>DANFE NFC-e #${numero} — ${escapeHtml(empresaNome)} (A4)</title><style>`;
  html += '@page{size:A4 portrait;margin:12mm}';
  html += '*{margin:0;padding:0;box-sizing:border-box}';
  html += 'html,body{background:#f3f4f6;color:#000;font-family:Arial,Helvetica,sans-serif;font-size:10pt;line-height:1.35}';
  html += '.page{width:186mm;margin:0 auto;background:#fff;padding:0}';
  html += '@media screen{body{padding:56px 0 24px}.page{padding:12mm;width:210mm;box-shadow:0 4px 20px rgba(0,0,0,.15);margin-bottom:24px}.print-toolbar{position:fixed;top:0;left:0;right:0;background:#1a1a2e;color:#fff;padding:10px 20px;display:flex;align-items:center;justify-content:space-between;z-index:1000}.print-toolbar button{background:#7c3aed;color:#fff;border:none;padding:8px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px}.print-toolbar span{font-size:12px;color:#a78bfa}}';
  html += '@media print{body{background:#fff;padding:0}.page{box-shadow:none;margin:0;width:auto}.page+.page{break-before:page}.print-toolbar{display:none!important}}';
  html += '.header{display:flex;align-items:center;gap:5mm;margin-bottom:3mm}';
  html += '.logo-img,.logo-fallback{flex-shrink:0;width:22mm;height:22mm;border-radius:2mm;background:#fff}';
  html += '.logo-img{object-fit:contain;border:1px solid #ddd}';
  html += '.logo-fallback{border:1.5px solid #000;display:flex;align-items:center;justify-content:center;font-size:14pt;font-weight:800}';
  html += '.nome{font-size:14pt;font-weight:700;text-transform:uppercase}.info{font-size:9.5pt}';
  html += '.titulo{text-align:center;font-size:13pt;font-weight:700;text-transform:uppercase;margin:3mm 0 1mm}';
  html += '.subtitulo{text-align:center;font-size:9pt;margin-bottom:3mm}';
  html += '.divider{border-top:1px solid #000;margin:3mm 0}';
  html += '.section-label{font-size:9pt;font-weight:700;text-transform:uppercase;letter-spacing:.3pt;margin-bottom:1.5mm}';
  html += 'table{width:100%;border-collapse:collapse;font-size:9.5pt}th{text-align:left;border-bottom:1px solid #000;padding:1mm 1.5mm;font-size:8.5pt;text-transform:uppercase}td{padding:1mm 1.5mm;border-bottom:1px solid #ddd}.r{text-align:right}th.r{text-align:right}';
  html += '.row{display:flex;justify-content:space-between;gap:6mm;padding:.5mm 0}.row span:last-child{white-space:nowrap}';
  html += '.total-row{font-size:13pt;font-weight:800;margin-top:1.5mm}';
  html += '.cols{display:flex;gap:8mm;align-items:flex-start}.cols>div{flex:1;min-width:0}';
  html += '.chave{font-size:11pt;font-weight:700;letter-spacing:.3pt;word-break:break-all;margin:1mm 0}';
  html += '.qr-wrap{flex:0 0 auto!important;text-align:center}.qr-wrap svg{display:block;width:38mm;height:38mm}';
  html += '.small{font-size:9pt}';
  html += '.homolog-warn{text-align:center;border:2px dashed #dc2626;padding:2mm;font-weight:700;color:#dc2626;margin-bottom:3mm}';
  html += '.conting-warn{text-align:center;border:2px solid #000;padding:2mm;font-weight:800;margin-bottom:3mm}';
  html += '.via-label{text-align:center;font-size:9pt;font-weight:700;letter-spacing:.5pt;text-transform:uppercase;margin-bottom:3mm}';
  html += '.aura-mark{text-align:center;margin-top:6mm;padding-top:2mm;border-top:1px dotted #888;font-size:8pt;color:#666;font-style:italic}';
  html += '</style></head><body>';

  html += '<div class="print-toolbar">';
  html += `<span>DANFE NFC-e #${numero} — folha A4</span>`;
  html += '<button onclick="window.print()">Imprimir</button></div>';

  let page = '';
  if (isHomologacao) {
    page += '<div class="homolog-warn">EMITIDA EM AMBIENTE DE HOMOLOGAÇÃO — SEM VALOR FISCAL</div>';
  }
  page += `<div class="header">${logoHtml}<div><div class="nome">${escapeHtml(empresaNome)}</div><div class="info">`;
  page += `CNPJ ${formatCnpj(company.cnpj)}`;
  if (ie) page += ` · IE ${escapeHtml(ie)}`;
  if (end1) page += `<br>${escapeHtml(end1)}`;
  if (end2) page += ` — ${escapeHtml(end2)}`;
  if (end3 || cep) page += `<br>${escapeHtml(end3)}${cep ? ' · ' + escapeHtml(cep) : ''}`;
  page += '</div></div></div>';
  page += '<div class="divider"></div>';
  page += '<div class="titulo">DANFE NFC-e</div>';
  page += '<div class="subtitulo">Documento Auxiliar da NF-e ao Consumidor<br>Não permite aproveitamento de crédito de ICMS</div>';
  page += '<div class="section-label">Itens</div>';
  page += '<table><thead><tr><th>Item</th><th>Código</th><th>Descrição</th><th class="r">Qtd.</th><th>Un.</th><th class="r">Vl. unit. (R$)</th><th class="r">Vl. total (R$)</th></tr></thead>';
  page += `<tbody>${rows}</tbody></table>`;
  page += '<div class="divider"></div>';

  page += '<div class="cols"><div>';
  page += '<div class="section-label">Forma de Pagamento</div>' + paymentsHtml;
  page += '<div class="row small"><span>Trib. aprox. Lei 12.741</span><span>conforme NCM</span></div>';
  page += '</div><div>';
  page += `<div class="row"><span>Qtd. itens</span><span>${totalQty}</span></div>`;
  if (totalDiscount > 0) {
    page += `<div class="row"><span>Subtotal</span><span>R$ ${formatBRL(totalProducts)}</span></div>`;
    page += `<div class="row"><span>Desconto</span><span>− R$ ${formatBRL(totalDiscount)}</span></div>`;
  }
  page += `<div class="row total-row"><span>VALOR TOTAL</span><span>R$ ${formatBRL(totalNfce)}</span></div>`;
  page += '</div></div>';
  page += '<div class="divider"></div>';

  page += '<div class="section-label">Consumidor</div>';
  if (cpfNota || nomeCliente) {
    page += '<div>';
    if (cpfNota) page += `CPF ${escapeHtml(cpfNota)}`;
    if (cpfNota && nomeCliente) page += '<br>';
    if (nomeCliente) page += escapeHtml(nomeCliente);
    page += '</div>';
  } else {
    page += '<div>Consumidor não identificado</div>';
  }
  page += '<div class="divider"></div>';

  page += '<div class="cols"><div>';
  page += '<div class="section-label">Info NFC-e</div>';
  page += `<div>NFC-e nº <b>${escapeHtml(String(numero))}</b> · Série ${escapeHtml(String(serie))}<br>Emitida em ${escapeHtml(dataEmissao)}</div>`;
  if (protocolo && !String(protocolo).startsWith('HOMOLOG-')) {
    page += `<div class="small" style="margin-top:2mm">Protocolo de Autorização<br><b>${escapeHtml(protocolo)}</b></div>`;
  }
  page += '<div class="section-label" style="margin-top:4mm">Chave de Acesso</div>';
  page += `<div class="chave">${escapeHtml(grupos)}</div>`;
  page += `<div class="small">Consulte pela chave em <b>${escapeHtml(consultaUrl.replace(/^https?:\/\//, ''))}</b></div>`;
  page += '</div>';
  if (qrSvg) page += `<div class="qr-wrap">${qrSvg}</div>`;
  page += '</div>';
  page += '<div class="aura-mark">gerado por Aura · getaura.com.br</div>';

  const contingBanner = '<div class="conting-warn">EMITIDA EM CONTINGÊNCIA'
    + (protocolo ? '' : '<br>Pendente de autorização da SEFAZ') + '</div>';
  if (isContingencia) {
    html += '<div class="page">' + contingBanner + '<div class="via-label">Via do Consumidor</div>' + page + '</div>';
    html += '<div class="page">' + contingBanner + '<div class="via-label">Via do Estabelecimento</div>' + page + '</div>';
  } else {
    html += '<div class="page"><div class="via-label">Via do Consumidor</div>' + page + '</div>';
  }

  html += autoPrintScript({ delayMs: 250, bailMs: 3000 });
  html += '</body></html>';
  return html;
}

module.exports = { buildDanfeNfceA4Html, QR_OPTS_A4 };
