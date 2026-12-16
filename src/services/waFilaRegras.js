// ============================================================
// AURA — WhatsApp: regras PURAS da fila do dia (29/11/2026)
//
// Sem banco, sem relogio: tudo recebe a data. Datas sao 'YYYY-MM-DD' no dia de Sao Paulo.
// O que monta, le e grava mora em waFilaDoDia.js; aqui so o que os testes de tabela provam.
// ============================================================
'use strict';

const { nomeNaFrase } = require('../utils/nomeDaLoja');

const TETO_DIA = 30;
const HORA_MONTAGEM = 8;
const DIAS_PARCELA_ATRASO = 5;
const DIAS_SEMANA_ANIV = 6;
const MAX_TEXTO_FILA = 700;
const MAX_TEXTO_AVULSO = 1000;
const MAX_RESPOSTA = 80;
const VALIDADE_PRESENTE_DIAS = 15;
const REPETICAO_FAZ_TEMPO_DIAS = 30;
const SEM_CONVERSA_DIAS = 7;
const JANELA_ECO_MS = 2 * 3600000;
const TOLERANCIA_ECO_S = 60;
const TIPOS = Object.freeze(['parcela', 'aniversario', 'faz_tempo', 'avulso']);
const ESTADOS_FEITOS = Object.freeze(['enviada', 'respondeu', 'paga', 'comprou']);

const DIAS_SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

// ── datas ────────────────────────────────────────────────────
const isoValido = (iso) => /^\d{4}-\d{2}-\d{2}$/.test(String(iso || '')) && !Number.isNaN(Date.parse(`${iso}T12:00:00Z`));

