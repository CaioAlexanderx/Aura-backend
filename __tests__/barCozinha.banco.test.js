// ============================================================
// AURA. — Bar e cozinha (migration 513, Adegas e Bares fase 2) — Postgres real
//
//   1. categoria: PATCH preparo_setor (bar/cozinha/direto/herda), valor
//      inválido = 400, lista e árvore devolvem o campo, outra loja = 404
//   2. lançamento: bar e cozinha geram preparo (mesma rodada); direto, sem
//      categoria e item avulso não; categoria sem setor herda da mãe; obs no
//      item (até 80)
//   3. repetição pela Idempotency-Key não duplica o preparo
//   4. GET /preparo por setor, com minutos e atrasado (10 min bar, 20
//      cozinha); pedido de mais de 12 h sai
//   5. pronto / desfazer / entregue idempotentes; entregue some depois de 10 min
//   6. impresso marca uma vez só entre dois pedidos
//   7. item cancelado fica riscado no cartão por 10 min (cancelado: true);
//      cartão só com cancelados vem 'cancelado', fora do Salão (18/12)
//   8. cobrança parcial parte a linha e o preparo fica na original (quantidade
//      do lançamento no cartão, obs copiada na parte cobrada); pedir 4,
//      cobrar 2 e cancelar o resto deixa o cartão com 2
//   9. juntar: cada rodada da origem vira uma rodada na destino, com o
//      preparo e o estado dela (o entregue não volta como novo)
//  10. GET /mesas: pronto_para_levar, atrasado, pedidos_saindo; GET
//      /comandas/:number com obs e preparo
//  11. comanda paga fica até entregar (teto de 12 h desde o pedido);
//      entregue sai depois de 10 min; cancelada sai na hora
//  12. gate (Essencial 403, comanda desligada) e isolamento entre lojas
//
// Mesmo arranjo de salao.mesas.banco.test.js: tudo numa transação revertida
// no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT. NOW() é a
// hora do início da transação: os testes de tempo mexem em created_at,
// entregue_em e closed_at.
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
const lojaA = uuid();     // Negócio, comanda ligada
const lojaB = uuid();     // Negócio, outra loja do mesmo dono
const lojaEss = uuid();   // Essencial, comanda ligada

const baseA = `/companies/${lojaA}`;
const baseB = `/companies/${lojaB}`;
const baseEss = `/companies/${lojaEss}`;

const P = {
  caipirinha: uuid(), // Bebidas > Drinks (Drinks sem setor: herda bar)
  chope: uuid(),      // Bebidas (bar)
  longneck: uuid(),   // Bebidas > Long neck (direto)
  batata: uuid(),     // Porções (cozinha)
  agua: uuid(),       // sem categoria
  essDrink: uuid(),   // loja Essencial, categoria bar
};
const CAT = {};
const mesas = {};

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
  require('../src/services/barCozinha')._resetCache();

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Dono Bar')`,
    [donoId, `fixture-${donoId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings) VALUES
       ($1, $4, 'Fixture Bar A', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($2, $4, 'Fixture Bar B', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($3, $4, 'Fixture Adega Essencial', 'essencial', '{"comanda_enabled": true}'::jsonb)`,
    [lojaA, lojaB, lojaEss, donoId]
  );
  quem = donoId;

  const cat = async (company, name, parent) => {
    const { rows } = await client.query(
      `INSERT INTO product_categories (company_id, type, name, parent_id) VALUES ($1, 'product', $2, $3) RETURNING id`,
      [company, name, parent || null]
    );
    return rows[0].id;
  };
  CAT.bebidas = await cat(lojaA, 'Bebidas');
  CAT.drinks = await cat(lojaA, 'Drinks', CAT.bebidas);
  CAT.longneck = await cat(lojaA, 'Long neck', CAT.bebidas);
  CAT.porcoes = await cat(lojaA, 'Porções');
  CAT.ess = await cat(lojaEss, 'Drinks da adega');

  const prod = (id, company, name, price) => client.query(
    `INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1, $2, $3, $4, 1, 100)`,
    [id, company, name, price]
  );
  await prod(P.caipirinha, lojaA, 'Caipirinha', 22);
  await prod(P.chope, lojaA, 'Chope', 12);
  await prod(P.longneck, lojaA, 'Heineken long neck', 14);
  await prod(P.batata, lojaA, 'Batata frita', 35);
  await prod(P.agua, lojaA, 'Água', 5);
  await prod(P.essDrink, lojaEss, 'Gin tônica', 30);
  const link = (pid, cid) => client.query(
    `INSERT INTO product_category_links (product_id, category_id, is_primary) VALUES ($1, $2, true)`, [pid, cid]
  );
  await link(P.caipirinha, CAT.drinks);
  await link(P.chope, CAT.bebidas);
  await link(P.longneck, CAT.longneck);
  await link(P.batata, CAT.porcoes);
  await link(P.essDrink, CAT.ess);

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: quem }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id/mesas', require('../src/routes/mesas'));
  app.use('/companies/:id/preparo', require('../src/routes/preparo'));
  app.use('/companies/:id/product-categories', require('../src/routes/productCategories').categoriesRouter);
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

const item = (pid, name, quantity, unit_price, extra = {}) => ({ product_id: pid, name, quantity, unit_price, ...extra });
const CAIPI = (q = 2, extra) => item(P.caipirinha, 'Caipirinha', q, 22, extra);
const BATATA = (q = 1, extra) => item(P.batata, 'Batata frita', q, 35, extra);
const LONGNECK = (q = 3) => item(P.longneck, 'Heineken long neck', q, 14);
const AGUA = () => item(P.agua, 'Água', 1, 5);
const AVULSO = () => ({ name: 'Gelo extra', quantity: 1, unit_price: 2 });

