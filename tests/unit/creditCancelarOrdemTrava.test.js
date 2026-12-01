// ============================================================
// AURA CREDITO -- ordem das travas do cancelamento (unit)
//
// Deadlock 40P01: a juncao pega a trava por cliente (advisory lock) e depois
// as linhas; o cancelamento apagava o debito (trava de linha) e so depois
// pegava a trava. Agora: le as contas dos debitos sem trava (na mesma query
// da venda), pega a trava por cliente e so entao faz o DELETE do debito.
// Venda sem carne: nenhuma query a mais e nenhuma trava.
// ============================================================
'use strict';

require('../../src/config/database');
const creditLedger = require('../../src/services/creditLedger');

const COMPANY = 'comp-0000-0000-0000-000000000001';
const CUSTOMER = 'cust-0000-0000-0000-000000000001';
const SALE = 'sale-0000-0000-0000-000000000001';
const CONTA = 'conta-000-0000-0000-000000000001';

function client(contas) {
  const query = jest.fn(async (sql) => {
    if (/FROM sales WHERE id/.test(sql)) return { rows: [{ customer_id: CUSTOMER, contas }] };
    return { rows: [] };
  });
  return { query };
}
const sqls = (c) => c.query.mock.calls.map((x) => String(x[0]));

describe('cancelCreditSale: ordem das travas', () => {
  beforeEach(() => { jest.resetAllMocks(); });

  test('com carne: trava por cliente ANTES do DELETE do debito', async () => {
    const c = client([CONTA]);
    await creditLedger.cancelCreditSale(c, { companyId: COMPANY, saleId: SALE });
    const q = sqls(c);
    const iLock = q.findIndex((s) => /pg_advisory_xact_lock/.test(s));
    const iDel = q.findIndex((s) => /DELETE FROM customer_credit_transactions/.test(s));
    expect(iLock).toBeGreaterThan(-1);
    expect(iLock).toBeLessThan(iDel);
    expect(c.query.mock.calls[iLock][1]).toEqual([COMPANY + ':' + CUSTOMER]);
  });

  test('sem carne: sem trava e a mesma contagem de queries de antes (6)', async () => {
    const c = client([]);
    await creditLedger.cancelCreditSale(c, { companyId: COMPANY, saleId: SALE });
    expect(sqls(c).some((s) => /pg_advisory_xact_lock/.test(s))).toBe(false);
    expect(c.query).toHaveBeenCalledTimes(6);
    expect(sqls(c)[1]).toMatch(/DELETE FROM customer_credit_transactions/);
  });
});
