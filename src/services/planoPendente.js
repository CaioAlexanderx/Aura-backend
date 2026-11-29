// ============================================================
// AURA. — Troca de plano pendente (E3, 29/11/2026; migration 482)
//
// A regra: gerar o Pix (ou o cartao que ficou em analise) NAO muda a loja.
// A assinatura atual segue viva e companies segue no plano e no
// billing_status de antes (trial continua trial, active continua active).
// A assinatura nova nasce na Asaas, porque e dela que sai o QR, mas fica
// guardada aqui, em plano_pendencias. So a confirmacao do pagamento
// (webhook) grava plano, ciclo e assinatura em companies e cancela a antiga.
//
//   criarPendencia          grava a nova; a pendente anterior vira 'substituida'
//   promover                webhook: pagamento confirmado da pendencia
//                           ('pendente'), ou tardio de uma ja substituida ou
//                           expirada ('pago_tardio': aplica o plano pago e
//                           deixa log de conferencia, dinheiro nunca se perde)
//   encerrarSeVencida       webhook: Pix venceu sem pagar -> 'expirada', encerra
//                           a assinatura pendente na Asaas, devolve o cupom
//   manutencao              job: expira o que ficou, encerra assinaturas mortas
//                           e repete o cancelamento da antiga que falhou
//   cancelarAntigaAposTroca trocas imediatas (cartao aprovado, dias gratis):
//                           cancela a antiga DEPOIS de a nova existir; falha
//                           vira linha para o job repetir
//
// Nada daqui lanca para o webhook: toda falha vai ao log com RECONCILIAR.
// Todas as funcoes aceitam deps = { db, asaas } para teste.
// ============================================================
'use strict';

const defaultDb = require('../config/database');
const { asaas: defaultAsaas } = require('./asaasClient');
const { releaseCoupon, reserveCoupon, recordRedemption } = require('./checkoutCoupon');
const subscriptionDiscount = require('./subscriptionDiscount');
const { marcarEncerramentoPedido } = require('./assinaturasAsaas');

const MAX_TENTATIVAS = 48;
const MOTIVO_ENCERRAMENTO = 'troca_de_plano';
const DIA_MS = 86400000;
// Folga depois do vencimento do Pix: o PAYMENT_OVERDUE da Asaas chega na
// manha seguinte; o job so expira quem passou desta folga sem evento.
const FOLGA_EXPIRACAO_MS = DIA_MS;

function resolver(deps = {}) {
  return { db: deps.db || defaultDb, asaas: deps.asaas || defaultAsaas };
}

// A Asaas ja nao tem a assinatura (apagada antes, ou nunca existiu): para o
// nosso fim e o mesmo que cancelada.
function jaNaoExiste(err) {
  return /404|n[aã]o encontrad|not found|removid/i.test(String((err && err.message) || ''));
}

/** A tabela da 482 existe? So o 42P01 diz "nao"; qualquer outra coisa segue. */
let _pronta = false;
async function disponivel(deps = {}) {
  if (_pronta) return true;
  const { db } = resolver(deps);
  try {
    await db.query('SELECT 1 FROM plano_pendencias LIMIT 0');
    _pronta = true;
    return true;
  } catch (err) {
    if (err && err.code === '42P01') return false;
    return true;
  }
}
function _resetProntaParaTeste() { _pronta = false; }