async function preparoDaComanda(comandaId) {
  const { rows } = await client.query(
    `SELECT p.*, i.name FROM pdv_comanda_preparo p JOIN pdv_comanda_items i ON i.id = p.item_id
      WHERE p.comanda_id = $1 ORDER BY i.seq`,
    [comandaId]
  );
  return rows;
}

async function cartoes(base, setor) {
  const r = await request(app).get(`${base}/preparo${setor ? `?setor=${setor}` : ''}`);
  expect(r.status).toBe(200);
  return r.body.cartoes;
}

async function comandaStatus(id) {
  const { rows } = await client.query('SELECT status FROM pdv_comandas WHERE id = $1', [id]);
  return rows[0] && rows[0].status;
}

const doCartao = (c) => ({ comanda_id: c.comanda_id, rodada: c.rodada, setor: c.setor });
const ids = {};

describe('categoria', () => {
  test('1. PATCH preparo_setor, inválido = 400, lista e árvore devolvem, outra loja = 404', async () => {
    const a = await request(app).patch(`${baseA}/product-categories/${CAT.bebidas}`).send({ preparo_setor: 'bar' });
    expect(a.status).toBe(200);
    expect(a.body.preparo_setor).toBe('bar');
    expect((await request(app).patch(`${baseA}/product-categories/${CAT.longneck}`).send({ preparo_setor: 'Direto' })).body.preparo_setor).toBe('direto');
    expect((await request(app).patch(`${baseA}/product-categories/${CAT.porcoes}`).send({ preparo_setor: 'cozinha' })).body.preparo_setor).toBe('cozinha');
    await request(app).patch(`${baseEss}/product-categories/${CAT.ess}`).send({ preparo_setor: 'bar' });

    const ruim = await request(app).patch(`${baseA}/product-categories/${CAT.drinks}`).send({ preparo_setor: 'copa' });
    expect(ruim.status).toBe(400);
    expect(ruim.body.code).toBe('PREPARO_SETOR_INVALIDO');
    // null volta a herdar.
    const nulo = await request(app).patch(`${baseA}/product-categories/${CAT.drinks}`).send({ preparo_setor: null });
    expect(nulo.status).toBe(200);
    expect(nulo.body.preparo_setor).toBeNull();
    // Outra loja não mexe na categoria desta.
    expect((await request(app).patch(`${baseB}/product-categories/${CAT.drinks}`).send({ preparo_setor: 'bar' })).status).toBe(404);

    // PUT /:catId/preparo-setor (o caminho de reserva do app): mesmo efeito.
    const put = await request(app).put(`${baseA}/product-categories/${CAT.drinks}/preparo-setor`).send({ preparo_setor: 'cozinha' });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ id: CAT.drinks, preparo_setor: 'cozinha' });
    expect((await request(app).put(`${baseA}/product-categories/${CAT.drinks}/preparo-setor`).send({ preparo_setor: 'copa' })).body.code).toBe('PREPARO_SETOR_INVALIDO');
    expect((await request(app).put(`${baseB}/product-categories/${CAT.drinks}/preparo-setor`).send({ preparo_setor: 'bar' })).status).toBe(404);
    expect((await request(app).put(`${baseA}/product-categories/nao-e-uuid/preparo-setor`).send({ preparo_setor: 'bar' })).status).toBe(404);
    expect((await request(app).put(`${baseA}/product-categories/${CAT.drinks}/preparo-setor`).send({ preparo_setor: '' })).body.preparo_setor).toBeNull();

    const lista = await request(app).get(`${baseA}/product-categories`);
    const porNome = Object.fromEntries(lista.body.categories.map((c) => [c.name, c.preparo_setor]));
    expect(porNome).toMatchObject({ Bebidas: 'bar', Drinks: null, 'Long neck': 'direto', 'Porções': 'cozinha' });
    const arvore = await request(app).get(`${baseA}/product-categories/tree`);
    const beb = arvore.body.categories.find((c) => c.name === 'Bebidas');
    expect(beb.preparo_setor).toBe('bar');
    expect(beb.children.find((c) => c.name === 'Drinks').preparo_setor).toBeNull();
  });
});

