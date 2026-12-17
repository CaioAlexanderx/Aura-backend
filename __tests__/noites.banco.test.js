// ============================================================
// AURA. — Noites (migration 514, Adegas e Bares fase 3) — Postgres real
//
// O que este arquivo cobre:
//   1. gate: Essencial e 403 NOITES_PLANO; Negocio sem comanda e 403
//      COMANDA_DISABLED (leitura e escrita)
//   2. criar, validar, editar e cancelar a noite; cancelada nao muda
//   3. listagem por periodo, sem as canceladas; padrao de hoje ate +60 dias
//   4. agenda em texto para o WhatsApp
//   5. resultado da noite: couvert cobrado, pessoas, retirado com motivo,
//      cache, saldo, consumo sem 10% e sem couvert, por pessoa, 10% da
//      equipe; cancelada e troca fora; janela 12:00 -> 06:00 em Brasilia;
//      comanda com noite_id conta mesmo fora da janela. Com e sem as colunas
//      da fase 1 (512): elas sao criadas DENTRO da transacao do teste.
//   6. agenda publica da loja on-line: so publicar_na_loja, nunca o cache
//   7. isolamento entre lojas
//
// Mesmo padrao de caixa.comandas.banco.test.js: tudo dentro de UMA transacao
// revertida no afterAll. Requer a 514 aplicada no banco de teste.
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
let servico;
let fase1JaNoBanco = false;
let hoje; // 'YYYY-MM-DD' em Brasilia, pelo NOW() da transacao

const userId    = uuid();
const lojaA     = uuid(); // Negocio, comanda ligada
const lojaB     = uuid(); // Negocio, comanda ligada (isolamento)
const lojaEss   = uuid(); // Essencial, comanda ligada
const lojaSemCo = uuid(); // Negocio, comanda desligada
const slugA     = `fixture-noites-${lojaA.slice(0, 8)}`;
const slugEss   = `fixture-noites-ess-${lojaEss.slice(0, 8)}`;

const base = (cid) => `/companies/${cid}/noites`;

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  // O DELETE abre transacao: BEGIN/COMMIT/ROLLBACK viram SAVEPOINT.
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

  servico = require('../src/services/noites');
  servico._resetCache();

  const { rows: [f] } = await client.query(
    `SELECT COUNT(*)::int AS n FROM pg_attribute
      WHERE attrelid = to_regclass('public.pdv_comandas')
        AND attname IN ('pessoas', 'couvert_unit', 'couvert_pessoas', 'couvert_motivo', 'couvert_sale_id')
        AND NOT attisdropped`
  );
  fase1JaNoBanco = f.n === 5;
  const { rows: [h] } = await client.query(
    `SELECT to_char((NOW() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS d`
  );
  hoje = h.d;

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Noites')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings) VALUES
       ($1, $5, 'Fixture Bar A', 'negocio', '{"comanda_enabled": true}'::jsonb),
       ($2, $5, 'Fixture Bar B', 'expansao', '{"comanda_enabled": true}'::jsonb),
       ($3, $5, 'Fixture Bar Essencial', 'essencial', '{"comanda_enabled": true}'::jsonb),
       ($4, $5, 'Fixture Bar sem comanda', 'negocio', '{"comanda_enabled": false}'::jsonb)`,
    [lojaA, lojaB, lojaEss, lojaSemCo, userId]
  );
  // A coluna slug existe em producao mas nao nas migrations do repositorio
  // (o banco de teste nasce delas): criada aqui, dentro da transacao. So se
  // faltar: ALTER TABLE trava a tabela ate o fim da transacao.
  const { rows: [sl] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_name = 'digital_channel_config' AND column_name = 'slug') AS ok`
  );
  if (!sl.ok) await client.query(`ALTER TABLE digital_channel_config ADD COLUMN slug TEXT`);
  await client.query(
    `INSERT INTO digital_channel_config (company_id, slug, is_published) VALUES ($1, $2, true), ($3, $4, true)`,
    [lojaA, slugA, lojaEss, slugEss]
  );

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: userId }; next(); });
  app.use('/companies/:id/noites', require('../src/routes/noites'));
  app.use('/storefront', require('../src/routes/noitesPublic'));
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

