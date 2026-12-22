// ============================================================
// AURA. — nfseNacional/nfseParser: lê o XML da NFS-e devolvida pelo Sefin
// (TCNFSe / TCInfNFSe do XSD 1.01) — função PURA.
//
// Id da NFS-e (Anexo I, E1263): "NFS" + 50 dígitos — os 50 dígitos são a
// chave de acesso. nNFSe é gerado pelo Sefin (sequencial por emitente).
//
// A NFS-e traz a DPS que a gerou (infNFSe/DPS, TCDPS, obrigatória no XSD
// NFSe_v1.01), com a assinatura de quem a emitiu (ds:Signature, opcional).
// lerDps/lerNfse().dps leem dela o que serve para conferir se a nota é
// mesmo da DPS que a Aura assinou (conferenciaDps.js).
// ============================================================
'use strict';

// Id da NFS-e: "NFS" + chave de acesso (50). No leiaute 1.02 a chave pode
// ter letras (CNPJ alfanumérico e o trecho [0-9A-Z]{4} do TSChaveNFSe).
const RE_ID_NFSE = /^NFS([0-9A-Z]{50})$/;

const { XMLParser } = require('fast-xml-parser');

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false, // números como texto: preserva zeros
});

function txt(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return v['#text'] != null ? String(v['#text']) : null;
  return String(v);
}

