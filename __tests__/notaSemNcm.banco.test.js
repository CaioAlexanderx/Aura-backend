// ============================================================
// AURA. — Produto sem NCM deixa a nota pendente — Postgres real (22/12/2026)
//
// Os tres caminhos que montam nota de mercadoria: NFC-e do Caixa, NF-e de
// devolucao e nota automatica do pedido online. Em cada um:
//   - nenhum item de mercadoria sai com NCM 00000000 (conferido no XML do
//     xmlBuilder de verdade; so a conversa com a Sefaz e de mentira);
//   - a nota pendente nao consome numero e diz qual produto falta;
//   - com o NCM preenchido, a mesma linha vira a nota, com a unidade certa.
// Tudo dentro de UMA transacao revertida no fim. Dados ficticios.
// ============================================================
'use strict';

const { v4: uuid } = require('uuid');

const mockDono = uuid();
const mockXml = [];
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
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
const mockAutorizada = (xml) => ({
  status: 'autorizado', chave_acesso: '3'.repeat(44), protocolo: 'P1', codigo_status: '100',
  motivo_status: 'Autorizado', xml_signed: xml, tp_emis: 1, provider: 'sefaz_sp',
});
const mockNfce = async (company, payload) => {
  const { infNfeXml } = jest.requireActual('../src/services/sefazSp/xmlBuilder')
    .buildInfNfe(company, payload, { tpAmb: 1, tpEmis: 1, cNF: '12345678' });
  mockXml.push(infNfeXml);
  return mockAutorizada(infNfeXml);
};
jest.mock('../src/services/sefazSp', () => ({ emitNfce: jest.fn((...a) => mockNfce(...a)) }));
jest.mock('../src/services/nuvemfiscal', () => ({
  ...jest.requireActual('../src/services/nuvemfiscal'),
  emitNfce: jest.fn((...a) => mockNfce(...a)),
}));
jest.mock('../src/services/sefazSp/nfe55', () => {
  const real = jest.requireActual('../src/services/sefazSp/nfe55');
  return {
    ...real,
    emitNfeDevolucao55: jest.fn(async (company, p) => {
      const { infNfeXml } = real.buildInfNfe55Devolucao(company, { ...p, refNFe: p.originalChave }, { tpAmb: 1, cNF: '12345678' });
      mockXml.push(infNfeXml);
      return mockAutorizada(infNfeXml);
    }),
  };
});

const express = require('express');
const request = require('supertest');
const { abrir } = require('./helpers/bancoRevertido');
const { criarColunasDeProducao } = require('./helpers/colunasDeProducao');
const db = require('../src/config/database');
const lojaEvents = require('../src/services/lojaEvents');
const nfseAutomatica = require('../src/services/nfseAutomatica');
const { onOrderConfirmed } = require('../src/services/digitalOrderConfirmation');
const { unidadeDaNota, ncmValido, mensagemSemNcm } = require('../src/services/ncmDaNota');

jest.setTimeout(60000);

const matriz = uuid(); const loja = uuid();
const vestido = uuid(); const tenis = uuid(); const cinto = uuid(); const doGrupo = uuid(); const ajuste = uuid();
let banco; let app;
const q = (sql, params) => banco.q(sql, params);
const linhas = (saleId, tipo = 'nfce') => q('SELECT * FROM nfce_emissions WHERE sale_id=$1 AND tipo=$2 ORDER BY created_at', [saleId, tipo]);
const contadores = async () => (await q('SELECT next_number, next_number_sefaz_sp, next_number_nfe55 FROM nfce_config WHERE company_id=$1', [loja]))[0];
const porNcm = (id, ncm) => q('UPDATE products SET ncm=$2 WHERE id=$1', [id, ncm]);
const ncms = (xml) => [...xml.matchAll(/<NCM>(\d+)<\/NCM>/g)].map((m) => m[1]);
const unidades = (xml) => [...xml.matchAll(/<uCom>([^<]+)<\/uCom><qCom>/g)].map((m) => m[1]);

