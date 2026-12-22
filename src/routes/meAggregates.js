// ============================================================
// AURA. — Multi-CNPJ Sessao 2: endpoints /me/* consolidados
//
// Estes endpoints agregam dados de TODAS as empresas do user.
// Sao chamados pelo frontend quando consolidatedView=true (modo
// "Todas as empresas" no switcher).
//
// Onda 2.1: /me/dashboard — KPIs somados + breakdown.
// Onda 2.2: /me/transactions — listagem + drill-down via ?company_id=.
// Onda 2.3: /me/customers — lista UNICA owner-scoped.
// 29/08/2026: /me/customers aceita ?sort=recent (mesmo contrato do
//   per-company /companies/:id/customers) e expoe last_purchase_at.
// Onda 2.4: /me/sales — listagem agregada com stats e breakdown.
// Onda 2.6 (atual): /me/sales/analytics — analytics agregadas
//   (summary/series/top_products/top_employees/by_payment) com
//   breakdown opcional por empresa. Reabilita SalesAnalyticsCard
//   no Painel em modo consolidated.
//
// Convencoes:
// - Todas as queries filtram por `company_id = ANY($1)` onde $1
//   e o array de empresas que o user tem acesso (permissive:
//   c.owner_id OR cm.user_id).
// - Timezone Brasil (America/Sao_Paulo).
// - Shape do response = mesma do endpoint per-company + campo
//   `breakdown` com array por empresa (pra UI mostrar split).
// - Mutations (POST/PATCH/DELETE) NAO existem em /me/* — usuario
//   precisa trocar pra empresa especifica antes de criar/editar.
//
// 09/05/2026 (fonte unica vendas): /sales/analytics agora deriva
//   total_revenue de SALES (mesma fonte do /dashboard salesToday).
//   Antes vinha de transactions confirmed, divergindo do KPI top do
//   Painel — Eryca Finesse viu 7651 vs 7247 na mesma tela.
//
// 11/05/2026 (fix trocas inflando salesToday/analytics):
//   - breakdownSalesRes em /me/dashboard agora exclui type='troca'.
//   - summaryRes, seriesRes, byPaymentRes em /me/sales/analytics
//     tambem excluem type='troca'.
//   Trocas tem total_amount = newValue (produto novo) e nao
//   netAmount real. Mesmo fix aplicado em /dashboard (dashboard.js)
//   e ja estava em /pdv/summary (PR #41 07/05).
//   top_products e top_employees mantidos sem filtro: itens reais
//   vendidos e seller real continuam contando.
//
// 29/08/2026 (numero da venda): /me/sales expoe sale_number (migration 310),
//   igual ao per-company /companies/:id/sales. Em modo consolidado o numero
//   e da EMPRESA da venda -- duas empresas podem ter uma venda #12 cada, e a
//   linha ja traz company_id/company_name pra desambiguar.
//
// 29/05/2026 (type na listagem): /me/sales expoe COALESCE(s.type,'sale')
//   AS type pra UI consolidada marcar "Troca" (igual ao per-company
//   /companies/:id/sales). A troca SEMPRE apareceu na listagem (sem
//   filtro de type); so faltava o campo no retorno. Agregados de receita
//   seguem excluindo troca (analytics/dashboard) — sem mudanca.
//
// 09/12/2026 (lucro por venda): /me/sales aceita ?lucro=1, ?itens=1 e
//   ?todas=1 com o mesmo contrato do per-company (routes/sales.js). Com
//   lucro=1 vem pode_ver_custo; se em QUALQUER loja da lista a pessoa nao e
//   dona/staff e podeVerCusto da false, a resposta inteira sai sem lucro.
//   Com permissao: sales[i].lucro, stats.lucro e breakdown[i].lucro.
//   Sem lucro=1, nada muda. Regras em services/lucroDasVendas.js.
// ============================================================
// 532: vale-presente vendido não é receita (utils/valePresenteTexto.js).
const { SEM_VALE, SEM_VALE_T } = require('../utils/valePresenteTexto');
const router = require('express').Router();
const { requireAuth, requirePlan } = require('../middleware/auth');
const db = require('../config/database');
const { resolvePeriod } = require('../services/salesAnalytics');
const { repartirPorForma } = require('../services/valePresente');
const { hasSaleNumberColumn, saleNumberSelect } = require('../utils/saleNumber');
const { hasSaleHiddenColumn, visibleInListCond } = require('../utils/saleHidden');
const attribution = require('../services/marketingAttribution');
const { addressFromRow, isMissingReferenceColumn } = require('../services/customerAddress');
// 23/11/2026 (p-204): rg/gender/occupation, documento mascarado e o aviso
// customer_fields -- mesmo contrato do per-company (customers.js).
const {
  isMissingOccupationColumn, mascararDocumento, customerFieldsAceitos, ocupacao,
} = require('../services/customerDadosCompletos');
const catSql = require('../utils/categoriaDoLancamento');
const { nomeDaLoja } = require('../utils/nomeDaLoja');
const { limiteDeClientesDaEmpresa } = require('../services/limiteDeClientes');
const lucroDasVendas = require('../services/lucroDasVendas');
const { podeVerCusto } = require('../middleware/estoqueSoConsulta');
const { podeVerPainel, podeVerAnalise, negarPainel } = require('../middleware/exigePainel');
const veiculos = require('../services/veiculos');

// 09/11/2026: address_reference e da migration 433. Sem ela, a lista
// consolidada segue sem o ponto de referencia (mesmo contrato do
// per-company, src/routes/customers.js).
let meReferenceColumnAvailable = null;

router.use(requireAuth);

