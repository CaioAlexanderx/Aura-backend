-- ============================================================
-- AURA DOJÔ — Migration 493: escala oficial de notas do exame,
-- local do exame e exames antigos (anteriores ao Aura) do aluno.
--
-- Cards: aura-app #1484 (aba Exames), #1485 (histórico de faixas do
-- aluno, modelo FPKT) e #1492 (escala oficial de notas).
--
-- (1) ESCALA OFICIAL DOS QUESITOS (Kihon / Kata / Kumite)
--     Antes (272): 'circulo' (Ótimo) > 'triangulo' (Regular) > 'quadrado' (A melhorar).
--     Agora, folha oficial de exame + △° pedido pelo Caio (08/12/2026):
--       'circulo_duplo'   ◎  Ótimo
--       'circulo'         〇 Bom
--       'triangulo_plus'  △° Regular +   (nome a confirmar com a Sensei)
--       'triangulo'       △  Regular
--       'triangulo_traco' △— Insuficiente
--       'xis'             ⊗  Reprovado
--     Conversão dos resultados já gravados (proposta à Sensei, 08/12):
--       'circulo' antigo (Ótimo)      → 'circulo_duplo'
--       'triangulo'                   → 'triangulo' (sem mudança)
--       'quadrado' (A melhorar)       → 'triangulo_traco'
--     IDEMPOTÊNCIA: a conversão só roda enquanto o CHECK antigo existir
--     (sem 'circulo_duplo' na definição). Rodar de novo não promove o
--     'circulo' novo (Bom) a Ótimo.
--
-- (2) karate_dojo_belt_exams.location — local do exame (texto livre).
--
-- (3) karate_dojo_student_past_exams — exames de faixa feitos ANTES do
--     Aura (ou fora dele), lançados à mão na ficha do aluno. Editáveis e
--     deletáveis (diretriz do Caio). Aceita faixa preta/dan, porque o
--     histórico de um aluno pode ter exames de banca da federação.
--
-- NÃO aplicada por este PR. Aplicar via Supabase MCP (apply_migration)
-- antes do merge, com OK do Caio ou da Sensei.
-- ============================================================

DO $$ BEGIN
  IF to_regclass('public.karate_dojo_belt_exam_results') IS NULL THEN
    RAISE EXCEPTION 'Migration 493 ABORTADA: karate_dojo_belt_exam_results nao existe (aplique 264/265/272 antes).';
  END IF;
END $$;

-- ── (1) escala oficial ──────────────────────────────────────
DO $$
DECLARE
  old_scale boolean;
  f text;
BEGIN
  SELECT NOT (pg_get_constraintdef(oid) LIKE '%circulo_duplo%')
    INTO old_scale
    FROM pg_constraint
   WHERE conname = 'karate_dojo_exam_results_kihon_check'
     AND conrelid = 'karate_dojo_belt_exam_results'::regclass;

  -- old_scale NULL = constraint não existe (banco sem a 272 completa):
  -- não há o que converter.
  FOREACH f IN ARRAY ARRAY['kihon', 'kata', 'kumite'] LOOP
    EXECUTE format('ALTER TABLE karate_dojo_belt_exam_results DROP CONSTRAINT IF EXISTS karate_dojo_exam_results_%s_check', f);
  END LOOP;

  IF old_scale IS TRUE THEN
    FOREACH f IN ARRAY ARRAY['kihon', 'kata', 'kumite'] LOOP
      EXECUTE format(
        'UPDATE karate_dojo_belt_exam_results
            SET %1$I = CASE %1$I WHEN ''circulo'' THEN ''circulo_duplo''
                                 WHEN ''quadrado'' THEN ''triangulo_traco''
                                 ELSE %1$I END
          WHERE %1$I IN (''circulo'', ''quadrado'')', f);
    END LOOP;
  END IF;

  FOREACH f IN ARRAY ARRAY['kihon', 'kata', 'kumite'] LOOP
    EXECUTE format(
      'ALTER TABLE karate_dojo_belt_exam_results
         ADD CONSTRAINT karate_dojo_exam_results_%1$s_check
         CHECK (%1$I IS NULL OR %1$I IN (''circulo_duplo'', ''circulo'', ''triangulo_plus'', ''triangulo'', ''triangulo_traco'', ''xis''))', f);
  END LOOP;
END $$;

COMMENT ON COLUMN karate_dojo_belt_exam_results.kihon IS
  '493: escala oficial (folha de exame). circulo_duplo ◎ Ótimo > circulo 〇 Bom > triangulo_plus △° Regular + > triangulo △ Regular > triangulo_traco △— Insuficiente > xis ⊗ Reprovado. Fonte única da ordem: QUESITO_RANK em src/services/karateDojoBeltExamService.js. NULL = não avaliado.';
COMMENT ON COLUMN karate_dojo_belt_exam_results.kata IS '493: mesma escala de kihon.';
COMMENT ON COLUMN karate_dojo_belt_exam_results.kumite IS '493: mesma escala de kihon.';

-- ── (2) local do exame ──────────────────────────────────────
ALTER TABLE karate_dojo_belt_exams ADD COLUMN IF NOT EXISTS location text;

-- ── (3) exames antigos do aluno ─────────────────────────────
CREATE TABLE IF NOT EXISTS karate_dojo_student_past_exams (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dojo_id          uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  student_id       uuid NOT NULL REFERENCES karate_dojo_students(id) ON DELETE CASCADE,
  exam_date        date NOT NULL,
  result           text NOT NULL DEFAULT 'approved' CHECK (result IN ('approved', 'failed')),
  from_belt_level  text,
  from_belt_kyu    int CHECK (from_belt_kyu IS NULL OR from_belt_kyu BETWEEN 1 AND 10),
  from_belt_dan    int CHECK (from_belt_dan IS NULL OR from_belt_dan BETWEEN 1 AND 10),
  to_belt_level    text NOT NULL,
  to_belt_kyu      int CHECK (to_belt_kyu IS NULL OR to_belt_kyu BETWEEN 1 AND 10),
  to_belt_dan      int CHECK (to_belt_dan IS NULL OR to_belt_dan BETWEEN 1 AND 10),
  kihon            text CHECK (kihon IS NULL OR kihon IN ('circulo_duplo', 'circulo', 'triangulo_plus', 'triangulo', 'triangulo_traco', 'xis')),
  kata             text CHECK (kata IS NULL OR kata IN ('circulo_duplo', 'circulo', 'triangulo_plus', 'triangulo', 'triangulo_traco', 'xis')),
  kumite           text CHECK (kumite IS NULL OR kumite IN ('circulo_duplo', 'circulo', 'triangulo_plus', 'triangulo', 'triangulo_traco', 'xis')),
  examiner_name    text,
  location         text,
  registry_number  text,
  notes            text,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_karate_dojo_past_exams_student
  ON karate_dojo_student_past_exams (dojo_id, student_id, exam_date DESC);

ALTER TABLE karate_dojo_student_past_exams ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE karate_dojo_student_past_exams IS
  '493: exames de faixa anteriores ao Aura, lançados à mão na ficha do aluno (histórico modelo FPKT). Não mexe na faixa atual sozinho; editável e deletável.';

-- FIM DA MIGRATION 493
