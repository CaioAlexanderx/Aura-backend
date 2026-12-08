-- ============================================================
-- AURA DOJÔ — Migration 495: faixa preta (com dan) no exame do dojô,
-- SÓ PARA CONTROLE.
--
-- Decisão da Sensei (08/12/2026): poder lançar no exame do dojô também
-- quem vai fazer exame de faixa preta, para controle e referência de
-- tempo, ajuste automático da faixa no dojô e para bater com o dado da
-- federação. A homologação continua sendo da banca da federação: o
-- backend NÃO espelha a preta em karate_belt_history nem pede
-- certificado (ver karateDojoBeltExamService.js, PRETA_SO_CONTROLE).
--
-- (1) to_belt_dan: o dan do destino (1..10), só para a preta.
-- (2) sai o CHECK karate_dojo_exam_results_no_black_belt_check (264),
--     que proibia preta em qualquer linha; entra um CHECK que exige o dan
--     quando o destino é preta.
--
-- Idempotente. NÃO aplicada por este PR: aplicar via Supabase MCP antes
-- do merge, com OK do Caio ou da Sensei.
-- ============================================================

ALTER TABLE karate_dojo_belt_exam_results
  ADD COLUMN IF NOT EXISTS to_belt_dan int;

DO $$ BEGIN
  ALTER TABLE karate_dojo_belt_exam_results
    ADD CONSTRAINT karate_dojo_exam_results_to_dan_check
    CHECK (to_belt_dan IS NULL OR to_belt_dan BETWEEN 1 AND 10);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE karate_dojo_belt_exam_results
  DROP CONSTRAINT IF EXISTS karate_dojo_exam_results_no_black_belt_check;

DO $$ BEGIN
  ALTER TABLE karate_dojo_belt_exam_results
    ADD CONSTRAINT karate_dojo_exam_results_black_belt_dan_check
    CHECK (lower(to_belt_level) <> 'preta' OR to_belt_dan IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN karate_dojo_belt_exam_results.to_belt_dan IS
  '495: dan do destino quando é faixa preta de CONTROLE (exame do dojô). Não espelha na federação nem gera certificado.';

-- FIM DA MIGRATION 495
