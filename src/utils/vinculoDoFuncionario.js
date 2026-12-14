// ============================================================
// AURA. — Vínculo do funcionário (CLT x freelancer) — migration 505
//
// Sonda única, com cache de módulo (armadilha #1 do CLAUDE.md: o backend
// sobe antes da migration). "Presente" fica em cache para sempre; "ausente"
// por 60 s, para a migration aplicada com o backend no ar entrar sem restart.
//
// Sem a migration, ninguém é freelancer: todo mundo segue como CLT — o
// comportamento de antes.
// ============================================================
const db = require('../config/database');

const EMPLOYMENT_TYPES = ['clt', 'freelancer'];
const FREELANCER_PAY_UNITS = ['comissao', 'diaria', 'servico', 'hora'];
const COMMISSION_PERIODS = ['semanal', 'quinzenal', 'mensal', 'bimestral'];

let _ok = null;
let _checkedAt = 0;

async function temColunasDeVinculo() {
  if (_ok === true) return true;
  if (_ok === false && Date.now() - _checkedAt < 60000) return false;
  try {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS n
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'employees'
          AND column_name IN ('employment_type', 'commission_period', 'freelancer_pay_unit', 'freelancer_rate')`
    );
    _ok = ((rows && rows[0] && rows[0].n) || 0) === 4;
  } catch (e) {
    console.warn('[vinculo] sonda de colunas falhou (segue como CLT):', e && e.message);
    _ok = false;
  }
  _checkedAt = Date.now();
  return _ok;
}

/**
 * Trecho SQL "só CLT" para consultas de folha/encargos/eSocial.
 * Vazio quando a coluna ainda não existe (todos são CLT).
 *   alias: prefixo da tabela employees na consulta ('' ou 'e.').
 */
async function filtroSoClt(alias = '') {
  return (await temColunasDeVinculo())
    ? ` AND COALESCE(${alias}employment_type, 'clt') = 'clt'`
    : '';
}

/**
 * Roda uma consulta "só CLT" sem sonda prévia (uma ida ao banco no caminho
 * normal): tenta com o filtro de vínculo e, se a coluna ainda não existe
 * (42703, migration 505 pendente), repete sem ele. A ausência fica em cache
 * por 60 s para não pagar o erro em toda requisição.
 *   montar(filtro) -> SQL, onde filtro é '' ou " AND COALESCE(<alias>employment_type,'clt') = 'clt'"
 */
async function consultaSoClt(montar, params, alias = '') {
  const semColuna = _ok === false && Date.now() - _checkedAt < 60000;
  if (!semColuna) {
    try {
      return await db.query(montar(` AND COALESCE(${alias}employment_type, 'clt') = 'clt'`), params);
    } catch (e) {
      if (!e || e.code !== '42703') throw e;
      _ok = false; _checkedAt = Date.now();
    }
  }
  return db.query(montar(''), params);
}

function _resetCache() { _ok = null; _checkedAt = 0; }

module.exports = {
  temColunasDeVinculo,
  filtroSoClt,
  consultaSoClt,
  EMPLOYMENT_TYPES,
  FREELANCER_PAY_UNITS,
  COMMISSION_PERIODS,
  _resetCache,
};
