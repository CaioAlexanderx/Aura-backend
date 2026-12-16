// ============================================================
// AURA DOJÔ — F3a: Rotas do motor de mensalidades (CHARGE-BASED)
//
// Montado sob /federation/:id (padrão karateDojoStudents.js). Guard:
// requireDojoAccess (Canal A = conta do dojô; Canal B = portal do
// responsável). REGRA DE CANAL: GET aceita A e B; POST/PATCH/PUT/DELETE
// exigem Canal A — o portal (B) é somente leitura (403 PORTAL_READ_ONLY).
//
// Escopo SEMPRE por req.dojoId do guard — nunca do body/query. Defensivo
// 42P01 (migration 243 pendente): GETs de lista devolvem vazio +
// schema_pending; writes devolvem 503 SCHEMA_PENDING.
//
//   GET    /federation/:id/dojo/billing/plans
//   POST   /federation/:id/dojo/billing/plans
//   PATCH  /federation/:id/dojo/billing/plans/:pid
//   POST   /federation/:id/dojo/billing/students/:sid/subscribe
//   DELETE /federation/:id/dojo/billing/students/:sid/subscribe
//   GET    /federation/:id/dojo/billing/subscriptions
//   POST   /federation/:id/dojo/billing/generate            ({competence:'YYYY-MM'})
//   GET    /federation/:id/dojo/billing/charges             (?competence=&status=&q=)
//   POST   /federation/:id/dojo/billing/charges/:cid/pix
//   POST   /federation/:id/dojo/billing/charges/:cid/confirm
//   POST   /federation/:id/dojo/billing/charges/:cid/cancel
//   GET    /federation/:id/dojo/billing/config
//   PUT    /federation/:id/dojo/billing/config
//
// F3b — Conta Aura do dojô (BaaS via subconta Asaas, OPT-IN, flag
// DOJO_BAAS_ENABLED). GET aceita A e B; activate/provider exigem Canal A:
//   GET    /federation/:id/dojo/billing/baas
//   POST   /federation/:id/dojo/billing/baas/activate
//   PUT    /federation/:id/dojo/billing/baas/provider
//
// F3c — Régua de cobrança (e-mail automático + WhatsApp manual):
//   GET    /federation/:id/dojo/billing/reminder-config
//   PUT    /federation/:id/dojo/billing/reminder-config
//   GET    /federation/:id/dojo/billing/reminder-log
//   POST   /federation/:id/dojo/billing/reminders/run
//   GET    /federation/:id/dojo/reminders/whatsapp-queue    (?date=YYYY-MM-DD)
//   POST   /federation/:id/dojo/reminders/:chargeId/whatsapp-sent
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const { requireDojoAccess } = require('../middleware/requireDojoAccess');
const svc = require('../services/karateDojoBillingService');
const baasSvc = require('../services/karateDojoBaasService');
const reminders = require('../services/karateDojoReminderEngine');
const addons = require('../services/addons');
const waOutbox = require('../services/waOutbox');

// Canal B (portal do dojô) é SOMENTE LEITURA — alterar cobrança exige a
// conta do dojô (Canal A).
function requireChannelA(req, res, next) {
  if (req.dojoAuthChannel !== 'A') {
    return res.status(403).json({
      error: 'O portal do dojô é somente leitura. Entre com a conta do dojô para alterar dados.',
      code: 'PORTAL_READ_ONLY',
    });
  }
  return next();
}

function handleWriteError(res, e, ctx) {
  if (e && e.status) {
    return res.status(e.status).json({ error: e.message, code: e.code || 'ERROR' });
  }
  if (e && e.code === '42P01') {
    return res.status(503).json({ error: 'Mensalidades do dojô ainda não disponíveis (migration 243 pendente)', code: 'SCHEMA_PENDING' });
  }
  console.error(`[karateDojoBilling] ${ctx}:`, e.message);
  return res.status(500).json({ error: 'Erro interno' });
}

const EMPTY_SUMMARY = { total_amount: 0, paid_amount: 0, pending_count: 0, overdue_count: 0, paid_count: 0 };

// ── Planos ──
router.get('/dojo/billing/plans', requireDojoAccess, async (req, res) => {
  try {
    const data = await svc.listPlans(req.dojoId);
    return res.json({ data, count: data.length });
  } catch (e) {
    if (e && e.code === '42P01') return res.json({ data: [], count: 0, schema_pending: true });
    console.error('[karateDojoBilling] list plans:', e.message);
    return res.status(500).json({ error: 'Erro ao listar planos' });
  }
});

router.post('/dojo/billing/plans', requireDojoAccess, requireChannelA, async (req, res) => {
  const { errors, data } = svc.validatePlanPayload(req.body, { partial: false });
  if (errors.length) return res.status(422).json({ error: errors[0], errors, code: 'VALIDATION_ERROR' });
  try {
    const plan = await svc.createPlan(req.dojoId, data);
    return res.status(201).json(plan);
  } catch (e) {
    return handleWriteError(res, e, 'create plan');
  }
});

