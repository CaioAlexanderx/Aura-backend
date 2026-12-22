// ============================================================
// AURA. — Vale-presente pelas rotas de verdade — Postgres real (22/12/2026)
//
// O parecer fiscal tem 9 condições. As de banco estão aqui, com o número no
// nome do teste; a nota (1, 2 e 3) também em valePresente.nota.test.js e o
// papel (7) em valePresente.regras.test.js.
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
const resultado = require('../src/services/resultadoDoPeriodo');
const vale = require('../src/services/valePresente');

jest.setTimeout(60000);

const loja = uuid(); const filial = uuid(); const alheia = uuid(); const outroDono = uuid();
const vestido = uuid(); const blusa = uuid(); const cliente = uuid();
let banco; let app; let hoje; let nfse;
const q = (sql, params) => banco.q(sql, params);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

beforeAll(async () => {
  for (const m of ['log', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  banco = await abrir(db);
  await criarColunasDeProducao(banco.q);
  nfse = jest.spyOn(nfseAutomatica, 'aoFinalizarVenda').mockReturnValue(false);
  hoje = (await q(`SELECT ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date)::text AS d`))[0].d;
  for (const [id, nome] of [[mockDono, 'Dona'], [outroDono, 'Outro']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`, [id, `fx-${id}@example.test`, nome]);
  }
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings) VALUES ($1,$2,'Loja Centro Ltda','Loja Centro','essencial','{"caixa_enabled":true,"crediario_enabled":true}')`, [loja, mockDono]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_owner_company_id) VALUES ($1,$2,'Loja Bairro Ltda','Loja Bairro','essencial',$3)`, [filial, mockDono, loja]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1,$2,'Outra Dona','essencial')`, [alheia, outroDono]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1,$3,'Vestido',100,40,500), ($2,$3,'Blusa',60,20,500)`, [vestido, blusa, loja]);
  await q(`INSERT INTO customers (id, company_id, name, phone) VALUES ($1,$2,'Cliente Teste','11900000001')`, [cliente, loja]);

  // A troca entre filiais precisa das colunas da migration 111 (o banco de teste
  // pode não ter). Some no ROLLBACK, como o resto.
  await q('ALTER TABLE sales ADD COLUMN IF NOT EXISTS exchange_seller_id UUID, ADD COLUMN IF NOT EXISTS exchange_employee_id UUID');

  app = express();
  app.use(express.json());
  const { requireAuth } = require('../src/middleware/auth');
  app.use('/c/:id', requireAuth);
  app.use('/c/:id/pdv', require('../src/routes/pdv'));
  app.use('/c/:id/sales', require('../src/routes/sales'));
  app.use('/c/:id/credit', require('../src/routes/creditRefund'));
  app.use('/c/:id/print', require('../src/routes/print'));
  app.use('/c/:id/caixa', require('../src/routes/caixa'));
  app.use('/c/:id/nfce', require('../src/routes/nfce'));
  app.use('/c/:id/transactions', require('../src/routes/transactions'));
  app.use('/c/:id', require('../src/routes/pdvSettings'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
  const abriu = await request(app).post(`/c/${loja}/caixa/abrir`).send({ troco_inicial: 0 });
  expect(abriu.status).toBeLessThan(300);
});
afterAll(async () => { if (banco) await banco.fechar(); });
beforeEach(() => { vale._resetCache(); nfse.mockClear(); });

const vender = (corpo, l = loja) => request(app).post(`/c/${l}/pdv/sale`).send(corpo);
const item = (id = vestido, preco = 100, qtd = 1) => ({ product_id: id, quantity: qtd, unit_price: preco });
const usar = (codigo, value, mais = {}) => ({ method: 'vale_presente', value, codigo, ...mais });
async function novoVale(valor = 100, extra = {}) {
  const r = await vender({ items: [], vales_presente: [{ valor, ...extra }], payments: [{ method: 'dinheiro', value: valor }] });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return { saleId: r.body.sale.id, ...r.body.vale_presente.vendidos[0], corpo: r.body };
}
const saldo = async (codigo) => r2((await q(
  `SELECT SUM(m.valor) AS s FROM vale_presente_movimentos m JOIN vales_presente v ON v.id = m.vale_id WHERE v.codigo = $1`,
  [codigo.replace(/^VP-|-/g, '')]))[0].s);
const linhaDaVenda = async (id) => (await q('SELECT * FROM sales WHERE id=$1', [id]))[0];
const pagos = async (id) => (await q('SELECT method, amount::float AS amount FROM sale_payments WHERE sale_id=$1 ORDER BY method', [id]));
const notas = async (id) => (await q('SELECT COUNT(*)::int AS n FROM nfce_emissions WHERE sale_id=$1', [id]))[0].n;
const receita = async (id) => r2((await q(
  `SELECT COALESCE(SUM(amount),0) AS s FROM transactions WHERE company_id=$1 AND type='income' AND idempotency_key LIKE '%' || $2 || '%'
     AND idempotency_key NOT LIKE 'pdv-vale-presente-%'`, [loja, id]))[0].s);

/** O Faturamento do Painel (o mesmo do limite do MEI e do fechamento do mês). */
const doPeriodo = async () => r2((await q(
  `SELECT COALESCE(SUM(total), 0) AS t FROM (${resultado._sql.VENDAS_DO_PERIODO}) v`, [[loja], hoje, hoje]))[0].t);
/** O Faturamento das outras telas: Painel (rota oficial), Vendas e resumo do Caixa. */
const painelDeHoje = async () => r2((await resultado.resultadoDoPeriodo({ empresas: [loja], de: hoje, ate: hoje, client: db })).faturamento);
async function telas() {
  const painel = await resultado.resultadoDoPeriodo({ empresas: [loja], de: hoje, ate: hoje, client: db });
  const lista = await request(app).get(`/c/${loja}/sales?limit=5`);
  const caixa = await request(app).get(`/c/${loja}/pdv/summary?date=${hoje}`);
  expect([lista.status, caixa.status]).toEqual([200, 200]);
  return {
    painel: JSON.parse(JSON.stringify(painel)), vendas: r2(lista.body.stats.revenue), nVendas: lista.body.stats.active_sales,
    caixa: r2(caixa.body.gross_revenue), nCaixa: Number(caixa.body.total_sales),
  };
}

describe('vender o vale', () => {
  test('condição 4: vender um vale de R$ 100 não muda o faturamento; comprar R$ 100 com ele soma R$ 100', async () => {
    const antes = await doPeriodo(); const antesTela = await telas();
    const v = await novoVale(100, { para_quem: '  Marina   Teste ' });
    expect(await doPeriodo()).toBe(antes);
    expect(await telas()).toEqual(antesTela); // nenhuma tela mudou
    expect(v).toMatchObject({ valor_inicial: 100, saldo: 100, para_quem: 'Marina Teste', vencido: false });
    expect(v.codigo).toMatch(/^VP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

    const compra = await vender({ items: [item()], payments: [usar(v.codigo.toLowerCase(), 100)] });
    expect([compra.status, compra.body.error]).toEqual([201, undefined]);
    expect(compra.body.vale_presente.usados[0]).toMatchObject({ codigo: v.codigo, usado: 100, saldo: 0 });
    expect(await doPeriodo()).toBe(r2(antes + 100));
    const depois = await telas();
    expect([depois.vendas, depois.nVendas, depois.caixa]).toEqual([r2(antesTela.vendas + 100), antesTela.nVendas + 1, r2(antesTela.caixa + 100)]);
    expect(await receita(compra.body.sale.id)).toBe(100);
    expect(await saldo(v.codigo)).toBe(0);
  });

  test('condição 1: a venda só de vale fica fora dos produtos, sem nota, sem nota pendente e fora das 150', async () => {
    const v = await novoVale(50);
    const s = await linhaDaVenda(v.saleId);
    expect(s).toMatchObject({ type: 'vale_presente', status: 'completed', customer_id: null });
    expect(r2(s.total_amount)).toBe(0);
    expect(r2(s.vale_presente_vendido)).toBe(50);
    expect(await q('SELECT 1 FROM sale_items WHERE sale_id=$1', [v.saleId])).toHaveLength(0);
    // o app manda a nota sozinho: o servidor pula, com e sem as linhas no corpo
    for (const items of [[], [{ product_name: 'Vale-presente', quantity: 1, unit_price: 50, vale_presente: true }]]) {
      const n = await request(app).post(`/c/${loja}/nfce/emit`).send({ sale_id: v.saleId, items, payments: [{ method: 'dinheiro', value: 50 }], tipo: 'nfce' });
      expect([n.status, n.body.skipped, n.body.reason]).toEqual([200, true, 'somente_vale_presente']);
    }
    expect(await notas(v.saleId)).toBe(0);
    expect(nfse).not.toHaveBeenCalled(); // NFS-e automática
  });

  test('condição 6: a entrada do Financeiro é "Vale-presente vendido", não venda, e não se edita solta', async () => {
    const v = await novoVale(80);
    const [t] = await q(`SELECT id, type, category, description, amount FROM transactions WHERE idempotency_key = $1`, ['pdv-vale-presente-' + v.saleId]);
    expect(t).toMatchObject({ type: 'income', category: 'Vale-presente vendido' });
    expect(t.description).toMatch(/^Vale-presente vendido/);
    expect(r2(t.amount)).toBe(80);
    const muda = await request(app).patch(`/c/${loja}/transactions/${t.id}`).send({ category: 'Vendas' });
    expect([muda.status, muda.body.code]).toEqual([409, 'VALE_LANCAMENTO_DERIVADO']);
    const apaga = await request(app).delete(`/c/${loja}/transactions/${t.id}`);
    expect([apaga.status, apaga.body.code]).toEqual([409, 'VALE_LANCAMENTO_DERIVADO']);
  });

  test('condição 2: no carrinho misto o vale sai do dinheiro, depois do Pix, depois do cartão', async () => {
    const r = await vender({
      items: [item(vestido, 100)], vales_presente: [{ valor: 70 }],
      payments: [{ method: 'cartao', value: 90 }, { method: 'pix', value: 50 }, { method: 'dinheiro', value: 30 }],
    });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    const s = await linhaDaVenda(r.body.sale.id);
    expect([r2(s.total_amount), s.type, r2(s.vale_presente_vendido)]).toEqual([100, expect.stringMatching(/^sale$/), 70]);
    expect(await pagos(s.id)).toEqual([{ method: 'cartao', amount: 90 }, { method: 'pix', amount: 10 }]);
    expect(await q('SELECT method, amount::float AS amount FROM vale_presente_pagamentos WHERE sale_id=$1 ORDER BY method', [s.id]))
      .toEqual([{ method: 'dinheiro', amount: 30 }, { method: 'pix', amount: 40 }]);
    expect(await receita(s.id)).toBe(100);
    expect(nfse).toHaveBeenCalledTimes(1);
  });

  test('condição 9: só por valor, nunca amarrado a produto; desconto e cupom não tocam no vale', async () => {
    const r = await vender({ items: [], vales_presente: [{ valor: 50, product_id: vestido }], payment_method: 'pix' });
    expect([r.status, r.body.code]).toEqual([422, 'VALE_SO_POR_VALOR']);
    expect((await vender({ items: [], vales_presente: [{ valor: 50 }], coupon_code: 'X', payment_method: 'pix' })).body.code).toBe('VALE_SEM_DESCONTO');
    const d = await vender({ items: [item()], vales_presente: [{ valor: 50 }], discount_type: 'percent', discount_value: 10, payments: [{ method: 'pix', value: 140 }] });
    expect([d.status, d.body.error]).toEqual([201, undefined]);
    expect(r2(d.body.sale.total_amount)).toBe(90);
    expect(d.body.vale_presente.vendidos[0].saldo).toBe(50);
  });

  test.each([
    ['crediário', { customer: true, payments: [{ method: 'crediario', value: 50 }], credit: true }],
    ['a soma errada', { payments: [{ method: 'pix', value: 40 }] }],
    ['valor zero', { valor: 0, payments: [{ method: 'pix', value: 1 }] }],
    ['pedido', { payments: [{ method: 'pix', value: 50 }], order_id: uuid() }],
  ])('recusa %s e nada fica gravado', async (_n, c) => {
    const [{ n: antes }] = await q('SELECT COUNT(*)::int AS n FROM vales_presente WHERE company_id=$1', [loja]);
    const r = await vender({
      items: [], vales_presente: [{ valor: c.valor ?? 50 }], payments: c.payments, order_id: c.order_id,
      ...(c.customer ? { customer_id: cliente } : {}), ...(c.credit ? { payment_method: 'crediario', credit_amount: 50, credit_installments: 1 } : {}),
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    const [{ n }] = await q('SELECT COUNT(*)::int AS n FROM vales_presente WHERE company_id=$1', [loja]);
    expect(n).toBe(antes);
  });

  test('configurações: nasce ligado com 12 meses; a validade muda os próximos; desligado não vende, mas o vale antigo vale', async () => {
    const v = await novoVale(30);
    const [{ d }] = await q(`SELECT (($1::date + interval '12 months')::date)::text AS d`, [hoje]);
    expect(v.valido_ate).toBe(d);
    const cfg = await request(app).get(`/c/${loja}/pdv-settings`);
    expect(cfg.body.settings).toMatchObject({ vale_presente_enabled: true, vale_presente_validade_meses: 12 });
    const muda = (settings) => request(app).put(`/c/${loja}/pdv-settings`).send({ settings });
    for (const ruim of [0, 61, 1.5, true]) expect((await muda({ vale_presente_validade_meses: ruim })).status).toBe(400);
    expect((await muda({ vale_presente_validade_meses: 6 })).status).toBe(200);
    const seis = await novoVale(30);
    expect(seis.valido_ate).toBe((await q(`SELECT (($1::date + interval '6 months')::date)::text AS d`, [hoje]))[0].d);
    expect((await muda({ vale_presente_enabled: false })).status).toBe(200);
    const fechado = await vender({ items: [], vales_presente: [{ valor: 30 }], payment_method: 'pix' });
    expect([fechado.status, fechado.body.code]).toEqual([422, 'VALE_PRESENTE_DESLIGADO']);
    expect((await vender({ items: [item(blusa, 30)], payments: [usar(v.codigo, 30)] })).status).toBe(201);
    await muda({ vale_presente_enabled: true, vale_presente_validade_meses: 12 });
  });

  test('a repetição com a mesma chave devolve o mesmo vale, sem criar outro', async () => {
    const chave = uuid();
    const corpo = { items: [], vales_presente: [{ valor: 45 }], payment_method: 'pix' };
    const a = await request(app).post(`/c/${loja}/pdv/sale`).set('Idempotency-Key', chave).send(corpo);
    await new Promise((r) => setTimeout(r, 50)); // a resposta é guardada depois do COMMIT
    const b = await request(app).post(`/c/${loja}/pdv/sale`).set('Idempotency-Key', chave).send(corpo);
    expect([a.status, b.status, b.body.idempotent_replay]).toEqual([201, 201, true]);
    expect(b.body.sale.id).toBe(a.body.sale.id);
    expect(b.body.vale_presente.vendidos[0].codigo).toBe(a.body.vale_presente.vendidos[0].codigo);
    const c = await request(app).post(`/c/${loja}/pdv/sale`).set('Idempotency-Key', chave).send({ ...corpo, vales_presente: [{ valor: 46 }] });
    expect(c.status).toBe(409);
  });
});

describe('consultar e usar', () => {
  test('parte no vale, parte no Pix: baixa só o usado e a receita entra inteira', async () => {
    const v = await novoVale(100);
    const r = await vender({ items: [item(vestido, 120)], payments: [usar(v.codigo, 91.9), { method: 'pix', value: 28.1 }] });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(r.body.vale_presente.usados[0]).toMatchObject({ usado: 91.9, saldo: 8.1 });
    expect(await pagos(r.body.sale.id)).toEqual([{ method: 'pix', amount: 28.1 }]);
    expect(await receita(r.body.sale.id)).toBe(120);
    const c = await request(app).get(`/c/${loja}/pdv/vale-presente/${encodeURIComponent(v.qr)}`);
    expect(c.body.vale_presente).toMatchObject({ codigo: v.codigo, saldo: 8.1 });
    const det = await request(app).get(`/c/${loja}/sales/${r.body.sale.id}`);
    expect(det.body.payments).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'vale_presente', amount: 91.9 }), expect.objectContaining({ method: 'pix', amount: 28.1 })]));
    expect(det.body.vale_presente.usados[0]).toMatchObject({ usado: 91.9, saldo: 8.1 });
  });

  test('a venda inteira por payment_method, e o que passa do saldo ou da venda é recusado sem baixa', async () => {
    const v = await novoVale(50);
    const demais = await vender({ items: [item()], payments: [usar(v.codigo, 60), { method: 'pix', value: 40 }] });
    expect([demais.status, demais.body.code, demais.body.saldo]).toEqual([422, 'VALE_SALDO_INSUFICIENTE', 50]);
    const passa = await vender({ items: [item(blusa, 20)], payments: [usar(v.codigo, 30)] });
    expect([passa.status, passa.body.code]).toEqual([422, 'VALE_MAIOR_QUE_VENDA']);
    const falta = await vender({ items: [item()], payments: [usar(v.codigo, 50)] });
    expect([falta.status, falta.body.code]).toEqual([422, 'VALE_PAGAMENTOS_NAO_BATEM']);
    expect(await saldo(v.codigo)).toBe(50);
    const inteira = await vender({ items: [item(blusa, 50)], payment_method: 'vale_presente', vale_presente: { codigo: v.codigo } });
    expect([inteira.status, inteira.body.error]).toEqual([201, undefined]);
    expect(await saldo(v.codigo)).toBe(0);
    const sem = await request(app).get(`/c/${loja}/pdv/vale-presente/${v.codigo}`);
    expect([sem.status, sem.body.code, sem.body.usado_em]).toEqual([409, 'VALE_SEM_SALDO', hoje]);
  });

  test('vencido: a loja decide aceitar', async () => {
    const v = await novoVale(40);
    await q(`UPDATE vales_presente SET valido_ate = $1::date - 1 WHERE codigo = $2`, [hoje, v.codigo.replace(/^VP-|-/g, '')]);
    const c = await request(app).get(`/c/${loja}/pdv/vale-presente/${v.codigo}`);
    expect([c.status, c.body.vale_presente.vencido, c.body.vale_presente.saldo]).toEqual([200, true, 40]);
    const nao = await vender({ items: [item(blusa, 40)], payments: [usar(v.codigo, 40)] });
    expect([nao.status, nao.body.code, nao.body.vale_presente.saldo]).toEqual([422, 'VALE_VENCIDO', 40]);
    expect((await vender({ items: [item(blusa, 40)], payments: [usar(v.codigo, 40, { aceitar_vencido: true })] })).status).toBe(201);
  });

  test('só na loja que vendeu; de outro dono, "não achamos"', async () => {
    const v = await novoVale(40);
    const irma = await request(app).get(`/c/${filial}/pdv/vale-presente/${v.codigo}`);
    expect([irma.status, irma.body.code, irma.body.loja]).toEqual([409, 'VALE_DE_OUTRA_LOJA', 'Loja Centro']);
    const outra = await request(app).get(`/c/${alheia}/pdv/vale-presente/${v.codigo}`);
    expect([outra.status, outra.body.code]).toEqual([404, 'VALE_NAO_ENCONTRADO']);
    expect(JSON.stringify(outra.body)).not.toMatch(/Loja Centro/);
    const papel = await request(app).get(`/c/${alheia}/print/vale-presente/${v.saleId}`);
    expect(papel.status).toBe(404);
  });

  test('códigos errados: na 11ª tentativa em 10 minutos o Caixa espera', async () => {
    for (let i = 0; i < 10; i++) expect((await request(app).get(`/c/${filial}/pdv/vale-presente/ABCD234${'ABCDEFGHJK'[i]}`)).status).toBe(404);
    const r = await request(app).get(`/c/${filial}/pdv/vale-presente/ABCD2345`);
    expect([r.status, r.body.code]).toEqual([429, 'VALE_MUITAS_TENTATIVAS']);
  });
});

describe('devolver, trocar e estornar', () => {
  const itensDe = (id) => q('SELECT id, product_id, unit_price::float AS unit_price FROM sale_items WHERE sale_id=$1', [id]);
  const troca = async (saleId, novos, mais = {}) => {
    const [i] = await itensDe(saleId);
    return request(app).post(`/c/${loja}/pdv/troca`).send({
      original_sale_ids: [saleId], nfce_strategy: 'none', new_items: novos,
      returned_items: [{ original_sale_id: saleId, original_sale_item_id: i.id, product_id: i.product_id, quantity: 1, unit_price: i.unit_price }],
      ...mais,
    });
  };

  test('condição 5: a devolução volta ao mesmo vale, sem dinheiro nem Pix, e abate o faturamento', async () => {
    const v = await novoVale(100);
    const compra = await vender({ items: [item()], payments: [usar(v.codigo, 70), { method: 'pix', value: 30 }] });
    const antes = (await telas()).vendas; const painel = await painelDeHoje();
    const busca = await request(app).get(`/c/${loja}/pdv/sales-for-troca?q=${compra.body.sale.sale_number || ''}`);
    const achada = (busca.body.sales || busca.body || []).find((s) => s.id === compra.body.sale.id);
    expect(achada.vale_presente_devolve).toEqual({ valor: 70, codigo: v.codigo });
    // o app manda só o que resta depois do vale
    const r = await troca(compra.body.sale.id, [], { refund_splits: [{ method: 'pix', amount: 30 }] });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(r.body.vale_presente.devolvidos[0]).toMatchObject({ codigo: v.codigo, devolvido: 70, saldo: 100 });
    expect(r.body.payouts.map((p) => [p.method, p.amount])).toEqual([['pix', 30]]);
    expect((await telas()).vendas).toBe(r2(antes - 100));
    expect(await painelDeHoje()).toBe(r2(painel - 100));
    const [t] = await q(`SELECT amount FROM transactions WHERE idempotency_key = $1`, [`pdv-troca-v2-${r.body.sale.id}-return`]);
    expect(r2(t.amount)).toBe(100);
    // desfazer a devolução tira do vale de novo
    const c = await request(app).post(`/c/${loja}/sales/${r.body.sale.id}/cancel`).send({ reason: 'teste' });
    expect([c.status, c.body.error]).toEqual([200, undefined]);
    expect(await saldo(v.codigo)).toBe(30);
  });

  test('na troca o vale paga só a diferença; se a devolução cobre tudo, não é usado', async () => {
    const compra = await vender({ items: [item(blusa, 60)], payment_method: 'pix' });
    const v = await novoVale(100);
    const r = await troca(compra.body.sale.id, [item(vestido, 100)], { payment_splits: [{ method: 'vale_presente', amount: 40, codigo: v.codigo }] });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(r.body.vale_presente).toMatchObject({ nao_usado: false, usados: [{ usado: 40, saldo: 60 }] });
    expect(await saldo(v.codigo)).toBe(60);
    const outra = await vender({ items: [item(vestido, 100)], payment_method: 'pix' });
    const s = await troca(outra.body.sale.id, [item(blusa, 60)], {
      payment_splits: [{ method: 'vale_presente', amount: 60, codigo: v.codigo }], refund_splits: [{ method: 'pix', amount: 40 }],
    });
    expect([s.status, s.body.vale_presente.nao_usado, s.body.vale_presente.usados]).toEqual([201, true, []]);
    expect(await saldo(v.codigo)).toBe(60);
    // devolver a peça da troca: a parte paga com o vale volta para ele
    const [novo] = (await itensDe(r.body.sale.id));
    const d = await request(app).post(`/c/${loja}/pdv/troca`).send({
      original_sale_ids: [r.body.sale.id], nfce_strategy: 'none', new_items: [], refund_splits: [{ method: 'dinheiro', amount: 60 }],
      returned_items: [{ original_sale_id: r.body.sale.id, original_sale_item_id: novo.id, product_id: vestido, quantity: 1, unit_price: 100 }],
    });
    expect([d.status, d.body.error]).toEqual([201, undefined]);
    expect(d.body.vale_presente.devolvidos[0]).toMatchObject({ devolvido: 40, saldo: 100 });
    expect(d.body.payouts.map((p) => [p.method, p.amount])).toEqual([['dinheiro', 60]]);
  });

  test('troca entre filiais: a parte do vale volta ao vale da loja que vendeu; na filial ele não é aceito', async () => {
    const v = await novoVale(100);
    const compra = await vender({ items: [item()], payments: [usar(v.codigo, 70), { method: 'pix', value: 30 }] });
    const [i] = await itensDe(compra.body.sale.id);
    const naFilial = (novos, mais) => request(app).post(`/c/${filial}/pdv/troca`).send({
      original_sale_ids: [compra.body.sale.id], nfce_strategy: 'none', new_items: novos,
      returned_items: [{ original_sale_id: compra.body.sale.id, original_sale_item_id: i.id, product_id: vestido, quantity: 1, unit_price: 100 }],
      ...mais,
    });
    // a busca da filial acha a venda e já diz quanto volta ao vale
    const busca = await request(app).get(`/c/${filial}/pdv/sales-for-troca?q=${compra.body.sale.sale_number || ''}`);
    const achada = (busca.body.sales || busca.body || []).find((s) => s.id === compra.body.sale.id);
    expect(achada.vale_presente_devolve).toEqual({ valor: 70, codigo: v.codigo });
    // o vale só vale na loja que vendeu: não paga a diferença numa troca da filial
    const caro = { product_name: 'Casaco', quantity: 1, unit_price: 130 };
    const recusa = await naFilial([caro], { payment_splits: [{ method: 'vale_presente', amount: 30, codigo: v.codigo }] });
    expect([recusa.status, recusa.body.code]).toEqual([409, 'VALE_DE_OUTRA_LOJA']);
    expect(await saldo(v.codigo)).toBe(30);

    const doPainel = async (id) => r2((await resultado.resultadoDoPeriodo({ empresas: [id], de: hoje, ate: hoje, client: db })).faturamento);
    const antes = [await doPainel(loja), await doPainel(filial)];
    const r = await naFilial([], { refund_splits: [{ method: 'pix', amount: 30 }] });
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(r.body.cross_filial).toBe(true);
    expect(r.body.vale_presente.devolvidos).toMatchObject([{ codigo: v.codigo, devolvido: 70, saldo: 100 }]);
    expect(r.body.payouts.map((p) => [p.method, p.amount])).toEqual([['pix', 30]]);
    expect(await saldo(v.codigo)).toBe(100);
    // o movimento é da loja do vale; a devolução abate a loja que vendeu (como toda troca entre filiais), uma vez só
    expect(await q(`SELECT company_id, valor::float AS valor FROM vale_presente_movimentos WHERE sale_id = $1`, [r.body.sale.id])).toEqual([{ company_id: loja, valor: 70 }]);
    expect([await doPainel(loja), await doPainel(filial)]).toEqual([r2(antes[0] - 100), antes[1]]);
    expect((await request(app).get(`/c/${loja}/pdv/vale-presente/${v.codigo}`)).body.vale_presente.saldo).toBe(100);

    // desfazer a devolução tira do vale de novo
    const c = await request(app).post(`/c/${loja}/sales/${r.body.sale.id}/cancel`).send({ reason: 'teste' });
    expect([c.status, c.body.error]).toEqual([200, undefined]);
    expect(await saldo(v.codigo)).toBe(30);
    expect([await doPainel(loja), await doPainel(filial)]).toEqual(antes);
  });

  test('condição 5, no crediário: a parte paga com o vale volta para ele e abate o faturamento', async () => {
    const v = await novoVale(100);
    const compra = await vender({
      items: [item(vestido, 200)], customer_id: cliente, credit_amount: 100, credit_installments: 1,
      payments: [usar(v.codigo, 100), { method: 'crediario', value: 100 }],
    });
    expect([compra.status, compra.body.error]).toEqual([201, undefined]);
    const [i] = await itensDe(compra.body.sale.id);
    const painel = await painelDeHoje();
    const r = await request(app).post(`/c/${loja}/credit/sales/${compra.body.sale.id}/refund`).send({ items: [{ sale_item_id: i.id, quantity: 1 }] });
    expect([r.status < 300, r.body.error]).toEqual([true, undefined]);
    expect(r.body).toMatchObject({ refund_value: 100, vale_presente: { devolvidos: [{ codigo: v.codigo, devolvido: 100, saldo: 100 }] } });
    expect(r.body.pago_fora_do_crediario).toBeUndefined();
    const [t] = await q(`SELECT type, category, amount FROM transactions WHERE idempotency_key = $1`, ['pdv-vale-devolucao-' + r.body.devolucao_sale_id]);
    expect(t).toMatchObject({ type: 'expense', category: 'Troca - Devolucao' });
    expect(r2(t.amount)).toBe(100);
    // As duas partes abatem, uma vez só: a do vale pelo lançamento, a do
    // crediário pela linha de devolução (Aura-backend#1305). Sem vale, idem.
    expect(await painelDeHoje()).toBe(r2(painel - 200));
    const semVale = await vender({ items: [item()], customer_id: cliente, credit_amount: 100, credit_installments: 1, payments: [{ method: 'crediario', value: 100 }] });
    const [j] = await itensDe(semVale.body.sale.id);
    const antesDela = await painelDeHoje();
    const d = await request(app).post(`/c/${loja}/credit/sales/${semVale.body.sale.id}/refund`).send({ items: [{ sale_item_id: j.id, quantity: 1 }] });
    expect(d.status).toBeLessThan(300);
    expect(await painelDeHoje()).toBe(r2(antesDela - 100));
    // desfazer a devolução: o vale perde o que voltou, e o lançamento sai
    const c = await request(app).post(`/c/${loja}/sales/${r.body.devolucao_sale_id}/cancel`).send({ reason: 'x' });
    expect([c.status, c.body.error]).toEqual([200, undefined]);
    expect(await saldo(v.codigo)).toBe(0);
    expect(await painelDeHoje()).toBe(painel); // a venda sem vale, de 100, entrou e voltou
    expect(await q(`SELECT 1 FROM transactions WHERE idempotency_key = $1`, ['pdv-vale-devolucao-' + r.body.devolucao_sale_id])).toHaveLength(0);
  });

  test('condição 8: estornar a venda do vale: sem nota, sem mexer no faturamento, e o vale morre', async () => {
    const v = await novoVale(90);
    const antes = await doPeriodo(); const lista = (await telas()).vendas;
    const r = await request(app).post(`/c/${loja}/sales/${v.saleId}/cancel`).send({ reason: 'teste' });
    expect([r.status, r.body.error]).toEqual([200, undefined]);
    expect(r.body.vale_presente).toMatchObject({ vales_cancelados: 1 });
    expect(await doPeriodo()).toBe(antes);
    expect((await telas()).vendas).toBe(lista);
    expect(await notas(v.saleId)).toBe(0);
    expect(await q(`SELECT 1 FROM transactions WHERE idempotency_key = $1`, ['pdv-vale-presente-' + v.saleId])).toHaveLength(0);
    expect(await q(`SELECT 1 FROM transactions WHERE company_id = $1 AND idempotency_key LIKE '%' || $2 || '%'`, [loja, v.saleId])).toHaveLength(0);
    const c = await request(app).get(`/c/${loja}/pdv/vale-presente/${v.codigo}`);
    expect([c.status, c.body.code]).toEqual([404, 'VALE_NAO_ENCONTRADO']);
  });

  test('vale já usado não se estorna; estornar a compra devolve o saldo e aí pode', async () => {
    const v = await novoVale(90);
    const compra = await vender({ items: [item(blusa, 60)], payments: [usar(v.codigo, 60)] });
    for (const chamada of [
      () => request(app).post(`/c/${loja}/sales/${v.saleId}/cancel`).send({ reason: 'x' }),
      () => request(app).delete(`/c/${loja}/pdv/sale/${v.saleId}`),
    ]) {
      const r = await chamada();
      expect([r.status, r.body.code]).toEqual([409, 'VALE_JA_USADO']);
    }
    expect((await linhaDaVenda(v.saleId)).status).toBe('completed');
    const c = await request(app).post(`/c/${loja}/sales/${compra.body.sale.id}/cancel`).send({ reason: 'x' });
    expect([c.status, c.body.vale_presente.saldo_devolvido]).toEqual([200, 60]);
    expect(await saldo(v.codigo)).toBe(90);
    expect((await request(app).delete(`/c/${loja}/pdv/sale/${v.saleId}`)).status).toBe(200);
  });

  test('"Editar venda" não mexe em venda com vale', async () => {
    const v = await novoVale(60);
    const compra = await vender({ items: [item(blusa, 60)], payments: [usar(v.codigo, 60)] });
    for (const id of [v.saleId, compra.body.sale.id]) {
      const r = await request(app).patch(`/c/${loja}/sales/${id}`).send({ payments: [{ method: 'pix', amount: 60 }] });
      expect([r.status, r.body.code]).toEqual([409, id === v.saleId ? 'SALE_TYPE_LOCKED' : 'GIFT_CARD_SALE']);
    }
  });
});

describe('NF-e 55', () => {
  test('condições 1, 2 e 3: venda só de vale não tem nota; a mista leva só os produtos; paga com vale é tPag 12', async () => {
    const nfe = require('../src/services/nfe55Venda');
    // Colunas que existem em produção e não nas migrations; somem no ROLLBACK.
    await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS ibge_code TEXT, ADD COLUMN IF NOT EXISTS inscricao_estadual TEXT');
    await q(`UPDATE companies SET cnpj='11222333000181', tax_regime='simples_nacional', address_state='SP', ibge_code='3524402', inscricao_estadual='111222333444' WHERE id=$1`, [loja]);
    await q(`UPDATE products SET ncm='61091000' WHERE company_id=$1`, [loja]);
    await q(`DELETE FROM nfce_config WHERE company_id=$1`, [loja]);
    await q(`INSERT INTO nfce_config (company_id, is_active, uf, ambiente) VALUES ($1, true, 'SP', 'homologacao')`, [loja]);
    const montar = (saleId) => nfe.montarNotaDaVenda(db, { companyId: loja, saleId, body: {}, buscarIbge: async () => null });

    const v = await novoVale(100);
    expect((await montar(v.saleId)).bloqueio).toMatchObject({ status: 422, code: 'NFE_SEM_PRODUTOS' });
    const compra = await vender({ items: [item(vestido, 120)], payments: [usar(v.codigo, 91.9), { method: 'pix', value: 28.1 }] });
    const nota = await montar(compra.body.sale.id);
    expect(nota.bloqueio).toBeFalsy();
    expect(nota.nfeData.payments.map((p) => [p.method, p.value]).sort()).toEqual([['12', 91.9], ['17', 28.1]]);
    const mista = await vender({ items: [item(vestido, 100)], vales_presente: [{ valor: 50 }], payments: [{ method: 'dinheiro', value: 60 }, { method: 'pix', value: 90 }] });
    const daMista = await montar(mista.body.sale.id);
    expect(daMista.nfeData.items).toHaveLength(1);
    expect(daMista.nfeData.payments.map((p) => [p.method, p.value]).sort()).toEqual([['01', 10], ['17', 90]]);
  });
});

describe('papel, cupom e caixa', () => {
  test('condição 7: o papel do vale, o cupom com ele no fim e o saldo no rodapé', async () => {
    const v = await novoVale(100, { para_quem: 'Marina' });
    const papel = await request(app).get(`/c/${loja}/print/vale-presente/${v.saleId}`);
    expect(papel.status).toBe(200);
    for (const t of ['VALE-PRESENTE', 'R$ 100,00', 'Para Marina', v.codigo, 'Vale só nesta loja', 'O saldo não volta em dinheiro; o que sobrar continua no vale-presente.']) expect(papel.text).toContain(t);
    expect(papel.text).not.toMatch(/NFC-e|NF-e|chave de acesso|DANFE|cupom fiscal/i);
    const sem = await request(app).get(`/c/${loja}/print/receipt/${v.saleId}`);
    expect(sem.text).not.toContain('data-vale-presente');
    expect(sem.text).toMatch(/Vale-presente/);
    expect(sem.text).toMatch(/R\$100\.00/);
    expect((await request(app).get(`/c/${loja}/print/receipt/${v.saleId}/preview?vale=1`)).text).toContain('data-vale-presente');

    const compra = await vender({ items: [item(vestido, 91.9)], payments: [usar(v.codigo, 91.9)] });
    const cupom = (await request(app).get(`/c/${loja}/print/receipt/${compra.body.sale.id}`)).text;
    for (const t of [`Vale-presente ${v.codigo}`, 'Usado: R$ 91,90', 'Saldo: R$ 8,10', 'Guarde para usar o saldo.']) expect(cupom).toContain(t);
    // O resto sem linha em sale_payments (crediário): o cupom mostra as duas formas.
    const w = await novoVale(100);
    const mista = await vender({ items: [item(vestido, 60)], customer_id: cliente, credit_amount: 20, credit_installments: 1, payment_method: 'crediario', payments: [usar(w.codigo, 40), { method: 'crediario', value: 20 }] });
    expect([mista.status, mista.body.error]).toEqual([201, undefined]);
    const doisJeitos = (await request(app).get(`/c/${loja}/print/receipt/${mista.body.sale.id}`)).text;
    for (const t of [`Vale-presente ${w.codigo}`, 'Usado: R$ 40,00', '<td>Crediario</td>', '<td>Vale-presente</td>', 'R$20.00']) expect(doisJeitos).toContain(t);
    const comum = await vender({ items: [item()], payment_method: 'pix' });
    expect((await request(app).get(`/c/${loja}/print/receipt/${comum.body.sale.id}?vale=1`)).text).not.toMatch(/vale-presente/i);
    expect((await request(app).get(`/c/${loja}/print/vale-presente/${comum.body.sale.id}`)).status).toBe(404);
  });

  test('fechamento: compra de R$ 100 com R$ 60 de vale e R$ 40 em Pix só põe R$ 40 no caixa', async () => {
    const st = async () => (await request(app).get(`/c/${loja}/caixa/status`)).body.sessao_ativa;
    const v = await novoVale(60);
    const a = await st(); const antes = await doPeriodo();
    const compra = await vender({ items: [item(vestido, 100)], payments: [usar(v.codigo, 60), { method: 'pix', value: 40 }] });
    expect(compra.status).toBe(201);
    const b = await st();
    const mudou = {};
    for (const k of Object.keys(b.totais_ao_vivo)) {
      const d = r2(Number(b.totais_ao_vivo[k]) - Number(a.totais_ao_vivo[k] || 0));
      if (d) mudou[k] = d;
    }
    expect(mudou).toEqual({ pix: 40, geral: 40, vale_presente_usado: 60 });
    expect(b.dinheiro_em_caixa).toBe(a.dinheiro_em_caixa);
    expect(await doPeriodo()).toBe(r2(antes + 100));

    // estornar a venda de um vale tira o dinheiro dele do caixa, na mesma forma
    const outro = await novoVale(70);
    expect((await request(app).post(`/c/${loja}/sales/${outro.saleId}/cancel`).send({ reason: 'x' })).status).toBe(200);
    expect((await st()).totais_ao_vivo).toEqual(b.totais_ao_vivo);
  });

  test('fechamento: o dinheiro do vale está na gaveta e na forma, fora de Vendas, em linha própria', async () => {
    const st = async () => (await request(app).get(`/c/${loja}/caixa/status`)).body.sessao_ativa;
    const a = await st();
    await novoVale(100);
    const b = await st();
    expect(r2(b.totais_ao_vivo.vale_presente_vendido - (a.totais_ao_vivo.vale_presente_vendido || 0))).toBe(100);
    expect(r2(b.totais_ao_vivo.dinheiro - a.totais_ao_vivo.dinheiro)).toBe(100);
    expect(r2(b.dinheiro_em_caixa - a.dinheiro_em_caixa)).toBe(100);
    expect(r2(b.totais_ao_vivo.outros)).toBe(r2(a.totais_ao_vivo.outros));
    // o total de entradas de dinheiro soma a entrada do vale
    expect(r2(b.totais_ao_vivo.geral - a.totais_ao_vivo.geral)).toBe(100);
    const vendas = await doPeriodo();
    const f = await request(app).post(`/c/${loja}/caixa/fechar`).send({ dinheiro_contado: b.dinheiro_em_caixa });
    expect(f.status).toBeLessThan(300);
    const fechado = f.body.fechamento || f.body;
    expect(fechado.vale_presente_vendido).toBe(b.totais_ao_vivo.vale_presente_vendido);
    expect(r2(fechado.total_vendas)).toBeLessThanOrEqual(vendas);
  });
});
