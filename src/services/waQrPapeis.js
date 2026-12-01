// ============================================================
// AURA — QR do WhatsApp nos papeis da loja (E5, 29/11/2026)
// Contrato: contrato-e4-e5.md ("E5 · CORRECAO DE DESENHO" + "Ajustes da Nina"). Migration 485.
//
// O cupom e o carne sao HTML gerado pelo servidor (routes/print.js). Com `?wa_qr=1` a rota pede o bloco daqui; sem o
// parametro nada daqui roda e o HTML e identico ao de antes, byte a byte (__tests__/waQrPapeis.ouro.test.js).
//
// O bloco entra so se, ao mesmo tempo: numero conectado e valido, WhatsApp liberado no plano, nao e dojo/federacao,
// papel ligado (wa_papeis_config; sem linha = DESLIGADO, migration 487) e a resposta correspondente ligada (cupom -> Comprovante;
// carne -> Pix). Qualquer erro ou mais de 1,5 s = papel sem o bloco: o QR NUNCA atrasa nem impede a impressao.
//
// O codigo nasce aqui, ao imprimir (wa_qr_codigos): 6 de [A-Z2-9] sem I, L, O, aleatorio criptografico; a mesma venda
// ou parcela reaproveita o codigo. Uma consulta + um INSERT em lote para todas as parcelas do carne (sem N+1).
// A resposta pelo codigo e do waRespostasAuraCodigo (passo 5 da decisao da E4).
//
// QR em SVG inline (nada remoto), preto no branco, modulo inteiro em pontos da termica: 0,875 mm = 7 pontos a 203 dpi.
// ============================================================
'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('../config/database');
const { nomeDaLoja } = require('../utils/nomeDaLoja');

const ALFABETO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0, O, 1, I, L
const TAMANHO_CODIGO = 6;
let TETO_MS = 1500;
function definirTeto(ms) { TETO_MS = Number.isFinite(ms) && ms > 0 ? ms : 1500; }

const MODULO_TERMICA_MM = 0.625;   // 5 pontos exatos a 203 dpi (8 pontos/mm): cupom 58/80 e bobina do carne
const MODULO_CUPOM_A4_MM = 0.875;  // cupom no A4: o tamanho de antes
const MODULO_A4_MM = 0.55033;      // carne A4: 13 pontos a 600 dpi (cabe na parcela sem aumentar a altura)
const VERSAO_TERMICA = 6;          // 41 modulos = 25,6 mm de simbolo: o mesmo tamanho no cupom e na bobina do carne
const SILENCIO_MODULOS = 4;        // zona de silencio do QR (4 modulos)
const MIN_MM = 22;
const MAX_TERMICA_MM = 46;         // cabe nos ~48 mm uteis da bobina de 58 mm
const FRASE_CUPOM = 'Aponte a câmera e receba este comprovante no seu WhatsApp';
const FRASE_CARNE_BOBINA = 'Aponte a câmera e receba no WhatsApp o Pix da próxima parcela';
// Bobina: um QR so, sem codigo; a E4 responde (intencao pix) com a parcela mais antiga em aberto, so ao telefone do cadastro.
const MENSAGEM_PIX_BOBINA = 'Me manda o Pix da minha parcela';
const MOTIVO_DESLIGADO = 'Desligado: o papel sai como hoje.';
const MAX_TEXTO = 70;               // limite do texto da loja (os padroes podem passar disso)
const MOTIVO_CUPOM = 'Sai quando a resposta de comprovante estiver ligada.';
const MOTIVO_CARNE = 'Sai quando a resposta de Pix da parcela estiver ligada.';
const MOTIVO_SEM_NUMERO = 'Conecte o número da loja.';
const TEXTO_CARTAZ = 'Oi! Vim pelo cartaz da loja.';

const schemaMissing = (e) => !!e && (e.code === '42P01' || e.code === '42703');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ErroPapeis extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// ── codigo ───────────────────────────────────────────────────
function gerarCodigo() {
  let c = '';
  for (let i = 0; i < TAMANHO_CODIGO; i++) c += ALFABETO[crypto.randomInt(ALFABETO.length)];
  return c;
}

/**
 * Garante um codigo para cada ref (venda ou parcela) da loja. Devolve Map ref_id -> codigo.
 * Uma consulta + um INSERT em lote por volta; colisao de codigo ou criacao concorrente = volta a ler (ate 5 vezes),
 * e quem perdeu a corrida le o codigo de quem ganhou.
 */