describe('lançamento', () => {
  test('2. bar e cozinha geram preparo na rodada; direto, sem categoria e avulso não; obs no item', async () => {
    mesas.m1 = (await request(app).post(`${baseA}/mesas`).send({ numero: 1 })).body.mesa.id;
    mesas.m2 = (await request(app).post(`${baseA}/mesas`).send({ numero: 2, nome: 'Varanda' })).body.mesa.id;
    const longa = 'x'.repeat(100);
    const r = await request(app).post(`${baseA}/comandas/20/items`).send({
      mesa_id: mesas.m1, pessoas: 3,
      items: [CAIPI(2, { obs: '  1 sem   açúcar ' }), BATATA(1, { obs: longa }), LONGNECK(), AGUA(), AVULSO(),
        item(P.chope, 'Chope', 1, 12)],
    });
    expect(r.status).toBe(201);
    const c = r.body.comanda;
    ids.c20 = c.id;
    const porNome = Object.fromEntries(c.items.map((i) => [i.name, i]));
    expect(porNome.Caipirinha).toMatchObject({ obs: '1 sem açúcar', rodada: 1, preparo: { setor: 'bar', status: 'novo' } });
    expect(porNome['Batata frita'].obs).toBe('x'.repeat(80));
    expect(porNome['Batata frita'].preparo).toEqual({ setor: 'cozinha', status: 'novo' });
    expect(porNome.Chope.preparo).toEqual({ setor: 'bar', status: 'novo' });
    expect(porNome['Heineken long neck']).toMatchObject({ obs: null, preparo: null });
    expect(porNome['Água'].preparo).toBeNull();
    expect(porNome['Gelo extra'].preparo).toBeNull();

    const prep = await preparoDaComanda(ids.c20);
    expect(prep.map((p) => [p.name, p.setor, p.rodada, Number(p.quantidade)])).toEqual([
      ['Caipirinha', 'bar', 1, 2],
      ['Batata frita', 'cozinha', 1, 1],
      ['Chope', 'bar', 1, 1],
    ]);
    expect(prep.every((p) => p.company_id === lojaA)).toBe(true);
  });

  test('3. a repetição pela Idempotency-Key não duplica o preparo', async () => {
    const k = uuid();
    const a = await request(app).post(`${baseA}/comandas/20/items`).set('Idempotency-Key', k).send({ items: [CAIPI(1, { obs: 'com gelo' })] });
    expect(a.status).toBe(201);
    const b = await request(app).post(`${baseA}/comandas/20/items`).set('Idempotency-Key', k).send({ items: [CAIPI(1, { obs: 'com gelo' })] });
    expect(b.status).toBe(200);
    expect(b.body.repeated).toBe(true);
    const prep = await preparoDaComanda(ids.c20);
    expect(prep).toHaveLength(4);
    expect(prep.filter((p) => p.rodada === 2)).toHaveLength(1);
    // Mesma chave com outra observação = outro envio: 409, nada novo.
    const c = await request(app).post(`${baseA}/comandas/20/items`).set('Idempotency-Key', k).send({ items: [CAIPI(1, { obs: 'sem gelo' })] });
    expect(c.status).toBe(409);
    expect(await preparoDaComanda(ids.c20)).toHaveLength(4);
  });
});

