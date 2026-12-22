// ============================================================
// AURA. — Cálculo de comissão de vendas por funcionário
// sales.employee_id → employees.id (link direto, independe de user_id)
//
// 14/12/2026 — REESCRITA (pedido do Caio, tela Folha). O cálculo antigo
// somava sales.total_amount por created_at no mês e tinha 4 problemas
// medidos em produção:
//   1. Contava venda CANCELADA (sem filtro de status).
//   2. Venda no CREDIÁRIO entrava inteira no dia da venda. Regra do Caio:
//      no crediário a comissão incide sobre o que a cliente vai PAGANDO
//      (regime de caixa), não sobre a venda fechada.
//   3. Mês em UTC (new Date(y, m, 1) no servidor) — venda das 21h às 24h
//      do último dia (horário de SP) caía no mês seguinte.
//   4. Só aceitava mês fechado. Agora qualquer intervalo [from, to] em
//      datas de São Paulo (semana, quinzena, mês, bimestre, personalizado).
//
// REGRA NOVA (base da comissão no período [from, to], datas de SP):
//
//   a) Venda À VISTA (dinheiro, Pix, cartão, débito, misto sem crediário):
//      total_amount, na data da venda. Cartão também conta na data da venda
//      (a loja já vendeu e a maquininha paga de qualquer jeito).
//
//   b) Venda com CREDIÁRIO (tem débito no razão customer_credit_transactions):
//      o que entrou de DINHEIRO na venda dentro do período — sale_payments da
//      venda (entrada no dia da venda + cada recebimento de parcela na data
//      do recebimento, inclusive retroativo), sem as linhas 'crediario' /
//      'crediario_credito' / 'credito_cliente' (não são dinheiro). O acumulado
//      é limitado ao valor da venda, então recebimento a mais nunca vira
//      comissão a mais. Pagamento parcial conta pelo que entrou. Estorno de
//      recebimento (undoPayment) apaga o sale_payments e a base cai junto.
//      Renegociação/unificação de carnê não muda nada: conta o dinheiro que
//      entra, venha pelo carnê que vier.
//      Conferido em produção (14/12/2026): em 954 de 963 vendas no crediário
//      sale_payments = entrada + "Crediário - Recebido" do Financeiro; as 9
//      restantes são dados antigos, todas protegidas pelo teto.
//
//   c) TROCA de venda à vista: diferença líquida (levou − devolveu), na data
//      da troca, para quem fez a venda original (ou exchange_employee_id
//      quando a troca foi atendida em outra filial). Pode ser negativa — a
//      peça devolvida sai da comissão. Troca/devolução de venda no crediário
//      NÃO entra aqui: ela abate a dívida da cliente e, portanto, o que ainda
//      vai ser recebido (já está no item b, sem contar duas vezes).
//
//   Venda cancelada não conta, em nenhum dos casos.
//
// Multi-CNPJ: o funcionário é de UMA empresa (company_id). Contam as vendas
// dessa empresa; o recebimento do crediário conta mesmo que tenha sido feito
// no caixa de outra loja do mesmo dono (sale_payments é lido pela venda, não
// pela empresa do caixa). Troca cross-filial credita quem atendeu.
// ============================================================

const pool = require('../config/database');
const { temColunasDeVinculo } = require('../utils/vinculoDoFuncionario');

const METODOS_QUE_NAO_SAO_DINHEIRO = ['crediario', 'crediario_credito', 'credito_cliente', 'vale_presente'];
const MAX_DIAS_PERIODO = 400;

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

// ── Período ────────────────────────────────────────────────

function hojeSP(now) {
  return new Date((now != null ? now : Date.now()) - 3 * 3600000).toISOString().slice(0, 10);
}

function isIsoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function ultimoDiaDoMes(y, m) { // m 1..12
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Resolve o período da comissão.
 *   { from, to }   'YYYY-MM-DD' (datas de São Paulo, inclusivas)
 *   { month }      'YYYY-MM' (compatível com a tela antiga)
 *   nada           mês corrente em São Paulo
 * Retorna { from, to, reference_month|null } ou { error }.
 */
function resolveCommissionRange({ month, from, to } = {}, now) {
  if (from || to) {
    if (!isIsoDate(from) || !isIsoDate(to)) {
      return { error: 'Informe from e to no formato AAAA-MM-DD' };
    }
    if (to < from) return { error: 'A data final não pode ser antes da inicial' };
    const dias = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
    if (dias > MAX_DIAS_PERIODO) return { error: `Período máximo de ${MAX_DIAS_PERIODO} dias` };
    return { from, to, reference_month: null };
  }
  let y; let m;
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month)) return { error: 'month deve ser AAAA-MM' };
    [y, m] = month.split('-').map(Number);
    if (m < 1 || m > 12) return { error: 'month deve ser AAAA-MM' };
  } else {
    const hoje = hojeSP(now);
    y = Number(hoje.slice(0, 4)); m = Number(hoje.slice(5, 7));
  }
  const mm = String(m).padStart(2, '0');
  return {
    from: `${y}-${mm}-01`,
    to: `${y}-${mm}-${String(ultimoDiaDoMes(y, m)).padStart(2, '0')}`,
    reference_month: `${y}-${mm}`,
  };
}

