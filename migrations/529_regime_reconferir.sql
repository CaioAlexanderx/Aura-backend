-- 529_regime_reconferir.sql
-- F1-2 parte C (21/12/2026): regime tributário pela Receita no cadastro e na
-- troca de CNPJ. Quando a consulta à Receita falha (prazo, fonte fora do ar)
-- ou volta sem o dado do Simples/MEI, a empresa grava o regime de sempre e
-- fica marcada aqui para conferir de novo (services/regimeReconferir.js,
-- reconferirRegimesPendentes).
--
--   regime_reconferir_desde   NULL = nada pendente; preenchido = desde quando
--                             o regime espera a resposta da Receita.
--
-- O backend pode subir antes desta migration: sem a coluna, marcar e limpar
-- não fazem nada (42703 tratado) e o cadastro segue igual.
-- Idempotente. Reverter: ALTER TABLE companies DROP COLUMN IF EXISTS regime_reconferir_desde;

ALTER TABLE companies ADD COLUMN IF NOT EXISTS regime_reconferir_desde TIMESTAMPTZ;

COMMENT ON COLUMN companies.regime_reconferir_desde IS
  'Regime tributário a conferir na Receita desde (NULL = conferido ou sem pendência). F1-2 parte C.';

CREATE INDEX IF NOT EXISTS idx_companies_regime_reconferir
  ON companies (regime_reconferir_desde)
  WHERE regime_reconferir_desde IS NOT NULL;
