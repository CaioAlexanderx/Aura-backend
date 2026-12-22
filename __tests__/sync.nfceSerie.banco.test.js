// ============================================================
// AURA. — Série de NFC-e por computador (ap-54a, migrations 526 e 528) — Postgres real
//
//   1. empresa sem NFC-e: o computador não ganha série; emite_nfce false
//   2. empresa com NFC-e: série automática pula 1, 2, a série online e o histórico
//   3. bloqueado mantém a série; o computador novo nunca a reaproveita
//   4. atribuir à mão: dono/admin, faixa 101–889, sem colisão, série não muda
//   5. caminho inverso: nfce_config não aceita a série de um computador;
//      o incremento da emissão online segue igual
//   6. reserva de números: só o próprio aparelho, blocos sem sobreposição,
//      mesmo pedido_id = mesmo bloco, bloqueado não reserva
//   7. a empresa passa a emitir depois: a série chega na renovação
//   8. guia do RUDFTO: norma de SP, séries da loja, aviso fora de SP
//   9. o banco recusa duas vezes a mesma série na empresa
// Tudo dentro de UMA transação revertida no afterAll (cada query num
// savepoint, para um erro do banco não derrubar a transação inteira).
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');
const nfceSerie = require('../src/services/sync/nfceSerieAparelho');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
let papel = 'owner';
const userId = uuid();
const comNfce = uuid();
const semNfce = uuid();
const q = (sql, params) => client.query(sql, params);

// Rotas com Promise.all mandam consultas juntas: a fila deixa uma por vez,
// cada uma no próprio savepoint.
let fila = Promise.resolve();
function comSavepoint(sql, params) {
  const vez = fila.then(() => umaConsulta(sql, params));
  fila = vez.catch(() => {});
  return vez;
}

