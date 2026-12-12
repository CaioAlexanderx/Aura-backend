// ============================================================
// AURA. — appMode: por onde o cliente abriu o painel
//
// Criado: 22/09/2026 (PWA Fase 2)
//
// O front manda X-Aura-App: standalone quando o painel foi aberto pelo
// ícone do app instalado (display-mode: standalone). Aqui o valor vira um
// dos que a coluna refresh_tokens.app_mode aceita, ou null. Qualquer
// coisa fora da lista é ignorada: cabeçalho é entrada do cliente.
//
// 12/12/2026 (ap-23b): app da Aura para PC (Electron). Ele serve o painel
// pelo endereço próprio app://aura, então toda requisição dele chega com
// Origin: app://aura, e ele se identifica com X-Aura-App: desktop/<versão>
// (o mesmo cabeçalho do contrato de sync, docs/CONTRACT_SYNC_OFFLINE.md
// seção 1). Qualquer um dos dois vira app_mode 'desktop'. Sem migration:
// app_mode é VARCHAR(20) sem CHECK.
// ============================================================
'use strict';

const VALORES = new Set(['standalone', 'browser', 'desktop']);

// O endereço do app para PC. Exatamente esta string: sem curinga, sem
// 'null', sem file://. Usada também pelo CORS (src/app.js).
const ORIGEM_DO_APP_DESKTOP = 'app://aura';

// desktop ou desktop/<versão> (1.4.0, 1.4.0-beta.2...). Versão curta e só
// com caracteres de versão: o resto é lixo e vira null.
const RE_DESKTOP = /^desktop(\/[0-9a-z][0-9a-z.+-]{0,31})?$/;

/**
 * @param {unknown} valor o cabeçalho X-Aura-App como veio
 * @returns {'standalone'|'browser'|'desktop'|null}
 */
function appModeDoCabecalho(valor) {
  if (typeof valor !== 'string') return null;
  const v = valor.trim().toLowerCase();
  if (v === 'standalone' || v === 'browser') return v;
  if (RE_DESKTOP.test(v)) return 'desktop';
  return null;
}

/**
 * appMode da requisição inteira: o cabeçalho X-Aura-App e, se ele não veio
 * (ou veio estranho), a Origin do app para PC. Uma página na web não
 * consegue mandar Origin: app://aura pelo navegador.
 * @param {{ headers?: object }} req
 * @returns {'standalone'|'browser'|'desktop'|null}
 */
function appModeDaRequisicao(req) {
  const h = (req && req.headers) || {};
  const doCabecalho = appModeDoCabecalho(h['x-aura-app']);
  if (doCabecalho) return doCabecalho;
  if (h.origin === ORIGEM_DO_APP_DESKTOP) return 'desktop';
  return null;
}

/** App instalado (PWA no celular ou app para PC): sessão deslizante. */
function ehAppInstalado(appMode) {
  return appMode === 'standalone' || appMode === 'desktop';
}

module.exports = {
  appModeDoCabecalho,
  appModeDaRequisicao,
  ehAppInstalado,
  ORIGEM_DO_APP_DESKTOP,
  VALORES_DE_APP_MODE: VALORES,
};
