// ============================================================
// AURA. — POST /sync/push e venda.criar sem banco (ap-12a)
//
//   1. lote: forma (device_id, X-Aura-Device, 100 ops, 1 MB, device_seq em
//      sequência → SEQ_GAP)
//   2. hash da operação: mesmo conteúdo, mesmo hash (ordem das chaves não
//      importa; device_seq fica de fora)
//   3. venda.criar: payload torto → rejeitada; cupom → CUPOM_OFFLINE;
//      crediário aceito (ap-12c); cliente local resolvida no aplicar (ap-13a)
//   4. hora: feito_em exige fuso; relógio adiantado ou antes do cadastro do
//      aparelho → RELOGIO e a hora da chegada; data em São Paulo
//   5. promoção: vale se feito_em estava dentro de valida_ate
//   6. corpo do /pdv/sale: preço do aparelho em unit_price, sem cupom
//   7. sem a migration 500: 503 SYNC_NAO_PRONTO, nada lido do lote
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const express = require('express');
const request = require('supertest');
const db = require('../src/config/database');
const push = require('../src/services/sync/push');
const v = require('../src/services/sync/vendaOffline');

const DEV = 'dev_01JAAAAAAAAAAAAAAAAAAAAAAA';
const U = '0193a6f0-7c1e-7b2a-9f00-3e1c2d4b5a60';
const P = '3a95021d-62e2-417c-8863-b9c4f0a5e155';

function payload(extra = {}) {
  return {
    sale_id: U,
    itens: [{ product_id: P, variant_id: null, quantidade: 2, preco_unit: 19.9, preco_lista: 24.9 }],
    pagamentos: [{ method: 'dinheiro', value: 39.8, troco: 0.2 }],
    ...extra,
  };
}

describe('1. forma do lote', () => {
  const op = (seq) => ({ op_id: U, device_seq: seq, tipo: 'venda.criar' });
  const erro = (fn) => { try { fn(); } catch (e) { return [e.statusCode, e.details.code, e.details]; } return null; };

  test('device_id e cabeçalho', () => {
    expect(erro(() => push.lerLote({ device_id: 'x', ops: [op(1)] }, {}))[1]).toBe('LOTE_INVALIDO');
    expect(erro(() => push.lerLote({ device_id: DEV, ops: [op(1)] }, { cabecalhoDevice: 'dev_01JBBBBBBBBBBBBBBBBBBBBBBB' }))[1]).toBe('LOTE_INVALIDO');
    expect(push.lerLote({ device_id: DEV, ops: [op(1)] }, { cabecalhoDevice: DEV }).deviceId).toBe(DEV);
  });

  test('tamanho', () => {
    expect(erro(() => push.lerLote({ device_id: DEV, ops: [] }, {}))[1]).toBe('LOTE_INVALIDO');
    const muitas = Array.from({ length: 101 }, (_, i) => op(i + 1));
    expect(erro(() => push.lerLote({ device_id: DEV, ops: muitas }, {})).slice(0, 2)).toEqual([413, 'LOTE_GRANDE']);
    expect(erro(() => push.lerLote({ device_id: DEV, ops: [op(1)] }, { bytes: 1024 * 1024 + 1 })).slice(0, 2)).toEqual([413, 'LOTE_GRANDE']);
  });

  test('device_seq inteiro e sem buraco no lote', () => {
    expect(erro(() => push.lerLote({ device_id: DEV, ops: [op(0)] }, {}))[1]).toBe('LOTE_INVALIDO');
    expect(erro(() => push.lerLote({ device_id: DEV, ops: [op('3')] }, {}))[1]).toBe('LOTE_INVALIDO');
    const gap = erro(() => push.lerLote({ device_id: DEV, ops: [op(5), op(6), op(8)] }, {}));
    expect(gap[0]).toBe(409);
    expect(gap[2]).toMatchObject({ code: 'SEQ_GAP', esperado_seq: 7 });
  });
});

test('2. hash: mesmo conteúdo, mesmo hash', () => {
  const a = { op_id: U, device_seq: 1, tipo: 'venda.criar', feito_em: 'x', payload: { b: 1, a: [1, { d: 2, c: 3 }] } };
  const b = { tipo: 'venda.criar', payload: { a: [1, { c: 3, d: 2 }], b: 1 }, feito_em: 'x', device_seq: 9, op_id: U };
  expect(push.hashDaOp(a)).toBe(push.hashDaOp(b));
  expect(push.hashDaOp(a)).not.toBe(push.hashDaOp({ ...a, payload: { ...a.payload, b: 2 } }));
});

