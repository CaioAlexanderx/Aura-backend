// ============================================================
// AURA. — Central de Comando: Client 360° (Sprint 2)
//
// GET   /admin/clients/:cid/health   — Health score breakdown
// GET   /admin/clients/:cid/activity — Uso por modulo + ultimas acoes
// GET   /admin/clients/:cid/billing  — Faturas e status de pagamento
//
// 12/05/2026: Onda 1 Gestao Aura v2
// GET   /admin/clients/:cid/notes        — CRM basico
// POST  /admin/clients/:cid/notes        — criar nota (body: { body })
// PATCH /admin/clients/:cid/extend-trial — estende trial N dias + audit
// GET   /admin/audit-log                 — listar acoes administrativas
//
// 12/05/2026 (tarde): extra seats manual
// PATCH /admin/clients/:cid/extra-seats  — set count de seats extras pagos
//   Body: { count: number, reason?: string }
//   Atualiza companies.extra_seats_granted (migration 110) + grava em
//   admin_audit_log (action='set_extra_seats').
//
// 12/05/2026 (noite — fix Gestao Aura vazia):
//   Defensivo pre-migration. SELECT principal de /clients-360 NAO referencia
//   extra_seats_granted; segunda query opcional via extraSeats helper traz
//   o campo se a coluna existir. Sem isso, app subir antes da migration
//   aplicar fazia /clients-360 explodir 42703 → Gestao Aura zerada.
//
// 15/06/2026: ao conceder/ajustar extra-seats, sincroniza o valor da
//   assinatura no Asaas (plano + 19xseats) via seatSubscription. Assim o
//   acesso extra passa a ser cobrado automaticamente no cartao, como a
//   assinatura — sem refazer checkout. Best-effort (billing_sync no response).
//
// 11/07/2026: POST /admin/clients/:cid/resync-subscription
//   O sync so rodava DENTRO do PATCH /extra-seats, que faz no-op quando o
//   count nao muda. Se o sync falhava por motivo transitorio (empresa estava
//   'cancelled', Asaas fora do ar), a unica forma de re-disparar era salvar
//   0 e depois 1 — gambiarra que ainda faz um PUT intermediario removendo o
//   seat da assinatura. A rota nova re-dispara o sync de forma idempotente,
//   sem alterar extra_seats_granted.
//
// 12/10/2026: funil do trial no /clients-360. O self-service converteu 0 de
//   21 contas em 120 dias e o Caio precisa ver, por conta, em que degrau ela
//   parou: importou estoque -> abriu o Caixa -> vendeu -> viu o checkout.
//   Campos novos por cliente: first_sale_at, caixa_sessions, last_caixa_at,
//   imported_rows, checkout_viewed_at, checkout_views e o resumo
//   ativacao { importou, abriu_caixa, vendeu, viu_checkout }. sales e
//   audit_log entram no SELECT principal (ja eram usadas nele); caixa_sessoes
//   e import_logs vem de queries agrupadas a parte, com 42P01/42703 guardados
//   — tabela ausente zera o degrau em vez de esvaziar a Gestao Aura.
//
// 14/10/2026: assinatura com valor customizado por empresa (migration 386)
// GET    /admin/clients/:cid/custom-subscription — valor combinado atual
// PUT    /admin/clients/:cid/custom-subscription — define { value, plan, cycle, note, reason }
// DELETE /admin/clients/:cid/custom-subscription — remove (volta a tabela)
//   A equipe combina um valor mensal total com o cliente; o checkout da Aura
//   passa a cobrar esse valor quando plano e ciclo batem (billingPricing.
//   valorDaAssinatura). NAO mexe na assinatura que ja existe na Asaas: vale a
//   partir do proximo checkout. Auditado em admin_audit_log
//   (action='set_custom_subscription' / 'clear_custom_subscription').
// ============================================================

