// ============================================================
// AURA. — Vale-presente: os caminhos que não conheciam o vale — Postgres real
//
// Revisão independente de 22/12/2026: produtos e lançamento da venda pelo
// Financeiro, devolução do crediário que volta inteira ao vale, o segundo
// cancelamento (DELETE /pdv/sale/:id) e a troca pedida pela tela antiga.
// Cada bloco confere também a venda comum, sem vale: nada muda nela.
// Tudo dentro de UMA transação revertida no fim. Dados fictícios.
// ============================================================
'use strict';

const { v4: uuid } = require('uuid');

const mockDono = uuid();
jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: mockDono, role: 'client' }; req.companyRole = 'owner'; next(); },
  requireCompanyAccess: () => (_req, _res, next) => next(),
  requirePlan: () => (_req, _res, next) => next(),
  requireRole: () => (_req, _res, next) => next(),
}));
jest.mock('../src/config/database', () => {
  const query = jest.fn();
  return { query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() };
});

const express = require('express');
const request = require('supertest');
const { abrir } = require('./helpers/bancoRevertido');
const { criarColunasDeProducao } = require('./helpers/colunasDeProducao');
const db = require('../src/config/database');
const nfseAutomatica = require('../src/services/nfseAutomatica');
const vale = require('../src/services/valePresente');
const { pagamentosDaNota, tPagDaForma } = require('../src/services/formaDaNota');
const { resultadoDoPeriodo } = require('../src/services/resultadoDoPeriodo');

jest.setTimeout(60000);

const FRASE = 'Esta venda tem vale-presente, então os produtos, a forma de pagamento e o cliente ficam como estão. Para corrigir, cancele a venda e faça de novo.';
const RECUSA = [409, 'GIFT_CARD_SALE', FRASE];
const loja = uuid(); const A = uuid(); const B = uuid(); const cliente = uuid(); const vendedora = uuid();
let banco; let app;
const q = (sql, params) => banco.q(sql, params);
const c = `/c/${loja}`;