describe('3. payload do venda.criar', () => {
  const code = (p) => { const r = v.lerVenda(p); return r.venda ? 'ok' : `${r.status}:${r.erro.code}`; };

  test('válido', () => {
    const r = v.lerVenda(payload({ desconto_manual: { discount_type: 'percent', discount_value: 10 } }));
    expect(r.venda.itens[0]).toMatchObject({ quantidade: 2, preco_unit: 19.9 });
    expect(r.venda.desconto).toEqual({ discount_type: 'percent', discount_value: 10 });
    expect(r.venda.pagamentos).toEqual([{ method: 'dinheiro', value: 39.8 }]);
  });

  test('tortos → rejeitada', () => {
    expect(code(null)).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ sale_id: 'abc' }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ itens: [] }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ itens: [{ product_id: P, quantidade: 0, preco_unit: 1 }] }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ itens: [{ product_id: P, quantidade: 1, preco_unit: '1' }] }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ pagamentos: [] }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ pagamentos: [{ method: 'credito_cliente', value: 1 }] }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ desconto_manual: { discount_type: 'x', discount_value: 1 } }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(code(payload({ customer_id: 'maria' }))).toBe('rejeitada:PAYLOAD_INVALIDO');
  });

  test('cupom → CUPOM_OFFLINE (D6)', () => {
    expect(code(payload({ coupon_code: 'DEZ' }))).toBe('rejeitada:CUPOM_OFFLINE');
  });

  test('crediário (ap-12c) é aceito; cliente local (ap-13a) passa na leitura e é resolvida no aplicar', () => {
    const cred = v.lerVenda(payload({ customer_id: P, pagamentos: [
      { method: 'dinheiro', value: 9.8 },
      { method: 'crediario', value: 20, crediario: { parcelas: 2, primeiro_vencimento: '2027-01-05', juros_pct: 2 } },
      { method: 'crediario', value: 10, crediario: { parcelas: 9 } },
    ] }));
    expect(cred.venda.crediario).toEqual({ valor: 30, parcelas: 2, primeiro_vencimento: '2027-01-05', juros_pct: 2 });
    // Sem condição: 1x, sem data, juros da loja.
    expect(v.lerVenda(payload({ customer_id: P, pagamentos: [{ method: 'crediario', value: 39.8 }] })).venda.crediario)
      .toEqual({ valor: 39.8, parcelas: 1, primeiro_vencimento: null, juros_pct: null });
    const torto = (crediario) => code(payload({ customer_id: P, pagamentos: [{ method: 'crediario', value: 39.8, crediario }] }));
    expect(torto({ parcelas: 0 })).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(torto({ parcelas: 2.5 })).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(torto({ parcelas: 501 })).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(torto({ primeiro_vencimento: '2027-02-30' })).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(torto({ juros_pct: -1 })).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(torto('3x')).toBe('rejeitada:PAYLOAD_INVALIDO');
    expect(torto({ parcelas: 500, juros_pct: 0 })).toBe('ok');
    expect(code(payload({ customer_local_id: U }))).toBe('ok');
    expect(v.lerVenda(payload({ customer_local_id: U.toUpperCase() })).venda.customer_local_id).toBe(U.toLowerCase());
    expect(code(payload({ customer_local_id: U, pagamentos: [{ method: 'crediario', value: 39.8 }] }))).toBe('ok');
    expect(code(payload({ customer_local_id: 'cli-1' }))).toBe('rejeitada:PAYLOAD_INVALIDO');
    // customer_id vale mais que o id local.
    expect(code(payload({ customer_id: P, customer_local_id: U }))).toBe('ok');
    expect(v.lerVenda(payload({ customer_id: P, customer_local_id: U })).venda.customer_local_id).toBeNull();
  });

  test('corpo do /pdv/sale com crediário: parcelas e 1º vencimento (um mês depois do dia da venda quando falta)', () => {
    const base = v.lerVenda(payload({ customer_id: P, pagamentos: [{ method: 'crediario', value: 39.8, crediario: { parcelas: 3 } }] })).venda;
    const corpo = v.corpoDaVenda(base, { sellerId: null, saleDate: '2026-01-31' });
    expect(corpo).toMatchObject({ installments: 3, first_due_date: '2026-02-28', payments: [{ method: 'crediario', value: 39.8 }] });
    const umaVez = v.lerVenda(payload({ customer_id: P, pagamentos: [{ method: 'crediario', value: 39.8 }] })).venda;
    const c1 = v.corpoDaVenda(umaVez, { sellerId: null, saleDate: '2026-12-05' });
    expect(c1.installments).toBe(1);
    expect(c1.first_due_date).toBeUndefined();
    expect(v.umMesDepois('2026-12-31')).toBe('2027-01-31');
    expect(v.umMesDepois('2027-01-30')).toBe('2027-02-28');
  });
});

