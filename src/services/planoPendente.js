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
//   promover                webhook/job: pagamento confirmado da pendencia. O
//                           claim da linha e a escrita em companies sao UMA
//                           instrucao so (atomica); a Asaas fica fora dela.
//                           Pendencia morta paga ('pago_tardio'): assinatura
//                           ainda viva e adotada; ja apagada, e recriada.
//   encerrarSeVencida       Pix venceu sem pagar -> 'expirada' (antes confere
//                           na Asaas se nao foi paga)
//   manutencao              job: promove o pago sem webhook, expira, encerra
//                           assinaturas mortas, cancela antigas e recria
//                           recorrencia, com espera crescente (ate 1 dia)
//   cancelarAntigaAposTroca trocas imediatas (cartao aprovado, dias gratis)
//
// Nada daqui lanca para o webhook: toda falha vai ao log com RECONCILIAR e,
// quando e dinheiro, ao sino da equipe.
// Todas as funcoes aceitam deps = { db, asaas, notificar } para teste.
// ============================================================
'use strict';

const defaultDb = require('../config/database');
const { asaas: defaultAsaas } = require('./asaasClient');
const { releaseCoupon, reserveCoupon, recordRedemption } = require('./checkoutCoupon');
const subscriptionDiscount = require('./subscriptionDiscount');
const { marcarEncerramentoPedido } = require('./assinaturasAsaas');
const acessosPendentes = require('./acessosPendentes');

const MOTIVO_ENCERRAMENTO = 'troca_de_plano';
const DIA_MS = 86400000;
const FOLGA_EXPIRACAO_MS = DIA_MS;
const ESPERA_MINIMA_DO_JOB_MS = 15 * 60 * 1000;
const ALERTA_A_PARTIR_DE = 5;
const PAGOS = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'];
const EM_ANALISE = ['AWAITING_RISK_ANALYSIS'];
const EMPRESA_DA_EQUIPE_PADRAO = '645c1325-8865-48be-af6f-430d93fb2b6c';

function resolver(deps = {}) {
  return {
    db: deps.db || defaultDb,
    asaas: deps.asaas || defaultAsaas,
    notificar: deps.notificar || null,
  };
}

// A Asaas ja nao tem o recurso: SO o status HTTP 404 diz isso (texto de erro
// nao serve: "removida" pode vir em erro de outra coisa).
function jaNaoExiste(err) {
  return !!err && err.asaasStatus === 404;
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

function empresaDaEquipe() {
  return String(process.env.PIX_AUTO_ALERT_COMPANY_ID || '').trim() || EMPRESA_DA_EQUIPE_PADRAO;
}

/** Aviso no sino da equipe (alem do log). Nunca lanca. */
async function alertarEquipe({ titulo, corpo, chave }, deps = {}) {
  const { notificar } = resolver(deps);
  try {
    if (notificar) return await notificar({ title: titulo, body: corpo, dedupeKey: chave });
    const appNotifications = require('./appNotifications');
    return await appNotifications.notifyCompany(empresaDaEquipe(), { title: titulo, body: corpo, dedupeKey: chave });
  } catch (err) {
    console.error('[planoPendente] aviso da equipe nao enviado: ' + err.message);
    return null;
  }
}

const hojeBrt = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);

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

/** Cobrancas que NAO contam como atraso da loja: assinaturas/cobrancas de pendencia morta e a assinatura antiga trocada. */
async function ignoradasDaEmpresa(companyId, deps = {}) {
  const { db } = resolver(deps);
  const vazio = { subs: [], pays: [] };
  if (!companyId) return vazio;
  try {
    const r = await db.query(
      `SELECT status, asaas_subscription_id AS sub, asaas_payment_id AS pay, antiga_subscription_id AS antiga
         FROM plano_pendencias
        WHERE company_id = $1
          AND (status IN ('expirada', 'substituida') OR (status = 'aplicada' AND antiga_subscription_id IS NOT NULL))`,
      [companyId]
    );
    const rows = r && Array.isArray(r.rows) ? r.rows : [];
    const subs = new Set(); const pays = new Set();
    for (const l of rows) {
      if (l.status === 'aplicada') { if (l.antiga) subs.add(String(l.antiga)); continue; }
      if (l.sub) subs.add(String(l.sub));
      if (l.pay) pays.add(String(l.pay));
    }
    return { subs: [...subs], pays: [...pays] };
  } catch (err) {
    if (!err || err.code !== '42P01') console.error('[planoPendente] cobrancas ignoradas nao lidas: ' + (err && err.message));
    return vazio;
  }
}

/** A cobranca do webhook e da assinatura ANTIGA que uma troca ja substituiu? (o vencimento dela nao atrasa a loja) */
async function ehDaAntigaTrocada(companyId, payment, deps = {}) {
  const { db } = resolver(deps);
  const sub = payment && payment.subscription ? String(payment.subscription) : '';
  if (!companyId || !sub) return false;
  try {
    const r = await db.query(
      `SELECT 1 FROM plano_pendencias WHERE company_id = $1 AND status = 'aplicada' AND antiga_subscription_id = $2 LIMIT 1`,
      [companyId, sub]
    );
    return !!(r && r.rows && r.rows.length);
  } catch (err) {
    return false;
  }
}

