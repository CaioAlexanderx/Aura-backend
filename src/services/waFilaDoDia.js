// ============================================================
// AURA — WhatsApp: FILA DO DIA (E2a, 29/11/2026)
//
// Quem a lojista chama hoje: parcelas que vencem (ou venceram ha ate 5 dias), aniversarios e quem
// faz tempo que nao compra. Montada na PRIMEIRA leitura do dia a partir das 8h de Sao Paulo, uma vez
// por loja e dia (trava advisory + PK de wa_fila_dias). Sem job; nada sai pela API: a lojista toca, o
// WhatsApp dela abre com o texto pronto e a Aura marca "enviada" pelo eco do celular ou pelo "Ja enviei".
//
// Regras puras em waFilaRegras.js. Multi-CNPJ: so company_id (cada loja tem a sua fila).
// Leitura: uma consulta por lista (nada de uma ida ao banco por item).
// ============================================================
'use strict';

const db = require('../config/database');
const waOutbox = require('./waOutbox');
const waSaldo = require('./waSaldo');
const mkt = require('./marketing/marketingCommon');
const overdueRule = require('./credit/overdue');
const envio = require('./hubWhatsappEnvio');
const executor = require('./waAutomaticas/executor');
const R = require('./waFilaRegras');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const schemaMissing = (e) => !!e && (e.code === '42P01' || e.code === '42703');

class ErroFila extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status; this.code = code; this.extra = extra;
  }
}

// Relogio trocavel (so os testes usam): a hora da montagem depende do dia e das 8h de Sao Paulo.
let relogio = () => new Date();
function definirRelogio(fn) { relogio = fn || (() => new Date()); }
const agora = () => relogio();

// Tabela que pode nao existir neste banco (ex.: wa_messages nasce fora do diretorio de migrations).
async function tolerante(fn, vazio) {
  try { return await fn(); } catch (e) { if (schemaMissing(e)) return vazio; throw e; }
}

// ── porta: quem tem a fila ───────────────────────────────────
async function exigirFila(companyId) {
  if (await waSaldo.indisponivel(companyId)) throw new ErroFila(403, waSaldo.CODE_INDISPONIVEL, waSaldo.MSG_INDISPONIVEL);
  const naoTem = () => new ErroFila(403, 'FILA_INDISPONIVEL', 'A fila do dia não está disponível para esta conta.');
  try {
    const e = await waSaldo.lerEmpresa(db, companyId, agora());
    // Dojo/federacao: nao tem a fila. Conta da equipe (dono is_staff, fora do sandbox) tem.
    if (e.pagoLiberadoPorConta && !e.equipe) throw naoTem();
  } catch (err) {
    if (err instanceof ErroFila) throw err;
    if (err && err.code === 'EMPRESA_AUSENTE') throw new ErroFila(404, 'EMPRESA_NAO_ENCONTRADA', 'Loja não encontrada.');
    if (!schemaMissing(err)) throw err;
  }
}

// ── configuracao ────────────────────────────────────────────
async function lerConfig(companyId) {
  const { rows } = await db.query(
    `-- wafila:config
     SELECT aniversario_quando, presente, textos FROM wa_fila_config WHERE company_id = $1`,
    [companyId]
  );
  const r = rows[0] || {};
  return {
    aniversario_quando: r.aniversario_quando === 'semana' ? 'semana' : 'dia',
    presente: validarPresenteSalvo(r.presente),
    textos: r.textos && typeof r.textos === 'object' ? r.textos : {},
  };
}

function validarPresenteSalvo(p) {
  if (!p || typeof p !== 'object') return null;
  if (!['percent', 'fixed'].includes(p.tipo)) return null;
  const valor = Number(p.valor);
  if (!Number.isFinite(valor) || valor <= 0) return null;
  const dias = Number.isInteger(p.validade_dias) && p.validade_dias >= 1 && p.validade_dias <= 60 ? p.validade_dias : R.VALIDADE_PRESENTE_DIAS;
  return { tipo: p.tipo, valor, validade_dias: dias };
}

function textoDe(config, chave) {
  const def = R.TEXTO_POR_CHAVE.get(chave);
  const salvo = config.textos[chave];
  if (typeof salvo === 'string') {
    const v = R.validarTexto(salvo, def.campos);
    if (v.ok) return v.texto;
  }
  return def.padrao;
}

// ── loja ────────────────────────────────────────────────────
async function dadosDaLoja(companyId) {
  const [nome, conectado] = await Promise.all([
    mkt.loadStoreName(companyId),
    tolerante(async () => {
      const { rows } = await db.query(
        `-- wafila:conectado
         SELECT wa_waba_id IS NOT NULL AND wa_access_token IS NOT NULL AS ok FROM companies WHERE id = $1`,
        [companyId]
      );
      return !!(rows[0] && rows[0].ok);
    }, false),
  ]);
  let pix = null;
  try { pix = await envio.prepararPix(companyId); } catch (e) { if (!(e && e.code && e.status)) throw e; }
  return { nome, conectado, pix };
}

// ── bloqueios por telefone (chave DDD + 8 digitos) ──────────
async function chavesBloqueadas(companyId, chaves) {
  if (!chaves.length) return new Set();
  const rows = await tolerante(async () => (await db.query(
    `-- wafila:bloqueados
     SELECT DISTINCT k FROM (
       SELECT ${R.sqlChaveFone('phone')} AS k FROM wa_contacts
        WHERE company_id = $1 AND (opted_out_at IS NOT NULL OR invalid_at IS NOT NULL)
     ) x WHERE k = ANY($2::text[])`,
    [companyId, chaves]
  )).rows, []);
  return new Set(rows.map((r) => r.k));
}

