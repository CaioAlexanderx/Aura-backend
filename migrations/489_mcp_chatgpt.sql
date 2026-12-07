-- ============================================================
-- 489 — App da Aura no ChatGPT (MCP), v1 só leitura (07/12/2026)
--
-- Servidor OAuth 2.1 próprio da Aura para o ChatGPT (e, depois, o Claude):
--   mcp_oauth_clientes   clientes públicos do registro dinâmico (RFC 7591)
--   mcp_oauth_pedidos    pedido de autorização à espera da tela do app (10 min)
--   mcp_oauth_codigos    código de autorização, uso único (60 s)
--   mcp_conexoes         a conexão aprovada: quem, escopo e os tokens
--   mcp_refresh_usados   refresh tokens já trocados (reuso revoga a conexão)
--   mcp_chamadas         registro de cada chamada de ferramenta
--
-- Tokens e códigos ficam só como sha256 (hex). Nada de argumento com dado
-- pessoal no registro de chamadas.
-- Aditiva e idempotente; sem CONCURRENTLY e sem SET de sessão.
-- ============================================================

CREATE TABLE IF NOT EXISTS mcp_oauth_clientes (
  client_id     TEXT PRIMARY KEY,
  cliente       TEXT NOT NULL,               -- 'ChatGPT' | 'Claude' (do host do redirect)
  client_name   TEXT,                        -- o que o cliente mandou; nunca vai para a tela
  redirect_uris TEXT[] NOT NULL,
  criado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_oauth_pedidos (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id      TEXT NOT NULL REFERENCES mcp_oauth_clientes(client_id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  state          TEXT,
  code_challenge TEXT NOT NULL,
  scope          TEXT,
  resource       TEXT,
  situacao       TEXT NOT NULL DEFAULT 'pendente',   -- pendente | aprovado | negado
  user_id        UUID REFERENCES users(id) ON DELETE CASCADE,
  expira_em      TIMESTAMPTZ NOT NULL,
  decidido_em    TIMESTAMPTZ,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_conexoes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id         TEXT NOT NULL,
  cliente           TEXT NOT NULL,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id        UUID REFERENCES companies(id) ON DELETE CASCADE,  -- NULL quando todas
  todas             BOOLEAN NOT NULL DEFAULT false,
  access_hash       TEXT,
  access_expira_em  TIMESTAMPTZ,
  refresh_hash      TEXT,
  refresh_expira_em TIMESTAMPTZ,
  criada_em         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ultimo_uso_em     TIMESTAMPTZ,
  revogada_em       TIMESTAMPTZ,
  revogada_por      UUID,
  motivo_revogacao  TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_conexoes_access_hash_uq
  ON mcp_conexoes (access_hash) WHERE access_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS mcp_conexoes_refresh_hash_uq
  ON mcp_conexoes (refresh_hash) WHERE refresh_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS mcp_conexoes_user_idx    ON mcp_conexoes (user_id);
CREATE INDEX IF NOT EXISTS mcp_conexoes_company_idx ON mcp_conexoes (company_id);

CREATE TABLE IF NOT EXISTS mcp_oauth_codigos (
  code_hash      TEXT PRIMARY KEY,
  pedido_id      UUID REFERENCES mcp_oauth_pedidos(id) ON DELETE CASCADE,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id     UUID REFERENCES companies(id) ON DELETE CASCADE,
  todas          BOOLEAN NOT NULL DEFAULT false,
  expira_em      TIMESTAMPTZ NOT NULL,
  usado_em       TIMESTAMPTZ,
  conexao_id     UUID REFERENCES mcp_conexoes(id) ON DELETE SET NULL,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_refresh_usados (
  refresh_hash TEXT PRIMARY KEY,
  conexao_id   UUID NOT NULL REFERENCES mcp_conexoes(id) ON DELETE CASCADE,
  usado_em     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_chamadas (
  id          BIGSERIAL PRIMARY KEY,
  conexao_id  UUID NOT NULL REFERENCES mcp_conexoes(id) ON DELETE CASCADE,
  ferramenta  TEXT NOT NULL,
  duracao_ms  INTEGER,
  ok          BOOLEAN NOT NULL,
  erro        TEXT,                  -- só um código curto (bloqueio, permissao, limite, falha)
  criada_em   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS mcp_chamadas_conexao_idx ON mcp_chamadas (conexao_id, criada_em DESC);
