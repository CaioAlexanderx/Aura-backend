-- ============================================================
-- 524 — Mecanica e Autopecas, fase 2: em que carro a peca serve (18/12/2026)
--
-- Autorizacao do Caio (repassada pela Nina em 18/12/2026). So acrescimos.
-- Contrato: mecanica-autopecas-16-12/mecanica-fase2-contrato.md. Mockup:
-- index.html, telas 4 e 5.
--
-- 1. peca_aplicacoes: a peca (produto) e os veiculos em que ela serve. Uma
--    linha por aplicacao: montadora, modelo (NULL = todos da montadora),
--    faixa de ano-modelo (lado NULL = sem limite) e motores ({'1.0','1.6'};
--    vazio = qualquer motor). montadora_id NULL = "Serve em qualquer carro"
--    (no maximo uma por peca, e sem os outros campos). company_id = a dona
--    do produto (products.company_id): o produto compartilhado do grupo
--    leva as aplicacoes junto. import_batch_id = a linha veio da planilha
--    (o desfazer apaga so aquele lote).
--
-- 2. peca_codigos: codigo original da montadora e similares que acham a
--    peca na busca. chave = so letras e digitos, maiusculas
--    ("5U0 698 151" e "5U0698151" sao o mesmo codigo). ordem = a ordem em
--    que a loja digitou (a ficha mostra igual).
--
-- Quem diz em que carro a peca serve e a loja. A Aura nao traz base pronta
-- e nunca trava venda: a conferencia "serve neste carro?" devolve aviso.
--
-- NENHUM gatilho e nenhuma coluna em products/product_variants (regra da
-- 502): GET /products, o bipe e a venda nao mudam. Nenhuma linha existente
-- muda. Idempotente (IF NOT EXISTS; CHECKs dentro do CREATE TABLE).
--
-- Ordem de deploy: 523 e 524 ANTES do codigo. Sem elas, as rotas
-- /aplicacoes respondem vazio no GET e 503 na escrita.
--
-- Caminho de volta (so depois de reverter o PR do backend; perde o que as
-- lojas marcaram):
--   SELECT count(*) FROM peca_aplicacoes; SELECT count(*) FROM peca_codigos;
--   DROP TABLE IF EXISTS peca_codigos;
--   DROP TABLE IF EXISTS peca_aplicacoes;
-- ============================================================

CREATE TABLE IF NOT EXISTS peca_aplicacoes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id      UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  montadora_id    UUID NULL REFERENCES montadoras(id),
  modelo_id       UUID NULL REFERENCES veiculo_modelos(id),
  ano_de          SMALLINT NULL CHECK (ano_de BETWEEN 1900 AND 2100),
  ano_ate         SMALLINT NULL CHECK (ano_ate BETWEEN 1900 AND 2100),
  motores         TEXT[] NOT NULL DEFAULT '{}',
  observacao      TEXT NULL CHECK (observacao IS NULL OR length(observacao) <= 120),
  import_batch_id UUID NULL,
  criado_por      UUID NULL,
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ano_de IS NULL OR ano_ate IS NULL OR ano_de <= ano_ate),
  CHECK (montadora_id IS NOT NULL
         OR (modelo_id IS NULL AND ano_de IS NULL AND ano_ate IS NULL AND motores = '{}'))
);

CREATE INDEX IF NOT EXISTS idx_peca_aplicacoes_produto ON peca_aplicacoes (product_id);
CREATE INDEX IF NOT EXISTS idx_peca_aplicacoes_carro
  ON peca_aplicacoes (montadora_id, modelo_id) WHERE montadora_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_peca_qualquer_carro
  ON peca_aplicacoes (product_id) WHERE montadora_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_peca_aplicacoes_lote
  ON peca_aplicacoes (import_batch_id) WHERE import_batch_id IS NOT NULL;

COMMENT ON TABLE peca_aplicacoes IS
  'Em que veiculos a peca serve (524). montadora_id NULL = serve em qualquer carro. company_id = dona do produto. Escrita so pela API (services/aplicacoes.js).';

CREATE TABLE IF NOT EXISTS peca_codigos (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  tipo       VARCHAR(8) NOT NULL CHECK (tipo IN ('original', 'similar')),
  codigo     TEXT NOT NULL CHECK (length(btrim(codigo)) BETWEEN 1 AND 40),
  chave      TEXT NOT NULL,
  ordem      SMALLINT NOT NULL DEFAULT 0,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_peca_codigos ON peca_codigos (product_id, chave);
CREATE INDEX IF NOT EXISTS idx_peca_codigos_chave ON peca_codigos (company_id, chave);

COMMENT ON TABLE peca_codigos IS
  'Codigo original da montadora e similares da peca (524). chave = letras e digitos em maiusculas. Acham a peca na busca do Estoque e do Caixa.';

ALTER TABLE peca_aplicacoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE peca_codigos ENABLE ROW LEVEL SECURITY;
