// ============================================================
// AURA. — Lucro por venda (09/12/2026): as contas puras
//
// services/lucroDasVendas.js. Dados fictícios.
//   1. situação: ok, parcial, sem_custo, troca, cancelada
//   2. margem com 1 casa; null sem receita com custo
//   3. rateio com desconto (319,80 → 287,82): receitas 161,91 / 125,91,
//      custo 98 + 70, lucro 119,82, margem 41,6
//   4. totais do filtro: zeros e lucro null quando não há item com custo
//   5. item sem custo fica fora do custo, do lucro e da margem
// ============================================================
'use strict';

const L = require('../src/services/lucroDasVendas');

describe('situação da venda', () => {
  test('ok: todos os itens com custo', () => {
    const r = L.lucroDaVenda({ tipo: 'sale', status: 'completed', total: 100, receita_com_custo: 100, custo: 40, itens_com_custo: 2, itens_sem_custo: 0 });
    expect(r).toEqual({
      situacao: 'ok', faturamento: 100, custo: 40, lucro: 60, margem_pct: 60,
      receita_com_custo: 100, receita_sem_custo: 0, itens_sem_custo: 0,
    });
  });

  test('parcial: itens com e sem custo; o sem custo fica fora do lucro', () => {
    const r = L.lucroDaVenda({ tipo: 'sale', status: 'completed', total: 150, receita_com_custo: 100, custo: 30, itens_com_custo: 1, itens_sem_custo: 1 });
    expect(r).toEqual({
      situacao: 'parcial', faturamento: 150, custo: 30, lucro: 70, margem_pct: 70,
      receita_com_custo: 100, receita_sem_custo: 50, itens_sem_custo: 1,
    });
  });

  test('sem_custo: nenhum item com custo, custo/lucro/margem null', () => {
    const r = L.lucroDaVenda({ tipo: 'sale', status: 'completed', total: 80, receita_com_custo: 0, custo: 0, itens_com_custo: 0, itens_sem_custo: 2 });
    expect(r).toEqual({
      situacao: 'sem_custo', faturamento: 80, custo: null, lucro: null, margem_pct: null,
      receita_com_custo: 0, receita_sem_custo: 80, itens_sem_custo: 2,
    });
  });

  test('troca: faturamento é o líquido, sem custo/lucro/margem', () => {
    const r = L.lucroDaVenda({ tipo: 'troca', status: 'completed', total: 200, devolvido: 150, receita_com_custo: 200, custo: 90, itens_com_custo: 1 });
    expect(r).toMatchObject({ situacao: 'troca', faturamento: 50, custo: null, lucro: null, margem_pct: null });
  });

  test('devolução também é troca (faturamento = total_amount)', () => {
    const r = L.lucroDaVenda({ tipo: 'devolucao', status: 'completed', total: -120 });
    expect(r).toMatchObject({ situacao: 'troca', faturamento: -120, lucro: null });
  });

  test('cancelada vale sobre o tipo', () => {
    expect(L.lucroDaVenda({ tipo: 'sale', status: 'cancelled', total: 90, itens_com_custo: 1, custo: 10, receita_com_custo: 90 }))
      .toMatchObject({ situacao: 'cancelada', faturamento: 90, custo: null, lucro: null, margem_pct: null });
    expect(L.situacaoDaVenda({ tipo: 'troca', status: 'cancelled' })).toBe('cancelada');
  });

  test('aceita os números como texto (numeric do pg)', () => {
    const r = L.lucroDaVenda({ tipo: 'sale', status: null, total: '59.90', receita_com_custo: '59.9', custo: '20.00', itens_com_custo: '1', itens_sem_custo: '0' });
    expect(r).toMatchObject({ situacao: 'ok', faturamento: 59.9, custo: 20, lucro: 39.9, margem_pct: 66.6 });
  });
});

describe('margem', () => {
  test('1 casa, arredondada', () => {
    expect(L.margemPct(119.82, 287.82)).toBe(41.6);
    expect(L.margemPct(1, 3)).toBe(33.3);
    expect(L.margemPct(2, 3)).toBe(66.7);
    expect(L.margemPct(-10, 40)).toBe(-25);
  });

  test('null sem receita com custo', () => {
    expect(L.margemPct(0, 0)).toBeNull();
    expect(L.margemPct(null, 100)).toBeNull();
  });
});

