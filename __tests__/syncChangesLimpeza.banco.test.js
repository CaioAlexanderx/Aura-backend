// ============================================================
// AURA. — Limpeza da sync_changes (migration 504) — Postgres real
//
//   1. apaga só o que passou da retenção, grava a marca por empresa
//   2. cursor antes da marca (e "sem cursor") → 410 CURSOR_EXPIRED;
//      cursor na marca ou depois → segue normal
//   3. marca nunca anda para trás; lotes pequenos apagam tudo
//   4. retenção: nunca menos de 8 dias
//   5. limpeza entre a leitura e a conferência: ainda assim 410
// Tudo numa transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const limpeza = require('../src/jobs/syncChangesLimpezaJob');
const { lerMudancas, codificarCursor } = require('../src/services/sync/cursor');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
const env = { JWT_SECRET: 'segredo-de-teste', SYNC_CHANGES_RETENCAO_DIAS: '30' };
const empresa = uuid();
const outra = uuid();
let sp = 0;
// BEGIN/COMMIT/ROLLBACK do job viram SAVEPOINT dentro da transação do teste.
const shim = () => ({ connect: async () => ({
  query: (sql, p) => {
    const t = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
    if (t === 'BEGIN') { sp += 1; return client.query(`SAVEPOINT lote_${sp}`); }
    if (t === 'COMMIT') return client.query(`RELEASE SAVEPOINT lote_${sp}`);
    if (t === 'ROLLBACK') return client.query(`ROLLBACK TO SAVEPOINT lote_${sp}`);
    return client.query(sql, p);
  },
  release: () => {},
}) });

async function gravar(companyId, diasAtras) {
  const { rows: [r] } = await client.query(
    `INSERT INTO sync_changes (company_id, entidade, entidade_id, acao, criado_em)
     VALUES ($1, 'produto', $2, 'upsert', now() - make_interval(days => $3))
     RETURNING seq::text AS seq, xid::text AS xid`,
    [companyId, uuid(), diasAtras]
  );
  return r;
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

let velhas;
let nova;

test('1. apaga só o que passou da retenção e grava a marca', async () => {
  velhas = [await gravar(empresa, 40), await gravar(empresa, 35), await gravar(empresa, 31)];
  nova = await gravar(empresa, 2);
  await gravar(outra, 1);
  const r = await limpeza.limpar({ pool: shim(), env });
  expect(r.apagadas).toBeGreaterThanOrEqual(3);
  const { rows } = await client.query('SELECT company_id::text AS c, count(*)::int AS n FROM sync_changes WHERE company_id = ANY($1::uuid[]) GROUP BY 1 ORDER BY 1', [[empresa, outra]]);
  expect(Object.fromEntries(rows.map((x) => [x.c, x.n]))).toEqual({ [empresa]: 1, [outra]: 1 });
  const { rows: [m] } = await client.query('SELECT xid::text AS xid, seq::text AS seq FROM sync_changes_poda WHERE company_id = $1', [empresa]);
  expect(m.seq).toBe(velhas[2].seq);
  const { rows: semMarca } = await client.query('SELECT 1 FROM sync_changes_poda WHERE company_id = $1', [outra]);
  expect(semMarca).toHaveLength(0);
});

test('2. cursor antes da marca → 410; na marca ou depois → normal; empresa sem limpeza → normal', async () => {
  const db = { query: (s, p) => client.query(s, p) };
  await expect(lerMudancas(db, empresa, null, 10, { env })).rejects.toMatchObject({ statusCode: 410 });
  const antes = codificarCursor(empresa, velhas[0], { env });
  await expect(lerMudancas(db, empresa, antes, 10, { env })).rejects.toMatchObject({ statusCode: 410 });
  const naMarca = codificarCursor(empresa, velhas[2], { env });
  await expect(lerMudancas(db, empresa, naMarca, 10, { env })).resolves.toHaveProperty('mudancas');
  await expect(lerMudancas(db, outra, null, 10, { env })).resolves.toHaveProperty('mudancas');
});

test('3. marca não volta; lotes pequenos apagam tudo', async () => {
  const { rows: [antes] } = await client.query('SELECT seq::text AS seq FROM sync_changes_poda WHERE company_id = $1', [empresa]);
  // Linha antiga com seq novo (maior) e depois uma limpeza com lote de 1.
  await gravar(empresa, 50);
  await gravar(empresa, 45);
  const r = await limpeza.limpar({ pool: shim(), env, tamanho: 1, maxLotes: 1000 });
  expect(r.lotes).toBeGreaterThanOrEqual(2);
  const { rows: [depois] } = await client.query('SELECT seq::text AS seq FROM sync_changes_poda WHERE company_id = $1', [empresa]);
  expect(BigInt(depois.seq)).toBeGreaterThan(BigInt(antes.seq));
  const { rows } = await client.query('SELECT count(*)::int AS n FROM sync_changes WHERE company_id = $1', [empresa]);
  expect(rows[0].n).toBe(1);
  expect(nova).toBeTruthy();
});

test('4. retenção: padrão 30, mínimo 8', () => {
  expect(limpeza.retencaoDias({})).toBe(30);
  expect(limpeza.retencaoDias({ SYNC_CHANGES_RETENCAO_DIAS: '3' })).toBe(8);
  expect(limpeza.retencaoDias({ SYNC_CHANGES_RETENCAO_DIAS: '90' })).toBe(90);
  expect(limpeza.retencaoDias({ SYNC_CHANGES_RETENCAO_DIAS: 'x' })).toBe(30);
});

test('5. limpeza no meio do pull (depois da leitura): ainda assim 410', async () => {
  const outraVez = uuid();
  const v = await gravar(outraVez, 40);
  await gravar(outraVez, 1);
  const cursor = codificarCursor(outraVez, { xid: '1', seq: String(BigInt(v.seq) - 1n) }, { env });
  let limpou = false;
  const db = { query: async (sql, p) => {
    const r = await client.query(sql, p);
    if (!limpou && /FROM sync_changes(?!_poda)/.test(sql)) { limpou = true; await limpeza.limpar({ pool: shim(), env }); }
    return r;
  } };
  await expect(lerMudancas(db, outraVez, cursor, 10, { env })).rejects.toMatchObject({ statusCode: 410 });
  expect(limpou).toBe(true);
});
