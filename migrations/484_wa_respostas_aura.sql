-- ============================================================
-- 484 — WhatsApp: respostas da Aura (29/11/2026)
--
-- A Aura responde sozinha, sem IA e sem pagar nada, quatro coisas que a cliente pergunta no WhatsApp da loja:
-- parcelas em aberto, Pix da parcela, comprovante da ultima compra e horario. Cada opcao nasce DESLIGADA e a
-- lojista liga uma a uma (services/waRespostasAura).
--
--   wa_respostas_aura_config  as quatro chaves da loja (sem linha = tudo desligado)
--   wa_respostas_aura         uma linha por mensagem da cliente que passou pela porta: a UNIQUE (company_id,
--                             message_id) e a idempotencia da reentrega da Meta; o resto e o que a regra dos
--                             "5 por dia" e da "repeticao em 10 min" le, e a Aura saber qual foi a oferta do
--                             Pix (oferta_ref_id) quando a cliente responde "quero".
--
-- resultado: processando (decidiu responder) | respondeu | ignorada (nao respondeu; motivo diz por que) |
--            recusada (a fila nao despachou: limite, opt-out, lojista falou) | falhou.
-- Aditiva e idempotente. Conversa apagada leva as linhas junto; ref_id/oferta_ref_id (parcela ou venda) nao tem FK.
-- Caminho de volta:
--   DROP TABLE IF EXISTS wa_respostas_aura;
--   DROP TABLE IF EXISTS wa_respostas_aura_config;
-- ============================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS wa_respostas_aura_config (
  company_id  UUID        PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  parcelas    BOOLEAN     NOT NULL DEFAULT false,
  pix         BOOLEAN     NOT NULL DEFAULT false,
  comprovante BOOLEAN     NOT NULL DEFAULT false,
  horario     BOOLEAN     NOT NULL DEFAULT false,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wa_respostas_aura (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  conversation_id  UUID        NOT NULL REFERENCES hub_conversations(id) ON DELETE CASCADE,
  message_id       TEXT        NOT NULL,
  tipo             TEXT        CHECK (tipo IN ('parcelas', 'pix', 'comprovante', 'horario')),
  ref_id           UUID,
  oferta_ref_id    UUID,
  cliente_id       UUID,
  resultado        TEXT        NOT NULL DEFAULT 'processando'
                   CHECK (resultado IN ('processando', 'respondeu', 'ignorada', 'recusada', 'falhou')),
  motivo           TEXT,
  aguardando_antes TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wa_respostas_aura_msg UNIQUE (company_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_wa_respostas_aura_conversa
  ON wa_respostas_aura (conversation_id, created_at DESC);

ALTER TABLE wa_respostas_aura_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_respostas_aura        ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE wa_respostas_aura_config IS
  'Respostas da Aura no WhatsApp da loja: parcelas, pix, comprovante e horario (todas nascem desligadas).';
COMMENT ON TABLE wa_respostas_aura IS
  'Mensagem da cliente tratada pelas respostas da Aura. UNIQUE (company_id, message_id) = idempotencia; resultado/motivo = por que respondeu ou nao; oferta_ref_id = parcela cujo Pix a resposta ofereceu.';
