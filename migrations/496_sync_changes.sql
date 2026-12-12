-- ============================================================
-- 496 — sync_changes: lista de mudancas para a descida do app instalado
-- Card ap-08a do plano Apps Aura (09/12/2026). Contrato: docs/CONTRACT_SYNC_OFFLINE.md, secao 4.
--
-- O aparelho guarda uma copia do cadastro e pede "o que mudou desde o meu
-- cursor" (GET /sync/pull, ap-09). Esta tabela e essa lista. Aditiva: nao
-- muda nenhuma tabela existente, so ganha gatilhos AFTER em 5 delas.
--
-- REGRAS
--   - Uma linha por mudanca de cadastro em products, product_variants,
--     product_categories, customers e employees.
--   - tipo 'cadastro' aqui. O saldo (stock_qty) NAO entra por estes gatilhos:
--     ele muda a cada venda e tem gatilho proprio, unico e compartilhado com
--     os marketplaces (ap-10). UPDATE que so mexe em saldo, contador ou
--     updated_at nao gera linha.
--   - acao 'remover' em DELETE e quando is_active vira false (arquivar tambem
--     tem de sumir do aparelho); voltar a true e 'upsert'.
--   - Gatilho AFTER ... FOR EACH ROW: pega tambem a exclusao em cascata.
--     Variante apagada junto com o produto (cascata) nao tem mais o produto
--     para achar a empresa: nao gera linha, a remocao do produto ja cobre.
--   - xid = transacao que gravou (pg_current_xact_id). O cursor seguro (ap-08b)
--     so entrega ate a menor transacao ainda aberta; seq sozinho perde linha
--     de transacao atrasada.
--   - Empresa trocada (raro): remover na antiga, upsert na nova.
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_changes (
  seq          BIGSERIAL PRIMARY KEY,
  company_id   UUID        NOT NULL,
  entidade     TEXT        NOT NULL CHECK (entidade IN ('produto', 'variante', 'categoria', 'cliente', 'vendedor')),
  entidade_id  UUID        NOT NULL,
  pai_id       UUID,
  acao         TEXT        NOT NULL CHECK (acao IN ('upsert', 'remover')),
  tipo         TEXT        NOT NULL DEFAULT 'cadastro' CHECK (tipo IN ('cadastro', 'saldo')),
  xid          XID8        NOT NULL DEFAULT pg_current_xact_id(),
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE sync_changes IS
  'ap-08a: mudancas de cadastro (e, pelo ap-10, de saldo) para a descida do app instalado. Ver docs/CONTRACT_SYNC_OFFLINE.md.';
COMMENT ON COLUMN sync_changes.pai_id IS 'Produto da variante; NULL nas outras entidades.';
COMMENT ON COLUMN sync_changes.xid IS 'Transacao que gravou: o cursor seguro (ap-08b) nao passa da menor transacao aberta.';

CREATE INDEX IF NOT EXISTS idx_sync_changes_company_seq ON sync_changes (company_id, seq);
CREATE INDEX IF NOT EXISTS idx_sync_changes_criado_em ON sync_changes (criado_em);

-- Colunas que mudam sem ser cadastro: saldo (ap-10), contadores e carimbos.
CREATE OR REPLACE FUNCTION sync_colunas_ignoradas(p_entidade TEXT)
RETURNS TEXT[] LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_entidade
    WHEN 'produto'  THEN ARRAY['updated_at', 'stock_qty', 'stock_fraction',
                               'last_supplier_name', 'last_supplier_cnpj', 'last_supplier_phone',
                               'last_purchase_unit_cost', 'last_purchase_at']
    WHEN 'variante' THEN ARRAY['updated_at', 'stock_qty']
    WHEN 'cliente'  THEN ARRAY['updated_at', 'total_purchases', 'total_spent',
                               'last_purchase_at', 'first_purchase_at']
    WHEN 'vendedor' THEN ARRAY['updated_at', 'total_sales', 'total_revenue']
    ELSE ARRAY['updated_at']
  END
$$;

CREATE OR REPLACE FUNCTION sync_registrar_cadastro()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_entidade   TEXT := TG_ARGV[0];
  v_ignorar    TEXT[];
  v_novo       JSONB;
  v_velho      JSONB;
  v_ativo_novo BOOLEAN;
  v_ativo_velho BOOLEAN;
  v_cid_novo   UUID;
  v_cid_velho  UUID;
  v_pai_novo   UUID;
  v_pai_velho  UUID;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_velho := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN v_novo  := to_jsonb(NEW); END IF;

  IF TG_OP = 'UPDATE' THEN
    v_ignorar := sync_colunas_ignoradas(v_entidade);
    IF (v_novo - v_ignorar) = (v_velho - v_ignorar) THEN
      RETURN NULL; -- so saldo, contador ou carimbo
    END IF;
  END IF;

  -- Empresa: variante nao tem company_id, vem do produto.
  IF v_entidade = 'variante' THEN
    v_pai_novo  := (v_novo ->> 'product_id')::uuid;
    v_pai_velho := (v_velho ->> 'product_id')::uuid;
    IF v_pai_novo IS NOT NULL THEN
      SELECT company_id INTO v_cid_novo FROM products WHERE id = v_pai_novo;
    END IF;
    IF v_pai_velho IS NOT NULL THEN
      SELECT company_id INTO v_cid_velho FROM products WHERE id = v_pai_velho;
    END IF;
  ELSE
    v_cid_novo  := (v_novo ->> 'company_id')::uuid;
    v_cid_velho := (v_velho ->> 'company_id')::uuid;
  END IF;

  v_ativo_novo  := COALESCE((v_novo  ->> 'is_active')::boolean, TRUE);
  v_ativo_velho := COALESCE((v_velho ->> 'is_active')::boolean, TRUE);

  IF TG_OP = 'DELETE' THEN
    IF v_cid_velho IS NOT NULL THEN
      INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao)
      VALUES (v_cid_velho, v_entidade, (v_velho ->> 'id')::uuid, v_pai_velho, 'remover');
    END IF;
    RETURN NULL;
  END IF;

  -- Mudou de empresa: some da antiga.
  IF TG_OP = 'UPDATE' AND v_cid_velho IS NOT NULL AND v_cid_velho IS DISTINCT FROM v_cid_novo THEN
    INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao)
    VALUES (v_cid_velho, v_entidade, (v_velho ->> 'id')::uuid, v_pai_velho, 'remover');
  END IF;

  IF v_cid_novo IS NULL THEN RETURN NULL; END IF;

  IF NOT v_ativo_novo THEN
    -- Nasceu arquivado: o aparelho nunca viu, nao ha o que remover.
    IF TG_OP = 'INSERT' THEN RETURN NULL; END IF;
    -- Ja estava arquivado e continua: nada para o aparelho.
    IF NOT v_ativo_velho AND v_cid_velho IS NOT DISTINCT FROM v_cid_novo THEN RETURN NULL; END IF;
    INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao)
    VALUES (v_cid_novo, v_entidade, (v_novo ->> 'id')::uuid, v_pai_novo, 'remover');
    RETURN NULL;
  END IF;

  INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao)
  VALUES (v_cid_novo, v_entidade, (v_novo ->> 'id')::uuid, v_pai_novo, 'upsert');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_produto ON products;
CREATE TRIGGER trg_sync_produto
  AFTER INSERT OR UPDATE OR DELETE ON products
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_cadastro('produto');

DROP TRIGGER IF EXISTS trg_sync_variante ON product_variants;
CREATE TRIGGER trg_sync_variante
  AFTER INSERT OR UPDATE OR DELETE ON product_variants
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_cadastro('variante');

DROP TRIGGER IF EXISTS trg_sync_categoria ON product_categories;
CREATE TRIGGER trg_sync_categoria
  AFTER INSERT OR UPDATE OR DELETE ON product_categories
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_cadastro('categoria');

DROP TRIGGER IF EXISTS trg_sync_cliente ON customers;
CREATE TRIGGER trg_sync_cliente
  AFTER INSERT OR UPDATE OR DELETE ON customers
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_cadastro('cliente');

DROP TRIGGER IF EXISTS trg_sync_vendedor ON employees;
CREATE TRIGGER trg_sync_vendedor
  AFTER INSERT OR UPDATE OR DELETE ON employees
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_cadastro('vendedor');