// Quem trocou mensagem com a loja desde `desde` (qualquer direcao): hub_messages e wa_messages.
async function chavesComConversa(companyId, chaves, desde) {
  const out = new Set();
  if (!chaves.length) return out;
  const hub = await tolerante(async () => (await db.query(
    `-- wafila:conversa-hub
     SELECT DISTINCT k FROM (
       SELECT ${R.sqlChaveFone('hc.external_id')} AS k
         FROM hub_messages hm JOIN hub_conversations hc ON hc.id = hm.conversation_id
        WHERE hm.company_id = $1 AND hm.channel = 'whatsapp' AND hm.created_at >= $2::timestamptz
     ) x WHERE k = ANY($3::text[])`,
    [companyId, desde, chaves]
  )).rows, []);
  const wam = await tolerante(async () => (await db.query(
    `-- wafila:conversa-wa
     SELECT DISTINCT k FROM (
       SELECT ${R.sqlChaveFone('CASE WHEN direction = \'inbound\' THEN from_phone ELSE to_phone END')} AS k
         FROM wa_messages WHERE company_id = $1 AND created_at >= $2::timestamptz
     ) x WHERE k = ANY($3::text[])`,
    [companyId, desde, chaves]
  )).rows, []);
  for (const r of hub.concat(wam)) out.add(r.k);
  return out;
}

// ── candidatos ──────────────────────────────────────────────
const comFone = (c) => {
  const fone = waOutbox.normalizePhone(c.phone);
  return fone && R.chaveFone(fone) ? { ...c, fone, chave: R.chaveFone(fone) } : null;
};

async function candidatosParcela(companyId, hoje) {
  const { rows } = await db.query(
    `-- wafila:parcelas
     SELECT ci.id, ci.customer_id, cu.phone,
            (ci.amount_due - COALESCE(ci.covered_amount, 0)) AS valor
       FROM credit_installments ci
       JOIN customers cu ON cu.id = ci.customer_id AND cu.company_id = ci.company_id
      WHERE ci.company_id = $1 AND ci.status IN ('pending','overdue')
        AND (ci.amount_due - COALESCE(ci.covered_amount, 0)) > 0.005
        AND ci.due_date BETWEEN $2::date AND $3::date
        AND cu.is_active = true
        AND ${overdueRule.ledgerDebtSql({ alias: 'ci', companyParam: '$1' })}
        AND NOT EXISTS (SELECT 1 FROM wa_fila_itens f
                         WHERE f.company_id = ci.company_id AND f.tipo = 'parcela' AND f.ref_id = ci.id AND f.enviada_em IS NOT NULL)
      ORDER BY (ci.amount_due - COALESCE(ci.covered_amount, 0)) DESC, ci.id ASC`,
    [companyId, R.somarDias(hoje, -R.DIAS_PARCELA_ATRASO), hoje]
  );
  return rows;
}

async function candidatosAniversario(companyId, hoje, quando) {
  const desde = quando === 'semana' ? R.somarDias(hoje, -R.DIAS_SEMANA_ANIV) : hoje;
  const { rows } = await db.query(
    `-- wafila:aniversarios
     SELECT c.id, c.name, c.phone
       FROM customers c
      WHERE c.company_id = $1 AND c.is_active = true AND c.birth_date IS NOT NULL
        AND COALESCE(c.marketing_opt_out, false) = false
        AND (EXTRACT(MONTH FROM c.birth_date)::int * 100 + EXTRACT(DAY FROM c.birth_date)::int) = ANY($2::int[])
        AND NOT EXISTS (SELECT 1 FROM wa_fila_itens f
                         WHERE f.company_id = c.company_id AND f.customer_id = c.id AND f.tipo = 'aniversario'
                           AND f.enviada_em IS NOT NULL AND f.dia >= $3::date)
      ORDER BY c.total_spent DESC NULLS LAST, c.name ASC, c.id ASC`,
    [companyId, R.codigosDoAniversario(hoje, quando), desde]
  );
  return rows;
}

async function candidatosFazTempo(companyId, hoje) {
  const { rows } = await db.query(
    `-- wafila:faz-tempo
     WITH cand AS (
       SELECT c.id, c.name, c.phone, c.total_spent, c.last_purchase_at
         FROM customers c
        WHERE c.company_id = $1 AND c.is_active = true AND COALESCE(c.marketing_opt_out, false) = false
          AND c.last_purchase_at IS NOT NULL
          AND c.last_purchase_at >= ($2::date - 182)::timestamptz AND c.last_purchase_at < ($2::date - 29)::timestamptz
          AND NOT EXISTS (SELECT 1 FROM wa_fila_itens f
                           WHERE f.company_id = c.company_id AND f.customer_id = c.id
                             AND ((f.tipo = 'faz_tempo' AND f.dia >= $3::date) OR f.dia = $2::date))
     ), dias AS (
       SELECT s.customer_id, (s.created_at AT TIME ZONE 'America/Sao_Paulo')::date AS d
         FROM sales s JOIN cand ON cand.id = s.customer_id
        WHERE s.company_id = $1 AND s.status IS DISTINCT FROM 'cancelled'
        GROUP BY 1, 2
     ), agg AS (
       SELECT customer_id, COUNT(*)::int AS compras, MIN(d)::text AS primeira, MAX(d)::text AS ultima FROM dias GROUP BY customer_id
     )
     SELECT cand.id, cand.name, cand.phone,
            COALESCE(agg.compras, 0) AS compras, agg.primeira,
            COALESCE(agg.ultima, (cand.last_purchase_at AT TIME ZONE 'America/Sao_Paulo')::date::text) AS ultima
       FROM cand LEFT JOIN agg ON agg.customer_id = cand.id
      ORDER BY cand.total_spent DESC NULLS LAST, cand.name ASC, cand.id ASC`,
    [companyId, hoje, R.somarDias(hoje, -R.REPETICAO_FAZ_TEMPO_DIAS)]
  );
  return rows;
}

