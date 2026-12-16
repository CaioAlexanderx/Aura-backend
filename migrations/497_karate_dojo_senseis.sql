-- ============================================================
-- AURA DOJÔ — Migration 497: ficha de sensei do dojô.
--
-- Pedido da Sensei (08/12/2026): a "Solicitação de Diplomas (Kyu)" da
-- JKA-SP pede Professor(es) e Supervisor Técnico. O professor é alguém
-- que já tem ficha no dojô (karate_dojo_students), marcado como sensei;
-- o supervisor técnico é um campo dessa marcação.
--
-- Tabela à parte (e não colunas em karate_dojo_students) para não tocar
-- no cadastro do aluno: desmarcar = apagar a linha, a ficha fica intacta.
-- Editável e deletável (diretriz do Caio). Apagar o aluno ou o dojô apaga
-- a marcação junto (ON DELETE CASCADE).
--
-- NÃO aplicada por este PR. Aplicar via Supabase MCP (apply_migration)
-- antes do merge, com OK do Caio ou da Sensei.
-- ============================================================

CREATE TABLE IF NOT EXISTS karate_dojo_senseis (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dojo_id               uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  student_id            uuid NOT NULL REFERENCES karate_dojo_students(id) ON DELETE CASCADE,
  technical_supervisor  text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT karate_dojo_senseis_uniq UNIQUE (dojo_id, student_id)
);

ALTER TABLE karate_dojo_senseis ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE karate_dojo_senseis IS
  '497: fichas do dojô marcadas como sensei (Professor(es) na Solicitação de Diplomas Kyu da JKA-SP). technical_supervisor = Supervisor Técnico.';

-- FIM DA MIGRATION 497
