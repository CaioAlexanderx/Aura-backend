// ============================================================
// AURA. — Cobranças da assinatura Aura: espelho, atraso e e-mails do
// webhook (24/10/2026; tq-76, tq-84, tq-86; migration 408)
//
// Espelho: assinatura_cobrancas guarda cada cobrança (pay_...) com o
// vencimento e a situação que a Asaas informou. Dele saem:
//   - datasDoAtraso() -> billing_overdue_since / billing_pause_screens_on /
//     billing_pause_caixa_on do /auth/me (contrato com o app, tq-86). O
//     atraso conta do vencimento da cobrança OVERDUE mais antiga, nunca de
//     companies.next_billing_date;
//   - a régua de cobrança (services/reguaDeCobranca.js).
//
// No webhook (aoEventoDaAssinatura), depois que companies já foi atualizada:
//   CREATED  -> PENDING            (o lembrete sai pelo job das 9h)
//   OVERDUE  -> OVERDUE            (a régua de atraso sai pelo job das 9h)
//   CONFIRMED/RECEIVED -> PAID     + recibo 2.7, UM por cobrança (os dois
//                                    eventos da mesma cobrança dividem a chave)
//   REFUNDED -> REFUNDED           + e-mail de estorno
//   CHARGEBACK_REQUESTED -> CHARGEBACK + e-mail de contestação
//   DELETED  -> DELETED            (a cobrança some do atraso)
//   RESTORED -> a situação atual na Asaas (payment.status; sem ele,
//               PENDING, ou OVERDUE se o vencimento já passou). É o único
//               evento que tira a cobrança de DELETED; sem e-mail
//               (21/12/2026: cobrança apagada e restaurada no painel da
//               Asaas ficava DELETED e o pagamento dela seria ignorado)
//   CREDIT_CARD_CAPTURE_REFUSED    + 2.8 na primeira recusa; 2.8b se a nova
//                                    tentativa da Aura já tinha sido feita
//
// Nada aqui derruba o webhook: toda falha vai ao log.
// ============================================================
'use strict';

const L = require('./emailLayout');
const conteudos = require('./emailsCobranca');
const { enviarEmailRegistrado } = require('./emailLog');
const { linkQrDoPix } = require('./emailLinks');
const { ehContaPendente } = require('../utils/contaPendente');

// Decisões do Caio (05/12/2026; antes 7 e 14, de 21/10): em atraso, as
// outras telas pausam no dia 2 e o Caixa no dia 7, contados do vencimento da
// cobrança OVERDUE mais antiga. O app lê as datas prontas do /auth/me.
const DIAS_ATE_PAUSA_TELAS = 2;
const DIAS_ATE_PAUSA_CAIXA = 7;

// Recibo de pagamento antigo (evento reenviado ou atrasado) não sai.
const DIAS_MAX_RECIBO = 3;

const FINAIS = ['PAID', 'REFUNDED', 'DELETED', 'CHARGEBACK'];
const ESTADO_POR_EVENTO = {
  PAYMENT_CREATED: 'PENDING',
  PAYMENT_OVERDUE: 'OVERDUE',
  PAYMENT_CONFIRMED: 'PAID',
  PAYMENT_RECEIVED: 'PAID',
  PAYMENT_REFUNDED: 'REFUNDED',
  PAYMENT_CHARGEBACK_REQUESTED: 'CHARGEBACK',
  PAYMENT_DELETED: 'DELETED',
};
const ESTADO_POR_STATUS_ASAAS = {
  PENDING: 'PENDING',
  AWAITING_RISK_ANALYSIS: 'PENDING',
  OVERDUE: 'OVERDUE',
  CONFIRMED: 'PAID',
  RECEIVED: 'PAID',
  RECEIVED_IN_CASH: 'PAID',
  REFUNDED: 'REFUNDED',
  CHARGEBACK_REQUESTED: 'CHARGEBACK',
};

// ── Interruptores ───────────────────────────────────────────────
function ligado(valor, padrao) {
  if (valor == null || String(valor).trim() === '') return padrao;
  return !/^(0|false|off|no|nao|não)$/i.test(String(valor).trim());
}

