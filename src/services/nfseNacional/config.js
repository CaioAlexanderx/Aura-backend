// ============================================================
// AURA. — nfseNacional/config: regras da configuração por empresa
// (nfse_config, colunas da migration 429) — funções PURAS.
//
// Uma empresa está APTA a emitir pelo emissor nacional só com:
//   - certificado A1 válido em company_certificates (o MESMO cofre da
//     NFC-e própria — não existe "segundo certificado" para a NFS-e);
//   - CNPJ válido no cadastro da empresa;
//   - código IBGE do município emissor (7 dígitos);
//   - código de tributação nacional padrão (cTribNac, 6 dígitos);
//   - situação no Simples definida; para ME/EPP também o percentual
//     aproximado de tributos do Simples (pTotTribSN), que o leiaute
//     obriga em totTrib (E0712: ME/EPP não pode usar indTotTrib).
// Inscrição municipal é OPCIONAL (a API nacional não exige; o Sefin cobra
// só quando o município tem cadastro complementar no CNC — E0116).
// ============================================================
'use strict';

const { isValidCnpj } = require('../../utils/cpfCnpj');
const { cnpjDoCn } = require('../sefazSp/certCnpj');
const { normalizarSerie } = require('./dpsBuilder');
const { normalizarAliquotaIss } = require('../camposNfseDoItem');
const { mensagemDpsNumeroJaUsado, DPS_NUMERO_JA_USADO } = require('./errors');

const onlyDigits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const temTexto = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Situação no Simples (opSimpNac 1/2/3) e regime de apuração.
 * Coluna explícita (nfse_config.op_simp_nac) primeiro; vazia, deduz do
 * cadastro da empresa (companies.tax_regime, o regime da Receita). O
 * regime_tributario da configuração não é mais lido (22/12/2026): podia
 * divergir do cadastro (loja MEI com 'simples_nacional' ali) e, com a coluna
 * vazia, a nota do MEI sairia como ME/EPP. Sem nenhum dos dois, vale o
 * optante antigo; sem ele, ME/EPP.
 * @param {object} config  linha de nfse_config
 * @param {object} [company] linha de companies (tax_regime)
 */
function resolverRegime(config = {}, company = null) {
  let op = config.op_simp_nac != null ? Number(config.op_simp_nac) : null;
  if (!op) op = opSimpNacDoRegime(company && company.tax_regime);
  if (!op) op = config.optante_simples_nacional === false ? 1 : 3;
  let regAp = config.reg_ap_trib_sn != null ? Number(config.reg_ap_trib_sn) : null;
  if (op === 3 && !regAp) regAp = 1;
  if (op !== 3) regAp = null;
  const regEsp = config.reg_esp_trib != null ? Number(config.reg_esp_trib) : 0;
  return { opSimpNac: op, regApTribSN: regAp, regEspTrib: regEsp };
}

/**
 * @param {{ config, company, certInfo, now? }} p — certInfo = getCertificateInfo (sem segredo)
 * @returns {{ apta: boolean, pendencias: string[] }}
 */
function avaliarAptidao({ config, company, certInfo, now = new Date(), producaoLiberada = false }) {
  return {
    ...avaliarPendencias({ config, company, certInfo, now }),
    ...avaliarPassos({ config, company, certInfo, now, producaoLiberada }),
  };
}

/** apta + pendências em texto (o contrato de sempre; emitir() depende dele). */
function avaliarPendencias({ config, company, certInfo, now }) {
  const pend = [];
  if (!config) return { apta: false, pendencias: ['Configuração de NFS-e não cadastrada.'] };
  if (config.provider !== 'nacional') pend.push('O emissor configurado não é o nacional.');
  if (!config.is_active) pend.push('A emissão de NFS-e está desativada nesta empresa.');

  const cnpj = onlyDigits(company && company.cnpj);
  if (!isValidCnpj(cnpj)) pend.push('CNPJ da empresa ausente ou inválido no cadastro.');

  if (!certInfo) {
    pend.push('Certificado digital A1 não enviado (Configurações > Nota Fiscal).');
  } else {
    if (certInfo.not_after && new Date(certInfo.not_after) <= now) pend.push('Certificado digital A1 vencido.');
    const doCert = cnpjDoCn(certInfo.subject_cn);
    if (doCert && cnpj && doCert !== cnpj) pend.push('O certificado A1 é de outro CNPJ.');
  }

  if (!/^\d{7}$/.test(onlyDigits(config.municipio_ibge))) pend.push('Código IBGE do município emissor (7 dígitos) não configurado.');
  if (!/^\d{6}$/.test(String(config.ctribnac_padrao || ''))) pend.push('Código de tributação nacional padrão (6 dígitos) não configurado.');

  const serie = normalizarSerie(config.serie || '1');
  if (!serie || Number(serie) < 1 || Number(serie) > 49999) pend.push('Série da DPS fora da faixa 1–49999.');

  const { opSimpNac } = resolverRegime(config, company);
  if (opSimpNac === 3) {
    const p = Number(config.p_tot_trib_sn);
    if (config.p_tot_trib_sn == null || !Number.isFinite(p) || p < 0 || p >= 100) {
      pend.push('Percentual aproximado de tributos do Simples (pTotTribSN) não configurado.');
    }
  }
  return { apta: pend.length === 0, pendencias: pend };
}