async function auditar(db, { companyId, action, detail, metadata }) {
  try {
    await db.query(
      `INSERT INTO audit_log (user_id, company_id, action, detail, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [null, companyId, action, detail || null, JSON.stringify(metadata || {})]
    );
  } catch (err) {
    console.error('[planoPendente] audit_log falhou (' + action + '): ' + err.message);
  }
}

/** Forma que o app recebe (GET /status e resposta do /subscribe). */
function descreverPendencia(row) {
  if (!row) return null;
  const expira = row.expira_em ? new Date(row.expira_em) : null;
  return {
    plan: row.plano,
    cycle: row.ciclo,
    billing_type: row.billing_type,
    payment_id: row.asaas_payment_id || null,
    subscription_id: row.asaas_subscription_id || null,
    expires_at: expira && !isNaN(expira.getTime()) ? expira.toISOString() : null,
  };
}

/** A pendente de hoje da loja (ou null; tabela ausente tambem e null). */
async function buscarPendente(companyId, deps = {}) {
  const { db } = resolver(deps);
  try {
    const r = await db.query(
      `SELECT * FROM plano_pendencias WHERE company_id = $1 AND status = 'pendente' LIMIT 1`,
      [companyId]
    );
    return (r && r.rows && r.rows[0]) || null;
  } catch (err) {
    if (!err || err.code !== '42P01') console.error('[planoPendente] buscarPendente falhou: ' + (err && err.message));
    return null;
  }
}

/** Quando o Pix deixa de valer: o que a Asaas disse, senao o fim do dia do vencimento (Brasilia). */
function expiracaoDoPix({ expirationDate, dueDate, agora = Date.now() }) {
  if (expirationDate) {
    const s = String(expirationDate).trim().replace(' ', 'T');
    const t = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + '-03:00');
    if (!isNaN(t)) return new Date(t);
  }
  const d = String(dueDate || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const t = Date.parse(d + 'T23:59:59-03:00');
    if (!isNaN(t)) return new Date(t);
  }
  return new Date(agora + 2 * DIA_MS);
}

// ── encerramentos ───────────────────────────────────────────────

/** Cancela uma assinatura na Asaas. { ok, erro? }. Nunca lanca. */
async function cancelarNaAsaas(subscriptionId, { companyId = null } = {}, deps = {}) {
  const { db, asaas } = resolver(deps);
  if (!subscriptionId) return { ok: true, vazio: true };
  // A troca e da Aura: o SUBSCRIPTION_DELETED seguinte nao vira e-mail de cancelamento.
  await marcarEncerramentoPedido(db, subscriptionId, { companyId, motivo: MOTIVO_ENCERRAMENTO });
  try {
    await asaas('DELETE', '/subscriptions/' + subscriptionId);
    return { ok: true };
  } catch (err) {
    if (jaNaoExiste(err)) return { ok: true, jaNaoExistia: true };
    return { ok: false, erro: String((err && err.message) || err) };
  }
}

/** Devolve o uso do cupom da pendencia, uma unica vez (coupon_reservado). */
async function liberarCupomDaPendencia(row, deps = {}) {
  const { db } = resolver(deps);
  if (!row || !row.id || !row.coupon_id) return false;
  try {
    const r = await db.query(
      `UPDATE plano_pendencias SET coupon_reservado = FALSE, updated_at = NOW()
        WHERE id = $1 AND coupon_reservado = TRUE RETURNING coupon_id`,
      [row.id]
    );
    if (r && r.rows && r.rows.length) {
      await releaseCoupon(r.rows[0].coupon_id);
      return true;
    }
  } catch (err) {
    console.error('[planoPendente] RECONCILIAR: cupom da pendencia ' + row.id + ' nao liberado: ' + err.message);
  }
  return false;
}

// A escolha de acessos (p-106) gravada para a assinatura/cobranca que morreu
// nao pode sobrar em companies.
async function limparAcessosDe(companyId, subscriptionId, paymentId, deps = {}) {
  const { db } = resolver(deps);
  try {
    await db.query(
      `UPDATE companies
          SET pending_extra_seats = NULL,
              pending_extra_seats_subscription_id = NULL,
              pending_extra_seats_payment_id = NULL,
              pending_extra_seats_at = NULL,
              updated_at = NOW()
        WHERE id = $1 AND pending_extra_seats IS NOT NULL
          AND ((pending_extra_seats_subscription_id IS NOT NULL AND pending_extra_seats_subscription_id = $2)
            OR (pending_extra_seats_payment_id IS NOT NULL AND pending_extra_seats_payment_id = $3))`,
      [companyId, subscriptionId || null, paymentId || null]
    );
  } catch (err) {
    if (!err || err.code !== '42703') console.error('[planoPendente] acessos pendentes nao limpos: ' + (err && err.message));
  }
}

/**
 * Pendencia que morreu ('substituida' ou 'expirada'): encerra a assinatura
 * dela na Asaas (senao cobraria e mandaria e-mail de atraso), devolve o cupom
 * e limpa os acessos pendentes. Falha na Asaas fica na linha, para o job.
 */
async function encerrarMorta(row, deps = {}) {
  const { db } = resolver(deps);
  if (!row) return { ok: true };
  await liberarCupomDaPendencia(row, deps);
  await limparAcessosDe(row.company_id, row.asaas_subscription_id, row.asaas_payment_id, deps);
  const r = await cancelarNaAsaas(row.asaas_subscription_id, { companyId: row.company_id }, deps);
  try {
    if (r.ok) {
      await db.query(
        `UPDATE plano_pendencias SET subscription_ended_at = NOW(), ultimo_erro = NULL, updated_at = NOW() WHERE id = $1`,
        [row.id]
      );
    } else {
      await db.query(
        `UPDATE plano_pendencias SET tentativas = tentativas + 1, ultimo_erro = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, r.erro]
      );
      console.error('[BILLING] RECONCILIAR: assinatura ' + row.asaas_subscription_id + ' da pendencia ' + row.id +
        ' (' + row.status + ') nao foi encerrada na Asaas: ' + r.erro + ' — o job repete');
    }
  } catch (err) {
    console.error('[planoPendente] marca de encerramento nao gravada (' + row.id + '): ' + err.message);
  }
  return r;
}

