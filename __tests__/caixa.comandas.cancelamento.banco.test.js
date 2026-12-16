// ============================================================
// AURA. — Comanda: cancelar com motivo e autor, reenvio sem duplicar
// (migration 511, Adegas e Bares fase 0, 16/12/2026) — Postgres real
//
//   1. cancelar item (app novo, com motivo): a linha fica, com quando, quem
//      e por que; sai de items, items_count e subtotal (no GET e na lista) e
//      aparece em cancelled_items
//   2. app antigo (DELETE, sem motivo): o servidor aceita, grava o autor e
//      motivo nulo; cancelar de novo e 404
//   3. cancelar a comanda grava autor e motivo (e sem motivo tambem passa)
//   4. ganchos da venda: "cobrar tudo" nao liga o cancelado a venda e a
//      comanda fecha; pedir o cancelado pelo id e 409 COMANDA_ITEM_CANCELLED
//   5. so gerente desligado (padrao): qualquer papel cancela
//   6. so gerente ligado: Caixa recebe 403 gentil; dono e Gerente cancelam;
//      no PUT do pdv-settings so dono/gerente muda a chave
//   7. reenvio: a mesma chave duas vezes = um lancamento so; no corpo
//      tambem; outra comanda/outros itens com a mesma chave = 409; sem chave
//      = igual a hoje (duplica)
//   8. a PK e a garantia final: com a primeira leitura da chave "cega"
//      (como duas requisicoes ao mesmo tempo), o conflito responde a
//      repeticao e nada entra em dobro
//
// Mesmo arranjo de caixa.comandas.banco.test.js: tudo numa transacao
// revertida no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT.
// A concorrencia de verdade (duas conexoes) e a venda pelo POST /pdv/sale
// estao em caixa.comandas.cancelamentoVenda.banco.test.js.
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
// Papel na loja de quem chama (o requireCompanyAccess carimba isto).
let papel = 'owner';
let quem = null;
// Interceptador de SQL para o caso 8.
let interceptar = null;

const donoId    = uuid();
const caixaId   = uuid();
const gerenteId = uuid();
const companyId = uuid();
const base = `/companies/${companyId}/comandas`;

async function config(obj) {
  await client.query(`UPDATE companies SET pdv_settings = $2::jsonb WHERE id = $1`, [companyId, JSON.stringify(obj)]);
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  const rodar = (sql, params) => {
    if (interceptar) {
      const r = interceptar(String(sql || ''), params);
      if (r) return r;
    }
    return client.query(sql, params);
  };
  db.query.mockImplementation(rodar);
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN')    { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT')   { return client.query(`RELEASE SAVEPOINT rota_${sp}`); }
      if (s === 'ROLLBACK') { return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`); }
      return rodar(sql, params);
    },
    release: () => {},
  }));

  hooks = require('../src/services/comandaSaleHooks');
  hooks._resetCache();
  require('../src/routes/comandas')._resetCache();

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES
       ($1, $4, 'x', 'Fixture Dono'), ($2, $5, 'x', 'Fixture Caixa'), ($3, $6, 'x', 'Fixture Gerente')`,
    [donoId, caixaId, gerenteId,
      `fixture-${donoId}@example.test`, `fixture-${caixaId}@example.test`, `fixture-${gerenteId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, pdv_settings) VALUES ($1, $2, 'Fixture Adega', '{"comanda_enabled": true}'::jsonb)`,
    [companyId, donoId]
  );
  quem = donoId;

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: quem }; req.companyRole = papel; next(); });
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id', require('../src/routes/pdvSettings'));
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

function como(p, id) { papel = p; quem = id; }

async function linha(itemId) {
  const { rows } = await client.query(
    `SELECT cancelled_at, cancelled_by, cancel_reason, sale_id FROM pdv_comanda_items WHERE id = $1`, [itemId]
  );
  return rows[0];
}

async function venda() {
  const id = uuid();
  await client.query(`INSERT INTO sales (id, company_id, total_amount) VALUES ($1, $2, 1)`, [id, companyId]);
  return { id };
}

