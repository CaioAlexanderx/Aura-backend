// ============================================================
// AURA. — OS do veiculo (Mecanica fase 1, migration 522) — regras puras
//
//   1. etapas: caminhos, status que acompanha, rotulos
//   2. linhas: tipos, peca do cliente forcada a 0, feito fora com terceiro,
//      servicos (jobs) so no veiculo
//   3. total sem a peca do cliente
//   4. o que vai ao Caixa: servico e feito fora na NFS-e, peca do estoque
//      na NFC-e, peca digitada com aviso, peca do cliente fora
//   5. km
// Dados ficticios.
// ============================================================
'use strict';

const ov = require('../src/services/osVeiculo');
const nfseAutomatica = require('../src/services/nfseAutomatica');
const { separarServicos } = require('../src/services/nfceSemServico');

const PROD = '11111111-1111-4111-8111-111111111111';

describe('1. etapas', () => {
  test('sete etapas, cada uma com status e rotulo', () => {
    expect(ov.ETAPAS).toHaveLength(7);
    for (const e of ov.ETAPAS) {
      expect(['aberta', 'em_execucao', 'pronta']).toContain(ov.STATUS_DA_ETAPA[e]);
      expect(typeof ov.ETAPA_LABEL[e]).toBe('string');
      expect(Array.isArray(ov.ETAPA_TRANSICOES[e])).toBe(true);
      for (const p of ov.ETAPA_TRANSICOES[e]) expect(ov.ETAPAS).toContain(p);
    }
  });

  test('pronto so depois de finalizado; retrabalho volta para execucao', () => {
    const chegamEmPronto = ov.ETAPAS.filter((e) => ov.ETAPA_TRANSICOES[e].includes('pronto_retirada'));
    expect(chegamEmPronto).toEqual(['finalizado']);
    expect(ov.ETAPA_TRANSICOES.pronto_retirada).toEqual(['em_execucao']);
    expect(ov.STATUS_DA_ETAPA.pronto_retirada).toBe('pronta');
    expect(ov.STATUS_DA_ETAPA.aguardando_pecas).toBe('em_execucao');
  });
});

describe('2. linhas', () => {
  test('veiculo: jobs com itens + itens soltos, na ordem', () => {
    const r = ov.lerLinhas({
      jobs: [{ titulo: ' Freios ', mechanic_id: null, itens: [
        { kind: 'servico', description: 'Mao de obra', quantity: 1, unit_price: 180 },
        { kind: 'peca', description: 'Pastilha', product_id: PROD, quantity: 1, unit_price: 210 },
      ] }],
      items: [{ kind: 'feito_fora', description: 'Retifica', quantity: 1, unit_price: 300, unit_cost: 220, terceiro: 'Retifica Parceira' }],
    }, { veiculo: true });
    expect(r.jobs).toEqual([{ titulo: 'Freios', mechanic_id: null, sort_order: 0 }]);
    expect(r.linhas.map((l) => [l.kind, l.job, l.sort_order])).toEqual([
      ['servico', 0, 0], ['peca', 0, 1], ['feito_fora', null, 2],
    ]);
    expect(r.linhas[2]).toEqual(expect.objectContaining({ terceiro: 'Retifica Parceira', unit_cost: 220 }));
  });

  test('peca do cliente: preco forcado a 0; com produto e 400', () => {
    const r = ov.lerLinhas({ items: [{ kind: 'peca_do_cliente', description: 'Oleo do cliente', quantity: 4, unit_price: 99 }] }, { veiculo: true });
    expect(r.linhas[0].unit_price).toBe(0);
    expect(() => ov.lerLinhas({ items: [{ kind: 'peca_do_cliente', description: 'X', quantity: 1, product_id: PROD }] }, { veiculo: true }))
      .toThrow(expect.objectContaining({ status: 400, code: 'PECA_DO_CLIENTE_COM_PRODUTO' }));
  });

  test('feito fora sem terceiro e 400 com o texto', () => {
    expect(() => ov.lerLinhas({ items: [{ kind: 'feito_fora', description: 'Retifica', quantity: 1, unit_price: 10 }] }, { veiculo: true }))
      .toThrow(expect.objectContaining({ code: 'TERCEIRO_OBRIGATORIO', message: ov.MSG.TERCEIRO_OBRIGATORIO }));
  });

  test('reparo e otica: tipos da oficina e jobs sao 400', () => {
    expect(() => ov.lerLinhas({ items: [{ kind: 'peca_do_cliente', description: 'X', quantity: 1 }] }, { veiculo: false }))
      .toThrow(expect.objectContaining({ code: 'TIPO_DE_LINHA_SO_VEICULO' }));
    expect(() => ov.lerLinhas({ jobs: [{ titulo: 'A', itens: [] }] }, { veiculo: false }))
      .toThrow(expect.objectContaining({ code: 'JOBS_SO_VEICULO' }));
    expect(ov.lerLinhas({ items: [{ kind: 'servico', description: 'Troca de tela', quantity: 1, unit_price: 50 }] }, { veiculo: false }).linhas)
      .toHaveLength(1);
  });

  test('servico sem titulo e 400', () => {
    expect(() => ov.lerLinhas({ jobs: [{ titulo: '  ', itens: [] }] }, { veiculo: true }))
      .toThrow(expect.objectContaining({ code: 'TITULO_OBRIGATORIO' }));
  });
});

