// ============================================================
// AURA — WhatsApp: SAÚDE DO TOKEN da conexão (28/11/2026)
//
// Por que existe: o token da Kondei expirou em 14/09 e ninguém soube. A
// marca "precisa reconectar" (wa_token_invalid_at, migration 309) só era
// posta quando um ENVIO esbarrava no erro 190; loja que não enviava nada
// ficava com o selo verde e o token morto por meses, até o preparo dos
// modelos (28/11) tropeçar nele.
//
// Duas peças:
//  1. registrarNaConexao: logo depois de trocar o code, pergunta à Meta
//     (debug_token) que token veio. Grava wa_token_expires_at (coluna da
//     039) e, se o token expira, devolve um aviso: é sinal de que a
//     configuração do Embedded Signup (WA_ES_CONFIG_ID) está pedindo
//     token de usuário em vez de token de sistema. Nunca derruba a conexão.
//  2. conferirTodas (job diário): testa o token de cada loja conectada e
//     marca a que precisa reconectar (markTokenInvalid avisa no sino uma
//     vez). Só MARCA: quem tira a marca é a reconexão (clearTokenInvalid).
//
// Nada aqui imprime token. No máximo o id da loja.
// ============================================================
'use strict';

const db = require('../config/database');

function schemaAusente(e) { return !!e && (e.code === '42P01' || e.code === '42703'); }

function wa() { return require('./whatsapp'); }
function outbox() { return require('./waOutbox'); }

// Nunca lança: sem app configurado, Meta fora ou mock sem a função → null.
async function inspecionar(token) {
  try {
    const f = wa().debugToken;
    if (typeof f !== 'function') return null;
    return await f(token);
  } catch (e) {
    console.warn('[waTokenSaude] debug_token indisponível:', String((e && e.message) || e).slice(0, 120));
    return null;
  }
}

async function gravarValidade(companyId, expiraEm) {
  try {
    await db.query(
      `-- wa:token-validade
       UPDATE companies SET wa_token_expires_at = $2 WHERE id = $1`,
      [companyId, expiraEm || null]
    );
  } catch (e) {
    if (!schemaAusente(e)) throw e;
  }
}

function dataBR(d) {
  return new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

/**
 * Chamado pelo /whatsapp/connect logo depois da troca do code.
 * Devolve { info, aviso } — aviso é texto para `warnings` quando o token
 * expira (configuração errada no app da Meta). Nunca lança.
 */
async function registrarNaConexao(companyId, token) {
  try {
    const info = await inspecionar(token);
    // Sem resposta: apaga a validade do token anterior (ela não vale mais).
    await gravarValidade(companyId, info ? info.expira_em : null);
    if (!info) return { info: null, aviso: null };
    // Sem expires_at na resposta não dá para afirmar nada: não avisa.
    if (info.nunca_expira || !info.expira_em) return { info, aviso: null };
    const quando = dataBR(info.expira_em);
    console.error(`[waTokenSaude] conexão com token que EXPIRA em ${quando} company=${companyId} tipo=${info.tipo || '-'}: `
      + 'a configuração do Embedded Signup (WA_ES_CONFIG_ID) deve pedir "System-user access token" que não expira');
    return {
      info,
      aviso: `A conexão do WhatsApp vale até ${quando}. Depois disso, será preciso reconectar.`,
    };
  } catch (e) {
    console.warn('[waTokenSaude] registrarNaConexao falhou:', String((e && e.message) || e).slice(0, 120));
    return { info: null, aviso: null };
  }
}

// Sem debug_token (app sem WA_APP_SECRET), testa o token numa leitura
// barata da própria WABA. Erro 190 = token morto; qualquer outro erro não
// diz nada sobre o token e não marca.
async function testarPorLeitura(wabaId, token) {
  try {
    await wa().graphGet(`/${wabaId}?fields=id`, token);
    return { valido: true };
  } catch (e) {
    if (outbox().isTokenError(e)) return { valido: false, motivo: String(e.message || '').slice(0, 300) };
    return null;
  }
}

/**
 * Confere UMA loja. Devolve 'ok' | 'marcada' | 'sem_resposta'.
 * `agora` injetável para teste.
 */
async function conferirLoja(row, { agora = Date.now() } = {}) {
  const token = outbox().decryptToken(row.wa_access_token);
  const info = await inspecionar(token);
  let morto = null;
  if (info) {
    await gravarValidade(row.id, info.expira_em);
    if (!info.valido) morto = `Token recusado pela Meta (debug_token)${info.erro ? ': ' + String(info.erro).slice(0, 200) : ''}`;
    else if (info.expira_em && info.expira_em.getTime() <= agora) morto = `Token expirou em ${dataBR(info.expira_em)}`;
    else if (info.expira_em) {
      // Ainda vale, mas vai morrer: sinal de configuração do Embedded Signup
      // pedindo token de usuário. Só log (o sino vem quando morrer de fato).
      console.warn(`[waTokenSaude] token expira em ${dataBR(info.expira_em)} company=${row.id} tipo=${info.tipo || '-'}`);
    }
  } else if (row.wa_waba_id) {
    const r = await testarPorLeitura(row.wa_waba_id, token);
    if (!r) return 'sem_resposta';
    if (!r.valido) morto = r.motivo || 'Token recusado pela Meta';
  } else {
    return 'sem_resposta';
  }
  if (!morto) return 'ok';
  await outbox().markTokenInvalid(row.id, morto);
  return 'marcada';
}

async function lojasParaConferir(limite) {
  try {
    const { rows } = await db.query(
      `-- wa:token-saude-lojas
       SELECT id, wa_waba_id, wa_access_token FROM companies
        WHERE wa_access_token IS NOT NULL AND wa_token_invalid_at IS NULL
        ORDER BY wa_connected_at NULLS LAST
        LIMIT $1`,
      [limite]
    );
    return rows;
  } catch (e) {
    if (schemaAusente(e)) return [];
    throw e;
  }
}

async function conferirTodas({ limite = 200, agora = Date.now() } = {}) {
  const lojas = await lojasParaConferir(limite);
  const out = { lojas: lojas.length, ok: 0, marcadas: 0, sem_resposta: 0 };
  for (const row of lojas) {
    try {
      const r = await conferirLoja(row, { agora });
      if (r === 'ok') out.ok++;
      else if (r === 'marcada') { out.marcadas++; console.error(`[waTokenSaude] precisa reconectar company=${row.id}`); }
      else out.sem_resposta++;
    } catch (e) {
      out.sem_resposta++;
      console.error(`[waTokenSaude] conferir falhou company=${row.id}:`, String((e && e.message) || e).slice(0, 120));
    }
  }
  return out;
}

// Para o /whatsapp/status: quando o token expira (null = não expira ou
// não sabemos). 42703-safe.
async function validadeDoToken(companyId) {
  try {
    const { rows } = await db.query(
      `-- wa:token-validade-get
       SELECT wa_token_expires_at FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    return (rows[0] && rows[0].wa_token_expires_at) || null;
  } catch (e) {
    if (schemaAusente(e)) return null;
    throw e;
  }
}

module.exports = {
  inspecionar, registrarNaConexao, conferirLoja, conferirTodas, validadeDoToken, testarPorLeitura,
};
