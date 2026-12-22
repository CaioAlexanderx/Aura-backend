// ============================================================
// AURA. — Vale-presente: regras puras e o papel (22/12/2026). Sem banco.
// Condição 2 do parecer (ordem do abate) e condição 7 (o papel não parece
// documento fiscal). Nome do arquivo citado em valePresente.banco.test.js.
// ============================================================
'use strict';

jest.mock('../src/config/database');
const vale = require('../src/services/valePresente');
const T = require('../src/utils/valePresenteTexto');
const { documentoDosVales, comVales } = require('../src/utils/buildValePresenteHtml');
const { criarCupom } = require('../src/shared/cupom/receiptHtml');
const { qrInlineSvg } = require('../src/utils/qrInline');

describe('código', () => {
  test('8 caracteres sorteados, sem O, 0, I e 1', () => {
    const vistos = new Set();
    for (let i = 0; i < 2000; i++) { const c = vale.gerarCodigo(); expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/); vistos.add(c); }
    expect(vistos.size).toBe(2000);
    expect(T.ALFABETO).toHaveLength(32);
  });
  test.each([
    'VP-ABCD-2345', 'vp-abcd-2345', 'ABCD2345', 'abcd-2345', ' VP ABCD 2345 ', 'VPABCD2345', 'AURA-VALE:ABCD2345',
    'AURA/VALE;ABCD2345', // leitor com o layout do teclado trocado
  ])('lê "%s"', (t) => expect(T.normalizarCodigo(t)).toBe('ABCD2345'));
  test.each(['', null, 'ABC', 'ABCD23456', 'ABCD-1230', 'AURA-TROCA:ABCD2345', '7891234567895'])('não é vale: %s', (t) => expect(T.normalizarCodigo(t)).toBeNull());
  test('um código que começa com VP também se lê', () => {
    expect(T.normalizarCodigo('VPAB2345')).toBe('VPAB2345');
    expect(T.normalizarCodigo('VP-VPAB-2345')).toBe('VPAB2345');
    expect(T.codigoVisivel('ABCD2345')).toBe('VP-ABCD-2345');
  });
});

describe('condição 2: dinheiro, depois Pix, depois cartão', () => {
  const p = (method, amount) => ({ method, amount });
  test.each([
    ['só dinheiro', [p('dinheiro', 150)], 50, [p('dinheiro', 100)], [p('dinheiro', 50)]],
    ['a ordem do corpo não importa', [p('cartao', 60), p('pix', 40), p('dinheiro', 50)], 70, [p('cartao', 60), p('pix', 20)], [p('dinheiro', 50), p('pix', 20)]],
    ['débito e crédito por último', [p('debito', 30), p('dinheiro', 10), p('cartao', 60)], 20, [p('debito', 20), p('cartao', 60)], [p('dinheiro', 10), p('debito', 10)]],
    ['centavos', [p('pix', 33.33), p('dinheiro', 0.1)], 33.4, [p('pix', 0.03)], [p('dinheiro', 0.1), p('pix', 33.3)]],
    ['só o vale', [p('pix', 100)], 100, [], [p('pix', 100)]],
  ])('%s', (_n, pagos, valor, daVenda, dosVales) => {
    expect(vale.separarPagamentos(pagos, valor)).toEqual({ daVenda, dosVales, faltou: 0 });
  });
  test('faltou dinheiro para pagar o vale', () => expect(vale.separarPagamentos([p('pix', 30)], 50).faltou).toBe(20));
});

