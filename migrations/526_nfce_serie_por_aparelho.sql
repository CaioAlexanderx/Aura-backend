-- ============================================================
-- 526 — Série de NFC-e por computador (caixa) do modo offline.
-- Card ap-54a do plano Apps Aura (Fase 5, primeiro passo). 19/12/2026.
-- Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 8.
--
-- POR QUÊ: em SP a loja que emite NFC-e, quando fica sem internet, tem de
-- emitir em contingência offline (tpEmis=9) assinada no próprio computador,
-- imprimir o DANFE na hora e transmitir até o próximo dia útil (Portaria SRE
-- 40/2024). Hoje há UMA série e UM contador por empresa (nfce_config). Dois
-- computadores offline usando o mesmo contador gerariam a mesma série+número.
-- A Resolução Conjunta SEFAZ-SP 32.727/2025 permite série por ponto de venda,
-- com termo lavrado no livro RUDFTO da loja. É o que este arquivo prepara:
-- cada aparelho (sync_devices, migration 498) ganha uma série só dele, com
-- contador próprio, reservado no servidor em blocos.
--
-- REGRAS (núcleo fiscal: nunca duas notas com a mesma série+número na empresa):
--   1. Uma série por aparelho, para sempre. Aparelho revogado mantém a linha:
--      a série dele nunca volta a ser dada a outro. Reinstalar = aparelho novo
--      = série nova (o contador do aparelho antigo nunca é reaproveitado).
--   2. Séries 1 e 2 ficam sempre com a emissão online (defaults de
--      nfce_config.serie_nfce e serie_sefaz_sp). Também ficam de fora a série
--      atual da emissão online (serie_nfce, serie_sefaz_sp) e qualquer série
--      que já apareça numa NFC-e da empresa (nfce_emissions, tipos que não são
--      NF-e 55). Faixa dos aparelhos: 3 a 889.
--   3. O caminho inverso também é travado: nfce_config não aceita mudar
--      serie_nfce/serie_sefaz_sp para a série de um aparelho (gatilho abaixo).
--   4. Atribuir e mudar a série online passam pelo mesmo advisory lock da
--      empresa, então não há corrida entre os dois.
--   5. Números: o servidor reserva blocos [inicio, fim] para o aparelho
--      (nfce_reservar_numeros_aparelho). Cada número sai uma vez só; o pedido
--      repetido (mesmo pedido_id) devolve o mesmo bloco.
--
-- A emissão online não muda nada: continua usando nfce_config.serie_nfce /
-- next_number e serie_sefaz_sp / next_number_sefaz_sp. O gatilho em
-- nfce_config só dispara em INSERT ou UPDATE das colunas de série (o
-- incremento de next_number não passa por ele).
--
-- Aditiva e idempotente. Sem esta migration o backend segue igual e a série
-- dos aparelhos sai null (código defensivo 42P01/42883 no serviço).
-- ============================================================

-- ===== 1. Série de cada aparelho =====