async function encerrarMortas(rows, deps = {}) {
  for (const row of rows || []) await encerrarMorta(row, deps);
}

/**
 * A assinatura nova foi criada na Asaas mas a troca nao andou (QR nao saiu,
 * cupom nao aplicou, pendencia nao gravou...): encerra para nao cobrar nem
 * mandar e-mail. Se a Asaas recusar, deixa uma linha 'expirada' para o job
 * repetir. Nunca lanca.
 */
async function encerrarAssinaturaNova({ companyId, subscriptionId, plano, ciclo, billingType, valor, motivo }, deps = {}) {
  const { db } = resolver(deps);
  if (!subscriptionId) return { ok: true, vazio: true };
  const r = await cancelarNaAsaas(subscriptionId, { companyId }, deps);
  if (r.ok) return r;
  console.error('[BILLING] RECONCILIAR: assinatura ' + subscriptionId + ' criada para a loja ' + companyId +
    ' e nao encerrada (' + (motivo || 'troca nao concluida') + '): ' + r.erro + ' — o job repete');
  try {
    await db.query(
      `INSERT INTO plano_pendencias
         (company_id, status, plano, ciclo, billing_type, valor, asaas_subscription_id, expira_em,
          motivo, encerrada_em, tentativas, ultimo_erro)
       VALUES ($1, 'expirada', $2, $3, $4, $5, $6, NOW(), $7, NOW(), 1, $8)`,
      [companyId, plano || '-', ciclo || '-', billingType || '-', valor != null ? valor : null, subscriptionId,
        motivo || 'falha_na_criacao', r.erro]
    );
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: assinatura ' + subscriptionId + ' nao ficou registrada para repeticao: ' + err.message);
  }
  return r;
}

// ── criar ───────────────────────────────────────────────────────

const INSERIR_SQL = `
  INSERT INTO plano_pendencias
    (company_id, plano, ciclo, billing_type, valor, asaas_subscription_id, asaas_payment_id,
     proximo_vencimento, expira_em, antiga_subscription_id, coupon_id, coupon_code,
     coupon_reservado, dados)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
  RETURNING *`;

