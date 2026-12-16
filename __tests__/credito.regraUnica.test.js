// ============================================================
// AURA CREDITO -- a regra unica, a parte que e so conta (06/12/2026)
// services/credit/equilibrio.js: situacao() e classificar().
// Os caminhos de escrita estao em credito.regraUnica.banco.test.js.
// ============================================================
'use strict';

const { situacao, classificar } = require('../src/services/credit/equilibrio');

describe('situacao', () => {
  test('bate', () => {
    expect(situacao(300, 300)).toEqual({ saldo: 300, abertas: 300, devido: 300, sobra: 0, semParcela: 0 });
  });
  test('parcelas a mais', () => {
    expect(situacao(300, 450)).toMatchObject({ sobra: 150, semParcela: 0 });
  });
  test('divida sem parcela', () => {
    expect(situacao(2000, 1100)).toMatchObject({ sobra: 0, semParcela: 900 });
  });
  test('credito na loja: nada e devido, toda parcela aberta sobra', () => {
    expect(situacao(-50, 100)).toMatchObject({ devido: 0, sobra: 100, semParcela: 0 });
  });
  test('arredonda em centavos', () => {
    expect(situacao(100.004, 100)).toMatchObject({ sobra: 0, semParcela: 0 });
  });
});

describe('classificar', () => {
  test('ok', () => {
    expect(classificar({ saldo: 500, abertas: 500 })).toMatchObject({ classe: 'ok', diferenca: 0, acoes: [] });
  });
  test('um centavo de arredondamento nao e divergencia', () => {
    expect(classificar({ saldo: 100, abertas: 100.01 }).classe).toBe('ok');
  });
  test('fiado: quem nunca teve parcela', () => {
    expect(classificar({ saldo: 80, abertas: 0, nuncaParcelado: 80, parcelasDeSempre: 0 }))
      .toMatchObject({ classe: 'fiado', por_desenho: true, sem_parcela: 80, acoes: ['parcelar_saldo'] });
  });
  test('fiado misto: a divida sem parcela cabe nas compras que nunca tiveram parcela', () => {
    expect(classificar({ saldo: 380, abertas: 300, nuncaParcelado: 80, parcelasDeSempre: 3 }).classe).toBe('fiado');
  });
  test('parcelas a menos: so a parte que o fiado nao explica', () => {
    expect(classificar({ saldo: 2000, abertas: 1100, nuncaParcelado: 0, parcelasDeSempre: 12 }))
      .toMatchObject({ classe: 'parcelas_a_menos', por_desenho: false, diferenca: 900 });
    expect(classificar({ saldo: 1000, abertas: 400, nuncaParcelado: 100, parcelasDeSempre: 4 }).diferenca).toBe(500);
  });
  test('parcelas a mais: duas saidas', () => {
    expect(classificar({ saldo: 450, abertas: 600 }))
      .toMatchObject({ classe: 'parcelas_a_mais', diferenca: 150, acoes: ['tirar_das_parcelas', 'somar_ao_saldo'] });
  });
  test('credito com parcela aberta: so tirar das parcelas', () => {
    expect(classificar({ saldo: -30, abertas: 100 }))
      .toMatchObject({ classe: 'credito', diferenca: 100, acoes: ['tirar_das_parcelas'] });
  });
});
