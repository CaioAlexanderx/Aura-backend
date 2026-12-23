'use strict';
// Colunas e tabelas que existem em producao e que o codigo usa, mas que
// nenhuma migration do repositorio cria. Sem elas, a suite so passa se outra
// tiver rodado antes no mesmo banco. Chamar com o `q` da transacao revertida
// (helpers/bancoRevertido): somem no ROLLBACK.
const COMANDOS = [
  'ALTER TABLE transactions ADD COLUMN IF NOT EXISTS date DATE, ADD COLUMN IF NOT EXISTS customer_id UUID, ADD COLUMN IF NOT EXISTS retention_iss NUMERIC, ADD COLUMN IF NOT EXISTS employee_id UUID, ADD COLUMN IF NOT EXISTS employee_name TEXT, ADD COLUMN IF NOT EXISTS payment_method TEXT, ADD COLUMN IF NOT EXISTS recurrence_group_id UUID, ADD COLUMN IF NOT EXISTS recurrence_index INTEGER, ADD COLUMN IF NOT EXISTS recurrence_type TEXT',
  'ALTER TABLE sales ADD COLUMN IF NOT EXISTS is_installment BOOLEAN DEFAULT false, ADD COLUMN IF NOT EXISTS total_installments INTEGER, ADD COLUMN IF NOT EXISTS credit_plan_snapshot JSONB, ADD COLUMN IF NOT EXISTS exchange_seller_id UUID, ADD COLUMN IF NOT EXISTS exchange_employee_id UUID',
  'ALTER TABLE products ADD COLUMN IF NOT EXISTS ncm TEXT',
  // varchar(30) na migration 032; em producao e text, e guarda a lista de formas em JSON
  'ALTER TABLE nfce_emissions ALTER COLUMN payment_method TYPE TEXT',
  'ALTER TABLE companies ADD COLUMN IF NOT EXISTS cnae_code TEXT, ADD COLUMN IF NOT EXISTS address TEXT, ADD COLUMN IF NOT EXISTS billing_cycle TEXT, ADD COLUMN IF NOT EXISTS module_overrides JSONB, ADD COLUMN IF NOT EXISTS ibge_code TEXT',
  "ALTER TABLE employees ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active', ADD COLUMN IF NOT EXISTS total_sales INTEGER DEFAULT 0, ADD COLUMN IF NOT EXISTS total_revenue NUMERIC(12,2) DEFAULT 0",
  'CREATE TABLE IF NOT EXISTS employee_goals (id UUID, company_id UUID, employee_id UUID, reference_month DATE, goal_amount NUMERIC, bonus_pct NUMERIC)',
  'CREATE TABLE IF NOT EXISTS recurring_transactions (company_id UUID, type TEXT, description TEXT, amount NUMERIC, category TEXT, day_of_month INT, is_active BOOLEAN)',
  'CREATE TABLE IF NOT EXISTS client_health_scores (company_id UUID, score INT, risk_level TEXT, activity_score INT, usage_score INT, payment_score INT, adoption_score INT)',
];
async function criarColunasDeProducao(q) { for (const sql of COMANDOS) await q(sql); }
module.exports = { criarColunasDeProducao };
