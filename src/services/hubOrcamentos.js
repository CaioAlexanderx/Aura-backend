// ============================================================
// AURA. — hubOrcamentos.js (E10, 30/11/2026)
//
// Orçamentos na conversa do WhatsApp, das duas frentes que guardam orçamento:
//   personalizados (studio_quotes): rascunho ou enviado na validade, com ou sem link. Com vídeo 3D guardado em MP4,
//     sai o VÍDEO com as condições na legenda; sem vídeo, ou vídeo vencido, o mesmo texto sem vídeo.
//   matcon (matcon_quotes, Materiais de construção): aberto e na validade, com itens e o link "Veja e aprove".
//
//   listar(companyId, conversationId) -> { cliente, quotes[<=10] }, cada um com o texto que a cliente recebe
//   enviar({ ..., dados: { quote_id, complemento, conferencia } }) -> mesma esteira da conversa aberta (prepararEnvio
//     ANTES de ler ou marcar qualquer coisa), 1 resposta do mês (comVaga), thread com o cartão e, SÓ depois que a
//     Meta aceitou, marca como enviado (studioOrcamentoEnviado / sent_at). Recusa = nada marcado.
//
// Só orçamento DESTA loja e da cliente DESTA conversa (cadastro ligado ou telefone, DDD + 8 finais): o resto é 404,
// igual a inexistente. `conferencia` é o resumo do que a prévia mostrou: se o orçamento mudou entre a prévia e o
// envio, 409 e nada sai. O servidor monta o texto; o app só manda ids e o complemento digitado.
// App sem prévia (bundle antigo em cache: não manda v=2 nem conferencia): só o de antes, orçamento de Personalizados já
// enviado com link, em texto. Rascunho e vídeo nunca saem sem a lojista ter visto a prévia.
//
// Vídeo que o WhatsApp não aceita (WebM) e vídeo mais velho que a peça (item regravado depois) ou que o pedido de
// ajuste NÃO saem por aqui: a linha vem com envio='abrir' e o aviso.
// 42P01/42703 em tudo que toca tabela opcional (regra nº 1 do CLAUDE.md).
// ============================================================
'use strict';

const crypto = require('crypto');
const db = require('../config/database');
const wa = require('./whatsapp');
const r2 = require('../utils/r2Storage');
const waRespostas = require('./waRespostas');
const envio = require('./hubWhatsappEnvio');
const midia = require('./hubWhatsappMidia');
const R = require('./waFilaRegras');
const regras = require('./orcamentoEmVideo');
const { marcarOrcamentoEnviado, diasDeValidade } = require('./studioOrcamentoEnviado');
const validadeSP = require('../utils/validadeDoOrcamento');
const { digitosNacionais } = require('../utils/telefone');

const MAX_LINHAS = 10;
/** Lê um pouco mais que a lista: o telefone é conferido de novo, dígito a dígito, depois do SQL. */
const MAX_LIDAS = 30;
/** O mesmo orçamento na mesma conversa, de novo, só depois disto (toque duplo, dois atendentes). */
const REPETIDO_S = 60;
const TIMEOUT_R2_MS = 20000;
/** O app espera 90 s: passou disto sem sair, não sai mais (senão sairia depois do erro na tela). */
const PRAZO_MS = 70000;
/** Legenda do vídeo (limite do WhatsApp) e o texto sem vídeo (cabe no campo da conversa fechada). */
const LIMITE_LEGENDA = 1024;
const LIMITE_TEXTO = 1000;
/** Reserva da legenda para "Quer escrever algo junto?". */
const RESERVA_COMPLEMENTO = 200;
const MAX_COMPLEMENTO = 500;
const MAX_ITENS_NO_TEXTO = 10;
const MAX_ITENS_NO_CARTAO = 30;
const CANAL = 'conversa';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_URL = () => process.env.APP_URL || 'https://app.getaura.com.br';
const SP_TODAY = "(NOW() AT TIME ZONE 'America/Sao_Paulo')::date";

