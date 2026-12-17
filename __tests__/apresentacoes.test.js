// ============================================================
// Perfumaria, fase 0 (migration 515) — services/apresentacoes.js
// O 409 do tester, o custo da linha e a leitura dos mapas do PUT da grade.
// A parte com banco esta em perfumaria.apresentacoes.banco.test.js.
// ============================================================
'use strict';

const {
  NAO_VENDE_CODE, NAO_VENDE_MENSAGEM, corpoNaoVende, ehTester, custoDaLinha,
  lerMapaDeValores, lerMapaNaoVende,
} = require('../src/services/apresentacoes');

describe('409 do tester', () => {
  test('code e mensagem', () => {
    expect(NAO_VENDE_CODE).toBe('APRESENTACAO_NAO_VENDE');
    expect(NAO_VENDE_MENSAGEM).toBe('Este item é tester e não pode ser vendido.');
  });

  test('corpo com o produto e a variante', () => {
    expect(corpoNaoVende({ product_id: 'p1', variant_id: 'v1' })).toEqual({
      error: 'Este item é tester e não pode ser vendido.',
      code: 'APRESENTACAO_NAO_VENDE',
      product_id: 'p1',
      variant_id: 'v1',
    });
    expect(corpoNaoVende()).toMatchObject({ product_id: null, variant_id: null });
  });

  test('so nao_vende === true e tester', () => {
    expect(ehTester({ nao_vende: true })).toBe(true);
    expect(ehTester({ nao_vende: false })).toBe(false);
    expect(ehTester({ nao_vende: 'true' })).toBe(false);
    expect(ehTester({})).toBe(false);
    expect(ehTester(null)).toBe(false);
  });
});

describe('custoDaLinha = COALESCE(v.cost_override, p.cost_price)', () => {
  test.each([
    ['100.00', '142.50', 142.5],
    ['100.00', null, 100],
    ['100.00', undefined, 100],
    ['100.00', '0.00', 0],       // custo proprio zero vale (nao cai no do produto)
    [null, null, 0],             // sem nenhum: 0, como a venda sempre gravou
    [null, '55', 55],
  ])('produto %p, apresentacao %p -> %p', (p, v, esperado) => {
    expect(custoDaLinha(p, v)).toBe(esperado);
  });
});

describe('lerMapaDeValores (prices / costs)', () => {
  test('mapa ausente: nao veio (o gravado fica)', () => {
    expect(lerMapaDeValores({}, 'prices', 'Preço')).toEqual({ veio: false });
    expect(lerMapaDeValores(null, 'prices', 'Preço')).toEqual({ veio: false });
    expect(lerMapaDeValores({ costs: {} }, 'prices', 'Preço')).toEqual({ veio: false });
  });

  test('numero, texto com virgula, vazio e null', () => {
    expect(lerMapaDeValores({
      prices: { '|100 ml': 389.9, '|50 ml': '249,90', '|30 ml': '', '|Tester': null, '|10 ml': ' 12.345 ' },
    }, 'prices', 'Preço')).toEqual({
      veio: true,
      mapa: { '|100 ml': 389.9, '|50 ml': 249.9, '|30 ml': null, '|Tester': null, '|10 ml': 12.35 },
    });
  });

  test('mapa null = veio vazio (todas as apresentacoes voltam ao do produto)', () => {
    expect(lerMapaDeValores({ costs: null }, 'costs', 'Custo')).toEqual({ veio: true, mapa: {} });
  });

  test.each([
    [{ prices: { '|100 ml': 'caro' } }, 'Preço inválido: "caro". Use um valor a partir de zero.'],
    [{ prices: { '|100 ml': -1 } }, 'Preço inválido: "-1". Use um valor a partir de zero.'],
    [{ prices: { '|100 ml': 100000000 } }, 'Preço inválido: "100000000". Use um valor a partir de zero.'],
    [{ prices: { '|100 ml': true } }, 'Preço inválido: "true". Use um valor a partir de zero.'],
  ])('valor invalido %p', (body, msg) => {
    expect(lerMapaDeValores(body, 'prices', 'Preço')).toEqual({ veio: true, erro: msg });
  });

  test('mapa que nao e objeto', () => {
    expect(lerMapaDeValores({ costs: [1] }, 'costs', 'Custo').erro).toMatch(/costs deve ser um objeto/);
    expect(lerMapaDeValores({ costs: 'x' }, 'costs', 'Custo').erro).toMatch(/costs deve ser um objeto/);
  });
});

describe('lerMapaNaoVende', () => {
  test('ausente: nao veio', () => {
    expect(lerMapaNaoVende({})).toEqual({ veio: false });
  });

  test('so true marca', () => {
    expect(lerMapaNaoVende({ nao_vende: { '|Tester': true, '|100 ml': false, '|50 ml': 'true', '|30 ml': 1 } }))
      .toEqual({ veio: true, mapa: { '|Tester': true } });
  });

  test('null = veio vazio; array = erro', () => {
    expect(lerMapaNaoVende({ nao_vende: null })).toEqual({ veio: true, mapa: {} });
    expect(lerMapaNaoVende({ nao_vende: [] }).erro).toMatch(/nao_vende deve ser um objeto/);
  });
});

describe('quem nao ve custo nao recebe nem grava o custo da apresentacao', () => {
  const { semValores, semCustoNaEscrita } = require('../src/middleware/estoqueSoConsulta');

  test('resposta: cost_override e o mapa costs saem; prices sai so sem preco', () => {
    const grade = { matrix: { '|100 ml': 4 }, prices: { '|100 ml': 389.9 }, costs: { '|100 ml': 142.5 }, nao_vende: { '|Tester': true } };
    expect(semValores(grade, false)).toEqual({ matrix: { '|100 ml': 4 }, prices: { '|100 ml': 389.9 }, nao_vende: { '|Tester': true } });
    expect(semValores(grade, true)).toEqual({ matrix: { '|100 ml': 4 }, nao_vende: { '|Tester': true } });
    expect(semValores({ variants: [{ id: 'v1', cost_override: '142.50', nao_vende: true }] }, false))
      .toEqual({ variants: [{ id: 'v1', nao_vende: true }] });
  });

  test('escrita: costs e cost_override saem do corpo (o PUT da grade deixa o custo gravado)', () => {
    expect(semCustoNaEscrita({ sizes: ['100 ml'], costs: { '|100 ml': 1 }, prices: { '|100 ml': 2 }, cost_override: 3 }))
      .toEqual({ sizes: ['100 ml'], prices: { '|100 ml': 2 } });
  });
});
