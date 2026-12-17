// ============================================================
// AURA. — Noites, passo 2: couvert automatico na comanda e noite no Salao
// (Adegas e Bares fase 3, migrations 512 + 514) — Postgres real
//
// O que este arquivo cobre:
//   1. comanda CRIADA dentro da janela de uma noite com couvert nasce com
//      noite_id, couvert_unit da noite e couvert_pessoas = pessoas, sem
//      motivo e sem couvert_por
//   2. balcao (sem pessoas): couvert de 1 pessoa
//   3. comanda que ja existe nao muda (nem ganha couvert, nem muda pessoas
//      do couvert)
//   4. fora da janela (antes das 12:00, a partir das 06:00 do dia seguinte):
//      sem couvert
//   5. noite cancelada e noite com couvert 0 nao valem
//   6. duas noites cobrindo o mesmo momento: a mais recente
//   7. loja Essencial nao ganha couvert
//   8. mudar o couvert automatico depois pede motivo (regra da fase 1)
//   9. GET /mesas: noite_agora no topo (com ou sem couvert), null fora
//
// Requer a 512 e a 514 no banco de teste. O "agora" e fixado por
// services/noites.js#_fixarAgora (o NOW() da transacao do teste e um so).
// Mesmo arranjo de salao.mesas.banco.test.js: tudo numa transacao revertida
// no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
let noites;

const donoId = uuid();
const lojaA = uuid();   // Negocio, comanda ligada
const lojaEss = uuid(); // Essencial, comanda ligada
const baseA = `/companies/${lojaA}`;
const baseEss = `/companies/${lojaEss}`;

// Sexta 20/11/2026: janela 20/11 12:00 -> 21/11 06:00 (Brasilia).
const DENTRO = '2026-11-20T23:00:00-03:00';
const MADRUGADA = '2026-11-21T05:59:00-03:00';
const ANTES = '2026-11-20T11:59:00-03:00';
const DEPOIS = '2026-11-21T06:00:00-03:00';

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN')    { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT')   { return client.query(`RELEASE SAVEPOINT rota_${sp}`); }
      if (s === 'ROLLBACK') { return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`); }
      return client.query(sql, params);
    },
    release: () => {},
  }));

  require('../src/services/comandaSaleHooks')._resetCache();
  require('../src/routes/comandas')._resetCache();
  noites = require('../src/services/noites');
  noites._resetCache();

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Dono Noites')`,
    [donoId, `fixture-${donoId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings) VALUES
       ($1, $3, 'Fixture Bar Noites', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($2, $3, 'Fixture Adega Essencial', 'essencial', '{"comanda_enabled": true}'::jsonb)`,
    [lojaA, lojaEss, donoId]
  );

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id/mesas', require('../src/routes/mesas'));
});

