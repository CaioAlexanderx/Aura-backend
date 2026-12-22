// ============================================================
// NFS-e Nacional — leiaute 1.02 (esquemas da produção restrita de
// 08/12/2026, Anexo I de 10/12/2026) e o grupo IBSCBS.
//   • a DPS 1.02 valida no XSD OFICIAL (schemas/NFSe_v1.02_PRODREST_20261208)
//     pelo validador enxuto tests/helpers/xsdLite;
//   • o 1.02 só liga pela chave NFSE_NACIONAL_LEIAUTE_102, ambiente a
//     ambiente; sem ela, tudo como antes;
//   • regras do grupo que dependem de nós (E0959, E0239, E0932, E0859);
//   • chave de acesso com letras (TSChaveNFSe 1.02) na leitura e no
//     cancelamento; endereço do Sefin por chave, só no host oficial.
// ============================================================
'use strict';

const path = require('path');
const fs = require('fs');

const {
  buildDps, validarEntrada, leiauteDoAmbiente, ambientesCom102,
} = require('../../src/services/nfseNacional/dpsBuilder');
const ibscbs = require('../../src/services/nfseNacional/ibscbs');
const { buildCancelamento } = require('../../src/services/nfseNacional/eventoBuilder');
const { lerNfse } = require('../../src/services/nfseNacional/nfseParser');
const endpoints = require('../../src/services/nfseNacional/endpoints');
const { montarEntrada } = require('../../src/services/nfseNacional/index');
const { signElementById, verifyNfeSignature } = require('../../src/services/sefazSp/signer');
const { createValidator } = require('../helpers/xsdLite');
const { gerarA1 } = require('../helpers/certA1Teste');

const DIR = path.join(__dirname, '../../schemas/NFSe_v1.02_PRODREST_20261208');
const DIR_101 = path.join(__dirname, '../../schemas/NFSe_v1.01_PRODREST_20261124');
const NS = 'http://www.sped.fazenda.gov.br/nfse';
const dpsXsd = createValidator(DIR, ['tiposSimples_v1.02.xsd', 'tiposComplexos_v1.02.xsd', 'DPS_v1.02.xsd']);
const eventoXsd = createValidator(DIR, ['tiposSimples_v1.02.xsd', 'tiposEventos_v1.02.xsd', 'pedRegEvento_v1.02.xsd']);
const dpsXsd101 = createValidator(DIR_101, ['tiposSimples_v1.01.xsd', 'tiposComplexos_v1.01.xsd', 'DPS_v1.01.xsd']);

const JACAREI = '3524402';
const CNPJ = '11222333000181';
const CPF = '52998224725';
const ENV_102 = { NFSE_NACIONAL_LEIAUTE_102: 'producao_restrita' };
const ENDERECO = { cMun: JACAREI, cep: '12327000', logradouro: 'Rua das Flores', numero: '10', bairro: 'Centro' };

let envAntes;
beforeEach(() => { envAntes = process.env.NFSE_NACIONAL_LEIAUTE_102; process.env.NFSE_NACIONAL_LEIAUTE_102 = 'producao_restrita'; });
afterEach(() => {
  if (envAntes === undefined) delete process.env.NFSE_NACIONAL_LEIAUTE_102;
  else process.env.NFSE_NACIONAL_LEIAUTE_102 = envAntes;
});

function grupo(over = {}) {
  return { indFinal: 1, cIndOp: '050101', CST: '000', cClassTrib: '000001', ...over };
}

function entrada(over = {}) {
  return {
    tpAmb: 2,
    dhEmi: new Date('2027-01-05T13:00:00Z'),
    dCompet: '2027-01-05',
    cLocEmi: JACAREI,
    serie: '900',
    nDPS: '7',
    prestador: { cnpj: CNPJ, im: null, opSimpNac: 3, regApTribSN: 1, regEspTrib: 0 },
    tomador: null,
    servico: { cTribNac: '140601', descricao: 'Instalação de ar-condicionado', cLocPrestacao: JACAREI },
    valores: { vServ: 350, tpRetISSQN: 1, pTotTribSN: 6 },
    ibscbs: grupo(),
    ...over,
  };
}

