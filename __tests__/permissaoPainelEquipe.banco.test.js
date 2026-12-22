// ============================================================
// AURA. — O interruptor "Painel" da Equipe — Postgres real (22/12/2026)
//
// Cenário: um dono com duas lojas (A e B), uma funcionária nas duas e outra
// só na loja A.
//   1. desligar o Painel vale nas duas lojas, salvando de A ou de B, com o id
//      que a lista unificada devolve;
//   2. salvar com o id do cadastro da loja irmã também funciona;
//   3. o servidor nega os dados do Painel a quem está com ele desligado: por
//      loja, no sparkline e em "Todas as empresas"; dono e quem tem, passam;
//   4. loja de outro dono não é alcançada pelo id;
//   5. tirar e devolver o acesso a uma loja volta a funcionar;
//   6. remover de vez tira das duas lojas;
//   7. falha numa loja irmã: erro, e nada muda em nenhuma (tudo ou nada);
//   8. análise de vendas e ranking: basta uma das telas que os mostram.
//
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/config/database', () => {
  const query = jest.fn();
  return { query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() };
});

jest.setTimeout(60000);

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

const dono = uuid();
const outroDono = uuid();
const func = uuid();
const soA = uuid();
const lojaA = uuid();
const lojaB = uuid();
const lojaAlheia = uuid();
const mA = uuid();
const mB = uuid();
const mSoA = uuid();
const mAlheio = uuid();

let pool; let client; let app;
// Ligado: a gravação na loja irmã falha de verdade, no banco.
let falharNaIrma = null;

