// ============================================================
// DANFSe v2.1 (NT SE/CGNFS-e 008 v1.03.01) para nota autorizada no 1.02 —
// F2-1 entrega B, 22/12/2026.
//
// Provado aqui, bloco a bloco (modelo puro e texto do PDF):
//   * só nota 1.02 vai para o v2.1; a do 1.01 sai no impresso de antes,
//     byte a byte igual ao que danfseLocal gera sozinho;
//   * cabeçalho "DANFSe v2.1" + "Documento Auxiliar da NFS-e" e, só em
//     tpAmb 2, "NFS-e SEM VALIDADE JURÍDICA";
//   * prestador com os três campos do Simples (regApIBSCBSSN ausente: traço);
//   * linha do cAtvSN só quando vem no XML;
//   * Simples Nacional: fica com traços para MEI e ME/EPP, sai para não optante;
//   * Total do IBS/CBS = vIBSTot + vCBS; líquido + IBS/CBS = vTotNF;
//   * PIS/Cofins de débito próprio só até a competência 12/2026;
//   * totais aproximados: "Alíquota no Simples Nacional: X%" (ME/EPP);
//   * frases sem tomador e indDest 0; marca CANCELADA;
//   * chave de 50 posições e QR com a URL da NT; uma página A4.
// ============================================================
'use strict';

const { gerarDanfsePdf, montarDanfse, desenharPdf } = require('../../src/services/nfseNacional/danfseLocal');
const {
  montarDanfseV21, gerarDanfseV21Pdf, textoDoModelo, ehLeiaute102, CONSULTA_QR, FRASE, SEM_VALIDADE,
} = require('../../src/services/nfseNacional/danfseV21');
const { lerDanfse, lerDanfseV21 } = require('../../src/services/nfseNacional/nfseParser');
const { textoDoPdf } = require('../helpers/textoDoPdf');
const fx = require('../fixtures/nfseDanfseV21');
const fx101 = require('../fixtures/nfseDanfseLocal');

const modelo = (opts, extra) => montarDanfseV21(lerDanfseV21(fx.nfseXml(opts)), extra);
const bloco = (m, id) => m.blocos.find((b) => b.id === id);
const campos = (b) => (b && b.linhas ? b.linhas.flat().filter((c) => !c.vazio) : []);
const valorDe = (m, id, rotulo) => {
  const c = campos(bloco(m, id)).find((x) => x.rotulo === rotulo);
  return c ? c.valor : undefined;
};
const idValor = (m, rotulo) => m.identificacao.flat().find((x) => x.rotulo === rotulo).valor;

describe('qual impresso', () => {
  test('nota do 1.02 vai para o v2.1; a do 1.01 não', () => {
    expect(ehLeiaute102(fx.nfseXml())).toBe(true);
    expect(ehLeiaute102(fx101.nfseXml())).toBe(false);
  });

  test('nota do 1.01 sai exatamente como antes (mesmo PDF que o impresso antigo gera sozinho)', async () => {
    const xml = fx101.nfseXml();
    // sem o crédito da Aura (rodapeAura.js), que entra por cima do impresso antigo
    const viaDespacho = await gerarDanfsePdf(xml, { compress: false, rodapeAura: false });
    const direto = await desenharPdf(montarDanfse(lerDanfse(xml)), { compress: false });
    // data de criação e /ID do trailer mudam a cada geração
    // (a data pode vir em linha própria, fora do "/CreationDate": tira toda "(D:...)")
    const semData = (b) => b.toString('latin1').replace(/\(D:\d{14}Z?[^)]*\)/g, '').replace(/\/ID \[[^\]]*\]/g, '');
    expect(semData(viaDespacho)).toBe(semData(direto));
    expect(textoDoPdf(viaDespacho)).not.toContain('DANFSe v2.1');
  });

  test('nota do 1.02 sai no v2.1', async () => {
    const texto = textoDoPdf(await gerarDanfsePdf(fx.nfseXml(), { compress: false }));
    expect(texto).toContain('DANFSe v2.1');
    expect(texto).toContain('Documento Auxiliar da NFS-e');
  });
});

