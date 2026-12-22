// ============================================================
// AURA. — A nota leva a forma de pagamento da venda (22/12/2026)
//
// Com uma forma só, a tela não manda payments[] e o emissor próprio escrevia
// tPag 01 (Dinheiro) em Pix, cartão, débito e crediário. Aqui trava, no XML
// montado de verdade (xmlBuilder real) e pela rota /nfce/emit:
//   1. uma nota por forma, com e sem lista;
//   2. forma desconhecida é 99, nunca 01;
//   3. a forma vem da venda gravada; o corpo só vale sem venda;
//   4. no crediário, os recebimentos das parcelas não viram forma da nota.
// db mockado: roda sem Postgres.
// ============================================================
'use strict';

const supertest = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

const SECRET = process.env.JWT_SECRET || 'aura-test-secret-2026';
const CID = '00000000-0000-0000-0000-0000000000c1';
const VENDA = '99999999-9999-4999-8999-999999999999';
const PRODUTO = '11111111-1111-4111-8111-111111111111';
const auth = { Authorization: `Bearer ${jwt.sign({ id: 'u1', role: 'client', plan: 'negocio' }, SECRET, { expiresIn: '1h' })}` };

const EMPRESA = {
  id: CID, cnpj: '11222333000181', legal_name: 'Loja Exemplo LTDA', trade_name: 'Loja Exemplo',
  address_street: 'Rua A', address_number: '10', address_neighborhood: 'Centro',
  address_city: 'Jacarei', address_state: 'SP', address_zip: '12327000',
  inscricao_estadual: '111222333444', ibge_code: '3524402', tax_regime: 'simples_nacional',
};
const CONFIG = {
  id: 'cfg-1', company_id: CID, provider: 'sefaz_sp', is_active: true, ambiente: 'producao', uf: 'SP',
  serie_nfce: 1, next_number: 500, serie_sefaz_sp: 2, next_number_sefaz_sp: 900,
  csc_id: '1', csc_token_enc: 'x', inscricao_estadual: '111222333444',
};

let query;
let xmls;
let app;

/** venda: null (não achada), Error (falha de leitura) ou { payment_method, total_amount, pagamentos }. */
function montar(venda) {
  jest.resetModules();
  xmls = [];
  query = jest.fn(async (sql, params = []) => {
    if (/FROM sale_payments p WHERE p\.sale_id/.test(sql)) {
      if (venda instanceof Error) throw venda;
      return { rows: venda ? [venda] : [] };
    }
    if (/SELECT serie_sefaz_sp|SELECT provider_used/.test(sql)) return { rows: [] };
    if (/FROM company_certificates/.test(sql)) return { rows: [{ ok: 1 }] };
    if (/SELECT \* FROM nfce_config/.test(sql)) return { rows: [CONFIG] };
    if (/FROM products/.test(sql)) return { rows: [{ id: PRODUTO, ncm: '61091000', tax_profile: null, unit: 'UN' }] };
    if (/FROM companies WHERE id=/.test(sql)) return { rows: [{ ...EMPRESA }] };
    if (/UPDATE nfce_config SET next_number/.test(sql)) return { rows: [{ numero: 900 }] };
    if (/INSERT INTO nfce_emissions/.test(sql)) return { rows: [{ id: 'em-1', company_id: CID, numero: params[3] }] };
    if (/SELECT \* FROM nfce_emissions WHERE id=/.test(sql)) return { rows: [{ id: 'em-1', status: 'autorizada' }] };
    return { rows: [] };
  });
  const xmlBuilder = jest.requireActual('../src/services/sefazSp/xmlBuilder');
  jest.doMock('../src/config/database', () => ({ query, queryRetry: query, isTransientConnError: () => false, connect: jest.fn() }));
  jest.doMock('../src/services/sefazSp', () => ({
    emitNfce: jest.fn(async (company, payload) => {
      const { infNfeXml } = xmlBuilder.buildInfNfe(company, payload, { tpAmb: 1, tpEmis: 1, cNF: '12345678', dhEmi: '2026-12-22T10:00:00-03:00' });
      xmls.push(infNfeXml);
      return { status: 'autorizado', chave_acesso: '3'.repeat(44), protocolo: 'P1', codigo_status: '100', provider: 'sefaz_sp', xml_signed: infNfeXml };
    }),
  }));
  jest.doMock('../src/middleware/auditLog', () => ({ logAuditAction: jest.fn() }));
  app = express();
  app.use(express.json());
  app.use('/c/:id/nfce', require('../src/routes/nfce'));
}

