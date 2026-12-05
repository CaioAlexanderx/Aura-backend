// ============================================================
// AURA -- Alarme diario: parcela aberta acima do saldo do crediario
//
// Criado: 07/10/2026 (incidente Valen / jackson ICL).
//
// A divergencia entre razao e parcelas cresceu de agosto a outubro sem
// ninguem ver: 36 clientes, 7 lojas, R$65 mil. Este job faz a conferencia
// todo dia e escreve no log quando encontra alguma -- uma linha por loja.
// A regra e a consulta vivem em services/credit/integrity.js.
//
// Silencio quando esta tudo certo, pelo mesmo motivo do
// creditCollectionAutoJob: job que fala todo dia treina todo mundo a
// ignorar o log. No dia em que aparecer "[creditIntegrity]", tem caso novo.
//
// Mesmo padrao dos outros jobs (setInterval + guarda de hora + trava de
// "ja rodou hoje"). 08:00 BRT: antes de as lojas abrirem. So leitura.
//
// 28/11/2026: a mesma rodada mede razao x carne x conta
// (triggerCreditContaCheck). A conta do cliente sai de uma fonte so
// (services/credit/conta.js); o log diz, por loja, onde o razao esta atras
// dos carnes e onde os carnes cobram mais do que a conta. Equipe, nunca
// lojista: so console, nada em alert_history (que a lojista le).
// ============================================================
'use strict';

const integrity = require('../services/credit/integrity');

function nowBRT() {
  return new Date(Date.now() - 3 * 3600000);
}

const brl = (n) => 'R$' + (Number(n) || 0).toFixed(2);

/**
 * Um ciclo da conferencia. @param deps {{ db, log }} -- injetavel p/ teste.
 * @returns {Promise<{customers:number, companies:number, hidden:number}|null>}
 */
async function triggerCreditIntegrityCheck({ db, log } = {}) {
  db = db || require('../config/database');
  log = log || ((m) => console.warn(m));
  try {
    const mismatches = await integrity.findLedgerMismatches(db);
    if (!mismatches.length) return { customers: 0, companies: 0, hidden: 0 };

    const lojas = integrity.summarizeByCompany(mismatches);
    const hidden = mismatches.filter((m) => m.hidden).length;
    log(`[creditIntegrity] ${mismatches.length} cliente(s) em ${lojas.length} loja(s) com parcelas abertas acima do saldo do razao (${hidden} com saldo <= 0)`);
    for (const l of lojas) {
      log(`[creditIntegrity]   ${l.company_name} (${l.company_id}): ${l.customers} cliente(s), diferenca ${brl(l.gap)}`);
    }
    return { customers: mismatches.length, companies: lojas.length, hidden };
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) return null; // schema parcial
    console.error('[creditIntegrity] fatal:', e.message);
    return null;
  }
}

/**
 * Razao x carne x conta. Mesmo contrato do de cima: silencio quando bate.
 * @returns {Promise<{customers:number, companies:number, ajuste:number, parcelas_acima:number}|null>}
 */
async function triggerCreditContaCheck({ db, log } = {}) {
  db = db || require('../config/database');
  log = log || ((m) => console.warn(m));
  try {
    const divs = await integrity.findContaDivergences(db);
    if (!divs.length) return { customers: 0, companies: 0, ajuste: 0, parcelas_acima: 0 };

    const lojas = integrity.summarizeContaByCompany(divs);
    const soma = (k) => Math.round(divs.reduce((s, d) => s + d[k], 0) * 100) / 100;
    const ajuste = soma('ajuste');
    const acima = soma('parcelas_acima');
    log(`[creditConta] ${divs.length} cliente(s) em ${lojas.length} loja(s): razao abaixo dos carnes ${brl(ajuste)}, parcelas acima da conta ${brl(acima)}`);
    for (const l of lojas) {
      log(`[creditConta]   ${l.company_name} (${l.company_id}): razao abaixo em ${l.ajuste_clientes} cliente(s) ${brl(l.ajuste)}; parcelas acima em ${l.acima_clientes} cliente(s) ${brl(l.parcelas_acima)}`);
    }
    // Um a um, so com id curto (nada de nome de cliente no log).
    for (const d of divs) {
      log(`[creditConta]     cliente ${String(d.customer_id).slice(0, 8)} loja ${String(d.company_id).slice(0, 8)}: razao ${brl(d.ledger_balance)}, conta ${brl(d.balance)}, parcelas ${brl(d.open_installments)}`);
    }
    return { customers: divs.length, companies: lojas.length, ajuste, parcelas_acima: acima };
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) return null; // schema parcial
    console.error('[creditConta] fatal:', e.message);
    return null;
  }
}

let _lastDate = null;

function tick() {
  const now = nowBRT();
  const dateStr = now.toISOString().slice(0, 10);
  // Janela 8h00-8h04 BRT; a trava por data garante 1x/dia.
  if (now.getUTCHours() === 8 && now.getUTCMinutes() < 5 && _lastDate !== dateStr) {
    _lastDate = dateStr;
    triggerCreditIntegrityCheck()
      .then(() => triggerCreditContaCheck())
      .catch((e) => console.error('[creditIntegrity] crash:', e.message));
  }
}

let _interval = null;

function initCreditIntegrityJob() {
  if (_interval) return;
  _interval = setInterval(tick, 60 * 1000);
  if (typeof _interval.unref === 'function') _interval.unref();
}

function stopCreditIntegrityJob() {
  if (_interval) { clearInterval(_interval); _interval = null; }
}

module.exports = {
  initCreditIntegrityJob, stopCreditIntegrityJob, triggerCreditIntegrityCheck, triggerCreditContaCheck,
};
