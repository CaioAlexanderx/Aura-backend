// ============================================================
// AURA. — Noites (migration 514, Adegas e Bares fase 3, 16/12/2026)
//
// O que as rotas de noites (routes/noites.js) e a agenda publica da loja
// on-line (routes/noitesPublic.js) dividem: validacao dos campos, a forma da
// noite na resposta, o texto da agenda para o WhatsApp e o resultado da noite.
//
// RESULTADO DA NOITE (contrato da fase 3):
// - Janela: de `data` as 12:00 ate `data + 1` as 06:00, horario de Brasilia.
// - Vendas da noite: da loja, nao canceladas e sem troca (mesma regra de
//   calcularMetricas no fechamento do caixa), feitas na janela OU de uma
//   comanda com noite_id desta noite (essa conta mesmo fora da janela). Venda
//   na janela de uma comanda ligada a OUTRA noite fica com a noite dela.
// - 10% da equipe: linhas sem produto "Taxa de servico (..." dessas vendas.
// - Couvert cobrado: linhas sem produto "Couvert artistico..." (com ou sem
//   acento, como services/comandaSaleHooks.js#ehLinhaDeCouvert) dessas
//   vendas. Com a fase 1 o couvert da comanda sai uma vez so, na venda que
//   grava pdv_comandas.couvert_sale_id; cancelar essa venda limpa o campo.
// - Pessoas com couvert: couvert_pessoas das comandas da noite cujo couvert
//   foi pago numa venda da noite (couvert_sale_id), as mesmas pessoas da
//   linha "Couvert artistico (N x R$ ...)".
// - Consumo: total das vendas menos as linhas de 10% e de couvert.
// - Comandas da noite: as que viraram essas vendas. Delas saem as pessoas, as
//   pessoas com couvert e o couvert retirado (colunas da fase 1, migration
//   512). Sem a 512 no banco, esses tres numeros saem 0 e o consumo por
//   pessoa nao sai (null). As colunas sao sondadas, com o "nao existe" em
//   cache por 60 s (mesmo padrao de routes/comandas.js).
// - Saldo do couvert = couvert cobrado - cache.
//
// COUVERT AUTOMATICO (passo 2, 17/12/2026): a comanda CRIADA dentro da janela
// de uma noite nao cancelada com couvert > 0 nasce com noite_id e o couvert
// da noite (routes/comandas.js, via noiteDoCouvert). Duas noites cobrindo o
// mesmo momento: vale a de data mais recente.
// ============================================================
'use strict';

const { getVisibleModules } = require('./modules');

// So para a mensagem do 403: quem decide e o modulo "noites" (modules.js).
const PLANOS_COM_NOITES = ['negocio', 'expansao'];
const MAX_ATRACAO = 80;
const MAX_OBSERVACAO = 200;
const MAX_VALOR = 99999999.99; // numeric(10,2)
const DIAS_PADRAO = 60;

const DIAS_DA_SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// O modulo "noites" visivel para a empresa: plano Negocio ou superior, ou o
// override do ClientsAdmin (companies.module_overrides), lidos do banco.
function planoTemNoites(plan, overrides) {
  return getVisibleModules(plan || 'essencial', overrides || {}).includes('noites');
}

// ─── Validacao ──────────────────────────────────────────────

// "2026-12-18" (data de calendario que existe) → a mesma string; senao null.
function dataValida(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return s;
}

// "21:00", "9:30", "21:00:00" → "HH:MM"; senao null.
function horaValida(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(raw.trim());
  if (!m) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

// Texto curto: sem caractere de controle, espacos colapsados, cortado no
// limite. Vazio → null.
function textoLimpo(raw, max) {
  if (raw == null) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return Array.from(s).slice(0, max).join('').trim();
}

// 15, "15", "15,50" → numero com 2 casas. Vazio → 0. Invalido → NaN.
function valorEmReais(raw) {
  if (raw == null || raw === '') return 0;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > MAX_VALOR) return NaN;
  return round2(n);
}

function booleano(raw) {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return null;
}

