// ============================================================================
// AURA. — Carnê de crediário na bobina de 58 mm (29/11/2026)
//
// GET /print/credit/:cid/carne?format=58. Medido no Chrome: as tabelas da bobina
// pedem 262 px e a de 58 mm tem 197 (181 no que a cabeça de impressão alcança, 48 mm).
// Na impressão o Chrome encolhe a página inteira para caber (texto e QR a 75% em 58 mm
// de papel, 66% em 48 mm); onde não encolhe, o QR do Pix sai cortado.
//
// Aqui cada parcela vira duas linhas (nunca uma linha de 5 colunas) e tudo cabe em
// 46 mm, centralizado: serve no driver que diz 58 mm e no que diz 48 mm de papel.
// Mesmo conteúdo da bobina de sempre, na mesma ordem — sem nada a mais no papel.
// A bobina sem `format` (80 mm) NÃO passa por aqui e continua byte a byte igual
// (__tests__/waQrPapeis.ouro.test.js).
//
// Função PURA: a rota consulta e despacha, como no A4 (buildCarneA4Html.js).
// ============================================================================
'use strict';

const QRCode = require('qrcode');
const { autoPrintScript } = require('./autoPrintScript');
const { qrInlineSvg } = require('./qrInline');
const { classifyInstallments } = require('./buildCarneA4Html');

/** Largura útil do conteúdo (a cabeça da 58 imprime 48 mm). */
const UTIL_MM = 46;
/** 5 pontos inteiros a 203 dpi; se o QR não couber, 4 pontos. */
const MODULOS_MM = [0.625, 0.5];
/** Zona de silêncio de cada lado, em módulos. */
const SILENCIO = 4;

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
// Mesmo formato de valor e de data da bobina de sempre (routes/print.js).
const reais = (v) => `R$${parseFloat(v || 0).toFixed(2)}`;
function dia(d, timeZone) {
  if (!d) return '—';
  const dt = new Date(d);
  return isNaN(dt.getTime()) ? '—' : dt.toLocaleDateString('pt-BR', { timeZone });
}
const vencimento = (d) => dia(d, 'UTC'); // data pura: dia de calendário
const diaSP = (d) => dia(d, 'America/Sao_Paulo'); // instante

/** QR do Pix em pontos inteiros da térmica. '' se o texto não virar QR. */
function qrDoPix(payload) {
  let n;
  try { n = QRCode.create(payload, { errorCorrectionLevel: 'M' }).modules.size; } catch (_) { return ''; }
  const lado = n + SILENCIO * 2;
  const modulo = MODULOS_MM.find((m) => lado * m <= UTIL_MM);
  const mm = modulo ? Math.round(lado * modulo * 1000) / 1000 : UTIL_MM;
  return `<div class="qr">${qrInlineSvg(payload, { size: `${mm}mm`, margin: SILENCIO, ecc: 'M' })}</div>`;
}

const linha = (...partes) => `<div class="ln">${partes.map((p) => `<span>${p}</span>`).join('')}</div>`;
const numero = (i) => `${i.installment_number}/${i.total_installments}`;

function comprasHtml(compras) {
  if (!compras || !compras.lines.length) return '';
  return '<div class="sub">O que foi comprado</div>' + compras.lines.map((l) => {
    const qtd = l.quantity && l.quantity !== 1 ? `${esc(String(l.quantity).replace('.', ','))}x ` : '';
    return `<div class="item"><div>${qtd}${esc(l.description)}</div>${linha(diaSP(l.date), reais(l.amount))}</div>`;
  }).join('');
}

function pagasHtml(pagas) {
  if (!pagas.length) return '<div class="item">Nenhuma parcela paga.</div>';
  return pagas.map((i) => `<div class="item">${linha(numero(i), `Venc. ${vencimento(i.due_date)}`)}`
    + `${linha(`Pago ${diaSP(i.paid_at)}`, reais(i.amount_due))}</div>`).join('');
}

function aPagarHtml(abertas) {
  if (!abertas.length) return '<div class="item">Nenhuma parcela a pagar.</div>';
  return abertas.map((i) => {
    const pix = i.pix_payload
      ? `<div class="pix"><div class="pixt">Pix da parcela ${numero(i)} — ${reais(i.remaining)}</div>`
        + `<div class="cod">${esc(i.pix_payload)}</div>${qrDoPix(i.pix_payload)}</div>`
      : '';
    return `<div class="item">${linha(numero(i), vencimento(i.due_date), i.late ? '<strong>Atrasada</strong>' : 'Pendente')}`
      + `${linha(`Valor ${reais(i.amount_due)}`, `Resta ${reais(i.remaining)}`)}${pix}</div>`;
  }).join('');
}

/**
 * @param {object} args
 * @param {object} args.company   { display_name, cnpj, phone, address_city, address_state }
 * @param {object} args.customer  { name, phone, cpf_cnpj }
 * @param {Array}  args.groups    [{ name, closed, purchases, installments: [{ ..., pix_payload }] }]
 * @param {number} args.totalBalance saldo do papel (do cliente, ou do carnê avulso)
 * @param {boolean} args.avulso   o papel é de um carnê só (?account=)
 * @param {string|null} args.pixPayload copia-e-cola do "pagar tudo de uma vez"
 * @param {string} args.waQrHtml  bloco do WhatsApp, só quando a loja pede ('' = nada)
 * @param {Date}   [args.now]     instante da emissão (injetável para teste)
 */