// 532: vale-presente vendido não é receita (utils/valePresenteTexto.js).
const { SEM_VALE } = require('../utils/valePresenteTexto');
const router = require('express').Router();
const pool = require('../config/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const { getExtraSeatsMap, setExtraSeatsForCompany } = require('../services/extraSeats');
const { listarClients360 } = require('../services/clients360');
const { syncSubscriptionSeatValue } = require('../services/seatSubscription');
const seatPass = require('../services/seatPass');
const { RECOVERY_WINDOW_DAYS } = require('../services/clientLifecycle');
const {
  PLANS, CYCLES, MIN_CHARGE_BRL, getCustomSubscription, getTotalValue,
} = require('../services/billingPricing');
const { estenderTrial } = require('../services/trialExtension');

const adminOnly = [requireAuth, requireRole('admin')];

// ── GET /admin/clients/:cid/health ─────────────────────────────
router.get('/clients/:cid/health', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { rows: hRows } = await pool.query('SELECT * FROM client_health_scores WHERE company_id=$1', [cid]);
  const health = hRows[0] || null;

  if (!health) {
    // Calcula on-the-fly se nao existe
    const { rows: comp } = await pool.query(
      `SELECT c.id, c.plan, c.billing_status, c.last_active_at,
         (SELECT MAX(created_at) FROM transactions WHERE company_id=c.id) AS last_tx,
         (SELECT COUNT(*) FROM transactions WHERE company_id=c.id AND created_at >= NOW()-INTERVAL '30 days') AS tx_30d
       FROM companies c WHERE c.id=$1`, [cid]
    );
    if (!comp.length) throw new AppError('Empresa nao encontrada', 404);
    const c = comp[0];
    const lastActive = c.last_active_at || c.last_tx;
    const days = lastActive ? Math.ceil((new Date() - new Date(lastActive)) / 86400000) : 999;
    const txCount = parseInt(c.tx_30d || 0);
    const activity = days <= 7 ? 25 : days <= 14 ? 15 : days <= 30 ? 5 : 0;
    const usage = txCount >= 20 ? 25 : txCount >= 10 ? 20 : txCount >= 5 ? 10 : txCount >= 1 ? 5 : 0;
    const payment = c.billing_status === 'active' ? 25 : c.billing_status === 'trial' ? 15 : 10;
    const adoption = c.plan === 'expansao' ? 25 : c.plan === 'negocio' ? 15 : 5;
    const score = activity + usage + payment + adoption;
    return res.json({ company_id: cid, score, activity_score: activity, usage_score: usage, payment_score: payment, adoption_score: adoption, risk_level: score >= 70 ? 'healthy' : score >= 40 ? 'attention' : 'at_risk', last_login: lastActive, calculated_at: new Date() });
  }

  res.json(health);
}));

