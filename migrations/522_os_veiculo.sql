-- ============================================================
-- 522 — Mecanica e Autopecas, fase 1: ordem de servico do veiculo (18/12/2026)
--
-- Autorizacao do Caio (18/12/2026, repassada pela Nina). So acrescimos.
-- Contrato: mecanica-autopecas-16-12/mecanica-fase1-contrato.md.
-- Regras: src/routes/serviceOrders.js e src/services/osVeiculo.js.
--
-- UMA tabela de OS (service_orders), kind novo 'veiculo', como a otica (334):
--   - vehicle_id: o carro (521, veiculos). ON DELETE RESTRICT: o veiculo
--     nunca e apagado, e arquivado (arquivado_em) e as ordens apontam.
--   - km_entrada: o km na entrada.
--   - etapa_veiculo: a etapa da oficina, em coluna propria (como lab_status
--     na otica). O status de sempre acompanha a etapa na mesma UPDATE
--     (recebido/em_diagnostico/aguardando_aprovacao -> aberta;
--     em_execucao/aguardando_pecas/finalizado -> em_execucao;
--     pronto_retirada -> pronta), entao Caixa, lista e relatorios que leem
--     status seguem iguais.
--
-- service_order_jobs: o "servico" da oficina (titulo + mecanico), que
-- agrupa as linhas. service_order_items ganha job_id (nulo = linha solta,
-- ex. taxa de diagnostico), unit_cost (custo do dia da peca, ou o que a
-- oficina pagou ao terceiro) e terceiro (quem fez o servico de fora).
--
-- Tipos de linha (CHECK service_order_items_kind_check, lista inteira):
--   servico, peca (313) + peca_do_cliente (sem valor, sem produto: fica fora
--   do total, do Caixa, do estoque e de qualquer nota) + feito_fora (servico
--   de terceiro; conta como servico na NFS-e). Os dois novos so existem em
--   kind='veiculo' (a API recusa nos outros).
--
-- Reparo e otica: nenhuma linha muda (os CHECKs novos aceitam tudo o que ja
-- existe; colunas novas nulas). NENHUM gatilho. RLS ligado sem policy na
-- tabela nova (so o backend le e grava). Idempotente.
--
-- Ordem de deploy: 521 antes desta; as duas antes do codigo.
-- Caminho de volta (so depois de reverter o PR do backend; conferir antes):
--   SELECT count(*) FROM service_orders WHERE kind = 'veiculo';     -- tem de dar 0
--   SELECT count(*) FROM service_order_items
--    WHERE kind IN ('peca_do_cliente','feito_fora') OR job_id IS NOT NULL; -- 0
--   ALTER TABLE service_order_items DROP COLUMN IF EXISTS job_id,
--     DROP COLUMN IF EXISTS unit_cost, DROP COLUMN IF EXISTS terceiro;
--   DROP TABLE IF EXISTS service_order_jobs;
--   ALTER TABLE service_orders DROP COLUMN IF EXISTS vehicle_id,
--     DROP COLUMN IF EXISTS km_entrada, DROP COLUMN IF EXISTS etapa_veiculo;
--   e recriar chk_service_orders_kind ('reparo','otica') e
--   service_order_items_kind_check ('servico','peca').
-- ============================================================

-- ── 1. service_orders: veiculo, km e etapa ──────────────────
ALTER TABLE service_orders ADD COLUMN IF NOT EXISTS vehicle_id    UUID NULL REFERENCES veiculos(id) ON DELETE RESTRICT;
ALTER TABLE service_orders ADD COLUMN IF NOT EXISTS km_entrada    INTEGER NULL;
ALTER TABLE service_orders ADD COLUMN IF NOT EXISTS etapa_veiculo TEXT NULL;

ALTER TABLE service_orders DROP CONSTRAINT IF EXISTS chk_service_orders_kind;