async function garantirCodigos(companyId, tipo, refs, runner = db) {
  const todos = [...new Set((refs || []).map(String))].filter((r) => UUID_RE.test(r));
  const mapa = new Map();
  if (!todos.length) return mapa;
  for (let volta = 0; volta < 5; volta++) {
    const { rows } = await runner.query(
      `-- waqr:le
       SELECT ref_id, codigo FROM wa_qr_codigos WHERE company_id = $1 AND tipo = $2 AND ref_id = ANY($3::uuid[])`,
      [companyId, tipo, todos]
    );
    for (const r of rows) mapa.set(String(r.ref_id), r.codigo);
    const faltam = todos.filter((r) => !mapa.has(r));
    if (!faltam.length) return mapa;
    const usados = new Set();
    const codigos = faltam.map(() => { let c; do { c = gerarCodigo(); } while (usados.has(c)); usados.add(c); return c; });
    await runner.query(
      `-- waqr:cria
       INSERT INTO wa_qr_codigos (company_id, codigo, tipo, ref_id)
       SELECT $1, t.codigo, $2, t.ref_id FROM unnest($3::text[], $4::uuid[]) AS t(codigo, ref_id)
       ON CONFLICT DO NOTHING`,
      [companyId, tipo, codigos, faltam]
    );
  }
  throw new Error('nao deu para reservar o codigo do QR');
}

// ── mensagens e links ────────────────────────────────────────
function diaMes(quando) {
  const d = new Date(quando);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
}
const mensagemDoCupom = (quando, codigo) => `Quero o comprovante da compra de ${diaMes(quando)} · ${codigo}`;
const mensagemDaParcela = (numero, total, codigo) => `Quero pagar a parcela ${numero} de ${total} · ${codigo}`;

/** "(11) 98765-0000" -> "5511987650000"; null se nao for telefone. */
function numeroDoWhatsapp(display) {
  const d = String(display == null ? '' : display).replace(/\D+/g, '');
  if (d.length < 10) return null;
  return d.length <= 11 ? `55${d}` : d;
}
const urlDoWhatsapp = (numero, texto) => `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`;

// ── QR em SVG ────────────────────────────────────────────────
/**
 * SVG inline do QR com zona de silencio, em modulos inteiros. Devolve { svg, larguraMm, simboloMm } ou null.
 * `versao`: versao minima (a termica fixa a 6, para o cupom e a bobina do carne terem o MESMO tamanho).
 * Tenta ECC M e cai para L se nao couber na largura ou na versao pedida.
 */
