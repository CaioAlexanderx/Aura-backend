-- ============================================================
-- 510 — sync_ops: "Conferido" da tela Para conferir (ap-34, 16/12/2026).
--
-- A venda offline que chegou com pendência (status 'pendente') ou que o
-- servidor não pôde gravar ('rejeitada') aparece na tela Para conferir até
-- alguém marcar como conferida. Quem pode: dono, admin ou quem tem a
-- permissão Estoque (decisão do mockup v2 aprovado). Rota:
-- src/routes/syncPendencias.js; regras: src/services/sync/pendencias.js.
--
--   sync_ops.conferido_em   quando foi marcada (NULL = aberta)
--   sync_ops.conferido_por  quem marcou (NULL se a pessoa saiu da conta)
--
-- Aditiva e idempotente: só colunas novas (NULL) e um índice parcial para a
-- lista das abertas. Nada existente muda; o /sync/push não lê nem grava aqui.
-- Sem esta migration a tela lista as pendências como abertas e o "Conferido"
-- responde 503 MIGRATION_PENDENTE (código defensivo 42703 no serviço).
-- ============================================================

ALTER TABLE sync_ops ADD COLUMN IF NOT EXISTS conferido_em TIMESTAMPTZ;
ALTER TABLE sync_ops ADD COLUMN IF NOT EXISTS conferido_por UUID;

DO $$ BEGIN
  ALTER TABLE sync_ops
    ADD CONSTRAINT sync_ops_conferido_por_fkey
    FOREIGN KEY (conferido_por) REFERENCES users(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Abertas por empresa, da mais nova para a mais velha (a tela e o contador do menu).
CREATE INDEX IF NOT EXISTS sync_ops_para_conferir_idx
  ON sync_ops (company_id, recebido_em DESC)
  WHERE status IN ('pendente', 'rejeitada') AND conferido_em IS NULL;

COMMENT ON COLUMN sync_ops.conferido_em IS
  'ap-34: quando a pendencia da operacao foi marcada como conferida (NULL = aberta na tela Para conferir).';
COMMENT ON COLUMN sync_ops.conferido_por IS
  'ap-34: quem marcou como conferida (dono, admin ou permissao Estoque).';