// ── GET /admin/clients/:cid/activity ───────────────────────────
router.get('/clients/:cid/activity', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;

  // Metricas de uso
  const { rows: usage } = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM transactions WHERE company_id=$1) AS total_transactions,
      (SELECT COUNT(*) FROM transactions WHERE company_id=$1 AND created_at >= NOW()-INTERVAL '30 days') AS tx_30d,
      (SELECT COUNT(*) FROM transactions WHERE company_id=$1 AND created_at >= NOW()-INTERVAL '7 days') AS tx_7d,
      (SELECT COUNT(*) FROM sales WHERE company_id=$1) AS total_sales,
      (SELECT COUNT(*) FROM sales WHERE company_id=$1 AND created_at >= NOW()-INTERVAL '30 days') AS sales_30d,
      (SELECT COUNT(*) FROM products WHERE company_id=$1) AS total_products,
      (SELECT COUNT(*) FROM customers WHERE company_id=$1) AS total_customers,
      (SELECT COUNT(*) FROM employees WHERE company_id=$1 AND status='active') AS active_employees,
      (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE company_id=$1 AND type='income' AND ${SEM_VALE}) AS total_revenue,
      (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE company_id=$1 AND type='income' AND ${SEM_VALE} AND created_at >= NOW()-INTERVAL '30 days') AS revenue_30d
  `, [cid]);

  // Modulos usados (baseado em dados existentes)
  const features = [];
  const u = usage[0] || {};
  if (parseInt(u.total_transactions) > 0) features.push('financeiro');
  if (parseInt(u.total_sales) > 0) features.push('pdv');
  if (parseInt(u.total_products) > 0) features.push('estoque');
  if (parseInt(u.total_customers) > 0) features.push('crm');
  if (parseInt(u.active_employees) > 0) features.push('folha');

  // Verificar uso de outros modulos
  const { rows: nfCount } = await pool.query('SELECT COUNT(*) AS n FROM fiscal_obligations WHERE company_id=$1', [cid]).catch(() => ({ rows: [{ n: 0 }] }));
  if (parseInt(nfCount[0]?.n) > 0) features.push('contabilidade');

  const { rows: aiCount } = await pool.query('SELECT COUNT(*) AS n FROM ai_activity_log WHERE company_id=$1', [cid]).catch(() => ({ rows: [{ n: 0 }] }));
  if (parseInt(aiCount[0]?.n) > 0) features.push('ia');

  // Ultimas transacoes (como proxy de atividade)
  const { rows: recentTx } = await pool.query(
    `SELECT id, type, amount, description, category, created_at FROM transactions WHERE company_id=$1 ORDER BY created_at DESC LIMIT 5`, [cid]
  );

  // Timeline de marcos
  const { rows: comp } = await pool.query('SELECT created_at, plan, billing_status, tax_regime, trade_name FROM companies WHERE id=$1', [cid]);
  const company = comp[0] || {};

  res.json({
    company_id: cid,
    company_name: company.trade_name || '',
    usage: {
      total_transactions: parseInt(u.total_transactions || 0),
      tx_30d: parseInt(u.tx_30d || 0),
      tx_7d: parseInt(u.tx_7d || 0),
      total_sales: parseInt(u.total_sales || 0),
      sales_30d: parseInt(u.sales_30d || 0),
      total_products: parseInt(u.total_products || 0),
      total_customers: parseInt(u.total_customers || 0),
      active_employees: parseInt(u.active_employees || 0),
      total_revenue: parseFloat(u.total_revenue || 0),
      revenue_30d: parseFloat(u.revenue_30d || 0),
    },
    features_used: features,
    features_count: features.length,
    recent_transactions: recentTx.map(t => ({ ...t, amount: parseFloat(t.amount) })),
    member_since: company.created_at,
    plan: company.plan,
    billing_status: company.billing_status,
    tax_regime: company.tax_regime,
  });
}));

// ── GET /admin/clients (enhanced — inclui health score + vertical) ─
// 12/05/2026 (noite): SELECT principal NAO referencia mais
// extra_seats_granted — campo vem de query separada via helper
// extraSeats.getExtraSeatsMap, que captura 42703 silenciosamente
// se a migration 110 ainda nao rodou. Sem isso, app subia antes
// da migration aplicar e Gestao Aura mostrava 0 clientes.
router.get('/clients-360', ...adminOnly, asyncHandler(async (req, res) => {
  // 13/10/2026: a consulta mora em services/clients360.js (a ficha do painel
  // usa a mesma).
  const clients = await listarClients360();
  res.json({
    total: clients.length,
    recovery_window_days: RECOVERY_WINDOW_DAYS,
    clients,
  });
}));

// ============================================================
// 12/05/2026 — Onda 1 Gestao Aura v2
// Notas CRM + Extender trial + Audit log
// ============================================================

// ── GET /admin/clients/:cid/notes — lista notas internas ────────
router.get('/clients/:cid/notes', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { rows } = await pool.query(
    `SELECT n.id, n.body, n.created_at,
            n.author_user_id, u.full_name AS author_name, u.email AS author_email
     FROM company_admin_notes n
     LEFT JOIN users u ON u.id = n.author_user_id
     WHERE n.company_id = $1
     ORDER BY n.created_at DESC
     LIMIT 200`,
    [cid]
  );
  res.json({ notes: rows });
}));

// ── POST /admin/clients/:cid/notes — cria nota (body: { body }) ──
router.post('/clients/:cid/notes', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { body } = req.body || {};
  if (!body || typeof body !== 'string' || !body.trim()) {
    throw new AppError('body e obrigatorio', 400);
  }
  // Sanity: empresa existe?
  const { rows: exists } = await pool.query('SELECT id FROM companies WHERE id = $1', [cid]);
  if (!exists.length) throw new AppError('Empresa nao encontrada', 404);

  const { rows } = await pool.query(
    `INSERT INTO company_admin_notes (company_id, author_user_id, body)
     VALUES ($1, $2, $3)
     RETURNING id, body, created_at, author_user_id`,
    [cid, req.user.id, body.trim()]
  );

  // Hidrata com nome/email do autor pra a UI exibir direto sem segunda chamada
  const { rows: authorRows } = await pool.query(
    'SELECT full_name, email FROM users WHERE id = $1',
    [req.user.id]
  );
  res.status(201).json({
    note: {
      ...rows[0],
      author_name: authorRows[0]?.full_name || null,
      author_email: authorRows[0]?.email || null,
    },
  });
}));

// ── PATCH /admin/clients/:cid/extend-trial — estende trial ──────
// Body: { days: number, reason?: string }
// Se trial_ends_at no futuro → soma N dias. Se vencido/null → conta de hoje.
router.patch('/clients/:cid/extend-trial', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { days, reason } = req.body || {};
  const n = parseInt(days, 10);
  if (!isFinite(n) || n <= 0 || n > 365) {
    throw new AppError('days deve ser inteiro entre 1 e 365', 400);
  }

  // 13/10/2026: a regra mora em services/trialExtension.js (a Aurinha de
  // plantão usa a mesma). Vencido/sem data conta de hoje; ativo soma ao fim.
  // Ela também marca trial_mode = 'fixo' (marcarTrialFixo): a data dada aqui
  // vale como está — a primeira venda não a encurta.
  const ext = await estenderTrial({ companyId: cid, days: n });
  if (!ext) throw new AppError('Empresa nao encontrada', 404);
  const previousEnds = ext.previousEnds;
  const newEnds = ext.newEnds;

  // Audit log — staff_user_id + payload before/after + reason livre
  await pool.query(
    `INSERT INTO admin_audit_log (staff_user_id, company_id, action, payload, reason)
     VALUES ($1, $2, 'extend_trial', $3, $4)`,
    [
      req.user.id,
      cid,
      JSON.stringify({
        days_added: n,
        previous_trial_ends_at: previousEnds ? previousEnds.toISOString() : null,
        new_trial_ends_at: newEnds.toISOString(),
        billing_status: ext.billingStatus,
      }),
      reason && typeof reason === 'string' ? reason.trim() : null,
    ]
  );

  res.json({
    trial_ends_at: newEnds.toISOString(),
    previous_trial_ends_at: previousEnds ? previousEnds.toISOString() : null,
    days_added: n,
    trial_mode: 'fixo',
  });
}));

// ── PATCH /admin/clients/:cid/extra-seats ─────────────────────
// 12/05/2026: define count absoluto de seats extras pagos pelo cliente
// (R$19/seat acima do plano). Body: { count: int >= 0, reason?: string }.
// Atualiza companies.extra_seats_granted + audit log.
//
// 12/05/2026 (noite): usa setExtraSeatsForCompany do helper extraSeats
// que captura 42703 e devolve erro 503 com mensagem clara em vez de
// 500 generico. Garante que Gestao Aura mostra "rode a migration"
// em vez de simplesmente falhar mudo.
//
// 15/06/2026: apos mudar o count, sincroniza o valor da assinatura no
// Asaas (plano + 19xseats) via syncSubscriptionSeatValue — assim o
// acesso extra passa a ser cobrado automaticamente no cartao. Best-effort:
// o resultado vai em billing_sync no response e no audit; nunca derruba o PATCH.
//
// 11/07/2026: quando o count NAO muda o handler continua fazendo no-op (nao
// suja o audit). Pra re-disparar o sync sem mexer no count, use
// POST /admin/clients/:cid/resync-subscription (abaixo).
router.patch('/clients/:cid/extra-seats', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { count, reason } = req.body || {};
  const n = parseInt(count, 10);
  if (!isFinite(n) || n < 0 || n > 100) {
    throw new AppError('count deve ser inteiro entre 0 e 100', 400);
  }

  // Confirma empresa existe + pega plano/ciclo/assinatura pra audit + sync
  const { rows: comp } = await pool.query(
    'SELECT plan, billing_cycle, billing_status, asaas_subscription_id FROM companies WHERE id = $1',
    [cid]
  );
  if (!comp.length) throw new AppError('Empresa nao encontrada', 404);

  let result;
  try {
    result = await setExtraSeatsForCompany(cid, n);
  } catch (err) {
    if (err.code === 'MIGRATION_PENDING') {
      throw new AppError(err.message, 503);
    }
    throw err;
  }

  // No-op se nao mudou — economia + nao polui audit
  if (result.previous === n) {
    return res.json({
      extra_seats_granted: n,
      previous_extra_seats_granted: result.previous,
      changed: false,
    });
  }

  // 15/06/2026: sincroniza a assinatura recorrente no Asaas com o novo count.
  // Best-effort — nunca lanca (syncSubscriptionSeatValue ja e blindado).
  const billingSync = await syncSubscriptionSeatValue({
    id: cid,
    plan: comp[0].plan,
    billing_cycle: comp[0].billing_cycle,
    billing_status: comp[0].billing_status,
    asaas_subscription_id: comp[0].asaas_subscription_id,
    extra_seats_granted: n,
  });

  // Audit log generico action=set_extra_seats. Payload preserva before/after
  // e o delta facilita queries do tipo "quantos seats foram concedidos esse mes".
  await pool.query(
    `INSERT INTO admin_audit_log (staff_user_id, company_id, action, payload, reason)
     VALUES ($1, $2, 'set_extra_seats', $3, $4)`,
    [
      req.user.id,
      cid,
      JSON.stringify({
        previous_count: result.previous,
        new_count: n,
        delta: n - result.previous,
        plan: comp[0].plan,
        billing_sync: billingSync,
      }),
      reason && typeof reason === 'string' ? reason.trim() : null,
    ]
  );

  res.json({
    extra_seats_granted: n,
    previous_extra_seats_granted: result.previous,
    changed: true,
    billing_sync: billingSync,
  });
}));

// ── POST /admin/clients/:cid/resync-subscription ───────────────
// 11/07/2026: re-dispara a sincronizacao do valor da assinatura no Asaas
// (plano + 19xseats) a partir do estado ATUAL da empresa, sem alterar
// extra_seats_granted. Body: { reason?: string }.
//
// Por que existe: o sync so rodava dentro do PATCH /extra-seats, que faz
// no-op quando o count nao muda. Se o sync falhou por motivo transitorio —
// empresa estava 'cancelled' (guard do seatSubscription), Asaas fora do ar,
// assinatura recem-criada — a unica saida era salvar 0 e depois 1 de novo.
// Isso ainda dispara um PUT intermediario no Asaas REMOVENDO o seat da
// assinatura, o que e perigoso se a segunda chamada falhar no meio.
//
// Idempotente: se o valor no Asaas ja bate, syncSubscriptionSeatValue
// retorna skipped='value_unchanged' e nao faz PUT nenhum.
router.post('/clients/:cid/resync-subscription', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { reason } = req.body || {};

  const { rows: comp } = await pool.query(
    'SELECT id, plan, billing_cycle, billing_status, asaas_subscription_id FROM companies WHERE id = $1',
    [cid]
  );
  if (!comp.length) throw new AppError('Empresa nao encontrada', 404);

  // Defensivo pre-migration 110 (mesmo padrao do /clients-360): sem a coluna,
  // o mapa volta vazio → seats = 0 → sync cobra so o plano.
  const seatsMap = await getExtraSeatsMap([cid]);
  const seats = seatsMap.get(cid) || 0;

  const billingSync = await syncSubscriptionSeatValue({
    id: cid,
    plan: comp[0].plan,
    billing_cycle: comp[0].billing_cycle,
    billing_status: comp[0].billing_status,
    asaas_subscription_id: comp[0].asaas_subscription_id,
    extra_seats_granted: seats,
  });

  await pool.query(
    `INSERT INTO admin_audit_log (staff_user_id, company_id, action, payload, reason)
     VALUES ($1, $2, 'resync_subscription', $3, $4)`,
    [
      req.user.id,
      cid,
      JSON.stringify({
        plan: comp[0].plan,
        billing_cycle: comp[0].billing_cycle,
        billing_status: comp[0].billing_status,
        extra_seats_granted: seats,
        billing_sync: billingSync,
      }),
      reason && typeof reason === 'string' ? reason.trim() : null,
    ]
  );

  res.json({
    extra_seats_granted: seats,
    billing_status: comp[0].billing_status,
    billing_sync: billingSync,
  });
}));

// ── POST /admin/clients/:cid/seat-pass ─────────────────────────
// 13/10/2026 (migration 374): concede assento de temporada (acesso extra com
// validade 01/11/2026–31/01/2027, expira sozinho). Body: { qty, reason? }.
//
// Empresa COM assinatura na Asaas: o assento e' cobrado como qualquer extra
// (plano + R$19 x extras via syncSubscriptionSeatValue), so enquanto valer.
// Empresa SEM assinatura (trial, cancelada, plano que o sync nao precifica):
// o passe e' concedido como CORTESIA — os assentos valem, nada e' cobrado.
// Se a empresa assinar durante a validade, o assento entra no valor da
// assinatura como qualquer outro extra (checkout le extra_seats_granted).
// Regra e SQL: services/seatPass.js; datas: services/temporada.js.
router.post('/clients/:cid/seat-pass', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  const { qty, reason } = req.body || {};
  const motivo = reason && typeof reason === 'string' ? reason.trim() : null;

  let out;
  try {
    out = await seatPass.contratar({ companyId: cid, qty, source: 'admin', userId: req.user.id, reason: motivo });
  } catch (err) {
    if (seatPass.enviarErro(res, err)) return;
    throw err;
  }

  try {
    await pool.query(
      `INSERT INTO admin_audit_log (staff_user_id, company_id, action, payload, reason)
       VALUES ($1, $2, 'grant_seat_pass', $3, $4)`,
      [req.user.id, cid, JSON.stringify({
        pass_id: out.passe.id, qty: out.passe.qty, cortesia: out.passe.cortesia,
        starts_at: out.passe.starts_at, ends_at: out.passe.ends_at,
      }), motivo]
    );
  } catch (err) {
    console.error('[admin] seat-pass: admin_audit_log falhou:', err.message);
  }

  res.status(201).json(out);
}));

// ── Valor customizado da assinatura (14/10/2026, migration 386) ──
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CUSTOM_VALUE_MAX_BRL = 100000;
const CUSTOM_NOTE_MAX = 1000;

// Aceita 211.2 | "211.20" | "211,20". Devolve numero com 2 casas ou NaN.
function parseCustomValue(raw) {
  if (typeof raw === 'number') return Math.round(raw * 100) / 100;
  if (typeof raw !== 'string') return NaN;
  const t = raw.trim().replace(/^R\$\s*/, '');
  const norm = /,/.test(t) ? t.replace(/\./g, '').replace(',', '.') : t;
  if (!/^\d+(\.\d{1,2})?$/.test(norm)) return NaN;
  return Math.round(Number(norm) * 100) / 100;
}

const CUSTOM_COLS = `custom_subscription_value, custom_subscription_plan, custom_subscription_cycle,
       custom_subscription_note, custom_subscription_set_at, custom_subscription_set_by`;

// Bloco devolvido a Gestao Aura (equipe: inclui a observacao). null = tabela.
function formatCustomSubscription(row, seats = 0) {
  const c = getCustomSubscription(row);
  if (!c) return null;
  const tableValue = PLANS[c.plan] && CYCLES.includes(c.cycle)
    ? getTotalValue(c.plan, c.cycle, 'PIX', seats)
    : null;
  return {
    value: c.value,
    plan: c.plan,
    cycle: c.cycle,
    note: c.note,
    set_at: row.custom_subscription_set_at || null,
    set_by: row.custom_subscription_set_by || null,
    table_value: tableValue,
  };
}

function migrationPendenteCustom(res) {
  return res.status(503).json({
    error: 'O valor combinado ainda nao esta disponivel (migration 386 pendente). Tente novamente em instantes.',
  });
}

// ── GET /admin/clients/:cid/custom-subscription ─────────────────
// Resposta: { custom_subscription: null | { value, plan, cycle, note, set_at,
//   set_by, set_by_name, table_value }, company: { plan, billing_cycle,
//   billing_status, extra_seats_granted, has_subscription }, min_value }
router.get('/clients/:cid/custom-subscription', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  if (!UUID_RE.test(cid)) throw new AppError('Empresa nao encontrada', 404);

  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT c.id, c.plan, c.billing_cycle, c.billing_status,
              (c.asaas_subscription_id IS NOT NULL) AS has_subscription,
              ${CUSTOM_COLS.replace(/custom_subscription_/g, 'c.custom_subscription_')},
              u.full_name AS set_by_name
         FROM companies c
         LEFT JOIN users u ON u.id = c.custom_subscription_set_by
        WHERE c.id = $1`,
      [cid]
    ));
  } catch (err) {
    if (err.code === '42703') return migrationPendenteCustom(res);
    throw err;
  }
  if (!rows.length) throw new AppError('Empresa nao encontrada', 404);
  const r = rows[0];

  const seatsMap = await getExtraSeatsMap([cid]);
  const seats = seatsMap.get(cid) || 0;
  const block = formatCustomSubscription(r, seats);
  if (block) block.set_by_name = r.set_by_name || null;

  res.json({
    custom_subscription: block,
    company: {
      plan: r.plan,
      billing_cycle: r.billing_cycle || 'monthly',
      billing_status: r.billing_status,
      extra_seats_granted: seats,
      has_subscription: !!r.has_subscription,
    },
    min_value: MIN_CHARGE_BRL,
  });
}));

