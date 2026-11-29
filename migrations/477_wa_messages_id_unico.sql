-- 477: wa_messages sem linha repetida pelo id da Meta (wamid).
-- Antes, o eco do app do celular (smb_message_echoes) reentregue pela Meta
-- gravava a mesma mensagem duas vezes. Índice único parcial, só onde há id.
-- Medido em produção em 28/11: 90 linhas, 0 repetidas — o índice cria limpo.
-- A tabela nasce em src/migrations/039 (fora do schema de teste): só cria se existir.
DO $$
BEGIN
  IF to_regclass('public.wa_messages') IS NOT NULL THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uq_wa_messages_company_wamid
      ON wa_messages (company_id, wa_message_id)
      WHERE wa_message_id IS NOT NULL;
  END IF;
END $$;
