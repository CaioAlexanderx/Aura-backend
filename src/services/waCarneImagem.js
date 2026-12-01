// ============================================================
// AURA — Carne em IMAGEM: parcelas em aberto da cliente (E6, 29/11/2026)
//
// Mesmo estilo do comprovante (waComprovanteImagem): PNG feito com `sharp` e a fonte do repo, 720 px de largura,
// fundo branco. Uma linha por parcela: parcela (3 de 12), vencimento e valor em aberto. Ate 24 linhas; o resto vira
// "e mais N parcelas" e o total em aberto soma TODAS. Sem Pix, sem CPF, sem endereco e sem o nome da cliente.
//
// Puro: recebe os dados prontos e devolve { buffer, width, height }. Todo texto passa por bloco() (escapado).
// ============================================================
'use strict';

const sharp = require('sharp');
const { bloco, COR, MARGEM, CONTEUDO, LARGURA, brl, quandoEmSP } = require('./waComprovanteImagem');
const R = require('./waFilaRegras');

// Aviso de parcela vencida: ambar escuro, nunca vermelho.
const COR_VENCIDA = '#b45309';

const MAX_LINHAS = 24;
const COL_PARCELA = 200;
const COL_VALOR = 190;
const COL_VENC = CONTEUDO - COL_PARCELA - COL_VALOR;

function dataBR(iso) {
  const [a, m, d] = String(iso || '').slice(0, 10).split('-');
  return a && m && d ? `${d}/${m}/${a}` : '';
}

/**
 * dados: { loja, quando, parcelas: [{ numero, total, vencimento: 'AAAA-MM-DD', valor }] } (da mais antiga para a mais nova)
 */
async function gerar(dados) {
  const pecas = [];
  let y = 36;
  const poe = (b, x = MARGEM) => { pecas.push({ input: b.input, left: x, top: y }); };
  const linha = (cor = COR.linha) => { pecas.push({ input: { create: { width: CONTEUDO, height: 2, channels: 3, background: cor } }, left: MARGEM, top: y }); y += 2; };

  const loja = await bloco(dados.loja || 'Loja', { tam: 34, bold: true, cor: COR.marca });
  poe(loja); y += loja.h + 6;
  const sub = await bloco(`Parcelas em aberto  ·  ${quandoEmSP(dados.quando || new Date()).split(' às ')[0]}`, { tam: 20, cor: COR.suave });
  poe(sub); y += sub.h + 18;
  linha(); y += 28;

  const hoje = R.hojeBRT(dados.quando ? new Date(dados.quando).getTime() : Date.now());
  const trio = async (a, b, c, o = {}) => {
    const opt = { tam: o.tam || 22, bold: !!o.bold, cor: o.cor || COR.tinta };
    const x1 = await bloco(a, { ...opt, largura: COL_PARCELA });
    const x2 = await bloco(b, { ...opt, largura: 150 });
    const x3 = await bloco(c, { ...opt, largura: COL_VALOR, alinhar: 'right' });
    poe(x1); poe(x2, MARGEM + COL_PARCELA); poe(x3, MARGEM + CONTEUDO - x3.w);
    let alto = Math.max(x1.h, x2.h, x3.h);
    if (o.vencida) {
      const v = await bloco('venceu', { tam: 18, bold: true, cor: COR_VENCIDA, largura: 100 });
      pecas.push({ input: v.input, left: MARGEM + COL_PARCELA + x2.w + 10, top: y + Math.max(0, Math.round((x2.h - v.h) / 2)) });
    }
    y += alto + (o.espaco == null ? 14 : o.espaco);
  };

  await trio('Parcela', 'Vencimento', 'Valor', { tam: 18, cor: COR.suave, espaco: 10 });
  const parcelas = Array.isArray(dados.parcelas) ? dados.parcelas : [];
  for (const p of parcelas.slice(0, MAX_LINHAS)) {
    await trio(`${p.numero} de ${p.total}`, dataBR(p.vencimento), brl(p.valor), { vencida: String(p.vencimento).slice(0, 10) < hoje });
  }
  if (parcelas.length > MAX_LINHAS) {
    const mais = parcelas.length - MAX_LINHAS;
    const b = await bloco(`e mais ${mais} ${mais === 1 ? 'parcela' : 'parcelas'}`, { tam: 20, cor: COR.suave });
    poe(b); y += b.h + 12;
  }

  y += 2; linha(); y += 18;
  const soma = parcelas.reduce((a, p) => a + (Number(p.valor) || 0), 0);
  const rot = await bloco(`Total em aberto  ·  ${parcelas.length} ${parcelas.length === 1 ? 'parcela' : 'parcelas'}`, { tam: 22, bold: true, largura: CONTEUDO - COL_VALOR - 16 });
  const val = await bloco(brl(soma), { tam: 28, bold: true, largura: COL_VALOR, alinhar: 'right' });
  poe(rot); poe(val, MARGEM + CONTEUDO - val.w);
  y += Math.max(rot.h, val.h) + 18;

  linha(); y += 16;
  const rodape = await bloco('Valores das parcelas. Parcela em atraso pode ter multa e juros. Qualquer dúvida, é só falar com a loja.', { tam: 18, cor: COR.suave, alinhar: 'center', largura: CONTEUDO - 40 });
  poe(rodape, Math.round((LARGURA - rodape.w) / 2)); y += rodape.h + 32;

  const altura = Math.ceil(y);
  const buffer = await sharp({ create: { width: LARGURA, height: altura, channels: 3, background: '#ffffff' } })
    .composite(pecas)
    .png({ compressionLevel: 9, palette: true, quality: 90 })
    .toBuffer();
  return { buffer, width: LARGURA, height: altura };
}

module.exports = { gerar, MAX_LINHAS };
