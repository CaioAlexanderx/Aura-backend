// ============================================================
// AURA. — Relatório de notas fiscais: o PDF (18/12/2026)
//
// pdfkit, A4 retrato, Helvetica (WinAnsi cobre os acentos; textoPdf troca
// o que não cabe). Visual do relatório de referência aprovado pelo Teo:
//   - cabeçalho: logo da loja (ou as iniciais numa caixa violeta), razão
//     social, fantasia, CNPJ/CPF · IE · IM, endereço; à direita "RELATÓRIO
//     DE NOTAS FISCAIS", o nome do período e as datas; régua escura;
//   - linha de filtros (tipos, status, gerado em);
//   - cartões: o primeiro, escuro, com o total autorizado; um por tipo;
//   - barras por dia (valor autorizado, empilhado por tipo);
//   - mini-tabelas de status e da NFS-e (ISS); aviso das notas pendentes;
//   - uma tabela por tipo, em ordem de data: cabeçalho repetido a cada
//     página, linhas zebradas, nota não autorizada com fundo tingido,
//     status em pílula, chave de acesso inteira numa linha monoespaçada;
//     ao fim, "Total autorizado · N notas";
//   - "Documento emitido pela Aura - www.getaura.com.br" pequeno no canto
//     do cabeçalho e, em toda página, acima de "Página X de Y";
//   - rodapé em toda página: nome da loja · relatório · período.
// A logo é baixada com tempo-limite de 5 s e convertida para PNG (sharp);
// qualquer falha cai nas iniciais: o PDF sai sempre.
// ============================================================
'use strict';

const PDFDocument = require('pdfkit');
const { textoPdf } = require('./nfseNacional/danfseLocal');
// Nome na frente = nome da loja (regra única, utils/nomeDaLoja); a razão
// social vai na linha de identificação fiscal, junto do CNPJ.
const { nomeDaLoja, razaoSocialDaLoja } = require('../utils/nomeDaLoja');
const {
  TIPOS, GRUPOS, ROTULO_TIPO, ROTULO_GRUPO, emBrasilia, dataBr, brl, formatarDoc,
} = require('./relatorioNotas');

const A4 = { w: 595.28, h: 841.89 };
const M = 36;
const W = A4.w - M * 2;
const LIMITE_Y = A4.h - 46; // fim da área de conteúdo (o rodapé fica abaixo)

const COR = {
  tinta: '#18181b',
  texto: '#3f3f46',
  cinza: '#71717a',
  cinzaClaro: '#a1a1aa',
  linha: '#e4e4e7',
  zebra: '#fafafa',
  escuro: '#1f1d24',
  violeta: '#7c3aed',
  lilas: '#a78bfa',
};
const COR_TIPO = { nfse: '#27272a', nfce: COR.lilas, nfe: COR.violeta };
const PILULA = {
  autorizada: { fundo: '#dcfce7', texto: '#15803d' },
  pendente: { fundo: '#fef3c7', texto: '#b45309' },
  rejeitada: { fundo: '#fee2e2', texto: '#b91c1c' },
  cancelada: { fundo: '#f4f4f5', texto: '#52525b' },
};
const TINTA_LINHA = { cancelada: '#f6f6f7', rejeitada: '#fef5f5', pendente: '#fffaeb' };
const ROTULO_CARTAO = { nfse: 'NFS-E · SERVIÇOS', nfce: 'NFC-E · CONSUMIDOR', nfe: 'NF-E · MODELO 55' };
const TITULO_SECAO = { nfse: 'NFS-e · Serviços', nfce: 'NFC-e · Consumidor', nfe: 'NF-e · Modelo 55' };
// ordem das seções e dos cartões: serviço primeiro, como na referência
const ORDEM = ['nfse', 'nfce', 'nfe'];

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto',
  'setembro', 'outubro', 'novembro', 'dezembro'];
const SEMANA = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const t = (s) => textoPdf(s);

/** Corta o texto com reticências para caber na largura (fonte/tamanho atuais). */
function caber(doc, s, largura) {
  const txt = t(s);
  if (doc.widthOfString(txt) <= largura) return txt;
  let lo = 0;
  let hi = txt.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (doc.widthOfString(txt.slice(0, mid).trimEnd() + '…') <= largura) lo = mid; else hi = mid - 1;
  }
  return txt.slice(0, lo).trimEnd() + '…';
}

/** Escreve numa linha só, sem quebrar e sem disparar página nova. */
function linha(doc, s, x, y, opts = {}) {
  doc.text(s, x, y, { lineBreak: false, ...opts });
}

function nomeDoPeriodo(de, ate) {
  const [a1, m1, d1] = de.split('-').map(Number);
  const [a2, m2] = ate.split('-').map(Number);
  if (de === ate) return `${d1} de ${MESES[m1 - 1]} de ${a1}`;
  if (a1 === a2 && m1 === m2) return `${cap(MESES[m1 - 1])} de ${a1}`;
  if (a1 === a2) return `${cap(MESES[m1 - 1])} a ${MESES[m2 - 1]} de ${a1}`;
  return `${cap(MESES[m1 - 1])} de ${a1} a ${MESES[m2 - 1]} de ${a2}`;
}

