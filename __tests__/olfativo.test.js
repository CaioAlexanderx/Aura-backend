// ============================================================
// AURA. — Mapa olfativo (Perfumaria fase 4, migration 518): leitura e
// normalizacao dos corpos (services/olfativo.js). O caminho no banco esta em
// olfativo.banco.test.js.
// ============================================================
'use strict';

const o = require('../src/services/olfativo');

function erroDe(fn) {
  try { fn(); } catch (e) { return e; }
  return null;
}

describe('listas fixas (iguais as do app, utils/olfativo.ts)', () => {
  test('familia, fixacao, projecao, ocasiao e classificacao', () => {
    expect(o.FAMILIAS).toEqual(['amadeirado', 'floral', 'oriental', 'citrico', 'frutado', 'aromatico', 'chipre', 'aquatico', 'gourmand', 'verde']);
    expect(o.FIXACOES).toEqual(['curta', 'media', 'longa']);
    expect(o.PROJECOES).toEqual(['leve', 'media', 'forte']);
    expect(o.OCASIOES).toEqual(['dia', 'noite', 'calor', 'frio', 'trabalho', 'festa']);
    expect(o.CLASSIFICACOES).toEqual(['masculino', 'feminino', 'unissex']);
  });
});

describe('notas', () => {
  test('normaliza espacos e a primeira letra', () => {
    expect(o.normalizarNota('  cedro   do atlas ')).toBe('Cedro do atlas');
    expect(o.normalizarNota('')).toBeNull();
    expect(o.normalizarNota(null)).toBeNull();
  });
  test('chave sem acento e sem maiuscula', () => {
    expect(o.chaveDaNota('Âmbar')).toBe(o.chaveDaNota('ambar'));
  });
});

describe('lerFicha', () => {
  test('ficha completa do mockup', () => {
    const f = o.lerFicha({
      familia: 'Amadeirado', notas_saida: ['bergamota', 'Pimenta'], notas_coracao: 'Lavanda, gerânio',
      notas_fundo: ['Âmbar', 'cedro'], fixacao: 'longa', projecao: 'forte', ocasioes: ['frio', 'noite'],
      classificacao: 'masculino',
    });
    expect(f).toEqual({
      familia: 'amadeirado', notas_saida: ['Bergamota', 'Pimenta'], notas_coracao: ['Lavanda', 'Gerânio'],
      notas_fundo: ['Âmbar', 'Cedro'], fixacao: 'longa', projecao: 'forte',
      ocasioes: ['noite', 'frio'], // na ordem da lista
      classificacao: 'masculino',
    });
    expect(o.fichaVazia(f)).toBe(false);
  });
  test('ausente = vazio; vazia de verdade', () => {
    const f = o.lerFicha({});
    expect(f).toEqual({
      familia: null, notas_saida: [], notas_coracao: [], notas_fundo: [],
      fixacao: null, projecao: null, ocasioes: [], classificacao: null,
    });
    expect(o.fichaVazia(f)).toBe(true);
    expect(o.fichaVazia(o.lerFicha(null))).toBe(true);
  });
  test('nota repetida (acento e maiuscula) entra uma vez', () => {
    expect(o.lerFicha({ notas_fundo: ['Âmbar', 'ambar', 'AMBAR', ' '] }).notas_fundo).toEqual(['Âmbar']);
  });
  test('valor fora da lista: 400 com a frase', () => {
    const e = erroDe(() => o.lerFicha({ familia: 'doce' }));
    expect(e).toBeInstanceOf(o.ErroOlfativo);
    expect(e.status).toBe(400);
    expect(e.body).toEqual({ error: 'Família: escolha uma das opções.', code: 'OLFATIVO_INVALIDO' });
    expect(erroDe(() => o.lerFicha({ ocasioes: ['dia', 'madrugada'] })).body.error).toBe('Ocasião: escolha uma das opções.');
    expect(erroDe(() => o.lerFicha({ classificacao: 'infantil' })).body.error).toBe('Classificação: escolha uma das opções.');
  });
  test('nota longa demais e notas demais', () => {
    expect(erroDe(() => o.lerFicha({ notas_saida: ['x'.repeat(31)] })).body.code).toBe('OLFATIVO_INVALIDO');
    const onze = Array.from({ length: 11 }, (_, i) => 'Nota ' + i);
    expect(erroDe(() => o.lerFicha({ notas_coracao: onze })).body.error).toBe('Coração: no máximo 10 notas.');
    expect(erroDe(() => o.lerFicha({ notas_saida: { a: 1 } })).body.error).toBe('Saída: mande uma lista.');
  });
});

describe('lerPreferencias', () => {
  test('preferencias completas', () => {
    const p = o.lerPreferencias({
      gosta_familias: ['oriental', 'amadeirado'], evita_familias: ['gourmand'],
      gosta_notas: ['cedro', 'âmbar'], evita_notas: ['baunilha'], tamanho_ml: '100 ml', observacao: '  presente para o pai  ',
    });
    expect(p).toEqual({
      gosta_familias: ['amadeirado', 'oriental'], evita_familias: ['gourmand'],
      gosta_notas: ['Cedro', 'Âmbar'], evita_notas: ['Baunilha'], tamanho_ml: 100, observacao: 'presente para o pai',
    });
    expect(o.preferenciasVazias(p)).toBe(false);
  });
  test('vazio', () => {
    const p = o.lerPreferencias({ observacao: '   ', tamanho_ml: '' });
    expect(p.observacao).toBeNull();
    expect(p.tamanho_ml).toBeNull();
    expect(o.preferenciasVazias(p)).toBe(true);
  });
  test('a mesma familia ou nota nos dois lados: 400', () => {
    expect(erroDe(() => o.lerPreferencias({ gosta_familias: ['floral'], evita_familias: ['floral'] })).body.error)
      .toBe('Uma família não pode estar em "Gosta de" e em "Não gosta de" ao mesmo tempo.');
    expect(erroDe(() => o.lerPreferencias({ gosta_notas: ['Âmbar'], evita_notas: ['ambar'] })).status).toBe(400);
  });
  test('tamanho fora de 1..1000 ou quebrado: 400', () => {
    for (const t of [0, 1001, 2.5, 'muito']) {
      expect(erroDe(() => o.lerPreferencias({ tamanho_ml: t })).body.error).toBe('Tamanho preferido: um número de 1 a 1000 ml.');
    }
  });
  test('observacao com mais de 200 letras: 400', () => {
    expect(erroDe(() => o.lerPreferencias({ observacao: 'a'.repeat(201) })).status).toBe(400);
  });
});
