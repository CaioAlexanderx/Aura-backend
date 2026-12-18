// ============================================================
// AURA. — Kits (Perfumaria fase 2, migration 517): as contas e a leitura
// do corpo (services/kits.js) e o kit aberto na nota (services/kitNaNota.js).
// O caminho no banco esta em kits.banco.test.js.
// ============================================================
'use strict';

const kits = require('../src/services/kits');
const { linhasDoKit, dividir, abrirKitsNaNota } = require('../src/services/kitNaNota');

const P = (n) => `00000000-0000-4000-8000-00000000000${n}`;

describe('daParaMontar', () => {
  test('menor (estoque / quantidade), para baixo', () => {
    expect(kits.daParaMontar([{ estoque: 10, quantidade: 1 }, { estoque: 7, quantidade: 2 }])).toBe(3);
  });
  test('quantidade fracionada sem erro de ponto flutuante', () => {
    expect(kits.daParaMontar([{ estoque: 0.3, quantidade: 0.1 }])).toBe(3);
  });
  test('sem itens ou saldo negativo = 0', () => {
    expect(kits.daParaMontar([])).toBe(0);
    expect(kits.daParaMontar([{ estoque: -2, quantidade: 1 }, { estoque: 5, quantidade: 1 }])).toBe(0);
  });
});

describe('custoDoKit, somaSeparados e margem', () => {
  const itens = [
    { custo: 60, preco: 119, quantidade: 1 },
    { custo: 18.5, preco: 42, quantidade: 1 },
    { custo: 3.333, preco: 9, quantidade: 2 },
    { custo: 1.2, preco: 0, quantidade: 1 }, // embalagem: custo entra, preco nao
  ];
  test('custo = soma de custo x quantidade', () => {
    expect(kits.custoDoKit(itens)).toBe(86.37);
  });
  test('soma separados = soma de preco x quantidade', () => {
    expect(kits.somaSeparados(itens)).toBe(179);
  });
  test('margem = (preco - custo) / preco; sem preco = null', () => {
    expect(kits.margem(169, 91)).toBe(0.4615);
    expect(kits.margem(0, 10)).toBeNull();
    expect(kits.margem(50, 80)).toBe(-0.6);
  });
});

describe('lerPedido', () => {
  const base = { nome: 'Kit Dia das Mães', preco: '169,00', itens: [{ product_id: P(1), quantidade: 1 }] };
  test('normaliza e soma linhas repetidas', () => {
    const r = kits.lerPedido({ ...base, itens: [{ product_id: P(1), quantidade: 1 }, { product_id: P(1), quantidade: '2' }] });
    expect(r).toEqual({ nome: 'Kit Dia das Mães', preco: 169, kit_modo: 'na_hora', barcode: null, itens: [{ product_id: P(1), variant_id: null, quantidade: 3 }] });
  });
  test.each([[undefined], [''], [0], [-1], ['abc']])('preco %p = 400 "Digite o preço do kit."', (preco) => {
    expect(() => kits.lerPedido({ ...base, preco })).toThrow('Digite o preço do kit.');
    try { kits.lerPedido({ ...base, preco }); } catch (e) { expect(e.status).toBe(400); expect(e.code).toBe('KIT_SEM_PRECO'); }
  });
  test('lista vazia, nome vazio, modo invalido e quantidade zero = 400', () => {
    expect(() => kits.lerPedido({ ...base, itens: [] })).toThrow(expect.objectContaining({ code: 'KIT_SEM_ITENS' }));
    expect(() => kits.lerPedido({ ...base, nome: '  ' })).toThrow(expect.objectContaining({ code: 'KIT_SEM_NOME' }));
    expect(() => kits.lerPedido({ ...base, kit_modo: 'outro' })).toThrow(expect.objectContaining({ code: 'KIT_MODO_INVALIDO' }));
    expect(() => kits.lerPedido({ ...base, itens: [{ product_id: P(1), quantidade: 0 }] })).toThrow(expect.objectContaining({ code: 'KIT_ITEM_INVALIDO' }));
    expect(() => kits.lerPedido({ ...base, itens: [{ product_id: 'x', quantidade: 1 }] })).toThrow(expect.objectContaining({ code: 'KIT_ITEM_INVALIDO' }));
  });
  test('quantidade de kits para montar: inteiro de 1 a 9999', () => {
    expect(kits.lerQuantidadeDeKits({ quantidade: '3' })).toBe(3);
    expect(() => kits.lerQuantidadeDeKits({ quantidade: 1.5 })).toThrow(expect.objectContaining({ code: 'KIT_QUANTIDADE_INVALIDA' }));
    expect(() => kits.lerQuantidadeDeKits({})).toThrow(expect.objectContaining({ code: 'KIT_QUANTIDADE_INVALIDA' }));
  });
});

