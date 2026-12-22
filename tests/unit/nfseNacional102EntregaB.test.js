// ============================================================
// NFS-e nacional, leiaute 1.02 — F2-1 entrega B (22/12/2026).
//
// Provado aqui:
//   * chave por loja: produção só com o ambiente na chave, o endereço do
//     1.02 definido e a loja na lista; lista vazia = ninguém; desligar volta
//     ao 1.01; chave sem endereço avisa uma vez no boot (condição 4 da Nina);
//   * o endereço /v2 da produção vale só para a nota do 1.02;
//   * par CST/cClassTrib conferido na tabela oficial (IT 2025.002 v1.71);
//   * texto gentil para a loja, sem código; detalhe técnico só para a equipe;
//   * venda de balcão sem cliente passa (13.05, 13.03, 24.01, 14.06);
//   * nota da própria Aura (01.05): indicador 100501 pelo Anexo VIII.
// ============================================================
'use strict';

const lei = require('../../src/services/nfseNacional/leiaute102');
const { getEndpoints } = require('../../src/services/nfseNacional/endpoints');
const { leiauteDoAmbiente } = require('../../src/services/nfseNacional/dpsBuilder');
const ibscbs = require('../../src/services/nfseNacional/ibscbs');
const { detalhesParaResposta } = require('../../src/services/nfseNacional/errors');
const tabela = require('../../src/services/nfseNacional/tabelaCstCClassTrib.json');

const URL_V2 = 'https://sefin.nfse.gov.br/SefinNacional/v2';
const LOJA = 'loja-a';
const OUTRA = 'loja-b';
const CODIGOS = /E\d{4}|\bCST\b|cIndOp|cClassTrib|indFinal|IBSCBS|\b\d{6}\b/;

