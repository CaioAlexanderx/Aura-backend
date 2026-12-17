// ============================================================
// AURA. — Salão (migration 512, Adegas e Bares fase 1) — Postgres real
//
//   1. mesas: criar, editar, número repetido entre as ativas = 409, tirar a
//      mesa desativa (o número fica livre), mesa com comanda = 409
//   2. abrir comanda com mesa e pessoas; lançamento seguinte atualiza
//   3. rodada: cada envio é uma rodada; a repetição pela Idempotency-Key não
//      cria rodada; GET devolve rodada e created_at em cada item
//   4. transferir (PATCH): para outra mesa, para o balcão, pessoas e nome
//   5. juntar: pendentes vão com rodada nova, pessoas somam, origem
//      cancelada com merged_into/motivo/autor; 409 COMANDA_PARCIAL,
//      409 COUVERT_DIFERENTE, 400 mesma comanda, couvert de mesmo valor soma
//   6. couvert: primeiro sem motivo; mudar sem motivo = 400; com motivo grava
//      o autor; tirar com motivo
//   7. GET /mesas: mesas (livre e ocupada, total, pessoas) e balcão, sem
//      comanda de outra loja
//   8. gate: Essencial recebe 403 nas rotas novas e segue com as antigas
//      (mesa_id/pessoas ignorados); comanda desligada = 403 na escrita
//   9. a parte cobrada de uma linha leva a rodada junto (comandaSaleHooks)
//  2b. a mesa só entra na abertura; abrir: true (409 COMANDA_JA_ABERTA);
//      comanda_id que mudou (409 COMANDA_MUDOU, sem gravar nem reabrir); a
//      repetição pela chave vale mesmo depois de a comanda fechar
//  couvert cobrado uma vez só (ganchos da venda):
//   1. a linha "Couvert artístico..." marca o couvert pago; de novo = 409
//      COUVERT_JA_COBRADO; ajustar ou juntar com couvert pago = 409; a mesa
//      não soma couvert pago; cancelar a venda libera
//   6. fechar a comanda com couvert sem a linha = 409 COUVERT_FORA_DA_VENDA
//      (console.warn com o id); parcial sem a linha passa; com a linha fecha
//
// Mesmo arranjo de caixa.comandas.banco.test.js: tudo numa transação
// revertida no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT.
// A venda pelo POST /pdv/sale (estoque) está em salao.vendaComanda.banco.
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
let hooks;
let app;
let quem = null;

const donoId = uuid();
const garcomId = uuid();
const lojaA = uuid();     // Negócio, comanda ligada
const lojaB = uuid();     // Negócio, outra loja do mesmo dono
const lojaEss = uuid();   // Essencial, comanda ligada

