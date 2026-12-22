// ============================================================
// Fixture do DANFSe v2.1 (22/12/2026): NFS-e nacional AUTORIZADA no leiaute
// 1.02 (infNFSe + DPS versao="1.02" embutida, grupos IBSCBS da DPS e da
// NFS-e), no formato que o XSD NFSe_v1.02_PRODREST_20261208 descreve.
//
// Tudo FICTÍCIO: CNPJ de teste (dígitos válidos), nomes e endereços
// inventados, chave de acesso montada à mão (DV inventado). Nenhum dado de
// cliente. Valores de IBS/CBS ilustrativos (alíquotas de teste de 2026).
//
// Cenários (opções de nfseXml):
//   competencia '2026-12-15' | '2027-01-15'
//   opSimpNac   '3' (ME/EPP, padrão) | '2' (MEI) | '1' (não optante)
//   tomador     true | false (venda de balcão, sem cliente)
//   tpAmb       2 (produção restrita, padrão) | 1
//   cAtvSN      código do Simples (ainda fora do XSD 1.02; só para testar a linha)
// ============================================================
'use strict';

const CNPJ = '11222333000181';
const CPF_TOMADOR = '52998224725';
const IBGE = '3524402'; // Jacareí-SP
const N_NFSE = '42';
const SERIE = '900';

function chave({ ambGer = '2', aamm = '2612' } = {}) {
  return `${IBGE}${ambGer}2${CNPJ}${N_NFSE.padStart(13, '0')}${aamm}${SERIE.padStart(5, '0')}AB12` + '7';
}

const ID_DPS = `DPS${IBGE}2${CNPJ}${SERIE.padStart(5, '0')}${'42'.padStart(15, '0')}`;

function infDps({ competencia, opSimpNac, tomador, tpAmb, cAtvSN, cIndOp }) {
  const regTrib = `<regTrib><opSimpNac>${opSimpNac}</opSimpNac>`
    + (opSimpNac === '3' ? '<regApTribSN>1</regApTribSN>' : '')
    + '<regEspTrib>0</regEspTrib></regTrib>';
  const toma = tomador
    ? `<toma><CPF>${CPF_TOMADOR}</CPF><xNome>CLIENTE FICTICIO DE TESTE</xNome>`
      + '<end><endNac><cMun>3524402</cMun><CEP>12300000</CEP></endNac>'
      + '<xLgr>Rua Imaginaria</xLgr><nro>120</nro><xBairro>Centro</xBairro></end>'
      + '<email>cliente@exemplo.test</email></toma>'
    : '';
  const totTrib = opSimpNac === '3'
    ? '<totTrib><pTotTribSN>6.00</pTotTribSN></totTrib>'
    : '<totTrib><indTotTrib>0</indTotTrib></totTrib>';
  const pisCofins = opSimpNac === '1'
    ? '<tribFed><piscofins><CST>01</CST><vBCPisCofins>150.00</vBCPisCofins><pAliqPis>0.65</pAliqPis><pAliqCofins>3.00</pAliqCofins><vPis>0.98</vPis><vCofins>4.50</vCofins><tpRetPisCofins>2</tpRetPisCofins></piscofins></tribFed>'
    : '';
  return `<infDPS Id="${ID_DPS}">`
    + `<tpAmb>${tpAmb}</tpAmb><dhEmi>${competencia}T10:05:00-03:00</dhEmi><verAplic>Aura-1.0</verAplic>`
    + `<serie>${SERIE}</serie><nDPS>42</nDPS><dCompet>${competencia}</dCompet><tpEmit>1</tpEmit><finNFSe>0</finNFSe>`
    + `<cLocEmi>${IBGE}</cLocEmi>`
    + `<prest><CNPJ>${CNPJ}</CNPJ><IM>123456</IM>${regTrib}</prest>`
    + toma
    + '<indDest>0</indDest>'
    + `<serv><locPrest><cLocPrestacao>${IBGE}</cLocPrestacao></locPrest>`
    + `<cServ><cTribNac>130501</cTribNac>${cAtvSN ? `<cAtvSN>${cAtvSN}</cAtvSN>` : ''}<cNBS>124011100</cNBS>`
    + '<xDescServ>Impressão de 200 cartões de visita em papel couché</xDescServ></cServ></serv>'
    + '<valores><vServPrest><vServ>150.00</vServ></vServPrest>'
    + `<trib><tribMun><tribISSQN>1</tribISSQN><tpRetISSQN>1</tpRetISSQN></tribMun>${pisCofins}${totTrib}</trib></valores>`
    + `<IBSCBS><indFinal>1</indFinal><cIndOp>${cIndOp}</cIndOp><valores><trib><CST>000</CST><cClassTrib>000001</cClassTrib></trib></valores></IBSCBS>`
    + '</infDPS>';
}

