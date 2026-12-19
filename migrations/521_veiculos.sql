-- ============================================================
-- 521 — Mecanica e Autopecas, fase 1: garagem do cliente (18/12/2026)
--
-- Autorizacao do Caio (18/12/2026, repassada pela Nina). So acrescimos.
-- Contrato: mecanica-autopecas-16-12/mecanica-fase1-contrato.md.
-- Regras: src/services/veiculos.js e src/routes/veiculos.js.
--
-- 1. Frente 'mecanica' (uma so, para oficina e loja de autopecas) nos dois
--    CHECKs de companies (segment e segment_suggested). Os 10 valores de
--    producao em 19/12/2026 (520 + 523 ja no ar):
--      varejo, matcon, otica, assistencia, studio, adega, perfumaria,
--      joias, mecanica, outro
--    Idempotente como a 523: so remonta se faltar 'mecanica' ou 'joias', a
--    partir dos valores que o CHECK tem na hora (nao perde nenhum). Em
--    producao nao faz nada. Quem mexer no CHECK depois mantem os dois.
--
-- 2. montadoras e veiculo_modelos: BLOCO COMPARTILHADO com a 523 (fase 2),
--    copiado byte a byte da 523 (ja no main, com os apelidos sem hifen).
--    Com a 523 no ar nao faz nada (IF NOT EXISTS e ON CONFLICT DO NOTHING).
--    Mudar o bloco = mudar nos dois arquivos.
--
-- 3. veiculos: o carro do cliente. company_id = loja do cadastro do cliente
--    (customers.company_id); as lojas do mesmo dono veem e editam (regra de
--    utils/ownerScope.js). Placa guardada sem hifen; placa_chave = a forma
--    Mercosul (ABC1234 e ABC1C34 sao a mesma placa), calculada pela API.
--    "Excluir" arquiva (arquivado_em): as ordens continuam apontando.
--    RENAVAM e chassi: dado pessoal, so na tela da oficina (nunca em lista,
--    log, ordem impressa, link do cliente ou mensagem).
--
-- 4. veiculo_transferencias: o carro mudou de dono ("Passar para este
--    cliente"). Quem, quando, de qual cliente para qual. Alimenta o "Dono na
--    epoca" da ficha e a auditoria.
--
-- NENHUM gatilho (nem em products/product_variants, nem aqui: atualizado_em
-- e gravado pela API). RLS ligado sem policy, como as tabelas recentes: so o
-- backend le e grava (o papel do backend ignora RLS).
--
-- Ordem de deploy: esta migration ANTES do codigo.
-- Caminho de volta (so depois de reverter o PR do backend; conferir antes):
--   SELECT count(*) FROM veiculos;                  -- tem de dar 0
--   DROP TABLE IF EXISTS veiculo_transferencias;
--   DROP TABLE IF EXISTS veiculos;
--   (montadoras e veiculo_modelos ficam se a 523/524 da fase 2 estiver no ar)
--   SELECT count(*) FROM companies WHERE segment = 'mecanica' OR segment_suggested = 'mecanica'; -- 0
--   e recriar os dois CHECKs sem 'mecanica'.
-- ============================================================

-- ── 1. Frente 'mecanica' (e 'joias'), so se faltar ───────
-- Remonta a lista a partir dos valores que o CHECK tem na hora (mantem os
-- 10 de producao e qualquer outro) e so quando falta 'mecanica' ou 'joias'.
-- Com a 520 e a 523 no ar, nao faz nada.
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
    IF def IS NOT NULL AND (position('''mecanica''' IN def) = 0 OR position('''joias''' IN def) = 0) THEN
      SELECT string_agg(quote_literal(v), ',' ORDER BY v) INTO lista
        FROM (
          SELECT DISTINCT x[1] AS v FROM regexp_matches(def, '''([a-z_]+)''', 'g') AS t(x)
          UNION SELECT 'joias'
          UNION SELECT 'mecanica'
        ) valores;
      EXECUTE format('ALTER TABLE companies DROP CONSTRAINT %I', nome_ck);
      EXECUTE format('ALTER TABLE companies ADD CONSTRAINT %I CHECK (%I IS NULL OR %I IN (%s)) NOT VALID',
                     nome_ck, coluna, coluna, lista);
      EXECUTE format('ALTER TABLE companies VALIDATE CONSTRAINT %I', nome_ck);
    END IF;
  END LOOP;
END $$;

COMMENT ON COLUMN companies.segment IS
  'Frente principal da empresa (varejo|matcon|otica|assistencia|studio|adega|perfumaria|joias|mecanica|outro). NULL = legado, comportamento anterior. Ver services/segment.js.';

-- ── 2. Montadoras e modelos (compartilhado com a 523) ───────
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

-- Apelidos sem hifen (igual a 523, revisao be#1272): completa sem repetir.
UPDATE montadoras m SET apelidos = m.apelidos || ARRAY[x.apelido]
  FROM (VALUES ('mercedes-benz', 'mercedes benz'), ('harley-davidson', 'harley davidson')) AS x(chave, apelido)
 WHERE m.company_id IS NULL AND m.chave = x.chave AND NOT (x.apelido = ANY (m.apelidos));

-- ── 3. Veiculos do cliente ──────────────────────────────────
CREATE TABLE IF NOT EXISTS veiculos (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  tipo            TEXT NOT NULL DEFAULT 'carro'
                  CHECK (tipo IN ('carro','moto','utilitario','caminhao','outro')),
  placa           VARCHAR(7) NULL,
  placa_chave     VARCHAR(7) NULL,
  renavam         VARCHAR(11) NULL,
  chassi          VARCHAR(17) NULL,
  montadora_id    UUID NULL REFERENCES montadoras(id),
  modelo_id       UUID NULL REFERENCES veiculo_modelos(id),
  versao          TEXT NULL CHECK (versao IS NULL OR length(versao) <= 60),
  ano_fabricacao  SMALLINT NULL CHECK (ano_fabricacao BETWEEN 1900 AND 2100),
  ano_modelo      SMALLINT NULL CHECK (ano_modelo BETWEEN 1900 AND 2100),
  motor           TEXT NULL CHECK (motor IS NULL OR length(motor) <= 40),
  combustivel     TEXT NULL
                  CHECK (combustivel IS NULL OR combustivel IN ('flex','gasolina','etanol','diesel','gnv','eletrico','hibrido','outro')),
  km_atual        INTEGER NULL CHECK (km_atual >= 0),
  observacoes     TEXT NULL CHECK (observacoes IS NULL OR length(observacoes) <= 500),
  arquivado_em    TIMESTAMPTZ NULL,
  criado_por      UUID NULL,
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_veiculos_anos
    CHECK (ano_modelo IS NULL OR ano_fabricacao IS NULL OR ano_modelo BETWEEN ano_fabricacao AND ano_fabricacao + 1),
  CONSTRAINT chk_veiculos_identificacao
    CHECK (placa IS NOT NULL OR modelo_id IS NOT NULL)
);

COMMENT ON TABLE veiculos IS
  'Veiculo do cliente (Mecanica fase 1, 521). company_id = loja do cadastro do cliente; as lojas do mesmo dono veem. RENAVAM e chassi so na tela da oficina. Arquivar em vez de apagar: as ordens apontam para ca.';
COMMENT ON COLUMN veiculos.placa_chave IS
  'Placa na forma Mercosul (5o caractere digito d vira ABCDEFGHIJ[d]): ABC1234 e ABC1C34 sao a mesma placa. Calculada pela API (services/veiculos.placaChave).';

CREATE INDEX IF NOT EXISTS idx_veiculos_cliente
  ON veiculos (customer_id) WHERE arquivado_em IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_veiculos_placa
  ON veiculos (company_id, placa_chave) WHERE placa_chave IS NOT NULL AND arquivado_em IS NULL;
CREATE INDEX IF NOT EXISTS idx_veiculos_placa
  ON veiculos (placa_chave) WHERE placa_chave IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_veiculos_company
  ON veiculos (company_id) WHERE arquivado_em IS NULL;

ALTER TABLE veiculos ENABLE ROW LEVEL SECURITY;

-- ── 4. Transferencias de dono ───────────────────────────────
CREATE TABLE IF NOT EXISTS veiculo_transferencias (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  veiculo_id        UUID NOT NULL REFERENCES veiculos(id) ON DELETE CASCADE,
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,  -- loja onde foi feita
  de_customer_id    UUID NULL REFERENCES customers(id) ON DELETE SET NULL,
  para_customer_id  UUID NULL REFERENCES customers(id) ON DELETE SET NULL,
  feita_por         UUID NULL,
  criado_em         TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE veiculo_transferencias IS
  'Historico de dono do veiculo (521): quem passou o carro de um cliente para outro, quando e em qual loja. Alimenta o "Dono na epoca" e a auditoria.';

CREATE INDEX IF NOT EXISTS idx_veiculo_transferencias_veiculo
  ON veiculo_transferencias (veiculo_id, criado_em DESC);

ALTER TABLE veiculo_transferencias ENABLE ROW LEVEL SECURITY;