router.patch('/dojo/billing/plans/:pid', requireDojoAccess, requireChannelA, async (req, res) => {
  const { errors, data } = svc.validatePlanPayload(req.body, { partial: true });
  if (errors.length) return res.status(422).json({ error: errors[0], errors, code: 'VALIDATION_ERROR' });
  try {
    const plan = await svc.updatePlan(req.dojoId, req.params.pid, data);
    return res.json(plan);
  } catch (e) {
    return handleWriteError(res, e, 'update plan');
  }
});

// ── Assinaturas (subscribe/unsubscribe por aluno) ──
router.post('/dojo/billing/students/:sid/subscribe', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const sub = await svc.subscribeStudent(req.dojoId, req.params.sid, req.body || {});
    return res.status(201).json(sub);
  } catch (e) {
    return handleWriteError(res, e, 'subscribe');
  }
});

router.delete('/dojo/billing/students/:sid/subscribe', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await svc.unsubscribeStudent(req.dojoId, req.params.sid);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'unsubscribe');
  }
});

router.get('/dojo/billing/subscriptions', requireDojoAccess, async (req, res) => {
  try {
    const data = await svc.listSubscriptions(req.dojoId);
    // #1208: isentos contados à parte (quantos; quem = data[].is_exempt).
    const exempt_count = data.filter((d) => d.is_exempt).length;
    return res.json({ data, count: data.length, exempt_count });
  } catch (e) {
    if (e && e.code === '42P01') return res.json({ data: [], count: 0, exempt_count: 0, schema_pending: true });
    console.error('[karateDojoBilling] list subscriptions:', e.message);
    return res.status(500).json({ error: 'Erro ao listar assinaturas' });
  }
});

// ── Geração de cobranças do mês ──
router.post('/dojo/billing/generate', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await svc.generateCharges(req.dojoId, (req.body || {}).competence);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'generate');
  }
});

// ── Cobranças (list + summary) ──
router.get('/dojo/billing/charges', requireDojoAccess, async (req, res) => {
  try {
    const competence = req.query.competence != null && String(req.query.competence).trim() !== ''
      ? String(req.query.competence).trim() : null;
    const status = ['pending', 'paid', 'overdue', 'cancelled'].includes(req.query.status) ? req.query.status : null;
    const q = req.query.q != null && String(req.query.q).trim() !== '' ? String(req.query.q).trim() : null;
    const result = await svc.listCharges(req.dojoId, { competence, status, q });
    return res.json(result);
  } catch (e) {
    if (e && e.code === '42P01') return res.json({ data: [], summary: EMPTY_SUMMARY, schema_pending: true });
    console.error('[karateDojoBilling] list charges:', e.message);
    return res.status(500).json({ error: 'Erro ao listar cobranças' });
  }
});

// ── PIX de uma cobrança (recebedor = chave do DOJÔ, ou subconta BaaS se opt-in) ──
router.post('/dojo/billing/charges/:cid/pix', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await svc.createChargePix(req.dojoId, req.params.cid);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'charge pix');
  }
});

// ── Baixa manual / cancelamento ──
router.post('/dojo/billing/charges/:cid/confirm', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await svc.confirmCharge(req.dojoId, req.params.cid, (req.body || {}).method);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'confirm charge');
  }
});

router.post('/dojo/billing/charges/:cid/cancel', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await svc.cancelCharge(req.dojoId, req.params.cid);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'cancel charge');
  }
});

// ── Config PIX do dojô ──
router.get('/dojo/billing/config', requireDojoAccess, async (req, res) => {
  try {
    const cfg = await svc.getConfig(req.dojoId);
    return res.json(cfg);
  } catch (e) {
    if (e && e.code === '42P01') return res.json({ pix_configured: false, pix_key_masked: null, pix_key_type: null });
    console.error('[karateDojoBilling] get config:', e.message);
    return res.status(500).json({ error: 'Erro ao obter configuração de PIX' });
  }
});

router.put('/dojo/billing/config', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const cfg = await svc.putConfig(req.dojoId, req.body || {});
    return res.json(cfg);
  } catch (e) {
    return handleWriteError(res, e, 'put config');
  }
});

// ── F3c: Régua de cobrança do dojô (dojô→aluno) ──
// GET aceita Canal A e B; PUT config e POST run exigem Canal A. Defensivo
// 42P01 (migration 245 pendente): GET config cai no default, GET log vazio,
// writes → 503 SCHEMA_PENDING (via handleWriteError).
router.get('/dojo/billing/reminder-config', requireDojoAccess, async (req, res) => {
  try {
    const cfg = await reminders.getConfig(req.dojoId);
    return res.json(cfg);
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) {
      return res.json({ enabled: false, offsets: reminders.DEFAULT_OFFSETS, send_email: true, updated_at: null });
    }
    console.error('[karateDojoBilling] reminder config:', e.message);
    return res.status(500).json({ error: 'Erro ao obter configuração da régua' });
  }
});

