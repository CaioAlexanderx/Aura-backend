// ============================================================
// AURA. — Saúde de cada aparelho do modo offline (ap-15, migration 508)
//
// Duas partes:
//   registrarContato  chamado pelas rotas de push e pull/snapshot depois de
//                     responder: guarda a hora, a fila que o aparelho contou
//                     (opcional), a versão do app e o resumo do lote. Nunca
//                     lança: a saúde é informação, não pode travar a sync.
//   saudeDosAparelhos lido pela lista da tela Aparelhos (só dono/admin):
//                     junta as colunas da 508 com as contagens de sync_ops.
//
// Sem a 508 no banco (armadilha 1): registrarContato não faz nada e a lista
// sai só com as contagens de sync_ops (500). Sem a 500, sem contagens. O
// cache do esquema é do módulo e tenta de novo a cada minuto.
// ============================================================
'use strict';

const db = require('../../config/database');

const FALTA_ESQUEMA = new Set(['42703', '42P01']);
const RECHECAR_MS = 60 * 1000;
// Pull ocioso chega a cada ~30 s: não regrava a linha toda vez se nada mudou.
const PULL_MIN_INTERVALO_S = 60;
const MAX_FILA = 1_000_000;
const STATUS_DO_LOTE = ['aplicada', 'repetida', 'pendente', 'rejeitada', 'adiar'];

let colunasAusentesAte = 0;
let opsAusentesAte = 0;

function colunasProntas() { return Date.now() >= colunasAusentesAte; }

/** "12" → 12; vazio, negativo, fracionário ou absurdo → null (campo opcional). */
function lerFila(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return Math.min(n, MAX_FILA);
}

/**
 * Hora da operação mais velha da fila. Só vale junto com `fila` > 0; data
 * inválida ou mais de 1 dia no futuro (relógio torto) vira null.
 */
function lerFilaDesde(v, fila) {
  if (!fila || v == null || v === '') return null;
  const t = new Date(String(v)).getTime();
  if (!Number.isFinite(t) || t > Date.now() + 24 * 3600 * 1000) return null;
  return new Date(t);
}

/** Contagem por status dos resultados de um push. */
function resumoDoLote(resultados) {
  const r = {};
  for (const s of STATUS_DO_LOTE) r[s] = 0;
  for (const x of Array.isArray(resultados) ? resultados : []) {
    if (x && Object.prototype.hasOwnProperty.call(r, x.status)) r[x.status] += 1;
  }
  return r;
}

/**
 * Guarda o contato do aparelho. `tipo`: 'push' (deu certo), 'pull' (pull ou
 * snapshot que deu certo) ou 'erro' (push recusado inteiro, com `erroCode`).
 * Só mexe na linha do aparelho DESTA empresa. Nunca lança.
 */
async function registrarContato({ companyId, deviceId, tipo, fila = null, filaDesde = null, appVersion = null, resultados = null, erroCode = null }) {
  if (!companyId || !deviceId || !colunasProntas()) return false;
  const f = lerFila(fila);
  const desde = lerFilaDesde(filaDesde, f);
  const versao = appVersion == null ? null : String(appVersion).slice(0, 40);
  let sql;
  let params;
  if (tipo === 'push') {
    sql = `UPDATE sync_devices
              SET ultimo_push_em = clock_timestamp(), visto_em = clock_timestamp(),
                  ultimo_push_resumo = $3::jsonb,
                  fila_reportada = COALESCE($4, fila_reportada),
                  fila_reportada_em = CASE WHEN $4::int IS NULL THEN fila_reportada_em ELSE clock_timestamp() END,
                  fila_mais_antiga_em = CASE WHEN $4::int IS NULL THEN fila_mais_antiga_em ELSE $6::timestamptz END,
                  app_version = COALESCE($5, app_version)
            WHERE id = $1 AND company_id = $2`;
    params = [deviceId, companyId, JSON.stringify(resumoDoLote(resultados)), f, versao, desde];
  } else if (tipo === 'pull') {
    sql = `UPDATE sync_devices
              SET ultimo_pull_em = clock_timestamp(), visto_em = clock_timestamp(),
                  fila_reportada = COALESCE($3, fila_reportada),
                  fila_reportada_em = CASE WHEN $3::int IS NULL THEN fila_reportada_em ELSE clock_timestamp() END,
                  fila_mais_antiga_em = CASE WHEN $3::int IS NULL THEN fila_mais_antiga_em ELSE $5::timestamptz END,
                  app_version = COALESCE($4, app_version)
            WHERE id = $1 AND company_id = $2
              AND (ultimo_pull_em IS NULL
                   OR ultimo_pull_em < clock_timestamp() - make_interval(secs => ${PULL_MIN_INTERVALO_S})
                   OR ($3::int IS NOT NULL AND fila_reportada IS DISTINCT FROM $3::int)
                   OR ($4::text IS NOT NULL AND app_version IS DISTINCT FROM $4::text))`;
    params = [deviceId, companyId, f, versao, desde];
  } else if (tipo === 'erro') {
    sql = `UPDATE sync_devices
              SET ultimo_erro_code = $3, ultimo_erro_em = clock_timestamp(), visto_em = clock_timestamp(),
                  fila_reportada = COALESCE($4, fila_reportada),
                  fila_reportada_em = CASE WHEN $4::int IS NULL THEN fila_reportada_em ELSE clock_timestamp() END,
                  fila_mais_antiga_em = CASE WHEN $4::int IS NULL THEN fila_mais_antiga_em ELSE $6::timestamptz END,
                  app_version = COALESCE($5, app_version)
            WHERE id = $1 AND company_id = $2`;
    params = [deviceId, companyId, String(erroCode || 'ERRO').slice(0, 60), f, versao, desde];
  } else {
    return false;
  }
  try {
    const r = await db.query(sql, params);
    return !!(r && r.rowCount);
  } catch (e) {
    if (e && FALTA_ESQUEMA.has(e.code)) { colunasAusentesAte = Date.now() + RECHECAR_MS; return false; }
    console.warn('[sync/saude] contato não registrado:', e && e.message);
    return false;
  }
}

