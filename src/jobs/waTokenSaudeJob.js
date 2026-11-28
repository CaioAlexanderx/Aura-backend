'use strict';
// ============================================================
// AURA — saúde do token do WhatsApp (28/11/2026)
//
// Uma vez por dia testa o token de cada loja conectada (debug_token com o
// token do app; sem WA_APP_SECRET, uma leitura da própria WABA) e marca a
// que "precisa reconectar" (wa_token_invalid_at). A marca para a fila e as
// automáticas sem reservar saldo, aparece no /whatsapp/status como
// precisa_reconectar e avisa a lojista no sino UMA vez. Sai sozinha quando
// a loja reconecta.
//
// Primeira rodada 10 min depois do boot (não disputa o início do servidor).
// Kill switch: WA_TOKEN_SAUDE_ENABLED=false.
// ============================================================

const TICK_MS = 24 * 60 * 60 * 1000;
const PRIMEIRA_MS = 10 * 60 * 1000;

let _interval = null;
let _first = null;
let _running = false;

async function tick(saude = require('../services/waTokenSaude')) {
  if (_running) return null;
  _running = true;
  try {
    const r = await saude.conferirTodas();
    if (r.lojas > 0) {
      console.log(`[waTokenSaude] lojas=${r.lojas} ok=${r.ok} precisam_reconectar=${r.marcadas} sem_resposta=${r.sem_resposta}`);
    }
    return r;
  } catch (e) {
    console.error('[waTokenSaude] erro:', e && e.message);
    return null;
  } finally {
    _running = false;
  }
}

function initWaTokenSaudeJob() {
  if (_interval) return;
  if (String(process.env.WA_TOKEN_SAUDE_ENABLED || 'true') === 'false') {
    console.log('[waTokenSaude] desabilitado por WA_TOKEN_SAUDE_ENABLED=false');
    return;
  }
  _first = setTimeout(() => { tick(); }, PRIMEIRA_MS);
  if (_first.unref) _first.unref();
  _interval = setInterval(() => { tick(); }, TICK_MS);
  if (_interval.unref) _interval.unref();
  console.log('[waTokenSaude] iniciado — confere o token das lojas conectadas uma vez por dia');
}

function stopWaTokenSaudeJob() {
  if (_interval) { clearInterval(_interval); _interval = null; }
  if (_first) { clearTimeout(_first); _first = null; }
}

module.exports = { initWaTokenSaudeJob, stopWaTokenSaudeJob, tick };
