'use strict';

/** O 409 dos dois cancelamentos (POST /sales/:id/cancel e DELETE /pdv/sale/:id). */
function recusaPorDevolucaoAtiva(ativas) {
  const nums = ativas.map((a) => (a.sale_number ? '#' + a.sale_number : 'sem numero')).join(', ');
  return {
    error: 'Esta venda tem devolução ou troca registrada (' + nums + '). Cancele a devolução ou a troca primeiro.',
    code: 'SALE_HAS_ACTIVE_RETURN', returns: ativas,
  };
}

module.exports = { recusaPorDevolucaoAtiva };