/** Aparelho sem nada registrado ainda (ou banco sem a 508/500). */
function saudeVazia() {
  return {
    ultimo_push_em: null, ultimo_pull_em: null, ultima_sincronizacao_em: null,
    fila_reportada: null, fila_reportada_em: null, fila_mais_antiga_em: null, ultimo_lote: null,
    ultimo_erro: null,
    operacoes: { aplicadas: 0, pendentes: 0, rejeitadas: 0, pendentes_7d: 0, rejeitadas_7d: 0, ultima_em: null },
  };
}

function inteiro(v) { return v == null ? 0 : Number(v) || 0; }

/**
 * Saúde de todos os aparelhos da empresa: Map device_id → objeto `saude`.
 * Cada parte cai sozinha se a migration dela faltar.
 */
async function saudeDosAparelhos(companyId) {
  const mapa = new Map();
  const de = (id) => {
    if (!mapa.has(id)) mapa.set(id, saudeVazia());
    return mapa.get(id);
  };

  if (colunasProntas()) {
    try {
      const { rows } = await db.query(
        `SELECT id, ultimo_push_em, ultimo_pull_em, fila_reportada, fila_reportada_em, fila_mais_antiga_em,
                ultimo_push_resumo, ultimo_erro_code, ultimo_erro_em
           FROM sync_devices WHERE company_id = $1`,
        [companyId]
      );
      for (const r of rows) {
        const s = de(r.id);
        s.ultimo_push_em = r.ultimo_push_em;
        s.ultimo_pull_em = r.ultimo_pull_em;
        const tempos = [r.ultimo_push_em, r.ultimo_pull_em].filter(Boolean).map((d) => new Date(d).getTime());
        s.ultima_sincronizacao_em = tempos.length ? new Date(Math.max(...tempos)) : null;
        s.fila_reportada = r.fila_reportada == null ? null : Number(r.fila_reportada);
        s.fila_reportada_em = r.fila_reportada_em;
        s.fila_mais_antiga_em = r.fila_mais_antiga_em || null;
        s.ultimo_lote = r.ultimo_push_resumo || null;
        // Erro só conta se veio depois do último push bom (o aparelho já se recuperou senão).
        const erroEm = r.ultimo_erro_em ? new Date(r.ultimo_erro_em).getTime() : 0;
        const pushEm = r.ultimo_push_em ? new Date(r.ultimo_push_em).getTime() : 0;
        s.ultimo_erro = r.ultimo_erro_code && erroEm > pushEm ? { code: r.ultimo_erro_code, em: r.ultimo_erro_em } : null;
      }
    } catch (e) {
      if (!(e && FALTA_ESQUEMA.has(e.code))) throw e;
      colunasAusentesAte = Date.now() + RECHECAR_MS;
    }
  }

  if (Date.now() >= opsAusentesAte) {
    try {
      const { rows } = await db.query(
        `SELECT device_id,
                COUNT(*) FILTER (WHERE status = 'aplicada')  AS aplicadas,
                COUNT(*) FILTER (WHERE status = 'pendente')  AS pendentes,
                COUNT(*) FILTER (WHERE status = 'rejeitada') AS rejeitadas,
                COUNT(*) FILTER (WHERE status = 'pendente'  AND recebido_em > now() - interval '7 days') AS pendentes_7d,
                COUNT(*) FILTER (WHERE status = 'rejeitada' AND recebido_em > now() - interval '7 days') AS rejeitadas_7d,
                MAX(recebido_em) AS ultima_em
           FROM sync_ops
          WHERE company_id = $1
          GROUP BY device_id`,
        [companyId]
      );
      for (const r of rows) {
        de(r.device_id).operacoes = {
          aplicadas: inteiro(r.aplicadas),
          pendentes: inteiro(r.pendentes),
          rejeitadas: inteiro(r.rejeitadas),
          pendentes_7d: inteiro(r.pendentes_7d),
          rejeitadas_7d: inteiro(r.rejeitadas_7d),
          ultima_em: r.ultima_em || null,
        };
      }
    } catch (e) {
      if (!(e && FALTA_ESQUEMA.has(e.code))) throw e;
      opsAusentesAte = Date.now() + RECHECAR_MS;
    }
  }
  return mapa;
}

function _resetarParaTeste() { colunasAusentesAte = 0; opsAusentesAte = 0; }

module.exports = { registrarContato, saudeDosAparelhos, saudeVazia, lerFila, lerFilaDesde, resumoDoLote, _resetarParaTeste };