describe('condição 9 e o corpo da venda', () => {
  test('sem vales: listas vazias', () => {
    expect(vale.vendidosDoCorpo({ items: [{}] })).toEqual([]);
    expect(vale.usosDoCorpo({ payments: [{ method: 'pix', value: 10 }] })).toEqual([]);
  });
  test('amarrado a produto, lixo e valor inválido: recusa', () => {
    expect(() => vale.vendidosDoCorpo({ vales_presente: [{ valor: 50, product_id: 'x' }] })).toThrow(/valor em reais/);
    for (const valor of [0, -5, 'abc', true, null, NaN, Infinity]) expect(() => vale.vendidosDoCorpo({ vales_presente: [{ valor }] })).toThrow();
    expect(() => vale.vendidosDoCorpo({ vales_presente: 'x' })).toThrow();
  });
  test('o mesmo vale em duas linhas vira uma baixa', () => {
    expect(vale.usosDoCorpo({ payments: [
      { method: 'vale_presente', value: 10, codigo: 'VP-ABCD-2345' }, { method: 'vale_presente', value: 5.5, codigo: 'abcd2345' },
    ] })).toEqual([{ codigo: 'ABCD2345', valor: 15.5, aceitarVencido: false }]);
  });
  test('validade fora da faixa cai em 12; nasce ligado', () => {
    expect(vale.configDaLoja(null)).toEqual({ ligado: true, validadeMeses: 12 });
    expect(vale.configDaLoja({ vale_presente_enabled: false, vale_presente_validade_meses: 24 })).toEqual({ ligado: false, validadeMeses: 24 });
    for (const m of [0, 61, 'x', null]) expect(vale.configDaLoja({ vale_presente_validade_meses: m }).validadeMeses).toBe(12);
  });
});

describe('condição 7: o papel do vale-presente', () => {
  const v = { codigo: 'VP-ABCD-2345', qr: 'AURA-VALE:ABCD2345', valor_inicial: 1100, para_quem: '<b>Ana</b>', valido_ate: '2027-12-22' };
  test.each(['80', '58'])('bobina de %s mm: tem o que precisa e nada de nota', (format) => {
    const h = documentoDosVales([v], 'Loja & Teste', { format });
    for (const t of ['Loja &amp; Teste', 'VALE-PRESENTE', 'R$ 1.100,00', 'Para &lt;b&gt;Ana&lt;/b&gt;', 'VP-ABCD-2345', 'Válido até 22/12/2027.', 'Vale só nesta loja.',
      'O saldo não volta em dinheiro; o que sobrar continua no vale-presente.', '<svg', `size: ${format}mm auto`]) expect(h).toContain(t);
    expect(h).not.toMatch(/NFC-?e|NF-?e|SAT|DANFE|chave|protocolo|consumidor|tributos|\b\d{44}\b/i);
  });
  test('sem "para quem" a linha não sai; dois vales, uma linha de corte entre eles', () => {
    expect(documentoDosVales([{ ...v, para_quem: null }], 'L')).not.toMatch(/Para /);
    expect(documentoDosVales([v, v], 'L').match(/- corte -/g)).toHaveLength(1);
    expect(comVales('<x>', [], 'L')).toBe('<x>');
  });
});

test('o rodapé do cupom: saldo com QR; sem saldo, sem QR nem "Guarde"; sem vale, o cupom não muda', () => {
  const { receiptHTML } = criarCupom({ qrSvg: qrInlineSvg, nomeDaLoja: (c) => c.trade_name, autoPrintScript: () => '' });
  const venda = { company: { trade_name: 'L' }, sale: { id: 'abc12345', total_amount: '91.90', payment_method: 'vale_presente', created_at: '2026-12-22T12:00:00Z' }, items: [], payments: [{ method: 'vale_presente', amount: 91.9 }] };
  const u = { codigo: 'VP-ABCD-2345', qr: 'AURA-VALE:ABCD2345', usado: 91.9, saldo: 8.1, valido_ate_br: '22/12/2027' };
  const com = receiptHTML({ ...venda, valesUsados: [u] });
  for (const t of ['Vale-presente VP-ABCD-2345', 'Usado: R$ 91,90', 'Saldo: R$ 8,10', 'Válido até 22/12/2027', 'Guarde para usar o saldo.']) expect(com).toContain(t);
  const zerado = receiptHTML({ ...venda, valesUsados: [{ ...u, saldo: 0 }] });
  expect(zerado).toContain('Saldo: R$ 0,00');
  expect(zerado).not.toContain('Guarde para usar');
  expect(receiptHTML({ ...venda, valesUsados: null })).toBe(receiptHTML(venda));
  expect(receiptHTML(venda)).not.toContain('Guarde para usar');
});