function lerPermissoesDoMembro(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

// 09/12/2026 (lucro por venda): a pessoa ve custo em TODAS as lojas da
// lista? Staff (role admin) ve tudo. Uma consulta so: dono pela companies,
// o resto pela permissao do membro (mesma regra de
// middleware/estoqueSoConsulta.js e de relatorioProdutos.lojasDoConsolidado).
// Falha ao ler: nao ve (a lista segue sem lucro).
async function veCustoEmTodas(user, companyIds) {
  if (!user || !companyIds.length) return false;
  if (user.role === 'admin') return true;
  try {
    const { rows } = await db.query(
      `SELECT c.id, (c.owner_id = $2) AS is_owner, cm.role_label, cm.permissions
         FROM companies c
         LEFT JOIN company_members cm
           ON cm.company_id = c.id AND cm.user_id = $2
          AND cm.status = 'active' AND cm.is_active = true
        WHERE c.id = ANY($1::uuid[])`,
      [companyIds, user.id]
    );
    const porLoja = new Map(rows.map((r) => [String(r.id), r]));
    return companyIds.every((id) => {
      const r = porLoja.get(String(id));
      if (!r) return false;
      if (r.is_owner === true) return true;
      return podeVerCusto({ isOwner: r.is_owner, roleLabel: r.role_label, permissions: lerPermissoesDoMembro(r.permissions) });
    });
  } catch (err) {
    console.error('[meAggregates] permissao de custo:', err.message);
    return false;
  }
}

// ──────────────────────────────────────────────────────────
// Helper: lista IDs e nomes das empresas que o user tem acesso
// (owner OU member ativo). Permissive query.
// ──────────────────────────────────────────────────────────
async function getUserCompanies(userId) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (c.id)
            c.id, c.legal_name, c.trade_name, c.is_primary, c.created_at,
            (c.owner_id = $1) AS is_company_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id
        AND cm.user_id = $1
        AND cm.status = 'active'
        AND cm.is_active = true
      WHERE (c.owner_id = $1 OR cm.user_id = $1)
        AND c.is_active = true
      ORDER BY c.id, c.is_primary DESC NULLS LAST, c.created_at ASC`,
    [userId]
  );
  rows.sort((a, b) => {
    if (a.is_primary && !b.is_primary) return -1;
    if (!a.is_primary && b.is_primary) return 1;
    return new Date(a.created_at) - new Date(b.created_at);
  });
  return rows;
}

function emptyDashboardResponse() {
  return {
    revenue: 0, salesCountMonth: 0, avgTicket: 0,
    salesToday: 0, salesCountToday: 0, revenueDelta: 0,
    cashInflow: 0, expenses: 0, net: 0,
    pendingIncome: 0, pendingExpenses: 0,
    expensesDelta: 0, netDelta: 0,
    newCustomers: 0,
    sparkRevenue: [0,0,0,0,0,0,0],
    sparkExpenses: [0,0,0,0,0,0,0],
    sparkNet: [0,0,0,0,0,0,0],
    recentSales: [],
    obligations: [],
    breakdown: [],
    company_count: 0,
  };
}

// ──────────────────────────────────────────────────────────
// GET /me/dashboard — Onda 2.1
// ──────────────────────────────────────────────────────────
router.get('/dashboard', async (req, res) => {
  try {
    const userId = req.user.id;
    const companies = await getUserCompanies(userId);

    if (companies.length === 0) {
      return res.json(emptyDashboardResponse());
    }

    // 22/12/2026: "Todas as empresas" soma todas as lojas, então basta uma
    // com o Painel desligado para esta pessoa (mesma interseção de
    // GET /auth/my-permissions).
    if (req.user.role !== 'admin' && !companies.every(podeVerPainel)) {
      return negarPainel(res);
    }

    const companyIds = companies.map(c => c.id);
    const companyNameById = new Map(
      companies.map(c => [c.id, nomeDaLoja(c, 'Empresa')])
    );

    const [
      breakdownTxRes,
      prevTxRes,
      sparkRes,
      recentRes,
      obligationsRes,
      customersRes,
      breakdownSalesRes,
    ] = await Promise.all([
      db.query(
        `SELECT company_id,
                COALESCE(SUM(CASE WHEN type='income' AND ${SEM_VALE}  AND status='confirmed' THEN amount ELSE 0 END), 0) AS cash_inflow,
                COALESCE(SUM(CASE WHEN type='expense' AND status='confirmed' THEN amount ELSE 0 END), 0) AS cash_expenses,
                COALESCE(SUM(CASE WHEN type='income'  AND status='pending'   THEN amount ELSE 0 END), 0) AS pending_income,
                COALESCE(SUM(CASE WHEN type='expense' AND status='pending'   THEN amount ELSE 0 END), 0) AS pending_expenses
           FROM transactions
          WHERE company_id = ANY($1)
            AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) >= date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo'))::date
            AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) <  (date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo')) + INTERVAL '1 month')::date
          GROUP BY company_id`,
        [companyIds]
      ),

      db.query(
        `SELECT COALESCE(SUM(amount), 0) AS prev_income
           FROM transactions
          WHERE company_id = ANY($1)
            AND type = 'income' AND ${SEM_VALE} AND status = 'confirmed'
            AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) >= (date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo')) - INTERVAL '1 month')::date
            AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) <  date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo'))::date`,
        [companyIds]
      ),

      db.query(
        `SELECT d.day::date AS date,
                COALESCE(SUM(CASE WHEN t.type='income' AND ${SEM_VALE_T}  AND t.status='confirmed' THEN t.amount ELSE 0 END), 0) AS revenue,
                COALESCE(SUM(CASE WHEN t.type='expense' AND t.status='confirmed' THEN t.amount ELSE 0 END), 0) AS expenses
           FROM generate_series(
             (NOW() AT TIME ZONE 'America/Sao_Paulo')::date - INTERVAL '6 days',
             (NOW() AT TIME ZONE 'America/Sao_Paulo')::date,
             '1 day'
           ) AS d(day)
           LEFT JOIN transactions t
             ON t.company_id = ANY($1)
            AND t.status = 'confirmed'
            AND COALESCE(t.due_date, (t.created_at AT TIME ZONE 'America/Sao_Paulo')::date) = d.day::date
          GROUP BY d.day
          ORDER BY d.day ASC`,
        [companyIds]
      ),

      db.query(
        `SELECT t.id, t.description, t.amount, t.type, t.created_at, t.company_id
           FROM transactions t
          WHERE t.company_id = ANY($1)
            AND t.type = 'income' AND ${SEM_VALE_T} AND t.status = 'confirmed'
          ORDER BY t.created_at DESC LIMIT 5`,
        [companyIds]
      ),

      db.query(
        `SELECT id, name, due_date, estimated_amount, status, category, company_id
           FROM fiscal_obligations
          WHERE company_id = ANY($1)
            AND due_date >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date
            AND due_date <= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + INTERVAL '30 days'
          ORDER BY due_date ASC LIMIT 5`,
        [companyIds]
      ).catch(() => ({ rows: [] })),

      db.query(
        `SELECT COUNT(*)::int AS cnt FROM customers
          WHERE company_id = ANY($1)
            AND (created_at AT TIME ZONE 'America/Sao_Paulo') >= date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo'))`,
        [companyIds]
      ).catch(() => ({ rows: [{ cnt: 0 }] })),

      // 11/05/2026: exclui type='troca' (mesmo fix do dashboard.js per-company).
      // Trocas tem total_amount = newValue inflando salesToday consolidado.
      db.query(
        `SELECT company_id,
                COUNT(*)::int AS month_count,
                COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date)::int AS today_count,
                COALESCE(SUM(CASE WHEN (created_at AT TIME ZONE 'America/Sao_Paulo')::date = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date THEN total_amount ELSE 0 END), 0) AS today_total
           FROM sales
          WHERE company_id = ANY($1)
            AND COALESCE(status, 'completed') != 'cancelled'
            AND COALESCE(type, 'sale') = 'sale'
            AND (created_at AT TIME ZONE 'America/Sao_Paulo') >= date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo'))
            AND (created_at AT TIME ZONE 'America/Sao_Paulo') <  date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo')) + INTERVAL '1 month'
          GROUP BY company_id`,
        [companyIds]
      ).catch(() => ({ rows: [] })),
    ]);

    let cashInflow = 0, expenses = 0, pendingIncome = 0, pendingExpenses = 0;
    const txMap = new Map(breakdownTxRes.rows.map(r => [r.company_id, r]));
    const salesMap = new Map(breakdownSalesRes.rows.map(r => [r.company_id, r]));

    let salesCountMonth = 0;
    let salesToday = 0;
    let salesCountToday = 0;

    const breakdown = companies.map(c => {
      const tx = txMap.get(c.id) || {};
      const sl = salesMap.get(c.id) || {};
      const inflow = parseFloat(tx.cash_inflow) || 0;
      const exp = parseFloat(tx.cash_expenses) || 0;
      const pi = parseFloat(tx.pending_income) || 0;
      const pe = parseFloat(tx.pending_expenses) || 0;
      const sCountMonth = parseInt(sl.month_count) || 0;
      const sCountToday = parseInt(sl.today_count) || 0;
      const sToday = parseFloat(sl.today_total) || 0;

      cashInflow += inflow;
      expenses += exp;
      pendingIncome += pi;
      pendingExpenses += pe;
      salesCountMonth += sCountMonth;
      salesToday += sToday;
      salesCountToday += sCountToday;

      return {
        company_id: c.id,
        company_name: nomeDaLoja(c, 'Empresa'),
        is_primary: c.is_primary,
        revenue: inflow,
        expenses: exp,
        net: inflow - exp,
        pending_income: pi,
        pending_expenses: pe,
        sales_count_month: sCountMonth,
        sales_today: sToday,
      };
    });

    const revenue = cashInflow;
    const net = cashInflow - expenses;

    const prevIncome = parseFloat(prevTxRes.rows[0]?.prev_income) || 0;
    const revenueDelta = prevIncome > 0
      ? Math.round(((revenue - prevIncome) / prevIncome) * 100)
      : 0;

    const avgTicket = salesCountMonth > 0
      ? Math.round((revenue / salesCountMonth) * 100) / 100
      : 0;

    const newCustomers = parseInt(customersRes.rows[0]?.cnt) || 0;

    const sparkline = sparkRes.rows.map(r => ({
      date: r.date,
      revenue: parseFloat(r.revenue) || 0,
      expenses: parseFloat(r.expenses) || 0,
      net: (parseFloat(r.revenue) || 0) - (parseFloat(r.expenses) || 0),
    }));

    res.json({
      revenue,
      salesCountMonth,
      avgTicket,
      salesToday,
      salesCountToday,
      revenueDelta,

      cashInflow,
      expenses,
      net,
      pendingIncome,
      pendingExpenses,
      expensesDelta: 0,
      netDelta: 0,

      newCustomers,
      sparkRevenue: sparkline.map(s => s.revenue),
      sparkExpenses: sparkline.map(s => s.expenses),
      sparkNet: sparkline.map(s => s.net),
      recentSales: recentRes.rows.map(r => ({
        id: r.id,
        customer: r.description || 'Venda',
        amount: parseFloat(r.amount) || 0,
        time: r.created_at
          ? new Date(r.created_at).toLocaleTimeString('pt-BR', {
              hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo'
            })
          : '--:--',
        method: 'Pix',
        company_id: r.company_id,
        company_name: companyNameById.get(r.company_id) || 'Empresa',
      })),
      obligations: obligationsRes.rows.map(r => ({
        id: r.id,
        name: r.name,
        due: r.due_date ? new Date(r.due_date).toLocaleDateString('pt-BR') : '',
        amount: r.estimated_amount ? parseFloat(r.estimated_amount) : null,
        status: r.status || 'pending',
        category: r.category || 'aura_resolve',
        company_id: r.company_id,
        company_name: companyNameById.get(r.company_id) || 'Empresa',
      })),

      breakdown,
      company_count: companies.length,
    });
  } catch (err) {
    console.error('[meAggregates] /dashboard error:', err.message, err.stack);
    res.status(500).json({ error: 'Erro ao carregar painel consolidado' });
  }
});

