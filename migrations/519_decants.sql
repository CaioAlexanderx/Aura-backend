-- ============================================================
-- 519 — Perfumaria, fase 3: decants (fracionamento) (18/12/2026)
--
-- NAO LIBERAR ANTES DE 01/01/2027 (parecer da Celia, 18/12/2026, item 6).
-- So tabelas novas: nada aqui liga decant em loja nenhuma. A funcao so
-- funciona com pdv_settings.decants = true (ausente = DESLIGADO), aceite
-- vigente, frente perfumaria, plano Negocio e data >= 01/01/2027
-- (services/decants.js).
--
-- 1. decant_aceites: o aceite da loja ao texto "Antes de fracionar"
--    (RDC Anvisa 108/2005), com a versao do texto, quem e quando. Uma linha
--    por loja e versao. Texto novo = versao nova = pede de novo. Sem rota de
--    apagar: e a prova de que a Aura informou.
--
-- 2. decants: o produto decant (um produto da loja, preco digitado pela
--    lojista, unidade UN, sem codigo de barras) ligado ao frasco de origem
--    (produto ou apresentacao) e aos ml. Embalagem (frasco vazio) opcional:
--    insumo que sai do estoque a cada decant. loja_online nasce false.
--
-- 3. decant_frascos: o frasco aberto para fracionar. Sai 1 do estoque da
--    apresentacao de origem, de UM lote (lote e validade obrigatorios: o
--    decant herda os dois, RDC 108 item 5.4). ml_restante desce a cada venda
--    de decant. Encerrar grava a sobra como perda.
--
-- 4. decant_fracionamentos: o REGISTRO de cada fracionamento (RDC 108,
--    rastreamento): decant, frasco, lote, validade, ml, quantidade, custo,
--    venda, quem e quando. Nao se apaga: o cancelamento da venda so marca
--    venda_cancelada_em. situacao 'sem_frasco' = venda offline que chegou
--    sem frasco aberto (pendencia para a loja conferir).
--
-- NENHUMA coluna nova e NENHUM gatilho em products ou product_variants
-- (regra da 502): nenhum SELECT existente muda.
-- RLS ligado (so o backend le e grava). Idempotente (IF NOT EXISTS).
--
-- Caminho de volta (so depois de reverter o PR do backend; perde o
-- registro dos fracionamentos e os aceites, que a RDC 108 pede guardados —
-- exportar antes):
--   DROP TABLE IF EXISTS decant_fracionamentos;
--   DROP TABLE IF EXISTS decant_frascos;
--   DROP TABLE IF EXISTS decants;
--   DROP TABLE IF EXISTS decant_aceites;
-- Os produtos decant criados ficam como produtos comuns (sem estoque).
-- ============================================================

CREATE TABLE IF NOT EXISTS decant_aceites (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  versao      VARCHAR(20) NOT NULL,
  aceito_por  UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  aceito_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_decant_aceites_loja_versao ON decant_aceites (company_id, versao);

COMMENT ON TABLE decant_aceites IS
  'Aceite da loja ao texto "Antes de fracionar" (519), por versao do texto. Sem rota de apagar. Ver services/decants.js.';

ALTER TABLE decant_aceites ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS decants (
  product_id            UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  company_id            UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  origem_product_id     UUID NOT NULL REFERENCES products(id),
  origem_variant_id     UUID NULL REFERENCES product_variants(id),
  ml                    NUMERIC(8,2) NOT NULL CHECK (ml > 0 AND ml <= 1000),
  embalagem_product_id  UUID NULL REFERENCES products(id) ON DELETE SET NULL,
  embalagem_variant_id  UUID NULL REFERENCES product_variants(id) ON DELETE SET NULL,
  loja_online           BOOLEAN NOT NULL DEFAULT false,
  criado_por            UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  criado_em             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_decants_company ON decants (company_id);
CREATE INDEX IF NOT EXISTS idx_decants_origem ON decants (origem_product_id, origem_variant_id);

COMMENT ON TABLE decants IS
  'Produto decant (519): o frasco de origem (produto/apresentacao), os ml e a embalagem (insumo). Sem estoque proprio: a venda fraciona de um frasco aberto.';

ALTER TABLE decants ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS decant_frascos (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id      UUID NOT NULL REFERENCES products(id),
  variant_id      UUID NULL REFERENCES product_variants(id),
  stock_lot_id    UUID NULL REFERENCES stock_lots(id) ON DELETE SET NULL,
  lote            VARCHAR(40) NOT NULL,
  validade        DATE NOT NULL,
  ml_total        NUMERIC(8,2) NOT NULL CHECK (ml_total > 0),
  perda_ml        NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (perda_ml >= 0),
  ml_restante     NUMERIC(8,2) NOT NULL CHECK (ml_restante >= 0),
  custo           NUMERIC(12,2) NOT NULL DEFAULT 0,
  aberto_por      UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  aberto_em       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  encerrado_por   UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  encerrado_em    TIMESTAMPTZ NULL,
  motivo          VARCHAR(20) NULL,
  observacao      VARCHAR(200) NULL,
  perda_final_ml  NUMERIC(8,2) NULL,
  CHECK (perda_ml < ml_total)
);

CREATE INDEX IF NOT EXISTS idx_decant_frascos_abertos
  ON decant_frascos (company_id, product_id, variant_id) WHERE encerrado_em IS NULL;

COMMENT ON TABLE decant_frascos IS
  'Frasco aberto para fracionar (519). Um lote por frasco; lote e validade obrigatorios (o decant herda). ml_restante = o que ainda da para fracionar.';

ALTER TABLE decant_frascos ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS decant_fracionamentos (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  decant_product_id   UUID NULL REFERENCES products(id) ON DELETE SET NULL,
  decant_nome         TEXT NOT NULL,
  frasco_id           UUID NULL REFERENCES decant_frascos(id) ON DELETE SET NULL,
  origem_product_id   UUID NULL REFERENCES products(id) ON DELETE SET NULL,
  origem_variant_id   UUID NULL REFERENCES product_variants(id) ON DELETE SET NULL,
  origem_nome         TEXT NULL,
  lote                VARCHAR(40) NULL,
  validade            DATE NULL,
  ml                  NUMERIC(8,2) NOT NULL,
  quantidade          INT NOT NULL CHECK (quantidade > 0),
  custo_unitario      NUMERIC(12,2) NULL,
  sale_id             UUID NULL REFERENCES sales(id) ON DELETE SET NULL,
  sale_item_id        UUID NULL REFERENCES sale_items(id) ON DELETE SET NULL,
  situacao            VARCHAR(12) NOT NULL DEFAULT 'feito' CHECK (situacao IN ('feito', 'sem_frasco')),
  feito_por           UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  feito_em            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  venda_cancelada_em  TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_decant_fracionamentos_loja ON decant_fracionamentos (company_id, feito_em DESC);
CREATE INDEX IF NOT EXISTS idx_decant_fracionamentos_venda ON decant_fracionamentos (sale_id);
CREATE INDEX IF NOT EXISTS idx_decant_fracionamentos_frasco ON decant_fracionamentos (frasco_id);

COMMENT ON TABLE decant_fracionamentos IS
  'Registro permanente de cada fracionamento (519, RDC 108/2005): quem, quando, qual frasco e lote, quantos decants e de quantos ml. Nao se apaga; cancelar a venda so marca venda_cancelada_em.';

ALTER TABLE decant_fracionamentos ENABLE ROW LEVEL SECURITY;