describe('comanda — cancelar com motivo e autor (511)', () => {
  test('1. app novo: o item cancelado fica, com quando/quem/motivo, e sai do total', async () => {
    como('owner', donoId);
    const a = await request(app).post(`${base}/21/items`).send({ items: [COPAO, DOSE, AGUA] });
    expect(a.status).toBe(201);
    expect(a.body.comanda).toMatchObject({ items_count: 3, subtotal: 73.5, cancelled_items: [] });
    const dose = a.body.comanda.items.find((i) => i.name === 'Dose Whisky');

    const c = await request(app).post(`${base}/21/items/${dose.id}/cancel`).send({ reason: '  Lançado   na comanda errada ' });
    expect(c.status).toBe(200);
    expect(c.body.comanda).toMatchObject({ items_count: 2, subtotal: 55 });
    expect(c.body.comanda.items.map((i) => i.name)).toEqual(['Copão Gin + Energético', 'Água']);
    expect(c.body.comanda.cancelled_items).toEqual([
      expect.objectContaining({
        id: dose.id, name: 'Dose Whisky', total: 18.5,
        cancel_reason: 'Lançado na comanda errada', cancelled_by_name: 'Fixture Dono',
      }),
    ]);

    // A linha nao sumiu.
    const l = await linha(dose.id);
    expect(l.cancelled_at).not.toBeNull();
    expect(l.cancelled_by).toBe(donoId);
    expect(l.cancel_reason).toBe('Lançado na comanda errada');

    // GET e lista tambem ignoram o cancelado.
    const get = await request(app).get(`${base}/21`);
    expect(get.body.comanda).toMatchObject({ items_count: 2, subtotal: 55 });
    const lista = await request(app).get(base);
    expect(lista.body.comandas.find((x) => x.number === 21)).toMatchObject({ items_count: 2, subtotal: 55 });
  });

  test('2. app antigo (DELETE sem motivo): aceita, grava o autor e motivo nulo; de novo e 404', async () => {
    como('Caixa', caixaId);
    const get = await request(app).get(`${base}/21`);
    const agua = get.body.comanda.items.find((i) => i.name === 'Água');
    const del = await request(app).delete(`${base}/21/items/${agua.id}`);
    expect(del.status).toBe(200);
    expect(del.body.comanda).toMatchObject({ items_count: 1, subtotal: 50 });
    const l = await linha(agua.id);
    expect(l.cancelled_at).not.toBeNull();
    expect(l.cancelled_by).toBe(caixaId);
    expect(l.cancel_reason).toBeNull();
    // Ja cancelado: nao cancela de novo, nem pela rota nova.
    expect((await request(app).delete(`${base}/21/items/${agua.id}`)).status).toBe(404);
    expect((await request(app).post(`${base}/21/items/${agua.id}/cancel`).send({ reason: 'x' })).status).toBe(404);
  });

  test('3. cancelar a comanda grava autor e motivo; sem motivo tambem passa', async () => {
    como('owner', donoId);
    const r = await request(app).post(`${base}/21/cancel`).send({ reason: 'Cliente desistiu' });
    expect(r.status).toBe(200);
    const { rows } = await client.query(
      `SELECT status, closed_at, cancelled_by, cancel_reason FROM pdv_comandas WHERE company_id = $1 AND number = 21`, [companyId]
    );
    expect(rows[0]).toMatchObject({ status: 'cancelled', cancelled_by: donoId, cancel_reason: 'Cliente desistiu' });
    expect(rows[0].closed_at).not.toBeNull();

    // App antigo: sem corpo.
    como('Caixa', caixaId);
    await request(app).post(`${base}/22/items`).send({ items: [AGUA] });
    const velho = await request(app).post(`${base}/22/cancel`);
    expect(velho.status).toBe(200);
    const { rows: r2 } = await client.query(
      `SELECT status, cancelled_by, cancel_reason FROM pdv_comandas WHERE company_id = $1 AND number = 22`, [companyId]
    );
    expect(r2[0]).toMatchObject({ status: 'cancelled', cancelled_by: caixaId, cancel_reason: null });
  });

  test('4. venda: o cancelado nao entra no "cobrar tudo", nao segura a comanda e pedido pelo id e 409', async () => {
    como('owner', donoId);
    const a = await request(app).post(`${base}/30/items`).send({ items: [COPAO, DOSE, AGUA] });
    const comanda = a.body.comanda;
    const [copao, dose, agua] = comanda.items;
    await request(app).post(`${base}/30/items/${dose.id}/cancel`).send({ reason: 'Erro' });

    // Pedir o cancelado pelo id: a venda inteira volta.
    await client.query('SAVEPOINT v1');
    const v1 = await venda();
    await expect(hooks.afterSaleInsert(client, {
      companyId, sale: v1, body: { comanda_id: comanda.id, comanda_item_ids: [copao.id, dose.id] },
    })).rejects.toMatchObject({ statusCode: 409, code: 'COMANDA_ITEM_CANCELLED' });
    await client.query('ROLLBACK TO SAVEPOINT v1');

    // Cobrar so o copao: a agua continua pendente, a comanda aberta.
    const v2 = await venda();
    const r2 = await hooks.afterSaleInsert(client, {
      companyId, sale: v2, body: { comanda_id: comanda.id, comanda_item_ids: [copao.id] },
    });
    expect(r2.comanda_open).toBe(true);

    // "Cobrar tudo" do app antigo (sem ids): so a agua, nunca o cancelado; e
    // a comanda fecha mesmo com o cancelado ainda na tabela.
    const v3 = await venda();
    const r3 = await hooks.afterSaleInsert(client, { companyId, sale: v3, body: { comanda_id: comanda.id } });
    expect(r3.comanda_open).toBeUndefined();
    expect((await linha(agua.id)).sale_id).toBe(v3.id);
    expect((await linha(dose.id)).sale_id).toBeNull();
    expect((await linha(copao.id)).sale_id).toBe(v2.id);
    const { rows } = await client.query(`SELECT status FROM pdv_comandas WHERE id = $1`, [comanda.id]);
    expect(rows[0].status).toBe('closed');

    // Comanda com tudo pendente cancelado: os ids que sobraram fecham.
    const b = await request(app).post(`${base}/31/items`).send({ items: [COPAO, DOSE] });
    const [c2, d2] = b.body.comanda.items;
    await request(app).post(`${base}/31/items/${d2.id}/cancel`).send({ reason: 'Erro' });
    const v4 = await venda();
    const r4 = await hooks.afterSaleInsert(client, {
      companyId, sale: v4, body: { comanda_id: b.body.comanda.id, comanda_item_ids: [c2.id] },
    });
    expect(r4.comanda_open).toBeUndefined();
  });
});

