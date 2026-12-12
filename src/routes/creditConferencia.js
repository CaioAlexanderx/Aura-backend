// ============================================================
// AURA. -- Crediario: conferencia entre o saldo e as parcelas (06/12/2026)
//
// Mounted at /companies/:id/credit
//
//   GET  /customers/:cid/conferencia
//     A conta de um cliente em duas linhas: quanto ele deve (razao) e quanto
//     as parcelas abertas somam. Quando nao batem, diz a classe, a diferenca
//     e o que a lojista pode fazer (services/credit/equilibrio.js#classificar).
//
//   POST /customers/:cid/conferencia/acertar   { lado: 'saldo' | 'parcelas' }
//     A lojista diz qual dos dois numeros esta certo; o outro acompanha.
//       parcelas a mais + lado 'saldo'     -> as parcelas perdem a diferenca
//                                             (da ultima para a primeira)
//       parcelas a mais + lado 'parcelas'  -> o saldo ganha a diferenca
//       parcelas a menos + lado 'parcelas' -> o saldo perde a diferenca
//       parcelas a menos + lado 'saldo'    -> 422 USE_RENEGOCIAR: refazer as
//         parcelas pede quantas e para quando -- e a renegociacao com
//         `ajustar_ao_saldo: true` (routes/creditReschedule.js).
//
// Nada aqui roda sozinho nem em lote: e sempre UM cliente, a pedido da lojista
// (decisao do Caio de 18/10/2026: nada de mexer nas parcelas sem ela pedir).
// Repetir o pedido nao repete o acerto: depois do primeiro, os numeros batem
// e o segundo responde "nada a acertar".
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db     = require('../config/database');
const { randomUUID } = require('crypto');
const { findOwnerScopedCustomer, CUSTOMER_NOT_FOUND_BODY } = require('../utils/customerScope');
const equilibrio = require('../services/credit/equilibrio');
const { insertLedger, reduceReceivables } = require('../services/credit/reschedule');
const creditLedger = require('../services/creditLedger');