/**
 * Base do crediário no período, para UMA venda (regra b). Puro, para teste.
 *   recebidoAntes  dinheiro da venda recebido antes do período
 *   recebidoAteFim dinheiro da venda recebido até o fim do período
 *   valorDaVenda   teto (total_amount)
 */
function baseCrediarioNoPeriodo(recebidoAntes, recebidoAteFim, valorDaVenda) {
  const teto = Math.max(0, Number(valorDaVenda) || 0);
  const ate = Math.max(0, Math.min(Number(recebidoAteFim) || 0, teto));
  const antes = Math.max(0, Math.min(Number(recebidoAntes) || 0, teto));
  return round2(ate - antes);
}

function commissionFrom(base, rate) {
  return round2((Number(base) || 0) * (Number(rate) || 0) / 100);
}

// ── Colunas opcionais (armadilha #1) ───────────────────────

let _exchColsOk = null;
let _exchCheckedAt = 0;
async function hasExchangeEmployeeCol() {
  if (_exchColsOk === true) return true;
  if (_exchColsOk === false && Date.now() - _exchCheckedAt < 60000) return false;
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'exchange_employee_id'`
    );
    _exchColsOk = rows.length > 0;
  } catch (_) { _exchColsOk = false; }
  _exchCheckedAt = Date.now();
  return _exchColsOk;
}

// 14/12/2026 (decisão do Caio): multa e juros do crediário não entram na
// comissão. O ledger marca esse dinheiro com sale_payments.is_charge
// (migration 506); sem a coluna, nada é filtrado (não há o que filtrar).
let _chargeColOk = null;
let _chargeCheckedAt = 0;
async function hasChargeCol() {
  if (_chargeColOk === true) return true;
  if (_chargeColOk === false && Date.now() - _chargeCheckedAt < 60000) return false;
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'sale_payments' AND column_name = 'is_charge'`
    );
    _chargeColOk = rows.length > 0;
  } catch (_) { _chargeColOk = false; }
  _chargeCheckedAt = Date.now();
  return _chargeColOk;
}

// ── Bases por funcionário ──────────────────────────────────

/**
 * Bases da comissão por funcionário da empresa no período.
 * Retorna Map employee_id -> { a_vista, a_vista_qtd, crediario_vendido,
 *   crediario_vendido_qtd, crediario_recebido, crediario_recebido_vendas,
 *   trocas_ajuste, trocas_qtd, base }.
 */
