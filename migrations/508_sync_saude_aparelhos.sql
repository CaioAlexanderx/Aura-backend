-- ============================================================
-- 508 — saúde de cada aparelho do modo offline (card ap-15, 16/12/2026).
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 1 ("Saúde do aparelho").
--
-- O painel Configurações › Aparelhos mostra, por computador: quantas vendas
-- estão esperando na fila dele, há quanto tempo ele sincronizou, a versão do
-- app, a validade da licença e quantas pendências/rejeições ele teve. A
-- versão e a licença já estavam em sync_devices (498); as contagens de
-- aplicadas/pendentes/rejeitadas saem de sync_ops (500). Faltava guardar:
--
--   ultimo_push_em      último POST /sync/push que deu certo
--   ultimo_pull_em      último GET /sync/pull ou /sync/snapshot que deu certo
--   fila_reportada      quantas operações o aparelho disse ter esperando na
--                       fila (campo opcional `fila` no push, `?fila=` no pull)
--   fila_reportada_em   quando ele disse
--   fila_mais_antiga_em hora da operação mais velha ainda na fila (opcional:
--                       `fila_desde` no push, `?fila_desde=` no pull)
--   ultimo_push_resumo  contagem por status do último lote (inclui `adiar`,
--                       que não fica em sync_ops)
--   ultimo_erro_code    code do último push recusado inteiro (SEQ_GAP,
--                       LOTE_INVALIDO...); ultimo_erro_em = quando
--
-- Aditiva: só colunas novas, todas NULL. Nada existente muda. Sem a 508 o
-- backend segue funcionando: a lista sai sem esses campos e o registro do
-- contato é ignorado (services/sync/saudeAparelhos.js trata 42703/42P01).
-- ============================================================

ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS ultimo_push_em     TIMESTAMPTZ;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS ultimo_pull_em     TIMESTAMPTZ;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS fila_reportada     INTEGER;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS fila_reportada_em  TIMESTAMPTZ;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS fila_mais_antiga_em TIMESTAMPTZ;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS ultimo_push_resumo JSONB;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS ultimo_erro_code   TEXT;
ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS ultimo_erro_em     TIMESTAMPTZ;

DO $$ BEGIN
  ALTER TABLE sync_devices ADD CONSTRAINT sync_devices_fila_reportada_chk CHECK (fila_reportada IS NULL OR fila_reportada >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Contagem por aparelho e status (painel de saúde). A PK de sync_ops começa
-- por company_id; este índice deixa o GROUP BY device_id, status barato.
CREATE INDEX IF NOT EXISTS sync_ops_saude_idx
  ON sync_ops (company_id, device_id, status, recebido_em);

COMMENT ON COLUMN sync_devices.fila_reportada IS
  'ap-15: operacoes esperando na fila do aparelho, como ele contou no ultimo push/pull. NULL = nunca contou.';
