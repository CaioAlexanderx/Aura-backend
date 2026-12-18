// ============================================================
// AURA. — Recomendador (Perfumaria fase 5) — regra pura
// ============================================================
'use strict';

const r = require('../src/services/recomendador');

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const NOITE = { familia: 'amadeirado', notas_saida: ['Bergamota'], notas_coracao: ['Lavanda'], notas_fundo: ['Âmbar', 'Cedro'] };
const cand = (n, nome, ficha, extra = {}) => ({ product_id: ID(n), nome, estoque: 5, rotulos: [], ...ficha, ...extra });

describe('lerCarrinho', () => {
  test('so uuid, sem repetir, os 20 ultimos, na ordem', () => {
    expect(r.lerCarrinho(`${ID(1)}, x ,${ID(2)},${ID(1).toUpperCase()}`)).toEqual([ID(1), ID(2)]);
    const muitos = Array.from({ length: 25 }, (_, i) => ID(i + 1)).join(',');
    const l = r.lerCarrinho(muitos);
    expect(l).toHaveLength(20);
    expect(l[0]).toBe(ID(6));
    expect(r.lerCarrinho(undefined)).toEqual([]);
    expect(r.lerCarrinho([ID(3), ID(4)])).toEqual([ID(3), ID(4)]);
  });
});

describe('textos', () => {
  test('juntarNomes em minuscula, com "e"', () => {
    expect(r.juntarNomes(['Cedro'])).toBe('cedro');
    expect(r.juntarNomes(['Cedro', 'Âmbar'])).toBe('cedro e âmbar');
    expect(r.juntarNomes(['Cedro', 'Âmbar', 'Baunilha'])).toBe('cedro, âmbar e baunilha');
  });
  test('temTamanho acha "100 ml" e nao confunde com 1000 ou 10', () => {
    expect(r.temTamanho(['Eau de Parfum · 100 ml'], 100)).toBe(true);
    expect(r.temTamanho(['EDT 100ml'], 100)).toBe(true);
    expect(r.temTamanho(['EDT 1000 ml'], 100)).toBe(false);
    expect(r.temTamanho(['EDT 10 ml'], 100)).toBe(false);
    expect(r.temTamanho(['EDT 100 ml'], null)).toBe(false);
  });
});

describe('pontuar', () => {
  test('mesma familia (+3) e notas em comum (+1 cada), motivo na ordem', () => {
    const c = cand(2, 'Cedro & Sal', { familia: 'amadeirado', notas_fundo: ['Cedro', 'âmbar'] });
    const p = r.pontuar(c, { base: NOITE, prefs: {}, levou: [] });
    expect(p.pontos).toBe(5);
    expect(p.motivo).toBe('mesma família: Amadeirado · cedro e âmbar em comum');
  });

  test('gosto do cliente: familia (+2), notas (+1), ja levou (+1) e tamanho (+1, nao conta como afinidade)', () => {
    const c = cand(3, 'Baunilha Doce · 100 ml', { familia: 'gourmand', notas_fundo: ['Baunilha'] });
    const prefs = { gosta_familias: ['gourmand'], gosta_notas: ['baunilha'], tamanho_ml: 100 };
    const p = r.pontuar(c, { base: null, prefs, levou: [{ familia: 'gourmand', quantidade: 2 }] });
    // ja levou nao soma quando a familia ja esta em "gosta"
    expect(p.pontos).toBe(4);
    expect(p.afinidade).toBe(3);
    expect(p.motivo).toBe('gosta de Gourmand · gosta de baunilha · tem 100 ml');

    const s = r.pontuar(cand(4, 'Só tamanho 100 ml', { familia: 'verde' }), { base: null, prefs: { tamanho_ml: 100 }, levou: [] });
    expect(s).toEqual({ pontos: 1, afinidade: 0, motivo: 'tem 100 ml' });

    const l = r.pontuar(cand(5, 'Mata', { familia: 'verde' }), { base: null, prefs: {}, levou: [{ familia: 'verde' }] });
    expect(l.motivo).toBe('já levou Verde');
  });

  test('motivo tem no maximo 3 pedacos', () => {
    const c = cand(6, 'Tudo 100 ml', { familia: 'amadeirado', notas_fundo: ['Cedro'] });
    const p = r.pontuar(c, { base: NOITE, prefs: { gosta_familias: ['amadeirado'], gosta_notas: ['cedro'], tamanho_ml: 100 }, levou: [] });
    expect(p.motivo.split(' · ')).toHaveLength(3);
    expect(p.pontos).toBe(3 + 1 + 2 + 1 + 1);
  });
});