/**
 * Grava a pendencia nova. A 'pendente' anterior da loja vira 'substituida'
 * (devolvida em `substituidas`: quem chama encerra as assinaturas delas com
 * encerrarMortas DEPOIS de gravar). Duas chamadas ao mesmo tempo (clique em
 * dobro): o indice de uma pendente por loja desempata e a perdedora tenta de
 * novo; a mais recente fica.
 * @returns {Promise<{ nova: object, substituidas: object[] }>}
 */
async function criarPendencia(p, deps = {}) {
  const { db } = resolver(deps);
  const substituidas = [];
  let ultimo = null;
  for (let tentativa = 0; tentativa < 3; tentativa += 1) {
    const ant = await db.query(
      `UPDATE plano_pendencias
          SET status = 'substituida', motivo = 'substituida', encerrada_em = NOW(), updated_at = NOW()
        WHERE company_id = $1 AND status = 'pendente'
        RETURNING *`,
      [p.companyId]
    );
    if (ant && ant.rows) substituidas.push(...ant.rows);
    try {
      const r = await db.query(INSERIR_SQL, [
        p.companyId, p.plano, p.ciclo, p.billingType, p.valor != null ? p.valor : null,
        p.subscriptionId, p.paymentId || null, p.proximoVencimento || null,
        p.expiraEm instanceof Date ? p.expiraEm.toISOString() : p.expiraEm,
        p.antigaSubscriptionId || null, p.couponId || null, p.couponCode || null,
        !!p.couponReservado, JSON.stringify(p.dados || {}),
      ]);
      return { nova: r.rows[0], substituidas };
    } catch (err) {
      if (!err || err.code !== '23505') throw err;
      ultimo = err;
    }
  }
  const erro = new Error('Outra troca de plano foi gerada ao mesmo tempo: ' + (ultimo && ultimo.message));
  erro.substituidas = substituidas;
  throw erro;
}

// ── confirmar ───────────────────────────────────────────────────

const CANDIDATA_SQL = `
  SELECT * FROM plano_pendencias
   WHERE company_id = $1
     AND status IN ('pendente', 'substituida', 'expirada')
     AND ((asaas_payment_id IS NOT NULL AND asaas_payment_id = $2)
       OR asaas_subscription_id = $3)
   ORDER BY (status = 'pendente') DESC, created_at DESC
   LIMIT 1`;

/** A cobranca do webhook e de alguma pendencia desta loja? (a mais recente, 'pendente' primeiro) */
async function acharDaCobranca(companyId, payment, deps = {}) {
  const { db } = resolver(deps);
  if (!companyId || !payment) return null;
  const pay = payment.id ? String(payment.id) : '';
  const sub = payment.subscription ? String(payment.subscription) : '';
  if (!pay && !sub) return null;
  try {
    const r = await db.query(CANDIDATA_SQL, [companyId, pay || null, sub || '-']);
    return (r && r.rows && r.rows[0]) || null;
  } catch (err) {
    if (!err || err.code !== '42P01') console.error('[planoPendente] busca da pendencia falhou: ' + (err && err.message));
    return null;
  }
}

/**
 * Vencimento sem pagamento (PAYMENT_OVERDUE da cobranca da pendencia):
 * a pendencia expira, a assinatura dela e encerrada, o cupom volta. Nao muda
 * a loja nem gera atraso. Devolve a linha expirada ou null (nao era pendente).
 */
async function encerrarSeVencida(row, motivo, deps = {}) {
  const { db } = resolver(deps);
  if (!row) return null;
  if (row.status !== 'pendente') {
    // Ja morta: o vencimento nao e atraso de ninguem; so garante que a
    // assinatura dela nao ficou viva na Asaas.
    if (!row.subscription_ended_at) await encerrarMorta(row, deps);
    return row;
  }
  try {
    const r = await db.query(
      `UPDATE plano_pendencias
          SET status = 'expirada', motivo = $2, encerrada_em = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'pendente' RETURNING *`,
      [row.id, motivo || 'nao_pago']
    );
    const morta = r && r.rows && r.rows[0];
    if (!morta) return null;
    await encerrarMorta(morta, deps);
    await auditar(db, {
      companyId: morta.company_id, action: 'plano_pendente.expirada',
      detail: 'Troca para ' + morta.plano + ' (' + morta.ciclo + ') nao paga: pendencia encerrada, plano e cobranca da loja intactos',
      metadata: { pendencia_id: morta.id, assinatura: morta.asaas_subscription_id, pagamento: morta.asaas_payment_id, motivo: motivo || 'nao_pago' },
    });
    return morta;
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: pendencia ' + row.id + ' nao encerrada: ' + err.message);
    return null;
  }
}

