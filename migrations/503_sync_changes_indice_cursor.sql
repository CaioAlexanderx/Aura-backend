-- ============================================================
-- 503 — sync_changes: indice do cursor seguro (ap-08b)
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, secao 4 ("Cursor seguro").
--
-- O pull le sync_changes em ordem (xid, seq) da empresa, so ate a menor
-- transacao aberta (pg_snapshot_xmin). seq sozinho pula linha de transacao
-- atrasada; ver src/services/sync/cursor.js. Este indice atende
--   WHERE company_id = $1 AND (xid, seq) > ($2, $3) ORDER BY xid, seq
-- Aditiva e idempotente. O indice (company_id, seq) da 496 fica.
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_sync_changes_company_xid_seq
  ON sync_changes (company_id, xid, seq);
