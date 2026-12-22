// ============================================================
// AURA. — nfseNacional/danfseV21: DANFSe v2.1 (NT SE/CGNFS-e 008 v1.03.01,
// 15/12/2026) para a NFS-e AUTORIZADA no leiaute 1.02 (F2-1 entrega B).
//
// Nota do 1.01 continua no impresso de antes (danfseLocal.js): quem decide é
// o atributo versao da DPS dentro da NFS-e (gerarDanfse, no fim do arquivo).
//
// Regras da NT seguidas aqui (e conferidas pelos testes):
//   * uma página, A4 retrato, modelo do Anexo I (blocos e campos na mesma
//     disposição: grade de 4 colunas); cabeçalho "DANFSe v2.1" e, abaixo,
//     "Documento Auxiliar da NFS-e"; com tpAmb 2, "NFS-e SEM VALIDADE
//     JURÍDICA" em vermelho (2.4.3);
//   * só o que está no XML; campo sem dado leva um traço (nota 14);
//   * prestador com os três campos do Simples por extenso (opSimpNac,
//     regApTribSN e regApIBSCBSSN — este ainda fora do XSD 1.02: traço);
//   * linha da atividade do Simples (cAtvSN) só quando vier (nota 6);
//   * blocos "Tributação IBS / CBS", "Simples Nacional" (sai só com
//     opSimpNac 1: o MEI fica, com traços, 2.3.3) e "Valor total da NFS-e"
//     com "Total do IBS/CBS" e "Valor líquido da NFS-e + IBS/CBS" em cinza;
//   * PIS/Cofins de débito próprio só com competência até 12/2026 (nota 7);
//   * totais aproximados obrigatórios: "Alíquota no Simples Nacional: X%"
//     (ME/EPP, pTotTribSN) ou "Totais Aproximados dos Tributos cfe. Lei nº
//     12.741/2012: ..." (nota 12);
//   * frases dos blocos sem dado (notas 2 e 3, item 2.3.2): tomador não
//     identificado, destinatário = o próprio tomador (indDest 0);
//   * chave de acesso: o Id da NFS-e sem o prefixo "NFS" (50 posições,
//     TSIdNFSe do XSD 1.02); QR Code com
//     https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=<chave> (2.4.3);
//   * cancelada: marca d'água "CANCELADA" na diagonal, ≥ 50 pt, cinza K35.
//
// Desvios conhecidos (sem como cumprir no servidor, ditos no PR):
//   * fontes: Helvetica (métrica da Arial) no lugar de Arial/Microsoft Sans
//     Serif, que não existem no Linux do servidor;
//   * logomarca da NFS-e: arquivo oficial do gov.br (item 2.4.3), em
//     assets/logo-nfse-horizontal.png, reduzido a 960 px de largura para o
//     PDF não pesar; sem o arquivo, o quadro volta ao texto "NFS-e";
//   * nome do município do tomador/destinatário: o XML só traz o código
//     IBGE (o nome só vem para emissão, prestação e incidência). Quando o
//     código é um desses, o nome sai; senão, traço. A UF sai sempre, pelos
//     dois primeiros dígitos do código IBGE.
//
// montarDanfseV21 é PURA (testável sem PDF); desenharPdfV21 desenha.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { lerDanfseV21, versaoDaDps } = require('./nfseParser');
const { textoPdf } = require('./danfseLocal');
const { rodapeAuraLigado, desenharRodapeAura } = require('./rodapeAura');

const TITULO = 'DANFSe v2.1';
const SUBTITULO = 'Documento Auxiliar da NFS-e';
const SEM_VALIDADE = 'NFS-e SEM VALIDADE JURÍDICA';
const CONSULTA_QR = 'https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=';
const TEXTO_QR = 'A autenticidade desta NFS-e pode ser verificada pela leitura deste código QR ou pela consulta da chave de acesso no portal nacional da NFS-e';
const TRACO = '-';

const FRASE = Object.freeze({
  TOMADOR: 'TOMADOR/ADQUIRENTE DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e',
  DESTINATARIO: 'DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e',
  DESTINATARIO_E_TOMADOR: 'O DESTINATÁRIO É O PRÓPRIO TOMADOR/ADQUIRENTE DA OPERAÇÃO',
  INTERMEDIARIO: 'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO NA NFS-e',
  ISSQN: 'TRIBUTAÇÃO MUNICIPAL (ISSQN) - OPERAÇÃO NÃO SUJEITA AO ISSQN',
});

