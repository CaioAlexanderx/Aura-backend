'use strict';
// Troca de plano pendente (E3; services/planoPendente.js).
//
// A cada 10 minutos:
//   0. promove e libera a troca paga que o webhook nao conseguiu gravar
//      (plano_pendencias.promocao_pendente_em), seja qual for o estado;
//   1. expira a pendencia cujo Pix venceu sem pagar e o evento da Asaas nao
//      chegou (a Asaas e consultada antes: cobranca paga nunca expira);
//   2. encerra na Asaas a assinatura de pendencia morta (substituida ou
//      expirada) que o webhook ou o /subscribe nao conseguiu encerrar;
//   3. repete o cancelamento da assinatura antiga quando o plano novo ja
//      valia e a Asaas recusou o DELETE (ate la as duas cobrariam).
// Idempotente: cada passo so age em linha ainda pendente de encerramento.
//
// Nasce LIGADO: PLANO_PENDENTE_JOB_ENABLED=false e o kill switch (lido a
// cada volta). Mesmo padrao dos outros jobs (setInterval + init/stop).
const planoPendente = require('../services/planoPendente');

const INTERVALO_MS = 10 * 60 * 1000;

let _interval = null;
let _first = null;
let _running = false;

function ligado(env = process.env) {
  const v = env.PLANO_PENDENTE_JOB_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|off|no|nao|não)$/i.test(String(v).trim());
}

async function runOnce(agora = new Date(), deps = {}) {
  if (_running || !ligado()) return null;
  _running = true;
  try {
    const resumo = await planoPendente.manutencao({ agora }, deps);
    const mexeu = resumo.expiradas || resumo.promovidasPeloJob || resumo.recorrenciasRecriadas || resumo.pagasSemWebhook || resumo.mortasEncerradas || resumo.antigasCanceladas || resumo.falhas;
    if (mexeu) console.log('[planoPendente] ' + JSON.stringify(resumo));
    return resumo;
  } catch (e) {
    console.error('[planoPendente] tick crash:', e.message);
    return null;
  } finally {
    _running = false;
  }
}

function initPlanoPendenteJob() {
  if (_interval) return;
  _interval = setInterval(() => { runOnce(); }, INTERVALO_MS);
  if (_interval.unref) _interval.unref();
  _first = setTimeout(() => { runOnce(); }, 5 * 60 * 1000);
  if (_first.unref) _first.unref();
  console.log('[planoPendente] iniciado — ' + (ligado() ? 'ligado, a cada 10 min' : 'desligado (PLANO_PENDENTE_JOB_ENABLED=false)'));
}

function stopPlanoPendenteJob() {
  if (_interval) { clearInterval(_interval); _interval = null; }
  if (_first) { clearTimeout(_first); _first = null; }
}

function _resetForTests() { _running = false; }

module.exports = { initPlanoPendenteJob, stopPlanoPendenteJob, runOnce, ligado, INTERVALO_MS, _resetForTests };
