// ============================================================
// AURA. — Freio de emergência da sincronização (ap-14, migration 499)
//
// Duas travas que o servidor puxa sem precisar de versão nova do app:
//
//   1. Versão mínima do app (MIN_CLIENT_VERSION). O app para PC manda
//      X-Aura-App: desktop/<versão> em toda requisição. Abaixo do mínimo,
//      as rotas de sync respondem 426 CLIENT_TOO_OLD com min_version: o app
//      pede para atualizar e a fila fica guardada. É a defesa contra versão
//      ruim publicada na Microsoft Store, que não tem volta de versão.
//      O navegador (sem X-Aura-App desktop) não é afetado.
//   2. Sincronização desligada. Global pela variável SYNC_ENABLED, ou de uma
//      empresa só (companies.sync_desligado_em, migration 499). Desligada,
//      a resposta é 423 SYNC_DISABLED (contrato, seção 2): o aparelho guarda
//      a fila e tenta mais tarde.
//
// Como usar nas rotas de sync (ap-08b, ap-09, ap-12a...): ver
// src/middleware/freioDaSync.js. Contrato: docs/CONTRACT_SYNC_OFFLINE.md,
// seção 1 ("Freio de emergência").
// ============================================================
'use strict';

const db = require('../../config/database');

const ORIGEM_DO_APP_DESKTOP = 'app://aura';
const VERSAO_ZERO = [0, 0, 0];

