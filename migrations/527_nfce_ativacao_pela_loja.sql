-- ============================================================
-- 527 — NFC-e ligada pela própria loja (reforma 2027, F1-8). 20/12/2026.
-- Contrato: docs/CONTRACT_NFCE_ATIVACAO.md.
--
-- POR QUÊ: até aqui só a equipe da Aura ligava a NFC-e de uma loja
-- (routes/adminAuraNotas.js). Com o MEI obrigado a emitir nota em toda venda
-- a partir de 01/01/2027, a loja passa a fazer isso sozinha, em quatro passos
-- (dados do CNPJ, código da Sefaz, numeração, teste e ligação).
--
-- O QUE CRIA (só tabelas novas; nfce_config e companies não mudam de forma):
--   1. nfce_ativacao — uma linha por empresa, com o que a loja já confirmou e
--      o último teste de conexão. teste_hash é a impressão digital da
--      configuração testada: ligar exige teste certo, de até 15 minutos e da
--      MESMA configuração. Fica fora de nfce_config de propósito: o
--      POST /nfce/config devolve a linha inteira e o contrato dele não muda.
--   2. nfce_ativacao_pedidos — loja de estado que a equipe liga. Um pedido
--      aberto por empresa.
--
-- Nenhum segredo aqui: o CSC continua só em nfce_config.csc_token_enc.
-- Aditiva e idempotente. Sem esta migration a rota responde 503
-- ATIVACAO_INDISPONIVEL e a emissão segue igual.
-- ============================================================

CREATE TABLE IF NOT EXISTS nfce_ativacao (
  company_id              UUID        PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,

  -- Passo 1: a loja conferiu inscrição estadual e endereço.
  dados_confirmados_em    TIMESTAMPTZ,
  dados_confirmados_por   UUID        REFERENCES users(id) ON DELETE SET NULL,

  -- Passo 2: quando o CSC foi salvo pela loja; em MG, quando ela disse que já
  -- liberou o ambiente de produção no SIARE.
  csc_salvo_em            TIMESTAMPTZ,
  producao_liberada_em    TIMESTAMPTZ,

  -- Passo 3: 'nova' (primeira vez), 'continua' (mesma série do outro sistema)
  -- ou 'serie_propria' (segue emitindo pelo outro sistema também).
  numeracao_modo          TEXT        CHECK (numeracao_modo IN ('nova', 'continua', 'serie_propria')),
  numeracao_confirmada_em TIMESTAMPTZ,

  -- Passo 4: último teste de conexão.
  teste_em                TIMESTAMPTZ,
  teste_ok                BOOLEAN,
  teste_hash              TEXT,
  teste_numero            INTEGER,
  teste_motivo            TEXT,
  teste_codigo            TEXT,

  -- Ligada por esta tela (loja ligada pela equipe fica com NULL).
  ativada_em              TIMESTAMPTZ,
  ativada_por             UUID        REFERENCES users(id) ON DELETE SET NULL,

  -- A equipe da Aura desligou uma loja que emitia: religar passa pela equipe.
  desligada_em            TIMESTAMPTZ,

  -- Última troca de CSC ou inscrição com a nota já ligada: pede
  -- teste novo, mas nunca desliga quem já emite.
  mudou_em                TIMESTAMPTZ,

  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE nfce_ativacao IS
  'F1-8: o que a loja confirmou para ligar a própria NFC-e e o último teste de conexão. Sem segredo (o CSC fica em nfce_config.csc_token_enc).';
COMMENT ON COLUMN nfce_ativacao.teste_hash IS
  'SHA-256 da configuração testada (CNPJ, IE, endereço, CSC cifrado, série, certificado). Ligar exige que seja igual ao da configuração atual.';

ALTER TABLE nfce_ativacao ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS nfce_ativacao_pedidos (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  uf          VARCHAR(2)  NOT NULL,
  user_id     UUID        REFERENCES users(id) ON DELETE SET NULL,
  status      TEXT        NOT NULL DEFAULT 'pendente'
              CHECK (status IN ('pendente', 'em_andamento', 'ativado', 'cancelado')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_nfce_ativacao_pedido_aberto
  ON nfce_ativacao_pedidos (company_id) WHERE status IN ('pendente', 'em_andamento');
CREATE INDEX IF NOT EXISTS idx_nfce_ativacao_pedidos_status
  ON nfce_ativacao_pedidos (status, created_at DESC);

COMMENT ON TABLE nfce_ativacao_pedidos IS
  'F1-8: pedido de ativação da NFC-e nos estados que a equipe da Aura liga. Um aberto por empresa.';

ALTER TABLE nfce_ativacao_pedidos ENABLE ROW LEVEL SECURITY;