function juntarComE(itens) {
  if (itens.length <= 1) return itens.join('');
  return itens.slice(0, -1).join(', ') + ' e ' + itens[itens.length - 1];
}

function iniciais(nome) {
  const PULAR = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'ltda', 'me', 'mei', 'eireli', 'sa', 's/a', 'epp']);
  const palavras = String(nome || '').split(/\s+/).filter((p) => p && !PULAR.has(p.toLowerCase()));
  const ini = palavras.slice(0, 2).map((p) => p.replace(/[^0-9A-Za-zÀ-ÿ]/g, '').charAt(0)).join('').toUpperCase();
  return ini || 'A';
}

function enderecoDe(e) {
  const rua = [e.address_street, e.address_number].filter(Boolean).join(', ');
  const partes = [
    [rua, e.address_complement].filter(Boolean).join(' - '),
    e.address_district,
    [e.address_city, e.address_state].filter(Boolean).join('/'),
    e.address_zip ? `CEP ${String(e.address_zip).replace(/^(\d{5})(\d{3})$/, '$1-$2')}` : '',
  ].filter(Boolean);
  return partes.length ? partes.join(' · ') : String(e.address || '').trim();
}

// ── Logo ────────────────────────────────────────────────────
function pareceImagem(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  return null;
}

/**
 * Baixa a logo (https ou data:image) e devolve um PNG/JPEG que o pdfkit lê.
 * Qualquer falha → null (o PDF usa as iniciais).
 */