/**
 * Pagamento confirmado de uma cobranca da pendencia. Grava plano, ciclo e
 * assinatura nova em companies (NAO mexe em billing_status nem em
 * last_payment_date: o webhook segue o caminho de sempre logo depois), cancela
 * a antiga, e so entao registra desconto e resgate do cupom.
 *
 * Pagamento tardio (a pendencia ja foi 'substituida' ou 'expirada' e a
 * assinatura dela encerrada): o dinheiro entrou, entao o plano pago vale
 * (plano e ciclo; a assinatura da loja nao muda) e fica o log de conferencia.
 *
 * Idempotente: a linha e reivindicada atomicamente; reenvio nao repete nada.
 * Nunca lanca. Devolve null quando a cobranca nao e de pendencia.
 */
async function promover({ company, payment }, deps = {}) {
  const { db } = resolver(deps);
  try {
    const cand = await acharDaCobranca(company.id, payment, deps);
    if (!cand) return null;
    const tardio = cand.status !== 'pendente';

    const lido = await db.query('SELECT asaas_subscription_id FROM companies WHERE id = $1', [company.id]);
    const atual = (lido && lido.rows && lido.rows[0] && lido.rows[0].asaas_subscription_id) || null;
    const antiga = !tardio && atual && atual !== cand.asaas_subscription_id ? atual : null;

    const claim = await db.query(
      `UPDATE plano_pendencias
          SET status = 'aplicada', motivo = $3, aplicada_em = NOW(), encerrada_em = COALESCE(encerrada_em, NOW()),
              antiga_subscription_id = $4, coupon_reservado = FALSE, updated_at = NOW()
        WHERE id = $1 AND status = $2
        RETURNING *`,
      [cand.id, cand.status, tardio ? 'pago_tardio' : 'pago', antiga]
    );
    const row = claim && claim.rows && claim.rows[0];
    if (!row) return null; // outra entrega do mesmo evento chegou primeiro

    try {
      await aplicarNaEmpresa(row, tardio, company, payment, cand, antiga, deps);
    } catch (err) {
      // A empresa nao mudou: devolve a pendencia ao estado de antes para o
      // reenvio do evento (ou o job) tentar de novo.
      await db.query(
        `UPDATE plano_pendencias SET status = $2, motivo = NULL, aplicada_em = NULL,
                coupon_reservado = $3, antiga_subscription_id = $4, updated_at = NOW()
          WHERE id = $1 AND status = 'aplicada'`,
        [row.id, cand.status, !!cand.coupon_reservado, cand.antiga_subscription_id || null]
      ).catch(() => {});
      throw err;
    }

    await registrarCupomEDesconto(row, cand, company, deps);

    let cancelamento = 'sem_antiga';
    if (antiga) cancelamento = await cancelarAntigaDaLinha(row, antiga, deps);

    return { aplicada: row, tardio, antiga, cancelamento };
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: promocao da pendencia da loja ' + (company && company.id) +
      ' (pagamento ' + (payment && payment.id) + ') falhou: ' + err.message);
    return null;
  }
}

