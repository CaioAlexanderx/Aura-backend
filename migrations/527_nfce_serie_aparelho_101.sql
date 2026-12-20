-- 527_nfce_serie_aparelho_101.sql
-- ap-54a, ajuste do parecer fiscal (Célia, 20/12/2026): a série de NFC-e dos
-- computadores do modo offline começa na 101, não na 3. Séries baixas (3, 4…)
-- são as que outro emissor costuma ter usado antes de a loja chegar à Aura, e
-- a Aura só enxerga o histórico das notas que ela mesma emitiu.
--
-- Faixa nova: 101 a 889. Em produção nenhuma série tinha sido atribuída
-- (0 linhas em nfce_series_aparelho quando a 526 foi aplicada), então nada
-- muda de número. A trava antiga sai e a nova entra NOT VALID: uma base de
-- teste com série < 101 de antes continua de pé, e toda série nova é checada.
-- Idempotente.

ALTER TABLE nfce_series_aparelho DROP CONSTRAINT IF EXISTS nfce_series_aparelho_serie_check;
DO $$ BEGIN
  ALTER TABLE nfce_series_aparelho
    ADD CONSTRAINT nfce_series_aparelho_serie_faixa CHECK (serie BETWEEN 101 AND 889) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Atribuir a série: a menor livre entre 101 e 889 (ou a pedida, nessa faixa).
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
    IF p_serie < 101 OR p_serie > 889 THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_INVALIDA';
    END IF;
    IF p_serie IN (SELECT s FROM nfce_series_da_emissao_online(p_company) s)
       OR EXISTS (SELECT 1 FROM nfce_series_aparelho WHERE company_id = p_company AND serie = p_serie) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'SERIE_EM_USO';
    END IF;
    v_serie := p_serie;
  ELSE
    SELECT g INTO v_serie FROM generate_series(101, 889) g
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