describe('cabeçalho e identificação', () => {
  test('tpAmb 2: aviso de sem validade jurídica; tpAmb 1: sem aviso', () => {
    expect(modelo({ tpAmb: 2 }).cabecalho.semValidade).toBe(SEM_VALIDADE);
    expect(modelo({ tpAmb: 2 }).cabecalho.tipoAmbiente).toBe('Tipo de Ambiente: Homologação');
    expect(modelo({ tpAmb: 1 }).cabecalho.semValidade).toBeNull();
  });

  test('chave de 50 posições sem o "NFS" e QR com a URL da NT', () => {
    const m = modelo();
    expect(m.chave).toBe(fx.chave({ aamm: '2612' }));
    expect(m.chave).toHaveLength(50);
    expect(m.qr).toBe(`${CONSULTA_QR}${m.chave}`);
    expect(CONSULTA_QR).toBe('https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=');
    expect(idValor(m, 'CHAVE DE ACESSO DA NFS-e')).toBe(m.chave);
  });

  test('emitente, situação e finalidade por extenso', () => {
    const m = modelo();
    expect(idValor(m, 'EMITENTE DA NFS-e')).toBe('Prestador');
    expect(idValor(m, 'SITUAÇÃO DA NFS-e')).toBe('NFS-e Gerada');
    expect(idValor(m, 'FINALIDADE')).toBe('NFS-e regular');
    expect(idValor(m, 'COMPETÊNCIA DA NFS-e')).toBe('15/12/2026');
  });
});

describe('prestador', () => {
  test('ME/EPP: os três campos do Simples por extenso; regApIBSCBSSN ausente vira traço', () => {
    const m = modelo();
    expect(valorDe(m, 'prestador', 'Simples Nacional na Data de Competência')).toBe('Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)');
    expect(valorDe(m, 'prestador', 'Regime de Apuração Tributária pelo SN')).toBe('Regime de apuração dos tributos federais e municipal pelo Simples Nacional');
    expect(valorDe(m, 'prestador', 'Reg. Apur. Tributária pelo SN para IBS/CBS')).toBe('-');
    expect(valorDe(m, 'prestador', 'Nome / Nome Empresarial')).toBe('GRAFICA FICTICIA DE TESTE LTDA');
    expect(valorDe(m, 'prestador', 'CNPJ / CPF / NIF')).toBe('11.222.333/0001-81');
  });

  test('MEI: regime de apuração vira traço', () => {
    const m = modelo({ opSimpNac: '2' });
    expect(valorDe(m, 'prestador', 'Simples Nacional na Data de Competência')).toBe('Optante - Microempreendedor Individual (MEI)');
    expect(valorDe(m, 'prestador', 'Regime de Apuração Tributária pelo SN')).toBe('-');
    expect(idValor(m, 'SITUAÇÃO DA NFS-e')).toBe('NFS-e MEI');
  });
});

describe('tomador, destinatário e intermediário', () => {
  test('venda de balcão sem cliente: frases da NT', () => {
    const m = modelo({ tomador: false });
    expect(bloco(m, 'tomador').frase).toBe(FRASE.TOMADOR);
    expect(bloco(m, 'destinatario').frase).toBe(FRASE.DESTINATARIO_E_TOMADOR);
    expect(bloco(m, 'intermediario').frase).toBe(FRASE.INTERMEDIARIO);
  });

  test('com cliente: dados do XML, UF pelo código IBGE', () => {
    const m = modelo({ tomador: true });
    expect(bloco(m, 'tomador').frase).toBeUndefined();
    expect(valorDe(m, 'tomador', 'CNPJ / CPF / NIF')).toBe('529.982.247-25');
    expect(valorDe(m, 'tomador', 'Município / Sigla UF')).toBe('Jacareí / SP');
    expect(valorDe(m, 'tomador', 'Endereço')).toBe('Rua Imaginaria, 120, Centro');
    expect(valorDe(m, 'tomador', 'Telefone')).toBe('-');
    expect(bloco(m, 'destinatario').frase).toBe(FRASE.DESTINATARIO_E_TOMADOR);
  });
});