describe('tela Bar e cozinha', () => {
  test('4. GET por setor, com minutos e atrasado', async () => {
    const bar = await cartoes(baseA, 'bar');
    expect(bar.map((c) => [c.comanda_number, c.rodada, c.setor])).toEqual([[20, 1, 'bar'], [20, 2, 'bar']]);
    const r1 = bar[0];
    expect(r1).toMatchObject({
      chave: `${ids.c20}:1:bar`, comanda_id: ids.c20, comanda_number: 20, comanda_name: null,
      mesa: { numero: 1, nome: null }, status: 'novo', minutos: 0, atrasado: false, impresso: false,
    });
    expect(r1.itens.map((i) => [i.nome, i.quantidade, i.obs, i.pronto])).toEqual([
      ['Caipirinha', 2, '1 sem açúcar', false],
      ['Chope', 1, null, false],
    ]);
    const coz = await cartoes(baseA, 'cozinha');
    expect(coz).toHaveLength(1);
    expect(coz[0].itens[0]).toMatchObject({ nome: 'Batata frita', quantidade: 1 });
    expect(await cartoes(baseA, 'todos')).toHaveLength(3);
    const tudo = await request(app).get(`${baseA}/preparo`);
    expect(tudo.body.atraso_min).toEqual({ bar: 10, cozinha: 20 });
    expect(tudo.body.agora).toBeTruthy();
    expect(tudo.body.cartoes).toHaveLength(3);
    expect((await request(app).get(`${baseA}/preparo?setor=copa`)).body.code).toBe('SETOR_INVALIDO');

    // 12 min: o bar atrasa (limite 10), a cozinha não (limite 20).
    await client.query(
      `UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '12 minutes' WHERE comanda_id = $1 AND rodada = 1`,
      [ids.c20]
    );
    const t12 = await request(app).get(`${baseA}/preparo`);
    const b12 = t12.body.cartoes.find((c) => c.chave === `${ids.c20}:1:bar`);
    const c12 = t12.body.cartoes.find((c) => c.setor === 'cozinha');
    expect(b12).toMatchObject({ minutos: 12, atrasado: true });
    expect(c12).toMatchObject({ minutos: 12, atrasado: false });
    // O mais antigo vem primeiro.
    expect(t12.body.cartoes[t12.body.cartoes.length - 1].rodada).toBe(2);
    await client.query(
      `UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '21 minutes' WHERE comanda_id = $1 AND setor = 'cozinha'`,
      [ids.c20]
    );
    expect((await cartoes(baseA, 'cozinha'))[0]).toMatchObject({ minutos: 21, atrasado: true });

    // Pedido de mais de 12 h sai da tela mesmo com a comanda aberta (teto).
    await client.query(`UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '13 hours' WHERE comanda_id = $1 AND setor = 'cozinha'`, [ids.c20]);
    expect(await cartoes(baseA, 'cozinha')).toEqual([]);
    await client.query(`UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '21 minutes' WHERE comanda_id = $1 AND setor = 'cozinha'`, [ids.c20]);
  });

  test('5. pronto / desfazer / entregue idempotentes; entregue some depois de 10 min', async () => {
    const card = { comanda_id: ids.c20, rodada: 1, setor: 'bar' };
    const p1 = await request(app).post(`${baseA}/preparo/pronto`).send(card);
    expect(p1.status).toBe(200);
    expect(p1.body.cartao).toMatchObject({ status: 'pronto', atrasado: false });
    expect(p1.body.cartao.itens.every((i) => i.pronto)).toBe(true);
    const { rows: [antes] } = await client.query(
      `SELECT pronto_em, pronto_por FROM pdv_comanda_preparo WHERE comanda_id = $1 AND rodada = 1 AND setor = 'bar' LIMIT 1`, [ids.c20]
    );
    expect(antes.pronto_por).toBe(donoId);
    // De novo: nada muda (idempotente).
    await client.query(`UPDATE pdv_comanda_preparo SET pronto_em = pronto_em - INTERVAL '1 minute' WHERE comanda_id = $1 AND rodada = 1 AND setor = 'bar'`, [ids.c20]);
    const p2 = await request(app).post(`${baseA}/preparo/pronto`).send(card);
    expect(p2.body.cartao.status).toBe('pronto');
    const { rows: [depois] } = await client.query(
      `SELECT pronto_em FROM pdv_comanda_preparo WHERE comanda_id = $1 AND rodada = 1 AND setor = 'bar' LIMIT 1`, [ids.c20]
    );
    expect(depois.pronto_em.getTime()).toBe(antes.pronto_em.getTime() - 60000);

    // Desfazer: volta para novo (e atrasado de novo: 12 min no bar).
    const d1 = await request(app).post(`${baseA}/preparo/desfazer`).send(card);
    expect(d1.body.cartao).toMatchObject({ status: 'novo', atrasado: true });
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send(card)).body.cartao.status).toBe('novo');

    // Entregue sem passar por pronto: fica pronto e entregue.
    const e1 = await request(app).post(`${baseA}/preparo/entregue`).send(card);
    expect(e1.body.cartao).toMatchObject({ status: 'entregue', atrasado: false });
    const e2 = await request(app).post(`${baseA}/preparo/entregue`).send(card);
    expect(e2.body.cartao.status).toBe('entregue');
    // Desfazer depois de entregue: volta UM passo (para o garçom levar), e
    // só o entregue é zerado.
    const d2 = await request(app).post(`${baseA}/preparo/desfazer`).send(card);
    expect(d2.body.cartao.status).toBe('pronto');
    const { rows: [pos] } = await client.query(
      `SELECT bool_and(pronto_em IS NOT NULL) AS pronto, bool_and(entregue_em IS NULL AND entregue_por IS NULL) AS limpo
         FROM pdv_comanda_preparo WHERE comanda_id = $1 AND rodada = 1 AND setor = 'bar'`, [ids.c20]
    );
    expect(pos).toEqual({ pronto: true, limpo: true });
    // Sequência do app no "Desfazer" da coluna do garçom: entregue →
    // desfazer → pronto = pronto (e o pronto de novo não muda nada).
    await request(app).post(`${baseA}/preparo/entregue`).send(card);
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send(card)).body.cartao.status).toBe('pronto');
    expect((await request(app).post(`${baseA}/preparo/pronto`).send(card)).body.cartao.status).toBe('pronto');
    // Pronto → desfazer = novo; novo → desfazer não faz nada.
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send(card)).body.cartao.status).toBe('novo');
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send(card)).body.cartao.status).toBe('novo');
    await request(app).post(`${baseA}/preparo/entregue`).send(card);
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send(card)).body.cartao.status).toBe('pronto');
    // Com `para`, a nova tentativa não volta outro passo.
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send({ ...card, para: 'pronto' })).body.cartao.status).toBe('pronto');
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send({ ...card, para: 'x' })).body.code).toBe('DESFAZER_INVALIDO');

    await request(app).post(`${baseA}/preparo/entregue`).send(card);
    // Entregue há pouco: continua na tela (para desfazer engano).
    expect((await cartoes(baseA)).find((c) => c.chave === `${ids.c20}:1:bar`).status).toBe('entregue');
    // Há mais de 10 min: sai.
    await client.query(`UPDATE pdv_comanda_preparo SET entregue_em = NOW() - INTERVAL '11 minutes' WHERE comanda_id = $1 AND rodada = 1 AND setor = 'bar'`, [ids.c20]);
    expect((await cartoes(baseA)).find((c) => c.chave === `${ids.c20}:1:bar`)).toBeUndefined();
    // Mas o desfazer ainda acha o cartão (e ele volta).
    expect((await request(app).post(`${baseA}/preparo/desfazer`).send(card)).body.cartao.status).toBe('pronto');
    expect((await cartoes(baseA)).find((c) => c.chave === `${ids.c20}:1:bar`).status).toBe('pronto');

    // Recusas.
    expect((await request(app).post(`${baseA}/preparo/pronto`).send({ ...card, setor: 'copa' })).body.code).toBe('CARTAO_INVALIDO');
    expect((await request(app).post(`${baseA}/preparo/pronto`).send({ ...card, rodada: 0 })).status).toBe(400);
    const nada = await request(app).post(`${baseA}/preparo/pronto`).send({ ...card, rodada: 99 });
    expect(nada.status).toBe(404);
    expect(nada.body.code).toBe('CARTAO_NOT_FOUND');
  });

  test('6. impresso: marca uma vez só entre dois pedidos', async () => {
    const todos = await cartoes(baseA);
    const chaves = todos.map((c) => c.chave);
    // Um aparelho marca a primeira; o outro (ou a tela recarregada) manda
    // todas: só as que faltavam voltam. Chave fora do formato ou que não
    // existe fica de fora. (A trava entre pedidos SIMULTÂNEOS é o advisory
    // lock por cartão: aqui tudo roda numa conexão só, então é em sequência.)
    const a = await request(app).post(`${baseA}/preparo/impresso`).send({ chaves: [chaves[0]] });
    expect(a.status).toBe(200);
    expect(a.body.chaves).toEqual([chaves[0]]);
    const b = await request(app).post(`${baseA}/preparo/impresso`).send({ chaves: [...chaves, 'lixo', `${uuid()}:1:bar`] });
    expect(b.status).toBe(200);
    expect(b.body.chaves.sort()).toEqual(chaves.slice(1).sort());
    const c = await request(app).post(`${baseA}/preparo/impresso`).send({ chaves });
    expect(c.body.chaves).toEqual([]);
    expect((await cartoes(baseA)).every((x) => x.impresso)).toBe(true);
    expect((await request(app).post(`${baseA}/preparo/impresso`).send({ chaves: 'x' })).body.code).toBe('CHAVES_INVALIDAS');

    // Rodada nova: o cartão novo sai uma vez.
    const n = await request(app).post(`${baseA}/comandas/20/items`).send({ items: [BATATA(2)] });
    const k = `${ids.c20}:${n.body.comanda.items.find((i) => i.rodada === 3).rodada}:cozinha`;
    expect((await request(app).post(`${baseA}/preparo/impresso`).send({ chaves: [k] })).body.chaves).toEqual([k]);
    expect((await request(app).post(`${baseA}/preparo/impresso`).send({ chaves: [k] })).body.chaves).toEqual([]);
  });

  test('7. item cancelado fica riscado no cartão; cartão só com cancelados vem cancelado', async () => {
    const c = (await request(app).get(`${baseA}/comandas/20`)).body.comanda;
    const batata3 = c.items.find((i) => i.rodada === 3);
    const r = await request(app).post(`${baseA}/comandas/20/items/${batata3.id}/cancel`).send({ reason: 'Desistiu' });
    expect(r.status).toBe(200);
    expect(r.body.comanda.cancelled_items.find((i) => i.id === batata3.id).preparo).toBeNull();
    // O cartão fica, com o item riscado, e status 'cancelado' (sem atraso,
    // já impresso: o aparelho não imprime de novo).
    const so = (await cartoes(baseA)).find((x) => x.comanda_id === ids.c20 && x.rodada === 3);
    expect(so).toMatchObject({ setor: 'cozinha', status: 'cancelado', atrasado: false, impresso: true });
    expect(so.itens).toEqual([{ item_id: batata3.id, nome: 'Batata frita', quantidade: 2, obs: null, pronto: false, cancelado: true }]);
    expect((await cartoes(baseA, 'bar')).find((x) => x.comanda_id === ids.c20 && x.rodada === 3)).toBeUndefined();
    // E marcar o cartão sem item = 404.
    expect((await request(app).post(`${baseA}/preparo/pronto`).send({ comanda_id: ids.c20, rodada: 3, setor: 'cozinha' })).status).toBe(404);

    // Cancelar um item de um cartão com dois: o outro fica.
    await client.query(`UPDATE pdv_comanda_preparo SET entregue_em = NULL WHERE comanda_id = $1 AND rodada = 1`, [ids.c20]);
    const chope = c.items.find((i) => i.name === 'Chope');
    await request(app).delete(`${baseA}/comandas/20/items/${chope.id}`);
    const bar1 = (await cartoes(baseA)).find((x) => x.chave === `${ids.c20}:1:bar`);
    expect(bar1.itens.map((i) => [i.nome, !!i.cancelado])).toEqual([['Caipirinha', false], ['Chope', true]]);
    // O item cancelado não muda o estado do cartão (o resto já estava pronto).
    expect(bar1.status).toBe('pronto');
  });

  test('8. cobrança parcial: o preparo fica na linha original, com a quantidade do pedido', async () => {
    const a = await request(app).post(`${baseA}/comandas/21/items`).send({ items: [CAIPI(4, { obs: 'bem gelada' })] });
    ids.c21 = a.body.comanda.id;
    const linha = a.body.comanda.items[0];
    const sale = uuid();
    await client.query(`INSERT INTO sales (id, company_id, total_amount) VALUES ($1, $2, 44)`, [sale, lojaA]);
    const out = await hooks.afterSaleInsert(client, {
      companyId: lojaA, sale: { id: sale },
      body: { comanda_id: ids.c21, comanda_item_ids: [linha.id], comanda_item_qty: { [linha.id]: 2 } },
    });
    expect(out.comanda_open).toBe(true);
    const { rows } = await client.query(
      `SELECT i.id, i.quantity::float AS q, i.obs, i.rodada, i.sale_id IS NOT NULL AS cobrada, p.id AS preparo
         FROM pdv_comanda_items i LEFT JOIN pdv_comanda_preparo p ON p.item_id = i.id
        WHERE i.comanda_id = $1 ORDER BY i.seq`,
      [ids.c21]
    );
    expect(rows.map((r) => [r.q, r.obs, r.rodada, r.cobrada, !!r.preparo])).toEqual([
      [2, 'bem gelada', 1, false, true],
      [2, 'bem gelada', 1, true, false],
    ]);
    expect(rows[0].id).toBe(linha.id);
    const card = (await cartoes(baseA, 'bar')).find((c) => c.comanda_id === ids.c21);
    expect(card.itens).toEqual([{ item_id: linha.id, nome: 'Caipirinha', quantidade: 4, obs: 'bem gelada', pronto: false }]);
    const g = await request(app).get(`${baseA}/comandas/21`);
    expect(g.body.comanda.items).toHaveLength(1);
    expect(g.body.comanda.items[0]).toMatchObject({ quantity: 2, preparo: { setor: 'bar', status: 'novo' } });

    // Pedir 4, cobrar 2, cancelar o resto: o cartão fica com os 2 cobrados.
    const cx = await request(app).post(`${baseA}/comandas/21/items/${linha.id}/cancel`).send({ reason: 'Desistiu de 2' });
    expect(cx.status).toBe(200);
    const { rows: [p] } = await client.query('SELECT quantidade::float AS q FROM pdv_comanda_preparo WHERE item_id = $1', [linha.id]);
    expect(p.q).toBe(2);
    const card2 = (await cartoes(baseA, 'bar')).find((c) => c.comanda_id === ids.c21);
    expect(card2.itens).toEqual([
      { item_id: linha.id, nome: 'Caipirinha', quantidade: 2, obs: 'bem gelada', pronto: false },
      { item_id: linha.id, nome: 'Caipirinha', quantidade: 2, obs: null, pronto: false, cancelado: true },
    ]);
    // E marcar o cartão continua valendo.
    expect((await request(app).post(`${baseA}/preparo/pronto`).send(doCartao(card2))).body.cartao.status).toBe('pronto');
    await request(app).post(`${baseA}/preparo/desfazer`).send(doCartao(card2));
  });

  test('9. juntar: cada rodada da origem vira uma rodada na destino, com o preparo e o estado dela', async () => {
    const d = await request(app).post(`${baseA}/comandas/22/items`).send({ items: [BATATA(1)], mesa_id: mesas.m2 });
    ids.c22 = d.body.comanda.id;
    // Origem 23: rodada 1 (caipirinha) já entregue; rodada 2 (chope) nova.
    const o = await request(app).post(`${baseA}/comandas/23/items`).send({ items: [CAIPI(1), AGUA()] });
    ids.c23 = o.body.comanda.id;
    await request(app).post(`${baseA}/comandas/23/items`).send({ items: [item(P.chope, 'Chope', 2, 12, { obs: 'sem colarinho' })] });
    await request(app).post(`${baseA}/preparo/entregue`).send({ comanda_id: ids.c23, rodada: 1, setor: 'bar' });

    const j = await request(app).post(`${baseA}/comandas/23/juntar`).send({ destino: 22 });
    expect(j.status).toBe(200);
    // Destino tinha a rodada 1: a 1 da origem vira 2, a 2 vira 3.
    const porNome = Object.fromEntries(j.body.comanda.items.map((i) => [i.name, i]));
    expect(porNome.Caipirinha).toMatchObject({ rodada: 2, preparo: { setor: 'bar', status: 'entregue' } });
    expect(porNome['Água']).toMatchObject({ rodada: 2, preparo: null });
    expect(porNome.Chope).toMatchObject({ rodada: 3, obs: 'sem colarinho', preparo: { setor: 'bar', status: 'novo' } });

    // A rodada do preparo bate com a do item, e o estado veio junto.
    const prep = await preparoDaComanda(ids.c22);
    expect(prep.map((p) => [p.name, p.rodada, !!p.pronto_em, !!p.entregue_em])).toEqual([
      ['Batata frita', 1, false, false],
      ['Caipirinha', 2, true, true],
      ['Chope', 3, false, false],
    ]);
    const { rows: desalinhados } = await client.query(
      `SELECT 1 FROM pdv_comanda_preparo p JOIN pdv_comanda_items i ON i.id = p.item_id
        WHERE p.comanda_id = $1 AND (i.comanda_id <> p.comanda_id OR i.rodada <> p.rodada)`,
      [ids.c22]
    );
    expect(desalinhados).toEqual([]);
    expect(await preparoDaComanda(ids.c23)).toHaveLength(0);

    let tela = await cartoes(baseA);
    expect(tela.find((c) => c.comanda_id === ids.c23)).toBeUndefined();
    expect(tela.find((c) => c.chave === `${ids.c22}:2:bar`)).toMatchObject({ status: 'entregue' });
    // A rodada 2 da origem aparece sozinha, nova, com a mesa da destino.
    expect(tela.find((c) => c.chave === `${ids.c22}:3:bar`)).toMatchObject({
      status: 'novo', mesa: { numero: 2, nome: 'Varanda' },
      itens: [expect.objectContaining({ nome: 'Chope', quantidade: 2, obs: 'sem colarinho', pronto: false })],
    });
    // O entregue não volta: depois de 10 min sai da tela.
    await client.query(
      `UPDATE pdv_comanda_preparo SET entregue_em = NOW() - INTERVAL '11 minutes' WHERE comanda_id = $1 AND rodada = 2`, [ids.c22]
    );
    tela = await cartoes(baseA);
    expect(tela.find((c) => c.chave === `${ids.c22}:2:bar`)).toBeUndefined();
    expect(tela.filter((c) => c.comanda_id === ids.c22).map((c) => c.chave).sort())
      .toEqual([`${ids.c22}:1:cozinha`, `${ids.c22}:3:bar`].sort());
    // Fica um cartão pronto na mesa 2 para o teste do Salão.
    await request(app).post(`${baseA}/preparo/pronto`).send({ comanda_id: ids.c22, rodada: 3, setor: 'bar' });
  });
});

