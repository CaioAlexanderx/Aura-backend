// ============================================================
// AURA. — O papel do vale-presente (22/12/2026)
//
// É o que a cliente entrega de presente: sai sem os preços da compra. Não é
// documento fiscal nem parece um (condição 7 do parecer): sem "NFC-e", sem
// chave, sem número de nota. Tem valor, validade, "Vale só nesta loja" e o
// aviso de que o saldo não volta em dinheiro. Textos do mockup v3 (seção 1e).
//
// Bobina de 80 mm (padrão) ou 58 mm. Mesmo desenho do papel de entrega
// (utils/buildDeliverySlipHtml.js): sozinho, ou depois do cupom com uma linha
// de corte. Tudo o que o lojista escreve sai escapado.
// ============================================================
'use strict';

const { qrInlineSvg } = require('./qrInline');
const { comPapelDeEntrega } = require('./buildDeliverySlipHtml');
const { dataBr } = require('./valePresenteTexto');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function reais(v) {
  return 'R$ ' + (Number(v) || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

const CSS = `
    .vp { font-family:Consolas,'Lucida Console',Menlo,'Courier New',monospace; font-size:12px; line-height:1.4; color:#000; text-align:center; overflow-wrap:anywhere; }
    .vp hr { border:0; border-top:1px dashed #000; margin:6px 0; }
    .vp-loja { font-size:14px; font-weight:bold; text-transform:uppercase; }
    .vp-valor { font-size:26px; font-weight:bold; line-height:1.3; }
    .vp-qr { margin:4px 0; }
    .vp-codigo { font-size:14px; font-weight:bold; }
    .vp-regras { text-align:left; font-size:11px; }
    .vp-corte { text-align:center; font-size:11px; margin:14px 0 10px; }`;

/** @param vale { codigo ('VP-XXXX-XXXX'), qr, valor_inicial, para_quem, valido_ate } */
function corpo(vale, loja) {
  const qr = qrInlineSvg(vale.qr, { size: '32mm', margin: 1, ecc: 'M' });
  return `<div class="vp-loja">${esc(loja)}</div>
  <hr>
  <div>VALE-PRESENTE</div>
  <div class="vp-valor">${esc(reais(vale.valor_inicial))}</div>
  ${vale.para_quem ? `<div>Para ${esc(vale.para_quem)}</div>` : ''}
  <hr>
  ${qr ? `<div class="vp-qr">${qr}</div>` : ''}
  <div class="vp-codigo">${esc(vale.codigo)}</div>
  <hr>
  <div class="vp-regras">Válido até ${esc(dataBr(vale.valido_ate))}. Vale só nesta loja. Mostre este vale-presente no caixa.<br>O saldo não volta em dinheiro; o que sobrar continua no vale-presente.</div>`;
}

const CORTE = '<div class="vp-corte">✂ - - - - corte - - - -</div>';

/** O cupom de sempre + um papel por vale, cada um depois da linha de corte. */
function comVales(cupomHtml, vales, loja) {
  if (!vales || !vales.length) return cupomHtml;
  return comPapelDeEntrega(cupomHtml, `
  <div class="vp" data-vale-presente>
  <style>${CSS}</style>
  ${vales.map((v) => `${CORTE}\n  ${corpo(v, loja)}`).join('\n  ')}
  </div>`);
}

/** Os vales sozinhos (2ª via e "Imprimir vale-presente"). */
function documentoDosVales(vales, loja, { format = '80', autoprintScript = '' } = {}) {
  const papel = format === '58' ? '58mm' : '80mm';
  const largura = format === '58' ? '48mm' : '72mm';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <title>Vale-presente</title>
  <style>
    @page { margin: 4mm 5mm; size: ${papel} auto; }
    * { margin:0; padding:0; box-sizing:border-box; }
    body { width:${largura}; color:#000; }
    ${CSS}
    @media print { body { -webkit-print-color-adjust:exact; } button { display:none; } }
  </style>
</head>
<body>
  <div class="vp" data-vale-presente>
  ${vales.map((v) => corpo(v, loja)).join(`\n  ${CORTE}\n  `)}
  </div>
  <br><button onclick="window.print()" style="width:100%;padding:8px;margin-top:8px;cursor:pointer">Imprimir</button>
  ${autoprintScript}
</body>
</html>`;
}

module.exports = { comVales, documentoDosVales, reais };
