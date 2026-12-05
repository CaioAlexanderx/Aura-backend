// ============================================================
// Limite de clientes: o da empresa (companies.customer_limit) manda; sem ele,
// vale o do plano. Unico lugar que sabe esses numeros -- customers.js,
// meAggregates.js (e quem mais criar/mostrar limite de clientes) usam isto.
// Produtos e funcionarios tem limites proprios e nao passam por aqui.
// ============================================================
'use strict';

const db = require('../config/database');

function limiteDoPlano(plan) {
  switch ((plan || '').toLowerCase()) {
    case 'expansao':
    case 'personalizado': return 999999;
    case 'negocio':       return 5000;
    default:              return 1000; // essencial / trial / desconhecido
  }
}

/** customerLimit (> 0) sobrepoe o plano; senao, o do plano. */
function limiteDeClientes({ plan, customerLimit } = {}) {
  const n = Number(customerLimit);
  if (Number.isInteger(n) && n > 0) return n;
  return limiteDoPlano(plan);
}

/**
 * Limite efetivo para uma empresa ou grupo multi-CNPJ.
 * Grupo: vale a empresa principal (is_primary); sem principal no grupo, a
 * propria empresa pedida. Migration pendente (coluna ausente, 42703) = sem
 * override.
 * @param {{plan: string, companyId: string, companyIds?: string[]}} p
 */
async function limiteDeClientesDaEmpresa({ plan, companyId, companyIds }) {
  const ids = Array.from(new Set([...(companyIds || []), companyId].filter(Boolean)));
  let customerLimit = null;
  if (ids.length > 0) {
    try {
      const { rows } = await db.query(
        'SELECT id, is_primary, customer_limit FROM companies WHERE id = ANY($1)',
        [ids]
      );
      const lista = rows || [];
      const alvo = lista.find(r => r.is_primary) || lista.find(r => r.id === companyId);
      customerLimit = alvo ? alvo.customer_limit : null;
    } catch (err) {
      if (!err || err.code !== '42703') {
        console.error('[limiteDeClientes] leitura falhou:', err && err.message);
      }
    }
  }
  return limiteDeClientes({ plan, customerLimit });
}

module.exports = { limiteDeClientes, limiteDeClientesDaEmpresa, limiteDoPlano };