/** EMAILS_CICLO_ENABLED (geral) e EMAILS_COBRANCA_ENABLED: padrão ligado. */
function emailsDeCobrancaLigados(env = process.env) {
  return ligado(env.EMAILS_CICLO_ENABLED, true) && ligado(env.EMAILS_COBRANCA_ENABLED, true);
}

/** Nova tentativa automática no cartão (tq-84): padrão DESLIGADO. */
function retentativaCartaoLigada(env = process.env) {
  return ligado(env.ASAAS_RETENTATIVA_CARTAO_ENABLED, false);
}

// ── Datas ───────────────────────────────────────────────────────
/** Dia civil em São Paulo (UTC-3, sem horário de verão), AAAA-MM-DD. */
function hojeBrt(now = Date.now()) {
  return new Date(now - 3 * 3600000).toISOString().slice(0, 10);
}

function horaBrt(now = Date.now()) {
  return new Date(now - 3 * 3600000).getUTCHours();
}

function somarDias(iso, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + n)).toISOString().slice(0, 10);
}

/** Dias de b até a (a - b), datas AAAA-MM-DD. */
function diasEntre(a, b) {
  const pa = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(a || ''));
  const pb = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(b || ''));
  if (!pa || !pb) return null;
  return Math.round((Date.UTC(+pa[1], +pa[2] - 1, +pa[3]) - Date.UTC(+pb[1], +pb[2] - 1, +pb[3])) / 86400000);
}

function datasDaPausa(overdueSince) {
  if (!overdueSince) {
    return { billing_overdue_since: null, billing_pause_screens_on: null, billing_pause_caixa_on: null };
  }
  return {
    billing_overdue_since: overdueSince,
    billing_pause_screens_on: somarDias(overdueSince, DIAS_ATE_PAUSA_TELAS),
    billing_pause_caixa_on: somarDias(overdueSince, DIAS_ATE_PAUSA_CAIXA),
  };
}

const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * As três datas do /auth/me (tq-86). Só para billing_status 'overdue'; nos
 * demais estados, as três vêm null. A cobrança é da empresa que paga
 * (matriz, billing_owner_company_id): a filial que herda o status herda as
 * datas. Fonte: assinatura_cobrancas; sem linha (ou sem a tabela), o
 * next_billing_date da pagadora quando já passou — que a correção de
 * vencimentos não avança mais além da cobrança vencida.
 * Nunca lança: qualquer falha vira as três null.
 */
