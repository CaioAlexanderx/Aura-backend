-- ============================================================
-- 517 — Perfumaria, fase 2: kits e presentes (18/12/2026)
--
-- Autorizacao do Caio (repassada pela Nina em 18/12/2026). So acrescimos.
-- Kit serve a qualquer ramo (Joias reaproveita como "conjunto").
--
-- 1. products.kit_modo VARCHAR(10) NULL:
--      NULL      = produto comum (todo produto que ja existe);
--      'na_hora' = "Montar na hora, no Caixa": o kit nao tem estoque
--                  proprio; a venda tira os componentes;
--      'pronto'  = a loja monta antes ("Montar kits"); a venda tira o
--                  estoque do proprio kit, como num produto comum.
--
-- 2. product_kit_items: o que vai no kit. Cada linha e um produto (ou uma
--    apresentacao/variante dele) e a quantidade que vai em UM kit.
--    Componente de outra loja do grupo, componente que e kit e o proprio
--    kit sao recusados pela API (services/kits.js), nao pelo banco.
--
-- 3. stock_movements.kit_product_id UUID NULL: nas linhas de baixa dos
--    componentes de um kit 'na_hora' (e da montagem), o kit de onde a baixa
--    veio. O cancelamento e a devolucao devolvem exatamente o que saiu,
--    mesmo que o kit tenha mudado depois da venda. NULL em todo movimento
--    que ja existe e em todo movimento que nao e de kit.
--
-- 4. sale_item_kit_components: o kit sai ABERTO na nota fiscal (parecer da
--    Celia, 18/12/2026; Sefaz-SP RC 32978/2025 e RC 30665/2024: o kit "nao
--    constitui mercadoria autonoma"). Na venda de um kit (nos dois modos)
--    cada componente guarda o valor que coube a ele: preco sozinho,
--    quantidade, valor (vProd), desconto (vDesc) e custo. A NFC-e, a troca,
--    a devolucao e a reemissao leem daqui, iguais mesmo que o kit mude
--    depois. Componente a R$ 0,00 (embalagem) fica com valor 0 e nao vira
--    linha na nota.
--
-- 5. funcao kit_da_para_montar(kit uuid): quantos kits da para montar com
--    o saldo dos componentes (o "estoque" que o catalogo, o bipe e a
--    vitrine mostram no kit 'na_hora'). Funcao de leitura (STABLE), nao
--    gatilho: o SELECT do catalogo chama so na linha de kit 'na_hora'.
--
-- NENHUM gatilho em products ou product_variants (regra da 502): a baixa
-- dos componentes e um UPDATE de stock_qty comum, que o gatilho unico de
-- saldo (trg_sync_saldo_*) ja registra.
--
-- Nenhuma linha muda de valor. Idempotente (IF NOT EXISTS; o CHECK entra
-- NOT VALID com a tolerancia a duplicate_object da 366/417/515 e depois
-- VALIDATE). Indices parciais em stock_movements (so linhas de kit), como
-- o da 424.
--
-- Ordem de deploy: esta migration ANTES do codigo (o runner roda no
-- preDeploy). O codigo novo le products.kit_modo na venda e no catalogo.
--
-- Caminho de volta (so depois de reverter o PR do backend e SE nenhum kit
-- tiver sido criado — senao os kits viram produtos comuns sem componentes):
--   SELECT count(*) FROM products WHERE kit_modo IS NOT NULL;  -- tem de dar 0
--   DROP FUNCTION IF EXISTS kit_da_para_montar(uuid);
--   DROP TABLE IF EXISTS sale_item_kit_components;  -- perde a divisao fiscal das vendas de kit
--   DROP TABLE IF EXISTS product_kit_items;
--   ALTER TABLE products DROP CONSTRAINT IF EXISTS chk_products_kit_modo;
--   ALTER TABLE products DROP COLUMN IF EXISTS kit_modo;
--   ALTER TABLE stock_movements DROP COLUMN IF EXISTS kit_product_id;
-- ============================================================

ALTER TABLE products ADD COLUMN IF NOT EXISTS kit_modo VARCHAR(10) NULL;

-- CHECK em duas etapas: NOT VALID nao varre a tabela segurando o lock
-- forte; o VALIDATE varre com lock leve. Ja existente: o ADD cai no
-- duplicate_object e o VALIDATE de um CHECK ja valido nao faz nada.
DO $$
BEGIN
  ALTER TABLE products
    ADD CONSTRAINT chk_products_kit_modo
    CHECK (kit_modo IS NULL OR kit_modo IN ('na_hora', 'pronto')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE products VALIDATE CONSTRAINT chk_products_kit_modo;

COMMENT ON COLUMN products.kit_modo IS
  'Kit (Perfumaria fase 2, 517). NULL = produto comum; na_hora = a venda tira os componentes (product_kit_items); pronto = a loja monta antes e a venda tira o estoque do kit. Ver services/kits.js.';

CREATE TABLE IF NOT EXISTS product_kit_items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kit_product_id  UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  product_id      UUID NOT NULL REFERENCES products(id),
  variant_id      UUID NULL REFERENCES product_variants(id),
  quantidade      NUMERIC(12,3) NOT NULL CHECK (quantidade > 0),
  ordem           INT DEFAULT 0,
  criado_em       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_product_kit_items_kit ON product_kit_items (kit_product_id);
CREATE INDEX IF NOT EXISTS idx_product_kit_items_product ON product_kit_items (product_id);

COMMENT ON TABLE product_kit_items IS
  'Componentes de um kit (517): produto ou apresentacao (variant_id) e a quantidade que vai em UM kit. Escrita so pela API (services/kits.js).';

-- So o backend le e grava (o papel do backend ignora RLS); fora da API publica.
ALTER TABLE product_kit_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS kit_product_id UUID NULL;

-- A devolucao le os movimentos de kit pela venda (reference_id); o DELETE
-- do kit procura historico pelo kit. Parciais: so as linhas de kit.
CREATE INDEX IF NOT EXISTS idx_stock_movements_kit_ref
  ON stock_movements (reference_id) WHERE kit_product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_movements_kit_produto
  ON stock_movements (kit_product_id) WHERE kit_product_id IS NOT NULL;

COMMENT ON COLUMN stock_movements.kit_product_id IS
  'Kit de onde veio a baixa/devolucao do componente (517). NULL = movimento que nao e de kit. O cancelamento devolve o que esta gravado aqui.';

CREATE TABLE IF NOT EXISTS sale_item_kit_components (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_item_id    UUID NOT NULL REFERENCES sale_items(id) ON DELETE CASCADE,
  sale_id         UUID NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  kit_product_id  UUID NULL REFERENCES products(id) ON DELETE SET NULL,
  kit_modo        VARCHAR(10) NULL,
  product_id      UUID NULL REFERENCES products(id) ON DELETE SET NULL,
  variant_id      UUID NULL REFERENCES product_variants(id) ON DELETE SET NULL,
  nome            TEXT NULL,
  quantidade      NUMERIC(12,3) NOT NULL,
  preco_sozinho   NUMERIC(12,2) NOT NULL DEFAULT 0,
  valor           NUMERIC(12,2) NOT NULL DEFAULT 0,
  desconto        NUMERIC(12,2) NOT NULL DEFAULT 0,
  custo           NUMERIC(12,2) NULL,
  ordem           INT DEFAULT 0,
  criado_em       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sale_item_kit_components_item ON sale_item_kit_components (sale_item_id);
CREATE INDEX IF NOT EXISTS idx_sale_item_kit_components_sale ON sale_item_kit_components (sale_id);
CREATE INDEX IF NOT EXISTS idx_sale_item_kit_components_kit ON sale_item_kit_components (kit_product_id);

COMMENT ON TABLE sale_item_kit_components IS
  'Kit aberto na venda (517): por componente, quantidade (ja vezes os kits da linha), preco sozinho, valor (vProd), desconto (vDesc) e custo unitario. Soma de valor - desconto = sale_items.total_price da linha do kit. A NFC-e abre o kit por aqui.';

ALTER TABLE sale_item_kit_components ENABLE ROW LEVEL SECURITY;

-- 5. Quantos kits da para montar (0 sem componentes; saldo negativo = 0).
CREATE OR REPLACE FUNCTION kit_da_para_montar(p_kit UUID)
RETURNS NUMERIC
LANGUAGE sql STABLE
AS $$
  SELECT GREATEST(0, COALESCE(MIN(FLOOR(
           COALESCE(CASE WHEN ki.variant_id IS NULL THEN kp.stock_qty ELSE kv.stock_qty END, 0)
           / ki.quantidade + 0.000000001)), 0))
    FROM product_kit_items ki
    JOIN products kp ON kp.id = ki.product_id
    LEFT JOIN product_variants kv ON kv.id = ki.variant_id
   WHERE ki.kit_product_id = p_kit
$$;
