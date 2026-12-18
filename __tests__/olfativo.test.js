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
  test('corpo sem campo conhecido nunca apaga: 400', () => {
    for (const corpo of [{}, null, undefined, [], 'x', { qualquer: 1 }, { limpar: 'true' }, { limpar: 1 }]) {
      const e = erroDe(() => o.lerFicha(corpo));
      expect(e.status).toBe(400);
      expect(e.body).toEqual({ error: o.TEXTO_SEM_CAMPO, code: 'OLFATIVO_INVALIDO' });
    }
    expect(o.TEXTO_SEM_CAMPO).toBe('Nada para gravar: mande ao menos um campo, ou limpar: true para apagar tudo.');
  });
  test('apagar tudo so com limpar: true, sozinho', () => {
    const f = o.lerFicha({ limpar: true });
    expect(f).toEqual({
      familia: null, notas_saida: [], notas_coracao: [], notas_fundo: [],
      fixacao: null, projecao: null, ocasioes: [], classificacao: null,
    });
    expect(o.fichaVazia(f)).toBe(true);
    expect(erroDe(() => o.lerFicha({ limpar: true, familia: 'floral' })).body.error).toBe(o.TEXTO_LIMPAR_SOZINHO);
    expect(erroDe(() => o.lerFicha({ limpar: true, familia: '' })).body.error).toBe(o.TEXTO_LIMPAR_SOZINHO);
    expect(o.TEXTO_LIMPAR_SOZINHO).toBe('Para apagar tudo, mande só limpar: true, sem outros campos.');
  });
  test('campos todos em branco sem limpar: 400 (nao apaga)', () => {
    const e = erroDe(() => o.lerFicha({ familia: '', notas_saida: [] }));
    expect(e.body).toEqual({ error: o.TEXTO_TUDO_EM_BRANCO, code: 'OLFATIVO_INVALIDO' });
    expect(o.TEXTO_TUDO_EM_BRANCO).toBe('Tudo em branco apagaria o que está gravado. Para apagar, mande limpar: true.');
  });
  test('campo ausente = vazio (o PUT troca a ficha inteira)', () => {
    expect(o.lerFicha({ familia: 'floral' })).toEqual({
      familia: 'floral', notas_saida: [], notas_coracao: [], notas_fundo: [],
      fixacao: null, projecao: null, ocasioes: [], classificacao: null,
    });
  });
  test('caractere de controle sai antes de gravar (NUL dava 500)', () => {
    const f = o.lerFicha({ familia: ' floral\u0000', notas_saida: ['Ber\u0000gamota', 'Cedro\n\tdo   atlas', '\u0007', '\u007f'] });
    expect(f.familia).toBe('floral');
    expect(f.notas_saida).toEqual(['Ber gamota', 'Cedro do atlas']);
    expect(o.limparTexto('a\u0000\u001f\u007fb')).toBe('a b');
    expect(o.limparTexto(null)).toBe('');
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
  test('em branco vira null (observacao e tamanho)', () => {
    const p = o.lerPreferencias({ gosta_familias: ['floral'], observacao: '   ', tamanho_ml: '  ' });
    expect(p.observacao).toBeNull();
    expect(p.tamanho_ml).toBeNull();
    expect(o.lerPreferencias({ gosta_familias: ['floral'], tamanho_ml: '' }).tamanho_ml).toBeNull();
  });
  test('corpo vazio: 400; tudo em branco sem limpar: 400; limpar: true apaga', () => {
    for (const corpo of [{}, null, { limpar: false }]) {
      expect(erroDe(() => o.lerPreferencias(corpo)).body).toEqual({ error: o.TEXTO_SEM_CAMPO, code: 'OLFATIVO_INVALIDO' });
    }
    expect(erroDe(() => o.lerPreferencias({ observacao: '   ', tamanho_ml: '' })).body.error).toBe(o.TEXTO_TUDO_EM_BRANCO);
    expect(erroDe(() => o.lerPreferencias({ limpar: true, observacao: '' })).body.error).toBe(o.TEXTO_LIMPAR_SOZINHO);
    const p = o.lerPreferencias({ limpar: true });
    expect(o.preferenciasVazias(p)).toBe(true);
  });
  test('caractere de controle sai das notas, listas e observacao', () => {
    const p = o.lerPreferencias({
      gosta_familias: ['floral\u0000'], gosta_notas: 'Rosa\u0000, Ce\u001bdro', observacao: 'Presente\u0000 do\r\n pai',
    });
    expect(p.gosta_familias).toEqual(['floral']);
    expect(p.gosta_notas).toEqual(['Rosa', 'Ce dro']);
    expect(p.observacao).toBe('Presente do pai');
    expect(erroDe(() => o.lerPreferencias({ observacao: { a: 1 } })).body.error).toBe('Observação: mande um texto.');
  });
  test('a mesma familia ou nota nos dois lados: 400', () => {
    expect(erroDe(() => o.lerPreferencias({ gosta_familias: ['floral'], evita_familias: ['floral'] })).body.error)
      .toBe('Uma família não pode estar em "Gosta de" e em "Não gosta de" ao mesmo tempo.');
    expect(erroDe(() => o.lerPreferencias({ gosta_notas: ['Âmbar'], evita_notas: ['ambar'] })).status).toBe(400);
  });
  test('tamanho fora de 1..1000 ou quebrado: 400', () => {
    for (const t of [0, 1001, 2.5, 'muito', '1e2', '0x10', [100], { ml: 100 }, true, '100.5', '-5', 'ml', NaN, Infinity]) {
      expect(erroDe(() => o.lerPreferencias({ tamanho_ml: t })).body.error).toBe('Tamanho preferido: um número de 1 a 1000 ml.');
    }
  });
  test('observacao com mais de 200 letras: 400', () => {
    expect(erroDe(() => o.lerPreferencias({ observacao: 'a'.repeat(201) })).status).toBe(400);
  });
  test('tamanho aceito: numero, texto, "100 ml", "100ML"', () => {
    for (const t of [100, '100', ' 100 ml ', '100ML']) {
      expect(o.lerPreferencias({ tamanho_ml: t }).tamanho_ml).toBe(100);
    }
  });
});