describe('serviço', () => {
  test('código nacional formatado; linha do cAtvSN só quando vem', () => {
    const sem = modelo();
    expect(valorDe(sem, 'servico', 'Código de Tributação Nacional / Municipal')).toBe('13.05.01 / -');
    expect(campos(bloco(sem, 'servico')).map((c) => c.rotulo)).not.toContain('Código da Atividade do Simples Nacional');

    const com = modelo({ cAtvSN: '07' });
    expect(valorDe(com, 'servico', 'Código da Atividade do Simples Nacional')).toMatch(/^07 - Prestação de serviços/);
  });
});

describe('IBS/CBS, Simples e totais', () => {
  test('bloco IBS/CBS com CST, cClassTrib, indicador de operação e valores do XML', () => {
    const m = modelo();
    expect(valorDe(m, 'ibscbs', 'CST / cClassTrib')).toBe('000 / 000001');
    expect(valorDe(m, 'ibscbs', 'Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF')).toBe('050101 / 3524402 / Jacareí / SP');
    expect(valorDe(m, 'ibscbs', 'Base de Cálculo Após Ajustes')).toBe('R$ 147,00');
    expect(valorDe(m, 'ibscbs', 'Ajustes da Base de Cálculo')).toBe('R$ 3,00'); // vISSQN
    expect(valorDe(m, 'ibscbs', 'Valor Total Apurado - CBS')).toBe('R$ 1,32');
  });

  test('Simples Nacional fica para ME/EPP e MEI (com traços) e sai para não optante', () => {
    const me = modelo();
    expect(bloco(me, 'simples')).toBeDefined();
    expect(valorDe(me, 'simples', 'Receita Bruta no Simples Nacional')).toBe('-');
    expect(valorDe(me, 'simples', 'Valor Apurado do IBS no Simples Nacional')).toBe('-');
    expect(bloco(modelo({ opSimpNac: '2' }), 'simples')).toBeDefined();
    expect(bloco(modelo({ opSimpNac: '1' }), 'simples')).toBeUndefined();
  });

  test('valor total: Total do IBS/CBS = vIBSTot + vCBS e líquido + IBS/CBS = vTotNF, em cinza', () => {
    const m = modelo({ competencia: '2027-01-15' });
    expect(valorDe(m, 'total', 'Total do IBS/CBS')).toBe('R$ 13,08');
    expect(valorDe(m, 'total', 'Valor Líquido da NFS-e')).toBe('R$ 150,00');
    const liq = campos(bloco(m, 'total')).find((c) => c.rotulo === 'Valor Líquido da NFS-e + IBS/CBS');
    // formato real: a Sefin calcula IBS/CBS, mas o total da nota vem igual ao líquido
    expect(liq.valor).toBe('R$ 150,00');
    expect(liq.sombreado).toBe(true);
  });

  test('líquido + IBS/CBS é lido do vTotNF do XML, nunca somado pelo código', () => {
    const xml = fx.nfseXml({ competencia: '2027-01-15' }).replace('<vTotNF>150.00</vTotNF>', '<vTotNF>149.99</vTotNF>');
    const m = montarDanfseV21(lerDanfseV21(xml));
    expect(valorDe(m, 'total', 'Valor Líquido da NFS-e + IBS/CBS')).toBe('R$ 149,99');
    expect(valorDe(m, 'total', 'Valor Líquido da NFS-e')).toBe('R$ 150,00');
    expect(valorDe(m, 'total', 'Total do IBS/CBS')).toBe('R$ 13,08');
    // sem o vTotNF no XML, fica o traço (não inventa 150,00 + 13,08)
    const semTot = montarDanfseV21(lerDanfseV21(xml.replace('<vTotNF>149.99</vTotNF>', '')));
    expect(valorDe(semTot, 'total', 'Valor Líquido da NFS-e + IBS/CBS')).toBe('-');
  });

  test('PIS/Cofins de débito próprio: aparece em 12/2026, some em 01/2027', () => {
    const dez = modelo({ competencia: '2026-12-15' });
    const jan = modelo({ competencia: '2027-01-15' });
    expect(bloco(dez, 'federal').pisCofins).toBe(true);
    expect(valorDe(dez, 'federal', 'PIS - Débito Apuração Própria')).toBe('-');
    expect(bloco(jan, 'federal').pisCofins).toBe(false);
    expect(valorDe(jan, 'federal', 'PIS - Débito Apuração Própria')).toBeUndefined();
    expect(valorDe(jan, 'federal', 'IRRF')).toBe('-');
  });

  test('não optante em 12/2026: PIS e Cofins do XML', () => {
    const m = modelo({ opSimpNac: '1' });
    expect(valorDe(m, 'federal', 'PIS - Débito Apuração Própria')).toBe('R$ 0,98');
    expect(valorDe(m, 'federal', 'COFINS - Débito Apuração Própria')).toBe('R$ 4,50');
    expect(m.informacoes.totais).toMatch(/^Totais Aproximados dos Tributos cfe\. Lei nº 12\.741\/2012: Federais: -; Estaduais: -; Municipais: -$/);
  });

  test('ME/EPP: totais aproximados como alíquota do Simples', () => {
    expect(modelo().informacoes.totais).toBe('Alíquota no Simples Nacional: 6,00%');
  });
});