async function datasDoAtraso({ db, companyId, billingStatus, now = Date.now() }) {
  if (billingStatus !== 'overdue' || !companyId) return datasDaPausa(null);
  const hoje = hojeBrt(now);
  try {
    let desde = null;
    try {
      // E3: vencida da assinatura antiga trocada ou de pendencia morta nao e
      // atraso. Na MESMA consulta (a ordem das idas ao banco do /auth/me nao muda).
      const r = await db.query(
        `SELECT to_char(MIN(o.due_date), 'YYYY-MM-DD') AS desde
           FROM companies c
           JOIN assinatura_cobrancas o ON o.company_id = COALESCE(c.billing_owner_company_id, c.id)
          WHERE c.id = $1 AND o.status = 'OVERDUE'
            AND NOT EXISTS (
              SELECT 1 FROM plano_pendencias pp
                JOIN companies pg ON pg.id = pp.company_id
               WHERE pp.company_id = o.company_id
                 AND ((pp.status IN ('expirada', 'substituida')
                       AND (pp.asaas_payment_id = o.asaas_payment_id
                            OR (pp.asaas_subscription_id = o.asaas_subscription_id
                                AND o.asaas_subscription_id IS DISTINCT FROM pg.asaas_subscription_id)))
                   OR (pp.status = 'aplicada' AND pp.antiga_subscription_id = o.asaas_subscription_id
                       AND o.asaas_subscription_id IS DISTINCT FROM pg.asaas_subscription_id)))`,
        [companyId]
      );
      desde = (r && r.rows && r.rows[0] && r.rows[0].desde) || null;
    } catch (err) {
      if (!err || (err.code !== '42P01' && err.code !== '42703')) throw err;
    }
    if (!desde) {
      const r = await db.query(
        `SELECT to_char(p.next_billing_date, 'YYYY-MM-DD') AS venc
           FROM companies c
           JOIN companies p ON p.id = COALESCE(c.billing_owner_company_id, c.id)
          WHERE c.id = $1`,
        [companyId]
      );
      const venc = r && r.rows && r.rows[0] && r.rows[0].venc;
      if (venc && DATA_RE.test(venc) && venc < hoje) desde = venc;
    }
    const desdeOk = desde && DATA_RE.test(desde) ? desde : null;
    if (!desdeOk) return datasDaPausa(null);
    // E3 (29/11/2026): a carencia dos dias 2 e 7 e de quem ja pagou pelo
    // menos uma vez. Quem nunca pagou (a cobranca vencida e a da primeira
    // assinatura) segue a regra do trial: sem datas de pausa, o app trata como
    // trial vencido. So o "nunca pagou" explicito tira a carencia; qualquer
    // duvida (consulta falhou, linha ausente) mantem o comportamento de antes.
    try {
      const r = await db.query(
        `SELECT (p.last_payment_date IS NOT NULL
                 OR EXISTS (SELECT 1 FROM assinatura_cobrancas x WHERE x.company_id = p.id AND x.status = 'PAID')) AS pagou
           FROM companies c
           JOIN companies p ON p.id = COALESCE(c.billing_owner_company_id, c.id)
          WHERE c.id = $1`,
        [companyId]
      );
      const linha = r && r.rows && r.rows[0];
      if (linha && linha.pagou === false) {
        return { ...datasDaPausa(null), billing_overdue_since: desdeOk };
      }
    } catch (err) {
      console.error('[cobrancaAssinatura] carencia: pagamento anterior nao conferido: ' + (err && err.message));
    }
    return datasDaPausa(desdeOk);
  } catch (err) {
    console.error('[cobrancaAssinatura] datas do atraso falharam: ' + (err && err.message));
    return datasDaPausa(null);
  }
}

// ── Espelho ─────────────────────────────────────────────────────
function cartaoFinal(payment) {
  const n = payment && payment.creditCard && payment.creditCard.creditCardNumber;
  const d = String(n || '').replace(/\D/g, '');
  return d ? d.slice(-4) : null;
}

function dataDoPagamento(payment) {
  const v = payment && (payment.paymentDate || payment.clientPaymentDate || payment.confirmedDate);
  const s = v ? String(v).slice(0, 10) : '';
  return DATA_RE.test(s) ? s : null;
}

/**
 * Situação da cobrança restaurada (PAYMENT_RESTORED): a que a Asaas informa
 * em payment.status, pelo mesmo mapa dos status. Sem status conhecido,
 * PENDING, ou OVERDUE quando o vencimento já passou (o mesmo corte de
 * datasDoAtraso: vencimento antes de hoje em São Paulo).
 */
function estadoDaRestaurada(payment, now = Date.now()) {
  const doStatus = payment && ESTADO_POR_STATUS_ASAAS[payment.status];
  if (doStatus) return doStatus;
  const due = payment && payment.dueDate ? String(payment.dueDate).slice(0, 10) : '';
  return DATA_RE.test(due) && due < hojeBrt(now) ? 'OVERDUE' : 'PENDING';
}

/**
 * Grava/atualiza a cobrança no espelho. Situação final (PAID, REFUNDED,
 * DELETED, CHARGEBACK) não volta para PENDING/OVERDUE por evento atrasado,
 * e PAID não sobrescreve REFUNDED/DELETED/CHARGEBACK.
 * Exceção: `restaurada` (PAYMENT_RESTORED) tira a cobrança de DELETED e grava
 * o `estado` informado; depois dela os eventos normais voltam a valer.
 * REFUNDED e CHARGEBACK seguem finais mesmo com `restaurada`.
 * Devolve a linha (ou null sem vencimento / sem tabela).
 */
