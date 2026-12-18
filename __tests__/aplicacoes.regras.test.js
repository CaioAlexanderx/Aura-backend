// ============================================================
// AURA. — Em que carro a peca serve (Mecanica fase 2): regras puras
//
// A tabela de casos (tests/fixtures/aplicacoesCasos.json) e a MESMA do
// aura-app (__tests__/__fixtures__/aplicacoesCasos.json): servidor e app
// decidem igual.
// ============================================================
'use strict';

const casos = require('../tests/fixtures/aplicacoesCasos.json');
const a = require('../src/services/aplicacoes');

describe('normalizacao', () => {
  test.each(casos.normalizarMotor)('motor %j -> %j', (entrada, saida) => {
    expect(a.normalizarMotor(entrada)).toBe(saida);
  });
  test.each(casos.chaveDoCodigo)('codigo %j -> %j', (entrada, saida) => {
    expect(a.chaveDoCodigo(entrada)).toBe(saida);
  });
  test.each(casos.chaveDoNome)('nome %j -> %j', (entrada, saida) => {
    expect(a.chaveDoNome(entrada)).toBe(saida);
  });
  test('lerMotores: texto da planilha, sem repetir, ordenado; 16v ignorado', () => {
    expect(a.lerMotores('1.6 · 1.0 / 1,6 16v')).toEqual(['1.0', '1.6']);
    expect(a.lerMotores(['2.0', '1.4'])).toEqual(['1.4', '2.0']);
    expect(a.lerMotores('')).toEqual([]);
    expect(() => a.lerMotores('turbo')).toThrow('Motor "turbo" não reconhecido');
  });
  test('lerAno: vazio = null, fora de 1900..2100 = erro', () => {
    expect(a.lerAno('')).toBeNull();
    expect(a.lerAno('2015')).toBe(2015);
    expect(() => a.lerAno('15')).toThrow('Ano inválido');
    expect(() => a.lerAno('2015.5')).toThrow('Ano inválido');
  });
});

describe('serveNoCarro', () => {
  test.each(casos.serveNoCarro.map((c) => [c.nome, c]))('%s', (_nome, c) => {
    expect(a.serveNoCarro(c.aplicacoes, c.carro)).toBe(c.esperado);
  });
  test('aviso so quando nao marcada ou sem marcacao', () => {
    expect(a.avisoDoResultado('nao_marcada', 'Gol 2015')).toBe('Esta peça não está marcada para Gol 2015. Confira antes de aplicar.');
    expect(a.avisoDoResultado('sem_marcacao', 'Gol 2015')).toBe('Esta peça ainda não tem veículo ligado.');
    expect(a.avisoDoResultado('serve', 'Gol 2015')).toBeNull();
    expect(a.avisoDoResultado('qualquer_carro', 'Gol 2015')).toBeNull();
    expect(a.nomeDoCarro({ montadora: 'Volkswagen', modelo: 'Gol', ano: 2015 })).toBe('Gol 2015');
    expect(a.nomeDoCarro({ montadora: 'Volkswagen', motor: '1.6' })).toBe('Volkswagen 1.6');
  });
});

describe('faixasDeAno', () => {
  test.each(casos.faixasDeAno.map((c) => [c.nome, c]))('%s', (_nome, c) => {
    expect(a.faixasDeAno(c.aplicacoes)).toEqual(c.esperado);
  });
  test.each(casos.textoDaFaixa)('texto %j a %j -> %j', (de, ate, texto) => {
    expect(a.textoDaFaixa(de, ate)).toBe(texto);
  });
});