const PERMS = { pdv: true, painel: true, clientes: true };
const token = (id, extra = {}) => ({
  Authorization: `Bearer ${jwt.sign({ id, role: 'client', plan: 'negocio', ...extra }, 'aura-test-secret-2026', { expiresIn: '1h' })}`,
});
const url = (loja, resto) => `/api/v1/companies/${loja}${resto}`;
const linha = async (id) => (await client.query('SELECT permissions, status FROM company_members WHERE id=$1', [id])).rows[0];

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const db = require('../src/config/database');
  // Uma falha num pedido não pode envenenar a transação do teste inteiro.
  let fila = Promise.resolve(); let n = 0;
  const executar = (sql, params) => {
    const p = fila.then(async () => {
      const sp = `t_${++n}`;
      await client.query(`SAVEPOINT ${sp}`);
      try { const r = await client.query(sql, params); await client.query(`RELEASE SAVEPOINT ${sp}`); return r; }
      catch (e) { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); throw e; }
    });
    fila = p.catch(() => {});
    return p;
  };
  db.query.mockImplementation(executar);
  // A transação do serviço vira um SAVEPOINT dentro da transação do teste.
  db.connect.mockImplementation(async () => ({
    release: () => {},
    query: (sql, params) => {
      const cru = (q) => { const p = fila.then(() => client.query(q)); fila = p.catch(() => {}); return p; };
      if (sql === 'BEGIN') return cru('SAVEPOINT servico');
      if (sql === 'COMMIT') return cru('RELEASE SAVEPOINT servico');
      if (sql === 'ROLLBACK') return cru('ROLLBACK TO SAVEPOINT servico');
      if (falharNaIrma && falharNaIrma.test(sql)) return executar('SELECT 1/0');
      return executar(sql, params);
    },
  }));
  ({ app } = require('../src/index'));

  for (const [id, nome] of [[dono, 'Dona'], [outroDono, 'Outro'], [func, 'Funcionaria'], [soA, 'So A']]) {
    await client.query(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1,$2,'x',$3)`, [id, `fx-${id}@example.test`, nome]);
  }
  await client.query(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1,$2,'Loja A','negocio')`, [lojaA, dono]);
  await client.query(`INSERT INTO companies (id, owner_id, legal_name, plan, billing_owner_company_id) VALUES ($1,$2,'Loja B','negocio',$3)`, [lojaB, dono, lojaA]);
  await client.query(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1,$2,'Alheia','negocio')`, [lojaAlheia, outroDono]);
  await client.query('DELETE FROM company_members WHERE company_id = ANY($1::uuid[])', [[lojaA, lojaB, lojaAlheia]]);
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

beforeEach(async () => {
  await client.query('DELETE FROM company_members WHERE company_id = ANY($1::uuid[])', [[lojaA, lojaB, lojaAlheia]]);
  const ins = (id, loja, user) => client.query(
    `INSERT INTO company_members (id, company_id, user_id, role_label, permissions, status, is_active, accepted_at)
     VALUES ($1,$2,$3,'gerente',$4,'active',true,NOW())`, [id, loja, user, JSON.stringify(PERMS)]);
  await ins(mB, lojaB, func);
  await ins(mA, lojaA, func);
  await ins(mSoA, lojaA, soA);
  await ins(mAlheio, lojaAlheia, soA);
});

describe.each([['A', lojaA, mA], ['B', lojaB, mB]])('com a loja %s aberta', (_n, loja, idDaLoja) => {
  test('a lista devolve o cadastro da loja aberta, e desligar vale nas duas', async () => {
    const lista = await request(app).get(url(loja, '/members/unified')).set(token(dono));
    expect(lista.status).toBe(200);
    const m = lista.body.members.find((x) => x.user_id === func);
    expect(m.id).toBe(idDaLoja);
    expect(m.companies).toHaveLength(2);

    const r = await request(app).patch(url(loja, `/members/${m.id}`)).set(token(dono)).send({ permissions: { ...PERMS, painel: false } });
    expect(r.status).toBe(200);
    expect((await linha(mA)).permissions.painel).toBe(false);
    expect((await linha(mB)).permissions.painel).toBe(false);
  });

  test('salvar com o id da loja irmã também funciona', async () => {
    const outro = idDaLoja === mA ? mB : mA;
    const r = await request(app).patch(url(loja, `/members/${outro}`)).set(token(dono)).send({ permissions: { ...PERMS, painel: false } });
    expect(r.status).toBe(200);
    expect((await linha(mA)).permissions.painel).toBe(false);
    expect((await linha(mB)).permissions.painel).toBe(false);
  });
});

test('quem está só na loja A pode ser editada com a loja B aberta', async () => {
  const r = await request(app).patch(url(lojaB, `/members/${mSoA}`)).set(token(dono)).send({ permissions: { pdv: true, painel: false } });
  expect(r.status).toBe(200);
  expect((await linha(mSoA)).permissions).toEqual({ pdv: true, painel: false });
});

test('cadastro da loja de outro dono: 404, e nada muda', async () => {
  const p = await request(app).patch(url(lojaA, `/members/${mAlheio}`)).set(token(dono)).send({ permissions: { painel: false } });
  expect(p.status).toBe(404);
  const d = await request(app).delete(url(lojaA, `/members/${mAlheio}?hard=true`)).set(token(dono));
  expect(d.status).toBe(404);
  expect((await linha(mAlheio)).permissions).toEqual(PERMS);
});

test('Painel desligado: o servidor nega por loja, no sparkline e no consolidado', async () => {
  for (const c of [url(lojaA, '/dashboard'), url(lojaB, '/dashboard'), url(lojaA, '/dashboard/sparkline'), '/api/v1/me/dashboard']) {
    const antes = await request(app).get(c).set(token(func));
    expect([c, antes.status]).toEqual([c, 200]);
  }
  // Desligado só na loja B: A segue, B e "Todas as empresas" fecham.
  await client.query(`UPDATE company_members SET permissions = permissions || '{"painel": false}' WHERE id=$1`, [mB]);
  const st = async (c, u) => { const r = await request(app).get(c).set(token(u)); return [r.status, r.body.code || null]; };
  expect(await st(url(lojaA, '/dashboard'), func)).toEqual([200, null]);
  expect(await st(url(lojaB, '/dashboard'), func)).toEqual([403, 'SEM_ACESSO_AO_PAINEL']);
  expect(await st(url(lojaB, '/dashboard/sparkline'), func)).toEqual([403, 'SEM_ACESSO_AO_PAINEL']);
  expect(await st('/api/v1/me/dashboard', func)).toEqual([403, 'SEM_ACESSO_AO_PAINEL']);
  expect(await st(url(lojaB, '/dashboard'), dono)).toEqual([200, null]);
  expect(await st('/api/v1/me/dashboard', dono)).toEqual([200, null]);
});

test('sem a chave painel gravada, o Painel continua liberado', async () => {
  await client.query(`UPDATE company_members SET permissions = '{"pdv": true}' WHERE id=$1`, [mA]);
  const r = await request(app).get(url(lojaA, '/dashboard')).set(token(func));
  expect(r.status).toBe(200);
});

test('tirar e devolver o acesso a uma loja', async () => {
  const salvar = (ids) => request(app).patch(url(lojaA, `/members/${mA}`)).set(token(dono)).send({ permissions: PERMS, company_ids: ids });
  expect((await salvar([lojaA])).status).toBe(200);
  expect((await linha(mB)).status).toBe('suspended');
  expect((await salvar([lojaA, lojaB])).status).toBe(200);
  expect((await linha(mB)).status).toBe('active');
});

test('remover de vez tira das duas lojas', async () => {
  for (const id of [mA, mB]) {
    const r = await request(app).delete(url(lojaA, `/members/${id}?hard=true`)).set(token(dono));
    expect(r.status).toBe(200);
  }
  expect(await linha(mA)).toBeUndefined();
  expect(await linha(mB)).toBeUndefined();
});

describe('falha numa loja irmã: tudo ou nada', () => {
  afterEach(() => { falharNaIrma = null; });

  test('permissão: responde erro e as duas lojas ficam como estavam', async () => {
    falharNaIrma = /UPDATE company_members SET permissions[\s\S]*ANY/;
    const r = await request(app).patch(url(lojaA, `/members/${mA}`)).set(token(dono))
      .send({ permissions: { ...PERMS, painel: false } });
    expect(r.status).toBe(500);
    expect(r.body.error).toBe('Erro ao atualizar membro');
    expect((await linha(mA)).permissions.painel).toBe(true);
    expect((await linha(mB)).permissions.painel).toBe(true);
  });

  test('tirar de uma loja: responde erro e o acesso continua', async () => {
    falharNaIrma = /SET status='suspended'/;
    const r = await request(app).patch(url(lojaA, `/members/${mA}`)).set(token(dono))
      .send({ permissions: PERMS, company_ids: [lojaA] });
    expect(r.status).toBe(500);
    expect((await linha(mB)).status).toBe('active');
  });
});

describe('análise de vendas e ranking de vendedores', () => {
  const dar = (perms) => client.query(
    'UPDATE company_members SET permissions=$1 WHERE id = ANY($2::uuid[])', [JSON.stringify(perms), [mA, mB]]);
  const ver = async (quem) => {
    const get = async (u) => (await request(app).get(u).set(token(quem))).status;
    return {
      analise: await get(url(lojaA, '/sales/analytics')),
      todas: await get('/api/v1/me/sales/analytics'),
      ranking: await get(url(lojaA, '/employees/ranking')),
    };
  };

  test.each([
    ['sem Painel nem Financeiro: nega os três', { pdv: true, painel: false }, [403, 403, 403]],
    ['só Vendas: vê o ranking', { vendas: true, painel: false }, [403, 403, 200]],
    ['Financeiro sem Painel: vê tudo', { financeiro: true, painel: false }, [200, 200, 200]],
    ['com Painel: vê tudo', { painel: true }, [200, 200, 200]],
  ])('%s', async (_nome, perms, [analise, todas, ranking]) => {
    await dar(perms);
    expect(await ver(func)).toEqual({ analise, todas, ranking });
  });

  test('a dona vê tudo', async () => {
    expect(await ver(dono)).toEqual({ analise: 200, todas: 200, ranking: 200 });
  });
});
