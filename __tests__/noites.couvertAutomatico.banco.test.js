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
//  revisao do PR #1258:
//  10. a janela do couvert e do "Ao vivo" comeca 2 h antes da hora da noite
//      (comanda do almoco num dia de show nao tem couvert); duas noites no
//      mesmo dia: a em curso (inicio efetivo mais recente que ja comecou)
//  11. cancelar a noite tira o couvert automatico intacto das comandas
//      abertas dela (comandas_sem_couvert); ajustada a mao, paga ou fechada
//      ficam
//  12. PATCH com pessoas: o couvert automatico intacto acompanha; ajustado
//      a mao (motivo ou autor), pago ou sem noite, nao
//  segunda revisao:
//  13. show de madrugada (hora < 06:00) e da madrugada seguinte: sexta 0h30
//      vale de sexta 22h30 a sabado 06h, nunca no almoco de sexta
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
  app.use('/companies/:id/noites', require('../src/routes/noites'));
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
    // Aberta no almoco do dia do show: sem couvert...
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

describe('revisao do PR #1258', () => {
  test('a janela comeca 2 h antes da hora da noite (couvert e "Ao vivo")', async () => {
    // Trio Marambaia: sexta 20/11 as 21:00. 18:59 ainda nao; 19:00 ja.
    noites._fixarAgora('2026-11-20T18:59:00-03:00');
    const cedo = await lancar(baseA, 201, { pessoas: 2 });
    expect(cedo.body.comanda.couvert).toBeNull();
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toBeNull();
    // Meio-dia do dia do show (dentro da janela antiga): tambem nao.
    noites._fixarAgora('2026-11-20T12:30:00-03:00');
    expect((await lancar(baseA, 202, { pessoas: 2 })).body.comanda.couvert).toBeNull();

    noites._fixarAgora('2026-11-20T19:00:00-03:00');
    const na = await lancar(baseA, 203, { pessoas: 2 });
    expect(na.body.comanda.couvert).toMatchObject({ unit: 15, pessoas: 2 });
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toMatchObject({ id: trio, atracao: 'Trio Marambaia' });
  });

  test('duas noites no mesmo dia: vale a em curso', async () => {
    const tarde = await noite(lojaA, '2026-12-05', '18:00', 'Tarde Acústica', 10);
    const noiteGrande = await noite(lojaA, '2026-12-05', '22:00', 'Show da Noite', 20);
    // 19:30: a das 18:00 ja comecou (16:00); a das 22:00 so as 20:00.
    noites._fixarAgora('2026-12-05T19:30:00-03:00');
    const a = await lancar(baseA, 204, { pessoas: 2 });
    expect(a.body.comanda.couvert).toMatchObject({ unit: 10 });
    expect((await linha(a.body.comanda.id)).noite_id).toBe(tarde);
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora.id).toBe(tarde);
    // 20:30: as duas comecaram; vale a de inicio mais recente.
    noites._fixarAgora('2026-12-05T20:30:00-03:00');
    const b = await lancar(baseA, 205, { pessoas: 2 });
    expect(b.body.comanda.couvert).toMatchObject({ unit: 20 });
    expect((await linha(b.body.comanda.id)).noite_id).toBe(noiteGrande);
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora.id).toBe(noiteGrande);
  });

  test('cancelar a noite tira o couvert automatico intacto; ajustada, paga e fechada ficam', async () => {
    const n = await noite(lojaA, '2026-12-11', '21:00', 'Show Cancelado Depois', 18);
    noites._fixarAgora('2026-12-11T22:00:00-03:00');
    const intacta = (await lancar(baseA, 301, { pessoas: 3 })).body.comanda.id;
    const ajustada = (await lancar(baseA, 302, { pessoas: 3 })).body.comanda.id;
    const ajuste = await request(app).put(`${baseA}/comandas/302/couvert`).send({ unit: 18, pessoas: 2, motivo: 'Um músico da casa' });
    expect(ajuste.status).toBe(200);
    const paga = (await lancar(baseA, 303, { pessoas: 2 })).body.comanda.id;
    const { rows: [v] } = await client.query(
      `INSERT INTO sales (company_id, total_amount, comanda_id) VALUES ($1, 36, $2) RETURNING id`, [lojaA, paga]
    );
    await client.query('UPDATE pdv_comandas SET couvert_sale_id = $1 WHERE id = $2', [v.id, paga]);
    const fechada = (await lancar(baseA, 304, { pessoas: 2 })).body.comanda.id;
    await client.query(`UPDATE pdv_comandas SET status = 'closed', closed_at = NOW() WHERE id = $1`, [fechada]);

    const d = await request(app).delete(`${baseA}/noites/${n}`);
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ ok: true, comandas_sem_couvert: 1 });

    expect(await linha(intacta)).toMatchObject({ noite_id: null, couvert_unit: null, couvert_pessoas: null, pessoas: 3 });
    expect(await linha(ajustada)).toMatchObject({ noite_id: n, couvert_pessoas: 2, couvert_motivo: 'Um músico da casa' });
    expect(await linha(paga)).toMatchObject({ noite_id: n, couvert_pessoas: 2 });
    expect(await linha(fechada)).toMatchObject({ noite_id: n, couvert_pessoas: 2 });
    const g = await request(app).get(`${baseA}/comandas/301`);
    expect(g.body.comanda.couvert).toBeNull();

    // Cancelar de novo: nada mais a limpar.
    expect((await request(app).delete(`${baseA}/noites/${n}`)).body.comandas_sem_couvert).toBe(0);
  });

  test('PATCH com pessoas: o couvert automatico intacto acompanha; o resto nao', async () => {
    await noite(lojaA, '2026-12-12', '21:00', 'Sábado Ao Vivo', 15);
    noites._fixarAgora('2026-12-12T22:00:00-03:00');
    await lancar(baseA, 401, { pessoas: 4 });
    const p1 = await request(app).patch(`${baseA}/comandas/401`).send({ pessoas: 6 });
    expect(p1.status).toBe(200);
    expect(p1.body.comanda.pessoas).toBe(6);
    expect(p1.body.comanda.couvert).toMatchObject({ unit: 15, pessoas: 6, total: 90 });

    // Ajustada a mao (com motivo): as pessoas mudam, o couvert nao.
    await lancar(baseA, 402, { pessoas: 4 });
    await request(app).put(`${baseA}/comandas/402/couvert`).send({ unit: 15, pessoas: 3, motivo: 'Uma criança' });
    const p2 = await request(app).patch(`${baseA}/comandas/402`).send({ pessoas: 5 });
    expect(p2.body.comanda.pessoas).toBe(5);
    expect(p2.body.comanda.couvert).toMatchObject({ pessoas: 3 });

    // Couvert ja pago: nao muda.
    const idPago = (await lancar(baseA, 404, { pessoas: 2 })).body.comanda.id;
    const { rows: [v] } = await client.query(
      `INSERT INTO sales (company_id, total_amount, comanda_id) VALUES ($1, 30, $2) RETURNING id`, [lojaA, idPago]
    );
    await client.query('UPDATE pdv_comandas SET couvert_sale_id = $1 WHERE id = $2', [v.id, idPago]);
    await request(app).patch(`${baseA}/comandas/404`).send({ pessoas: 4 });
    expect(await linha(idPago)).toMatchObject({ pessoas: 4, couvert_pessoas: 2 });

    // Sem noite (couvert lancado a mao, primeiro lancamento sem motivo): nao muda.
    noites._fixarAgora(DEPOIS);
    await lancar(baseA, 403, { pessoas: 2 });
    await request(app).put(`${baseA}/comandas/403/couvert`).send({ unit: 10, pessoas: 2 });
    const p3 = await request(app).patch(`${baseA}/comandas/403`).send({ pessoas: 7 });
    expect(p3.body.comanda.couvert).toMatchObject({ unit: 10, pessoas: 2 });
  });

  test('couvert com autor (couvert_por) nao acompanha as pessoas', async () => {
    await noite(lojaA, '2026-12-13', '21:00', 'Domingo Ao Vivo', 15);
    noites._fixarAgora('2026-12-13T22:00:00-03:00');
    const id = (await lancar(baseA, 405, { pessoas: 4 })).body.comanda.id;
    // Ajuste que gravou o autor sem motivo.
    await client.query('UPDATE pdv_comandas SET couvert_por = $1 WHERE id = $2', [donoId, id]);
    const p = await request(app).patch(`${baseA}/comandas/405`).send({ pessoas: 7 });
    expect(p.status).toBe(200);
    expect(p.body.comanda.pessoas).toBe(7);
    expect(await linha(id)).toMatchObject({ couvert_pessoas: 4, pessoas: 7 });
  });

  test('show de madrugada: a noite e da data em que comecou', async () => {
    // Cadastrado na sexta 18/12 as 0h30 = sabado 19/12 0h30. Vale de sexta 22h30 a sabado 06h.
    const madrugada = await noite(lojaA, '2026-12-18', '00:30', 'After da Sexta', 12);
    noites._fixarAgora('2026-12-18T12:00:00-03:00');
    expect((await lancar(baseA, 501, { pessoas: 2 })).body.comanda.couvert).toBeNull();
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toBeNull();

    noites._fixarAgora('2026-12-18T22:40:00-03:00');
    const a = await lancar(baseA, 502, { pessoas: 2 });
    expect(a.body.comanda.couvert).toMatchObject({ unit: 12, pessoas: 2 });
    expect((await linha(a.body.comanda.id)).noite_id).toBe(madrugada);
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora)
      .toEqual({ id: madrugada, atracao: 'After da Sexta', hora: '00:30', couvert: 12 });

    noites._fixarAgora('2026-12-19T05:50:00-03:00');
    expect((await lancar(baseA, 503, { pessoas: 2 })).body.comanda.couvert).toMatchObject({ unit: 12 });

    noites._fixarAgora('2026-12-19T12:00:00-03:00');
    expect((await lancar(baseA, 504, { pessoas: 2 })).body.comanda.couvert).toBeNull();
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toBeNull();
  });

  test('show as 05h30: vale so de 03h30 as 06h da madrugada seguinte', async () => {
    // Cadastrado no sabado 19/12 as 05h30 = domingo 20/12 05h30.
    await noite(lojaA, '2026-12-19', '05:30', 'Saideira', 9);
    noites._fixarAgora('2026-12-19T23:00:00-03:00');
    expect((await lancar(baseA, 505, { pessoas: 2 })).body.comanda.couvert).toBeNull();
    noites._fixarAgora('2026-12-20T03:20:00-03:00');
    expect((await lancar(baseA, 506, { pessoas: 2 })).body.comanda.couvert).toBeNull();
    noites._fixarAgora('2026-12-20T04:00:00-03:00');
    expect((await lancar(baseA, 507, { pessoas: 2 })).body.comanda.couvert).toMatchObject({ unit: 9 });
    expect((await request(app).get(`${baseA}/mesas`)).body.noite_agora).toMatchObject({ atracao: 'Saideira', hora: '05:30' });
    noites._fixarAgora('2026-12-20T06:00:00-03:00');
    expect((await lancar(baseA, 508, { pessoas: 2 })).body.comanda.couvert).toBeNull();
  });
});
