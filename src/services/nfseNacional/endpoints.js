// ============================================================
// AURA. — nfseNacional/endpoints: endereços do Sistema Nacional NFS-e
// (Emissor Público Nacional via API — "Sefin Nacional") e chaves de liga.
//
// Fontes (gov.br/nfse, "APIs - Prod. Restrita e Produção", lidas em 09/11/2026):
//   Sefin Nacional  produção restrita: sefin.producaorestrita.nfse.gov.br  (docs em /API/SefinNacional/docs/index)
//                   produção:          sefin.nfse.gov.br                   (docs em /SefinNacional/docs/index)
//   ADN DANFSe      produção restrita: adn.producaorestrita.nfse.gov.br/danfse
//                   produção:          adn.nfse.gov.br/danfse
// O Swagger do Sefin exige o certificado (mTLS) até para abrir a página; o
// contrato (basePath /SefinNacional, POST /nfse, GET /nfse/{chave},
// GET|HEAD /dps/{id}, POST /nfse/{chave}/eventos) foi conferido no Manual
// dos Contribuintes v1.2 (out/2025) e numa cópia pública do OpenAPI da
// produção restrita. A base exata é um dos itens a confirmar na homologação.
//
// AMBIENTE (decisão conservadora):
//   - qualquer valor diferente de exatamente 'producao' → PRODUÇÃO RESTRITA
//     (tpAmb=2). Isso inclui 'homologacao' (o default antigo da tabela),
//     'producao_restrita' e nulo.
//   - 'producao' só transmite se TAMBÉM houver NFSE_NACIONAL_PRODUCAO=true.
//
// ENDEREÇO POR CHAVE (leiaute 1.02): a produção já responde em /v2
// (sem certificado: 403 em sefin.nfse.gov.br/v2, 404 fora dele, sondado em
// 21/12/2026) e a produção restrita segue em /SefinNacional (404 em /v2).
// NFSE_NACIONAL_SEFIN_URL_PRODUCAO / NFSE_NACIONAL_SEFIN_URL_PRODUCAO_RESTRITA
// trocam a base do Sefin do ambiente, sem redeploy. Só vale endereço https
// do host oficial DAQUELE ambiente; qualquer outro é ignorado (com aviso) e
// fica o padrão. Apagar a chave é o caminho de volta.
// Entrega B (22/12/2026): na PRODUÇÃO a chave vale só para a empresa (ou a
// nota) no leiaute 1.02 — getEndpoints(amb, { leiaute102 }); as outras
// lojas seguem em /SefinNacional. Ver leiaute102.js.
//
// LIGA GERAL: NFSE_NACIONAL_ENABLED=true. Desligada (padrão), o provider
// nacional recusa QUALQUER chamada ao Sefin/ADN com erro claro — depois do
// deploy nada sai até alguém ligar a env para a homologação.
// ============================================================
'use strict';

const { NfseNacionalError } = require('./errors');

const SEFIN = {
  producao_restrita: 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional',
  producao: 'https://sefin.nfse.gov.br/SefinNacional',
};

const ADN_DANFSE = {
  producao_restrita: 'https://adn.producaorestrita.nfse.gov.br/danfse',
  producao: 'https://adn.nfse.gov.br/danfse',
};

const SEFIN_CHAVE = {
  producao_restrita: 'NFSE_NACIONAL_SEFIN_URL_PRODUCAO_RESTRITA',
  producao: 'NFSE_NACIONAL_SEFIN_URL_PRODUCAO',
};
const SEFIN_HOST = {
  producao_restrita: 'sefin.producaorestrita.nfse.gov.br',
  producao: 'sefin.nfse.gov.br',
};

/**
 * Base do Sefin da chave do ambiente, se for um endereço https do host
 * oficial DAQUELE ambiente; senão null (chave vazia ou inválida). Sem aviso.
 */
function sefinDaChave(amb, env = process.env) {
  const v = String(env[SEFIN_CHAVE[amb]] || '').trim().replace(/\/+$/, '');
  if (!v) return null;
  const prefixo = `https://${SEFIN_HOST[amb]}/`;
  const caminho = v.slice(prefixo.length);
  if (v.startsWith(prefixo) && /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(caminho)
      && !caminho.split('/').some((p) => /^\.+$/.test(p))) return v;
  return null;
}