afterAll(async () => {
  noites._fixarAgora(null);
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

async function noite(cid, data, hora, atracao, couvert, extra = {}) {
  const { rows } = await client.query(
    `INSERT INTO pdv_noites (company_id, data, hora, atracao, couvert, cache, cancelada_em)
     VALUES ($1, $2, $3, $4, $5, 300, $6) RETURNING id`,
    [cid, data, hora, atracao, couvert, extra.cancelada ? new Date().toISOString() : null]
  );
  return rows[0].id;
}

const ITEM = { name: 'Chopp 300 ml', quantity: 1, unit_price: 12 };

async function lancar(base, number, corpo = {}) {
  return request(app).post(`${base}/comandas/${number}/items`).send({ items: [ITEM], ...corpo });
}

async function linha(comandaId) {
  const { rows } = await client.query(
    `SELECT noite_id, couvert_unit, couvert_pessoas, couvert_motivo, couvert_por, pessoas
       FROM pdv_comandas WHERE id = $1`,
    [comandaId]
  );
  return rows[0];
}

let trio;

describe('couvert automatico na criacao da comanda', () => {
  beforeAll(async () => {
    trio = await noite(lojaA, '2026-11-20', '21:00', 'Trio Marambaia', 15);
    // Mesma data, cancelada (e com couvert maior): nao vale.
    await noite(lojaA, '2026-11-20', '23:30', 'Show Cancelado', 40, { cancelada: true });
  });

  test('dentro da janela: nasce com a noite e o couvert, pessoas = couvert_pessoas', async () => {
    noites._fixarAgora(DENTRO);
    const r = await lancar(baseA, 101, { pessoas: 4 });
    expect(r.status).toBe(201);
    expect(r.body.opened).toBe(true);
    expect(r.body.comanda.couvert).toEqual({ unit: 15, pessoas: 4, total: 60, motivo: null, pago: false });
    const l = await linha(r.body.comanda.id);
    expect(l).toMatchObject({ noite_id: trio, couvert_pessoas: 4, couvert_motivo: null, couvert_por: null, pessoas: 4 });
    expect(Number(l.couvert_unit)).toBe(15);
  });

  test('balcao, sem pessoas: couvert de 1 pessoa', async () => {
    noites._fixarAgora(MADRUGADA);
    const r = await lancar(baseA, 102);
    expect(r.status).toBe(201);
    expect(r.body.comanda.couvert).toEqual({ unit: 15, pessoas: 1, total: 15, motivo: null, pago: false });
    expect((await linha(r.body.comanda.id)).noite_id).toBe(trio);
  });

  test('comanda que ja existe nao muda', async () => {
    // Aberta antes da janela: sem couvert...
    noites._fixarAgora(ANTES);
    const a = await lancar(baseA, 103, { pessoas: 2 });
    expect(a.body.comanda.couvert).toBeNull();
    // ...e continua sem, lancando dentro da janela.
    noites._fixarAgora(DENTRO);
    const b = await lancar(baseA, 103, { pessoas: 3 });
    expect(b.body.opened).toBe(false);
    expect(b.body.comanda.id).toBe(a.body.comanda.id);
    expect(b.body.comanda.couvert).toBeNull();
    expect((await linha(a.body.comanda.id)).noite_id).toBeNull();

    // A 101 nasceu com couvert de 4: mais gente na comanda nao muda o couvert.
    const c = await lancar(baseA, 101, { pessoas: 6 });
    expect(c.body.opened).toBe(false);
    expect(c.body.comanda.pessoas).toBe(6);
    expect(c.body.comanda.couvert).toMatchObject({ unit: 15, pessoas: 4 });
  });

  test('fora da janela: sem couvert', async () => {
    noites._fixarAgora(ANTES);
    const a = await lancar(baseA, 104, { pessoas: 2 });
    expect(a.body.comanda.couvert).toBeNull();
    noites._fixarAgora(DEPOIS);
    const b = await lancar(baseA, 105, { pessoas: 2 });
    expect(b.body.comanda.couvert).toBeNull();
    expect((await linha(b.body.comanda.id)).noite_id).toBeNull();
  });

  test('noite com couvert 0 e noite cancelada nao valem', async () => {
    await noite(lojaA, '2026-11-22', '20:00', 'Roda de Samba', 0);
    await noite(lojaA, '2026-11-23', '20:00', 'Cancelada', 25, { cancelada: true });
    noites._fixarAgora('2026-11-22T21:00:00-03:00');
    const a = await lancar(baseA, 106, { pessoas: 2 });
    expect(a.body.comanda.couvert).toBeNull();
    expect((await linha(a.body.comanda.id)).noite_id).toBeNull();
    noites._fixarAgora('2026-11-23T21:00:00-03:00');
    const b = await lancar(baseA, 107, { pessoas: 2 });
    expect(b.body.comanda.couvert).toBeNull();
  });

  test('duas noites cobrindo o mesmo momento: a mais recente', async () => {
    await noite(lojaA, '2026-11-27', '20:00', 'Abertura', 10);
    const principal = await noite(lojaA, '2026-11-27', '22:00', 'Atração Principal', 20);
    noites._fixarAgora('2026-11-27T23:00:00-03:00');
    const r = await lancar(baseA, 108, { pessoas: 2 });
    expect(r.body.comanda.couvert).toMatchObject({ unit: 20, pessoas: 2, total: 40 });
    expect((await linha(r.body.comanda.id)).noite_id).toBe(principal);
  });

  test('loja Essencial nao ganha couvert', async () => {
    await noite(lojaEss, '2026-11-20', '21:00', 'Show da Adega', 15);
    noites._fixarAgora(DENTRO);
    const r = await lancar(baseEss, 101, { pessoas: 4 });
    expect(r.status).toBe(201);
    const l = await linha(r.body.comanda.id);
    expect(l.noite_id).toBeNull();
    expect(l.couvert_unit).toBeNull();
  });

  test('mudar o couvert automatico depois pede motivo', async () => {
    const sem = await request(app).put(`${baseA}/comandas/101/couvert`).send({ unit: 15, pessoas: 3 });
    expect(sem.status).toBe(400);
    expect(sem.body.code).toBe('COUVERT_SEM_MOTIVO');
    const com = await request(app).put(`${baseA}/comandas/101/couvert`).send({ unit: 15, pessoas: 3, motivo: 'Um aniversariante' });
    expect(com.status).toBe(200);
    expect(com.body.comanda.couvert).toMatchObject({ unit: 15, pessoas: 3, motivo: 'Um aniversariante' });
  });
});

describe('noite_agora no GET /mesas', () => {
  test('dentro da janela: a noite de agora, sem cache', async () => {
    noites._fixarAgora(DENTRO);
    const r = await request(app).get(`${baseA}/mesas`);
    expect(r.status).toBe(200);
    expect(r.body.noite_agora).toEqual({ id: trio, atracao: 'Trio Marambaia', hora: '21:00', couvert: 15 });
    expect(Object.keys(r.body)[0]).toBe('noite_agora');
  });

  test('noite sem couvert tambem aparece (e o "Ao vivo")', async () => {
    noites._fixarAgora('2026-11-22T21:00:00-03:00');
    const r = await request(app).get(`${baseA}/mesas`);
    expect(r.body.noite_agora).toMatchObject({ atracao: 'Roda de Samba', hora: '20:00', couvert: 0 });
  });

  test('fora da janela ou noite cancelada: null', async () => {
    noites._fixarAgora(DEPOIS);
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toBeNull();
    noites._fixarAgora('2026-11-23T21:00:00-03:00');
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toBeNull();
  });
});