// 'YYYY-MM-DD' + n dias.
function mais(data, n) {
  const [y, m, d] = data.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

async function criar(cid, corpo) {
  const r = await request(app).post(base(cid)).send(corpo);
  expect(r.status).toBe(201);
  return r.body.noite;
}

describe('noites — gate', () => {
  test('Essencial: 403 NOITES_PLANO na leitura e na escrita', async () => {
    const g = await request(app).get(base(lojaEss));
    expect(g.status).toBe(403);
    expect(g.body).toMatchObject({ code: 'NOITES_PLANO', current_plan: 'essencial' });
    const p = await request(app).post(base(lojaEss)).send({ data: '2026-12-18', hora: '21:00', atracao: 'Trio' });
    expect(p.status).toBe(403);
    expect(p.body.code).toBe('NOITES_PLANO');
    expect((await request(app).get(`${base(lojaEss)}/agenda-texto`)).status).toBe(403);
  });

  test('Negocio com a comanda desligada: 403 COMANDA_DISABLED, menos para cancelar a noite', async () => {
    const g = await request(app).get(base(lojaSemCo));
    expect(g.status).toBe(403);
    expect(g.body.code).toBe('COMANDA_DISABLED');
    const p = await request(app).post(base(lojaSemCo)).send({ data: '2026-12-18', hora: '21:00', atracao: 'Trio' });
    expect(p.status).toBe(403);
    // Noite cadastrada quando a comanda estava ligada: a loja ainda consegue tirar da agenda.
    const { rows: [n] } = await client.query(
      `INSERT INTO pdv_noites (company_id, data, hora, atracao, couvert) VALUES ($1, '2026-12-18', '21:00', 'Trio', 15) RETURNING id`,
      [lojaSemCo]
    );
    const d = await request(app).delete(`${base(lojaSemCo)}/${n.id}`);
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ ok: true, comandas_sem_couvert: 0 });
    expect(d.body.noite.cancelada_em).toBeTruthy();
    // O PATCH continua pedindo a comanda ligada.
    expect((await request(app).patch(`${base(lojaSemCo)}/${n.id}`).send({ couvert: 1 })).status).toBe(403);
  });

  test('o plano vem do banco: subir a loja para Negocio libera na hora', async () => {
    await client.query(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [lojaEss]);
    expect((await request(app).get(base(lojaEss))).status).toBe(200);
    await client.query(`UPDATE companies SET plan = 'essencial' WHERE id = $1`, [lojaEss]);
    expect((await request(app).get(base(lojaEss))).status).toBe(403);
  });
});