DO $$
BEGIN
  ALTER TABLE service_orders
    ADD CONSTRAINT chk_service_orders_kind CHECK (kind IN ('reparo','otica','veiculo'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE service_orders
    ADD CONSTRAINT chk_service_orders_etapa_veiculo CHECK (etapa_veiculo IS NULL OR etapa_veiculo IN (
      'recebido','em_diagnostico','aguardando_aprovacao','em_execucao',
      'aguardando_pecas','finalizado','pronto_retirada'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE service_orders
    ADD CONSTRAINT chk_service_orders_km_entrada CHECK (km_entrada IS NULL OR km_entrada >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- OS de veiculo nasce com o carro e a etapa; as outras nunca tem os dois.
DO $$
BEGIN
  ALTER TABLE service_orders
    ADD CONSTRAINT chk_service_orders_veiculo CHECK (
      (kind = 'veiculo' AND vehicle_id IS NOT NULL AND etapa_veiculo IS NOT NULL)
      OR (kind <> 'veiculo' AND vehicle_id IS NULL AND etapa_veiculo IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN service_orders.kind IS
  'reparo (assistencia), otica (334) ou veiculo (522, oficina). Mesma maquina de status; veiculo tem a etapa em etapa_veiculo.';
COMMENT ON COLUMN service_orders.etapa_veiculo IS
  'Etapa da oficina (so kind=veiculo). O status acompanha: recebido/em_diagnostico/aguardando_aprovacao -> aberta; em_execucao/aguardando_pecas/finalizado -> em_execucao; pronto_retirada -> pronta.';

CREATE INDEX IF NOT EXISTS idx_service_orders_veiculo
  ON service_orders (vehicle_id, created_at DESC) WHERE vehicle_id IS NOT NULL;

-- ── 2. Servicos da ordem (titulo + mecanico) ────────────────
CREATE TABLE IF NOT EXISTS service_order_jobs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_order_id UUID NOT NULL REFERENCES service_orders(id) ON DELETE CASCADE,
  titulo           TEXT NOT NULL CHECK (length(btrim(titulo)) BETWEEN 1 AND 120),
  mechanic_id      UUID NULL REFERENCES employees(id) ON DELETE SET NULL,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE service_order_jobs IS
  'Servico da OS de veiculo (522): "Pastilhas e discos dianteiros" + mecanico. Agrupa as linhas (service_order_items.job_id). A aprovacao por servico e da fase 3.';

CREATE INDEX IF NOT EXISTS idx_service_order_jobs_os
  ON service_order_jobs (service_order_id, sort_order);

ALTER TABLE service_order_jobs ENABLE ROW LEVEL SECURITY;

-- ── 3. Linhas: servico, tipos novos, custo e terceiro ───────
ALTER TABLE service_order_items ADD COLUMN IF NOT EXISTS job_id    UUID NULL REFERENCES service_order_jobs(id) ON DELETE CASCADE;
ALTER TABLE service_order_items ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12,2) NULL;
ALTER TABLE service_order_items ADD COLUMN IF NOT EXISTS terceiro  TEXT NULL;

ALTER TABLE service_order_items DROP CONSTRAINT IF EXISTS service_order_items_kind_check;

DO $$
BEGIN
  ALTER TABLE service_order_items
    ADD CONSTRAINT service_order_items_kind_check
    CHECK (kind IN ('servico','peca','peca_do_cliente','feito_fora'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE service_order_items
    ADD CONSTRAINT chk_service_order_items_custo CHECK (unit_cost IS NULL OR unit_cost >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- A peca trazida pelo cliente nao tem valor nem produto: nunca entra em
-- total, Caixa, estoque ou nota. O servico de fora diz quem fez.
DO $$
BEGIN
  ALTER TABLE service_order_items
    ADD CONSTRAINT chk_service_order_items_peca_do_cliente CHECK (
      kind <> 'peca_do_cliente'
      OR (unit_price = 0 AND total_price = 0 AND product_id IS NULL AND COALESCE(unit_cost, 0) = 0));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE service_order_items
    ADD CONSTRAINT chk_service_order_items_feito_fora CHECK (
      (kind = 'feito_fora' AND terceiro IS NOT NULL AND length(btrim(terceiro)) BETWEEN 1 AND 120)
      OR (kind <> 'feito_fora' AND terceiro IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_service_order_items_job
  ON service_order_items (job_id) WHERE job_id IS NOT NULL;
