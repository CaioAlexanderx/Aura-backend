-- ============================================================
-- 515 — Perfumaria, fase 0: a frente e as apresentacoes (17/12/2026)
--
-- Autorizacao do Caio (repassada pela Nina em 17/12/2026). So acrescimos.
--
-- 1. Frente "Perfumaria" (companies.segment = 'perfumaria'): entra nos dois
--    CHECKs, como a 'adega' entrou na 417. A lista abaixo e a da 417 mais
--    'perfumaria'. A frente nao liga modulo, plano nem menu
--    (services/segment.js); os primeiros passos sao os do varejo.
--
-- 2. Apresentacao (a variante do perfume, por exemplo "Eau de Parfum ·
--    100 ml") ganha:
--    - product_variants.cost_override NUMERIC(12,2) NULL: o custo proprio
--      da apresentacao. NULL = usa products.cost_price, como sempre. A
--      venda grava sale_items.unit_cost = COALESCE(v.cost_override,
--      p.cost_price).
--    - product_variants.nao_vende BOOLEAN NOT NULL DEFAULT false: o tester.
--      Tem estoque (o frasco aberto), mas o Caixa, a venda no servidor e a
--      loja on-line nao vendem (409 APRESENTACAO_NAO_VENDE). O DEFAULT
--      false deixa toda variante existente como esta.
--
-- Nenhuma linha muda de valor. O CHECK novo aceita tudo o que o antigo
-- aceitava. Idempotente: DROP IF EXISTS + ADD (com a tolerancia a
-- duplicate_object da 366/417) e ADD COLUMN IF NOT EXISTS.
--
-- Ordem de deploy: esta migration ANTES do codigo (o runner roda no
-- preDeploy). O codigo novo le v.cost_override e v.nao_vende na venda.
--
-- Caminho de volta (so depois de reverter o PR do backend e SE nenhuma
-- empresa tiver gravado 'perfumaria' — senao o ADD falha, e e o que se quer):
--   SELECT count(*) FROM companies WHERE segment = 'perfumaria' OR segment_suggested = 'perfumaria';  -- tem de dar 0
--   ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment;
--   ALTER TABLE companies ADD CONSTRAINT chk_companies_segment
--     CHECK (segment IS NULL OR segment IN ('varejo','matcon','otica','assistencia','studio','adega','outro'));
--   ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment_suggested;
--   ALTER TABLE companies ADD CONSTRAINT chk_companies_segment_suggested
--     CHECK (segment_suggested IS NULL OR segment_suggested IN ('varejo','matcon','otica','assistencia','studio','adega','outro'));
--   -- As colunas so saem se nenhuma apresentacao tiver custo proprio ou tester
--   -- gravado (senao o dado da lojista se perde):
--   SELECT count(*) FROM product_variants WHERE cost_override IS NOT NULL OR nao_vende;  -- tem de dar 0
--   ALTER TABLE product_variants DROP COLUMN IF EXISTS cost_override;
--   ALTER TABLE product_variants DROP COLUMN IF EXISTS nao_vende;
-- ============================================================

ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment;

DO $$
BEGIN
  ALTER TABLE companies
    ADD CONSTRAINT chk_companies_segment
    CHECK (segment IS NULL OR segment IN ('varejo','matcon','otica','assistencia','studio','adega','perfumaria','outro'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment_suggested;

DO $$
BEGIN
  ALTER TABLE companies
    ADD CONSTRAINT chk_companies_segment_suggested
    CHECK (segment_suggested IS NULL OR segment_suggested IN ('varejo','matcon','otica','assistencia','studio','adega','perfumaria','outro'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN companies.segment IS
  'Frente principal da empresa (varejo|matcon|otica|assistencia|studio|adega|perfumaria|outro). NULL = legado, comportamento anterior. Ver services/segment.js.';

ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS cost_override NUMERIC(12,2) NULL;
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS nao_vende BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN product_variants.cost_override IS
  'Custo proprio da variante (apresentacao da perfumaria). NULL = usa products.cost_price. A venda grava COALESCE(cost_override, cost_price) em sale_items.unit_cost.';
COMMENT ON COLUMN product_variants.nao_vende IS
  'Tester: tem estoque, mas nao e vendido (Caixa, venda no servidor e loja on-line). A venda responde 409 APRESENTACAO_NAO_VENDE.';