describe('2b. limites', () => {
  test('ate 50 servicos e 300 linhas; acima e 400 com o texto', () => {
    const linha = { kind: 'servico', description: 'X', quantity: 1, unit_price: 1 };
    const jobs = (n) => Array.from({ length: n }, (_, i) => ({ titulo: `S${i}`, itens: [] }));
    expect(ov.lerLinhas({ jobs: jobs(50) }, { veiculo: true }).jobs).toHaveLength(50);
    expect(() => ov.lerLinhas({ jobs: jobs(51) }, { veiculo: true }))
      .toThrow(expect.objectContaining({ status: 400, code: 'MUITOS_SERVICOS', message: ov.MSG.MUITOS_SERVICOS }));
    expect(ov.lerLinhas({ items: Array(300).fill(linha) }, { veiculo: true }).linhas).toHaveLength(300);
    expect(() => ov.lerLinhas({ items: Array(301).fill(linha) }, { veiculo: true }))
      .toThrow(expect.objectContaining({ status: 400, code: 'MUITAS_LINHAS', message: ov.MSG.MUITAS_LINHAS }));
    expect(() => ov.lerLinhas({ jobs: [{ titulo: 'A', itens: Array(200).fill(linha) }], items: Array(101).fill(linha) }, { veiculo: true }))
      .toThrow(expect.objectContaining({ code: 'MUITAS_LINHAS' }));
  });
});

describe('3. total', () => {
  test('a peca do cliente nao soma', () => {
    expect(ov.somaItens([
      { kind: 'servico', quantity: 1, unit_price: 180 },
      { kind: 'peca', quantity: 2, unit_price: 50 },
      { kind: 'peca_do_cliente', quantity: 4, unit_price: 999 },
      { kind: 'feito_fora', quantity: 1, unit_price: 300 },
    ])).toBe(580);
  });
});

