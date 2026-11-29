-- ============================================================
-- 481 — WhatsApp: contagem de respostas sem template por numero e mes (30/11/2026)
--
-- A Meta cobra a resposta sem template dentro da janela acima de 1.000 por mes por numero.
-- No teste (coexistencia) a Aura freia em WA_LIMITE_RESPOSTAS_TESTE (padrao 800); fora do teste
-- so mede e alerta uma vez por numero e mes. A linha e incrementada de forma atomica junto com o
-- envio (services/waRespostas).
--
-- Aditiva e idempotente; a chave primaria ja e o indice (nada de CONCURRENTLY nem lock pesado).
-- Caminho de volta: DROP TABLE IF EXISTS wa_respostas_mes;
-- ============================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS wa_respostas_mes (
  phone_number_id TEXT        NOT NULL,
  periodo         DATE        NOT NULL,
  company_id      UUID,
  qtd             INTEGER     NOT NULL DEFAULT 0,
  alertado_em     TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (phone_number_id, periodo)
);

COMMENT ON TABLE wa_respostas_mes IS
  'Respostas sem template mandadas pela Aura por numero e mes (Sao Paulo): freio do teste e medicao (services/waRespostas).';
