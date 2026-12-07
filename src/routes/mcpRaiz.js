// ============================================================
// AURA. — App da Aura no ChatGPT: rotas na RAIZ do host (07/12/2026)
//
// Fora de /api/v1 (o ChatGPT descobre tudo a partir de <base>/mcp):
//   GET  /.well-known/oauth-protected-resource      RFC 9728
//   GET  /.well-known/oauth-protected-resource/mcp  (mesmo documento; o
//        cliente pode buscar pelo caminho do recurso)
//   GET  /.well-known/oauth-authorization-server    RFC 8414
//   GET  /.well-known/openai-apps-challenge         texto de OPENAI_APPS_CHALLENGE
//   POST /oauth/register                            DCR, RFC 7591 (cliente público)
//   GET  /oauth/authorize                           grava o pedido e manda ao app
//   POST /oauth/token                               authorization_code | refresh_token
//   POST /oauth/revoke                              RFC 7009
//   POST /mcp                                       Streamable HTTP, Bearer obrigatório
//
// Sem CORS aberto: o ChatGPT chama servidor a servidor. Base pública e
// regras em services/mcp/config.js; servidor OAuth em services/mcp/oauth.js.
// ============================================================
'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const cfg = require('../services/mcp/config');
const oauth = require('../services/mcp/oauth');
const servidor = require('../services/mcp/servidor');
const { chaveDoCliente } = require('../middleware/limitesDeAcesso');

const router = express.Router();

const emTeste = () => process.env.NODE_ENV === 'test';

// Por IP: o registro cria linha no banco; o resto é barato mas público.
const limiteRegistro = rateLimit({
  windowMs: 60 * 60 * 1000, max: 30, keyGenerator: chaveDoCliente,
  standardHeaders: true, legacyHeaders: false, skip: emTeste,
  message: { error: 'temporarily_unavailable', error_description: 'Muitos registros. Tente de novo em 1 hora.' },
});
const limiteOAuth = rateLimit({
  windowMs: 60 * 1000, max: 120, keyGenerator: chaveDoCliente,
  standardHeaders: true, legacyHeaders: false, skip: emTeste,
  message: { error: 'temporarily_unavailable', error_description: 'Muitas requisições. Tente de novo em 1 minuto.' },
});
const limiteMcp = rateLimit({
  windowMs: 60 * 1000, max: 600, keyGenerator: chaveDoCliente,
  standardHeaders: true, legacyHeaders: false, skip: emTeste,
  message: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Muitas requisições. Tente de novo em 1 minuto.' } },
});

function semCache(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
}

// ── descoberta ──────────────────────────────────────────────────
function metadadosDoRecurso(req, res) {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    resource: cfg.urlDoRecurso(),
    authorization_servers: [cfg.basePublica()],
    scopes_supported: [cfg.ESCOPO],
    bearer_methods_supported: ['header'],
    resource_name: 'Aura',
  });
}
router.get('/.well-known/oauth-protected-resource', metadadosDoRecurso);
router.get('/.well-known/oauth-protected-resource/mcp', metadadosDoRecurso);

router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const base = cfg.basePublica();
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    response_types_supported: ['code'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [cfg.ESCOPO],
  });
});

router.get('/.well-known/openai-apps-challenge', (req, res) => {
  const valor = String(process.env.OPENAI_APPS_CHALLENGE || '').trim();
  if (!valor) return res.status(404).type('text/plain').send('Not found');
  res.set('Cache-Control', 'no-store');
  return res.type('text/plain').send(valor);
});

// ── OAuth ───────────────────────────────────────────────────────
function responderErroOAuth(res, err, onde) {
  if (err && err.oauthError) {
    semCache(res);
    return res.status(err.statusCode || 400).json({ error: err.oauthError, error_description: err.descricao || undefined });
  }
  console.error(`[mcp/oauth/${onde}]`, err && err.message);
  return res.status(500).json({ error: 'server_error', error_description: 'Erro interno. Tente de novo em instantes.' });
}