const AVISO = {
  formato: 'Este vídeo vai pelo WhatsApp do celular.',
  refazer: 'O orçamento mudou depois do vídeo. Grave de novo antes de mandar.',
  vencido: 'O vídeo deste orçamento não está mais guardado. Vai só o texto.',
};

function isMissingSchema(e) { return e && (e.code === '42P01' || e.code === '42703'); }

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function dataCurta(d) {
  const x = d ? new Date(d) : null;
  if (!x || Number.isNaN(x.getTime())) return '';
  return x.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });
}

function pct(v) { return String(round2(v)).replace('.', ','); }
function qtdBR(v) { return String(Math.round((Number(v) || 0) * 1000) / 1000).replace('.', ','); }
function corta(s, n) {
  // Por caractere, e não por unidade UTF-16: cortar emoji ao meio quebra o JSON do banco.
  const t = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
  return t.length > n ? `${t.slice(0, n - 1).join('').trim()}…` : t.join('');
}
function primeiroNome(nome) {
  const p = String(nome || '').trim().split(/\s+/)[0] || '';
  return p ? p.charAt(0).toUpperCase() + p.slice(1) : '';
}
function numeroDe(n) { return n == null ? null : String(n).padStart(4, '0'); }

// ── Conversa e de quem é o orçamento ─────────────────────────
async function carregarConversa(companyId, conversationId) {
  if (!UUID_RE.test(String(conversationId || ''))) return null;
  const { rows } = await db.query(
    `-- huborc:conv
     SELECT c.id, c.channel, c.external_id, c.customer_name,
            (SELECT k.id FROM customers k WHERE k.id = c.customer_id AND k.company_id = c.company_id
                AND COALESCE(k.is_active, true) = true) AS customer_id
       FROM hub_conversations c WHERE c.id = $1 AND c.company_id = $2 LIMIT 1`,
    [conversationId, companyId]
  );
  return rows[0] || null;
}

// Da cliente desta conversa: o cadastro ligado, o telefone do orçamento ou o telefone do cadastro do orçamento.
// $2 = cadastro ligado (ou null), $3 = chave do telefone da conversa (ou null).
function sqlDaCliente(q) {
  return `( ($2::uuid IS NOT NULL AND ${q}.customer_id = $2::uuid)
         OR ($3::text IS NOT NULL AND ${R.sqlChaveFone(`${q}.customer_phone`)} = $3::text)
         OR ($3::text IS NOT NULL AND EXISTS (SELECT 1 FROM customers k
               WHERE k.id = ${q}.customer_id AND ${R.sqlChaveFone('k.phone')} = $3::text)) )`;
}

/** Mesmo telefone: igual, ou um dos dois sem o 9 de celular (só quando o resto é de celular). */
function mesmoTelefone(a, b) {
  const x = digitosNacionais(a); const y = digitosNacionais(b);
  if (!R.chaveFone(a) || !R.chaveFone(b)) return false;
  if (x === y) return true;
  const [curto, longo] = x.length < y.length ? [x, y] : [y, x];
  return curto.length === 10 && longo.length === 11 && longo[2] === '9' && /[6-9]/.test(curto[2])
    && longo === `${curto.slice(0, 2)}9${curto.slice(2)}`;
}
function daCliente(q, conv) {
  return (!!conv.customer_id && q.customer_id === conv.customer_id)
    || mesmoTelefone(q.customer_phone, conv.external_id) || mesmoTelefone(q.cadastro_phone, conv.external_id);
}
const SQL_FONE_DO_CADASTRO = '(SELECT k.phone FROM customers k WHERE k.id = q.customer_id) AS cadastro_phone';

