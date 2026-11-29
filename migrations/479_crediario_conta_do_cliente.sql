-- ============================================================
-- 479 — Crediario: a conta do cliente sai de UMA conta so · 28/11/2026
--
-- Decisao do Caio: "Nao precisamos mexer nas parcelas dos clientes, apenas
-- consertar o calculo dos carnes+conta do cliente. O numero 'a bater' e o
-- que foi inserido pelo lojista, se nao esta batendo e erro de calculo da
-- engine."
--
-- Ate aqui o "em aberto" era o saldo do razao (customer_credit_balances):
-- debitos - pagamentos - devolucoes. Quando um caminho de escrita esquecia
-- um caso (juros fora do debito, debito apagado com a parcela viva,
-- renegociacao sem o acrescimo no razao), o razao ficava abaixo do que os
-- carnes cobram e ninguem conciliava. Desenho completo em
-- docs/crediario-fonte-unica.md.
--
-- A conta, por (empresa, cliente):
--
--   divida      = o MAIOR entre
--                   o que os carnes cobram  (parcelas vivas: pendentes,
--                                            atrasadas e pagas; fora as de
--                                            venda cancelada; mais o que uma
--                                            devolucao tirou delas)
--                 e o que o razao lancou    (debitos + acrescimos/descontos
--                                            de renegociacao)
--   conta       = divida - pagamentos - devolucoes + encargos pagos
--
-- Escrito a partir do razao, que fica como esta:
--   conta = saldo do razao + encargos + GREATEST(0, cronograma - divida do razao)
-- O ajuste de calculo nunca e negativo: a conta nunca fica abaixo do razao.
--
-- So VIEW nova. Nada e gravado, nenhuma linha muda. Mesmas colunas da
-- customer_credit_balances (customer_id, company_id, balance, total_debited,
-- total_paid, last_activity_at) para trocar uma pela outra sem mexer no SQL
-- de quem le; o resto mostra de onde a conta saiu.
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
  ROUND(
    COALESCE(r.saldo, 0) + COALESCE(p.encargos, 0)
    + CASE WHEN COALESCE(p.cronograma, 0) + COALESCE(d.devolvido, 0) - COALESCE(r.divida, 0) > 0.009
           THEN COALESCE(p.cronograma, 0) + COALESCE(d.devolvido, 0) - COALESCE(r.divida, 0)
           ELSE 0 END
  , 2)::NUMERIC(12,2)                                  AS balance,
  COALESCE(r.total_debited, 0)::NUMERIC(12,2)          AS total_debited,
  COALESCE(r.total_paid, 0)::NUMERIC(12,2)             AS total_paid,
  r.last_activity_at                                   AS last_activity_at,
  -- De onde a conta saiu (auditoria e alarme).
  COALESCE(r.saldo, 0)::NUMERIC(12,2)                  AS ledger_balance,
  COALESCE(r.divida, 0)::NUMERIC(12,2)                 AS ledger_debt,
  COALESCE(p.cronograma, 0)::NUMERIC(12,2)             AS schedule_total,
  COALESCE(d.devolvido, 0)::NUMERIC(12,2)              AS refund_abated,
  COALESCE(p.encargos, 0)::NUMERIC(12,2)               AS late_charges,
  COALESCE(p.abertas, 0)::NUMERIC(12,2)                AS open_installments,
  COALESCE(p.abertas_qtd, 0)::INT                      AS open_installments_count
FROM chaves k
LEFT JOIN LATERAL (
  SELECT SUM(CASE t.type WHEN 'debit' THEN t.amount ELSE -t.amount END)       AS saldo,
         SUM(CASE WHEN t.type = 'debit' THEN t.amount
                  WHEN t.type = 'refund' AND t.source = 'reschedule' THEN -t.amount
                  ELSE 0 END)                                                 AS divida,
         SUM(CASE WHEN t.type = 'debit'   THEN t.amount ELSE 0 END)           AS total_debited,
         SUM(CASE WHEN t.type = 'payment' THEN t.amount ELSE 0 END)           AS total_paid,
         MAX(t.created_at)                                                    AS last_activity_at
    FROM customer_credit_transactions t
   WHERE t.company_id = k.company_id AND t.customer_id = k.customer_id
) r ON true
LEFT JOIN LATERAL (
  SELECT SUM(i.amount_due) FILTER (WHERE i.status IN ('pending', 'overdue', 'paid'))   AS cronograma,
         SUM(GREATEST(i.amount_due - COALESCE(i.covered_amount, 0), 0))
           FILTER (WHERE i.status IN ('pending', 'overdue'))                          AS abertas,
         COUNT(*) FILTER (WHERE i.status IN ('pending', 'overdue'))                   AS abertas_qtd,
         SUM(COALESCE(i.late_fee, 0) + COALESCE(i.late_interest, 0))                   AS encargos
    FROM credit_installments i
    LEFT JOIN sales s ON s.id = i.sale_id
   WHERE i.company_id = k.company_id AND i.customer_id = k.customer_id
     AND COALESCE(s.status, '') <> 'cancelled'
) p ON true
LEFT JOIN LATERAL (
  -- O que as devolucoes ativas tiraram das parcelas (sales.refund_abatement,
  -- migration 343): parcela cancelada sai inteira do cronograma, parcela
  -- reduzida sai pela diferenca. Devolucao sem registro (antes de 16/09)
  -- nao entra: a conta fica no razao, nunca acima.
  SELECT SUM(CASE WHEN e->>'new_status' = 'cancelled'
                  THEN (e->>'prev_amount_due')::numeric
                  ELSE (e->>'prev_amount_due')::numeric - (e->>'new_amount_due')::numeric END) AS devolvido
    FROM sales dv
    JOIN sales o ON o.id = dv.exchange_of_sale_id
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(dv.refund_abatement -> 'installments') = 'array'
           THEN dv.refund_abatement -> 'installments' ELSE '[]'::jsonb END) e
   WHERE dv.company_id = k.company_id AND dv.customer_id = k.customer_id
     AND dv.type = 'devolucao'
     AND COALESCE(dv.status, 'completed') <> 'cancelled'
     AND COALESCE(o.status, '') <> 'cancelled'
) d ON true;

COMMENT ON VIEW customer_credit_conta IS
  'Conta do crediario por (customer_id, company_id): saldo do razao + encargos + o que os carnes cobram acima do razao. balance>0 = cliente em aberto. Desenho em docs/crediario-fonte-unica.md.';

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
