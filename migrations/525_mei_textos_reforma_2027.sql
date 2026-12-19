-- ============================================================
-- 525 — Textos do MEI para a reforma de 2027 (F1-1, 19/12/2026)
--
-- Regra fechada pela Celia (PLANO da reforma, F1-1). A migration 005 gravou
-- no banco tres modelos do MEI com texto que vence em 2027:
--
--   DAS_MEI    boleto: INSS + ICMS e/ou ISS; a partir de 2027, mais R$ 1
--              de CBS + IBS. O "QR Code Pix" e um atalho para o portal do
--              MEI (routes/fiscalObligations.js), nao um Pix direto.
--   NFE_MEI    "nota automatica em toda venda para PJ": ate 31/12/2026 e a
--              venda para empresa; desde 01/01/2027, documento fiscal em
--              toda venda (Res. CGSN 190/2026, art. 106; pelo art. 106-C a
--              declaracao anual pode valer como documento na venda para
--              pessoa fisica, por isso "documento", nao "nota"). Datado.
--   MEI_LIMIT  "R$ 81 mil/ano" fixo: R$ 81 mil em 2026, R$ 110 mil em 2027
--              (LC 238/2026); margem de 20% (Res. CGSN 190, art. 115, § 8o).
--
-- Os numeros do ano vem de src/services/meiAnual.js (fonte unica). Aqui so
-- o texto dos modelos. So UPDATE por code: idempotente (rodar de novo grava
-- o mesmo texto); nenhuma linha nova, nenhuma coluna nova. O backend nao
-- depende desta migration para subir.
-- ============================================================

UPDATE obligations_templates SET
  description = 'Boleto mensal do MEI: INSS (5% do salário mínimo) mais ICMS de R$ 1 (comércio) e/ou ISS de R$ 5 (serviço). A partir de 2027, mais R$ 1 de CBS + IBS.',
  aura_action = 'Calcula o valor do boleto pela atividade da loja e gera o QR Code que abre o portal do MEI para pagar. Enquanto o salário mínimo do ano não é publicado, o INSS aparece como ''a confirmar''.'
WHERE code = 'DAS_MEI';

UPDATE obligations_templates SET
  name_display = 'NF-e / NFS-e — Nota fiscal das vendas',
  description  = 'Até 31/12/2026: nota fiscal nas vendas para empresa (CNPJ). A partir de 01/01/2027: documento fiscal em toda venda, para pessoa física ou empresa.',
  aura_action  = 'Emite a nota fiscal pelo Caixa a cada venda, quando a nota está ativada na loja'
WHERE code = 'NFE_MEI';

UPDATE obligations_templates SET
  name_display = 'Controle do limite de faturamento MEI (R$ 81 mil em 2026, R$ 110 mil em 2027)',
  description  = 'Vendas do ano (de 1º de janeiro até hoje) comparadas com o limite do ano. Até 20% acima, a diferença é paga em janeiro e a loja deixa o MEI no ano seguinte; acima disso, sai do MEI desde o início do ano.',
  aura_action  = 'Acompanha as vendas do ano e compara com o limite'
WHERE code = 'MEI_LIMIT';