// ──────────────────────────────────────────────────────────
// GET /me/transactions — Onda 2.2
// ──────────────────────────────────────────────────────────
router.get('/transactions', async (req, res) => {
  try {
    const userId = req.user.id;
    const companies = await getUserCompanies(userId);

    if (companies.length === 0) {
      return res.json({
        transactions: [], total: 0,
        limit: parseInt(req.query.limit) || 200,
        offset: parseInt(req.query.offset) || 0,
        summary: { income: 0, expenses: 0, pending_income: 0, pending_expenses: 0 },
        breakdown: [],
        company_count: 0,
        filtered_company_id: null,
      });
    }

    let companyIds = companies.map(c => c.id);
    const filterCompanyId = req.query.company_id || null;

    if (filterCompanyId) {
      if (!companyIds.includes(filterCompanyId)) {
        return res.status(403).json({ error: 'Sem acesso a essa empresa' });
      }
      companyIds = [filterCompanyId];
    }

    const limit = Math.min(parseInt(req.query.limit) || 200, 10000);
    const offset = parseInt(req.query.offset) || 0;
    const type = req.query.type;
    const status = req.query.status;
    const start = req.query.start;
    const end = req.query.end;
    const q = req.query.q;

    const params = [companyIds];
    let where = 'WHERE company_id = ANY($1)';

    if (type === 'income' || type === 'expense') {
      params.push(type);
      where += ' AND type = $' + params.length;
    }
    if (status === 'confirmed' || status === 'pending') {
      params.push(status);
      where += ' AND status = $' + params.length;
    }
    if (start) {
      params.push(start);
      where += ` AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) >= $${params.length}`;
    }
    if (end) {
      params.push(end);
      where += ` AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) <= $${params.length}`;
    }
    if (q && String(q).trim()) {
      params.push('%' + String(q).trim() + '%');
      where += ' AND description ILIKE $' + params.length;
    }

    const countQ = await db.query(
      'SELECT COUNT(*) AS total FROM transactions ' + where,
      params
    );

    const dataParams = params.concat([limit, offset]);
    // 09/11/2026 (migration 434): subcategoria e nome atual da categoria-mae,
    // para o consolidado somar por nome (decisao 1 do Caio). Sem a 434, o SQL
    // de antes (utils/categoriaDoLancamento guarda o estado).
    const selectMeTransactions = (comCategorias) =>
      `SELECT id, type, amount, description, category, status, notes,
              due_date, paid_at, created_at,
              recurrence_type, recurrence_group_id, recurrence_index,
              payment_method, employee_id, employee_name,
              idempotency_key, company_id${comCategorias ? catSql.colunasDaLista('transactions') : ''}
         FROM transactions ${where}
        ORDER BY COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) DESC,
                 created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    let dataQ = null;
    if (catSql.usarCategorias()) {
      try { dataQ = await db.query(selectMeTransactions(true), dataParams); }
      catch (e) { if (!catSql.faltaSchema(e)) throw e; catSql.marcarIndisponivel(); }
    }
    if (!dataQ) dataQ = await db.query(selectMeTransactions(false), dataParams);

    const sumParams = [companyIds];
    let sumWhere = 'WHERE company_id = ANY($1)';
    if (type === 'income' || type === 'expense') {
      sumParams.push(type);
      sumWhere += ' AND type = $' + sumParams.length;
    }
    if (status === 'confirmed' || status === 'pending') {
      sumParams.push(status);
      sumWhere += ' AND status = $' + sumParams.length;
    }
    if (start) {
      sumParams.push(start);
      sumWhere += ` AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) >= $${sumParams.length}`;
    }
    if (end) {
      sumParams.push(end);
      sumWhere += ` AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) <= $${sumParams.length}`;
    }
    if (!start && !end) {
      sumWhere += ` AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) >= date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo'))::date`;
      sumWhere += ` AND COALESCE(due_date, (created_at AT TIME ZONE 'America/Sao_Paulo')::date) <  (date_trunc('month', (NOW() AT TIME ZONE 'America/Sao_Paulo')) + INTERVAL '1 month')::date`;
    }

    const sumTotalQ = await db.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE type='income' AND ${SEM_VALE}  AND status='confirmed'), 0) AS income,
         COALESCE(SUM(amount) FILTER (WHERE type='expense' AND status='confirmed'), 0) AS expenses,
         COALESCE(SUM(amount) FILTER (WHERE type='income'  AND status='pending'),   0) AS pending_income,
         COALESCE(SUM(amount) FILTER (WHERE type='expense' AND status='pending'),   0) AS pending_expenses
         FROM transactions ${sumWhere}`,
      sumParams
    );

    const sumByCompanyQ = await db.query(
      `SELECT company_id,
              COALESCE(SUM(amount) FILTER (WHERE type='income' AND ${SEM_VALE}  AND status='confirmed'), 0) AS income,
              COALESCE(SUM(amount) FILTER (WHERE type='expense' AND status='confirmed'), 0) AS expenses,
              COALESCE(SUM(amount) FILTER (WHERE type='income'  AND status='pending'),   0) AS pending_income,
              COALESCE(SUM(amount) FILTER (WHERE type='expense' AND status='pending'),   0) AS pending_expenses
         FROM transactions ${sumWhere}
        GROUP BY company_id`,
      sumParams
    );

    const companyMap = new Map(companies.map(c => [c.id, c]));
    const sumMap = new Map(sumByCompanyQ.rows.map(r => [r.company_id, r]));

    const transactions = dataQ.rows.map(r => {
      const c = companyMap.get(r.company_id);
      return {
        id: r.id,
        type: r.type,
        amount: parseFloat(r.amount) || 0,
        desc: r.description || '',
        description: r.description || '',
        category: r.category || 'Outros',
        category_id: r.category_id || null,
        subcategory: r.subcategory || null,
        category_name: r.category_name || null,
        status: r.status || 'confirmed',
        notes: r.notes || '',
        date: r.due_date
          ? new Date(r.due_date + 'T12:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
          : (r.created_at
              ? new Date(r.created_at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' })
              : '--/--'),
        due_date: r.due_date,
        paid_at: r.paid_at,
        created_at: r.created_at,
        recurrence_type: r.recurrence_type,
        recurrence_group_id: r.recurrence_group_id,
        recurrence_index: r.recurrence_index,
        payment_method: r.payment_method,
        employee_id: r.employee_id,
        employee_name: r.employee_name,
        idempotency_key: r.idempotency_key,
        source: r.idempotency_key && /^pdv-(sale|vale)-/i.test(r.idempotency_key) ? 'pdv' : 'manual',
        company_id: r.company_id,
        company_name: c ? nomeDaLoja(c, 'Empresa') : 'Empresa',
      };
    });

    const breakdownCompanies = filterCompanyId
      ? companies.filter(c => c.id === filterCompanyId)
      : companies;

    const breakdown = breakdownCompanies.map(c => {
      const s = sumMap.get(c.id) || {};
      const income = parseFloat(s.income) || 0;
      const expenses = parseFloat(s.expenses) || 0;
      return {
        company_id: c.id,
        company_name: nomeDaLoja(c, 'Empresa'),
        is_primary: c.is_primary,
        income,
        expenses,
        net: income - expenses,
        pending_income: parseFloat(s.pending_income) || 0,
        pending_expenses: parseFloat(s.pending_expenses) || 0,
      };
    });

    res.json({
      transactions,
      total: parseInt(countQ.rows[0]?.total) || 0,
      limit,
      offset,
      summary: {
        income: parseFloat(sumTotalQ.rows[0]?.income) || 0,
        expenses: parseFloat(sumTotalQ.rows[0]?.expenses) || 0,
        pending_income: parseFloat(sumTotalQ.rows[0]?.pending_income) || 0,
        pending_expenses: parseFloat(sumTotalQ.rows[0]?.pending_expenses) || 0,
      },
      breakdown,
      company_count: companies.length,
      filtered_company_id: filterCompanyId,
    });
  } catch (err) {
    console.error('[meAggregates] /transactions error:', err.message, err.stack);
    res.status(500).json({ error: 'Erro ao listar lancamentos consolidados' });
  }
});

// ──────────────────────────────────────────────────────────
// GET /me/veiculos — Mecanica fase 1 (migration 521)
// A lista da garagem sobre as lojas que o usuario acessa, com a loja do
// cadastro. Mesma linha do GET /companies/:id/veiculos: SEM RENAVAM e
// chassi (services/veiculos.COLUNAS_DA_LINHA). So leitura.
// ──────────────────────────────────────────────────────────
router.get('/veiculos', async (req, res) => {
  try {
    const companies = await getUserCompanies(req.user.id);
    if (!companies.length) return res.json({ veiculos: [], company_count: 0 });
    const nomes = new Map(companies.map((c) => [c.id, nomeDaLoja(c, 'Empresa')]));
    const lista = await veiculos.listar(db, {
      lojasSql: '(SELECT unnest($1::uuid[]))',
      lojasParams: [companies.map((c) => c.id)],
      q: req.query.q,
      customerId: req.query.customer_id,
      limit: req.query.limit,
      semVoltarMeses: req.query.sem_voltar_meses,
    });
    return res.json({
      veiculos: lista.map((v) => ({ ...v, loja: nomes.get(v.company_id) || null })),
      company_count: companies.length,
    });
  } catch (err) {
    if (err instanceof veiculos.ErroVeiculo) return res.status(err.status).json(err.body);
    // So o codigo: a mensagem do banco pode trazer a placa.
    console.error('[meAggregates] /veiculos erro:', (err && err.code) || 'sem_codigo');
    if (err && err.code === '42P01') return res.json({ veiculos: [], company_count: 0 });
    return res.status(500).json({ error: veiculos.MSG.ERRO_LEITURA, code: 'VEICULO_ERRO' });
  }
});

// ──────────────────────────────────────────────────────────
// GET /me/customers — Onda 2.3
// ──────────────────────────────────────────────────────────
router.get('/customers', async (req, res) => {
  try {
    const userId = req.user.id;
    const companies = await getUserCompanies(userId);

    const planLimit = await limiteDeClientesDaEmpresa({
      plan: req.user?.plan, companyId: companies[0]?.id, companyIds: companies.map(c => c.id),
    });
    const limit = Math.min(parseInt(req.query.limit) || planLimit, planLimit);
    const offset = parseInt(req.query.offset) || 0;
    const search = req.query.search;

    if (companies.length === 0) {
      return res.json({
        customers: [], total: 0, limit, offset,
        plan_limit: planLimit, company_count: 0,
        customer_fields: customerFieldsAceitos(),
      });
    }

    const companyIds = companies.map(c => c.id);
    const companyNameById = new Map(
      companies.map(c => [c.id, nomeDaLoja(c, 'Empresa')])
    );

    let where = 'WHERE company_id = ANY($1)';
    const params = [companyIds];
    if (search) {
      where += ` AND (name ILIKE $${params.length + 1} OR email ILIKE $${params.length + 1} OR phone ILIKE $${params.length + 1})`;
      params.push(`%${search}%`);
    }

    // Mesmo contrato do per-company: default alfabetico, ?sort=recent
    // ordena por atendimento mais recente. Whitelist fechada (concatena
    // no SQL). Ordenar no banco, nao no app: o app so recebe uma pagina.
    const orderBy = String(req.query.sort || '').toLowerCase() === 'recent'
      ? 'ORDER BY last_purchase_at DESC NULLS LAST, name ASC'
      : 'ORDER BY name ASC';

    const countRes = await db.query(
      `SELECT COUNT(*) AS total FROM customers ${where}`,
      params
    );

    const selectMeCustomers = () => `SELECT id, name, cpf_cnpj, email, phone, birth_date, instagram_handle,
              total_purchases, total_spent, last_purchase_at, first_purchase_at,
              notes, is_active, created_at, company_id,
              zip_code, street, number, complement, neighborhood, city, state,
              ${meReferenceColumnAvailable !== false ? 'address_reference' : 'NULL::text AS address_reference'},
              rg, gender, ${ocupacao.get() !== false ? 'occupation' : 'NULL::text AS occupation'}
         FROM customers ${where}
        ${orderBy}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    // Sem a 433 (address_reference) ou a 463 (occupation), a coluna sai e a
    // lista segue.
    let dataRes;
    for (let tentativa = 0; tentativa < 3 && !dataRes; tentativa++) {
      try {
        dataRes = await db.query(selectMeCustomers(), [...params, limit, offset]);
        if (ocupacao.get() === null) ocupacao.set(true);
      } catch (e) {
        if (meReferenceColumnAvailable !== false && isMissingReferenceColumn(e)) {
          meReferenceColumnAvailable = false;
          continue;
        }
        if (ocupacao.get() !== false && isMissingOccupationColumn(e)) {
          ocupacao.set(false);
          continue;
        }
        throw e;
      }
    }
    if (!dataRes) dataRes = await db.query(selectMeCustomers(), [...params, limit, offset]);

    const customers = dataRes.rows.map(r => ({
      id: r.id, name: r.name || '', email: r.email || '', phone: r.phone || '',
      // 23/11/2026 (p-204): documento mascarado na lista; inteiro no
      // GET /companies/:id/customers/:cid.
      cpf_cnpj: mascararDocumento(r.cpf_cnpj),
      rg: r.rg ? mascararDocumento(r.rg) : null,
      gender: r.gender || null,
      occupation: r.occupation || null,
      docs_masked: true,
      birthday: r.birth_date ? new Date(r.birth_date).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) : '',
      birth_date: r.birth_date,
      instagram: r.instagram_handle || '',
      instagram_handle: r.instagram_handle || '',
      total_spent: parseFloat(r.total_spent) || 0,
      totalSpent: parseFloat(r.total_spent) || 0,
      visits: parseInt(r.total_purchases) || 0,
      visit_count: parseInt(r.total_purchases) || 0,
      last_purchase: r.last_purchase_at,
      last_purchase_at: r.last_purchase_at,
      first_visit: r.first_purchase_at,
      first_purchase_at: r.first_purchase_at,
      notes: r.notes || '',
      is_active: r.is_active !== false,
      rating: null,
      created_at: r.created_at,
      company_id: r.company_id,
      company_name: companyNameById.get(r.company_id) || 'Empresa',
      // 09/11/2026: endereco para entrega + has_address (selo do Caixa).
      ...addressFromRow(r),
    }));

    res.json({
      customers,
      total: parseInt(countRes.rows[0]?.total) || 0,
      limit, offset,
      plan_limit: planLimit,
      company_count: companies.length,
      customer_fields: customerFieldsAceitos(),
    });
  } catch (err) {
    console.error('[meAggregates] /customers error:', err.message, err.stack);
    res.status(500).json({ error: 'Erro ao listar clientes consolidados' });
  }
});

