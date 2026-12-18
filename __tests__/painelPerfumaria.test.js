// ============================================================
// AURA. — Painel da perfumaria (Perfumaria fase 6) — contas puras
// ============================================================
'use strict';

const {
  lerPeriodo, painelNaFrente, montarPainel, somarValidade, aplicarSaidaPorKit, ErroDoPainel, PARADO_DIAS,
} = require('../src/services/painelPerfumaria');

const HOJE = '2026-12-18';

// Linha no formato de relatorioProdutos (agrupar=item).
function linha(o) {
  return {
    product_id: o.pid || 'p1',
    variant_id: o.vid || null,
    nome_exibicao: o.nome || 'Item',
    marca: o.marca === undefined ? null : o.marca,
    estoque: o.estoque === undefined ? 0 : o.estoque,
    vendidos: o.vendidos || 0,
    faturamento: o.fat || 0,
    tem_custo: o.lucro !== undefined && o.lucro !== null,
    lucro: o.lucro === undefined ? null : o.lucro,
    valor_parado: o.parado === undefined ? null : o.parado,
    dias_sem_vender: o.semVender === undefined ? null : o.semVender,
    dias_ate_acabar: o.acaba === undefined ? null : o.acaba,
    media_diaria: o.ritmo || 0,
    loja: o.loja ? { company_id: 'c', nome: o.loja } : { company_id: 'c', nome: 'Loja' },
  };
}

describe('lerPeriodo', () => {
  test('padrao 90 dias, mes corrente, 30 e 365', () => {
    expect(lerPeriodo(undefined, HOJE)).toEqual({ chave: '90', de: '2026-09-20', ate: HOJE, dias: 90 });
    expect(lerPeriodo('mes', HOJE)).toEqual({ chave: 'mes', de: '2026-12-01', ate: HOJE, dias: 18 });
    expect(lerPeriodo('30', HOJE)).toMatchObject({ de: '2026-11-19', dias: 30 });
    expect(lerPeriodo('365', HOJE)).toMatchObject({ dias: 365 });
  });
  test('invalido: 400', () => {
    expect(() => lerPeriodo('7', HOJE)).toThrow(ErroDoPainel);
    try { lerPeriodo('abc', HOJE); } catch (e) { expect(e.status).toBe(400); expect(e.body.code).toBe('PAINEL_PARAMETRO'); }
  });
});

describe('painelNaFrente', () => {
  test('perfumaria, override true liga outra frente, override false desliga', () => {
    expect(painelNaFrente('perfumaria', null)).toBe(true);
    expect(painelNaFrente('varejo', {})).toBe(false);
    expect(painelNaFrente('varejo', { painel_perfumaria: true })).toBe(true);
    expect(painelNaFrente('perfumaria', { painel_perfumaria: false })).toBe(false);
  });
});