async function computeCommissionBases(companyId, from, to, employeeId = null) {
  const exch = await hasExchangeEmployeeCol();
  const semEncargos = (await hasChargeCol()) ? 'AND NOT sp.is_charge' : '';
  const quemAtendeuATroca = exch
    ? 'COALESCE(t.exchange_employee_id, t.employee_id, o.employee_id)'
    : 'COALESCE(t.employee_id, o.employee_id)';

  const { rows } = await pool.query(
    `WITH b AS (
       SELECT ($2::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'       AS t0,
              ($3::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo'   AS t1
     ),
     emp AS (
       SELECT e.id FROM employees e
        WHERE e.company_id = $1 AND ($4::uuid IS NULL OR e.id = $4::uuid)
     ),
     -- Vendas que foram (total ou parcialmente) para o crediário.
     cred AS (
       SELECT DISTINCT c.sale_id
         FROM customer_credit_transactions c
        WHERE c.company_id = $1
          AND c.type = 'debit'
          AND c.sale_id IS NOT NULL
          AND c.payment_method IS DISTINCT FROM 'credito_cliente'
     ),
     vendas AS (
       SELECT s.id, s.employee_id, s.total_amount, s.created_at,
              (s.id IN (SELECT sale_id FROM cred)) AS no_crediario
         FROM sales s
        WHERE s.company_id = $1
          AND s.employee_id IN (SELECT id FROM emp)
          AND COALESCE(s.type, 'sale') = 'sale'
          AND COALESCE(s.status, 'completed') <> 'cancelled'
     ),
     no_periodo AS (
       SELECT v.employee_id,
              COUNT(*) FILTER (WHERE NOT v.no_crediario)                       AS a_vista_qtd,
              COALESCE(SUM(v.total_amount) FILTER (WHERE NOT v.no_crediario), 0) AS a_vista,
              COUNT(*) FILTER (WHERE v.no_crediario)                           AS crediario_vendido_qtd,
              COALESCE(SUM(v.total_amount) FILTER (WHERE v.no_crediario), 0)     AS crediario_vendido
         FROM vendas v, b
        WHERE v.created_at >= b.t0 AND v.created_at < b.t1
        GROUP BY v.employee_id
     ),
     recebido_por_venda AS (
       SELECT v.id, v.employee_id,
              GREATEST(0, LEAST(COALESCE(SUM(sp.amount) FILTER (WHERE sp.created_at < b.t1), 0), v.total_amount))
            - GREATEST(0, LEAST(COALESCE(SUM(sp.amount) FILTER (WHERE sp.created_at < b.t0), 0), v.total_amount)) AS base
         FROM vendas v
         JOIN sale_payments sp
           ON sp.sale_id = v.id
          AND sp.method <> ALL($5::text[])
          ${semEncargos}
        CROSS JOIN b
        WHERE v.no_crediario
        GROUP BY v.id, v.employee_id, v.total_amount
     ),
     recebido AS (
       SELECT employee_id,
              COALESCE(SUM(base), 0)               AS crediario_recebido,
              COUNT(*) FILTER (WHERE base <> 0)    AS crediario_recebido_vendas
         FROM recebido_por_venda
        GROUP BY employee_id
     ),
     trocas AS (
       SELECT ${quemAtendeuATroca} AS employee_id,
              COUNT(*) AS trocas_qtd,
              COALESCE(SUM(
                CASE WHEN t.type = 'troca'
                     THEN t.total_amount - COALESCE((
                            SELECT SUM(tri.quantity * tri.unit_price)
                              FROM troca_returned_items tri
                             WHERE tri.troca_sale_id = t.id), 0)
                     ELSE t.total_amount
                END), 0) AS trocas_ajuste
         FROM sales t
         JOIN sales o ON o.id = t.exchange_of_sale_id
        CROSS JOIN b
        WHERE t.type IN ('troca', 'devolucao')
          AND COALESCE(t.status, 'completed') <> 'cancelled'
          AND t.created_at >= b.t0 AND t.created_at < b.t1
          AND (t.company_id = $1 OR o.company_id = $1)
          AND o.id NOT IN (SELECT sale_id FROM cred)
        GROUP BY 1
     )
     SELECT e.id AS employee_id,
            COALESCE(np.a_vista, 0)                   AS a_vista,
            COALESCE(np.a_vista_qtd, 0)               AS a_vista_qtd,
            COALESCE(np.crediario_vendido, 0)         AS crediario_vendido,
            COALESCE(np.crediario_vendido_qtd, 0)     AS crediario_vendido_qtd,
            COALESCE(r.crediario_recebido, 0)         AS crediario_recebido,
            COALESCE(r.crediario_recebido_vendas, 0)  AS crediario_recebido_vendas,
            COALESCE(tr.trocas_ajuste, 0)             AS trocas_ajuste,
            COALESCE(tr.trocas_qtd, 0)                AS trocas_qtd
       FROM emp e
       LEFT JOIN no_periodo np ON np.employee_id = e.id
       LEFT JOIN recebido   r  ON r.employee_id  = e.id
       LEFT JOIN trocas     tr ON tr.employee_id = e.id`,
    [companyId, from, to, employeeId, METODOS_QUE_NAO_SAO_DINHEIRO]
  );

  const out = new Map();
  for (const r of rows) {
    const item = {
      a_vista:                   round2(r.a_vista),
      a_vista_qtd:               parseInt(r.a_vista_qtd, 10) || 0,
      crediario_vendido:         round2(r.crediario_vendido),
      crediario_vendido_qtd:     parseInt(r.crediario_vendido_qtd, 10) || 0,
      crediario_recebido:        round2(r.crediario_recebido),
      crediario_recebido_vendas: parseInt(r.crediario_recebido_vendas, 10) || 0,
      trocas_ajuste:             round2(r.trocas_ajuste),
      trocas_qtd:                parseInt(r.trocas_qtd, 10) || 0,
    };
    item.base = round2(item.a_vista + item.crediario_recebido + item.trocas_ajuste);
    out.set(r.employee_id, item);
  }
  return out;
}