describe('4. o que vai ao Caixa', () => {
  const itens = [
    { id: 'a', kind: 'servico', description: 'Mao de obra', quantity: '1', unit_price: '180' },
    { id: 'b', kind: 'peca', description: 'Pastilha', product_id: PROD, quantity: '1', unit_price: '210' },
    { id: 'c', kind: 'feito_fora', description: 'Retifica', quantity: '1', unit_price: '300', terceiro: 'Parceira' },
    { id: 'd', kind: 'peca_do_cliente', description: 'Oleo do cliente', quantity: '4', unit_price: '0' },
  ];

  test('servico e feito fora com nota nfse; peca do estoque pelo produto; peca do cliente fora', () => {
    const c = ov.linhasDoCaixa(itens);
    expect(c.itens.map((i) => [i.item_id, i.nota])).toEqual([['a', 'nfse'], ['b', 'nfce'], ['c', 'nfse']]);
    expect(c.itens[0]).toEqual(expect.objectContaining({ unit: 'srv', nota_fiscal: 'nfse', product_id: null }));
    expect(c.itens[1]).toEqual(expect.objectContaining({ product_id: PROD }));
    expect(c.avisos).toEqual([]);
    expect(c.nfce_vai_recusar).toBe(false);
  });

  test('a NFC-e (separarServicos de routes/nfce.js) fica so com a peca do estoque', () => {
    const c = ov.linhasDoCaixa(itens);
    const { produtos, servicos } = separarServicos(c.itens, new Map([[PROD, { id: PROD, unit: 'UN', ncm: '87083090' }]]));
    expect(produtos.map((i) => i.item_id)).toEqual(['b']);
    expect(servicos.map((i) => i.item_id)).toEqual(['a', 'c']);
  });

  test('peca cadastrada sem NCM (ou 00000000): aviso PECA_SEM_NCM; NCM desconhecido nao avisa', () => {
    const ncm = new Map([[PROD, null]]);
    let c = ov.linhasDoCaixa(itens, ncm);
    expect(c.nfce_vai_recusar).toBe(true);
    expect(c.avisos).toEqual([{ code: 'PECA_SEM_NCM', texto: ov.MSG.PECA_SEM_NCM, linhas: 1 }]);
    c = ov.linhasDoCaixa(itens, new Map([[PROD, '00000000']]));
    expect(c.avisos.map((a) => a.code)).toEqual(['PECA_SEM_NCM']);
    c = ov.linhasDoCaixa(itens, new Map([[PROD, '87083090']]));
    expect(c.nfce_vai_recusar).toBe(false);
    expect(ov.linhasDoCaixa(itens).nfce_vai_recusar).toBe(false);
  });

  test('peca digitada: vai na NFC-e e sai o aviso antes de cobrar', () => {
    const c = ov.linhasDoCaixa([...itens, { id: 'e', kind: 'peca', description: 'Parafuso', quantity: '2', unit_price: '5' }]);
    expect(c.itens.find((i) => i.item_id === 'e')).toEqual(expect.objectContaining({ product_id: null, sem_cadastro: true, nota: 'nfce' }));
    expect(c.nfce_vai_recusar).toBe(true);
    expect(c.avisos).toEqual([{ code: 'PECA_DIGITADA_SEM_NCM', texto: ov.MSG.PECA_DIGITADA_SEM_NCM, linhas: 1 }]);
  });

  test('NFS-e pela OS: feito fora e mao de obra sao servico; a peca nao', () => {
    const r = itens.filter((i) => i.kind !== 'peca_do_cliente').map((i) => nfseAutomatica.itemDaOs({ ...i, total_price: i.unit_price, unit: i.kind === 'peca' ? 'UN' : null }));
    expect(r.map((x) => [x.id, x.servico])).toEqual([['a', true], ['b', false], ['c', true]]);
  });
});

describe('5. km', () => {
  test('vazio = null; inteiro >= 0; outro e 400', () => {
    expect(ov.lerKm('')).toBe(null);
    expect(ov.lerKm(62480)).toBe(62480);
    expect(ov.lerKm('62480')).toBe(62480);
    expect(() => ov.lerKm('62.480,5')).toThrow(expect.objectContaining({ code: 'KM_INVALIDO' }));
    expect(() => ov.lerKm(-1)).toThrow(expect.objectContaining({ status: 400 }));
  });

  test('descricao do modelo para a OS', () => {
    expect(ov.descricaoDoModelo({ modelo: 'Gol', versao: 'Trendline', ano_modelo: 2020 })).toBe('Gol Trendline 2020');
    expect(ov.descricaoDoModelo({})).toBe(null);
  });
});
