-- ============================================================
-- 512 — Salão: mesas, rodadas, juntar comanda e couvert por pessoa
-- (frente Adegas e Bares, fase 1, 16/12/2026)
--
-- (a) MESAS DA LOJA (pdv_mesas). O numero e o da placa da mesa (1..999),
--     unico entre as ATIVAS: tirar a mesa do salao desativa (ativa = false)
--     e o numero fica livre para outra. Mesa sem comanda aberta = livre.
--     Nada aqui e por grupo: cada loja (company_id) tem as suas.
--
-- (b) COMANDA NA MESA. pdv_comandas.mesa_id NULL = comanda no balcao (igual
--     a hoje). Uma mesa pode ter varias comandas abertas; a venda continua
--     com UM comanda_id (cobrar a mesa inteira = juntar as comandas antes).
--     `pessoas` e quantos estao na comanda (1..99).
--
-- (c) COUVERT POR PESSOA, campo da comanda: valor por pessoa
--     (couvert_unit) x pessoas (couvert_pessoas). Mudar um couvert que ja
--     existia exige motivo (couvert_motivo) e grava quem mudou
--     (couvert_por). Nao e produto nem estoque: na cobranca o app poe uma
--     linha sem produto no carrinho, como a do 10%.
--     couvert_sale_id = a venda que cobrou o couvert (o gancho da venda
--     reconhece a linha "Couvert artistico..."). Com ele preenchido o
--     couvert nao e cobrado de novo nem ajustado; cancelar a venda zera.
--
-- (d) JUNTAR COMANDA. A origem fica 'cancelled' com merged_into = a comanda
--     que recebeu os itens (o motivo e o autor vao no cancel_reason e no
--     cancelled_by da 511).
--
-- (e) RODADA (pdv_comanda_items.rodada): cada envio de itens para a comanda
--     e uma rodada (maior rodada da comanda + 1). NULL = item lancado antes
--     desta migration.
--
-- RLS ligado sem policy, igual as outras tabelas do Caixa: so o backend le
-- e grava (o papel do backend ignora RLS).
--
-- Aditiva e idempotente. O backend pode subir antes: sem a 512 as rotas
-- novas respondem 503 SALAO_UNAVAILABLE e as da comanda seguem como hoje
-- (as rotas sondam pdv_comanda_items.rodada, criada por ULTIMO aqui, com
-- cache de 60 s para o "nao existe").
-- ============================================================

CREATE TABLE IF NOT EXISTS pdv_mesas (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  numero      INTEGER NOT NULL CHECK (numero BETWEEN 1 AND 999),
  nome        VARCHAR(30) NULL,
  lugares     INTEGER NULL CHECK (lugares BETWEEN 1 AND 99),
  ativa       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE pdv_mesas IS
  'Mesas do salao (512). numero unico entre as ativas da loja; tirar a mesa desativa.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_pdv_mesas_numero_ativa
  ON pdv_mesas (company_id, numero)
  WHERE ativa;

-- set_updated_at() vem da migration 001.
DROP TRIGGER IF EXISTS trg_pdv_mesas_updated_at ON pdv_mesas;
CREATE TRIGGER trg_pdv_mesas_updated_at
  BEFORE UPDATE ON pdv_mesas
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE pdv_mesas ENABLE ROW LEVEL SECURITY;

ALTER TABLE pdv_comandas
  ADD COLUMN IF NOT EXISTS mesa_id          UUID NULL REFERENCES pdv_mesas(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pessoas          INTEGER NULL CHECK (pessoas BETWEEN 1 AND 99),
  ADD COLUMN IF NOT EXISTS couvert_unit     NUMERIC(10,2) NULL CHECK (couvert_unit >= 0),
  ADD COLUMN IF NOT EXISTS couvert_pessoas  INTEGER NULL CHECK (couvert_pessoas BETWEEN 1 AND 999),
  ADD COLUMN IF NOT EXISTS couvert_motivo   VARCHAR(200) NULL,
  ADD COLUMN IF NOT EXISTS couvert_por      UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS merged_into      UUID NULL REFERENCES pdv_comandas(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS couvert_sale_id  UUID NULL REFERENCES sales(id) ON DELETE SET NULL;

COMMENT ON COLUMN pdv_comandas.mesa_id IS
  'Mesa da comanda (512). NULL = balcao.';
COMMENT ON COLUMN pdv_comandas.pessoas IS
  'Pessoas na comanda (512).';
COMMENT ON COLUMN pdv_comandas.couvert_unit IS
  'Couvert por pessoa (512). NULL ou 0 = sem couvert.';
COMMENT ON COLUMN pdv_comandas.couvert_pessoas IS
  'Pessoas que pagam couvert (512). Juntar comandas com o mesmo couvert soma.';
COMMENT ON COLUMN pdv_comandas.couvert_motivo IS
  'Motivo da ultima mudanca do couvert (512). O primeiro lancamento nao exige.';
COMMENT ON COLUMN pdv_comandas.couvert_por IS
  'Quem lancou ou mudou o couvert por ultimo (512).';
COMMENT ON COLUMN pdv_comandas.merged_into IS
  'Comanda que recebeu os itens desta ao juntar (512). Esta fica cancelled.';
COMMENT ON COLUMN pdv_comandas.couvert_sale_id IS
  'Venda que cobrou o couvert (512). NULL = couvert ainda nao cobrado. Cancelar a venda zera.';

-- A grade do salao le as abertas por mesa.
CREATE INDEX IF NOT EXISTS idx_pdv_comandas_mesa_aberta
  ON pdv_comandas (mesa_id)
  WHERE status = 'open' AND mesa_id IS NOT NULL;

-- Por ULTIMO: e a coluna que o backend sonda para saber que a 512 rodou.
ALTER TABLE pdv_comanda_items
  ADD COLUMN IF NOT EXISTS rodada INTEGER NULL CHECK (rodada >= 1);

COMMENT ON COLUMN pdv_comanda_items.rodada IS
  'Rodada do item na comanda (512): cada envio e uma rodada nova. NULL = lancado antes da 512.';