/** Tudo que entra hoje, ja na ordem e sem quem esta fora. Nada grava aqui. */
async function candidatosDoDia(companyId, hoje, config, agoraDt) {
  const [par, ani, faz] = await Promise.all([
    candidatosParcela(companyId, hoje),
    candidatosAniversario(companyId, hoje, config.aniversario_quando),
    candidatosFazTempo(companyId, hoje),
  ]);
  const fazElegivel = faz.filter((c) => {
    const dias = R.diasEntre(c.ultima, hoje);
    const compras = Number(c.compras) || 0;
    const intervalo = compras >= 2 && c.primeira ? R.diasEntre(c.primeira, c.ultima) / (compras - 1) : 0;
    return R.entraFazTempo({ compras, dias, intervaloMedio: intervalo });
  });
  const todas = [...par, ...ani, ...fazElegivel].map(comFone).filter(Boolean);
  const chaves = [...new Set(todas.map((c) => c.chave))];
  const [bloqueadas, conversaram] = await Promise.all([
    chavesBloqueadas(companyId, chaves),
    chavesComConversa(companyId, [...new Set(fazElegivel.map(comFone).filter(Boolean).map((c) => c.chave))],
      new Date(agoraDt.getTime() - R.SEM_CONVERSA_DIAS * 86400000).toISOString()),
  ]);
  const ok = (c) => c && !bloqueadas.has(c.chave);
  const parcelas = par.map(comFone).filter(ok).map((c) => ({ customer_id: c.customer_id, ref_id: c.id, phone: c.fone }));
  const aniversarios = ani.map(comFone).filter(ok).map((c) => ({ customer_id: c.id, ref_id: null, phone: c.fone }));
  // "Quem ja tem item hoje" nao entra em faz tempo: vale tambem para os itens desta mesma montagem.
  const jaTem = new Set([...parcelas, ...aniversarios].map((i) => i.customer_id));
  return {
    parcela: parcelas,
    aniversario: aniversarios,
    faz_tempo: fazElegivel.map(comFone).filter((c) => ok(c) && !conversaram.has(c.chave) && !jaTem.has(c.id))
      .map((c) => ({ customer_id: c.id, ref_id: null, phone: c.fone })),
  };
}

// ── montagem (uma vez por loja e dia) ───────────────────────
async function diaMontado(companyId, hoje) {
  const { rows } = await db.query(
    `-- wafila:dia
     SELECT montada_em, excedente FROM wa_fila_dias WHERE company_id = $1 AND dia = $2`,
    [companyId, hoje]
  );
  return rows[0] || null;
}

async function montarSeFaltar(companyId, hoje, agoraDt) {
  const ja = await diaMontado(companyId, hoje);
  if (ja) return ja;
  if (!R.jaPodeMontar(agoraDt)) return null;
  // Tudo que le o banco sai ANTES da transacao: la dentro so trava, relê o dia e grava.
  const config = await lerConfig(companyId);
  const cand = await candidatosDoDia(companyId, hoje, config, agoraDt);
  const { itens, excedente } = R.aplicarTeto(cand);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '15s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`wa_fila:${companyId}:${hoje}`]);
    // Quem esperou a trava ve a fila que o outro acabou de montar.
    const feita = await client.query('SELECT montada_em, excedente FROM wa_fila_dias WHERE company_id = $1 AND dia = $2', [companyId, hoje]);
    if (feita.rows.length) { await client.query('COMMIT'); return feita.rows[0]; }
    if (itens.length) {
      await client.query(
        `-- wafila:grava-itens
         INSERT INTO wa_fila_itens (company_id, dia, tipo, customer_id, ref_id, phone, ordem)
         SELECT $1::uuid, $2::date, t.tipo, t.cid, t.ref, t.phone, t.ordem
           FROM unnest($3::text[], $4::uuid[], $5::uuid[], $6::text[], $7::int[]) AS t(tipo, cid, ref, phone, ordem)
         ON CONFLICT DO NOTHING`,
        [companyId, hoje, itens.map((i) => i.tipo), itens.map((i) => i.customer_id), itens.map((i) => i.ref_id),
          itens.map((i) => i.phone), itens.map((_, n) => n + 1)]
      );
    }
    const dia = await client.query(
      `-- wafila:grava-dia
       INSERT INTO wa_fila_dias (company_id, dia, excedente) VALUES ($1, $2::date, $3::jsonb)
       ON CONFLICT (company_id, dia) DO UPDATE SET excedente = wa_fila_dias.excedente
       RETURNING montada_em, excedente`,
      [companyId, hoje, JSON.stringify(excedente)]
    );
    await client.query('COMMIT');
    return dia.rows[0];
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    // Esperou a trava e nao veio fila: a tela le de novo em instantes.
    if (e && e.code === '55P03') return null;
    throw e;
  } finally {
    client.release();
  }
}

// ── leitura dos itens ───────────────────────────────────────
const SQL_ITENS = (filtroIds) => `-- wafila:itens
  SELECT i.id, i.dia::text AS dia, i.tipo, i.customer_id, i.ref_id, i.phone, i.ordem, i.texto, i.coupon_id,
         i.tocada_em, i.enviada_em, i.enviada_por, i.created_at,
         cu.name AS cliente_nome, cu.marketing_opt_out, cu.birth_date::text AS nascimento, cu.last_purchase_at,
         COALESCE(cu.first_purchase_at, cu.created_at) AS cliente_desde,
         hc.customer_name AS conversa_nome,
         ci.installment_number, ci.total_installments, ci.status AS parcela_status, ci.due_date::text AS due_iso,
         (ci.amount_due - COALESCE(ci.covered_amount, 0)) AS saldo,
         COALESCE(ci.paid_at, ci.updated_at) AS parcela_resolvida_em,
         (${overdueRule.ledgerDebtSql({ alias: 'ci', companyParam: '$1' })}) AS em_divida,
         cp.code AS cupom_codigo, cp.expires_at AS cupom_expira, cp.discount_type AS cupom_tipo, cp.discount_value AS cupom_valor
    FROM wa_fila_itens i
    LEFT JOIN customers cu ON cu.id = i.customer_id AND cu.company_id = i.company_id
    LEFT JOIN credit_installments ci ON i.tipo = 'parcela' AND ci.id = i.ref_id AND ci.company_id = i.company_id
    LEFT JOIN hub_conversations hc ON i.tipo = 'avulso' AND hc.id = i.ref_id AND hc.company_id = i.company_id
    LEFT JOIN coupons cp ON cp.id = i.coupon_id AND cp.company_id = i.company_id
   WHERE i.company_id = $1 AND ${filtroIds ? 'i.id = ANY($2::uuid[])' : 'i.dia = $2::date'}
   ORDER BY i.ordem ASC, i.created_at ASC, i.id ASC`;

