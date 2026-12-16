-- ============================================================
-- 483 — WhatsApp: fila do dia (29/11/2026)
--
-- A fila do dia e montada na primeira leitura do dia (a partir das 8h de Sao Paulo), uma vez por loja
-- e dia (services/waFilaDoDia). Nada sai pela API: a lojista toca, o WhatsApp dela abre com o texto
-- pronto e a Aura marca "enviada" pelo eco do celular ou pelo "Ja enviei".
--
--   wa_fila_dias   uma linha por loja e dia: so existe depois de montada (a PK e a trava de montagem)
--   wa_fila_itens  os itens do dia (parcela, aniversario, faz_tempo, avulso)
--   wa_fila_config textos editaveis, quando do aniversario e presente, por loja
--
-- Aditiva e idempotente. Cliente apagado some da fila (ON DELETE CASCADE); a parcela e a conversa
-- (ref_id) nao tem FK de proposito: quem le trata a referencia ausente.
-- Caminho de volta:
--   DROP TABLE IF EXISTS wa_fila_itens;
--   DROP TABLE IF EXISTS wa_fila_dias;
--   DROP TABLE IF EXISTS wa_fila_config;
-- ============================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS wa_fila_dias (
  company_id  UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dia         DATE        NOT NULL,
  montada_em  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  excedente   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (company_id, dia)
);

CREATE TABLE IF NOT EXISTS wa_fila_itens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dia         DATE        NOT NULL,
  tipo        TEXT        NOT NULL CHECK (tipo IN ('parcela', 'aniversario', 'faz_tempo', 'avulso')),
  customer_id UUID        REFERENCES customers(id) ON DELETE CASCADE,
  ref_id      UUID,
  phone       TEXT        NOT NULL,
  ordem       INTEGER     NOT NULL DEFAULT 0,
  texto       TEXT,
  coupon_id   UUID        REFERENCES coupons(id) ON DELETE SET NULL,
  tocada_em   TIMESTAMPTZ,
  enviada_em  TIMESTAMPTZ,
  enviada_por TEXT        CHECK (enviada_por IN ('eco', 'manual')),
  respondeu_em TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Parcela e avulso: um item por parcela (ou conversa) no dia.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wa_fila_itens_ref
  ON wa_fila_itens (company_id, dia, tipo, ref_id) WHERE ref_id IS NOT NULL;
-- Aniversario e faz tempo: um item por cliente no dia.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wa_fila_itens_cliente
  ON wa_fila_itens (company_id, dia, tipo, customer_id) WHERE tipo IN ('aniversario', 'faz_tempo');
CREATE INDEX IF NOT EXISTS idx_wa_fila_itens_dia
  ON wa_fila_itens (company_id, dia, ordem);
CREATE INDEX IF NOT EXISTS idx_wa_fila_itens_cliente
  ON wa_fila_itens (company_id, customer_id, tipo, dia DESC) WHERE customer_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wa_fila_config (
  company_id          UUID        PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  aniversario_quando  TEXT        NOT NULL DEFAULT 'dia' CHECK (aniversario_quando IN ('dia', 'semana')),
  presente            JSONB,
  textos              JSONB       NOT NULL DEFAULT '{}'::jsonb,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE wa_fila_dias   ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_fila_itens  ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_fila_config ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE wa_fila_dias IS
  'Fila do dia ja montada (loja + dia de Sao Paulo). excedente = quantos ficaram de fora por lista (teto de 30).';
COMMENT ON TABLE wa_fila_itens IS
  'Itens da fila do dia. tocada_em = a lojista abriu o WhatsApp; enviada_em/enviada_por = eco do celular ou "Ja enviei".';
COMMENT ON TABLE wa_fila_config IS
  'Textos da fila, quando do aniversario (dia|semana) e presente ({tipo, valor, validade_dias}) por loja.';