describe('Salão', () => {
  test('10. GET /mesas e GET /comandas/:number com os estados do bar e da cozinha', async () => {
    // Balcão: comanda 24 com a cozinha atrasada.
    const b = await request(app).post(`${baseA}/comandas/24/items`).send({ items: [BATATA(1)] });
    ids.c24 = b.body.comanda.id;
    await client.query(`UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '25 minutes' WHERE comanda_id = $1`, [ids.c24]);

    const tela = await cartoes(baseA);
    const r = await request(app).get(`${baseA}/mesas`);
    expect(r.status).toBe(200);
    const saindoDaTela = (l) => l.filter((c) => c.status !== 'entregue' && c.status !== 'cancelado').length;
    expect(tela.some((c) => c.status === 'cancelado')).toBe(true);
    expect(r.body.pedidos_saindo).toBe(saindoDaTela(tela));
    expect(r.body.pedidos_saindo).toBeGreaterThan(0);
    const m1 = r.body.mesas.find((m) => m.numero === 1);
    const m2 = r.body.mesas.find((m) => m.numero === 2);
    // Mesa 1 (comanda 20): bar rodada 1 pronto; cozinha rodada 1 atrasada (21 min).
    expect(m1).toMatchObject({ pronto_para_levar: true, atrasado: 'cozinha' });
    // Mesa 2 (comanda 22): caipirinha da juntada pronta; batata nova, sem atraso.
    expect(m2).toMatchObject({ pronto_para_levar: true, atrasado: null });
    // O ComandaResumo não muda (fase 1); o atraso da 24 (balcão) está na tela do bar.
    const b24 = r.body.balcao.find((c) => c.number === 24);
    expect(b24).not.toHaveProperty('atrasado');
    expect(tela.find((c) => c.comanda_id === ids.c24)).toMatchObject({ setor: 'cozinha', atrasado: true });

    // Entregue tudo da mesa 1: sai de "pronto para levar" e do atraso.
    for (const c of tela.filter((x) => x.comanda_id === ids.c20)) {
      await request(app).post(`${baseA}/preparo/entregue`).send(doCartao(c));
    }
    const r2 = await request(app).get(`${baseA}/mesas`);
    expect(r2.body.mesas.find((m) => m.numero === 1)).toMatchObject({ pronto_para_levar: false, atrasado: null });
    expect(r2.body.pedidos_saindo).toBe(r.body.pedidos_saindo - saindoDaTela(tela.filter((x) => x.comanda_id === ids.c20)));

    // GET /comandas/:number: obs e preparo em cada item.
    const g = await request(app).get(`${baseA}/comandas/20`);
    const itens = g.body.comanda.items;
    expect(itens.find((i) => i.name === 'Caipirinha' && i.rodada === 1)).toMatchObject({ obs: '1 sem açúcar', preparo: { setor: 'bar', status: 'entregue' } });
    expect(itens.find((i) => i.name === 'Heineken long neck')).toMatchObject({ preparo: null });
  });

  test('11. comanda paga fica até entregar (teto de 12 h); entregue sai em 10 min; cancelada sai na hora', async () => {
    const da24 = async () => (await cartoes(baseA)).find((c) => c.comanda_id === ids.c24);
    // Cobrar a 24 inteira (paga no balcão) com a batata ainda na cozinha.
    const sale = uuid();
    await client.query(`INSERT INTO sales (id, company_id, total_amount) VALUES ($1, $2, 35)`, [sale, lojaA]);
    await hooks.afterSaleInsert(client, { companyId: lojaA, sale: { id: sale }, body: { comanda_id: ids.c24 } });
    expect((await comandaStatus(ids.c24))).toBe('closed');
    expect(await da24()).toMatchObject({ status: 'novo', setor: 'cozinha', atrasado: true });
    // Fechada há bem mais de 10 min e ainda não entregue: continua na lista.
    await client.query(`UPDATE pdv_comandas SET closed_at = NOW() - INTERVAL '3 hours' WHERE id = $1`, [ids.c24]);
    await client.query(`UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '3 hours 5 minutes' WHERE comanda_id = $1`, [ids.c24]);
    expect(await da24()).toMatchObject({ status: 'novo', minutos: 185 });
    // Pedido de mais de 12 h numa comanda paga: sai (teto).
    await client.query(`UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '13 hours' WHERE comanda_id = $1`, [ids.c24]);
    expect(await da24()).toBeUndefined();
    await client.query(`UPDATE pdv_comanda_preparo SET created_at = NOW() - INTERVAL '25 minutes' WHERE comanda_id = $1`, [ids.c24]);
    await client.query(`UPDATE pdv_comandas SET closed_at = NOW() - INTERVAL '11 minutes' WHERE id = $1`, [ids.c24]);
    expect(await da24()).toBeTruthy();
    // E no Salão conta como pedido saindo.
    const saindo = (await request(app).get(`${baseA}/mesas`)).body.pedidos_saindo;
    // Entregue: fica 10 min, como qualquer cartão; depois sai.
    const e = await request(app).post(`${baseA}/preparo/entregue`).send({ comanda_id: ids.c24, rodada: 1, setor: 'cozinha' });
    expect(e.body.cartao.status).toBe('entregue');
    expect((await da24()).status).toBe('entregue');
    expect((await request(app).get(`${baseA}/mesas`)).body.pedidos_saindo).toBe(saindo - 1);
    await client.query(`UPDATE pdv_comanda_preparo SET entregue_em = NOW() - INTERVAL '11 minutes' WHERE comanda_id = $1`, [ids.c24]);
    expect(await da24()).toBeUndefined();

    // Cancelar a 21: some na hora.
    expect((await request(app).post(`${baseA}/comandas/21/cancel`).send({ reason: 'Teste' })).status).toBe(200);
    expect((await cartoes(baseA)).find((c) => c.comanda_id === ids.c21)).toBeUndefined();
  });
});