describe('comanda — so gerente cancela (pdv_settings.comanda_cancel_manager_only)', () => {
  test('5. desligado (padrao): qualquer papel cancela, como hoje', async () => {
    await config({ comanda_enabled: true });
    como('Caixa', caixaId);
    const a = await request(app).post(`${base}/40/items`).send({ items: [COPAO, DOSE] });
    const del = await request(app).post(`${base}/40/items/${a.body.comanda.items[1].id}/cancel`).send({ reason: 'Erro' });
    expect(del.status).toBe(200);
    expect((await request(app).post(`${base}/40/cancel`).send({ reason: 'Erro' })).status).toBe(200);
  });

  test('6. ligado: Caixa recebe 403 gentil; dono e Gerente cancelam; PUT so de dono/gerente', async () => {
    await config({ comanda_enabled: true, comanda_cancel_manager_only: true });
    como('Caixa', caixaId);
    const a = await request(app).post(`${base}/41/items`).send({ items: [COPAO, DOSE, AGUA] });
    expect(a.status).toBe(201); // lancar continua livre
    const [copao, dose] = a.body.comanda.items;

    const negado = await request(app).post(`${base}/41/items/${dose.id}/cancel`).send({ reason: 'Erro' });
    expect(negado.status).toBe(403);
    expect(negado.body.code).toBe('COMANDA_CANCEL_SO_GERENTE');
    expect(negado.body.error).toMatch(/só o dono ou o gerente/i);
    expect((await request(app).delete(`${base}/41/items/${dose.id}`)).status).toBe(403);
    expect((await request(app).post(`${base}/41/cancel`)).status).toBe(403);
    expect((await linha(dose.id)).cancelled_at).toBeNull();

    como('Gerente', gerenteId);
    const g = await request(app).post(`${base}/41/items/${dose.id}/cancel`).send({ reason: 'Pedido em dobro' });
    expect(g.status).toBe(200);
    expect((await linha(dose.id)).cancelled_by).toBe(gerenteId);

    como('owner', donoId);
    expect((await request(app).post(`${base}/41/items/${copao.id}/cancel`).send({ reason: 'Erro' })).status).toBe(200);
    expect((await request(app).post(`${base}/41/cancel`).send({ reason: 'Fechou' })).status).toBe(200);

    // A chave: Caixa nao desliga; mandar o mesmo valor (o app salva o objeto
    // inteiro) passa; dono desliga.
    como('Caixa', caixaId);
    const put1 = await request(app).put(`/companies/${companyId}/pdv-settings`)
      .send({ settings: { comanda_cancel_manager_only: false } });
    expect(put1.status).toBe(403);
    const put2 = await request(app).put(`/companies/${companyId}/pdv-settings`)
      .send({ settings: { comanda_cancel_manager_only: true, frete_enabled: true } });
    expect(put2.status).toBe(200);
    como('owner', donoId);
    const put3 = await request(app).put(`/companies/${companyId}/pdv-settings`)
      .send({ settings: { comanda_cancel_manager_only: false } });
    expect(put3.status).toBe(200);
    expect(put3.body.settings.comanda_cancel_manager_only).toBe(false);
    const get = await request(app).get(`/companies/${companyId}/pdv-settings`);
    expect(get.body.settings.comanda_cancel_manager_only).toBe(false);
    await config({ comanda_enabled: true });
  });
});

