-- ============================================================
-- 505 — PIN do operador do Caixa no app para PC (card ap-33)
--
-- Quem opera o Caixa é a vendedora (employees; a venda leva employee_id).
-- No app para PC, trocar de operador é tocar no nome e digitar um PIN de 4
-- dígitos, inclusive sem internet. O PIN NUNCA é guardado em claro: só o
-- PBKDF2-SHA256 (sal aleatório por PIN, muitas iterações). Tabela própria,
-- e não coluna em employees, para o hash nunca sair num SELECT * das rotas
-- de funcionários.
--
-- Descida (docs/CONTRACT_SYNC_OFFLINE.md, seção 4): o PIN desce dentro do
-- `vendedor`, só para aparelho cadastrado, e nem o hash daqui desce: desce
-- um verificador por aparelho (HMAC do hash com o device_id). Para isso o
-- gatilho abaixo grava 'vendedor'/'upsert' na sync_changes quando o PIN
-- muda; o pull relê o estado atual (como para as outras entidades).
--
-- Aditiva e idempotente. Sem a tabela, a descida segue sem PIN e as rotas
-- de PIN respondem 503 MIGRATION_PENDENTE (código defensivo para 42P01).
-- ============================================================

CREATE TABLE IF NOT EXISTS employee_pins (
  employee_id  UUID PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  company_id   UUID        NOT NULL,
  algoritmo    TEXT        NOT NULL DEFAULT 'pbkdf2-sha256',
  iteracoes    INTEGER     NOT NULL,
  sal          TEXT        NOT NULL,
  hash         TEXT        NOT NULL,
  definido_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  definido_por UUID
);

COMMENT ON TABLE employee_pins IS
  'ap-33: hash do PIN de 4 digitos do operador do Caixa (PBKDF2-SHA256, nunca em claro). Ver docs/CONTRACT_SYNC_OFFLINE.md.';
COMMENT ON COLUMN employee_pins.sal IS 'Sal aleatorio de 16 bytes, base64url.';
COMMENT ON COLUMN employee_pins.hash IS 'PBKDF2-SHA256(pin, sal, iteracoes), 32 bytes base64url. Nunca desce para o aparelho.';

CREATE INDEX IF NOT EXISTS idx_employee_pins_company ON employee_pins (company_id);

-- Só o backend lê e grava (o papel do backend ignora RLS); fora da API pública.
ALTER TABLE employee_pins ENABLE ROW LEVEL SECURITY;

-- PIN definido, trocado ou apagado → o vendedor desce de novo.
CREATE OR REPLACE FUNCTION sync_registrar_pin()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_linha employee_pins%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN v_linha := OLD; ELSE v_linha := NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.hash = OLD.hash AND NEW.sal = OLD.sal
     AND NEW.iteracoes = OLD.iteracoes AND NEW.company_id = OLD.company_id THEN
    RETURN NULL;
  END IF;
  INSERT INTO sync_changes (company_id, entidade, entidade_id, acao)
  VALUES (v_linha.company_id, 'vendedor', v_linha.employee_id, 'upsert');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_pin ON employee_pins;
CREATE TRIGGER trg_sync_pin
  AFTER INSERT OR UPDATE OR DELETE ON employee_pins
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_pin();
