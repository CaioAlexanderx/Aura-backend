-- ============================================================
-- 482 — Troca de plano pendente (E3, 29/11/2026)
--
-- Por que: o /billing/subscribe apagava a assinatura atual na Asaas e gravava
-- o plano novo em companies ANTES do pagamento. Quem gerava o Pix e desistia
-- ficava sem assinatura, no plano novo e bloqueado. Agora gerar o Pix (ou o
-- cartao em analise) nao muda a loja: a assinatura nova e criada na Asaas e a
-- pendencia fica aqui. So a confirmacao do pagamento grava plano, ciclo e
-- assinatura em companies e cancela a antiga.
--
--   plano_pendencias    uma linha por troca: pendente -> aplicada, ou
--                       expirada / substituida (pagamento nao veio ou foi
--                       gerado outro). Uma so 'pendente' por loja (indice).
--   antiga_*            assinatura que a loja tinha; o cancelamento dela e
--                       tentado de novo ate dar certo (job).
--   subscription_ended_at  quando a assinatura da pendencia morta foi
--                       encerrada na Asaas (nulo = ainda por encerrar).
--   proxima_tentativa_em   espera crescente (5 min * 2^n, teto 1 dia) do job.
--   promocao_pendente_em   pagamento confirmado cuja promocao nao foi gravada (ou
--                       nao terminou de liberar a loja): o job repete.
--                       promocao_payment_id e a cobranca paga.
--   recriar_pendente       troca paga depois de a assinatura ser apagada: a
--                       recorrencia ainda precisa ser recriada.
--
-- Aditiva e idempotente; sem CONCURRENTLY. Plano e ciclo em TEXT (companies.plan
-- e enum). Caminho de volta:
--   DROP TABLE IF EXISTS plano_pendencias;
-- ============================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS plano_pendencias (
  id                      UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id              UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  status                  TEXT        NOT NULL DEFAULT 'pendente'
                          CHECK (status IN ('pendente', 'aplicada', 'expirada', 'substituida')),
  plano                   TEXT        NOT NULL,
  ciclo                   TEXT        NOT NULL,
  billing_type            TEXT        NOT NULL,
  valor                   NUMERIC(12,2),
  asaas_subscription_id   TEXT        NOT NULL,
  asaas_payment_id        TEXT,
  proximo_vencimento      DATE,
  expira_em               TIMESTAMPTZ NOT NULL,
  antiga_subscription_id  TEXT,
  antiga_cancelada_em     TIMESTAMPTZ,
  subscription_ended_at   TIMESTAMPTZ,
  tentativas              INTEGER     NOT NULL DEFAULT 0,
  ultimo_erro             TEXT,
  proxima_tentativa_em    TIMESTAMPTZ,
  recriar_pendente        BOOLEAN     NOT NULL DEFAULT FALSE,
  pago_em                 DATE,
  promocao_pendente_em    TIMESTAMPTZ,
  promocao_payment_id     TEXT,
  coupon_id               UUID,
  coupon_code             TEXT,
  coupon_reservado        BOOLEAN     NOT NULL DEFAULT FALSE,
  dados                   JSONB       NOT NULL DEFAULT '{}'::jsonb,
  motivo                  TEXT,
  aplicada_em             TIMESTAMPTZ,
  encerrada_em            TIMESTAMPTZ,
  -- clock_timestamp: a ordem em que as trocas foram geradas decide qual vale.
  created_at              TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE plano_pendencias ADD COLUMN IF NOT EXISTS promocao_pendente_em TIMESTAMPTZ;
ALTER TABLE plano_pendencias ADD COLUMN IF NOT EXISTS promocao_payment_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS ux_plano_pendencias_uma_pendente
  ON plano_pendencias (company_id) WHERE status = 'pendente';
CREATE INDEX IF NOT EXISTS ix_plano_pendencias_assinatura
  ON plano_pendencias (asaas_subscription_id);
CREATE INDEX IF NOT EXISTS ix_plano_pendencias_pagamento
  ON plano_pendencias (asaas_payment_id) WHERE asaas_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_plano_pendencias_promocao
  ON plano_pendencias (updated_at) WHERE promocao_pendente_em IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_plano_pendencias_manutencao
  ON plano_pendencias (status, expira_em);

COMMENT ON TABLE plano_pendencias IS
  'E3: troca de plano aguardando o pagamento confirmado. companies so muda na confirmacao (services/planoPendente).';
