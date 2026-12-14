-- ============================================================
-- 504 — Limpeza da sync_changes: marca do que já foi apagado, por empresa
--
-- A lista de mudanças (sync_changes, 496/502) cresce uma linha por item
-- vendido, produto editado etc. O job src/jobs/syncChangesLimpezaJob.js
-- apaga as linhas mais velhas que a retenção (padrão 30 dias, sempre acima
-- dos 7 dias da licença offline) e grava aqui, por empresa, a maior posição
-- (xid, seq) apagada. Um aparelho (ou o Marketplaces) com cursor ANTES dessa
-- posição perdeu mudanças: o pull responde 410 CURSOR_EXPIRED e ele refaz o
-- snapshot (contrato, seção 4).
--
-- Aditiva e idempotente. Sem a tabela, o job não roda e o pull não confere
-- (código defensivo para 42P01).
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_changes_poda (
  company_id  UUID PRIMARY KEY,
  xid         XID8   NOT NULL,
  seq         BIGINT NOT NULL,
  podado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Só o backend lê e grava (o papel do backend ignora RLS); fora da API pública.
ALTER TABLE sync_changes_poda ENABLE ROW LEVEL SECURITY;