// ── Leitura das duas frentes ─────────────────────────────────
async function lerPersonalizados(companyId, conv, quoteId = null) {
  try {
    const { rows } = await db.query(
      `-- huborc:personalizados
       SELECT q.*, ${SQL_FONE_DO_CADASTRO},
              (SELECT COUNT(*)::int FROM studio_quotes x WHERE x.company_id = q.company_id AND x.created_at <= q.created_at) AS numero
         FROM studio_quotes q
        WHERE q.company_id = $1 AND ${sqlDaCliente('q')}
          AND ($4::uuid IS NULL OR q.id = $4::uuid)
          AND ($4::uuid IS NOT NULL OR (q.total > 0
               AND (q.status = 'draft' OR (q.status = 'sent' AND (q.expires_at IS NULL
                    OR (q.expires_at AT TIME ZONE 'America/Sao_Paulo')::date >= ${SP_TODAY})))))
        ORDER BY q.created_at DESC LIMIT ${MAX_LIDAS}`,
      [companyId, conv.customer_id || null, R.chaveFone(conv.external_id), quoteId]
    );
    const delas = rows.filter((r) => daCliente(r, conv)).slice(0, MAX_LINHAS);
    if (!delas.length) return [];
    const { rows: itens } = await db.query(
      `-- huborc:personalizados-itens
       SELECT quote_id, description, quantity, unit_price, created_at
         FROM studio_quote_items WHERE quote_id = ANY($1::uuid[]) ORDER BY sort_order, created_at`,
      [delas.map((r) => r.id)]
    );
    return delas.map((q) => ({ ...q, origem: 'personalizados', itens: itens.filter((i) => i.quote_id === q.id) }));
  } catch (e) {
    if (isMissingSchema(e)) return [];
    throw e;
  }
}

async function lerMatcon(companyId, conv, quoteId = null) {
  try {
    const { rows } = await db.query(
      `-- huborc:matcon
       SELECT q.id, q.company_id, q.number AS numero, q.status, q.customer_id, q.customer_name, q.customer_phone,
              q.public_token, ${SQL_FONE_DO_CADASTRO},
              q.items, q.total, q.sent_at, q.created_at, to_char(q.valid_until, 'YYYY-MM-DD') AS valid_until,
              (q.valid_until < ${SP_TODAY}) AS vencido
         FROM matcon_quotes q
         JOIN companies c ON c.id = q.company_id AND COALESCE(c.pdv_settings->>'matcon_enabled', 'false') = 'true'
        WHERE q.company_id = $1 AND ${sqlDaCliente('q')}
          AND ($4::uuid IS NULL OR q.id = $4::uuid)
          AND ($4::uuid IS NOT NULL OR (q.status = 'open' AND q.valid_until >= ${SP_TODAY} AND q.total > 0))
        ORDER BY q.created_at DESC LIMIT ${MAX_LIDAS}`,
      [companyId, conv.customer_id || null, R.chaveFone(conv.external_id), quoteId]
    );
    return rows.filter((r) => daCliente(r, conv)).slice(0, MAX_LINHAS).map((q) => ({ ...q, origem: 'matcon' }));
  } catch (e) {
    if (isMissingSchema(e)) return [];
    throw e;
  }
}

// ── Vídeo do orçamento de Personalizados ─────────────────────
/** 'ok' | 'sem' | 'vencido' | 'formato' | 'refazer' */
function estadoDoVideo(q, agora = new Date()) {
  // Sem a chave mas com a data da gravação: o job de 30 dias já tirou o arquivo.
  if (!q.video_key) return q.video_gerado_em ? 'vencido' : 'sem';
  if (q.video_expira_em && new Date(q.video_expira_em) < agora) return 'vencido';
  const gerado = q.video_gerado_em ? new Date(q.video_gerado_em) : null;
  if (gerado) {
    if (q.ajuste_pedido_em && new Date(q.ajuste_pedido_em) > gerado) return 'refazer';
    // Salvar as peças apaga e recria os itens: item mais novo que o vídeo = a peça mudou depois dele.
    if ((q.itens || []).some((i) => i.created_at && new Date(i.created_at) > gerado)) return 'refazer';
  }
  if (String(q.video_content_type || 'video/mp4').toLowerCase() !== 'video/mp4') return 'formato';
  return 'ok';
}

// ── O texto que a cliente recebe ─────────────────────────────
function juntar(antes, complemento, fecho) {
  return [antes, complemento, fecho].filter(Boolean).join('\n\n');
}

