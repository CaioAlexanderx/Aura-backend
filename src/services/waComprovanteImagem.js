// ============================================================
// AURA — Comprovante da compra em IMAGEM (E4, 29/11/2026)
//
// PNG feito no servidor com `sharp` (texto Pango com `fontfile`): o container pode nao ter fonte nenhuma, entao a
// fonte vai junto, dentro do repo (assets/fonts, licenca OFL no mesmo diretorio). Largura 720 px, altura conforme
// o conteudo, fundo branco. Ate 30 itens; depois "e mais N itens". Sem CPF e sem endereco da cliente.
//
// Puro: recebe os dados prontos (quem le a venda e waRespostasAura.js) e devolve { buffer, width, height }.
// Todo texto e escapado (markup Pango): nome de produto com & ou < nao quebra nem injeta marcacao.
// ============================================================
'use strict';

const path = require('path');
const sharp = require('sharp');
const R = require('./waFilaRegras');

const FAMILIA = 'Zen Kaku Gothic New';
const FONTE_REGULAR = path.join(__dirname, '..', '..', 'assets', 'fonts', 'ZenKakuGothicNew_400Regular.ttf');
const FONTE_BOLD = path.join(__dirname, '..', '..', 'assets', 'fonts', 'ZenKakuGothicNew_700Bold.ttf');

const LARGURA = 720;
const MARGEM = 40;
const CONTEUDO = LARGURA - MARGEM * 2;
const COL_VALOR = 190;
const COL_NOME = CONTEUDO - COL_VALOR - 16;
const MAX_ITENS = 30;
const COR = { tinta: '#1f2937', suave: '#6b7280', linha: '#e5e7eb', marca: '#7c3aed' };

