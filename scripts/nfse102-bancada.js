#!/usr/bin/env node
// ============================================================
// AURA. — Bancada da NFS-e Nacional no leiaute 1.02, SÓ na produção
// restrita do gov.br (tpAmb 2, sem valor fiscal).
//
// Roda DENTRO do container de produção (railway ssh), com a configuração e
// o certificado A1 já guardados de UMA empresa. O certificado e os segredos
// nunca saem do servidor: o script só imprime o resultado de cada caso.
//
// Uso:
//   node scripts/nfse102-bancada.js --empresa <uuid> [--casos 1,2,3]
//        [--tomador-empresa <uuid>] [--sem-im] [--sem-grupo] [--executar]
//
//   Sem --executar: SIMULAÇÃO. Monta cada DPS pelo fluxo da emissão, valida
//   (regras locais + XSD 1.02 oficial em schemas/, pelo xsdLite dos testes)
//   e imprime o que enviaria. Nada é gravado nem transmitido.
//   Com --executar: transmite à produção restrita e grava as notas como
//   notas de teste (tabela nfse, source_type 'teste').
//
//   --sem-im: a DPS sai SEM a Inscrição Municipal do prestador. A produção
//   restrita tem um cadastro (CNC) próprio, sem os dados complementares das
//   prefeituras: com a IM, a nota de teste volta com o E0120 ("IM do
//   prestador não deve ser informado..."), mesmo quando a mesma loja emite
//   com a IM na produção sem problema (caso real de 21/12/2026). A IM não
//   mexe no grupo IBSCBS, que é o que a bancada testa. Só a bancada usa:
//   a emissão de verdade continua mandando a IM.
//
//   --sem-grupo: o grupo IBSCBS NÃO é forçado (forcarIbscbs desligado). Ele
//   vai só quando a regra da produção manda (ibscbs.grupoVai): loja do
//   Simples ou MEI com competência antes de 01/2027 sai sem o grupo. É a
//   combinação das notas de dezembro de uma loja ligada no 1.02 em 31/12.
//   A conferência mostra se o retorno traz os totais do IBS/CBS (totCIBS).
//
// Travas (todas antes de qualquer envio):
//   * endereço SEMPRE getEndpoints('producao_restrita') + exigirProducaoRestrita
//     (host sefin.producaorestrita.nfse.gov.br, tpAmb 2); nfse_config.ambiente
//     e NFSE_NACIONAL_PRODUCAO não entram. Cada requisição HTTP passa ainda
//     por transporteSoRestrita, que recusa qualquer host fora da restrita;
//   * série de teste SERIE_TESTE (49999) com o contador teste_next_dps_number
//     (repo.reservar com serieTeste): a numeração de verdade da loja não anda;
//   * leiaute 1.02 forçado só nas notas desta execução (campo `leiaute` da
//     entrada); a chave NFSE_NACIONAL_LEIAUTE_102 e a config da loja ficam
//     como estão;
//   * nfse_config.ultimo_teste_* NÃO muda (emitirNaBancada não grava o
//     resultado do passo de teste da tela);
//   * nada do certificado, da senha, da chave privada, do XML assinado ou de
//     dado pessoal vai para a saída. Sequências longas de dígitos nas
//     mensagens do gov.br saem mascaradas.
//
// Tomadora nos casos com cliente: a PRÓPRIA Aura (--tomador-empresa ou,
// sem ele, AURA_COMPANY_ID), com CNPJ e endereço lidos de companies.
//
// Casos (especificação do Financeiro, 21/12/2026). Loja do Simples (ME/EPP).
// regApIBSCBSSN, cAtvSN e opSimpNac 4 NÃO existem no XSD 1.02 publicado e
// não são enviados.
//   1  13.05, IBS/CBS 000/000001, cIndOp 050101, sem tomador, competência 12/2026
//   2  o mesmo, competência 01/2027
//   3  13.03 (cTribNac 130301, cIndOp 030101), sem tomador, 01/2027
//   4  13.05 entregue fora (cIndOp 100301), tomador completo, 01/2027
//   5  13.05, ISSQN retido (tpRetISSQN 2, pAliq da config), 01/2027
//   6  erro de propósito: cClassTrib 200039 com CST 000 (espera recusa), 01/2027
//   7  cancelamento (leiaute 1.02) da 1ª nota autorizada desta execução
// Competência futura (01/2027 antes de 01/01/2027): o gov.br recusa
// competência depois da emissão (E0015), então o caso fica ADIADO na
// execução, sem gastar número; na simulação ele é montado com a emissão
// simulada no próprio mês.
// ============================================================
'use strict';

