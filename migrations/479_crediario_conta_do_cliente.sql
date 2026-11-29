-- ============================================================
-- 479 — Crediario: a conta do cliente sai de UMA conta so · 29/11/2026
--
-- Ate aqui o "em aberto" era o saldo do razao (customer_credit_balances):
-- debitos - pagamentos - devolucoes. Desenho completo em
-- docs/crediario-fonte-unica.md.
--
-- REGRA DA PROVA VIVA. O razao e o que a lojista lancou, recebeu, excluiu e
-- cancelou. Parcela viva sozinha NAO prova divida: pode ser sobra de um
-- lancamento que ela excluiu ou de uma venda que ela cancelou. Por isso a conta
-- so passa do razao no que tem prova:
--
--   conta = saldo do razao + encargos pagos + juros provados fora do debito
--
--   encargos pagos   multa e mora carimbadas nas parcelas: entraram no razao
--                    como pagamento, mas nao abatem divida.
--   juros provados   por lancamento manual que EXISTE no razao: o que as
--                    parcelas vivas ligadas a ele (transaction_id) somam acima
--                    do debito dele.
--                    Por venda NAO cancelada: o que as parcelas vivas dela
--                    (sale_id) somam acima do debito, ate o total que a propria
--                    venda gravou (credit_plan_snapshot: valor e taxa). Sem
--                    snapshot nao ha prova. Venda com devolucao fica no razao.
--
-- Parcela solta (renegociacao, juncao, "Parcelar saldo") nunca sobe a conta: a
-- divida dela ja esta no razao. Na duvida, razao. A conta nunca fica abaixo do
-- razao; o que os carnes cobram acima dela vai para o alarme, um a um.
--
-- So VIEW nova. Nada e gravado, nenhuma linha muda. Mesmas colunas da
-- customer_credit_balances (customer_id, company_id, balance, total_debited,
-- total_paid, last_activity_at) para trocar uma pela outra sem mexer no SQL
-- de quem le; o resto mostra de onde a conta saiu.
--
-- to_jsonb(sa) -> 'credit_plan_snapshot' de proposito: a coluna existe em
-- producao mas nao nas migrations, e o CI nao a tem.
-- ============================================================
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE VIEW customer_credit_conta AS
WITH chaves AS (
  SELECT company_id, customer_id FROM customer_credit_transactions
  UNION
  SELECT company_id, customer_id FROM credit_installments
)
SELECT
  k.customer_id,
  k.company_id,
  ROUND(COALESCE(r.saldo, 0) + COALESCE(p.encargos, 0)
        + COALESCE(l.juros, 0) + COALESCE(v.juros, 0), 2)::NUMERIC(12,2) AS balance,
  COALESCE(r.total_debited, 0)::NUMERIC(12,2)          AS total_debited,
  COALESCE(r.total_paid, 0)::NUMERIC(12,2)             AS total_paid,
  r.last_activity_at                                   AS last_activity_at,
  -- De onde a conta saiu (auditoria e alarme).
  COALESCE(r.saldo, 0)::NUMERIC(12,2)                  AS ledger_balance,
  (COALESCE(l.juros, 0) + COALESCE(v.juros, 0))::NUMERIC(12,2) AS proven_interest,
  COALESCE(p.encargos, 0)::NUMERIC(12,2)               AS late_charges,
  COALESCE(p.abertas, 0)::NUMERIC(12,2)                AS open_installments,
  COALESCE(p.abertas_qtd, 0)::INT                      AS open_installments_count
