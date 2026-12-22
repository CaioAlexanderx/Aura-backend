// ============================================================
// AURA. — nfseNacional/leiaute102: quem emite no leiaute 1.02 (NT 009),
// empresa a empresa — funções PURAS (lêem só o env que recebem).
//
// Entrega A (be#1281) ligava o 1.02 por AMBIENTE: NFSE_NACIONAL_LEIAUTE_102
// com 'producao_restrita' e/ou 'producao'. A entrega B (F2-1, 22/12/2026)
// põe por cima, SÓ PARA A PRODUÇÃO, uma lista de empresas:
//
//   NFSE_NACIONAL_LEIAUTE_102           ambientes com o 1.02 (como antes)
//   NFSE_NACIONAL_LEIAUTE_102_EMPRESAS  ids (uuid) das empresas que emitem
//                                       1.02 em PRODUÇÃO, separados por
//                                       vírgula, ponto e vírgula ou espaço
//   NFSE_NACIONAL_SEFIN_URL_PRODUCAO    endereço do Sefin de produção do
//                                       1.02 (hoje https://sefin.nfse.gov.br/v2)
//
// Produção usa o 1.02 numa empresa só quando as TRÊS valem: 'producao' na
// primeira chave, o id da empresa na lista e o endereço do 1.02 definido
// (condição 4 da Nina). Lista vazia = ninguém no 1.02 em produção, mesmo
// com 'producao' na primeira chave: é o padrão seguro. Tirar a empresa da
// lista (ou 'producao' da primeira chave) volta para o 1.01 na próxima
// nota, sem deploy e sem mexer em mais nada.
//
// Por que lista no env e não coluna em nfse_config: todas as chaves do
// emissor nacional são env lidas a cada chamada (liga geral, produção,
// leiaute, endereço); a troca tem de ser da equipe, com volta imediata, e
// vale para poucas lojas por pouco tempo (até a data de fim do 1.01). Uma
// coluna pediria migration, tela e auditoria para um interruptor de
// transição, e ainda poderia ser ligada sem o endereço do 1.02.
//
// Produção restrita NÃO olha a lista (como na entrega A): é o ambiente de
// testes, sem valor fiscal, e a bancada depende dele.
//
// Endereço por nota: na produção o /v2 só aceita o 1.02 (sondagem de
// 21/12), então NFSE_NACIONAL_SEFIN_URL_PRODUCAO vale só para quem está no
// 1.02 — empresa na lista ao montar a DPS, ou nota cuja DPS assinada é 1.02
// (consulta, cancelamento). As outras lojas seguem no /SefinNacional.
// ============================================================
'use strict';

const { SEFIN_CHAVE, sefinDaChave } = require('./endpoints');

const CHAVE_AMBIENTES = 'NFSE_NACIONAL_LEIAUTE_102';
const CHAVE_EMPRESAS = 'NFSE_NACIONAL_LEIAUTE_102_EMPRESAS';

const lista = (v) => String(v || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

/** Ambientes com o 1.02 ligado (NFSE_NACIONAL_LEIAUTE_102). */
function ambientesCom102(env = process.env) {
  return new Set(lista(env[CHAVE_AMBIENTES]));
}

/** Empresas com o 1.02 em produção (NFSE_NACIONAL_LEIAUTE_102_EMPRESAS). */
function empresasCom102(env = process.env) {
  return new Set(lista(env[CHAVE_EMPRESAS]));
}

/** 'producao' na chave de ambientes sem o endereço do 1.02 (condição 4 da Nina). */
function producaoSemEndereco(env = process.env) {
  return ambientesCom102(env).has('producao') && !sefinDaChave('producao', env);
}

/**
 * Esta empresa emite no 1.02 neste ambiente?
 * @param {{ ambiente: 'producao'|'producao_restrita', companyId?: string, env?: object }} p
 */
function usa102({ ambiente, companyId = null, env = process.env }) {
  const amb = ambiente === 'producao' ? 'producao' : 'producao_restrita';
  if (!ambientesCom102(env).has(amb)) return false;
  if (amb === 'producao_restrita') return true;
  if (producaoSemEndereco(env)) return false;
  return !!companyId && empresasCom102(env).has(String(companyId).trim().toLowerCase());
}

/** Situação das chaves para log e tela da equipe (sem segredo: só ids e flags). */
function situacao(env = process.env) {
  const ambientes = ambientesCom102(env);
  return {
    producao_restrita: ambientes.has('producao_restrita'),
    producao: ambientes.has('producao') && !producaoSemEndereco(env),
    producao_sem_endereco: producaoSemEndereco(env),
    empresas: [...empresasCom102(env)],
  };
}

let avisado = false;

/**
 * Avisa UMA vez (no boot) quando a chave pede o 1.02 em produção e falta o
 * endereço: nessa situação ninguém vai para o 1.02 em produção. Também avisa
 * a lista de empresas sem 'producao' na chave (não tem efeito).
 * @returns {string[]} os avisos dados (vazio se nada ou se já avisou)
 */
function avisarChavesNoBoot(env = process.env, log = console.warn) {
  if (avisado) return [];
  avisado = true;
  const avisos = [];
  if (producaoSemEndereco(env)) {
    avisos.push(`[nfse nacional] ${CHAVE_AMBIENTES} pede o leiaute 1.02 em produção, mas ${SEFIN_CHAVE.producao} não está definida `
      + '(ou não é um endereço https de sefin.nfse.gov.br). Nenhuma empresa vai para o 1.02 em produção até a chave existir.');
  }
  if (empresasCom102(env).size && !ambientesCom102(env).has('producao')) {
    avisos.push(`[nfse nacional] ${CHAVE_EMPRESAS} tem empresas, mas ${CHAVE_AMBIENTES} não inclui "producao": a lista não tem efeito.`);
  }
  avisos.forEach((a) => log(a));
  return avisos;
}

function _resetAviso() { avisado = false; }

module.exports = {
  CHAVE_AMBIENTES, CHAVE_EMPRESAS,
  ambientesCom102, empresasCom102, producaoSemEndereco, usa102, situacao, avisarChavesNoBoot, _resetAviso,
};
