-- ============================================================
-- 485 — WhatsApp: QR nos papeis da loja (29/11/2026)
--
-- O cupom e o carne impressos ganham um QR que abre o WhatsApp da loja com a mensagem pronta e um codigo curto
-- ("Quero o comprovante da compra de 30/11 · C7K2MP"). O codigo liga a mensagem a venda ou a parcela; a resposta
-- da Aura (services/waRespostasAuraCodigo) le daqui. O codigo nasce no servidor, ao imprimir.
--
--   wa_qr_codigos   codigo de 6 (sem 0/O/1/I/L), UNIQUE por loja; um papel reaproveita o codigo da mesma venda/parcela
--                   (UNIQUE company_id + tipo + ref_id). ref_id (venda ou parcela) nao tem FK: o codigo sobrevive ao papel.
--   wa_papeis_config  os dois interruptores de Configuracoes > Papeis da loja (sem linha = os dois ligados)
--
-- Aditiva e idempotente. Caminho de volta:
--   DROP TABLE IF EXISTS wa_qr_codigos;
--   DROP TABLE IF EXISTS wa_papeis_config;
-- ============================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS wa_qr_codigos (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID        NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  codigo     TEXT        NOT NULL CHECK (codigo ~ '^[A-HJKMNP-Z2-9]{6}$'),
  tipo       TEXT        NOT NULL CHECK (tipo IN ('cupom', 'parcela')),
  ref_id     UUID        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wa_qr_codigo UNIQUE (company_id, codigo),
  CONSTRAINT uq_wa_qr_ref UNIQUE (company_id, tipo, ref_id)
);

CREATE TABLE IF NOT EXISTS wa_papeis_config (
  company_id UUID        PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  cupom      BOOLEAN     NOT NULL DEFAULT true,
  carne      BOOLEAN     NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE wa_qr_codigos   ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_papeis_config ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE wa_qr_codigos IS
  'Codigo curto do QR impresso no cupom (tipo cupom, ref_id = venda) e no carne (tipo parcela, ref_id = parcela). UNIQUE por loja.';
COMMENT ON TABLE wa_papeis_config IS
  'Interruptores dos papeis com QR do WhatsApp: cupom e carne (padrao ligado; o QR so sai com a resposta da Aura ligada).';