// ── série respondida antes da primeira nota de verdade (11/11/2026) ──

/**
 * Incidente de 10/11/2026: a loja já emitia NFS-e pela prefeitura na série
 * 1, a Aura mandou a DPS série 1 nº 1 e o número já era de outra nota. A
 * primeira nota de verdade (ambiente de produção) só sai depois que a loja
 * respondeu ao passo da série: "Já emite NFS-e por outro emissor?".
 *
 * Contam como resposta:
 *   - outro_emissor preenchido (true ou false, migration 443);
 *   - a loja já tem nota de produção autorizada PELA AURA (conferida com a
 *     DPS que a Aura assinou — a nota adotada de outro emissor não conta);
 *   - série trocada depois do conflito: a loja confirmou a série
 *     (serie_confirmada_em) e ela já não é a série de uma nota de produção
 *     que a Aura mandou antes. É o caso da loja do incidente, que passou
 *     para a série 3 por decisão do dono, sem responder a pergunta nova.
 *
 * Nota de teste (produção restrita) nunca entra aqui: ela tem série própria.
 * @param {{ config, historico }} p — historico = { notaDaAura: boolean, series: string[] }
 *   (notas de produção da loja, sem as de teste; montado pelo orquestrador)
 * @returns {string|null} a pendência em texto, ou null quando pode emitir
 */
function pendenciaDaSerieAntesDaPrimeiraNota({ config, historico }) {
  const cfg = config || {};
  if (cfg.outro_emissor === true || cfg.outro_emissor === false) return null;
  const h = historico || {};
  if (h.notaDaAura) return null;
  const serie = normalizarSerie(cfg.serie || '1');
  const trocouDeSerie = (h.series || []).some((s) => normalizarSerie(s) && normalizarSerie(s) !== serie);
  if (cfg.serie_confirmada_em && trocouDeSerie) return null;
  return MSG_SERIE_ANTES_DA_PRIMEIRA_NOTA;
}

const MSG_SERIE_ANTES_DA_PRIMEIRA_NOTA = 'Falta só uma resposta antes da primeira NFS-e de verdade: '
  + 'conte se a loja já emite NFS-e por outro emissor (o site ou o app do gov.br, a prefeitura ou outro sistema). '
  + 'É rapidinho: em Notas fiscais > "Pronto para emitir NFS-e?", no passo da Série da DPS. '
  + 'Assim a numeração da Aura não repete a de lá. Nada foi enviado.';

// ── passo a passo da tela "Pronto para emitir NFS-e?" (migration 441) ──

/** Ordem dos passos na tela. As chaves são o contrato com o app. */
const PASSOS = ['certificado', 'prefeitura', 'dados_fiscais', 'codigo_padrao', 'serie', 'teste', 'ligar'];

/**
 * Avisos do Sistema Nacional que dependem de um cadastro que só a prefeitura
 * faz: E0084 (CNPJ sem estabelecimento no município / fora do CNC), E0116
 * (Inscrição Municipal exigida pelo cadastro complementar), E0120
 * (Inscrição Municipal informada sem cadastro no CNC).
 *
 * 23/11/2026 (Bahia): E0039 — "O município emissor informado na DPS deve
 * estar parametrizado para utilizar os emissores públicos nacionais". A
 * cidade compartilha as notas com o Ambiente Nacional, mas emite pelo
 * sistema próprio (planilha oficial de adesões, gov.br/nfse, 10/11/2026:
 * na Bahia, 230 de 417 municípios, entre eles Salvador, Feira de Santana,
 * Vitória da Conquista e Camaçari). Exceções do Anexo I: MEI sempre; ME/EPP
 * apurando pelo Simples (regApTribSN 1) com competência a partir de
 * 01/11/2026 — na produção restrita desde a NT 009 (20/10/2026); na
 * produção, o Anexo I v1.01-20260209 só traz a do MEI, e a NT 009 entra em
 * produção em 01/12/2026. Também é coisa da cidade, não da loja: a nota de
 * verdade voltaria com o mesmo aviso, então nunca libera o "Ligar".
 */
const CODIGOS_PREFEITURA = new Set(['E0084', 'E0116', 'E0120', 'E0039']);