// ── Asaas ───────────────────────────────────────────────────────

/** Cancela uma assinatura na Asaas. { ok, erro? }. Nunca lanca. */
async function cancelarNaAsaas(subscriptionId, { companyId = null } = {}, deps = {}) {
  const { db, asaas } = resolver(deps);
  if (!subscriptionId) return { ok: true, vazio: true };
  await marcarEncerramentoPedido(db, subscriptionId, { companyId, motivo: MOTIVO_ENCERRAMENTO });
  try {
    await asaas('DELETE', '/subscriptions/' + subscriptionId);
    return { ok: true };
  } catch (err) {
    if (jaNaoExiste(err)) return { ok: true, jaNaoExistia: true };
    return { ok: false, erro: String((err && err.message) || err) };
  }
}

/** Le a cobranca na Asaas: { real, status } ou { erro } / { naoExiste }. Nunca lanca. */
async function lerCobranca(paymentId, deps = {}) {
  const { asaas } = resolver(deps);
  if (!paymentId) return { semCobranca: true };
  try {
    const real = await asaas('GET', '/payments/' + encodeURIComponent(paymentId));
    return real && real.id ? { real, status: real.status } : { erro: 'resposta sem cobranca' };
  } catch (err) {
    if (jaNaoExiste(err)) return { naoExiste: true };
    return { erro: String((err && err.message) || err) };
  }
}