// Ultima mensagem recebida de cada telefone depois do corte de cada item.
async function respostasDosItens(companyId, itens) {
  const alvos = itens.map((i) => ({ id: i.id, k: R.chaveFone(i.phone), corte: corteDaResposta(i) })).filter((a) => a.k);
  if (!alvos.length) return new Map();
  const chaves = [...new Set(alvos.map((a) => a.k))];
  const minCorte = new Date(Math.min(...alvos.map((a) => a.corte.getTime()))).toISOString();
  const hub = await tolerante(async () => (await db.query(
    `-- wafila:respostas-hub
     SELECT k, content, em FROM (
       SELECT ${R.sqlChaveFone('hc.external_id')} AS k, hm.content, hm.created_at AS em
         FROM hub_conversations hc JOIN hub_messages hm ON hm.conversation_id = hc.id
        WHERE hc.company_id = $1 AND hc.channel = 'whatsapp' AND hc.last_inbound_at >= $2::timestamptz
          AND hm.direction = 'inbound' AND hm.created_at > $2::timestamptz
     ) x WHERE k = ANY($3::text[])`,
    [companyId, minCorte, chaves]
  )).rows, []);
  const wam = await tolerante(async () => (await db.query(
    `-- wafila:respostas-wa
     SELECT k, content, em FROM (
       SELECT ${R.sqlChaveFone('from_phone')} AS k, content, created_at AS em
         FROM wa_messages WHERE company_id = $1 AND direction = 'inbound' AND created_at > $2::timestamptz
     ) x WHERE k = ANY($3::text[])`,
    [companyId, minCorte, chaves]
  )).rows, []);
  const todas = hub.concat(wam);
  const out = new Map();
  for (const a of alvos) {
    let melhor = null;
    for (const m of todas) {
      if (m.k !== a.k) continue;
      const em = new Date(m.em);
      if (em > a.corte && (!melhor || em > melhor.em)) melhor = { content: m.content, em };
    }
    if (melhor) out.set(a.id, melhor);
  }
  return out;
}

// Depois de que a resposta conta: do envio (do toque, se foi "Ja enviei") ou, sem envio, da montagem.
function corteDaResposta(i) {
  if (i.enviada_em) {
    return new Date(i.enviada_por === 'manual' && i.tocada_em ? i.tocada_em : i.enviada_em);
  }
  return new Date(i.created_at);
}

async function comprasDepois(companyId, itens) {
  const alvos = itens.filter((i) => (i.tipo === 'aniversario' || i.tipo === 'faz_tempo') && i.customer_id);
  if (!alvos.length) return new Map();
  const minCorte = new Date(Math.min(...alvos.map((i) => new Date(i.created_at).getTime()))).toISOString();
  const rows = await tolerante(async () => (await db.query(
    `-- wafila:compras-depois
     SELECT customer_id, MAX(created_at) AS em FROM sales
      WHERE company_id = $1 AND customer_id = ANY($2::uuid[]) AND status IS DISTINCT FROM 'cancelled' AND created_at > $3::timestamptz
      GROUP BY customer_id`,
    [companyId, [...new Set(alvos.map((i) => i.customer_id))], minCorte]
  )).rows, []);
  const por = new Map(rows.map((r) => [r.customer_id, new Date(r.em)]));
  const out = new Map();
  for (const i of alvos) {
    const em = por.get(i.customer_id);
    if (em && em > new Date(i.created_at)) out.set(i.id, em);
  }
  return out;
}

// Ultima compra (peca de maior valor da ultima venda) de quem esta na lista "faz tempo": uma consulta.
async function ultimasCompras(companyId, itens) {
  const ids = [...new Set(itens.filter((i) => i.tipo === 'faz_tempo' && i.customer_id).map((i) => i.customer_id))];
  if (!ids.length) return new Map();
  const rows = await tolerante(async () => (await db.query(
    `-- wafila:ultimas-compras
     SELECT c.id AS customer_id, us.created_at AS em, it.nome, it.valor
       FROM unnest($2::uuid[]) AS c(id)
       LEFT JOIN LATERAL (SELECT s.id, s.created_at FROM sales s
                           WHERE s.company_id = $1 AND s.customer_id = c.id AND s.status IS DISTINCT FROM 'cancelled'
                           ORDER BY s.created_at DESC LIMIT 1) us ON true
       LEFT JOIN LATERAL (SELECT p.name AS nome, si.total_price AS valor
                            FROM sale_items si JOIN products p ON p.id = si.product_id
                           WHERE si.sale_id = us.id ORDER BY si.total_price DESC NULLS LAST, si.id ASC LIMIT 1) it ON true`,
    [companyId, ids]
  )).rows, []);
  return new Map(rows.map((r) => [r.customer_id, r]));
}

async function cuponsVigentes(companyId, itens, presente) {
  if (!presente) return new Map();
  const ids = [...new Set(itens.filter((i) => i.tipo === 'aniversario' && !i.coupon_id && i.customer_id).map((i) => i.customer_id))];
  if (!ids.length) return new Map();
  const rows = await tolerante(async () => (await db.query(
    `-- wafila:cupons-vigentes
     SELECT DISTINCT ON (customer_id) id, customer_id, code, expires_at, discount_type, discount_value FROM coupons
      WHERE company_id = $1 AND customer_id = ANY($2::uuid[]) AND source = 'birthday'
        AND expires_at > NOW() AND created_at > NOW() - INTERVAL '20 days'
      ORDER BY customer_id, created_at DESC`,
    [companyId, ids]
  )).rows, []);
  return new Map(rows.map((r) => [r.customer_id, r]));
}

function descreverPresente(p) { return mkt.describeDiscount(p.tipo === 'percent' ? 'percent' : 'fixed', p.valor); }

