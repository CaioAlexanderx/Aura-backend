// ============================================================
// AURA. — Limpa segredos fiscais de um evento do Sentry (ap-54b).
//
// O certificado A1 (.pfx), a senha dele e o token do CSC nunca podem ir para
// o Sentry. Nenhuma rota os loga, mas um erro pode carregar o corpo do
// pedido, um "extra" ou um breadcrumb. Aqui:
//   - pedido para /cofre-fiscal ou /fiscal-certificate: o corpo sai inteiro;
//   - em qualquer evento, campos com nome de segredo viram "[removido]"
//     (request.data, extra, contexts, breadcrumbs[].data), em qualquer
//     profundidade.
// Puro; testes em __tests__/sync.cofreFiscal.test.js.
// ============================================================
'use strict';

const NOMES = /^(pfx|pfx_base64|pfx_enc|pfx_iv|senha|password|password_enc|certificate_password|csc|csc_token|csc_token_enc|token|cscToken|selo|ct|tag|chave_privada|private_key|privateKey)$/i;
const ROTAS = /\/(cofre-fiscal|fiscal-certificate|certificado)(\/|$|\?)/i;
const REMOVIDO = '[removido]';

function limparObjeto(valor, profundidade = 0) {
  if (!valor || typeof valor !== 'object' || profundidade > 8) return valor;
  if (Array.isArray(valor)) return valor.map((v) => limparObjeto(v, profundidade + 1));
  const saida = {};
  for (const [k, v] of Object.entries(valor)) {
    saida[k] = NOMES.test(k) ? REMOVIDO : limparObjeto(v, profundidade + 1);
  }
  return saida;
}

function limparSegredosFiscais(event) {
  if (!event || typeof event !== 'object') return event;
  const req = event.request;
  if (req) {
    const url = String(req.url || '');
    if (ROTAS.test(url)) {
      if ('data' in req) req.data = REMOVIDO;
    } else if (req.data && typeof req.data === 'object') {
      req.data = limparObjeto(req.data);
    } else if (typeof req.data === 'string' && /"(pfx|senha|password|csc_token)"/i.test(req.data)) {
      req.data = REMOVIDO;
    }
  }
  if (event.extra) event.extra = limparObjeto(event.extra);
  if (event.contexts) event.contexts = limparObjeto(event.contexts);
  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs.map((b) => (b && b.data ? { ...b, data: limparObjeto(b.data) } : b));
  }
  return event;
}

module.exports = { limparSegredosFiscais, REMOVIDO };