router.post('/oauth/register', limiteRegistro, async (req, res) => {
  try {
    const cliente = await oauth.registrarCliente(req.body);
    semCache(res);
    return res.status(201).json(cliente);
  } catch (err) {
    return responderErroOAuth(res, err, 'register');
  }
});

function escaparHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function paginaDeErro(res, status, mensagem) {
  semCache(res);
  return res.status(status).type('html').send(
    '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Aura</title>'
    + '<style>body{font-family:system-ui,sans-serif;background:#0f0a1f;color:#f4f1ff;display:grid;place-items:center;min-height:100vh;margin:0}'
    + 'main{max-width:420px;padding:32px;text-align:center}h1{font-size:20px}p{color:#c9c2e8;line-height:1.5}</style></head>'
    + `<body><main><h1>Não deu para conectar</h1><p>${escaparHtml(mensagem)}</p></main></body></html>`
  );
}

router.get('/oauth/authorize', limiteOAuth, async (req, res) => {
  try {
    const r = await oauth.iniciarAutorizacao(req.query);
    if (r.pagina) return paginaDeErro(res, r.pagina.status, r.pagina.mensagem);
    semCache(res);
    if (r.redirecionarErro) return res.redirect(302, r.redirecionarErro);
    return res.redirect(302, r.pedido.url);
  } catch (err) {
    console.error('[mcp/oauth/authorize]', err && err.message);
    return paginaDeErro(res, 500, 'Algo saiu errado do nosso lado. Volte ao ChatGPT e tente de novo em instantes.');
  }
});

router.post('/oauth/token', limiteOAuth, async (req, res) => {
  const p = req.body || {};
  try {
    let out;
    if (p.grant_type === 'authorization_code') out = await oauth.trocarCodigo(p);
    else if (p.grant_type === 'refresh_token') out = await oauth.trocarRefresh(p);
    else throw oauth.erroOAuth(400, 'unsupported_grant_type', 'grant_type aceito: authorization_code ou refresh_token');
    semCache(res);
    return res.json(out);
  } catch (err) {
    return responderErroOAuth(res, err, 'token');
  }
});

router.post('/oauth/revoke', limiteOAuth, async (req, res) => {
  try {
    await oauth.revogarPorToken((req.body || {}).token);
  } catch (err) {
    console.error('[mcp/oauth/revoke]', err && err.message);
  }
  semCache(res);
  return res.status(200).json({});
});

// ── MCP ─────────────────────────────────────────────────────────
function negar(res, comToken) {
  const meta = cfg.urlDosMetadadosDoRecurso();
  res.set('WWW-Authenticate', `Bearer resource_metadata="${meta}"${comToken ? ', error="invalid_token"' : ''}`);
  return res.status(401).json({
    jsonrpc: '2.0', id: null,
    error: { code: -32001, message: comToken ? 'A conexão com a Aura expirou. Conecte de novo.' : 'Conecte a Aura para continuar.' },
  });
}

async function exigirBearer(req, res, next) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
  if (!m) return negar(res, false);
  try {
    const conexao = await oauth.conexaoPeloAccess(m[1]);
    if (!conexao) return negar(res, true);
    req.mcpConexao = conexao;
    return next();
  } catch (err) {
    console.error('[mcp/auth]', err && err.message);
    return res.status(503).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Instabilidade momentânea. Tente de novo.' } });
  }
}

router.post('/mcp', limiteMcp, exigirBearer, async (req, res) => {
  try {
    await servidor.atender(req, res);
  } catch (err) {
    console.error('[mcp] erro:', err && err.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Erro interno. Tente de novo em instantes.' } });
    }
  }
});

// Sem sessão: não há fluxo SSE pendurado nem sessão para encerrar.
router.all('/mcp', limiteMcp, exigirBearer, (req, res) => {
  res.set('Allow', 'POST');
  return res.status(405).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Use POST.' } });
});

module.exports = router;
