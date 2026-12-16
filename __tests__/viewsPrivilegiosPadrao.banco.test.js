// ============================================================
// AURA. Migration 480 (privilegios padrao de views) -- Postgres real
//
// Tudo roda dentro de UMA transacao revertida no fim: papeis, views e
// grants criados aqui nao sobram no banco.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

const SQL = fs.readFileSync(
  path.join(__dirname, '..', 'migrations', '480_ajusta_privilegios_padrao_de_views.sql'),
  'utf8'
);

let c;

const priv = async (papel, rel) =>
  (await c.query('SELECT has_table_privilege($1, $2, $3) AS ok', [papel, rel, 'SELECT'])).rows[0].ok;

beforeAll(async () => {
  c = new Client({ connectionString: CONN });
  await c.connect();
  await c.query('BEGIN');
  await c.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  END $$`);
  await c.query('CREATE SCHEMA IF NOT EXISTS public');
  await c.query('CREATE TABLE public.zz480_base (id int)');
  await c.query('INSERT INTO public.zz480_base VALUES (1)');
  await c.query('CREATE VIEW public.zz480_view AS SELECT id FROM public.zz480_base');
  await c.query('CREATE MATERIALIZED VIEW public.zz480_mview AS SELECT id FROM public.zz480_base');
  await c.query('GRANT ALL ON public.zz480_view, public.zz480_mview TO anon, authenticated');
  // simula o padrao do ambiente gerenciado: tabelas novas nascem abertas
  await c.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated');
});

afterAll(async () => {
  try { await c.query('ROLLBACK'); } finally { await c.end(); }
});

describe('migration 480', () => {
  it('antes: as views estao abertas', async () => {
    expect(await priv('anon', 'public.zz480_view')).toBe(true);
    expect(await priv('authenticated', 'public.zz480_mview')).toBe(true);
  });

  it('depois: views e materialized views fechadas; dono segue lendo', async () => {
    await c.query(SQL);
    for (const p of ['anon', 'authenticated']) {
      expect(await priv(p, 'public.zz480_view')).toBe(false);
      expect(await priv(p, 'public.zz480_mview')).toBe(false);
    }
    expect((await c.query('SELECT * FROM public.zz480_view')).rows).toHaveLength(1);
    expect((await c.query('SELECT * FROM public.zz480_mview')).rows).toHaveLength(1);
  });

  it('view nova criada depois nasce fechada e o dono le', async () => {
    await c.query('CREATE VIEW public.zz480_nova AS SELECT id FROM public.zz480_base');
    expect(await priv('anon', 'public.zz480_nova')).toBe(false);
    expect(await priv('authenticated', 'public.zz480_nova')).toBe(false);
    expect((await c.query('SELECT * FROM public.zz480_nova')).rows).toHaveLength(1);
  });

  it('idempotente: rodar de novo nao falha', async () => {
    await c.query(SQL);
    expect(await priv('anon', 'public.zz480_view')).toBe(false);
  });
});
