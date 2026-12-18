// ============================================================
// AURA. — Decants (Perfumaria fase 3, 519): contas e regras puras
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const d = require('../src/services/decants');

const frasco = (over = {}) => ({
  id: 'f1', product_id: 'p', variant_id: 'v', lote: 'L1', validade: '2028-09-30',
  ml_total: 100, perda_ml: 5, ml_restante: 95, custo: 420, aberto_em: '2027-01-02T10:00:00Z', ...over,
});

describe('gate', () => {
  const base = { plan: 'negocio', module_overrides: {}, segment: 'perfumaria', pdv_settings: { decants: true }, aceiteVigente: { versao: '2026-12' }, dataDeHoje: '2027-01-01' };

  test('ausente = desligado (diferente de kits)', () => {
    expect(d.decantsLigados({})).toBe(false);
    expect(d.decantsLigados(null)).toBe(false);
    expect(d.decantsLigados({ decants: 'true' })).toBe(false);
    expect(d.decantsLigados({ decants: true })).toBe(true);
    expect(d.temAChave({})).toBe(false);
    expect(d.temAChave({ decants: false })).toBe(true);
  });

  test('tudo certo em 01/01/2027: pode fracionar', () => {
    expect(d.avaliarEstado(base)).toMatchObject({ pode_fracionar: true, motivo: null, liberado: true });
  });

  test('antes de 2027 nunca libera, nem com tudo ligado', () => {
    expect(d.avaliarEstado({ ...base, dataDeHoje: '2026-12-31' })).toMatchObject({ pode_fracionar: false, motivo: 'DECANTS_ANTES_DE_2027' });
    expect(d.liberadoEm('2026-12-31')).toBe(false);
    expect(d.liberadoEm('2027-01-01')).toBe(true);
  });

  test('a ordem dos freios: plano, frente, data, aceite, ligado', () => {
    expect(d.avaliarEstado({ ...base, plan: 'essencial' }).motivo).toBe('DECANTS_PLANO');
    expect(d.avaliarEstado({ ...base, plan: 'essencial', module_overrides: { decants: true } }).motivo).toBe(null);
    expect(d.avaliarEstado({ ...base, segment: 'varejo' }).motivo).toBe('DECANTS_SO_PERFUMARIA');
    expect(d.avaliarEstado({ ...base, aceiteVigente: null }).motivo).toBe('DECANTS_SEM_ACEITE');
    expect(d.avaliarEstado({ ...base, pdv_settings: {} }).motivo).toBe('DECANTS_DESLIGADO');
  });
});

describe('contas (mockup, tela 2)', () => {
  test('custo por ml aproveitado: R$ 420 / 95 ml', () => {
    expect(d.mlAproveitavel(frasco())).toBe(95);
    expect(Math.round(d.custoPorMl(frasco()) * 100) / 100).toBe(4.42);
  });

  test('custo de cada decant: 10 ml + R$ 2,80 = R$ 47,01; 5 ml + R$ 2,10 = R$ 24,21', () => {
    const cm = d.custoPorMl(frasco());
    expect(d.custoDoDecant({ custoMl: cm, ml: 10, custoEmbalagem: 2.8 })).toBe(47.01);
    expect(d.custoDoDecant({ custoMl: cm, ml: 5, custoEmbalagem: 2.1 })).toBe(24.21);
  });

  test('margem com o preco da lojista: 47,2% e 50,6%', () => {
    expect(d.margem(89, 47.01)).toBe(0.4718);
    expect(d.margem(49, 24.21)).toBe(0.5059);
    expect(d.margem(0, 10)).toBeNull();
  });

  test('da para fazer: so frascos no prazo, por frasco inteiro', () => {
    const fs = [frasco({ ml_restante: 25 }), frasco({ id: 'f2', ml_restante: 9 }), frasco({ id: 'f3', validade: '2026-01-01', ml_restante: 100 })];
    expect(d.daParaFazer(fs, 10, '2027-01-02')).toBe(2);
    expect(d.daParaFazer(fs, 5, '2027-01-02')).toBe(6);
  });
});