describe('PDF', () => {
  test('cancelada: marca d\'água CANCELADA; normal: sem marca', async () => {
    const xml = fx.nfseXml({ competencia: '2027-01-15', tomador: true });
    const junto = async (o) => textoDoPdf(await gerarDanfseV21Pdf(xml, { ...o, compress: false })).replace(/\s+/g, '');
    expect(await junto({ cancelada: true })).toContain('CANCELADA');
    expect(await junto({})).not.toContain('CANCELADA');
  });

  test('uma página A4, texto do modelo presente no PDF, nada de ação ou script', async () => {
    const xml = fx.nfseXml();
    const pdf = await gerarDanfseV21Pdf(xml, { compress: false });
    const bruto = pdf.toString('latin1');
    expect((bruto.match(/\/Type \/Page\b/g) || []).length).toBe(1);
    expect(bruto).toMatch(/\/MediaBox \[0 0 595\.28 841\.89\]/);
    expect(bruto).not.toMatch(/\/JavaScript|\/JS\b|\/OpenAction|\/Launch/);
    const texto = textoDoPdf(pdf).replace(/\s+/g, ' ');
    for (const t of ['NFS-e SEM VALIDADE JURÍDICA', 'PRESTADOR / FORNECEDOR', FRASE.TOMADOR, 'TRIBUTAÇÃO IBS / CBS',
      'SIMPLES NACIONAL', 'Total do IBS/CBS', 'Valor Líquido da NFS-e + IBS/CBS', 'R$ 150,00',
      'Alíquota no Simples Nacional: 6,00%', 'PIS - Débito Apuração Própria']) {
      expect(texto).toContain(t);
    }
  });

  test('textoDoModelo lista os blocos na ordem do Anexo I', () => {
    const t = textoDoModelo(modelo({ tomador: true }));
    const ordem = ['PRESTADOR / FORNECEDOR', 'TOMADOR / ADQUIRENTE', 'DESTINATÁRIO DA OPERAÇÃO', 'INTERMEDIÁRIO DA OPERAÇÃO',
      'SERVIÇO PRESTADO', 'TRIBUTAÇÃO MUNICIPAL (ISSQN)', 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)', 'TRIBUTAÇÃO IBS / CBS',
      'SIMPLES NACIONAL', 'VALOR TOTAL DA NFS-E', 'INFORMAÇÕES COMPLEMENTARES'];
    const pos = ordem.map((o) => t.indexOf(`\n${o}\n`));
    expect(pos.every((p) => p > 0)).toBe(true);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
  });
});

describe('CEP do emitente', () => {
  test('a Sefin devolve o CEP sem o zero da frente: o impresso repõe o zero', () => {
    const xml = fx.nfseXml({}).replace('<CEP>12300000</CEP></enderNac>', '<CEP>1310100</CEP></enderNac>');
    const texto = textoDoModelo(montarDanfseV21(lerDanfseV21(xml)));
    expect(texto).toContain('01.310-100');
    expect(texto).not.toContain('1310100');
  });
});