describe('configuracao: pdv_settings.kits', () => {
  test('ausente = ligado so na perfumaria; boolean gravado vence', () => {
    expect(kits.kitsLigados({}, 'perfumaria')).toBe(true);
    expect(kits.kitsLigados({}, 'varejo')).toBe(false);
    expect(kits.kitsLigados(null, null)).toBe(false);
    expect(kits.kitsLigados({ kits: false }, 'perfumaria')).toBe(false);
    expect(kits.kitsLigados({ kits: true }, 'adega')).toBe(true);
  });
});

describe('dividirPrecoDoKit (kit aberto na nota)', () => {
  const comps = [
    { product_id: P(1), quantidade: 1, preco: 119, custo: 60, nome: 'Perfume' },
    { product_id: P(2), quantidade: 1, preco: 42, custo: 20, nome: 'Loção' },
    { product_id: P(3), quantidade: 1, preco: 18, custo: 8, nome: 'Sabonete' },
    { product_id: P(4), quantidade: 1, preco: 10, custo: 4, nome: 'Necessaire' },
  ];
  test('kit de R$ 169 com soma R$ 189: vDesc 12,61 / 4,44 / 1,90 / 1,05 (piso e sobra na maior, regra da nota)', () => {
    const r = kits.dividirPrecoDoKit(comps, { quantidadeDeKits: 1, totalDaLinha: 169 });
    expect(r.map((x) => x.valor)).toEqual([119, 42, 18, 10]);
    expect(r.map((x) => x.desconto)).toEqual([12.61, 4.44, 1.9, 1.05]);
    expect(Math.round(r.reduce((s, x) => s + x.desconto, 0) * 100)).toBe(2000);
    expect(r.map((x) => x.custo)).toEqual([60, 20, 8, 4]);
  });
  test('kit mais caro que a soma: o valor sobe na proporcao, sem desconto, e fecha no centavo', () => {
    const r = kits.dividirPrecoDoKit(comps, { quantidadeDeKits: 2, totalDaLinha: 400 });
    expect(r.every((x) => x.desconto === 0)).toBe(true);
    expect(Math.round(r.reduce((s, x) => s + x.valor, 0) * 100)).toBe(40000);
    expect(r.map((x) => x.quantidade)).toEqual([2, 2, 2, 2]);
    expect(r[0].valor).toBeGreaterThan(238);
  });
  test('embalagem a R$ 0: fica com valor 0, fora do rateio, custo guardado', () => {
    const r = kits.dividirPrecoDoKit([...comps, { product_id: P(5), quantidade: 1, preco: 0, custo: 1.5, nome: 'Caixa' }],
      { quantidadeDeKits: 1, totalDaLinha: 169 });
    expect(r[4]).toEqual(expect.objectContaining({ valor: 0, desconto: 0, custo: 1.5 }));
    expect(r.slice(0, 4).map((x) => x.desconto)).toEqual([12.61, 4.44, 1.9, 1.05]);
  });
  test.each([1, 2])('%i centavo(s) de diferenca entre 4 componentes iguais: nenhum vDesc negativo, soma exata', (dif) => {
    const iguais = [1, 2, 3, 4].map((i) => ({ product_id: P(i), quantidade: 1, preco: 10, custo: 5 }));
    const r = kits.dividirPrecoDoKit(iguais, { quantidadeDeKits: 1, totalDaLinha: (4000 - dif) / 100 });
    const d = r.map((x) => Math.round(x.desconto * 100));
    expect(d.every((x) => x >= 0)).toBe(true);
    expect(d.reduce((s, x) => s + x, 0)).toBe(dif);
    expect(d[0]).toBe(dif); // a sobra vai para a primeira das maiores (empate)
    const liquido = r.reduce((s, x) => s + Math.round(x.valor * 100) - Math.round(x.desconto * 100), 0);
    expect(liquido).toBe(4000 - dif);
  });
  test('componente de preco 0 com 1 centavo de diferenca: a embalagem nao recebe desconto nem valor', () => {
    const r = kits.dividirPrecoDoKit([
      { product_id: P(1), quantidade: 1, preco: 10, custo: 5 },
      { product_id: P(5), quantidade: 1, preco: 0, custo: 1 },
      { product_id: P(2), quantidade: 1, preco: 10, custo: 5 },
    ], { quantidadeDeKits: 1, totalDaLinha: 19.99 });
    expect(r.map((x) => [x.valor, x.desconto])).toEqual([[10, 0.01], [0, 0], [10, 0]]);
  });
  test('kit pelo preco exato da soma: sem desconto', () => {
    const r = kits.dividirPrecoDoKit(comps, { quantidadeDeKits: 1, totalDaLinha: 189 });
    expect(r.map((x) => x.desconto)).toEqual([0, 0, 0, 0]);
    expect(r.map((x) => x.valor)).toEqual([119, 42, 18, 10]);
  });
});