const path = require('path');
const crypto = require('crypto');

const nacional = require('../src/services/nfseNacional');
const endpoints = require('../src/services/nfseNacional/endpoints');
const client = require('../src/services/nfseNacional/client');
const repo = require('../src/services/nfseNacional/repo');
const { buildDps, validarEntrada, hojeBR, LEIAUTE_102, NFSE_NS } = require('../src/services/nfseNacional/dpsBuilder');
const { buildCancelamento } = require('../src/services/nfseNacional/eventoBuilder');
const { lerNfse } = require('../src/services/nfseNacional/nfseParser');
const { tomadorCompleto } = require('../src/services/nfseNacional/ibscbs');
const { resolverRegime, SERIE_TESTE } = require('../src/services/nfseNacional/config');
const { NfseNacionalError } = require('../src/services/nfseNacional/errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RE_CHAVE_102 = /^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$/; // TSChaveNFSe 1.02
const DIR_XSD = path.join(__dirname, '../schemas/NFSe_v1.02_PRODREST_20261208');
const VALOR = 10;
const MOTIVO_CANCELAMENTO = 'Nota de teste da bancada da NFS-e, sem valor fiscal.';
const TODOS = [1, 2, 3, 4, 5, 6, 7];

const onlyDigits = (v) => String(v == null ? '' : v).replace(/\D/g, '');

/** Mascara sequências longas de dígitos (CPF, CNPJ) em textos do gov.br. */
function mascarar(texto) {
  return String(texto == null ? '' : texto).replace(/\d{11,}/g, (d) => `${'*'.repeat(d.length - 4)}${d.slice(-4)}`);
}

// ── argumentos ─────────────────────────────────────────────

function lerArgs(argv) {
  const valor = (nome) => {
    const i = argv.indexOf(`--${nome}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  const erros = [];
  const empresa = valor('empresa');
  if (!empresa || !UUID_RE.test(empresa)) erros.push('--empresa <uuid> é obrigatório.');
  const tomadorEmpresa = valor('tomador-empresa');
  if (tomadorEmpresa && !UUID_RE.test(tomadorEmpresa)) erros.push('--tomador-empresa deve ser um uuid.');
  let casos = TODOS;
  const lista = valor('casos');
  if (argv.includes('--casos')) {
    casos = String(lista || '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n));
    if (!casos.length || casos.some((n) => !TODOS.includes(n))) erros.push(`--casos aceita números de ${TODOS[0]} a ${TODOS[TODOS.length - 1]}, separados por vírgula.`);
    casos = [...new Set(casos)].sort((a, b) => a - b);
  }
  return { empresa, tomadorEmpresa, casos, executar: argv.includes('--executar'), semIm: argv.includes('--sem-im'), semGrupo: argv.includes('--sem-grupo'), erros };
}

// ── competência ────────────────────────────────────────────

function ultimoDiaDoMes(mes) {
  const [a, m] = mes.split('-').map(Number);
  return `${mes}-${String(new Date(Date.UTC(a, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

/**
 * Data de competência do caso ('AAAA-MM') para emitir hoje: o próprio dia
 * no mês corrente, o último dia num mês passado, null num mês futuro.
 */
function competenciaParaHoje(mes, hoje) {
  const atual = hoje.slice(0, 7);
  if (atual === mes) return hoje;
  if (atual > mes) return ultimoDiaDoMes(mes);
  return null;
}

// ── casos ──────────────────────────────────────────────────

const semNbs = (e) => ({ ...e, servico: { ...e.servico, cNBS: null } });

function trocarCClassTrib(de, para) {
  return (xml) => {
    const alvo = `<cClassTrib>${de}</cClassTrib>`;
    if (!xml.includes(alvo)) throw new NfseNacionalError(`Caso 6: ${alvo} não está no XML montado.`, 'INVALID_INPUT');
    return xml.replace(alvo, `<cClassTrib>${para}</cClassTrib>`);
  };
}

const CASOS = {
  1: {
    descricao: '13.05, IBS/CBS 000/000001, cIndOp 050101, sem tomador, competência 12/2026',
    mes: '2026-12', ctribnac: '130501',
    esperado: { CST: '000', cClassTrib: '000001', cIndOp: '050101' },
  },
  2: {
    descricao: '13.05, IBS/CBS 000/000001, cIndOp 050101, sem tomador, competência 01/2027',
    mes: '2027-01', ctribnac: '130501',
    esperado: { CST: '000', cClassTrib: '000001', cIndOp: '050101' },
  },
  3: {
    descricao: '13.03 (cTribNac 130301), IBS/CBS 000/000001, cIndOp 030101, sem tomador, competência 01/2027',
    mes: '2027-01', ctribnac: '130301',
    esperado: { CST: '000', cClassTrib: '000001', cIndOp: '030101' },
  },
  4: {
    descricao: '13.05 entregue fora (cIndOp 100301), tomador completo (CNPJ + endereço), competência 01/2027',
    mes: '2027-01', ctribnac: '130501', tomador: true, ibscbs: { entregue_fora: true },
    esperado: { CST: '000', cClassTrib: '000001', cIndOp: '100301' },
  },
  5: {
    descricao: '13.05, ISSQN retido (tpRetISSQN 2, pAliq da config), competência 01/2027',
    // ISSQN retido exige o tomador identificado (validarEntrada): quem retém
    // é o tomador. Vai a própria Aura, como nos outros casos com cliente.
    mes: '2027-01', ctribnac: '130501', tomador: true, issRetido: true,
    esperado: { CST: '000', cClassTrib: '000001', cIndOp: '050101' },
  },
  6: {
    descricao: 'erro de propósito: cClassTrib 200039 com CST 000 (esperado: recusa), competência 01/2027',
    mes: '2027-01', ctribnac: '130501', esperaRecusa: true,
    esperado: { CST: '000', cClassTrib: '000001', cIndOp: '050101' },
    // a validação local barra (E0959) antes de montar: o fluxo monta com
    // 000001 e só o campo do caso é trocado no XML, antes da assinatura
    ajustarXml: trocarCClassTrib('000001', '200039'),
    campoAlterado: { cClassTrib: '200039' },
  },
  7: {
    descricao: 'cancelamento (evento 101101, leiaute 1.02) da 1ª nota autorizada desta execução',
    cancelamento: true,
  },
};

function notaDoCaso(n, caso, { dCompet, tomadora }) {
  return {
    descricao: `NOTA DE TESTE - SEM VALOR FISCAL. Bancada NFS-e leiaute 1.02, caso ${n}.`,
    valor: VALOR,
    competencia: dCompet,
    ctribnac: caso.ctribnac,
    ...(caso.tomador ? { tomador: tomadora } : {}),
    ...(caso.issRetido ? { iss_retido: true } : {}),
    ...(caso.ibscbs ? { ibscbs: caso.ibscbs } : {}),
  };
}

/** NBS padrão da loja é do serviço padrão: noutro cTribNac ele não vai. */
const semIm = (e) => ({ ...e, prestador: { ...e.prestador, im: null } });

function ajusteDeEntrada(caso, config, opcoes = {}) {
  const ajustes = [];
  if (String(config.ctribnac_padrao || '') !== caso.ctribnac) ajustes.push(semNbs);
  if (opcoes.semIm) ajustes.push(semIm);
  return ajustes.length ? (e) => ajustes.reduce((acc, f) => f(acc), e) : null;
}

function divergenciasDoGrupo(g, esperado) {
  if (!g) return ['o fluxo não montou o grupo IBSCBS'];
  return Object.keys(esperado)
    .filter((k) => String(g[k] == null ? '' : g[k]) !== esperado[k])
    .map((k) => `${k} ${g[k] == null ? 'vazio' : g[k]} (pedido ${esperado[k]})`);
}

// ── tomadora (a própria Aura) ──────────────────────────────

async function carregarTomadora(db, id, cnpjEmitente, deps) {
  if (!id) return { erro: 'sem tomadora: passe --tomador-empresa <uuid> (ou configure AURA_COMPANY_ID no servidor).' };
  const { rows } = await db.query('SELECT * FROM companies WHERE id = $1', [id]);
  const c = rows && rows[0];
  if (!c) return { erro: 'empresa tomadora não encontrada.' };
  const cnpj = onlyDigits(c.cnpj);
  if (cnpj.length !== 14) return { erro: 'a empresa tomadora não tem CNPJ no cadastro.' };
  if (cnpj === onlyDigits(cnpjEmitente)) return { erro: 'a tomadora é a própria empresa emitente: use --tomador-empresa com outra empresa.' };
  let cMun = onlyDigits(c.ibge_code);
  if (!/^\d{7}$/.test(cMun)) {
    try {
      const { rows: cfg } = await db.query('SELECT municipio_ibge FROM nfse_config WHERE company_id = $1', [id]);
      cMun = onlyDigits(cfg && cfg[0] && cfg[0].municipio_ibge);
    } catch (_) { cMun = ''; }
  }
  if (!/^\d{7}$/.test(cMun) && deps.ibgePeloCep) {
    const r = await deps.ibgePeloCep(c.address_zip);
    cMun = r ? r.ibge : '';
  }
  const tomador = {
    doc: cnpj,
    nome: c.legal_name || c.trade_name,
    endereco: {
      cMun, cep: onlyDigits(c.address_zip), logradouro: c.address_street, numero: c.address_number,
      bairro: c.address_district || c.neighborhood, complemento: c.address_complement || null,
    },
  };
  if (!tomador.nome || !tomadorCompleto(tomador)) {
    return { erro: 'o cadastro da tomadora não tem endereço completo (município IBGE, CEP, logradouro, número e bairro).' };
  }
  return { tomador };
}

// ── conferência da nota autorizada ─────────────────────────

function valorDaTag(xml, nome) {
  const m = new RegExp(`<(?:[A-Za-z0-9_]+:)?${nome}(?:\\s[^>]*)?>([^<]*)</`).exec(xml);
  return m ? m[1].trim() : null;
}

function formato(s) {
  if (/^[0-9]+$/.test(s)) return 'só dígitos';
  if (/^[0-9A-Z]+$/.test(s)) return 'alfanumérico';
  return 'fora do padrão';
}

/**
 * Campos de conferência pedidos pelo Financeiro: gTribSN (pCBSSN, pIBSSN),
 * vReceitaBrutaSN e o tamanho/formato do identificador da nota.
 */
function conferenciaDaNota(xmlNfse, chave) {
  const xml = String(xmlNfse || '');
  const id = (/<(?:[A-Za-z0-9_]+:)?infNFSe\b[^>]*\bId="([^"]+)"/.exec(xml) || [])[1] || null;
  let nNFSe = null;
  try { nNFSe = lerNfse(xml).nNFSe; } catch (_) { /* ilegível */ }
  return {
    gTribSN: /<(?:[A-Za-z0-9_]+:)?gTribSN[\s/>]/.test(xml),
    pCBSSN: valorDaTag(xml, 'pCBSSN'),
    pIBSSN: valorDaTag(xml, 'pIBSSN'),
    vReceitaBrutaSN: valorDaTag(xml, 'vReceitaBrutaSN'),
    // totais do IBS/CBS que a Sefin devolve (presentes mesmo sem o grupo na DPS?)
    totCIBS: /<(?:[A-Za-z0-9_]+:)?totCIBS[\s/>]/.test(xml),
    vTotNF: valorDaTag(xml, 'vTotNF'),
    vCBS: valorDaTag(xml, 'vCBS'),
    vIBSTot: valorDaTag(xml, 'vIBSTot'),
    identificador: id ? { tamanho: id.length, prefixo: id.slice(0, 3), formato: formato(id.slice(3)) } : null,
    chave: chave ? { tamanho: String(chave).length, formato: formato(String(chave)), tschave102: RE_CHAVE_102.test(String(chave)) } : null,
    nNFSe: nNFSe ? { tamanho: String(nNFSe).length } : null,
  };
}

// ── XSD 1.02 ───────────────────────────────────────────────

function carregarXsd() {
  try {
    // tests/helpers vai junto no deploy (Nixpacks copia o repositório)
    const { createValidator } = require('../tests/helpers/xsdLite');
    return {
      dps: createValidator(DIR_XSD, ['tiposSimples_v1.02.xsd', 'tiposComplexos_v1.02.xsd', 'DPS_v1.02.xsd']),
      evento: createValidator(DIR_XSD, ['tiposSimples_v1.02.xsd', 'tiposEventos_v1.02.xsd', 'pedRegEvento_v1.02.xsd']),
    };
  } catch (err) {
    return null;
  }
}

/** Transporte que só deixa sair requisição para a produção restrita. */
function transporteSoRestrita(base) {
  return (req) => {
    if (!endpoints.urlDaProducaoRestrita(req && req.url)) {
      let host = '?';
      try { host = new URL(req.url).hostname; } catch (_) { /* sem host */ }
      throw new Error(`bancada: requisição para fora da produção restrita recusada (${host})`);
    }
    return base(req);
  };
}

// ── impressão ──────────────────────────────────────────────

function linhasDoGrupo(g) {
  if (!g) return 'sem grupo IBSCBS';
  return `indFinal ${g.indFinal}, cIndOp ${g.cIndOp || '-'}, CST ${g.CST}, cClassTrib ${g.cClassTrib}`;
}

function linhasDaConferencia(c) {
  const out = [];
  out.push(`   Conferência: gTribSN ${c.gTribSN ? 'presente' : 'ausente'}; pCBSSN ${c.pCBSSN || '-'}; pIBSSN ${c.pIBSSN || '-'}; vReceitaBrutaSN ${c.vReceitaBrutaSN || '-'}`);
  out.push(`   Totais IBS/CBS no retorno: totCIBS ${c.totCIBS ? 'presente' : 'ausente'}; vTotNF ${c.vTotNF || '-'}; vCBS ${c.vCBS || '-'}; vIBSTot ${c.vIBSTot || '-'}`);
  out.push(`   Identificador: ${c.identificador ? `${c.identificador.tamanho} caracteres, "${c.identificador.prefixo}" + ${c.identificador.formato}` : 'não lido'}`
    + `; chave ${c.chave ? `${c.chave.tamanho} caracteres, ${c.chave.formato}, TSChaveNFSe 1.02 ${c.chave.tschave102 ? 'ok' : 'NÃO confere'}` : '-'}`
    + `; nNFSe ${c.nNFSe ? `${c.nNFSe.tamanho} dígitos` : '-'}`);
  return out;
}

function linhasDosErros(erros) {
  return (Array.isArray(erros) ? erros : []).filter(Boolean).map((e) => (typeof e === 'string'
    ? `   - ${mascarar(e)}`
    : `   - ${[e.codigo, e.descricao, e.complemento].filter(Boolean).map(mascarar).join(' - ')}`));
}

// ── a bancada ──────────────────────────────────────────────

/**
 * @param {{ empresa, casos, executar, tomadorEmpresa }} opcoes
 * @param {{ db, log?, agora?, transport?, ibgePeloCep?, env? }} deps
 * @returns {{ abortado?: string, resultados: object[] }}
 */
async function executarBancada(opcoes, deps) {
  const log = deps.log || ((s) => console.log(s));
  const agora = deps.agora || (() => new Date());
  const env = deps.env || process.env;
  const { db } = deps;
  const resultados = [];
  const abortar = (motivo) => {
    log(`ABORTADO: ${motivo}`);
    return { abortado: motivo, resultados };
  };

  log(`Bancada NFS-e 1.02 — ${opcoes.executar ? 'EXECUÇÃO (transmite à produção restrita)' : 'SIMULAÇÃO (nada é gravado nem transmitido)'}`);
  log(`Empresa: ${opcoes.empresa} · casos ${opcoes.casos.join(', ')}`);

  // 1. endereço: SEMPRE a produção restrita, conferida aqui e de novo no envio
  let ep;
  try {
    ep = endpoints.exigirProducaoRestrita(endpoints.getEndpoints('producao_restrita'));
  } catch (err) {
    return abortar(err.message);
  }
  log(`Ambiente: produção restrita (tpAmb ${ep.tpAmb}), host ${new URL(ep.sefin).hostname}; leiaute ${LEIAUTE_102} forçado; série ${SERIE_TESTE}`);

  // 2. empresa e configuração
  const { config, company } = await repo.carregarContexto(db, opcoes.empresa);
  if (!config) return abortar('a empresa não tem nfse_config.');
  if (!company || onlyDigits(company.cnpj).length !== 14) return abortar('a empresa não tem CNPJ no cadastro.');
  const { opSimpNac } = resolverRegime(config);
  if (opSimpNac !== 3) return abortar(`a bancada é para loja ME/EPP do Simples (opSimpNac 3); esta está com opSimpNac ${opSimpNac == null ? 'vazio' : opSimpNac}.`);
  log(`Config: cTribNac padrão ${config.ctribnac_padrao || '-'}, alíquota do ISSQN retido ${config.aliquota_iss_retencao_sn != null ? config.aliquota_iss_retencao_sn : 'não preenchida'}, próximo nº de teste ${config.teste_next_dps_number || 1}`);
  if (opcoes.semIm) log('Inscrição Municipal do prestador: fora da DPS (--sem-im; o cadastro da produção restrita não tem os dados da prefeitura, E0120).');
  if (opcoes.semGrupo) log('Grupo IBSCBS: não forçado (--sem-grupo); vai só se a regra da produção mandar (ibscbs.grupoVai).');

  if (opcoes.executar && !endpoints.nacionalHabilitado()) return abortar('NFSE_NACIONAL_ENABLED está desligada neste servidor.');
  // só o resultado da conferência; nada do certificado vai para a saída
  const cert = await nacional.conferirCertificado(db, opcoes.empresa, company.cnpj);
  if (!cert.ok && opcoes.executar) return abortar(`certificado: ${mascarar(cert.mensagem)}`);
  log(cert.ok ? 'Certificado A1: abre, está no prazo e é do CNPJ da empresa.' : `AVISO — certificado: ${mascarar(cert.mensagem)}`);

  const xsd = carregarXsd();
  if (!xsd) log('AVISO: validador XSD (tests/helpers/xsdLite) indisponível; segue só com a validação local.');

  // 3. tomadora, só se algum caso pede
  const precisaTomadora = opcoes.casos.some((n) => CASOS[n].tomador);
  let tomadora = null;
  let erroTomadora = null;
  if (precisaTomadora) {
    const id = opcoes.tomadorEmpresa || String(env.AURA_COMPANY_ID || '').trim() || null;
    const t = await carregarTomadora(db, id, company.cnpj, deps);
    tomadora = t.tomador || null;
    erroTomadora = t.erro || null;
    log(tomadora ? 'Tomadora: a Aura (CNPJ e endereço completo do cadastro).' : `Tomadora: indisponível — ${erroTomadora}`);
  }

  const transport = transporteSoRestrita(deps.transport || client.httpsRequest);
  const ctx = { transport, now: agora }; // o mesmo relógio da montagem e da emissão
  const runId = `${agora().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const hoje = hojeBR(agora());
  let previsto = Number(config.teste_next_dps_number) || 1;
  let primeiraAutorizada = null;

  for (const n of opcoes.casos) {
    const caso = CASOS[n];
    const r = { caso: n, descricao: caso.descricao };
    resultados.push(r);
    log('');
    log(`── Caso ${n} — ${caso.descricao}`);

    if (caso.cancelamento) {
      await casoCancelamento({ r, opcoes, company, ep, xsd, primeiraAutorizada, db, ctx, agora, log });
      continue;
    }
    if (caso.tomador && !tomadora) {
      Object.assign(r, { status: 'nao_montado', motivo: erroTomadora });
      log(`   Não montado: ${erroTomadora}`);
      continue;
    }

    // competência: futura não sai na execução (E0015); a simulação monta no mês
    let dCompet = competenciaParaHoje(caso.mes, hoje);
    let dhEmi = agora();
    let simulada = false;
    if (!dCompet) {
      if (opcoes.executar) {
        Object.assign(r, { status: 'adiado', motivo: `competência ${caso.mes} só pode ser emitida a partir de ${caso.mes}-01 (E0015)` });
        log(`   Adiado: a competência ${caso.mes.slice(5)}/${caso.mes.slice(0, 4)} só pode ser emitida a partir de ${caso.mes}-01 (o gov.br recusa competência depois da emissão, E0015). Nenhum número gasto.`);
        continue;
      }
      dCompet = `${caso.mes}-01`;
      dhEmi = new Date(`${caso.mes}-01T15:00:00Z`);
      simulada = true;
    }

    // monta pelo fluxo da emissão
    const nota = notaDoCaso(n, caso, { dCompet, tomadora });
    const ajustarEntrada = ajusteDeEntrada(caso, config, opcoes);
    let entrada;
    try {
      entrada = nacional.montarEntradaDaBancada({ nota, config, company, dhEmi, leiaute: LEIAUTE_102, forcarIbscbs: !opcoes.semGrupo, ajustarEntrada });
    } catch (err) {
      Object.assign(r, { status: 'nao_montado', motivo: err.message });
      log(`   Não montado: ${mascarar(err.message)}`);
      continue;
    }
    const v = entrada.valores;
    log(`   DPS: leiaute 1.02, tpAmb ${entrada.tpAmb}, série ${SERIE_TESTE}, nº ${opcoes.executar ? 'do contador de teste' : `previsto ${previsto}`}, competência ${entrada.dCompet}${simulada ? ` (emissão simulada em ${caso.mes})` : ''}`);
    log(`   Serviço: cTribNac ${entrada.servico.cTribNac}, cNBS ${entrada.servico.cNBS ? 'sim' : 'não'}, vServ ${Number(v.vServ).toFixed(2)}, ISSQN ${Number(v.tpRetISSQN) === 2 ? `retido (pAliq ${v.pAliq != null ? Number(v.pAliq).toFixed(2) : '-'})` : 'não retido'}`);
    log(`   Tomador: ${entrada.tomador ? 'CNPJ e endereço completo (a Aura)' : 'nenhum'}`);
    log(`   IBSCBS: ${linhasDoGrupo(entrada.ibscbs)}`);
    r.ibscbs = entrada.ibscbs || null;

    // --sem-grupo: o grupo segue a regra da produção, então não há "esperado"
    // a comparar; a ausência do grupo é justamente o que se quer testar.
    const div = opcoes.semGrupo ? [] : divergenciasDoGrupo(entrada.ibscbs, caso.esperado);
    if (div.length) {
      Object.assign(r, { status: 'divergente', motivo: div.join('; ') });
      log(`   Não enviado: o fluxo montou diferente do pedido — ${div.join('; ')}`);
      continue;
    }
    const errosLocais = validarEntrada(entrada, { semNumero: true, tecnico: true });
    if (errosLocais.length) {
      Object.assign(r, { status: 'nao_montado', motivo: errosLocais.join(' ') });
      log('   Não montado (validação local):');
      linhasDosErros(errosLocais).forEach((l) => log(l));
      continue;
    }
    if (caso.campoAlterado) {
      const alterada = { ...entrada, ibscbs: { ...entrada.ibscbs, ...caso.campoAlterado } };
      const barraria = validarEntrada(alterada, { semNumero: true, tecnico: true });
      log(`   Campo alterado no XML: ${Object.entries(caso.campoAlterado).map(([k, x]) => `${k} ${x}`).join(', ')}`
        + `${barraria.length ? ` (a Aura barraria: ${barraria.join(' ')})` : ''}`);
    }

    // XSD 1.02 com o número previsto (o número não muda a validade)
    try {
      let { xml } = buildDps({ ...entrada, serie: SERIE_TESTE, nDPS: String(previsto) });
      if (caso.ajustarXml) xml = caso.ajustarXml(xml);
      const errosXsd = xsd ? xsd.dps.validate(xml, { rootNamespace: NFSE_NS }) : null;
      r.xsd = errosXsd;
      if (errosXsd && errosXsd.length) {
        Object.assign(r, { status: 'xsd_invalido', motivo: errosXsd.join(' | ') });
        log(`   XSD 1.02: ${errosXsd.length} erro(s) — não enviado`);
        errosXsd.slice(0, 10).forEach((e) => log(`   - ${mascarar(e)}`));
        continue;
      }
      log(`   XSD 1.02: ${errosXsd ? 'ok' : 'não conferido'}`);
    } catch (err) {
      Object.assign(r, { status: 'nao_montado', motivo: err.message });
      log(`   Não montado: ${mascarar(err.message)}`);
      continue;
    }

    if (!opcoes.executar) {
      previsto += 1;
      r.status = 'simulado';
      log('   Simulação: nada transmitido.');
      continue;
    }

    // execução: reserva na série de teste, assina, transmite e grava
    let res;
    try {
      res = await nacional.emitirNaBancada(db, {
        companyId: opcoes.empresa, idempotencyKey: `${runId}-c${n}`, nota,
        leiaute: LEIAUTE_102, forcarIbscbs: !opcoes.semGrupo, ajustarEntrada, ajustarXml: caso.ajustarXml || null,
      }, ctx);
    } catch (err) {
      Object.assign(r, { status: 'erro', motivo: err.message, codigo: err.code || null });
      log(`   Erro${err.code ? ` (${err.code})` : ''}: ${mascarar(err.message)}`);
      if (Array.isArray(err.details)) linhasDosErros(err.details).forEach((l) => log(l));
      continue;
    }
    const row = (res.nota && await repo.buscarPorId(db, opcoes.empresa, res.nota.id)) || res.nota || {};
    Object.assign(r, { status: res.aguardando ? 'aguardando' : row.status, nfseId: row.id, serie: row.dps_serie, numero: row.dps_number });
    log(`   Nota: série ${row.dps_serie} nº ${row.dps_number} — ${res.aguardando ? 'SEM CONFIRMAÇÃO do gov.br (pendente; consultar depois)' : row.status}`);
    if (row.status === 'autorizada') {
      let cStat = null;
      try { cStat = lerNfse(row.xml_nfse).cStat; } catch (_) { /* ilegível */ }
      r.cStat = cStat;
      r.chave = row.chave_acesso;
      log(`   cStat: ${cStat || '-'}`);
      log(`   Chave de acesso: ${row.chave_acesso}`);
      r.conferencia = conferenciaDaNota(row.xml_nfse, row.chave_acesso);
      linhasDaConferencia(r.conferencia).forEach((l) => log(l));
      if (!primeiraAutorizada) primeiraAutorizada = { nfseId: row.id, chave: row.chave_acesso, caso: n };
    } else {
      r.erros = row.error_codes || null;
      log('   Resposta do gov.br:');
      const linhas = linhasDosErros(row.error_codes);
      (linhas.length ? linhas : [`   - ${mascarar(row.rejection_reason || 'sem detalhe')}`]).forEach((l) => log(l));
    }
    if (caso.esperaRecusa) {
      log(`   Esperado: recusa — ${row.status === 'rejeitada' ? 'confere' : 'NÃO confere'}`);
    }
  }

  log('');
  log('Resumo:');
  resultados.forEach((x) => log(`   caso ${x.caso}: ${x.status}${x.codigo ? ` (${x.codigo})` : ''}`));
  return { resultados };
}

async function casoCancelamento({ r, opcoes, company, ep, xsd, primeiraAutorizada, db, ctx, agora, log }) {
  // o pedido de evento 1.02 é validado no XSD antes de qualquer envio
  const chave = opcoes.executar ? (primeiraAutorizada && primeiraAutorizada.chave) : '0'.repeat(50);
  if (!chave) {
    Object.assign(r, { status: 'nao_montado', motivo: 'nenhuma nota autorizada nesta execução para cancelar' });
    log('   Não montado: nenhuma nota autorizada nesta execução para cancelar.');
    return;
  }
  try {
    const ev = buildCancelamento({
      tpAmb: ep.tpAmb, chave, cnpjAutor: company.cnpj, cMotivo: 9, xMotivo: MOTIVO_CANCELAMENTO,
      dhEvento: agora(), versao: '1.02',
    });
    const errosXsd = xsd ? xsd.evento.validate(ev.xml, { rootNamespace: NFSE_NS }) : null;
    r.xsd = errosXsd;
    if (errosXsd && errosXsd.length) {
      Object.assign(r, { status: 'xsd_invalido', motivo: errosXsd.join(' | ') });
      log(`   XSD 1.02 do evento: ${errosXsd.length} erro(s) — não enviado`);
      errosXsd.slice(0, 10).forEach((e) => log(`   - ${mascarar(e)}`));
      return;
    }
    log(`   Evento 101101 versao 1.02, tpAmb ${ep.tpAmb}; XSD 1.02: ${errosXsd ? 'ok' : 'não conferido'}`);
  } catch (err) {
    Object.assign(r, { status: 'nao_montado', motivo: err.message });
    log(`   Não montado: ${mascarar(err.message)}`);
    return;
  }
  if (!opcoes.executar) {
    r.status = 'simulado';
    log('   Simulação: cancelaria a 1ª nota autorizada desta execução. Nada transmitido.');
    return;
  }
  log(`   Cancelando a nota do caso ${primeiraAutorizada.caso} (chave ${primeiraAutorizada.chave})`);
  try {
    const c = await nacional.cancelarNaBancada(db, {
      companyId: opcoes.empresa, nfseId: primeiraAutorizada.nfseId, xMotivo: MOTIVO_CANCELAMENTO, leiaute: LEIAUTE_102,
    }, ctx);
    r.status = c.nota ? c.nota.status : 'cancelada';
    log(`   Resultado: ${r.status}${c.replay ? ' (já estava cancelada)' : ''}`);
  } catch (err) {
    Object.assign(r, { status: 'erro', motivo: err.message, codigo: err.code || null });
    log(`   Recusado${err.code ? ` (${err.code})` : ''}: ${mascarar(err.message)}`);
    if (Array.isArray(err.details)) linhasDosErros(err.details).forEach((l) => log(l));
  }
}

async function main() {
  const opcoes = lerArgs(process.argv.slice(2));
  if (opcoes.erros.length) {
    console.error(opcoes.erros.join('\n'));
    console.error('Uso: node scripts/nfse102-bancada.js --empresa <uuid> [--casos 1,2,3] [--tomador-empresa <uuid>] [--sem-im] [--sem-grupo] [--executar]');
    process.exit(1);
  }
  const db = require('../src/config/database');
  const { ibgePeloCep } = require('../src/services/ibgePeloCep');
  let codigo = 0;
  try {
    const r = await executarBancada(opcoes, { db, ibgePeloCep });
    if (r.abortado) codigo = 1;
  } catch (err) {
    console.error(`Falha: ${mascarar(err.message)}`);
    codigo = 1;
  } finally {
    try { await db.end(); } catch (_) { /* noop */ }
  }
  process.exit(codigo);
}

if (require.main === module) main();

module.exports = {
  executarBancada, lerArgs, competenciaParaHoje, conferenciaDaNota, transporteSoRestrita, mascarar, CASOS,
};
