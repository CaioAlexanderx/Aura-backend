-- ============================================================
-- 478 — WhatsApp no Essencial: 14 dias para quem usou (28/11/2026)
--
-- Estrategia de planos aprovada pelo Caio: quem assinou o Essencial e "usou"
-- o WhatsApp no teste (ligou o numero e trocou ao menos 1 mensagem pela Aura)
-- ganha 14 dias com 50 avisos e 5 novidades. No fim, nada mais sai pela Aura,
-- a loja fica ADORMECIDA (credenciais guardadas, webhook e fila ignoram) e
-- recebe um e-mail com os numeros dela.
--
--   wa_essencial            uma linha por loja: quando "usou", os 14 dias,
--                           quando adormeceu e o e-mail do fim.
--   wa_saldo_lancamentos.grupo  separa o saldo dos 14 dias ('bonus14') do
--                           saldo do teste (nulo): os dois usam a fonte
--                           boas_vindas e nao podem se misturar.
--
-- Aditiva e idempotente; sem CONCURRENTLY. Caminho de volta:
--   DROP TABLE IF EXISTS wa_essencial;
--   ALTER TABLE wa_saldo_lancamentos DROP COLUMN IF EXISTS grupo;
-- ============================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE wa_saldo_lancamentos ADD COLUMN IF NOT EXISTS grupo TEXT;

CREATE TABLE IF NOT EXISTS wa_essencial (
  company_id       UUID        PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  usou_em          TIMESTAMPTZ,
  bonus_inicio     TIMESTAMPTZ,
  bonus_fim        TIMESTAMPTZ,
  adormecida_em    TIMESTAMPTZ,
  email_fim_em     TIMESTAMPTZ,
  email_fim_status TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE wa_essencial IS
  'WhatsApp no Essencial: usou no teste, 14 dias de bonus, adormecimento no fim e e-mail com os numeros (services/waEssencial).';
