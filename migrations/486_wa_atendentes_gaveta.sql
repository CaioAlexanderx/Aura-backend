-- ============================================================
-- 486 — WhatsApp: atendentes e gaveta de documentos (E6, 29/11/2026)
--
-- Quem responde fica com a conversa. Tres colunas, todas NULL, sem default e sem backfill (o Postgres so
-- mexe no catalogo: nada de reescrever tabela, lock de milissegundos):
--
--   hub_messages.sent_by_user_id    quem mandou a mensagem de saida pela Aura (a thread mostra o primeiro nome).
--                                   Eco do celular e resposta da Aura ficam NULL.
--   wa_outbox.hub_user_id           a resposta de texto passa pela fila; a fila leva o autor ate a hub_messages.
--   hub_conversations.assigned_em   desde quando a conversa esta com a pessoa de assigned_user_id (a 312 ja tem a
--                                   coluna de quem). Conversa antiga com dono e sem assigned_em continua valendo.
--
-- Sem indice de proposito: as listas sempre filtram por company_id (idx_hub_conv_company_recent) e o filtro de
-- dono roda sobre as conversas de UMA loja; criar indice em hub_conversations pediria lock de escrita sem ganho.
-- Sem FK: usuario removido nao pode travar a conversa nem a fila (o nome vem de users com LEFT JOIN).
--
-- Aditiva e idempotente. Caminho de volta:
--   ALTER TABLE hub_messages      DROP COLUMN IF EXISTS sent_by_user_id;
--   ALTER TABLE wa_outbox         DROP COLUMN IF EXISTS hub_user_id;
--   ALTER TABLE hub_conversations DROP COLUMN IF EXISTS assigned_em;
-- ============================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE hub_messages      ADD COLUMN IF NOT EXISTS sent_by_user_id UUID;
ALTER TABLE wa_outbox         ADD COLUMN IF NOT EXISTS hub_user_id     UUID;
ALTER TABLE hub_conversations ADD COLUMN IF NOT EXISTS assigned_em     TIMESTAMPTZ;

COMMENT ON COLUMN hub_messages.sent_by_user_id IS
  'E6: usuario da loja que mandou esta mensagem de saida pela Aura. NULL = eco do celular, resposta da Aura/Aurinha ou mensagem antiga.';
COMMENT ON COLUMN wa_outbox.hub_user_id IS
  'E6: usuario da loja que escreveu a resposta de texto do hub (vai para hub_messages.sent_by_user_id quando sai).';
COMMENT ON COLUMN hub_conversations.assigned_em IS
  'E6: desde quando a conversa esta com assigned_user_id (muda so quando o dono muda). NULL em conversa antiga.';
