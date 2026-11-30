-- ============================================================
-- 480: ajusta privilegios padrao de views (schema public)
--
-- Views e materialized views de public deixam de ter privilegios para os
-- papeis anon e authenticated, e os privilegios padrao do schema public
-- param de conceder tabelas novas a esses papeis. O backend conecta
-- direto como dono do schema e nao usa esses papeis.
--
-- Nao mexe em service_role, postgres, RLS, tabelas ja existentes nem
-- funcoes. Idempotente. Onde os papeis nao existem (CI), e no-op.
--
-- Atencao: DROP VIEW + CREATE VIEW descarta o REVOKE desta migration
-- para aquela view; com a regra de privilegios padrao abaixo a view
-- recriada ja nasce fechada. CREATE OR REPLACE VIEW mantem tudo.
-- ============================================================

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  papel text;
  rel   record;
BEGIN
  FOREACH papel IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = papel) THEN
      FOR rel IN
        SELECT c.relname
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind IN ('v', 'm')
           AND NOT EXISTS (          -- ignora views de extensoes
                 SELECT 1 FROM pg_depend d
                  WHERE d.classid = 'pg_class'::regclass
                    AND d.objid = c.oid
                    AND d.deptype = 'e')
         ORDER BY c.relname
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', rel.relname, papel);
      END LOOP;

      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', papel);
    END IF;
  END LOOP;
END $$;