describe('leiaute 1.02 por chave', () => {
  test('sem a chave, cada ambiente fica no leiaute de antes (nada muda no deploy)', () => {
    expect(leiauteDoAmbiente(2, {}).id).toBe('v1.01-PRODREST-20261124');
    expect(leiauteDoAmbiente(1, {}).id).toBe('v1.01-20260209');
  });

  test('a chave liga ambiente a ambiente; tirar da lista é a volta', () => {
    expect(leiauteDoAmbiente(2, ENV_102)).toMatchObject({ id: 'v1.02-PRODREST-20261208', versao: '1.02' });
    expect(leiauteDoAmbiente(1, ENV_102).id).toBe('v1.01-20260209');
    const ambos = { NFSE_NACIONAL_LEIAUTE_102: ' Producao_Restrita, producao ' };
    expect([...ambientesCom102(ambos)].sort()).toEqual(['producao', 'producao_restrita']);
    // produção: além do ambiente, a empresa na lista e o endereço do 1.02 (entrega B, leiaute102.test.js)
    expect(leiauteDoAmbiente(1, ambos).versao).toBe('1.01');
  });

  test('os esquemas 1.02 não usam construções fora do alcance do xsdLite', () => {
    for (const f of ['tiposSimples_v1.02.xsd', 'tiposComplexos_v1.02.xsd', 'DPS_v1.02.xsd', 'tiposEventos_v1.02.xsd', 'pedRegEvento_v1.02.xsd']) {
      const txt = fs.readFileSync(path.join(DIR, f), 'utf8');
      expect(txt).not.toMatch(/xs:(union|list|all|group|any)\b|simpleContent|complexContent/);
    }
  });
});

