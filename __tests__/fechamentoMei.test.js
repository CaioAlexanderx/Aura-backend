// ============================================================
// AURA. — Fechamento do mês do MEI (F1-5) — montagem pura
//
// Sem banco: as linhas de venda chegam prontas (o banco real está em
// fechamentoMei.banco.test.js). Confere as somas que sempre fecham em
// centavos, nota rejeitada/cancelada em "Sem nota" (a consulta entrega
// com_nota false), o recorte para empresa e a venda mista.
// ============================================================
'use strict';

const F = require('../src/services/fechamentoMei');

const doze = (over = {}) => Array.from({ length: 12 }, (_, i) => (over[i] != null ? over[i] : 0));

function venda(mes, total, { servico = 0, itens = null, nota = false, pj = false } = {}) {
  return {
    mes,
    total: String(total),
    bruto_itens: String(itens == null ? total : itens),
    bruto_servico: String(servico),
    com_nota: nota,
    para_empresa: pj,
  };
}

/** As invariantes do mockup, mês a mês. */
function confereSomas(m) {
  expect(m.total).toBe(m.com_nota.total + m.sem_nota.total);
  expect(m.com_nota.total).toBe(m.com_nota.mercadoria + m.com_nota.servico);
  expect(m.sem_nota.pf.total).toBe(m.sem_nota.pf.mercadoria + m.sem_nota.pf.servico);
  expect(m.sem_nota.total).toBe(m.sem_nota.pf.total + m.sem_nota.empresa);
  expect(m.vendas).toBe(m.com_nota.vendas + m.sem_nota.vendas);
  expect(m.para_empresa.total).toBeLessThanOrEqual(m.total);
  for (const v of [m.total, m.com_nota.total, m.com_nota.mercadoria, m.com_nota.servico,
    m.sem_nota.total, m.sem_nota.pf.mercadoria, m.sem_nota.pf.servico, m.sem_nota.empresa, m.para_empresa.total]) {
    expect(Number.isInteger(v)).toBe(true);
  }
}

describe('servicoDaVenda', () => {
  test('venda só de produto: zero de serviço', () => {
    expect(F.servicoDaVenda(10000, 100, 0)).toBe(0);
  });
  test('venda só de serviço: tudo serviço', () => {
    expect(F.servicoDaVenda(10000, 100, 100)).toBe(10000);
  });
  test('venda mista com desconto: proporcional ao bruto, arredondado ao centavo', () => {
    // bruto 100 (70 produto + 30 serviço), venda com desconto saiu por 90,01
    expect(F.servicoDaVenda(9001, 100, 30)).toBe(2700); // 2700,3 → 2700
    // dízima: 1/3 de 100,00
    expect(F.servicoDaVenda(10000, 3, 1)).toBe(3333);
  });
  test('sem itens: tudo mercadoria', () => {
    expect(F.servicoDaVenda(5000, 0, 0)).toBe(0);
  });
});

describe('repartir', () => {
  test('soma exatamente o valor, pelo maior resto', () => {
    const p = F.repartir(100, [1, 1, 1]);
    expect(p.reduce((a, b) => a + b, 0)).toBe(100);
    expect(p).toEqual([34, 33, 33]);
  });
  test('valor negativo (devolução)', () => {
    const p = F.repartir(-7, [3000, 1000]);
    expect(p).toEqual([-5, -2]);
  });
  test('sem peso: null', () => {
    expect(F.repartir(50, [0, 0])).toBeNull();
  });
});

