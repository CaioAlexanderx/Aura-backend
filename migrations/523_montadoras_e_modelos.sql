-- ============================================================
-- 523 — Mecanica e Autopecas, fase 2: montadoras e modelos (18/12/2026)
--
-- Autorizacao do Caio (repassada pela Nina em 18/12/2026). So acrescimos.
-- Contrato: mecanica-autopecas-16-12/mecanica-fase2-contrato.md.
--
-- 1. montadoras: a montadora do veiculo (Volkswagen, Fiat...). company_id
--    NULL = a lista da Aura (nomes publicos, semeados aqui); company_id
--    preenchido = "Outra montadora" que a loja digitou (o grupo inteiro ve,
--    companyGroupWhere). chave = nome sem acento, minusculo, espaco unico
--    (calculada pela API, services/aplicacoes.chaveDoNome). apelidos acham a
--    montadora na busca ("vw", "gm").
--
-- 2. veiculo_modelos: o modelo (Gol, Onix...). Sem lista pronta: a loja
--    digita e o grupo reaproveita. A API procura a mesma chave no grupo
--    antes de criar; duas filiais criando "Gol" ao mesmo tempo podem gerar
--    duas linhas (a UNIQUE e por empresa) e por isso a leitura agrupa os
--    modelos do grupo por (montadora_id, chave), nunca pelo id.
--
-- BLOCO COMPARTILHADO com a fase 1 (garagem do cliente, migration 521):
-- as duas migrations trazem o MESMO DDL, com IF NOT EXISTS e ON CONFLICT DO
-- NOTHING. Quem rodar primeiro cria; a outra nao faz nada. Mudar este bloco
-- = mudar nos dois arquivos.
--
-- 3. Frente 'mecanica' no CHECK de companies.segment e segment_suggested.
--    Valores do CHECK no main em 18/12/2026 (515): varejo, matcon, otica,
--    assistencia, studio, adega, perfumaria, outro. A 520 (Joias) pode
--    acrescentar 'joias' e a 521 (fase 1) acrescenta 'mecanica'. Por isso o
--    bloco abaixo so mexe no CHECK se ele ainda NAO tiver 'mecanica', e
--    remonta a lista a partir dos valores que o CHECK tem na hora (mantem
--    'joias' e qualquer outro). Vale nas duas ordens de merge (521 antes ou
--    depois desta). Quem mexer no CHECK depois precisa manter 'mecanica'.
--
-- NENHUM gatilho e nenhuma coluna em products/product_variants. Nenhuma
-- linha existente muda (o CHECK so ganha um valor). Idempotente.
--
-- Caminho de volta (so depois de reverter o PR do backend e SE a fase 1
-- nao usar as tabelas; peca_aplicacoes, da 524, aponta para elas):
--   DROP TABLE IF EXISTS veiculo_modelos;
--   DROP TABLE IF EXISTS montadoras;
--   (o valor 'mecanica' no CHECK pode ficar: nao muda nada sem a frente)
-- ============================================================

