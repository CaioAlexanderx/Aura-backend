// ============================================================
// AURA CRÉDITO — alarme diário de parcela aberta acima do saldo
// (sem banco, 07/10/2026)
//
// O job só pode falar quando há caso: silêncio é o estado normal, e uma
// linha "[creditIntegrity]" no log tem que significar divergência nova.
// A consulta em si é exercida com Postgres real em
// credito.parcelaAbertaSemSaldo.banco.test.js.
// ============================================================
'use strict';

const { triggerCreditIntegrityCheck } = require('../src/jobs/creditIntegrityJob');
const { summarizeByCompany } = require('../src/services/credit/integrity');

const linha = (company, customer, open, balance) => ({
  company_id: company, company_name: 'Loja ' + company,
  customer_id: customer, customer_name: 'Cliente ' + customer,
  open_installments: String(open), open_count: '1',
  balance: String(balance), gap: String(open - balance),
});

describe('triggerCreditIntegrityCheck', () => {
  test('sem divergência: não escreve nada no log', async () => {
    const log = jest.fn();
    const r = await triggerCreditIntegrityCheck({ db: { query: async () => ({ rows: [] }) }, log });
    expect(r).toEqual({ customers: 0, companies: 0, hidden: 0 });
    expect(log).not.toHaveBeenCalled();
  });

  test('com divergência: um resumo e uma linha por loja, a maior primeiro', async () => {
    const log = jest.fn();
    const db = {
      query: async () => ({
        rows: [
          linha('a', '1', 4770, -140),
          linha('b', '2', 25000, 0),
          linha('a', '3', 734, 500),
        ],
      }),
    };
    const r = await triggerCreditIntegrityCheck({ db, log });

    expect(r).toEqual({ customers: 3, companies: 2, hidden: 2 });
    expect(log).toHaveBeenCalledTimes(3);
    expect(log.mock.calls[0][0]).toContain('3 cliente(s) em 2 loja(s)');
    expect(log.mock.calls[0][0]).toContain('2 com saldo <= 0');
    expect(log.mock.calls[1][0]).toContain('Loja b');
    expect(log.mock.calls[1][0]).toContain('R$25000.00');
    expect(log.mock.calls[2][0]).toContain('Loja a');
    expect(log.mock.calls[2][0]).toContain('2 cliente(s), diferenca R$5144.00');
  });

  test('schema parcial (42P01/42703) não vira erro no log', async () => {
    const log = jest.fn();
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const db = { query: async () => { const e = new Error('nao existe'); e.code = '42P01'; throw e; } };
      expect(await triggerCreditIntegrityCheck({ db, log })).toBeNull();
      expect(log).not.toHaveBeenCalled();
      expect(erro).not.toHaveBeenCalled();
    } finally {
      erro.mockRestore();
    }
  });
});

describe('summarizeByCompany', () => {
  test('soma por loja sem acumular erro de centavo', () => {
    const lojas = summarizeByCompany([
      { company_id: 'a', company_name: 'A', gap: 0.1, hidden: false },
      { company_id: 'a', company_name: 'A', gap: 0.2, hidden: true },
    ]);
    expect(lojas).toEqual([{ company_id: 'a', company_name: 'A', customers: 2, hidden: 1, gap: 0.3 }]);
  });
});

// 28/11/2026: razão x carnê x conta (services/credit/integrity.js).
describe('triggerCreditContaCheck', () => {
  const { triggerCreditContaCheck } = require('../src/jobs/creditIntegrityJob');
  const div = (company, customer, ledger, balance, open) => ({
    company_id: company, company_name: 'Loja ' + company, customer_id: customer,
    ledger_balance: String(ledger), balance: String(balance), open_installments: String(open),
    ajuste: String(balance - ledger), parcelas_acima: String(open - balance),
  });

  test('sem divergência: silêncio', async () => {
    const log = jest.fn();
    const r = await triggerCreditContaCheck({ db: { query: async () => ({ rows: [] }) }, log });
    expect(r).toEqual({ customers: 0, companies: 0, ajuste: 0, parcelas_acima: 0 });
    expect(log).not.toHaveBeenCalled();
  });

  test('um resumo, uma linha por loja e uma por cliente', async () => {
    const log = jest.fn();
    const db = { query: async () => ({ rows: [
      div('a', '1', 500, 650, 650),        // razão atrás dos carnês
      div('a', '2', 200, 200, 300),  // parcelas acima da conta
      div('b', '3', 0, 1000, 1000),
    ] }) };
    const r = await triggerCreditContaCheck({ db, log });
    expect(r).toEqual({ customers: 3, companies: 2, ajuste: 1150, parcelas_acima: 100 });
    expect(log).toHaveBeenCalledTimes(6); // resumo, 2 lojas e 3 clientes, um a um
    expect(log.mock.calls[0][0]).toContain('[creditConta] 3 cliente(s) em 2 loja(s)');
    expect(log.mock.calls[1][0]).toContain('Loja b');
    expect(log.mock.calls[2][0]).toContain('razao abaixo em 1 cliente(s) R$150.00; parcelas acima em 1 cliente(s) R$100.00');
    expect(log.mock.calls[4][0]).toContain('cliente 2 loja a: razao R$200.00, conta R$200.00, parcelas R$300.00');
  });

  test('schema parcial não vira erro', async () => {
    const log = jest.fn();
    const db = { query: async () => { const e = new Error('x'); e.code = '42P01'; throw e; } };
    expect(await triggerCreditContaCheck({ db, log })).toBeNull();
  });
});
