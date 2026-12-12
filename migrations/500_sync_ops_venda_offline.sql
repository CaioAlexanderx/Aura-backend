-- ============================================================
-- 500 — sync_ops: operações que o aparelho do modo offline subiu pelo
-- POST /companies/:id/sync/push. Card ap-12a do plano Apps Aura (12/12/2026).
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seções 2 e 3 (venda.criar).
--
-- Aditiva: tabela nova, colunas novas (todas NULL) e índices. Nada existente
-- muda e a venda online não lê nenhuma coluna daqui.
--
--   sync_ops            uma linha por op_id concluído (aplicada, pendente ou
--                       rejeitada). É a idempotência do push: reenviar o mesmo
--                       op_id devolve o mesmo resultado sem gravar de novo.
--                       conteudo_hash pega o mesmo op_id com conteúdo
--                       diferente (OP_ID_REUSED). A operação crua só fica
--                       guardada quando é rejeitada (para o suporte).
--   sync_sessoes_caixa  sessão local do aparelho (sessao_local_id) → sessão do
--                       caixa no servidor. Quem preenche é o caixa.abrir
--                       (ap-13b); a venda offline (ap-12a) só lê.
--   sync_devices.ultimo_seq  maior device_seq já concluído (409 SEQ_GAP).
--   sales.feito_em      hora real da venda no aparelho (com fuso); created_at
--                       recebe o mesmo valor. NULL = venda online.
--   sales.sync_device_id    aparelho que mandou a venda. NULL = venda online.
--
-- Revisão dupla (NÚCLEO). Aplicar antes do deploy do backend: sem a 500 o
-- /sync/push responde 503 SYNC_NAO_PRONTO e o aparelho guarda a fila.
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_ops (
  company_id       UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  op_id            UUID        NOT NULL,
  device_id        TEXT        NOT NULL REFERENCES sync_devices(id),
  device_seq       BIGINT      NOT NULL CHECK (device_seq > 0),
  tipo             TEXT        NOT NULL,
  status           TEXT        NOT NULL CHECK (status IN ('aplicada', 'pendente', 'rejeitada')),
  server_id        UUID,
  conteudo_hash    TEXT        NOT NULL,
  feito_em         TIMESTAMPTZ,
  sessao_local_id  TEXT,
  user_id          UUID,
  enviado_por      UUID        REFERENCES users(id) ON DELETE SET NULL,
  pendencias       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  erro             JSONB,
  op_crua          JSONB,
  recebido_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, op_id)
);

CREATE INDEX IF NOT EXISTS sync_ops_device_idx
  ON sync_ops (device_id, device_seq DESC);

-- Mesmo sale_id por dois op_id diferentes: acha a venda já gravada.
CREATE INDEX IF NOT EXISTS sync_ops_server_id_idx
  ON sync_ops (company_id, server_id) WHERE server_id IS NOT NULL;

COMMENT ON TABLE sync_ops IS
  'Operacoes do modo offline ja concluidas (ap-12a). PK (company_id, op_id) = idempotencia do /sync/push.';

CREATE TABLE IF NOT EXISTS sync_sessoes_caixa (
  company_id       UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sessao_local_id  TEXT        NOT NULL,
  sessao_id        UUID        NOT NULL REFERENCES caixa_sessoes(id) ON DELETE CASCADE,
  device_id        TEXT        REFERENCES sync_devices(id),
  criado_em        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, sessao_local_id)
);

COMMENT ON TABLE sync_sessoes_caixa IS
  'Sessao de caixa do aparelho (sessao_local_id) -> caixa_sessoes. Preenchida pelo caixa.abrir (ap-13b).';

ALTER TABLE sync_devices ADD COLUMN IF NOT EXISTS ultimo_seq BIGINT;

ALTER TABLE sales ADD COLUMN IF NOT EXISTS feito_em TIMESTAMPTZ;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS sync_device_id TEXT;

CREATE INDEX IF NOT EXISTS idx_sales_sync_device
  ON sales (sync_device_id, created_at DESC) WHERE sync_device_id IS NOT NULL;