async function registrarCobranca(db, { companyId, payment, estado, origem = 'webhook', cartaoRecusado = false, restaurada = false }) {
  const due = payment && payment.dueDate ? String(payment.dueDate).slice(0, 10) : null;
  if (!payment || !payment.id || !companyId || !estado) return null;
  if (!due || !DATA_RE.test(due)) {
    // Sem vencimento só dá para atualizar uma linha que já existe.
    const r = await db.query(
      `UPDATE assinatura_cobrancas
          SET status = CASE
                WHEN $5::boolean AND status = 'DELETED' THEN $2
                WHEN status = ANY($3::text[]) AND $2 IN ('PENDING', 'OVERDUE') THEN status
                WHEN status IN ('REFUNDED', 'DELETED', 'CHARGEBACK') AND $2 = 'PAID' THEN status
                ELSE $2 END,
              cartao_recusado_em = CASE WHEN $4 THEN COALESCE(cartao_recusado_em, NOW()) ELSE cartao_recusado_em END,
              updated_at = NOW()
        WHERE asaas_payment_id = $1
      RETURNING *, to_char(due_date, 'YYYY-MM-DD') AS due_iso`,
      [payment.id, estado, FINAIS, !!cartaoRecusado, !!restaurada]
    );
    return (r && r.rows && r.rows[0]) || null;
  }
  const valor = Number(payment.value);
  const r = await db.query(
    `INSERT INTO assinatura_cobrancas
       (asaas_payment_id, company_id, asaas_subscription_id, status, due_date, valor, billing_type,
        invoice_url, cartao_final, vencida_em, paga_em, data_pagamento, cartao_recusado_em, origem)
     VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9,
             CASE WHEN $4 = 'OVERDUE' THEN NOW() END,
             CASE WHEN $4 = 'PAID' THEN NOW() END,
             $10::date,
             CASE WHEN $11 THEN NOW() END,
             $12)
     ON CONFLICT (asaas_payment_id) DO UPDATE SET
       status = CASE
         WHEN $14::boolean AND assinatura_cobrancas.status = 'DELETED' THEN EXCLUDED.status
         WHEN assinatura_cobrancas.status = ANY($13::text[]) AND EXCLUDED.status IN ('PENDING', 'OVERDUE') THEN assinatura_cobrancas.status
         WHEN assinatura_cobrancas.status IN ('REFUNDED', 'DELETED', 'CHARGEBACK') AND EXCLUDED.status = 'PAID' THEN assinatura_cobrancas.status
         ELSE EXCLUDED.status END,
       due_date = EXCLUDED.due_date,
       valor = COALESCE(EXCLUDED.valor, assinatura_cobrancas.valor),
       billing_type = COALESCE(EXCLUDED.billing_type, assinatura_cobrancas.billing_type),
       invoice_url = COALESCE(EXCLUDED.invoice_url, assinatura_cobrancas.invoice_url),
       cartao_final = COALESCE(EXCLUDED.cartao_final, assinatura_cobrancas.cartao_final),
       asaas_subscription_id = COALESCE(EXCLUDED.asaas_subscription_id, assinatura_cobrancas.asaas_subscription_id),
       vencida_em = CASE WHEN EXCLUDED.status = 'OVERDUE' THEN COALESCE(assinatura_cobrancas.vencida_em, NOW()) ELSE assinatura_cobrancas.vencida_em END,
       paga_em = CASE WHEN EXCLUDED.status = 'PAID' THEN COALESCE(assinatura_cobrancas.paga_em, NOW()) ELSE assinatura_cobrancas.paga_em END,
       data_pagamento = COALESCE(EXCLUDED.data_pagamento, assinatura_cobrancas.data_pagamento),
       cartao_recusado_em = CASE WHEN $11 THEN COALESCE(assinatura_cobrancas.cartao_recusado_em, NOW()) ELSE assinatura_cobrancas.cartao_recusado_em END,
       updated_at = NOW()
     RETURNING *, to_char(due_date, 'YYYY-MM-DD') AS due_iso`,
    [
      payment.id, companyId, payment.subscription || null, estado, due,
      Number.isFinite(valor) ? valor : null, payment.billingType || null,
      payment.invoiceUrl || null, cartaoFinal(payment), dataDoPagamento(payment),
      !!cartaoRecusado, origem, FINAIS, !!restaurada,
    ]
  );
  return (r && r.rows && r.rows[0]) || null;
}

