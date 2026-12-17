-- ============================================================
-- 513 — Bar e cozinha: setor de preparo por categoria, cartões por rodada
-- e setor, pronto/entregue e impressão por setor
-- (frente Adegas e Bares, fase 2, 17/12/2026)
--
-- (a) SETOR DE PREPARO DA CATEGORIA (product_categories.preparo_setor):
--     'bar', 'cozinha' ou 'direto'. NULL = herda da categoria-mãe; sem
--     nenhuma definida na linha = 'direto' (garrafa fechada, lata: não
--     aparece na tela do bar). Produto sem categoria = 'direto'.
--
-- (b) OBSERVAÇÃO DO ITEM (pdv_comanda_items.obs): "1 sem açúcar", até 80
--     caracteres. Vai no cartão e no papel. Não muda preço.
--
-- (c) ESTADO DE PREPARO (pdv_comanda_preparo): uma linha por item lançado
--     que vai para o bar ou a cozinha, criada na mesma transação do
--     lançamento, com a mesma rodada. Fica SEPARADO da linha cobrada: a
--     cobrança parcial parte linhas de pdv_comanda_items (a original fica
--     com o que sobra e segura o preparo; a parte cobrada nasce sem
--     preparo). `quantidade` é a do lançamento, congelada: o cartão mostra
--     o que foi pedido mesmo depois de a linha ser partida. Juntar comandas
--     leva o preparo dos itens movidos junto (comanda e rodada da destino).
--     Cartão = comanda + rodada + setor.
--
-- RLS ligado sem policy, igual às outras tabelas do Caixa: só o backend lê
-- e grava (o papel do backend ignora RLS).
--
-- Aditiva e idempotente. O backend pode subir antes: sem a 513 o
-- lançamento segue como na fase 1 e as rotas /preparo respondem 503
-- BAR_COZINHA_UNAVAILABLE (o backend sonda pdv_comanda_items.obs, criada
-- por ÚLTIMO aqui, com cache de 60 s para o "não existe").
-- ============================================================

ALTER TABLE product_categories
  ADD COLUMN IF NOT EXISTS preparo_setor VARCHAR(10) NULL
    CHECK (preparo_setor IN ('bar', 'cozinha', 'direto'));

COMMENT ON COLUMN product_categories.preparo_setor IS
  'Setor de preparo (513): bar, cozinha ou direto. NULL = herda da categoria-mae; nenhuma = direto.';

CREATE TABLE IF NOT EXISTS pdv_comanda_preparo (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id   UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  comanda_id   UUID NOT NULL REFERENCES pdv_comandas(id) ON DELETE CASCADE,
  item_id      UUID NOT NULL UNIQUE REFERENCES pdv_comanda_items(id) ON DELETE CASCADE,
  rodada       INTEGER NOT NULL CHECK (rodada >= 1),
  setor        VARCHAR(10) NOT NULL CHECK (setor IN ('bar', 'cozinha')),
  quantidade   NUMERIC(12,3) NOT NULL CHECK (quantidade > 0),
  pronto_em    TIMESTAMPTZ NULL,
  pronto_por   UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  entregue_em  TIMESTAMPTZ NULL,
  entregue_por UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  impresso_em  TIMESTAMPTZ NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE pdv_comanda_preparo IS
  'Preparo no bar/cozinha (513): uma linha por item lancado para bar ou cozinha. Cartao = comanda + rodada + setor.';
COMMENT ON COLUMN pdv_comanda_preparo.quantidade IS
  'Quantidade lancada, congelada (a cobranca parcial diminui a linha do item; o cartao mostra o pedido).';
COMMENT ON COLUMN pdv_comanda_preparo.impresso_em IS
  'Quando o cartao saiu na impressora do setor (marcado uma vez so, para nao imprimir de novo em outro aparelho).';

CREATE INDEX IF NOT EXISTS idx_pdv_comanda_preparo_setor
  ON pdv_comanda_preparo (company_id, setor, entregue_em);

CREATE INDEX IF NOT EXISTS idx_pdv_comanda_preparo_cartao
  ON pdv_comanda_preparo (comanda_id, rodada);

-- A tela Bar e cozinha (e o Salao) le a cada 15 s por aparelho so o preparo
-- das ultimas 12 h da loja: este indice entrega esse pedaco sem ler o
-- historico.
CREATE INDEX IF NOT EXISTS idx_pdv_comanda_preparo_recentes
  ON pdv_comanda_preparo (company_id, created_at);

ALTER TABLE pdv_comanda_preparo ENABLE ROW LEVEL SECURITY;

-- Por ULTIMO: e a coluna que o backend sonda para saber que a 513 rodou.
ALTER TABLE pdv_comanda_items
  ADD COLUMN IF NOT EXISTS obs VARCHAR(80) NULL;

COMMENT ON COLUMN pdv_comanda_items.obs IS
  'Observacao do item (513): "1 sem acucar". Vai no cartao do bar/cozinha e no papel. Nao muda preco.';