describe('comanda — reenvio sem duplicar (Idempotency-Key)', () => {
  async function contar(number) {
    const { rows } = await client.query(
      `SELECT COUNT(*)::int AS n FROM pdv_comanda_items i JOIN pdv_comandas c ON c.id = i.comanda_id
        WHERE c.company_id = $1 AND c.number = $2 AND c.status = 'open'`, [companyId, number]
    );
    return rows[0].n;
  }

  test('7. mesma chave duas vezes = um lancamento; corpo tambem vale; outro conteudo = 409; sem chave = igual a hoje', async () => {
    como('Caixa', caixaId);
    const k = uuid();
    const a = await request(app).post(`${base}/50/items`).set('Idempotency-Key', k).send({ items: [COPAO, DOSE] });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ opened: true, added: 2 });
    const b = await request(app).post(`${base}/50/items`).set('Idempotency-Key', k).send({ items: [COPAO, DOSE] });
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ opened: true, added: 2, repeated: true });
    expect(b.body.comanda).toMatchObject({ id: a.body.comanda.id, items_count: 2, subtotal: 68.5 });
    expect(await contar(50)).toBe(2);

    // Outro envio (chave nova) entra normalmente.
    const k2 = uuid();
    const c = await request(app).post(`${base}/50/items`).send({ items: [AGUA], idempotency_key: k2 });
    expect(c.status).toBe(201);
    expect(c.body.opened).toBe(false);
    const c2 = await request(app).post(`${base}/50/items`).send({ items: [AGUA], idempotency_key: k2 });
    expect(c2.body.repeated).toBe(true);
    expect(c2.body.added).toBe(1);
    expect(await contar(50)).toBe(3);

    // A mesma chave com outros itens, ou para outra comanda: 409.
    const d = await request(app).post(`${base}/50/items`).set('Idempotency-Key', k).send({ items: [AGUA] });
    expect(d.status).toBe(409);
    expect(d.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const e = await request(app).post(`${base}/51/items`).set('Idempotency-Key', k).send({ items: [COPAO, DOSE] });
    expect(e.status).toBe(409);
    expect((await request(app).get(`${base}/51`)).status).toBe(404);
    expect(await contar(50)).toBe(3);

    // Sem chave (app antigo): duas vezes = duas vezes, como hoje.
    await request(app).post(`${base}/50/items`).send({ items: [AGUA] });
    await request(app).post(`${base}/50/items`).send({ items: [AGUA] });
    expect(await contar(50)).toBe(5);
    // Chave fora do formato: segue sem protecao, sem derrubar o lancamento.
    expect((await request(app).post(`${base}/50/items`).set('Idempotency-Key', 'x').send({ items: [AGUA] })).status).toBe(201);
    expect(await contar(50)).toBe(6);

    // A repeticao depois de a comanda ser cobrada devolve a comanda do
    // primeiro envio (fechada), sem lancar de novo nem abrir outra.
    const v = await venda();
    await hooks.afterSaleInsert(client, { companyId, sale: v, body: { comanda_id: a.body.comanda.id } });
    const depois = await request(app).post(`${base}/50/items`).set('Idempotency-Key', k).send({ items: [COPAO, DOSE] });
    expect(depois.status).toBe(200);
    expect(depois.body.comanda).toMatchObject({ id: a.body.comanda.id, status: 'closed' });
    expect((await request(app).get(`${base}/50`)).status).toBe(404);
  });

  test('8. a PK e a garantia final: com a leitura da chave "cega", o conflito responde a repeticao', async () => {
    como('Caixa', caixaId);
    const k = uuid();
    const a = await request(app).post(`${base}/60/items`).set('Idempotency-Key', k).send({ items: [COPAO] });
    expect(a.status).toBe(201);
    // Simula a segunda requisicao que leu antes da primeira gravar: o SELECT
    // da chave nao enxerga nada e ela segue ate o INSERT da chave.
    interceptar = (sql) => (/SELECT 1 FROM pdv_comanda_envios/.test(sql) ? Promise.resolve({ rows: [] }) : null);
    try {
      const b = await request(app).post(`${base}/60/items`).set('Idempotency-Key', k).send({ items: [COPAO] });
      expect(b.status).toBe(200);
      expect(b.body.repeated).toBe(true);
    } finally {
      interceptar = null;
    }
    expect(await contar(60)).toBe(1);
  });
});
