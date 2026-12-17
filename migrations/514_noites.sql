-- ============================================================
-- 514 — Noites: agenda de musica ao vivo, cache e resultado da noite
-- (frente Adegas e Bares, fase 3 — 16/12/2026)
--
-- Noite = data + hora + atracao + couvert por pessoa (0 = sem couvert) +
-- cache do artista + observacao. A loja cadastra as proximas noites, copia a
-- agenda para o WhatsApp, publica na loja on-line (publicar_na_loja) e ve
-- "como foi a noite": couvert cobrado contra o cache, consumo e 10%.
--
-- Cancelar a noite nao apaga a linha: grava cancelada_em (a lista e a loja
-- on-line deixam de mostrar).
--
-- pdv_comandas.noite_id: a comanda aberta numa noite com couvert nasce
-- ligada a ela (passo 2 da fase 3, depois da fase 1 em producao). Comanda
-- com noite_id conta no resultado da noite dela, mesmo fora da janela
-- 12:00 -> 06:00 (horario de Brasilia). Apagar a noite (so pela empresa
-- apagada) solta a comanda.
--
-- O backend sobe antes desta migration sem quebrar: as rotas de noites
-- respondem 503 NOITES_UNAVAILABLE ate a tabela existir.
--
-- Aditiva e idempotente.
-- ============================================================

CREATE TABLE IF NOT EXISTS pdv_noites (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  data              DATE NOT NULL,
  hora              TIME NOT NULL,
  atracao           VARCHAR(80) NOT NULL,
  couvert           NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (couvert >= 0),
  cache             NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (cache >= 0),
  observacao        VARCHAR(200) NULL,
  publicar_na_loja  BOOLEAN NOT NULL DEFAULT true,
  cancelada_em      TIMESTAMPTZ NULL,
  created_by        UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE pdv_noites IS
  'Noites de musica ao vivo (514). couvert = por pessoa (0 = sem couvert). cache nunca sai na loja on-line. cancelada_em NULL = valendo.';
COMMENT ON COLUMN pdv_noites.publicar_na_loja IS
  'Mostrar a noite na agenda da loja on-line (so data, hora, atracao e couvert).';

CREATE INDEX IF NOT EXISTS idx_pdv_noites_company_data
  ON pdv_noites (company_id, data);

-- set_updated_at() vem da migration 001.
DROP TRIGGER IF EXISTS trg_pdv_noites_updated_at ON pdv_noites;
CREATE TRIGGER trg_pdv_noites_updated_at
  BEFORE UPDATE ON pdv_noites
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- So o backend le e grava (o papel do backend ignora RLS); fora da API publica.
ALTER TABLE pdv_noites ENABLE ROW LEVEL SECURITY;

ALTER TABLE pdv_comandas
  ADD COLUMN IF NOT EXISTS noite_id UUID NULL REFERENCES pdv_noites(id) ON DELETE SET NULL;

COMMENT ON COLUMN pdv_comandas.noite_id IS
  'Noite (514) em que a comanda foi aberta. Conta no resultado dessa noite mesmo fora da janela 12:00 -> 06:00.';

CREATE INDEX IF NOT EXISTS idx_pdv_comandas_noite
  ON pdv_comandas (noite_id)
  WHERE noite_id IS NOT NULL;
