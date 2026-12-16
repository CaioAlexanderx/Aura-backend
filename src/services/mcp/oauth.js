// ============================================================
// AURA. — App da Aura no ChatGPT: servidor OAuth 2.1 (migration 489)
//
// Cliente público (sem segredo), PKCE S256 obrigatório, código de uso único
// (60 s), access token opaco (1 h) e refresh rotativo (60 dias). Tokens e
// códigos só como sha256. Reuso de código já trocado ou de refresh já usado
// revoga a conexão inteira (OAuth 2.1, seção 4.3.1 / 4.14.2).
// ============================================================
'use strict';

const crypto = require('crypto');
const db = require('../../config/database');
const cfg = require('./config');

// ── tokens ──────────────────────────────────────────────────────
function aleatorio(prefixo) {
  return prefixo + crypto.randomBytes(32).toString('base64url');
}
function hash(valor) {
  return crypto.createHash('sha256').update(String(valor)).digest('hex');
}
function desafioS256(verifier) {
  return crypto.createHash('sha256').update(String(verifier)).digest('base64url');
}
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9\-_]{43}$/;

function iguais(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function erroOAuth(status, error, descricao) {
  return Object.assign(new Error(descricao || error), { statusCode: status, oauthError: error, descricao });
}

// ── registro dinâmico (RFC 7591) ────────────────────────────────
/** Cliente do redirect ('ChatGPT' | 'Claude') ou null fora da lista. */
function clienteDoRedirect(uri) {
  let u;
  try { u = new URL(String(uri)); } catch (_) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) return null;
  return cfg.HOSTS_DO_REDIRECT[u.hostname.toLowerCase()] || null;
}

async function registrarCliente(body, { client = db } = {}) {
  const b = body || {};
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || uris.some((x) => typeof x !== 'string' || x.length > 2048)) {
    throw erroOAuth(400, 'invalid_redirect_uri', 'redirect_uris deve ser uma lista de URLs https.');
  }
  const clientes = new Set(uris.map(clienteDoRedirect));
  if (clientes.has(null)) {
    throw erroOAuth(400, 'invalid_redirect_uri', 'Endereço de retorno fora da lista permitida.');
  }
  if (clientes.size > 1) {
    throw erroOAuth(400, 'invalid_redirect_uri', 'Todos os endereços de retorno precisam ser do mesmo aplicativo.');
  }
  const metodo = b.token_endpoint_auth_method;
  if (metodo !== undefined && metodo !== 'none') {
    throw erroOAuth(400, 'invalid_client_metadata', 'Só clientes públicos (token_endpoint_auth_method none).');
  }
  const grants = b.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || grants.some((g) => !['authorization_code', 'refresh_token'].includes(g)))) {
    throw erroOAuth(400, 'invalid_client_metadata', 'grant_types aceitos: authorization_code e refresh_token.');
  }
  const respostas = b.response_types;
  if (respostas !== undefined && (!Array.isArray(respostas) || respostas.some((r) => r !== 'code'))) {
    throw erroOAuth(400, 'invalid_client_metadata', 'response_types aceito: code.');
  }
  const cliente = [...clientes][0];
  const clientId = 'aura_cli_' + crypto.randomBytes(18).toString('base64url');
  const nome = typeof b.client_name === 'string' ? b.client_name.slice(0, 200) : null;
  const { rows } = await client.query(
    `INSERT INTO mcp_oauth_clientes (client_id, cliente, client_name, redirect_uris)
     VALUES ($1, $2, $3, $4) RETURNING criado_em`,
    [clientId, cliente, nome, uris]
  );
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(new Date(rows[0].criado_em).getTime() / 1000),
    client_name: cliente,
    redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: cfg.ESCOPO,
  };
}

async function buscarCliente(clientId, { client = db } = {}) {
  if (typeof clientId !== 'string' || !clientId || clientId.length > 200) return null;
  const { rows } = await client.query(
    'SELECT client_id, cliente, redirect_uris FROM mcp_oauth_clientes WHERE client_id = $1',
    [clientId]
  );
  return rows[0] || null;
}

