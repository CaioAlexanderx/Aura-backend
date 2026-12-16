-- ============================================================
-- 506 — Equipe: tipo de vínculo (CLT x freelancer) + período de comissão
--
-- Pedido do Caio (dez/2026, tela Folha):
--   1. Cadastro de funcionários passa a aceitar FREELANCER (sem vínculo,
--      sem salário fixo obrigatório, recebe por comissão/diária/serviço).
--   2. Comissão em períodos quebrados (semanal, quinzenal, mensal, bimestral).
--
-- employment_type
--   'clt'        -> funcionário com carteira (comportamento de sempre).
--   'freelancer' -> autônomo/sem vínculo. NÃO entra em INSS/IRRF/FGTS,
--                   holerite CLT nem eSocial S-2200.
--   Todo funcionário que já existe vira 'clt' pelo DEFAULT: nada muda pra
--   quem já está cadastrado.
--
--   Obs.: NÃO reaproveitamos employees.contract_type — ele é o código do
--   eSocial (tpContr: '1' = prazo indeterminado) usado em services/esocial.js.
--
-- freelancer_pay_unit / freelancer_rate
--   Como o freelancer é pago além da comissão: por diária, por serviço ou
--   por hora (ou só comissão). Valor de referência, opcional.
--
-- commission_period
--   De quanto em quanto tempo a comissão dessa pessoa é fechada/paga.
--   A tela de Comissões usa isso como período sugerido; o cálculo em si
--   aceita qualquer intervalo de datas.
--
-- Reparo de drift (no-op em produção): commission_enabled, commission_rate
-- e role existem em produção mas foram criadas fora de migration — o banco
-- do CI não tinha. IF NOT EXISTS não mexe em produção.
--
-- Idempotente.
-- ============================================================

ALTER TABLE employees ADD COLUMN IF NOT EXISTS commission_enabled BOOLEAN DEFAULT false;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS commission_rate    NUMERIC(5,2);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS role               VARCHAR(120);

ALTER TABLE employees ADD COLUMN IF NOT EXISTS employment_type     TEXT NOT NULL DEFAULT 'clt';
ALTER TABLE employees ADD COLUMN IF NOT EXISTS freelancer_pay_unit TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS freelancer_rate     NUMERIC(12,2);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS commission_period   TEXT NOT NULL DEFAULT 'mensal';

DO $$ BEGIN
  ALTER TABLE employees ADD CONSTRAINT employees_employment_type_chk
    CHECK (employment_type IN ('clt', 'freelancer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE employees ADD CONSTRAINT employees_freelancer_pay_unit_chk
    CHECK (freelancer_pay_unit IS NULL OR freelancer_pay_unit IN ('comissao', 'diaria', 'servico', 'hora'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE employees ADD CONSTRAINT employees_freelancer_rate_chk
    CHECK (freelancer_rate IS NULL OR freelancer_rate >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE employees ADD CONSTRAINT employees_commission_period_chk
    CHECK (commission_period IN ('semanal', 'quinzenal', 'mensal', 'bimestral'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN employees.employment_type IS
  'clt | freelancer. Freelancer nao entra em INSS/IRRF/FGTS, holerite CLT nem eSocial. Default clt (cadastros antigos).';
COMMENT ON COLUMN employees.commission_period IS
  'semanal | quinzenal | mensal | bimestral — periodo de fechamento sugerido na tela de Comissoes.';

-- ─── Encargos do crediário fora da comissão (decisão do Caio, 14/12/2026) ───
-- Multa e juros de atraso que a cliente paga entram em sale_payments junto
-- com o principal (é dinheiro no caixa). A comissão conta só o principal:
-- o pagamento de encargos passa a vir marcado. Linhas antigas ficam false —
-- em produção, até 14/12/2026, nenhuma parcela tinha encargo pago.
ALTER TABLE sale_payments ADD COLUMN IF NOT EXISTS is_charge boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN sale_payments.is_charge IS
  'true = multa/juros de atraso do crediário (credit/ledger.js). Entra no caixa, fica fora da base de comissão.';