describe('montarPainel', () => {
  const linhas = [
    linha({ pid: 'a1', vid: 'v1', nome: 'Noite · EDP 100 ml', marca: 'Casa Lume', vendidos: 10, fat: 1000, lucro: 600, estoque: 2, acaba: 4, ritmo: 0.5, semVender: 1 }),
    linha({ pid: 'a2', nome: 'Brisa', marca: 'casa lume ', vendidos: 2, fat: 200, lucro: 80, estoque: 9, acaba: 40, semVender: 2 }),
    linha({ pid: 'b1', nome: 'Oud', marca: 'Oud Al Noor', vendidos: 3, fat: 300, lucro: 90, estoque: 1, acaba: 10, ritmo: 0.1, semVender: 3 }),
    linha({ pid: 'c1', nome: 'Flor', marca: 'Flor', vendidos: 1, fat: 100 }), // sem custo
    linha({ pid: 'd1', nome: 'Sem marca 1', vendidos: 4, fat: 400, lucro: 100 }),
    linha({ pid: 'e1', nome: 'M1', marca: 'M1', vendidos: 1, fat: 50, lucro: 10 }),
    linha({ pid: 'e2', nome: 'M2', marca: 'M2', vendidos: 1, fat: 40, lucro: 10 }),
    // parados
    linha({ pid: 'p1', nome: 'Parado velho', marca: 'X', estoque: 5, parado: 150, semVender: 120, lucro: 0 }),
    linha({ pid: 'p2', nome: 'Nunca vendeu antigo', estoque: 2, parado: 60, lucro: 0 }),
    linha({ pid: 'p3', nome: 'Nunca vendeu novo', estoque: 3, parado: 90, lucro: 0 }),
    linha({ pid: 'p4', nome: 'Vendeu ha 30', estoque: 3, parado: 90, semVender: 30, lucro: 0 }),
    linha({ pid: 'p5', nome: 'Parado sem custo', estoque: 1, semVender: 200 }),
    // tester e kit ficam fora das contas de mercadoria
    linha({ pid: 'a1', vid: 'vt', nome: 'Noite · Tester', marca: 'Casa Lume', estoque: 1, parado: 0, semVender: 300, lucro: 0 }),
    linha({ pid: 'k1', nome: 'Kit Dia das Mães', vendidos: 3, fat: 507, lucro: 226.5 }),
    linha({ pid: 'k2', nome: 'Kit Pronto', vendidos: 1, fat: 100, estoque: 4, semVender: 100, parado: 50, lucro: 40 }),
  ];
  const extras = {
    kits: new Set(['k1', 'k2']),
    testers: new Set(['vt']),
    cadastro: new Map([['p2', '2026-01-10'], ['p3', '2026-11-30']]),
    testersAbertos: { unidades: 2, valor_custo: 71.25, sem_custo: 0 },
    validade: {
      controle: true,
      vencidos: { unidades: 3, valor_custo: 120, sem_custo: 0 },
      ate_60: { unidades: 5, valor_custo: 200.5, sem_custo: 1 },
    },
  };

  test('marcas que mais vendem: 4 maiores, Outras marcas, Sem marca; marca sem diferenca de caixa/espaco', () => {
    const p = montarPainel(linhas, extras, { hoje: HOJE, podeVerCusto: true });
    // total sem kit e tester: 1000+200+300+100+400+50+40 = 2090
    expect(p.marcas_vendas).toEqual([
      { marca: 'Casa Lume', faturamento: 1200, parte: 57.4 },
      { marca: 'Oud Al Noor', faturamento: 300, parte: 14.4 },
      { marca: 'Flor', faturamento: 100, parte: 4.8 },
      { marca: 'M1', faturamento: 50, parte: 2.4 },
      { marca: null, outras: true, faturamento: 40, parte: 1.9 },
      { marca: null, faturamento: 400, parte: 19.1 },
    ]);
  });

  test('marcas com maior margem: so com custo; Sem marca fora', () => {
    const p = montarPainel(linhas, extras, { hoje: HOJE, podeVerCusto: true });
    expect(p.marcas_margem).toEqual([
      { marca: 'Casa Lume', margem: 56.7, faturamento: 1200 },
      { marca: 'Oud Al Noor', margem: 30, faturamento: 300 },
      { marca: 'M2', margem: 25, faturamento: 40 },
      { marca: 'M1', margem: 20, faturamento: 50 },
    ]);
  });

  test('mais vendidos e vai faltar (15 dias, sem kit)', () => {
    const p = montarPainel(linhas, extras, { hoje: HOJE, podeVerCusto: true });
    expect(p.mais_vendidos.map((x) => x.nome)).toEqual(['Noite · EDP 100 ml', 'Sem marca 1', 'Oud', 'Brisa']);
    expect(p.mais_vendidos[0]).toEqual({ nome: 'Noite · EDP 100 ml', vendidos: 10, faturamento: 1000 });
    expect(p.vai_faltar).toEqual([
      { nome: 'Noite · EDP 100 ml', dias: 4, estoque: 2 },
      { nome: 'Oud', dias: 10, estoque: 1 },
    ]);
  });

  test('parados ha 90 dias: tester e kit fora; nunca vendeu so se cadastrado ha 90 dias', () => {
    const p = montarPainel(linhas, extras, { hoje: HOJE, podeVerCusto: true });
    expect(PARADO_DIAS).toBe(90);
    expect(p.parados).toMatchObject({ dias: 90, produtos: 3, itens: 3, valor_custo: 210, sem_custo: 1 });
    expect(p.parados.lista.map((x) => x.nome)).toEqual(['Parado velho', 'Nunca vendeu antigo', 'Parado sem custo']);
    expect(p.parados.lista[1]).toEqual({ nome: 'Nunca vendeu antigo', estoque: 2, dias_sem_vender: null, valor_custo: 60 });
    expect(p.parados.lista[2].valor_custo).toBeNull();
  });

  test('kits, testers e validade', () => {
    const p = montarPainel(linhas, extras, { hoje: HOJE, podeVerCusto: true });
    expect(p.kits).toEqual({
      vendidos: 4, faturamento: 607, margem: 43.9,
      top: [{ nome: 'Kit Dia das Mães', vendidos: 3, faturamento: 507 }, { nome: 'Kit Pronto', vendidos: 1, faturamento: 100 }],
    });
    expect(p.testers).toEqual({ unidades: 2, valor_custo: 71.25, sem_custo: 0 });
    expect(p.validade).toEqual({
      controle: true,
      vencidos: { unidades: 3, valor_custo: 120, sem_custo: 0 },
      ate_60: { unidades: 5, valor_custo: 200.5, sem_custo: 1 },
    });
  });

  test('tudo sem custo: valor null (nunca R$ 0), com a contagem', () => {
    const p = montarPainel([], {
      testersAbertos: { unidades: 2, valor_custo: 0, sem_custo: 2 },
      validade: { controle: true, vencidos: { unidades: 1, valor_custo: 0, sem_custo: 1 }, ate_60: { unidades: 0, valor_custo: 0, sem_custo: 0 } },
    }, { hoje: HOJE, podeVerCusto: true });
    expect(p.testers).toEqual({ unidades: 2, valor_custo: null, sem_custo: 2 });
    expect(p.validade.vencidos).toEqual({ unidades: 1, valor_custo: null, sem_custo: 1 });
    expect(p.validade.ate_60).toEqual({ unidades: 0, valor_custo: 0, sem_custo: 0 });
  });

  test('sem custo: margem e valores a custo em null, marcas_margem vazia; contagens ficam', () => {
    const p = montarPainel(linhas, extras, { hoje: HOJE, podeVerCusto: false });
    expect(p.pode_ver_custo).toBe(false);
    expect(p.marcas_margem).toEqual([]);
    expect(p.parados.valor_custo).toBeNull();
    expect(p.parados.sem_custo).toBeNull();
    expect(p.parados.produtos).toBe(3);
    expect(p.parados.lista.every((x) => x.valor_custo === null)).toBe(true);
    // Sem custo a lista não sai na ordem do valor a custo: há mais tempo parado primeiro.
    expect(p.parados.lista.map((x) => x.nome)).toEqual(['Nunca vendeu antigo', 'Parado sem custo', 'Parado velho']);
    expect(p.kits.margem).toBeNull();
    expect(p.kits.faturamento).toBe(607);
    expect(p.testers).toEqual({ unidades: 2, valor_custo: null, sem_custo: null });
    expect(p.validade.vencidos).toEqual({ unidades: 3, valor_custo: null, sem_custo: null });
    expect(p.marcas_vendas[0].faturamento).toBe(1200);
  });

  test('vazio: nada quebra; validade sem controle', () => {
    const p = montarPainel([], {}, { hoje: HOJE, podeVerCusto: true });
    expect(p.marcas_vendas).toEqual([]);
    expect(p.mais_vendidos).toEqual([]);
    expect(p.parados).toMatchObject({ produtos: 0, valor_custo: 0, lista: [] });
    expect(p.validade.controle).toBe(false);
    expect(p.kits).toEqual({ vendidos: 0, faturamento: 0, margem: null, top: [] });
  });

  test('grupo: a loja vai nas listas', () => {
    const p = montarPainel([linha({ pid: 'z', nome: 'Z', vendidos: 1, fat: 10, loja: 'Filial' })], {}, { hoje: HOJE, podeVerCusto: true, grupo: true });
    expect(p.mais_vendidos[0].loja).toBe('Filial');
  });
});