CREATE TABLE IF NOT EXISTS nfce_series_aparelho (
  device_id           TEXT        PRIMARY KEY REFERENCES sync_devices(id) ON DELETE CASCADE,
  company_id          UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  serie               INTEGER     NOT NULL CHECK (serie BETWEEN 3 AND 889),
  -- Próximo número ainda NÃO reservado para o aparelho (marca d'água).
  proximo_numero      BIGINT      NOT NULL DEFAULT 1 CHECK (proximo_numero BETWEEN 1 AND 1000000000),
  -- Maior número que o aparelho disse ter usado (informativo; a verdade
  -- fiscal vem das notas transmitidas, card ap-55c).
  ultimo_informado    INTEGER,
  ultimo_informado_em TIMESTAMPTZ,
  atribuida_em        TIMESTAMPTZ NOT NULL DEFAULT now(),
  atribuida_por       UUID        REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT uq_nfce_series_aparelho_serie UNIQUE (company_id, serie)
);

COMMENT ON TABLE nfce_series_aparelho IS
  'ap-54a: série de NFC-e exclusiva de cada aparelho do modo offline. Nunca apagada nem reaproveitada (aparelho revogado mantém a série). Ver docs/CONTRACT_SYNC_OFFLINE.md, seção 8.';
COMMENT ON COLUMN nfce_series_aparelho.proximo_numero IS
  'Próximo número livre para reserva (o bloco seguinte começa aqui). Só sobe.';

ALTER TABLE nfce_series_aparelho ENABLE ROW LEVEL SECURITY;

-- ===== 2. Blocos de números reservados =====

CREATE TABLE IF NOT EXISTS nfce_series_aparelho_reservas (
  id            BIGSERIAL   PRIMARY KEY,
  company_id    UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  device_id     TEXT        NOT NULL REFERENCES sync_devices(id) ON DELETE CASCADE,
  serie         INTEGER     NOT NULL,
  inicio        INTEGER     NOT NULL CHECK (inicio >= 1),
  fim           INTEGER     NOT NULL CHECK (fim >= inicio AND fim <= 999999999),
  pedido_id     UUID        NOT NULL,
  reservado_em  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_nfce_reservas_pedido UNIQUE (device_id, pedido_id)
);

CREATE INDEX IF NOT EXISTS idx_nfce_reservas_device
  ON nfce_series_aparelho_reservas (device_id, inicio DESC);

COMMENT ON TABLE nfce_series_aparelho_reservas IS
  'ap-54a: blocos de números de NFC-e entregues a cada aparelho. Sobra de bloco de aparelho aposentado é faixa a inutilizar (card futuro).';

ALTER TABLE nfce_series_aparelho_reservas ENABLE ROW LEVEL SECURITY;

-- ===== 3. Séries que a emissão online usa ou já usou =====

CREATE OR REPLACE FUNCTION nfce_series_da_emissao_online(p_company UUID)
RETURNS SETOF INTEGER LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN QUERY SELECT 1 UNION SELECT 2;
  RETURN QUERY SELECT c.serie_nfce FROM nfce_config c
                WHERE c.company_id = p_company AND c.serie_nfce IS NOT NULL;
  BEGIN
    RETURN QUERY SELECT c.serie_sefaz_sp FROM nfce_config c
                  WHERE c.company_id = p_company AND c.serie_sefaz_sp IS NOT NULL;
  EXCEPTION WHEN undefined_column THEN NULL; -- migration 237 ausente
  END;
  -- Histórico: toda série que já saiu numa NFC-e (modelo 65) da empresa.
  -- NF-e 55 tem numeração própria por modelo e fica de fora.
  RETURN QUERY SELECT DISTINCT e.serie FROM nfce_emissions e
                WHERE e.company_id = p_company AND e.serie IS NOT NULL
                  AND (e.tipo IS NULL OR e.tipo NOT LIKE 'nfe%');
END;
$$;

-- ===== 4. Atribuir a série de um aparelho =====
-- p_serie NULL = a menor livre entre 3 e 889. Idempotente: aparelho que já
-- tem série recebe a mesma (pedir outra série dá SERIE_JA_ATRIBUIDA).
-- Erros (ERRCODE P0001, MESSAGE = código): DEVICE_NOT_FOUND, DEVICE_REVOKED,
-- SERIE_INVALIDA, SERIE_EM_USO, SERIE_JA_ATRIBUIDA, SEM_SERIE_LIVRE.

CREATE OR REPLACE FUNCTION nfce_atribuir_serie_aparelho(
  p_company UUID, p_device TEXT, p_serie INTEGER, p_user UUID
) RETURNS nfce_series_aparelho LANGUAGE plpgsql AS $$
DECLARE
  v_dev   sync_devices%ROWTYPE;
  v_linha nfce_series_aparelho%ROWTYPE;
  v_serie INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('nfce_serie:' || p_company::text));

  SELECT * INTO v_dev FROM sync_devices WHERE id = p_device AND company_id = p_company;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DEVICE_NOT_FOUND'; END IF;

  SELECT * INTO v_linha FROM nfce_series_aparelho WHERE device_id = p_device;
  IF FOUND THEN
    IF p_serie IS NOT NULL AND p_serie <> v_linha.serie THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_JA_ATRIBUIDA', DETAIL = v_linha.serie::text;
    END IF;
    RETURN v_linha;
  END IF;

  IF v_dev.revogado_em IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DEVICE_REVOKED';
  END IF;

  IF p_serie IS NOT NULL THEN
    IF p_serie < 3 OR p_serie > 889 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_INVALIDA';
    END IF;
    IF p_serie IN (SELECT s FROM nfce_series_da_emissao_online(p_company) s)
       OR EXISTS (SELECT 1 FROM nfce_series_aparelho WHERE company_id = p_company AND serie = p_serie) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_EM_USO';
    END IF;
    v_serie := p_serie;
  ELSE
    SELECT g INTO v_serie FROM generate_series(3, 889) g
     WHERE g NOT IN (SELECT s FROM nfce_series_da_emissao_online(p_company) s WHERE s IS NOT NULL)
       AND g NOT IN (SELECT serie FROM nfce_series_aparelho WHERE company_id = p_company)
     ORDER BY g LIMIT 1;
    IF v_serie IS NULL THEN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SEM_SERIE_LIVRE'; END IF;
  END IF;

  INSERT INTO nfce_series_aparelho (device_id, company_id, serie, atribuida_por)
  VALUES (p_device, p_company, v_serie, p_user)
  RETURNING * INTO v_linha;
  RETURN v_linha;