/** Linhas de itens: as que cabem + "e mais N itens". */
function blocoDeItens(linhas, n) {
  const mostra = linhas.slice(0, n);
  const resto = linhas.length - mostra.length;
  if (resto > 0) mostra.push(mostra.length ? `e mais ${resto} ${resto === 1 ? 'item' : 'itens'}` : `${resto} ${resto === 1 ? 'item' : 'itens'}`);
  return mostra;
}

/** Encurta só a lista de itens até caber; abertura, total, condições e fecho nunca saem. */
function encaixar({ abertura, itens, resto, fecho, limite }) {
  let antes = '';
  for (let n = Math.min(itens.length, MAX_ITENS_NO_TEXTO); n >= 0; n -= 1) {
    antes = [...abertura, ...blocoDeItens(itens, n), ...resto].join('\n');
    if (juntar(antes, '', fecho).length <= limite) return antes;
  }
  return antes;
}

function unidades(q) {
  const n = Number(q) || 0;
  if (!Number.isInteger(n)) return `${qtdBR(n)} un.`;
  return n === 1 ? '1 unidade' : `${n} unidades`;
}

function condicoesEmLinhas(q) {
  const v = regras.valoresDasCondicoes(q);
  const L = [];
  if (v.pix) L.push(`No Pix: ${regras.reais(v.pix.valor)} (${pct(v.pix.pct)}% de desconto)`);
  if (v.cartao) L.push(`No cartão: até ${v.cartao.parcelas}x de ${regras.reais(v.cartao.valor)} sem juros`);
  if (v.sinal) L.push(`Sinal${v.sinal.pct != null ? ` de ${pct(v.sinal.pct)}%` : ''} (${regras.reais(v.sinal.valor)}) para começar a produção`);
  if (v.prazo) L.push(`Prazo: ${v.prazo.dias_uteis} ${v.prazo.dias_uteis === 1 ? 'dia útil' : 'dias úteis'} depois que você aprovar a arte`);
  if (v.observacao) L.push(corta(v.observacao, 280));
  return L;
}

function montarPersonalizados(q, agora = new Date()) {
  const video = estadoDoVideo(q, agora);
  const comVideo = video === 'ok';
  const nome = primeiroNome(q.customer_name);
  const frase = comVideo ? 'fiz um vídeo da peça para você ver como ela fica de todos os lados.' : 'segue o seu orçamento.';
  const abertura = [nome ? `${nome}, ${frase}` : frase.charAt(0).toUpperCase() + frase.slice(1), ''];
  const itens = (q.itens || []).map((i) => {
    const subtotal = round2((Number(i.quantity) || 0) * (Number(i.unit_price) || 0));
    return { nome: corta(i.description, 120), qtd: Number(i.quantity) || 0, valor: Number(i.unit_price) || 0, subtotal, unidade: null };
  });
  const desconto = round2(q.discount);
  const total = round2(q.total);
  const condicoes = condicoesEmLinhas(q);
  // A validade conta a partir do envio (a mesma regra de marcar-enviado).
  const validade = new Date(agora.getTime() + diasDeValidade(q) * 86400000);
  const resto = [];
  if (desconto > 0) resto.push(`Desconto: ${regras.reais(desconto)}`);
  resto.push(`*Total: ${regras.reais(total)}*`);
  for (const c of condicoes) resto.push(`• ${c}`);
  resto.push(`Vale até ${dataCurta(validade)}.`);
  const url = q.token ? `${APP_URL()}/orcamento/${q.token}` : null;
  const fecho = url ? `Veja e aprove: ${url}` : 'Posso seguir com o pedido?';
  const teto = comVideo ? LIMITE_LEGENDA : LIMITE_TEXTO;
  const antes = encaixar({
    abertura, itens: itens.map((i) => `*${corta(i.nome, 60)}* · ${unidades(i.qtd)} · ${regras.reais(i.subtotal)}`), resto, fecho,
    limite: comVideo ? LIMITE_LEGENDA - RESERVA_COMPLEMENTO - 2 : teto,
  });
  return {
    video, comVideo, antes, fecho, url, itens, desconto, total, condicoes, validade,
    limiteComplemento: comVideo ? Math.max(0, Math.min(MAX_COMPLEMENTO, LIMITE_LEGENDA - juntar(antes, '', fecho).length - 2)) : MAX_COMPLEMENTO,
  };
}