describe('somarValidade', () => {
  test('acerto em memoria, vencidos e ate 60 (cumulativo com os de 30), sem custo conta a parte', () => {
    const r = somarValidade([
      // p1: saldo 4, lotes 2 (vencido) + 3 (ate 60) = 5 → o acerto tira 1 do que sai primeiro (o vencido)
      { product_id: 'P1', variant_id: null, id: 'a', validade: '2026-12-01', quantidade: 2, criado_em: '2026-01-01', saldo: 4, custo: 10 },
      { product_id: 'p1', variant_id: null, id: 'b', validade: '2027-02-01', quantidade: 3, criado_em: '2026-01-02', saldo: 4, custo: 10 },
      { product_id: 'p2', variant_id: 'V2', id: 'c', validade: '2027-01-05', quantidade: '1.5', criado_em: '2026-01-01', saldo: 9, custo: '40' },
      // fora dos 60 dias
      { product_id: 'p2', variant_id: 'V2', id: 'd', validade: '2027-06-01', quantidade: 2, criado_em: '2026-01-01', saldo: 9, custo: '40' },
      // sem custo
      { product_id: 'p3', variant_id: null, id: 'e', validade: '2027-01-10', quantidade: 4, criado_em: '2026-01-01', saldo: 4, custo: null },
    ], HOJE);
    expect(r).toEqual({
      vencidos: { unidades: 1, valor_custo: 10, sem_custo: 0 },
      ate_60: { unidades: 8.5, valor_custo: 90, sem_custo: 4 },
    });
  });
});

describe('aplicarSaidaPorKit', () => {
  test('o que saiu por kit na hora entra na ultima saida e no ritmo', () => {
    const dias = { porLoja: new Map([['c', ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13']]]), todos: ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'] };
    const [l] = aplicarSaidaPorKit([
      linha({ pid: 'k', nome: 'So no kit', estoque: 4, parado: 40, lucro: 0 }),
    ], new Map([['p:k', { quantidade: 8, ultima: '2026-12-13' }]]), dias, HOJE);
    expect(l.dias_sem_vender).toBe(5);
    expect(l.media_diaria).toBe(2);
    expect(l.dias_ate_acabar).not.toBeNull();
    const p = montarPainel([l], {}, { hoje: HOJE, podeVerCusto: true });
    expect(p.parados.produtos).toBe(0);
    expect(p.vai_faltar.map((x) => x.nome)).toEqual(['So no kit']);
  });
});
