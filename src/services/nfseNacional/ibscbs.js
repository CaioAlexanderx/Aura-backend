// ============================================================
// AURA. — nfseNacional/ibscbs: o grupo IBSCBS da DPS (leiaute 1.02) —
// funções PURAS.
//
// Fontes (gov.br/nfse, Documentação técnica, lidas em 21/12/2026):
//   XSD 1.02 (esquemas-xsd-producao-restrita-20261208, pasta 1.02/)
//     IBSCBS 0-1 em infDPS: indFinal 0-1, cIndOp 0-1, ...; valores 1-1 →
//     trib 1-1 → CST (3 dígitos), cClassTrib (6 dígitos), gIBSCBS 0-1.
//   Anexo I 1.02 (anexo_i-...-prodrest-v1-02-20261210), leiaute, linha 366:
//     "Para optantes do Simples Nacional, os grupos IBSCBS só serão
//     obrigatórios a partir de 2027."
//   Regras que dependem só de nós (as da Calculadora ficam com a Sefin):
//     E0959  os 3 primeiros dígitos do cClassTrib são o CST;
//     E0239  com tributação de IBS/CBS e cIndOp no domicílio do adquirente,
//            o tomador tem de ter CPF ou CNPJ e endereço nacional;
//     E0932  cIndOp de imóvel (02xxxx) exige o grupo imovel, que não
//            montamos.
//   Padrões por item: Anexo VIII v1.02.00 (anexoViiiIndOp.json) e a regra
//   fechada pela Célia em 21/12 (CST 000, cClassTrib 000001).
//   cIndOp NO BALCÃO (Célia, 21/12, art. 11 da LC 214 e art. 12 do Decreto
//   12.955): o Anexo VIII é sugestão e põe "impressão" no domicílio de quem
//   compra (100301), o que exige CPF/CNPJ e endereço (E0239). Entregue no
//   balcão, o serviço é prestado sobre bem móvel (art. 11, V → 050101) ou
//   é foto tirada na hora (art. 11, III → 030101). Esse é o padrão desses
//   itens; o 100301 só vem quando a loja marca que entregou fora.
//
// NÃO estão no 1.02 publicado e por isso NÃO saem daqui: regApIBSCBSSN,
// cAtvSN e opSimpNac 4 (Anexo VI v1.04.02, NT 009 em release futura).
// Enviados hoje, a DPS cai em E1235 (falha de esquema).
// ============================================================
'use strict';

const INDOP = require('./anexoViiiIndOp.json').cIndOp;

/** Competência a partir da qual o grupo vai para o Simples (MEI e ME/EPP). */
const IBSCBS_SIMPLES_DESDE = '2027-01-01';

/** CST e classificação padrão: tributação integral (000 / 000001). */
const CST_PADRAO = '000';
const CCLASSTRIB_PADRAO = '000001';

// cIndOp cujo local do IBS é o domicílio de quem compra (Anexo VII).
const DOMICILIO_DO_ADQUIRENTE = new Set(['010106', '100101', '100301', '100501', '130201']);

const onlyDigits = (v) => String(v == null ? '' : v).replace(/\D/g, '');

/** "130501" → "13.05" (item da lista da LC 116). */
function itemDoCTribNac(cTribNac) {
  const d = onlyDigits(cTribNac);
  return d.length >= 4 ? `${d.slice(0, 2)}.${d.slice(2, 4)}` : null;
}

/** cIndOp sugerido pelo Anexo VIII para o item; null se o item não está lá. */
function cIndOpDoItem(cTribNac) {
  const item = itemDoCTribNac(cTribNac);
  return (item && INDOP[item]) || null;
}

// Item → cIndOp quando o serviço é entregue na loja (vence o Anexo VIII).
const NO_BALCAO = Object.freeze({
  '13.05': '050101', // impressão, cópia, plotagem, encadernação, plastificação
  '13.03': '030101', // fotografia tirada na hora
  '24.01': '050101', // carimbos, placas, banners
  '14.06': '050101', // instalação e montagem
});

/**
 * cIndOp padrão do item. No balcão (padrão) vale NO_BALCAO; entregue fora,
 * o Anexo VIII. Item fora dos dois: null (vira pendência).
 */
function cIndOpPadrao(cTribNac, { entregueFora = false } = {}) {
  const item = itemDoCTribNac(cTribNac);
  if (!item) return null;
  if (!entregueFora && NO_BALCAO[item]) return NO_BALCAO[item];
  return INDOP[item] || null;
}

// Tributação pelo indicador ind_gIBSCBS da tabela de CST (IT 2025.002),
// não pelo primeiro dígito (E0859/E0860 do Anexo I). Só os CSTs cujo efeito
// na DPS de serviço está conferido; os demais (diferimento, suspensão,
// monofásico, transferência de crédito, ajustes) ficam de fora por ora.
const CST_TRIBUTADO = new Set(['000', '200']);      // ind_gIBSCBS = 1: cIndOp obrigatório (E0860)
const CST_SEM_TRIBUTACAO = new Set(['400', '410']); // isenção, imunidade/não incidência: sem cIndOp (E0859)
const tributado = (cst) => CST_TRIBUTADO.has(String(cst || ''));

// cIndOp cujo local é o endereço/domicílio do DESTINATÁRIO (Anexo VII
// v1.03.00): pedem o grupo dest, que não montamos (indDest = 0).
const LOCAL_NO_DESTINATARIO = new Set([
  '010103', '010201', '010202', '100102', '100201', '100302', '100401', '100502', '100601',
]);

