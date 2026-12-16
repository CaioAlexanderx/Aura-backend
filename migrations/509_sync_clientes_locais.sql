-- ============================================================
-- 509 — sync_clientes_locais: cliente criado offline (ap-13a)
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 3 (cliente.criar).
--
-- O aparelho cria a cliente sem internet com um id próprio
-- (customer_local_id, UUID) e as vendas dela levam esse id. Quando a
-- operação cliente.criar chega pelo /sync/push, o servidor cria a cliente
-- (ou junta com uma que já existe, mesmo CPF/CNPJ etc.) e grava aqui o mapa
-- id local -> customers.id. A venda que chega depois com customer_local_id
-- usa este mapa.
--
-- REGRAS
--   - Um id local vale para a empresa inteira (PK company_id +
--     customer_local_id): é UUID gerado no aparelho, não se repete.
--   - customer_id SEM chave estrangeira de propósito: se a cliente for
--     apagada no servidor, o mapa fica e a venda que chegar depois entra com
--     pendência CLIENTE_APAGADO (em vez de "id local desconhecido").
--   - Cliente juntada a outra pelo CRM (customers.merged_into_id) é seguida
--     no código, não aqui.
--   - O INSERT no mapa grava 'cliente'/'upsert' na sync_changes, para a
--     cliente descer de novo no pull com `ids_locais` (o aparelho troca a
--     cópia local pelo id do servidor). Vale também quando a cliente foi
--     juntada com uma que já existia (ela não mudou, mas o mapa sim).
--
-- Aditiva e idempotente. Sem a tabela, cliente.criar e a venda com
-- customer_local_id ficam na fila do aparelho (adiar), como antes.
-- ============================================================

CREATE TABLE IF NOT EXISTS sync_clientes_locais (
  company_id         UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_local_id  UUID        NOT NULL,
  customer_id        UUID        NOT NULL,
  device_id          TEXT        REFERENCES sync_devices(id),
  op_id              UUID,
  juntado            BOOLEAN     NOT NULL DEFAULT false,
  criterio           TEXT,
  criado_em          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, customer_local_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_clientes_locais_cliente
  ON sync_clientes_locais (customer_id);

-- Só o backend lê e grava (o papel do backend ignora RLS); fora da API pública.
ALTER TABLE sync_clientes_locais ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE sync_clientes_locais IS
  'ap-13a: cliente criada offline (customer_local_id do aparelho) -> customers.id. Preenchida pelo cliente.criar do /sync/push.';
COMMENT ON COLUMN sync_clientes_locais.juntado IS
  'true = a cliente do aparelho foi juntada com uma que já existia (não criou cadastro novo).';
COMMENT ON COLUMN sync_clientes_locais.criterio IS
  'Por onde juntou: cpf_cnpj, telefone ou email. NULL quando criou cadastro novo.';

-- A cliente desce de novo no pull com ids_locais (ver cabeçalho).
CREATE OR REPLACE FUNCTION sync_registrar_cliente_local()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_empresa UUID;
BEGIN
  SELECT company_id INTO v_empresa FROM customers WHERE id = NEW.customer_id;
  IF v_empresa IS NOT NULL THEN
    INSERT INTO sync_changes (company_id, entidade, entidade_id, acao)
    VALUES (v_empresa, 'cliente', NEW.customer_id, 'upsert');
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_cliente_local ON sync_clientes_locais;
CREATE TRIGGER trg_sync_cliente_local
  AFTER INSERT ON sync_clientes_locais
  FOR EACH ROW EXECUTE FUNCTION sync_registrar_cliente_local();
