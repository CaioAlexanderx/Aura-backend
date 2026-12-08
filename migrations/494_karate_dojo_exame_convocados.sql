-- ============================================================
-- AURA DOJÔ — Migration 494: convocados do exame (antes do resultado).
--
-- Pedido do Caio (08/12/2026): "convocamos pra exame e só depois que o
-- fazemos". Até aqui a lista de alunos de um exame em rascunho vivia só
-- na tela: sair da aba perdia todo mundo, porque o banco só guardava
-- RESULTADOS (karate_dojo_belt_exam_results, que exigem aprovado/reprovado).
--
-- karate_dojo_belt_exam_roster guarda quem foi convocado e o rascunho da
-- linha (notas parciais, resultado ainda não confirmado, faixa de
-- destino, observação) em `draft` jsonb. Nada aqui gradua ninguém: a
-- graduação continua só no POST .../results.
--
-- Editável e deletável (diretriz do Caio). Apagar o exame ou o aluno
-- apaga a convocação junto (ON DELETE CASCADE).
--
-- NÃO aplicada por este PR. Aplicar via Supabase MCP (apply_migration)
-- antes do merge, com OK do Caio ou da Sensei.
-- ============================================================

CREATE TABLE IF NOT EXISTS karate_dojo_belt_exam_roster (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dojo_id     uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  exam_id     uuid NOT NULL REFERENCES karate_dojo_belt_exams(id) ON DELETE CASCADE,
  student_id  uuid NOT NULL REFERENCES karate_dojo_students(id) ON DELETE CASCADE,
  position    int  NOT NULL DEFAULT 0,
  draft       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT karate_dojo_belt_exam_roster_uniq UNIQUE (exam_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_karate_dojo_belt_exam_roster_exam
  ON karate_dojo_belt_exam_roster (dojo_id, exam_id, position);

ALTER TABLE karate_dojo_belt_exam_roster ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE karate_dojo_belt_exam_roster IS
  '494: alunos convocados para um exame do dojô, antes do resultado. draft = rascunho da linha (notas/resultado/faixa/observação). Não gradua ninguém.';

-- FIM DA MIGRATION 494