/**
 * Valida o corpo do POST (parcial = false) ou do PATCH (parcial = true).
 * Devolve { error } ou { campos } so com o que veio (no POST, completo).
 */
function validarNoite(body, parcial) {
  const b = body || {};
  const campos = {};
  const veio = (k) => Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined;

  if (!parcial || veio('data')) {
    const data = dataValida(b.data);
    if (!data) return { error: 'Informe a data da noite (AAAA-MM-DD).' };
    campos.data = data;
  }
  if (!parcial || veio('hora')) {
    const hora = horaValida(b.hora);
    if (!hora) return { error: 'Informe a hora da noite (HH:MM).' };
    campos.hora = hora;
  }
  if (!parcial || veio('atracao')) {
    const atracao = textoLimpo(b.atracao, MAX_ATRACAO);
    if (!atracao) return { error: 'Informe a atração da noite.' };
    campos.atracao = atracao;
  }
  if (!parcial || veio('couvert')) {
    const couvert = valorEmReais(b.couvert);
    if (Number.isNaN(couvert)) return { error: 'Couvert inválido.' };
    campos.couvert = couvert;
  }
  if (!parcial || veio('cache')) {
    const cache = valorEmReais(b.cache);
    if (Number.isNaN(cache)) return { error: 'Cachê inválido.' };
    campos.cache = cache;
  }
  if (!parcial || veio('observacao')) {
    campos.observacao = textoLimpo(b.observacao, MAX_OBSERVACAO);
  }
  if (veio('publicar_na_loja')) {
    const p = booleano(b.publicar_na_loja);
    if (p === null) return { error: 'publicar_na_loja precisa ser verdadeiro ou falso.' };
    campos.publicar_na_loja = p;
  } else if (!parcial) {
    campos.publicar_na_loja = true;
  }
  if (parcial && Object.keys(campos).length === 0) {
    return { error: 'Nada para alterar na noite.' };
  }
  return { campos };
}

// ─── Saida ──────────────────────────────────────────────────

// Colunas da noite como a resposta espera (data e hora em texto: o tipo date
// do pg viraria Date em UTC e trocaria o dia).
const COLUNAS_DA_NOITE = `id, to_char(data, 'YYYY-MM-DD') AS data, to_char(hora, 'HH24:MI') AS hora,
  atracao, couvert, cache, observacao, publicar_na_loja, cancelada_em, created_at, updated_at`;