beforeAll(async () => {
  for (const m of ['log', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  banco = await abrir(db);
  await criarColunasDeProducao(banco.q);
  await q('ALTER TABLE digital_order_items ADD COLUMN IF NOT EXISTS variant_id UUID');
  jest.spyOn(nfseAutomatica, 'aoFinalizarVenda').mockReturnValue(false);
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [mockDono, `fx-${mockDono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings) VALUES ($1,$2,'Matriz Ltda','Matriz','negocio','{}')`, [matriz, mockDono]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_owner_company_id, cnpj, tax_regime, inscricao_estadual, ibge_code,
             address_street, address_number, address_district, address_city, address_state, address_zip, pdv_settings)
           VALUES ($1,$2,'Loja Ltda','Loja','negocio',$3,'11222333000181','simples_nacional','111222333444','3524402',
             'Rua A','1','Centro','Jacarei','SP','12327000','{}')`, [loja, mockDono, matriz]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty, unit, ncm, is_group_shared) VALUES
             ($1,$6,'Vestido',100,40,500,'un','62044200',false), ($2,$6,'Tenis',80,30,500,'par',NULL,false),
             ($3,$6,'Cinto',30,10,500,'pç','00000000',false), ($4,$7,'Batom do grupo',25,5,500,'un','33049910',true),
             ($5,$6,'Ajuste de barra',20,0,0,'srv',NULL,false)`, [vestido, tenis, cinto, doGrupo, ajuste, loja, matriz]);
  await q(`INSERT INTO nfce_config (company_id, is_active, ambiente, uf, serie_nfce, next_number, serie_sefaz_sp, next_number_sefaz_sp, provider, csc_id, csc_token_enc)
           VALUES ($1, true, 'producao', 'SP', 1, 500, 2, 900, 'sefaz_sp', '1', 'x')`, [loja]);
  await q(`INSERT INTO company_certificates (company_id, pfx_enc, pfx_iv, password_enc, not_after)
           VALUES ($1, '\\x00', '\\x00', 'x', NOW() + INTERVAL '1 year')`, [loja]);
  app = express();
  app.use(express.json());
  app.use('/c/:id', require('../src/middleware/auth').requireAuth);
  app.use('/c/:id/pdv', require('../src/routes/pdv'));
  app.use('/c/:id/sales', require('../src/routes/sales'));
  app.use('/c/:id/nfce', require('../src/routes/nfce'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message, code: err.code }));
});
afterAll(async () => { if (banco) await banco.fechar(); });
beforeEach(async () => {
  mockXml.length = 0;
  lojaEvents.emit.mockClear();
  await porNcm(tenis, null);
  await porNcm(cinto, '00000000');
});
// Nenhum XML de nenhum teste leva mercadoria com NCM zerado.
afterEach(() => { for (const xml of mockXml) expect(ncms(xml)).not.toContain('00000000'); });

const item = (id, nome, preco, qtd = 1) => ({ product_id: id, product_name: nome, quantity: qtd, unit_price: preco });
const VESTIDO = item(vestido, 'Vestido', 100); const TENIS = item(tenis, 'Tenis', 80); const CINTO = item(cinto, 'Cinto', 30);
const total = (itens) => itens.reduce((s, i) => s + i.quantity * i.unit_price, 0);
async function vender(itens) {
  const r = await request(app).post(`/c/${loja}/pdv/sale`).send({ items: itens, payment_method: 'pix' });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return r.body.sale.id;
}
const emitir = (saleId, itens, mais = {}) => request(app).post(`/c/${loja}/nfce/emit`).send({
  sale_id: saleId, tipo: 'nfce', items: itens, payments: [{ method: 'pix', value: total(itens) }], ...mais,
});

