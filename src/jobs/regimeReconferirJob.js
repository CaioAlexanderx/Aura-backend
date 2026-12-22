// ============================================================
// AURA. — Conferência diária do regime pendente na Receita, 05h BRT
// (F1-2 parte C, 21/12/2026)
//
// O cadastro e a troca de CNPJ marcam a empresa (companies.
// regime_reconferir_desde, migration 529) quando a Receita não respondeu a
// tempo ou veio sem o dado do Simples/MEI. Uma vez por dia este job chama
// reconferirRegimesPendentes (services/regimeReconferir) para até 10
// empresas: o cnpj.ws aceita poucas consultas por minuto e as fontes de
// reserva também têm limite.
//
// Padrão dos outros jobs diários: tick por minuto, marca do dia em memória
// antes de rodar; falhou, tenta de novo no minuto seguinte da mesma hora.
// Sem a migration 529 a função devolve { disponivel: false } e nada muda.
// Kill switch: REGIME_RECONFERIR_ENABLED=false.
// ============================================================
'use strict';

const HORA_BRT = 5;
const LIMITE = 10;

function nowBRT() {
  return new Date(Date.now() - 3 * 3600000);
}

let redis = null;
try { redis = require('../config/redis').default || require('../config/redis'); } catch (_) {}

const _feitas = new Set();

async function tick() {
  if (process.env.REGIME_RECONFERIR_ENABLED === 'false') return null;
  const brt = nowBRT();
  if (brt.getUTCHours() !== HORA_BRT) return null;
  const dia = brt.toISOString().slice(0, 10);
  if (_feitas.has(dia)) return null;
  _feitas.add(dia);
  for (const d of _feitas) if (d < dia) _feitas.delete(d);
  try {
    const { reconferirRegimesPendentes } = require('../services/regimeReconferir');
    const r = await reconferirRegimesPendentes({ db: require('../config/database'), redis, limite: LIMITE });
    if (r.disponivel === false) {
      console.log('[regimeReconferir] migration 529 pendente: nada a conferir');
    } else {
      console.log(`[regimeReconferir] ${r.vistas} vista(s): ${r.corrigidas} corrigida(s), ${r.confirmadas} confirmada(s), ${r.pendentes} pendente(s), ${r.desistidas} desistida(s), ${r.erros} erro(s)`);
    }
    return r;
  } catch (e) {
    _feitas.delete(dia);
    console.error('[regimeReconferir] falhou:', e.message);
    return null;
  }
}

let _interval = null;

function initRegimeReconferirJob() {
  if (_interval) return;
  _interval = setInterval(tick, 60 * 1000);
  console.log(`[regimeReconferir] agendador iniciado — ${String(HORA_BRT).padStart(2, '0')}h BRT, até ${LIMITE} empresas por dia`);
}

function stopRegimeReconferirJob() {
  if (_interval) { clearInterval(_interval); _interval = null; }
}

function _resetForTests() { _feitas.clear(); }

module.exports = {
  HORA_BRT,
  LIMITE,
  tick,
  initRegimeReconferirJob,
  stopRegimeReconferirJob,
  _resetForTests,
};