function esc(s) {
  return String(s == null ? '' : s)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// Um bloco de texto como imagem RGBA. wrap por palavra, e por letra quando a palavra nao cabe.
async function bloco(texto, { tam = 22, bold = false, cor = COR.tinta, largura = CONTEUDO, alinhar = 'left' } = {}) {
  const markup = `<span foreground="${cor}">${esc(texto)}</span>`;
  const { data, info } = await sharp({
    text: {
      text: markup,
      font: `${FAMILIA}${bold ? ' Bold' : ''} ${tam}`,
      fontfile: bold ? FONTE_BOLD : FONTE_REGULAR,
      width: largura,
      dpi: 72,
      rgba: true,
      wrap: 'word-char',
      align: alinhar,
      spacing: Math.round(tam * 0.05),
    },
  }).png().toBuffer({ resolveWithObject: true });
  return { input: data, w: info.width, h: info.height };
}

const brl = R.reais;

function quandoEmSP(quando) {
  const d = quando instanceof Date ? quando : new Date(quando);
  if (Number.isNaN(d.getTime())) return '';
  const p = {};
  new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return `${p.day}/${p.month}/${p.year} às ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

/**
 * dados: {
 *   loja, quando, troca?: bool,
 *   itens: [{ nome, detalhe?, qtd, unit, total, desconto? }],
 *   devolvidos?: [{ nome, qtd, valor }],
 *   subtotal, desconto, total,
 *   formas: [{ rotulo, valor }]
 * }
 */
async function gerar(dados) {
  const pecas = []; // { input, left, top }
  let y = 36;
  const poe = (b, x = MARGEM) => { pecas.push({ input: b.input, left: x, top: y }); };
  const linha = (cor = COR.linha) => { pecas.push({ input: { create: { width: CONTEUDO, height: 2, channels: 3, background: cor } }, left: MARGEM, top: y }); y += 2; };

  const loja = await bloco(dados.loja || 'Loja', { tam: 34, bold: true, cor: COR.marca });
  poe(loja); y += loja.h + 6;
  const sub = await bloco(`${dados.troca ? 'Comprovante da troca' : 'Comprovante da compra'}  ·  ${quandoEmSP(dados.quando)}`, { tam: 20, cor: COR.suave });
  poe(sub); y += sub.h + 18;
  linha(); y += 18;

  const itens = Array.isArray(dados.itens) ? dados.itens : [];
  for (const it of itens.slice(0, MAX_ITENS)) {
    const qtd = Number(it.qtd);
    const qtdTxt = Number.isInteger(qtd) ? String(qtd) : String(qtd).replace('.', ',');
    const nome = await bloco(`${qtdTxt}× ${it.nome}${it.detalhe ? ` (${it.detalhe})` : ''}`, { tam: 22, largura: COL_NOME });
    const val = await bloco(brl(it.total), { tam: 22, bold: true, largura: COL_VALOR, alinhar: 'right' });
    poe(nome); poe(val, MARGEM + CONTEUDO - val.w);
    y += Math.max(nome.h, val.h);
    const desc = Number(it.desconto) > 0 ? Number(it.desconto) : 0;
    if (qtd !== 1 || desc) {
      const miudo = await bloco(`${qtd !== 1 ? `${brl(it.unit)} cada` : ''}${qtd !== 1 && desc ? '  ·  ' : ''}${desc ? `desconto ${brl(desc)}` : ''}`, { tam: 18, cor: COR.suave, largura: COL_NOME });
      poe(miudo); y += miudo.h + 2;
    }
    y += 18;
  }
  if (itens.length > MAX_ITENS) {
    const mais = itens.length - MAX_ITENS;
    const b = await bloco(`e mais ${mais} ${mais === 1 ? 'item' : 'itens'}`, { tam: 20, cor: COR.suave });
    poe(b); y += b.h + 12;
  }
  for (const d of (dados.devolvidos || []).slice(0, MAX_ITENS)) {
    const nome = await bloco(`Devolvido: ${Number(d.qtd)}× ${d.nome}`, { tam: 20, cor: COR.suave, largura: COL_NOME });
    const val = await bloco(`− ${brl(d.valor)}`, { tam: 20, cor: COR.suave, largura: COL_VALOR, alinhar: 'right' });
    poe(nome); poe(val, MARGEM + CONTEUDO - val.w);
    y += Math.max(nome.h, val.h) + 10;
  }

  y += 4; linha(); y += 18;

  const par = async (rotulo, valor, o = {}) => {
    const l = await bloco(rotulo, { tam: o.tam || 22, bold: !!o.bold, cor: o.cor || COR.tinta, largura: COL_NOME });
    const v = await bloco(valor, { tam: o.tam || 22, bold: !!o.bold, cor: o.cor || COR.tinta, largura: COL_VALOR, alinhar: 'right' });
    poe(l); poe(v, MARGEM + CONTEUDO - v.w);
    y += Math.max(l.h, v.h) + (o.espaco == null ? 12 : o.espaco);
  };
  const desconto = Number(dados.desconto) || 0;
  if (desconto > 0) {
    await par('Subtotal', brl(dados.subtotal), { cor: COR.suave });
    await par('Desconto', `− ${brl(desconto)}`, { cor: COR.suave });
  }
  await par('Total', brl(dados.total), { tam: 30, bold: true, espaco: 18 });

  const formas = Array.isArray(dados.formas) ? dados.formas : [];
  if (formas.length) {
    const t = await bloco('Forma de pagamento', { tam: 18, cor: COR.suave });
    poe(t); y += t.h + 6;
    for (const f of formas) await par(f.rotulo, f.valor == null ? '' : brl(f.valor), { tam: 21 });
  }

  y += 14; linha(); y += 16;
  const rodape = await bloco('Comprovante sem valor fiscal. Obrigada pela preferência!', { tam: 18, cor: COR.suave, alinhar: 'center' });
  poe(rodape, Math.round((LARGURA - rodape.w) / 2)); y += rodape.h + 32;

  const altura = Math.ceil(y);
  const buffer = await sharp({ create: { width: LARGURA, height: altura, channels: 3, background: '#ffffff' } })
    .composite(pecas)
    .png({ compressionLevel: 9, palette: true, quality: 90 })
    .toBuffer();
  return { buffer, width: LARGURA, height: altura };
}

module.exports = { gerar, esc, LARGURA, MAX_ITENS, FONTE_REGULAR, FONTE_BOLD, quandoEmSP };