/**
 * Rejeições que só acontecem no ambiente de testes do gov.br (produção
 * restrita), nunca por erro da loja. Quando a nota de teste volta SÓ com
 * códigos desta lista, o teste conta como pronto, com aviso, e "Ligar" fica
 * liberado. Qualquer outro código junto mantém o bloqueio.
 *
 *   E0312 — "O código de tributação nacional informado não está
 *           administrado pelo município de incidência do ISSQN na data de
 *           competência". Caso real de 10/11/2026: loja de São Paulo
 *           capital (IBGE 3550308, ME/EPP) com o cTribNac 130501; as notas
 *           de teste voltaram só com o E0312 (sem E0084).
 *           Correção de 11/11/2026: a premissa antiga ("a loja já usa o
 *           código no Emissor Nacional") era falsa. O histórico dessa loja
 *           vem do emissor da PREFEITURA (a NFS-e de 22/10 traz ambGer 1 e
 *           tpEmis 2), não do Emissor Nacional — nada prova que o código
 *           está administrado na produção. A regra continua a mesma (o
 *           E0312 sozinho libera o Ligar, com aviso), mas quem confirma o
 *           código é a PRIMEIRA NOTA DE VERDADE: se ela voltar com o
 *           E0312, a rejeição aparece na nota como qualquer outra.
 *
 * Nunca entram aqui os códigos da prefeitura (E0084, E0116, E0120): eles
 * dependem de um cadastro que a loja precisa pedir, e a nota de verdade
 * voltaria com o mesmo aviso. aceitoComAvisoDoAmbienteDeTestes recusa esses
 * códigos mesmo que alguém os ponha na lista.
 */
const ERROS_SO_DO_AMBIENTE_DE_TESTES = Object.freeze(['E0312']);

const AVISO_SO_DO_AMBIENTE_DE_TESTES = 'O gov.br aceitou o certificado, os dados e o cadastro da sua empresa. '
  + 'Só o código do serviço não passou no ambiente de testes do governo, e ele não tem como ser conferido por lá. '
  + 'Pode ligar: a primeira nota de verdade é que confirma o código. Se ela voltar com aviso, ele aparece na própria nota.';

/** Códigos ("E0312") de error_codes ([{ codigo, descricao }]) da nota. */
function codigosDoErro(errorCodes) {
  let lista = errorCodes;
  if (typeof lista === 'string') {
    try { lista = JSON.parse(lista); } catch { lista = null; }
  }
  if (!Array.isArray(lista)) return [];
  return lista
    .map((e) => (e && typeof e === 'object' ? e.codigo : e))
    .filter((c) => c != null && String(c).trim() !== '')
    .map((c) => String(c).trim().toUpperCase());
}

/**
 * A nota de teste rejeitada só com códigos de ERROS_SO_DO_AMBIENTE_DE_TESTES?
 * Lista vazia (rejeição sem código) não conta; código da prefeitura nunca conta.
 */
function aceitoComAvisoDoAmbienteDeTestes(errorCodes) {
  const cods = codigosDoErro(errorCodes);
  if (!cods.length) return false;
  return cods.every((c) => ERROS_SO_DO_AMBIENTE_DE_TESTES.includes(c) && !CODIGOS_PREFEITURA.has(c));
}

/**
 * O último teste foi rejeitado só pelo ambiente de testes? Lê os error_codes
 * da nota de teste (ultimo_teste_nfse_id), que o repo traz em
 * config.ultimo_teste_error_codes — não só o ultimo_teste_codigo, que guarda
 * um código só.
 */
function testeComAvisoDoAmbiente(config) {
  return !!config && config.ultimo_teste_status === 'rejeitado'
    && aceitoComAvisoDoAmbienteDeTestes(config.ultimo_teste_error_codes);
}

/**
 * Série reservada para a nota de teste em produção restrita. Fica na faixa
 * de "aplicativo próprio" (00001 a 49999 — Anexo I do leiaute da DPS,
 * campo serie) e tem contador próprio (teste_next_dps_number): o teste
 * nunca gasta a numeração da série de verdade da loja nem colide com ela no
 * índice único (company_id, dps_serie, dps_number). A série de verdade não
 * pode ser 49999 (validarCamposNacional recusa).
 */
const SERIE_TESTE = '49999';

/**
 * Faixas de utilização da série da DPS (Anexo I, SEFIN_ADN-DPS_NFSe
 * v1.01-20260209, campo serie): 00001–49999 aplicativo próprio (a Aura);
 * 50000–69999 Emissor Móvel; 70000–79999 Emissor Web; 80000–89999
 * transcrição manual (Web).
 *
 * As faixas NÃO garantem que a série da Aura não se repete: no incidente de
 * 10/11/2026 outro emissor da loja usou a série 1 (a mesma da Aura). Por
 * isso o passo "série" pergunta se a loja já emite por outro emissor e,
 * se sim, a série e o último número dele.
 */
function faixaDaSerie(serie) {
  const n = Number(normalizarSerie(serie));
  if (!Number.isInteger(n) || n < 1) return null;
  if (n <= 49999) return 'aplicativo_proprio';
  if (n <= 69999) return 'emissor_movel';
  if (n <= 79999) return 'emissor_web';
  if (n <= 89999) return 'transcricao_manual';
  return null;
}

const passo = (estado, motivo, extra) => ({ estado, motivo, ...(extra || {}) });

