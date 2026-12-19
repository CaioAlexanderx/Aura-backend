// ============================================================
// AURA. — Transação de uma operação do /sync/push (ap-13b)
//
// O molde do cliente.criar (ap-13a) para as operações que gravam numa
// transação só: o que a operação muda e a linha dela em sync_ops entram
// juntos (COMMIT único). Reenvio com o mesmo op_id nunca chega aqui (o
// push.js responde "repetida" antes); dois envios SIMULTÂNEOS do mesmo op_id
// batem na PK de sync_ops dentro da transação: o segundo desfaz tudo e
// devolve { concorrente: true } (o push responde o que o primeiro gravou).
//
// Erros: dado que o banco recusa (classe 22, CHECK 23514) nunca vai passar:
// rejeitada (a operação crua fica em sync_ops para o suporte). Tabela ou
// coluna ausente (migration pendente, 42P01/42703), corrida (deadlock,
// unique, FK de algo apagado no meio) e o resto: `adiar`, a operação fica na
// fila do aparelho e nada se perde.
// ============================================================
'use strict';

const db = require('../../config/database');

const adiar = (code, retry_after, mensagem) => ({ status: 'adiar', erro: { code, retry_after, ...(mensagem ? { mensagem } : {}) } });

/**
 * @param nome       para o log ('caixa.abrir', ...)
 * @param chave      texto da trava (pg_advisory_xact_lock) ou null
 * @param registrar  (client, resultado) => linhas gravadas em sync_ops
 * @param corpo      async (client) => resultado. aplicada/pendente: grava
 *                   sync_ops e COMMIT; rejeitada/adiar: ROLLBACK e devolve.
 */
async function naTransacao({ nome, chave = null, registrar, corpo }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (chave) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [chave]);
    const resultado = await corpo(client);
    if (resultado.status !== 'aplicada' && resultado.status !== 'pendente') {
      await client.query('ROLLBACK');
      return resultado;
    }
    if (resultado.pendencias && resultado.pendencias.length) resultado.status = 'pendente';
    const n = await registrar(client, resultado);
    if (!n) { await client.query('ROLLBACK'); return { concorrente: true }; }
    await client.query('COMMIT');
    return resultado;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (typeof e.code === 'string' && (e.code.startsWith('22') || e.code === '23514')) {
      return { status: 'rejeitada', erro: { code: 'DADO_INVALIDO', mensagem: 'O banco recusou um dado da operação.', pg: e.code } };
    }
    if (e.code === '42P01' || e.code === '42703') {
      return adiar('NAO_PRONTO', 600, `${nome} ainda não é aceita pelo servidor.`);
    }
    if (['40P01', '40001', '23505', '23503', '55P03'].includes(e.code)) return adiar('TEMPORARIO', 5);
    console.error(`[sync/push] ${nome} falhou:`, e.message);
    return adiar('TEMPORARIO', 30);
  } finally {
    client.release();
  }
}

module.exports = { naTransacao, adiar };