describe('4. hora da venda', () => {
  test('feito_em exige fuso', () => {
    expect(v.lerFeitoEm('2026-12-05T14:32:10.512-03:00').toISOString()).toBe('2026-12-05T17:32:10.512Z');
    expect(v.lerFeitoEm('2026-12-05T17:32:10Z')).not.toBeNull();
    expect(v.lerFeitoEm('2026-12-05T14:32:10')).toBeNull();
    expect(v.lerFeitoEm('2026-13-45T14:32:10-03:00')).toBeNull();
    expect(v.lerFeitoEm(1733420000)).toBeNull();
  });

  test('relógio: futuro ou antes do aparelho → RELOGIO e hora da chegada', () => {
    const agora = new Date('2026-12-12T12:00:00Z');
    const criado = '2026-12-01T12:00:00Z';
    const ok = v.horaDaVenda(new Date('2026-12-12T12:09:00Z'), { agora, aparelhoCriadoEm: criado });
    expect(ok).toEqual({ criadoEm: new Date('2026-12-12T12:09:00Z'), pendencias: [] });
    const futuro = v.horaDaVenda(new Date('2026-12-12T12:11:00Z'), { agora, aparelhoCriadoEm: criado });
    expect(futuro.criadoEm).toBe(agora);
    expect(futuro.pendencias[0].tipo).toBe('RELOGIO');
    expect(v.horaDaVenda(new Date('2020-01-01T00:00:00Z'), { agora, aparelhoCriadoEm: criado }).pendencias[0].tipo).toBe('RELOGIO');
  });

  test('data em São Paulo (venda às 22h de SP já é outro dia em UTC)', () => {
    expect(v.dataEmSaoPaulo(new Date('2026-12-06T01:30:00Z'))).toBe('2026-12-05');
    expect(v.dataEmSaoPaulo(new Date('2026-12-06T03:30:00Z'))).toBe('2026-12-06');
  });
});

test('5. promoção vale se feito_em estava dentro de valida_ate', () => {
  const itens = v.lerVenda(payload({
    itens: [
      { product_id: P, quantidade: 1, preco_unit: 19.9, preco_lista: 24.9, promocao: { id: 'a', valida_ate: '2026-12-05T23:59:59-03:00' } },
      { product_id: P, quantidade: 1, preco_unit: 19.9, preco_lista: 24.9, promocao: { id: 'b', valida_ate: '2026-12-04T23:59:59-03:00' } },
      { product_id: P, quantidade: 1, preco_unit: 24.9, preco_lista: 24.9 },
    ],
  })).venda.itens;
  expect(v.marcacoesDoAparelho(itens, new Date('2026-12-05T17:00:00Z'))).toEqual([
    { preco_lista: 24.9, em_promocao: true },
    { preco_lista: null, em_promocao: false },
    { preco_lista: null, em_promocao: false },
  ]);
});

test('6. corpo do /pdv/sale: preço do aparelho, sem cupom, data em SP', () => {
  const venda = v.lerVenda(payload({ desconto_manual: { discount_type: 'fixed', discount_value: 5 }, notes: 'oi' })).venda;
  const corpo = v.corpoDaVenda(venda, { sellerId: U, saleDate: '2026-12-05' });
  expect(corpo).toEqual({
    items: [{ product_id: P, variant_id: null, quantity: 2, unit_price: 19.9 }],
    payments: [{ method: 'dinheiro', value: 39.8 }],
    payment_method: 'dinheiro',
    customer_id: null, seller_id: U, employee_id: null, notes: 'oi',
    sale_date: '2026-12-05',
    discount_type: 'fixed', discount_value: 5,
  });
  expect(corpo.coupon_code).toBeUndefined();
});

test('7. sem a migration 500: 503 SYNC_NAO_PRONTO', async () => {
  push._resetarParaTeste();
  db.query.mockReset();
  db.query.mockResolvedValue({ rows: [{ ok: false }] });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: U }; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  const r = await request(app).post(`/companies/${P}/sync/push`).send({ device_id: DEV, ops: [{ op_id: U, device_seq: 1 }] });
  expect(r.status).toBe(503);
  expect(r.body.code).toBe('SYNC_NAO_PRONTO');
  // O freio do ap-14 (sync desligada por empresa) também consulta companies;
  // aqui só conta a pergunta "a migration 500 existe?".
  const perguntasDaMigration = () => db.query.mock.calls.filter(([sql]) => !/FROM companies/i.test(sql)).length;
  expect(perguntasDaMigration()).toBe(1);
  // Cache de 60 s: o segundo push não pergunta de novo ao banco.
  await request(app).post(`/companies/${P}/sync/push`).send({ device_id: DEV, ops: [] });
  expect(perguntasDaMigration()).toBe(1);
});