const dataDoPagamento = (p) => {
  const v = p && (p.paymentDate || p.confirmedDate || p.clientPaymentDate);
  const s = v ? String(v).slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

// ── falhas com espera crescente ─────────────────────────────────

/** Marca a falha: tentativas+1, proxima tentativa em 5min * 2^n (teto 1 dia) e alerta a partir da 5a. */
async function marcarFalha(row, erro, tipo, deps = {}) {
  const { db } = resolver(deps);
  try {
    const r = await db.query(
      `UPDATE plano_pendencias
          SET tentativas = tentativas + 1, ultimo_erro = $2,
              proxima_tentativa_em = NOW() + LEAST(INTERVAL '1 day', INTERVAL '5 minutes' * POWER(2, LEAST(tentativas, 10))),
              updated_at = NOW()
        WHERE id = $1 RETURNING tentativas`,
      [row.id, erro]
    );
    const n = r && r.rows && r.rows[0] ? Number(r.rows[0].tentativas) : (Number(row.tentativas) || 0) + 1;
    if (n >= ALERTA_A_PARTIR_DE) {
      await alertarEquipe({
        titulo: 'Troca de plano: Asaas recusa ha ' + n + ' tentativas',
        corpo: tipo + ' (pendencia ' + row.id + ', loja ' + row.company_id + '): ' + erro + '. Conferir na Asaas; o job segue tentando uma vez por dia.',
        chave: 'plano-pendente-falha:' + row.id + ':' + hojeBrt(),
      }, deps);
    }
    return n;
  } catch (err) {
    console.error('[planoPendente] falha nao registrada (' + row.id + '): ' + err.message);
    return null;
  }
}

// ── encerramentos ───────────────────────────────────────────────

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

/** Desfaz a liberacao acima quando a troca nova nao andou: reserva de novo o uso do cupom. */
async function religarCupomDaPendencia(row, deps = {}) {
  const { db } = resolver(deps);
  if (!row || !row.id || !row.coupon_id) return false;
  try {
    const r = await db.query(
      `UPDATE plano_pendencias SET coupon_reservado = TRUE, updated_at = NOW()
        WHERE id = $1 AND status = 'pendente' AND coupon_reservado = FALSE RETURNING coupon_id`,
      [row.id]
    );
    if (r && r.rows && r.rows.length) {
      const ok = await reserveCoupon(r.rows[0].coupon_id);
      if (!ok) {
        await db.query(`UPDATE plano_pendencias SET coupon_reservado = FALSE WHERE id = $1`, [row.id]);
        console.error('[planoPendente] RECONCILIAR: cupom da pendencia ' + row.id + ' nao pode ser religado (esgotou)');
      }
      return ok;
    }
  } catch (err) {
    console.error('[planoPendente] RECONCILIAR: cupom da pendencia ' + row.id + ' nao religado: ' + err.message);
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

// O vencimento da cobranca morta nao e atraso de ninguem: sai do espelho.
async function tirarCobrancaDoEspelho(paymentId, deps = {}) {
  const { db } = resolver(deps);
  if (!paymentId) return;
  try {
    await db.query(
      `UPDATE assinatura_cobrancas SET status = 'DELETED', updated_at = NOW()
        WHERE asaas_payment_id = $1 AND status IN ('PENDING', 'OVERDUE')`,
      [paymentId]
    );
  } catch (err) {
    if (!err || (err.code !== '42P01' && err.code !== '42703')) console.error('[planoPendente] espelho de cobrancas nao ajustado: ' + (err && err.message));
  }
}

/**
 * Pendencia que morreu ('substituida' ou 'expirada'): confere se o dinheiro
 * nao entrou (pago = promove, nunca encerra); cartao em analise espera; depois
 * encerra a assinatura na Asaas, apaga a cobranca avulsa do cartao, devolve o
 * cupom, limpa acessos e tira a cobranca do espelho de atraso. Falha na Asaas
 * fica na linha com espera crescente, para o job.
 * opts.semChecar: a assinatura nunca teve cobranca valida (QR nao saiu).
 */
async function encerrarMorta(row, deps = {}, opts = {}) {
  const { db, asaas } = resolver(deps);
  if (!row) return { ok: true };

  if (!opts.semChecar && row.asaas_payment_id) {
    const c = await lerCobranca(row.asaas_payment_id, deps);
    if (c.erro) {
      await marcarFalha(row, 'cobranca nao conferida: ' + c.erro, 'Nao foi possivel conferir se a cobranca foi paga antes de encerrar', deps);
      return { ok: false, adiado: true };
    }
    if (c.status && PAGOS.includes(c.status)) {
      await promoverForaDoWebhook(row, c.real, deps);
      return { ok: true, paga: true };
    }
    if (c.status && EM_ANALISE.includes(c.status)) {
      // Cartao ainda em analise: a assinatura fica viva ate a operadora decidir
      // (aprovado depois = pagamento tardio com assinatura viva, adotada).
      await db.query(
        `UPDATE plano_pendencias SET proxima_tentativa_em = NOW() + INTERVAL '10 minutes', updated_at = NOW() WHERE id = $1`,
        [row.id]
      ).catch(() => {});
      return { ok: false, adiado: true, emAnalise: true };
    }
    if (row.billing_type === 'CREDIT_CARD' && c.status) {
      // A cobranca avulsa do cartao e uma cobranca de verdade: nao pode ficar.
      try { await asaas('DELETE', '/payments/' + row.asaas_payment_id); } catch (err) {
        if (!jaNaoExiste(err)) {
          await marcarFalha(row, 'cobranca avulsa nao apagada: ' + err.message, 'Cobranca do cartao nao apagada', deps);
          return { ok: false, adiado: true };
        }
      }
    }
  }

  await liberarCupomDaPendencia(row, deps);
  await limparAcessosDe(row.company_id, row.asaas_subscription_id, row.asaas_payment_id, deps);
  await tirarCobrancaDoEspelho(row.asaas_payment_id, deps);
  const r = await cancelarNaAsaas(row.asaas_subscription_id, { companyId: row.company_id }, deps);
  try {
    if (r.ok) {
      await db.query(
        `UPDATE plano_pendencias SET subscription_ended_at = NOW(), ultimo_erro = NULL, proxima_tentativa_em = NULL, updated_at = NOW() WHERE id = $1`,
        [row.id]
      );
    } else {
      await marcarFalha(row, r.erro, 'Assinatura da pendencia nao encerrada', deps);
      console.error('[BILLING] RECONCILIAR: assinatura ' + row.asaas_subscription_id + ' da pendencia ' + row.id +
        ' (' + row.status + ') nao foi encerrada na Asaas: ' + r.erro + ' — o job repete');
    }
  } catch (err) {
    console.error('[planoPendente] marca de encerramento nao gravada (' + row.id + '): ' + err.message);
  }
  return r;
}

async function encerrarMortas(rows, deps = {}, opts = {}) {
  for (const row of rows || []) await encerrarMorta(row, deps, opts);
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
      if (!err || err.code !== '23505') {
        // Erro de verdade depois de substituir: a anterior volta a valer.
        if (substituidas.length) {
          await db.query(
            `UPDATE plano_pendencias SET status = 'pendente', motivo = NULL, encerrada_em = NULL, updated_at = NOW()
              WHERE id = ANY($1::uuid[]) AND status = 'substituida' AND subscription_ended_at IS NULL`,
            [substituidas.map((s) => s.id)]
          ).catch(() => {});
          err.substituidas = [];
        }
        throw err;
      }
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
 * Vencimento sem pagamento (PAYMENT_OVERDUE da cobranca da pendencia, ou a
 * troca imediata de outra forma de pagamento): a pendencia expira, a
 * assinatura dela e encerrada, o cupom volta. Antes confere na Asaas que a
 * cobranca nao foi paga (paga = promove); cartao em analise nao expira.
 * Nao muda a loja nem gera atraso. opts.pagamento = cobranca ja lida (webhook).
 * Devolve a linha expirada ou null (nao era pendente, foi paga, em analise).
 */
async function encerrarSeVencida(row, motivo, deps = {}, opts = {}) {
  const { db } = resolver(deps);
  if (!row) return null;
  if (row.status !== 'pendente') {
    if (!row.subscription_ended_at) await encerrarMorta(row, deps, { semChecar: opts.semChecar });
    return row;
  }
  try {
    if (!opts.semChecar && row.asaas_payment_id) {
      const c = opts.pagamento && opts.pagamento.status
        ? { real: opts.pagamento, status: opts.pagamento.status }
        : await lerCobranca(row.asaas_payment_id, deps);
      if (c.erro) return null; // sem certeza do que foi pago: o job tenta de novo
      if (c.status && PAGOS.includes(c.status)) {
        await promoverForaDoWebhook(row, c.real, deps);
        return null;
      }
      if (c.status && EM_ANALISE.includes(c.status)) return null;
    }
    const r = await db.query(
      `UPDATE plano_pendencias
          SET status = 'expirada', motivo = $2, encerrada_em = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'pendente' RETURNING *`,
      [row.id, motivo || 'nao_pago']
    );
    const morta = r && r.rows && r.rows[0];
    if (!morta) return null;
    await encerrarMorta(morta, deps, { semChecar: true });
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

/** Troca imediata (cartao aprovado, dias gratis) ou /cancel: a pendente de Pix da loja nao vale mais. */
async function encerrarPendenteDaEmpresa(companyId, motivo, deps = {}) {
  const row = await buscarPendente(companyId, deps);
  if (!row) return null;
  return encerrarSeVencida(row, motivo || 'trocada', deps);
}

// Uma instrucao so: reivindica a linha E grava companies. Ou os dois, ou nenhum.
// $1 id da linha, $2 estados aceitos, $3 motivo, $4 adotar a assinatura da
// linha (viva), $5 data do pagamento, $6 assinatura antiga a cancelar.
const PROMOVER_SQL = `
  WITH alvo AS (
    SELECT * FROM plano_pendencias WHERE id = $1 AND status = ANY($2::text[]) FOR UPDATE
  ), claim AS (
    UPDATE plano_pendencias p
       SET status = 'aplicada', motivo = $3, aplicada_em = NOW(), encerrada_em = COALESCE(p.encerrada_em, NOW()),
           antiga_subscription_id = $6, coupon_reservado = FALSE, pago_em = $5::date, updated_at = NOW()
      FROM alvo
     WHERE p.id = alvo.id
    RETURNING p.*, alvo.status AS status_antes, alvo.coupon_reservado AS cupom_estava_reservado
  )
  UPDATE companies c
     SET plan = claim.plano::plan_type, billing_cycle = claim.ciclo,
         asaas_subscription_id = CASE WHEN $4::boolean THEN claim.asaas_subscription_id ELSE c.asaas_subscription_id END,
         next_billing_date = CASE WHEN $4::boolean THEN COALESCE(claim.proximo_vencimento, c.next_billing_date) ELSE c.next_billing_date END,
         updated_at = NOW()
    FROM claim
   WHERE c.id = claim.company_id
  RETURNING claim.*`;

// Pagamento tardio que chegou depois de uma troca mais nova ja aplicada: o
// dinheiro entrou, mas o plano da loja e o da troca mais nova.
const SOBREPOSTO_SQL = `
  UPDATE plano_pendencias
     SET status = 'aplicada', motivo = 'pago_tardio_sobreposto', aplicada_em = NOW(),
         encerrada_em = COALESCE(encerrada_em, NOW()), coupon_reservado = FALSE, pago_em = $3::date, updated_at = NOW()
   WHERE id = $1 AND status = ANY($2::text[])
  RETURNING *`;

/**
 * Pagamento confirmado de uma cobranca da pendencia.
 *  - pendente (ou morta com a assinatura ainda viva): grava plano, ciclo,
 *    assinatura nova e data, e cancela a antiga;
 *  - morta com a assinatura ja apagada: aplica plano e ciclo e RECRIA a
 *    recorrencia (mesmo valor, proximo vencimento um ciclo a frente);
 *  - troca mais nova ja aplicada: so registra (nunca sobrescreve);
 * Devolve null quando a cobranca nao e de pendencia (ou ja foi aplicada),
 * { erro: true } quando nada foi gravado e o evento precisa voltar, ou o
 * resultado. NAO muda billing_status nem last_payment_date: o webhook segue.
 */
async function promover({ company, payment }, deps = {}) {
  const { db } = resolver(deps);
  try {
    const cand = await acharDaCobranca(company.id, payment, deps);
    if (!cand) return null;
    const emAberto = cand.status === 'pendente';
    const viva = !cand.subscription_ended_at;
    const tardio = !emAberto;
    const adotar = emAberto || viva;
    const pagoEm = dataDoPagamento(payment) || hojeBrt();
    const estados = ['pendente', 'substituida', 'expirada'];

    if (tardio) {
      const nova = await db.query(
        `SELECT 1 FROM plano_pendencias WHERE company_id = $1 AND status = 'aplicada' AND id <> $2
            AND aplicada_em > $3 AND motivo NOT LIKE 'pago_tardio_sobreposto%' LIMIT 1`,
        [company.id, cand.id, cand.created_at]
      );
      if (nova && nova.rows && nova.rows.length) {
        const s = await db.query(SOBREPOSTO_SQL, [cand.id, estados, pagoEm]);
        const linha = s && s.rows && s.rows[0];
        if (!linha) return null;
        console.error('[BILLING] RECONCILIAR: pagamento ' + payment.id + ' da pendencia ' + cand.id + ' chegou depois de uma troca mais nova — plano da loja mantido; dinheiro a conferir');
        await auditar(db, {
          companyId: company.id, action: 'plano_pendente.pagamento_tardio',
          detail: 'Pagamento de troca antiga chegou depois de uma troca mais nova: plano mantido, conferir',
          metadata: { pendencia_id: cand.id, pagamento: payment.id, sobreposto: true },
        });
        await alertarEquipe({
          titulo: 'Pagamento de troca de plano antiga recebido',
          corpo: 'Loja ' + company.id + ': a cobranca ' + payment.id + ' foi paga depois de a troca ser substituida e ja ha uma troca mais nova aplicada. Conferir e, se for o caso, estornar.',
          chave: 'plano-pendente-sobreposto:' + cand.id,
        }, deps);
        return { aplicada: linha, tardio: true, sobreposto: true, antiga: null, cancelamento: 'sem_antiga' };
      }
    }

    const lido = await db.query('SELECT asaas_subscription_id FROM companies WHERE id = $1', [company.id]);
    const atual = (lido && lido.rows && lido.rows[0] && lido.rows[0].asaas_subscription_id) || null;
    const antiga = adotar && atual && atual !== cand.asaas_subscription_id ? atual : null;

    const res = await db.query(PROMOVER_SQL, [cand.id, estados, tardio ? 'pago_tardio' : 'pago', adotar, pagoEm, antiga]);
    const row = res && res.rows && res.rows[0];
    if (!row) {
      // A linha nao saiu do lugar: ou outra entrega do evento chegou primeiro
      // (ja aplicada: nada a fazer), ou a empresa nao foi gravada (erro: o
      // evento precisa voltar e a linha continua como estava).
      const de_novo = await db.query('SELECT status FROM plano_pendencias WHERE id = $1', [cand.id]);
      const st = de_novo && de_novo.rows && de_novo.rows[0] && de_novo.rows[0].status;
      if (st === 'aplicada') return null;
      throw new Error('a troca nao foi gravada (linha ' + cand.id + ' segue ' + st + ')');
    }

    if (adotar) company.asaas_subscription_id = row.asaas_subscription_id;
    company.plan = row.plano;
    await auditar(db, {
      companyId: company.id, action: tardio ? 'plano_pendente.pagamento_tardio' : 'plano_pendente.aplicada',
      detail: tardio
        ? 'Pagamento da troca para ' + row.plano + ' chegou depois de a pendencia ser ' + cand.status + ': plano aplicado'
        : 'Pagamento confirmado: plano ' + row.plano + ' (' + row.ciclo + ') aplicado',
      metadata: { pendencia_id: row.id, estado_antes: cand.status, pagamento: payment.id, assinatura_nova: row.asaas_subscription_id, assinatura_antiga: antiga, assinatura_viva: viva },
    });

    // A escolha de acessos ligada a assinatura antiga nao vale para a nova; a
    // da propria troca (guardada na linha) volta, mesmo que tenha sido limpa.
    if (antiga) await limparAcessosDe(company.id, antiga, null, deps);
    const d = row.dados || {};
    if (d.acessos_permanentes !== undefined && d.acessos_permanentes !== null) {
      // Uma escolha so por loja: se ja ha outra gravada (de uma troca mais nova), ela fica.
      let livre = true;
      try {
        const pre = await db.query(`SELECT to_jsonb(c) ->> 'pending_extra_seats' AS pendente FROM companies c WHERE c.id = $1`, [company.id]);
        const l = pre && pre.rows && pre.rows[0];
        livre = !l || l.pendente === null || l.pendente === undefined;
      } catch (_) { livre = false; }
      if (livre) {
        await acessosPendentes.gravarPendencia(company.id, {
          qty: d.acessos_permanentes, subscriptionId: row.asaas_subscription_id, paymentId: row.asaas_payment_id,
        }, deps.db ? { db: deps.db } : {});
      }
    }
    if (antiga) {
      const lost = await subscriptionDiscount.loseDiscount(db, company.id, 'plan_change');
      if (lost) console.log('[BILLING] Desconto em andamento perdido na troca de assinatura — company=' + company.id);
    }

    await registrarCupomEDesconto(row, !!row.cupom_estava_reservado, adotar, company, deps);

    let cancelamento = 'sem_antiga';
    let recriacao = null;
    if (tardio && !adotar) {
      recriacao = await recriarRecorrencia(row, company, pagoEm, deps);
    } else if (antiga) {
      cancelamento = await cancelarAntigaDaLinha(row, antiga, deps);
    }
    if (tardio) {
      console.error('[BILLING] RECONCILIAR: pagamento ' + payment.id + ' da pendencia ' + row.id + ' (' + cand.status + ') aplicado como pagamento tardio — ' +
        (viva ? 'assinatura viva adotada' : 'assinatura ja apagada, recorrencia ' + (recriacao && recriacao.ok ? 'recriada' : 'PENDENTE')));
      await alertarEquipe({
        titulo: 'Pagamento tardio de troca de plano aplicado',
        corpo: 'Loja ' + company.id + ': cobranca ' + payment.id + ' paga depois de a pendencia ser ' + cand.status + '. Plano ' + row.plano + ' aplicado; ' +
          (viva ? 'assinatura viva adotada.' : (recriacao && recriacao.ok ? 'recorrencia recriada.' : 'recorrencia NAO recriada: conferir a assinatura da loja.')),
        chave: 'plano-pendente-tardio:' + row.id,
      }, deps);
    }

    return { aplicada: row, tardio, antiga, cancelamento, recriacao };
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: promocao da pendencia da loja ' + (company && company.id) +
      ' (pagamento ' + (payment && payment.id) + ') falhou: ' + err.message);
    return { erro: true, mensagem: err.message };
  }
}

// Desconto de varios meses e resgate do cupom: so agora, com o pagamento.
async function registrarCupomEDesconto(row, reservado, comAssinatura, company, deps = {}) {
  const { db } = resolver(deps);
  const d = row.dados || {};
  try {
    if (row.coupon_id) {
      // A reserva ja estava feita, salvo se foi devolvida (pendencia
      // substituida/expirada ou cupom liberado antes de gerar outro Pix):
      // tenta reservar de novo; se esgotou, o resgate fica registrado mesmo
      // assim (o desconto ja foi cobrado) e o log diz.
      if (!reservado) {
        const ok = await reserveCoupon(row.coupon_id);
        if (!ok) console.error('[BILLING] RECONCILIAR: cupom ' + row.coupon_code + ' esgotado ao confirmar o pagamento da pendencia ' + row.id);
      }
      if (comAssinatura && d.recurring_discount && d.first_full_due_date) {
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

// A assinatura da pendencia ja foi apagada e o pagamento chegou: a loja
// precisa terminar com recorrencia no valor do plano pago. Recria com o mesmo
// valor, proximo vencimento um ciclo a frente do pagamento. Cartao nao da (o
// token nao fica guardado): vira alerta para a equipe. Falha fica na linha
// (recriar_pendente) e o job repete.
async function recriarRecorrencia(row, company, pagoEm, deps = {}) {
  const { db, asaas } = resolver(deps);
  try {
    if (row.billing_type !== 'PIX') {
      await db.query(`UPDATE plano_pendencias SET recriar_pendente = TRUE, ultimo_erro = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, 'recorrencia do cartao nao pode ser recriada sem o cartao']);
      await alertarEquipe({
        titulo: 'Troca paga sem recorrencia (cartao)',
        corpo: 'Loja ' + row.company_id + ': a cobranca de ' + row.plano + ' foi aprovada depois de a assinatura ser apagada e o cartao nao esta guardado. Criar a recorrencia na Asaas.',
        chave: 'plano-pendente-recriar:' + row.id,
      }, deps);
      return { ok: false, motivo: 'cartao' };
    }
    const emp = await db.query('SELECT asaas_customer_id, asaas_subscription_id FROM companies WHERE id = $1', [row.company_id]);
    const e = emp && emp.rows && emp.rows[0];
    if (!e || !e.asaas_customer_id) throw new Error('loja sem cliente na Asaas');
    const proximo = subscriptionDiscount.addMonthsIso(pagoEm || hojeBrt(), 1);
    const d = row.dados || {};
    const corpo = {
      customer: e.asaas_customer_id, billingType: 'PIX', value: row.valor != null ? Number(row.valor) : undefined,
      nextDueDate: proximo, cycle: 'MONTHLY', endDate: d.end_date || undefined,
      description: 'Aura — recorrencia retomada (' + row.plano + ')', externalReference: row.company_id,
    };
    const nova = await asaas('POST', '/subscriptions', corpo);
    const antiga = e.asaas_subscription_id && e.asaas_subscription_id !== nova.id ? e.asaas_subscription_id : null;
    await db.query(
      `UPDATE companies SET asaas_subscription_id = $1, next_billing_date = $2::date, updated_at = NOW() WHERE id = $3`,
      [nova.id, nova.nextDueDate || proximo, row.company_id]
    );
    await db.query(
      `UPDATE plano_pendencias SET recriar_pendente = FALSE, antiga_subscription_id = $2, ultimo_erro = NULL,
              dados = dados || $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [row.id, antiga, JSON.stringify({ recriada_como: nova.id })]
    );
    if (company && typeof company === 'object') company.asaas_subscription_id = nova.id;
    if (antiga) await cancelarAntigaDaLinha({ ...row, antiga_subscription_id: antiga }, antiga, deps);
    return { ok: true, assinatura: nova.id };
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: recorrencia da loja ' + row.company_id + ' nao recriada: ' + err.message);
    try {
      await db.query(`UPDATE plano_pendencias SET recriar_pendente = TRUE, updated_at = NOW() WHERE id = $1`, [row.id]);
      await marcarFalha(row, 'recorrencia nao recriada: ' + err.message, 'Recorrencia da troca paga nao recriada', deps);
    } catch (_) { /* segue */ }
    return { ok: false, erro: err.message };
  }
}

// Cancela a assinatura antiga e deixa a marca na linha: antiga_cancelada_em
// (feito) ou tentativas/espera (o job repete). 'ok' | 'falhou'.
async function cancelarAntigaDaLinha(row, antiga, deps = {}) {
  const { db } = resolver(deps);
  const r = await cancelarNaAsaas(antiga, { companyId: row.company_id }, deps);
  try {
    if (r.ok) {
      await db.query(`UPDATE plano_pendencias SET antiga_cancelada_em = NOW(), ultimo_erro = NULL, proxima_tentativa_em = NULL, updated_at = NOW() WHERE id = $1`, [row.id]);
      return 'ok';
    }
    await marcarFalha(row, r.erro, 'Assinatura antiga nao cancelada', deps);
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
          antiga_subscription_id, motivo, aplicada_em, encerrada_em, tentativas, ultimo_erro, proxima_tentativa_em)
       VALUES ($1, 'aplicada', $2, $3, $4, $5, $6, NOW(), $7, 'troca_imediata', NOW(), NOW(), 1, $8, NOW() + INTERVAL '5 minutes')`,
      [companyId, plano, ciclo, billingType, valor != null ? valor : null, novaId, antigaId, r.erro]
    );
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: cancelamento da antiga ' + antigaId + ' nao ficou registrado para repeticao: ' + err.message);
  }
  return 'falhou';
}

// ── fora do webhook (job, substituicao) ─────────────────────────

/**
 * Promove uma pendencia cuja cobranca a Asaas diz que esta paga sem o webhook
 * ter chegado (ou sem ter dado certo). Alem de plano/assinatura, ativa a loja:
 * billing_status 'active' e last_payment_date (o trigger 393 soma o ciclo).
 */
async function promoverForaDoWebhook(row, real, deps = {}) {
  const { db } = resolver(deps);
  const emp = await db.query('SELECT id, asaas_subscription_id, is_primary FROM companies WHERE id = $1', [row.company_id]);
  const company = emp && emp.rows && emp.rows[0];
  if (!company) return null;
  const r = await promover({ company, payment: real }, deps);
  if (!r || r.erro || r.sobreposto) return r;
  const data = dataDoPagamento(real) || hojeBrt();
  await db.query(
    `UPDATE companies SET billing_status = 'active', last_payment_date = GREATEST($2::date, last_payment_date), updated_at = NOW() WHERE id = $1`,
    [company.id, data]
  );
  if (company.is_primary) {
    await db.query(
      `UPDATE companies SET billing_status = 'active', updated_at = NOW()
        WHERE billing_owner_company_id = $1 AND id <> $1 AND is_active = true`,
      [company.id]
    );
  }
  return r;
}

// Depois de a antiga ser cancelada, a loja que estava em atraso por causa
// dela volta a 'active' (so se nada mais esta vencido no espelho).
async function recomporStatusDaLoja(companyId, deps = {}) {
  const { db } = resolver(deps);
  try {
    const ign = await ignoradasDaEmpresa(companyId, deps);
    const r = await db.query(
      `UPDATE companies c SET billing_status = 'active', updated_at = NOW()
        WHERE c.id = $1 AND c.billing_status = 'overdue'
          AND NOT EXISTS (
            SELECT 1 FROM assinatura_cobrancas o
             WHERE o.company_id = c.id AND o.status = 'OVERDUE'
               AND (o.asaas_subscription_id IS NULL OR o.asaas_subscription_id <> ALL($2::text[]))
               AND o.asaas_payment_id <> ALL($3::text[]))
        RETURNING c.id, c.is_primary`,
      [companyId, ign.subs, ign.pays]
    );
    const l = r && r.rows && r.rows[0];
    if (l && l.is_primary) {
      await db.query(
        `UPDATE companies SET billing_status = 'active', updated_at = NOW()
          WHERE billing_owner_company_id = $1 AND id <> $1 AND is_active = true AND billing_status = 'overdue'`,
        [companyId]
      );
    }
    return !!l;
  } catch (err) {
    if (!err || (err.code !== '42P01' && err.code !== '42703')) console.error('[planoPendente] status da loja nao recomposto: ' + (err && err.message));
    return false;
  }
}

// ── job ─────────────────────────────────────────────────────────

async function manutencao({ agora = new Date() } = {}, deps = {}) {
  const { db } = resolver(deps);
  const resumo = { expiradas: 0, promovidasPeloJob: 0, pagasSemWebhook: 0, mortasEncerradas: 0, antigasCanceladas: 0, recorrenciasRecriadas: 0, falhas: 0 };
  const agoraIso = agora.toISOString();

  // 1. Pendentes: paga na Asaas e nao aplicada = promove; passou do prazo sem pagar = expira.
  try {
    const visto = new Date(agora.getTime() - ESPERA_MINIMA_DO_JOB_MS).toISOString();
    const corte = agora.getTime() - FOLGA_EXPIRACAO_MS;
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias WHERE status = 'pendente' AND created_at < $1 ORDER BY created_at LIMIT 50`,
      [visto]
    );
    for (const row of rows || []) {
      try {
        const vencida = new Date(row.expira_em).getTime() < corte;
        if (row.asaas_payment_id) {
          const c = await lerCobranca(row.asaas_payment_id, deps);
          if (c.erro) { resumo.falhas += 1; continue; }
          if (c.status && PAGOS.includes(c.status)) {
            const r = await promoverForaDoWebhook(row, c.real, deps);
            if (r && !r.erro) resumo.promovidasPeloJob += 1; else { resumo.pagasSemWebhook += 1; resumo.falhas += 1; }
            continue;
          }
          if (c.status && EM_ANALISE.includes(c.status)) continue;
        }
        if (vencida && await encerrarSeVencida(row, 'nao_pago', deps, { semChecar: true })) resumo.expiradas += 1;
      } catch (err) {
        resumo.falhas += 1;
        console.error('[planoPendente] manutencao da pendencia ' + row.id + ': ' + err.message);
      }
    }
  } catch (err) {
    if (!err || err.code !== '42P01') { resumo.falhas += 1; console.error('[planoPendente] manutencao (pendentes): ' + (err && err.message)); }
    else return resumo;
  }

  // 2. Assinaturas de pendencias mortas ainda vivas na Asaas (espera crescente, sem teto).
  try {
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias
        WHERE status IN ('expirada', 'substituida') AND subscription_ended_at IS NULL
          AND (proxima_tentativa_em IS NULL OR proxima_tentativa_em <= $1)
        ORDER BY updated_at LIMIT 50`,
      [agoraIso]
    );
    for (const row of rows || []) {
      const r = await encerrarMorta(row, deps, { semChecar: !row.asaas_payment_id });
      if (r && r.ok) resumo.mortasEncerradas += 1; else resumo.falhas += 1;
    }
  } catch (err) {
    resumo.falhas += 1;
    console.error('[planoPendente] manutencao (mortas): ' + (err && err.message));
  }

  // 3. Antiga que o cancelamento recusou depois de o plano novo valer (sem teto).
  try {
    const { rows } = await db.query(
      `SELECT p.*, c.asaas_subscription_id AS atual
         FROM plano_pendencias p JOIN companies c ON c.id = p.company_id
        WHERE p.status = 'aplicada' AND p.antiga_subscription_id IS NOT NULL
          AND p.antiga_cancelada_em IS NULL
          AND (p.proxima_tentativa_em IS NULL OR p.proxima_tentativa_em <= $1)
        ORDER BY p.updated_at LIMIT 50`,
      [agoraIso]
    );
    for (const row of rows || []) {
      // Nunca cancela a assinatura que a loja usa hoje.
      if (row.atual && row.atual === row.antiga_subscription_id) {
        await db.query(`UPDATE plano_pendencias SET antiga_cancelada_em = NOW(), ultimo_erro = 'antiga e a atual: nada a cancelar', updated_at = NOW() WHERE id = $1`, [row.id]);
        continue;
      }
      const r = await cancelarAntigaDaLinha(row, row.antiga_subscription_id, deps);
      if (r === 'ok') {
        resumo.antigasCanceladas += 1;
        await recomporStatusDaLoja(row.company_id, deps);
      } else resumo.falhas += 1;
    }
  } catch (err) {
    resumo.falhas += 1;
    console.error('[planoPendente] manutencao (antigas): ' + (err && err.message));
  }

  // 4. Troca paga cuja recorrencia ainda nao foi recriada (Pix).
  try {
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias
        WHERE status = 'aplicada' AND recriar_pendente = TRUE AND billing_type = 'PIX'
          AND (proxima_tentativa_em IS NULL OR proxima_tentativa_em <= $1)
        ORDER BY updated_at LIMIT 20`,
      [agoraIso]
    );
    for (const row of rows || []) {
      const r = await recriarRecorrencia(row, { id: row.company_id }, row.pago_em ? String(row.pago_em).slice(0, 10) : null, deps);
      if (r && r.ok) resumo.recorrenciasRecriadas += 1; else resumo.falhas += 1;
    }
  } catch (err) {
    if (!err || (err.code !== '42P01' && err.code !== '42703')) { resumo.falhas += 1; console.error('[planoPendente] manutencao (recorrencia): ' + (err && err.message)); }
  }
  return resumo;
}

module.exports = {
  disponivel,
  _resetProntaParaTeste,
  descreverPendencia,
  buscarPendente,
  expiracaoDoPix,
  ignoradasDaEmpresa,
  ehDaAntigaTrocada,
  cancelarNaAsaas,
  encerrarAssinaturaNova,
  liberarCupomDaPendencia,
  religarCupomDaPendencia,
  encerrarMorta,
  encerrarMortas,
  criarPendencia,
  acharDaCobranca,
  encerrarSeVencida,
  encerrarPendenteDaEmpresa,
  promover,
  promoverForaDoWebhook,
  cancelarAntigaAposTroca,
  recomporStatusDaLoja,
  manutencao,
  jaNaoExiste,
  marcarFalhaParaTeste: marcarFalha,
};