describe('DPS 1.02 — XSD oficial', () => {
  test('ME/EPP em 2027 com o grupo: versao 1.02, IBSCBS por último em infDPS, XSD ok', () => {
    const { xml, leiaute, versao } = buildDps(entrada());
    expect(leiaute).toBe('v1.02-PRODREST-20261208');
    expect(versao).toBe('1.02');
    expect(xml).toContain(`<DPS xmlns="${NS}" versao="1.02">`);
    expect(xml).toContain('</valores><IBSCBS><indFinal>1</indFinal><cIndOp>050101</cIndOp>'
      + '<valores><trib><CST>000</CST><cClassTrib>000001</cClassTrib></trib></valores></IBSCBS></infDPS>');
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('nada do que ainda não está no 1.02 publicado: sem regApIBSCBSSN, cAtvSN, opSimpNac 4', () => {
    const { xml } = buildDps(entrada());
    expect(xml).not.toMatch(/regApIBSCBSSN|cAtvSN|<opSimpNac>4/);
  });

  test('MEI com o grupo: XSD ok', () => {
    const { xml } = buildDps(entrada({
      prestador: { cnpj: CNPJ, im: null, opSimpNac: 2, regApTribSN: null, regEspTrib: 0 },
      valores: { vServ: 80, tpRetISSQN: 1 },
    }));
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('não optante com o grupo e os tributos aproximados: XSD ok', () => {
    const { xml } = buildDps(entrada({
      prestador: { cnpj: CNPJ, im: null, opSimpNac: 1, regApTribSN: null, regEspTrib: 0 },
      valores: { vServ: 350, tpRetISSQN: 1, totTrib: { fed: 10, est: 0, mun: 7 } },
    }));
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('sem o grupo (Simples antes de 2027) a DPS 1.02 também vale', () => {
    const { xml } = buildDps(entrada({ ibscbs: undefined, dhEmi: new Date('2026-12-21T13:00:00Z'), dCompet: '2026-12-21' }));
    expect(xml).toContain('versao="1.02"');
    expect(xml).not.toContain('<IBSCBS>');
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('tomador PF com endereço e cIndOp no domicílio de quem compra (13.05): XSD ok', () => {
    const { xml } = buildDps(entrada({
      tomador: { doc: CPF, nome: 'Cliente de Teste', endereco: ENDERECO },
      servico: { cTribNac: '130501', descricao: 'Composição gráfica', cLocPrestacao: JACAREI },
      ibscbs: grupo({ cIndOp: '100301' }),
    }));
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('o XSD 1.02 pega erro de verdade no grupo (prova que não passa por vácuo)', () => {
    const { xml } = buildDps(entrada());
    expect(dpsXsd.validate(xml.replace('<CST>000</CST>', ''))).not.toEqual([]);
    expect(dpsXsd.validate(xml.replace('<cIndOp>050101</cIndOp>', '<cIndOp>5101</cIndOp>'))).not.toEqual([]);
    expect(dpsXsd.validate(xml.replace('<indFinal>1</indFinal>', '<indFinal>2</indFinal>'))).not.toEqual([]);
    expect(dpsXsd.validate(xml.replace('<CST>000</CST><cClassTrib>000001</cClassTrib>', '<cClassTrib>000001</cClassTrib><CST>000</CST>'))).not.toEqual([]);
  });

  test('a DPS 1.02 não passa no esquema 1.01 (o leiaute muda de fato)', () => {
    const { xml } = buildDps(entrada());
    expect(dpsXsd101.validate(xml, { rootNamespace: NS })).not.toEqual([]);
  });

  test('fora do 1.02 o grupo não sai, mesmo que a entrada traga', () => {
    delete process.env.NFSE_NACIONAL_LEIAUTE_102;
    const { xml, versao } = buildDps(entrada());
    expect(versao).toBe('1.01');
    expect(xml).not.toContain('<IBSCBS>');
    expect(dpsXsd101.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('DPS 1.02 assinada: assinatura verifica e o XSD continua válido', () => {
    const cert = gerarA1();
    const { xml } = buildDps(entrada());
    const signed = signElementById(xml, { elementName: 'infDPS', keyPem: cert.keyPem, certDerBase64: cert.certDerBase64 });
    expect(verifyNfeSignature(signed)).toEqual({ valid: true, errors: [] });
    expect(dpsXsd.validate(signed)).toEqual([]);
  });
});

describe('grupo IBSCBS — regras que dependem de nós', () => {
  // detalhe técnico (equipe, bancada): o texto da loja não leva código (leiaute102.test.js)
  const pend = (over) => validarEntrada(entrada(over), { tecnico: true }).join(' ');

  test('E0239: cIndOp no domicílio de quem compra exige CPF/CNPJ e endereço', () => {
    const g = grupo({ cIndOp: '100301' });
    expect(pend({ ibscbs: g })).toMatch(/E0239/);
    expect(pend({ ibscbs: g, tomador: { doc: CPF, nome: 'Cliente' } })).toMatch(/E0239/);
    expect(pend({ ibscbs: g, tomador: { doc: CPF, nome: 'Cliente', endereco: ENDERECO } })).toBe('');
    expect(pend({ ibscbs: grupo({ cIndOp: '050101' }) })).toBe(''); // na loja: sem tomador ok
  });

  test('E0959: classificação começa pelo CST; formatos', () => {
    expect(pend({ ibscbs: grupo({ cClassTrib: '200043' }) })).toMatch(/E0959/);
    expect(pend({ ibscbs: grupo({ CST: '00' }) })).toMatch(/CST/);
    expect(pend({ ibscbs: grupo({ indFinal: 3 }) })).toMatch(/consumo final/);
  });

  test('E0932: operação com imóvel fica fora; cIndOp faltando é pendência', () => {
    expect(pend({ ibscbs: grupo({ cIndOp: '020201' }) })).toMatch(/E0932/);
    expect(pend({ ibscbs: grupo({ cIndOp: null }) })).toMatch(/cIndOp/);
  });

  test('E0859: sem tributação (400, 410) não vai cIndOp', () => {
    expect(pend({ ibscbs: grupo({ CST: '410', cClassTrib: '410999' }) })).toMatch(/E0859/);
    expect(pend({ ibscbs: grupo({ CST: '410', cClassTrib: '410999', cIndOp: null }) })).toBe('');
    expect(pend({ ibscbs: grupo({ CST: '400', cClassTrib: '400001', cIndOp: null }) })).toBe('');
  });

  test('E0860: alíquota reduzida (CST 200) é tributada e exige cIndOp (Célia, 21/12)', () => {
    expect(pend({ ibscbs: grupo({ CST: '200', cClassTrib: '200039' }) })).toBe('');
    expect(pend({ ibscbs: grupo({ CST: '200', cClassTrib: '200039', cIndOp: null }) })).toMatch(/cIndOp/);
    const { xml } = buildDps(entrada({ ibscbs: grupo({ CST: '200', cClassTrib: '200039' }) }));
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('CST fora dos conferidos (diferimento, monofásico...) fica de fora, com aviso', () => {
    expect(pend({ ibscbs: grupo({ CST: '510', cClassTrib: '510001' }) })).toMatch(/CST 510 ainda não/);
    expect(pend({ ibscbs: grupo({ CST: '620', cClassTrib: '620001', cIndOp: null }) })).toMatch(/CST 620 ainda não/);
  });

  test('cIndOp com local no endereço do destinatário (grupo dest, que não montamos) é recusado', () => {
    for (const c of ['100302', '100502', '010103']) {
      expect(pend({ ibscbs: grupo({ cIndOp: c }), tomador: { doc: CPF, nome: 'Cliente', endereco: ENDERECO } })).toMatch(/destinatário/);
    }
  });
});

describe('grupoDaNota — quando vai e com que valores', () => {
  const base = { versao: '1.02', opSimpNac: 3, dCompet: '2027-01-02', cTribNac: '140601', tomador: null };

  test('Simples só a partir da competência 01/2027; não optante sempre; nunca fora do 1.02', () => {
    expect(ibscbs.grupoDaNota({ ...base, dCompet: '2026-12-31' })).toBeNull();
    expect(ibscbs.grupoDaNota({ ...base, dCompet: '2026-12-31', forcar: true })).not.toBeNull();
    expect(ibscbs.grupoDaNota({ ...base, opSimpNac: 2, env: {} })).toBeNull(); // MEI: chave própria
    expect(ibscbs.grupoDaNota({ ...base, opSimpNac: 2, env: { NFSE_NACIONAL_IBSCBS_MEI: 'true' } })).not.toBeNull();
    expect(ibscbs.grupoDaNota({ ...base, opSimpNac: 1, dCompet: '2026-12-01' })).not.toBeNull();
    expect(ibscbs.grupoDaNota({ ...base, versao: '1.01', opSimpNac: 1 })).toBeNull();
  });

  test('padrão: CST 000, cClassTrib 000001; cIndOp no balcão (Célia, 21/12)', () => {
    expect(ibscbs.grupoDaNota(base)).toEqual({ indFinal: 1, cIndOp: '050101', CST: '000', cClassTrib: '000001' });
    expect(ibscbs.grupoDaNota({ ...base, cTribNac: '130501' }).cIndOp).toBe('050101'); // impressão no balcão: art. 11, V
    expect(ibscbs.grupoDaNota({ ...base, cTribNac: '130301' }).cIndOp).toBe('030101'); // foto na hora: art. 11, III
    expect(ibscbs.grupoDaNota({ ...base, cTribNac: '010101' }).cIndOp).toBe('100301'); // fora do balcão: Anexo VIII
    expect(ibscbs.grupoDaNota({ ...base, cTribNac: '990101' }).cIndOp).toBe(''); // fora do anexo: vira pendência
  });

  test('entregue fora: 13.05 volta ao Anexo VIII (100301) e aí exige cliente completo (E0239)', () => {
    const g = ibscbs.grupoDaNota({ ...base, cTribNac: '130501', explicito: { entregueFora: true } });
    expect(g.cIndOp).toBe('100301');
    expect(ibscbs.validarGrupo(g, null, { tecnico: true }).join(' ')).toMatch(/E0239/);
    expect(ibscbs.validarGrupo(g, { doc: CPF, endereco: ENDERECO })).toEqual([]);
  });

  test('indFinal: 0 para CNPJ, 1 para CPF ou sem identificação; valor do item vence', () => {
    expect(ibscbs.grupoDaNota({ ...base, tomador: { doc: CNPJ } }).indFinal).toBe(0);
    expect(ibscbs.grupoDaNota({ ...base, tomador: { doc: CPF } }).indFinal).toBe(1);
    expect(ibscbs.grupoDaNota({ ...base, explicito: { cIndOp: '050102', cClassTrib: '000001' } }).cIndOp).toBe('050102');
  });

  test('itens das lojas que emitem hoje (13.05, 13.03, 24.01) estão no Anexo VIII', () => {
    expect(ibscbs.cIndOpPadrao('130501')).toBe('050101');
    expect(ibscbs.cIndOpPadrao('130501', { entregueFora: true })).toBe('100301');
    expect(ibscbs.cIndOpDoItem('130501')).toBe('100301');
    expect(ibscbs.cIndOpDoItem('130301')).toBe('100301');
    expect(ibscbs.cIndOpDoItem('240101')).toBe('050101');
  });
});

describe('testes da Célia (21/12) — a DPS passa no XSD e nas nossas regras', () => {
  const caso = (cTribNac, tomador) => {
    const e = montarEntrada({
      nota: { descricao: 'Impressão', valor: 12, competencia: '2027-01-05', ctribnac: cTribNac,
        ...(tomador ? { tomador, ibscbs: { entregue_fora: true } } : {}) },
      config: { municipio_ibge: JACAREI, op_simp_nac: 3, reg_ap_trib_sn: 1, p_tot_trib_sn: 6 },
      company: { cnpj: CNPJ }, tpAmb: 2, dhEmi: new Date('2027-01-05T13:00:00Z'),
    });
    expect(validarEntrada(e, { semNumero: true })).toEqual([]);
    const { xml } = buildDps({ ...e, serie: '900', nDPS: '1' });
    expect(dpsXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
    return xml;
  };
  test('13.05 com 050101, sem cliente', () => { expect(caso('130501')).toContain('<cIndOp>050101</cIndOp>'); });
  test('13.03 com 030101, sem cliente', () => { expect(caso('130301')).toContain('<cIndOp>030101</cIndOp>'); });
  test('13.05 com 100301, entregue fora e cliente completo', () => {
    const xml = caso('130501', { doc: CPF, nome: 'Cliente de Teste', endereco: ENDERECO });
    expect(xml).toContain('<cIndOp>100301</cIndOp>');
    expect(xml).toContain('<endNac>');
  });
});

describe('montarEntrada (index) com o 1.02', () => {
  const config = {
    municipio_ibge: JACAREI, op_simp_nac: 3, reg_ap_trib_sn: 1, ctribnac_padrao: '140601', p_tot_trib_sn: 6,
  };
  const company = { cnpj: CNPJ };
  const nota = { descricao: 'Instalação', valor: 350, competencia: '2027-01-05' };

  test('item com IBS/CBS cadastrado (migration 437) vence o Anexo VIII', () => {
    const item = { nfse_ctribnac: '140601', ibscbs_cst: '000', ibscbs_cclasstrib: '000001', ibscbs_cindop: '050102' };
    const e = montarEntrada({ nota: { ...nota, product_id: 'x' }, config, company, tpAmb: 2, dhEmi: new Date('2027-01-05T13:00:00Z'), item });
    expect(e.ibscbs).toEqual({ indFinal: 1, cIndOp: '050102', CST: '000', cClassTrib: '000001' });
    expect(validarEntrada(e, { semNumero: true })).toEqual([]);
  });

  test('sem a chave do 1.02 a entrada sai igual à de antes (sem ibscbs)', () => {
    delete process.env.NFSE_NACIONAL_LEIAUTE_102;
    const e = montarEntrada({ nota, config, company, tpAmb: 2, dhEmi: new Date('2027-01-05T13:00:00Z') });
    expect(e).not.toHaveProperty('ibscbs');
  });
});

describe('chave de acesso com letras (TSChaveNFSe 1.02)', () => {
  // [0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]
  const chave = '352440222' + '12ABC345000188' + '0000000000000000000007' + 'A1B2' + '3';

  test('cancelamento 1.02 com chave alfanumérica: XSD oficial ok', () => {
    expect(chave).toHaveLength(50);
    const { xml, idPedido } = buildCancelamento({
      tpAmb: 2, chave, cnpjAutor: CNPJ, cMotivo: 1, xMotivo: 'Valor do serviço digitado errado',
      dhEvento: new Date('2027-01-05T13:00:00Z'), versao: '1.02',
    });
    expect(idPedido).toBe(`PRE${chave}101101`);
    expect(xml).toContain('versao="1.02"');
    expect(eventoXsd.validate(xml, { rootNamespace: NS })).toEqual([]);
  });

  test('cancelamento recusa versão desconhecida e chave fora do tamanho', () => {
    const p = { tpAmb: 2, chave, cnpjAutor: CNPJ, cMotivo: 1, xMotivo: 'Valor do serviço digitado errado' };
    expect(() => buildCancelamento({ ...p, versao: '2.00' })).toThrow(/Versão/);
    expect(() => buildCancelamento({ ...p, chave: chave.slice(1) })).toThrow(/50/);
  });

  test('a leitura da NFS-e guarda a chave com letras', () => {
    const xml = `<NFSe xmlns="${NS}" versao="1.02"><infNFSe Id="NFS${chave}"><nNFSe>7</nNFSe>`
      + '<verAplic>x</verAplic><cStat>100</cStat><dhProc>2027-01-05T10:00:00-03:00</dhProc>'
      + '<valores><vLiq>350.00</vLiq></valores></infNFSe></NFSe>';
    expect(lerNfse(xml).chaveAcesso).toBe(chave);
  });
});

describe('endereço do Sefin por chave', () => {
  test('só aceita https no host oficial do próprio ambiente', () => {
    const { sefinDoAmbiente, SEFIN } = endpoints;
    const avisos = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(sefinDoAmbiente('producao', {})).toBe(SEFIN.producao);
    expect(sefinDoAmbiente('producao', { NFSE_NACIONAL_SEFIN_URL_PRODUCAO: 'https://sefin.nfse.gov.br/v2/' })).toBe('https://sefin.nfse.gov.br/v2');
    for (const ruim of [
      'http://sefin.nfse.gov.br/v2',
      'https://sefin.nfse.gov.br.exemplo.com/v2',
      'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
      'https://sefin.nfse.gov.br/v2/../x',
      'https://sefin.nfse.gov.br/',
    ]) {
      expect(sefinDoAmbiente('producao', { NFSE_NACIONAL_SEFIN_URL_PRODUCAO: ruim })).toBe(SEFIN.producao);
    }
    expect(sefinDoAmbiente('producao_restrita', { NFSE_NACIONAL_SEFIN_URL_PRODUCAO_RESTRITA: 'https://sefin.nfse.gov.br/v2' }))
      .toBe(SEFIN.producao_restrita);
    expect(avisos).toHaveBeenCalled();
    avisos.mockRestore();
  });
});
