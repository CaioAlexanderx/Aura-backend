// ============================================================
// AURA. — Cursor seguro (ap-08b) — Postgres real, transações simultâneas
//
//   1. A grava seq menor e fica aberta; B grava seq maior e commita:
//      o pull não passa do buraco. Commitou A → vêm as duas, A antes.
//   2. O caso que quebra "seq + filtro por xid": B ganhou o xid ANTES de A,
//      então a linha de B passa no filtro com A aberta. O cursor (xid, seq)
//      entrega B e, quando A commita, ainda entrega A (seq menor que o de B).
//   3. A desiste (ROLLBACK): o buraco some e B segue normal.
//   4. Paginação: limite pequeno, tem_mais, sem repetir nem pular.
//   5. cursorDoInstante: o que já estava commitado fica de fora; o que vem
//      depois entra.
//
// Precisa de COMMIT de verdade (e de conexões separadas), então não dá para
// rodar dentro de uma transação revertida: usa company_id aleatório (a
// sync_changes não tem chave estrangeira) e apaga as linhas no afterAll.
// Outra suíte com transação aberta segura o horizonte do banco inteiro;
// por isso o que DEVE aparecer é esperado com repetição (até 20 s).
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const { lerMudancas, cursorDoInstante } = require('../src/services/sync/cursor');

jest.setTimeout(60000);

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
const abertos = [];
const empresas = [];

function novaEmpresa() {
  const id = uuid();
  empresas.push(id);
  return id;
}

async function conexao() {
  const c = await pool.connect();
  abertos.push(c);
  return c;
}

async function gravar(c, companyId) {
  const { rows: [r] } = await c.query(
    `INSERT INTO sync_changes (company_id, entidade, entidade_id, acao)
     VALUES ($1, 'produto', $2, 'upsert') RETURNING seq::text AS seq, xid::text AS xid`,
    [companyId, uuid()]
  );
  return r;
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// Lê até a condição valer (outra suíte pode estar segurando o horizonte).
async function lerAte(companyId, cursor, cond, limite = 500) {
  const fim = Date.now() + 20000;
  for (;;) {
    const r = await lerMudancas(pool, companyId, cursor, limite);
    if (cond(r) || Date.now() > fim) return r;
    await dormir(100);
  }
}

const seqs = (r) => r.mudancas.map((m) => m.seq);

beforeAll(() => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 6 });
});

// Cada teste devolve as próprias conexões (o pool é pequeno).
afterEach(async () => {
  while (abertos.length) {
    const c = abertos.pop();
    try { await c.query('ROLLBACK'); } catch (_) { /* já fechada */ }
    c.release();
  }
});

afterAll(async () => {
  if (pool) {
    if (empresas.length) await pool.query('DELETE FROM sync_changes WHERE company_id = ANY($1::uuid[])', [empresas]);
    await pool.end();
  }
});

test('1. transação atrasada com seq menor: o pull espera por ela', async () => {
  const empresa = novaEmpresa();
  const a = await conexao();
  const b = await conexao();

  await a.query('BEGIN');
  const linhaA = await gravar(a, empresa); // seq menor, ainda sem COMMIT
  await b.query('BEGIN');
  const linhaB = await gravar(b, empresa);
  await b.query('COMMIT');
  expect(BigInt(linhaA.seq)).toBeLessThan(BigInt(linhaB.seq));
  expect(BigInt(linhaA.xid)).toBeLessThan(BigInt(linhaB.xid));

  // B já está commitada, mas o xid dela não está abaixo do horizonte (A aberta).
  const antes = await lerMudancas(pool, empresa, null, 500);
  expect(antes.mudancas).toEqual([]);
  expect(antes.tem_mais).toBe(false);

  await a.query('COMMIT');
  const depois = await lerAte(empresa, antes.proximo_cursor, (r) => r.mudancas.length === 2);
  expect(seqs(depois)).toEqual([linhaA.seq, linhaB.seq]);

  // nada se repete
  const de_novo = await lerMudancas(pool, empresa, depois.proximo_cursor, 500);
  expect(de_novo.mudancas).toEqual([]);
});

