-- ============================================================
-- 488 — Limite de clientes por empresa (sobrepoe o do plano)
--
-- companies.customer_limit: NULL = vale o limite do plano (Essencial/Trial 1000,
-- Negocio 5000, Expansao/Personalizado sem teto). Com valor, ele vale no lugar
-- do plano. No grupo multi-CNPJ vale o da empresa principal.
--
-- Aditiva e idempotente. Ligar para uma loja:
--   UPDATE companies SET customer_limit = 3000 WHERE id = '<id>';
-- Caminho de volta:
--   ALTER TABLE companies DROP COLUMN IF EXISTS customer_limit;
-- ============================================================

ALTER TABLE companies ADD COLUMN IF NOT EXISTS customer_limit integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'companies_customer_limit_positivo'
       AND conrelid = 'companies'::regclass
  ) THEN
    ALTER TABLE companies
      ADD CONSTRAINT companies_customer_limit_positivo
      CHECK (customer_limit IS NULL OR customer_limit > 0);
  END IF;
END $$;

COMMENT ON COLUMN companies.customer_limit IS
  'Limite de clientes desta empresa. NULL = vale o limite do plano. No grupo multi-CNPJ vale o da empresa principal.';
