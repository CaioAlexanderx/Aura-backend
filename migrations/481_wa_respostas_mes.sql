-- ============================================================
-- 481 — WhatsApp: contador de respostas sem template por numero e mes (29/11/2026)
--
-- Conta toda mensagem sem template que a Aura manda pela API, por numero (phone_number_id) e mes de
-- Sao Paulo. A reserva e atomica e acontece ANTES de chamar a Meta (services/waRespostas): o freio e
-- 980 por numero e mes. Os carimbos *_em garantem alerta e sino uma vez por numero e mes.
--
-- Aditiva e idempotente; a chave primaria ja e o indice (sem CONCURRENTLY, sem lock pesado).
-- Caminho de volta: DROP TABLE IF EXISTS wa_respostas_mes;
-- ============================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS wa_respostas_mes (
  phone_number_id TEXT        NOT NULL,
  periodo         DATE        NOT NULL,
  company_id      UUID,
  qtd             INTEGER     NOT NULL DEFAULT 0,
  alerta_900_em   TIMESTAMPTZ,
  sino_900_em     TIMESTAMPTZ,
  sino_980_em     TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (phone_number_id, periodo)
);

COMMENT ON TABLE wa_respostas_mes IS
  'Respostas sem template mandadas pela Aura por numero e mes (Sao Paulo): freio em 980 e medicao (services/waRespostas).';
