-- ============================================================
-- 520 — Joias e semijoias, fase 0: a frente e a ficha da peca (18/12/2026)
--
-- Autorizacao do Caio (repassada pela Nina em 18/12/2026; regras em
-- regras-frentes-joias-mecanica.md). Contrato: joias-fase0-contrato.md.
-- Mockup: joias.html, tela 1. So acrescimos.
--
-- 1. Frente "Joias e semijoias" (companies.segment = 'joias'): entra nos dois
--    CHECKs, como a 'adega' entrou na 417 e a 'perfumaria' na 515. A lista
--    COMPLETA de frentes depois desta migration e:
--      varejo, matcon, otica, assistencia, studio, adega, perfumaria, joias, outro
--    (366 criou varejo/matcon/otica/assistencia/studio/outro; 417 trouxe
--    adega; 515 trouxe perfumaria; 516 a 519 nao mexem nestes CHECKs).
--    Quem mexer de novo nestes CHECKs (a Mecanica, 521) parte DESTA lista.
--    A frente nao liga modulo, plano nem menu (services/segment.js); os
--    primeiros passos sao os do varejo.
--
-- 2. product_joia: a ficha da peca, uma linha por produto. Tipo
--    (bijuteria/semijoia/joia), banho, pedra, cor e acabamento, peso em
--    gramas, modelo, fecho, colecao, prazo da garantia do banho (meses; a
--    fase 1 usa ao emitir a garantia) e o eixo da grade (aro, comprimento;
--    NULL = tamanho). Material e dimensoes NAO estao aqui: sao
--    products.material e products.medidas (305), que ja existem.
--    company_id = a dona do produto (products.company_id): o produto
--    compartilhado do grupo leva a ficha junto, como product_olfativo (518).
--    peso_g e proprio: products.weight_kg e NUMERIC(10,3) em kg e cortaria
--    3,2 g para 0,003.
--
-- Por que tabela propria: nenhum SELECT existente muda (catalogo, venda,
-- GET de produtos). So a rota /joia le daqui. NENHUM gatilho e nenhuma
-- coluna nova em products ou product_variants. Nenhuma linha existente muda.
-- O CHECK novo aceita tudo o que o antigo aceitava. Idempotente: DROP IF
-- EXISTS + ADD (com a tolerancia a duplicate_object da 366/417/515) e
-- CREATE ... IF NOT EXISTS.
--
-- Ordem de deploy: esta migration ANTES do codigo. Sem ela, a rota /joia
-- responde 503 (42P01) e nada mais e afetado.
--
-- Caminho de volta (so depois de reverter o PR do backend e SE nenhuma
-- empresa tiver gravado 'joias' — senao o ADD falha, e e o que se quer):
--   SELECT count(*) FROM companies WHERE segment = 'joias' OR segment_suggested = 'joias';  -- tem de dar 0
--   ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment;
--   ALTER TABLE companies ADD CONSTRAINT chk_companies_segment
--     CHECK (segment IS NULL OR segment IN ('varejo','matcon','otica','assistencia','studio','adega','perfumaria','outro'));
--   ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment_suggested;
--   ALTER TABLE companies ADD CONSTRAINT chk_companies_segment_suggested
--     CHECK (segment_suggested IS NULL OR segment_suggested IN ('varejo','matcon','otica','assistencia','studio','adega','perfumaria','outro'));
--   DROP TABLE IF EXISTS product_joia;  -- perde as fichas gravadas
-- ============================================================

ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment;

DO $$
BEGIN
  ALTER TABLE companies
    ADD CONSTRAINT chk_companies_segment
    CHECK (segment IS NULL OR segment IN ('varejo','matcon','otica','assistencia','studio','adega','perfumaria','joias','outro'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE companies DROP CONSTRAINT IF EXISTS chk_companies_segment_suggested;

DO $$
BEGIN
  ALTER TABLE companies
    ADD CONSTRAINT chk_companies_segment_suggested
    CHECK (segment_suggested IS NULL OR segment_suggested IN ('varejo','matcon','otica','assistencia','studio','adega','perfumaria','joias','outro'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN companies.segment IS
  'Frente principal da empresa (varejo|matcon|otica|assistencia|studio|adega|perfumaria|joias|outro). NULL = legado, comportamento anterior. Ver services/segment.js.';

CREATE TABLE IF NOT EXISTS product_joia (
  product_id            UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  company_id            UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  tipo                  VARCHAR(10) NULL
                        CHECK (tipo IS NULL OR tipo IN ('bijuteria', 'semijoia', 'joia')),
  banho                 VARCHAR(40) NULL,
  pedra                 VARCHAR(80) NULL,
  acabamento            VARCHAR(80) NULL,
  peso_g                NUMERIC(8,2) NULL CHECK (peso_g IS NULL OR peso_g > 0),
  modelo                VARCHAR(60) NULL,
  fecho                 VARCHAR(60) NULL,
  colecao               VARCHAR(60) NULL,
  garantia_banho_meses  SMALLINT NULL
                        CHECK (garantia_banho_meses IS NULL OR (garantia_banho_meses >= 0 AND garantia_banho_meses <= 120)),
  grade_eixo            VARCHAR(12) NULL
                        CHECK (grade_eixo IS NULL OR grade_eixo IN ('aro', 'comprimento')),
  atualizado_em         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_por        UUID NULL
);

CREATE INDEX IF NOT EXISTS idx_product_joia_company
  ON product_joia (company_id);

COMMENT ON TABLE product_joia IS
  'Ficha da peca (Joias fase 0, 520): tipo, banho, pedra, acabamento, peso em gramas, modelo, fecho, colecao, garantia do banho (meses) e eixo da grade. Uma por produto. Material e dimensoes ficam em products.material/medidas. Escrita so pela API (services/joia.js).';

-- So o backend le e grava (o papel do backend ignora RLS); fora da API publica.
ALTER TABLE product_joia ENABLE ROW LEVEL SECURITY;