describe('chave do 1.02 por loja', () => {
  const ligado = { NFSE_NACIONAL_LEIAUTE_102: 'producao_restrita,producao', NFSE_NACIONAL_SEFIN_URL_PRODUCAO: URL_V2, NFSE_NACIONAL_LEIAUTE_102_EMPRESAS: LOJA };

  test('produção restrita: só o ambiente na chave (a lista não entra)', () => {
    expect(lei.usa102({ ambiente: 'producao_restrita', companyId: OUTRA, env: { NFSE_NACIONAL_LEIAUTE_102: 'producao_restrita' } })).toBe(true);
    expect(lei.usa102({ ambiente: 'producao_restrita', env: {} })).toBe(false);
  });

  test('produção: ligado só para a loja da lista', () => {
    expect(lei.usa102({ ambiente: 'producao', companyId: LOJA, env: ligado })).toBe(true);
    expect(lei.usa102({ ambiente: 'producao', companyId: ' LOJA-A ', env: ligado })).toBe(true);
    expect(lei.usa102({ ambiente: 'producao', companyId: OUTRA, env: ligado })).toBe(false);
    expect(lei.usa102({ ambiente: 'producao', env: ligado })).toBe(false);
  });

  test('produção com a lista vazia: ninguém no 1.02 (padrão seguro)', () => {
    const env = { ...ligado, NFSE_NACIONAL_LEIAUTE_102_EMPRESAS: '' };
    expect(lei.usa102({ ambiente: 'producao', companyId: LOJA, env })).toBe(false);
    expect(leiauteDoAmbiente(1, env, { companyId: LOJA }).versao).toBe('1.01');
  });

  test('desligar (tirar a loja ou o ambiente) volta ao 1.01', () => {
    expect(leiauteDoAmbiente(1, ligado, { companyId: LOJA }).versao).toBe('1.02');
    expect(leiauteDoAmbiente(1, { ...ligado, NFSE_NACIONAL_LEIAUTE_102_EMPRESAS: OUTRA }, { companyId: LOJA }).versao).toBe('1.01');
    expect(leiauteDoAmbiente(1, { ...ligado, NFSE_NACIONAL_LEIAUTE_102: 'producao_restrita' }, { companyId: LOJA }).versao).toBe('1.01');
  });

  test('produção na chave sem o endereço do 1.02: ninguém vai, e o boot avisa uma vez', () => {
    const env = { NFSE_NACIONAL_LEIAUTE_102: 'producao', NFSE_NACIONAL_LEIAUTE_102_EMPRESAS: LOJA };
    expect(lei.producaoSemEndereco(env)).toBe(true);
    expect(lei.usa102({ ambiente: 'producao', companyId: LOJA, env })).toBe(false);
    expect(lei.situacao(env)).toEqual({ producao_restrita: false, producao: false, producao_sem_endereco: true, empresas: [LOJA] });

    lei._resetAviso();
    const log = jest.fn();
    const avisos = lei.avisarChavesNoBoot(env, log);
    expect(avisos).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('NFSE_NACIONAL_SEFIN_URL_PRODUCAO');
    expect(lei.avisarChavesNoBoot(env, log)).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  test('endereço que não é do Sefin oficial conta como ausente', () => {
    const env = { ...ligado, NFSE_NACIONAL_SEFIN_URL_PRODUCAO: 'https://exemplo.test/v2' };
    expect(lei.producaoSemEndereco(env)).toBe(true);
    expect(lei.usa102({ ambiente: 'producao', companyId: LOJA, env })).toBe(false);
  });

  test('chaves sem nada: sem aviso', () => {
    lei._resetAviso();
    const log = jest.fn();
    expect(lei.avisarChavesNoBoot({}, log)).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  test('lista de lojas sem "producao" na chave: aviso de que não tem efeito', () => {
    lei._resetAviso();
    const log = jest.fn();
    lei.avisarChavesNoBoot({ NFSE_NACIONAL_LEIAUTE_102_EMPRESAS: LOJA }, log);
    expect(log.mock.calls[0][0]).toContain('não tem efeito');
  });

  test('o endereço /v2 da produção vale só para a nota do 1.02', () => {
    const env = { NFSE_NACIONAL_SEFIN_URL_PRODUCAO: URL_V2 };
    expect(getEndpoints('producao', { env }).sefin).toBe('https://sefin.nfse.gov.br/SefinNacional');
    expect(getEndpoints('producao', { leiaute102: true, env }).sefin).toBe(URL_V2);
    expect(getEndpoints('producao', { leiaute102: true, env }).leiaute102).toBe(true);
  });
});

describe('tabela oficial de CST e cClassTrib', () => {
  test('a cópia da tabela tem 18 CST e 173 classificações', () => {
    expect(tabela.cst).toHaveLength(18);
    expect(tabela.cClassTrib).toHaveLength(173);
  });

  test('par conhecido e vigente passa', () => {
    expect(ibscbs.problemaNaTabela('000', '000001', '2027-01-15')).toBeNull();
  });

  test('recusa CST e classificação que não existem, par trocado e classificação fora da NFS-e', () => {
    expect(ibscbs.problemaNaTabela('123', '123001')).toMatch(/não existe/);
    expect(ibscbs.problemaNaTabela('000', '000999')).toMatch(/não existe/);
    expect(ibscbs.problemaNaTabela('200', '000001')).toMatch(/E0959/);
    expect(ibscbs.problemaNaTabela('000', '000002')).toMatch(/indNFSe 0/);
  });

  test('par desconhecido na nota: texto gentil para a loja, detalhe para a equipe', () => {
    const g = { indFinal: 1, cIndOp: '050101', CST: '000', cClassTrib: '000999' };
    const gentil = ibscbs.validarGrupo(g, null);
    expect(gentil).toEqual([ibscbs.TEXTO.AJUSTE_DO_SERVICO]);
    expect(ibscbs.validarGrupo(g, null, { tecnico: true })[0]).toMatch(/000999.*não existe/);
  });
});

describe('textos gentis', () => {
  test('nenhum texto da loja tem código fiscal', () => {
    for (const t of Object.values(ibscbs.TEXTO)) expect(t).not.toMatch(CODIGOS);
  });

  test('cada pendência do grupo vira texto sem código; o detalhe técnico fica à parte', () => {
    const grupos = [
      { indFinal: 9, cIndOp: '', CST: '0', cClassTrib: '1' },
      { indFinal: 1, cIndOp: '020101', CST: '000', cClassTrib: '000001' },
      { indFinal: 1, cIndOp: '100501', CST: '000', cClassTrib: '000001' },
      { indFinal: 1, cIndOp: '050101', CST: '410', cClassTrib: '410999' },
      { indFinal: 1, cIndOp: '050101', CST: '000', cClassTrib: '000002' },
    ];
    for (const g of grupos) {
      const p = ibscbs.pendenciasDoGrupo(g, null, { dCompet: '2027-01-15' });
      expect(p.length).toBeGreaterThan(0);
      for (const x of p) {
        expect(x.texto).not.toMatch(CODIGOS);
        expect(x.detalhe_tecnico).toMatch(/^CBS \+ IBS: /);
      }
      for (const t of ibscbs.validarGrupo(g, null)) expect(t).not.toMatch(CODIGOS);
    }
  });

  test('o mesmo texto aparece uma vez para a loja', () => {
    const g = { indFinal: 9, cIndOp: '', CST: '0', cClassTrib: '1' };
    expect(ibscbs.pendenciasDoGrupo(g, null).length).toBeGreaterThan(1);
    expect(ibscbs.validarGrupo(g, null)).toEqual([ibscbs.TEXTO.AJUSTE_DO_SERVICO]);
  });

  test('cliente sem endereço / sem documento: texto do que falta', () => {
    const g = { indFinal: 1, cIndOp: '100501', CST: '000', cClassTrib: '000001' };
    expect(ibscbs.validarGrupo(g, { doc: '52998224725', nome: 'Cliente' })).toEqual([ibscbs.TEXTO.SEM_ENDERECO]);
    expect(ibscbs.validarGrupo(g, null)).toEqual([ibscbs.TEXTO.SEM_DOCUMENTO_E_ENDERECO]);
    const completo = {
      doc: '52998224725',
      endereco: { logradouro: 'Rua Imaginaria', numero: '120', bairro: 'Centro', cep: '12300000', cMun: '3524402' },
    };
    expect(ibscbs.validarGrupo(g, completo)).toEqual([]);
  });

  test('detalhe técnico só sai na resposta para a equipe', () => {
    const det = [{ codigo: 'SEM_ENDERECO', texto: ibscbs.TEXTO.SEM_ENDERECO, detalhe_tecnico: 'CBS + IBS: E0239' }];
    expect(detalhesParaResposta(det, { staff: false })).toEqual([{ codigo: 'SEM_ENDERECO', texto: ibscbs.TEXTO.SEM_ENDERECO }]);
    expect(detalhesParaResposta(det, { staff: true })).toEqual(det);
    expect(detalhesParaResposta(undefined)).toBeUndefined();
  });
});

describe('venda de balcão e nota da Aura', () => {
  test.each([
    ['130501', '050101'],
    ['130301', '030101'],
    ['240101', '050101'],
    ['140601', '050101'],
  ])('serviço %s no balcão, sem cliente: indicador %s e nenhuma pendência', (cTribNac, cIndOp) => {
    const g = ibscbs.grupoDaNota({ versao: '1.02', opSimpNac: 3, dCompet: '2027-01-15', cTribNac, tomador: null, forcar: true });
    expect(g.cIndOp).toBe(cIndOp);
    expect(g.indFinal).toBe(1);
    expect(ibscbs.validarGrupo(g, null)).toEqual([]);
  });

  test('nota da própria Aura (01.05): 100501, CST 000 e cClassTrib 000001 pelo Anexo VIII', () => {
    expect(ibscbs.cIndOpPadrao('010501')).toBe('100501');
    const s = ibscbs.codigosSugeridos('010501');
    expect(s).toMatchObject({ CST: '000', cClassTrib: '000001', cIndOp: '100501' });
    expect(s.origem.cIndOp).toBe('anexo_viii');
    // 100501 é no domicílio do adquirente: precisa do CNPJ e do endereço do cliente
    expect(ibscbs.localNoAdquirente('100501')).toBe(true);
  });

  test('impressão entregue fora da loja: indicador do Anexo VIII (100301), que pede o endereço do cliente', () => {
    const s = ibscbs.codigosSugeridos('130501');
    expect(s.cIndOp).toBe('050101');
    expect(s.cIndOp_entregue_fora).toBe('100301');
    const g = ibscbs.grupoDaNota({
      versao: '1.02', opSimpNac: 3, dCompet: '2027-01-15', cTribNac: '130501', tomador: null, forcar: true, explicito: { entregueFora: true },
    });
    expect(g.cIndOp).toBe('100301');
    expect(ibscbs.validarGrupo(g, null)).toEqual([ibscbs.TEXTO.SEM_DOCUMENTO_E_ENDERECO]);
  });
});
