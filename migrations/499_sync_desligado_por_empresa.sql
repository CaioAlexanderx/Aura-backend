-- ============================================================
-- 499 — Freio de emergência da sincronização: desligar a sync de UMA
-- empresa. Card ap-14 do plano Apps Aura (12/12/2026).
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, secao 1 ("Freio de emergencia").
--
-- A trava global e a variavel SYNC_ENABLED (Railway). Esta migration guarda
-- a trava por empresa: sync_desligado_em preenchido = sincronizacao
-- desligada para a loja (push, pull, snapshot, cadastro e renovacao da
-- licenca respondem 423 SYNC_DISABLED). NULL = ligada (o normal).
-- Quem liga/desliga: a equipe Aura (users.is_staff), em
-- PUT /companies/:id/sync/estado.
--
-- Aditiva: tres colunas novas e nulas em companies, nada existente muda.
-- Colunas proprias em vez de JSON: companies nao tem coluna generica de
-- configuracoes, e a trava e lida em todo pedido de sync.
-- ============================================================

ALTER TABLE companies ADD COLUMN IF NOT EXISTS sync_desligado_em     TIMESTAMPTZ NULL;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS sync_desligado_motivo TEXT NULL;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS sync_desligado_por    UUID NULL REFERENCES users(id) ON DELETE SET NULL;

COMMENT ON COLUMN companies.sync_desligado_em IS
  'ap-14: sincronizacao offline desligada para esta empresa desde (NULL = ligada). 423 SYNC_DISABLED.';