// A parte que escreve em companies. Lanca se o UPDATE falhar (promover reverte).
async function aplicarNaEmpresa(row, tardio, company, payment, cand, antiga, deps = {}) {
  const { db } = resolver(deps);
  {
    if (tardio) {
      await db.query(
        `UPDATE companies SET plan = $1, billing_cycle = $2, updated_at = NOW() WHERE id = $3`,
        [row.plano, row.ciclo, company.id]
      );
      console.error('[BILLING] RECONCILIAR: pagamento ' + payment.id + ' chegou depois de a pendencia ' + row.id +
        ' ser ' + cand.status + ' — plano ' + row.plano + '/' + row.ciclo + ' aplicado (dinheiro recebido); a assinatura ' +
        row.asaas_subscription_id + ' ja tinha sido encerrada na Asaas, conferir a recorrencia da loja ' + company.id);
      await auditar(db, {
        companyId: company.id, action: 'plano_pendente.pagamento_tardio',
        detail: 'Pagamento da troca para ' + row.plano + ' chegou depois de a pendencia ser ' + cand.status + ': plano aplicado, conferir a assinatura',
        metadata: { pendencia_id: row.id, estado_antes: cand.status, pagamento: payment.id, assinatura_encerrada: row.asaas_subscription_id },
      });
    } else {
      await db.query(
        `UPDATE companies
            SET plan = $1, asaas_subscription_id = $2, billing_cycle = $3,
                next_billing_date = COALESCE($4::date, next_billing_date),
                updated_at = NOW()
          WHERE id = $5`,
        [row.plano, row.asaas_subscription_id, row.ciclo, row.proximo_vencimento || null, company.id]
      );
      company.asaas_subscription_id = row.asaas_subscription_id;
      company.plan = row.plano;
      await auditar(db, {
        companyId: company.id, action: 'plano_pendente.aplicada',
        detail: 'Pagamento confirmado: plano ' + row.plano + ' (' + row.ciclo + ') aplicado',
        metadata: { pendencia_id: row.id, pagamento: payment.id, assinatura_nova: row.asaas_subscription_id, assinatura_antiga: antiga },
      });
      if (antiga) {
        // O desconto de varios meses da assinatura antiga se perde na troca
        // (regra comercial); o da nova entra logo abaixo.
        const lost = await subscriptionDiscount.loseDiscount(db, company.id, 'plan_change');
        if (lost) console.log('[BILLING] Desconto em andamento perdido na troca de assinatura — company=' + company.id);
      }
      // A escolha de acessos ligada a assinatura antiga nao vale para a nova.
      if (antiga) await limparAcessosDe(company.id, antiga, null, deps);
    }
  }
}

// Desconto de varios meses e resgate do cupom: so agora, com o pagamento.
async function registrarCupomEDesconto(row, candAntes, company, deps = {}) {
  const { db } = resolver(deps);
  const d = row.dados || {};
  try {
    if (row.coupon_id) {
      // A reserva ja estava feita, salvo se foi devolvida (pendencia
      // substituida/expirada ou cupom liberado antes de gerar outro Pix):
      // tenta reservar de novo; se esgotou, o resgate fica registrado mesmo
      // assim (o desconto ja foi cobrado) e o log diz.
      if (!candAntes.coupon_reservado) {
        const ok = await reserveCoupon(row.coupon_id);
        if (!ok) console.error('[BILLING] RECONCILIAR: cupom ' + row.coupon_code + ' esgotado ao confirmar o pagamento tardio da pendencia ' + row.id);
      }
      if (d.recurring_discount && d.first_full_due_date) {
        await subscriptionDiscount.startDiscount(db, {
          companyId: company.id, userId: d.user_id || null, codeId: row.coupon_id, code: row.coupon_code,
          subscriptionId: row.asaas_subscription_id, billingType: row.billing_type,
          discountAmount: d.discount_amount, months: d.discount_months,
          chargedUpfront: d.charged_upfront || 0, firstFullDueDate: d.first_full_due_date,
        });
      }
      await recordRedemption({
        companyId: company.id, userId: d.user_id || null, codeId: row.coupon_id, code: row.coupon_code,
        type: d.coupon_type || null, discountPct: d.discount_pct || 0, discountValue: d.discount_value || 0,
        discountMonths: d.discount_months || 1, trialDays: 0, plan: row.plano, cycle: row.ciclo,
        billingType: row.billing_type, recurringValue: d.recurring_value != null ? d.recurring_value : null,
        chargedValue: d.charged_value != null ? d.charged_value : null,
        paymentId: row.asaas_payment_id, subscriptionId: row.asaas_subscription_id,
      });
    }
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: cupom/desconto da pendencia ' + row.id + ' nao registrados: ' + err.message);
  }
}