// ── Montagem da resposta ───────────────────────────────────

async function _loadEmployees(companyId, employeeId) {
  const vinculo = await temColunasDeVinculo();
  const extra = vinculo
    ? ', e.employment_type, e.commission_period, e.freelancer_pay_unit, e.freelancer_rate'
    : '';
  const params = [companyId];
  let where = 'e.company_id = $1 AND e.is_active = true';
  if (employeeId) { params.push(employeeId); where += ' AND e.id = $2'; }
  const { rows } = await pool.query(
    `SELECT e.id, e.name, COALESCE(e.role, e.role_title) AS role,
            e.commission_enabled, e.commission_rate${extra}
       FROM employees e
      WHERE ${where}
      ORDER BY e.name`,
    params
  );
  return rows;
}

function _montar(emp, bases, range) {
  const b = bases.get(emp.id) || {
    a_vista: 0, a_vista_qtd: 0, crediario_vendido: 0, crediario_vendido_qtd: 0,
    crediario_recebido: 0, crediario_recebido_vendas: 0, trocas_ajuste: 0, trocas_qtd: 0, base: 0,
  };
  const enabled = !!emp.commission_enabled && Number(emp.commission_rate) > 0;
  const rate = emp.commission_rate != null ? parseFloat(emp.commission_rate) : null;
  return {
    employee_id:        emp.id,
    employee_name:      emp.name,
    role:               emp.role,
    employment_type:    emp.employment_type || 'clt',
    commission_period:  emp.commission_period || 'mensal',
    freelancer_pay_unit: emp.freelancer_pay_unit || null,
    freelancer_rate:    emp.freelancer_rate != null ? parseFloat(emp.freelancer_rate) : null,
    commission_enabled: !!emp.commission_enabled,
    commission_rate:    rate,
    // total_revenue = BASE da comissão (nome mantido para a tela antiga).
    total_revenue:      b.base,
    commission_base:    b.base,
    // total_sales = vendas FEITAS no período (à vista + crediário).
    total_sales:        b.a_vista_qtd + b.crediario_vendido_qtd,
    commission_amount:  enabled ? commissionFrom(b.base, rate) : 0,
    breakdown: {
      a_vista:                   b.a_vista,
      a_vista_qtd:               b.a_vista_qtd,
      crediario_vendido:         b.crediario_vendido,
      crediario_vendido_qtd:     b.crediario_vendido_qtd,
      crediario_recebido:        b.crediario_recebido,
      crediario_recebido_vendas: b.crediario_recebido_vendas,
      trocas_ajuste:             b.trocas_ajuste,
      trocas_qtd:                b.trocas_qtd,
    },
    period: { from: range.from, to: range.to },
    reference_month: range.reference_month || null,
  };
}

/**
 * Comissão de um funcionário no período.
 * Compatível com a assinatura antiga: o 3º argumento pode ser 'YYYY-MM'.
 */
async function calculateEmployeeCommission(company_id, employee_id, periodo) {
  const range = typeof periodo === 'string'
    ? resolveCommissionRange({ month: periodo })
    : resolveCommissionRange(periodo || {});
  if (range.error) { const e = new Error(range.error); e.status = 400; throw e; }
  const emps = await _loadEmployees(company_id, employee_id);
  if (!emps.length) return null;
  const bases = await computeCommissionBases(company_id, range.from, range.to, employee_id);
  return _montar(emps[0], bases, range);
}

/**
 * Comissão de todos os funcionários ativos da empresa no período.
 * Compatível com a assinatura antiga: o 2º argumento pode ser 'YYYY-MM'.
 */
async function getCommissionSummary(company_id, periodo) {
  const range = typeof periodo === 'string'
    ? resolveCommissionRange({ month: periodo })
    : resolveCommissionRange(periodo || {});
  if (range.error) { const e = new Error(range.error); e.status = 400; throw e; }
  const emps = await _loadEmployees(company_id, null);
  const bases = await computeCommissionBases(company_id, range.from, range.to, null);
  return emps
    .map(emp => _montar(emp, bases, range))
    .sort((a, b) => b.commission_base - a.commission_base);
}

module.exports = {
  calculateEmployeeCommission,
  getCommissionSummary,
  computeCommissionBases,
  resolveCommissionRange,
  baseCrediarioNoPeriodo,
  commissionFrom,
  hojeSP,
  METODOS_QUE_NAO_SAO_DINHEIRO,
};