/** Os itens do banco -> o formato da resposta (estado, texto, selo, detalhe). */
async function enriquecer(companyId, linhas, { hoje, config, loja }) {
  // A parcela que sumiu do banco nao tem mais o que mostrar.
  const itens = linhas.filter((i) => i.tipo !== 'parcela' || i.due_iso);
  const [respostas, compras, ultimas, vigentes] = await Promise.all([
    respostasDosItens(companyId, itens),
    comprasDepois(companyId, itens),
    ultimasCompras(companyId, itens),
    cuponsVigentes(companyId, itens, config.presente),
  ]);

  return itens.map((i) => {
    const nome = i.cliente_nome || i.conversa_nome || null;
    const base = { Nome: R.primeiroNome(nome), 'Nome da loja': loja.nome };
    let detalhe = ''; let selo = ''; let texto = ''; let textoPronto = true;
    let resolvida = null; let resolvidaEm = null;

    if (i.tipo === 'parcela') {
      const saldo = Number(i.saldo);
      const paga = !(saldo > 0.005) || !['pending', 'overdue'].includes(i.parcela_status) || i.em_divida === false;
      if (paga) { resolvida = 'paga'; resolvidaEm = i.parcela_resolvida_em; }
      const hojeVence = i.due_iso === hoje;
      const comPix = hojeVence && loja.pix;
      const chave = comPix ? 'parcela_hoje_pix' : (hojeVence ? 'parcela_hoje' : 'parcela_atraso');
      texto = R.preencher(textoDe(config, chave), {
        ...base, Parcela: `${i.installment_number} de ${i.total_installments}`,
        Vencimento: R.vencimentoDoTexto(i.due_iso, hoje), Valor: R.reais(saldo),
      });
      if (comPix) texto += `\n\nPix copia e cola:\n${loja.pix.codigo(saldo)}`;
      selo = R.seloDaParcela(i.due_iso, hoje);
      detalhe = `Parcela ${i.installment_number} de ${i.total_installments} · ${R.reais(saldo)}`;
    } else if (i.tipo === 'aniversario') {
      const cupom = i.coupon_id
        ? { code: i.cupom_codigo, expires_at: i.cupom_expira, discount_type: i.cupom_tipo, discount_value: i.cupom_valor }
        : (vigentes.get(i.customer_id) || null);
      // O presente e o do CUPOM que a cliente vai usar (a configuracao pode ter mudado depois dele).
      const presente = cupom && cupom.discount_type
        ? { tipo: cupom.discount_type, valor: Number(cupom.discount_value), validade_dias: R.VALIDADE_PRESENTE_DIAS }
        : config.presente;
      let valores = base;
      if (presente) {
        valores = {
          ...base, Presente: descreverPresente(presente),
          Validade: R.dataCurta(cupom && cupom.expires_at ? R.dataBRT(cupom.expires_at) : R.somarDias(hoje, presente.validade_dias)),
          Código: cupom ? cupom.code : '',
        };
        textoPronto = !!cupom;
      }
      texto = R.preencher(textoDe(config, presente ? 'aniversario_com' : 'aniversario_sem'), valores);
      selo = R.seloDoAniversario(R.diasDesdeAniversario(i.nascimento, hoje));
      const desde = R.mesAno(i.cliente_desde);
      const cupomCodigo = i.coupon_id ? i.cupom_codigo : null;
      detalhe = `${desde ? `Cliente desde ${desde}` : 'Aniversário'}${cupomCodigo ? ` · cupom ${cupomCodigo}` : ''}`;
      const quando = compras.get(i.id);
      if (quando) { resolvida = 'comprou'; resolvidaEm = quando; }
    } else if (i.tipo === 'faz_tempo') {
      const u = ultimas.get(i.customer_id) || {};
      const ultimaIso = R.dataBRT(u.em) || R.dataBRT(i.last_purchase_at);
      const dias = ultimaIso ? Math.max(0, R.diasEntre(ultimaIso, hoje)) : 0;
      const peca = executorNomeDaPeca(u.nome);
      let modelo = textoDe(config, 'faz_tempo');
      if (!peca) modelo = R.semPecaDaUltimaCompra(modelo);
      texto = R.preencher(modelo, { ...base, Tempo: R.tempoDesde(dias), 'Última compra': peca || '' });
      selo = `${dias} dias`;
      detalhe = peca
        ? `Última compra: ${peca}${u.valor != null ? ` · ${R.reais(u.valor)}` : ''}`
        : `Última compra em ${ultimaIso ? R.dataCurta(ultimaIso) : 'data desconhecida'}`;
      const quando = compras.get(i.id);
      if (quando) { resolvida = 'comprou'; resolvidaEm = quando; }
    } else {
      texto = i.texto || '';
      selo = 'da conversa';
      detalhe = 'Conversa com texto pronto';
    }

    const resp = respostas.get(i.id) || null;
    const respondeu = !resolvida && !!resp;
    const estado = R.estadoDoItem(i, { resolvida, respondeuDepois: respondeu });
    if (respondeu) resolvidaEm = resp.em;
    const telefone = waOutbox.normalizePhone(i.phone) || i.phone;
    return {
      id: i.id, tipo: i.tipo, estado, nome: nome || telefone, iniciais: iniciaisDe(nome),
      customer_id: i.customer_id || null, telefone, detalhe, selo, texto, texto_pronto: textoPronto,
      tocada_em: i.tocada_em || null, enviada_em: i.enviada_em || null, enviada_por: i.enviada_por || null,
      resposta: respondeu && i.enviada_em ? { texto: R.cortarResposta(resp.content), em: resp.em } : null,
      resolvida_em: resolvidaEm || null,
    };
  });
}

const iniciaisDe = (nome) => require('./waAutomaticas/publico').iniciais(nome);
const executorNomeDaPeca = (n) => (n ? require('./waAutomaticas/publico').nomeDaPeca(n) : null);

// Quem entrou em opt-out DEPOIS da montagem sai da lista (wa_contacts; e marketing_opt_out fora das parcelas).
async function semOptOut(companyId, linhas) {
  const bloqueadas = await chavesBloqueadas(companyId, [...new Set(linhas.map((i) => R.chaveFone(i.phone)).filter(Boolean))]);
  return linhas.filter((i) => !bloqueadas.has(R.chaveFone(i.phone))
    && !((i.tipo === 'aniversario' || i.tipo === 'faz_tempo') && i.marketing_opt_out === true));
}

async function carregarItens(companyId, { hoje, ids = null, config, loja, filtrar = true }) {
  const { rows } = await db.query(SQL_ITENS(!!ids), [companyId, ids || hoje]);
  return enriquecer(companyId, filtrar ? await semOptOut(companyId, rows) : rows, { hoje, config, loja });
}

