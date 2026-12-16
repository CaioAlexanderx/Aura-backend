-- ============================================================
-- 487 — WhatsApp: papeis com QR nascem DESLIGADOS e o texto e da loja (29/11/2026)
--
-- A 485 criou wa_papeis_config com cupom e carne ligados por padrao. A decisao muda: o QR no cupom e no carne e
-- opcional. Sem linha = desligado (o codigo trata). Linha que ja existe fica como esta (ligado continua ligado).
--
--   cupom, carne   passam a ter DEFAULT false (so vale para linhas novas)
--   texto_cupom    frase da loja impressa embaixo do QR do cupom (58, 80 e A4); NULL = texto padrao
--   texto_carne    idem, no carne da bobina; NULL = texto padrao
--
-- Aditiva e idempotente. Caminho de volta:
--   ALTER TABLE wa_papeis_config ALTER COLUMN cupom SET DEFAULT true;
--   ALTER TABLE wa_papeis_config ALTER COLUMN carne SET DEFAULT true;
--   ALTER TABLE wa_papeis_config DROP COLUMN IF EXISTS texto_cupom;
--   ALTER TABLE wa_papeis_config DROP COLUMN IF EXISTS texto_carne;
-- ============================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE wa_papeis_config ALTER COLUMN cupom SET DEFAULT false;
ALTER TABLE wa_papeis_config ALTER COLUMN carne SET DEFAULT false;
ALTER TABLE wa_papeis_config ADD COLUMN IF NOT EXISTS texto_cupom TEXT;
ALTER TABLE wa_papeis_config ADD COLUMN IF NOT EXISTS texto_carne TEXT;

COMMENT ON COLUMN wa_papeis_config.texto_cupom IS
  'Frase da loja embaixo do QR do cupom (1 a 70 letras, sem HTML). NULL = texto padrao.';
COMMENT ON COLUMN wa_papeis_config.texto_carne IS
  'Frase da loja embaixo do QR do carne na bobina (1 a 70 letras, sem HTML). NULL = texto padrao.';