describe('montarFechamento', () => {
  const HOJE = '2027-02-22';

  test('mês fechado com todos os grupos: as somas fecham e batem com o gráfico', () => {
    const vendas = [
      venda('2027-01', 100, { nota: true }), // com nota, pf, mercadoria
      venda('2027-01', 50, { servico: 50, nota: true }), // com nota, serviço
      venda('2027-01', 90.01, { itens: 100, servico: 30, nota: true }), // mista com desconto
      venda('2027-01', 33.33, {}), // sem nota, pf, mercadoria
      venda('2027-01', 20, { servico: 20 }), // sem nota, pf, serviço
      venda('2027-01', 80, { pj: true }), // sem nota, empresa
      venda('2027-01', 500, { pj: true, nota: true }), // empresa com nota
    ];
    const totalCent = 10000 + 5000 + 9001 + 3333 + 2000 + 8000 + 50000;
    const r = F.montarFechamento({ ano: 2027, hoje: HOJE, vendas, porMes: doze({ 0: totalCent / 100 }) });
    expect(r.e_mei).toBe(true);
    expect(r.meses).toHaveLength(2); // janeiro e fevereiro (março não chegou)
    const jan = r.meses[0];
    confereSomas(jan);
    expect(jan).toMatchObject({ mes: '2027-01', fechado: true, ate: '2027-01-31', total: totalCent, vendas: 7, trocas: 0 });
    expect(jan.com_nota).toEqual({ total: 74001, vendas: 4, mercadoria: 10000 + 6301 + 50000, servico: 5000 + 2700 });
    expect(jan.sem_nota).toEqual({
      total: 13333, vendas: 3,
      pf: { total: 5333, mercadoria: 3333, servico: 2000 },
      empresa: 8000,
    });
    // recorte à parte, já contado acima
    expect(jan.para_empresa).toEqual({ total: 58000, vendas: 2, com_nota: 1 });
  });

  test('nota rejeitada ou cancelada: a venda conta como sem nota', () => {
    // a consulta devolve com_nota false para a venda cuja nota foi rejeitada/cancelada
    const r = F.montarFechamento({
      ano: 2027, hoje: HOJE,
      vendas: [venda('2027-01', 40, { nota: false }), venda('2027-01', 60, { nota: true })],
      porMes: doze({ 0: 100 }),
    });
    expect(r.meses[0].com_nota.total).toBe(6000);
    expect(r.meses[0].sem_nota.total).toBe(4000);
    expect(r.meses[0].sem_nota.pf.mercadoria).toBe(4000);
  });

  test('CNPJ: vai para empresa, com e sem nota; pessoa física fica fora do recorte', () => {
    const r = F.montarFechamento({
      ano: 2027, hoje: HOJE,
      vendas: [
        venda('2027-01', 10, { pj: true, nota: true }),
        venda('2027-01', 20, { pj: true }),
        venda('2027-01', 30, {}),
      ],
      porMes: doze({ 0: 60 }),
    });
    const m = r.meses[0];
    expect(m.sem_nota.empresa).toBe(2000);
    expect(m.sem_nota.pf.total).toBe(3000);
    expect(m.para_empresa).toEqual({ total: 3000, vendas: 2, com_nota: 1 });
  });

  test('mês corrente: até hoje, sem fechar', () => {
    const r = F.montarFechamento({
      ano: 2027, hoje: HOJE,
      vendas: [venda('2027-02', 39.2, { nota: true })],
      porMes: doze({ 1: 39.2 }),
    });
    const fev = r.meses[1];
    expect(fev).toMatchObject({ mes: '2027-02', fechado: false, ate: HOJE, total: 3920, vendas: 1 });
  });

  test('mês sem vendas: zeros, sem quebrar', () => {
    const r = F.montarFechamento({ ano: 2027, hoje: HOJE, vendas: [], porMes: doze() });
    expect(r.meses[0]).toMatchObject({ total: 0, vendas: 0 });
    confereSomas(r.meses[0]);
    expect(r.no_ano).toEqual({ total: 0, vendas: 0, com_nota: 0, sem_nota: 0 });
  });

  test('ano passado: os 12 meses, todos fechados', () => {
    const r = F.montarFechamento({ ano: 2026, hoje: HOJE, vendas: [], porMes: doze() });
    expect(r.meses).toHaveLength(12);
    expect(r.meses.every((m) => m.fechado)).toBe(true);
    expect(r.meses[1].ate).toBe('2026-02-28');
  });

  test('troca/devolução: a diferença do gráfico se reparte e o total bate, centavo a centavo', () => {
    // vendas 100,00 com nota + 33,33 sem nota; gráfico 128,33 (devolução de 5,00)
    const r = F.montarFechamento({
      ano: 2027, hoje: HOJE,
      vendas: [venda('2027-01', 100, { nota: true }), venda('2027-01', 33.33)],
      porMes: doze({ 0: 128.33 }),
    });
    const m = r.meses[0];
    confereSomas(m);
    expect(m.total).toBe(12833);
    expect(m.trocas).toBe(-500);
    expect(m.vendas).toBe(2);
    expect(m.com_nota.total + m.sem_nota.total).toBe(12833);
  });

  test('mês só com troca (sem venda): a diferença fica em sem nota › pessoa física › mercadoria', () => {
    const r = F.montarFechamento({ ano: 2027, hoje: HOJE, vendas: [], porMes: doze({ 0: 30 }) });
    const m = r.meses[0];
    confereSomas(m);
    expect(m.sem_nota.pf.mercadoria).toBe(3000);
    expect(m.vendas).toBe(0);
  });

  test('somas fecham com muitos centavos quebrados (propriedade)', () => {
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const vendas = [];
    let soma = 0;
    for (let i = 0; i < 400; i += 1) {
      const cent = 1 + Math.floor(rnd() * 50000);
      soma += cent;
      const itens = 1 + Math.floor(rnd() * 900) / 7;
      vendas.push(venda('2027-01', (cent / 100).toFixed(2), {
        itens, servico: rnd() < 0.5 ? itens * rnd() : 0, nota: rnd() < 0.6, pj: rnd() < 0.2,
      }));
    }
    const grafico = soma - 1234; // uma devolução no mês
    const r = F.montarFechamento({ ano: 2027, hoje: HOJE, vendas, porMes: doze({ 0: grafico / 100 }) });
    confereSomas(r.meses[0]);
    expect(r.meses[0].total).toBe(grafico);
    expect(r.no_ano.total).toBe(r.no_ano.com_nota + r.no_ano.sem_nota);
  });

  test('no ano soma os meses', () => {
    const r = F.montarFechamento({
      ano: 2027, hoje: HOJE,
      vendas: [venda('2027-01', 10, { nota: true }), venda('2027-02', 5)],
      porMes: doze({ 0: 10, 1: 5 }),
    });
    expect(r.no_ano).toEqual({ total: 1500, vendas: 2, com_nota: 1000, sem_nota: 500 });
  });
});

describe('anoPedido', () => {
  test('sem ano: o corrente', () => expect(F.anoPedido(undefined, 2027)).toBe(2027));
  test('ano passado vale', () => expect(F.anoPedido('2026', 2027)).toBe(2026));
  test('ano futuro ou inválido: 400', () => {
    expect(() => F.anoPedido('2028', 2027)).toThrow(/Ano inválido/);
    expect(() => F.anoPedido('abc', 2027)).toThrow(/Ano inválido/);
  });
});

describe('status autorizados', () => {
  test('o grupo autorizada do relatório de notas (cancelada e rejeitada fora)', () => {
    expect(F.STATUS_AUTORIZADA).toEqual(expect.arrayContaining(['autorizada', 'autorizado', 'authorized', 'emitida']));
    expect(F.STATUS_AUTORIZADA).not.toContain('cancelada');
    expect(F.STATUS_AUTORIZADA).not.toContain('rejeitada');
  });
});