// ── Destinatário ────────────────────────────────────────────────
const VERTICAIS_FORA = ['karate_dojo', 'karate_federation'];

// Exceção do Karatê (18/11/2026, decisão do Caio): a empresa do Karatê que
// paga a assinatura pode receber SÓ estes três e-mails, e só com a exceção
// ligada pela equipe. Atraso (dia 1 e telas pausadas), pausa do Caixa, estorno,
// contestação, cartão recusado, nova data, assinatura cancelada e o resto
// continuam fora para o Karatê inteiro.
const TIPOS_DO_KARATE = Object.freeze([
  'cobranca_pagamento_confirmado',
  'cobranca_lembrete_2_dias',
  'cobranca_vence_hoje',
]);

// A exceção é um DADO por empresa, gravado pela equipe (nunca um id no
// código): uma linha em company_notification_prefs com este event_type e
// enabled = true. Por que esta tabela e não company_email_prefs: o CHECK de
// company_email_prefs.tipo (migrations 409/426) recusa tipo novo sem
// migration. Aqui não há CHECK, e o lojista não grava este tipo: o PUT de
// /notifications/preferences só aceita a taxonomia de lojaEvents
// (isPrefKey), e o GET só devolve as chaves da taxonomia.
const EXCECAO_KARATE = 'cobranca_karate';

function ehDoKarate(c) {
  return VERTICAIS_FORA.includes(c.vertical) || VERTICAIS_FORA.includes(c.vertical_active);
}

/**
 * A empresa do Karatê tem a exceção ligada? Lida na hora, sem cache. Sem a
 * tabela ou com falha na leitura: false (na dúvida, nada sai, como antes).
 */
async function karateComExcecao(db, companyId) {
  try {
    const r = await db.query(
      `SELECT 1 FROM company_notification_prefs
        WHERE company_id = $1 AND event_type = $2 AND enabled = true
        LIMIT 1`,
      [companyId, EXCECAO_KARATE]
    );
    return !!(r && r.rows && r.rows.length);
  } catch (err) {
    if (!err || err.code !== '42P01') {
      console.error('[cobrancaAssinatura] exceção do Karatê não pôde ser lida: ' + (err && err.message));
    }
    return false;
  }
}

/**
 * Quem recebe o e-mail de cobrança da empresa (o dono), ou null quando a
 * empresa fica fora: inativa, sandbox, conta da equipe (users.is_staff; o
 * domínio do e-mail não conta), conta pendente (tq-113: dono nunca confirmou
 * o e-mail, utils/contaPendente) e Karatê/dojô. Sem e-mail no cadastro: o
 * objeto vem com email null.
 *
 * Karatê: fora, salvo `tipo` em TIPOS_DO_KARATE E a exceção ligada na
 * empresa (karateComExcecao). Só a empresa do Karatê com um desses três
 * tipos faz a consulta a mais; as outras não.
 *
 * @param {object} [opts]
 * @param {string} [opts.tipo] tipo do e-mail (email_log.tipo) que vai sair
 */
async function destinatarioDaEmpresa(db, companyId, { tipo = null } = {}) {
  const r = await db.query(
    `SELECT c.id, COALESCE(c.trade_name, c.legal_name) AS loja, c.email AS company_email,
            c.is_active, c.is_sandbox, c.vertical, c.vertical_active,
            u.id AS user_id, u.email AS user_email, u.full_name, u.is_staff, u.email_verified
       FROM companies c
       LEFT JOIN users u ON u.id = c.owner_id
      WHERE c.id = $1`,
    [companyId]
  );
  const c = r && r.rows && r.rows[0];
  if (!c) return null;
  if (c.is_active === false || c.is_sandbox === true) return null;
  const karate = ehDoKarate(c);
  if (karate && !TIPOS_DO_KARATE.includes(tipo)) return null;
  if (c.is_staff === true) return null;
  // tq-113: conta pendente não recebe e-mail de cobrança. Só decide quando a
  // linha trouxe o dono (user_id) e o campo email_verified.
  if (c.user_id && c.email_verified !== undefined && ehContaPendente({
    email_verified: c.email_verified, is_staff: c.is_staff, is_sandbox: c.is_sandbox,
    owner_email: c.user_email, company_email: c.company_email,
  })) return null;
  // Por último: a consulta a mais só para quem passou pelos outros filtros.
  if (karate && !(await karateComExcecao(db, c.id))) return null;
  const email = String(c.user_email || c.company_email || '').trim();
  return {
    companyId: c.id,
    userId: c.user_id || null,
    // null = empresa elegível, mas sem e-mail no cadastro: sem e-mail, mas o
    // aviso interno do dia 3 ainda sai.
    email: email && email.includes('@') ? email : null,
    nome: L.primeiroNome(c.full_name) || c.loja || 'tudo bem',
    loja: c.loja || 'sua loja',
  };
}

