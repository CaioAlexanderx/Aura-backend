// ============================================================
// AURA CLIENTES -- Excluir cliente com crediario (14/12/2026)
//
// Caso real: a tela so dizia "Erro ao deletar cliente" (500 da FK de
// credit_installments). A regra continua (nao exclui); a resposta passa a
// ser 409 com o motivo em `error`, que o app mostra no aviso.
//
// Banco mockado (tests/jest.setup.js), inspecionando o SQL por regex.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');

const db = require('../src/config/database');
const customersRouter = require('../src/routes/customers');
const { mensagemCrediario, MENSAGEM_HISTORICO } = require('../src/services/exclusaoDeCliente');

const CO_A = '11111111-1111-4111-8111-111111111111';
const CO_B = '22222222-2222-4222-8222-222222222222';
const CUST = '33333333-3333-4333-8333-333333333333';

const app = express();
app.use(express.json());
app.use('/companies/:id/customers', (req, res, next) => { req.user = { id: 'u1', plan: 'negocio' }; next(); });
app.use('/companies/:id/customers', customersRouter);

function pgError(code, msg) {
  const e = new Error(msg || `pg ${code}`);
  e.code = code;
  return e;
}

/** Banco falso: `credito` e o que a leitura do crediario devolve; `aoApagar` o DELETE. */
function banco({ credito, aoApagar }) {
  const sqls = [];
  db.query.mockImplementation(async (sql, params) => {
    sqls.push({ sql, params });
    if (/FROM companies\s+WHERE owner_id/.test(sql)) return { rows: [{ id: CO_A }, { id: CO_B }] };
    if (/FROM credit_installments WHERE customer_id/.test(sql)) return { rows: [credito] };
    if (/^\s*DELETE FROM customers/.test(sql)) return aoApagar();
    throw new Error('SQL inesperado: ' + sql);
  });
  return sqls;
}

beforeEach(() => {
  jest.resetAllMocks();
});

describe('mensagemCrediario', () => {
  it('com saldo: diz quanto esta em aberto', () => {
    expect(mensagemCrediario(2412.93)).toBe(
      'Este cliente ainda tem R$ 2.412,93 em aberto no crediário, por isso não pode ser excluído. '
      + 'O histórico de compras e pagamentos dele fica guardado na ficha do crediário.'
    );
  });

  it('quitado: fala do historico, sem valor', () => {
    const m = mensagemCrediario(0);
    expect(m).toMatch(/histórico no crediário/);
    expect(m).not.toMatch(/R\$/);
  });
});

describe('DELETE /customers/:cid', () => {
  it('cliente com saldo no crediario: 409 com o motivo e o saldo; nada e apagado', async () => {
    const sqls = banco({
      credito: { existe: true, parcelas: 5, saldo: '2412.93' },
      aoApagar: () => { throw new Error('nao devia apagar'); },
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: mensagemCrediario(2412.93),
      code: 'CLIENTE_TEM_CREDIARIO',
      saldo_em_aberto: 2412.93,
    });
    expect(sqls.some((q) => /DELETE FROM customers/.test(q.sql))).toBe(false);
    // Saldo so das lojas do dono.
    const leitura = sqls.find((q) => /credit_installments/.test(q.sql));
    expect(leitura.params).toEqual([CUST, [CO_A, CO_B]]);
  });

  it('crediario quitado (so historico): 409 tambem, texto sem valor', async () => {
    banco({
      credito: { existe: true, parcelas: 20, saldo: '0.00' },
      aoApagar: () => { throw new Error('nao devia apagar'); },
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CLIENTE_TEM_CREDIARIO');
    expect(res.body.error).toBe(mensagemCrediario(0));
    expect(res.body.saldo_em_aberto).toBe(0);
  });

  it('fiado sem parcela mas com saldo: 409 (o DELETE em cascata apagaria a divida)', async () => {
    banco({
      credito: { existe: true, parcelas: 0, saldo: '150.00' },
      aoApagar: () => { throw new Error('nao devia apagar'); },
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(409);
    expect(res.body.saldo_em_aberto).toBe(150);
  });

  it('sem crediario: exclui como sempre', async () => {
    banco({
      credito: { existe: true, parcelas: 0, saldo: '0' },
      aoApagar: () => ({ rows: [{ id: CUST, name: 'Cliente Teste' }] }),
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, id: CUST, name: 'Cliente Teste' });
  });

  it('outro historico preso por FK (ordem de servico, garantia...): 409 legivel', async () => {
    banco({
      credito: { existe: true, parcelas: 0, saldo: '0' },
      aoApagar: () => { throw pgError('23503', 'violates foreign key constraint'); },
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: MENSAGEM_HISTORICO, code: 'CLIENTE_TEM_HISTORICO' });
  });

  it('cliente fora das lojas do dono: 404, sem dizer se tem crediario', async () => {
    banco({
      credito: { existe: false, parcelas: 3, saldo: '99.00' },
      aoApagar: () => { throw new Error('nao devia apagar'); },
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Cliente nao encontrado' });
  });

  it('erro inesperado continua 500', async () => {
    banco({
      credito: { existe: true, parcelas: 0, saldo: '0' },
      aoApagar: () => { throw pgError('57014', 'canceling statement'); },
    });
    const res = await request(app).delete(`/companies/${CO_A}/customers/${CUST}`);
    expect(res.status).toBe(500);
  });
});