// ──────────────────────────────────────────────────────────
// GET /me/sales — Onda 2.4
// ──────────────────────────────────────────────────────────
router.get('/sales', async (req, res) => {
  try {
    const userId = req.user.id;
    const companies = await getUserCompanies(userId);

    // 09/12/2026: ?todas=1 (planilha) sobe o teto de 200 para 5000.
    const comLucro = lucroDasVendas.ligado(req.query.lucro);
    const teto = lucroDasVendas.ligado(req.query.todas) ? 5000 : 200;
    const limitNum = Math.min(parseInt(req.query.limit) || 50, teto);
    const offsetNum = parseInt(req.query.offset) || 0;

    if (companies.length === 0) {
      const vazio = {
        sales: [], total: 0, limit: limitNum, offset: offsetNum,
        stats: { total_sales: 0, active_sales: 0, cancelled_sales: 0, revenue: 0, avg_ticket: 0 },
        breakdown: [], company_count: 0, filtered_company_id: null,
      };
      if (comLucro) vazio.pode_ver_custo = false;
      return res.json(vazio);
    }

    let companyIds = companies.map(c => c.id);
    const filterCompanyId = req.query.company_id || null;

    if (filterCompanyId) {
      if (!companyIds.includes(filterCompanyId)) {
        return res.status(403).json({ error: 'Sem acesso a essa empresa' });
      }
      companyIds = [filterCompanyId];
    }

    const { date_from, date_to, status, seller_id, customer_id, q } = req.query;

    const conds = ['s.company_id = ANY($1)'];
    const vals = [companyIds];
    let i = 2;

    if (date_from) {
      conds.push(`s.created_at >= $${i++}::timestamptz`);
      vals.push(date_from);
    }
    if (date_to) {
      conds.push(`s.created_at <= $${i++}::timestamptz`);
      vals.push(date_to);
    }
    if (status === 'active') {
      conds.push("COALESCE(s.status, 'completed') != 'cancelled'");
    } else if (status === 'cancelled') {
      conds.push("s.status = 'cancelled'");
    }
    if (seller_id) {
      conds.push(`(s.seller_id = $${i} OR s.employee_id = $${i})`);
      vals.push(seller_id);
      i++;
    }
    if (customer_id) {
      conds.push(`s.customer_id = $${i++}`);
      vals.push(customer_id);
    }
    if (q && String(q).trim()) {
      conds.push(`(c.name ILIKE $${i} OR COALESCE(s.seller_name, e.name) ILIKE $${i})`);
      vals.push('%' + String(q).trim() + '%');
      i++;
    }

    const whereClause = conds.join(' AND ');
    // 10/11/2026 (migration 439): venda cancelada excluida da lista (hidden_at)
    // sai da LISTA e da contagem da paginacao. Stats e breakdown seguem com
    // whereClause puro: excluir da lista nao muda nenhum total.
    const [withSaleNumber, comOculta] = await Promise.all([
      hasSaleNumberColumn(db),
      hasSaleHiddenColumn(db),
    ]);
    const listWhere = whereClause + visibleInListCond(comOculta);

    const countRes = await db.query(
      `SELECT COUNT(*)::int AS total
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id
        WHERE ${listWhere}`,
      vals
    );
    const total = countRes.rows[0]?.total || 0;

    const listRes = await db.query(
      `SELECT s.id, ${saleNumberSelect(withSaleNumber)},
              s.total_amount, s.discount_amount, s.payment_method, s.status,
              COALESCE(s.type, 'sale') AS type,
              to_jsonb(s)->>'vale_presente_vendido' AS vale_presente_vendido,
              s.cancelled_at, s.created_at,
              s.customer_id, c.name AS customer_name,
              s.seller_id, COALESCE(s.seller_name, e.name) AS seller_name, s.employee_id,
              (SELECT COUNT(*)::int FROM sale_items WHERE sale_id = s.id) AS items_count,
              -- 28/08/2026: fallback pro 'A Receber' do crediario — venda 100%
              -- fiada nao tem 'pdv-sale-<id>'. Mesmo criterio de sales.js
              -- (range em vez de LIKE pra usar o indice de idempotency_key).
              COALESCE(
                (SELECT t.id FROM transactions t WHERE t.idempotency_key = 'pdv-sale-' || s.id AND t.company_id = s.company_id LIMIT 1),
                (SELECT t.id FROM transactions t
                  WHERE t.company_id = s.company_id
                    AND t.idempotency_key >= 'pdv-credit-receivable-' || s.id
                    AND t.idempotency_key <  'pdv-credit-receivable-' || s.id || 'z'
                  ORDER BY t.idempotency_key LIMIT 1)
              ) AS transaction_id,
              s.company_id
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id
        WHERE ${listWhere}
        ORDER BY s.created_at DESC
        LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`,
      [...vals, limitNum, offsetNum]
    );

    const statsRes = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE COALESCE(s.type, 'sale') <> 'vale_presente')::int AS total_sales,
         COUNT(*) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled' AND COALESCE(s.type, 'sale') <> 'vale_presente')::int AS active_sales,
         COUNT(*) FILTER (WHERE s.status = 'cancelled')::int AS cancelled_sales,
         COALESCE(SUM(s.total_amount) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled'), 0)::numeric AS revenue,
         COALESCE(AVG(s.total_amount) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled' AND COALESCE(s.type, 'sale') <> 'vale_presente'), 0)::numeric AS avg_ticket
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id
        WHERE ${whereClause}`,
      vals
    );
    const stats = statsRes.rows[0] || {};

    const breakdownRes = await db.query(
      `SELECT s.company_id,
              COUNT(*) FILTER (WHERE COALESCE(s.type, 'sale') <> 'vale_presente')::int AS total_sales,
              COUNT(*) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled' AND COALESCE(s.type, 'sale') <> 'vale_presente')::int AS active_sales,
              COUNT(*) FILTER (WHERE s.status = 'cancelled')::int AS cancelled_sales,
              COALESCE(SUM(s.total_amount) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled'), 0)::numeric AS revenue,
              COALESCE(AVG(s.total_amount) FILTER (WHERE COALESCE(s.status, 'completed') != 'cancelled' AND COALESCE(s.type, 'sale') <> 'vale_presente'), 0)::numeric AS avg_ticket
         FROM sales s
         LEFT JOIN customers c ON c.id = s.customer_id
         LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id
        WHERE ${whereClause}
        GROUP BY s.company_id`,
      vals
    );

    const companyMap = new Map(companies.map(c => [c.id, c]));
    const breakdownMap = new Map(breakdownRes.rows.map(r => [r.company_id, r]));

    const breakdownCompanies = filterCompanyId
      ? companies.filter(c => c.id === filterCompanyId)
      : companies;

    const breakdown = breakdownCompanies.map(c => {
      const b = breakdownMap.get(c.id) || {};
      return {
        company_id: c.id,
        company_name: nomeDaLoja(c, 'Empresa'),
        is_primary: c.is_primary,
        total_sales: parseInt(b.total_sales) || 0,
        active_sales: parseInt(b.active_sales) || 0,
        cancelled_sales: parseInt(b.cancelled_sales) || 0,
        revenue: parseFloat(b.revenue) || 0,
        avg_ticket: parseFloat(b.avg_ticket) || 0,
      };
    });

    const sales = listRes.rows.map(r => {
      const c = companyMap.get(r.company_id);
      return {
        id: r.id,
        // 310: numero sequencial da venda na empresa dela (null em base antiga).
        sale_number: r.sale_number == null ? null : parseInt(r.sale_number, 10),
        total_amount: parseFloat(r.total_amount),
        discount_amount: parseFloat(r.discount_amount || 0),
        payment_method: r.payment_method,
        status: r.status || 'completed',
        type: r.type || 'sale',
        // 532: vale-presente vendido junto; nao faz parte de total_amount.
        ...(parseFloat(r.vale_presente_vendido) > 0 ? { vale_presente_vendido: parseFloat(r.vale_presente_vendido) } : {}),
        cancelled_at: r.cancelled_at,
        created_at: r.created_at,
        customer: r.customer_id ? { id: r.customer_id, name: r.customer_name } : null,
        seller: { id: r.seller_id || r.employee_id || null, name: r.seller_name || null },
        items_count: r.items_count,
        transaction_id: r.transaction_id,
        company_id: r.company_id,
        company_name: c ? nomeDaLoja(c, 'Empresa') : 'Empresa',
      };
    });

    const resposta = {
      sales,
      total,
      limit: limitNum,
      offset: offsetNum,
      stats: {
        total_sales: parseInt(stats.total_sales) || 0,
        active_sales: parseInt(stats.active_sales) || 0,
        cancelled_sales: parseInt(stats.cancelled_sales) || 0,
        revenue: parseFloat(stats.revenue) || 0,
        avg_ticket: parseFloat(stats.avg_ticket) || 0,
      },
      breakdown,
      company_count: companies.length,
      filtered_company_id: filterCompanyId,
    };

    // 09/12/2026: lucro por venda (so com ?lucro=1).
    if (comLucro) {
      const veCusto = await veCustoEmTodas(req.user, companyIds);
      resposta.pode_ver_custo = veCusto;
      if (veCusto) {
        const totais = await lucroDasVendas.anexarLucro(db, {
          sales,
          companyIds,
          conds: whereClause,
          vals,
          comItens: lucroDasVendas.ligado(req.query.itens),
        });
        resposta.stats.lucro = totais.total;
        for (const b of breakdown) {
          b.lucro = totais.porEmpresa.get(String(b.company_id)) || lucroDasVendas.lucroDoTotal(null);
        }
      }
    }

    res.json(resposta);
  } catch (err) {
    console.error('[meAggregates] /sales error:', err.message, err.stack);
    res.status(500).json({ error: 'Erro ao listar vendas consolidadas' });
  }
});

// ──────────────────────────────────────────────────────────
// GET /me/sales/analytics — Onda 2.6 (polish final)
//
// 09/05/2026 (fonte unica vendas): total_revenue agora deriva de
// SALES.total_amount (mesma fonte que /me/dashboard salesToday e que
// /me/sales stats.revenue). Antes vinha de transactions confirmed,
// causando divergencia visivel entre KPI top do Painel e o card
// Analytics no MESMO Painel (Eryca Finesse 09/05: 7651 vs 7247).
//
// 11/05/2026: exclui type='troca' em summary/series/by_payment.
// Trocas tem total_amount = newValue inflando analytics. Mesmo fix
// do /me/dashboard. top_products/top_employees mantidos sem filtro
// (itens reais vendidos e seller real ainda contam).
//
// Query params:
//   - period: 'today' | 'yesterday' | 'week' | 'month' | 'year' | 'custom'
//   - group_by: 'day' | 'week' | 'month'
//   - start_date, end_date (so usado se period='custom')
//   - company_id: drill-down opcional dentro do consolidado
// ──────────────────────────────────────────────────────────
router.get('/sales/analytics', async (req, res) => {
  try {
    const userId = req.user.id;
    const companies = await getUserCompanies(userId);

    if (companies.length === 0) {
      return res.json({
        period: { start: null, end: null, label: req.query.period || 'month' },
        summary: {
          total_sales: 0, total_revenue: 0, avg_ticket: 0,
          total_discounts: 0, unique_customers: 0, active_days: 0,
        },
        series: [],
        top_products: [],
        top_employees: [],
        by_payment: [],
        company_count: 0,
        filtered_company_id: null,
      });
    }

    let companyIds = companies.map(c => c.id);
    const filterCompanyId = req.query.company_id || null;

    if (filterCompanyId) {
      if (!companyIds.includes(filterCompanyId)) {
        return res.status(403).json({ error: 'Sem acesso a essa empresa' });
      }
      companyIds = [filterCompanyId];
    }

    // 22/12/2026: a mesma regra de /companies/:id/sales/analytics, em toda
    // loja que entra na soma.
    if (req.user.role !== 'admin'
        && !companies.filter((c) => companyIds.includes(c.id)).every(podeVerAnalise)) {
      return negarPainel(res);
    }

    const period = req.query.period || 'month';
    const groupBy = req.query.group_by || 'day';
    const { startDate, endDate } = resolvePeriod(period, req.query.start_date, req.query.end_date);

    const SP = `AT TIME ZONE 'America/Sao_Paulo'`;
    const spCol = `(created_at ${SP})`;

    const formats = {
      day:   `${spCol}::date`,
      week:  `DATE_TRUNC('week',  ${spCol})`,
      month: `DATE_TRUNC('month', ${spCol})`,
    };
    const fmt = formats[groupBy] || formats.day;

    // 11/05/2026: filtro de troca centralizado. Aplicado em summary,
    // series e by_payment (todas agregadoras de receita). NAO aplicado
    // em top_products/top_employees (preserva atribuicao de itens reais
    // e credito de vendedora mesmo em trocas).
    const NO_TROCA = `AND COALESCE(type, 'sale') = 'sale'`;
    const NO_TROCA_S = `AND COALESCE(s.type, 'sale') = 'sale'`;

    const [
      summaryRes,
      seriesRes,
      topProductsRes,
      topEmployeesRes,
      byPaymentRes,
    ] = await Promise.all([
      db.query(
        `SELECT
           COUNT(*) FILTER (WHERE COALESCE(status,'completed') != 'cancelled')::int                AS total_sales,
           COALESCE(SUM(total_amount) FILTER (WHERE COALESCE(status,'completed') != 'cancelled'), 0) AS total_revenue,
           COALESCE(SUM(discount_amount) FILTER (WHERE COALESCE(status,'completed') != 'cancelled'), 0) AS total_discounts,
           COUNT(DISTINCT customer_id) FILTER (WHERE COALESCE(status,'completed') != 'cancelled')::int  AS unique_customers,
           COUNT(DISTINCT (created_at ${SP})::date) FILTER (WHERE COALESCE(status,'completed') != 'cancelled')::int AS active_days
         FROM sales
         WHERE company_id = ANY($1)
           ${NO_TROCA}
           AND (created_at ${SP}) >= $2::timestamp
           AND (created_at ${SP}) <  $3::timestamp`,
        [companyIds, startDate, endDate]
      ),

      db.query(
        `SELECT ${fmt} AS period,
                COUNT(*)::int                  AS total_sales,
                COALESCE(SUM(total_amount), 0) AS total_revenue
         FROM sales
         WHERE company_id = ANY($1)
           AND COALESCE(status, 'completed') != 'cancelled'
           ${NO_TROCA}
           AND ${spCol} >= $2::timestamp
           AND ${spCol} <  $3::timestamp
         GROUP BY 1
         ORDER BY 1`,
        [companyIds, startDate, endDate]
      ),

      db.query(
        `SELECT
           p.id, p.name, p.category,
           SUM(si.quantity)::float          AS total_qty,
           COALESCE(SUM(si.total_price), 0) AS total_revenue,
           COUNT(DISTINCT s.id)::int        AS appearances
         FROM sale_items si
         JOIN sales    s ON s.id  = si.sale_id
         JOIN products p ON p.id  = si.product_id
         WHERE s.company_id = ANY($1)
           AND COALESCE(s.status, 'completed') != 'cancelled'
           AND (s.created_at ${SP}) >= $2::timestamp
           AND (s.created_at ${SP}) <  $3::timestamp
         GROUP BY p.id, p.name, p.category
         ORDER BY total_revenue DESC
         LIMIT 10`,
        [companyIds, startDate, endDate]
      ),

      db.query(
        `SELECT
           u.id, u.full_name,
           COUNT(s.id)::int                 AS total_sales,
           COALESCE(SUM(s.total_amount), 0) AS total_revenue,
           COALESCE(AVG(s.total_amount), 0) AS avg_ticket
         FROM sales s
         JOIN users u ON u.id = s.seller_id
         WHERE s.company_id = ANY($1)
           AND COALESCE(s.status, 'completed') != 'cancelled'
           AND (s.created_at ${SP}) >= $2::timestamp
           AND (s.created_at ${SP}) <  $3::timestamp
           AND s.seller_id IS NOT NULL
           AND COALESCE(s.type, 'sale') <> 'vale_presente'
         GROUP BY u.id, u.full_name
         ORDER BY total_revenue DESC
         LIMIT 10`,
        [companyIds, startDate, endDate]
      ),

      db.query(
        `SELECT
           COALESCE(payment_method, 'nao informado') AS method,
           COUNT(*)::int                              AS total_sales,
           COALESCE(SUM(total_amount), 0)             AS total_revenue
         FROM sales
         WHERE company_id = ANY($1)
           AND COALESCE(status, 'completed') != 'cancelled'
           ${NO_TROCA}
           AND (created_at ${SP}) >= $2::timestamp
           AND (created_at ${SP}) <  $3::timestamp
         GROUP BY payment_method
         ORDER BY total_revenue DESC`,
        [companyIds, startDate, endDate]
      ),
    ]);

    // 532: na compra paga com vale-presente, cada forma fica com o que pagou.
    const porForma = await repartirPorForma(db, {
      empresas: companyIds, de: startDate, ate: endDate,
      formas: byPaymentRes.rows.map(r => ({
        method:        r.method,
        total_sales:   r.total_sales,
        total_revenue: parseFloat(r.total_revenue),
      })),
    });

    const sumRow = summaryRes.rows[0] || {};

    const totalRevenue = parseFloat(sumRow.total_revenue) || 0;
    const totalSales   = parseInt(sumRow.total_sales)     || 0;
    const avgTicket    = totalSales > 0
      ? parseFloat((totalRevenue / totalSales).toFixed(2))
      : 0;

    res.json({
      period: { start: startDate, end: endDate, label: period },
      summary: {
        total_sales:      totalSales,
        total_revenue:    totalRevenue,
        avg_ticket:       avgTicket,
        total_discounts:  parseFloat(sumRow.total_discounts)  || 0,
        unique_customers: parseInt(sumRow.unique_customers)   || 0,
        active_days:      parseInt(sumRow.active_days)        || 0,
      },
      series: seriesRes.rows.map(r => ({
        period: r.period,
        total_sales: r.total_sales,
        total_revenue: parseFloat(r.total_revenue) || 0,
      })),
      top_products: topProductsRes.rows.map(r => ({
        id:            r.id,
        name:          r.name,
        category:      r.category,
        total_qty:     parseFloat(r.total_qty),
        total_revenue: parseFloat(r.total_revenue),
        appearances:   r.appearances,
      })),
      top_employees: topEmployeesRes.rows.map(r => ({
        id:            r.id,
        full_name:     r.full_name,
        total_sales:   r.total_sales,
        total_revenue: parseFloat(r.total_revenue),
        avg_ticket:    parseFloat(parseFloat(r.avg_ticket).toFixed(2)),
      })),
      by_payment: porForma,
      company_count: companies.length,
      filtered_company_id: filterCompanyId,
    });
  } catch (err) {
    console.error('[meAggregates] /sales/analytics error:', err.message, err.stack);
    res.status(500).json({ error: 'Erro ao calcular analytics de vendas consolidadas' });
  }
});

// ──────────────────────────────────────────────────────────
// Fase 1 · resultado das mensagens (16/09/2026) — versão consolidada.
// Mesma regra de atribuição do per-company (companies/:id/marketing/
// results, em routes/marketingResults.js), somada nas empresas do dono.
// requirePlan aqui (diferente do resto do /me, que não gateia por
// plano): a mensagem que gera o resultado já exige negocio/expansao —
// consolidar não pode dar acesso a quem não tem a feature em nenhuma
// empresa.
// ──────────────────────────────────────────────────────────
router.get('/marketing/results', requirePlan('negocio', 'expansao'), async (req, res) => {
  try {
    const companies = await getUserCompanies(req.user.id);
    if (!companies.length) {
      return res.json({
        kind: attribution.normalizeKind(req.query.kind),
        periodo: attribution.resolvePeriod(req.query.from, req.query.to),
        enviadas: 0, entregues: 0, lidas: 0, puladas_por_motivo: {},
        clientes_que_voltaram: 0,
        vendas: { diretas: { qtd: 0, valor: 0 }, estimadas: { qtd: 0, valor: 0 } },
        receita_total: 0,
        custo_estimado: { mensagens: 0, valor_brl: 0 },
        janela_dias: attribution.WINDOW_DAYS, rotulo: 'estimativa',
        breakdown: [], company_count: 0,
      });
    }

    const porEmpresa = await Promise.all(companies.map(async (c) => {
      const r = await attribution.buildResults(c.id, {
        kind: req.query.kind, from: req.query.from, to: req.query.to,
      });
      return { company: c, resultado: r };
    }));

    const somaPuladas = {};
    let enviadas = 0, entregues = 0, lidas = 0, clientesQueVoltaram = 0;
    let diretasQtd = 0, diretasValor = 0, estimadasQtd = 0, estimadasValor = 0;
    let custoMensagens = 0, custoValor = 0;

    for (const { resultado: r } of porEmpresa) {
      enviadas += r.enviadas;
      entregues += r.entregues;
      lidas += r.lidas;
      clientesQueVoltaram += r.clientes_que_voltaram;
      diretasQtd += r.vendas.diretas.qtd;
      diretasValor += r.vendas.diretas.valor;
      estimadasQtd += r.vendas.estimadas.qtd;
      estimadasValor += r.vendas.estimadas.valor;
      custoMensagens += r.custo_estimado.mensagens;
      custoValor += r.custo_estimado.valor_brl;
      for (const [motivo, n] of Object.entries(r.puladas_por_motivo || {})) {
        somaPuladas[motivo] = (somaPuladas[motivo] || 0) + n;
      }
    }

    res.json({
      kind: porEmpresa[0].resultado.kind,
      periodo: porEmpresa[0].resultado.periodo,
      enviadas, entregues, lidas,
      puladas_por_motivo: somaPuladas,
      clientes_que_voltaram: clientesQueVoltaram,
      vendas: {
        diretas: { qtd: diretasQtd, valor: Math.round(diretasValor * 100) / 100 },
        estimadas: { qtd: estimadasQtd, valor: Math.round(estimadasValor * 100) / 100 },
      },
      receita_total: Math.round((diretasValor + estimadasValor) * 100) / 100,
      custo_estimado: {
        mensagens: custoMensagens,
        valor_brl: Math.round(custoValor * 100) / 100,
      },
      janela_dias: attribution.WINDOW_DAYS,
      rotulo: 'estimativa',
      breakdown: porEmpresa.map(({ company, resultado: r }) => ({
        company_id: company.id,
        company_name: nomeDaLoja(company, null),
        enviadas: r.enviadas, entregues: r.entregues, lidas: r.lidas,
        clientes_que_voltaram: r.clientes_que_voltaram,
        receita_total: r.receita_total,
      })),
      company_count: companies.length,
    });
  } catch (err) {
    console.error('[meAggregates] /marketing/results error:', err.message, err.stack);
    res.status(500).json({ error: 'Erro ao calcular o resultado consolidado das mensagens' });
  }
});

module.exports = router;