async function umaConsulta(sql, params) {
  await client.query('SAVEPOINT q');
  try {
    const r = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT q');
    return r;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT q');
    throw e;
  }
}

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  lic._limparCache();
  nfceSerie._resetarParaTeste();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  require('../src/config/database').query.mockImplementation(comSavepoint);

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona da Loja')`,
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, cnpj, plan) VALUES ($1, $3, 'Loja Fiscal Ltda', '11222333000181', 'negocio'), ($2, $3, 'Sem Nota', NULL, 'negocio')`,
    [comNfce, semNfce, userId]);
  await q(`INSERT INTO nfce_config (company_id, serie_nfce, serie_sefaz_sp, next_number_sefaz_sp, is_active, uf, inscricao_estadual)
           VALUES ($1, 1, 2, 40, true, 'SP', '123456789110')`, [comNfce]);
  // Histórico: já saiu NFC-e na série 101 (série antiga) e NF-e 55 na série 102.
  await q(`INSERT INTO nfce_emissions (company_id, numero, serie, tipo, status) VALUES ($1, 7, 101, 'nfce', 'autorizada'), ($1, 9, 102, 'nfe', 'autorizada')`, [comNfce]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: userId }; req.companyRole = papel; next(); });
  app.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const base = (c) => `/companies/${c}/sync/devices`;
const cadastra = async (c, nome) => (await request(app).post(base(c)).send({ nome, plataforma: 'windows' })).body;
let caixa1;
let caixa2;
let caixa3;

test('1. empresa sem NFC-e: nenhuma série', async () => {
  const r = await cadastra(semNfce, 'Caixa A');
  expect(r.device_id).toMatch(/^dev_/);
  expect(r.nfce_serie).toBeNull();
  const l = await request(app).get(base(semNfce));
  expect(l.body.nfce).toMatchObject({ emite_nfce: false });
  expect(l.body.aparelhos[0]).toMatchObject({ nfce_serie: null, nfce: null });
});

test('2. empresa com NFC-e: série automática pula 1, 2 e o histórico de NFC-e', async () => {
  const a = await cadastra(comNfce, 'Caixa 1');
  caixa1 = a.device_id;
  expect(a.nfce_serie).toBe(102); // faixa começa na 101, que está no histórico; 102 só de NF-e 55 (outro modelo)
  const b = await cadastra(comNfce, 'Caixa 2');
  caixa2 = b.device_id;
  expect(b.nfce_serie).toBe(103);
  const l = await request(app).get(base(comNfce));
  expect(l.body.nfce).toMatchObject({ emite_nfce: true });
  const porId = Object.fromEntries(l.body.aparelhos.map((x) => [x.device_id, x]));
  expect(porId[caixa1].nfce_serie).toBe(102);
  expect(porId[caixa1].nfce).toMatchObject({ serie: 102, proximo_numero_livre: 1, ultimo_informado: null });
});

test('3. bloqueado mantém a série e ela nunca volta', async () => {
  expect((await request(app).delete(`${base(comNfce)}/${caixa1}`)).status).toBe(200);
  const c = await cadastra(comNfce, 'Caixa 3');
  caixa3 = c.device_id;
  expect(c.nfce_serie).toBe(104);
  const { rows } = await q('SELECT serie FROM nfce_series_aparelho WHERE device_id = $1', [caixa1]);
  expect(rows[0].serie).toBe(102);
});

test('4. atribuir à mão', async () => {
  const { rows } = await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma) VALUES ('dev_01JAAAAAAAAAAAAAAAAAAAAAAA', $1, 'Caixa 4', 'linux') RETURNING id`, [comNfce]);
  const id = rows[0].id;
  const url = `${base(comNfce)}/${id}/nfce-serie`;

  papel = 'member';
  expect((await request(app).post(url).send({ serie: 110 })).body.code).toBe('SOMENTE_DONO');
  papel = 'owner';

  const cod = async (serie) => (await request(app).post(url).send({ serie })).body.code;
  expect(await cod(2)).toBe('SERIE_INVALIDA');
  expect(await cod(3)).toBe('SERIE_INVALIDA'); // faixa antiga: abaixo da 101
  expect(await cod(100)).toBe('SERIE_INVALIDA');
  expect(await cod(890)).toBe('SERIE_INVALIDA');
  expect(await cod(101)).toBe('SERIE_EM_USO'); // histórico
  expect(await cod(102)).toBe('SERIE_EM_USO'); // do bloqueado
  expect(await cod(103)).toBe('SERIE_EM_USO'); // de outro computador
  const ok = await request(app).post(url).send({ serie: 110 });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ device_id: id, nfce_serie: 110 });
  expect((await request(app).post(url).send({})).body.nfce_serie).toBe(110);
  const outra = await request(app).post(url).send({ serie: 111 });
  expect(outra.status).toBe(409);
  expect(outra.body).toMatchObject({ code: 'SERIE_JA_ATRIBUIDA', serie: 110 });

  // aparelho bloqueado sem série não ganha uma
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, revogado_em) VALUES ('dev_01JBBBBBBBBBBBBBBBBBBBBBBB', $1, 'Velho', 'linux', now())`, [comNfce]);
  expect((await request(app).post(`${base(comNfce)}/dev_01JBBBBBBBBBBBBBBBBBBBBBBB/nfce-serie`).send({})).body.code).toBe('DEVICE_REVOKED');
  // de outra empresa: 404
  expect((await request(app).post(`${base(semNfce)}/${id}/nfce-serie`).send({})).status).toBe(404);
});

test('5. a série online não pode virar a de um computador; o contador online segue', async () => {
  await expect(comSavepoint('UPDATE nfce_config SET serie_sefaz_sp = 103 WHERE company_id = $1', [comNfce]))
    .rejects.toMatchObject({ code: 'P0001', message: 'SERIE_DE_APARELHO' });
  await expect(comSavepoint('UPDATE nfce_config SET serie_nfce = 110 WHERE company_id = $1', [comNfce]))
    .rejects.toMatchObject({ message: 'SERIE_DE_APARELHO' });
  // série livre passa; incremento da emissão própria (UPDATE ... RETURNING) igual a hoje
  await comSavepoint('UPDATE nfce_config SET serie_sefaz_sp = 105 WHERE company_id = $1', [comNfce]);
  const { rows } = await comSavepoint(
    'UPDATE nfce_config SET next_number_sefaz_sp = next_number_sefaz_sp + 1 WHERE company_id = $1 RETURNING next_number_sefaz_sp - 1 AS reservado', [comNfce]);
  expect(rows[0].reservado).toBe(40);
  // e o computador seguinte não pega a 105
  const d = await cadastra(comNfce, 'Caixa 5');
  expect(d.nfce_serie).toBe(106);
});

test('6. reserva de números', async () => {
  const url = `${base(comNfce)}/${caixa2}/nfce-numeros`;
  const p1 = uuid();
  expect((await request(app).post(url).send({ pedido_id: p1 })).body.code).toBe('DEVICE_MISMATCH');
  const pede = (body, dev = caixa2, u = url) => request(app).post(u).set('X-Aura-Device', dev).send(body);

  const a = await pede({ pedido_id: p1 });
  expect(a.status).toBe(200);
  expect(a.body).toEqual({ device_id: caixa2, serie: 103, inicio: 1, fim: 200, repetido: false });
  expect((await pede({ pedido_id: p1 })).body).toMatchObject({ inicio: 1, fim: 200, repetido: true });
  const b = await pede({ pedido_id: uuid(), quantidade: 50, ultimo_usado: 120 });
  expect(b.body).toMatchObject({ serie: 103, inicio: 201, fim: 250 });
  const { rows } = await q('SELECT proximo_numero, ultimo_informado FROM nfce_series_aparelho WHERE device_id = $1', [caixa2]);
  expect(rows[0]).toEqual({ proximo_numero: '251', ultimo_informado: 120 });

  expect((await pede({ pedido_id: uuid(), quantidade: 0 })).body.code).toBe('QUANTIDADE_INVALIDA');
  expect((await pede({ pedido_id: uuid(), quantidade: 1001 })).body.code).toBe('QUANTIDADE_INVALIDA');
  expect((await pede({ quantidade: 10 })).body.code).toBe('PEDIDO_ID_INVALIDO');

  // o bloco de outro computador nunca sobrepõe: série diferente
  const c = await pede({ pedido_id: uuid() }, caixa3, `${base(comNfce)}/${caixa3}/nfce-numeros`);
  expect(c.body).toMatchObject({ serie: 104, inicio: 1, fim: 200 });

  // bloqueado não reserva
  const r = await pede({ pedido_id: uuid() }, caixa1, `${base(comNfce)}/${caixa1}/nfce-numeros`);
  expect(r.status).toBe(403);
  expect(r.body.code).toBe('DEVICE_REVOKED');
  // sem série: 409
  const semSerie = (await cadastra(semNfce, 'Caixa B')).device_id;
  const s = await pede({ pedido_id: uuid() }, semSerie, `${base(semNfce)}/${semSerie}/nfce-numeros`);
  expect(s.body.code).toBe('SEM_SERIE');
});

test('7. a empresa passa a emitir NFC-e depois: a série chega na renovação', async () => {
  const id = (await cadastra(semNfce, 'Caixa C')).device_id;
  await q(`INSERT INTO nfce_config (company_id, is_active, uf) VALUES ($1, true, 'MG')`, [semNfce]);
  const r = await request(app).post(`${base(semNfce)}/${id}/renovar`).send({});
  expect(r.status).toBe(200);
  expect(r.body.nfce_serie).toBe(101);
});

test('8. guia do RUDFTO', async () => {
  const g = await request(app).get(`${base(comNfce)}/nfce/guia-rudfto`);
  expect(g.status).toBe(200);
  expect(g.body).toMatchObject({ uf: 'SP', confirmado_para_uf: true });
  const intro = g.body.introducao.join(' ');
  expect(intro).toContain('Resposta à Consulta Tributária 32727/2025 (item 7)');
  expect(intro).not.toContain('Resolução Conjunta'); // norma que não existe
  expect(intro).toContain('não pede termo');
  expect(g.body.termo).toContain('CNPJ 11222333000181');
  expect(g.body.termo).toContain('inscrição estadual 123456789110');
  expect(g.body.termo).toContain('registra o início de uso de nova série da Nota Fiscal de Consumidor Eletrônica (NFC-e, modelo 65):');
  expect(g.body.termo).toContain('Série 103, a partir do número 1, usada somente no computador "Caixa 2", no sistema Aura para PC, em vendas a consumidor, inclusive na emissão em contingência offline.');
  // um termo por série ativa; o bloqueado (102) não ganha termo novo
  expect(g.body.termo.match(/TERMO DE OCORRÊNCIA/g).length).toBe(4);
  expect(g.body.termo).not.toContain('Série 102,');
  expect(g.body.termo).toContain('As séries 1, 2, 101, 105 continuam em uso na emissão pelo sistema online.');
  expect(g.body.passos.join(' ')).toContain('primeira nota de cada série nova sai com internet');
  expect(g.body.avisos.join(' ')).toContain('contador');
  expect(g.body.avisos.join(' ')).toContain('CAT 12/2015');
  expect(g.body.termo).not.toMatch(/csc|certificad/i);

  // uma série online só: singular (a loja copia este texto para o livro)
  const um = nfceSerie.montarGuia({ empresa: null, uf: 'SP', aparelhos: [], seriesOnline: [30] });
  expect(um.termo).toContain('A série 30 continua em uso na emissão pelo sistema online.');
  expect(um.termo).not.toContain('As séries');

  const mg = await request(app).get(`${base(semNfce)}/nfce/guia-rudfto`);
  expect(mg.body.confirmado_para_uf).toBe(false);
  expect(mg.body.avisos.join(' ')).toContain('Minas Gerais segue a regra nacional');
  expect(mg.body.avisos.join(' ')).not.toContain('CAT 12/2015');
});

test('9. o banco recusa a mesma série duas vezes na empresa', async () => {
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma) VALUES ('dev_01JCCCCCCCCCCCCCCCCCCCCCCC', $1, 'X', 'linux')`, [comNfce]);
  await expect(comSavepoint(`INSERT INTO nfce_series_aparelho (device_id, company_id, serie) VALUES ('dev_01JCCCCCCCCCCCCCCCCCCCCCCC', $1, 103)`, [comNfce]))
    .rejects.toMatchObject({ code: '23505' });
  await expect(comSavepoint(`INSERT INTO nfce_series_aparelho (device_id, company_id, serie) VALUES ('dev_01JCCCCCCCCCCCCCCCCCCCCCCC', $1, 2)`, [comNfce]))
    .rejects.toMatchObject({ code: '23514' });
  // faixa nova (migration 528): abaixo da 101 o banco recusa
  await expect(comSavepoint(`INSERT INTO nfce_series_aparelho (device_id, company_id, serie) VALUES ('dev_01JCCCCCCCCCCCCCCCCCCCCCCC', $1, 50)`, [comNfce]))
    .rejects.toMatchObject({ code: '23514' });
});