test('2. B ganhou o xid antes: entrega B e, depois, ainda entrega A (seq menor)', async () => {
  const empresa = novaEmpresa();
  const a = await conexao();
  const b = await conexao();

  await b.query('BEGIN');
  await b.query('SELECT pg_current_xact_id()'); // B pega o xid primeiro
  await a.query('BEGIN');
  const linhaA = await gravar(a, empresa); // mas A grava primeiro (seq menor)
  const linhaB = await gravar(b, empresa);
  await b.query('COMMIT');
  expect(BigInt(linhaA.seq)).toBeLessThan(BigInt(linhaB.seq));
  expect(BigInt(linhaB.xid)).toBeLessThan(BigInt(linhaA.xid));

  // A aberta: B passa (xid de B < horizonte = xid de A). Um cursor só de
  // seq guardaria "li até seq B" e perderia A para sempre.
  const primeiro = await lerAte(empresa, null, (r) => r.mudancas.length > 0);
  expect(seqs(primeiro)).toEqual([linhaB.seq]);

  const vazio = await lerMudancas(pool, empresa, primeiro.proximo_cursor, 500);
  expect(vazio.mudancas).toEqual([]);

  await a.query('COMMIT');
  const segundo = await lerAte(empresa, primeiro.proximo_cursor, (r) => r.mudancas.length > 0);
  expect(seqs(segundo)).toEqual([linhaA.seq]);
  expect(BigInt(segundo.mudancas[0].seq)).toBeLessThan(BigInt(linhaB.seq));

  const fim = await lerMudancas(pool, empresa, segundo.proximo_cursor, 500);
  expect(fim.mudancas).toEqual([]);
});

test('3. transação atrasada desiste: o buraco some', async () => {
  const empresa = novaEmpresa();
  const a = await conexao();
  const b = await conexao();

  await a.query('BEGIN');
  await gravar(a, empresa);
  await b.query('BEGIN');
  const linhaB = await gravar(b, empresa);
  await b.query('COMMIT');

  expect((await lerMudancas(pool, empresa, null, 500)).mudancas).toEqual([]);
  await a.query('ROLLBACK');

  const r = await lerAte(empresa, null, (x) => x.mudancas.length > 0);
  expect(seqs(r)).toEqual([linhaB.seq]);
});

test('4. paginação: tem_mais, sem repetir nem pular', async () => {
  const empresa = novaEmpresa();
  const outra = novaEmpresa();
  const c = await conexao();
  const gravadas = [];
  await c.query('BEGIN');
  for (let i = 0; i < 3; i++) gravadas.push((await gravar(c, empresa)).seq);
  await gravar(c, outra);
  await c.query('COMMIT');
  for (let i = 0; i < 2; i++) gravadas.push((await gravar(c, empresa)).seq); // 2 transações a mais

  const lidas = [];
  let cursor = null;
  let paginas = 0;
  const fim = Date.now() + 20000;
  for (;;) {
    const r = await lerMudancas(pool, empresa, cursor, 2);
    lidas.push(...seqs(r));
    cursor = r.proximo_cursor;
    if (r.mudancas.length) paginas++;
    if (r.mudancas.length) expect(r.tem_mais).toBe(lidas.length < gravadas.length);
    if (lidas.length >= gravadas.length || Date.now() > fim) break;
    if (!r.mudancas.length) await dormir(100);
  }
  expect(lidas).toEqual(gravadas);
  expect(paginas).toBe(3);
});

test('5. cursorDoInstante: só o que vem depois', async () => {
  const empresa = novaEmpresa();
  const c = await conexao();
  await gravar(c, empresa); // já commitada (autocommit)

  // como o snapshot do ap-09: mesma transação REPEATABLE READ
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const cursor = await cursorDoInstante(c, empresa);
  await c.query('COMMIT');

  const depois = await gravar(c, empresa);
  const r = await lerAte(empresa, cursor, (x) => x.mudancas.length > 0);
  expect(seqs(r)).toEqual([depois.seq]);
});