const MSG_PRODUCAO_AGUARDANDO = 'Sua loja está pronta! A Aura está liberando a emissão em produção e avisa você assim que terminar.';

function passoCertificado({ certInfo, cnpj, now }) {
  if (!certInfo) {
    return passo('falta', 'Envie o certificado digital A1 da empresa. É o mesmo da nota do Caixa (NFC-e): se já enviou lá, ele já vale aqui.');
  }
  if (certInfo.not_after && new Date(certInfo.not_after) <= now) {
    return passo('problema', 'O certificado digital A1 venceu. Envie o certificado novo para voltar a emitir.');
  }
  const doCert = cnpjDoCn(certInfo.subject_cn);
  if (doCert && cnpj && doCert !== cnpj) {
    return passo('problema', 'O certificado enviado é de outro CNPJ. Cada CNPJ, mesmo sendo filial, precisa do seu próprio certificado A1.', { cnpj_do_certificado: doCert });
  }
  return passo('ok', 'Certificado digital A1 enviado.', certInfo.not_after ? { vale_ate: certInfo.not_after } : undefined);
}

const MOTIVO_PREFEITURA = {
  E0084: 'A prefeitura ainda não liberou a sua empresa no Emissor Nacional. Falta um cadastro que só a prefeitura faz.',
  E0116: 'A prefeitura pede a Inscrição Municipal na nota. Preencha a Inscrição Municipal e emita a nota de teste de novo.',
  E0120: 'A Inscrição Municipal informada ainda não aparece no cadastro da prefeitura no Emissor Nacional.',
  E0039: 'A sua cidade ainda emite NFS-e pelo sistema da prefeitura, e o gov.br ainda não aceita a nota desta empresa pelo Emissor Nacional. A equipe Aura acompanha com você.',
};

function passoPrefeitura(config) {
  const st = config.ultimo_teste_status;
  const cod = config.ultimo_teste_codigo;
  if (st === 'rejeitado' && CODIGOS_PREFEITURA.has(cod)) return passo('problema', MOTIVO_PREFEITURA[cod], { codigo: cod });
  if (st === 'ok') return passo('ok', 'A prefeitura já liberou a sua empresa: a nota de teste passou.');
  if (testeComAvisoDoAmbiente(config)) return passo('ok', 'O gov.br aceitou o cadastro da sua empresa na nota de teste.');
  if (temTexto(config.inscricao_municipal) && config.prefeitura_cadastro_confirmado === 'sim') {
    return passo('ok', 'Inscrição Municipal informada e cadastro na prefeitura feito.');
  }
  return passo('falta', 'Algumas prefeituras pedem um cadastro antes da primeira nota. A nota de teste mostra se falta algo.');
}

function passoDadosFiscais({ config, cnpj }) {
  if (!isValidCnpj(cnpj)) {
    return passo('problema', 'O CNPJ da empresa está ausente ou inválido no cadastro. Confira em Configurações > Empresa.');
  }
  const ibge = /^\d{7}$/.test(onlyDigits(config.municipio_ibge));
  if (!ibge || config.op_simp_nac == null) {
    return passo('falta', 'Confira o município e a Situação perante o Simples Nacional. Já trouxemos da Receita.');
  }
  return passo('ok', 'Município e Situação perante o Simples Nacional conferidos.');
}

function passoCodigoPadrao(config) {
  if (!/^\d{6}$/.test(String(config.ctribnac_padrao || ''))) {
    return passo('falta', 'Escolha o Código de Tributação Nacional usado quando o serviço não tem código próprio.');
  }
  return passo('ok', 'Código de Tributação Nacional escolhido.');
}

const PERGUNTA_OUTRO_EMISSOR = 'Conte se você já emite NFS-e por outro emissor (o site ou o app do gov.br, ou outro sistema), para a numeração não se repetir.';

/**
 * Passo "série" (migration 443): exige a resposta a "Já emite NFS-e por
 * outro emissor?" (outro_emissor). Se sim, a Série da DPS e o último Número
 * usados nele. Conflito registrado pela emissão (dps_conflito_em) = problema.
 */
