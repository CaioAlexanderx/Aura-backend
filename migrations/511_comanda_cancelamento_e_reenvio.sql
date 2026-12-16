-- ============================================================
-- 511 — Comanda do Caixa: cancelar com motivo e autor, reenvio sem duplicar
-- (frente Adegas e Bares, fase 0, itens 2 e 3 — 16/12/2026)
--
-- (a) CANCELAR ITEM SEM APAGAR A LINHA. Ate aqui o DELETE da rota
--     /comandas/:number/items/:iid apagava o item sem rastro. Agora o item
--     fica, com quando (cancelled_at), quem (cancelled_by) e por que
--     (cancel_reason). cancelled_at NULL = item valendo. Toda leitura que
--     soma, lista para cobrar, fecha a comanda ou cobra em partes ignora o
--     item cancelado (routes/comandas.js e services/comandaSaleHooks.js).
--     So item pendente (sale_id NULL) pode ser cancelado: o ja cobrado
--     continua saindo pelo cancelamento da venda.
--
-- (b) CANCELAR A COMANDA tambem grava quem e por que. O "quando" e o
--     closed_at que a rota de cancelar ja gravava. Comanda cancelada pelo
--     sistema (venda cancelada com o numero ja reaberto, regra da 368) fica
--     com os dois NULL.
--
--     Motivo e opcional no banco: o app antigo (inclusive o do PC) cancela
--     sem motivo e o servidor aceita, gravando so o autor.
--
-- (c) REENVIO SEM DUPLICAR. O app manda uma chave (Idempotency-Key) por
--     envio de itens, a mesma em toda nova tentativa do mesmo envio.
--     pdv_comanda_envios guarda uma linha por chave, gravada na MESMA
--     transacao dos itens. A PK (company_id, idempotency_key) e a garantia
--     contra duas requisicoes simultaneas: a segunda espera a primeira e
--     cai no conflito (mesmo desenho de sync_ops, 500, e de
--     sales.idempotency_key, 390). conteudo_hash pega a mesma chave com
--     outros itens (409 IDEMPOTENCY_KEY_REUSED). Sem chave, nada muda.
--
-- "So gerente cancela" e chave de pdv_settings (jsonb,
-- comanda_cancel_manager_only), sem coluna nova.
--
-- Aditiva e idempotente. O backend pode subir antes: sem a 511 o DELETE
-- apaga como antes, o cancelamento nao grava motivo e o envio segue sem
-- idempotencia (as rotas sondam a coluna, cache de 60 s para o "nao existe").
-- ============================================================

ALTER TABLE pdv_comanda_items
  ADD COLUMN IF NOT EXISTS cancelled_at  TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS cancelled_by  UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(200) NULL;

COMMENT ON COLUMN pdv_comanda_items.cancelled_at IS
  'Item cancelado na comanda (511). NULL = valendo. Cancelado nao entra em total, cobranca nem venda.';
COMMENT ON COLUMN pdv_comanda_items.cancelled_by IS
  'Quem cancelou o item (511).';
COMMENT ON COLUMN pdv_comanda_items.cancel_reason IS
  'Motivo do cancelamento do item (511). NULL = app antigo, que cancela sem motivo.';

ALTER TABLE pdv_comandas
  ADD COLUMN IF NOT EXISTS cancelled_by  UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(200) NULL;

COMMENT ON COLUMN pdv_comandas.cancelled_by IS
  'Quem cancelou a comanda (511). O quando e closed_at. NULL em comanda cancelada pelo sistema.';
COMMENT ON COLUMN pdv_comandas.cancel_reason IS
  'Motivo do cancelamento da comanda (511). NULL = app antigo ou cancelada pelo sistema.';

CREATE TABLE IF NOT EXISTS pdv_comanda_envios (
  company_id       UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  idempotency_key  TEXT        NOT NULL,
  comanda_id       UUID        NOT NULL REFERENCES pdv_comandas(id) ON DELETE CASCADE,
  conteudo_hash    TEXT        NOT NULL,
  item_ids         UUID[]      NOT NULL DEFAULT '{}',
  opened           BOOLEAN     NOT NULL DEFAULT false,
  enviado_por      UUID        NULL REFERENCES users(id) ON DELETE SET NULL,
  criado_em        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_pdv_comanda_envios_comanda
  ON pdv_comanda_envios (comanda_id);

-- So o backend le e grava (o papel do backend ignora RLS); fora da API publica.
ALTER TABLE pdv_comanda_envios ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE pdv_comanda_envios IS
  'Envios de itens para a comanda (511). PK (company_id, idempotency_key) = reenvio sem duplicar.';