// Cancela a assinatura antiga e deixa a marca na linha: antiga_cancelada_em
// (feito) ou tentativas/ultimo_erro (o job repete). 'ok' | 'falhou'.
async function cancelarAntigaDaLinha(row, antiga, deps = {}) {
  const { db } = resolver(deps);
  const r = await cancelarNaAsaas(antiga, { companyId: row.company_id }, deps);
  try {
    if (r.ok) {
      await db.query(`UPDATE plano_pendencias SET antiga_cancelada_em = NOW(), ultimo_erro = NULL, updated_at = NOW() WHERE id = $1`, [row.id]);
      return 'ok';
    }
    await db.query(
      `UPDATE plano_pendencias SET tentativas = tentativas + 1, ultimo_erro = $2, updated_at = NOW() WHERE id = $1`,
      [row.id, r.erro]
    );
    console.error('[BILLING] RECONCILIAR: plano novo pago, mas a assinatura antiga ' + antiga + ' da loja ' + row.company_id +
      ' nao foi cancelada na Asaas: ' + r.erro + ' — o job repete; ate la as duas cobram');
  } catch (err) {
    console.error('[planoPendente] marca do cancelamento da antiga nao gravada: ' + err.message);
  }
  return 'falhou';
}

/**
 * Trocas imediatas (cartao aprovado, cupom de dias gratis): a nova ja existe e
 * ja foi gravada em companies; agora cancela a antiga. Se a Asaas recusar, a
 * troca vale e fica uma linha 'aplicada' para o job repetir.
 * @returns {Promise<'ok'|'falhou'|'sem_antiga'>}
 */
async function cancelarAntigaAposTroca({ companyId, antigaId, novaId, plano, ciclo, billingType, valor }, deps = {}) {
  const { db } = resolver(deps);
  if (!antigaId || antigaId === novaId) return 'sem_antiga';
  const r = await cancelarNaAsaas(antigaId, { companyId }, deps);
  if (r.ok) return 'ok';
  console.error('[BILLING] RECONCILIAR: plano novo valendo, mas a assinatura antiga ' + antigaId + ' da loja ' + companyId +
    ' nao foi cancelada na Asaas: ' + r.erro + ' — o job repete; ate la as duas cobram');
  try {
    await db.query(
      `INSERT INTO plano_pendencias
         (company_id, status, plano, ciclo, billing_type, valor, asaas_subscription_id, expira_em,
          antiga_subscription_id, motivo, aplicada_em, encerrada_em, tentativas, ultimo_erro)
       VALUES ($1, 'aplicada', $2, $3, $4, $5, $6, NOW(), $7, 'troca_imediata', NOW(), NOW(), 1, $8)`,
      [companyId, plano, ciclo, billingType, valor != null ? valor : null, novaId, antigaId, r.erro]
    );
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: cancelamento da antiga ' + antigaId + ' nao ficou registrado para repeticao: ' + err.message);
  }
  return 'falhou';
}

// ── job ─────────────────────────────────────────────────────────

const PAGOS = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'];