function passoSerie(config, temConfig) {
  if (!temConfig) return passo('falta', PERGUNTA_OUTRO_EMISSOR);
  if (config.dps_conflito_em) {
    return passo('problema', mensagemDpsNumeroJaUsado(config.dps_conflito_serie, config.dps_conflito_numero), {
      codigo: DPS_NUMERO_JA_USADO,
      serie_usada: config.dps_conflito_serie != null ? String(config.dps_conflito_serie) : null,
      numero_usado: config.dps_conflito_numero != null ? String(config.dps_conflito_numero) : null,
    });
  }
  const serie = normalizarSerie(config.serie || '1');
  if (faixaDaSerie(serie) !== 'aplicativo_proprio' || serie === SERIE_TESTE) {
    return passo('problema', 'A Série da DPS da Aura precisa estar entre 1 e 49998, a faixa de aplicativo próprio do Sistema Nacional.');
  }
  const proximo = String(Number(config.next_dps_number) || 1);
  if (config.outro_emissor == null) return passo('falta', PERGUNTA_OUTRO_EMISSOR);
  const extra = { serie, proximo_numero: proximo, outro_emissor: config.outro_emissor === true };
  if (config.outro_emissor === true) {
    const so = normalizarSerie(config.outro_emissor_serie);
    const ult = Number(config.outro_emissor_ultimo_numero);
    if (!so || !Number.isInteger(ult) || ult < 1) {
      return passo('falta', 'Informe a Série da DPS e o último Número usados no outro emissor, para a Aura não repetir a numeração.', extra);
    }
    Object.assign(extra, { outro_emissor_serie: so, outro_emissor_ultimo_numero: String(ult) });
    if (so === serie && Number(proximo) <= ult) {
      return passo('problema', `O próximo Número da DPS da Aura (${proximo}) já foi usado no outro emissor, na mesma série ${serie}. Use outra série ou continue a partir do ${ult + 1}.`, extra);
    }
  }
  return passo('ok', `Série da DPS ${serie}, próximo Número da DPS ${proximo}.`, extra);
}

function passoTeste(config, basePronta) {
  const st = config.ultimo_teste_status;
  const extra = config.ultimo_teste_em ? {
    em: config.ultimo_teste_em,
    codigo: config.ultimo_teste_codigo || null,
    nfse_id: config.ultimo_teste_nfse_id || null,
  } : undefined;
  if (st === 'ok') return passo('ok', 'O gov.br aceitou a nota de teste.', extra);
  // Pronto com aviso: estado 'ok' (libera o Ligar), motivo = aviso e o
  // campo `aviso` com o mesmo texto, para o app pintar o cartão de aviso.
  if (testeComAvisoDoAmbiente(config)) {
    return passo('ok', AVISO_SO_DO_AMBIENTE_DE_TESTES, {
      ...extra, aviso: AVISO_SO_DO_AMBIENTE_DE_TESTES, codigos: codigosDoErro(config.ultimo_teste_error_codes),
    });
  }
  if (st === 'rejeitado' || st === 'erro') {
    return passo('problema', config.ultimo_teste_mensagem || 'A nota de teste voltou com um aviso do gov.br.', extra);
  }
  if (!basePronta) return passo('travado', 'Libera quando o certificado e os dados da nota estiverem prontos.');
  return passo('falta', 'Emita uma nota de teste, sem valor fiscal, para conferir que está tudo certo.');
}

/**
 * O que falta, além do teste, para ligar (campos do último passo). A
 * alíquota do ISSQN retido no Simples só é pedida a quem diz que algum
 * cliente retém — e nunca vem preenchida.
 */
function faltasParaLigar(config, company = null) {
  const f = [];
  const { opSimpNac } = resolverRegime(config, company);
  if (opSimpNac !== 3) return f;
  const p = Number(config.p_tot_trib_sn);
  if (config.p_tot_trib_sn == null || !Number.isFinite(p) || p < 0 || p >= 100) {
    f.push('Preencha a alíquota do Simples Nacional (valor aproximado dos tributos), que o seu contador tem.');
  }
  if (config.cliente_retem_iss == null) {
    f.push('Responda se algum cliente faz a Retenção do ISSQN.');
  } else if (config.cliente_retem_iss === true) {
    const a = Number(config.aliquota_iss_retencao_sn);
    if (config.aliquota_iss_retencao_sn == null || !Number.isFinite(a) || a < 1.8 || a > 5) {
      f.push('Preencha a Alíquota do ISSQN no Simples Nacional, que o seu contador tem (entre 1,80% e 5,00%).');
    }
  }
  return f;
}

function passoLigar(config, { testeOk, producaoLiberada, company = null }) {
  const emProducao = String(config.ambiente || '').trim().toLowerCase() === 'producao';
  if (config.is_active && config.provider === 'nacional' && emProducao) {
    if (!producaoLiberada) return passo('travado', MSG_PRODUCAO_AGUARDANDO, { aguardando_aura: true });
    return passo('ok', 'NFS-e ligada nesta loja.');
  }
  if (!testeOk) return passo('travado', 'Libera depois que a nota de teste passar.');
  const faltas = faltasParaLigar(config, company);
  if (faltas.length) return passo('falta', faltas[0], { faltas });
  if (!producaoLiberada) return passo('travado', MSG_PRODUCAO_AGUARDANDO, { aguardando_aura: true });
  return passo('falta', 'Falta só ligar a NFS-e.');
}

/**
 * Estado de cada passo por chave: { estado: ok|falta|problema|travado, motivo, ... }.
 * Pura. Sem config (loja que nunca abriu a tela) os passos aparecem como
 * "falta"/"travado" — o certificado já pode estar ok (cofre da NFC-e).
 * @param {{ config, company, certInfo, now?, producaoLiberada? }} p
 */
