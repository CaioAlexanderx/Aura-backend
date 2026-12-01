// ============================================================
// AURA — job do WhatsApp no Essencial (28/11/2026)
//
// De hora em hora (e uma rodada 2 a 5 min depois do boot): marcos do teste (liberou, ligou, usou), 15 dias para todo
// assinante do Essencial (uma vez por empresa), fim dos 15 dias (adormece e manda o e-mail com
// os numeros) e quem subiu para o Negocio (acorda). Tudo em
// services/waEssencial. Atras de WA_SALDO_ATIVO e da trava propria
// WA_ESSENCIAL_14D_LIGADO (desligada por padrao; so empresa sandbox roda).
// Kill switch proprio: WA_ESSENCIAL_JOB_ENABLED=false.
// ============================================================
'use strict';

const waEssencial = require('../services/waEssencial');

const TICK_MS = 60 * 60 * 1000;
let _interval = null;
let _first = null;
let _running = false;

// Primeira rodada 2 a 5 min depois do boot (como o bannerIndicacaoTrialJob): cada
// deploy zera o setInterval de 1 h, e quem assina antes do tick perderia os 15 dias.
const PRIMEIRA_MIN_MS = 2 * 60 * 1000;
const PRIMEIRA_MAX_MS = 5 * 60 * 1000;
function atrasoDaPrimeira(rand = Math.random) {
  return PRIMEIRA_MIN_MS + Math.floor(rand() * (PRIMEIRA_MAX_MS - PRIMEIRA_MIN_MS));
}

async function tick() {
  if (_running) return null;
  _running = true;
  try {
    const r = await waEssencial.tick();
    if (r && !r.desligado) console.log('[waEssencial] tick', JSON.stringify(r));
    return r;
  } catch (e) {
    console.error('[waEssencial] tick falhou:', e.code || '', e.message);
    return null;
  } finally {
    _running = false;
  }
}

function initWaEssencialJob() {
  if (_interval) return;
  if (String(process.env.WA_ESSENCIAL_JOB_ENABLED || 'true') === 'false') {
    console.log('[waEssencial] desabilitado por WA_ESSENCIAL_JOB_ENABLED=false');
    return;
  }
  _interval = setInterval(tick, TICK_MS);
  if (_interval.unref) _interval.unref();
  _first = setTimeout(tick, atrasoDaPrimeira());
  if (_first.unref) _first.unref();
  console.log('[waEssencial] iniciado - de hora em hora (so com WA_SALDO_ATIVO ligado)');
}
function stopWaEssencialJob() {
  if (_interval) { clearInterval(_interval); _interval = null; }
  if (_first) { clearTimeout(_first); _first = null; }
}

module.exports = { initWaEssencialJob, stopWaEssencialJob, tick, TICK_MS, atrasoDaPrimeira, PRIMEIRA_MIN_MS, PRIMEIRA_MAX_MS };