describe('noites — cadastro', () => {
  test('criar: valida e grava com os padroes', async () => {
    const ruins = [
      {},
      { data: '2026-02-30', hora: '21:00', atracao: 'Trio' },
      { data: '18/12/2026', hora: '21:00', atracao: 'Trio' },
      { data: '2026-12-18', hora: '25:00', atracao: 'Trio' },
      { data: '2026-12-18', hora: '21:00', atracao: '   ' },
      { data: '2026-12-18', hora: '21:00', atracao: 'Trio', couvert: -1 },
      { data: '2026-12-18', hora: '21:00', atracao: 'Trio', cache: 'abc' },
      { data: '2026-12-18', hora: '21:00', atracao: 'Trio', publicar_na_loja: 'talvez' },
    ];
    for (const corpo of ruins) {
      const r = await request(app).post(base(lojaA)).send(corpo);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('NOITE_INVALIDA');
    }

    const n = await criar(lojaA, { data: mais(hoje, 400), hora: '9:30', atracao: '  Dupla   do Cadastro ' });
    expect(n).toMatchObject({
      data: mais(hoje, 400), hora: '09:30', atracao: 'Dupla do Cadastro',
      couvert: 0, cache: 0, observacao: null, publicar_na_loja: true, cancelada_em: null,
    });
    expect(n.id).toMatch(/^[0-9a-f-]{36}$/);
    const { rows } = await client.query('SELECT created_by FROM pdv_noites WHERE id = $1', [n.id]);
    expect(rows[0].created_by).toBe(userId);
  });

  test('editar so o que veio; cancelar; cancelada nao muda', async () => {
    const n = await criar(lojaA, {
      data: mais(hoje, 401), hora: '21:00', atracao: 'Samba da Casa', couvert: '15,50', cache: 300,
      observacao: 'Som do bar', publicar_na_loja: false,
    });
    expect(n).toMatchObject({ couvert: 15.5, cache: 300, observacao: 'Som do bar', publicar_na_loja: false });

    const e = await request(app).patch(`${base(lojaA)}/${n.id}`).send({ couvert: 20, hora: '22:00', observacao: '' });
    expect(e.status).toBe(200);
    expect(e.body.noite).toMatchObject({
      data: mais(hoje, 401), hora: '22:00', atracao: 'Samba da Casa', couvert: 20, cache: 300, observacao: null,
    });

    expect((await request(app).patch(`${base(lojaA)}/${n.id}`).send({})).status).toBe(400);
    expect((await request(app).patch(`${base(lojaA)}/${n.id}`).send({ atracao: '' })).status).toBe(400);
    expect((await request(app).patch(`${base(lojaA)}/nao-e-uuid`).send({ couvert: 1 })).status).toBe(404);
    expect((await request(app).patch(`${base(lojaA)}/${uuid()}`).send({ couvert: 1 })).status).toBe(404);

    const d = await request(app).delete(`${base(lojaA)}/${n.id}`);
    expect(d.status).toBe(200);
    expect(d.body.ok).toBe(true);
    expect(d.body.noite.cancelada_em).toBeTruthy();
    // cancelar de novo: a mesma, sem erro
    const d2 = await request(app).delete(`${base(lojaA)}/${n.id}`);
    expect(d2.status).toBe(200);
    expect(d2.body.noite.cancelada_em).toBe(d.body.noite.cancelada_em);

    const p = await request(app).patch(`${base(lojaA)}/${n.id}`).send({ couvert: 1 });
    expect(p.status).toBe(409);
    expect(p.body.code).toBe('NOITE_CANCELADA');
    expect((await request(app).delete(`${base(lojaA)}/${uuid()}`)).status).toBe(404);
  });
});