describe('item cancelado na tela (18/12)', () => {
  test('13. some depois de 10 min; cartão entregue não reabre; item à mão fica fora', async () => {
    const a = await request(app).post(`${baseA}/comandas/25/items`).send({ items: [CAIPI(1), AVULSO()] });
    const c25 = a.body.comanda.id;
    const caipi = a.body.comanda.items.find((i) => i.name === 'Caipirinha');
    const avulso = a.body.comanda.items.find((i) => i.name === 'Gelo extra');
    const doBar = async () => (await cartoes(baseA)).find((c) => c.comanda_id === c25 && c.setor === 'bar');
    // Entregue e depois cancelado: o cartão não volta a "novo".
    await request(app).post(`${baseA}/preparo/entregue`).send({ comanda_id: c25, rodada: 1, setor: 'bar' });
    expect((await request(app).post(`${baseA}/comandas/25/items/${caipi.id}/cancel`).send({ reason: 'Errado' })).status).toBe(200);
    expect((await request(app).post(`${baseA}/comandas/25/items/${avulso.id}/cancel`).send({ reason: 'Errado' })).status).toBe(200);
    const c = await doBar();
    expect(c.status).toBe('cancelado');
    expect(c.itens.map((i) => i.nome)).toEqual(['Caipirinha']); // o avulso não tem setor
    expect((await request(app).get(`${baseA}/mesas`)).body.pedidos_saindo)
      .toBe((await cartoes(baseA)).filter((x) => x.status !== 'entregue' && x.status !== 'cancelado').length);
    // Passados 10 min do cancelamento, some.
    await client.query(`UPDATE pdv_comanda_items SET cancelled_at = NOW() - INTERVAL '11 minutes' WHERE id = $1`, [caipi.id]);
    expect(await doBar()).toBeUndefined();
  });

  test('14. a loja B não vê os riscados da loja A', async () => {
    expect((await cartoes(baseB)).some((c) => c.status === 'cancelado')).toBe(false);
  });
});

