// ============================================================
// AURA. — Cursor seguro da descida (ap-08b)
//
// "Até onde este aparelho já baixou" da lista sync_changes (migration 496).
// Garante que o aparelho nunca pule uma mudança que estava sendo salva no
// mesmo instante. Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 4
// ("Cursor seguro"). A rota GET /sync/pull é do ap-09 e usa lerMudancas.
//
// POR QUE NÃO BASTA O seq
//   seq sai do BIGSERIAL na hora do INSERT, não no COMMIT. A transação A
//   grava seq 10 e demora; B grava seq 11 e commita. Quem lê agora vê só o
//   11, guarda "li até 11" e, quando A commitar, o 10 fica para trás.
//   Filtrar por xid < xmin e seguir em ordem de seq também não resolve:
//   se B ganhou o xid antes de A (xid de B < xid de A), a linha de B passa
//   no filtro mesmo com A aberta, e o 10 continua invisível e é pulado.
//
// A REGRA (ordem por transação, não por seq)
//   1. horizonte = pg_snapshot_xmin(pg_current_snapshot()): toda transação
//      com xid abaixo dele já terminou (commit ou rollback). Só entram linhas
//      com xid < horizonte, e esse conjunto não muda mais.
//   2. A ordem é (xid, seq) e o cursor guarda o par (xid, seq) da última
//      linha entregue. A próxima leitura pega (xid, seq) > cursor.
//   3. Uma linha que ainda vai aparecer é de transação aberta ou futura, logo
//      tem xid >= horizonte > xid do cursor: cai depois do cursor e não é
//      pulada. Linhas com xid < horizonte já estão todas lá: não se repetem.
//   Dentro de uma transação, as linhas saem em ordem de seq (a ordem em que
//   ela gravou). Entre transações, a ordem é a do xid; para o aparelho isso
//   basta, porque cada linha diz "busque o estado atual de X" (upsert) ou
//   "apague X", e o estado atual vem do servidor.
//
// O QUE SEGURA O HORIZONTE
//   Só transação que GRAVOU algo (tem xid) e está aberta. Relatório só de
//   leitura não segura. Uma transação esquecida aberta ("idle in
//   transaction") segura a descida de todas as empresas até terminar: o
//   pull devolve vazio, sem erro, e anda quando ela acabar. Ler sempre no
//   primário (réplica tem outro horizonte).
//
// O CURSOR OPACO
//   "<payload base64url>.<HMAC-SHA256 base64url>"; payload = JSON
//   { v: 1, x: "<xid>", s: "<seq>" }. O HMAC usa JWT_SECRET e cobre a
//   company_id da URL: cursor de outra empresa, adulterado ou de outra
//   versão → 400 CURSOR_INVALIDO. Mesmo um cursor válido de outra empresa
//   não vazaria nada (a consulta sempre filtra company_id), mas o erro
//   claro evita aparelho preso com cursor trocado.
//   Sem cursor = do começo (xid 0, seq 0).
// ============================================================
'use strict';

const crypto = require('crypto');
const AppError = require('../../errors/AppError');

const VERSAO = 1;
const LIMITE_PADRAO = 500;
const LIMITE_MAXIMO = 1000;
const RE_INTEIRO = /^\d{1,20}$/;
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function erroCursor(motivo) {
  return new AppError('Cursor de sincronização inválido. Refaça a carga inicial.', 400, {
    code: 'CURSOR_INVALIDO',
    motivo,
  });
}

function segredo(env = process.env) {
  const s = env.JWT_SECRET;
  if (!s || !String(s).trim()) throw new Error('JWT_SECRET ausente: o cursor da sync não pode ser assinado');
  return String(s);
}

function assinatura(companyId, payload, env) {
  return crypto
    .createHmac('sha256', segredo(env))
    .update(`aura-sync-cursor|${String(companyId).toLowerCase()}|${payload}`)
    .digest('base64url');
}

/**
 * Cursor opaco para a posição (xid, seq) da empresa.
 * @param {string} companyId
 * @param {{ xid: string|number|bigint, seq: string|number|bigint }} posicao
 */
function codificarCursor(companyId, { xid, seq }, { env = process.env } = {}) {
  const x = String(xid);
  const s = String(seq);
  if (!RE_INTEIRO.test(x) || !RE_INTEIRO.test(s)) throw new Error('posição do cursor inválida');
  const payload = Buffer.from(JSON.stringify({ v: VERSAO, x, s })).toString('base64url');
  return `${payload}.${assinatura(companyId, payload, env)}`;
}

/**
 * Cursor do aparelho → { xid, seq } (strings). Vazio = começo.
 * Erro 400 CURSOR_INVALIDO se malformado, adulterado, de outra empresa ou
 * de outra versão.
 */