// ── PUT /admin/clients/:cid/custom-subscription ─────────────────
// Body: { value, plan, cycle, note?, reason? }
//   value  valor MENSAL total (substitui plano + acessos extras)
//   plan   essencial | negocio | expansao
//   cycle  monthly | annual
// Vale no PROXIMO checkout da empresa (nao altera a assinatura ja criada) e
// protege o valor contra o reajuste automatico de acessos extras.
router.put('/clients/:cid/custom-subscription', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  if (!UUID_RE.test(cid)) throw new AppError('Empresa nao encontrada', 404);
  const { value, plan, cycle, note, reason } = req.body || {};

  const v = parseCustomValue(value);
  if (!Number.isFinite(v) || v <= 0) {
    throw new AppError('value deve ser um valor em reais maior que zero', 400);
  }
  if (v < MIN_CHARGE_BRL) {
    throw new AppError('value abaixo do minimo de R$ ' + MIN_CHARGE_BRL + ' aceito pelo provedor', 400);
  }
  if (v > CUSTOM_VALUE_MAX_BRL) {
    throw new AppError('value acima do limite de R$ ' + CUSTOM_VALUE_MAX_BRL, 400);
  }
  if (typeof plan !== 'string' || !PLANS[plan]) {
    throw new AppError('plan invalido. Opcoes: ' + Object.keys(PLANS).join(', '), 400);
  }
  if (typeof cycle !== 'string' || !CYCLES.includes(cycle)) {
    throw new AppError('cycle invalido. Opcoes: ' + CYCLES.join(', '), 400);
  }
  if (note !== undefined && note !== null && typeof note !== 'string') {
    throw new AppError('note deve ser texto', 400);
  }
  const nota = typeof note === 'string' && note.trim() ? note.trim() : null;
  if (nota && nota.length > CUSTOM_NOTE_MAX) {
    throw new AppError('note deve ter no maximo ' + CUSTOM_NOTE_MAX + ' caracteres', 400);
  }
  const motivo = reason && typeof reason === 'string' ? reason.trim() : null;

  const client = await pool.connect();
  let antes;
  let depois;
  try {
    await client.query('BEGIN');
    let cur;
    try {
      cur = await client.query(
        `SELECT id, plan, billing_cycle, billing_status, ${CUSTOM_COLS}
           FROM companies WHERE id = $1 FOR UPDATE`,
        [cid]
      );
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '42703') return migrationPendenteCustom(res);
      throw err;
    }
    if (!cur.rows.length) {
      await client.query('ROLLBACK');
      throw new AppError('Empresa nao encontrada', 404);
    }
    antes = formatCustomSubscription(cur.rows[0]);

    const upd = await client.query(
      `UPDATE companies
          SET custom_subscription_value = $2, custom_subscription_plan = $3,
              custom_subscription_cycle = $4, custom_subscription_note = $5,
              custom_subscription_set_at = NOW(), custom_subscription_set_by = $6,
              updated_at = NOW()
        WHERE id = $1
        RETURNING ${CUSTOM_COLS}`,
      [cid, v, plan, cycle, nota, req.user.id]
    );
    depois = formatCustomSubscription(upd.rows[0]);

    await client.query(
      `INSERT INTO admin_audit_log (staff_user_id, company_id, action, payload, reason)
       VALUES ($1, $2, 'set_custom_subscription', $3, $4)`,
      [
        req.user.id,
        cid,
        JSON.stringify({
          before: antes,
          after: depois,
          company_plan: cur.rows[0].plan,
          company_billing_cycle: cur.rows[0].billing_cycle,
        }),
        motivo,
      ]
    );
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ja encerrada */ }
    throw err;
  } finally {
    client.release();
  }

  res.json({
    custom_subscription: depois,
    previous: antes,
    applies: 'next_checkout',
  });
}));

