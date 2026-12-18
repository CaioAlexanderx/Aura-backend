-- ============================================================
-- 516 — Lotes e validade (Perfumaria, fase 1, 18/12/2026)
--
-- Autorizacao do Caio (18/12/2026, repassada pela Nina). So acrescimos.
-- Regras: src/services/lotes.js. Vale para qualquer frente (farmacia, adega,
-- mercadinho); liga em pdv_settings.lote_validade e vem ligado sozinho so na
-- frente perfumaria.
--
-- stock_lots: um lote = produto, variante (apresentacao, se houver), codigo
-- do lote (opcional), validade (opcional; pelo menos um dos dois) e a
-- quantidade que resta.
--
-- O LOTE E UM DETALHE DO ESTOQUE, NUNCA OUTRA FONTE DE SALDO. O saldo
-- continua em products.stock_qty / product_variants.stock_qty. "Sem lote" =
-- max(saldo, 0) - soma dos lotes. Quando a soma passa do saldo (a venda, a
-- transferencia ou o ajuste baixaram o saldo e nao mexeram no lote), o
-- servidor acerta: tira o excesso dos lotes na ordem de saida
-- (lotes.acertarLotes), antes de toda leitura ou escrita de lote.
--
-- NENHUM GATILHO em products/product_variants (regra da 502: "Ninguem cria
-- outro gatilho de estoque em products/product_variants"). Nem nesta tabela.
--
-- company_id = a dona do produto (igual a products.company_id): o produto
-- compartilhado do grupo e uma linha so, e o lote dele tambem.
--
-- RLS ligado sem policy, igual as outras tabelas recentes: so o backend le
-- e grava (o papel do backend ignora RLS).
--
-- Idempotente. Ordem de deploy: esta migration ANTES do codigo (o runner
-- roda no preDeploy).
--
-- Caminho de volta (so depois de reverter o PR do backend; os lotes
-- gravados se perdem, o saldo nao muda):
--   DROP TABLE IF EXISTS stock_lots;
-- ============================================================

CREATE TABLE IF NOT EXISTS stock_lots (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id          UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id          UUID NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  lote                VARCHAR(40) NULL,
  validade            DATE NULL,
  quantidade          NUMERIC(12,3) NOT NULL CHECK (quantidade >= 0),
  quantidade_entrada  NUMERIC(12,3) NOT NULL,
  stock_movement_id   UUID NULL,
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  zerado_em           TIMESTAMPTZ NULL,
  CONSTRAINT chk_stock_lots_lote_ou_validade CHECK (lote IS NOT NULL OR validade IS NOT NULL)
);

COMMENT ON TABLE stock_lots IS
  'Lotes e validade (516). Detalhe do estoque, nunca fonte de saldo: o saldo e products/product_variants.stock_qty. Acerto em codigo (services/lotes.js), sem gatilho.';
COMMENT ON COLUMN stock_lots.company_id IS
  'Dona do produto (products.company_id), nao a loja que recebeu.';
COMMENT ON COLUMN stock_lots.quantidade IS
  'O que resta do lote. O acerto (services/lotes.js) tira daqui o que a venda/ajuste baixou do saldo.';
COMMENT ON COLUMN stock_lots.stock_movement_id IS
  'Movimento de entrada que criou o lote (stock_movements.id), quando houver.';
COMMENT ON COLUMN stock_lots.zerado_em IS
  'Quando a quantidade chegou a zero (venda acertada ou baixa).';

CREATE INDEX IF NOT EXISTS idx_stock_lots_company_validade
  ON stock_lots (company_id, validade)
  WHERE quantidade > 0;

CREATE INDEX IF NOT EXISTS idx_stock_lots_produto_variante
  ON stock_lots (product_id, variant_id)
  WHERE quantidade > 0;

ALTER TABLE stock_lots ENABLE ROW LEVEL SECURITY;
