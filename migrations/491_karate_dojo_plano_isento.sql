-- ============================================================
-- 491 — Aura Dojô: plano "Isento" (#1208)
--
-- Permite plano de R$ 0 SEM dia de vencimento, marcado como isento
-- (bolsistas, familiares...). Isento NUNCA gera cobrança (nem de R$ 0),
-- então nunca entra na régua nem aparece como inadimplente.
--
-- • karate_dojo_billing_plans.is_exempt  (default false)
-- • karate_dojo_subscriptions.is_exempt  (snapshot do plano, default false)
-- • due_day passa a aceitar NULL (só faz sentido em isento)
-- • amount > 0  →  amount >= 0
-- • CHECK de coerência: não-isento exige amount > 0 E due_day
--
-- Idempotente. O CHECK de due_day (BETWEEN 1 AND 28) continua valendo e
-- aceita NULL naturalmente.
-- ============================================================

ALTER TABLE karate_dojo_billing_plans ADD COLUMN IF NOT EXISTS is_exempt boolean NOT NULL DEFAULT false;
ALTER TABLE karate_dojo_subscriptions ADD COLUMN IF NOT EXISTS is_exempt boolean NOT NULL DEFAULT false;

ALTER TABLE karate_dojo_billing_plans ALTER COLUMN due_day DROP NOT NULL;
ALTER TABLE karate_dojo_subscriptions ALTER COLUMN due_day DROP NOT NULL;

-- amount > 0  →  amount >= 0 (recria só se ainda for a versão antiga)
ALTER TABLE karate_dojo_billing_plans DROP CONSTRAINT IF EXISTS karate_dojo_billing_plans_amount_check;
ALTER TABLE karate_dojo_billing_plans ADD CONSTRAINT karate_dojo_billing_plans_amount_check CHECK (amount >= 0);

ALTER TABLE karate_dojo_subscriptions DROP CONSTRAINT IF EXISTS karate_dojo_subscriptions_amount_check;
ALTER TABLE karate_dojo_subscriptions ADD CONSTRAINT karate_dojo_subscriptions_amount_check CHECK (amount >= 0);

-- Coerência: quem NÃO é isento continua exigindo valor e vencimento.
DO $$ BEGIN
  ALTER TABLE karate_dojo_billing_plans
    ADD CONSTRAINT karate_dojo_billing_plans_exempt_check
    CHECK (is_exempt OR (amount > 0 AND due_day IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE karate_dojo_subscriptions
    ADD CONSTRAINT karate_dojo_subscriptions_exempt_check
    CHECK (is_exempt OR (amount > 0 AND due_day IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