beforeAll(async () => {
  for (const m of ['log', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  banco = await abrir(db);
  await criarColunasDeProducao(banco.q);
  jest.spyOn(nfseAutomatica, 'aoFinalizarVenda').mockReturnValue(false);
  vale._resetCache();
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [mockDono, `fx-${mockDono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings) VALUES ($1,$2,'Loja Centro Ltda','Loja Centro','essencial','{"crediario_enabled":true}')`, [loja, mockDono]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1,$3,'Blusa',60,20,500), ($2,$3,'Cinto',40,10,500)`, [A, B, loja]);
  await q(`INSERT INTO customers (id, company_id, name, phone) VALUES ($1,$2,'Cliente Teste','11900000001')`, [cliente, loja]);
  await q(`INSERT INTO employees (id, company_id, name, total_sales, total_revenue) VALUES ($1,$2,'Vendedora Teste',5,500)`, [vendedora, loja]);
  app = express();
  app.use(express.json());
  app.use('/c/:id', require('../src/middleware/auth').requireAuth);
  app.use('/c/:id/pdv', require('../src/routes/pdv'));
  app.use('/c/:id/sales', require('../src/routes/sales'));
  app.use('/c/:id/credit', require('../src/routes/creditRefund'));
  app.use('/c/:id', require('../src/routes/transactionSale'));
  app.use('/c/:id/transactions', require('../src/routes/transactions'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
});
afterAll(async () => { if (banco) await banco.fechar(); });

const item = (id, preco) => ({ product_id: id, quantity: 1, unit_price: preco });
const usar = (codigo, value) => ({ method: 'vale_presente', value, codigo });
async function vender(corpo) {
  const r = await request(app).post(`${c}/pdv/sale`).send(corpo);
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return r.body;
}
async function novoVale(valor, mais = {}) {
  const b = await vender({ items: [], vales_presente: [{ valor }], payments: [{ method: 'dinheiro', value: valor }], ...mais });
  return { saleId: b.sale.id, codigo: b.vale_presente.vendidos[0].codigo };
}
const saldo = async (codigo) => Number((await q(
  `SELECT SUM(m.valor) AS s FROM vale_presente_movimentos m JOIN vales_presente v ON v.id = m.vale_id WHERE v.codigo = $1`,
  [codigo.replace(/^VP-|-/g, '')]))[0].s);
const itensDe = (id) => q('SELECT id, product_id, total_price::float AS valor FROM sale_items WHERE sale_id = $1 ORDER BY total_price DESC', [id]);
const lancamento = async (id, prefixo = 'pdv-sale-') => (await q('SELECT * FROM transactions WHERE company_id = $1 AND idempotency_key = $2', [loja, prefixo + id]))[0];
/** Tudo o que as rotas poderiam ter mexido. */
const foto = async (id) => JSON.stringify([
  await q('SELECT status, type, total_amount, payment_method, created_at FROM sales WHERE id = $1', [id]),
  await q('SELECT * FROM sale_items WHERE sale_id = $1 ORDER BY id', [id]),
  await q('SELECT method, amount FROM sale_payments WHERE sale_id = $1 ORDER BY id', [id]),
  await q(`SELECT id, amount, type, status, payment_method, description FROM transactions WHERE company_id = $1 AND idempotency_key LIKE '%' || $2 || '%' ORDER BY id`, [loja, id]),
  await q('SELECT id, stock_qty FROM products WHERE company_id = $1 ORDER BY id', [loja]),
  await q('SELECT vale_id, tipo, valor FROM vale_presente_movimentos WHERE company_id = $1 ORDER BY id', [loja]),
]);

describe('Financeiro: a venda com vale-presente não se mexe pelo lançamento', () => {
  /** As três vendas com vale: toda no vale, mista (vendeu um vale) e no crediário. */
  async function comVale() {
    const v1 = await novoVale(100); const v2 = await novoVale(60);
    const noVale = await vender({ items: [item(A, 60), item(B, 40)], payments: [usar(v1.codigo, 100)] });
    const mista = await vender({ items: [item(A, 60)], vales_presente: [{ valor: 100 }], payments: [{ method: 'pix', value: 160 }] });
    const crediario = await vender({
      items: [item(A, 60), item(B, 40)], customer_id: cliente, credit_amount: 40, credit_installments: 1,
      payments: [usar(v2.codigo, 60), { method: 'crediario', value: 40 }],
    });
    return [
      [noVale.sale.id, await lancamento(noVale.sale.id)], [mista.sale.id, await lancamento(mista.sale.id)],
      [crediario.sale.id, await lancamento(crediario.sale.id, 'pdv-credit-receivable-')],
    ];
  }

  test('tirar produto: 409 e nada muda (saldo, estoque, receita e situação da venda)', async () => {
    for (const [venda, tx] of await comVale()) {
      const antes = await foto(venda);
      for (const i of await itensDe(venda)) {
        const r = await request(app).delete(`${c}/transactions/${tx.id}/sale-items/${i.id}`);
        expect([r.status, r.body.code, r.body.error]).toEqual(RECUSA);
      }
      expect(await foto(venda)).toBe(antes);
    }
  });

  test('somar produto: 409 e nada muda', async () => {
    for (const [venda, tx] of (await comVale()).slice(0, 2)) {
      const antes = await foto(venda);
      const r = await request(app).post(`${c}/transactions/${tx.id}/sale-items`).send({ product_id: B, quantity: 1, unit_price: 40 });
      expect([r.status, r.body.code, r.body.error]).toEqual(RECUSA);
      expect(await foto(venda)).toBe(antes);
    }
  });

  test('sale-details traz vale_presente (o bloco do detalhe da venda) só na venda com vale', async () => {
    for (const [venda, tx] of await comVale()) {
      const r = await request(app).get(`${c}/transactions/${tx.id}/sale-details`);
      const d = await request(app).get(`${c}/sales/${venda}`);
      expect([r.status, d.status]).toEqual([200, 200]);
      expect(r.body.vale_presente).toBeTruthy();
      expect(r.body.vale_presente).toEqual(d.body.vale_presente || d.body.sale.vale_presente);
    }
    const comum = await vender({ items: [item(A, 60)], payment_method: 'pix' });
    const r = await request(app).get(`${c}/transactions/${(await lancamento(comum.sale.id)).id}/sale-details`);
    expect([r.status, r.body.has_sale, 'vale_presente' in r.body]).toEqual([200, true, false]);
  });

  test('PATCH de valor, forma, situação ou tipo e DELETE do lançamento: 409 e nada muda', async () => {
    for (const [venda, tx] of (await comVale()).slice(0, 2)) {
      const antes = await foto(venda);
      for (const corpo of [
        { amount: 10 }, { payment_method: 'cash' }, { status: 'pending' }, { type: 'expense' },
        { status: 'confirmed', paid_amount: 10 }, { amount: 'abc' }, { due_date: '2026-01-15' }, { due_date: null }, { status: 'confirmed', paid_at: '2026-01-15' }, { description: 'x', payment_method: 'debit' },
      ]) {
        const r = await request(app).patch(`${c}/transactions/${tx.id}`).send(corpo);
        expect([corpo, r.status, r.body.code, r.body.error]).toEqual([corpo, ...RECUSA]);
      }
      const d = await request(app).delete(`${c}/transactions/${tx.id}`);
      expect([d.status, d.body.code, d.body.error]).toEqual(RECUSA);
      expect(await foto(venda)).toBe(antes);
    }
  });

  test('descrição, categoria e observação continuam editáveis, mesmo com o modal mandando o resto igual', async () => {
    const [, [venda, tx]] = await comVale();
    const dia = (await q(`SELECT to_char(due_date, 'YYYY-MM-DD') AS d FROM transactions WHERE id = $1`, [tx.id]))[0].d;
    const vendaAntes = await q('SELECT payment_method, total_amount, created_at FROM sales WHERE id = $1', [venda]);
    // um campo sozinho, igual ao gravado: não é recusado e nada muda
    for (const corpo of [{ amount: 60 }, { payment_method: 'pix' }, { payment_method: null }, { due_date: dia }, { type: 'income' }, { status: 'confirmed', paid_at: dia }]) {
      const igual = await request(app).patch(`${c}/transactions/${tx.id}`).send(corpo);
      expect([corpo, igual.status, igual.body.error]).toEqual([corpo, 200, undefined]);
      expect({ ...(await lancamento(venda)), updated_at: null }).toEqual({ ...tx, updated_at: null });
    }
    const r = await request(app).patch(`${c}/transactions/${tx.id}`).send({
      description: 'Venda do balcão', notes: 'obs', category: 'Outras receitas',
      amount: Number(tx.amount), type: tx.type, status: tx.status, payment_method: 'pix', due_date: dia,
    });
    expect([r.status, r.body.error]).toEqual([200, undefined]);
    expect(await lancamento(venda)).toMatchObject({ description: 'Venda do balcão', notes: 'obs', category: 'Outras receitas', amount: tx.amount, payment_method: tx.payment_method });
    expect(await q('SELECT payment_method, total_amount, created_at FROM sales WHERE id = $1', [venda])).toEqual(vendaAntes);
  });

  test('venda comum: somar, tirar, editar e apagar seguem como sempre', async () => {
    const s = (await vender({ items: [item(A, 60)], payment_method: 'pix' })).sale.id;
    const tx = await lancamento(s);
    const total = async () => Number((await q('SELECT total_amount FROM sales WHERE id = $1', [s]))[0].total_amount);
    const mais = await request(app).post(`${c}/transactions/${tx.id}/sale-items`).send({ product_id: B, quantity: 1, unit_price: 40 });
    expect([mais.status, await total(), Number((await lancamento(s)).amount)]).toEqual([201, 100, 100]);
    const cinto = (await itensDe(s)).find((i) => i.product_id === B);
    const menos = await request(app).delete(`${c}/transactions/${tx.id}/sale-items/${cinto.id}`);
    expect([menos.status, await total(), Number((await lancamento(s)).amount)]).toEqual([200, 60, 60]);
    const p = await request(app).patch(`${c}/transactions/${tx.id}`).send({ amount: 55, payment_method: 'cash' });
    expect([p.status, Number(p.body.amount), p.body.payment_method]).toEqual([200, 55, 'cash']);
    expect((await q('SELECT payment_method FROM sales WHERE id = $1', [s]))[0].payment_method).toBe('dinheiro');
    expect((await q('SELECT method FROM sale_payments WHERE sale_id = $1', [s]))[0].method).toBe('dinheiro');
    const d = await request(app).delete(`${c}/transactions/${tx.id}`);
    expect([d.status, d.body.deleted]).toEqual([200, true]);
  });

  test('"Editar venda" responde com o mesmo código e a mesma frase', async () => {
    const [[venda]] = await comVale();
    const r = await request(app).patch(`${c}/sales/${venda}`).send({ payments: [{ method: 'pix', amount: 100 }] });
    expect([r.status, r.body.code, r.body.error]).toEqual(RECUSA);
  });

  test('vendeu um vale que já foi usado: mesmo código, e a frase não manda cancelar', async () => {
    const usado = [409, 'GIFT_CARD_SALE', 'O vale-presente desta venda já foi usado, então ela fica como está.'];
    const m = await vender({ items: [item(A, 60)], vales_presente: [{ valor: 100 }], payments: [{ method: 'pix', value: 160 }] });
    const s = m.sale.id; const tx = await lancamento(s); const [i] = await itensDe(s);
    const todas = () => [
      () => request(app).patch(`${c}/sales/${s}`).send({ payments: [{ method: 'dinheiro', amount: 60 }] }),
      () => request(app).delete(`${c}/transactions/${tx.id}/sale-items/${i.id}`),
      () => request(app).post(`${c}/transactions/${tx.id}/sale-items`).send({ product_id: B, quantity: 1, unit_price: 40 }),
      () => request(app).patch(`${c}/transactions/${tx.id}`).send({ amount: 10 }),
      () => request(app).delete(`${c}/transactions/${tx.id}`),
    ];
    const conferir = async (esperado) => {
      for (const chamada of todas()) { const r = await chamada(); expect([r.status, r.body.code, r.body.error]).toEqual(esperado); }
    };
    const antes = await foto(s);
    await conferir(RECUSA); // saldo intacto: ainda dá para cancelar
    const compra = await vender({ items: [item(B, 40)], payments: [usar(m.vale_presente.vendidos[0].codigo, 40)] });
    await conferir(usado);
    expect((await request(app).post(`${c}/sales/${s}/cancel`).send({ reason: 'x' })).body.code).toBe('VALE_JA_USADO');
    // a compra com o vale foi cancelada: o saldo voltou, e a venda do vale se cancela de novo
    expect((await request(app).post(`${c}/sales/${compra.sale.id}/cancel`).send({ reason: 'x' })).status).toBe(200);
    await conferir(RECUSA);
    expect(JSON.parse(await foto(s)).slice(0, 4)).toEqual(JSON.parse(antes).slice(0, 4));
    expect((await request(app).post(`${c}/sales/${s}/cancel`).send({ reason: 'x' })).status).toBe(200);
  });
});

describe('crediário: devolver o que foi pago com o vale', () => {
  const comprar = async () => {
    const v = await novoVale(100);
    const s = (await vender({
      items: [item(A, 60), item(B, 40)], customer_id: cliente, credit_amount: 40, credit_installments: 2,
      payments: [usar(v.codigo, 60), { method: 'crediario', value: 40 }],
    })).sale.id;
    // o app cria as parcelas logo depois da venda
    for (const n of [1, 2]) {
      await q(`INSERT INTO credit_installments (company_id, customer_id, sale_id, installment_number, total_installments, amount_due, due_date, status)
               VALUES ($1, $2, $3, $4, 2, 20, CURRENT_DATE + 30 * $4::int, 'pending')`, [loja, cliente, s, n]);
    }
    const is = await itensDe(s);
    return { v, s, devolver: (p) => request(app).post(`${c}/credit/sales/${s}/refund`).send({ items: [{ sale_item_id: is.find((i) => i.product_id === p).id, quantity: 1 }] }) };
  };
  const parcelas = (s) => q('SELECT status, amount_due::float AS deve FROM credit_installments WHERE sale_id = $1', [s]);
  const razao = (s) => q(`SELECT type, amount::float AS valor FROM customer_credit_transactions WHERE sale_id = $1 ORDER BY created_at, type`, [s]);
  const deve = async () => Number((await q('SELECT COALESCE(SUM(balance), 0) AS b FROM customer_credit_balances WHERE customer_id = $1', [cliente]))[0].b);

  test('R$ 60 no vale e R$ 40 no crediário: as duas peças voltam, em qualquer ordem', async () => {
    for (const ordem of [[B, A], [A, B]]) {
      const inicio = await deve();
      const { v, s, devolver } = await comprar();
      expect([await saldo(v.codigo), await deve()]).toEqual([40, inicio + 40]);
      const um = await devolver(ordem[0]);
      expect([um.status, um.body.refund_value]).toEqual([201, 40]);
      const dois = await devolver(ordem[1]);
      expect([dois.status, dois.body.error, dois.body.refund_value, dois.body.credit_generated]).toEqual([201, undefined, 0, 0]);
      expect(dois.body.abated_installments).toEqual([]);
      const devolvido = ordem[1] === A ? 60 : 40;
      expect(dois.body.vale_presente.devolvidos).toMatchObject([{ codigo: v.codigo, devolvido, saldo: 100 }]);
      expect([await saldo(v.codigo), await deve()]).toEqual([100, inicio]);
      expect(await parcelas(s)).toEqual([{ status: 'cancelled', deve: 20 }, { status: 'cancelled', deve: 20 }]);
      // o razão tem um 'refund' só: nada de linha zerada
      expect(await razao(s)).toEqual([{ type: 'debit', valor: 40 }, { type: 'refund', valor: 40 }]);
      // desfazer a que voltou só ao vale: saldo sai, dívida fica onde estava
      const c2 = await request(app).post(`${c}/sales/${dois.body.devolucao_sale_id}/cancel`).send({ reason: 'x' });
      expect([c2.status, c2.body.error, await saldo(v.codigo), await deve()]).toEqual([200, undefined, 100 - devolvido, inicio]);
      expect((await devolver(ordem[1])).status).toBe(201);
      expect(await saldo(v.codigo)).toBe(100);
    }
  });

  test('R$ 100 no vale e R$ 100 no crediário, devolvida inteira: R$ 200 uma vez só, metade em cada lugar', async () => {
    const v = await novoVale(100);
    const s = (await vender({
      items: [item(A, 200)], customer_id: cliente, credit_amount: 100, credit_installments: 1,
      payments: [usar(v.codigo, 100), { method: 'crediario', value: 100 }],
    })).sale.id;
    const [i] = await itensDe(s);
    const somas = async () => (await q(
      `SELECT (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE company_id = $1 AND category = 'Troca - Devolucao')::float AS lancado,
              (SELECT COALESCE(SUM(-total_amount), 0) FROM sales WHERE company_id = $1 AND type = 'devolucao' AND status <> 'cancelled')::float AS devolvido`, [loja]))[0];
    const hoje = (await q(`SELECT to_char(now() AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS d`))[0].d;
    const faturamento = async () => (await resultadoDoPeriodo({ empresas: [loja], de: hoje, ate: hoje, client: db })).faturamento;
    const [antes, faturou] = [await somas(), await faturamento()];
    const r = await request(app).post(`${c}/credit/sales/${s}/refund`).send({ items: [{ sale_item_id: i.id, quantity: 1 }] });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    const depois = await somas();
    expect([depois.lancado - antes.lancado, depois.devolvido - antes.devolvido]).toEqual([100, 100]);
    // o Faturamento cai os R$ 200 da peça, uma vez só
    expect(faturou - (await faturamento())).toBeCloseTo(200, 2);
    expect(await q(`SELECT type, total_amount::float AS total FROM sales WHERE exchange_of_sale_id = $1`, [s])).toEqual([{ type: 'devolucao', total: -100 }]);
    expect(await q(`SELECT amount::float AS valor, idempotency_key AS chave FROM transactions WHERE company_id = $1 AND idempotency_key LIKE '%' || $2 || '%'`, [loja, r.body.devolucao_sale_id]))
      .toEqual([{ valor: 100, chave: 'pdv-vale-devolucao-' + r.body.devolucao_sale_id }]);
  });

  test('sem vale, a devolução que resulta em zero segue recusada', async () => {
    const s = (await vender({
      items: [item(A, 60), item(B, 40)], customer_id: cliente, credit_amount: 40, credit_installments: 1,
      payments: [{ method: 'pix', value: 60 }, { method: 'crediario', value: 40 }],
    })).sale.id;
    const is = await itensDe(s);
    const devolver = (i) => request(app).post(`${c}/credit/sales/${s}/refund`).send({ items: [{ sale_item_id: i.id, quantity: 1 }] });
    expect((await devolver(is[1])).status).toBe(201);
    const r = await devolver(is[0]);
    expect([r.status, r.body.error]).toEqual([400, 'Valor de devolucao resultou em zero']);
  });
});

describe('a parte do vale para a nota (sem payments[] no corpo)', () => {
  test('uma linha vale_presente que fecha o total com sale_payments; devolver depois não muda; sem vale, []', async () => {
    const naNota = (saleId) => vale.pagamentoDaVendaNoVale(db, { saleId });
    const v = await novoVale(100); const w = await novoVale(30);
    const s = (await vender({ items: [item(A, 60), item(B, 40)], payments: [usar(v.codigo, 40), usar(w.codigo, 30), { method: 'pix', value: 30 }] })).sale.id;
    const novo = await q('SELECT method, amount::float AS value FROM sale_payments WHERE sale_id = $1', [s]);
    expect([novo, await naNota(s)]).toEqual([[{ method: 'pix', value: 30 }], [{ method: 'vale_presente', value: 70 }]]);
    const is = await itensDe(s);
    const t = await request(app).post(`${c}/pdv/troca`).send({
      original_sale_ids: [s], nfce_strategy: 'none', new_items: [], refund_splits: [],
      returned_items: [{ original_sale_id: s, original_sale_item_id: is[1].id, product_id: B, quantity: 1, unit_price: 40 }],
    });
    expect([t.status, t.body.error, await naNota(s), await naNota(t.body.sale.id)]).toEqual([201, undefined, [{ method: 'vale_presente', value: 70 }], []]);
    // vender um vale não é pagar com ele; venda comum e cancelada: nada
    expect(await naNota(v.saleId)).toEqual([]);
    expect(await naNota((await vender({ items: [item(A, 60)], payment_method: 'pix' })).sale.id)).toEqual([]);
    const x = await novoVale(60); const y = (await vender({ items: [item(A, 60)], payments: [usar(x.codigo, 60)] })).sale.id;
    expect(await naNota(y)).toEqual([{ method: 'vale_presente', value: 60 }]);
    expect((await request(app).post(`${c}/sales/${y}/cancel`).send({ reason: 'x' })).status).toBe(200);
    expect(await naNota(y)).toEqual([]);
  });

  test('nota emitida depois, sem a lista: vale em 12 e o resto na forma de verdade', async () => {
    const lista = async (sale, totalNota) => (await pagamentosDaNota(db, { companyId: loja, saleId: sale.sale.id, formaDoCorpo: 'dinheiro', totalNota }))
      .map((p) => [tPagDaForma(p.method), p.value]);
    const v = await novoVale(500);
    // parte no vale, parte no Pix
    const pix = await vender({ items: [item(A, 60), item(B, 40)], payments: [usar(v.codigo, 70), { method: 'pix', value: 30 }] });
    expect(await lista(pix, 100)).toEqual([['17', 30], ['12', 70]]);
    // só metade da venda vai na nota (o resto é serviço): na proporção
    expect(await lista(pix, 50)).toEqual([['17', 15], ['12', 35]]);
    // inteira no vale
    expect(await lista(await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] }), 60)).toEqual([['12', 60]]);
    // vale e crediário: a dívida em 05
    const cred = await vender({
      items: [item(A, 60), item(B, 40)], customer_id: cliente, credit_amount: 40, credit_installments: 1,
      payments: [usar(v.codigo, 60), { method: 'crediario', value: 40 }],
    });
    expect(await lista(cred, 100)).toEqual([['05', 40], ['12', 60]]);
    // a parcela recebida depois em Pix não vira forma da venda
    await q(`INSERT INTO sale_payments (sale_id, company_id, method, amount) VALUES ($1, $2, 'pix', 40)`, [cred.sale.id, loja]);
    expect(await lista(cred, 100)).toEqual([['05', 40], ['12', 60]]);
    // vale, entrada em Pix e crediário
    const tres = await vender({
      items: [item(A, 60), item(B, 40)], customer_id: cliente, credit_amount: 30, credit_installments: 1,
      payments: [usar(v.codigo, 50), { method: 'pix', value: 20 }, { method: 'crediario', value: 30 }],
    });
    expect(await lista(tres, 100)).toEqual([['17', 20], ['05', 30], ['12', 50]]);
    // produto e vale vendido no mesmo carrinho: só o dinheiro do produto, sem 12
    const misto = await vender({ items: [item(A, 60)], vales_presente: [{ valor: 50 }], payments: [{ method: 'debito', value: 80 }, { method: 'pix', value: 30 }] });
    const doMisto = await lista(misto, 60);
    expect(doMisto.reduce((t, [, x]) => t + x, 0)).toBeCloseTo(60, 2);
    expect(doMisto.map(([t]) => t)).toEqual(['04']);
    // venda comum: como antes
    expect(await lista(await vender({ items: [item(A, 60)], payment_method: 'pix' }), 60)).toEqual([['17', 60]]);
  });
});

describe('DELETE /pdv/sale/:id igual a POST /sales/:id/cancel', () => {
  test('com devolução ativa os dois recusam com o mesmo corpo e nada volta duas vezes', async () => {
    const v = await novoVale(100);
    const s = (await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] })).sale.id;
    const [i] = await itensDe(s);
    const t = await request(app).post(`${c}/pdv/troca`).send({
      original_sale_ids: [s], nfce_strategy: 'none', new_items: [], refund_splits: [],
      returned_items: [{ original_sale_id: s, original_sale_item_id: i.id, product_id: A, quantity: 1, unit_price: 60 }],
    });
    expect([t.status, t.body.error, await saldo(v.codigo)]).toEqual([201, undefined, 100]);
    const antes = await foto(s);
    const a = await request(app).delete(`${c}/pdv/sale/${s}`);
    const b = await request(app).post(`${c}/sales/${s}/cancel`).send({ reason: 'x' });
    expect([a.status, a.body.code]).toEqual([409, 'SALE_HAS_ACTIVE_RETURN']);
    expect([b.status, b.body]).toEqual([a.status, a.body]);
    expect(await foto(s)).toBe(antes);
  });

  test('o contador da vendedora: a venda só de vale não soma nem desconta; a comum soma e desconta', async () => {
    const conta = async () => (await q('SELECT total_sales::int AS n, total_revenue::float AS r FROM employees WHERE id = $1', [vendedora]))[0];
    const antes = await conta();
    const v = await novoVale(80, { employee_id: vendedora });
    expect(await conta()).toEqual(antes);
    expect((await request(app).delete(`${c}/pdv/sale/${v.saleId}`)).status).toBe(200);
    expect(await conta()).toEqual(antes);
    const s = (await vender({ items: [item(A, 60)], payment_method: 'pix', employee_id: vendedora })).sale.id;
    expect(await conta()).toEqual({ n: antes.n + 1, r: antes.r + 60 });
    expect((await request(app).delete(`${c}/pdv/sale/${s}`)).status).toBe(200);
    expect(await conta()).toEqual(antes);
  });
});

describe('a tela antiga pede dinheiro pela parte paga com o vale', () => {
  const comprar = async (noVale, noPix) => {
    const v = await novoVale(100);
    const pagos = [usar(v.codigo, noVale)].concat(noPix ? [{ method: 'pix', value: noPix }] : []);
    const s = (await vender({ items: [item(A, 60), item(B, 40)], payments: pagos, customer_id: cliente })).sale.id;
    const is = await itensDe(s);
    const v2 = (mais) => request(app).post(`${c}/pdv/troca`).send({
      original_sale_ids: [s], nfce_strategy: 'none', new_items: [],
      returned_items: is.map((i) => ({ original_sale_id: s, original_sale_item_id: i.id, product_id: i.product_id, quantity: 1, unit_price: i.valor })), ...mais,
    });
    const v1 = (mais) => request(app).post(`${c}/pdv/troca`).send({
      original_sale_id: s, new_items: [], returned_items: is.map((i) => ({ product_id: i.product_id, quantity: 1, unit_price: i.valor })), ...mais,
    });
    return { v, s, v1, v2 };
  };

  test('dinheiro ou Pix a mais do que resta depois do vale: 409 sem gravar nada', async () => {
    const { v, s, v1, v2 } = await comprar(70, 30);
    const antes = await foto(s); const vendas = (await q('SELECT COUNT(*)::int AS n FROM sales WHERE company_id = $1', [loja]))[0].n;
    const chave = uuid();
    for (const chamada of [
      () => v2({ refund_splits: [{ method: 'dinheiro', amount: 100 }], idempotency_key: chave }),
      () => v2({ refund_splits: [{ method: 'pix', amount: 60 }, { method: 'dinheiro', amount: 40 }] }),
      () => v2({}),
      () => v1({ payment_method: 'dinheiro' }),
    ]) {
      const r = await chamada();
      expect([r.status, r.body.code, r.body.volta_ao_vale, r.body.resto]).toEqual([409, 'VALE_NAO_VOLTA_EM_DINHEIRO', 70, 30]);
      expect(r.body.error).toBe('Esta compra foi paga com vale-presente. R$ 70,00 voltam para o vale-presente.');
    }
    expect(await foto(s)).toBe(antes);
    expect((await q('SELECT COUNT(*)::int AS n FROM sales WHERE company_id = $1', [loja]))[0].n).toBe(vendas);
    expect(await saldo(v.codigo)).toBe(30);
    // a tela nova, com a mesma chave: só o resto em dinheiro
    const ok = await v2({ refund_splits: [{ method: 'dinheiro', amount: 30 }], idempotency_key: chave });
    expect([ok.status, ok.body.error, ok.body.idempotent_hit]).toEqual([201, undefined, undefined]);
    expect(ok.body.payouts.map((p) => [p.method, p.amount])).toEqual([['dinheiro', 30]]);
    expect(await saldo(v.codigo)).toBe(100);
  });

  test('tudo no vale: a lista vazia da tela nova passa; o dinheiro da antiga, não', async () => {
    const { v, v2 } = await comprar(100, 0);
    const r = await v2({ refund_splits: [{ method: 'dinheiro', amount: 100 }] });
    expect([r.status, r.body.error]).toEqual([409, 'Esta compra foi paga com vale-presente. R$ 100,00 voltam para o vale-presente.']);
    const ok = await v2({ refund_splits: [] });
    expect([ok.status, ok.body.payouts, await saldo(v.codigo)]).toEqual([201, [], 100]);
  });

  test('crédito na loja não sai da gaveta: segue acertado para o que resta', async () => {
    const { v, v2 } = await comprar(70, 30);
    const r = await v2({ refund_splits: [{ method: 'crediario_credito', amount: 100 }] });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(r.body.payouts.map((p) => [p.method, p.amount])).toEqual([['crediario_credito', 30]]);
    expect(await saldo(v.codigo)).toBe(100);
  });

  test('compra sem vale: a troca de sempre, pelos dois formatos', async () => {
    for (const formato of ['v1', 'v2']) {
      const s = (await vender({ items: [item(A, 60)], payment_method: 'pix' })).sale.id;
      const [i] = await itensDe(s);
      const corpo = formato === 'v1'
        ? { original_sale_id: s, new_items: [], returned_items: [{ product_id: A, quantity: 1, unit_price: 60 }], payment_method: 'dinheiro' }
        : { original_sale_ids: [s], nfce_strategy: 'none', new_items: [], refund_splits: [{ method: 'dinheiro', amount: 60 }], returned_items: [{ original_sale_id: s, original_sale_item_id: i.id, product_id: A, quantity: 1, unit_price: 60 }] };
      const r = await request(app).post(`${c}/pdv/troca`).send(corpo);
      expect([r.status, r.body.error]).toEqual([201, undefined]);
      expect(r.body.payouts.map((p) => [p.method, p.amount])).toEqual([['dinheiro', 60]]);
    }
  });
});