// major[.minor[.patch]], com sufixo opcional (-beta.2, +build) ignorado.
const RE_VERSAO = /^v?(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?(?:[-+][0-9a-z.+-]*)?$/i;

/**
 * "1.4.0-beta.2" → [1, 4, 0]. Faltando partes, viram 0 ("1.4" → [1, 4, 0]).
 * Qualquer outra coisa → null.
 * @param {unknown} texto
 * @returns {number[]|null}
 */
function lerVersao(texto) {
  if (typeof texto !== 'string') return null;
  const m = RE_VERSAO.exec(texto.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

/** -1 se a < b, 0 se iguais, 1 se a > b (a e b já lidos por lerVersao). */
function compararVersoes(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

const textoDaVersao = (v) => v.join('.');

/**
 * Versão mínima do MIN_CLIENT_VERSION. Ausente ou inválida vale 0.0.0
 * (ninguém barrado): uma variável digitada errada não pode trancar todos
 * os caixas do Brasil.
 */
function versaoMinima(env = process.env) {
  const bruto = env && env.MIN_CLIENT_VERSION;
  if (bruto == null || String(bruto).trim() === '') return VERSAO_ZERO;
  const v = lerVersao(String(bruto));
  if (!v) {
    console.warn('[sync/freio] MIN_CLIENT_VERSION inválida, valendo 0.0.0:', String(bruto).slice(0, 40));
    return VERSAO_ZERO;
  }
  return v;
}

/**
 * SYNC_ENABLED: só um "não" explícito desliga (false, 0, off, no, nao).
 * Ausente = ligada, como em dev e nos testes. Em produção a variável existe.
 */
function syncLigadaGlobal(env = process.env) {
  const bruto = env && env.SYNC_ENABLED;
  if (bruto == null) return true;
  const v = String(bruto).trim().toLowerCase();
  return !['false', '0', 'off', 'no', 'nao', 'não'].includes(v);
}

/**
 * Quem está chamando. Desktop = X-Aura-App começando por "desktop"
 * (desktop ou desktop/<versão>), ou, sem esse cabeçalho, Origin app://aura.
 * @returns {{ desktop: boolean, versao: number[]|null, versaoTexto: string|null }}
 */
function clienteDaRequisicao(req) {
  const h = (req && req.headers) || {};
  const cab = typeof h['x-aura-app'] === 'string' ? h['x-aura-app'].trim() : '';
  const m = /^desktop(?:\/(.*))?$/i.exec(cab);
  if (m) {
    const versaoTexto = m[1] ? m[1].slice(0, 40) : null;
    return { desktop: true, versao: lerVersao(versaoTexto), versaoTexto };
  }
  if (!cab && h.origin === ORIGEM_DO_APP_DESKTOP) return { desktop: true, versao: null, versaoTexto: null };
  return { desktop: false, versao: null, versaoTexto: null };
}

/**
 * O app precisa atualizar? Só para o desktop, e só com mínimo acima de 0.0.0.
 * Versão ausente ou ilegível de quem diz ser desktop conta como abaixo.
 */
function precisaAtualizar(cliente, minima = versaoMinima()) {
  if (!cliente || !cliente.desktop) return false;
  if (compararVersoes(minima, VERSAO_ZERO) === 0) return false;
  if (!cliente.versao) return true;
  return compararVersoes(cliente.versao, minima) < 0;
}

// ── Sincronização desligada por empresa ───────────────────────
// A migration 499 pode ainda não estar aplicada quando este código subir
// (CLAUDE.md, armadilha 1). Coluna ausente (42703) = empresa ligada, e a
// ausência fica guardada por 5 minutos para não repetir o erro a cada pedido.
const ESPERA_COLUNA_AUSENTE_MS = 5 * 60 * 1000;
let colunaAusenteAte = 0;

function _limparCache() { colunaAusenteAte = 0; }

/**
 * @returns {Promise<{ ligada: boolean, desligada_em: string|null, motivo: string|null, migracao_pendente?: true }>}
 */
async function estadoDaEmpresa(companyId) {
  if (Date.now() < colunaAusenteAte) return { ligada: true, desligada_em: null, motivo: null, migracao_pendente: true };
  try {
    const { rows } = await db.query(
      'SELECT sync_desligado_em, sync_desligado_motivo FROM companies WHERE id = $1',
      [companyId]
    );
    const r = rows[0];
    if (!r || !r.sync_desligado_em) return { ligada: true, desligada_em: null, motivo: null };
    return {
      ligada: false,
      desligada_em: new Date(r.sync_desligado_em).toISOString(),
      motivo: r.sync_desligado_motivo || null,
    };
  } catch (e) {
    if (e && e.code === '42703') {
      colunaAusenteAte = Date.now() + ESPERA_COLUNA_AUSENTE_MS;
      return { ligada: true, desligada_em: null, motivo: null, migracao_pendente: true };
    }
    throw e;
  }
}

/**
 * Liga ou desliga a sincronização de uma empresa (rota da equipe Aura).
 * Coluna ausente → erro com code MIGRATION_PENDENTE (quem chama vira 503).
 */
async function definirEstadoDaEmpresa(companyId, { ligada, motivo = null, userId = null }) {
  try {
    const { rows } = await db.query(
      `UPDATE companies
          SET sync_desligado_em     = CASE WHEN $2::boolean THEN NULL ELSE COALESCE(sync_desligado_em, now()) END,
              sync_desligado_motivo = CASE WHEN $2::boolean THEN NULL ELSE $3::text END,
              sync_desligado_por    = CASE WHEN $2::boolean THEN NULL ELSE $4::uuid END
        WHERE id = $1
        RETURNING sync_desligado_em, sync_desligado_motivo`,
      [companyId, !!ligada, motivo, userId]
    );
    if (!rows.length) return null;
    _limparCache();
    const r = rows[0];
    return {
      ligada: !r.sync_desligado_em,
      desligada_em: r.sync_desligado_em ? new Date(r.sync_desligado_em).toISOString() : null,
      motivo: r.sync_desligado_motivo || null,
    };
  } catch (e) {
    if (e && e.code === '42703') {
      const err = new Error('migration 499 ainda não aplicada');
      err.code = 'MIGRATION_PENDENTE';
      throw err;
    }
    throw e;
  }
}

// ── As respostas do freio ─────────────────────────────────────

function respostaClienteVelho(minima = versaoMinima()) {
  return {
    status: 426,
    corpo: {
      error: 'Esta versão do app da Aura está desatualizada. Atualize o app para continuar sincronizando.',
      code: 'CLIENT_TOO_OLD',
      min_version: textoDaVersao(minima),
    },
  };
}

function respostaSyncDesligada(origem) {
  return {
    status: 423,
    corpo: {
      error: 'A sincronização está pausada no momento. As vendas ficam guardadas no aparelho e sobem depois.',
      code: 'SYNC_DISABLED',
      // 'global' (SYNC_ENABLED) ou 'empresa' (desligada só para esta loja).
      escopo: origem,
    },
  };
}

/**
 * Versão mínima. Devolve a resposta do freio ({ status, corpo }) ou null.
 */
function conferirVersao(req, env = process.env) {
  const minima = versaoMinima(env);
  return precisaAtualizar(clienteDaRequisicao(req), minima) ? respostaClienteVelho(minima) : null;
}

/**
 * Sincronização ligada (global e da empresa). Devolve a resposta do freio
 * ({ status, corpo }) ou null. A global não consulta o banco.
 */
async function conferirSyncLigada(companyId, env = process.env) {
  if (!syncLigadaGlobal(env)) return respostaSyncDesligada('global');
  if (companyId) {
    const estado = await estadoDaEmpresa(companyId);
    if (!estado.ligada) return respostaSyncDesligada('empresa');
  }
  return null;
}

/** O que GET /sync/estado devolve: o app pergunta antes de sincronizar. */
async function estadoParaOApp(companyId, env = process.env) {
  const global = syncLigadaGlobal(env);
  const empresa = await estadoDaEmpresa(companyId);
  return {
    sync_ligada: global && empresa.ligada,
    global_ligada: global,
    empresa_ligada: empresa.ligada,
    empresa_desligada_em: empresa.desligada_em,
    motivo: empresa.motivo,
    min_version: textoDaVersao(versaoMinima(env)),
  };
}

module.exports = {
  lerVersao,
  compararVersoes,
  versaoMinima,
  syncLigadaGlobal,
  clienteDaRequisicao,
  precisaAtualizar,
  estadoDaEmpresa,
  definirEstadoDaEmpresa,
  conferirVersao,
  conferirSyncLigada,
  estadoParaOApp,
  _limparCache,
};
