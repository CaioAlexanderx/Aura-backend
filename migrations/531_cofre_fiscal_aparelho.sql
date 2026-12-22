-- ============================================================
-- 531 — Cofre fiscal do computador (ap-54b). 22/12/2026.
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 9.
--
-- POR QUÊ: para assinar a NFC-e sem internet (contingência tpEmis=9, cards
-- ap-55a/55b), o computador precisa do certificado A1 da loja, da senha dele
-- e do CSC. O servidor já guarda os três cifrados com CERT_MASTER_KEY
-- (company_certificates, nfce_config.csc_token_enc) para a emissão online.
-- Esta tabela NÃO guarda nenhum deles: guarda só QUEM pode receber.
--
-- O QUE CRIA: sync_cofre_fiscal, uma linha por computador (sync_devices):
--   - chave_publica: chave X25519 que o próprio computador gerou e guarda a
--     privada no cofre do sistema. O material sai do servidor cifrado para
--     ela: no caminho e na tela do painel só passa texto cifrado.
--   - permitido_em/por: o dono (ou admin) permitiu "que este computador
--     emita em contingência". Sem isso o servidor não entrega nada.
--     Desligar limpa a chave (o computador cadastra outra e o dono permite
--     de novo). Cada mudança vai também para o audit_log.
--   - ultima_entrega_em/ultima_versao/entregas: quando e qual versão do
--     material saiu (a versão é um HMAC, nunca o segredo).
--
-- Aditiva e idempotente. Sem esta migration as rotas novas respondem 503
-- MIGRATION_PENDENTE e a lista de aparelhos sai com cofre_fiscal null.
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_cofre_fiscal (
  device_id            TEXT        PRIMARY KEY REFERENCES sync_devices(id) ON DELETE CASCADE,
  company_id           UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  chave_publica        TEXT        CHECK (chave_publica IS NULL OR chave_publica ~ '^x25519:[A-Za-z0-9_-]{43}$'),
  chave_registrada_em  TIMESTAMPTZ,
  permitido_em         TIMESTAMPTZ,
  permitido_por        UUID        REFERENCES users(id) ON DELETE SET NULL,
  desligado_em         TIMESTAMPTZ,
  desligado_por        UUID        REFERENCES users(id) ON DELETE SET NULL,
  ultima_entrega_em    TIMESTAMPTZ,
  ultima_versao        TEXT,
  entregas             INTEGER     NOT NULL DEFAULT 0,
  atualizado_em        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Permitir exige a chave do computador já cadastrada.
  CONSTRAINT ck_cofre_fiscal_permitido_com_chave CHECK (permitido_em IS NULL OR chave_publica IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_sync_cofre_fiscal_company
  ON sync_cofre_fiscal (company_id);

COMMENT ON TABLE sync_cofre_fiscal IS
  'ap-54b: quais computadores podem receber o certificado A1, a senha e o CSC (cifrados para a chave X25519 do computador). Nenhum segredo aqui. Ver docs/CONTRACT_SYNC_OFFLINE.md, seção 9.';
COMMENT ON COLUMN sync_cofre_fiscal.chave_publica IS
  'Chave pública X25519 do computador (x25519:<32 bytes base64url>). A privada fica só no cofre do sistema do computador.';
COMMENT ON COLUMN sync_cofre_fiscal.ultima_versao IS
  'HMAC (chave derivada da CERT_MASTER_KEY) do material entregue. Não revela o segredo; serve para o computador saber quando buscar de novo.';

ALTER TABLE sync_cofre_fiscal ENABLE ROW LEVEL SECURITY;