// ── GET /whatsapp/fila ──────────────────────────────────────
async function ler(companyId) {
  const agoraDt = agora();
  const hoje = R.hojeBRT(agoraDt);
  const dia = await montarSeFaltar(companyId, hoje, agoraDt);
  const [config, loja] = await Promise.all([lerConfig(companyId), dadosDaLoja(companyId)]);
  const itens = await carregarItens(companyId, { hoje, config, loja });
  const montada = !!dia;
  const conta = (f) => itens.filter(f).length;
  const exc = (dia && dia.excedente) || {};
  return {
    dia: hoje,
    montada,
    proxima_em: R.proximaEm(agoraDt),
    conectado: loja.conectado,
    itens,
    totais: {
      tudo: itens.length,
      parcela: conta((i) => i.tipo === 'parcela'),
      aniversario: conta((i) => i.tipo === 'aniversario'),
      faz_tempo: conta((i) => i.tipo === 'faz_tempo'),
      avulso: conta((i) => i.tipo === 'avulso'),
      prontas: conta((i) => i.estado === 'pronta' || i.estado === 'tocada'),
      feitas: conta((i) => R.ESTADOS_FEITOS.includes(i.estado)),
    },
    excedente: { parcela: exc.parcela || 0, aniversario: exc.aniversario || 0, faz_tempo: exc.faz_tempo || 0 },
    config: { aniversario_quando: config.aniversario_quando, presente: config.presente, tem_pix: !!loja.pix },
  };
}

// ── toques ──────────────────────────────────────────────────
function idValido(id) { return UUID_RE.test(String(id || '')); }

async function umItem(companyId, itemId, hoje, contexto) {
  const [item] = await carregarItens(companyId, { hoje, ids: [itemId], filtrar: false, ...contexto });
  return item || null;
}

