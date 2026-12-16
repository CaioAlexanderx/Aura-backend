// ============================================================
// AURA. — App da Aura no ChatGPT (MCP): configuração e constantes
// (07/12/2026, regra fechada da v1: só leitura)
//
// MCP_PUBLIC_URL   base pública do backend (sem barra no fim). As rotas do
//                  OAuth e do /mcp ficam na RAIZ deste host, fora de /api/v1.
//                  Padrão: a URL da Railway.
// OPENAI_APPS_CHALLENGE  texto que a OpenAI pede em
//                  /.well-known/openai-apps-challenge (404 quando vazio).
// APP_URL          onde mora a tela de autorização (/conectar?pedido=<id>).
// ============================================================
'use strict';

const BASE_PADRAO = 'https://aura-backend-production-f805.up.railway.app';
const APP_PADRAO = 'https://app.getaura.com.br';

function semBarraNoFim(s) {
  return String(s || '').trim().replace(/\/+$/, '');
}

function basePublica(env = process.env) {
  return semBarraNoFim(env.MCP_PUBLIC_URL) || BASE_PADRAO;
}

function urlDoApp(env = process.env) {
  return semBarraNoFim(env.APP_URL) || APP_PADRAO;
}

function urlDoRecurso(env = process.env) {
  return basePublica(env) + '/mcp';
}

function urlDosMetadadosDoRecurso(env = process.env) {
  return basePublica(env) + '/.well-known/oauth-protected-resource';
}

// Hosts aceitos no redirect_uri do registro dinâmico. O nome mostrado na tela
// vem daqui, nunca do client_name que o cliente manda.
const HOSTS_DO_REDIRECT = {
  'chatgpt.com': 'ChatGPT',
  'chat.openai.com': 'ChatGPT',
  'platform.openai.com': 'ChatGPT',
  'claude.ai': 'Claude',
  'claude.com': 'Claude',
};

const ESCOPO = 'aura.read';

const TTL = {
  PEDIDO_MS: 10 * 60 * 1000,
  CODIGO_MS: 60 * 1000,
  ACCESS_S: 60 * 60,
  REFRESH_S: 60 * 24 * 60 * 60,
};

const STATE_MAX = 2048;
const CHAMADAS_POR_MINUTO = 60;

// Período das ferramentas.
const PERIODO_PADRAO_DIAS = 30;
const PERIODO_MAX_DIAS = 366;
// Linhas por lista.
const LINHAS_MAX = 50;

module.exports = {
  basePublica,
  urlDoApp,
  urlDoRecurso,
  urlDosMetadadosDoRecurso,
  HOSTS_DO_REDIRECT,
  ESCOPO,
  TTL,
  STATE_MAX,
  CHAMADAS_POR_MINUTO,
  PERIODO_PADRAO_DIAS,
  PERIODO_MAX_DIAS,
  LINHAS_MAX,
};