function num(v) {
  const t = txt(v);
  if (t == null || t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const primeiro = (v) => (Array.isArray(v) ? v[0] : v);

/**
 * Campos de conferência de um nó <DPS> já lido pelo parser.
 * @returns {{ id, dhEmi, dCompet, serie, nDPS, verAplic, cTribNac, vServ, tomadorDoc, digest } | null}
 */
function lerInfDps(dpsNode) {
  const dps = primeiro(dpsNode);
  if (!dps || typeof dps !== 'object') return null;
  const inf = primeiro(dps.infDPS);
  if (!inf || typeof inf !== 'object') return null;
  const toma = primeiro(inf.toma) || null;
  const serv = primeiro(inf.serv) || {};
  const cServ = primeiro(serv.cServ) || {};
  const val = primeiro(inf.valores) || {};
  const vsp = primeiro(val.vServPrest) || {};
  const sig = primeiro(dps.Signature);
  const signed = sig && primeiro(sig.SignedInfo);
  const ref = signed && primeiro(signed.Reference);
  return {
    id: txt(inf['@_Id']),
    dhEmi: txt(inf.dhEmi),
    dCompet: txt(inf.dCompet),
    serie: txt(inf.serie),
    nDPS: txt(inf.nDPS),
    verAplic: txt(inf.verAplic),
    cTribNac: txt(cServ.cTribNac),
    vServ: num(vsp.vServ),
    tomadorDoc: toma ? (txt(toma.CNPJ) || txt(toma.CPF) || txt(toma.NIF)) : null,
    digest: ref ? txt(ref.DigestValue) : null,
  };
}

/** Lê a DPS (assinada ou não) — o XML que a Aura grava em nfse.xml_dps. */
function lerDps(xml) {
  const doc = parser.parse(String(xml || ''));
  return lerInfDps(doc.DPS);
}

/**
 * @returns {{ chaveAcesso, nNFSe, dhProc, cStat, verAplic, valores: { vBC, pAliqAplic, vISSQN, vTotalRet, vLiq }, dps }}
 *   dps = a DPS embutida na NFS-e (lerInfDps) ou null
 */
function lerNfse(xml) {
  const doc = parser.parse(String(xml || ''));
  const nfse = doc.NFSe || {};
  const inf = nfse.infNFSe;
  if (!inf) throw new Error('XML da NFS-e sem infNFSe');
  const id = txt(inf['@_Id']) || '';
  const m = id.match(RE_ID_NFSE);
  const val = inf.valores || {};
  return {
    chaveAcesso: m ? m[1] : null,
    nNFSe: txt(inf.nNFSe),
    dhProc: txt(inf.dhProc),
    cStat: txt(inf.cStat),
    verAplic: txt(inf.verAplic),
    valores: {
      vBC: num(val.vBC),
      pAliqAplic: num(val.pAliqAplic),
      vISSQN: num(val.vISSQN),
      vTotalRet: num(val.vTotalRet),
      vLiq: num(val.vLiq),
    },
    dps: lerInfDps(inf.DPS),
  };
}

// ── leitura completa para o DANFSe gerado pela Aura (11/11/2026) ──
//
// Quando o ADN não entrega o PDF (503, timeout), o DANFSe é montado a
// partir do XML AUTORIZADO gravado na nota. Aqui só se LÊ o que o XML traz
// (TCInfNFSe + a DPS embutida): campo ausente fica null e não aparece no
// documento. Nada é deduzido nem completado com dado do cadastro.

const vazioANull = (v) => {
  const t = txt(v);
  if (t == null) return null;
  const s = t.trim();
  return s === '' ? null : s;
};

function lerEnderecoNac(end) {
  const e = primeiro(end);
  if (!e || typeof e !== 'object') return null;
  const nac = primeiro(e.endNac) || {};
  const ext = primeiro(e.endExt) || {};
  const r = {
    xLgr: vazioANull(e.xLgr),
    nro: vazioANull(e.nro),
    xCpl: vazioANull(e.xCpl),
    xBairro: vazioANull(e.xBairro),
    // emit/enderNac traz cMun/UF/CEP direto; toma/end traz em endNac
    cMun: vazioANull(e.cMun) || vazioANull(nac.cMun),
    UF: vazioANull(e.UF),
    CEP: vazioANull(e.CEP) || vazioANull(nac.CEP),
    cPais: vazioANull(ext.cPais),
    xCidade: vazioANull(ext.xCidade),
  };
  return Object.values(r).some((v) => v != null) ? r : null;
}

function lerPessoa(no, { enderecoEm }) {
  const p = primeiro(no);
  if (!p || typeof p !== 'object') return null;
  const r = {
    CNPJ: vazioANull(p.CNPJ),
    CPF: vazioANull(p.CPF),
    NIF: vazioANull(p.NIF),
    IM: vazioANull(p.IM),
    xNome: vazioANull(p.xNome),
    xFant: vazioANull(p.xFant),
    fone: vazioANull(p.fone),
    email: vazioANull(p.email),
    endereco: lerEnderecoNac(p[enderecoEm]),
  };
  return Object.values(r).some((v) => v != null) ? r : null;
}

/**
 * Tudo o que o DANFSe mostra, lido do XML da NFS-e autorizada.
 * Lança se o XML não tem infNFSe (igual a lerNfse).
 */
function lerDanfse(xml) {
  const doc = parser.parse(String(xml || ''));
  const nfse = doc.NFSe || {};
  const inf = primeiro(nfse.infNFSe);
  if (!inf) throw new Error('XML da NFS-e sem infNFSe');
  const id = txt(inf['@_Id']) || '';
  const m = id.match(RE_ID_NFSE);
  const valN = primeiro(inf.valores) || {};

  const dpsNo = primeiro(inf.DPS) || {};
  const infDps = primeiro(dpsNo.infDPS) || {};
  const prest = primeiro(infDps.prest) || {};
  const regTrib = primeiro(prest.regTrib) || {};
  const serv = primeiro(infDps.serv) || {};
  const locPrest = primeiro(serv.locPrest) || {};
  const cServ = primeiro(serv.cServ) || {};
  const infoCompl = primeiro(serv.infoCompl) || {};
  const valD = primeiro(infDps.valores) || {};
  const vServPrest = primeiro(valD.vServPrest) || {};
  const desc = primeiro(valD.vDescCondIncond) || {};
  const dedRed = primeiro(valD.vDedRed) || {};
  const trib = primeiro(valD.trib) || {};
  const tribMun = primeiro(trib.tribMun) || {};
  const tribFed = primeiro(trib.tribFed) || {};
  const piscofins = primeiro(tribFed.piscofins) || {};
  const totTrib = primeiro(trib.totTrib) || {};
  const vTotTrib = primeiro(totTrib.vTotTrib) || {};
  const pTotTrib = primeiro(totTrib.pTotTrib) || {};

  return {
    chaveAcesso: m ? m[1] : null,
    nNFSe: vazioANull(inf.nNFSe),
    nDFSe: vazioANull(inf.nDFSe),
    cStat: vazioANull(inf.cStat),
    dhProc: vazioANull(inf.dhProc),
    verAplic: vazioANull(inf.verAplic),
    ambGer: vazioANull(inf.ambGer),
    tpEmis: vazioANull(inf.tpEmis),
    xLocEmi: vazioANull(inf.xLocEmi),
    xLocPrestacao: vazioANull(inf.xLocPrestacao),
    cLocIncid: vazioANull(inf.cLocIncid),
    xLocIncid: vazioANull(inf.xLocIncid),
    xTribNac: vazioANull(inf.xTribNac),
    xTribMun: vazioANull(inf.xTribMun),
    xNBS: vazioANull(inf.xNBS),
    xOutInf: vazioANull(inf.xOutInf),
    emitente: lerPessoa(inf.emit, { enderecoEm: 'enderNac' }),
    valoresNfse: {
      vCalcDR: num(valN.vCalcDR),
      vCalcBM: num(valN.vCalcBM),
      vBC: num(valN.vBC),
      pAliqAplic: num(valN.pAliqAplic),
      vISSQN: num(valN.vISSQN),
      vTotalRet: num(valN.vTotalRet),
      vLiq: num(valN.vLiq),
    },
    dps: {
      tpAmb: vazioANull(infDps.tpAmb),
      dhEmi: vazioANull(infDps.dhEmi),
      serie: vazioANull(infDps.serie),
      nDPS: vazioANull(infDps.nDPS),
      dCompet: vazioANull(infDps.dCompet),
      cLocEmi: vazioANull(infDps.cLocEmi),
    },
    prestador: {
      CNPJ: vazioANull(prest.CNPJ),
      CPF: vazioANull(prest.CPF),
      IM: vazioANull(prest.IM),
      opSimpNac: vazioANull(regTrib.opSimpNac),
      regApTribSN: vazioANull(regTrib.regApTribSN),
      regEspTrib: vazioANull(regTrib.regEspTrib),
    },
    tomador: lerPessoa(infDps.toma, { enderecoEm: 'end' }),
    servico: {
      cLocPrestacao: vazioANull(locPrest.cLocPrestacao),
      cPaisPrestacao: vazioANull(locPrest.cPaisPrestacao),
      cTribNac: vazioANull(cServ.cTribNac),
      cTribMun: vazioANull(cServ.cTribMun),
      cNBS: vazioANull(cServ.cNBS),
      xDescServ: vazioANull(cServ.xDescServ),
      xInfComp: vazioANull(infoCompl.xInfComp),
    },
    valoresDps: {
      vReceb: num(vServPrest.vReceb),
      vServ: num(vServPrest.vServ),
      vDescIncond: num(desc.vDescIncond),
      vDescCond: num(desc.vDescCond),
      pDR: num(dedRed.pDR),
      vDR: num(dedRed.vDR),
      tribISSQN: vazioANull(tribMun.tribISSQN),
      tpRetISSQN: vazioANull(tribMun.tpRetISSQN),
      pAliq: num(tribMun.pAliq),
      vPis: num(piscofins.vPis),
      vCofins: num(piscofins.vCofins),
      tpRetPisCofins: vazioANull(piscofins.tpRetPisCofins),
      vRetCP: num(tribFed.vRetCP),
      vRetIRRF: num(tribFed.vRetIRRF),
      vRetCSLL: num(tribFed.vRetCSLL),
      vTotTribFed: num(vTotTrib.vTotTribFed),
      vTotTribEst: num(vTotTrib.vTotTribEst),
      vTotTribMun: num(vTotTrib.vTotTribMun),
      pTotTribFed: num(pTotTrib.pTotTribFed),
      pTotTribEst: num(pTotTrib.pTotTribEst),
      pTotTribMun: num(pTotTrib.pTotTribMun),
      pTotTribSN: num(totTrib.pTotTribSN),
    },
  };
}

/**
 * Atributo versao do elemento <DPS> (assinada ou embutida na NFS-e): "1.01",
 * "1.02" ou null. Só lê o atributo; não valida o XML.
 */
function versaoDaDps(xml) {
  const m = String(xml || '').match(/<(?:[A-Za-z_][\w.-]*:)?DPS\b[^>]*?\sversao\s*=\s*["']([^"']+)["']/);
  return m ? m[1].trim() : null;
}

// ── DANFSe v2.1 (NT 008 v1.03.01, nota autorizada no leiaute 1.02) ──
//
// Tudo o que lerDanfse lê, mais os campos do modelo v2.1: emitente da DPS,
// finalidade, destinatário, intermediário, os grupos IBSCBS da DPS (o que a
// Aura enviou) e da NFS-e (o que a Sefin calculou) e os três campos do
// Simples (regApIBSCBSSN, cAtvSN, gTribSN, vReceitaBrutaSN). Os do Simples
// ainda NÃO estão no XSD 1.02 publicado (08/12): ficam null até virem no XML.

const RE_ID_NFSE_V21 = /^NFS([0-9A-Z]{50})$/;

function lerIbscbsNfse(no) {
  const g = primeiro(no);
  if (!g || typeof g !== 'object') return null;
  const val = primeiro(g.valores) || {};
  const uf = primeiro(val.uf) || {};
  const mun = primeiro(val.mun) || {};
  const fed = primeiro(val.fed) || {};
  const tot = primeiro(g.totCIBS) || {};
  const gIBS = primeiro(tot.gIBS) || {};
  const gUF = primeiro(gIBS.gIBSUFTot) || {};
  const gMun = primeiro(gIBS.gIBSMunTot) || {};
  const gCBS = primeiro(tot.gCBS) || {};
  const gSN = primeiro(tot.gTribSN) || {};
  return {
    cLocalidadeIncid: vazioANull(g.cLocalidadeIncid),
    xLocalidadeIncid: vazioANull(g.xLocalidadeIncid),
    vBC: num(val.vBC),
    vCalcAjusteBCIBSCBS: num(val.vCalcAjusteBCIBSCBS),
    vReceitaBrutaSN: num(val.vReceitaBrutaSN),
    pIBSUF: num(uf.pIBSUF), pRedAliqUF: num(uf.pRedAliqUF), pAliqEfetUF: num(uf.pAliqEfetUF),
    pIBSMun: num(mun.pIBSMun), pRedAliqMun: num(mun.pRedAliqMun), pAliqEfetMun: num(mun.pAliqEfetMun),
    pCBS: num(fed.pCBS), pRedAliqCBS: num(fed.pRedAliqCBS), pAliqEfetCBS: num(fed.pAliqEfetCBS),
    vTotNF: num(tot.vTotNF),
    vIBSTot: num(gIBS.vIBSTot), vIBSUF: num(gUF.vIBSUF), vIBSMun: num(gMun.vIBSMun),
    vCBS: num(gCBS.vCBS),
    pIBSSN: num(gSN.pIBSSN), vIBSSN: num(gSN.vIBSSN), pCBSSN: num(gSN.pCBSSN), vCBSSN: num(gSN.vCBSSN),
  };
}

/** Leitura completa para o DANFSe v2.1. Lança se o XML não tem infNFSe. */
function lerDanfseV21(xml) {
  const base = lerDanfse(xml);
  const doc = parser.parse(String(xml || ''));
  const nfse = doc.NFSe || {};
  const inf = primeiro(nfse.infNFSe) || {};
  const dpsNo = primeiro(inf.DPS) || {};
  const infDps = primeiro(dpsNo.infDPS) || {};
  const prest = primeiro(infDps.prest) || {};
  const regTrib = primeiro(prest.regTrib) || {};
  const serv = primeiro(infDps.serv) || {};
  const cServ = primeiro(serv.cServ) || {};
  const infoCompl = primeiro(serv.infoCompl) || {};
  const valD = primeiro(infDps.valores) || {};
  const trib = primeiro(valD.trib) || {};
  const tribMun = primeiro(trib.tribMun) || {};
  const exigSusp = primeiro(tribMun.exigSusp) || {};
  const tribFed = primeiro(trib.tribFed) || {};
  const piscofins = primeiro(tribFed.piscofins) || {};
  const ajusteBC = primeiro(valD.vAjusteBC) || {};
  const valN = primeiro(inf.valores) || {};
  const ibsDps = primeiro(infDps.IBSCBS) || null;
  const ibsDpsTrib = ibsDps ? (primeiro((primeiro(ibsDps.valores) || {}).trib) || {}) : {};
  const id = txt(inf['@_Id']) || '';
  const m = id.match(RE_ID_NFSE_V21);
  return {
    ...base,
    chaveAcesso: base.chaveAcesso || (m ? m[1] : null),
    versaoNfse: vazioANull(nfse['@_versao']),
    versaoDps: vazioANull(dpsNo['@_versao']),
    verCalcIBSCBS: vazioANull(inf.verCalcIBSCBS),
    dps: {
      ...base.dps,
      tpEmit: vazioANull(infDps.tpEmit),
      finNFSe: vazioANull(infDps.finNFSe),
      indDest: vazioANull(infDps.indDest),
    },
    prestadorDps: {
      ...lerPessoa(infDps.prest, { enderecoEm: 'end' }),
      opSimpNac: vazioANull(regTrib.opSimpNac),
      regApTribSN: vazioANull(regTrib.regApTribSN),
      regApIBSCBSSN: vazioANull(regTrib.regApIBSCBSSN),
      regEspTrib: vazioANull(regTrib.regEspTrib),
    },
    destinatario: lerPessoa(infDps.dest, { enderecoEm: 'end' }),
    intermediario: lerPessoa(infDps.interm, { enderecoEm: 'end' }),
    servicoV21: {
      cAtvSN: vazioANull(cServ.cAtvSN),
      docRef: vazioANull(infoCompl.docRef),
      xPed: vazioANull(infoCompl.xPed),
      idDocTec: vazioANull(infoCompl.idDocTec),
    },
    tribMunV21: {
      cPaisResult: vazioANull(tribMun.cPaisResult),
      tpImunidade: vazioANull(tribMun.tpImunidade),
      tpSusp: vazioANull(exigSusp.tpSusp),
      nProcesso: vazioANull(exigSusp.nProcesso),
    },
    valoresV21: {
      vCalcAjusteBCISSQN: num(valN.vCalcAjusteBCISSQN),
      vAjusteBCISSQN: num(ajusteBC.vAjusteBCISSQN),
      tpBM: vazioANull(valN.tpBM),
      vCalcBM: num(valN.vCalcBM),
      cstPisCofins: vazioANull(piscofins.CST),
    },
    ibscbsDps: ibsDps ? {
      indFinal: vazioANull(ibsDps.indFinal),
      cIndOp: vazioANull(ibsDps.cIndOp),
      CST: vazioANull(ibsDpsTrib.CST),
      cClassTrib: vazioANull(ibsDpsTrib.cClassTrib),
    } : null,
    ibscbsNfse: lerIbscbsNfse(inf.IBSCBS),
  };
}

module.exports = { lerNfse, lerDps, lerDanfse, lerDanfseV21, versaoDaDps };