describe('rateio com desconto', () => {
  // Venda de 319,80 (179,90 + 139,90) fechada em 287,82. A conta da
  // receita é a do SQL (bruto × total ÷ Σ bruto); aqui ela é refeita para
  // conferir os números que a tela mostra.
  const total = 287.82;
  const brutos = [179.90, 139.90];
  const soma = brutos.reduce((a, b) => a + b, 0);
  const receitas = brutos.map((b) => (b * total) / soma);
  const custos = [98, 70];

  test('receitas 161,91 e 125,91 (somam o total)', () => {
    const itens = receitas.map((r, i) => L.lucroDoItem({ receita: r, custo_unit: custos[i], qtd: 1, com_custo: true }));
    expect(itens.map((x) => x.receita)).toEqual([161.91, 125.91]);
    expect(itens.map((x) => x.custo)).toEqual([98, 70]);
    expect(itens.map((x) => x.lucro)).toEqual([63.91, 55.91]);
    expect(itens.map((x) => x.margem_pct)).toEqual([39.5, 44.4]);
    expect(L.centavos(itens[0].receita + itens[1].receita)).toBe(total);
  });

  test('a venda: custo 168, lucro 119,82, margem 41,6', () => {
    const r = L.lucroDaVenda({
      tipo: 'sale', status: 'completed', total,
      receita_com_custo: receitas[0] + receitas[1], custo: 98 + 70, itens_com_custo: 2, itens_sem_custo: 0,
    });
    expect(r).toEqual({
      situacao: 'ok', faturamento: 287.82, custo: 168, lucro: 119.82, margem_pct: 41.6,
      receita_com_custo: 287.82, receita_sem_custo: 0, itens_sem_custo: 0,
    });
  });
});

describe('item', () => {
  test('sem custo: sem_custo true e o resto null', () => {
    expect(L.lucroDoItem({ receita: 49.9, custo_unit: 0, qtd: 1, com_custo: false })).toEqual({
      receita: 49.9, custo_unitario: null, custo: null, lucro: null, margem_pct: null, sem_custo: true,
    });
  });

  test('custo × quantidade', () => {
    expect(L.lucroDoItem({ receita: '90', custo_unit: '20', qtd: '2', com_custo: true })).toEqual({
      receita: 90, custo_unitario: 20, custo: 40, lucro: 50, margem_pct: 55.6, sem_custo: false,
    });
  });

  test('item da lista: nome, variação e quantidade', () => {
    expect(L.itemDaLista({ nome: 'Blusa Teste', variacao: 'Azul · M', qtd: '1', receita: 10, custo_unit: 4, com_custo: true }))
      .toEqual({ nome: 'Blusa Teste', variacao: 'Azul · M', quantidade: 1, receita: 10, custo_unitario: 4, custo: 4, lucro: 6, margem_pct: 60, sem_custo: false });
    expect(L.itemDaLista({ nome: null, qtd: 1, receita: 5, com_custo: false })).toMatchObject({ nome: 'Item', variacao: null, sem_custo: true });
  });
});

describe('totais do filtro', () => {
  test('soma e calcula lucro e margem', () => {
    const t = L.somarTotais(
      { n_vendas: 2, faturamento: 300, receita_com_custo: 250, custo: 100, itens_com_custo: 3, itens_sem_custo: 1 },
      { n_vendas: '1', faturamento: '100', receita_com_custo: '100', custo: '30', itens_com_custo: '1', itens_sem_custo: '0' }
    );
    expect(L.lucroDoTotal(t)).toEqual({
      n_vendas: 3, faturamento: 400, custo: 130, lucro: 220, margem_pct: 62.9,
      receita_com_custo: 350, receita_sem_custo: 50, itens_sem_custo: 1,
    });
  });

  test('sem item com custo (ex.: status=cancelled): tudo 0, lucro e margem null', () => {
    expect(L.lucroDoTotal(null)).toEqual({
      n_vendas: 0, faturamento: 0, custo: 0, lucro: null, margem_pct: null,
      receita_com_custo: 0, receita_sem_custo: 0, itens_sem_custo: 0,
    });
  });
});

describe('ligado', () => {
  test('1, true e sim ligam; o resto não', () => {
    expect(['1', 'true', 'sim', 1, true].map(L.ligado)).toEqual([true, true, true, true, true]);
    expect([undefined, null, '', '0', 'false', 'nao'].map(L.ligado)).toEqual([false, false, false, false, false, false]);
  });
});
