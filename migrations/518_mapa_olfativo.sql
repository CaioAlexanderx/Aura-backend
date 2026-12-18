-- ============================================================
-- 518 — Perfumaria, fase 4: mapa olfativo e preferencias (18/12/2026)
--
-- Ordem da Nina (18/12/2026): fases 4, 5 e 6 em PRs pequenos. So acrescimos.
-- Contrato: perfumaria-fase4-contrato.md. Mockup: perfumaria.html, tela 1,
-- painel "Acordes".
--
-- 1. product_olfativo: a ficha olfativa da LINHA (o produto), uma linha por
--    produto. Vale para todas as apresentacoes (variantes). Familia, notas de
--    saida/coracao/fundo, fixacao, projecao, ocasioes e classificacao, em
--    listas fixas (services/olfativo.js; as notas sao texto livre curto).
--    company_id = a dona do produto (products.company_id). O produto
--    compartilhado do grupo leva a ficha junto: quem ve o produto ve a ficha.
--
-- 2. customer_preferencias_olfativas: do que o cliente gosta. Uma linha por
--    cliente: familias e notas de que gosta e de que nao gosta, tamanho
--    preferido (ml) e uma observacao curta. company_id = a loja do cadastro
--    do cliente (customers.company_id); o cliente e do dono (owner-scope),
--    entao a preferencia vale em todas as lojas do mesmo dono.
--
-- Por que tabelas proprias e nao colunas em products/customers: nenhum
-- SELECT existente muda (catalogo, venda, GET de produtos e de clientes
-- ficam iguais; os mocks por regex dos testes tambem). So a loja que usa a
-- funcao (frente perfumaria, no app) le daqui.
--
-- NENHUM gatilho em products ou product_variants (regra da 502) e nenhuma
-- coluna nova nelas. Nenhuma linha existente muda. Idempotente (IF NOT
-- EXISTS; CHECKs dentro do CREATE TABLE).
--
-- Ordem de deploy: esta migration ANTES do codigo. Sem ela, as rotas novas
-- respondem 503 (42P01) e nada mais e afetado.
--
-- Caminho de volta (so depois de reverter o PR do backend; perde as fichas
-- e as preferencias gravadas):
--   DROP TABLE IF EXISTS customer_preferencias_olfativas;
--   DROP TABLE IF EXISTS product_olfativo;
-- ============================================================

CREATE TABLE IF NOT EXISTS product_olfativo (
  product_id      UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  familia         VARCHAR(12) NULL
                  CHECK (familia IS NULL OR familia IN (
                    'amadeirado', 'floral', 'oriental', 'citrico', 'frutado',
                    'aromatico', 'chipre', 'aquatico', 'gourmand', 'verde')),
  notas_saida     TEXT[] NOT NULL DEFAULT '{}',
  notas_coracao   TEXT[] NOT NULL DEFAULT '{}',
  notas_fundo     TEXT[] NOT NULL DEFAULT '{}',
  fixacao         VARCHAR(6) NULL CHECK (fixacao IS NULL OR fixacao IN ('curta', 'media', 'longa')),
  projecao        VARCHAR(6) NULL CHECK (projecao IS NULL OR projecao IN ('leve', 'media', 'forte')),
  ocasioes        TEXT[] NOT NULL DEFAULT '{}',
  classificacao   VARCHAR(10) NULL CHECK (classificacao IS NULL OR classificacao IN ('masculino', 'feminino', 'unissex')),
  atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_por  UUID NULL
);

CREATE INDEX IF NOT EXISTS idx_product_olfativo_company_familia
  ON product_olfativo (company_id, familia);

COMMENT ON TABLE product_olfativo IS
  'Ficha olfativa da linha (Perfumaria fase 4, 518): familia, notas, fixacao, projecao, ocasioes e classificacao. Uma por produto; vale para todas as apresentacoes. Escrita so pela API (services/olfativo.js).';

-- So o backend le e grava (o papel do backend ignora RLS); fora da API publica.
ALTER TABLE product_olfativo ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS customer_preferencias_olfativas (
  customer_id     UUID PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  gosta_familias  TEXT[] NOT NULL DEFAULT '{}',
  evita_familias  TEXT[] NOT NULL DEFAULT '{}',
  gosta_notas     TEXT[] NOT NULL DEFAULT '{}',
  evita_notas     TEXT[] NOT NULL DEFAULT '{}',
  tamanho_ml      INT NULL CHECK (tamanho_ml IS NULL OR (tamanho_ml >= 1 AND tamanho_ml <= 1000)),
  observacao      VARCHAR(200) NULL,
  atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_por  UUID NULL
);

CREATE INDEX IF NOT EXISTS idx_customer_pref_olfativas_company
  ON customer_preferencias_olfativas (company_id);

COMMENT ON TABLE customer_preferencias_olfativas IS
  'Do que o cliente gosta em perfume (Perfumaria fase 4, 518): familias e notas de que gosta e nao gosta, tamanho preferido (ml) e observacao. Uma por cliente; vale nas lojas do mesmo dono. Escrita so pela API (services/olfativo.js).';

ALTER TABLE customer_preferencias_olfativas ENABLE ROW LEVEL SECURITY;