describe('NFC-e do Caixa', () => {
  test('um produto sem NCM segura a nota inteira, sem numero, e a venda fica', async () => {
    const itens = [VESTIDO, TENIS];
    const saleId = await vender(itens);
    const antes = await contadores();
    const r = await emitir(saleId, itens);
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: 'NFCE_PRODUTO_SEM_NCM', produtos: [{ product_id: tenis, nome: 'Tenis' }], nfce: { status: 'pendente', numero: null },
      error: 'A nota ficou pendente: falta o NCM de "Tenis". Preencha no cadastro do produto e emita a nota.',
    });
    expect(mockXml).toHaveLength(0);
    expect(await contadores()).toEqual(antes);
    const [nota, ...outras] = await linhas(saleId);
    expect(outras).toHaveLength(0);
    expect(nota).toMatchObject({ status: 'pendente', numero: null, chave_acesso: null, error_message: r.body.error });
    expect(Number(nota.total_nfce)).toBe(180);
    expect((await q('SELECT status FROM sales WHERE id=$1', [saleId]))[0].status).not.toBe('cancelled');
    // o lojista ve no detalhe da venda e na lista de notas
    const detalhe = await request(app).get(`/c/${loja}/sales/${saleId}`);
    expect(detalhe.body.fiscal[0]).toMatchObject({ status: 'pendente', error_message: r.body.error });
    const lista = await request(app).get(`/c/${loja}/nfce?status=pendente`);
    expect(JSON.stringify(lista.body)).toContain(nota.id);
  });

  test('tentar de novo nao duplica; com o NCM, a MESMA linha vira a nota, com a unidade do cadastro', async () => {
    const itens = [VESTIDO, TENIS, CINTO];
    const saleId = await vender(itens);
    const um = await emitir(saleId, itens);
    expect(um.body.produtos.map((p) => p.nome)).toEqual(['Tenis', 'Cinto']);
    await porNcm(tenis, '64041100');
    const dois = await emitir(saleId, itens);
    expect([dois.status, dois.body.produtos.map((p) => p.nome)]).toEqual([422, ['Cinto']]);
    expect(await linhas(saleId)).toHaveLength(1);
    await porNcm(cinto, '4203.30.00');
    const antes = await contadores();
    const tres = await emitir(saleId, itens);
    expect([tres.status, tres.body.error]).toEqual([201, undefined]);
    expect(ncms(mockXml[0])).toEqual(['62044200', '64041100', '42033000']);
    expect(unidades(mockXml[0])).toEqual(['UN', 'PAR', 'PC']);
    const notas = await linhas(saleId);
    expect(notas).toHaveLength(1);
    expect(notas[0]).toMatchObject({ id: um.body.nfce.id, status: 'autorizada', numero: antes.next_number_sefaz_sp, error_message: null });
    expect((await contadores()).next_number_sefaz_sp).toBe(antes.next_number_sefaz_sp + 1);
  });

  test('servico fica fora e nao pede NCM; o produto da matriz acha o NCM dela; frete nao trava', async () => {
    const itens = [item(doGrupo, 'Batom do grupo', 25), item(ajuste, 'Ajuste de barra', 20)];
    const saleId = await vender(itens);
    const r = await emitir(saleId, itens);
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(ncms(mockXml[0])).toEqual(['33049910']);
    const comFrete = await request(app).post(`/c/${loja}/nfce/emit`).send({
      items: [TENIS, { product_id: 'frete', product_name: 'Frete', quantity: 1, unit_price: 10 }], payments: [{ method: 'pix', value: 90 }],
    });
    expect(comFrete.body.produtos).toEqual([{ product_id: tenis, nome: 'Tenis' }]);
  });

  test('nota avulsa sem NCM: diz o produto e nao grava nada', async () => {
    const n = async () => (await q('SELECT COUNT(*)::int AS n FROM nfce_emissions WHERE company_id=$1', [loja]))[0].n;
    const antes = [await n(), await contadores()];
    const r = await request(app).post(`/c/${loja}/nfce/emit`).send({ items: [{ product_name: 'Caneca', quantity: 1, unit_price: 10, ncm: '00000000' }], payment_method: 'pix' });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ produtos: [{ product_id: null, nome: 'Caneca' }], nfce: null });
    expect([await n(), await contadores()]).toEqual(antes);
  });

  test('venda cancelada leva a nota pendente junto', async () => {
    const saleId = await vender([TENIS]);
    await emitir(saleId, [TENIS]);
    expect(await linhas(saleId)).toHaveLength(1);
    const c = await request(app).post(`/c/${loja}/sales/${saleId}/cancel`).send({ reason: 'teste' });
    expect([c.status, c.body.error]).toEqual([200, undefined]);
    expect(await linhas(saleId)).toHaveLength(0);
  });
});

