// ============================================================
// AURA. — Limpeza da lista de mudanças (sync_changes), 04h BRT (14/12/2026)
//
// A sync_changes (migrations 496 e 502) ganha uma linha por item vendido,
// produto editado, importação etc. Sem limpeza ela só cresce. Uma vez por dia
// este job apaga as linhas mais velhas que a retenção e grava em
// sync_changes_poda (migration 504), por empresa, a maior posição (xid, seq)
// apagada. Quem pedir mudanças com cursor antes dessa posição recebe
// 410 CURSOR_EXPIRED (services/sync/cursor.js) e refaz o snapshot.
//
// Retenção: SYNC_CHANGES_RETENCAO_DIAS (padrão 30). Nunca menos de 8 dias:
// um aparelho pode ficar até 7 dias offline (licença, D4) e precisa achar as
// mudanças quando voltar. Apaga em lotes de 5.000 para não segurar lock
// longo, até 200 lotes por noite (o resto fica para a noite seguinte).
//
// Padrão dos outros jobs: tick por minuto, marca em memória antes de rodar.
// Cada lote roda numa transação com trava consultiva de TRANSAÇÃO
// (pg_try_advisory_xact_lock): funciona atrás do pooler em modo transaction
// e nunca fica presa; dois processos não apagam ao mesmo tempo.
// Kill switch: SYNC_CHANGES_LIMPEZA_ENABLED=false.
// ============================================================
'use strict';

const db = require('../config/database');

const HORA_BRT = 4;
const RETENCAO_PADRAO_DIAS = 30;
const RETENCAO_MINIMA_DIAS = 8;
const LOTE = 5000;
const MAX_LOTES = 200;
// Número fixo da trava consultiva deste job (pg_try_advisory_xact_lock).
const TRAVA = 496502504;

function nowBRT() {
  return new Date(Date.now() - 3 * 3600000);
}

function retencaoDias(env = process.env) {
  const n = Number(env.SYNC_CHANGES_RETENCAO_DIAS);
  if (!Number.isFinite(n) || n <= 0) return RETENCAO_PADRAO_DIAS;
  return Math.max(RETENCAO_MINIMA_DIAS, Math.floor(n));
}

function schemaAusente(e) {
  return !!e && (e.code === '42P01' || e.code === '42703');
}

/**
 * Apaga um lote e atualiza a marca de cada empresa atingida, na mesma
 * instrução (ou as duas coisas, ou nenhuma). Devolve quantas linhas saíram.
 */
async function apagarLote(q, limite, tamanho = LOTE) {
  const { rows } = await q.query(
    `-- syncChangesLimpeza:lote
     WITH apagadas AS (
       DELETE FROM sync_changes
        WHERE seq IN (
          SELECT seq FROM sync_changes
           WHERE criado_em < $1
           ORDER BY criado_em
           LIMIT $2)
       RETURNING company_id, xid, seq
     ), maiores AS (
       SELECT DISTINCT ON (company_id) company_id, xid, seq
         FROM apagadas
        ORDER BY company_id, xid DESC, seq DESC
     ), marca AS (
       INSERT INTO sync_changes_poda AS p (company_id, xid, seq, podado_em)
       SELECT company_id, xid, seq, now() FROM maiores
       ON CONFLICT (company_id) DO UPDATE
         SET xid = CASE WHEN (EXCLUDED.xid, EXCLUDED.seq) > (p.xid, p.seq) THEN EXCLUDED.xid ELSE p.xid END,
             seq = CASE WHEN (EXCLUDED.xid, EXCLUDED.seq) > (p.xid, p.seq) THEN EXCLUDED.seq ELSE p.seq END,
             podado_em = now()
     )
     SELECT count(*)::int AS n FROM apagadas`,
    [limite, tamanho]
  );
  return rows[0].n;
}

/**
 * Uma passada completa. `agora` e `env` injetáveis para teste.
 * Devolve { apagadas, lotes } ou null quando não rodou.
 */
async function limpar({ pool = db, agora = new Date(), env = process.env, tamanho = LOTE, maxLotes = MAX_LOTES } = {}) {
  const limite = new Date(agora.getTime() - retencaoDias(env) * 86400000);
  const client = await pool.connect();
  let apagadas = 0;
  let lotes = 0;
  try {
    while (lotes < maxLotes) {
      await client.query('BEGIN');
      let n;
      try {
        const { rows } = await client.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [TRAVA]);
        if (!rows[0].ok) {
          await client.query('ROLLBACK');
          return { apagadas, lotes, motivo: 'trava_ocupada' };
        }
        n = await apagarLote(client, limite, tamanho);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      }
      lotes += 1;
      apagadas += n;
      if (n < tamanho) return { apagadas, lotes };
    }
    return { apagadas, lotes, motivo: 'teto_de_lotes' };
  } catch (e) {
    if (schemaAusente(e)) return { apagadas, lotes, motivo: 'migration_504_pendente' };
    throw e;
  } finally {
    client.release();
  }
}

const _feitas = new Set();

async function tick() {
  if (process.env.SYNC_CHANGES_LIMPEZA_ENABLED === 'false') return null;
  const brt = nowBRT();
  if (brt.getUTCHours() !== HORA_BRT) return null;
  const dia = brt.toISOString().slice(0, 10);
  if (_feitas.has(dia)) return null;
  _feitas.add(dia);
  for (const d of _feitas) if (d < dia) _feitas.delete(d);
  try {
    const r = await limpar();
    const extra = r.motivo ? ` (${r.motivo})` : '';
    console.log(`[syncChangesLimpeza] ${r.apagadas} linhas apagadas em ${r.lotes} lote(s)${extra}`);
    return r;
  } catch (e) {
    // Tenta de novo no próximo minuto da mesma hora.
    _feitas.delete(dia);
    console.error('[syncChangesLimpeza] falhou:', e.message);
    return null;
  }
}

let _interval = null;

function initSyncChangesLimpezaJob() {
  if (_interval) return;
  _interval = setInterval(tick, 60 * 1000);
  console.log(`[syncChangesLimpeza] agendador iniciado — 04h BRT, retenção ${retencaoDias()} dias`);
}

function stopSyncChangesLimpezaJob() {
  if (_interval) { clearInterval(_interval); _interval = null; }
}

function _resetForTests() { _feitas.clear(); }

module.exports = {
  HORA_BRT,
  RETENCAO_MINIMA_DIAS,
  retencaoDias,
  apagarLote,
  limpar,
  tick,
  initSyncChangesLimpezaJob,
  stopSyncChangesLimpezaJob,
  _resetForTests,
};