const emitir = (extra) => supertest(app).post(`/c/${CID}/nfce/emit`).set(auth).send({
  tipo: 'nfce', items: [{ product_id: PRODUTO, product_name: 'Camiseta', quantity: 1, unit_price: 100 }], ...extra,
});

/** [{ tPag, vPag, indPag, xPag, cartao }] do XML da última nota. */
function pagamentosDoXml() {
  const pega = (t, n) => (t.match(new RegExp(`<${n}>([^<]*)</${n}>`)) || [])[1];
  return [...xmls[xmls.length - 1].matchAll(/<detPag>(.*?)<\/detPag>/g)].map(([, t]) => ({
    tPag: pega(t, 'tPag'), vPag: pega(t, 'vPag'), indPag: pega(t, 'indPag'), xPag: pega(t, 'xPag'), cartao: /<card><tpIntegra>2</.test(t),
  }));
}
const formaGravadaNaNota = () => query.mock.calls.find(([sql]) => /INSERT INTO nfce_emissions/.test(sql))[1][12];

beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

// Pix segue 99 "PIX": é como já é autorizado na venda dividida.
const FORMAS = [
  ['dinheiro', { tPag: '01', indPag: '0' }],
  ['pix', { tPag: '99', indPag: '0', xPag: 'PIX' }],
  ['cartao', { tPag: '03', indPag: '0', cartao: true }],
  ['debito', { tPag: '04', indPag: '0', cartao: true }],
  ['crediario', { tPag: '05', indPag: '1' }],
  ['crediario_credito', { tPag: '05', indPag: '0' }],
  ['credito_cliente', { tPag: '05', indPag: '0' }],
  ['vale_presente', { tPag: '12', indPag: '0' }],
  ['forma_que_nao_existe', { tPag: '99', indPag: '0', xPag: 'Outros' }],
];

describe.each(FORMAS)('venda em %s', (forma, esperado) => {
  const naNota = { xPag: undefined, cartao: false, ...esperado, vPag: '100.00' };

  test('sem lista: a forma vem da venda gravada', async () => {
    montar({ payment_method: forma, total_amount: '100.00', pagamentos: null });
    const r = await emitir({ sale_id: VENDA, payment_method: forma });
    expect(r.status).toBe(201);
    expect(pagamentosDoXml()).toEqual([naNota]);
    expect(formaGravadaNaNota()).toBe(forma);
  });

  test('com lista', async () => {
    montar(null);
    const r = await emitir({ sale_id: VENDA, payments: [{ method: forma, value: 100 }] });
    expect(r.status).toBe(201);
    expect(pagamentosDoXml()).toEqual([naNota]);
  });
});