// ── Pix da cobrança ─────────────────────────────────────────────
/**
 * Pix copia e cola da cobrança (GET /payments/{id}/pixQrCode). Falha vira
 * null: o e-mail sai sem o Pix, com o link da fatura (tq-77).
 */
async function pixDaCobranca(asaas, paymentId) {
  if (!asaas || !paymentId) return null;
  try {
    const pix = await asaas('GET', '/payments/' + encodeURIComponent(paymentId) + '/pixQrCode');
    const codigo = pix && pix.payload ? String(pix.payload).trim() : '';
    if (!codigo) return null;
    return { copiaECola: codigo, qrUrl: linkQrDoPix(codigo) };
  } catch (err) {
    console.warn('[cobrancaAssinatura] Pix da cobrança ' + paymentId + ' indisponível: ' + err.message);
    return null;
  }
}

function linkDaFatura(payment, linha) {
  const u = (payment && payment.invoiceUrl) || (linha && linha.invoice_url);
  if (u) return u;
  const id = (payment && payment.id) || (linha && linha.asaas_payment_id);
  return id ? 'https://www.asaas.com/i/' + String(id).replace(/^pay_/, '') : null;
}

/** Envia um e-mail de cobrança montado, com a chave de idempotência. */
async function enviarCobranca({ db, enviar, tipo, chave, destino, conteudo, metadata }) {
  return enviarEmailRegistrado({
    db, enviar, chave, tipo,
    companyId: destino.companyId, userId: destino.userId, metadata,
    to: destino.email,
    subject: conteudo.assunto,
    html: conteudo.html,
    text: conteudo.text,
  });
}

// ── Webhook ─────────────────────────────────────────────────────
/**
 * Chamado pelo webhook da Asaas (billing de empresa) depois que companies
 * foi atualizada. Nunca lança.
 *
 * @param {object} p
 * @param {string} p.event        nome do evento (PAYMENT_*)
 * @param {object} p.payment      cobrança (do body validado ou relida na Asaas)
 * @param {boolean} p.fromAsaasApi o status vem do GET na Asaas (sem segredo)
 * @param {object} p.company      { id }
 * @param {string|null} p.nextDue próximo vencimento já lido da Asaas
 */