/** MEI recebe o grupo só com a chave própria (NFSE_NACIONAL_IBSCBS_MEI): nunca testado na NFS-e. */
function meiComGrupo(env = process.env) {
  const v = String(env.NFSE_NACIONAL_IBSCBS_MEI || '').trim().toLowerCase();
  return v === 'true' || v === '1';
}

/** O local do IBS é o domicílio do adquirente (e a E0239 vale)? */
function localNoAdquirente(cIndOp) {
  return DOMICILIO_DO_ADQUIRENTE.has(String(cIndOp || ''));
}

/** Tomador com CPF/CNPJ e endereço nacional completo (o que a E0239 pede). */
function tomadorCompleto(t) {
  if (!t) return false;
  const doc = onlyDigits(t.doc);
  const e = t.endereco || {};
  return (doc.length === 11 || doc.length === 14)
    && /^\d{7}$/.test(onlyDigits(e.cMun || e.codigo_municipio))
    && /^\d{8}$/.test(onlyDigits(e.cep))
    && !!String(e.logradouro || '').trim() && !!String(e.numero || '').trim() && !!String(e.bairro || '').trim();
}

/**
 * O grupo vai nesta nota?
 *   - só no leiaute 1.02;
 *   - não optante: sempre (obrigatório desde a competência 01/10/2026, E0855);
 *   - Simples (MEI e ME/EPP): a partir da competência 01/01/2027, ou antes
 *     quando `forcar` (teste na produção restrita);
 *   - MEI só com a chave NFSE_NACIONAL_IBSCBS_MEI (desligada por padrão).
 */
function grupoVai({ versao, opSimpNac, dCompet, forcar = false, env = process.env }) {
  if (versao !== '1.02') return false;
  if (Number(opSimpNac) === 1) return true;
  // MEI: a NT 2026.005 proíbe o grupo na nota de venda do MEI; na NFS-e,
  // só depois dos testes 1 e 2 na produção restrita (Célia, 21/12).
  if (Number(opSimpNac) === 2 && !meiComGrupo(env)) return false;
  return forcar || String(dCompet || '') >= IBSCBS_SIMPLES_DESDE;
}

/**
 * Monta os dados do grupo para a entrada do dpsBuilder (ou null).
 * Precedência: valor explícito (nota/item) → Anexo VIII → padrão.
 */
function grupoDaNota({ versao, opSimpNac, dCompet, cTribNac, tomador, explicito = {}, forcar = false, env = process.env }) {
  if (!grupoVai({ versao, opSimpNac, dCompet, forcar, env })) return null;
  const CST = String(explicito.CST || CST_PADRAO);
  const cClassTrib = String(explicito.cClassTrib || (CST === CST_PADRAO ? CCLASSTRIB_PADRAO : ''));
  const doc = onlyDigits(tomador && tomador.doc);
  return {
    // 1 = uso ou consumo pessoal: quem compra é pessoa física ou não se identificou
    indFinal: explicito.indFinal != null ? Number(explicito.indFinal) : (doc.length === 14 ? 0 : 1),
    cIndOp: tributado(CST)
      ? String(explicito.cIndOp || cIndOpPadrao(cTribNac, { entregueFora: explicito.entregueFora === true }) || '')
      : null,
    CST,
    cClassTrib,
  };
}

/** Pendências do grupo, em português (vazia = ok). */
function validarGrupo(g, tomador) {
  if (!g) return [];
  const e = [];
  if (![0, 1].includes(Number(g.indFinal))) e.push('CBS + IBS: indicador de consumo final deve ser 0 ou 1.');
  if (!/^\d{3}$/.test(String(g.CST || ''))) e.push('CBS + IBS: o CST deve ter 3 dígitos.');
  if (!/^\d{6}$/.test(String(g.cClassTrib || ''))) e.push('CBS + IBS: a classificação tributária deve ter 6 dígitos.');
  else if (String(g.cClassTrib).slice(0, 3) !== String(g.CST)) e.push('CBS + IBS: a classificação tributária tem de começar pelo CST (E0959).');
  if (/^\d{3}$/.test(String(g.CST || '')) && !CST_TRIBUTADO.has(String(g.CST)) && !CST_SEM_TRIBUTACAO.has(String(g.CST))) {
    e.push(`CBS + IBS: o CST ${g.CST} ainda não é emitido por este emissor.`);
  } else if (tributado(g.CST)) {
    if (!/^\d{6}$/.test(String(g.cIndOp || ''))) {
      e.push('CBS + IBS: falta o indicador de operação (cIndOp) deste serviço.');
    } else if (String(g.cIndOp).startsWith('02')) {
      e.push('CBS + IBS: operação com imóvel ainda não é emitida por este emissor (E0932).');
    } else if (LOCAL_NO_DESTINATARIO.has(String(g.cIndOp))) {
      e.push('CBS + IBS: operação com local no endereço do destinatário ainda não é emitida por este emissor.');
    } else if (localNoAdquirente(g.cIndOp) && !tomadorCompleto(tomador)) {
      e.push('CBS + IBS: para este serviço o cliente precisa de CPF ou CNPJ e endereço completo (E0239).');
    }
  } else if (g.cIndOp) {
    e.push('CBS + IBS: sem tributação não vai indicador de operação (E0859).');
  }
  return e;
}

module.exports = {
  IBSCBS_SIMPLES_DESDE, CST_PADRAO, CST_TRIBUTADO, CST_SEM_TRIBUTACAO, LOCAL_NO_DESTINATARIO, meiComGrupo, CCLASSTRIB_PADRAO, DOMICILIO_DO_ADQUIRENTE,
  NO_BALCAO, itemDoCTribNac, cIndOpDoItem, cIndOpPadrao, localNoAdquirente, tomadorCompleto,
  grupoVai, grupoDaNota, validarGrupo,
};