describe('kitNaNota', () => {
  const grupo = {
    kit_nome: 'Kit Dia das Mães',
    componentes: [
      { product_id: P(1), nome: 'Perfume', quantidade: 1, preco_sozinho: 119, valor: 119, desconto: 12.6, barcode: '7890000000011', unit: 'UN' },
      { product_id: P(2), nome: 'Loção', quantidade: 2, preco_sozinho: 21, valor: 42, desconto: 4.44 },
      { product_id: P(5), nome: 'Caixa', quantidade: 1, preco_sozinho: 0, valor: 0, desconto: 0 },
    ],
  };
  test('uma linha por componente, sem a embalagem, com o nome do kit em infAdProd', () => {
    const r = linhasDoKit(grupo, 0);
    expect(r).toHaveLength(2);
    expect(r[0]).toEqual({
      product_id: P(1), product_name: 'Perfume', quantity: 1, unit_price: 119,
      infAdProd: 'Kit Dia das Mães', unit: 'UN', barcode: '7890000000011', discount: 12.6,
    });
    expect(r[1]).toEqual(expect.objectContaining({ quantity: 2, unit_price: 21, discount: 4.44 }));
    expect(r[1].barcode).toBeUndefined();
  });
  test('desconto da venda sobre a linha liquida, sobra na maior', () => {
    const r = linhasDoKit(grupo, 1001); // R$ 10,01 de cupom na linha do kit
    const extra = r.map((x, i) => Math.round(x.discount * 100) - [1260, 444][i]);
    expect(extra[0] + extra[1]).toBe(1001);
    expect(dividir([100, 0, 300], 5)).toEqual([1, 0, 4]);
    // nunca passa da base (nenhum vDesc acima do liquido da linha)
    expect(dividir([1, 1], 3)).toEqual([1, 1]);
  });
  test('abrirKitsNaNota troca so a linha do kit, na ordem', async () => {
    const db = {
      query: jest.fn().mockResolvedValue({
        rows: grupo.componentes.map((c, i) => ({
          sale_item_id: 'si-1', kit_id: P(9), kit_qtd: 1, kit_preco: 169, kit_total: 169, kit_nome: grupo.kit_nome,
          ...c, ordem: i,
        })),
      }),
    };
    const itens = [
      { product_id: P(7), product_name: 'Batom', quantity: 1, unit_price: 30 },
      { product_id: P(9), product_name: 'Kit Dia das Mães', quantity: 1, unit_price: 169, barcode: '7899999999999', ncm: '33030010' },
    ];
    const r = await abrirKitsNaNota(db, { companyId: P(8), saleId: P(6), itens });
    expect(r.map((x) => x.product_id)).toEqual([P(7), P(1), P(2)]);
    expect(r.some((x) => x.barcode === '7899999999999')).toBe(false);
    expect(r.some((x) => x.ncm)).toBe(false);
    // venda sem kit: null (os itens seguem como vieram)
    const vazio = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    expect(await abrirKitsNaNota(vazio, { companyId: P(8), saleId: P(6), itens })).toBeNull();
    // sem sale_id: nem consulta
    expect(await abrirKitsNaNota(vazio, { companyId: P(8), saleId: null, itens })).toBeNull();
    expect(vazio.query).toHaveBeenCalledTimes(1);
  });

  test('MEI: cada componente sai com o proprio NCM/CEST/codigo, CFOP 5102, vDesc e infAdProd; sem o codigo do kit', () => {
    const { resolveItemTax } = require('../src/services/sefazSp/taxEngine');
    const { buildDetXml } = require('../src/services/sefazSp/xmlBuilder');
    const cadastro = { [P(1)]: { ncm: '33030010', cest: '2003700' }, [P(2)]: { ncm: '33049910' } };
    // Mesmo mapa do /emit (routes/nfce.js): a linha aberta nao traz NCM nem
    // CFOP; vem tudo do cadastro do componente e do motor (CRT 4 = MEI).
    const itens = linhasDoKit(grupo, 0).map((i) => {
      const tax = resolveItemTax({ taxProfile: null, crt: 4, icmsStPaid: false });
      return {
        code: i.product_id, name: i.product_name, ncm: cadastro[i.product_id].ncm, cest: cadastro[i.product_id].cest,
        cfop: i.cfop || tax.cfop, unit: i.unit || 'UN', quantity: i.quantity, price: i.unit_price,
        discount: i.discount || 0, barcode: i.barcode, infAdProd: i.infAdProd,
        csosn: tax.csosn, orig: tax.orig, pisCst: tax.pisCst, cofinsCst: tax.cofinsCst,
      };
    });
    const xml = buildDetXml(itens, { crt: 4, tpAmb: 1 });
    expect(xml.match(/<det /g)).toHaveLength(2);
    expect(xml.match(/<CFOP>5102<\/CFOP>/g)).toHaveLength(2);
    expect(xml).toContain('<NCM>33030010</NCM><CEST>2003700</CEST>');
    expect(xml).toContain('<NCM>33049910</NCM>');
    expect(xml).toContain('<cEAN>7890000000011</cEAN>');
    expect(xml).toContain('<vDesc>12.60</vDesc>');
    expect(xml).toContain('<vDesc>4.44</vDesc>');
    expect(xml.match(/<infAdProd>Kit Dia das Mães<\/infAdProd>/g)).toHaveLength(2);
    expect(xml).not.toContain(`<cProd>${P(9)}</cProd>`);
  });
});