function ibscbsNfse(competencia) {
  const de2027 = competencia >= '2027-01-01';
  const pUF = de2027 ? '0.05' : '0.10';
  const pMun = de2027 ? '0.05' : '0.00';
  const pCBS = de2027 ? '8.80' : '0.90';
  const vUF = de2027 ? '0.07' : '0.15';
  const vMun = de2027 ? '0.07' : '0.00';
  const vIBS = de2027 ? '0.14' : '0.15';
  const vCBS = de2027 ? '12.94' : '1.32';
  // Formato real da Sefin (produção restrita, 22/12/2026): calcula IBS e CBS,
  // mas não soma por fora; vTotNF vem igual ao líquido (vLiq 150,00).
  const vTot = '150.00';
  return '<IBSCBS>'
    + `<cLocalidadeIncid>${IBGE}</cLocalidadeIncid><xLocalidadeIncid>Jacareí</xLocalidadeIncid>`
    + '<valores><vBC>147.00</vBC>' // 150,00 menos o ISSQN (3,00)
    + `<uf><pIBSUF>${pUF}</pIBSUF><pAliqEfetUF>${pUF}</pAliqEfetUF></uf>`
    + `<mun><pIBSMun>${pMun}</pIBSMun><pAliqEfetMun>${pMun}</pAliqEfetMun></mun>`
    + `<fed><pCBS>${pCBS}</pCBS><pAliqEfetCBS>${pCBS}</pAliqEfetCBS></fed></valores>`
    + `<totCIBS><vTotNF>${vTot}</vTotNF>`
    + `<gIBS><vIBSTot>${vIBS}</vIBSTot><gIBSUFTot><vIBSUF>${vUF}</vIBSUF></gIBSUFTot><gIBSMunTot><vIBSMun>${vMun}</vIBSMun></gIBSMunTot></gIBS>`
    + `<gCBS><vCBS>${vCBS}</vCBS></gCBS></totCIBS>`
    + '</IBSCBS>';
}

/** A NFS-e autorizada no 1.02, como fica gravada em nfse.xml_nfse. */
function nfseXml({
  competencia = '2026-12-15', opSimpNac = '3', tomador = false, tpAmb = 2, cAtvSN = null, cIndOp = '050101',
} = {}) {
  const aamm = competencia.slice(2, 4) + competencia.slice(5, 7);
  const cStat = opSimpNac === '2' ? '107' : '100';
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.02">'
    + `<infNFSe Id="NFS${chave({ aamm })}">`
    + '<xLocEmi>Jacareí</xLocEmi><xLocPrestacao>Jacareí</xLocPrestacao>'
    + `<nNFSe>${N_NFSE}</nNFSe><cLocIncid>${IBGE}</cLocIncid><xLocIncid>Jacareí</xLocIncid>`
    + '<xTribNac>Composição gráfica, inclusive confecção de impressos gráficos, fotocomposição, clicheria, zincografia, litografia e fotolitografia, exceto se destinados a posterior operação de comercialização ou industrialização.</xTribNac>'
    + '<xNBS>Serviços de impressão</xNBS>'
    + '<verAplic>SefinNac_1.5.0</verAplic><ambGer>2</ambGer><verCalcIBSCBS>1.0</verCalcIBSCBS><tpEmis>1</tpEmis><procEmi>1</procEmi>'
    + `<cStat>${cStat}</cStat><dhProc>${competencia}T10:05:04-03:00</dhProc><nDFSe>4321</nDFSe>`
    + `<emit><CNPJ>${CNPJ}</CNPJ><IM>123456</IM><xNome>GRAFICA FICTICIA DE TESTE LTDA</xNome>`
    + `<enderNac><xLgr>Avenida de Teste</xLgr><nro>200</nro><xCpl>Sala 3</xCpl><xBairro>Jardim Exemplo</xBairro><cMun>${IBGE}</cMun><UF>SP</UF><CEP>12300000</CEP></enderNac>`
    + '<fone>12999990000</fone><email>contato@exemplo.test</email></emit>'
    + '<valores><vBC>150.00</vBC><pAliqAplic>2.00</pAliqAplic><vISSQN>3.00</vISSQN><vTotalRet>0.00</vTotalRet><vLiq>150.00</vLiq></valores>'
    + ibscbsNfse(competencia)
    + `<DPS versao="1.02">${infDps({ competencia, opSimpNac, tomador, tpAmb, cAtvSN, cIndOp })}</DPS>`
    + '</infNFSe></NFSe>';
}

module.exports = { CNPJ, CPF_TOMADOR, IBGE, ID_DPS, chave, nfseXml };