function avaliarPassos({ config, company, certInfo, now = new Date(), producaoLiberada = false }) {
  const cfg = config || {};
  const cnpj = onlyDigits(company && company.cnpj);
  const passos = {
    certificado: passoCertificado({ certInfo, cnpj, now }),
    prefeitura: passoPrefeitura(cfg),
    dados_fiscais: passoDadosFiscais({ config: cfg, cnpj }),
    codigo_padrao: passoCodigoPadrao(cfg),
    serie: passoSerie(cfg, !!config),
  };
  const basePronta = ['certificado', 'dados_fiscais', 'codigo_padrao', 'serie'].every((k) => passos[k].estado === 'ok');
  passos.teste = passoTeste(cfg, basePronta);
  passos.ligar = passoLigar(cfg, { testeOk: passos.teste.estado === 'ok', producaoLiberada, company });
  const proximo = PASSOS.find((k) => passos[k].estado === 'problema')
    // a prefeitura só vira pendência quando o teste volta com aviso dela
    || PASSOS.find((k) => k !== 'prefeitura' && passos[k].estado === 'falta') || null;
  return {
    passos,
    ordem: PASSOS,
    prontos: PASSOS.filter((k) => passos[k].estado === 'ok').length,
    total: PASSOS.length,
    proximo,
    base_pronta: basePronta,
    pronta_para_ligar: basePronta && passos.teste.estado === 'ok' && faltasParaLigar(cfg, company).length === 0,
    emitindo: passos.ligar.estado === 'ok',
    producao_liberada: !!producaoLiberada,
  };
}

/**
 * Situação perante o Simples Nacional (opSimpNac) a partir do regime que a
 * Receita devolve (companies.tax_regime, backend#805). null = não sabemos.
 */
function opSimpNacDoRegime(taxRegime) {
  const r = String(taxRegime || '').trim().toLowerCase();
  if (r === 'mei') return 2;
  if (r.startsWith('simples')) return 3;
  if (r === 'lucro_presumido' || r === 'lucro_real' || r === 'normal') return 1;
  return null;
}

/**
 * Situação no Simples da NFS-e (coluna explícita) contra o cadastro da Receita.
 * Na virada do ano o MEI que estoura o limite vira ME: a conferência diária
 * corrige o cadastro e a coluna continua em 2. A nota não troca sozinha; a
 * equipe vê a divergência aqui (22/12/2026, pedido do Financeiro).
 */
function regimeDaNfse(nfseRow, company) {
  const coluna = nfseRow && nfseRow.op_simp_nac != null ? Number(nfseRow.op_simp_nac) : null;
  const cadastro = (company && company.tax_regime) || null;
  const doCadastro = opSimpNacDoRegime(cadastro);
  return { coluna, cadastro, do_cadastro: doCadastro, diverge: coluna != null && doCadastro != null && coluna !== doCadastro };
}

/**
 * Dados que a tela já mostra preenchidos, vindos do cadastro da empresa
 * (companies). ibge_code nulo: sem utilitário de nome → IBGE no backend,
 * devolve vazio para a lojista confirmar.
 */
function sugestaoDaEmpresa(company) {
  const c = company || {};
  const ibge = onlyDigits(c.ibge_code);
  const op = opSimpNacDoRegime(c.tax_regime);
  return {
    cnpj: onlyDigits(c.cnpj) || null,
    nome: c.nome || null,
    municipio: c.address_city || null,
    uf: c.address_state || null,
    municipio_ibge: /^\d{7}$/.test(ibge) ? ibge : null,
    op_simp_nac: op,
    reg_ap_trib_sn: op === 3 ? 1 : null,
    fonte: 'receita',
  };
}

const AMBIENTES = new Set(['producao_restrita', 'homologacao', 'producao']);

/**
 * Valida (e normaliza) os campos do emissor nacional vindos no PUT /config.
 * Só olha o que veio. @returns {{ data: object, erros: string[] }}
 */