const baseA = `/companies/${lojaA}`;
const baseB = `/companies/${lojaB}`;
const baseEss = `/companies/${lojaEss}`;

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

  hooks = require('../src/services/comandaSaleHooks');
  hooks._resetCache();
  require('../src/routes/comandas')._resetCache();

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES
       ($1, $3, 'x', 'Fixture Dono Salao'), ($2, $4, 'x', 'Fixture Garcom')`,
    [donoId, garcomId, `fixture-${donoId}@example.test`, `fixture-${garcomId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings) VALUES
       ($1, $4, 'Fixture Bar A', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($2, $4, 'Fixture Bar B', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($3, $4, 'Fixture Adega Essencial', 'essencial', '{"comanda_enabled": true}'::jsonb)`,
    [lojaA, lojaB, lojaEss, donoId]
  );
  quem = donoId;

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: quem }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id/mesas', require('../src/routes/mesas'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const COPAO = { name: 'Copão Gin + Energético', unit: 'un', quantity: 2, unit_price: 25 };
const DOSE  = { name: 'Dose Whisky', quantity: 1, unit_price: 18.5 };
const AGUA  = { name: 'Água', quantity: 1, unit_price: 5 };

const mesas = {};

async function comandaNoBanco(companyId, number, status = 'open') {
  const { rows } = await client.query(
    `SELECT * FROM pdv_comandas WHERE company_id = $1 AND number = $2 AND status = $3`,
    [companyId, number, status]
  );
  return rows[0];
}

describe('mesas (CRUD)', () => {
  test('1. criar, editar, número repetido, tirar a mesa e o número fica livre', async () => {
    const a = await request(app).post(`${baseA}/mesas`).send({ numero: '01', nome: '  Varanda ', lugares: 4 });
    expect(a.status).toBe(201);
    expect(a.body.mesa).toMatchObject({ numero: 1, nome: 'Varanda', lugares: 4 });
    mesas.m1 = a.body.mesa.id;

    const b = await request(app).post(`${baseA}/mesas`).send({ numero: 2 });
    expect(b.status).toBe(201);
    expect(b.body.mesa).toMatchObject({ numero: 2, nome: null, lugares: null });
    mesas.m2 = b.body.mesa.id;

    const c = await request(app).post(`${baseA}/mesas`).send({ numero: 3, lugares: 2 });
    mesas.m3 = c.body.mesa.id;

    // Número repetido entre as ativas.
    const dup = await request(app).post(`${baseA}/mesas`).send({ numero: 1 });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('MESA_NUMERO_EM_USO');
    const dupPatch = await request(app).patch(`${baseA}/mesas/${mesas.m2}`).send({ numero: 1 });
    expect(dupPatch.status).toBe(409);
    expect(dupPatch.body.code).toBe('MESA_NUMERO_EM_USO');

    // Recusas de formato.
    expect((await request(app).post(`${baseA}/mesas`).send({ numero: 0 })).body.code).toBe('MESA_NUMERO_INVALIDO');
    expect((await request(app).post(`${baseA}/mesas`).send({ numero: 1000 })).status).toBe(400);
    expect((await request(app).post(`${baseA}/mesas`).send({ numero: 9, lugares: 100 })).body.code).toBe('MESA_LUGARES_INVALIDO');

    // Editar só o que veio.
    const ed = await request(app).patch(`${baseA}/mesas/${mesas.m2}`).send({ lugares: 6 });
    expect(ed.status).toBe(200);
    expect(ed.body.mesa).toMatchObject({ numero: 2, lugares: 6, nome: null });

    // Outra loja nao edita a mesa desta.
    expect((await request(app).patch(`${baseB}/mesas/${mesas.m2}`).send({ lugares: 1 })).status).toBe(404);

    // Tirar a mesa 3 (sem comanda): desativa e o número fica livre.
    const del = await request(app).delete(`${baseA}/mesas/${mesas.m3}`);
    expect(del.status).toBe(200);
    const { rows } = await client.query('SELECT ativa FROM pdv_mesas WHERE id = $1', [mesas.m3]);
    expect(rows[0].ativa).toBe(false);
    expect((await request(app).delete(`${baseA}/mesas/${mesas.m3}`)).status).toBe(404);
    const de3 = await request(app).post(`${baseA}/mesas`).send({ numero: 3, lugares: 2 });
    expect(de3.status).toBe(201);
    mesas.m3 = de3.body.mesa.id;
  });
});

describe('comanda com mesa, rodadas e transferir', () => {
  test('2. abrir com mesa e pessoas; o lançamento seguinte atualiza', async () => {
    const r = await request(app).post(`${baseA}/comandas/10/items`)
      .send({ items: [COPAO], mesa_id: mesas.m1, pessoas: 2 });
    expect(r.status).toBe(201);
    expect(r.body.comanda).toMatchObject({
      number: 10, pessoas: 2, couvert: null,
      mesa: { id: mesas.m1, numero: 1, nome: 'Varanda' },
    });
    expect(r.body.comanda.items[0]).toMatchObject({ rodada: 1 });

    // Sem mesa_id/pessoas no envio seguinte: fica o que estava.
    const r2 = await request(app).post(`${baseA}/comandas/10/items`).send({ items: [AGUA] });
    expect(r2.body.comanda).toMatchObject({ pessoas: 2, mesa: { id: mesas.m1 } });
    // Com pessoas: atualiza.
    const r3 = await request(app).post(`${baseA}/comandas/10/items`).send({ items: [DOSE], pessoas: 4 });
    expect(r3.body.comanda.pessoas).toBe(4);

    // Abrir com mesa de outra loja / inexistente: 404 e nada aberto.
    const bMesa = await request(app).post(`${baseB}/mesas`).send({ numero: 1 });
    mesas.b1 = bMesa.body.mesa.id;
    const fora = await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], mesa_id: mesas.b1 });
    expect(fora.status).toBe(404);
    expect(fora.body.code).toBe('MESA_NOT_FOUND');
    expect(await comandaNoBanco(lojaA, 30)).toBeUndefined();
    expect((await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], mesa_id: uuid() })).body.code).toBe('MESA_NOT_FOUND');
    expect((await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], mesa_id: 'nao-e-uuid' })).status).toBe(404);
    const antes = (await request(app).get(`${baseA}/comandas/10`)).body.comanda.items_count;
    expect((await request(app).post(`${baseA}/comandas/10/items`).send({ items: [AGUA], pessoas: 0 })).body.code).toBe('PESSOAS_INVALIDAS');
    expect((await request(app).get(`${baseA}/comandas/10`)).body.comanda.items_count).toBe(antes);
  });

  test('2b. a mesa só entra na abertura; abrir: true; comanda_id que mudou', async () => {
    // Comanda 30 aberta na mesa 2; um lançamento com outra mesa NÃO muda a
    // mesa (nem com uma mesa de outra loja: é ignorado).
    const a = await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], mesa_id: mesas.m2, abrir: true });
    expect(a.status).toBe(201);
    expect(a.body.comanda.mesa).toMatchObject({ id: mesas.m2 });
    const id30 = a.body.comanda.id;
    const b = await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], mesa_id: mesas.m3 });
    expect(b.status).toBe(201);
    expect(b.body.comanda.mesa).toMatchObject({ id: mesas.m2 });
    expect((await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], mesa_id: mesas.b1 })).body.comanda.mesa)
      .toMatchObject({ id: mesas.m2 });

    // abrir: true com o número já aberto: 409 e nada lançado.
    const n30 = (await request(app).get(`${baseA}/comandas/30`)).body.comanda.items_count;
    const ja = await request(app).post(`${baseA}/comandas/30/items`).send({ items: [DOSE], abrir: true });
    expect(ja.status).toBe(409);
    expect(ja.body.code).toBe('COMANDA_JA_ABERTA');
    expect((await request(app).get(`${baseA}/comandas/30`)).body.comanda.items_count).toBe(n30);

    // comanda_id certo: lança; o de outra comanda: 409 COMANDA_MUDOU, nada lançado.
    const id10 = (await request(app).get(`${baseA}/comandas/10`)).body.comanda.id;
    expect((await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], comanda_id: id30 })).status).toBe(201);
    const outra = await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], comanda_id: id10 });
    expect(outra.status).toBe(409);
    expect(outra.body.code).toBe('COMANDA_MUDOU');
    expect((await request(app).get(`${baseA}/comandas/30`)).body.comanda.items_count).toBe(n30 + 1);
    expect((await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], comanda_id: 'x' })).body.code).toBe('COMANDA_INVALID');

    // Envio com chave que entrou; a comanda fecha; o reenvio da MESMA chave
    // responde a repetição (não COMANDA_MUDOU); um envio novo para a comanda
    // que fechou é 409 e não reabre o número.
    const k = uuid();
    const env = await request(app).post(`${baseA}/comandas/30/items`).set('Idempotency-Key', k).send({ items: [COPAO], comanda_id: id30 });
    expect(env.status).toBe(201);
    expect((await request(app).post(`${baseA}/comandas/30/cancel`).send({ reason: 'Teste' })).status).toBe(200);
    const rep = await request(app).post(`${baseA}/comandas/30/items`).set('Idempotency-Key', k).send({ items: [COPAO], comanda_id: id30 });
    expect(rep.status).toBe(200);
    expect(rep.body.repeated).toBe(true);
    const fechou = await request(app).post(`${baseA}/comandas/30/items`).send({ items: [AGUA], comanda_id: id30 });
    expect(fechou.status).toBe(409);
    expect(fechou.body.code).toBe('COMANDA_MUDOU');
    expect(await comandaNoBanco(lojaA, 30)).toBeUndefined();

    // abrir: true num número livre abre normalmente.
    const nova = await request(app).post(`${baseA}/comandas/31/items`).send({ items: [AGUA], abrir: true });
    expect(nova.status).toBe(201);
    expect(nova.body.opened).toBe(true);
    await request(app).post(`${baseA}/comandas/31/cancel`);
  });

  test('3. rodada: cada envio é uma rodada; a repetição pela chave não cria rodada', async () => {
    const k = uuid();
    const a = await request(app).post(`${baseA}/comandas/10/items`).set('Idempotency-Key', k).send({ items: [COPAO, AGUA] });
    expect(a.status).toBe(201);
    const novos = a.body.comanda.items.filter((i) => i.rodada === 4);
    expect(novos).toHaveLength(2);

    const rep = await request(app).post(`${baseA}/comandas/10/items`).set('Idempotency-Key', k).send({ items: [COPAO, AGUA] });
    expect(rep.status).toBe(200);
    expect(rep.body.repeated).toBe(true);
    const { rows } = await client.query(
      `SELECT MAX(rodada)::int AS max, COUNT(*)::int AS n FROM pdv_comanda_items i
         JOIN pdv_comandas c ON c.id = i.comanda_id
        WHERE c.company_id = $1 AND c.number = 10 AND c.status = 'open'`,
      [lojaA]
    );
    expect(rows[0]).toEqual({ max: 4, n: 5 });

    const prox = await request(app).post(`${baseA}/comandas/10/items`).send({ items: [AGUA] });
    expect(prox.body.comanda.items.at(-1)).toMatchObject({ name: 'Água', rodada: 5 });

    // GET: cada item com rodada e created_at, em ordem de rodada.
    const g = await request(app).get(`${baseA}/comandas/10`);
    expect(g.body.comanda.items.map((i) => i.rodada)).toEqual([1, 2, 3, 4, 4, 5]);
    for (const it of g.body.comanda.items) expect(it.created_at).toBeTruthy();
    // A lista também traz mesa, pessoas e couvert.
    const l = await request(app).get(`${baseA}/comandas`);
    expect(l.body.comandas.find((c) => c.number === 10)).toMatchObject({
      mesa: { id: mesas.m1, numero: 1 }, pessoas: 4, couvert: null,
    });
  });

  test('4. transferir (PATCH): outra mesa, balcão, pessoas e nome', async () => {
    const t = await request(app).patch(`${baseA}/comandas/10`).send({ mesa_id: mesas.m2 });
    expect(t.status).toBe(200);
    expect(t.body.comanda).toMatchObject({ mesa: { id: mesas.m2, numero: 2 }, pessoas: 4 });

    const b = await request(app).patch(`${baseA}/comandas/10`).send({ mesa_id: null, pessoas: 3, name: ' João ' });
    expect(b.status).toBe(200);
    expect(b.body.comanda).toMatchObject({ mesa: null, pessoas: 3, name: 'João' });

    // Mesa de outra loja: 404; comanda que não existe: 404.
    expect((await request(app).patch(`${baseA}/comandas/10`).send({ mesa_id: mesas.b1 })).body.code).toBe('MESA_NOT_FOUND');
    expect((await request(app).patch(`${baseA}/comandas/77`).send({ pessoas: 2 })).body.code).toBe('COMANDA_NOT_FOUND');
    expect((await request(app).patch(`${baseA}/comandas/10`).send({ pessoas: 100 })).body.code).toBe('PESSOAS_INVALIDAS');

    // Volta para a mesa 1 (usada adiante).
    await request(app).patch(`${baseA}/comandas/10`).send({ mesa_id: mesas.m1 });

    // Mesa com comanda aberta não sai.
    const del = await request(app).delete(`${baseA}/mesas/${mesas.m1}`);
    expect(del.status).toBe(409);
    expect(del.body.code).toBe('MESA_COM_COMANDA');
  });
});

describe('couvert', () => {
  test('6. primeiro sem motivo; mudar sem motivo = 400; com motivo grava o autor; tirar', async () => {
    const p = await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 15, pessoas: 3 });
    expect(p.status).toBe(200);
    expect(p.body.comanda.couvert).toEqual({ unit: 15, pessoas: 3, total: 45, motivo: null, pago: false });
    expect((await comandaNoBanco(lojaA, 10)).couvert_por).toBe(donoId);

    // O mesmo couvert de novo não é mudança.
    expect((await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 15, pessoas: 3 })).status).toBe(200);

    const sem = await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 15, pessoas: 2 });
    expect(sem.status).toBe(400);
    expect(sem.body.code).toBe('COUVERT_SEM_MOTIVO');

    quem = garcomId;
    const com = await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 15, pessoas: 2, motivo: 'Uma pessoa chegou depois do show' });
    expect(com.status).toBe(200);
    expect(com.body.comanda.couvert).toEqual({ unit: 15, pessoas: 2, total: 30, motivo: 'Uma pessoa chegou depois do show', pago: false });
    const c = await comandaNoBanco(lojaA, 10);
    expect(c.couvert_por).toBe(garcomId);
    expect(c.couvert_motivo).toBe('Uma pessoa chegou depois do show');

    // Tirar também pede motivo.
    expect((await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 0 })).body.code).toBe('COUVERT_SEM_MOTIVO');
    const tira = await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: null, motivo: 'Cortesia da casa' });
    expect(tira.status).toBe(200);
    expect(tira.body.comanda.couvert).toBeNull();
    quem = donoId;

    // Sem pessoas no corpo: vale as pessoas da comanda (3).
    const pc = await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 15 });
    expect(pc.body.comanda.couvert).toMatchObject({ unit: 15, pessoas: 3, total: 45 });
    expect((await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: -1 })).body.code).toBe('COUVERT_INVALIDO');
  });
});

describe('juntar', () => {
  test('5. pendentes com rodada nova, pessoas somam, origem cancelada com merged_into', async () => {
    // Comanda 11 na mesma mesa, 2 pessoas, couvert de 15 para 2.
    await request(app).post(`${baseA}/comandas/11/items`).send({ items: [DOSE, AGUA], mesa_id: mesas.m1, pessoas: 2 });
    const o = await request(app).post(`${baseA}/comandas/11/items`).send({ items: [COPAO] });
    const aguaCancelada = o.body.comanda.items.find((i) => i.name === 'Água');
    await request(app).post(`${baseA}/comandas/11/items/${aguaCancelada.id}/cancel`).send({ reason: 'Errado' });
    await request(app).put(`${baseA}/comandas/11/couvert`).send({ unit: 15, pessoas: 2 });

    const destinoAntes = (await request(app).get(`${baseA}/comandas/10`)).body.comanda;

    // Mesma comanda: 400.
    expect((await request(app).post(`${baseA}/comandas/10/juntar`).send({ destino: 10 })).status).toBe(400);
    // Destino que não existe: 404.
    expect((await request(app).post(`${baseA}/comandas/11/juntar`).send({ destino: 99 })).body.code).toBe('COMANDA_NOT_FOUND');

    quem = garcomId;
    const j = await request(app).post(`${baseA}/comandas/11/juntar`).send({ destino: 10 });
    quem = donoId;
    expect(j.status).toBe(200);
    const d = j.body.comanda;
    expect(d.number).toBe(10);
    // 3 + 2 pessoas; couvert de mesmo valor soma as pessoas (3 + 2).
    expect(d.pessoas).toBe(5);
    expect(d.couvert).toMatchObject({ unit: 15, pessoas: 5, total: 75 });
    // Os 2 pendentes da 11 chegam cada um com a rodada da origem renumerada
    // na destino (rodada 1 da 11 → 6, rodada 2 → 7); o cancelado fica.
    expect(d.items_count).toBe(destinoAntes.items_count + 2);
    expect(d.items.filter((i) => i.rodada === 6).map((i) => i.name)).toEqual(['Dose Whisky']);
    expect(d.items.filter((i) => i.rodada === 7).map((i) => i.name)).toEqual(['Copão Gin + Energético']);
    expect(d.subtotal).toBe(Math.round((destinoAntes.subtotal + 18.5 + 50) * 100) / 100);

    const origem = await comandaNoBanco(lojaA, 11, 'cancelled');
    expect(origem).toMatchObject({
      merged_into: d.id, cancel_reason: 'Juntada à comanda 10', cancelled_by: garcomId,
    });
    const { rows: ficou } = await client.query(
      'SELECT name, cancelled_at FROM pdv_comanda_items WHERE comanda_id = $1', [origem.id]
    );
    expect(ficou).toHaveLength(1);
    expect(ficou[0].cancelled_at).not.toBeNull();
    expect((await request(app).get(`${baseA}/comandas/11`)).status).toBe(404);
  });

  test('5b. couvert diferente = 409; só a origem com couvert: a destino passa a ter', async () => {
    await request(app).post(`${baseA}/comandas/12/items`).send({ items: [AGUA], pessoas: 2 });
    await request(app).put(`${baseA}/comandas/12/couvert`).send({ unit: 20, pessoas: 2 });
    const r = await request(app).post(`${baseA}/comandas/12/juntar`).send({ destino: 10 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('COUVERT_DIFERENTE');
    expect(await comandaNoBanco(lojaA, 12)).toBeTruthy();

    await request(app).post(`${baseA}/comandas/13/items`).send({ items: [AGUA] });
    const j = await request(app).post(`${baseA}/comandas/12/juntar`).send({ destino: 13 });
    expect(j.status).toBe(200);
    expect(j.body.comanda).toMatchObject({ pessoas: 2, couvert: { unit: 20, pessoas: 2, total: 40 } });
  });

  test('5c. origem cobrada em parte: 409 COMANDA_PARCIAL', async () => {
    const a = await request(app).post(`${baseA}/comandas/14/items`).send({ items: [COPAO, DOSE] });
    const [copao] = a.body.comanda.items;
    const sale = uuid();
    await client.query(`INSERT INTO sales (id, company_id, total_amount) VALUES ($1, $2, 50)`, [sale, lojaA]);
    await hooks.afterSaleInsert(client, {
      companyId: lojaA, sale: { id: sale }, body: { comanda_id: a.body.comanda.id, comanda_item_ids: [copao.id] },
    });
    const r = await request(app).post(`${baseA}/comandas/14/juntar`).send({ destino: 13 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('COMANDA_PARCIAL');
    expect(await comandaNoBanco(lojaA, 14)).toBeTruthy();
  });
});

describe('GET /mesas', () => {
  test('7. mesas livres e ocupadas, balcão, sem comanda de outra loja', async () => {
    // Loja B: comanda na mesa dela e uma no balcão — não aparecem na A.
    await request(app).post(`${baseB}/comandas/10/items`).send({ items: [COPAO], mesa_id: mesas.b1, pessoas: 6 });
    await request(app).post(`${baseB}/comandas/50/items`).send({ items: [AGUA] });

    const r = await request(app).get(`${baseA}/mesas`);
    expect(r.status).toBe(200);
    expect(r.body.mesas.map((m) => m.numero)).toEqual([1, 2, 3]);
    const m1 = r.body.mesas[0];
    const c10 = (await request(app).get(`${baseA}/comandas/10`)).body.comanda;
    expect(m1.comandas).toHaveLength(1);
    expect(m1.comandas[0]).toEqual({
      id: c10.id, number: 10, name: 'João', pessoas: 5, subtotal: c10.subtotal,
      items_count: c10.items_count, opened_at: c10.opened_at,
      couvert: { ...c10.couvert, total: 75, pago: false }, couvert_total: 75, couvert_pago: false,
    });
    expect(m1).toMatchObject({ id: mesas.m1, nome: 'Varanda', lugares: 4, pessoas: 5, aberta_desde: c10.opened_at });
    expect(m1.total).toBe(Math.round((c10.subtotal + 75) * 100) / 100);
    // Livres.
    expect(r.body.mesas[1]).toMatchObject({ numero: 2, comandas: [], pessoas: 0, total: 0, aberta_desde: null });

    // Balcão: 13 e 14 (sem mesa), só da loja A.
    expect(r.body.balcao.map((c) => c.number)).toEqual([13, 14]);
    const b13 = r.body.balcao[0];
    expect(b13).toMatchObject({ pessoas: 2, couvert_total: 40, items_count: 2, subtotal: 10 });
    // A parte já cobrada da 14 não conta.
    expect(r.body.balcao[1]).toMatchObject({ items_count: 1, subtotal: 18.5 });

    const rb = await request(app).get(`${baseB}/mesas`);
    expect(rb.body.mesas).toHaveLength(1);
    expect(rb.body.mesas[0].comandas.map((c) => c.number)).toEqual([10]);
    expect(rb.body.balcao.map((c) => c.number)).toEqual([50]);
    const idsA = new Set([...r.body.mesas.flatMap((m) => m.comandas), ...r.body.balcao].map((c) => c.id));
    for (const c of [...rb.body.mesas.flatMap((m) => m.comandas), ...rb.body.balcao]) expect(idsA.has(c.id)).toBe(false);
  });
});

const LINHA_COUVERT = (txt) => ({ product_name_snapshot: txt, quantity: 1, unit_price: 20 });

async function novaVenda(total = 1) {
  const id = uuid();
  await client.query(`INSERT INTO sales (id, company_id, total_amount) VALUES ($1, $2, $3)`, [id, lojaA, total]);
  return { id };
}

// O gancho dentro de um SAVEPOINT: o que ele recusa volta, como a venda.
async function gancho(body) {
  const venda = await novaVenda();
  await client.query('SAVEPOINT gancho');
  try {
    const r = await hooks.afterSaleInsert(client, { companyId: lojaA, sale: venda, body });
    await client.query('RELEASE SAVEPOINT gancho');
    return { venda, r };
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT gancho');
    return { venda, erro: e };
  }
}

describe('couvert cobrado uma vez só', () => {
  test('1. a venda com a linha do couvert marca pago; de novo = 409; ajustar = 409; cancelar a venda libera', async () => {
    const a = await request(app).post(`${baseA}/comandas/40/items`)
      .send({ items: [COPAO, DOSE], mesa_id: mesas.m2, pessoas: 2, abrir: true });
    const comanda = a.body.comanda;
    await request(app).put(`${baseA}/comandas/40/couvert`).send({ unit: 10, pessoas: 2 });

    // Cobra o copão + o couvert (a comanda segue aberta com a dose).
    const v1 = await gancho({
      comanda_id: comanda.id, comanda_item_ids: [comanda.items[0].id],
      items: [{ quantity: 2, unit_price: 25 }, LINHA_COUVERT('Couvert artístico (2 × R$ 10,00)')],
    });
    expect(v1.erro).toBeUndefined();
    expect(v1.r.comanda_open).toBe(true);
    expect((await comandaNoBanco(lojaA, 40)).couvert_sale_id).toBe(v1.venda.id);
    const g = await request(app).get(`${baseA}/comandas/40`);
    expect(g.body.comanda.couvert).toMatchObject({ unit: 10, pessoas: 2, total: 20, pago: true });

    // Na grade: a mesa 2 soma só o consumo (o couvert já foi pago).
    const m = (await request(app).get(`${baseA}/mesas`)).body.mesas.find((x) => x.id === mesas.m2);
    expect(m.comandas[0]).toMatchObject({
      number: 40, couvert: { unit: 10, pessoas: 2, total: 20, motivo: null, pago: true }, couvert_total: 20, couvert_pago: true,
    });
    expect(m.total).toBe(18.5);

    // Ajustar o couvert pago: 409.
    const aj = await request(app).put(`${baseA}/comandas/40/couvert`).send({ unit: 10, pessoas: 3, motivo: 'Chegou mais um' });
    expect(aj.status).toBe(409);
    expect(aj.body).toEqual({ error: 'O couvert desta comanda já foi cobrado.', code: 'COUVERT_JA_COBRADO' });

    // Juntar outra comanda com couvert nesta: 409 (somaria pessoas no couvert pago).
    await request(app).post(`${baseA}/comandas/42/items`).send({ items: [AGUA] });
    await request(app).put(`${baseA}/comandas/42/couvert`).send({ unit: 10, pessoas: 1 });
    expect((await request(app).post(`${baseA}/comandas/42/juntar`).send({ destino: 40 })).body.code).toBe('COUVERT_JA_COBRADO');

    // O garçom lança uma rodada; a próxima cobrança traz o couvert de novo: 409, nada muda.
    await request(app).post(`${baseA}/comandas/40/items`).send({ items: [AGUA], comanda_id: comanda.id });
    const v2 = await gancho({ comanda_id: comanda.id, items: [LINHA_COUVERT('couvert artistico (2 x R$ 10,00)')] });
    expect(v2.erro).toMatchObject({ statusCode: 409, code: 'COUVERT_JA_COBRADO', message: 'O couvert desta comanda já foi cobrado.' });
    expect((await comandaNoBanco(lojaA, 40)).couvert_sale_id).toBe(v1.venda.id);

    // Cancelar a primeira venda libera o couvert (e devolve o copão).
    await hooks.afterSaleCancel(client, { companyId: lojaA, saleId: v1.venda.id });
    expect((await comandaNoBanco(lojaA, 40)).couvert_sale_id).toBeNull();
    const g2 = await request(app).get(`${baseA}/comandas/40`);
    expect(g2.body.comanda.couvert.pago).toBe(false);
    expect((await request(app).put(`${baseA}/comandas/40/couvert`).send({ unit: 10, pessoas: 3, motivo: 'Chegou mais um' })).status).toBe(200);
  });

  test('6. fechar a comanda com couvert sem a linha (Caixa antigo): 409; parcial sem a linha passa; com a linha fecha', async () => {
    const c = (await request(app).get(`${baseA}/comandas/40`)).body.comanda;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Cobrar tudo sem a linha: 409 e a comanda fica como estava.
      const tudo = await gancho({ comanda_id: c.id, items: [{ quantity: 1, unit_price: 50 }] });
      expect(tudo.erro).toMatchObject({
        statusCode: 409, code: 'COUVERT_FORA_DA_VENDA',
        message: 'Esta comanda tem um couvert que não está nesta venda. Cancele a cobrança e cobre a comanda de novo. Se repetir, atualize o Caixa.',
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(c.id));
      expect((await comandaNoBanco(lojaA, 40)).status).toBe('open');

      // Os itens todos pelo id, sem a linha: também fecharia: 409.
      const todos = await gancho({ comanda_id: c.id, comanda_item_ids: c.items.map((i) => i.id), items: [] });
      expect(todos.erro).toMatchObject({ code: 'COUVERT_FORA_DA_VENDA' });

      // Parcial sem a linha (sobra item): passa, o couvert segue por cobrar.
      const parte = await gancho({ comanda_id: c.id, comanda_item_ids: [c.items[0].id], items: [] });
      expect(parte.erro).toBeUndefined();
      expect(parte.r.comanda_open).toBe(true);
      expect((await comandaNoBanco(lojaA, 40)).couvert_sale_id).toBeNull();
    } finally {
      warn.mockRestore();
    }

    // Com a linha: fecha e marca o couvert.
    const fim = await gancho({ comanda_id: c.id, items: [LINHA_COUVERT('Couvert artístico (3 × R$ 10,00)')] });
    expect(fim.erro).toBeUndefined();
    const fechada = await comandaNoBanco(lojaA, 40, 'closed');
    expect(fechada).toMatchObject({ couvert_sale_id: fim.venda.id, sale_id: fim.venda.id });
  });
});

describe('gate', () => {
  test('8. Essencial: 403 nas rotas novas; as antigas seguem (mesa e pessoas ignorados)', async () => {
    const rotas = [
      request(app).get(`${baseEss}/mesas`),
      request(app).post(`${baseEss}/mesas`).send({ numero: 1 }),
      request(app).patch(`${baseEss}/mesas/${uuid()}`).send({ lugares: 2 }),
      request(app).delete(`${baseEss}/mesas/${uuid()}`),
      request(app).patch(`${baseEss}/comandas/5`).send({ pessoas: 2 }),
      request(app).post(`${baseEss}/comandas/5/juntar`).send({ destino: 6 }),
      request(app).put(`${baseEss}/comandas/5/couvert`).send({ unit: 10, pessoas: 2 }),
    ];
    for (const r of await Promise.all(rotas)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('PLANO_SEM_SALAO');
    }
    const velho = await request(app).post(`${baseEss}/comandas/5/items`).send({ items: [COPAO], mesa_id: mesas.m1, pessoas: 3 });
    expect(velho.status).toBe(201);
    expect(velho.body.comanda).toMatchObject({ number: 5, items_count: 1, mesa: null, pessoas: null });
    expect((await comandaNoBanco(lojaEss, 5)).mesa_id).toBeNull();
    expect((await request(app).get(`${baseEss}/comandas/5`)).status).toBe(200);
    expect((await request(app).post(`${baseEss}/comandas/5/cancel`)).status).toBe(200);

    // Override do ClientsAdmin libera o módulo para a loja Essencial.
    await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb`);
    await client.query(`UPDATE companies SET module_overrides = '{"salao": true}'::jsonb WHERE id = $1`, [lojaEss]);
    expect((await request(app).get(`${baseEss}/mesas`)).status).toBe(200);
    // E o override "false" esconde da loja Negócio.
    await client.query(`UPDATE companies SET module_overrides = '{"salao": false}'::jsonb WHERE id = $1`, [lojaB]);
    expect((await request(app).get(`${baseB}/mesas`)).body.code).toBe('PLANO_SEM_SALAO');
    await client.query(`UPDATE companies SET module_overrides = '{}'::jsonb WHERE id IN ($1, $2)`, [lojaEss, lojaB]);
  });

  test('8b. comanda desligada: escrita = 403 COMANDA_DISABLED, leitura das mesas segue', async () => {
    await client.query(`UPDATE companies SET pdv_settings = '{"comanda_enabled": false}'::jsonb WHERE id = $1`, [lojaA]);
    expect((await request(app).post(`${baseA}/mesas`).send({ numero: 8 })).body.code).toBe('COMANDA_DISABLED');
    expect((await request(app).put(`${baseA}/comandas/10/couvert`).send({ unit: 0, motivo: 'x' })).body.code).toBe('COMANDA_DISABLED');
    expect((await request(app).get(`${baseA}/mesas`)).status).toBe(200);
    await client.query(`UPDATE companies SET pdv_settings = '{"comanda_enabled": true}'::jsonb WHERE id = $1`, [lojaA]);
  });
});

