-- ============================================================
-- 533 — Chave de repetição na sangria e no suprimento (ap-36b, 23/12/2026)
--
-- No app para PC, a sangria online que estoura o prazo (o servidor gravou,
-- a resposta se perdeu) ia para a fila e subia de novo: a mesma retirada
-- contava duas vezes no fechamento. Agora a tentativa leva uma chave
-- (Idempotency-Key no POST /caixa/movimentos e chave_online na
-- caixa.sangria / caixa.suprimento da fila) e o servidor grava uma vez só.
--
--   caixa_movimentos.chave: UUID da tentativa; NULL nos movimentos de
--       antes e em quem não manda chave (navegador antigo).
--   Índice único (company_id, chave) só onde há chave.
--
-- Nenhuma linha existente muda. Idempotente.
-- Caminho de volta (depois de reverter o PR):
--   DROP INDEX IF EXISTS uq_caixa_movimentos_chave;
--   ALTER TABLE caixa_movimentos DROP COLUMN IF EXISTS chave;
-- ============================================================

ALTER TABLE caixa_movimentos ADD COLUMN IF NOT EXISTS chave UUID;

CREATE UNIQUE INDEX IF NOT EXISTS uq_caixa_movimentos_chave
  ON caixa_movimentos (company_id, chave)
  WHERE chave IS NOT NULL;