function validarCamposNacional(body = {}) {
  const data = {};
  const erros = [];
  if (body.ambiente !== undefined) {
    const a = String(body.ambiente || '').trim().toLowerCase();
    if (!AMBIENTES.has(a)) erros.push('ambiente deve ser producao_restrita ou producao.');
    else data.ambiente = a;
  }
  if (body.municipio_ibge !== undefined) {
    const v = onlyDigits(body.municipio_ibge);
    if (!/^\d{7}$/.test(v)) erros.push('municipio_ibge deve ter 7 dígitos.');
    else data.municipio_ibge = v;
  }
  if (body.ctribnac_padrao !== undefined) {
    const v = onlyDigits(body.ctribnac_padrao);
    if (!/^\d{6}$/.test(v)) erros.push('ctribnac_padrao deve ter 6 dígitos (ex.: 010501).');
    else data.ctribnac_padrao = v;
  }
  if (body.cnbs_padrao !== undefined) {
    const v = body.cnbs_padrao === null || body.cnbs_padrao === '' ? null : onlyDigits(body.cnbs_padrao);
    if (v !== null && !/^\d{9}$/.test(v)) erros.push('cnbs_padrao deve ter 9 dígitos.');
    else data.cnbs_padrao = v;
  }
  if (body.op_simp_nac !== undefined) {
    const v = body.op_simp_nac === null ? null : Number(body.op_simp_nac);
    if (v !== null && ![1, 2, 3].includes(v)) erros.push('op_simp_nac deve ser 1 (não optante), 2 (MEI) ou 3 (ME/EPP).');
    else data.op_simp_nac = v;
  }
  if (body.reg_ap_trib_sn !== undefined) {
    const v = body.reg_ap_trib_sn === null ? null : Number(body.reg_ap_trib_sn);
    if (v !== null && ![1, 2, 3].includes(v)) erros.push('reg_ap_trib_sn deve ser 1, 2 ou 3.');
    else data.reg_ap_trib_sn = v;
  }
  if (body.reg_esp_trib !== undefined) {
    const v = Number(body.reg_esp_trib);
    if (![0, 1, 2, 3, 4, 5, 6, 9].includes(v)) erros.push('reg_esp_trib inválido.');
    else data.reg_esp_trib = v;
  }
  if (body.p_tot_trib_sn !== undefined) {
    const v = body.p_tot_trib_sn === null ? null : Number(body.p_tot_trib_sn);
    if (v !== null && (!Number.isFinite(v) || v < 0 || v >= 100)) erros.push('p_tot_trib_sn deve ser um percentual entre 0 e 99,99.');
    else data.p_tot_trib_sn = v;
  }
  if (body.serie !== undefined) {
    const s = normalizarSerie(body.serie);
    const faixa = faixaDaSerie(s);
    if (faixa === 'emissor_web' || faixa === 'transcricao_manual' || faixa === 'emissor_movel') {
      erros.push(`A Série da DPS (serie) ${s} é da faixa do emissor do gov.br. Pela Aura a série fica entre 1 e 49998 (faixa de aplicativo próprio, Anexo I do leiaute da DPS). Se você já emite por outro emissor, informe a série e o último número dele para a numeração não se repetir.`);
    } else if (s === SERIE_TESTE) {
      erros.push(`A Série da DPS (serie) ${SERIE_TESTE} é reservada para a nota de teste da Aura. Use outra série entre 1 e 49998.`);
    } else if (faixa !== 'aplicativo_proprio') {
      erros.push('serie deve estar entre 1 e 49998 (Série da DPS da faixa de aplicativo próprio).');
    } else data.serie = s;
  }
  if (body.next_dps_number !== undefined) {
    const v = Number(body.next_dps_number);
    if (!Number.isInteger(v) || v < 1 || v > 999999999999999) erros.push('next_dps_number deve ser inteiro positivo.');
    else data.next_dps_number = v;
  }
  // 10/11/2026 (migration 437): alíquota padrão do ISS da empresa, último
  // degrau de nota → item → empresa. Mesma régua do cadastro do item.
  if (body.default_iss_rate !== undefined) {
    const r = normalizarAliquotaIss(body.default_iss_rate);
    if (r.error || r.value === null) erros.push('default_iss_rate deve ser a alíquota do ISS em %, entre 0 e 5 (ex.: 2 ou 2,5).');
    else data.default_iss_rate = r.value;
  }
  // ── migration 441: passo a passo da configuração ──
  if (body.inscricao_municipal !== undefined) {
    const v = body.inscricao_municipal == null ? '' : String(body.inscricao_municipal).trim();
    if (v.length > 15) erros.push('A Inscrição Municipal (inscricao_municipal) tem no máximo 15 caracteres no leiaute da DPS.');
    else data.inscricao_municipal = v || null;
  }
  if (body.prefeitura_cadastro_confirmado !== undefined) {
    const v = body.prefeitura_cadastro_confirmado;
    if (v !== null && !CADASTRO_PREFEITURA.has(v)) erros.push('prefeitura_cadastro_confirmado deve ser sim, nao ou nao_sei.');
    else data.prefeitura_cadastro_confirmado = v;
  }
  if (body.cliente_retem_iss !== undefined) {
    const v = body.cliente_retem_iss;
    if (v !== null && typeof v !== 'boolean') erros.push('cliente_retem_iss deve ser true ou false.');
    else data.cliente_retem_iss = v;
  }
  if (body.aliquota_iss_retencao_sn !== undefined) {
    const r = normalizarAliquotaIss(body.aliquota_iss_retencao_sn);
    if (r.error || (r.value !== null && (r.value < 1.8 || r.value > 5))) {
      erros.push('A Alíquota do ISSQN no Simples Nacional (aliquota_iss_retencao_sn) fica entre 1,80% e 5,00%. Peça o número ao seu contador.');
    } else data.aliquota_iss_retencao_sn = r.value;
  }
  // ── migration 443: "Já emite NFS-e por outro emissor?" ──
  if (body.outro_emissor !== undefined) {
    const v = body.outro_emissor;
    if (v !== null && typeof v !== 'boolean') erros.push('outro_emissor deve ser true ou false.');
    else data.outro_emissor = v;
  }
  if (body.outro_emissor_serie !== undefined) {
    const v = body.outro_emissor_serie === null || body.outro_emissor_serie === '' ? null : normalizarSerie(body.outro_emissor_serie);
    if (body.outro_emissor_serie !== null && body.outro_emissor_serie !== '' && (!v || Number(v) < 1 || Number(v) > 99999)) {
      erros.push('A Série da DPS do outro emissor (outro_emissor_serie) tem de 1 a 5 números (1 a 99999).');
    } else data.outro_emissor_serie = v;
  }
  if (body.outro_emissor_ultimo_numero !== undefined) {
    const raw = body.outro_emissor_ultimo_numero;
    const v = raw === null || raw === '' ? null : Number(String(raw).replace(/\D/g, '') || NaN);
    if (v !== null && (!Number.isInteger(v) || v < 1 || v > 999999999999999)) {
      erros.push('O último Número da DPS do outro emissor (outro_emissor_ultimo_numero) deve ser um número inteiro a partir de 1.');
    } else data.outro_emissor_ultimo_numero = v;
  }
  return { data, erros };
}