function montarMatcon(q) {
  const itens = (Array.isArray(q.items) ? q.items : []).map((i) => {
    const qtd = Number(i && i.quantity) || 0;
    const valor = Number(i && i.unit_price) || 0;
    return {
      nome: corta(i && i.name, 120), qtd, valor, unidade: i && i.unit ? String(i.unit) : null,
      subtotal: round2(round2(qtd * valor) - (Number(i && i.discount) || 0)),
    };
  });
  const total = round2(q.total);
  // Desconto do orçamento (o de cada item já está no subtotal da linha).
  const desconto = Math.max(0, round2(itens.reduce((a, i) => a + i.subtotal, 0) - total));
  // Fim do dia em São Paulo: data pura viraria o dia anterior no fuso do Brasil.
  const validade = new Date(`${q.valid_until}T23:59:59-03:00`);
  const numero = numeroDe(q.numero);
  const resto = [];
  if (desconto > 0) resto.push(`Desconto: ${regras.reais(desconto)}`);
  resto.push(`*Total: ${regras.reais(total)}*`, `Vale até ${dataCurta(validade)}`);
  const url = `${APP_URL()}/orcamento/${q.public_token}`;
  const fecho = `Veja e aprove: ${url}`;
  const antes = encaixar({
    abertura: [numero ? `*Orçamento ${numero}*` : '*Orçamento*'],
    itens: itens.map((i) => `${qtdBR(i.qtd)}${i.unidade ? ` ${corta(i.unidade, 12)}` : ' ×'} ${corta(i.nome, 60)} · ${regras.reais(i.subtotal)}`),
    resto, fecho, limite: LIMITE_TEXTO,
  });
  return { video: 'sem', comVideo: false, antes, fecho, url, itens, desconto, total, condicoes: [], validade, limiteComplemento: MAX_COMPLEMENTO };
}

function montar(q, agora = new Date(), { semVideo = false } = {}) {
  if (semVideo) return montarPersonalizados({ ...q, video_key: null, video_gerado_em: null }, agora);
  return q.origem === 'matcon' ? montarMatcon(q) : montarPersonalizados(q, agora);
}

// ── A linha da lista ─────────────────────────────────────────
function resumoDosItens(itens) {
  if (!itens.length) return '';
  const [a] = itens;
  const primeiro = `${corta(a.nome, 40)}${a.qtd > 1 ? ` (${qtdBR(a.qtd)}${a.unidade ? ` ${a.unidade}` : ''})` : ''}`;
  return itens.length > 1 ? `${primeiro} e mais ${itens.length - 1}` : primeiro;
}

function formaDoEnvio(m) {
  if (m.video === 'formato' || m.video === 'refazer') return 'abrir';
  return m.comVideo ? 'video' : 'texto';
}

function conferenciaDe(q, m) {
  return crypto.createHash('sha1').update([q.id, formaDoEnvio(m), m.antes, m.fecho].join('\n')).digest('hex').slice(0, 16);
}

function linha(q, agora = new Date()) {
  const m = montar(q, agora);
  const rascunho = q.origem === 'matcon' ? !q.sent_at : q.status === 'draft';
  return {
    id: q.id,
    origem: q.origem,
    numero: q.numero != null ? Number(q.numero) : null,
    versao: Number(q.versao) > 1 ? Number(q.versao) : null,
    status: q.status,
    rascunho,
    total: m.total,
    // A data gravada; rascunho de Personalizados ainda não tem validade correndo.
    expires_at: q.origem === 'matcon' ? m.validade.toISOString() : (rascunho || !q.expires_at ? null : new Date(q.expires_at).toISOString()),
    sent_at: q.sent_at ? new Date(q.sent_at).toISOString() : null,
    customer_name: q.customer_name || null,
    resumo: resumoDosItens(m.itens),
    envio: formaDoEnvio(m),
    video: m.video,
    aviso: AVISO[m.video] || null,
    sinal: q.origem === 'matcon' ? null : (round2(q.deposit_amount) > 0 ? round2(q.deposit_amount) : null),
    texto: m.antes,
    fecho: m.fecho,
    limite_complemento: m.limiteComplemento,
    conferencia: conferenciaDe(q, m),
  };
}