describe('NF-e de devolucao', () => {
  test('sem NCM fica pendente, sem numero; com o NCM, reemitir tira a nota', async () => {
    // A venda saiu com NCM; depois o cadastro perdeu o NCM do tenis.
    await porNcm(tenis, '64041100');
    const itens = [VESTIDO, TENIS];
    const saleId = await vender(itens);
    expect((await emitir(saleId, itens)).status).toBe(201);
    // Passou o prazo de cancelar: a troca vai por NF-e de devolucao.
    await q(`UPDATE nfce_emissions SET authorized_at = NOW() - INTERVAL '3 days' WHERE sale_id=$1`, [saleId]);
    await q(`UPDATE sales SET created_at = NOW() - INTERVAL '3 days' WHERE id=$1`, [saleId]);
    await porNcm(tenis, null);
    mockXml.length = 0;
    const antes = await contadores();
    const vendidos = await q('SELECT id, product_id, unit_price::float AS unit_price FROM sale_items WHERE sale_id=$1', [saleId]);
    const nomes = { [vestido]: 'Vestido', [tenis]: 'Tenis' };
    const t = await request(app).post(`/c/${loja}/pdv/troca`).send({
      original_sale_ids: [saleId], new_items: [], refund_splits: [{ method: 'pix', amount: 180 }],
      returned_items: vendidos.map((i) => ({
        original_sale_id: saleId, original_sale_item_id: i.id, product_id: i.product_id, quantity: 1, unit_price: i.unit_price,
        product_name_snapshot: nomes[i.product_id],
      })),
    });
    expect([t.status, t.body.error]).toEqual([201, undefined]);
    const trocaId = t.body.sale.id;
    expect(t.body.fiscal.per_origin[0]).toMatchObject({ strategy: 'devolucao_55', status: 'pendente', produtos: [{ product_id: tenis, nome: 'Tenis' }] });
    expect(t.body.fiscal.per_origin[0].error).toContain('falta o NCM de "Tenis"');
    expect(mockXml).toHaveLength(0);
    expect(await contadores()).toEqual(antes);
    const [pendente] = await linhas(trocaId, 'nfe_devolucao');
    expect(pendente).toMatchObject({ status: 'pendente', numero: null });
    expect(pendente.error_message).toContain('"Tenis"');

    const reemitir = () => request(app).post(`/c/${loja}/pdv/troca/${trocaId}/reemitir-fiscal`).send({});
    expect((await reemitir()).body.fiscal.per_origin[0].status).toBe('pendente');
    expect(await contadores()).toEqual(antes);
    await porNcm(tenis, '64041100');
    expect((await reemitir()).body.fiscal.per_origin[0].status).toBe('autorizada');
    expect(ncms(mockXml[0]).sort()).toEqual(['62044200', '64041100']);
    expect(unidades(mockXml[0]).sort()).toEqual(['PAR', 'UN']);
    expect((await contadores()).next_number_nfe55).toBe(antes.next_number_nfe55 + 1);
    expect((await linhas(trocaId, 'nfe_devolucao'))[0]).toMatchObject({ status: 'autorizada', error_message: null });
  });
});