// ── /oauth/authorize ────────────────────────────────────────────
const RECURSOS_ACEITOS = (env) => {
  const base = cfg.basePublica(env);
  return [base + '/mcp', base + '/mcp/', base, base + '/'];
};

/**
 * Confere os parâmetros. Devolve:
 *   { pagina: { status, mensagem } }   erro antes de validar o redirect (nunca redirecionar)
 *   { redirecionarErro: url }          erro depois do redirect validado
 *   { pedido: {...} }                  pedido gravado
 */
async function iniciarAutorizacao(q, { client = db, env = process.env, now = Date.now() } = {}) {
  const p = q || {};
  const um = (v) => (Array.isArray(v) ? null : (v === undefined || v === null ? undefined : String(v)));
  const clientId = um(p.client_id);
  const cli = clientId ? await buscarCliente(clientId, { client }) : null;
  if (!cli) return { pagina: { status: 400, mensagem: 'Não reconhecemos o aplicativo que pediu a conexão. Volte ao ChatGPT e tente conectar de novo.' } };

  let redirectUri = um(p.redirect_uri);
  if (redirectUri === undefined && cli.redirect_uris.length === 1) redirectUri = cli.redirect_uris[0];
  if (!redirectUri || !cli.redirect_uris.includes(redirectUri)) {
    return { pagina: { status: 400, mensagem: 'O endereço de retorno não confere com o que o aplicativo registrou. Volte ao ChatGPT e tente conectar de novo.' } };
  }

  const state = um(p.state);
  const erroNoRetorno = (error, descricao, comState = true) => {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    if (descricao) u.searchParams.set('error_description', descricao);
    if (comState && state !== undefined) u.searchParams.set('state', state);
    return { redirecionarErro: u.toString() };
  };

  if (state !== undefined && state.length > cfg.STATE_MAX) return erroNoRetorno('invalid_request', 'state longo demais', false);
  if (um(p.response_type) !== 'code') return erroNoRetorno('unsupported_response_type', 'response_type deve ser code');
  const challenge = um(p.code_challenge);
  const metodo = um(p.code_challenge_method);
  if (!challenge || metodo !== 'S256' || !CHALLENGE_RE.test(challenge)) {
    return erroNoRetorno('invalid_request', 'PKCE obrigatório: code_challenge com code_challenge_method S256');
  }
  const scope = um(p.scope);
  if (scope !== undefined && scope.trim() && scope.trim().split(/\s+/).some((s) => s !== cfg.ESCOPO)) {
    return erroNoRetorno('invalid_scope', `escopo aceito: ${cfg.ESCOPO}`);
  }
  const resource = um(p.resource);
  if (resource !== undefined && resource !== '' && !RECURSOS_ACEITOS(env).includes(resource)) {
    return erroNoRetorno('invalid_target', 'resource desconhecido');
  }

  const { rows } = await client.query(
    `INSERT INTO mcp_oauth_pedidos (client_id, redirect_uri, state, code_challenge, scope, resource, expira_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [cli.client_id, redirectUri, state === undefined ? null : state, challenge, cfg.ESCOPO,
      resource || null, new Date(now + cfg.TTL.PEDIDO_MS)]
  );
  return { pedido: { id: rows[0].id, url: `${cfg.urlDoApp(env)}/conectar?pedido=${rows[0].id}` } };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function buscarPedido(id, { client = db } = {}) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const { rows } = await client.query(
    `SELECT p.*, c.cliente FROM mcp_oauth_pedidos p
       JOIN mcp_oauth_clientes c ON c.client_id = p.client_id
      WHERE p.id = $1`,
    [id]
  );
  return rows[0] || null;
}

function urlDeRetorno(pedido, params) {
  const u = new URL(pedido.redirect_uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (pedido.state !== null && pedido.state !== undefined) u.searchParams.set('state', pedido.state);
  return u.toString();
}

/** Marca o pedido como decidido (só se ainda pendente e no prazo). */
async function decidirPedido(pedido, situacao, userId, { client = db } = {}) {
  const { rows } = await client.query(
    `UPDATE mcp_oauth_pedidos SET situacao = $2, user_id = $3, decidido_em = NOW()
      WHERE id = $1 AND situacao = 'pendente' AND expira_em > NOW()
      RETURNING id`,
    [pedido.id, situacao, userId]
  );
  return rows.length === 1;
}

async function emitirCodigo(pedido, { userId, company_id, todas }, { client = db, now = Date.now() } = {}) {
  const code = aleatorio('aura_cd_');
  await client.query(
    `INSERT INTO mcp_oauth_codigos
       (code_hash, pedido_id, client_id, redirect_uri, code_challenge, user_id, company_id, todas, expira_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [hash(code), pedido.id, pedido.client_id, pedido.redirect_uri, pedido.code_challenge,
      userId, company_id, !!todas, new Date(now + cfg.TTL.CODIGO_MS)]
  );
  return code;
}

// ── conexões e tokens ───────────────────────────────────────────
function novosTokens(now = Date.now()) {
  const access = aleatorio('aura_at_');
  const refresh = aleatorio('aura_rt_');
  return {
    access, refresh,
    accessHash: hash(access), refreshHash: hash(refresh),
    accessExpira: new Date(now + cfg.TTL.ACCESS_S * 1000),
    refreshExpira: new Date(now + cfg.TTL.REFRESH_S * 1000),
  };
}

function respostaDeToken(t) {
  return {
    access_token: t.access,
    token_type: 'Bearer',
    expires_in: cfg.TTL.ACCESS_S,
    refresh_token: t.refresh,
    scope: cfg.ESCOPO,
  };
}

async function revogarConexao(conexaoId, motivo, porUserId = null, { client = db } = {}) {
  const { rows } = await client.query(
    `UPDATE mcp_conexoes
        SET revogada_em = NOW(), revogada_por = $3, motivo_revogacao = $2,
            access_hash = NULL, refresh_hash = NULL
      WHERE id = $1 AND revogada_em IS NULL
      RETURNING id`,
    [conexaoId, motivo, porUserId]
  );
  return rows.length === 1;
}

async function trocarCodigo(p, { client = db, now = Date.now() } = {}) {
  const code = p.code;
  if (typeof code !== 'string' || !code) throw erroOAuth(400, 'invalid_request', 'code é obrigatório');
  const codeHash = hash(code);
  // Uso único: só um UPDATE ganha.
  const { rows } = await client.query(
    `UPDATE mcp_oauth_codigos SET usado_em = NOW()
      WHERE code_hash = $1 AND usado_em IS NULL
      RETURNING *`,
    [codeHash]
  );
  if (!rows.length) {
    const r = await client.query('SELECT conexao_id FROM mcp_oauth_codigos WHERE code_hash = $1', [codeHash]);
    if (r.rows[0] && r.rows[0].conexao_id) await revogarConexao(r.rows[0].conexao_id, 'reuso_codigo', null, { client });
    throw erroOAuth(400, 'invalid_grant', 'Código inválido ou já usado.');
  }
  const c = rows[0];
  if (new Date(c.expira_em).getTime() <= now) throw erroOAuth(400, 'invalid_grant', 'Código expirado.');
  if (typeof p.client_id === 'string' && p.client_id && p.client_id !== c.client_id) {
    throw erroOAuth(400, 'invalid_grant', 'Código de outro cliente.');
  }
  if (p.redirect_uri !== c.redirect_uri) throw erroOAuth(400, 'invalid_grant', 'redirect_uri não confere.');
  if (typeof p.code_verifier !== 'string' || !VERIFIER_RE.test(p.code_verifier)
      || !iguais(desafioS256(p.code_verifier), c.code_challenge)) {
    throw erroOAuth(400, 'invalid_grant', 'code_verifier não confere.');
  }
  const cli = await buscarCliente(c.client_id, { client });
  const t = novosTokens(now);
  const ins = await client.query(
    `INSERT INTO mcp_conexoes
       (client_id, cliente, user_id, company_id, todas, access_hash, access_expira_em, refresh_hash, refresh_expira_em)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [c.client_id, (cli && cli.cliente) || 'ChatGPT', c.user_id, c.company_id, c.todas,
      t.accessHash, t.accessExpira, t.refreshHash, t.refreshExpira]
  );
  await client.query('UPDATE mcp_oauth_codigos SET conexao_id = $2 WHERE code_hash = $1', [codeHash, ins.rows[0].id]);
  return respostaDeToken(t);
}

async function trocarRefresh(p, { client = db, now = Date.now() } = {}) {
  const refresh = p.refresh_token;
  if (typeof refresh !== 'string' || !refresh) throw erroOAuth(400, 'invalid_request', 'refresh_token é obrigatório');
  const h = hash(refresh);
  const { rows } = await client.query(
    'SELECT id, client_id, refresh_expira_em FROM mcp_conexoes WHERE refresh_hash = $1 AND revogada_em IS NULL',
    [h]
  );
  if (!rows.length) {
    const usado = await client.query('SELECT conexao_id FROM mcp_refresh_usados WHERE refresh_hash = $1', [h]);
    if (usado.rows[0]) await revogarConexao(usado.rows[0].conexao_id, 'reuso_refresh', null, { client });
    throw erroOAuth(400, 'invalid_grant', 'Refresh token inválido.');
  }
  const cx = rows[0];
  if (typeof p.client_id === 'string' && p.client_id && p.client_id !== cx.client_id) {
    throw erroOAuth(400, 'invalid_grant', 'Refresh token de outro cliente.');
  }
  if (new Date(cx.refresh_expira_em).getTime() <= now) throw erroOAuth(400, 'invalid_grant', 'Refresh token expirado.');
  const t = novosTokens(now);
  const up = await client.query(
    `UPDATE mcp_conexoes
        SET access_hash = $3, access_expira_em = $4, refresh_hash = $5, refresh_expira_em = $6
      WHERE id = $1 AND refresh_hash = $2 AND revogada_em IS NULL
      RETURNING id`,
    [cx.id, h, t.accessHash, t.accessExpira, t.refreshHash, t.refreshExpira]
  );
  if (!up.rows.length) throw erroOAuth(400, 'invalid_grant', 'Refresh token inválido.');
  await client.query(
    'INSERT INTO mcp_refresh_usados (refresh_hash, conexao_id) VALUES ($1, $2) ON CONFLICT (refresh_hash) DO NOTHING',
    [h, cx.id]
  );
  return respostaDeToken(t);
}

/** RFC 7009: revoga a conexão do token (access ou refresh). Nunca lança por token desconhecido. */
async function revogarPorToken(token, { client = db } = {}) {
  if (typeof token !== 'string' || !token) return false;
  const h = hash(token);
  const { rows } = await client.query(
    'SELECT id FROM mcp_conexoes WHERE (access_hash = $1 OR refresh_hash = $1) AND revogada_em IS NULL',
    [h]
  );
  if (!rows.length) return false;
  return revogarConexao(rows[0].id, 'revogado_pelo_cliente', null, { client });
}

/** Conexão viva pelo access token, ou null. */
async function conexaoPeloAccess(token, { client = db } = {}) {
  if (typeof token !== 'string' || !token || token.length > 512) return null;
  const { rows } = await client.query(
    `SELECT id, client_id, cliente, user_id, company_id, todas, criada_em, ultimo_uso_em
       FROM mcp_conexoes
      WHERE access_hash = $1 AND revogada_em IS NULL AND access_expira_em > NOW()`,
    [hash(token)]
  );
  return rows[0] || null;
}

module.exports = {
  hash,
  desafioS256,
  erroOAuth,
  clienteDoRedirect,
  registrarCliente,
  buscarCliente,
  iniciarAutorizacao,
  buscarPedido,
  urlDeRetorno,
  decidirPedido,
  emitirCodigo,
  trocarCodigo,
  trocarRefresh,
  revogarPorToken,
  revogarConexao,
  conexaoPeloAccess,
};