async function aoEventoDaAssinatura({ db, asaas, enviar, event, payment, fromAsaasApi = false, company, nextDue = null, now = Date.now(), env = process.env }) {
  const resultado = { espelho: null, email: null };
  try {
    if (!payment || !payment.id || !company || !company.id) return resultado;
    const recusa = event === 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED';
    const restaurada = event === 'PAYMENT_RESTORED';
    let estado;
    if (recusa) {
      estado = ESTADO_POR_STATUS_ASAAS[payment.status] || 'PENDING';
      if (FINAIS.includes(estado)) estado = 'PENDING';
    } else if (restaurada) {
      estado = estadoDaRestaurada(payment, now);
    } else if (fromAsaasApi) {
      estado = ESTADO_POR_STATUS_ASAAS[payment.status] || null;
    } else {
      estado = ESTADO_POR_EVENTO[event] || null;
    }
    if (!estado) return resultado;

    let linha = null;
    try {
      linha = await registrarCobranca(db, { companyId: company.id, payment, estado, cartaoRecusado: recusa, restaurada });
      resultado.espelho = linha ? linha.status : null;
    } catch (err) {
      if (err && err.code !== '42P01') console.error('[cobrancaAssinatura] espelho falhou: ' + err.message);
    }

    // Restaurada só volta ao espelho: nenhum e-mail (nem recibo, se a Asaas
    // já a der como paga; o recibo é do evento de pagamento).
    if (restaurada) return resultado;

    if (!emailsDeCobrancaLigados(env)) return resultado;

    let tipo = null;
    let chave = null;
    let montar = null;
    const hoje = hojeBrt(now);

    if (estado === 'PAID' && !recusa) {
      const dataPg = dataDoPagamento(payment);
      // Recibo só de pagamento recente: reenvio de evento antigo não vira
      // recibo (nada retroativo no primeiro deploy).
      if (dataPg && diasEntre(hoje, dataPg) > DIAS_MAX_RECIBO) return resultado;
      tipo = 'cobranca_pagamento_confirmado';
      chave = `pagamento-confirmado:${payment.id}`;
      // Valor: o pago nesta cobrança (value; nunca netValue nem o plano).
      const v = conteudos.valorParaEmail(payment, { situacao: 'paga' });
      montar = (destino) => conteudos.pagamentoConfirmado({
        nome: destino.nome, loja: destino.loja, valor: v ? v.valor : null,
        billingType: payment.billingType, dataPagamento: dataPg || hoje,
        proximoVencimento: nextDue,
        linkComprovante: payment.transactionReceiptUrl || linkDaFatura(payment, linha),
      });
    } else if (estado === 'REFUNDED' && event === 'PAYMENT_REFUNDED') {
      tipo = 'cobranca_estorno';
      chave = `estorno:${payment.id}`;
      const v = conteudos.valorParaEmail(payment, { situacao: 'paga' });
      montar = (destino) => conteudos.pagamentoEstornado({ nome: destino.nome, loja: destino.loja, valor: v ? v.valor : null });
    } else if (estado === 'CHARGEBACK' && event === 'PAYMENT_CHARGEBACK_REQUESTED') {
      tipo = 'cobranca_contestacao';
      chave = `contestacao:${payment.id}`;
      const v = conteudos.valorParaEmail(payment, { situacao: 'paga' });
      montar = (destino) => conteudos.pagamentoContestado({ nome: destino.nome, loja: destino.loja, valor: v ? v.valor : null });
    } else if (recusa) {
      // Recusa depois da nova tentativa da Aura = 2.8b; antes = 2.8.
      const segunda = !!(linha && linha.retentativa_em);
      const comNovaTentativa = retentativaCartaoLigada(env);
      if (segunda) {
        tipo = 'cobranca_cartao_recusado_2';
        chave = `cartao-recusado-2:${payment.id}`;
      } else {
        tipo = 'cobranca_cartao_recusado';
        chave = `cartao-recusado:${payment.id}`;
      }
      const due = payment.dueDate || (linha && linha.due_iso);
      montar = async (destino) => {
        const pix = await pixDaCobranca(asaas, payment.id);
        // Valor: o que esta cobrança (e o Pix do mesmo e-mail) cobra hoje.
        const v = conteudos.valorParaEmail(payment, { situacao: 'aberta', hoje });
        const base = {
          nome: destino.nome, loja: destino.loja, valor: v ? v.valor : null, comJuros: !!(v && v.comJuros),
          cartaoFinal: cartaoFinal(payment) || (linha && linha.cartao_final),
          pix, linkFatura: linkDaFatura(payment, linha), vencimento: due,
          pausaTelas: due ? somarDias(due, DIAS_ATE_PAUSA_TELAS) : null, hoje,
          comNovaTentativa,
        };
        return segunda ? conteudos.cartaoRecusadoDeNovo(base) : conteudos.cartaoRecusado(base);
      };
    }
    if (!tipo) return resultado;

    const destino = await destinatarioDaEmpresa(db, company.id, { tipo });
    if (!destino || !destino.email) {
      resultado.email = 'fora';
      return resultado;
    }
    const conteudo = await montar(destino);
    const r = await enviarCobranca({ db, enviar, tipo, chave, destino, conteudo, metadata: { asaas_payment_id: payment.id, evento: event } });
    resultado.email = r.status;
    return resultado;
  } catch (err) {
    console.error('[cobrancaAssinatura] evento ' + event + ' falhou: ' + (err && err.message));
    return resultado;
  }
}