// ── GET /orcamentos ──────────────────────────────────────────
/** Só o que o app sem prévia mandava: Personalizados, enviado e com link. */
function deAntes(q) { return q.origem === 'personalizados' && q.status === 'sent' && !!q.token; }

async function listar(companyId, conversationId, { previa = true } = {}) {
  const conv = await carregarConversa(companyId, conversationId);
  if (!conv) throw envio.erro('CONVERSA_NAO_ENCONTRADA', 'Conversa não encontrada', 404);
  if (conv.channel !== 'whatsapp') return { cliente: !!conv.customer_id, quotes: [] };
  const [a, b] = await Promise.all([lerPersonalizados(companyId, conv), lerMatcon(companyId, conv)]);
  const agora = new Date();
  const quotes = [...a, ...b]
    .filter((x) => previa || deAntes(x))
    .sort((x, y) => new Date(y.created_at) - new Date(x.created_at))
    .slice(0, MAX_LINHAS)
    .map((q) => linha(q, agora));
  return { cliente: !!conv.customer_id, quotes };
}

// ── POST /send (orcamento) ───────────────────────────────────
async function acharOrcamento(companyId, conv, quoteId) {
  const id = String(quoteId);
  const [q] = await lerPersonalizados(companyId, conv, id);
  if (q) return q;
  const [k] = await lerMatcon(companyId, conv, id);
  return k || null;
}

function conferirEnviavel(q, m) {
  const aberto = q.origem === 'matcon' ? q.status === 'open' : ['draft', 'sent'].includes(q.status);
  if (!aberto) throw envio.erro('ORCAMENTO_FECHADO', 'Este orçamento não está mais em aberto.', 422);
  const vencido = q.origem === 'matcon' ? q.vencido : (q.status === 'sent' && validadeSP.vencido(q.expires_at));
  if (vencido) throw envio.erro('ORCAMENTO_VENCIDO', 'Este orçamento já venceu.', 422);
  if (!(m.total > 0)) throw envio.erro('ORCAMENTO_VAZIO', 'Este orçamento ainda está sem valor. Complete antes de mandar.', 422);
  if (m.video === 'formato') throw envio.erro('VIDEO_FORMATO', AVISO.formato, 422);
  if (m.video === 'refazer') throw envio.erro('VIDEO_REFAZER', AVISO.refazer, 422);
}

function lerComplemento(bruto, limite) {
  // Sem caracteres de controle (a quebra de linha fica).
  // eslint-disable-next-line no-control-regex
  const t = String(bruto == null ? '' : bruto).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > limite) throw envio.erro('TEXTO_LONGO', 'O que você escreveu não cabe junto do orçamento. Encurte um pouco.', 400);
  return t;
}

async function baixarVideo(q) {
  let relogio;
  const buffer = await Promise.race([
    r2.downloadFromR2(q.video_key),
    new Promise((ok) => { relogio = setTimeout(() => ok(null), TIMEOUT_R2_MS); }),
  ]).finally(() => clearTimeout(relogio));
  if (!buffer || !buffer.length) throw envio.erro('VIDEO_INDISPONIVEL', 'Não consegui pegar o vídeo agora. Tente de novo.', 502);
  // "ftyp" no byte 4 = MP4 de verdade (o content-type do upload é o navegador que informa).
  if (buffer.length < 12 || buffer.toString('ascii', 4, 8) !== 'ftyp') throw envio.erro('VIDEO_FORMATO', AVISO.formato, 422);
  return buffer;
}

