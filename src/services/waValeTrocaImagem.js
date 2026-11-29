// ============================================================
// AURA — Vale-troca em IMAGEM (E6, 29/11/2026)
//
// PNG com o QR `AURA-TROCA:<ID DA VENDA EM MAIUSCULAS>` (o mesmo do cupom: o Caixa bipa e abre a Troca com a venda
// carregada), o prazo da loja e a data da compra. Mesmo estilo do comprovante: `sharp`, fonte do repo, 720 px.
// Sem nome da cliente, sem CPF, sem endereco, sem valores. QR com margem branca e PNG sem paleta (leitura segura).
// ============================================================
'use strict';

const sharp = require('sharp');
const QRCode = require('qrcode');
const { bloco, COR, CONTEUDO, LARGURA } = require('./waComprovanteImagem');
const datas = require('../utils/valeTrocaDatas');

const QR_LADO = 400;

/** dados: { loja, saleId, vendaEm, ate: 'AAAA-MM-DD' } */
async function gerar(dados) {
  const pecas = [];
  let y = 36;
  const centro = (b) => Math.round((LARGURA - b.w) / 2);
  const poeCentro = (b) => { pecas.push({ input: b.input, left: centro(b), top: y }); };

  const loja = await bloco(dados.loja || 'Loja', { tam: 34, bold: true, cor: COR.marca, alinhar: 'center' });
  poeCentro(loja); y += loja.h + 8;
  const titulo = await bloco('Vale-troca', { tam: 30, bold: true, alinhar: 'center' });
  poeCentro(titulo); y += titulo.h + 8;
  const compra = await bloco(`Compra de ${datas.formatarDiaBR(datas.diaEmBrasilia(dados.vendaEm))}`, { tam: 20, cor: COR.suave, alinhar: 'center' });
  poeCentro(compra); y += compra.h + 22;

  const qr = await QRCode.toBuffer(datas.codigoDoVale(dados.saleId), {
    type: 'png', errorCorrectionLevel: 'M', margin: 3, width: QR_LADO, color: { dark: '#000000', light: '#ffffff' },
  });
  pecas.push({ input: qr, left: Math.round((LARGURA - QR_LADO) / 2), top: y });
  y += QR_LADO + 22;

  const ate = await bloco(`Troque até ${datas.formatarDiaBR(dados.ate)}`, { tam: 28, bold: true, alinhar: 'center' });
  poeCentro(ate); y += ate.h + 14;
  const dica = await bloco('Mostre este QR no caixa da loja para trocar sem o comprador.', { tam: 20, cor: COR.suave, alinhar: 'center', largura: CONTEUDO });
  poeCentro(dica); y += dica.h + 12;

  const altura = Math.ceil(y + 28);
  const buffer = await sharp({ create: { width: LARGURA, height: altura, channels: 3, background: '#ffffff' } })
    .composite(pecas)
    .png({ compressionLevel: 9 })
    .toBuffer();
  return { buffer, width: LARGURA, height: altura };
}

module.exports = { gerar, QR_LADO };