// ── DELETE /admin/clients/:cid/custom-subscription ──────────────
// Remove o valor combinado: o checkout volta a cobrar a tabela. Body opcional:
// { reason }. Idempotente: sem valor combinado, devolve changed:false.
router.delete('/clients/:cid/custom-subscription', ...adminOnly, asyncHandler(async (req, res) => {
  const { cid } = req.params;
  if (!UUID_RE.test(cid)) throw new AppError('Empresa nao encontrada', 404);
  const rawReason = (req.body && req.body.reason) || req.query.reason;
  const motivo = rawReason && typeof rawReason === 'string' ? rawReason.trim() : null;

  const client = await pool.connect();
  let antes;
  try {
    await client.query('BEGIN');
    let cur;
    try {
      cur = await client.query(
        `SELECT id, plan, billing_cycle, ${CUSTOM_COLS} FROM companies WHERE id = $1 FOR UPDATE`,
        [cid]
      );
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '42703') return migrationPendenteCustom(res);
      throw err;
    }
    if (!cur.rows.length) {
      await client.query('ROLLBACK');
      throw new AppError('Empresa nao encontrada', 404);
    }
    antes = formatCustomSubscription(cur.rows[0]);
    if (!antes) {
      await client.query('ROLLBACK');
      return res.json({ custom_subscription: null, previous: null, changed: false });
    }

    await client.query(
      `UPDATE companies
          SET custom_subscription_value = NULL, custom_subscription_plan = NULL,
              custom_subscription_cycle = NULL, custom_subscription_note = NULL,
              custom_subscription_set_at = NULL, custom_subscription_set_by = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [cid]
    );
    await client.query(
      `INSERT INTO admin_audit_log (staff_user_id, company_id, action, payload, reason)
       VALUES ($1, $2, 'clear_custom_subscription', $3, $4)`,
      [req.user.id, cid, JSON.stringify({ before: antes, after: null }), motivo]
    );
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ja encerrada */ }
    throw err;
  } finally {
    client.release();
  }

  res.json({ custom_subscription: null, previous: antes, changed: true });
}));

// ── GET /admin/audit-log — lista acoes administrativas ──────────
// Query: ?company_id=&action=&limit=
router.get('/audit-log', ...adminOnly, asyncHandler(async (req, res) => {
  const { company_id, action, limit } = req.query;
  const lim = Math.min(parseInt(limit, 10) || 50, 200);
  const conds = [];
  const params = [];
  if (company_id) { params.push(company_id); conds.push(`a.company_id = $${params.length}`); }
  if (action)     { params.push(action);     conds.push(`a.action = $${params.length}`); }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  params.push(lim);
  const { rows } = await pool.query(
    `SELECT a.id, a.action, a.payload, a.reason, a.created_at,
            a.company_id, a.staff_user_id,
            u.full_name AS staff_name, u.email AS staff_email,
            c.trade_name AS company_trade_name, c.legal_name AS company_legal_name
     FROM admin_audit_log a
     LEFT JOIN users u ON u.id = a.staff_user_id
     LEFT JOIN companies c ON c.id = a.company_id
     ${where}
     ORDER BY a.created_at DESC
     LIMIT $${params.length}`,
    params
  );
  res.json({ logs: rows });
}));

module.exports = router;