describe('gate e isolamento', () => {
  test('12. Essencial: 403 nas rotas do preparo e o lançamento não cria preparo (obs fica)', async () => {
    const rotas = [
      request(app).get(`${baseEss}/preparo`),
      request(app).post(`${baseEss}/preparo/pronto`).send({ comanda_id: uuid(), rodada: 1, setor: 'bar' }),
      request(app).post(`${baseEss}/preparo/entregue`).send({ comanda_id: uuid(), rodada: 1, setor: 'bar' }),
      request(app).post(`${baseEss}/preparo/desfazer`).send({ comanda_id: uuid(), rodada: 1, setor: 'bar' }),
      request(app).post(`${baseEss}/preparo/impresso`).send({ chaves: [] }),
    ];
    for (const r of await Promise.all(rotas)) {
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('PLANO_SEM_BAR_COZINHA');
    }
    const l = await request(app).post(`${baseEss}/comandas/5/items`).send({ items: [item(P.essDrink, 'Gin tônica', 1, 30, { obs: 'limão' })] });
    expect(l.status).toBe(201);
    expect(l.body.comanda.items[0]).toMatchObject({ obs: 'limão', preparo: null });
    expect(await preparoDaComanda(l.body.comanda.id)).toHaveLength(0);

    // Override do ClientsAdmin libera o módulo para a loja Essencial.
    await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb`);
    await client.query(`UPDATE companies SET module_overrides = '{"bar_cozinha": true}'::jsonb WHERE id = $1`, [lojaEss]);
    expect((await request(app).get(`${baseEss}/preparo`)).status).toBe(200);
    await client.query(`UPDATE companies SET module_overrides = '{}'::jsonb WHERE id = $1`, [lojaEss]);
  });

  test('13. outra loja não vê nem marca; comanda desligada = 403 na escrita', async () => {
    // A loja B lança um chope (produto da loja A, não compartilhado): direto.
    const lb = await request(app).post(`${baseB}/comandas/20/items`).send({ items: [item(P.chope, 'Chope', 1, 12)] });
    expect(lb.status).toBe(201);
    expect(lb.body.comanda.items[0].preparo).toBeNull();
    expect(await cartoes(baseB)).toEqual([]);

    const daA = (await cartoes(baseA)).find((c) => c.status !== 'entregue' && c.status !== 'cancelado');
    expect(daA).toBeTruthy();
    expect((await request(app).post(`${baseB}/preparo/pronto`).send(doCartao(daA))).status).toBe(404);
    expect((await request(app).post(`${baseB}/preparo/impresso`).send({ chaves: [daA.chave] })).body.chaves).toEqual([]);
    const { rows } = await client.query(
      `SELECT bool_or(pronto_em IS NOT NULL) AS algum FROM pdv_comanda_preparo WHERE comanda_id = $1 AND rodada = $2 AND setor = $3`,
      [daA.comanda_id, daA.rodada, daA.setor]
    );
    expect(rows[0].algum).toBe(daA.status === 'pronto');

    await client.query(`UPDATE companies SET pdv_settings = '{"comanda_enabled": false}'::jsonb WHERE id = $1`, [lojaA]);
    expect((await request(app).post(`${baseA}/preparo/pronto`).send(doCartao(daA))).body.code).toBe('COMANDA_DISABLED');
    expect((await request(app).get(`${baseA}/preparo`)).status).toBe(200);
    await client.query(`UPDATE companies SET pdv_settings = '{"comanda_enabled": true}'::jsonb WHERE id = $1`, [lojaA]);
  });
});