function decodificarCursor(companyId, cursor, { env = process.env } = {}) {
  if (cursor == null || cursor === '') return { xid: '0', seq: '0' };
  if (typeof cursor !== 'string' || cursor.length > 512) throw erroCursor('formato');
  const partes = cursor.split('.');
  if (partes.length !== 2 || !partes[0] || !partes[1]) throw erroCursor('formato');
  const [payload, mac] = partes;

  const esperado = Buffer.from(assinatura(companyId, payload, env));
  const recebido = Buffer.from(mac);
  if (esperado.length !== recebido.length || !crypto.timingSafeEqual(esperado, recebido)) {
    throw erroCursor('assinatura');
  }

  let dados;
  try {
    dados = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (_) {
    throw erroCursor('formato');
  }
  if (!dados || dados.v !== VERSAO) throw erroCursor('versao');
  if (!RE_INTEIRO.test(String(dados.x)) || !RE_INTEIRO.test(String(dados.s))) throw erroCursor('formato');
  return { xid: String(dados.x), seq: String(dados.s) };
}

function lerLimite(limite) {
  if (limite == null || limite === '') return LIMITE_PADRAO;
  const n = Number(limite);
  if (!Number.isFinite(n)) return LIMITE_PADRAO;
  return Math.min(LIMITE_MAXIMO, Math.max(1, Math.floor(n)));
}

/**
 * O job de limpeza (jobs/syncChangesLimpezaJob.js) já apagou mudanças depois
 * desta posição? Então quem está nela perdeu algo: 410 CURSOR_EXPIRED e o
 * aparelho refaz o snapshot. Sem a migration 504, nada foi apagado ainda.
 */
// Sem a migration 504 a conferência é pulada; o resultado fica guardado por
// 1 minuto para não repetir o erro a cada pull (armadilha 1 do CLAUDE.md).
let podaAusenteAte = 0;

async function cursorExpirou(db, companyId, pos) {
  if (Date.now() < podaAusenteAte) return false;
  try {
    const { rows } = await db.query(
      `SELECT ($2::xid8, $3::bigint) < (xid, seq) AS expirou
         FROM sync_changes_poda WHERE company_id = $1`,
      [companyId, pos.xid, pos.seq]
    );
    return !!(rows[0] && rows[0].expirou);
  } catch (e) {
    if (e && e.code === '42P01') { podaAusenteAte = Date.now() + 60000; return false; }
    throw e;
  }
}

function erroMigration(e) {
  if (e && (e.code === '42P01' || e.code === '42703')) {
    return new AppError('A sincronização ainda não está pronta no servidor.', 503, { code: 'MIGRATION_PENDENTE' });
  }
  return e;
}

/**
 * Mudanças da empresa depois do cursor, só até a menor transação aberta.
 *
 * @param {{ query: Function }} db  pool ou client do pg (primário)
 * @param {string} companyId
 * @param {string|null} cursor  opaco, do pull anterior ou do snapshot
 * @param {number} [limite]     1..1000, padrão 500
 * @returns {Promise<{ mudancas: object[], proximo_cursor: string, tem_mais: boolean }>}
 *   proximo_cursor: o mesmo posicionamento quando não veio nada (o aparelho
 *   pode guardar sempre o que recebeu). tem_mais: há mais linhas prontas
 *   agora; false não quer dizer que nada está a caminho.
 */
async function lerMudancas(db, companyId, cursor, limite, { env = process.env } = {}) {
  if (!RE_UUID.test(String(companyId || ''))) throw new Error('companyId inválido');
  const pos = decodificarCursor(companyId, cursor, { env });
  const n = lerLimite(limite);

  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT seq::text AS seq, xid::text AS xid, entidade, entidade_id, pai_id, acao, tipo, criado_em
         FROM sync_changes
        WHERE company_id = $1
          AND (xid, seq) > ($2::xid8, $3::bigint)
          AND xid < pg_snapshot_xmin(pg_current_snapshot())
        ORDER BY xid, seq
        LIMIT $4`,
      [companyId, pos.xid, pos.seq, n + 1]
    ));
  } catch (e) {
    throw erroMigration(e);
  }

  // A conferência da limpeza vem DEPOIS da leitura: o DELETE e a marca saem
  // na mesma instrução, então qualquer linha que já faltava na leitura tem a
  // marca visível aqui. Conferir antes deixaria um lote da limpeza passar
  // entre as duas consultas sem 410 (e o cursor andaria por cima do buraco).
  if (await cursorExpirou(db, companyId, pos)) {
    throw new AppError('Faz tempo demais desde a última sincronização. Refaça a carga inicial.', 410, { code: 'CURSOR_EXPIRED' });
  }

  const tem_mais = rows.length > n;
  const entregues = tem_mais ? rows.slice(0, n) : rows;
  const ultima = entregues[entregues.length - 1];
  const proximo = ultima ? { xid: ultima.xid, seq: ultima.seq } : pos;

  return {
    mudancas: entregues.map((r) => ({
      seq: r.seq,
      entidade: r.entidade,
      acao: r.acao,
      id: r.entidade_id,
      pai_id: r.pai_id,
      tipo: r.tipo,
      criado_em: r.criado_em,
    })),
    proximo_cursor: codificarCursor(companyId, proximo, { env }),
    tem_mais,
  };
}

/**
 * Cursor "a partir de agora", para o snapshot (ap-09) entregar junto com a
 * carga inicial. Tem de ser lido ANTES das páginas da carga (services/sync/
 * descida.js): tudo com xid < horizonte já terminou, então toda página lida
 * depois enxerga; o resto (xid >= horizonte) vem no pull. O que vier
 * repetido é só upsert de algo que o aparelho já tem.
 */
async function cursorDoInstante(db, companyId, { env = process.env } = {}) {
  const { rows } = await db.query(
    'SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xmin'
  );
  // (xmin, 0): a primeira linha possível do horizonte é (xmin, seq >= 1).
  return codificarCursor(companyId, { xid: rows[0].xmin, seq: 0 }, { env });
}

module.exports = {
  cursorExpirou,
  _resetarCacheParaTeste: () => { podaAusenteAte = 0; },
  codificarCursor,
  decodificarCursor,
  lerMudancas,
  cursorDoInstante,
  LIMITE_PADRAO,
  LIMITE_MAXIMO,
};
