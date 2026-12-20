// ============================================================
// AURA. — Série de NFC-e por computador (ap-54a): corrida de verdade
//
// Duas conexões atribuem série ao mesmo tempo (cada uma na sua transação)
// e reservam números da mesma série ao mesmo tempo: o advisory lock da
// empresa e o FOR UPDATE garantem séries e blocos distintos. Aqui os dados
// são gravados de fato (commit) e apagados no fim (a empresa leva tudo em
// cascata).
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
const userId = uuid();
const empresa = uuid();
const devs = Array.from({ length: 6 }, (_, i) => 'dev_01JQ' + String(i).repeat(22));

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  await pool.query(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Corrida')`,
    [userId, `fixture-${userId}@example.test`]);
  await pool.query(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $2, 'Corrida', 'negocio')`, [empresa, userId]);
  for (const d of devs) {
    await pool.query(`INSERT INTO sync_devices (id, company_id, nome, plataforma) VALUES ($1, $2, 'C', 'linux')`, [d, empresa]);
  }
});

afterAll(async () => {
  if (!pool) return;
  await pool.query('DELETE FROM companies WHERE id = $1', [empresa]);
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  await pool.end();
});

async function emTransacao(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    // segura a transação um pouco para as outras esbarrarem no lock
    await c.query('SELECT pg_sleep(0.05)');
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}

test('atribuições simultâneas: cada computador com uma série diferente', async () => {
  const series = await Promise.all(devs.map((d) => emTransacao(async (c) =>
    (await c.query('SELECT serie FROM nfce_atribuir_serie_aparelho($1, $2, NULL, NULL)', [empresa, d])).rows[0].serie)));
  expect(new Set(series).size).toBe(devs.length);
  expect([...series].sort((a, b) => a - b)).toEqual([101, 102, 103, 104, 105, 106]);
});

test('reservas simultâneas no mesmo computador: blocos sem sobreposição', async () => {
  const blocos = await Promise.all(Array.from({ length: 8 }, () => emTransacao(async (c) =>
    (await c.query('SELECT * FROM nfce_reservar_numeros_aparelho($1, $2, 25, $3, NULL)', [empresa, devs[0], uuid()])).rows[0])));
  const ordenados = blocos.map((b) => [b.inicio, b.fim]).sort((a, b) => a[0] - b[0]);
  expect(ordenados[0]).toEqual([1, 25]);
  for (let i = 1; i < ordenados.length; i++) expect(ordenados[i][0]).toBe(ordenados[i - 1][1] + 1);
  expect(ordenados[ordenados.length - 1][1]).toBe(200);
});