describe('cobrança em partes', () => {
  test('9. a parte cobrada de uma linha leva a rodada da linha original', async () => {
    const a = await request(app).post(`${baseA}/comandas/15/items`).send({ items: [AGUA] });
    const b = await request(app).post(`${baseA}/comandas/15/items`).send({ items: [{ name: 'Heineken', quantity: 4, unit_price: 12 }] });
    const heineken = b.body.comanda.items.find((i) => i.name === 'Heineken');
    expect(heineken.rodada).toBe(2);
    const sale = uuid();
    await client.query(`INSERT INTO sales (id, company_id, total_amount) VALUES ($1, $2, 24)`, [sale, lojaA]);
    await hooks.afterSaleInsert(client, {
      companyId: lojaA, sale: { id: sale },
      body: { comanda_id: a.body.comanda.id, comanda_item_ids: [heineken.id], comanda_item_qty: { [heineken.id]: 2 } },
    });
    const { rows } = await client.query(
      `SELECT quantity::float AS q, rodada, sale_id FROM pdv_comanda_items WHERE comanda_id = $1 AND name = 'Heineken' ORDER BY seq`,
      [a.body.comanda.id]
    );
    expect(rows).toEqual([
      { q: 2, rodada: 2, sale_id: null },
      { q: 2, rodada: 2, sale_id: sale },
    ]);
  });
});
