-- 490 — #1481: belt_order dos alunos do dojô numa escala ÚNICA.
--
-- Havia duas escalas misturadas em karate_dojo_students.belt_order:
--   * form de cadastro/edição do app: 1..9 (Branca 1 … Preta 9)
--   * exame de faixa e importador:    10..100 (beltDisplayRank, Branca 10
--     … Marrom 80/81/82 … Preta 91+dan)
-- A pirâmide ordena por belt_order desc, então Laranja (30) aparecia acima
-- de Preta (9). A partir do backend do #1481 o belt_order é SEMPRE
-- calculado no servidor a partir do rótulo (beltOrderFromLabel em
-- src/services/karateDojoStudentService.js). Este backfill recalcula as
-- linhas antigas com a MESMA regra, em SQL:
--   Branca 10 · Amarela 20 · Laranja 30 · Verde 40 · Azul Claro 50 ·
--   Roxa 60 · Azul Escuro 70 · Marrom 80 (3º kyu/sem grau), 81 (2º), 82 (1º)
--   Preta 90 + dan (sem dan → 91) · rótulo não reconhecido: não mexe.
--
-- Idempotente: só atualiza linhas cujo valor calculado difere do atual.
-- Não mexe em belt_label (o texto do aluno continua como está).

WITH calc AS (
  SELECT id,
         lower(translate(belt_label, 'ÁÀÂÃáàâãÉÊéêÍíÓÔÕóôõÚúÇç', 'AAAAaaaaEEeeIiOOOoooUuCc')) AS t
    FROM karate_dojo_students
   WHERE belt_label IS NOT NULL AND btrim(belt_label) <> ''
), ranked AS (
  SELECT id,
         CASE
           WHEN t ~ '\mpreta\M' THEN
             90 + COALESCE(
                    (SELECT n FROM (SELECT substring(t FROM '(\d+)')::int AS n) d WHERE n BETWEEN 1 AND 10),
                    1)
           WHEN t ~ '\mmarrom\M' THEN
             80 + CASE
                    WHEN t ~ 'kyu' THEN
                      COALESCE((SELECT 3 - n FROM (SELECT substring(t FROM '(\d+)')::int AS n) d WHERE n BETWEEN 1 AND 3), 0)
                    ELSE 0
                  END
           WHEN t ~ 'azul[\s_-]*escur' THEN 70
           WHEN t ~ '\mrox[ao]\M'       THEN 60
           WHEN t ~ 'azul'              THEN 50
           WHEN t ~ '\mverde\M'         THEN 40
           WHEN t ~ '\mlaranja\M'       THEN 30
           WHEN t ~ '\mamarel[ao]\M'    THEN 20
           WHEN t ~ '\mbranc[ao]\M'     THEN 10
           ELSE NULL
         END AS new_order
    FROM calc
)
UPDATE karate_dojo_students s
   SET belt_order = r.new_order,
       updated_at = now()
  FROM ranked r
 WHERE s.id = r.id
   AND r.new_order IS NOT NULL
   AND s.belt_order IS DISTINCT FROM r.new_order;