describe('noites — listagem e agenda', () => {
  let futuras;

  beforeAll(async () => {
    futuras = {
      d2: await criar(lojaA, { data: mais(hoje, 2), hora: '21:00', atracao: 'Trio Marambaia', couvert: 15, cache: 400 }),
      d2b: await criar(lojaA, { data: mais(hoje, 2), hora: '18:30', atracao: 'Voz e Violão', couvert: 0 }),
      d5: await criar(lojaA, { data: mais(hoje, 5), hora: '20:00', atracao: 'Banda Privada', couvert: 12.5, publicar_na_loja: false }),
      d61: await criar(lojaA, { data: mais(hoje, 61), hora: '21:00', atracao: 'Longe Demais', couvert: 10 }),
      ontem: await criar(lojaA, { data: mais(hoje, -1), hora: '21:00', atracao: 'Já Passou', couvert: 10 }),
      cancelada: await criar(lojaA, { data: mais(hoje, 3), hora: '21:00', atracao: 'Cancelada', couvert: 10 }),
    };
    await request(app).delete(`${base(lojaA)}/${futuras.cancelada.id}`);
  });

  test('sem parametros: de hoje ate +60 dias, sem cancelada, em ordem de data e hora', async () => {
    const r = await request(app).get(base(lojaA));
    expect(r.status).toBe(200);
    const ids = r.body.noites.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining([futuras.d2b.id, futuras.d2.id, futuras.d5.id]));
    expect(ids.indexOf(futuras.d2b.id)).toBeLessThan(ids.indexOf(futuras.d2.id));
    expect(ids).not.toContain(futuras.d61.id);
    expect(ids).not.toContain(futuras.ontem.id);
    expect(ids).not.toContain(futuras.cancelada.id);
    // a loja ve o cache nas proprias rotas
    expect(r.body.noites.find((n) => n.id === futuras.d2.id)).toMatchObject({ cache: 400, couvert: 15 });
  });

  test('por periodo: de/ate inclusivos; datas invalidas e invertidas sao 400', async () => {
    const r = await request(app).get(base(lojaA)).query({ de: mais(hoje, -1), ate: mais(hoje, 61) });
    const ids = r.body.noites.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining([futuras.ontem.id, futuras.d61.id, futuras.d2.id]));
    expect(ids).not.toContain(futuras.cancelada.id);

    const so = await request(app).get(base(lojaA)).query({ de: mais(hoje, 5), ate: mais(hoje, 5) });
    expect(so.body.noites.map((n) => n.id)).toEqual([futuras.d5.id]);

    expect((await request(app).get(base(lojaA)).query({ de: 'ontem' })).status).toBe(400);
    expect((await request(app).get(base(lojaA)).query({ de: mais(hoje, 5), ate: hoje })).status).toBe(400);
  });

  test('agenda em texto: uma linha por noite, couvert so quando ha', async () => {
    expect(servico.linhaDaAgenda({ data: '2026-12-18', hora: '21:00', atracao: 'Trio Marambaia', couvert: 15 }))
      .toBe('Sex 18/12 · 21h · Trio Marambaia · couvert R$ 15');
    expect(servico.linhaDaAgenda({ data: '2026-12-19', hora: '18:30', atracao: 'Voz e Violão', couvert: 12.5 }))
      .toBe('Sáb 19/12 · 18h30 · Voz e Violão · couvert R$ 12,50');
    expect(servico.linhaDaAgenda({ data: '2026-12-20', hora: '20:00', atracao: 'Roda de Samba', couvert: 0 }))
      .toBe('Dom 20/12 · 20h · Roda de Samba');

    const r = await request(app).get(`${base(lojaA)}/agenda-texto`);
    expect(r.status).toBe(200);
    const linhas = r.body.texto.split('\n');
    const [, m2, d2] = mais(hoje, 2).split('-');
    const i1 = linhas.findIndex((l) => l.includes('Voz e Violão'));
    const i2 = linhas.findIndex((l) => l.includes('Trio Marambaia'));
    expect(i1).toBeGreaterThanOrEqual(0);
    expect(i2).toBe(i1 + 1);
    expect(linhas[i1]).toMatch(new RegExp(`^\\S{3} ${d2}/${m2} · 18h30 · Voz e Violão$`));
    expect(linhas[i2]).toMatch(new RegExp(`^\\S{3} ${d2}/${m2} · 21h · Trio Marambaia · couvert R\\$ 15$`));
    expect(r.body.texto).not.toContain('Cancelada');
    expect(r.body.texto).not.toContain('Longe Demais');
    expect(r.body.texto).not.toContain('400');
  });

  test('loja on-line: so publicar_na_loja, so data/hora/atracao/couvert, nunca o cache', async () => {
    const r = await request(app).get(`/storefront/${slugA}/noites`);
    expect(r.status).toBe(200);
    const atracoes = r.body.noites.map((n) => n.atracao);
    expect(atracoes).toEqual(expect.arrayContaining(['Voz e Violão', 'Trio Marambaia']));
    expect(atracoes).not.toContain('Banda Privada');
    expect(atracoes).not.toContain('Cancelada');
    expect(atracoes).not.toContain('Longe Demais');
    expect(atracoes).not.toContain('Já Passou');
    for (const n of r.body.noites) {
      expect(Object.keys(n).sort()).toEqual(['atracao', 'couvert', 'data', 'hora']);
    }
    expect(JSON.stringify(r.body)).not.toMatch(/cache|observacao|"id"/);
    expect(r.body.noites.find((n) => n.atracao === 'Trio Marambaia'))
      .toEqual({ data: mais(hoje, 2), hora: '21:00', atracao: 'Trio Marambaia', couvert: 15 });

    // comanda desligada: a agenda publica some (lista vazia)
    await client.query(
      `UPDATE companies SET pdv_settings = pdv_settings || '{"comanda_enabled": false}'::jsonb WHERE id = $1`, [lojaA]
    );
    const desligada = await request(app).get(`/storefront/${slugA}/noites`);
    expect(desligada.status).toBe(200);
    expect(desligada.body.noites).toEqual([]);
    await client.query(
      `UPDATE companies SET pdv_settings = pdv_settings || '{"comanda_enabled": true}'::jsonb WHERE id = $1`, [lojaA]
    );

    // loja sem plano Negocio: lista vazia; slug que nao existe: 404
    await client.query(
      `INSERT INTO pdv_noites (company_id, data, hora, atracao, couvert, cache) VALUES ($1, $2, '21:00', 'Show Essencial', 10, 100)`,
      [lojaEss, mais(hoje, 2)]
    );
    const ess = await request(app).get(`/storefront/${slugEss}/noites`);
    expect(ess.status).toBe(200);
    expect(ess.body.noites).toEqual([]);
    expect((await request(app).get('/storefront/fixture-slug-que-nao-existe/noites')).status).toBe(404);
  });

  test('isolamento: outra loja nao ve, nao altera, nao cancela', async () => {
    const lista = await request(app).get(base(lojaB));
    expect(lista.status).toBe(200);
    expect(lista.body.noites).toEqual([]);
    expect((await request(app).get(`${base(lojaB)}/agenda-texto`)).body.texto).toBe('');
    expect((await request(app).patch(`${base(lojaB)}/${futuras.d2.id}`).send({ cache: 0 })).status).toBe(404);
    expect((await request(app).delete(`${base(lojaB)}/${futuras.d2.id}`)).status).toBe(404);
    expect((await request(app).get(`${base(lojaB)}/${futuras.d2.id}/resultado`)).status).toBe(404);
    const { rows } = await client.query('SELECT cache, cancelada_em FROM pdv_noites WHERE id = $1', [futuras.d2.id]);
    expect(Number(rows[0].cache)).toBe(400);
    expect(rows[0].cancelada_em).toBeNull();
  });
});

