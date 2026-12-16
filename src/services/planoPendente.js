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
//   manutencao              job: promove o pago sem webhook (ou cuja promocao
//                           falhou: promocao_pendente_em), expira, encerra
//                           assinaturas mortas, cancela antigas e recria
//                           recorrencia, com espera crescente (ate 1 dia)
//   promoverSePaga          /subscribe: antes de cobrar, confere se a pendente
//                           ja foi paga (webhook atrasado) e promove
//   aplicarTrocaImediata    cartao aprovado e dias gratis: empresa e linha
//   concluirTrocaImediata   'aplicada' numa instrucao so; depois cancela a antiga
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
const { assinaturaAtiva, proximoVencimento } = require('./asaasAssinaturas');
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

// DATE do Postgres chega do driver como Date (meia-noite local); da Asaas, como
// texto. Os dois viram 'AAAA-MM-DD' (String(Date).slice daria 'Sat Nov 29').
function dataIso(v) {
  if (!v) return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    const dois = (n) => String(n).padStart(2, '0');
    return v.getFullYear() + '-' + dois(v.getMonth() + 1) + '-' + dois(v.getDate());
  }
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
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
    // "atual": a assinatura que a loja usa hoje nunca e ignorada (a antiga pode
    // ter voltado a ser a da loja, por exemplo pela Gestao Aura).
    const r = await db.query(
      `SELECT p.status, p.asaas_subscription_id AS sub, p.asaas_payment_id AS pay, p.antiga_subscription_id AS antiga,
              c.asaas_subscription_id AS atual
         FROM plano_pendencias p JOIN companies c ON c.id = p.company_id
        WHERE p.company_id = $1
          AND (p.status IN ('expirada', 'substituida') OR (p.status = 'aplicada' AND p.antiga_subscription_id IS NOT NULL))`,
      [companyId]
    );
    const rows = r && Array.isArray(r.rows) ? r.rows : [];
    const subs = new Set(); const pays = new Set();
    for (const l of rows) {
      if (l.status === 'aplicada') { if (l.antiga && l.antiga !== l.atual) subs.add(String(l.antiga)); continue; }
      if (l.sub && l.sub !== l.atual) subs.add(String(l.sub));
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
      `SELECT 1 FROM plano_pendencias p JOIN companies c ON c.id = p.company_id
        WHERE p.company_id = $1 AND p.status = 'aplicada' AND p.antiga_subscription_id = $2
          AND c.asaas_subscription_id IS DISTINCT FROM p.antiga_subscription_id LIMIT 1`,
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

/** A assinatura esta ativa na Asaas? 'ativa' | 'morta' | 'nao_sei' (a Asaas nao respondeu). Nunca lanca. */
async function situacaoDaAssinatura(subscriptionId, deps = {}) {
  const { asaas } = resolver(deps);
  if (!subscriptionId) return 'morta';
  let erro = 'sem resposta';
  for (let i = 0; i < 2; i += 1) {
    try {
      const s = await asaas('GET', '/subscriptions/' + encodeURIComponent(subscriptionId));
      if (s && s.id) return assinaturaAtiva(s) ? 'ativa' : 'morta';
      erro = 'resposta sem assinatura';
    } catch (err) {
      if (jaNaoExiste(err)) return 'morta';
      erro = String((err && err.message) || err);
    }
  }
  console.error('[planoPendente] assinatura ' + subscriptionId + ' nao conferida na Asaas: ' + erro);
  return 'nao_sei';
}

const dataDoPagamento = (p) => dataIso(p && (p.paymentDate || p.confirmedDate || p.clientPaymentDate));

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

  const cobranca = row.promocao_payment_id || row.asaas_payment_id;
  if (!opts.semChecar && cobranca) {
    const c = await lerCobranca(cobranca, deps);
    if (c.erro) {
      await marcarFalha(row, 'cobranca nao conferida: ' + c.erro, 'Nao foi possivel conferir se a cobranca foi paga antes de encerrar', deps);
      return { ok: false, adiado: true };
    }
    if (c.status && PAGOS.includes(c.status)) {
      const p = await promoverForaDoWebhook(row, c.real, deps);
      return p && p.erro ? { ok: false, adiado: true, paga: true } : { ok: true, paga: true };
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
    if (row.billing_type === 'CREDIT_CARD' && c.status && row.asaas_payment_id) {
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
  for (let tentativa = 0; tentativa < 2; tentativa += 1) {
    try {
      const r = await db.query(CANDIDATA_SQL, [companyId, pay || null, sub || '-']);
      return (r && r.rows && r.rows[0]) || null;
    } catch (err) {
      if (err && err.code === '42P01') return null;
      console.error('[planoPendente] busca da pendencia falhou: ' + (err && err.message));
    }
  }
  return null;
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
  if (motivo === 'cancelamento') {
    // Cancelou: a recorrencia de uma troca paga nao pode ser recriada depois.
    const { db } = resolver(deps);
    try {
      await db.query(`UPDATE plano_pendencias SET recriar_pendente = FALSE, updated_at = NOW() WHERE company_id = $1 AND recriar_pendente = TRUE`, [companyId]);
      // Liberacao ainda na fila do job nao pode reativar quem acabou de cancelar.
      await db.query(`UPDATE plano_pendencias SET promocao_pendente_em = NULL, updated_at = NOW() WHERE company_id = $1 AND status = 'aplicada' AND promocao_pendente_em IS NOT NULL`, [companyId]);
    } catch (err) {
      if (!err || err.code !== '42P01') console.error('[planoPendente] recriacao nao desligada no cancelamento: ' + (err && err.message));
    }
  }
  const row = await buscarPendente(companyId, deps);
  if (!row) return null;
  return encerrarSeVencida(row, motivo || 'trocada', deps);
}

// Estados que ainda podem virar 'aplicada'.
const PROMOVIVEIS = ['pendente', 'substituida', 'expirada'];

// Troca MAIS NOVA que a linha `p` (gerada depois dela) ja aplicada: Pix ou
// cartao confirmados e as trocas imediatas (cartao aprovado, dias gratis), que
// tambem tem linha. Compara o momento em que cada troca foi GERADA.
const MAIS_NOVA = `
     SELECT 1 FROM plano_pendencias n
      WHERE n.company_id = p.company_id AND n.status = 'aplicada' AND n.id <> p.id
        AND n.created_at > p.created_at
        AND COALESCE(n.motivo, '') NOT LIKE 'pago_tardio_sobreposto%'`;

async function haTrocaMaisNova(id, deps = {}) {
  const { db } = resolver(deps);
  const r = await db.query(`SELECT 1 FROM plano_pendencias p WHERE p.id = $1 AND EXISTS (${MAIS_NOVA})`, [id]);
  return !!(r && r.rows && r.rows.length);
}

// Uma instrucao so: grava companies E reivindica a linha. Ou os dois, ou
// nenhum: se a assinatura da loja mudou desde a leitura ($7) ou se ha troca
// mais nova aplicada, nada e gravado.
// $1 id da linha, $2 estados aceitos, $3 motivo, $4 adotar a assinatura da
// linha (ativa na Asaas), $5 data do pagamento, $6 assinatura antiga a
// cancelar, $7 assinatura da loja lida antes.
const PROMOVER_SQL = `
  WITH alvo AS (
    SELECT p.* FROM plano_pendencias p
     WHERE p.id = $1 AND p.status = ANY($2::text[]) AND NOT EXISTS (${MAIS_NOVA})
       FOR UPDATE OF p
  ), emp AS (
    UPDATE companies c
       SET plan = alvo.plano::plan_type, billing_cycle = alvo.ciclo,
           asaas_subscription_id = CASE WHEN $4::boolean THEN alvo.asaas_subscription_id ELSE c.asaas_subscription_id END,
           next_billing_date = CASE WHEN $4::boolean THEN COALESCE(alvo.proximo_vencimento, c.next_billing_date) ELSE c.next_billing_date END,
           updated_at = NOW()
      FROM alvo
     WHERE c.id = alvo.company_id AND c.asaas_subscription_id IS NOT DISTINCT FROM $7::text
    RETURNING c.id AS empresa_id
  ), claim AS (
    UPDATE plano_pendencias p
       SET status = 'aplicada', motivo = $3, aplicada_em = NOW(), encerrada_em = COALESCE(p.encerrada_em, NOW()),
           antiga_subscription_id = $6::text, coupon_reservado = FALSE, pago_em = $5::date,
           recriar_pendente = NOT $4::boolean,
           subscription_ended_at = CASE WHEN $4::boolean THEN p.subscription_ended_at ELSE COALESCE(p.subscription_ended_at, NOW()) END,
           proxima_tentativa_em = CASE WHEN NOT $4::boolean OR $6::text IS NOT NULL THEN NOW() + INTERVAL '5 minutes' END,
           updated_at = NOW()
      FROM alvo, emp
     WHERE p.id = alvo.id AND emp.empresa_id = alvo.company_id
    RETURNING p.*, alvo.status AS status_antes, alvo.coupon_reservado AS cupom_estava_reservado
  )
  SELECT * FROM claim`;

// Pagamento que chegou depois de uma troca mais nova ja aplicada: o dinheiro
// entrou, mas o plano da loja e o da troca mais nova. $4 = a assinatura da
// propria linha, quando ainda esta viva: entra na fila das antigas (passo 3 do
// job) para ser cancelada com repeticao, senao seriam duas recorrencias.
const SOBREPOSTO_SQL = `
  UPDATE plano_pendencias
     SET status = 'aplicada', motivo = 'pago_tardio_sobreposto', aplicada_em = NOW(),
         encerrada_em = COALESCE(encerrada_em, NOW()), coupon_reservado = FALSE, pago_em = $3::date,
         antiga_subscription_id = $4::text, promocao_pendente_em = NULL,
         proxima_tentativa_em = CASE WHEN $4::text IS NOT NULL THEN NOW() + INTERVAL '5 minutes' END, updated_at = NOW()
   WHERE id = $1 AND status = ANY($2::text[])
  RETURNING *`;

/**
 * Marca: o pagamento desta linha esta confirmado e a troca ainda nao foi
 * gravada (ou gravou e faltou liberar). O passo 1b do job repete, seja a linha
 * pendente, substituida ou expirada. Nunca lanca; devolve se gravou.
 */
async function marcarPromocaoPendente(row, paymentId, deps = {}) {
  const { db } = resolver(deps);
  if (!row || !row.id) return false;
  let erro = null;
  for (let i = 0; i < 3; i += 1) {
    try {
      await db.query(
        `UPDATE plano_pendencias
            SET proxima_tentativa_em = CASE WHEN promocao_pendente_em IS NULL THEN NULL ELSE proxima_tentativa_em END,
                promocao_pendente_em = COALESCE(promocao_pendente_em, NOW()),
                promocao_payment_id = COALESCE($2::text, promocao_payment_id), updated_at = NOW()
          WHERE id = $1`,
        [row.id, paymentId ? String(paymentId) : null]
      );
      return true;
    } catch (err) { erro = err; }
  }
  console.error('[BILLING] RECONCILIAR: pagamento ' + paymentId + ' da pendencia ' + row.id + ' confirmado, troca nao gravada e marca de repeticao nao gravada: ' + (erro && erro.message));
  return false;
}

async function limparMarcaDePromocao(id, deps = {}) {
  const { db } = resolver(deps);
  try {
    await db.query(`UPDATE plano_pendencias SET promocao_pendente_em = NULL, updated_at = NOW() WHERE id = $1 AND promocao_pendente_em IS NOT NULL`, [id]);
  } catch (err) {
    console.error('[planoPendente] marca de promocao nao limpa (' + id + '): ' + err.message);
  }
}

// O pagamento e de uma troca que outra mais nova ja substituiu de verdade.
async function registrarSobreposto(cand, company, payment, pagoEm, atual, deps = {}) {
  const { db } = resolver(deps);
  const viva = !cand.subscription_ended_at && cand.asaas_subscription_id && cand.asaas_subscription_id !== atual
    ? cand.asaas_subscription_id : null;
  const s = await db.query(SOBREPOSTO_SQL, [cand.id, PROMOVIVEIS, pagoEm, viva]);
  const linha = s && s.rows && s.rows[0];
  if (!linha) return null;
  let cancelamento = 'sem_antiga';
  try {
    if (viva) cancelamento = await cancelarAntigaDaLinha(linha, viva, deps);
    console.error('[BILLING] RECONCILIAR: pagamento ' + payment.id + ' da pendencia ' + cand.id + ' chegou depois de uma troca mais nova — plano da loja mantido; dinheiro a conferir');
    await auditar(db, {
      companyId: company.id, action: 'plano_pendente.pagamento_tardio',
      detail: 'Pagamento de troca antiga chegou depois de uma troca mais nova: plano mantido, conferir',
      metadata: { pendencia_id: cand.id, pagamento: payment.id, sobreposto: true, assinatura_cancelada: viva, cancelamento },
    });
    await alertarEquipe({
      titulo: 'Pagamento de troca de plano antiga recebido',
      corpo: 'Loja ' + company.id + ': a cobranca ' + payment.id + ' foi paga depois de a troca ser substituida e ja ha uma troca mais nova aplicada. Conferir e, se for o caso, estornar.',
      chave: 'plano-pendente-sobreposto:' + cand.id,
    }, deps);
  } catch (err) {
    console.error('[planoPendente] sobreposto ' + cand.id + ': ' + err.message);
  }
  return { aplicada: linha, tardio: cand.status !== 'pendente', sobreposto: true, antiga: viva, cancelamento };
}

/**
 * Pagamento confirmado de uma cobranca da pendencia (`linha`, se quem chama ja
 * a tem; senao e procurada pela cobranca).
 *  - assinatura da linha ativa na Asaas: grava plano, ciclo, assinatura nova e
 *    data, e cancela a antiga;
 *  - assinatura ja apagada: aplica plano e ciclo e RECRIA a recorrencia (mesmo
 *    valor, proximo vencimento um ciclo a frente);
 *  - troca mais nova ja aplicada: so registra (nunca sobrescreve) e cancela a
 *    assinatura da linha, se ainda viva.
 * Devolve null quando a cobranca nao e de pendencia (ou ja foi aplicada),
 * { erro: true } quando nada foi gravado (quem chama marca para o job repetir),
 * ou o resultado. NAO muda billing_status nem last_payment_date.
 */
async function promover({ company, payment, linha = null }, deps = {}) {
  const { db } = resolver(deps);
  let cand = null; let row = null; let adotar = false; let antiga = null; let pagoEm = null;
  try {
    cand = linha || await acharDaCobranca(company.id, payment, deps);
    if (!cand || !PROMOVIVEIS.includes(cand.status)) return null;
    pagoEm = dataDoPagamento(payment) || hojeBrt();

    for (let tentativa = 0; tentativa < 3 && !row; tentativa += 1) {
      if (tentativa > 0) {
        // Nada foi gravado: outra entrega chegou primeiro (ja aplicada), uma
        // troca mais nova entrou ou a assinatura da loja mudou. Rele e decide.
        const de_novo = await db.query('SELECT * FROM plano_pendencias WHERE id = $1', [cand.id]);
        cand = (de_novo && de_novo.rows && de_novo.rows[0]) || cand;
        if (!PROMOVIVEIS.includes(cand.status)) return null;
      }
      const lido = await db.query('SELECT asaas_subscription_id FROM companies WHERE id = $1', [company.id]);
      const atual = (lido && lido.rows && lido.rows[0] && lido.rows[0].asaas_subscription_id) || null;

      if (await haTrocaMaisNova(cand.id, deps)) return await registrarSobreposto(cand, company, payment, pagoEm, atual, deps);

      // Antes de adotar: a assinatura da linha esta ativa na Asaas?
      const situacao = cand.subscription_ended_at ? 'morta' : await situacaoDaAssinatura(cand.asaas_subscription_id, deps);
      if (situacao === 'nao_sei') throw new Error('assinatura ' + cand.asaas_subscription_id + ' nao conferida na Asaas');
      adotar = situacao === 'ativa';
      antiga = adotar && atual && atual !== cand.asaas_subscription_id ? atual : null;
      const res = await db.query(PROMOVER_SQL, [
        cand.id, PROMOVIVEIS, cand.status === 'pendente' ? 'pago' : 'pago_tardio', adotar, pagoEm, antiga, atual,
      ]);
      row = res && res.rows && res.rows[0];
    }
    if (!row) throw new Error('a troca nao foi gravada (linha ' + cand.id + ' segue ' + cand.status + ')');
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: promocao da pendencia da loja ' + (company && company.id) +
      ' (pagamento ' + (payment && payment.id) + ') falhou: ' + err.message);
    return { erro: true, mensagem: err.message, linha: cand };
  }

  // Daqui em diante a troca ESTA gravada: uma falha nao desfaz nem repete a
  // promocao; antiga e recorrencia ja estao na fila do job.
  const tardio = cand.status !== 'pendente';
  let cancelamento = 'sem_antiga';
  let recriacao = null;
  if (adotar) company.asaas_subscription_id = row.asaas_subscription_id;
  company.plan = row.plano;
  const passo = async (nome, fn) => {
    try { return await fn(); } catch (err) {
      console.error('[BILLING] RECONCILIAR: troca ' + row.id + ' gravada, mas "' + nome + '" falhou: ' + err.message);
      return null;
    }
  };

  await auditar(db, {
    companyId: company.id, action: tardio ? 'plano_pendente.pagamento_tardio' : 'plano_pendente.aplicada',
    detail: tardio
      ? 'Pagamento da troca para ' + row.plano + ' chegou depois de a pendencia ser ' + cand.status + ': plano aplicado'
      : 'Pagamento confirmado: plano ' + row.plano + ' (' + row.ciclo + ') aplicado',
    metadata: { pendencia_id: row.id, estado_antes: cand.status, pagamento: payment.id, assinatura_nova: row.asaas_subscription_id, assinatura_antiga: antiga, assinatura_viva: adotar },
  });

  // A escolha de acessos ligada a assinatura antiga nao vale para a nova; a
  // da propria troca (guardada na linha) volta, mesmo que tenha sido limpa.
  await passo('acessos', async () => {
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
  });
  if (antiga) {
    await passo('desconto', async () => {
      const lost = await subscriptionDiscount.loseDiscount(db, company.id, 'plan_change');
      if (lost) console.log('[BILLING] Desconto em andamento perdido na troca de assinatura — company=' + company.id);
    });
  }
  await registrarCupomEDesconto(row, !!row.cupom_estava_reservado, adotar, company, deps);

  if (!adotar) {
    recriacao = await recriarRecorrencia(row, company, pagoEm, deps);
  } else if (antiga) {
    cancelamento = await cancelarAntigaDaLinha(row, antiga, deps);
  }
  if (tardio || !adotar) {
    console.error('[BILLING] RECONCILIAR: pagamento ' + payment.id + ' da pendencia ' + row.id + ' (' + cand.status + ') aplicado — ' +
      (adotar ? 'assinatura viva adotada' : 'assinatura ja apagada, recorrencia ' + (recriacao && recriacao.ok ? 'recriada' : 'PENDENTE')));
    // Cartao sem recorrencia ja tem o proprio aviso (uma vez so).
    if (!(recriacao && recriacao.motivo === 'cartao')) {
      await alertarEquipe({
        titulo: 'Pagamento tardio de troca de plano aplicado',
        corpo: 'Loja ' + company.id + ': cobranca ' + payment.id + ' paga com a pendencia ' + cand.status + '. Plano ' + row.plano + ' aplicado; ' +
          (adotar ? 'assinatura viva adotada.' : (recriacao && recriacao.ok ? 'recorrencia recriada.' : 'recorrencia NAO recriada: o job repete; conferir a assinatura da loja.')),
        chave: 'plano-pendente-tardio:' + row.id,
      }, deps);
    }
  }

  return { aplicada: row, tardio, antiga, cancelamento, recriacao };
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

const descricaoDaRecriada = (row) => 'Aura — recorrencia retomada (' + row.plano + ')';

// Idempotencia da recriacao: a assinatura que uma tentativa anterior ja criou
// (o POST passou e a gravacao nao). Mesmo cliente, mesma loja, mesma descricao,
// ativa, e que nao e a recriada de outra troca. Lanca se a Asaas nao responder.
async function acharRecriada(row, customerId, deps = {}) {
  const { db, asaas } = resolver(deps);
  const lista = await asaas('GET', '/subscriptions?customer=' + encodeURIComponent(customerId) +
    '&status=ACTIVE&externalReference=' + encodeURIComponent(row.company_id) + '&limit=100');
  if (!lista || !Array.isArray(lista.data)) throw new Error('lista de assinaturas sem resposta');
  const usadas = await db.query(
    `SELECT dados ->> 'recriada_como' AS sub FROM plano_pendencias
      WHERE company_id = $1 AND id <> $2 AND dados ->> 'recriada_como' IS NOT NULL`,
    [row.company_id, row.id]
  );
  const deOutras = ((usadas && usadas.rows) || []).map((l) => l.sub);
  return lista.data.find((s) => s && s.id && assinaturaAtiva(s) && s.externalReference === row.company_id &&
    s.description === descricaoDaRecriada(row) && !deOutras.includes(s.id)) || null;
}

// A assinatura da pendencia ja foi apagada e o pagamento chegou: a loja
// precisa terminar com recorrencia no valor do plano pago. Recria com o mesmo
// valor, proximo vencimento um ciclo a frente do pagamento. Cartao nao da (o
// token nao fica guardado): avisa a equipe uma vez e sai da fila. Falha fica
// na linha (recriar_pendente) e o job repete.
async function recriarRecorrencia(row, company, pagoEm, deps = {}) {
  const { db, asaas } = resolver(deps);
  try {
    if (row.billing_type !== 'PIX') {
      await alertarEquipe({
        titulo: 'Troca paga sem recorrencia (cartao)',
        corpo: 'Loja ' + row.company_id + ': a cobranca de ' + row.plano + ' foi aprovada depois de a assinatura ser apagada e o cartao nao esta guardado. Criar a recorrencia na Asaas.',
        chave: 'plano-pendente-recriar:' + row.id,
      }, deps);
      await db.query(
        `UPDATE plano_pendencias SET recriar_pendente = FALSE, ultimo_erro = $2, proxima_tentativa_em = NULL, updated_at = NOW() WHERE id = $1`,
        [row.id, 'recorrencia do cartao nao pode ser recriada sem o cartao: equipe avisada']
      );
      return { ok: false, motivo: 'cartao' };
    }
    const emp = await db.query('SELECT asaas_customer_id, asaas_subscription_id FROM companies WHERE id = $1', [row.company_id]);
    const e = emp && emp.rows && emp.rows[0];
    if (!e || !e.asaas_customer_id) throw new Error('loja sem cliente na Asaas');
    const existente = await acharRecriada(row, e.asaas_customer_id, deps);

    // Uma troca mais nova entrou enquanto esta esperava: a recorrencia e a dela.
    if (await haTrocaMaisNova(row.id, deps)) {
      if (existente && existente.id !== e.asaas_subscription_id) {
        await encerrarAssinaturaNova({
          companyId: row.company_id, subscriptionId: existente.id, plano: row.plano, ciclo: row.ciclo,
          billingType: row.billing_type, valor: row.valor, motivo: 'recriada_sem_uso',
        }, deps);
      }
      await db.query(`UPDATE plano_pendencias SET recriar_pendente = FALSE, ultimo_erro = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, 'troca mais nova aplicada: recorrencia nao recriada']);
      return { ok: false, motivo: 'troca_mais_nova' };
    }

    let proximo = subscriptionDiscount.addMonthsIso(dataIso(pagoEm) || hojeBrt(), 1);
    const amanha = new Date(Date.now() - 3 * 3600000 + DIA_MS).toISOString().slice(0, 10);
    if (proximo < amanha) proximo = amanha; // a Asaas recusa vencimento no passado
    const d = row.dados || {};
    const nova = existente || await asaas('POST', '/subscriptions', {
      customer: e.asaas_customer_id, billingType: 'PIX', value: row.valor != null ? Number(row.valor) : undefined,
      nextDueDate: proximo, cycle: 'MONTHLY', endDate: d.end_date || undefined,
      description: descricaoDaRecriada(row), externalReference: row.company_id,
    });
    const antiga = e.asaas_subscription_id && e.asaas_subscription_id !== nova.id ? e.asaas_subscription_id : null;
    const gravou = await db.query(
      `UPDATE companies SET asaas_subscription_id = $1, next_billing_date = $2::date, updated_at = NOW()
        WHERE id = $3 AND asaas_subscription_id IS NOT DISTINCT FROM $4::text RETURNING id`,
      [nova.id, dataIso(nova.nextDueDate) || proximo, row.company_id, e.asaas_subscription_id || null]
    );
    if (!gravou || !gravou.rows || !gravou.rows.length) {
      // A assinatura da loja mudou no meio: a recem-criada nao pode ficar cobrando.
      await encerrarAssinaturaNova({
        companyId: row.company_id, subscriptionId: nova.id, plano: row.plano, ciclo: row.ciclo,
        billingType: row.billing_type, valor: row.valor, motivo: 'recriada_sem_uso',
      }, deps);
      throw new Error('a assinatura da loja mudou durante a recriacao');
    }
    await db.query(
      `UPDATE plano_pendencias SET recriar_pendente = FALSE, antiga_subscription_id = COALESCE($2::text, NULLIF(antiga_subscription_id, $4::text)), ultimo_erro = NULL,
              dados = dados || $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [row.id, antiga, JSON.stringify({ recriada_como: nova.id }), nova.id]
    );
    if (company && typeof company === 'object') company.asaas_subscription_id = nova.id;
    if (antiga) await cancelarAntigaDaLinha({ ...row, antiga_subscription_id: antiga }, antiga, deps);
    return { ok: true, assinatura: nova.id, adotada: !!existente };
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

// Troca imediata numa instrucao so: grava companies E a linha 'aplicada' /
// 'troca_imediata', com a assinatura que a loja tinha NAQUELE instante (FOR
// UPDATE: nao a lida no comeco do /subscribe). A linha existe antes do DELETE
// da antiga, entao a vencida dela ja nao conta como atraso quando o webhook da
// cobranca chega no meio, e a promocao de um Pix mais velho ve a troca.
const TROCA_IMEDIATA_SQL = `
  WITH atual AS (
    SELECT c.id, c.asaas_subscription_id AS antes FROM companies c WHERE c.id = $1 FOR UPDATE
  ), emp AS (
    UPDATE companies c
       SET plan = $2::text::plan_type, billing_cycle = $3, billing_status = $4,
           asaas_subscription_id = COALESCE($5::text, c.asaas_subscription_id),
           asaas_pending_payment_id = CASE WHEN $6::boolean THEN $7::text ELSE c.asaas_pending_payment_id END,
           last_payment_date = COALESCE($8::date, c.last_payment_date),
           next_billing_date = COALESCE($9::date, c.next_billing_date),
           trial_ends_at = COALESCE($10::date, c.trial_ends_at), updated_at = NOW()
      FROM atual
     WHERE c.id = atual.id
    RETURNING c.id
  ), linha AS (
    INSERT INTO plano_pendencias
      (company_id, status, plano, ciclo, billing_type, valor, asaas_subscription_id, asaas_payment_id,
       proximo_vencimento, expira_em, antiga_subscription_id, motivo, aplicada_em, encerrada_em,
       proxima_tentativa_em, dados)
    SELECT atual.id, 'aplicada', $2::text, $11::text, $12::text, $13::numeric,
           COALESCE($5::text, atual.antes, 'sem_assinatura'), $14::text, $9::date, NOW(),
           CASE WHEN $5::text IS NOT NULL THEN NULLIF(atual.antes, $5::text) END,
           'troca_imediata', NOW(), NOW(),
           CASE WHEN $5::text IS NOT NULL AND atual.antes IS NOT NULL THEN NOW() + INTERVAL '5 minutes' END, $15::jsonb
      FROM atual JOIN emp ON emp.id = atual.id
    RETURNING *
  )
  SELECT * FROM linha`;

/**
 * Trocas imediatas (cartao aprovado, cupom de dias gratis): grava a empresa e a
 * linha. `subscriptionId` nulo = cartao capturado sem recorrencia nova (a
 * assinatura da loja segue a mesma). Lanca se nada foi gravado.
 * @returns {Promise<object>} a linha (antiga_subscription_id = a cancelar)
 */
async function aplicarTrocaImediata(t, deps = {}) {
  const { db } = resolver(deps);
  const r = await db.query(TROCA_IMEDIATA_SQL, [
    t.companyId, t.plano, t.ciclo, t.billingStatus, t.subscriptionId || null,
    t.pendingPaymentId !== undefined, t.pendingPaymentId || null, t.pagoEm || null, t.proximoVencimento || null,
    t.trialAte || null, t.ciclo, t.billingType, t.valor != null ? t.valor : null, t.paymentId || null,
    JSON.stringify({ status_da_troca: t.billingStatus, trial_ate: t.trialAte || null }),
  ]);
  const linha = r && r.rows && r.rows[0];
  if (!linha) throw new Error('a troca nao foi gravada na empresa');
  return linha;
}

/**
 * Depois da troca imediata gravada: cancela a antiga (a linha ja esta na fila
 * do job se a Asaas recusar) e recompoe status e vencimento, que um webhook
 * entregue no meio pode ter escrito pela assinatura antiga. Nunca lanca.
 * @returns {Promise<'ok'|'falhou'|'sem_antiga'>}
 */
async function concluirTrocaImediata(linha, deps = {}) {
  const antiga = linha && linha.antiga_subscription_id;
  let r = 'sem_antiga';
  try {
    if (antiga) r = await cancelarAntigaDaLinha(linha, antiga, deps);
    if (linha) await recomporStatusDaLoja(linha.company_id, deps, linha);
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: troca imediata ' + (linha && linha.id) + ' gravada, conclusao falhou: ' + err.message);
  }
  return r;
}

// ── fora do webhook (job, substituicao, /subscribe) ─────────────

// O que o webhook libera com o pagamento: status, data, filiais, acessos e o
// WhatsApp (mesmo gancho). Idempotente. Outra vencida de verdade no espelho
// mantem a loja em atraso, como no webhook.
async function liberarDepoisDoPagamento(company, row, real, deps = {}) {
  const { db, asaas } = resolver(deps);
  const data = dataDoPagamento(real) || hojeBrt();
  let vencida = null;
  try {
    const ign = await ignoradasDaEmpresa(company.id, deps);
    const v = await db.query(
      `SELECT to_char(MIN(o.due_date), 'YYYY-MM-DD') AS venc FROM assinatura_cobrancas o
        WHERE o.company_id = $1 AND o.status = 'OVERDUE' AND o.asaas_payment_id <> $2
          AND (o.asaas_subscription_id IS NULL OR o.asaas_subscription_id <> ALL($3::text[]))
          AND o.asaas_payment_id <> ALL($4::text[])`,
      [company.id, String(real.id), ign.subs, ign.pays]
    );
    vencida = (v && v.rows && v.rows[0] && v.rows[0].venc) || null;
  } catch (err) {
    if (!err || (err.code !== '42P01' && err.code !== '42703')) throw err;
  }
  // Dois passos: o trigger da 393 age sobre last_payment_date (soma o ciclo e
  // marca 'active'); status e vencimento certos vem depois, sem tocar nela.
  await db.query(
    `UPDATE companies SET last_payment_date = GREATEST($2::date, last_payment_date), updated_at = NOW() WHERE id = $1`,
    [company.id, data]
  );
  const sub = company.asaas_subscription_id || null;
  const proximo = await proximoVencimento(asaas, sub);
  let nextDue = proximo ? proximo.data : null;
  if (!nextDue && row.billing_type === 'CREDIT_CARD') nextDue = dataIso(row.proximo_vencimento); // ja e o mes seguinte
  if (vencida && (!nextDue || vencida < nextDue)) nextDue = vencida;
  const status = vencida ? 'overdue' : 'active';
  await db.query(
    `UPDATE companies SET billing_status = $2, next_billing_date = COALESCE($3::date, next_billing_date), updated_at = NOW() WHERE id = $1`,
    [company.id, status, nextDue]
  );
  if (company.is_primary) {
    await db.query(
      `UPDATE companies SET billing_status = $2, updated_at = NOW()
        WHERE billing_owner_company_id = $1 AND id <> $1 AND is_active = true`,
      [company.id, status]
    );
  }
  await acessosPendentes.aplicarPendenciaDoPagamento({ companyId: company.id, payment: real }, deps.db ? { db: deps.db } : {});
  try {
    await require('./waEssencial').aoConfirmarPagamento(db, company.id);
  } catch (err) {
    console.error('[planoPendente] acordar WhatsApp falhou: ' + String((err && err.message) || err).slice(0, 120));
  }
}

/**
 * Promove uma pendencia cuja cobranca a Asaas diz que esta paga sem o webhook
 * ter chegado (ou sem ter dado certo) e libera o que o webhook libera. A marca
 * entra antes e so sai quando tudo foi feito: queda no meio = o job repete.
 */
async function promoverForaDoWebhook(row, real, deps = {}) {
  const { db } = resolver(deps);
  const emp = await db.query('SELECT id, asaas_subscription_id, is_primary FROM companies WHERE id = $1', [row.company_id]);
  const company = emp && emp.rows && emp.rows[0];
  if (!company) return null;
  await marcarPromocaoPendente(row, real && real.id, deps);
  let r = null;
  if (PROMOVIVEIS.includes(row.status)) {
    r = await promover({ company, payment: real, linha: row }, deps);
    if (r && r.erro) {
      await marcarFalha(row, r.mensagem, 'Troca paga e nao aplicada', deps);
      return r;
    }
    if (r && r.sobreposto) return r;
  }
  if (!r) {
    // Ja aplicada por outra entrega: so libera, a menos que seja a sobreposta.
    const l = await db.query('SELECT status, motivo FROM plano_pendencias WHERE id = $1', [row.id]);
    const atual = l && l.rows && l.rows[0];
    if (!atual || atual.status !== 'aplicada' || /^pago_tardio_sobreposto/.test(atual.motivo || '')) {
      await limparMarcaDePromocao(row.id, deps);
      return null;
    }
    const re = await db.query('SELECT asaas_subscription_id FROM companies WHERE id = $1', [company.id]);
    company.asaas_subscription_id = (re && re.rows && re.rows[0] && re.rows[0].asaas_subscription_id) || null;
  }
  try {
    await liberarDepoisDoPagamento(company, row, real, deps);
    await limparMarcaDePromocao(row.id, deps);
  } catch (err) {
    console.error('[BILLING] RECONCILIAR: troca ' + row.id + ' aplicada, liberacao falhou: ' + err.message + ' — o job repete');
    await marcarFalha(row, 'liberacao: ' + err.message, 'Troca paga aplicada, acesso nao liberado', deps);
    return { erro: true, mensagem: err.message, aplicada: (r && r.aplicada) || row };
  }
  return r || { aplicada: row, jaAplicada: true };
}

/**
 * /subscribe, ANTES de cobrar ou criar qualquer coisa: a troca pendente da loja
 * (ou uma paga que ficou por promover) ja foi paga e o webhook nao chegou?
 * Promove e quem chama responde isso, sem cobrar de novo.
 * @returns {Promise<null | { indisponivel: true } | { erro: true, linha } | { aplicada }>}
 */
async function promoverSePaga(companyId, deps = {}) {
  const { db } = resolver(deps);
  const r = await db.query(
    `SELECT * FROM plano_pendencias
      WHERE company_id = $1 AND status IN ('pendente', 'substituida', 'expirada')
        AND (status = 'pendente' OR promocao_pendente_em IS NOT NULL)
      ORDER BY created_at DESC LIMIT 5`,
    [companyId]
  );
  for (const row of (r && r.rows) || []) {
    const pid = row.promocao_payment_id || row.asaas_payment_id;
    if (!pid) continue;
    const c = await lerCobranca(pid, deps);
    if (c.erro) return { indisponivel: true };
    if (!c.status || !PAGOS.includes(c.status)) continue;
    const p = await promoverForaDoWebhook(row, c.real, deps);
    if (p && p.sobreposto) continue;
    if (p && p.erro && !p.aplicada) return { erro: true, linha: row };
    return { aplicada: (p && p.aplicada) || row };
  }
  return null;
}

// Depois de a antiga ser cancelada, a loja que estava em atraso por causa
// dela volta ao status da troca (so se nada mais esta vencido no espelho), e o
// vencimento que sobrou da antiga da lugar ao da assinatura nova. `linha` = a
// troca aplicada.
async function recomporStatusDaLoja(companyId, deps = {}, linha = null) {
  const { db } = resolver(deps);
  try {
    const hoje = hojeBrt();
    const prox = linha ? dataIso(linha.proximo_vencimento) : null;
    if (prox && prox >= hoje && linha.asaas_subscription_id) {
      await db.query(
        `UPDATE companies SET next_billing_date = $2::date, updated_at = NOW()
          WHERE id = $1 AND asaas_subscription_id = $3 AND (next_billing_date IS NULL OR next_billing_date < $2::date)`,
        [companyId, prox, linha.asaas_subscription_id]
      );
    }
    const d = (linha && linha.dados) || {};
    const alvo = d.status_da_troca === 'trial' && d.trial_ate && d.trial_ate >= hoje ? 'trial' : 'active';
    const ign = await ignoradasDaEmpresa(companyId, deps);
    const r = await db.query(
      `UPDATE companies c SET billing_status = $4, updated_at = NOW()
        WHERE c.id = $1 AND c.billing_status = 'overdue'
          AND NOT EXISTS (
            SELECT 1 FROM assinatura_cobrancas o
             WHERE o.company_id = c.id AND o.status = 'OVERDUE'
               AND (o.asaas_subscription_id IS NULL OR o.asaas_subscription_id <> ALL($2::text[]))
               AND o.asaas_payment_id <> ALL($3::text[]))
        RETURNING c.id, c.is_primary`,
      [companyId, ign.subs, ign.pays, alvo]
    );
    const l = r && r.rows && r.rows[0];
    if (alvo === 'active') {
      // As filiais seguem a primaria: um atraso propagado no meio da troca sai.
      await db.query(
        `UPDATE companies f SET billing_status = 'active', updated_at = NOW()
           FROM companies c
          WHERE c.id = $1 AND c.is_primary AND c.billing_status = 'active'
            AND f.billing_owner_company_id = c.id AND f.id <> c.id AND f.is_active = true AND f.billing_status = 'overdue'`,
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
  const resumo = { expiradas: 0, promovidasPeloJob: 0, pagasSemWebhook: 0, semRecorrencia: 0, mortasEncerradas: 0, antigasCanceladas: 0, recorrenciasRecriadas: 0, falhas: 0 };
  const agoraIso = agora.toISOString();

  // 1. Pendentes: paga na Asaas e nao aplicada = promove; passou do prazo sem pagar = expira.
  try {
    const visto = new Date(agora.getTime() - ESPERA_MINIMA_DO_JOB_MS).toISOString();
    const corte = agora.getTime() - FOLGA_EXPIRACAO_MS;
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias WHERE status = 'pendente' AND promocao_pendente_em IS NULL AND created_at < $1 ORDER BY created_at LIMIT 50`,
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

  // 1b. Pagas que a promocao nao conseguiu gravar (ou gravou e nao liberou):
  // pendente, substituida ou expirada, pela marca que o webhook deixou.
  try {
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias
        WHERE promocao_pendente_em IS NOT NULL
          AND (proxima_tentativa_em IS NULL OR proxima_tentativa_em <= $1)
        ORDER BY updated_at LIMIT 50`,
      [agoraIso]
    );
    for (const row of rows || []) {
      try {
        const c = await lerCobranca(row.promocao_payment_id || row.asaas_payment_id, deps);
        if (c.erro) { resumo.falhas += 1; continue; }
        if (c.status && PAGOS.includes(c.status)) {
          const r = await promoverForaDoWebhook(row, c.real, deps);
          if (r && !r.erro) resumo.promovidasPeloJob += 1; else { resumo.pagasSemWebhook += 1; resumo.falhas += 1; }
          continue;
        }
        if (c.status && EM_ANALISE.includes(c.status)) continue;
        // Estornada, apagada ou de volta a pendente: nao ha o que promover.
        await limparMarcaDePromocao(row.id, deps);
      } catch (err) {
        resumo.falhas += 1;
        console.error('[planoPendente] repeticao da promocao ' + row.id + ': ' + err.message);
      }
    }
  } catch (err) {
    resumo.falhas += 1;
    console.error('[planoPendente] manutencao (promocoes): ' + (err && err.message));
  }

  // 2. Assinaturas de pendencias mortas ainda vivas na Asaas (espera crescente, sem teto).
  try {
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias
        WHERE status IN ('expirada', 'substituida') AND subscription_ended_at IS NULL
          AND promocao_pendente_em IS NULL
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
    // A antiga que voltou a ser a assinatura da loja nao e mais antiga: a
    // vencida dela volta a contar e ela nunca e cancelada.
    await db.query(
      `UPDATE plano_pendencias p
          SET antiga_subscription_id = NULL, ultimo_erro = 'a antiga voltou a ser a assinatura da loja', updated_at = NOW()
         FROM companies c
        WHERE c.id = p.company_id AND p.status = 'aplicada' AND p.antiga_subscription_id = c.asaas_subscription_id`
    );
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
      if (row.atual && row.atual === row.antiga_subscription_id) continue;
      const r = await cancelarAntigaDaLinha(row, row.antiga_subscription_id, deps);
      if (r === 'ok') {
        resumo.antigasCanceladas += 1;
        await recomporStatusDaLoja(row.company_id, deps, row);
      } else resumo.falhas += 1;
    }
  } catch (err) {
    resumo.falhas += 1;
    console.error('[planoPendente] manutencao (antigas): ' + (err && err.message));
  }

  // 4. Troca paga cuja recorrencia ainda nao foi recriada. Pix: recria. Cartao:
  // nao ha token guardado; recriarRecorrencia avisa a equipe e tira da fila.
  try {
    const { rows } = await db.query(
      `SELECT * FROM plano_pendencias
        WHERE status = 'aplicada' AND recriar_pendente = TRUE
          AND (proxima_tentativa_em IS NULL OR proxima_tentativa_em <= $1)
        ORDER BY updated_at LIMIT 20`,
      [agoraIso]
    );
    for (const row of rows || []) {
      const r = await recriarRecorrencia(row, { id: row.company_id }, dataIso(row.pago_em), deps);
      if (r && r.ok) resumo.recorrenciasRecriadas += 1;
      else if (r && r.motivo) resumo.semRecorrencia += 1;
      else resumo.falhas += 1;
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
  promoverSePaga,
  marcarPromocaoPendente,
  aplicarTrocaImediata,
  concluirTrocaImediata,
  recomporStatusDaLoja,
  manutencao,
  jaNaoExiste,
  dataIso,
  marcarFalhaParaTeste: marcarFalha,
};
