-- ============================================================
-- 530 — Crediário da cliente na descida do app para PC (card ap-30b)
-- Plano Apps Aura. Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 4
-- ("Crediário da cliente na descida").
--
-- O Caixa do PC vende no crediário sem internet e confere o limite com o
-- dado local. A cliente desce com `dados.crediario` (limite, saldo devedor,
-- bloqueio) lido na hora do snapshot/pull (services/sync/descida.js). Para o
-- pull trazer o dado novo, a mudança de crédito precisa virar linha na
-- sync_changes. Venda a prazo, pagamento, estorno, troca, unificação... são
-- 18 arquivos que gravam no razão: um gatilho no banco é o único ponto que
-- pega todos (mesma razão do gatilho único de saldo, 502).
--
-- REGRAS
--   - Uma linha 'cliente' / 'upsert' / tipo 'cadastro' em sync_changes quando
--     muda o razão (customer_credit_transactions: INSERT, UPDATE, DELETE) ou
--     o perfil (customer_credit_profiles: limite, status, motivo do bloqueio).
--     O pull relê a cliente inteira (o servidor não confia na ação da lista).
--   - Só quando a cliente é DA empresa do lançamento (customers.company_id):
--     é a lista que desce para o PC daquela loja. Cliente de outra loja do
--     mesmo dono (carteira compartilhada) não desce, então não gera linha.
--   - Perfil: UPDATE que só mexe em credit_used, score, contadores ou
--     updated_at não gera linha (credit_used acompanha o razão, que já gerou).
--   - Lançamento que trocou de cliente (juntar fichas): as duas descem.
--   - xid igual ao do 496: o cursor seguro (ap-08b) vale aqui também.
--
-- Nenhuma tabela muda. Idempotente.
-- Caminho de volta:
--   DROP TRIGGER IF EXISTS trg_sync_crediario_razao ON customer_credit_transactions;
--   DROP TRIGGER IF EXISTS trg_sync_crediario_perfil ON customer_credit_profiles;
--   DROP FUNCTION IF EXISTS sync_registrar_crediario();
-- ============================================================

CREATE OR REPLACE FUNCTION sync_registrar_crediario()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_par  RECORD;
  v_dono UUID;
BEGIN
  IF TG_TABLE_NAME = 'customer_credit_profiles' AND TG_OP = 'UPDATE' THEN
    IF NEW.credit_limit IS NOT DISTINCT FROM OLD.credit_limit
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.blocked_reason IS NOT DISTINCT FROM OLD.blocked_reason
       AND NEW.customer_id IS NOT DISTINCT FROM OLD.customer_id
       AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id THEN
      RETURN NULL;
    END IF;
  END IF;

  -- (empresa, cliente) de antes e de depois; DISTINCT evita linha repetida.
  FOR v_par IN
    SELECT DISTINCT x.cid, x.cli FROM (
      SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.company_id END AS cid,
             CASE WHEN TG_OP <> 'DELETE' THEN NEW.customer_id END AS cli
      UNION ALL
      SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD.company_id END,
             CASE WHEN TG_OP <> 'INSERT' THEN OLD.customer_id END
    ) x
    WHERE x.cid IS NOT NULL AND x.cli IS NOT NULL
  LOOP
    SELECT company_id INTO v_dono FROM customers WHERE id = v_par.cli;
    IF v_dono IS NOT NULL AND v_dono = v_par.cid THEN
      INSERT INTO sync_changes (company_id, entidade, entidade_id, pai_id, acao)
      VALUES (v_par.cid, 'cliente', v_par.cli, NULL, 'upsert');
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION sync_registrar_crediario() IS
  'ap-30b: mudança no crediário da cliente (razão ou perfil) vira upsert de cliente na sync_changes, para o PC receber limite, saldo devedor e bloqueio novos.';

DROP TRIGGER IF EXISTS trg_sync_crediario_razao ON customer_credit_transactions;
CREATE TRIGGER trg_sync_crediario_razao
  AFTER INSERT OR UPDATE OR DELETE ON customer_credit_transactions
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_crediario();

DROP TRIGGER IF EXISTS trg_sync_crediario_perfil ON customer_credit_profiles;
CREATE TRIGGER trg_sync_crediario_perfil
  AFTER INSERT OR UPDATE OR DELETE ON customer_credit_profiles
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_crediario();