FROM chaves k
LEFT JOIN LATERAL (
  SELECT SUM(CASE t.type WHEN 'debit' THEN t.amount ELSE -t.amount END)       AS saldo,
         SUM(CASE WHEN t.type = 'debit'   THEN t.amount ELSE 0 END)           AS total_debited,
         SUM(CASE WHEN t.type = 'payment' THEN t.amount ELSE 0 END)           AS total_paid,
         MAX(t.created_at)                                                    AS last_activity_at
    FROM customer_credit_transactions t
   WHERE t.company_id = k.company_id AND t.customer_id = k.customer_id
) r ON true
LEFT JOIN LATERAL (
  SELECT SUM(GREATEST(i.amount_due - COALESCE(i.covered_amount, 0), 0))
           FILTER (WHERE i.status IN ('pending', 'overdue'))                  AS abertas,
         COUNT(*) FILTER (WHERE i.status IN ('pending', 'overdue'))           AS abertas_qtd,
         SUM(COALESCE(i.late_fee, 0) + COALESCE(i.late_interest, 0))          AS encargos
    FROM credit_installments i
    LEFT JOIN sales s ON s.id = i.sale_id
   WHERE i.company_id = k.company_id AND i.customer_id = k.customer_id
     AND COALESCE(s.status, '') <> 'cancelled'
) p ON true
LEFT JOIN LATERAL (
  -- Lancamento manual que existe no razao x as parcelas vivas ligadas a ele.
  SELECT SUM(GREATEST(x.parcelas - x.debito, 0)) AS juros
    FROM (
      SELECT t.amount AS debito, SUM(i.amount_due) AS parcelas
        FROM customer_credit_transactions t
        JOIN credit_installments i
          ON i.transaction_id = t.id
         AND i.company_id = t.company_id AND i.customer_id = t.customer_id
         AND i.status IN ('pending', 'overdue', 'paid')
       WHERE t.company_id = k.company_id AND t.customer_id = k.customer_id
         AND t.type = 'debit' AND t.sale_id IS NULL
       GROUP BY t.id, t.amount
    ) x
) l ON true
LEFT JOIN LATERAL (
  -- Venda nao cancelada x as parcelas vivas dela, ate o total do snapshot.
  SELECT SUM(GREATEST(LEAST(y.parcelas, y.combinado) - y.debito, 0)) AS juros
    FROM (
      SELECT z.parcelas,
             ROUND((s.plano ->> 'total_amount')::numeric
                   * (1 + CASE WHEN jsonb_typeof(s.plano -> 'interest_rate') = 'number'
                               THEN (s.plano ->> 'interest_rate')::numeric ELSE 0 END), 2) AS combinado,
             COALESCE((SELECT SUM(t.amount) FROM customer_credit_transactions t
                        WHERE t.sale_id = z.sale_id AND t.company_id = k.company_id
                          AND t.customer_id = k.customer_id AND t.type = 'debit'
                          AND t.payment_method IS DISTINCT FROM 'credito_cliente'), 0) AS debito
        FROM (
          SELECT i.sale_id, SUM(i.amount_due) AS parcelas
            FROM credit_installments i
           WHERE i.company_id = k.company_id AND i.customer_id = k.customer_id
             AND i.sale_id IS NOT NULL
             AND i.status IN ('pending', 'overdue', 'paid')
           GROUP BY i.sale_id
        ) z
        JOIN LATERAL (
          SELECT to_jsonb(sa) -> 'credit_plan_snapshot' AS plano
            FROM sales sa
           WHERE sa.id = z.sale_id AND COALESCE(sa.status, '') <> 'cancelled'
        ) s ON jsonb_typeof(s.plano -> 'total_amount') = 'number'
       WHERE NOT EXISTS (
         SELECT 1 FROM customer_credit_transactions d
          WHERE d.sale_id = z.sale_id AND d.company_id = k.company_id AND d.type = 'refund')
    ) y
) v ON true;

COMMENT ON VIEW customer_credit_conta IS
  'Conta do crediario por (customer_id, company_id): saldo do razao + encargos pagos + juros provados fora do debito. balance>0 = cliente em aberto. Desenho em docs/crediario-fonte-unica.md.';

-- Fechada para os papeis do PostgREST. Os privilegios padrao de public dao
-- tudo a anon e authenticated em tabela/view nova, e view do dono postgres
-- ignora o RLS das tabelas. So o backend (dono) le esta view. No CI os papeis
-- nao existem: o bloco pula o que faltar.
REVOKE ALL ON customer_credit_conta FROM PUBLIC;
DO $$
DECLARE papel TEXT;
BEGIN
  FOREACH papel IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = papel) THEN
      EXECUTE format('REVOKE ALL ON customer_credit_conta FROM %I', papel);
    END IF;
  END LOOP;
END $$;