async function carregarLogo(url, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  try {
    const u = String(url || '').trim();
    if (!u) return null;
    let bruto = null;
    const data = u.match(/^data:image\/[a-z+.-]+;base64,(.+)$/i);
    if (data) {
      bruto = Buffer.from(data[1], 'base64');
    } else {
      if (!/^https:\/\//i.test(u) || typeof fetchImpl !== 'function') return null;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const resp = await fetchImpl(u, { signal: ctrl.signal, redirect: 'follow' });
        if (!resp || !resp.ok) return null;
        bruto = Buffer.from(await resp.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
    }
    if (!bruto || !bruto.length || bruto.length > 8 * 1024 * 1024) return null;
    try {
      const sharp = require('sharp');
      return await sharp(bruto).resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    } catch (_) {
      // sem sharp (ou formato que ele não lê): PNG/JPEG vão direto
      return pareceImagem(bruto) ? bruto : null;
    }
  } catch (_) {
    return null;
  }
}

// ── Peças de desenho ────────────────────────────────────────
function pilula(doc, grupo, x, y) {
  const p = PILULA[grupo];
  const txt = ROTULO_GRUPO[grupo];
  doc.font('Helvetica-Bold').fontSize(6.3);
  const w = doc.widthOfString(txt) + 9;
  doc.roundedRect(x, y, w, 10, 5).fill(p.fundo);
  doc.fillColor(p.texto);
  linha(doc, txt, x + 4.5, y + 2.2);
  return w;
}

function rotulosEmLinha(doc, partes, x, y, largura) {
  let cx = x;
  const fim = x + largura;
  partes.forEach(([rot, val], i) => {
    if (cx >= fim) return;
    if (i > 0) {
      doc.font('Helvetica').fontSize(8).fillColor(COR.cinzaClaro);
      const sep = '  ·  ';
      linha(doc, sep, cx, y);
      cx += doc.widthOfString(sep);
    }
    doc.font('Helvetica-Bold').fontSize(8).fillColor(COR.tinta);
    const r = t(rot) + ' ';
    linha(doc, r, cx, y);
    cx += doc.widthOfString(r);
    doc.font('Helvetica').fontSize(8).fillColor(COR.texto);
    const v = caber(doc, val, Math.max(0, fim - cx));
    linha(doc, v, cx, y);
    cx += doc.widthOfString(v);
  });
}

function cabecalho(doc, { empresa, filtros, logo, agora }) {
  const nome = String(nomeDaLoja(empresa) || '').trim();
  const razaoSocial = String(razaoSocialDaLoja(empresa) || '').trim();
  // linha fiscal: a razão social só quando difere do nome mostrado
  const razaoFiscal = razaoSocial && razaoSocial !== nome ? razaoSocial : '';
  let xTexto;
  let fundoLogo;
  let desenhouLogo = false;
  if (logo) {
    try {
      doc.image(logo, M, M, { fit: [78, 56], align: 'left', valign: 'center' });
      xTexto = M + 78 + 14;
      fundoLogo = M + 56;
      desenhouLogo = true;
    } catch (_) { desenhouLogo = false; }
  }
  if (!desenhouLogo) {
    doc.roundedRect(M, M, 52, 52, 9).fill(COR.violeta);
    doc.font('Helvetica-Bold').fontSize(19).fillColor('#ffffff');
    doc.text(t(iniciais(nome)), M, M + 16, { width: 52, align: 'center', lineBreak: false });
    xTexto = M + 52 + 14;
    fundoLogo = M + 52;
  }

  const larguraDireita = 170;
  const xDireita = M + W - larguraDireita;
  const larguraTexto = xDireita - 14 - xTexto;
  let y = M + 2;
  doc.font('Helvetica-Bold').fontSize(12.5).fillColor(COR.tinta);
  linha(doc, caber(doc, nome, larguraTexto), xTexto, y);
  y += 16;
  if (razaoFiscal) {
    doc.font('Helvetica').fontSize(8.5).fillColor(COR.cinza);
    linha(doc, caber(doc, razaoFiscal, larguraTexto), xTexto, y);
    y += 12;
  }
  const docs = [];
  if (empresa.cnpj) docs.push(['CNPJ', formatarDoc(empresa.cnpj)]);
  else if (empresa.cpf) docs.push(['CPF', formatarDoc(empresa.cpf)]);
  if (empresa.inscricao_estadual) docs.push(['IE', String(empresa.inscricao_estadual)]);
  if (empresa.inscricao_municipal) docs.push(['IM', String(empresa.inscricao_municipal)]);
  if (docs.length) {
    rotulosEmLinha(doc, docs, xTexto, y, larguraTexto);
    y += 12;
  }
  const endereco = enderecoDe(empresa);
  if (endereco) {
    doc.font('Helvetica').fontSize(8).fillColor(COR.texto);
    doc.text(t(endereco), xTexto, y, { width: larguraTexto, height: 20, ellipsis: true });
    y += Math.min(20, doc.heightOfString(t(endereco), { width: larguraTexto })) + 2;
  }

  // assinatura da Aura no cantinho, acima do bloco da direita
  assinaturaAura(doc, xDireita, M - 14, larguraDireita);

  // bloco da direita
  doc.font('Helvetica').fontSize(6.5).fillColor(COR.cinza);
  doc.text(t('RELATÓRIO DE NOTAS FISCAIS'), xDireita, M + 2, { width: larguraDireita, align: 'right', characterSpacing: 1.2, lineBreak: false });
  const periodo = t(nomeDoPeriodo(filtros.de, filtros.ate));
  let tam = 16;
  doc.font('Helvetica-Bold');
  while (tam > 9 && doc.fontSize(tam).widthOfString(periodo) > larguraDireita) tam -= 0.5;
  doc.fillColor(COR.tinta).fontSize(tam);
  doc.text(periodo, xDireita, M + 14, { width: larguraDireita, align: 'right', lineBreak: false });
  doc.font('Helvetica').fontSize(8.5).fillColor(COR.texto);
  doc.text(t(`${dataBr(filtros.de)} a ${dataBr(filtros.ate)}`), xDireita, M + 34, { width: larguraDireita, align: 'right', lineBreak: false });

  y = Math.max(y, fundoLogo, M + 46) + 10;
  doc.lineWidth(1.6).strokeColor(COR.tinta).moveTo(M, y).lineTo(M + W, y).stroke();
  y += 10;

  // linha de filtros
  const tipos = ORDEM.filter((k) => filtros.tipos.includes(k)).map((k) => ROTULO_TIPO[k]);
  const status = filtros.status.length === GRUPOS.length ? 'todos'
    : juntarComE(filtros.status.map((g) => ({ autorizada: 'autorizadas', cancelada: 'canceladas', rejeitada: 'rejeitadas', pendente: 'pendentes' })[g]));
  const g = emBrasilia(agora);
  rotulosEmLinha(doc, [
    ['Tipos:', juntarComE(tipos)], ['Status:', status], ['Gerado em:', `${g.data} às ${g.hhmm}`],
  ], M, y, W);
  return y + 20;
}

function cartoes(doc, y, { filtros, resumo, notas }) {
  const tipos = ORDEM.filter((k) => filtros.tipos.includes(k));
  const gap = 8;
  const h = 68;
  const largHero = tipos.length >= 3 ? 158 : 190;
  const largTipo = tipos.length ? (W - largHero - gap * tipos.length) / tipos.length : 0;

  // total autorizado
  doc.roundedRect(M, y, largHero, h, 6).fill(COR.escuro);
  doc.font('Helvetica').fontSize(6.3).fillColor('#d4d4d8');
  linha(doc, t('TOTAL AUTORIZADO NO PERÍODO'), M + 11, y + 11, { characterSpacing: 1 });
  const total = t(brl(resumo.total.valor));
  let tam = 17;
  doc.font('Helvetica-Bold');
  while (tam > 9 && doc.fontSize(tam).widthOfString(total) > largHero - 22) tam -= 0.5;
  doc.fillColor('#ffffff');
  linha(doc, total, M + 11, y + 24);
  const qAut = resumo.por_status.autorizada.quantidade;
  doc.font('Helvetica').fontSize(8).fillColor('#d4d4d8');
  linha(doc, t(`${qAut} ${qAut === 1 ? 'nota autorizada' : 'notas autorizadas'}`), M + 11, y + 47);

  tipos.forEach((k, i) => {
    const x = M + largHero + gap + i * (largTipo + gap);
    doc.lineWidth(0.8).strokeColor(COR.linha).roundedRect(x, y, largTipo, h, 6).stroke();
    doc.rect(x + 11, y + 11.5, 5.5, 5.5).fill(COR_TIPO[k]);
    doc.font('Helvetica').fontSize(6.3).fillColor(COR.cinza);
    linha(doc, t(ROTULO_CARTAO[k]), x + 21, y + 11, { characterSpacing: 1 });
    const v = t(brl(resumo.por_tipo[k].valor));
    let tv = 15;
    doc.font('Helvetica-Bold');
    while (tv > 8 && doc.fontSize(tv).widthOfString(v) > largTipo - 22) tv -= 0.5;
    doc.fillColor(COR.tinta);
    linha(doc, v, x + 11, y + 25);
    const q = resumo.por_tipo[k].quantidade;
    // linha 1: autorizadas; linha 2 (menor): as outras situações
    const plural = { autorizada: ['autorizada', 'autorizadas'], cancelada: ['cancelada', 'canceladas'],
      rejeitada: ['rejeitada', 'rejeitadas'], pendente: ['pendente', 'pendentes'] };
    const contar = (g) => notas.filter((n) => n.tipo === k && n.status === g).length;
    const qAutTipo = contar('autorizada');
    const sub1 = !q ? 'Nenhuma nota no período' : `${qAutTipo} ${plural.autorizada[qAutTipo === 1 ? 0 : 1]}`;
    const sub2 = GRUPOS.filter((g) => g !== 'autorizada').map((g) => [g, contar(g)])
      .filter(([, qtd]) => qtd > 0)
      .map(([g, qtd]) => `${qtd} ${plural[g][qtd === 1 ? 0 : 1]}`)
      .join(' · ');
    doc.font('Helvetica').fontSize(8).fillColor(COR.texto);
    linha(doc, caber(doc, sub1, largTipo - 22), x + 11, y + 44);
    if (sub2) {
      doc.fontSize(7).fillColor(COR.cinza);
      // não cabe: resume em "N fora do total autorizado"
      const fora = q - qAutTipo;
      const txt2 = doc.widthOfString(t(sub2)) <= largTipo - 22 ? sub2 : `${fora} fora do total autorizado`;
      linha(doc, caber(doc, txt2, largTipo - 22), x + 11, y + 55);
    }
  });
  return y + h + 18;
}

function barrasPorDia(doc, y, { notas, filtros }) {
  const autorizadas = notas.filter((n) => n.status === 'autorizada' && n.data);
  if (!autorizadas.length) return y;
  const tipos = ORDEM.filter((k) => filtros.tipos.includes(k));
  const chaveDia = (d) => { const b = emBrasilia(d); return `${b.ano}-${String(b.mes).padStart(2, '0')}-${String(b.dia).padStart(2, '0')}`; };
  let porBalde = new Map();
  for (const n of autorizadas) {
    const k = chaveDia(n.data);
    if (!porBalde.has(k)) porBalde.set(k, { nfse: 0, nfce: 0, nfe: 0 });
    porBalde.get(k)[n.tipo] += n.valor;
  }
  let mensal = false;
  if (porBalde.size > 31) {
    mensal = true;
    const m = new Map();
    for (const [k, v] of porBalde) {
      const km = k.slice(0, 7);
      if (!m.has(km)) m.set(km, { nfse: 0, nfce: 0, nfe: 0 });
      for (const tp of TIPOS) m.get(km)[tp] += v[tp];
    }
    porBalde = m;
  }
  const baldes = [...porBalde.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  doc.font('Helvetica-Bold').fontSize(10).fillColor(COR.tinta);
  const titulo = mensal ? 'Emissão por mês' : 'Emissão por dia';
  linha(doc, t(titulo), M, y);
  const wt = doc.widthOfString(t(titulo));
  doc.font('Helvetica').fontSize(7.5).fillColor(COR.cinza);
  linha(doc, t(`valor autorizado, ${juntarComE(tipos.map((k) => ROTULO_TIPO[k]))}`), M + wt + 7, y + 2);
  y += 16;

  const hCaixa = 118;
  doc.lineWidth(0.8).strokeColor(COR.linha).roundedRect(M, y, W, hCaixa, 6).stroke();
  const pad = 12;
  const areaW = W - pad * 2;
  const slot = areaW / baldes.length;
  const barW = Math.min(34, Math.max(3, slot - 5));
  const topo = y + 24;
  const base = y + 82;
  const altura = base - topo;
  const max = Math.max(...baldes.map(([, v]) => v.nfse + v.nfce + v.nfe), 0.01);
  const mostrarRotulo = slot >= 18;

  baldes.forEach(([k, v], i) => {
    const cx = M + pad + slot * i + slot / 2;
    const x = cx - barW / 2;
    let yy = base;
    for (const tp of ORDEM) {
      const hh = (v[tp] / max) * altura;
      if (hh <= 0) continue;
      doc.rect(x, yy - hh, barW, hh).fill(COR_TIPO[tp]);
      yy -= hh;
    }
    if (mostrarRotulo) {
      const soma = Math.round(v.nfse + v.nfce + v.nfe);
      doc.font('Helvetica').fontSize(slot >= 28 ? 6.5 : 5.2).fillColor(COR.cinza);
      const lbl = soma.toLocaleString('pt-BR');
      doc.text(lbl, cx - slot / 2, y + 10, { width: slot, align: 'center', lineBreak: false });
      const [aa, mm, dd] = k.split('-');
      const l1 = mensal ? MESES[Number(mm) - 1].slice(0, 3) : dd;
      const l2 = mensal ? aa.slice(2) : SEMANA[new Date(Date.UTC(+aa, +mm - 1, +dd)).getUTCDay()];
      doc.font('Helvetica-Bold').fontSize(6.5).fillColor(COR.tinta);
      doc.text(t(l1), cx - slot / 2, base + 4, { width: slot, align: 'center', lineBreak: false });
      doc.font('Helvetica').fontSize(5.8).fillColor(COR.cinzaClaro);
      doc.text(t(l2), cx - slot / 2, base + 12, { width: slot, align: 'center', lineBreak: false });
    }
  });
  // legenda
  let lx = M + pad;
  const ly = y + hCaixa - 13;
  for (const tp of tipos) {
    doc.rect(lx, ly + 1, 5.5, 5.5).fill(COR_TIPO[tp]);
    doc.font('Helvetica').fontSize(7).fillColor(COR.texto);
    linha(doc, ROTULO_TIPO[tp], lx + 9, ly);
    lx += 9 + doc.widthOfString(ROTULO_TIPO[tp]) + 14;
  }
  return y + hCaixa + 12;
}

function miniTabela(doc, x, y, largura, titulo, linhas) {
  const hLinha = 17;
  const h = 22 + hLinha * linhas.length + 4;
  doc.lineWidth(0.8).strokeColor(COR.linha).roundedRect(x, y, largura, h, 6).stroke();
  const cNotas = x + largura * 0.46;
  const cFim = x + largura - 11;
  doc.font('Helvetica').fontSize(6.3).fillColor(COR.cinza);
  linha(doc, t(titulo), x + 11, y + 10, { characterSpacing: 1 });
  linha(doc, 'NOTAS', cNotas, y + 10, { characterSpacing: 1 });
  doc.text('VALOR', cFim - 60, y + 10, { width: 60, align: 'right', characterSpacing: 1, lineBreak: false });
  let yy = y + 22;
  linhas.forEach((l, i) => {
    if (i > 0) doc.lineWidth(0.5).strokeColor('#f0f0f2').moveTo(x + 11, yy).lineTo(cFim, yy).stroke();
    if (l.grupo) pilula(doc, l.grupo, x + 11, yy + 3.5);
    else {
      doc.font('Helvetica').fontSize(7.8).fillColor(COR.tinta);
      linha(doc, caber(doc, l.rotulo, cNotas - x - 16), x + 11, yy + 5);
    }
    doc.font('Helvetica').fontSize(7.8).fillColor(COR.tinta);
    linha(doc, t(l.notas), cNotas, yy + 5);
    doc.text(t(l.valor), cFim - 90, yy + 5, { width: 90, align: 'right', lineBreak: false });
    yy += hLinha;
  });
  return y + h;
}

function blocoResumo(doc, y, { notas, filtros, resumo }) {
  const temNfse = filtros.tipos.includes('nfse');
  const larg = (W - 10) / 2;
  const linhasStatus = filtros.status.map((g) => ({
    grupo: g, notas: String(resumo.por_status[g].quantidade), valor: brl(resumo.por_status[g].valor),
  }));
  const fimA = miniTabela(doc, M, y, larg, 'STATUS', linhasStatus);
  let fimB = y;
  if (temNfse) {
    const nfse = notas.filter((n) => n.tipo === 'nfse' && n.status === 'autorizada');
    const comTomador = nfse.filter((n) => n.destinatario_doc || n.destinatario_nome);
    const soma = (arr, f) => arr.reduce((s, n) => s + Math.round((f(n) || 0) * 100), 0) / 100;
    const destacado = nfse.filter((n) => n.iss && !n.iss_retido);
    const retido = nfse.filter((n) => n.iss && n.iss_retido);
    fimB = miniTabela(doc, M + larg + 10, y, larg, 'NFS-E AUTORIZADAS', [
      { rotulo: 'Tomador identificado', notas: String(comTomador.length), valor: brl(soma(comTomador, (n) => n.valor)) },
      { rotulo: 'ISS destacado', notas: destacado.length ? String(destacado.length) : '—', valor: brl(soma(destacado, (n) => n.iss)) },
      { rotulo: 'ISS retido pelo tomador', notas: retido.length ? String(retido.length) : '—', valor: brl(soma(retido, (n) => n.iss)) },
    ]);
  }
  y = Math.max(fimA, fimB) + 12;

  const pend = resumo.por_status.pendente.quantidade;
  const rej = resumo.por_status.rejeitada.quantidade;
  if (pend || rej) {
    const partes = [];
    if (pend) partes.push(`${pend} ${pend === 1 ? 'nota pendente' : 'notas pendentes'}`);
    if (rej) partes.push(`${rej} ${rej === 1 ? 'rejeitada' : 'rejeitadas'}`);
    const forte = t(juntarComE(partes) + ':');
    const resto = t(' não entram no total autorizado e aparecem destacadas na lista.');
    doc.font('Helvetica-Bold').fontSize(8);
    const h = doc.heightOfString(forte + resto, { width: W - 24 }) + 16;
    doc.lineWidth(0.8).roundedRect(M, y, W, h, 6).fillAndStroke('#fffbeb', '#fcd9a8');
    doc.fillColor('#78350f').font('Helvetica-Bold').fontSize(8)
      .text(forte, M + 12, y + 8, { width: W - 24, continued: true })
      .font('Helvetica').text(resto);
    y += h + 10;
  }

  doc.font('Helvetica').fontSize(7.3).fillColor(COR.cinza);
  const nota = 'Datas e horas no horário de Brasília. Valores das NFS-e são o valor do serviço; das NFC-e e NF-e, o valor total da nota. '
    + 'Notas canceladas, rejeitadas e pendentes aparecem na lista, mas não entram no total autorizado.';
  doc.text(t(nota), M, y, { width: W });
  return doc.y + 10;
}

// ── Tabelas ─────────────────────────────────────────────────
function colunas(tipo) {
  const ehNfse = tipo === 'nfse';
  const fixas = ehNfse
    ? [['num', 'Nº', 30], ['serie', 'Série', 30], ['data', 'Data', 50], ['dest', 'Tomador', 0],
      ['valor', 'Valor', 56], ['iss', 'ISS', 42], ['status', 'Status', 50], ['chave', 'Chave de acesso', 158]]
    : [['num', 'Nº', 34], ['serie', 'Série', 30], ['data', 'Data', 52], ['dest', 'Destinatário', 0],
      ['valor', 'Valor', 62], ['status', 'Status', 54], ['chave', 'Chave de acesso', 150]];
  const ocupado = fixas.reduce((s, c) => s + c[2], 0);
  let x = M;
  return fixas.map(([id, rotulo, w]) => {
    const largura = w || (W - ocupado);
    const col = { id, rotulo, x, w: largura };
    x += largura;
    return col;
  });
}

function cabecalhoTabela(doc, y, cols) {
  doc.font('Helvetica').fontSize(6.2).fillColor(COR.cinza);
  for (const c of cols) {
    const direita = c.id === 'valor' || c.id === 'iss';
    doc.text(t(c.rotulo.toUpperCase()), c.x + 3, y, {
      width: c.w - 6, align: direita ? 'right' : 'left', characterSpacing: 0.7, lineBreak: false,
    });
  }
  y += 11;
  doc.lineWidth(1).strokeColor(COR.tinta).moveTo(M, y).lineTo(M + W, y).stroke();
  return y + 1;
}

function textoDaData(d, multiAno) {
  if (!d) return '—';
  const b = emBrasilia(d);
  const dm = `${String(b.dia).padStart(2, '0')}/${String(b.mes).padStart(2, '0')}`;
  return multiAno ? `${dm}/${String(b.ano).slice(2)} ${b.hhmm}` : `${dm} ${b.hhmm}`;
}

function linhaDaNota(doc, y, n, cols, i, ctx) {
  const col = Object.fromEntries(cols.map((c) => [c.id, c]));
  const dc = col.dest;
  const nome = n.destinatario_nome;
  const docFmt = n.destinatario_doc ? formatarDoc(n.destinatario_doc) : '';
  const semNome = n.tipo === 'nfse' ? 'Tomador não identificado' : 'Consumidor não identificado';

  // destinatário: nome e documento na mesma linha se couber, senão em duas
  doc.font('Helvetica-Bold').fontSize(7.5);
  const wNome = nome ? doc.widthOfString(t(nome)) : 0;
  doc.font('Helvetica').fontSize(6.6);
  const wDoc = docFmt ? doc.widthOfString(docFmt) : 0;
  const duasLinhas = !!(nome && docFmt && wNome + 5 + wDoc > dc.w - 6) || !!(n.iss_retido && n.iss);
  const h = duasLinhas ? 25 : 16;

  if (n.status !== 'autorizada') doc.rect(M, y, W, h).fill(TINTA_LINHA[n.status]);
  else if (i % 2 === 1) doc.rect(M, y, W, h).fill(COR.zebra);
  doc.lineWidth(0.5).strokeColor('#ececef').moveTo(M, y + h).lineTo(M + W, y + h).stroke();

  const ty = y + 4.6;
  doc.font('Helvetica-Bold').fontSize(8).fillColor(COR.tinta);
  linha(doc, caber(doc, n.numero || '—', col.num.w - 5), col.num.x + 3, ty - 0.4);
  doc.font('Helvetica').fontSize(7.5).fillColor(COR.texto);
  linha(doc, caber(doc, n.serie || '—', col.serie.w - 5), col.serie.x + 3, ty);
  doc.fontSize(ctx.multiAno ? 6.8 : 7.5).fillColor(COR.tinta);
  linha(doc, caber(doc, textoDaData(n.data, ctx.multiAno), col.data.w - 5), col.data.x + 3, ty);

  if (nome) {
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(COR.tinta);
    const nomeTxt = caber(doc, nome, dc.w - 6 - (duasLinhas || !docFmt ? 0 : wDoc + 5));
    linha(doc, nomeTxt, dc.x + 3, ty);
    if (docFmt) {
      doc.font('Helvetica').fontSize(6.6).fillColor(COR.cinza);
      if (duasLinhas) linha(doc, caber(doc, docFmt, dc.w - 10), dc.x + 7, ty + 10);
      else {
        doc.font('Helvetica-Bold').fontSize(7.5);
        const wN = doc.widthOfString(nomeTxt);
        doc.font('Helvetica').fontSize(6.6);
        linha(doc, docFmt, dc.x + 3 + wN + 5, ty + 0.8);
      }
    }
  } else if (docFmt) {
    doc.font('Helvetica').fontSize(7.2).fillColor(COR.texto);
    linha(doc, caber(doc, docFmt, dc.w - 6), dc.x + 3, ty);
  } else {
    doc.font('Helvetica').fontSize(7.5).fillColor(COR.cinzaClaro);
    linha(doc, caber(doc, semNome, dc.w - 6), dc.x + 3, ty);
  }

  doc.font('Helvetica-Bold').fontSize(7.5).fillColor(n.status === 'autorizada' ? COR.tinta : COR.cinza);
  doc.text(caber(doc, brl(n.valor), col.valor.w - 6), col.valor.x + 3, ty, { width: col.valor.w - 6, align: 'right', lineBreak: false });

  if (col.iss) {
    doc.font('Helvetica').fontSize(7).fillColor(COR.texto);
    const iss = n.iss == null ? '—' : brl(n.iss);
    doc.text(caber(doc, iss, col.iss.w - 6), col.iss.x + 3, ty + 0.4, { width: col.iss.w - 6, align: 'right', lineBreak: false });
    if (n.iss_retido && n.iss) {
      doc.fontSize(5.8).fillColor(COR.cinza);
      doc.text('retido', col.iss.x + 3, ty + 9, { width: col.iss.w - 6, align: 'right', lineBreak: false });
    }
  }

  pilula(doc, n.status, col.status.x + 4, y + 3);

  const cc = col.chave;
  if (n.chave) {
    const chave = String(n.chave).replace(/\s/g, '');
    const tam = Math.min(6, (cc.w - 6) / (chave.length * 0.6));
    doc.font('Courier').fontSize(tam).fillColor('#52525b');
    linha(doc, t(chave), cc.x + 3, ty + (6 - tam) / 2 + 0.6);
  } else if (n.codigo_verificacao) {
    doc.font('Helvetica').fontSize(6.4).fillColor(COR.cinza);
    linha(doc, caber(doc, `Cód. verificação ${n.codigo_verificacao}`, cc.w - 6), cc.x + 3, ty + 0.6);
  } else {
    doc.font('Helvetica').fontSize(7).fillColor(COR.cinzaClaro);
    linha(doc, '—', cc.x + 3, ty);
  }
  return y + h;
}

function secao(doc, y, tipo, notas, ctx) {
  const cols = colunas(tipo);
  // título + cabeçalho + uma linha cabem? senão, página nova
  if (y + 20 + 13 + 26 > LIMITE_Y) { doc.addPage(); y = M; }
  doc.rect(M, y + 2.5, 6.5, 6.5).fill(COR_TIPO[tipo]);
  doc.font('Helvetica-Bold').fontSize(10.5).fillColor(COR.tinta);
  linha(doc, t(TITULO_SECAO[tipo]), M + 11, y);
  const wt = doc.widthOfString(t(TITULO_SECAO[tipo]));
  doc.font('Helvetica').fontSize(8).fillColor(COR.cinza);
  linha(doc, `${notas.length} ${notas.length === 1 ? 'nota' : 'notas'}`, M + 11 + wt + 8, y + 2);
  y += 20;

  if (!notas.length) {
    doc.font('Helvetica').fontSize(8).fillColor(COR.cinza);
    linha(doc, t('Nenhuma nota deste tipo com esses filtros.'), M, y);
    return y + 26;
  }

  y = cabecalhoTabela(doc, y, cols);
  notas.forEach((n, i) => {
    if (y + 25 > LIMITE_Y) {
      doc.addPage();
      y = cabecalhoTabela(doc, M, cols);
    }
    y = linhaDaNota(doc, y, n, cols, i, ctx);
  });

  // total do tipo (uma vez, ao fim da tabela)
  if (y + 24 > LIMITE_Y) { doc.addPage(); y = M; }
  const aut = notas.filter((n) => n.status === 'autorizada');
  const soma = aut.reduce((s, n) => s + Math.round(n.valor * 100), 0) / 100;
  doc.lineWidth(1).strokeColor(COR.tinta).moveTo(M, y).lineTo(M + W, y).stroke();
  doc.font('Helvetica-Bold').fontSize(8.8).fillColor(COR.tinta);
  linha(doc, t(`Total autorizado · ${aut.length} ${aut.length === 1 ? 'nota' : 'notas'}`), M + 3, y + 8);
  doc.text(t(brl(soma)), M, y + 8, { width: W - 3, align: 'right', lineBreak: false });
  return y + 34;
}

const ASSINATURA = 'Documento emitido pela Aura - www.getaura.com.br';
const SITE_AURA = 'https://www.getaura.com.br';

// "Documento emitido pela Aura - www.getaura.com.br": pequena, cinza clara,
// alinhada à direita, com link para o site.
function assinaturaAura(doc, x, y, largura) {
  doc.font('Helvetica').fontSize(5.8).fillColor(COR.cinza).fillOpacity(0.8);
  doc.text(t(ASSINATURA), x, y, { width: largura, align: 'right', lineBreak: false, link: SITE_AURA });
  doc.fillOpacity(1);
}

function rodapes(doc, { empresa, filtros }) {
  const faixa = doc.bufferedPageRange();
  const nome = String(nomeDaLoja(empresa) || '').trim();
  const esquerda = [nome, 'Relatório de notas fiscais', nomeDoPeriodo(filtros.de, filtros.ate)]
    .filter(Boolean).join(' · ');
  for (let i = 0; i < faixa.count; i++) {
    doc.switchToPage(faixa.start + i);
    const margemAntiga = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = A4.h - 28;
    doc.font('Helvetica').fontSize(6.3).fillColor(COR.cinza);
    linha(doc, caber(doc, esquerda, W - 80), M, y);
    assinaturaAura(doc, M + W - 200, y - 9, 200);
    doc.font('Helvetica').fontSize(6.3).fillColor(COR.cinza);
    doc.text(`Página ${i + 1} de ${faixa.count}`, M + W - 80, y, { width: 80, align: 'right', lineBreak: false });
    doc.page.margins.bottom = margemAntiga;
  }
}

/**
 * @param {{ empresa, filtros, notas, resumo, logo?: Buffer|null, agora?: Date, compress?: boolean }} p
 * @returns {Promise<Buffer>}
 */
function gerarPdf({ empresa, filtros, notas, resumo, logo = null, agora = new Date(), compress = true }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4', margin: M, bufferPages: true, compress,
        info: {
          Title: 'Relatório de notas fiscais',
          Author: t(String(nomeDaLoja(empresa) || '').trim()),
          Creator: 'Aura',
        },
      });
      const partes = [];
      doc.on('data', (b) => partes.push(b));
      doc.on('end', () => resolve(Buffer.concat(partes)));
      doc.on('error', reject);

      let y = cabecalho(doc, { empresa, filtros, logo, agora });
      y = cartoes(doc, y, { filtros, resumo, notas });
      y = barrasPorDia(doc, y, { notas, filtros });
      if (y + 120 > LIMITE_Y) { doc.addPage(); y = M; }
      y = blocoResumo(doc, y, { notas, filtros, resumo });

      if (!notas.length) {
        doc.lineWidth(0.8).strokeColor(COR.linha).roundedRect(M, y + 6, W, 44, 6).stroke();
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(COR.tinta);
        doc.text(t('Nenhuma nota com esses filtros.'), M, y + 15, { width: W, align: 'center', lineBreak: false });
        doc.font('Helvetica').fontSize(7.8).fillColor(COR.cinza);
        doc.text(t('Mude o período, os tipos ou os status para ver as notas.'), M, y + 30, { width: W, align: 'center', lineBreak: false });
      } else {
        const anos = new Set(notas.filter((n) => n.data).map((n) => emBrasilia(n.data).ano));
        const ctx = { multiAno: anos.size > 1 };
        doc.addPage();
        y = M;
        for (const tipo of ORDEM.filter((k) => filtros.tipos.includes(k))) {
          y = secao(doc, y, tipo, notas.filter((n) => n.tipo === tipo), ctx);
        }
      }
      rodapes(doc, { empresa, filtros });
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { gerarPdf, carregarLogo, nomeDoPeriodo, iniciais, enderecoDe, caber };
