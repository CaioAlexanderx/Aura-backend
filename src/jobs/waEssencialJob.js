// ============================================================
// AURA — job do WhatsApp no Essencial (28/11/2026)
//
// De hora em hora: marcos do teste (liberou, ligou, usou), 14 dias para quem
// assinou o Essencial e usou, fim dos 14 dias (adormece e manda o e-mail com
// os numeros) e quem subiu para o Negocio (acorda). Tudo em
// services/waEssencial. Atras de WA_SALDO_ATIVO: desligado, nao escreve nada.
// Kill switch proprio: WA_ESSENCIAL_JOB_ENABLED=false.
// ============================================================
'use strict';

const waEssencial = require('../services/waEssencial');

const TICK_MS = 60 * 60 * 1000;
let _interval = null;
let _running = false;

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
  console.log('[waEssencial] iniciado - de hora em hora (so com WA_SALDO_ATIVO ligado)');
}
function stopWaEssencialJob() { if (_interval) { clearInterval(_interval); _interval = null; } }

module.exports = { initWaEssencialJob, stopWaEssencialJob, tick, TICK_MS };