/** Só depois que a mensagem saiu. Nunca joga (falha aqui não pode virar "não enviou"); tenta duas vezes. */
async function marcar(q, conv) {
  // O orçamento achado pelo telefone passa a ser da cliente ligada à conversa (não cria cadastro repetido).
  if (q.origem === 'personalizados' && !q.customer_id && conv.customer_id) {
    await db.query(
      `-- huborc:liga-cliente
       UPDATE studio_quotes SET customer_id = $1 WHERE id = $2 AND company_id = $3 AND customer_id IS NULL`,
      [conv.customer_id, q.id, q.company_id]
    ).catch((e) => console.error('[HUB-ORC] cliente do orçamento não ligada: %s', e.message));
  }
  for (let vez = 1; vez <= 2; vez += 1) {
    try {
      if (q.origem === 'matcon') {
        await db.query(
          `-- huborc:matcon-enviado
           UPDATE matcon_quotes SET sent_at = NOW() WHERE id = $1 AND company_id = $2`,
          [q.id, q.company_id]
        );
      } else if (!(await marcarOrcamentoEnviado(q, CANAL))) {
        console.warn('[HUB-ORC] orçamento %s saiu e já não estava em aberto', q.id);
      }
      return;
    } catch (e) {
      console.error('[HUB-ORC] orçamento %s enviado e não marcado (tentativa %d): %s', q.id, vez, e.message);
    }
  }
}

/** A cópia do vídeo para a thread, depois que tudo já saiu e gravou. Nunca joga. */
async function guardarCopia({ companyId, conversationId, wamid, buffer }) {
  try {
    const key = await midia.guardar({ companyId, conversationId, buffer, mime: 'video/mp4' });
    if (!key || !wamid) return;
    await db.query(
      `-- huborc:video-da-thread
       UPDATE hub_messages SET metadata = jsonb_set(metadata, '{media,key}', to_jsonb($3::text))
        WHERE company_id = $1 AND channel = 'whatsapp' AND external_message_id = $2 AND metadata ? 'media'`,
      [companyId, wamid, key]
    );
  } catch (e) {
    console.error('[HUB-ORC] cópia do vídeo não guardada: %s', e.message);
  }
}

/** O mesmo orçamento saiu nesta conversa agora há pouco? (toque duplo, dois atendentes, tela velha) */
async function acabouDeSair(companyId, conversationId, quoteId) {
  const { rows } = await db.query(
    `-- huborc:repetido
     SELECT 1 FROM hub_messages
      WHERE company_id = $1 AND conversation_id = $2 AND direction = 'outbound'
        AND created_at > NOW() - interval '${REPETIDO_S} seconds' AND metadata->>'quote_id' = $3 LIMIT 1`,
    [companyId, conversationId, quoteId]
  );
  return rows.length > 0;
}

const saindo = new Set();

async function enviar(args) {
  const { dados = {} } = args;
  if (!dados.quote_id) throw envio.erro('DADOS_INCOMPLETOS', 'quote_id obrigatório', 400);
  if (!UUID_RE.test(String(dados.quote_id))) throw envio.erro('ORCAMENTO_NAO_ENCONTRADO', 'Orçamento não encontrado', 404);
  const trava = String(dados.quote_id).toLowerCase();
  if (saindo.has(trava)) throw envio.erro('ORCAMENTO_SAINDO', 'Este orçamento já está sendo mandado.', 409);
  saindo.add(trava);
  try {
    return await enviarUm(args);
  } finally {
    saindo.delete(trava);
  }
}