describe('busca pelo carro', () => {
  const { catalogo, pecas, consultas } = casos.busca;
  test.each(consultas.map((c) => [c.q, c.esperado]))('%j', (q, esperado) => {
    const busca = a.separarBuscaDoCarro(q, catalogo);
    const achadas = pecas.filter((p) => a.pecaPassaNaBusca(p, busca)).map((p) => p.id);
    expect(achadas).toEqual(esperado);
  });
  test('ano e motor sozinhos nao viram carro (SKU de 4 digitos continua texto)', () => {
    expect(a.separarBuscaDoCarro('filtro 2000', catalogo)).toEqual({ resto: ['filtro', '2000'], termos: [], carro: null });
    expect(a.separarBuscaDoCarro('1.6', catalogo).carro).toBeNull();
  });
  test('montadora de duas palavras e apelido', () => {
    const b = a.separarBuscaDoCarro('farol Land Rover defender 2019', catalogo);
    expect(b.resto).toEqual(['farol']);
    expect(b.carro).toEqual({ montadoras: ['lr'], modelos: [{ montadora_id: 'lr', chave: 'defender' }], ano: 2019, motor: null });
    expect(a.separarBuscaDoCarro('VW', catalogo).carro.montadoras).toEqual(['vw']);
  });
});

describe('corpo do PUT', () => {
  const M = '11111111-1111-4111-8111-111111111111';
  test('chave ausente nao aparece (mantem o gravado)', () => {
    expect(a.lerCorpoDaPeca({})).toEqual({});
    expect(a.lerCorpoDaPeca({ qualquer_carro: true })).toEqual({ qualquer_carro: true });
  });
  test('aplicacao normalizada', () => {
    const c = a.lerCorpoDaPeca({ aplicacoes: [{ montadora_id: M, modelo_nome: ' Gol ', ano_de: '2009', ano_ate: 2016, motores: ['1,6', '1.0'], observacao: ' com ABS ' }] });
    expect(c.aplicacoes).toEqual([{ montadora_id: M, modelo_id: null, modelo_nome: 'Gol', ano_de: 2009, ano_ate: 2016, motores: ['1.0', '1.6'], observacao: 'com ABS' }]);
  });
  test('erros de validacao', () => {
    expect(() => a.lerCorpoDaPeca({ aplicacoes: [{}] })).toThrow('Escolha a montadora.');
    expect(() => a.lerCorpoDaPeca({ aplicacoes: [{ montadora_id: M, ano_de: 2016, ano_ate: 2009 }] })).toThrow('"Ano de" não pode ser depois');
    expect(() => a.lerCorpoDaPeca({ aplicacoes: new Array(301).fill({ montadora_id: M }) })).toThrow('No máximo 300 veículos');
    expect(() => a.lerCorpoDaPeca({ codigos: { similares: ['x'.repeat(41)] } })).toThrow('até 40 caracteres');
  });
  test('codigos: repetido entre original e similar fica no original', () => {
    const c = a.lerCorpoDaPeca({ codigos: { original: ['5U0 698 151'], similares: ['5u0698151', 'TF-220', ''] } });
    expect(c.codigos).toEqual([
      { tipo: 'original', codigo: '5U0 698 151', chave: '5U0698151' },
      { tipo: 'similar', codigo: 'TF-220', chave: 'TF220' },
    ]);
  });
});

describe('montarIndice', () => {
  test('modelos do grupo com a mesma chave viram um so (duas filiais criaram "Gol")', () => {
    const idx = a.montarIndice(
      [{ product_id: 'p1', qualquer: false, aps: [['vw', 'mo-matriz', 2009, 2016, '1.0 1.6']], cods: ['FM-1042'] },
        { product_id: 'p2', qualquer: true, aps: [['vw', 'mo-filial', null, null, '']], cods: null }],
      [{ id: 'vw', nome: 'Volkswagen', chave: 'volkswagen', apelidos: ['vw'] }],
      [{ id: 'mo-matriz', montadora_id: 'vw', chave: 'gol', nome: 'Gol' }, { id: 'mo-filial', montadora_id: 'vw', chave: 'gol', nome: 'GOL' }]);
    expect(idx.modelos).toEqual([[0, 'gol', 'Gol']]);
    expect(idx.pecas).toEqual([
      ['p1', 0, [[0, 0, 2009, 2016, '1.0 1.6']], ['FM-1042']],
      ['p2', 1, [[0, 0, 0, 0, '']], []],
    ]);
  });
});