// ── domínios do leiaute (XSD 1.02, NT 009, Anexo VIII) ──
const TP_AMB = { 1: 'Produção', 2: 'Homologação' };
const AMB_GER = { 1: 'Prefeitura', 2: 'Sistema Nacional da NFS-e' };
const TP_EMIT = { 1: 'Prestador', 2: 'Tomador', 3: 'Intermediário' };
const C_STAT = { 100: 'NFS-e Gerada', 102: 'NFS-e de Decisão Judicial', 103: 'NFS-e Avulsa', 107: 'NFS-e MEI' };
const FIN_NFSE = { 0: 'NFS-e regular' };
const OP_SIMP_NAC = {
  1: 'Não Optante',
  2: 'Optante - Microempreendedor Individual (MEI)',
  3: 'Optante - Microempresa ou Empresa de Pequeno Porte (ME/EPP)',
  4: 'Optante pendente',
};
const REG_AP_TRIB_SN = {
  1: 'Regime de apuração dos tributos federais e municipal pelo Simples Nacional',
  2: 'Regime de apuração dos tributos federais pelo SN e ISSQN por fora do SN conforme respectiva legislação municipal do tributo',
  3: 'Regime de apuração dos tributos federais e municipal por fora do SN conforme respectivas legislações federal e municipal de cada tributo',
};
const REG_AP_IBSCBS_SN = {
  1: 'IBS e CBS apurados pelo SN',
  2: 'CBS pelo SN e IBS pelo regime regular',
  3: 'IBS e CBS pelo regime regular',
};
// Descrições do Anexo VIII v1.02.00 (gov.br/nfse); 90 e 99 pelo Anexo VI.
const C_ATV_SN = {
  '07': 'Prestação de serviços, cessão de direitos, de uso ou de espaço com incidência de ISS, tributados exclusivamente pelo Anexo III',
  '08': 'Prestação de serviços contábeis autorizados a pagar o ISS em valor fixo em guia do Município - Anexo III',
  '09': 'Prestação de serviços - Sujeitos ao Fator "R" - Anexo III ou V',
  10: 'Prestação de serviços de transporte municipal rodoviário, metroviário, ferroviário e aquaviário de passageiros relacionados no subitem 16.01 da lista anexa à LC 116/2003 - Anexo III',
  11: 'Locação de bens móveis e operações com serviços, bens imateriais e direitos, inclusive com bens imóveis, sem incidência de ISS - Anexo III',
  12: 'Prestação de serviços da área da construção civil relacionados nos subitens 7.02 e 7.05 da lista anexa à LC 116/2003 - Anexo III',
  13: 'Prestação de serviços da área da construção civil relacionados nos subitens 7.02 e 7.05 da lista anexa à LC 116/2003 - Anexo IV',
  14: 'Prestação de serviços - Anexo IV',
  90: 'Operação não tributada',
};
const REG_ESP_TRIB = {
  0: 'Nenhum', 1: 'Ato Cooperado (Cooperativa)', 2: 'Estimativa', 3: 'Microempresa Municipal',
  4: 'Notário ou Registrador', 5: 'Profissional Autônomo', 6: 'Sociedade de Profissionais', 9: 'Outros',
};
const TRIB_ISSQN = { 1: 'Operação Tributável', 2: 'Imunidade', 3: 'Exportação de Serviço', 4: 'Não Incidência' };
const TP_RET_ISSQN = { 1: 'Não Retido', 2: 'Retido pelo Tomador', 3: 'Retido pelo Intermediário' };
const TP_IMUNIDADE = {
  0: 'Imunidade (tipo não informado na nota de origem)', 1: 'Patrimônio, renda ou serviços, uns dos outros',
  2: 'Templos de qualquer culto', 3: 'Partidos políticos, sindicatos, educação e assistência social',
  4: 'Livros, jornais, periódicos e o papel destinado a sua impressão', 5: 'Fonogramas e videofonogramas musicais',
};
const TP_SUSP = { 1: 'Exigibilidade Suspensa por Decisão Judicial', 2: 'Exigibilidade Suspensa por Processo Administrativo' };
const TP_BM = { 1: 'Isenção', 2: 'Redução da BC em percentual', 3: 'Redução da BC em valor', 4: 'Alíquota Diferenciada' };
const TP_RET_PIS_COFINS = {
  0: 'PIS/COFINS/CSLL Não Retidos', 1: 'PIS/COFINS Retidos', 2: 'PIS/COFINS Não Retidos', 3: 'PIS/COFINS/CSLL Retidos',
  4: 'PIS/COFINS Retidos, CSLL Não Retido', 5: 'PIS Retido, COFINS/CSLL Não Retido', 6: 'COFINS Retido, PIS/CSLL Não Retido',
  7: 'PIS Não Retido, COFINS/CSLL Retidos', 8: 'PIS/COFINS Não Retidos, CSLL Retido', 9: 'COFINS Não Retido, PIS/CSLL Retidos',
};

const rotuloDe = (mapa, cod) => (cod == null || cod === '' ? null : (mapa[String(cod)] || String(cod)));

// ── formatação (só apresentação; o valor é o do XML) ──
const soDigitos = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const vazio = (v) => v == null || String(v).trim() === '';
const ou = (v) => (vazio(v) ? TRACO : String(v));

function fmtDoc(v) {
  if (vazio(v)) return null;
  const s = String(v).toUpperCase();
  if (/^[0-9A-Z]{12}\d{2}$/.test(s)) return s.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, '$1.$2.$3/$4-$5');
  const d = soDigitos(v);
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  return String(v);
}
const fmtCep = (v) => { let d = soDigitos(v); if (d.length === 7) d = `0${d}`; // a Sefin devolve CEP sem o zero da frente (ex.: 5334000)
  return d.length === 8 ? `${d.slice(0, 2)}.${d.slice(2, 5)}-${d.slice(5)}` : (vazio(v) ? null : String(v)); };
