// ============================================================
// AURA. — Lotes e validade: as contas (services/lotes.js, migration 516)
//
//   1. validade e lote do corpo (AAAA-MM-DD de calendário, 40 caracteres)
//   2. ordem de saída: validade mais próxima, sem validade por último,
//      empate pelo que entrou primeiro
//   3. acerto em memória: o "sem lote" sai primeiro, depois o lote mais
//      próximo; saldo negativo conta como zero
//   4. unidades antes do vencido (Caixa e trava)
//   5. situação (vencido, até 30, até 60) e o resumo cumulativo
//   6. configuração efetiva e a decisão da trava sem banco
//   7. mensagem do 409 com e sem lote; corpo da baixa
// ============================================================
'use strict';

const lotes = require('../src/services/lotes');

const HOJE = '2026-12-18';

describe('validade e lote do corpo', () => {
  test('AAAA-MM-DD de calendário; vazio é sem validade', () => {
    expect(lotes.parseValidade('2027-02-28')).toEqual({ valor: '2027-02-28' });
    expect(lotes.parseValidade(' 2028-02-29 ')).toEqual({ valor: '2028-02-29' });
    expect(lotes.parseValidade('')).toEqual({ valor: null });
    expect(lotes.parseValidade(null)).toEqual({ valor: null });
    expect(lotes.parseValidade(undefined)).toEqual({ valor: null });
    expect(lotes.parseValidade('2027-02-29').erro).toMatch(/Validade inválida/);
    expect(lotes.parseValidade('2027-13-01').erro).toMatch(/Validade inválida/);
    expect(lotes.parseValidade('02/2027').erro).toMatch(/AAAA-MM-DD/);
    expect(lotes.parseValidade(20270101).erro).toMatch(/AAAA-MM-DD/);
  });

  test('lote sem espaços nas pontas, até 40 caracteres', () => {
    expect(lotes.parseLote('  L2311 ')).toEqual({ valor: 'L2311' });
    expect(lotes.parseLote('')).toEqual({ valor: null });
    expect(lotes.parseLote('x'.repeat(40))).toEqual({ valor: 'x'.repeat(40) });
    expect(lotes.parseLote('x'.repeat(41)).erro).toMatch(/40 caracteres/);
  });

  test('lerLoteEValidade: nenhum dos dois = null; um basta', () => {
    expect(lotes.lerLoteEValidade({})).toBeNull();
    expect(lotes.lerLoteEValidade({ lote: '  ', validade: '' })).toBeNull();
    expect(lotes.lerLoteEValidade({ lote: 'A1' })).toEqual({ lote: 'A1', validade: null });
    expect(lotes.lerLoteEValidade({ validade: '2027-01-31' })).toEqual({ lote: null, validade: '2027-01-31' });
    expect(lotes.lerLoteEValidade({ validade: '2027-02-30' }).erro).toBeTruthy();
  });
});