/** Base do Sefin do ambiente: a da chave, se for do host oficial; senão a padrão. */
function sefinDoAmbiente(amb, env = process.env) {
  const v = sefinDaChave(amb, env);
  if (v) return v;
  if (String(env[SEFIN_CHAVE[amb]] || '').trim()) {
    console.warn(`[nfse nacional] ${SEFIN_CHAVE[amb]} ignorada: não é um endereço https de ${SEFIN_HOST[amb]}`);
  }
  return SEFIN[amb];
}

function envTrue(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === 'true' || v === '1';
}

/** Liga geral do provider nacional (lida a cada chamada: muda sem redeploy). */
function nacionalHabilitado() {
  return envTrue('NFSE_NACIONAL_ENABLED');
}

/** Segunda trava, só para o ambiente de produção. */
function producaoHabilitada() {
  return envTrue('NFSE_NACIONAL_PRODUCAO');
}

/** 'producao' | 'producao_restrita' a partir do valor salvo em nfse_config.ambiente. */
function normalizarAmbiente(valor) {
  return String(valor || '').trim().toLowerCase() === 'producao' ? 'producao' : 'producao_restrita';
}

function tpAmbDe(ambiente) {
  return normalizarAmbiente(ambiente) === 'producao' ? 1 : 2;
}

/**
 * Endereços do ambiente. Na PRODUÇÃO a chave NFSE_NACIONAL_SEFIN_URL_PRODUCAO
 * é o endereço do leiaute 1.02 (o /v2 só aceita o 1.02): vale só com
 * `leiaute102` (empresa no 1.02 ao montar a DPS, ou nota com DPS 1.02 —
 * leiaute102.js). Na produção restrita a chave vale sempre (entrega A).
 */
function getEndpoints(ambiente, { leiaute102 = false, env = process.env } = {}) {
  const amb = normalizarAmbiente(ambiente);
  const sefin = amb === 'producao' && !leiaute102 ? SEFIN.producao : sefinDoAmbiente(amb, env);
  return { ambiente: amb, tpAmb: tpAmbDe(amb), sefin, danfse: ADN_DANFSE[amb], leiaute102: leiaute102 === true };
}

// Hosts da PRODUÇÃO RESTRITA (sem valor fiscal). A bancada
// (scripts/nfse102-bancada.js) confere cada endereço contra esta lista.
const HOSTS_PRODUCAO_RESTRITA = Object.freeze([
  SEFIN_HOST.producao_restrita,
  'adn.producaorestrita.nfse.gov.br',
]);

/** O endereço é https e de um host da produção restrita? */
function urlDaProducaoRestrita(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' && HOSTS_PRODUCAO_RESTRITA.includes(u.hostname) && !u.port;
  } catch (_) {
    return false;
  }
}

/**
 * Trava da bancada: os endereços resolvidos são os da produção restrita
 * (tpAmb 2) — senão lança e nada sai.
 */
function exigirProducaoRestrita(ep) {
  const ok = !!ep && ep.ambiente === 'producao_restrita' && Number(ep.tpAmb) === 2
    && urlDaProducaoRestrita(ep.sefin) && new URL(ep.sefin).hostname === SEFIN_HOST.producao_restrita
    && urlDaProducaoRestrita(ep.danfse);
  if (!ok) {
    throw new NfseNacionalError(
      'A bancada só fala com a produção restrita do gov.br (tpAmb 2) e o endereço resolvido não é o dela. Nada foi enviado.',
      'AMBIENTE_NAO_RESTRITO'
    );
  }
  return ep;
}

module.exports = {
  SEFIN, ADN_DANFSE, SEFIN_CHAVE, SEFIN_HOST, sefinDoAmbiente, sefinDaChave,
  nacionalHabilitado, producaoHabilitada,
  normalizarAmbiente, tpAmbDe, getEndpoints,
  HOSTS_PRODUCAO_RESTRITA, urlDaProducaoRestrita, exigirProducaoRestrita,
};
