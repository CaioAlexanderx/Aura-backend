// ============================================================
// AURA. — Vale-presente: o que as telas contam e escrevem — Postgres real
//
// Fechamento (vendas, valor pago com vale e trocas), "vendas hoje", situação
// do lucro, descrição do lançamento e as frases de recusa que a lojista lê.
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

jest.setTimeout(60000);

const loja = uuid(); const A = uuid(); const B = uuid(); const cliente = uuid();
const c = `/c/${loja}`;
let banco; let app;
const q = (sql, params) => banco.q(sql, params);

beforeAll(async () => {
  for (const m of ['log', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  banco = await abrir(db);
  await criarColunasDeProducao(banco.q);
  jest.spyOn(nfseAutomatica, 'aoFinalizarVenda').mockReturnValue(false);
  vale._resetCache();
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [mockDono, `fx-${mockDono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings) VALUES ($1,$2,'Loja Centro Ltda','Loja Centro','essencial','{"crediario_enabled":true}')`, [loja, mockDono]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1,$3,'Bolsa',60,20,500), ($2,$3,'Casaco',108,40,500)`, [A, B, loja]);
  await q(`INSERT INTO customers (id, company_id, name, phone) VALUES ($1,$2,'Cliente Teste','11900000001')`, [cliente, loja]);
  app = express();
  app.use(express.json());
  app.use('/c/:id', require('../src/middleware/auth').requireAuth);
  for (const [caminho, rota] of [['pdv', 'pdv'], ['sales', 'sales'], ['caixa', 'caixa'], ['transactions', 'transactions'], ['nfce', 'nfce'], ['ai/insights', 'aiInsights']]) {
    app.use(`/c/:id/${caminho}`, require(`../src/routes/${rota}`)); // eslint-disable-line global-require
  }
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
async function novoVale(valor) {
  const b = await vender({ items: [], vales_presente: [{ valor }], payments: [{ method: 'dinheiro', value: valor }] });
  return { saleId: b.sale.id, codigo: b.vale_presente.vendidos[0].codigo };
}
async function trocar(saleId, novos, mais) {
  const [i] = await q('SELECT id, product_id, unit_price::float AS preco FROM sale_items WHERE sale_id = $1', [saleId]);
  const r = await request(app).post(`${c}/pdv/troca`).send({
    original_sale_ids: [saleId], nfce_strategy: 'none', new_items: novos,
    returned_items: [{ original_sale_id: saleId, original_sale_item_id: i.id, product_id: i.product_id, quantity: 1, unit_price: i.preco }], ...mais,
  });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return r.body.sale.id;
}
const hoje = async (contexto) => {
  const r = await request(app).get(`${c}/ai/insights/${contexto}`);
  const i = (r.body.insights || r.body).find((x) => ['today-sales', 'sales-d'].includes(x.id));
  return i ? [i.title, i.description] : null;
};

test('"vendas hoje": a venda só de vale e a cancelada ficam de fora', async () => {
  await novoVale(50);
  expect([await hoje('financeiro'), await hoje('dashboard')]).toEqual([null, null]);
  await vender({ items: [item(A, 60)], payment_method: 'pix' });
  const cancelada = await vender({ items: [item(A, 60)], payment_method: 'pix' });
  await request(app).post(`${c}/sales/${cancelada.sale.id}/cancel`).send({ reason: 'x' });
  expect(await hoje('financeiro')).toEqual(['1 venda hoje', 'Faturamento: R$ 60,00']);
  expect((await hoje('dashboard'))[0]).toBe('1 venda hoje - R$ 60,00');
});

const comCaixa = (ligado) => q(`UPDATE companies SET pdv_settings = pdv_settings || jsonb_build_object('caixa_enabled', $2::boolean) WHERE id = $1`, [loja, ligado]);

test('fechamento: conta a compra paga só com vale e diz quanto foi pago com ele, nas vendas e nas trocas', async () => {
  await comCaixa(true);
  expect((await request(app).post(`${c}/caixa/abrir`).send({ troco_inicial: 0 })).status).toBeLessThan(300);
  // A sessão conta a partir de agora: o que veio antes, no mesmo NOW() da
  // transação de teste, vai para ontem.
  await q(`UPDATE sales SET created_at = created_at - INTERVAL '1 day' WHERE company_id = $1`, [loja]);
  await q(`UPDATE vale_presente_pagamentos SET created_at = created_at - INTERVAL '1 day' WHERE company_id = $1`, [loja]);
  const status = async () => (await request(app).get(`${c}/caixa/status`)).body.sessao_ativa.totais_ao_vivo;
  const v = await novoVale(500);
  expect('vale_presente_usado' in await status()).toBe(false);
  const pix = await vender({ items: [item(A, 60)], payment_method: 'pix' }); // conta
  const noVale = await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] }); // só vale: conta
  await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 20), { method: 'pix', value: 40 }] }); // conta
  await vender({ items: [item(A, 60)], customer_id: cliente, credit_amount: 60, credit_installments: 1, payments: [{ method: 'crediario', value: 60 }] }); // hoje não conta
  const cancelada = await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] });
  await request(app).post(`${c}/sales/${cancelada.sale.id}/cancel`).send({ reason: 'x' });
  const pagou = await trocar(pix.sale.id, [item(B, 108)], { payment_splits: [{ method: 'vale_presente', amount: 48, codigo: v.codigo }] });
  const voltou = await trocar(noVale.sale.id, [], { refund_splits: [] });

  const vivo = await status();
  expect([vivo.vale_presente_vendido, vivo.vale_presente_usado, vivo.pix, vivo.dinheiro]).toEqual([500, 80, 100, 500]);
  const f = await request(app).post(`${c}/caixa/fechar`).send({ dinheiro_contado: 500 });
  expect(f.status).toBeLessThan(300);
  const fechado = f.body.fechamento || f.body;
  const sessao = (await q('SELECT id FROM caixa_sessoes WHERE company_id = $1', [loja]))[0].id;
  const g = await request(app).get(`${c}/caixa/sessao/${sessao}`);
  const detalhe = g.body.sessao || g.body;
  for (const r of [fechado, detalhe]) {
    expect([r.sales_count, Number(r.total_vendas), r.vale_presente_usado, r.vale_presente_vendido]).toEqual([3, 240, 80, 500]);
    expect(r.trocas_resumo).toMatchObject({ quantidade: 2, diferenca_recebida: 0, devolvido_cliente: 0, pago_com_vale: 48, devolvido_ao_vale: 60 });
    const [p, d] = [pagou, voltou].map((id) => r.trocas.find((t) => t.id === id));
    expect([p.recebido.total, p.pago_com_vale, 'devolvido_ao_vale' in p]).toEqual([0, 48, false]);
    expect([d.devolvido_cliente.total, d.devolvido_ao_vale, 'pago_com_vale' in d]).toEqual([0, 60, false]);
  }
  await comCaixa(false);
});

test('fechamento de loja sem vale: nenhum campo novo', async () => {
  const outra = uuid(); const p = uuid(); const o = `/c/${outra}`;
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings) VALUES ($1,$2,'Loja Dois','essencial','{"caixa_enabled":true}')`, [outra, mockDono]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1,$2,'Saia',60,20,50)`, [p, outra]);
  await request(app).post(`${o}/caixa/abrir`).send({ troco_inicial: 0 });
  const s = (await request(app).post(`${o}/pdv/sale`).send({ items: [item(p, 60)], payment_method: 'pix' })).body.sale.id;
  const [i] = await q('SELECT id FROM sale_items WHERE sale_id = $1', [s]);
  const t = await request(app).post(`${o}/pdv/troca`).send({
    original_sale_ids: [s], nfce_strategy: 'none', new_items: [], refund_splits: [{ method: 'pix', amount: 60 }],
    returned_items: [{ original_sale_id: s, original_sale_item_id: i.id, product_id: p, quantity: 1, unit_price: 60 }],
  });
  expect([t.status, t.body.error]).toEqual([201, undefined]);
  const f = await request(app).post(`${o}/caixa/fechar`).send({ dinheiro_contado: 0 });
  const r = f.body.fechamento || f.body;
  expect([r.sales_count, r.trocas_resumo.devolvido_cliente]).toEqual([1, 60]);
  expect(JSON.stringify(r)).not.toMatch(/vale/);
});

test('descrição do lançamento: "vale-presente" por extenso; as outras formas não mudam', async () => {
  const v = await novoVale(60);
  const descricao = async (id) => (await q('SELECT description FROM transactions WHERE idempotency_key = $1', ['pdv-sale-' + id]))[0].description;
  const noVale = await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] });
  expect(await descricao(noVale.sale.id)).toBe('Venda PDV - Bolsa (vale-presente)');
  for (const forma of ['pix', 'cartao', 'dinheiro']) {
    expect(await descricao((await vender({ items: [item(A, 60)], payment_method: forma })).sale.id)).toBe(`Venda PDV - Bolsa (${forma})`);
  }
  const w = await novoVale(20);
  const mista = await vender({ items: [item(A, 60)], payments: [usar(w.codigo, 20), { method: 'pix', value: 40 }] });
  expect(await descricao(mista.sale.id)).toBe('Venda PDV - Bolsa (pix)');
});

test('lucro: a venda só de vale tem situação própria, não "troca"', async () => {
  const v = await novoVale(60);
  const comum = await vender({ items: [item(A, 60)], payment_method: 'pix' });
  const troca = await trocar(comum.sale.id, [], { refund_splits: [{ method: 'pix', amount: 60 }] });
  const lista = (await request(app).get(`${c}/sales?limit=200&lucro=1&itens=1`)).body.sales;
  const da = (id) => lista.find((s) => s.id === id);
  expect(da(v.saleId).lucro).toMatchObject({ situacao: 'vale_presente', faturamento: 0, custo: null, lucro: null, margem_pct: null });
  expect(da(v.saleId).itens).toEqual([]);
  expect([da(comum.sale.id).lucro.situacao, da(troca).lucro.situacao]).toEqual(['ok', 'troca']);
  const d = await request(app).get(`${c}/sales/${v.saleId}?lucro=1`);
  expect((d.body.lucro || d.body.sale.lucro).situacao).toBe('vale_presente');
});

test('as recusas da venda do vale: com o saldo intacto e depois de usado', async () => {
  const v = await novoVale(100);
  const [tx] = await q('SELECT id FROM transactions WHERE idempotency_key = $1', ['pdv-vale-presente-' + v.saleId]);
  const inicio = 'Este lançamento vem da venda de um vale-presente no Caixa e não se edita por aqui. ';
  const conferir = async (lancamento, edicao) => {
    for (const r of [
      await request(app).patch(`${c}/transactions/${tx.id}`).send({ amount: 10 }),
      await request(app).delete(`${c}/transactions/${tx.id}`),
    ]) expect([r.status, r.body.code, r.body.error]).toEqual([409, 'VALE_LANCAMENTO_DERIVADO', inicio + lancamento]);
    const e = await request(app).patch(`${c}/sales/${v.saleId}`).send({ payments: [{ method: 'pix', amount: 100 }] });
    expect([e.status, e.body.code, e.body.error]).toEqual([409, 'SALE_TYPE_LOCKED', edicao]);
  };
  await conferir('Para desfazer, cancele a venda.',
    'Esta venda tem vale-presente, então os produtos, a forma de pagamento e o cliente ficam como estão. Para corrigir, cancele a venda e faça de novo.');
  await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] });
  await conferir('O vale-presente já foi usado, então ele fica como está.', 'O vale-presente desta venda já foi usado, então ela fica como está.');
});

test('a venda pelo caminho antigo (PDV_VENDA_CAMINHO=fila) grava o mesmo que a rápida', async () => {
  const retrato = async (saleId) => [
    await q('SELECT type, total_amount::float AS total, vale_presente_vendido::float AS vendido, payment_method FROM sales WHERE id = $1', [saleId]),
    await q('SELECT method, amount::float AS valor FROM sale_payments WHERE sale_id = $1 ORDER BY method', [saleId]),
    await q('SELECT method, amount::float AS valor FROM vale_presente_pagamentos WHERE sale_id = $1 ORDER BY method', [saleId]),
    await q('SELECT tipo, valor::float AS valor FROM vale_presente_movimentos WHERE sale_id = $1 ORDER BY tipo', [saleId]),
    await q(`SELECT type, amount::float AS valor, description, category FROM transactions WHERE company_id = $1 AND idempotency_key LIKE '%' || $2 ORDER BY category`, [loja, saleId]),
  ];
  const fotos = {};
  for (const caminho of ['rapido', 'fila']) {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    try {
      const v = await novoVale(100);
      const vendas = [
        v.saleId,
        (await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 20), { method: 'pix', value: 40 }] })).sale.id,
        (await vender({ items: [item(A, 60)], payments: [usar(v.codigo, 60)] })).sale.id,
        (await vender({ items: [item(A, 60)], vales_presente: [{ valor: 30 }], payments: [{ method: 'dinheiro', value: 50 }, { method: 'pix', value: 40 }] })).sale.id,
      ];
      fotos[caminho] = [];
      for (const id of vendas) fotos[caminho].push(await retrato(id));
    } finally { delete process.env.PDV_VENDA_CAMINHO; }
  }
  expect(fotos.fila).toEqual(fotos.rapido);
  expect(fotos.fila[1][4]).toEqual([expect.objectContaining({ valor: 60, description: 'Venda PDV - Bolsa (pix)' })]);
  expect(fotos.fila[2][4]).toEqual([expect.objectContaining({ valor: 60, description: 'Venda PDV - Bolsa (vale-presente)' })]);
});

test('outras leituras: busca por código de barras, por forma de pagamento, WhatsApp e categoria', async () => {
  await q(`UPDATE products SET barcode = '7890000000017' WHERE id = $1`, [B]);
  const v = await novoVale(100);
  const s = (await vender({ items: [item(B, 108)], payments: [usar(v.codigo, 68), { method: 'pix', value: 40 }] })).sale.id;
  const achou = await request(app).get(`${c}/pdv/sales-by-product-barcode?barcode=7890000000017`);
  expect([achou.status, achou.body.find((x) => x.id === s).vale_presente_devolve]).toEqual([200, { valor: 68, codigo: v.codigo }]);

  // só esta venda, sozinha numa loja: R$ 108 no cabeçalho em Pix viram 40 em Pix e 68 no vale
  const [{ payment_method: cabecalho }] = await q('SELECT payment_method FROM sales WHERE id = $1', [s]);
  await q(`UPDATE sales SET created_at = '2020-05-10 12:00:00+00' WHERE id = $1`, [s]);
  const formas = await vale.repartirPorForma(db, { empresas: [loja], de: '2020-05-01', ate: '2020-06-01', formas: [{ method: cabecalho, total_sales: 1, total_revenue: 108 }] });
  expect(Object.fromEntries(formas.map((f) => [f.method, f.total_revenue]))).toEqual({ pix: 40, vale_presente: 68 });
  expect(formas.reduce((t, f) => t + f.total_sales, 0)).toBe(1);

  const wa = await require('../src/services/waRespostasAura').dadosDaVenda(loja, s);
  expect(wa.formas.map((f) => [f.rotulo, f.valor])).toEqual([['Pix', 40], ['Vale-presente', 68]]);

  // sem a chave da IA a sugestão é "outros" e seria gravada; a categoria do vale não muda
  delete process.env.ANTHROPIC_API_KEY;
  const [tx] = await q('SELECT id FROM transactions WHERE idempotency_key = $1', ['pdv-vale-presente-' + v.saleId]);
  const cat = require('express')().use(express.json()).use('/c/:id/transactions', require('../src/routes/categorize'));
  const sugestao = await request(cat).post(`${c}/transactions/${tx.id}/categorize`).send({ apply: true });
  expect([sugestao.status, sugestao.body.suggestion.suggested_category]).toEqual([200, 'outros']);
  expect(await q('SELECT category FROM transactions WHERE id = $1', [tx.id])).toEqual([{ category: 'Vale-presente vendido' }]);
});

test('os outros textos que chegam à lojista', async () => {
  const v = await novoVale(100);
  const vales = { vales_presente: [{ valor: 50 }], payments: [{ method: 'dinheiro', value: 50 }] };
  const venda = (corpo) => request(app).post(`${c}/pdv/sale`).send(corpo);
  const textos = async (r) => [r.body.code, r.body.error];
  expect(await textos(await venda({ items: [], ...vales, coupon_code: 'X' }))).toEqual(['VALE_SEM_DESCONTO', 'Cupom de desconto não se aplica a vale-presente.']);
  expect(await textos(await venda({ items: [item(A, 60)], ...vales, comanda_id: uuid() }))).toEqual(['VALE_FORA_DESTA_VENDA', 'Para vender um vale-presente, faça uma venda no Caixa.']);
  expect(await textos(await venda({ items: [item(A, 60)], payments: [usar(v.codigo, 80)] }))).toEqual(['VALE_MAIOR_QUE_VENDA', 'O valor do vale-presente passa do que falta pagar (R$ 60,00).']);
  const n = await request(app).post(`${c}/nfce/emit`).send({ sale_id: v.saleId, items: [], payments: [], tipo: 'nfce' });
  expect([n.body.skipped, n.body.message]).toEqual([true, 'Esta venda é só de vale-presente, então não tem nota fiscal. A nota fiscal sai na compra paga com ele.']);
  await q(`UPDATE companies SET pdv_settings = pdv_settings || '{"vale_presente_enabled":false}' WHERE id = $1`, [loja]);
  expect(await textos(await venda({ items: [], ...vales }))).toEqual(['VALE_PRESENTE_DESLIGADO', 'A venda de vale-presente está desligada nas Configurações do Caixa.']);
});
