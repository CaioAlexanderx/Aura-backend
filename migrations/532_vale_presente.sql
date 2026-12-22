-- ============================================================
-- 532 — Vale-presente (22/12/2026)
--
-- A loja vende um vale-presente (um valor em reais, ao portador) e recebe ele
-- de volta como forma de pagamento. Regras em services/valePresente.js e no
-- parecer fiscal de 22/12/2026: vender o vale não é venda (sem nota, fora do
-- Faturamento); a compra paga com ele é venda inteira.
--
-- O QUE CRIA
--   vales_presente             um vale: código, valor, para quem, validade e a
--                              venda que o criou. Só vale na loja company_id.
--   vale_presente_movimentos   o razão do vale. SALDO = SUM(valor). Nunca se
--                              edita nem apaga linha: desfazer é outra linha.
--   vale_presente_pagamentos   em que forma entrou o dinheiro do vale vendido.
--                              Fica fora de sale_payments de propósito: lá a
--                              soma é a dos PRODUTOS (nota, comissão, edição
--                              da venda). O fechamento do caixa soma as duas.
--   sales.vale_presente_vendido  quanto daquela venda é vale-presente. Fora de
--                              total_amount (que continua só os produtos).
--
-- A venda só de vale-presente é uma linha em sales com type 'vale_presente' e
-- total_amount 0 (sales.type não tem CHECK).
--
-- Só aditiva e idempotente. Sem ela o backend responde 503 no vale-presente e
-- a venda comum segue igual.
-- Caminho de volta (sem vale vendido): DROP TABLE vale_presente_pagamentos,
--   vale_presente_movimentos, vales_presente; ALTER TABLE sales DROP COLUMN
--   vale_presente_vendido.
-- ============================================================

ALTER TABLE sales ADD COLUMN IF NOT EXISTS vale_presente_vendido NUMERIC(12,2);

COMMENT ON COLUMN sales.vale_presente_vendido IS
  'Quanto desta venda é vale-presente vendido. NÃO está em total_amount: vale vendido não é faturamento (532).';

CREATE TABLE IF NOT EXISTS vales_presente (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     UUID          NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  -- 8 caracteres sem O, 0, I e 1 (a tela mostra VP-XXXX-XXXX).
  codigo         TEXT          NOT NULL CHECK (codigo ~ '^[A-HJ-NP-Z2-9]{8}$'),
  valor_inicial  NUMERIC(12,2) NOT NULL CHECK (valor_inicial > 0),
  para_quem      TEXT          CHECK (para_quem IS NULL OR length(para_quem) <= 80),
  valido_ate     DATE          NOT NULL,
  sale_id        UUID          REFERENCES sales(id) ON DELETE SET NULL,
  -- Quem comprou, quando havia cliente no Caixa. Informativo: o vale é ao portador.
  comprador_id   UUID          REFERENCES customers(id) ON DELETE SET NULL,
  created_by     UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  cancelado_em   TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_vales_presente_codigo ON vales_presente (codigo);
CREATE INDEX IF NOT EXISTS idx_vales_presente_company ON vales_presente (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vales_presente_sale ON vales_presente (sale_id) WHERE sale_id IS NOT NULL;

COMMENT ON TABLE vales_presente IS
  'Vale-presente vendido no Caixa (532). O saldo não fica aqui: é a soma de vale_presente_movimentos.valor.';

CREATE TABLE IF NOT EXISTS vale_presente_movimentos (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID          NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  vale_id         UUID          NOT NULL REFERENCES vales_presente(id) ON DELETE CASCADE,
  tipo            TEXT          NOT NULL,
  -- Positivo põe saldo, negativo tira.
  valor           NUMERIC(12,2) NOT NULL,
  -- A venda (ou troca, ou devolução) que gerou a linha.
  sale_id         UUID          REFERENCES sales(id) ON DELETE SET NULL,
  -- Na devolução: a venda paga com o vale, de onde o valor volta.
  venda_usada_id  UUID          REFERENCES sales(id) ON DELETE SET NULL,
  created_by      UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  CONSTRAINT vale_presente_movimentos_tipo_valor CHECK (
       (tipo IN ('venda', 'devolucao', 'uso_desfeito') AND valor > 0)
    OR (tipo IN ('uso', 'cancelamento', 'devolucao_desfeita') AND valor < 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_vale_presente_mov_vale ON vale_presente_movimentos (vale_id);
CREATE INDEX IF NOT EXISTS idx_vale_presente_mov_sale ON vale_presente_movimentos (sale_id) WHERE sale_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vale_presente_mov_usada ON vale_presente_movimentos (venda_usada_id) WHERE venda_usada_id IS NOT NULL;
-- Um vale nasce uma vez, e cada venda gasta (ou desfaz) o mesmo vale uma vez.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vale_presente_mov_nasce
  ON vale_presente_movimentos (vale_id) WHERE tipo IN ('venda');
CREATE UNIQUE INDEX IF NOT EXISTS uq_vale_presente_mov_por_venda
  ON vale_presente_movimentos (vale_id, sale_id, tipo) WHERE tipo IN ('uso', 'uso_desfeito', 'cancelamento');

COMMENT ON TABLE vale_presente_movimentos IS
  'Razão do vale-presente (532). Saldo = SUM(valor). Desfazer é uma linha nova, nunca UPDATE ou DELETE.';

CREATE TABLE IF NOT EXISTS vale_presente_pagamentos (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID          NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sale_id     UUID          NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  method      TEXT          NOT NULL,
  amount      NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  sessao_id   UUID          REFERENCES caixa_sessoes(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vale_presente_pag_sale ON vale_presente_pagamentos (sale_id);
CREATE INDEX IF NOT EXISTS idx_vale_presente_pag_sessao ON vale_presente_pagamentos (sessao_id) WHERE sessao_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vale_presente_pag_company ON vale_presente_pagamentos (company_id, created_at DESC);

COMMENT ON TABLE vale_presente_pagamentos IS
  'Em que forma entrou o dinheiro do vale-presente vendido (532). Soma no fechamento do caixa; nunca em sale_payments.';

ALTER TABLE vales_presente ENABLE ROW LEVEL SECURITY;
ALTER TABLE vale_presente_movimentos ENABLE ROW LEVEL SECURITY;
ALTER TABLE vale_presente_pagamentos ENABLE ROW LEVEL SECURITY;
