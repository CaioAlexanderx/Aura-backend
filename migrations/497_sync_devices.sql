-- ============================================================
-- 497 — sync_devices: computadores (e depois celulares) cadastrados para o
-- modo offline. Card ap-07 do plano Apps Aura (09/12/2026).
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, secao 1.
--
-- Cada aparelho instalado (Electron primeiro) se cadastra uma vez na empresa
-- e recebe uma licenca offline assinada (Ed25519) que vale 7 dias (D4). A
-- chave privada fica so no servidor (OFFLINE_LICENSE_PRIVATE_KEY); o aparelho
-- guarda a licenca e a chave publica para conferir.
--
-- Aditiva: tabela nova, nada existente muda. Sem limite de aparelhos no piloto
-- (decisao de 09/12); o limite por plano entra antes do lancamento.
-- Revogar = revogado_em preenchido. A linha nunca e apagada: as vendas que o
-- aparelho mandar depois (fila antiga) ainda precisam achar de onde vieram.
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_devices (
  id                  TEXT        PRIMARY KEY CHECK (id ~ '^dev_[0-9A-HJKMNP-TV-Z]{26}$'),
  company_id          UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  nome                TEXT        NOT NULL CHECK (length(btrim(nome)) BETWEEN 1 AND 60),
  plataforma          TEXT        NOT NULL CHECK (plataforma IN ('windows', 'mac', 'linux', 'ios', 'android')),
  app_version         TEXT,
  public_key_cliente  TEXT,
  cadastrado_por      UUID        REFERENCES users(id) ON DELETE SET NULL,
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now(),
  visto_em            TIMESTAMPTZ NOT NULL DEFAULT now(),
  licenca_emitida_em  TIMESTAMPTZ,
  licenca_expira_em   TIMESTAMPTZ,
  revogado_em         TIMESTAMPTZ,
  revogado_por        UUID        REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS sync_devices_company_idx
  ON sync_devices (company_id, criado_em DESC);

COMMENT ON TABLE sync_devices IS
  'Aparelhos do modo offline (ap-07). Licenca Ed25519 de 7 dias; revogar preenche revogado_em, nunca apaga.';