describe('de onde vem a forma', () => {
  const tpags = () => pagamentosDoXml().map((p) => [p.tPag, p.vPag]);

  test('a venda gravada manda, mesmo se a tela disser outra coisa', async () => {
    montar({ payment_method: 'debito', total_amount: '100.00', pagamentos: [{ method: 'debito', value: 100 }] });
    await emitir({ sale_id: VENDA, payment_method: 'dinheiro' });
    expect(tpags()).toEqual([['04', '100.00']]);
  });

  test('venda dividida sem lista: as duas formas, somando o total', async () => {
    montar({ payment_method: 'pix', total_amount: '100.00', pagamentos: [{ method: 'pix', value: 60 }, { method: 'cartao', value: 40 }] });
    await emitir({ sale_id: VENDA, payment_method: 'pix' });
    expect(tpags()).toEqual([['99', '60.00'], ['03', '40.00']]);
    expect(JSON.parse(formaGravadaNaNota())).toEqual([{ method: 'pix', value: 60 }, { method: 'cartao', value: 40 }]);
  });

  test('crediario com parcelas ja recebidas em Pix e dinheiro continua crediario', async () => {
    montar({ payment_method: 'crediario', total_amount: '100.00', pagamentos: [{ method: 'pix', value: 50 }, { method: 'dinheiro', value: 50 }] });
    await emitir({ sale_id: VENDA, payment_method: 'crediario' });
    expect(tpags()).toEqual([['05', '100.00']]);
  });

  test('divisao gravada que nao fecha com a venda nao e usada', async () => {
    montar({ payment_method: 'cartao', total_amount: '100.00', pagamentos: [{ method: 'pix', value: 10 }, { method: 'dinheiro', value: 10 }] });
    await emitir({ sale_id: VENDA, payment_method: 'cartao' });
    expect(tpags()).toEqual([['03', '100.00']]);
  });

  test('sem venda, ou com a leitura dela falhando, vale a forma da tela', async () => {
    montar(null);
    await emitir({ payment_method: 'debito' });
    expect(tpags()).toEqual([['04', '100.00']]);
    expect(query.mock.calls.some(([sql]) => /sale_payments p/.test(sql))).toBe(false);
    montar(new Error('banco fora'));
    const r = await emitir({ sale_id: VENDA, payment_method: 'cartao' });
    expect(r.status).toBe(201);
    expect(tpags()).toEqual([['03', '100.00']]);
  });

  test('lista vazia e como nao mandar: le a venda', async () => {
    montar({ payment_method: 'cartao', total_amount: '100.00', pagamentos: null });
    const r = await emitir({ sale_id: VENDA, payment_method: 'cartao', payments: [] });
    expect(r.status).toBe(201);
    expect(tpags()).toEqual([['03', '100.00']]);
    expect(formaGravadaNaNota()).toBe('cartao');
  });

  test('dinheiro com troco, sem lista: vPag = total e sem vTroco, como antes', async () => {
    montar({ payment_method: 'dinheiro', total_amount: '100.00', pagamentos: null });
    await emitir({ sale_id: VENDA, payment_method: 'dinheiro', payment_change: 20 });
    expect(tpags()).toEqual([['01', '100.00']]);
    expect(xmls[0]).not.toMatch(/<vTroco>/);
  });

  test('sem forma nenhuma: dinheiro, como antes', async () => {
    montar(null);
    await emitir({});
    expect(tpags()).toEqual([['01', '100.00']]);
  });

  test('a venda e procurada so na loja que emite', async () => {
    montar(null);
    await emitir({ sale_id: VENDA, payment_method: 'pix' });
    const [sql, params] = query.mock.calls.find(([q]) => /sale_payments p/.test(q));
    expect(sql).toMatch(/s\.company_id = \$2/);
    expect(params).toEqual([VENDA, CID]);
  });
});

describe('nota do pedido on-line', () => {
  test.each([['pix', '17'], ['on_delivery', '99'], ['cartao', '03']])('pedido pago em %s vai com tPag %s', async (forma, tPag) => {
    jest.resetModules();
    const emitNfce = jest.fn(async () => ({ id: 'nf-1', status: 'autorizado' }));
    jest.doMock('../src/services/nuvemfiscal', () => ({ emitNfce }));
    const { emitForDigitalOrder } = require('../src/services/nfceEmissionService');
    const dbClient = {
      query: jest.fn(async (sql) => {
        if (/FROM digital_orders WHERE/.test(sql)) return { rows: [{ id: 'p-1', company_id: CID, payment_method: forma, total: 100 }] };
        if (/FROM products/.test(sql)) return { rows: [{ id: PRODUTO, ncm: '61091000', unit: 'par' }] };
        if (/FROM digital_order_items/.test(sql)) return { rows: [{ product_id: PRODUTO, product_name: 'Camiseta', quantity: 1, unit_price: 100, total_price: 100 }] };
        if (/FROM nfce_config/.test(sql)) return { rows: [{ ...CONFIG, provider: null }] };
        if (/FROM companies WHERE/.test(sql)) return { rows: [{ ...EMPRESA }] };
        if (/INSERT INTO nfce_emissions/.test(sql)) return { rows: [{ id: 'em-1' }] };
        return { rows: [{ numero: 1, next_number: 2 }] };
      }),
    };
    await emitForDigitalOrder({ orderId: 'p-1', dbClient });
    expect(emitNfce).toHaveBeenCalledTimes(1);
    expect(emitNfce.mock.calls[0][1].payment_method).toBe(tPag);
    expect(emitNfce.mock.calls[0][1].items[0]).toEqual(expect.objectContaining({ ncm: '61091000', unit: 'PAR' }));
  });
});