function somarDias(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function diasEntre(deIso, ateIso) {
  return Math.round((Date.parse(`${ateIso}T12:00:00Z`) - Date.parse(`${deIso}T12:00:00Z`)) / 86400000);
}
function bissexto(ano) { return (ano % 4 === 0 && ano % 100 !== 0) || ano % 400 === 0; }
function dataCurta(iso) { const [, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}`; }
function dataBRT(valor) {
  if (!valor) return null;
  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() - 3 * 3600000).toISOString().slice(0, 10);
}
function hojeBRT(agora = Date.now()) { return new Date(new Date(agora).getTime() - 3 * 3600000).toISOString().slice(0, 10); }
function horaBRT(agora = Date.now()) { return new Date(new Date(agora).getTime() - 3 * 3600000).getUTCHours(); }
function oitoDaManha(iso) { return `${iso}T08:00:00-03:00`; }

/** Ja da para montar a fila de hoje? (a partir das 8h de Sao Paulo) */
function jaPodeMontar(agora = Date.now()) { return horaBRT(agora) >= HORA_MONTAGEM; }

/** Quando chega a proxima fila: hoje as 8h se ainda nao montou (antes das 8h), senao amanha as 8h. */
function proximaEm(agora = Date.now()) {
  const hoje = hojeBRT(agora);
  return oitoDaManha(jaPodeMontar(agora) ? somarDias(hoje, 1) : hoje);
}

// ── telefone ────────────────────────────────────────────────
/** DDD + ultimos 8 digitos: iguala com e sem o 9o digito, com e sem 55. null se nao der. */
function chaveFone(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D+/g, '');
  if (!d) return null;
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  if (d.length !== 10 && d.length !== 11) return null;
  return d.slice(0, 2) + d.slice(-8);
}

/** Mesma conta da chaveFone, em SQL (coluna de texto). */
function sqlChaveFone(col) {
  const d = `regexp_replace(COALESCE(${col}, ''), '\\D', '', 'g')`;
  return `(CASE
    WHEN length(${d}) IN (12, 13) AND left(${d}, 2) = '55' THEN substr(${d}, 3, 2) || right(${d}, 8)
    WHEN length(${d}) IN (10, 11) THEN left(${d}, 2) || right(${d}, 8)
    ELSE NULL END)`;
}

// ── aniversario ─────────────────────────────────────────────
/**
 * Codigos mes*100+dia dos aniversarios que valem hoje. 'dia' = hoje; 'semana' = de hoje ate 6 dias atras.
 * Quem nasceu em 29/02 faz aniversario em 28/02 nos anos comuns (e em 29/02 nos bissextos).
 */
function codigosDoAniversario(hoje, quando = 'dia') {
  const n = quando === 'semana' ? DIAS_SEMANA_ANIV : 0;
  const out = new Set();
  for (let i = 0; i <= n; i++) {
    const iso = somarDias(hoje, -i);
    const [a, m, d] = iso.split('-').map(Number);
    out.add(m * 100 + d);
    if (m === 2 && d === 28 && !bissexto(a)) out.add(229);
  }
  return [...out];
}

/** Dias desde o aniversario deste ano (0 = hoje). 29/02 em ano comum conta como 28/02. null se nao for data. */
function diasDesdeAniversario(birth, hoje) {
  const s = dataBRTOuTexto(birth);
  if (!s) return null;
  const [, bm, bd] = s.split('-').map(Number);
  const ano = Number(hoje.slice(0, 4));
  const efetivo = (a) => (bm === 2 && bd === 29 && !bissexto(a) ? { m: 2, d: 28 } : { m: bm, d: bd });
  const mk = (a) => { const e = efetivo(a); return `${a}-${String(e.m).padStart(2, '0')}-${String(e.d).padStart(2, '0')}`; };
  let dif = diasEntre(mk(ano), hoje);
  if (dif < 0) dif = diasEntre(mk(ano - 1), hoje);
  return dif;
}
function dataBRTOuTexto(v) {
  if (!v) return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10); // DATE do pg chega como meia-noite local/UTC
  return null;
}

// ── faz tempo ───────────────────────────────────────────────
/**
 * Entra em "faz tempo que nao compra"?
 *   3 compras ou mais (dias distintos): dias sem comprar > max(30, 1,5 x intervalo medio dela);
 *   menos de 3: mais de 45 dias. Teto de 180 dias.
 * intervaloMedio = dias entre a primeira e a ultima compra / (compras - 1).
 */
function entraFazTempo({ compras, dias, intervaloMedio }) {
  if (!Number.isFinite(dias) || dias > 180) return false;
  if (compras >= 3) {
    const lim = Math.max(30, 1.5 * (Number(intervaloMedio) || 0));
    return dias > lim;
  }
  return dias > 45;
}

/** "pouco mais de um mês" / "uns 3 meses". */
function tempoDesde(dias) {
  if (dias < 60) return 'pouco mais de um mês';
  return `uns ${Math.max(2, Math.round(dias / 30))} meses`;
}

// ── teto ────────────────────────────────────────────────────
/**
 * Corta em `teto` na ordem parcelas, aniversarios, faz tempo (cada lista ja vem na sua ordem).
 * O excedente nao e gravado: amanha a conta refaz.
 */
function aplicarTeto({ parcela = [], aniversario = [], faz_tempo: faz = [] }, teto = TETO_DIA) {
  let livres = teto;
  const out = { itens: [], excedente: { parcela: 0, aniversario: 0, faz_tempo: 0 } };
  for (const [tipo, lista] of [['parcela', parcela], ['aniversario', aniversario], ['faz_tempo', faz]]) {
    const cabem = Math.max(0, Math.min(livres, lista.length));
    for (const x of lista.slice(0, cabem)) out.itens.push({ tipo, ...x });
    out.excedente[tipo] = lista.length - cabem;
    livres -= cabem;
  }
  return out;
}

// ── textos ──────────────────────────────────────────────────
const CAMPOS_PARCELA = ['Nome', 'Nome da loja', 'Parcela', 'Vencimento', 'Valor'];
const TEXTOS = Object.freeze([
  {
    chave: 'parcela_hoje_pix', titulo: 'Parcela que vence hoje (loja com Pix)', campos: CAMPOS_PARCELA,
    padrao: 'Oi, {Nome}. A parcela {Parcela} do seu crediário na {Nome da loja} vence hoje, {Vencimento}: {Valor}. O Pix vai logo abaixo; se preferir, dá para pagar na loja.',
  },
  {
    chave: 'parcela_hoje', titulo: 'Parcela que vence hoje', campos: CAMPOS_PARCELA,
    padrao: 'Oi, {Nome}. A parcela {Parcela} do seu crediário na {Nome da loja} vence hoje, {Vencimento}: {Valor}. Dá para pagar na loja.',
  },
  {
    chave: 'parcela_atraso', titulo: 'Parcela em atraso', campos: CAMPOS_PARCELA,
    padrao: 'Oi, {Nome}. A parcela {Parcela} do seu crediário, de {Valor}, venceu {Vencimento} e ainda está em aberto aqui. Se precisar de uns dias, me fala por aqui que a gente combina.',
  },
  {
    chave: 'aniversario_com', titulo: 'Aniversário, com presente', campos: ['Nome', 'Nome da loja', 'Presente', 'Validade', 'Código'],
    padrao: 'Feliz aniversário, {Nome}. Para comemorar, a {Nome da loja} te dá {Presente} em qualquer peça até {Validade}. É só mostrar esta mensagem.',
  },
  {
    chave: 'aniversario_sem', titulo: 'Aniversário, sem presente', campos: ['Nome', 'Nome da loja'],
    padrao: 'Feliz aniversário, {Nome}. Obrigada por comprar com a gente na {Nome da loja}. Um ótimo dia para você.',
  },
  {
    chave: 'faz_tempo', titulo: 'Faz tempo que não compra', campos: ['Nome', 'Nome da loja', 'Tempo', 'Última compra'],
    padrao: 'Oi, {Nome}. Faz {Tempo} da sua última compra aqui: {Última compra}. Chegou novidade na {Nome da loja}. Quer que eu mande fotos?',
  },
]);
const TEXTO_POR_CHAVE = new Map(TEXTOS.map((t) => [t.chave, t]));
const TOKEN_RE = /\{([^{}]+)\}/g;
const HTML_RE = /<\s*\/?\s*[a-zA-Z!]/;
// eslint-disable-next-line no-control-regex
const CONTROLE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function limparTexto(t) { return String(t == null ? '' : t).replace(/\r\n?/g, '\n').replace(CONTROLE_RE, '').trim(); }

/**
 * Valida um texto de loja. Devolve { ok, texto } ou { ok:false, motivo, mensagem }.
 * `campos` = lista de campos aceitos; `max` = tamanho maximo.
 */
function validarTexto(bruto, campos, max = MAX_TEXTO_FILA) {
  if (typeof bruto !== 'string') return { ok: false, motivo: 'VAZIO', mensagem: 'Escreva a mensagem antes de salvar.' };
  const t = limparTexto(bruto);
  if (!t) return { ok: false, motivo: 'VAZIO', mensagem: 'Escreva a mensagem antes de salvar.' };
  if (t.length > max) return { ok: false, motivo: 'LONGO', mensagem: `A mensagem passou do limite: ${t.length} de ${max} letras.` };
  if (HTML_RE.test(t)) return { ok: false, motivo: 'HTML', mensagem: 'A mensagem não pode ter código nem marcação.' };
  if (campos) {
    const desconhecidos = [];
    t.replace(TOKEN_RE, (_, n) => { if (!campos.includes(n.trim())) desconhecidos.push(n.trim()); return ''; });
    if (desconhecidos.length) {
      return { ok: false, motivo: 'CAMPO', mensagem: `Campo que a Aura não preenche aqui: ${[...new Set(desconhecidos)].map((n) => `"${n}"`).join(', ')}.` };
    }
    if (/[{}]/.test(t.replace(TOKEN_RE, ''))) return { ok: false, motivo: 'CHAVES', mensagem: 'Há uma chave { ou } sem par. Use só os campos da lista.' };
  }
  return { ok: true, texto: t };
}

/** Texto final: troca {Campo} pelo valor. Campo sem valor some (com o espaco que sobra). */
function preencher(texto, valores) {
  return String(texto).replace(TOKEN_RE, (m, n, pos, todo) => {
    const v = valores[n.trim()];
    if (v === undefined || v === null) return '';
    // Nome da loja com ponto final ("Loja.") sem ".." quando o texto já pontua depois.
    if (n.trim() === 'Nome da loja') return nomeNaFrase(String(v), todo.slice(pos + m.length));
    return String(v);
  }).replace(/[ \t]{2,}/g, ' ').replace(/ +([.,;:!?])/g, '$1').trim();
}

/** Sem peca da ultima compra o trecho ": {Ultima compra}" some; sobrando o campo em outro lugar, vira "uma peça". */
function semPecaDaUltimaCompra(texto) {
  return String(texto).replace(/\s*:\s*\{Última compra\}/g, '').replace(/\{Última compra\}/g, 'uma peça');
}

/** "ontem" | "na terça, 26/11" (atraso); "30/11" (vence hoje). */
function vencimentoDoTexto(dueIso, hoje) {
  const dias = diasEntre(hoje, dueIso);
  if (dias === 0) return dataCurta(dueIso);
  if (dias === -1) return 'ontem';
  const sem = DIAS_SEMANA[new Date(`${dueIso}T12:00:00Z`).getUTCDay()];
  const art = sem === 'sábado' || sem === 'domingo' ? 'no' : 'na';
  return `${art} ${sem}, ${dataCurta(dueIso)}`;
}

function seloDaParcela(dueIso, hoje) {
  const dias = diasEntre(dueIso, hoje); // 0 = hoje, 1 = ontem
  if (dias <= 0) return 'vence hoje';
  if (dias === 1) return 'venceu ontem';
  return `venceu há ${dias} dias`;
}
function seloDoAniversario(dias) {
  if (dias == null || dias <= 0) return 'hoje';
  if (dias === 1) return 'ontem';
  return `há ${dias} dias`;
}

function reais(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 'R$ 0,00';
  const [i, d] = Math.abs(n).toFixed(2).split('.');
  return `R$ ${i.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${d}`;
}
function mesAno(valor) {
  const iso = dataBRT(valor);
  if (!iso) return null;
  return `${MESES_CURTOS[Number(iso.slice(5, 7)) - 1]}/${iso.slice(0, 4)}`;
}
function primeiroNome(nome) { return String(nome || '').trim().split(/\s+/)[0] || 'Cliente'; }
function cortarResposta(texto) {
  const t = String(texto || '').replace(/\s+/g, ' ').trim();
  return t.length > MAX_RESPOSTA ? `${t.slice(0, MAX_RESPOSTA - 1).trimEnd()}…` : t;
}

// ── estado de um item ───────────────────────────────────────
/**
 * pronta | tocada | enviada | respondeu | paga | comprou.
 * ctx: { resolvida: 'paga'|'comprou'|null, respondeuDepois: bool }
 *   respondeuDepois = a cliente escreveu depois do envio (ou, sem envio, depois da montagem).
 */
function estadoDoItem(item, ctx = {}) {
  if (ctx.resolvida) return ctx.resolvida;
  if (ctx.respondeuDepois) return 'respondeu';
  if (item.enviada_em) return 'enviada';
  if (item.tocada_em) return 'tocada';
  return 'pronta';
}

/** O eco do celular marca este item? (toque ate 2h antes do eco, nunca depois dele) */
function ecoMarca(tocadaEm, quando) {
  if (!tocadaEm) return false;
  const t = new Date(tocadaEm).getTime(); const q = new Date(quando).getTime();
  if (Number.isNaN(t) || Number.isNaN(q)) return false;
  return t <= q + TOLERANCIA_ECO_S * 1000 && t >= q - JANELA_ECO_MS;
}

module.exports = {
  TETO_DIA, HORA_MONTAGEM, DIAS_PARCELA_ATRASO, DIAS_SEMANA_ANIV, MAX_TEXTO_FILA, MAX_TEXTO_AVULSO, MAX_RESPOSTA,
  VALIDADE_PRESENTE_DIAS, REPETICAO_FAZ_TEMPO_DIAS, SEM_CONVERSA_DIAS, JANELA_ECO_MS, TOLERANCIA_ECO_S, TIPOS, ESTADOS_FEITOS, TEXTOS, TEXTO_POR_CHAVE,
  isoValido, somarDias, diasEntre, bissexto, dataCurta, dataBRT, hojeBRT, horaBRT, oitoDaManha, jaPodeMontar, proximaEm,
  chaveFone, sqlChaveFone, codigosDoAniversario, diasDesdeAniversario, entraFazTempo, tempoDesde, aplicarTeto,
  limparTexto, validarTexto, preencher, semPecaDaUltimaCompra, vencimentoDoTexto, seloDaParcela, seloDoAniversario,
  reais, mesAno, primeiroNome, cortarResposta, estadoDoItem, ecoMarca,
};