-- ── BLOCO COMPARTILHADO COM A 521 (inicio) ──────────────────
CREATE TABLE IF NOT EXISTS montadoras (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NULL REFERENCES companies(id) ON DELETE CASCADE,
  nome       TEXT NOT NULL CHECK (length(btrim(nome)) BETWEEN 1 AND 60),
  chave      TEXT NOT NULL,
  apelidos   TEXT[] NOT NULL DEFAULT '{}',
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_montadoras_aura ON montadoras (chave) WHERE company_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_montadoras_loja ON montadoras (company_id, chave) WHERE company_id IS NOT NULL;

COMMENT ON TABLE montadoras IS
  'Montadora do veiculo (523, compartilhada com a garagem da fase 1). company_id NULL = lista da Aura; preenchido = digitada pela loja (o grupo ve). chave = nome sem acento e minusculo.';

CREATE TABLE IF NOT EXISTS veiculo_modelos (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  montadora_id UUID NOT NULL REFERENCES montadoras(id) ON DELETE CASCADE,
  nome         TEXT NOT NULL CHECK (length(btrim(nome)) BETWEEN 1 AND 60),
  chave        TEXT NOT NULL,
  criado_em    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_veiculo_modelos ON veiculo_modelos (company_id, montadora_id, chave);
CREATE INDEX IF NOT EXISTS idx_veiculo_modelos_montadora ON veiculo_modelos (montadora_id);

COMMENT ON TABLE veiculo_modelos IS
  'Modelo do veiculo (523). Digitado pela loja, visivel ao grupo. A leitura agrupa por (montadora_id, chave): duas filiais podem ter o mesmo modelo.';

INSERT INTO montadoras (nome, chave, apelidos) VALUES
  ('Audi', 'audi', '{}'),
  ('BMW', 'bmw', '{}'),
  ('BYD', 'byd', '{}'),
  ('Caoa Chery', 'caoa chery', '{chery}'),
  ('Chevrolet', 'chevrolet', '{gm,chevy}'),
  ('Citroën', 'citroen', '{}'),
  ('Dafra', 'dafra', '{}'),
  ('Dodge', 'dodge', '{}'),
  ('Fiat', 'fiat', '{}'),
  ('Ford', 'ford', '{}'),
  ('GWM', 'gwm', '{}'),
  ('Haojue', 'haojue', '{}'),
  ('Harley-Davidson', 'harley-davidson', '{harley,"harley davidson"}'),
  ('Honda', 'honda', '{}'),
  ('Hyundai', 'hyundai', '{}'),
  ('Iveco', 'iveco', '{}'),
  ('JAC', 'jac', '{}'),
  ('Jeep', 'jeep', '{}'),
  ('Kawasaki', 'kawasaki', '{}'),
  ('Kia', 'kia', '{}'),
  ('Land Rover', 'land rover', '{}'),
  ('Mercedes-Benz', 'mercedes-benz', '{mercedes,mb,"mercedes benz"}'),
  ('Mitsubishi', 'mitsubishi', '{}'),
  ('Nissan', 'nissan', '{}'),
  ('Peugeot', 'peugeot', '{}'),
  ('RAM', 'ram', '{}'),
  ('Renault', 'renault', '{}'),
  ('Royal Enfield', 'royal enfield', '{}'),
  ('Scania', 'scania', '{}'),
  ('Shineray', 'shineray', '{}'),
  ('Suzuki', 'suzuki', '{}'),
  ('Toyota', 'toyota', '{}'),
  ('Triumph', 'triumph', '{}'),
  ('Troller', 'troller', '{}'),
  ('Volkswagen', 'volkswagen', '{vw}'),
  ('Volvo', 'volvo', '{}'),
  ('Yamaha', 'yamaha', '{}')
ON CONFLICT (chave) WHERE company_id IS NULL DO NOTHING;

-- So o backend le e grava (o papel do backend ignora RLS); fora da API publica.
ALTER TABLE montadoras ENABLE ROW LEVEL SECURITY;
ALTER TABLE veiculo_modelos ENABLE ROW LEVEL SECURITY;
-- ── BLOCO COMPARTILHADO COM A 521 (fim) ─────────────────────

-- Apelidos sem hifen (revisao be#1272): se a 521 subiu antes com a lista
-- antiga, o ON CONFLICT acima nao muda nada; aqui completa, sem repetir.
UPDATE montadoras m SET apelidos = m.apelidos || ARRAY[x.apelido]
  FROM (VALUES ('mercedes-benz', 'mercedes benz'), ('harley-davidson', 'harley davidson')) AS x(chave, apelido)
 WHERE m.company_id IS NULL AND m.chave = x.chave AND NOT (x.apelido = ANY (m.apelidos));

-- ── Frente 'mecanica' no CHECK, so se ainda faltar ──────────
DO $$
DECLARE
  nome_ck TEXT;
  coluna  TEXT;
  def     TEXT;
  lista   TEXT;
BEGIN
  FOREACH nome_ck IN ARRAY ARRAY['chk_companies_segment', 'chk_companies_segment_suggested'] LOOP
    coluna := CASE nome_ck WHEN 'chk_companies_segment' THEN 'segment' ELSE 'segment_suggested' END;
    SELECT pg_get_constraintdef(oid) INTO def
      FROM pg_constraint
     WHERE conname = nome_ck AND conrelid = 'companies'::regclass;
    IF def IS NOT NULL AND position('''mecanica''' IN def) = 0 THEN
      SELECT string_agg(quote_literal(v), ',' ORDER BY v) INTO lista
        FROM (
          SELECT DISTINCT x[1] AS v FROM regexp_matches(def, '''([a-z_]+)''', 'g') AS t(x)
          UNION
          SELECT 'mecanica'
        ) valores;
      EXECUTE format('ALTER TABLE companies DROP CONSTRAINT %I', nome_ck);
      EXECUTE format('ALTER TABLE companies ADD CONSTRAINT %I CHECK (%I IS NULL OR %I IN (%s)) NOT VALID',
                     nome_ck, coluna, coluna, lista);
      EXECUTE format('ALTER TABLE companies VALIDATE CONSTRAINT %I', nome_ck);
    END IF;
  END LOOP;
END $$;