function fmtFone(v) {
  const d = soDigitos(v);
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return vazio(v) ? null : String(v);
}
function fmtDataHora(v) {
  if (vazio(v)) return null;
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}:${m[6] || '00'}` : String(v);
}
function fmtData(v) {
  if (vazio(v)) return null;
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
}
function fmtNumero(n, casas = 2) {
  const [int, dec] = Math.abs(n).toFixed(casas).split('.');
  return `${n < 0 ? '-' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`;
}
const moeda = (n) => (n == null ? null : `R$ ${fmtNumero(n)}`);
const pct = (n) => (n == null ? null : `${fmtNumero(n)}%`);
const fmtCTribNac = (v) => { const d = soDigitos(v); return d.length === 6 ? `${d.slice(0, 2)}.${d.slice(2, 4)}.${d.slice(4)}` : (vazio(v) ? null : String(v)); };
const fmtNbs = (v) => { const d = soDigitos(v); return d.length === 9 ? `${d[0]}.${d.slice(1, 5)}.${d.slice(5, 7)}.${d.slice(7)}` : (vazio(v) ? null : String(v)); };

/** "a / b / c" com traço em cada parte vazia; tudo vazio → traço só. */
function partes(lista, sep = ' / ') {
  if (lista.every(vazio)) return TRACO;
  return lista.map(ou).join(sep);
}
function somaOuNull(...vals) {
  const v = vals.filter((x) => x != null && Number.isFinite(x));
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) * 100) / 100 : null;
}

// Sigla da UF pelos 2 primeiros dígitos do código IBGE do município (tabela do IBGE).
const UF_DO_IBGE = {
  11: 'RO', 12: 'AC', 13: 'AM', 14: 'RR', 15: 'PA', 16: 'AP', 17: 'TO', 21: 'MA', 22: 'PI', 23: 'CE', 24: 'RN',
  25: 'PB', 26: 'PE', 27: 'AL', 28: 'SE', 29: 'BA', 31: 'MG', 32: 'ES', 33: 'RJ', 35: 'SP', 41: 'PR', 42: 'SC',
  43: 'RS', 50: 'MS', 51: 'MT', 52: 'GO', 53: 'DF',
};
const ufDoIbge = (cMun) => (/^\d{7}$/.test(String(cMun || '')) ? (UF_DO_IBGE[String(cMun).slice(0, 2)] || null) : null);

function linhaEndereco(e) {
  if (!e) return null;
  const p = [e.xLgr, e.nro, e.xCpl, e.xBairro].filter((x) => !vazio(x));
  return p.length ? p.join(', ') : null;
}

/** Nome do município só quando o próprio XML traz (pares código → nome da NFS-e). */
function nomesDoXml(l) {
  const n = new Map();
  const par = (c, x) => { if (!vazio(c) && !vazio(x)) n.set(String(c), String(x)); };
  par(l.dps && l.dps.cLocEmi, l.xLocEmi);
  par(l.servico && l.servico.cLocPrestacao, l.xLocPrestacao);
  par(l.cLocIncid, l.xLocIncid);
  if (l.ibscbsNfse) par(l.ibscbsNfse.cLocalidadeIncid, l.ibscbsNfse.xLocalidadeIncid);
  return n;
}

// ── modelo ──
const c = (rotulo, valor, span = 1, extra = {}) => ({ rotulo, valor: ou(valor), span, ...extra });

/** Bloco de pessoa (prestador, tomador, destinatário, intermediário) no Anexo I. */
function linhasDePessoa(p, nomes, { im = true } = {}) {
  const e = (p && p.endereco) || {};
  const nome = e.cMun ? (nomes.get(String(e.cMun)) || null) : null;
  const uf = e.UF || ufDoIbge(e.cMun);
  const municipio = e.xCidade ? partes([e.xCidade, e.cPais]) : (nome || uf ? partes([nome, uf]) : TRACO);
  return [
    [c('CNPJ / CPF / NIF', fmtDoc(p && (p.CNPJ || p.CPF || p.NIF))), im ? c('Indicador Municipal (Inscrição)', p && p.IM) : c('', null, 1, { vazio: true }), c('Telefone', fmtFone(p && p.fone))],
    [c('Nome / Nome Empresarial', p && p.xNome, 2), c('Município / Sigla UF', municipio), c('Código IBGE / CEP', partes([e.cMun, e.CEP ? fmtCep(e.CEP) : null]))],
    [c('Endereço', linhaEndereco(e), 2), c('E-mail', p && p.email, 2)],
  ];
}

/**
 * @param {object} l — saída de nfseParser.lerDanfseV21
 * @param {{ cancelada?: boolean }} [opts] — cancelada vem da situação da nota no banco
 */
function montarDanfseV21(l, { cancelada = false } = {}) {
  const d = l.dps || {};
  const s = l.servico || {};
  const sv = l.servicoV21 || {};
  const vd = l.valoresDps || {};
  const vn = l.valoresNfse || {};
  const v21 = l.valoresV21 || {};
  const tm = l.tribMunV21 || {};
  const emit = l.emitente || {};
  const pd = l.prestadorDps || {};
  const ibsD = l.ibscbsDps;
  const ibsN = l.ibscbsNfse || {};
  const nomes = nomesDoXml(l);
  const competencia = String(d.dCompet || '');

  // prestador: o da DPS; o que a DPS não traz (nome, endereço, contato) vem do emitente da NFS-e
  const prest = {
    CNPJ: pd.CNPJ || emit.CNPJ, CPF: pd.CPF || emit.CPF, NIF: pd.NIF, IM: pd.IM || emit.IM,
    xNome: pd.xNome || emit.xNome, fone: pd.fone || emit.fone, email: pd.email || emit.email,
    endereco: pd.endereco || emit.endereco,
  };
  const opSimpNac = pd.opSimpNac;

  const ufEmit = emit.endereco && emit.endereco.UF;
  const item99 = soDigitos(s.cTribNac).startsWith('99');

  const cabecalho = {
    titulo: TITULO,
    subtitulo: SUBTITULO,
    semValidade: String(d.tpAmb) === '2' ? SEM_VALIDADE : null,
    municipio: item99 ? null : `Município: ${partes([l.xLocEmi, ufEmit || ufDoIbge(d.cLocEmi)])}`,
    ambienteGerador: `Ambiente Gerador: ${ou(rotuloDe(AMB_GER, l.ambGer))}`,
    tipoAmbiente: `Tipo de Ambiente: ${ou(rotuloDe(TP_AMB, d.tpAmb))}`,
  };

  const chave = l.chaveAcesso || null;
  const identificacao = [
    [c('CHAVE DE ACESSO DA NFS-e', chave, 3)],
    [c('NÚMERO DA NFS-e', l.nNFSe), c('COMPETÊNCIA DA NFS-e', fmtData(d.dCompet)), c('DATA E HORA DA EMISSÃO DA NFS-e', fmtDataHora(l.dhProc))],
    [c('NÚMERO DA DPS', d.nDPS), c('SÉRIE DA DPS', d.serie), c('DATA E HORA DA EMISSÃO DA DPS', fmtDataHora(d.dhEmi))],
    [c('EMITENTE DA NFS-e', rotuloDe(TP_EMIT, d.tpEmit), 1, { sombreado: true }), c('SITUAÇÃO DA NFS-e', rotuloDe(C_STAT, l.cStat)), c('FINALIDADE', rotuloDe(FIN_NFSE, d.finNFSe))],
  ];

  const blocos = [];

  // PRESTADOR / FORNECEDOR
  const lp = linhasDePessoa(prest, nomes);
  blocos.push({
    id: 'prestador',
    titulo: 'PRESTADOR / FORNECEDOR',
    linhas: [
      lp[0], lp[1], lp[2],
      [
        c('Simples Nacional na Data de Competência', rotuloDe(OP_SIMP_NAC, opSimpNac)),
        c('Regime de Apuração Tributária pelo SN', rotuloDe(REG_AP_TRIB_SN, pd.regApTribSN), 2),
        c('Reg. Apur. Tributária pelo SN para IBS/CBS', rotuloDe(REG_AP_IBSCBS_SN, pd.regApIBSCBSSN)),
      ],
    ],
  });

  // TOMADOR / ADQUIRENTE
  const tem = (p) => !!(p && (p.CNPJ || p.CPF || p.NIF || p.xNome));
  if (tem(l.tomador)) blocos.push({ id: 'tomador', titulo: 'TOMADOR / ADQUIRENTE', linhas: linhasDePessoa(l.tomador, nomes) });
  else blocos.push({ id: 'tomador', titulo: 'TOMADOR / ADQUIRENTE', frase: FRASE.TOMADOR });

  // DESTINATÁRIO DA OPERAÇÃO (indDest 0: o próprio tomador, item 2.3.2)
  if (String(d.indDest) === '0') blocos.push({ id: 'destinatario', titulo: 'DESTINATÁRIO DA OPERAÇÃO', frase: FRASE.DESTINATARIO_E_TOMADOR });
  else if (tem(l.destinatario)) blocos.push({ id: 'destinatario', titulo: 'DESTINATÁRIO DA OPERAÇÃO', linhas: linhasDePessoa(l.destinatario, nomes, { im: false }) });
  else blocos.push({ id: 'destinatario', titulo: 'DESTINATÁRIO DA OPERAÇÃO', frase: FRASE.DESTINATARIO });

  // INTERMEDIÁRIO DA OPERAÇÃO
  if (tem(l.intermediario)) blocos.push({ id: 'intermediario', titulo: 'INTERMEDIÁRIO DA OPERAÇÃO', linhas: linhasDePessoa(l.intermediario, nomes) });
  else blocos.push({ id: 'intermediario', titulo: 'INTERMEDIÁRIO DA OPERAÇÃO', frase: FRASE.INTERMEDIARIO });

  // SERVIÇO PRESTADO
  const localPrest = partes([l.xLocPrestacao, ufDoIbge(s.cLocPrestacao), s.cPaisPrestacao || (s.cLocPrestacao ? 'BR' : null)]);
  const linhasServ = [
    [c('Código de Tributação Nacional / Municipal', partes([fmtCTribNac(s.cTribNac), s.cTribMun])), c('Código da NBS', fmtNbs(s.cNBS)), c('Local da Prestação / Sigla UF / País', localPrest)],
    [c('', vazio(l.xTribMun) ? l.xTribNac : l.xTribMun, 4, { semRotulo: true, linhaCurta: true })],
  ];
  if (!vazio(sv.cAtvSN)) linhasServ.push([c('Código da Atividade do Simples Nacional', `${sv.cAtvSN} - ${rotuloDe(C_ATV_SN, sv.cAtvSN)}`, 4)]);
  linhasServ.push([c('Descrição do Serviço', s.xDescServ, 4, { multilinha: true })]);
  blocos.push({ id: 'servico', titulo: 'SERVIÇO PRESTADO', linhas: linhasServ });

  // TRIBUTAÇÃO MUNICIPAL (ISSQN)
  if (vazio(vd.tribISSQN)) {
    blocos.push({ id: 'issqn', titulo: 'TRIBUTAÇÃO MUNICIPAL (ISSQN)', frase: FRASE.ISSQN });
  } else {
    const linhasIss = [
      [c('Tipo de Tributação do ISSQN', rotuloDe(TRIB_ISSQN, vd.tribISSQN)), c('Município / Sigla UF / País de Incidência do ISSQN', partes([l.xLocIncid, ufDoIbge(l.cLocIncid), tm.cPaisResult || (l.cLocIncid ? 'BR' : null)]), 2)],
    ];
    const linha2 = [
      c('Regime Especial de Tributação do ISSQN', rotuloDe(REG_ESP_TRIB, pd.regEspTrib)), c('Tipo de Imunidade do ISSQN', rotuloDe(TP_IMUNIDADE, tm.tpImunidade)),
      c('Suspensão da Exigibilidade do ISSQN', rotuloDe(TP_SUSP, tm.tpSusp)), c('Número Processo Suspensão', tm.nProcesso),
    ];
    // nota 6: some quando nenhum campo da linha tem dado
    if ([pd.regEspTrib, tm.tpImunidade, tm.tpSusp, tm.nProcesso].some((x) => !vazio(x))) linhasIss.push(linha2);
    const totalAjustes = somaOuNull(v21.vAjusteBCISSQN, v21.vCalcAjusteBCISSQN);
    const linha3Vals = [v21.tpBM, v21.vCalcBM, totalAjustes, vd.vDescIncond];
    if (linha3Vals.some((x) => !vazio(x))) {
      linhasIss.push([
        c('Benefício Municipal', rotuloDe(TP_BM, v21.tpBM)), c('Cálculo do BM', moeda(v21.vCalcBM)),
        c('Total de Ajustes (Deduções/Reduções)', moeda(totalAjustes)), c('Desconto Incondicionado', moeda(vd.vDescIncond)),
      ]);
    }
    linhasIss.push([
      c('BC ISSQN', moeda(vn.vBC)), c('Alíquota Aplicada', pct(vn.pAliqAplic)),
      c('Retenção do ISSQN', rotuloDe(TP_RET_ISSQN, vd.tpRetISSQN)), c('ISSQN Apurado', moeda(vn.vISSQN)),
    ]);
    blocos.push({ id: 'issqn', titulo: 'TRIBUTAÇÃO MUNICIPAL (ISSQN)', linhas: linhasIss });
  }

  // TRIBUTAÇÃO FEDERAL (EXCETO CBS)
  const pisRetido = String(vd.tpRetPisCofins) === '1';
  const contribRetidas = pisRetido ? somaOuNull(vd.vRetCSLL, vd.vPis, vd.vCofins) : vd.vRetCSLL;
  const linhasFed = [[c('IRRF', moeda(vd.vRetIRRF)), c('Contribuição Previdenciária - Retida', moeda(vd.vRetCP)), c('Contribuições Sociais - Retidas', moeda(contribRetidas))]];
  const pisCofinsImpresso = competencia !== '' && competencia.slice(0, 10) <= '2026-12-31'; // nota 7
  if (pisCofinsImpresso) {
    linhasFed.push([
      c('PIS - Débito Apuração Própria', moeda(pisRetido ? 0 : vd.vPis)), c('COFINS - Débito Apuração Própria', moeda(pisRetido ? 0 : vd.vCofins)),
      c('Descrição Contrib. Sociais - Retidas', rotuloDe(TP_RET_PIS_COFINS, vd.tpRetPisCofins), 2),
    ]);
  }
  blocos.push({ id: 'federal', titulo: 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)', linhas: linhasFed, pisCofins: pisCofinsImpresso });

  // TRIBUTAÇÃO IBS / CBS
  const ajustesBC = somaOuNull(vd.vDescIncond, ibsN.vCalcAjusteBCIBSCBS, vn.vISSQN, vd.vPis, vd.vCofins);
  blocos.push({
    id: 'ibscbs',
    titulo: 'TRIBUTAÇÃO IBS / CBS',
    linhas: [
      [c('CST / cClassTrib', partes([ibsD && ibsD.CST, ibsD && ibsD.cClassTrib])),
        c('Indicador de Operação / Código IBGE Incidência / Município Incidência / Sigla UF', partes([ibsD && ibsD.cIndOp, ibsN.cLocalidadeIncid, ibsN.xLocalidadeIncid, ufDoIbge(ibsN.cLocalidadeIncid)]), 2)],
      [c('Ajustes da Base de Cálculo', moeda(ajustesBC == null ? null : Math.abs(ajustesBC))), c('Base de Cálculo Após Ajustes', moeda(ibsN.vBC)),
        c('Red. Alíquota IBS / Red. Alíquota CBS', partes([pct(ibsN.pRedAliqUF), pct(ibsN.pRedAliqMun), pct(ibsN.pRedAliqCBS)])),
        c('Alíquota - IBS UF / IBS Mun', partes([pct(ibsN.pIBSUF), pct(ibsN.pIBSMun)]))],
      [c('Alíq. Efetiva Municipal - IBS', pct(ibsN.pAliqEfetMun)), c('Valor Apurado Municipal - IBS', moeda(ibsN.vIBSMun)),
        c('Alíq. Efetiva Estadual - IBS', pct(ibsN.pAliqEfetUF)), c('Valor Apurado Estadual - IBS', moeda(ibsN.vIBSUF))],
      [c('Valor Total Apurado - IBS', moeda(ibsN.vIBSTot)), c('Alíquota - CBS', pct(ibsN.pCBS)),
        c('Alíquota Efetiva - CBS', pct(ibsN.pAliqEfetCBS)), c('Valor Total Apurado - CBS', moeda(ibsN.vCBS))],
    ],
  });

  // SIMPLES NACIONAL (2.3.3: some só para o não optante; o MEI fica, com traços)
  if (String(opSimpNac) !== '1') {
    blocos.push({
      id: 'simples',
      titulo: 'SIMPLES NACIONAL',
      linhas: [
        [c('Receita Bruta no Simples Nacional', moeda(ibsN.vReceitaBrutaSN)), c('', null, 1, { vazio: true }), c('', null, 1, { vazio: true })],
        [c('Alíq. Total do IBS no Simples Nacional', pct(ibsN.pIBSSN)), c('Valor Apurado do IBS no Simples Nacional', moeda(ibsN.vIBSSN)),
          c('Alíq. da CBS no Simples Nacional', pct(ibsN.pCBSSN)), c('Valor Apurado da CBS no Simples Nacional', moeda(ibsN.vCBSSN))],
      ],
    });
  }

  // VALOR TOTAL DA NFS-E
  const totalIbsCbs = somaOuNull(ibsN.vIBSTot, ibsN.vCBS);
  const liquidoMais = ibsD ? (ibsN.vTotNF != null ? ibsN.vTotNF : null) : vn.vLiq;
  blocos.push({
    id: 'total',
    titulo: 'VALOR TOTAL DA NFS-E',
    linhas: [
      [c('Valor da Operação / Serviço', moeda(vd.vServ)), c('Desconto Incondicionado', moeda(vd.vDescIncond)), c('Desconto Condicionado', moeda(vd.vDescCond))],
      [c('Total das Retenções (ISSQN / Federais)', moeda(vn.vTotalRet)), c('Valor Líquido da NFS-e', moeda(vn.vLiq)),
        c('Total do IBS/CBS', moeda(totalIbsCbs)), c('Valor Líquido da NFS-e + IBS/CBS', moeda(liquidoMais), 1, { sombreado: true })],
    ],
  });

  // INFORMAÇÕES COMPLEMENTARES (nota 12: totais aproximados sempre)
  const info = [];
  if (!vazio(s.xInfComp)) info.push(`Inf. Cont.: ${s.xInfComp}`);
  if (!vazio(sv.docRef)) info.push(`Doc. Ref.: ${sv.docRef}`);
  if (!vazio(sv.idDocTec)) info.push(`Doc. Tec.: ${sv.idDocTec}`);
  if (!vazio(sv.xPed)) info.push(`Núm. Ped.: ${sv.xPed}`);
  if (!vazio(l.xOutInf)) info.push(`Inf. A. T. Mun.: ${l.xOutInf}`);
  let totais;
  if (vd.pTotTribSN != null) {
    totais = `Alíquota no Simples Nacional: ${pct(vd.pTotTribSN)}`;
  } else {
    const fed = vd.vTotTribFed != null ? moeda(vd.vTotTribFed) : pct(vd.pTotTribFed);
    const est = vd.vTotTribEst != null ? moeda(vd.vTotTribEst) : pct(vd.pTotTribEst);
    const mun = vd.vTotTribMun != null ? moeda(vd.vTotTribMun) : pct(vd.pTotTribMun);
    totais = `Totais Aproximados dos Tributos cfe. Lei nº 12.741/2012: Federais: ${ou(fed)}; Estaduais: ${ou(est)}; Municipais: ${ou(mun)}`;
  }

  return {
    versao: '2.1',
    cabecalho,
    chave,
    qr: chave ? `${CONSULTA_QR}${chave}` : null,
    textoQr: TEXTO_QR,
    identificacao,
    blocos,
    informacoes: { texto: info.join(' | '), totais },
    cancelada: cancelada === true,
  };
}

/** Todo o texto do modelo, na ordem do impresso (testes e conferência). */
function textoDoModelo(m) {
  const out = [m.cabecalho.titulo, m.cabecalho.subtitulo];
  if (m.cabecalho.semValidade) out.push(m.cabecalho.semValidade);
  if (m.cabecalho.municipio) out.push(m.cabecalho.municipio);
  out.push(m.cabecalho.ambienteGerador, m.cabecalho.tipoAmbiente);
  for (const l of m.identificacao) for (const x of l) out.push(`${x.rotulo}: ${x.valor}`);
  for (const b of m.blocos) {
    out.push(b.titulo);
    if (b.frase) out.push(b.frase);
    for (const l of b.linhas || []) for (const x of l) if (!x.vazio) out.push(x.semRotulo ? x.valor : `${x.rotulo}: ${x.valor}`);
  }
  out.push('INFORMAÇÕES COMPLEMENTARES');
  if (m.informacoes.texto) out.push(m.informacoes.texto);
  out.push(m.informacoes.totais);
  if (m.cancelada) out.push('CANCELADA');
  return out.join('\n');
}

// ── PDF (A4 retrato, medidas do item 2.4.5 em cm) ──
const CM = 72 / 2.54;
const A4 = { w: 595.28, h: 841.89 };
const MARGEM = 0.2 * CM; // 2.2.2: entre 0,15 e 0,20 cm
const LARG = A4.w - 2 * MARGEM;
const COL = LARG / 4;
const ALT_LINHA = 0.63 * CM;
const ALT_LINHA_ID = 0.67 * CM;
const ALT_FRASE = 0.32 * CM;
const ALT_CAB = 1.16 * CM;
const COR = { texto: '#000000', cinza: '#f2f2f2', aviso: '#ff0000', marca: '#a6a6a6' }; // 5% de cinza; M100/Y100; K35
const PAD = 2.2;
const F = { rot: 'Helvetica-Bold', txt: 'Helvetica' };
// Logomarca oficial da NFS-e (2.4.3), lida uma vez. null = texto "NFS-e".
let logoCache;
function logoNfse() {
  if (logoCache === undefined) {
    try { logoCache = fs.readFileSync(path.join(__dirname, 'assets', 'logo-nfse-horizontal.png')); } catch (_) { logoCache = null; }
  }
  return logoCache;
}
const LOGO_PROPORCAO = 960 / 195;

// Faixa abaixo da borda para o crédito da Aura (rodapeAura.js): o quadro sobe
// só isto, tirado das Informações complementares (2.5.3).
const ALT_RODAPE_AURA = 0.3 * CM;

/** Corta com reticências para caber em uma linha (NT 2.1: "acrescida de reticências"). */
function caber(doc, texto, largura) {
  const t = textoPdf(texto);
  if (doc.widthOfString(t) <= largura) return t;
  let s = t;
  while (s.length > 1 && doc.widthOfString(`${s}...`) > largura) s = s.slice(0, -1);
  return `${s.trimEnd()}...`;
}

function celula(doc, x, y, w, h, cel, { tamRotulo = 6, tamValor = 7, rotuloCaixaAlta = false } = {}) {
  if (cel.sombreado) doc.rect(x, y, w, h).fill(COR.cinza);
  doc.fillColor(COR.texto);
  if (cel.vazio) return;
  const larg = w - PAD * 2;
  let ty = y + PAD;
  if (!cel.semRotulo) {
    doc.font(F.rot).fontSize(tamRotulo);
    doc.text(caber(doc, rotuloCaixaAlta ? cel.rotulo.toUpperCase() : cel.rotulo, larg), x + PAD, ty, { lineBreak: false });
    ty += tamRotulo + 1.2;
  }
  doc.font(F.txt).fontSize(tamValor);
  if (cel.multilinha) {
    doc.text(textoPdf(cel.valor), x + PAD, ty, { width: larg, height: h - (ty - y) - 1, ellipsis: '...' });
  } else {
    doc.text(caber(doc, cel.valor, larg), x + PAD, ty, { lineBreak: false });
  }
}

function alturaDaLinha(doc, linha) {
  const multi = linha.find((x) => x.multilinha);
  if (!multi) return linha.some((x) => x.linhaCurta) ? 0.38 * CM : ALT_LINHA;
  doc.font(F.txt).fontSize(7);
  const h = doc.heightOfString(textoPdf(multi.valor), { width: COL * 4 - PAD * 2 }) + 6 + 1.2 + PAD * 2;
  return Math.min(Math.max(ALT_LINHA, h), 4 * CM);
}

/**
 * Desenha o modelo v2.1 num PDF A4 de uma página. @returns {Promise<Buffer>}
 * @param {{ compress?: boolean, rodapeAura?: boolean }} [opts] — compress:false só nos testes
 */
async function desenharPdfV21(m, { compress = true, rodapeAura } = {}) {
  const comRodape = rodapeAuraLigado(rodapeAura);
  const qrPng = m.qr ? await QRCode.toBuffer(m.qr, { margin: 0, width: 240, errorCorrectionLevel: 'M' }) : null;
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4', margins: { top: 0, left: 0, right: 0, bottom: 0 }, compress, autoFirstPage: true,
        info: { Title: textoPdf(`DANFSe v2.1 ${m.chave || ''}`.trim()), Producer: 'Aura', Creator: 'Aura' },
      });
      const out = [];
      doc.on('data', (b) => out.push(b));
      doc.on('end', () => resolve(Buffer.concat(out)));
      doc.on('error', reject);
      doc.lineWidth(0.5).strokeColor(COR.texto);

      const x0 = MARGEM;
      let y = MARGEM;
      const hline = (yy) => doc.moveTo(x0, yy).lineTo(x0 + LARG, yy).lineWidth(0.5).stroke();

      // cabeçalho: logomarca | título | município e ambiente (sombreado, 2.2.3)
      doc.rect(x0, y, LARG, ALT_CAB).fill(COR.cinza).fillColor(COR.texto);
      const wLogo = 4.0 * CM;
      const wCentro = 10.19 * CM;
      const logo = logoNfse();
      if (logo) {
        const wImg = 3.4 * CM;
        const hImg = wImg / LOGO_PROPORCAO;
        doc.image(logo, x0 + 0.3 * CM, y + (ALT_CAB - hImg) / 2, { width: wImg, height: hImg });
      } else {
        doc.font(F.rot).fontSize(16).text('NFS-e', x0 + 0.3 * CM, y + 0.38 * CM, { lineBreak: false });
      }
      doc.font(F.rot).fontSize(9);
      const tY = y + (m.cabecalho.semValidade ? 0.14 * CM : 0.3 * CM);
      doc.text(textoPdf(m.cabecalho.titulo), x0 + wLogo + 1.2 * CM, tY, { width: wCentro, align: 'center' });
      doc.text(textoPdf(m.cabecalho.subtitulo), x0 + wLogo + 1.2 * CM, tY + 11, { width: wCentro, align: 'center' });
      if (m.cabecalho.semValidade) {
        doc.fillColor(COR.aviso).text(textoPdf(m.cabecalho.semValidade), x0 + wLogo + 1.2 * CM, tY + 22, { width: wCentro, align: 'center' });
        doc.fillColor(COR.texto);
      }
      const xDir = x0 + 15.42 * CM;
      const wDir = x0 + LARG - xDir - PAD;
      let yd = y + 0.12 * CM;
      if (m.cabecalho.municipio) {
        doc.font(F.txt).fontSize(8).text(caber(doc.fontSize(8), m.cabecalho.municipio, wDir), xDir, yd, { lineBreak: false });
        yd += 11;
      }
      doc.font(F.txt).fontSize(6).text(caber(doc, m.cabecalho.ambienteGerador, wDir), xDir, yd, { lineBreak: false });
      doc.text(caber(doc, m.cabecalho.tipoAmbiente, wDir), xDir, yd + 8, { lineBreak: false });
      y += ALT_CAB;
      hline(y);

      // identificação: chave + 3 linhas, QR à direita (2.4.3)
      const yId = y;
      const optsId = { tamRotulo: 7, tamValor: 7, rotuloCaixaAlta: true };
      celula(doc, x0, y, COL * 3, 0.77 * CM, m.identificacao[0][0], optsId);
      y += 0.77 * CM;
      for (const linha of m.identificacao.slice(1)) {
        linha.forEach((cel, i) => celula(doc, x0 + COL * i, y, COL, ALT_LINHA_ID, cel, optsId));
        y += ALT_LINHA_ID;
      }
      if (qrPng) doc.image(qrPng, x0 + 17.28 * CM, yId + 0.15 * CM, { width: 1.6 * CM, height: 1.6 * CM });
      doc.font(F.txt).fontSize(6).text(textoPdf(m.textoQr), x0 + COL * 3 + PAD, yId + 1.85 * CM, { width: COL - PAD * 2, align: 'center' });
      hline(y);

      // blocos do Anexo I
      for (const b of m.blocos) {
        if (b.frase) {
          const h = Math.max(ALT_FRASE, 0.42 * CM);
          doc.rect(x0, y, LARG, h).fill(COR.cinza).fillColor(COR.texto);
          doc.font(F.rot).fontSize(7).text(textoPdf(b.frase), x0 + PAD, y + (h - 7) / 2, { lineBreak: false });
          y += h;
          hline(y);
          continue;
        }
        b.linhas.forEach((linha, li) => {
          const h = alturaDaLinha(doc, linha);
          let x = x0;
          if (li === 0) {
            // título do bloco no primeiro quadro, sombreado (2.2.3, 2.4.1)
            doc.rect(x0, y, COL, h).fill(COR.cinza).fillColor(COR.texto);
            doc.font(F.rot).fontSize(7).text(caber(doc, b.titulo, COL - PAD * 2), x0 + PAD, y + PAD, { lineBreak: false });
            x += COL;
          }
          for (const cel of linha) {
            const w = COL * cel.span;
            celula(doc, x, y, Math.min(w, x0 + LARG - x), h, cel);
            x += w;
          }
          y += h;
        });
        hline(y);
      }

      // informações complementares: o resto da página (2.3.1)
      const yFim = A4.h - MARGEM - (comRodape ? ALT_RODAPE_AURA : 0);
      doc.rect(x0, y, LARG, 0.39 * CM).fill(COR.cinza).fillColor(COR.texto);
      doc.font(F.rot).fontSize(7).text('INFORMAÇÕES COMPLEMENTARES', x0 + PAD, y + 3, { lineBreak: false });
      y += 0.39 * CM;
      doc.font(F.txt).fontSize(7);
      const larg = LARG - PAD * 2;
      const hTotais = doc.heightOfString(textoPdf(m.informacoes.totais), { width: larg });
      if (m.informacoes.texto) {
        doc.text(textoPdf(m.informacoes.texto), x0 + PAD, y + PAD, { width: larg, height: Math.max(8, yFim - y - hTotais - PAD * 3), ellipsis: '...' });
        y = doc.y + 1;
      } else {
        y += PAD;
      }
      doc.text(textoPdf(m.informacoes.totais), x0 + PAD, y, { width: larg });

      // borda da página (1 pt, 2.2.3)
      doc.lineWidth(1).rect(x0, MARGEM, LARG, yFim - MARGEM).stroke();

      // crédito da Aura: fora da borda, na margem de baixo (rodapeAura.js)
      if (comRodape) desenharRodapeAura(doc, yFim + (ALT_RODAPE_AURA + MARGEM - 5.5) / 2, A4.w, textoPdf);

      // marca d'água da nota cancelada (2.5.1)
      if (m.cancelada) {
        doc.save();
        doc.rotate(-55, { origin: [A4.w / 2, A4.h / 2] });
        doc.font(F.txt).fontSize(110).fillColor(COR.marca).fillOpacity(0.55);
        doc.text('CANCELADA', 0, A4.h / 2 - 55, { width: A4.w, align: 'center', lineBreak: false });
        doc.restore();
      }
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/** A NFS-e foi autorizada no leiaute 1.02 (DPS embutida com versao 1.02)? */
function ehLeiaute102(nfseXml) {
  return versaoDaDps(nfseXml) === '1.02';
}

/**
 * DANFSe v2.1 a partir do XML da NFS-e autorizada no 1.02.
 * @returns {Promise<Buffer>} PDF
 */
async function gerarDanfseV21Pdf(nfseXml, { cancelada = false, compress = true, rodapeAura } = {}) {
  return desenharPdfV21(montarDanfseV21(lerDanfseV21(nfseXml), { cancelada }), { compress, rodapeAura });
}

module.exports = {
  montarDanfseV21, desenharPdfV21, gerarDanfseV21Pdf, textoDoModelo, ehLeiaute102, ALT_RODAPE_AURA,
  TITULO, SUBTITULO, SEM_VALIDADE, CONSULTA_QR, TEXTO_QR, FRASE,
  OP_SIMP_NAC, REG_AP_TRIB_SN, REG_AP_IBSCBS_SN, C_ATV_SN,
};