// ── 2.6 Combinar nova data (tq-82a) ─────────────────────────────
/**
 * E-mail 2.6, para chamar DEPOIS que o vencimento da cobrança já foi movido
 * na Asaas. Hoje (24/10/2026) não existe ação na Gestão Aura que mova o
 * vencimento na Asaas (as rotas de staff só leem a Asaas ou corrigem
 * companies.next_billing_date a partir dela), então nada chama esta função:
 * ela fica pronta para a ação que vier, sem rota nova que escreva na Asaas.
 *
 * Regra 10 (valor exato): relê a cobrança (GET /payments/:id) e escreve o
 * value + interestValue dela, o mesmo que o Pix do e-mail cobra. Não envia
 * quando:
 *   - a leitura falha (nenhum número de outra fonte);
 *   - a cobrança não está em aberto ou o vencimento lido não é a nova data;
 *   - há multa/juros (o texto diz "sem custo a mais") ou desconto ainda
 *     válido (o Pix pode cobrar menos): valor sem número não serve aqui.
 * Idempotente: nova-data:<pay>:<nova data>.
 *
 * @returns {Promise<{status: string, motivo?: string}>}
 */
async function enviarNovaDataCombinada({ db, asaas, enviar, companyId, paymentId, novaData, now = Date.now(), env = process.env }) {
  if (!emailsDeCobrancaLigados(env)) return { status: 'desligado' };
  if (!companyId || !paymentId || !DATA_RE.test(String(novaData || ''))) return { status: 'invalido' };
  let payment;
  try {
    payment = await asaas('GET', '/payments/' + encodeURIComponent(paymentId));
  } catch (err) {
    return { status: 'nao_enviado', motivo: 'cobranca_indisponivel' };
  }
  if (!payment || payment.id !== paymentId) return { status: 'nao_enviado', motivo: 'cobranca_indisponivel' };
  if (!['PENDING', 'AWAITING_RISK_ANALYSIS'].includes(payment.status)) return { status: 'nao_enviado', motivo: 'nao_esta_em_aberto' };
  if (String(payment.dueDate || '').slice(0, 10) !== novaData) return { status: 'nao_enviado', motivo: 'vencimento_nao_mudou' };
  const hoje = hojeBrt(now);
  const v = conteudos.valorParaEmail(payment, { situacao: 'aberta', hoje });
  if (!v || v.comJuros) return { status: 'nao_enviado', motivo: v ? 'com_multa_ou_juros' : 'valor_indisponivel' };

  const destino = await destinatarioDaEmpresa(db, companyId, { tipo: 'cobranca_nova_data' });
  if (!destino || !destino.email) return { status: 'fora' };
  const pix = await pixDaCobranca(asaas, paymentId);
  const conteudo = conteudos.novaDataCombinada({
    nome: destino.nome, loja: destino.loja, valor: v.valor, novaData, pix, linkFatura: linkDaFatura(payment, null),
  });
  const r = await enviarCobranca({
    db, enviar, tipo: 'cobranca_nova_data', chave: `nova-data:${paymentId}:${novaData}`, destino, conteudo,
    metadata: { asaas_payment_id: paymentId, nova_data: novaData },
  });
  return { status: r.status };
}

module.exports = {
  enviarNovaDataCombinada,
  DIAS_ATE_PAUSA_TELAS,
  DIAS_ATE_PAUSA_CAIXA,
  DIAS_MAX_RECIBO,
  ESTADO_POR_EVENTO,
  ESTADO_POR_STATUS_ASAAS,
  emailsDeCobrancaLigados,
  retentativaCartaoLigada,
  hojeBrt,
  horaBrt,
  somarDias,
  diasEntre,
  datasDaPausa,
  datasDoAtraso,
  cartaoFinal,
  dataDoPagamento,
  estadoDaRestaurada,
  registrarCobranca,
  destinatarioDaEmpresa,
  karateComExcecao,
  TIPOS_DO_KARATE,
  EXCECAO_KARATE,
  pixDaCobranca,
  linkDaFatura,
  enviarCobranca,
  aoEventoDaAssinatura,
};