async function assertCrediarioEnabled(companyId) {
  const { rows } = await db.query(
    `SELECT pdv_settings->>'crediario_enabled' AS enabled FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) { const e = new Error('Empresa nao encontrada'); e.status = 404; throw e; }
  if (rows[0].enabled !== 'true') {
    const e = new Error('Modulo de crediario nao esta habilitado. Ative em Configuracoes > PDV > Politicas do Caixa.');
    e.status = 403; e.code = 'CREDIARIO_DISABLED'; throw e;
  }
}

function falha(res, err, rotulo) {
  if (equilibrio.responderTrava(res, err)) return res;
  if (err.status === 403) return res.status(403).json({ error: err.message, code: err.code });
  if (err.status === 404) return res.status(404).json({ error: err.message });
  if (err.status === 422) return res.status(422).json({ error: err.message, code: err.code });
  console.error('[credit/conferencia] ' + rotulo + ':', err.message);
  return res.status(500).json({ error: 'Não foi possível conferir a conta agora. Tente de novo em instantes.' });
}

router.get('/customers/:cid/conferencia', async (req, res) => {
  try {
    await assertCrediarioEnabled(req.params.id);
    const cust = await findOwnerScopedCustomer(db, req.params.id, req.params.cid, 'id');
    if (!cust) return res.status(404).json(CUSTOMER_NOT_FOUND_BODY);
    const c = await equilibrio.conferir(db, req.params.id, req.params.cid);
    return res.json({ ...c, pode_acertar: await equilibrio.podeAcertar(req, db) });
  } catch (err) {
    return falha(res, err, 'GET');
  }
});

router.post('/customers/:cid/conferencia/acertar', async (req, res) => {
  const companyId  = req.params.id;
  const customerId = req.params.cid;
  if (!(await equilibrio.podeAcertar(req, db))) {
    return res.status(403).json({
      error: 'Só o dono ou o gerente da loja pode acertar a conta de um cliente. Chame um deles para concluir.',
      code: 'SO_DONO_OU_GERENTE',
    });
  }
  const lado = String((req.body && req.body.lado) || '').trim();
  if (lado !== 'saldo' && lado !== 'parcelas') {
    return res.status(400).json({ error: "Informe qual número está certo: 'saldo' ou 'parcelas'.", code: 'LADO_INVALIDO' });
  }

  try {
    await assertCrediarioEnabled(companyId);
    const cust = await findOwnerScopedCustomer(db, companyId, customerId, 'id');
    if (!cust) return res.status(404).json(CUSTOMER_NOT_FOUND_BODY);
  } catch (err) {
    return falha(res, err, 'POST');
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Mesma trava por cliente da renegociacao, da juncao e da unificacao.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [companyId + ':' + customerId]);

    const antes = await equilibrio.conferir(client, companyId, customerId);
    const createdBy = (req.user && req.user.id) || null;
    let feito = null;

    if (antes.classe === 'ok' || antes.classe === 'fiado' || antes.classe === 'juros') {
      await client.query('ROLLBACK');
      return res.status(200).json({ acertado: false, motivo: 'NADA_A_ACERTAR', antes, depois: antes });
    }

    if (antes.classe === 'parcelas_a_mais' || antes.classe === 'credito') {
      if (lado === 'saldo') {
        const r = await equilibrio.encolher(client, { companyId, customerId, amount: antes.diferenca });
        feito = { acao: 'tirar_das_parcelas', valor: r.encolhido, parcelas: r.parcelas };
      } else {
        if (antes.classe === 'credito') {
          const e = new Error('Este cliente tem crédito na loja. Para manter as parcelas, lance a compra que falta na ficha.');
          e.status = 422; e.code = 'CLIENTE_COM_CREDITO'; throw e;
        }
        await insertLedger(client, {
          companyId, customerId, accountId: null, createdBy,
          type: 'debit', amount: antes.diferenca, paymentMethod: null,
          notes: 'Acerto da conta: as parcelas estavam certas',
        });
        feito = { acao: 'somar_ao_saldo', valor: antes.diferenca };
      }
    } else if (antes.classe === 'parcelas_a_menos') {
      if (lado === 'saldo') {
        const e = new Error('Para refazer as parcelas, escolha em quantas vezes e a data da primeira.');
        e.status = 422; e.code = 'USE_RENEGOCIAR'; throw e;
      }
      await insertLedger(client, {
        companyId, customerId, accountId: null, createdBy,
        type: 'refund', amount: antes.diferenca, paymentMethod: 'crediario_ajuste',
        notes: 'Acerto da conta: as parcelas estavam certas',
      });
      await reduceReceivables(client, companyId, customerId, antes.diferenca);
      feito = { acao: 'baixar_do_saldo', valor: antes.diferenca };
    }

    try { await creditLedger._updateCreditUsed(client, companyId, customerId); } catch (_) {}
    const depois = await equilibrio.conferir(client, companyId, customerId);
    const corpo = { acertado: true, ...feito, antes, depois };

    // Rastro do acerto (mesma tabela de recibos da renegociacao). Tabela
    // ausente nao derruba o acerto.
    await client.query('SAVEPOINT acerto_recibo');
    try {
      await client.query(
        `INSERT INTO credit_reschedule_receipts
           (company_id, customer_id, account_id, idempotency_key, fingerprint, result)
         VALUES ($1, $2, NULL, $3, $4, $5)`,
        [companyId, customerId, 'acerto-' + randomUUID(), 'acerto:' + lado,
         JSON.stringify({ kind: 'acerto_conferencia', ...corpo })]
      );
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT acerto_recibo');
      if (e.code !== '42P01' && e.code !== '42703') throw e;
    }

    await client.query('COMMIT');
    return res.status(200).json(corpo);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    return falha(res, err, 'POST');
  } finally {
    client.release();
  }
});

module.exports = router;