async function enviarUm({ companyId, conversationId, userId, dados }) {
  const comecou = Date.now();
  const quoteId = String(dados.quote_id);
  const semPrevia = !dados.conferencia;
  // As mesmas guardas da conversa aberta, ANTES de qualquer leitura do orçamento: recusa = nada gravado.
  const { creds, phone } = await envio.prepararEnvio(companyId, conversationId);
  const conv = await carregarConversa(companyId, conversationId);

  // Lê, confere que pode sair e que é o que a prévia mostrou.
  const lerEConferir = async () => {
    const q = await acharOrcamento(companyId, conv, quoteId);
    if (!q) throw envio.erro('ORCAMENTO_NAO_ENCONTRADO', 'Orçamento não encontrado', 404);
    const m = montar(q, new Date(), { semVideo: semPrevia && q.origem === 'personalizados' });
    conferirEnviavel(q, m);
    if (semPrevia && !deAntes(q)) throw envio.erro('SEM_PREVIA', 'Atualize a página para mandar este orçamento.', 409);
    if (!semPrevia && String(dados.conferencia) !== conferenciaDe(q, m)) {
      throw envio.erro('ORCAMENTO_MUDOU', 'O orçamento mudou agora há pouco. Confira de novo antes de mandar.', 409);
    }
    return { q, m };
  };

  let { q, m } = await lerEConferir();
  if (await acabouDeSair(companyId, conversationId, q.id)) {
    throw envio.erro('ORCAMENTO_REPETIDO', 'Este orçamento acabou de ser mandado nesta conversa.', 409);
  }
  const complemento = lerComplemento(dados.complemento, m.limiteComplemento);

  let media = null;
  let buffer = null;
  if (m.comVideo) {
    buffer = await baixarVideo(q);
    const mediaId = await midia.subirParaMeta(creds, buffer, 'video/mp4');
    media = { kind: 'video', mime: 'video/mp4', key: null, bytes: buffer.length, media_id: mediaId };
    if (Date.now() - comecou > PRAZO_MS) throw envio.erro('VIDEO_INDISPONIVEL', 'O vídeo demorou demais e não saiu. Tente de novo.', 504);
    // Baixar e subir leva segundos: confere de novo se ninguém mexeu no orçamento nesse meio.
    const chaveDoVideo = q.video_key;
    ({ q, m } = await lerEConferir());
    if (q.video_key !== chaveDoVideo) throw envio.erro('ORCAMENTO_MUDOU', 'O orçamento mudou agora há pouco. Confira de novo antes de mandar.', 409);
  }
  const texto = juntar(m.antes, complemento, m.fecho);
  const graph = media
    ? { type: 'video', video: { id: media.media_id, caption: texto } }
    : { type: 'text', text: { body: texto, preview_url: !!m.url } };
  // Contador de respostas: a vaga é reservada ANTES da Meta; sem vaga, 409 LIMITE_RESPOSTAS e nada sai.
  const resp = await waRespostas.comVaga({ companyId }, () => wa.graphPost(`/${creds.phoneNumberId}/messages`, creds.accessToken, {
    messaging_product: 'whatsapp', to: phone, ...graph,
  }));
  const wamid = envio.wamidDe(resp);
  await marcar(q, conv);

  const depois = await acharOrcamento(companyId, conv, q.id).catch(() => null);
  await envio.gravarNaThread({
    companyId, conversationId, userId, wamid, content: texto,
    metadata: {
      tipo: 'orcamento', quote_id: q.id, origem: q.origem, total: m.total, url: m.url,
      // `cartao`: o que a thread do app desenha (Main.dc.html).
      cartao: {
        numero: q.numero != null ? Number(q.numero) : null,
        versao: depois && Number(depois.versao) > 1 ? Number(depois.versao) : null,
        itens: m.itens.slice(0, MAX_ITENS_NO_CARTAO),
        mais_itens: Math.max(0, m.itens.length - MAX_ITENS_NO_CARTAO),
        desconto: m.desconto > 0 ? m.desconto : null,
        total: m.total,
        condicoes: m.condicoes,
        complemento: complemento || null,
        validade: m.validade.toISOString(),
        url: m.url,
      },
      ...(media ? { media } : {}),
    },
  });
  // Sem esperar: a mensagem já saiu e já está na conversa; o player aparece quando a cópia subir.
  if (media) void guardarCopia({ companyId, conversationId, wamid, buffer });
  return { ok: true, wamid, orcamento: depois ? linha(depois) : null, respostas: await waRespostas.resumo(companyId) };
}

module.exports = {
  listar, enviar, montar, linha, estadoDoVideo, juntar, conferenciaDe, AVISO, CANAL, LIMITE_LEGENDA, LIMITE_TEXTO, MAX_LINHAS,
};