describe('nota automatica do pedido online', () => {
  let seq = 9100;
  async function pedido(itens) {
    const id = uuid();
    await q(`INSERT INTO digital_orders (id, company_id, order_number, customer_name, customer_phone, subtotal, total, status, payment_method, nfce_requested)
             VALUES ($1, $2, $3, 'Cliente Fixture', '11999990000', $4, $4, 'confirmed', 'pix', true)`, [id, loja, ++seq, total(itens)]);
    for (const i of itens) {
      await q(`INSERT INTO digital_order_items (order_id, product_id, product_name, unit_price, quantity, subtotal) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, i.product_id, i.product_name, i.unit_price, i.quantity, i.unit_price * i.quantity]);
    }
    return id;
  }
  const notaDo = async (id) => (await q('SELECT e.* FROM digital_orders o JOIN nfce_emissions e ON e.id = o.nfce_id WHERE o.id=$1', [id]))[0];

  test('com NCM no cadastro, sai com o NCM e a unidade dele', async () => {
    await porNcm(tenis, '64041100');
    const id = await pedido([TENIS, item(doGrupo, 'Batom do grupo', 25), item(ajuste, 'Ajuste de barra', 20)]);
    await onOrderConfirmed(id);
    expect(ncms(mockXml[0])).toEqual(['64041100', '33049910']);
    expect(unidades(mockXml[0])).toEqual(['PAR', 'UN']);
    expect(await notaDo(id)).toMatchObject({ status: 'autorizada' });
  });

  test('sem NCM: pedido confirma, nota pendente sem numero, sino avisa, e a nota sai depois na mesma linha', async () => {
    const id = await pedido([VESTIDO, TENIS]);
    const antes = await contadores();
    await onOrderConfirmed(id);
    expect(mockXml).toHaveLength(0);
    expect(await contadores()).toEqual(antes);
    const pendente = await notaDo(id);
    expect(pendente).toMatchObject({ status: 'pendente', numero: null, sale_id: null });
    expect(pendente.error_message).toContain('falta o NCM de "Tenis"');
    const aviso = lojaEvents.emit.mock.calls.find(([tipo]) => tipo === 'loja_nfce_falhou');
    expect(aviso[2].body).toBe(`O cliente pediu nota fiscal, e ela está pendente: ${pendente.error_message.replace('A nota ficou pendente: ', '')}`);

    await porNcm(tenis, '64041100');
    const reemitir = () => request(app).post(`/c/${loja}/nfce/emit`).send({
      nota_pendente_id: pendente.id, items: pendente.items, payment_method: pendente.payment_method, customer_name: pendente.customer_name,
    });
    const r = await reemitir();
    expect([r.status, r.body.error]).toEqual([201, undefined]);
    expect(ncms(mockXml[0])).toEqual(['62044200', '64041100']);
    expect(await notaDo(id)).toMatchObject({ id: pendente.id, status: 'autorizada', numero: antes.next_number_sefaz_sp });
    // clicar de novo devolve a mesma nota
    const outra = await reemitir();
    expect([outra.status, outra.body.idempotent, outra.body.nfce.id]).toEqual([200, true, pendente.id]);
    expect(mockXml).toHaveLength(1);
  });
});

describe('regras puras', () => {
  test.each([['par', 'PAR'], ['pç', 'PC'], ['m²', 'M2'], [' cartela ', 'CARTEL'], ['L', 'L'], ['', 'UN'], [null, 'UN'], ['12', 'UN'], ['srv', 'UN']])(
    'unidade %s vira %s', (de, para) => expect(unidadeDaNota(de)).toBe(para));
  test.each([['6109.10.00', '61091000'], ['00000000', null], ['', null], [null, null], ['6109', null]])(
    'NCM %s vira %s', (de, para) => expect(ncmValido(de)).toBe(para));
  test('a frase cita ate tres produtos e conta o resto', () => {
    const p = (n) => ({ product_id: vestido, nome: n });
    const P = (nome, product_id = 'x') => ({ product_id, nome });
    expect(mensagemSemNcm([P('Parafuso', null)])).toBe('A nota ficou pendente: "Parafuso" foi digitado na venda, sem cadastro, e está sem NCM. Cadastre no Estoque com o NCM, troque o item na venda e emita a nota.');
    expect(mensagemSemNcm([P('A'), P('B'), P('C'), P('D')])).toBe('A nota ficou pendente: falta o NCM de "A", "B", "C" e mais 1. Preencha no cadastro de cada produto e emita a nota.');
    expect(mensagemSemNcm([P('A'), P('Parafuso', null)])).toBe('A nota ficou pendente: falta o NCM de "A" e "Parafuso". "Parafuso" foi digitado na venda, sem cadastro: cadastre no Estoque com o NCM, troque o item na venda e emita a nota.');
    expect(mensagemSemNcm([p('A'), p('B')])).toContain('falta o NCM de "A" e "B".');
    expect(mensagemSemNcm([p('A'), p('B'), p('C'), p('D'), p('E')])).toContain('falta o NCM de "A", "B", "C" e mais 2.');
  });
});