END;
$$;

-- ===== 5. Reservar um bloco de números =====
-- Devolve (serie, inicio, fim, repetido). Mesmo pedido_id = mesmo bloco.
-- Erros: SEM_SERIE, DEVICE_REVOKED, QUANTIDADE_INVALIDA, SERIE_ESGOTADA.

CREATE OR REPLACE FUNCTION nfce_reservar_numeros_aparelho(
  p_company UUID, p_device TEXT, p_qtd INTEGER, p_pedido UUID, p_ultimo_usado INTEGER
) RETURNS TABLE (serie INTEGER, inicio INTEGER, fim INTEGER, repetido BOOLEAN)
LANGUAGE plpgsql AS $$
DECLARE
  v_linha nfce_series_aparelho%ROWTYPE;
  v_res   nfce_series_aparelho_reservas%ROWTYPE;
  v_rev   TIMESTAMPTZ;
BEGIN
  IF p_qtd IS NULL OR p_qtd < 1 OR p_qtd > 1000 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'QUANTIDADE_INVALIDA';
  END IF;

  SELECT * INTO v_linha FROM nfce_series_aparelho
   WHERE device_id = p_device AND company_id = p_company
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SEM_SERIE'; END IF;

  IF p_ultimo_usado IS NOT NULL AND p_ultimo_usado >= 1 THEN
    UPDATE nfce_series_aparelho
       SET ultimo_informado = GREATEST(COALESCE(ultimo_informado, 0), p_ultimo_usado),
           ultimo_informado_em = now()
     WHERE device_id = p_device;
  END IF;

  SELECT * INTO v_res FROM nfce_series_aparelho_reservas r
   WHERE r.device_id = p_device AND r.pedido_id = p_pedido;
  IF FOUND THEN
    RETURN QUERY SELECT v_res.serie, v_res.inicio, v_res.fim, true;
    RETURN;
  END IF;

  SELECT revogado_em INTO v_rev FROM sync_devices WHERE id = p_device;
  IF v_rev IS NOT NULL THEN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'DEVICE_REVOKED'; END IF;

  IF v_linha.proximo_numero + p_qtd - 1 > 999999999 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_ESGOTADA';
  END IF;

  UPDATE nfce_series_aparelho
     SET proximo_numero = proximo_numero + p_qtd
   WHERE device_id = p_device;

  INSERT INTO nfce_series_aparelho_reservas (company_id, device_id, serie, inicio, fim, pedido_id)
  VALUES (p_company, p_device, v_linha.serie, v_linha.proximo_numero::int,
          (v_linha.proximo_numero + p_qtd - 1)::int, p_pedido)
  RETURNING * INTO v_res;

  RETURN QUERY SELECT v_res.serie, v_res.inicio, v_res.fim, false;
END;
$$;

-- ===== 6. Trava no caminho inverso: a série online não vira a de um aparelho =====

CREATE OR REPLACE FUNCTION nfce_config_serie_nao_e_de_aparelho()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_sefaz INTEGER;
BEGIN
  BEGIN
    v_sefaz := NEW.serie_sefaz_sp;
  EXCEPTION WHEN undefined_column THEN v_sefaz := NULL;
  END;
  PERFORM pg_advisory_xact_lock(hashtext('nfce_serie:' || NEW.company_id::text));
  IF EXISTS (SELECT 1 FROM nfce_series_aparelho a
              WHERE a.company_id = NEW.company_id
                AND a.serie IN (NEW.serie_nfce, v_sefaz)) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_DE_APARELHO',
      HINT = 'Esta série é de um computador do modo offline (ap-54a). Escolha outra.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_nfce_config_serie_aparelho ON nfce_config;
CREATE TRIGGER trg_nfce_config_serie_aparelho
  BEFORE INSERT OR UPDATE OF serie_nfce, serie_sefaz_sp ON nfce_config
  FOR EACH ROW EXECUTE FUNCTION nfce_config_serie_nao_e_de_aparelho();