describe('recomendar', () => {
  const carrinho = [ID(1)];
  const fichas = new Map([[ID(1), NOITE]]);

  test('base = ultimo do carrinho com ficha; exclui o carrinho, sem estoque, evitados e sem afinidade', () => {
    const out = r.recomendar({
      carrinho: [ID(1), ID(90)],
      fichasDoCarrinho: fichas,
      candidatos: [
        cand(1, 'Noite de Âmbar', NOITE),
        cand(2, 'Cedro & Sal', { familia: 'amadeirado', notas_fundo: ['Cedro', 'Âmbar'] }),
        cand(3, 'Mata Fria', { familia: 'amadeirado', notas_fundo: ['Cedro'] }),
        cand(4, 'Zerado', { familia: 'amadeirado' }, { estoque: 0 }),
        cand(5, 'Brisa', { familia: 'citrico', notas_saida: ['Limão'] }),
        cand(6, 'Com patchouli', { familia: 'amadeirado', notas_fundo: ['Patchouli'] }),
        cand(7, 'Floral evitado', { familia: 'floral', notas_fundo: ['Cedro'] }),
      ],
      prefs: { evita_notas: ['patchouli'], evita_familias: ['floral'] },
      levou: [],
    });
    expect(out.base).toBe(ID(1));
    expect(out.parecidos.map((p) => p.nome)).toEqual(['Cedro & Sal', 'Mata Fria']);
    expect(out.parecidos[0]).toEqual({ product_id: ID(2), nome: 'Cedro & Sal', pontos: 5, motivo: 'mesma família: Amadeirado · cedro e âmbar em comum' });
  });

  test('sem perfume no carrinho: "Pode gostar" so pelo cliente; empate vai por nome', () => {
    const out = r.recomendar({
      carrinho: [],
      fichasDoCarrinho: new Map(),
      candidatos: [
        cand(2, 'Zeta', { familia: 'floral' }),
        cand(3, 'Alfa', { familia: 'floral' }),
        cand(4, 'Oriental', { familia: 'oriental' }),
      ],
      prefs: { gosta_familias: ['floral'] },
      levou: [],
    });
    expect(out.base).toBeNull();
    expect(out.parecidos.map((p) => p.nome)).toEqual(['Alfa', 'Zeta']);
  });

  test('ate 6 itens', () => {
    const candidatos = Array.from({ length: 10 }, (_, i) => cand(i + 2, `P${i}`, { familia: 'amadeirado' }));
    const out = r.recomendar({ carrinho, fichasDoCarrinho: fichas, candidatos, prefs: null, levou: [] });
    expect(out.parecidos).toHaveLength(r.MAX_PARECIDOS);
  });

  test('nada a pontuar: lista vazia', () => {
    const out = r.recomendar({ carrinho: [], fichasDoCarrinho: new Map(), candidatos: [cand(2, 'X', { familia: 'verde' })], prefs: null, levou: [] });
    expect(out).toEqual({ base: null, parecidos: [] });
  });

  test('nenhuma saida tem preco', () => {
    const out = r.recomendar({ carrinho, fichasDoCarrinho: fichas, candidatos: [cand(2, 'A', { familia: 'amadeirado' }, { price: 10 })], prefs: null, levou: [] });
    expect(Object.keys(out.parecidos[0]).sort()).toEqual(['motivo', 'nome', 'pontos', 'product_id']);
  });
});

describe('montarJunto', () => {
  test('2 vendas ou mais, com estoque, fora do carrinho e dos parecidos, sem evitado; ate 4', () => {
    const linhas = [
      { product_id: ID(10), nome: 'Desodorante', vezes: 14, estoque: 3 },
      { product_id: ID(11), nome: 'Uma vez so', vezes: 1, estoque: 3 },
      { product_id: ID(12), nome: 'Sem estoque', vezes: 9, estoque: 0 },
      { product_id: ID(13), nome: 'Ja parecido', vezes: 8, estoque: 3 },
      { product_id: ID(14), nome: 'Evitado', vezes: 7, estoque: 3, familia: 'floral' },
      { product_id: ID(15), nome: 'B', vezes: 5, estoque: 1 },
      { product_id: ID(16), nome: 'A', vezes: 5, estoque: 1 },
      { product_id: ID(17), nome: 'C', vezes: 4, estoque: 1 },
      { product_id: ID(18), nome: 'D', vezes: 3, estoque: 1 },
    ];
    const out = r.montarJunto({
      linhas, carrinho: [ID(1)], parecidos: [{ product_id: ID(13) }], prefs: { evita_familias: ['floral'] },
    });
    expect(out.map((j) => j.nome)).toEqual(['Desodorante', 'A', 'B', 'C']);
    expect(out[0]).toEqual({ product_id: ID(10), nome: 'Desodorante', vezes: 14, motivo: 'Saiu junto em 14 vendas' });
  });
});

describe('ja levou com a mesma familia da base', () => {
  test('o ponto conta, o texto nao repete a familia', () => {
    const c = cand(7, 'Mata', { familia: 'amadeirado' });
    const p = r.pontuar(c, { base: NOITE, prefs: {}, levou: [{ familia: 'amadeirado' }] });
    expect(p).toEqual({ pontos: 4, afinidade: 4, motivo: 'mesma família: Amadeirado' });
  });
});