describe('planejar: um frasco por decant, FEFO, nada vencido', () => {
  const cfg = { product_id: 'dec', origem_product_id: 'p', origem_variant_id: 'v', ml: 10, custo_embalagem: 2.8, nome: 'Decant 10' };

  test('sai primeiro do que vence primeiro; nunca junta dois frascos num decant', () => {
    const a = frasco({ id: 'a', validade: '2028-01-31', ml_restante: 15 });
    const b = frasco({ id: 'b', validade: '2027-06-30', ml_restante: 12 });
    const { porIdx, falta } = d.planejar([a, b], [{ idx: 0, config: cfg, quantidade: 2 }], '2027-01-02');
    expect(falta).toBeNull();
    const pl = porIdx.get(0);
    // b (vence antes) da 1 decant de 10 (sobra 2, que nao serve); a da o outro.
    expect(pl.partes.map((x) => [x.frasco.id, x.quantidade])).toEqual([['b', 1], ['a', 1]]);
    expect(pl.semFrasco).toBe(0);
    expect(pl.custoUnitario).toBe(47.01);
  });

  test('frasco vencido nao entra; sem ml: falta', () => {
    const venc = frasco({ id: 'v1', validade: '2026-12-31', ml_restante: 100 });
    const { porIdx, falta } = d.planejar([venc], [{ idx: 3, config: cfg, quantidade: 1 }], '2027-01-02');
    expect(falta).toEqual({ idx: 3, config: cfg });
    expect(porIdx.get(3).semFrasco).toBe(1);
  });

  test('outra apresentacao de origem nao serve', () => {
    const outro = frasco({ variant_id: 'v2' });
    const { falta } = d.planejar([outro], [{ idx: 0, config: cfg, quantidade: 1 }], '2027-01-02');
    expect(falta).not.toBeNull();
  });

  test('duas linhas da mesma origem dividem os ml do mesmo frasco', () => {
    const cinco = { ...cfg, product_id: 'dec5', ml: 5, custo_embalagem: 2.1 };
    const f = frasco({ ml_restante: 15 });
    const { porIdx, falta } = d.planejar([f], [
      { idx: 0, config: cfg, quantidade: 1 },
      { idx: 1, config: cinco, quantidade: 2 },
    ], '2027-01-02');
    expect(falta).not.toBeNull();
    expect(porIdx.get(0).partes[0].quantidade).toBe(1);
    expect(porIdx.get(1).partes[0].quantidade).toBe(1);
    expect(porIdx.get(1).semFrasco).toBe(1);
  });
});

describe('etiqueta e corpos', () => {
  test('etiqueta: Fracionado em, razao social e CNPJ', () => {
    expect(d.etiqueta({
      nome: 'Noite de Âmbar · EDP 100 ml · decant 10 ml', ml: 10, lote: 'L2409', validade: '2028-09-30',
      feitoEm: new Date('2027-01-05T15:00:00Z'), razaoSocial: 'Casa Lume LTDA', cnpj: '12345678000190',
    })).toEqual({
      nome: 'Noite de Âmbar · EDP 100 ml · decant 10 ml', volume: '10 ml', lote: 'L2409', validade: '30/09/2028',
      fracionado_em: 'Fracionado em 05/01/2027', razao_social: 'Casa Lume LTDA', cnpj: '12.345.678/0001-90',
    });
  });

  test('sem preco nao salva; ml dentro do limite', () => {
    const ok = { origem_product_id: '11111111-1111-1111-1111-111111111111', ml: 10, preco: 89 };
    expect(() => d.lerPedidoDoDecant({ ...ok, preco: '' })).toThrow('Digite o preço do decant.');
    expect(() => d.lerPedidoDoDecant({ ...ok, preco: 0 })).toThrow('Digite o preço do decant.');
    expect(() => d.lerPedidoDoDecant({ ...ok, ml: 0 })).toThrow(/ml do decant/);
    expect(() => d.lerPedidoDoDecant({ ...ok, origem_product_id: 'x' })).toThrow('Escolha o frasco de origem.');
    expect(d.lerPedidoDoDecant({ ...ok, preco: '89,90' })).toMatchObject({ preco: 89.9, ml: 10, origem_variant_id: null });
  });

  test('abertura: perda menor que o frasco; validade AAAA-MM-DD', () => {
    const ok = { product_id: '11111111-1111-1111-1111-111111111111', ml_total: 100 };
    expect(d.lerAbertura({ ...ok, perda_ml: 5, lote: ' L1 ', validade: '2028-09-30' })).toMatchObject({ ml_total: 100, perda_ml: 5, lote: 'L1', validade: '2028-09-30' });
    expect(() => d.lerAbertura({ ...ok, perda_ml: 100 })).toThrow('A perda precisa ser menor que o frasco.');
    expect(() => d.lerAbertura({ ...ok, validade: '2028-02-30' })).toThrow(/Validade inválida/);
  });

  test('o aceite tem versao, titulo, caixa e botao do parecer', () => {
    expect(d.ACEITE).toMatchObject({ versao: '2026-12', titulo: 'Antes de fracionar', caixa: 'Entendi. A responsabilidade por fracionar é da minha loja.', botao: 'Começar' });
    expect(d.RODAPE.link).toBe('Ver o que a regra pede');
    expect(d.LEMBRETE_TESTER).toBe('Cole a etiqueta "Venda Proibida" no frasco.');
  });
});