/** Trava a linha do item (clique duplo espera o primeiro) e devolve a linha crua. */
async function travarItem(client, companyId, itemId) {
  const { rows } = await client.query(
    `-- wafila:trava-item
     SELECT id, dia::text AS dia, tipo, customer_id, phone, coupon_id, enviada_em
       FROM wa_fila_itens WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [itemId, companyId]
  );
  return rows[0] || null;
}

async function comTransacao(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '15s'");
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    if (e && e.code === '55P03') throw new ErroFila(409, 'EM_ANDAMENTO', 'Já estou preparando esta mensagem. Tente de novo em instantes.');
    throw e;
  } finally {
    client.release();
  }
}

const naoEncontrado = () => new ErroFila(404, 'ITEM_NAO_ENCONTRADO', 'Item da fila não encontrado.');

async function criarOuReusarCupom(companyId, item, nome, presente, hoje) {
  const vigente = await executor.cupomVigenteDoAniversario(companyId, item.customer_id);
  if (vigente) return vigente;
  const cupom = await mkt.createCoupon(companyId, { id: item.customer_id, name: nome }, mkt.KIND_ANIVERSARIO, {
    discount_type: presente.tipo, discount_value: presente.valor, validity_days: presente.validade_dias,
  });
  if (!cupom) throw new ErroFila(409, 'CUPOM_INDISPONIVEL', 'Não consegui preparar o presente agora. Tente de novo.');
  // O texto promete "ate dd/mm": o cupom vale ate o fim desse dia em Sao Paulo (createCoupon usa o fuso do servidor).
  const ate = R.somarDias(hoje, presente.validade_dias);
  const { rows } = await db.query(
    `-- wafila:cupom-validade
     UPDATE coupons SET expires_at = $3::timestamptz WHERE id = $1 AND company_id = $2 RETURNING *`,
    [cupom.id, companyId, `${ate}T23:59:59-03:00`]
  );
  return rows[0] || cupom;
}

async function abrir(companyId, itemId) {
  if (!idValido(itemId)) throw naoEncontrado();
  const agoraDt = agora();
  const hoje = R.hojeBRT(agoraDt);
  const [config, loja] = await Promise.all([lerConfig(companyId), dadosDaLoja(companyId)]);
  const contexto = { config, loja };

  // Estado e bloqueio ANTES da transacao; dentro, so trava a linha, reconfere e grava.
  const { rows: pre } = await db.query(
    `-- wafila:abrir-pre
     SELECT dia::text AS dia, tipo, customer_id, phone FROM wa_fila_itens WHERE id = $1 AND company_id = $2`,
    [itemId, companyId]
  );
  if (!pre[0]) throw naoEncontrado();
  if (pre[0].dia !== hoje) throw new ErroFila(409, 'ITEM_DE_OUTRO_DIA', 'Esta fila é de outro dia. Atualize a tela.');
  const chave = R.chaveFone(pre[0].phone);
  if ((await chavesBloqueadas(companyId, chave ? [chave] : [])).size) {
    throw new ErroFila(409, 'CLIENTE_NAO_RECEBE', 'Esta cliente pediu para não receber mensagens da loja.');
  }
  const atual = await umItem(companyId, itemId, hoje, contexto);
  if (!atual) throw naoEncontrado();
  if (atual.estado === 'paga') throw new ErroFila(409, 'ITEM_RESOLVIDO', 'Esta parcela já foi paga. Não precisa chamar.');
  if (atual.estado === 'comprou') throw new ErroFila(409, 'ITEM_RESOLVIDO', 'Esta cliente já comprou depois que a fila foi montada. Não precisa chamar.');

  await comTransacao(async (client) => {
    const cru = await travarItem(client, companyId, itemId);
    if (!cru) throw naoEncontrado();
    if (cru.dia !== hoje) throw new ErroFila(409, 'ITEM_DE_OUTRO_DIA', 'Esta fila é de outro dia. Atualize a tela.');
    let couponId = cru.coupon_id; // relido depois da trava: o clique duplo ve o cupom do primeiro
    if (cru.tipo === 'aniversario' && config.presente && !couponId) {
      const cupom = await criarOuReusarCupom(companyId, cru, atual.nome, config.presente, hoje);
      couponId = cupom.id;
    }
    await client.query(
      `-- wafila:abrir
       UPDATE wa_fila_itens SET tocada_em = CASE WHEN enviada_em IS NULL THEN NOW() ELSE tocada_em END,
              coupon_id = COALESCE($3::uuid, coupon_id)
        WHERE id = $1 AND company_id = $2`,
      [itemId, companyId, couponId || null]
    );
  });
  const item = await umItem(companyId, itemId, hoje, contexto);
  return { item, texto: item.texto, telefone: item.telefone };
}

async function marcarEnviada(companyId, itemId) {
  if (!idValido(itemId)) throw naoEncontrado();
  const hoje = R.hojeBRT(agora());
  await comTransacao(async (client) => {
    const cru = await travarItem(client, companyId, itemId);
    if (!cru) throw naoEncontrado();
    if (cru.dia !== hoje) throw new ErroFila(409, 'ITEM_DE_OUTRO_DIA', 'Esta fila é de outro dia. Atualize a tela.');
    await client.query(
      `-- wafila:enviada
       UPDATE wa_fila_itens SET enviada_em = COALESCE(enviada_em, NOW()), enviada_por = COALESCE(enviada_por, 'manual'),
              tocada_em = COALESCE(tocada_em, NOW())
        WHERE id = $1 AND company_id = $2`,
      [itemId, companyId]
    );
  });
  const [config, loja] = await Promise.all([lerConfig(companyId), dadosDaLoja(companyId)]);
  return { item: await umItem(companyId, itemId, hoje, { config, loja }) };
}

/** "Por na fila do dia": item avulso de uma conversa, hoje, fora do teto. A mesma conversa no dia atualiza o texto. */
async function porNaFila(companyId, { conversation_id: conversaId, texto } = {}) {
  if (!idValido(conversaId)) throw new ErroFila(422, 'CONVERSA_INVALIDA', 'Conversa inválida.', { campo: 'conversation_id' });
  const v = R.validarTexto(texto, null, R.MAX_TEXTO_AVULSO);
  if (!v.ok) throw new ErroFila(422, 'TEXTO_INVALIDO', v.mensagem, { campo: 'texto' });
  const { rows: conv } = await db.query(
    `-- wafila:conversa
     SELECT id, channel, external_id, customer_id FROM hub_conversations WHERE id = $1 AND company_id = $2`,
    [conversaId, companyId]
  );
  if (!conv[0]) throw new ErroFila(404, 'CONVERSA_NAO_ENCONTRADA', 'Conversa não encontrada.');
  if (conv[0].channel !== 'whatsapp') throw new ErroFila(400, 'CANAL_NAO_SUPORTADO', 'A fila é só para conversas do WhatsApp.');
  const fone = waOutbox.normalizePhone(conv[0].external_id);
  const chave = R.chaveFone(fone);
  if (!fone || !chave) throw new ErroFila(400, 'TELEFONE_INVALIDO', 'O telefone desta conversa não é válido.');
  if ((await chavesBloqueadas(companyId, [chave])).size) {
    throw new ErroFila(409, 'CLIENTE_NAO_RECEBE', 'Esta cliente pediu para não receber mensagens da loja.');
  }
  const hoje = R.hojeBRT(agora());
  const { rows } = await db.query(
    `-- wafila:avulso
     INSERT INTO wa_fila_itens (company_id, dia, tipo, customer_id, ref_id, phone, ordem, texto)
     VALUES ($1, $2::date, 'avulso', (SELECT id FROM customers WHERE id = $3 AND company_id = $1), $4, $5,
             (SELECT COALESCE(MAX(ordem) FILTER (WHERE tipo = 'avulso'), 999) + 1 FROM wa_fila_itens WHERE company_id = $1 AND dia = $2::date),
             $6)
     ON CONFLICT (company_id, dia, tipo, ref_id) WHERE ref_id IS NOT NULL DO UPDATE SET texto = EXCLUDED.texto
     RETURNING id`,
    [companyId, hoje, conv[0].customer_id || null, conversaId, fone, v.texto]
  );
  const [config, loja] = await Promise.all([lerConfig(companyId), dadosDaLoja(companyId)]);
  return { item: await umItem(companyId, rows[0].id, hoje, { config, loja }) };
}

// ── textos da loja ──────────────────────────────────────────
async function lerTextos(companyId) {
  const [config, loja] = await Promise.all([lerConfig(companyId), dadosDaLoja(companyId)]);
  return {
    textos: R.TEXTOS.map((t) => ({
      chave: t.chave, titulo: t.titulo, texto: textoDe(config, t.chave), padrao: t.padrao, campos: t.campos,
      personalizado: textoDe(config, t.chave) !== t.padrao,
    })),
    aniversario_quando: config.aniversario_quando,
    presente: config.presente,
    tem_pix: !!loja.pix,
  };
}

function presenteDoCorpo(p) {
  if (p === null) return null;
  const erro = (m) => new ErroFila(422, 'PRESENTE_INVALIDO', m, { campo: 'presente' });
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw erro('Escolha o presente: porcentagem ou valor em reais.');
  if (!['percent', 'fixed'].includes(p.tipo)) throw erro('O presente é uma porcentagem ou um valor em reais.');
  const valor = Math.round(Number(p.valor) * 100) / 100;
  if (!Number.isFinite(valor) || valor <= 0) throw erro('Informe o valor do presente.');
  if (p.tipo === 'percent' && valor > 100) throw erro('O desconto não pode passar de 100%.');
  if (p.tipo === 'fixed' && valor > 10000) throw erro('O valor do presente passou do limite.');
  let dias = R.VALIDADE_PRESENTE_DIAS;
  if (p.validade_dias !== undefined && p.validade_dias !== null) {
    if (!Number.isInteger(p.validade_dias) || p.validade_dias < 1 || p.validade_dias > 60) throw erro('A validade do presente vai de 1 a 60 dias.');
    dias = p.validade_dias;
  }
  return { tipo: p.tipo, valor, validade_dias: dias };
}

async function salvarTextos(companyId, corpo) {
  const b = corpo && typeof corpo === 'object' && !Array.isArray(corpo) ? corpo : {};
  const atual = await lerConfig(companyId);
  const textos = { ...atual.textos };
  if (b.textos !== undefined) {
    if (!b.textos || typeof b.textos !== 'object' || Array.isArray(b.textos)) {
      throw new ErroFila(422, 'TEXTO_INVALIDO', 'Envie os textos como { chave: texto }.', { campo: 'textos' });
    }
    for (const [chave, valor] of Object.entries(b.textos)) {
      const def = R.TEXTO_POR_CHAVE.get(chave);
      if (!def) throw new ErroFila(422, 'TEXTO_DESCONHECIDO', 'Esse texto não existe.', { campo: chave });
      if (valor === null) { delete textos[chave]; continue; }
      const v = R.validarTexto(valor, def.campos);
      if (!v.ok) throw new ErroFila(422, 'TEXTO_INVALIDO', v.mensagem, { campo: chave });
      if (v.texto === def.padrao) delete textos[chave]; else textos[chave] = v.texto;
    }
  }
  let quando = atual.aniversario_quando;
  if (b.aniversario_quando !== undefined) {
    if (!['dia', 'semana'].includes(b.aniversario_quando)) {
      throw new ErroFila(422, 'ANIVERSARIO_QUANDO_INVALIDO', 'Escolha "no dia" ou "na semana".', { campo: 'aniversario_quando' });
    }
    quando = b.aniversario_quando;
  }
  let presente = atual.presente;
  if (b.presente !== undefined) presente = presenteDoCorpo(b.presente);
  await db.query(
    `-- wafila:salva-config
     INSERT INTO wa_fila_config (company_id, aniversario_quando, presente, textos, updated_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, NOW())
     ON CONFLICT (company_id) DO UPDATE SET aniversario_quando = EXCLUDED.aniversario_quando,
       presente = EXCLUDED.presente, textos = EXCLUDED.textos, updated_at = NOW()`,
    [companyId, quando, presente ? JSON.stringify(presente) : null, JSON.stringify(textos)]
  );
  return lerTextos(companyId);
}

// ── eco do celular ──────────────────────────────────────────
// Toque ate 2h antes do eco, com 60 s de tolerancia depois dele (a Meta manda o timestamp em segundos).
const ECO_JANELA_SQL = `tocada_em <= $3::timestamptz + INTERVAL '${R.TOLERANCIA_ECO_S} seconds' AND tocada_em >= $3::timestamptz - INTERVAL '2 hours'`;

function dataDoEco(ts) {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
}

/**
 * A lojista mandou uma mensagem pelo celular (ou pelo aparelho conectado): marca "enviada" o item de hoje
 * que ela tocou ate 2h antes, para o mesmo telefone. Nunca lanca; nao depende de WA_HUB_LOJAS_LIGADO.
 * Envio da propria Aura (wamid em wa_outbox ou na conversa) nao e a lojista e nao marca.
 * Chamar ANTES de gravar o eco na conversa (a gravacao poe o wamid em hub_messages).
 */
async function marcarPorEco(companyId, telefone, quando, wamid = null) {
  try {
    const chave = R.chaveFone(telefone);
    if (!companyId || !chave) return false;
    const agoraDt = agora();
    let q = quando instanceof Date ? quando : (quando ? new Date(quando) : agoraDt);
    if (Number.isNaN(q.getTime())) q = new Date(agoraDt);
    const hoje = R.hojeBRT(agoraDt);
    // Sem item tocado candidato nao ha o que marcar: sai sem mais consultas.
    const cand = await db.query(
      `-- wafila:eco-candidato
       SELECT 1 FROM wa_fila_itens
        WHERE company_id = $1 AND dia = $2::date AND enviada_em IS NULL AND tocada_em IS NOT NULL
          AND ${ECO_JANELA_SQL} AND ${R.sqlChaveFone('phone')} = $4 LIMIT 1`,
      [companyId, hoje, q.toISOString(), chave]
    );
    if (!cand.rows.length) return false;
    if (wamid && await envioProprio(companyId, wamid)) return false;
    const { rows } = await db.query(
      `-- wafila:eco
       UPDATE wa_fila_itens SET enviada_em = LEAST($3::timestamptz, NOW()), enviada_por = 'eco'
        WHERE id = (SELECT id FROM wa_fila_itens
                     WHERE company_id = $1 AND dia = $2::date AND enviada_em IS NULL AND tocada_em IS NOT NULL
                       AND ${ECO_JANELA_SQL} AND ${R.sqlChaveFone('phone')} = $4
                     ORDER BY tocada_em DESC LIMIT 1 FOR UPDATE)
        RETURNING id`,
      [companyId, hoje, q.toISOString(), chave]
    );
    return rows.length > 0;
  } catch (e) {
    if (!schemaMissing(e)) console.error('[WA-FILA] eco error:', e && e.message);
    return false;
  }
}

async function envioProprio(companyId, wamid) {
  const fila = await tolerante(async () => (await db.query(
    `-- wafila:eco-proprio-outbox
     SELECT 1 FROM wa_outbox WHERE company_id = $1 AND wa_message_id = $2 LIMIT 1`, [companyId, wamid])).rows.length > 0, false);
  if (fila) return true;
  const hub = await tolerante(async () => (await db.query(
    `-- wafila:eco-proprio-hub
     SELECT 1 FROM hub_messages WHERE company_id = $1 AND channel = 'whatsapp' AND external_message_id = $2
        AND COALESCE(metadata->>'source', '') <> 'smb_app' LIMIT 1`, [companyId, wamid])).rows.length > 0, false);
  if (hub) return true;
  return tolerante(async () => (await db.query(
    `-- wafila:eco-proprio-wa
     SELECT 1 FROM wa_messages WHERE company_id = $1 AND wa_message_id = $2
        AND COALESCE(metadata->>'source', '') <> 'smb_app' LIMIT 1`, [companyId, wamid])).rows.length > 0, false);
}

module.exports = {
  ErroFila, UUID_RE, definirRelogio, exigirFila, ler, abrir, marcarEnviada, porNaFila, lerTextos, salvarTextos,
  marcarPorEco, dataDoEco, montarSeFaltar, candidatosDoDia, lerConfig,
};
