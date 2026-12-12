-- ============================================================
-- 502 — Gatilho unico de mudanca de saldo (estoque)
-- Card ap-10 do plano Apps Aura (12/12/2026). Contrato: docs/CONTRACT_SYNC_OFFLINE.md, secao 4.1.
--
-- UM ponto no banco registra toda mudanca de saldo, venha de onde vier
-- (PDV, venda offline, entrada de nota, conferencia, transferencia,
-- cancelamento, edicao manual, script). Os apps instalados (descida, ap-09)
-- e o projeto Marketplaces leem a MESMA lista: sync_changes com tipo='saldo'.
-- Ninguem cria outro gatilho de estoque em products/product_variants: quem
-- precisar saber que o saldo mudou le esta lista com o proprio cursor.
--
-- REGRAS
--   - products: AFTER INSERT OR UPDATE OF stock_qty, stock_fraction.
--     product_variants: AFTER INSERT OR UPDATE OF stock_qty.
--     Um gatilho de saldo por tabela, uma funcao para as duas.
--   - UPDATE: so grava se o valor mudou de fato (IS DISTINCT FROM).
--     "SET stock_qty = stock_qty" ou baixa de 0 nao gera linha.
--   - INSERT: so grava se nasce com saldo diferente de 0 (o leitor trata
--     "sem linha de saldo" como 0). O upsert de cadastro vem do 496.
--   - DELETE e arquivar: nao e saldo; o 'remover' de cadastro (496) cobre.
--   - Linha: tipo='saldo', acao='upsert', entidade 'produto' ou 'variante',
--     entidade_id = a linha que mudou, pai_id = produto da variante.
--     A linha NAO carrega o valor: o leitor le o saldo atual na hora
--     (estado, nao delta). Por isso repetir linha e inofensivo.
--   - Saldo pode ser negativo (D5): sem GREATEST, sem CHECK.
--   - Variante nao tem company_id: vem do produto (como no 496). Produto
--     sem empresa ou variante sem produto: nao grava.
--   - Custo: roda em toda venda. Nada de to_jsonb do registro inteiro; so
--     comparacoes de coluna, 1 SELECT por PK (so variante) e 1 INSERT.
--   - Sem coalescer na mesma transacao: procurar a linha anterior custaria
--     um indice novo e uma leitura a cada baixa. Como a linha nao carrega o
--     valor, o leitor colapsa por (entidade, entidade_id) no pull.
--   - xid igual ao do 496: o cursor seguro (ap-08b) vale para o saldo tambem.
--
-- Nenhuma tabela muda. Idempotente.
-- Caminho de volta:
--   DROP TRIGGER IF EXISTS trg_sync_saldo_produto ON products;
--   DROP TRIGGER IF EXISTS trg_sync_saldo_variante ON product_variants;
--   DROP FUNCTION IF EXISTS sync_registrar_saldo();
-- ============================================================

CREATE OR REPLACE FUNCTION sync_registrar_saldo()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_cid UUID;
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.stock_qty IS NOT DISTINCT FROM OLD.stock_qty
         AND NEW.stock_fraction IS NOT DISTINCT FROM OLD.stock_fraction THEN
        RETURN NULL;
      END IF;
    ELSIF COALESCE(NEW.stock_qty, 0) = 0 AND COALESCE(NEW.stock_fraction, 0) = 0 THEN
      RETURN NULL; -- INSERT sem saldo
    END IF;
    IF NEW.company_id IS NULL THEN RETURN NULL; END IF;
    INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao, tipo)
    VALUES (NEW.company_id, 'produto', NEW.id, NULL, 'upsert', 'saldo');
    RETURN NULL;
  END IF;

  -- product_variants
  IF TG_OP = 'UPDATE' THEN
    IF NEW.stock_qty IS NOT DISTINCT FROM OLD.stock_qty THEN RETURN NULL; END IF;
  ELSIF COALESCE(NEW.stock_qty, 0) = 0 THEN
    RETURN NULL;
  END IF;
  IF NEW.product_id IS NULL THEN RETURN NULL; END IF;
  SELECT company_id INTO v_cid FROM products WHERE id = NEW.product_id;
  IF v_cid IS NULL THEN RETURN NULL; END IF;
  INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao, tipo)
  VALUES (v_cid, 'variante', NEW.id, NEW.product_id, 'upsert', 'saldo');
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION sync_registrar_saldo() IS
  'ap-10: gatilho UNICO de saldo (apps e Marketplaces). Grava sync_changes tipo=saldo quando stock_qty/stock_fraction muda. Nao criar outro gatilho de estoque: ler sync_changes.';

DROP TRIGGER IF EXISTS trg_sync_saldo_produto ON products;
CREATE TRIGGER trg_sync_saldo_produto
  AFTER INSERT OR UPDATE OF stock_qty, stock_fraction ON products
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_saldo();

DROP TRIGGER IF EXISTS trg_sync_saldo_variante ON product_variants;
CREATE TRIGGER trg_sync_saldo_variante
  AFTER INSERT OR UPDATE OF stock_qty ON product_variants
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_saldo();