describe('noites — resultado da noite', () => {
  // Sexta, 20/11/2026. Janela: 20/11 12:00 -> 21/11 06:00 (Brasilia, -03:00).
  let noite;
  let outraNoite;
  const comandas = {};
  let numero = 9000;

  async function comanda(cid, noiteId) {
    numero += 1;
    const { rows } = await client.query(
      `INSERT INTO pdv_comandas (company_id, number, status, closed_at, noite_id)
       VALUES ($1, $2, 'closed', NOW(), $3) RETURNING id`,
      [cid, numero, noiteId || null]
    );
    return rows[0].id;
  }

  async function venda(cid, quando, itens, extra = {}) {
    const total = itens.reduce((s, it) => s + it.valor, 0);
    const { rows } = await client.query(
      `INSERT INTO sales (company_id, total_amount, payment_method, status, type, created_at, comanda_id)
       VALUES ($1, $2, 'pix', $3, $4, $5::timestamptz, $6) RETURNING id`,
      [cid, total, extra.status || 'completed', extra.type || 'sale', quando, extra.comanda || null]
    );
    for (const it of itens) {
      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price, product_name_snapshot)
         VALUES ($1, NULL, 1, $2, $2, $3)`,
        [rows[0].id, it.valor, it.nome]
      );
    }
    return rows[0].id;
  }

  const CONSUMO = (v) => ({ valor: v, nome: 'Chopp 300 ml' });
  const TAXA = (v) => ({ valor: v, nome: 'Taxa de serviço (10%)' });
  const COUVERT = (v, p) => ({ valor: v, nome: `Couvert artístico (${p} × R$ 15,00)` });
  // O Caixa antigo pode mandar sem acento (comandaSaleHooks#ehLinhaDeCouvert aceita).
  const COUVERT_SEM_ACENTO = (v, p) => ({ valor: v, nome: `Couvert artistico (${p} x R$ 15,00)` });
  const vendas = {};

  beforeAll(async () => {
    noite = await criar(lojaA, { data: '2026-11-20', hora: '21:00', atracao: 'Trio Marambaia', couvert: 15, cache: 80 });
    outraNoite = await criar(lojaA, { data: '2026-11-19', hora: '21:00', atracao: 'Quinta do Samba', couvert: 10, cache: 50 });

    comandas.c1 = await comanda(lojaA, noite.id);       // 4 pessoas, couvert de 4
    comandas.c2 = await comanda(lojaA, noite.id);       // 3 pessoas, couvert de 1, motivo
    comandas.c3 = await comanda(lojaA, null);           // 2 pessoas, couvert zerado, motivo
    comandas.c4 = await comanda(lojaA, noite.id);       // fora da janela, mas da noite
    comandas.c5 = await comanda(lojaA, outraNoite.id);  // na janela, mas de outra noite
    comandas.c6 = await comanda(lojaA, noite.id);       // venda cancelada
    comandas.c7 = await comanda(lojaA, noite.id);       // couvert ainda nao cobrado (parcial)

    // Dentro da janela
    vendas.c1 = await venda(lojaA, '2026-11-20T23:00:00-03:00', [CONSUMO(100), TAXA(10), COUVERT(60, 4)], { comanda: comandas.c1 });
    vendas.c2 = await venda(lojaA, '2026-11-21T01:30:00-03:00', [CONSUMO(50), TAXA(5), COUVERT_SEM_ACENTO(15, 1)], { comanda: comandas.c2 });
    // Parte do consumo cobrada; o couvert da comanda ainda nao.
    await venda(lojaA, '2026-11-21T02:00:00-03:00', [CONSUMO(10)], { comanda: comandas.c7 });
    await venda(lojaA, '2026-11-20T22:00:00-03:00', [CONSUMO(40)], { comanda: comandas.c3 });
    await venda(lojaA, '2026-11-20T12:00:00-03:00', [CONSUMO(30)]); // balcao, na abertura da janela
    // Fora da janela, mas de comanda da noite
    vendas.c4 = await venda(lojaA, '2026-11-21T08:00:00-03:00', [CONSUMO(20), COUVERT(30, 2)], { comanda: comandas.c4 });
    // Nao contam
    await venda(lojaA, '2026-11-20T23:30:00-03:00', [CONSUMO(100), COUVERT(15, 1)], { status: 'cancelled', comanda: comandas.c6 });
    await venda(lojaA, '2026-11-20T23:40:00-03:00', [CONSUMO(70), TAXA(7)], { type: 'troca' });
    await venda(lojaA, '2026-11-21T06:00:00-03:00', [CONSUMO(25)]); // fim da janela (exclusivo)
    await venda(lojaA, '2026-11-20T11:59:00-03:00', [CONSUMO(25), TAXA(2.5)]); // antes das 12:00
    vendas.c5 = await venda(lojaA, '2026-11-20T23:50:00-03:00', [CONSUMO(45), COUVERT(10, 1)], { comanda: comandas.c5 });
    await venda(lojaB, '2026-11-20T23:00:00-03:00', [CONSUMO(500), TAXA(50), COUVERT(90, 6)]);
  });

  // Total contado: 170 + 70 + 10 + 40 + 30 + 50 = 370. 10% = 15. Couvert = 105.
  const BASE = { couvert_cobrado: 105, cache: 80, saldo: 25, consumo: 250, taxa_servico: 15 };

  test('sem as colunas da fase 1: couvert, consumo e 10% saem; pessoas e retirado 0', async () => {
    // Sem a 512 a sonda responde false (cache de 60 s) e o resultado nao
    // toca nas colunas. Se a 512 ja estiver no banco de teste, a sonda e
    // fixada em false para exercitar o mesmo caminho.
    if (fase1JaNoBanco) servico._fixarSonda(false);
    else servico._resetCache();
    const r = await request(app).get(`${base(lojaA)}/${noite.id}/resultado`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      noite: expect.objectContaining({ id: noite.id, data: '2026-11-20', atracao: 'Trio Marambaia' }),
      ...BASE,
      pessoas_couvert: 0,
      couvert_retirado_pessoas: 0,
      pessoas: 0,
      consumo_por_pessoa: null,
    });
  });

  test('com as colunas da fase 1: pessoas, couvert por pessoa, retirado com motivo e por pessoa', async () => {
    // Sem a 512 no banco, criadas DENTRO da transacao do teste (revertidas no
    // fim). Com ela, nada de ALTER: ele travaria pdv_comandas ate o fim da
    // transacao e seguraria os outros testes de banco que rodam junto.
    if (!fase1JaNoBanco) {
      await client.query(
        `ALTER TABLE pdv_comandas
           ADD COLUMN IF NOT EXISTS pessoas int,
           ADD COLUMN IF NOT EXISTS couvert_unit numeric(10,2),
           ADD COLUMN IF NOT EXISTS couvert_pessoas int,
           ADD COLUMN IF NOT EXISTS couvert_motivo varchar(200),
           ADD COLUMN IF NOT EXISTS couvert_sale_id uuid`
      );
    }
    servico._resetCache();
    // venda = a que cobrou o couvert (couvert_sale_id, gravado pelo gancho da venda).
    const upd = (id, p, unit, cp, motivo, venda = null) => client.query(
      `UPDATE pdv_comandas SET pessoas = $2, couvert_unit = $3, couvert_pessoas = $4, couvert_motivo = $5,
              couvert_sale_id = $6 WHERE id = $1`,
      [id, p, unit, cp, motivo, venda]
    );
    await upd(comandas.c1, 4, 15, 4, null, vendas.c1);
    await upd(comandas.c2, 3, 15, 1, 'Dois aniversariantes', vendas.c2);
    await upd(comandas.c3, 2, null, null, 'Músicos convidados'); // couvert tirado (512: unit e pessoas NULL)
    await upd(comandas.c4, 2, 15, 2, null, vendas.c4);
    await upd(comandas.c5, 9, 10, 9, 'outra noite', vendas.c5);
    await upd(comandas.c6, 5, 15, 5, 'venda cancelada'); // cancelar a venda limpa couvert_sale_id
    await upd(comandas.c7, 2, 15, 2, null); // couvert ainda nao cobrado

    const r = await request(app).get(`${base(lojaA)}/${noite.id}/resultado`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      noite: expect.objectContaining({ id: noite.id, cache: 80, couvert: 15 }),
      ...BASE,
      pessoas: 13,              // 4 + 3 + 2 + 2 + 2
      pessoas_couvert: 7,       // 4 + 1 + 2 (c3 zerado; c7 ainda nao pagou o couvert)
      couvert_retirado_pessoas: 4, // c2: 3 - 1; c3: zerado, todas as 2
      consumo_por_pessoa: 19.23,   // 250 / 13
    });

    // A outra noite: so a comanda dela, na janela dela nao ha venda.
    const o = await request(app).get(`${base(lojaA)}/${outraNoite.id}/resultado`);
    expect(o.body).toMatchObject({
      couvert_cobrado: 10, consumo: 45, taxa_servico: 0, pessoas: 9, pessoas_couvert: 9,
      couvert_retirado_pessoas: 0, cache: 50, saldo: -40, consumo_por_pessoa: 5,
    });
  });

  test('noite sem venda: tudo zero, saldo = -cache, por pessoa nao sai', async () => {
    const vazia = await criar(lojaA, { data: '2026-10-01', hora: '21:00', atracao: 'Ninguém Veio', couvert: 20, cache: 150 });
    const r = await request(app).get(`${base(lojaA)}/${vazia.id}/resultado`);
    expect(r.body).toMatchObject({
      couvert_cobrado: 0, pessoas_couvert: 0, couvert_retirado_pessoas: 0, cache: 150, saldo: -150,
      consumo: 0, pessoas: 0, consumo_por_pessoa: null, taxa_servico: 0,
    });
    expect((await request(app).get(`${base(lojaA)}/${uuid()}/resultado`)).status).toBe(404);
  });
});