describe('ordem de saída', () => {
  test('validade mais próxima primeiro, sem validade por último, empate pela entrada', () => {
    const l = [
      { id: 'a', validade: null, criado_em: '2026-01-01' },
      { id: 'b', validade: '2027-05-31', criado_em: '2026-03-01' },
      { id: 'c', validade: '2027-01-31', criado_em: '2026-05-01' },
      { id: 'd', validade: '2027-01-31', criado_em: '2026-02-01' },
    ];
    expect(lotes.ordemDeSaida(l).map((x) => x.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(l.map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']); // não muda a lista
  });
});

describe('acerto em memória', () => {
  const doisLotes = [
    { id: 'tarde', validade: '2027-06-30', quantidade: 4, criado_em: '2026-11-01' },
    { id: 'cedo', validade: '2027-01-31', quantidade: 3, criado_em: '2026-12-01' },
  ];

  test('soma dentro do saldo: nada muda; o resto é "sem lote"', () => {
    const r = lotes.acertarEmMemoria(10, doisLotes);
    expect(r.semLote).toBe(3);
    expect(r.lotes.map((x) => [x.id, x.quantidade])).toEqual([['cedo', 3], ['tarde', 4]]);
  });

  test('venda come o "sem lote" e depois o lote mais próximo', () => {
    // saldo 10 com 7 em lote: vendeu 5 -> saldo 5. Sai o sem lote (3) e 2 do "cedo".
    const r = lotes.acertarEmMemoria(5, doisLotes);
    expect(r.semLote).toBe(0);
    expect(r.lotes.map((x) => [x.id, x.quantidade])).toEqual([['cedo', 1], ['tarde', 4]]);
  });

  test('saldo negativo conta como zero: todos os lotes zeram', () => {
    const r = lotes.acertarEmMemoria(-2, doisLotes);
    expect(r.semLote).toBe(0);
    expect(r.lotes.every((x) => x.quantidade === 0)).toBe(true);
  });

  test('frações de 3 casas', () => {
    const r = lotes.acertarEmMemoria(1.25, [{ id: 'x', validade: '2027-01-31', quantidade: 2.5 }]);
    expect(r.lotes[0].quantidade).toBe(1.25);
  });
});

describe('unidades antes do vencido', () => {
  const lista = [
    { id: 'venc', lote: 'L1', validade: '2026-12-10', quantidade: 2, criado_em: '2026-01-01' },
    { id: 'bom', lote: 'L2', validade: '2027-03-31', quantidade: 5, criado_em: '2026-02-01' },
  ];

  test('o "sem lote" sai antes do vencido', () => {
    expect(lotes.unidadesAntesDoVencido(10, lista, HOJE)).toEqual({
      antes_do_vencido: 3, vencidas: 2, lote: 'L1', validade: '2026-12-10',
    });
  });

  test('depois do acerto o vencido já saiu: nada vencido', () => {
    // saldo 5: o sem lote (3) e o vencido (2) já foram vendidos
    expect(lotes.unidadesAntesDoVencido(5, lista, HOJE)).toEqual({
      antes_do_vencido: 5, vencidas: 0, lote: null, validade: null,
    });
  });

  test('vence hoje ainda não está vencido', () => {
    const r = lotes.unidadesAntesDoVencido(1, [{ id: 'h', validade: HOJE, quantidade: 1 }], HOJE);
    expect(r.vencidas).toBe(0);
  });

  test('lote vencido sem código', () => {
    const r = lotes.unidadesAntesDoVencido(2, [{ id: 'v', lote: null, validade: '2026-11-30', quantidade: 2 }], HOJE);
    expect(r).toEqual({ antes_do_vencido: 0, vencidas: 2, lote: null, validade: '2026-11-30' });
  });
});

describe('situação e resumo', () => {
  test('vencido, até 30, até 60, fora', () => {
    expect(lotes.situacao('2026-12-17', HOJE)).toBe('vencido');
    expect(lotes.situacao(HOJE, HOJE)).toBe('ate_30');
    expect(lotes.situacao('2027-01-17', HOJE)).toBe('ate_30');
    expect(lotes.situacao('2027-01-18', HOJE)).toBe('ate_60');
    expect(lotes.situacao('2027-02-16', HOJE)).toBe('ate_60');
    expect(lotes.situacao('2027-02-17', HOJE)).toBeNull();
    expect(lotes.situacao(null, HOJE)).toBeNull();
  });

  test('60 dias é cumulativo; dias corta a lista mas não o resumo', () => {
    const rows = [
      { id: '1', product_id: 'p', produto: 'A', validade: '2026-12-01', quantidade: '2' },
      { id: '2', product_id: 'p', produto: 'A', validade: '2027-01-05', quantidade: '3' },
      { id: '3', product_id: 'p', produto: 'A', validade: '2027-02-10', quantidade: '4' },
    ];
    const r = lotes.montarLista(rows, { hoje: HOJE, dias: 30 });
    expect(r.resumo).toEqual({
      vencidos: { unidades: 2, lotes: 1 },
      ate_30: { unidades: 3, lotes: 1 },
      ate_60: { unidades: 7, lotes: 2 },
      testers: 0,
    });
    expect(r.lotes.map((x) => [x.id, x.situacao])).toEqual([['1', 'vencido'], ['2', 'ate_30']]);
    expect(lotes.montarLista(rows, { hoje: HOJE, dias: 60 }).lotes).toHaveLength(3);
  });

  test('dias: inteiro de 1 a 60; fora disso, 60 ou o teto', () => {
    expect(lotes.lerDias(undefined)).toBe(60);
    expect(lotes.lerDias('30')).toBe(30);
    expect(lotes.lerDias('0')).toBe(60);
    expect(lotes.lerDias('365')).toBe(60);
  });
});

describe('configuração', () => {
  test('ausente = ligado só na perfumaria; a chave gravada vence', () => {
    expect(lotes.lerConfig(null, 'perfumaria')).toEqual({ controle: true, vencido_no_caixa: 'avisa' });
    expect(lotes.lerConfig({}, 'varejo')).toEqual({ controle: false, vencido_no_caixa: 'avisa' });
    expect(lotes.lerConfig({}, null)).toEqual({ controle: false, vencido_no_caixa: 'avisa' });
    expect(lotes.lerConfig({ lote_validade: false }, 'perfumaria').controle).toBe(false);
    expect(lotes.lerConfig({ lote_validade: true, vencido_no_caixa: 'trava' }, 'adega'))
      .toEqual({ controle: true, vencido_no_caixa: 'trava' });
    expect(lotes.lerConfig({ vencido_no_caixa: 'outra' }, 'perfumaria').vencido_no_caixa).toBe('avisa');
  });

  test('decisão da trava sem banco', () => {
    expect(lotes.decisaoDaTrava(undefined)).toBe('conferir');
    expect(lotes.decisaoDaTrava({})).toBe('nao');
    expect(lotes.decisaoDaTrava({ vencido_no_caixa: 'avisa', lote_validade: true })).toBe('nao');
    expect(lotes.decisaoDaTrava({ vencido_no_caixa: 'trava', lote_validade: false })).toBe('nao');
    expect(lotes.decisaoDaTrava({ vencido_no_caixa: 'trava', lote_validade: true })).toBe('sim');
    expect(lotes.decisaoDaTrava({ vencido_no_caixa: 'trava' })).toBe('conferir');
    expect(lotes.decisaoDaTrava({ vencido_no_caixa: 'trava' }, 'perfumaria')).toBe('sim');
    expect(lotes.decisaoDaTrava({ vencido_no_caixa: 'trava' }, null)).toBe('nao');
  });

  test('trava com o controle desligado não toca o banco', async () => {
    const client = { query: jest.fn() };
    const r = await lotes.checarVencidoNaVenda(client, {
      companyId: 'c', itens: [{ product_id: 'p', quantidade: 1 }], pdvSettings: { vencido_no_caixa: 'avisa' },
    });
    expect(r).toBeNull();
    expect(client.query).not.toHaveBeenCalled();
  });

  test('sem pdv_settings: lê companies e, sem trava, nunca lê stock_lots', async () => {
    const client = { query: jest.fn(async () => ({ rows: [{ pdv_settings: { vencido_no_caixa: 'trava' }, segment: 'varejo' }] })) };
    const r = await lotes.checarVencidoNaVenda(client, { companyId: 'c', itens: [{ product_id: 'p', quantidade: 1 }] });
    expect(r).toBeNull();
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0][0]).toMatch(/FROM companies/);
  });
});

describe('textos', () => {
  test('409 com e sem lote', () => {
    expect(lotes.mensagemVencido({ lote: 'L2311', validade: '2026-12-10' }))
      .toBe('Pelo controle de lotes, este produto está vencido (lote L2311, venceu em 10/12/2026). Tire do estoque em Validades.');
    expect(lotes.mensagemVencido({ lote: null, validade: '2026-12-10' }))
      .toBe('Pelo controle de lotes, este produto está vencido (venceu em 10/12/2026). Tire do estoque em Validades.');
    expect(lotes.corpoVencido({ product_id: 'p', variant_id: null, lote: null, validade: '2026-12-10', antes_do_vencido: 0 }))
      .toMatchObject({ code: 'PRODUTO_VENCIDO', product_id: 'p', variant_id: null, lote: null, validade: '2026-12-10', antes_do_vencido: 0 });
  });

  test('corpo da baixa', () => {
    expect(lotes.lerBaixa({ quantidade: '2,5', motivo: 'Tester', observacao: '  aberto na loja ' }))
      .toEqual({ quantidade: 2.5, motivo: 'tester', observacao: 'aberto na loja' });
    expect(lotes.lerBaixa({ quantidade: 1, motivo: 'vencido' })).toEqual({ quantidade: 1, motivo: 'vencido', observacao: null });
    expect(() => lotes.lerBaixa({ quantidade: 0, motivo: 'vencido' })).toThrow(/quantidade/);
    expect(() => lotes.lerBaixa({ quantidade: 0.0004, motivo: 'vencido' })).toThrow(/quantidade/);
    expect(() => lotes.lerBaixa({ quantidade: '0,0001', motivo: 'vencido' })).toThrow(/quantidade/);
    expect(lotes.lerBaixa({ quantidade: 0.001, motivo: 'vencido' }).quantidade).toBe(0.001);
    expect(() => lotes.lerBaixa({ quantidade: 1, motivo: 'perdido' })).toThrow(/motivo/);
    expect(() => lotes.lerBaixa({ quantidade: 1, motivo: 'outro', observacao: 'x'.repeat(201) })).toThrow(/200/);
  });
});

describe('itensDoCaixa — a leitura extra dos kits nao derruba o aviso', () => {
  function clienteFalso(erroDosKits) {
    return {
      query: jest.fn(async (sql) => {
        if (/product_kit_items/.test(sql)) throw erroDosKits;
        if (/e\.validade < \$2::date/.test(sql)) {
          return { rows: [{ product_id: 'p1', variant_id: null, saldo: 5, id: 'l1', lote: 'L1', quantidade: 5, validade: '2026-01-01' }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
  }

  test('erro qualquer na consulta dos kits: devolve os itens sem kit, sem 500', async () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const erro = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const itens = await lotes.itensDoCaixa(clienteFalso(erro), { companyId: 'c1', hoje: HOJE });
    expect(itens.length).toBeGreaterThan(0);
    expect(itens.some((i) => i.kit)).toBe(false);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  test('tabela da 517 ausente: segue sem kits e sem aviso no log', async () => {
    const spy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const itens = await lotes.itensDoCaixa(clienteFalso(Object.assign(new Error('x'), { code: '42P01' })), { companyId: 'c1', hoje: HOJE });
    expect(itens.some((i) => i.kit)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