/**
 * Regra do outro emissor sobre o estado FINAL da config (o que já existe +
 * o que veio). Muta `data`:
 *   - outro_emissor false → apaga a série e o último número do outro;
 *   - outro_emissor true → exige a série e o último número do outro; na
 *     MESMA série da Aura, a Aura continua a partir do número seguinte
 *     (next_dps_number; a rota grava com GREATEST, então só anda pra frente).
 * @returns {string[]} erros
 */
function validarOutroEmissor(existing, data) {
  const final = { ...(existing || {}), ...data };
  const erros = [];
  if (data.outro_emissor === false) {
    data.outro_emissor_serie = null;
    data.outro_emissor_ultimo_numero = null;
    return erros;
  }
  if (final.outro_emissor !== true) {
    if (data.outro_emissor_serie != null || data.outro_emissor_ultimo_numero != null) {
      erros.push('A Série e o último Número do outro emissor só valem quando a loja já emite NFS-e por outro emissor (outro_emissor: true).');
    }
    return erros;
  }
  const so = normalizarSerie(final.outro_emissor_serie);
  const ult = Number(final.outro_emissor_ultimo_numero);
  if (!so) erros.push('Informe a Série da DPS usada no outro emissor.');
  if (!Number.isInteger(ult) || ult < 1) erros.push('Informe o último Número da DPS usado no outro emissor.');
  if (erros.length) return erros;
  const serieAura = normalizarSerie(final.serie || '1');
  if (so === serieAura) {
    const prox = Math.max(Number(final.next_dps_number) || 1, Number(data.next_dps_number) || 0);
    if (prox <= ult) data.next_dps_number = ult + 1;
  }
  return erros;
}

const CADASTRO_PREFEITURA = new Set(['sim', 'nao', 'nao_sei']);

/**
 * Regra da alíquota do ISSQN retido no Simples sobre o estado FINAL da
 * config (o que já existe + o que veio): só vale com cliente_retem_iss
 * verdadeiro e ME/EPP do Simples (opSimpNac 3). Dizer que nenhum cliente
 * retém apaga a alíquota. Muta `data` (limpeza) e devolve os erros.
 */
function validarRetencao(existing, data, company = null) {
  const final = { ...(existing || {}), ...data };
  const erros = [];
  if (data.cliente_retem_iss === false) data.aliquota_iss_retencao_sn = null;
  const aliq = data.aliquota_iss_retencao_sn;
  if (aliq != null) {
    if (final.cliente_retem_iss !== true) {
      erros.push('A Alíquota do ISSQN no Simples Nacional só é usada quando algum cliente faz a Retenção do ISSQN.');
    } else if (resolverRegime(final, company).opSimpNac !== 3) {
      erros.push('A Alíquota do ISSQN no Simples Nacional só vale para ME/EPP optante pelo Simples Nacional.');
    }
  }
  return erros;
}

module.exports = {
  resolverRegime, avaliarAptidao, avaliarPassos, validarCamposNacional, validarRetencao, validarOutroEmissor,
  faltasParaLigar, faixaDaSerie, sugestaoDaEmpresa, opSimpNacDoRegime, regimeDaNfse,
  pendenciaDaSerieAntesDaPrimeiraNota, MSG_SERIE_ANTES_DA_PRIMEIRA_NOTA,
  PASSOS, CODIGOS_PREFEITURA, SERIE_TESTE,
  ERROS_SO_DO_AMBIENTE_DE_TESTES, AVISO_SO_DO_AMBIENTE_DE_TESTES, aceitoComAvisoDoAmbienteDeTestes, codigosDoErro,
};