// Ligar o envio automático é a única linha desta tela que passa a
// gastar dinheiro: cada mensagem é paga. Por isso o portão fica ANTES
// do banco — e são dois, porque "não pode" tem dois motivos bem
// diferentes para quem está do outro lado: não contratou o adicional,
// ou contratou e ainda não conectou o número. Desligar é sempre livre.
router.put('/dojo/billing/reminder-config', requireDojoAccess, requireChannelA, async (req, res) => {
  const b = req.body || {};
  const querAutomatico = b.send_whatsapp_auto === true || b.send_whatsapp_auto === 'true';
  try {
    if (querAutomatico) {
      // Gate único (Fase 6): adicional contratado OU plano que já inclui
      // o WhatsApp. Para o dojô, na prática, é o adicional — 104 dos 106
      // estão no 'essencial' —, mas o dojô que por acaso esteja no
      // Negócio não deve ser cobrado duas vezes pela mesma coisa.
      const podeAutomatico = await addons.canAutoWhatsapp(req.dojoId);
      if (!podeAutomatico) {
        return res.status(403).json({
          error: 'O envio automático por WhatsApp é um adicional do plano. Fale com a Aura para ativar.',
          code: 'ADDON_REQUIRED',
        });
      }
      const conn = await waOutbox.connectionState(req.dojoId);
      if (!conn.connected) {
        return res.status(409).json({
          error: conn.token_expired
            ? 'A conexão com o WhatsApp expirou. Reconecte o número do dojô antes de ligar o envio automático.'
            : 'Conecte o número de WhatsApp do dojô antes de ligar o envio automático.',
          code: 'NAO_CONECTADO',
        });
      }
    }
    const cfg = await reminders.putConfig(req.dojoId, b);
    return res.json(cfg);
  } catch (e) {
    return handleWriteError(res, e, 'reminder config');
  }
});

router.get('/dojo/billing/reminder-log', requireDojoAccess, async (req, res) => {
  try {
    const competence = req.query.competence != null && String(req.query.competence).trim() !== ''
      ? String(req.query.competence).trim() : null;
    const result = await reminders.getLog(req.dojoId, { competence });
    return res.json(result);
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) return res.json({ data: [] });
    console.error('[karateDojoBilling] reminder log:', e.message);
    return res.status(500).json({ error: 'Erro ao obter histórico da régua' });
  }
});

// Canal A: dispara a régua AGORA só deste dojô (roda mesmo com enabled=false).
router.post('/dojo/billing/reminders/run', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await reminders.runForDojo(req.dojoId, { today: (req.body && req.body.today) || null });
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'reminders run');
  }
});

// ── F3c: canal WhatsApp (fila MANUAL) ──
// GET aceita Canal A e B (o portal pode CONSULTAR quem está na fila);
// confirmar o envio é escrita → Canal A.
router.get('/dojo/reminders/whatsapp-queue', requireDojoAccess, async (req, res) => {
  try {
    const date = req.query.date != null && String(req.query.date).trim() !== ''
      ? String(req.query.date).trim() : null;
    const result = await reminders.whatsappQueue(req.dojoId, { date });
    return res.json(result);
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message, code: e.code || 'ERROR' });
    if (e && (e.code === '42P01' || e.code === '42703')) {
      return res.json({ date: null, data: [], count: 0, schema_pending: true });
    }
    console.error('[karateDojoBilling] whatsapp queue:', e.message);
    return res.status(500).json({ error: 'Erro ao montar a fila de WhatsApp' });
  }
});

router.post('/dojo/reminders/:chargeId/whatsapp-sent', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await reminders.markWhatsappSent(req.dojoId, req.params.chargeId, (req.body || {}).offset);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'whatsapp sent');
  }
});

// ── F3b: Conta Aura do dojô (BaaS via subconta Asaas, OPT-IN) ──
// enabled = feature flag DOJO_BAAS_ENABLED (env). GET aceita Canal A e B;
// activate/provider exigem Canal A. Com a flag OFF: GET → enabled:false e
// activate → 503 BAAS_DISABLED (via handleWriteError, e.status=503).
router.get('/dojo/billing/baas', requireDojoAccess, async (req, res) => {
  try {
    const status = await baasSvc.getStatus(req.dojoId);
    return res.json(status);
  } catch (e) {
    console.error('[karateDojoBilling] baas status:', e.message);
    return res.status(500).json({ error: 'Erro ao obter status da Conta Aura do dojô' });
  }
});

router.post('/dojo/billing/baas/activate', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await baasSvc.activate(req.dojoId, req.body || {});
    return res.status(201).json(result);
  } catch (e) {
    return handleWriteError(res, e, 'baas activate');
  }
});

router.put('/dojo/billing/baas/provider', requireDojoAccess, requireChannelA, async (req, res) => {
  try {
    const result = await baasSvc.setProvider(req.dojoId, (req.body || {}).provider);
    return res.json(result);
  } catch (e) {
    return handleWriteError(res, e, 'baas provider');
  }
});

module.exports = router;