function buildCarne58Html({ company, customer, groups = [], totalBalance = 0, avulso = false, pixPayload = null, waQrHtml = '', now } = {}) {
  const loja = esc(company.display_name);
  const cidade = company.address_city
    ? `<div>${esc(company.address_city)}${company.address_state ? ` - ${esc(company.address_state)}` : ''}</div>` : '';

  const gruposHtml = groups.length ? groups.map((g) => {
    const { paid, open } = classifyInstallments(g.installments);
    return `<div class="grupo"><div class="gt">${esc(g.name)}${g.closed ? ' (encerrado)' : ''}</div>`
      + comprasHtml(g.purchases)
      + `<div class="sub">Parcelas pagas</div>${pagasHtml(paid)}`
      + `<div class="sub">Parcelas a pagar</div>${aPagarHtml(open)}`
      + `<div class="dir">Saldo em aberto: <strong>${reais(open.reduce((s, i) => s + i.remaining, 0))}</strong></div></div>`;
  }).join('\n  ') : '<p>Nenhuma parcela registrada.</p>';

  const pixHtml = pixPayload
    ? `<div class="pix geral"><div class="pixt">${avulso ? 'Pagar este carne de uma vez via Pix' : 'Pagar tudo de uma vez via Pix'}`
      + `${totalBalance > 0 ? ` — ${reais(totalBalance)}` : ''}</div>`
      + '<div class="p">Copie o codigo abaixo ou escaneie o QR Code com o app do seu banco.</div>'
      + `<div class="cod">${esc(pixPayload)}</div>${qrDoPix(pixPayload)}`
      + '<div class="center p">Pagamento confirmado manualmente pela loja.</div></div>'
    : '<div class="pix geral center p">Pagamento confirmado manualmente pela loja. Nenhuma chave Pix configurada.</div>';

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Carne - ${loja}</title>
  <style>
    /* Margem lateral zero: quem centraliza e o body. Assim o papel sai igual no
       driver que diz 58 mm e no que diz 48 mm. Tamanho vem da impressora. */
    @page { margin: 4mm 0; size: auto; }
    * { margin:0; padding:0; box-sizing:border-box; }
    body { font-family:Consolas,'Lucida Console',Menlo,'Courier New',monospace; font-size:11px; color:#000; width:100%; max-width:${UTIL_MM}mm; margin:0 auto; overflow-wrap:anywhere; }
    .center { text-align:center; }
    .dir { text-align:right; margin-top:4px; }
    .divider { border-top:1px dashed #000; margin:6px 0; }
    .loja { font-size:16px; font-weight:bold; }
    .tit { font-size:13px; font-weight:bold; }
    .sec { font-size:13px; font-weight:bold; border-bottom:2px solid #000; padding-bottom:3px; margin-bottom:6px; }
    .p { font-size:10px; }
    .grupo { margin-bottom:12px; }
    .gt { font-size:13px; font-weight:bold; }
    .sub { font-weight:bold; margin:6px 0 2px; border-bottom:1px solid #000; }
    .item { padding:3px 0; }
    .ln { display:flex; flex-wrap:wrap; justify-content:space-between; column-gap:6px; break-inside:avoid; }
    .pix { border-top:1px solid #000; border-bottom:1px solid #000; padding:4px 0; margin:3px 0 6px; page-break-inside:avoid; break-inside:avoid; }
    .pixt { font-weight:bold; margin-bottom:3px; }
    .cod { font-size:9px; margin-top:2px; word-break:break-all; user-select:all; }
    .qr { line-height:0; }
    .qr svg { display:block; margin:0 auto; }
    @media print { body { -webkit-print-color-adjust:exact; print-color-adjust:exact; } button { display:none !important; } }
  </style>
</head>
<body>
  <div class="center">
    <div class="loja">${loja}</div>
    ${company.cnpj ? `<div>CNPJ: ${esc(company.cnpj)}</div>` : ''}
    ${company.phone ? `<div>Tel: ${esc(company.phone)}</div>` : ''}
    ${cidade}
  </div>
  <div class="divider"></div>
  <div class="center tit">CARNE / EXTRATO DE CREDIARIO</div>
  <div class="center p">Emitido em: ${(now || new Date()).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}</div>
  <div class="divider"></div>
  <div><strong>Cliente:</strong> ${esc(customer.name)}</div>
  ${customer.phone ? `<div><strong>Telefone:</strong> ${esc(customer.phone)}</div>` : ''}
  ${customer.cpf_cnpj ? `<div><strong>CPF/CNPJ:</strong> ${esc(customer.cpf_cnpj)}</div>` : ''}
  <div class="divider"></div>
  <div class="sec">Cronograma de Parcelas</div>
  <div class="p" style="margin-bottom:8px">Os valores exibidos sao de <strong>principal</strong>. Parcelas em atraso estao sujeitas a multa e mora, calculadas no momento do pagamento.</div>
  ${gruposHtml}
  <div class="divider"></div>
  <div class="dir" style="font-weight:bold">${avulso ? 'SALDO DESTE CARNE' : 'SALDO TOTAL EM ABERTO'}: ${reais(totalBalance)}</div>
  ${pixHtml}${waQrHtml}
  <div class="divider"></div>
  <div class="center p">${loja} &mdash; Powered by Aura. &mdash; getaura.com.br</div>
  <br>
  <button onclick="window.print()" style="width:100%;padding:10px;cursor:pointer;font-size:14px">Imprimir</button>
  ${autoPrintScript({ delayMs: 350 })}
</body>
</html>`;
}

module.exports = { buildCarne58Html, UTIL_MM };