function qrSvg(texto, { moduloMm = MODULO_TERMICA_MM, maxMm = MAX_TERMICA_MM, versao = null } = {}) {
  for (const ecc of ['M', 'L']) {
    let qr;
    try {
      qr = QRCode.create(String(texto), versao ? { errorCorrectionLevel: ecc, version: versao } : { errorCorrectionLevel: ecc });
    } catch (_) { continue; }
    const n = qr.modules.size;
    const dim = n + SILENCIO_MODULOS * 2;
    const larguraMm = Math.round(dim * moduloMm * 1000) / 1000;
    const simboloMm = n * moduloMm;
    if (larguraMm > maxMm && ecc === 'M') continue;
    if (simboloMm < MIN_MM || larguraMm > maxMm) return null;
    const data = qr.modules.data;
    let path = '';
    for (let y = 0; y < n; y++) {
      let x = 0;
      while (x < n) {
        if (!data[y * n + x]) { x++; continue; }
        let len = 0;
        while (x + len < n && data[y * n + x + len]) len++;
        path += `M${x + SILENCIO_MODULOS} ${y + SILENCIO_MODULOS}h${len}v1h-${len}z`;
        x += len;
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${larguraMm}mm" height="${larguraMm}mm"`
      + ` style="display:block" shape-rendering="crispEdges" role="img" aria-label="QR Code do WhatsApp">`
      + `<rect width="${dim}" height="${dim}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
    return { svg, larguraMm, simboloMm };
  }
  return null;
}

// Termica (cupom 58/80 e bobina do carne): QR de 5 pontos por modulo; o vao de ~2,5 mm antes dele e a zona de silencio
// do proprio SVG (4 modulos), e ela tambem afasta a frase de baixo. Sem `footer` no class, para a busca do app nao parar aqui.
function htmlTermica(svg, larguraMm, frase, margemTopo) {
  return `<div data-wa-qr="1" style="text-align:center;margin:${margemTopo} 0 0;page-break-inside:avoid;break-inside:avoid">`
    + `<div style="width:${larguraMm}mm;max-width:100%;margin:0 auto">${svg}</div>`
    + `<div style="font-size:10px;line-height:1.2;overflow-wrap:anywhere">${frase}</div></div>`;
}

// Cupom A4: o bloco de antes (so o tamanho do QR e a margem ficam como estavam).
function htmlCupomA4(svg, larguraMm, frase) {
  return `<div data-wa-qr="1" style="text-align:center;margin:3mm 0 0;padding-top:2mm;page-break-inside:avoid;break-inside:avoid">`
    + `<div style="width:${larguraMm}mm;max-width:100%;margin:0 auto">${svg}</div>`
    + `<div style="font-size:10px;line-height:1.3;margin-top:1.5mm;overflow-wrap:anywhere">${frase}</div></div>`;
}

// ── configuracao, ligacao e porta ────────────────────────────
const SEM_CONFIG = { cupom: false, carne: false, texto_cupom: null, texto_carne: null };
const PADRAO = { cupom: FRASE_CUPOM, carne: FRASE_CARNE_BOBINA };

function limparTexto(t) {
  if (t == null) return null;
  const x = String(t).replace(/\s+/g, ' ').trim();
  return x || null;
}
const escapar = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Sem linha (ou sem a tabela) = tudo desligado. Texto da loja so conta se nao for vazio. */
async function lerConfig(companyId) {
  try {
    const { rows } = await db.query(
      `-- waqr:config
       SELECT cupom, carne, texto_cupom, texto_carne FROM wa_papeis_config WHERE company_id = $1`, [companyId]);
    const r = rows[0];
    return r
      ? { cupom: r.cupom === true, carne: r.carne === true, texto_cupom: limparTexto(r.texto_cupom), texto_carne: limparTexto(r.texto_carne) }
      : { ...SEM_CONFIG };
  } catch (e) {
    if (schemaMissing(e)) return { ...SEM_CONFIG };
    throw e;
  }
}

/** O numero da loja: { conectado, numero, telefone }. Token recusado pela Meta (precisa reconectar) = nao conectado. */
async function lerLigacao(companyId) {
  let rows;
  try {
    ({ rows } = await db.query(
      `-- waqr:ligacao
       SELECT wa_phone_number_id, wa_phone_display, wa_access_token IS NOT NULL AS tem_token, wa_token_invalid_at
         FROM companies WHERE id = $1 LIMIT 1`, [companyId]));
  } catch (e) {
    if (!schemaMissing(e)) throw e;
    try {
      ({ rows } = await db.query(
        `-- waqr:ligacao-sem-invalido
         SELECT wa_phone_number_id, wa_phone_display, wa_access_token IS NOT NULL AS tem_token, NULL AS wa_token_invalid_at
           FROM companies WHERE id = $1 LIMIT 1`, [companyId]));
    } catch (e2) {
      if (!schemaMissing(e2)) throw e2;
      return { conectado: false, numero: null, telefone: null };
    }
  }
  const r = rows[0];
  if (!r) return { conectado: false, numero: null, telefone: null };
  const numero = numeroDoWhatsapp(r.wa_phone_display);
  const conectado = !!(r.wa_phone_number_id && r.tem_token && !r.wa_token_invalid_at && numero);
  return { conectado, numero: conectado ? numero : null, telefone: r.wa_phone_display || null };
}

function comTeto(fn) {
  let timer;
  const limite = new Promise((resolve) => { timer = setTimeout(() => resolve(null), TETO_MS); });
  return Promise.race([
    Promise.resolve().then(fn).catch((e) => { console.error('[waQrPapeis] papel sai sem QR:', e && e.message); return null; }),
    limite,
  ]).finally(() => clearTimeout(timer));
}

/** O papel leva o QR? { numero } ou null. `papel`: 'cupom' | 'carne'. Qualquer erro sobe (quem chama usa comTeto). */
async function podeImprimir(companyId, papel) {
  // E10: o QR promete a resposta da Aura; trava desligada = papel igual a sem wa_qr (nenhum codigo e criado)
  if (!require('./waRespostasAuraTrava').ligada()) return null;
  const respostas = require('./waRespostasAura');
  const [cfg, resp, lig, motivo] = await Promise.all([
    lerConfig(companyId), respostas.lerConfig(companyId), lerLigacao(companyId), respostas.motivoSemRespostas(companyId),
  ]);
  if (motivo) return null;
  if (!cfg[papel]) return null;
  if (!(papel === 'cupom' ? resp.comprovante : resp.pix)) return null;
  if (!lig.conectado) return null;
  return { numero: lig.numero, texto: escapar(cfg['texto_' + papel] || PADRAO[papel]) };
}

// ── o que as rotas de impressao chamam ───────────────────────
/** HTML do bloco do cupom, ou '' (papel sem QR). Nunca lanca; no maximo TETO_MS. `a4`: cupom A4 (tamanho de antes). */
async function blocoDoCupom(companyId, sale, { a4 = false } = {}) {
  const r = await comTeto(async () => {
    if (!sale || !UUID_RE.test(String(sale.id))) return '';
    const ok = await podeImprimir(companyId, 'cupom');
    if (!ok) return '';
    const codigos = await garantirCodigos(companyId, 'cupom', [sale.id]);
    const codigo = codigos.get(String(sale.id));
    if (!codigo) return '';
    const url = urlDoWhatsapp(ok.numero, mensagemDoCupom(sale.created_at, codigo));
    if (a4) {
      const qr = qrSvg(url, { moduloMm: MODULO_CUPOM_A4_MM });
      return qr ? htmlCupomA4(qr.svg, qr.larguraMm, ok.texto) : '';
    }
    const qr = qrSvg(url, { versao: VERSAO_TERMICA });
    return qr ? htmlTermica(qr.svg, qr.larguraMm, ok.texto, '0') : '';
  });
  return r || '';
}

/**
 * Carne na bobina: UM bloco so, depois das parcelas a pagar, sem codigo (nada e gravado): "Me manda o Pix da minha
 * parcela". A E4 entende como pedido de Pix e responde a parcela mais antiga em aberto, so ao telefone do cadastro.
 */
async function blocoDoCarneBobina(companyId) {
  const r = await comTeto(async () => {
    const ok = await podeImprimir(companyId, 'carne');
    if (!ok) return '';
    const qr = qrSvg(urlDoWhatsapp(ok.numero, MENSAGEM_PIX_BOBINA), { versao: VERSAO_TERMICA });
    return qr ? htmlTermica(qr.svg, qr.larguraMm, ok.texto, '2mm') : '';
  });
  return r || '';
}

/**
 * Carne A4: Map parcela_id -> { svg, frase } para as parcelas EM ABERTO, ou null (papel sem QR). Uma consulta para
 * todas. `parcelas`: [{ id, installment_number, total_installments }].
 */
async function blocosDasParcelas(companyId, parcelas) {
  return comTeto(async () => {
    if (!Array.isArray(parcelas) || !parcelas.length) return null;
    const ok = await podeImprimir(companyId, 'carne');
    if (!ok) return null;
    const codigos = await garantirCodigos(companyId, 'parcela', parcelas.map((p) => p.id));
    const out = new Map();
    for (const p of parcelas) {
      const codigo = codigos.get(String(p.id));
      if (!codigo) continue;
      const url = urlDoWhatsapp(ok.numero, mensagemDaParcela(p.installment_number, p.total_installments, codigo));
      const qr = qrSvg(url, { moduloMm: MODULO_A4_MM, maxMm: 60, versao: VERSAO_TERMICA });
      if (qr) out.set(String(p.id), { svg: qr.svg });
    }
    return out.size ? out : null;
  });
}

// ── GET / PUT /whatsapp/papeis ───────────────────────────────
async function lerLojaDoCartaz(companyId) {
  let nome = 'nossa loja'; let cor = null; let crediario = false;
  try {
    const { rows } = await db.query(
      `-- waqr:loja
       SELECT c.trade_name, c.legal_name, d.primary_color
         FROM companies c LEFT JOIN digital_channel_config d ON d.company_id = c.id WHERE c.id = $1 LIMIT 1`, [companyId]);
    const r = rows[0] || {};
    nome = nomeDaLoja(r, 'nossa loja');
    cor = /^#[0-9a-fA-F]{3,8}$/.test(String(r.primary_color || '')) ? r.primary_color : null;
  } catch (e) { if (!schemaMissing(e)) throw e; }
  try {
    const { rows } = await db.query(
      `-- waqr:crediario
       SELECT EXISTS (SELECT 1 FROM credit_installments WHERE company_id = $1) AS usa`, [companyId]);
    crediario = !!(rows[0] && rows[0].usa);
  } catch (e) { if (!schemaMissing(e)) throw e; }
  return { nome, cor, crediario };
}

async function estado(companyId) {
  const respostas = require('./waRespostasAura');
  const liberada = require('./waRespostasAuraTrava').ligada();
  const [cfg, lig, op, loja] = await Promise.all([
    lerConfig(companyId), lerLigacao(companyId), respostas.estado(companyId), lerLojaDoCartaz(companyId),
  ]);
  const papel = (nome, ligadaResposta, motivoResposta) => {
    const ligado = cfg[nome];
    const sai = ligado && lig.conectado && ligadaResposta;
    let motivo = null;
    if (!ligado) motivo = MOTIVO_DESLIGADO;
    else if (!sai) motivo = !lig.conectado ? MOTIVO_SEM_NUMERO : motivoResposta;
    const proprio = cfg['texto_' + nome];
    return { ligado, sai, motivo, texto: proprio || PADRAO[nome], texto_padrao: PADRAO[nome], personalizado: !!proprio };
  };
  return {
    // E10: trava desligada = sem interruptores de cupom/carne (null); o cartaz segue
    cupom: liberada ? papel('cupom', op.opcoes.comprovante.ligada, MOTIVO_CUPOM) : null,
    carne: liberada ? papel('carne', op.opcoes.pix.ligada, MOTIVO_CARNE) : null,
    cartaz: {
      disponivel: lig.conectado,
      motivo: lig.conectado ? null : MOTIVO_SEM_NUMERO,
      url: lig.conectado ? urlDoWhatsapp(lig.numero, TEXTO_CARTAZ) : null,
      telefone: lig.conectado ? lig.telefone : null,
      loja: loja.nome,
      cor: loja.cor,
      crediario: loja.crediario,
    },
  };
}

/** Texto da loja: 1 a 70 letras, uma linha so, sem HTML. null restaura o padrao. Devolve o texto limpo ou null. */
function validarTexto(campo, v) {
  if (v === null) return null;
  const erro = (m) => { const e = new ErroPapeis(422, 'TEXTO_INVALIDO', m); e.campo = campo; return e; };
  if (typeof v !== 'string') throw erro('O texto precisa ser uma frase.');
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(v)) throw erro('O texto precisa caber em uma linha, sem quebra de linha.');
  if (/<[^>]*>/.test(v)) throw erro('O texto não pode ter código HTML.');
  const t = v.trim();
  if (!t) throw erro('Escreva o texto ou restaure o padrão.');
  if ([...t].length > MAX_TEXTO) throw erro(`O texto pode ter até ${MAX_TEXTO} letras.`);
  return t;
}

async function salvar(companyId, corpo) {
  // E10: trava desligada = nada gravado
  if (!require('./waRespostasAuraTrava').ligada()) throw new ErroPapeis(404, require('./waRespostasAuraTrava').CODIGO_404, 'Esta função não está disponível.');
  const b = corpo && typeof corpo === 'object' ? corpo : {};
  const pedido = {};
  for (const k of ['cupom', 'carne']) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== 'boolean') throw new ErroPapeis(400, 'DADOS_INVALIDOS', `"${k}" precisa ser verdadeiro ou falso.`);
    pedido[k] = b[k];
  }
  for (const k of ['texto_cupom', 'texto_carne']) {
    if (b[k] === undefined) continue;
    pedido[k] = validarTexto(k, b[k]);
  }
  const cols = Object.keys(pedido);
  if (!cols.length) throw new ErroPapeis(400, 'DADOS_INVALIDOS', 'Diga o que mudar: papéis ligados ou desligados, ou o texto.');
  // grava so o que foi pedido; o resto da linha (e o padrao de uma linha nova) fica como esta
  await db.query(
    `-- waqr:salva
     INSERT INTO wa_papeis_config (company_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (company_id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_at = NOW()`,
    [companyId, ...cols.map((c) => pedido[c])]
  );
  return estado(companyId);
}

module.exports = {
  ALFABETO, TAMANHO_CODIGO, FRASE_CUPOM, FRASE_CARNE_BOBINA, MENSAGEM_PIX_BOBINA, MODULO_TERMICA_MM, MODULO_CUPOM_A4_MM, MODULO_A4_MM, MIN_MM,
  ErroPapeis, MAX_TEXTO, definirTeto, gerarCodigo, garantirCodigos, mensagemDoCupom, mensagemDaParcela,
  numeroDoWhatsapp, urlDoWhatsapp, qrSvg, lerConfig, lerLigacao, podeImprimir,
  blocoDoCupom, blocoDoCarneBobina, blocosDasParcelas, estado, salvar,
};
