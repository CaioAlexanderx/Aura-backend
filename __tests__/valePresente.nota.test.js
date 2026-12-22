// ============================================================
// AURA. — Vale-presente na nota fiscal (22/12/2026)
//
// Parecer fiscal, condições 1, 2 e 3, na rota da NFC-e com o XML de verdade:
//   1. venda só de vale: nenhuma nota, nenhum número reservado, nada pendente;
//   2. carrinho misto: só os produtos, e os pagamentos somam o total deles;
//   3. a compra paga com o vale sai com tPag 12.
// Banco de mentira, dados fictícios (mesmo desenho de nfceSemServico.test.js).
// ============================================================
'use strict';

const supertest = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

const CID = '00000000-0000-0000-0000-0000000000c1';
const P = '11111111-1111-4111-8111-111111111111';
const auth = { Authorization: `Bearer ${jwt.sign({ id: 'u1', role: 'client', plan: 'negocio' }, 'aura-test-secret-2026', { expiresIn: '1h' })}` };
const EMPRESA = {
  id: CID, cnpj: '11222333000181', legal_name: 'Loja Teste LTDA', trade_name: 'Loja Teste', address_street: 'Rua A', address_number: '10',
  address_neighborhood: 'Centro', address_city: 'Jacarei', address_state: 'SP', address_zip: '12327000', inscricao_estadual: '111222333444',
  ibge_code: '3524402', email: 'loja@example.test', phone: '12999990000', tax_regime: 'simples_nacional',
};
const CONFIG = {
  id: 'cfg-1', company_id: CID, provider: 'sefaz_sp', is_active: true, ambiente: 'producao', uf: 'SP', serie_nfce: 1, next_number: 500,
  serie_sefaz_sp: 2, next_number_sefaz_sp: 900, csc_id: '1', csc_token_enc: 'x', inscricao_estadual: '111222333444',
};

let query; let app; let enviados;
function montar(venda) {
  jest.resetModules();
  enviados = [];
  query = jest.fn(async (sql, params = []) => {
    if (/vale_presente_vendido/.test(sql)) return { rows: [{ vendido: venda.vendido || null }] };
    if (/SELECT type FROM sales/.test(sql)) return { rows: [{ type: venda.type || 'sale' }] };
    if (/SELECT serie_sefaz_sp|SELECT provider_used/.test(sql)) return { rows: [] };
    if (/FROM company_certificates/.test(sql)) return { rows: [{ ok: 1 }] };
    if (/SELECT \* FROM nfce_config/.test(sql)) return { rows: [CONFIG] };
    if (/FROM products/.test(sql)) return { rows: [{ id: P, company_id: CID, ncm: '61091000', tax_profile: null, unit: 'UN', is_group_shared: false }] };
    if (/FROM companies WHERE id=/.test(sql)) return { rows: [EMPRESA] };
    if (/UPDATE nfce_config SET next_number_sefaz_sp/.test(sql)) return { rows: [{ numero: 900 }] };
    if (/INSERT INTO nfce_emissions/.test(sql)) return { rows: [{ id: 'em-1', company_id: CID, status: 'processando', numero: params[3], serie: params[4] }] };
    if (/SELECT \* FROM nfce_emissions WHERE id=/.test(sql)) return { rows: [{ id: 'em-1', status: 'autorizada', numero: 900 }] };
    return { rows: [] };
  });
  const xml = jest.requireActual('../src/services/sefazSp/xmlBuilder');
  jest.doMock('../src/config/database', () => ({ query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() }));
  jest.doMock('../src/services/sefazSp', () => ({
    emitNfce: jest.fn(async (company, payload) => {
      const { infNfeXml } = xml.buildInfNfe(company, payload, { tpAmb: 1, tpEmis: 1, cNF: '12345678', dhEmi: '2026-12-22T10:00:00-03:00' });
      enviados.push(infNfeXml);
      return { status: 'autorizado', chave_acesso: '3'.repeat(44), protocolo: 'P1', codigo_status: '100', motivo_status: 'ok', qr_code: 'q', url_consulta: 'u', tp_emis: 1, provider: 'sefaz_sp', xml_signed: infNfeXml };
    }),
  }));
  jest.doMock('../src/services/nuvemfiscal', () => ({ emitNfce: jest.fn(), emitNfe: jest.fn(), queryNfce: jest.fn(), queryNfe: jest.fn(), ufToCodigo: () => 35, isoBR: () => '2026-12-22T10:00:00-03:00' }));
  jest.doMock('../src/middleware/auditLog', () => ({ logAuditAction: jest.fn() }));
  app = express();
  app.use(express.json());
  app.use('/c/:id/nfce', require('../src/routes/nfce'));
}
const emitir = (body) => supertest(app).post(`/c/${CID}/nfce/emit`).set(auth).send({ tipo: 'nfce', sale_id: 'venda-1', ...body });
const escritas = () => query.mock.calls.filter(([s]) => /^\s*(INSERT|UPDATE)/i.test(String(s)));
// Pix sai como 99 "Pix" desde antes (__tests__/pixSemChave.test.js).
const pagamentos = (x) => [...x.matchAll(/<detPag>(.*?)<\/detPag>/gs)].map(([, d]) => [/<tPag>(\d+)/.exec(d)[1], Number(/<vPag>([\d.]+)/.exec(d)[1])]);
const itens = (x) => [...x.matchAll(/<xProd>(.*?)<\/xProd>/g)].map((m) => m[1]);
const produto = (preco) => ({ product_id: P, product_name: 'Blusa', quantity: 1, unit_price: preco });

beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test.each([
  ['sem itens', []],
  ['com a linha do vale no corpo', [{ product_name: 'Vale-presente', quantity: 1, unit_price: 100, vale_presente: true }]],
])('condição 1: venda só de vale (%s): nenhuma nota, número ou pendência', async (_n, items) => {
  montar({ type: 'vale_presente', vendido: 100 });
  const r = await emitir({ items, payments: [{ method: 'pix', value: 100 }] });
  expect([r.status, r.body.skipped, r.body.reason, r.body.nfce]).toEqual([200, true, 'somente_vale_presente', null]);
  expect(escritas()).toEqual([]);
  expect(enviados).toEqual([]);
});

test('condição 2: carrinho misto: só o produto na nota, e os pagamentos somam o total dele', async () => {
  montar({ vendido: 70 });
  const r = await emitir({
    items: [produto(100), { product_name: 'Vale-presente', quantity: 1, unit_price: 70, vale_presente: true }],
    payments: [{ method: 'cartao', value: 90 }, { method: 'pix', value: 50 }, { method: 'dinheiro', value: 30 }],
  });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  expect(itens(enviados[0])).toEqual(['Blusa']);
  expect(enviados[0]).toMatch(/<vNF>100\.00<\/vNF>/);
  const p = pagamentos(enviados[0]);
  expect(p).toEqual([['03', 90], ['99', 10]]);
  expect(p.reduce((s, [, v]) => s + v, 0)).toBe(100);
});

test('condição 3: a compra paga com o vale sai com tPag 12, nunca 01', async () => {
  montar({});
  const r = await emitir({ items: [produto(120)], payments: [{ method: 'vale_presente', value: 91.9 }, { method: 'pix', value: 28.1 }] });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  expect(pagamentos(enviados[0])).toEqual([['12', 91.9], ['99', 28.1]]);
  montar({});
  await emitir({ items: [produto(50)], payment_method: 'vale_presente' });
  expect(pagamentos(enviados[0])).toEqual([['12', 50]]);
});

test('a venda comum não muda: nada do vale altera a nota', async () => {
  montar({});
  const r = await emitir({ items: [produto(50)], payments: [{ method: 'dinheiro', value: 50 }] });
  expect(r.status).toBe(201);
  expect(pagamentos(enviados[0])).toEqual([['01', 50]]);
  montar({}); // soma errada sem vale: a recusa de sempre
  const ruim = await emitir({ items: [produto(50)], payments: [{ method: 'dinheiro', value: 80 }] });
  expect(ruim.status).toBeGreaterThanOrEqual(400);
});