function noiteOut(r) {
  return {
    id: r.id,
    data: r.data,
    hora: r.hora,
    atracao: r.atracao,
    couvert: round2(r.couvert),
    cache: round2(r.cache),
    observacao: r.observacao || null,
    publicar_na_loja: r.publicar_na_loja !== false,
    cancelada_em: r.cancelada_em || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

// Para a loja on-line: nunca o cache, nem observacao interna.
function noitePublicaOut(r) {
  return { data: r.data, hora: r.hora, atracao: r.atracao, couvert: round2(r.couvert) };
}

// ─── Agenda em texto (WhatsApp) ─────────────────────────────

function diaDaSemana(data) {
  const [y, m, d] = String(data).split('-').map(Number);
  return DIAS_DA_SEMANA[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

// 15 → "15"; 15.5 → "15,50"; 1500 → "1.500".
function reais(v) {
  const n = round2(v);
  const inteiro = Number.isInteger(n);
  return n.toLocaleString('pt-BR', {
    minimumFractionDigits: inteiro ? 0 : 2,
    maximumFractionDigits: inteiro ? 0 : 2,
  });
}

// "21:00" → "21h"; "21:30" → "21h30".
function horaCurta(hora) {
  const [h, m] = String(hora).split(':');
  return m === '00' ? `${Number(h)}h` : `${Number(h)}h${m}`;
}

// "Sex 18/12 · 21h · Trio Marambaia · couvert R$ 15". Sem couvert, a linha
// termina na atracao.
function linhaDaAgenda(n) {
  const [, m, d] = String(n.data).split('-');
  const partes = [`${diaDaSemana(n.data)} ${d}/${m}`, horaCurta(n.hora), n.atracao];
  if (round2(n.couvert) > 0) partes.push(`couvert R$ ${reais(n.couvert)}`);
  return partes.join(' · ');
}

function textoDaAgenda(noites) {
  return (noites || []).map(linhaDaAgenda).join('\n');
}

// ─── Proximas noites ────────────────────────────────────────

/**
 * Noites nao canceladas de `de` ate `ate` (inclusive). Sem `de`: hoje em
 * Brasilia. Sem `ate`: `de` + 60 dias. `soPublicas` = so publicar_na_loja.
 * `limite`: no maximo tantas (padrao 1000).
 */
async function listarNoites(q, companyId, { de = null, ate = null, soPublicas = false, limite = 1000 } = {}) {
  const max = Math.max(1, Math.min(1000, parseInt(limite, 10) || 1000));
  const { rows } = await q.query(
    `WITH p AS (
       SELECT COALESCE($2::date, (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) AS de
     )
     SELECT ${COLUNAS_DA_NOITE}
       FROM pdv_noites, p
      WHERE company_id = $1
        AND cancelada_em IS NULL
        AND data >= p.de
        AND data <= COALESCE($3::date, p.de + ${DIAS_PADRAO})
        ${soPublicas ? 'AND publicar_na_loja = true' : ''}
      ORDER BY data ASC, hora ASC, created_at ASC
      LIMIT ${max}`,
    [companyId, de, ate]
  );
  return rows;
}

// ─── Agenda na pagina da loja on-line ───────────────────────

const NOITES_NA_VITRINE = 6;

/**
 * As proximas noites (no maximo 6) que a pagina da loja on-line mostra, ja
 * na forma publica (sem cache). Loja sem plano Negocio ou superior: nenhuma,
 * sem consultar o banco. Sem a 514 (ou qualquer falha): nenhuma, e a pagina
 * sai como antes.
 */
async function noitesDaVitrine(q, companyId, plan, overrides) {
  if (!companyId || !planoTemNoites(plan, overrides)) return [];
  try {
    const rows = await listarNoites(q, companyId, { soPublicas: true, limite: NOITES_NA_VITRINE });
    return rows.map(noitePublicaOut);
  } catch (e) {
    if (!(e && (e.code === '42P01' || e.code === '42703'))) {
      console.error('[storefront] agenda das noites indisponivel:', e && e.message);
    }
    return [];
  }
}

// ─── Noite de agora (Salao e couvert automatico) ────────────

// Testes: um "agora" fixo no lugar do NOW() do banco. null = NOW().
let _agora = null;
function _fixarAgora(iso) { _agora = iso || null; }

/**
 * A noite nao cancelada cuja janela (data 12:00 -> data+1 06:00, Brasilia)
 * cobre agora. Duas cobrindo: a de data mais recente (depois a hora mais
 * tarde). `comCouvert` = so noite com couvert > 0. Linha crua ou null.
 */
async function noiteAgora(q, companyId, { comCouvert = false } = {}) {
  const { rows } = await q.query(
    `WITH agora AS (SELECT COALESCE($2::timestamptz, NOW()) AS t)
     SELECT ${COLUNAS_DA_NOITE}
       FROM pdv_noites n, agora a
      WHERE n.company_id = $1
        AND n.cancelada_em IS NULL
        ${comCouvert ? 'AND n.couvert > 0' : ''}
        AND n.data BETWEEN (a.t AT TIME ZONE 'America/Sao_Paulo')::date - 1
                       AND (a.t AT TIME ZONE 'America/Sao_Paulo')::date
        AND a.t >= (n.data + TIME '12:00') AT TIME ZONE 'America/Sao_Paulo'
        AND a.t <  ((n.data + 1) + TIME '06:00') AT TIME ZONE 'America/Sao_Paulo'
      ORDER BY n.data DESC, n.hora DESC, n.created_at DESC
      LIMIT 1`,
    [companyId, _agora]
  );
  return rows[0] || null;
}

/** A noite do couvert automatico: { id, couvert } ou null. */
async function noiteDoCouvert(q, companyId) {
  const n = await noiteAgora(q, companyId, { comCouvert: true });
  return n ? { id: n.id, couvert: round2(n.couvert) } : null;
}

/** O selo "Ao vivo" do Salao: { id, atracao, hora, couvert } ou null. */
function noiteAgoraOut(n) {
  return n ? { id: n.id, atracao: n.atracao, hora: n.hora, couvert: round2(n.couvert) } : null;
}

/**
 * `noite_agora` do GET /mesas (selo "Ao vivo" do Salao): a noite nao
 * cancelada que cobre agora, com ou sem couvert, so para a loja com o modulo
 * "noites". Sem a 514, sem o modulo ou com qualquer falha: null (o Salao
 * nunca cai por causa da agenda).
 */
async function noiteAgoraDoSalao(q, companyId) {
  try {
    if (!(await temNoites(q))) return null;
    const { rows } = await q.query(
      `SELECT c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides
         FROM companies c WHERE c.id = $1`,
      [companyId]
    );
    if (!rows.length || !planoTemNoites(rows[0].plan, rows[0].module_overrides)) return null;
    return noiteAgoraOut(await noiteAgora(q, companyId));
  } catch (e) {
    console.error('[noites] noite de agora no Salao:', e && e.message);
    return null;
  }
}

// ─── Sonda da 514 (pdv_comandas.noite_id) ───────────────────

let _temNoites = null;
let _noitesCheckedAt = 0;

async function temNoites(q) {
  if (_temNoites === true) return true;
  const now = Date.now();
  if (_temNoites === false && (now - _noitesCheckedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass('public.pdv_comandas')
            AND attname = 'noite_id' AND NOT attisdropped
       ) AS ok`
    );
    _temNoites = !!(r && r.rows && r.rows[0] && r.rows[0].ok);
  } catch (e) {
    _temNoites = false;
  }
  _noitesCheckedAt = now;
  return _temNoites;
}

// ─── Sonda das colunas da fase 1 (migration 512) ────────────

let _temFase1 = null;
let _fase1CheckedAt = 0;

async function temColunasDaFase1(q) {
  if (_temFase1 === true) return true;
  const now = Date.now();
  if (_temFase1 === false && (now - _fase1CheckedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT COUNT(*)::int AS n FROM pg_attribute
        WHERE attrelid = to_regclass('public.pdv_comandas')
          AND attname IN ('pessoas', 'couvert_unit', 'couvert_pessoas', 'couvert_motivo', 'couvert_sale_id')
          AND NOT attisdropped`
    );
    _temFase1 = Number(r && r.rows && r.rows[0] && r.rows[0].n) === 5;
  } catch (e) {
    _temFase1 = false;
  }
  _fase1CheckedAt = now;
  return _temFase1;
}

function _resetCache() { _temFase1 = null; _fase1CheckedAt = 0; _temNoites = null; _noitesCheckedAt = 0; }
// Testes: fixa a resposta da sonda (false = como antes da 512 no banco).
function _fixarSonda(valor) { _temFase1 = !!valor; _fase1CheckedAt = Date.now(); }

// ─── Resultado da noite ─────────────────────────────────────

// As vendas da noite (ver o cabecalho). $1 = empresa, $2 = noite.
const VENDAS_DA_NOITE = `
  janela AS (
    SELECT n.id,
           (n.data + TIME '12:00') AT TIME ZONE 'America/Sao_Paulo' AS ini,
           ((n.data + 1) + TIME '06:00') AT TIME ZONE 'America/Sao_Paulo' AS fim
      FROM pdv_noites n
     WHERE n.id = $2 AND n.company_id = $1
  ),
  vendas AS (
    SELECT s.id, s.total_amount, s.comanda_id
      FROM sales s
      CROSS JOIN janela j
      LEFT JOIN pdv_comandas c ON c.id = s.comanda_id
     WHERE s.company_id = $1
       AND COALESCE(s.status, 'completed') <> 'cancelled'
       AND COALESCE(s.type, 'sale') <> 'troca'
       AND (c.noite_id = j.id
            OR (c.noite_id IS NULL AND s.created_at >= j.ini AND s.created_at < j.fim))
  )`;

/**
 * Resultado da noite `noite` (linha ja lida, com cache). Devolve o objeto do
 * contrato sem o campo `noite` (a rota poe).
 */
async function resultadoDaNoite(q, companyId, noite) {
  const { rows: [tot] } = await q.query(
    `WITH ${VENDAS_DA_NOITE}
     SELECT
       (SELECT COALESCE(SUM(total_amount), 0) FROM vendas) AS total,
       (SELECT COALESCE(SUM(si.total_price), 0)
          FROM sale_items si JOIN vendas v ON v.id = si.sale_id
         WHERE si.product_id IS NULL
           AND si.product_name_snapshot ILIKE 'Taxa de serviço (%') AS taxa,
       (SELECT COALESCE(SUM(si.total_price), 0)
          FROM sale_items si JOIN vendas v ON v.id = si.sale_id
         WHERE si.product_id IS NULL
           AND si.product_name_snapshot ILIKE 'Couvert art_stico%') AS couvert`,
    [companyId, noite.id]
  );

  let pessoas = 0;
  let pessoasCouvert = 0;
  let retirado = 0;
  if (await temColunasDaFase1(q)) {
    const { rows: [pc] } = await q.query(
      `WITH ${VENDAS_DA_NOITE},
       comandas AS (
         SELECT c.pessoas, c.couvert_unit, c.couvert_pessoas, c.couvert_motivo,
                (c.couvert_sale_id IN (SELECT id FROM vendas)) AS couvert_pago
           FROM pdv_comandas c
          WHERE c.company_id = $1
            AND c.id IN (SELECT comanda_id FROM vendas WHERE comanda_id IS NOT NULL)
       )
       SELECT
         COALESCE(SUM(COALESCE(pessoas, 0)), 0)::int AS pessoas,
         COALESCE(SUM(COALESCE(couvert_pessoas, 0)) FILTER (WHERE COALESCE(couvert_unit, 0) > 0 AND couvert_pago), 0)::int AS pessoas_couvert,
         COALESCE(SUM(
           CASE WHEN COALESCE(couvert_unit, 0) = 0 THEN COALESCE(pessoas, 0)
                ELSE GREATEST(COALESCE(pessoas, 0) - COALESCE(couvert_pessoas, 0), 0) END
         ) FILTER (WHERE NULLIF(btrim(couvert_motivo), '') IS NOT NULL), 0)::int AS retirado
         FROM comandas`,
      [companyId, noite.id]
    );
    pessoas = Number(pc.pessoas) || 0;
    pessoasCouvert = Number(pc.pessoas_couvert) || 0;
    retirado = Number(pc.retirado) || 0;
  }

  const taxa = round2(tot.taxa);
  const couvertCobrado = round2(tot.couvert);
  const consumo = round2(Number(tot.total) - taxa - couvertCobrado);
  const cache = round2(noite.cache);
  return {
    couvert_cobrado: couvertCobrado,
    pessoas_couvert: pessoasCouvert,
    couvert_retirado_pessoas: retirado,
    cache,
    saldo: round2(couvertCobrado - cache),
    consumo,
    pessoas,
    consumo_por_pessoa: pessoas > 0 ? round2(consumo / pessoas) : null,
    taxa_servico: taxa,
  };
}

module.exports = {
  PLANOS_COM_NOITES,
  planoTemNoites,
  dataValida,
  horaValida,
  valorEmReais,
  validarNoite,
  COLUNAS_DA_NOITE,
  noiteOut,
  noitePublicaOut,
  linhaDaAgenda,
  diaDaSemana,
  horaCurta,
  reais,
  NOITES_NA_VITRINE,
  noitesDaVitrine,
  textoDaAgenda,
  listarNoites,
  temColunasDaFase1,
  resultadoDaNoite,
  noiteAgora,
  noiteDoCouvert,
  noiteAgoraOut,
  noiteAgoraDoSalao,
  temNoites,
  _resetCache,
  _fixarSonda,
  _fixarAgora,
};