async function manutencao({ agora = new Date() } = {}, deps = {}) {
  const { db, asaas } = resolver(deps);
  const resumo = { expiradas: 0, pagasSemWebhook: 0, mortasEncerradas: 0, antigasCanceladas: 0, falhas: 0 };

  // 1. Pendente que passou do prazo sem evento.
  try {
    const corte = new Date(agora.getTime() - FOLGA_EXPIRACAO_MS).toISOString();
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias WHERE status = 'pendente' AND expira_em < $1 ORDER BY expira_em LIMIT 50`,
      [corte]
    );
    for (const row of rows || []) {
      try {
        if (row.asaas_payment_id) {
          let real = null;
          try {
            real = await asaas('GET', '/payments/' + encodeURIComponent(row.asaas_payment_id));
          } catch (err) {
            if (!jaNaoExiste(err)) { resumo.falhas += 1; continue; } // nao sabe: tenta na proxima volta
          }
          if (real && PAGOS.includes(real.status)) {
            // Dinheiro entrou e o webhook nao chegou: nao expira. Quem repete
            // o evento (ou a equipe) aplica pelo caminho normal.
            resumo.pagasSemWebhook += 1;
            console.error('[BILLING] RECONCILIAR: cobranca ' + row.asaas_payment_id + ' da pendencia ' + row.id +
              ' esta paga na Asaas e a loja ' + row.company_id + ' segue sem o plano ' + row.plano + ' — reenviar o evento');
            continue;
          }
        }
        if (await encerrarSeVencida(row, 'nao_pago', deps)) resumo.expiradas += 1;
      } catch (err) {
        resumo.falhas += 1;
        console.error('[planoPendente] manutencao da pendencia ' + row.id + ': ' + err.message);
      }
    }
  } catch (err) {
    if (!err || err.code !== '42P01') { resumo.falhas += 1; console.error('[planoPendente] manutencao (expirar): ' + (err && err.message)); }
    else return resumo;
  }

  // 2. Assinaturas de pendencias mortas ainda vivas na Asaas.
  try {
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias
        WHERE status IN ('expirada', 'substituida') AND subscription_ended_at IS NULL AND tentativas < $1
        ORDER BY updated_at LIMIT 50`,
      [MAX_TENTATIVAS]
    );
    for (const row of rows || []) {
      const r = await encerrarMorta(row, deps);
      if (r && r.ok) resumo.mortasEncerradas += 1; else resumo.falhas += 1;
    }
  } catch (err) {
    resumo.falhas += 1;
    console.error('[planoPendente] manutencao (mortas): ' + (err && err.message));
  }

  // 3. Antiga que o cancelamento recusou depois de o plano novo valer.
  try {
    const { rows } = await db.query(
      `SELECT p.*, c.asaas_subscription_id AS atual
         FROM plano_pendencias p JOIN companies c ON c.id = p.company_id
        WHERE p.status = 'aplicada' AND p.antiga_subscription_id IS NOT NULL
          AND p.antiga_cancelada_em IS NULL AND p.tentativas < $1
        ORDER BY p.updated_at LIMIT 50`,
      [MAX_TENTATIVAS]
    );
    for (const row of rows || []) {
      // Nunca cancela a assinatura que a loja usa hoje.
      if (row.atual && row.atual === row.antiga_subscription_id) {
        await db.query(`UPDATE plano_pendencias SET antiga_cancelada_em = NOW(), ultimo_erro = 'antiga e a atual: nada a cancelar', updated_at = NOW() WHERE id = $1`, [row.id]);
        continue;
      }
      const r = await cancelarAntigaDaLinha(row, row.antiga_subscription_id, deps);
      if (r === 'ok') resumo.antigasCanceladas += 1; else resumo.falhas += 1;
    }
  } catch (err) {
    resumo.falhas += 1;
    console.error('[planoPendente] manutencao (antigas): ' + (err && err.message));
  }
  return resumo;
}

module.exports = {
  MAX_TENTATIVAS,
  disponivel,
  _resetProntaParaTeste,
  descreverPendencia,
  buscarPendente,
  expiracaoDoPix,
  cancelarNaAsaas,
  encerrarAssinaturaNova,
  liberarCupomDaPendencia,
  encerrarMorta,
  encerrarMortas,
  criarPendencia,
  acharDaCobranca,
  encerrarSeVencida,
  promover,
  cancelarAntigaAposTroca,
  manutencao,
};
