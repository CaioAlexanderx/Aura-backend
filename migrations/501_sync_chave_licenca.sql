-- ============================================================
-- 501 — sync_chave_licenca: a chave Ed25519 da licenca offline, gerada
-- pelo proprio servidor (ap-07b, 12/12/2026).
--
-- Antes a chave privada vinha so da variavel OFFLINE_LICENSE_PRIVATE_KEY,
-- que alguem teria de gerar e colar no Railway. Agora, sem a variavel, o
-- servidor gera a chave no primeiro uso e guarda aqui, CIFRADA com a
-- chave-mestra CERT_MASTER_KEY (a mesma dos certificados A1, AES-256-GCM,
-- src/utils/secretCrypto.js). Ninguem precisa ver a chave.
-- A variavel, se existir, continua valendo e tem prioridade.
--
-- Uma linha so (id = 1). Aditiva: tabela nova.
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_chave_licenca (
  id                SMALLINT    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  privada_cifrada   TEXT        NOT NULL,
  publica           TEXT        NOT NULL,
  criada_em         TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE sync_chave_licenca IS
  'ap-07b: chave Ed25519 da licenca offline, cifrada com CERT_MASTER_KEY. Uma linha. A variavel OFFLINE_LICENSE_PRIVATE_KEY tem prioridade.';
