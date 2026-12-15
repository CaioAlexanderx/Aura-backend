// ============================================================
// AURA. — PIN do operador do Caixa (ap-33, migration 505) — Postgres real
//
//   1. a própria vendedora define o PIN; só o hash é gravado (nunca o PIN)
//   2. quem pode: outra vendedora 403, dono define e apaga o de quem não tem
//      login; PIN fraco ou torto 400; vendedora de outra empresa 404
//   3. descida: snapshot traz `pin` com verificador DESTE aparelho; o
//      verificador confere o PIN certo e recusa o errado; outro aparelho
//      recebe outro verificador; o hash do servidor nunca desce
//   4. pull: trocar e apagar o PIN fazem o vendedor descer de novo
//   5. sem a tabela (migration pendente): descida segue com pin null
//   6. unidade: PINs óbvios recusados
//
// Iterações do PBKDF2 baixas no teste? Não: a rota usa o valor de produção;
// cada PUT leva ~0,2 s.
// ============================================================
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'segredo-de-teste-pin';
process.env.SYNC_ENABLED = 'true';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let app;
let pinOp;
let descida;
const dono = uuid();
const ana = uuid(); // usuária com login, vendedora
const bia = uuid(); // usuária com login, outra vendedora
const empresa = uuid();
const outra = uuid();
const fAna = uuid();
const fBia = uuid();
const fCaio = uuid(); // vendedor sem login no painel
const fOutra = uuid();
const aparelho = 'dev_01JPPPPPPPPPPPPPPPPPPPPPPP';
const aparelho2 = 'dev_01JQQQQQQQQQQQQQQQQQQQQQQQ';
const q = (sql, params) => pool.query(sql, params);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// Quem está logado e o papel na loja, por cabeçalho (o requireCompanyAccess
// de verdade está fora deste teste).
let quem = { id: dono, papel: 'owner' };

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  jest.doMock('../src/config/database', () => ({
    query: (sql, params) => pool.query(sql, params),
    connect: () => pool.connect(),
  }));
  pinOp = require('../src/services/sync/pinOperador');
  descida = require('../src/services/sync/descida');
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES
           ($1, $4, 'x', 'Dona'), ($2, $5, 'x', 'Ana'), ($3, $6, 'x', 'Bia')`,
  [dono, ana, bia, `fixture-${dono}@example.test`, `fixture-${ana}@example.test`, `fixture-${bia}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $3, 'Loja', 'negocio'), ($2, $3, 'Outra', 'negocio')`, [empresa, outra, dono]);
  await q(`INSERT INTO employees (id, company_id, user_id, name) VALUES
           ($1, $5, $6, 'Ana'), ($2, $5, $7, 'Bia'), ($3, $5, NULL, 'Caio'), ($4, $8, NULL, 'Fora')`,
  [fAna, fBia, fCaio, fOutra, empresa, ana, bia, outra]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $3, 'Caixa 1', 'windows', now()), ($2, $3, 'Caixa 2', 'windows', now())`, [aparelho, aparelho2, empresa]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: quem.id }; req.companyRole = quem.papel; next(); });
  app.use('/companies/:id/sync/pins', require('../src/routes/syncPins'));
  app.use('/companies/:id/sync', require('../src/routes/syncDescida'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (!pool) return;
  for (const sql of [
    'DELETE FROM sync_devices WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM employee_pins WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM employees WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM sync_changes WHERE company_id = ANY($1::uuid[])',
    'DELETE FROM companies WHERE id = ANY($1::uuid[])',
  ]) await q(sql, [[empresa, outra]]).catch(() => {});
  await q('DELETE FROM users WHERE id = ANY($1::uuid[])', [[dono, ana, bia]]).catch(() => {});
  await pool.end();
});

const comoAna = () => { quem = { id: ana, papel: 'vendedor' }; };
const comoBia = () => { quem = { id: bia, papel: 'vendedor' }; };
const comoDono = () => { quem = { id: dono, papel: 'owner' }; };
const put = (emp, pin, empId = empresa) => request(app).put(`/companies/${empId}/sync/pins/${emp}`).send({ pin });
const del = (emp) => request(app).delete(`/companies/${empresa}/sync/pins/${emp}`);
const get = (url, device = aparelho) => request(app).get(url).set('X-Aura-App', 'desktop/1.4.0').set('X-Aura-Device', device);

test('1. a própria vendedora define o PIN; só o hash fica no banco', async () => {
  comoAna();
  const r = await put(fAna, '2580');
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ employee_id: fAna, tem_pin: true });
  const { rows } = await q('SELECT * FROM employee_pins WHERE employee_id = $1', [fAna]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ company_id: empresa, algoritmo: 'pbkdf2-sha256', iteracoes: pinOp.ITERACOES, definido_por: ana });
  expect(JSON.stringify(rows[0])).not.toContain('2580');
  expect(Buffer.from(rows[0].hash, 'base64url')).toHaveLength(32);

  const lista = await request(app).get(`/companies/${empresa}/sync/pins`);
  expect(lista.body.pronto).toBe(true);
  expect(lista.body.pode_gerir).toBe(false);
  const minha = lista.body.vendedoras.find((v) => v.employee_id === fAna);
  expect(minha).toMatchObject({ nome: 'Ana', eu: true, pode_mexer: true, tem_pin: true });
  expect(lista.body.vendedoras.find((v) => v.employee_id === fCaio)).toMatchObject({ eu: false, pode_mexer: false, tem_pin: false });
  expect(lista.body.vendedoras.map((v) => v.employee_id)).not.toContain(fOutra);
});

test('2. quem pode: outra vendedora 403; dono define e apaga; PIN fraco/torto 400; outra empresa 404', async () => {
  comoBia();
  const r403 = await put(fAna, '1357');
  expect([r403.status, r403.body.code]).toEqual([403, 'SOMENTE_PROPRIA_OU_DONO']);
  expect((await del(fAna)).status).toBe(403);

  comoDono();
  for (const [pin, code] of [['123', 'PIN_INVALIDO'], ['12a4', 'PIN_INVALIDO'], [1234, 'PIN_INVALIDO'], ['1111', 'PIN_FRACO'], ['1234', 'PIN_FRACO'], ['9876', 'PIN_FRACO']]) {
    const r = await put(fCaio, pin);
    expect([pin, r.status, r.body.code]).toEqual([pin, 400, code]);
  }
  expect((await put(fCaio, '4071')).status).toBe(200);
  const fora = await put(fOutra, '4071');
  expect([fora.status, fora.body.code]).toEqual([404, 'VENDEDORA_NAO_ENCONTRADA']);
  expect((await put('nao-e-uuid', '4071')).status).toBe(404);

  // Dono apaga o de quem não tem login, e define de novo para os próximos testes.
  expect((await del(fCaio)).body).toEqual({ employee_id: fCaio, tem_pin: false });
  expect((await q('SELECT 1 FROM employee_pins WHERE employee_id = $1', [fCaio])).rows).toHaveLength(0);
  expect((await put(fCaio, '4071')).status).toBe(200);
});

let cursor;

test('3. snapshot: pin com verificador deste aparelho; confere o certo, recusa o errado', async () => {
  const a = await get(`/companies/${empresa}/sync/snapshot?entidade=vendedores`);
  expect(a.status).toBe(200);
  cursor = a.body.cursor;
  const porId = Object.fromEntries(a.body.itens.map((i) => [i.id, i.dados]));
  expect(porId[fBia].pin).toBeNull();
  const pinAna = porId[fAna].pin;
  expect(pinAna).toEqual({ v: 1, algoritmo: 'pbkdf2-sha256', iteracoes: pinOp.ITERACOES, sal: expect.any(String), verificador: expect.any(String) });
  // Nada do hash do servidor desce.
  const { rows } = await q('SELECT hash FROM employee_pins WHERE employee_id = $1', [fAna]);
  expect(JSON.stringify(a.body)).not.toContain(rows[0].hash);
  expect(Object.keys(porId[fAna]).filter((k) => k.startsWith('pin_'))).toEqual([]);

  expect(await pinOp.conferirNoAparelho('2580', pinAna, aparelho, fAna)).toBe(true);
  expect(await pinOp.conferirNoAparelho('2581', pinAna, aparelho, fAna)).toBe(false);
  // O verificador não serve em outro aparelho nem para outra vendedora.
  expect(await pinOp.conferirNoAparelho('2580', pinAna, aparelho2, fAna)).toBe(false);
  expect(await pinOp.conferirNoAparelho('2580', pinAna, aparelho, fCaio)).toBe(false);

  const b = await get(`/companies/${empresa}/sync/snapshot?entidade=vendedores`, aparelho2);
  const pinAna2 = b.body.itens.find((i) => i.id === fAna).dados.pin;
  expect(pinAna2.verificador).not.toBe(pinAna.verificador);
  expect(await pinOp.conferirNoAparelho('2580', pinAna2, aparelho2, fAna)).toBe(true);
});

async function puxarAte(cur, cond) {
  let r;
  const ate = Date.now() + 20000;
  for (;;) {
    r = await get(`/companies/${empresa}/sync/pull?cursor=${encodeURIComponent(cur)}`);
    expect(r.status).toBe(200);
    if (cond(r.body.mudancas) || Date.now() > ate) return r;
    await dormir(500);
  }
}

test('4. pull: trocar e apagar o PIN faz o vendedor descer de novo', async () => {
  comoAna();
  expect((await put(fAna, '7319')).status).toBe(200);
  const troca = await puxarAte(cursor, (m) => m.some((x) => x.entidade === 'vendedor' && x.id === fAna));
  const ent = troca.body.mudancas.filter((x) => x.entidade === 'vendedor' && x.id === fAna);
  expect(ent).toHaveLength(1);
  expect(ent[0].acao).toBe('upsert');
  expect(await pinOp.conferirNoAparelho('7319', ent[0].dados.pin, aparelho, fAna)).toBe(true);
  expect(await pinOp.conferirNoAparelho('2580', ent[0].dados.pin, aparelho, fAna)).toBe(false);

  expect((await del(fAna)).status).toBe(200);
  const apagou = await puxarAte(troca.body.cursor, (m) => m.some((x) => x.entidade === 'vendedor' && x.id === fAna));
  const ent2 = apagou.body.mudancas.find((x) => x.entidade === 'vendedor' && x.id === fAna);
  expect(ent2).toMatchObject({ acao: 'upsert', dados: expect.objectContaining({ name: 'Ana', pin: null }) });
});

test('5. sem a tabela (migration pendente): vendedor desce com pin null', async () => {
  const falso = {
    query: jest.fn(async (sql, params) => {
      if (/employee_pins/.test(sql)) { const e = new Error('relation "employee_pins" does not exist'); e.code = '42P01'; throw e; }
      return pool.query(sql, params);
    }),
  };
  descida._esquecerTabelaDePin();
  try {
    const r = await descida.snapshot(falso, { companyId: empresa, deviceId: aparelho, entidade: 'vendedores' });
    expect(r.itens.find((i) => i.id === fCaio).dados.pin).toBeNull();
    // Lembra: a segunda página não tenta de novo a consulta com PIN.
    const antes = falso.query.mock.calls.filter(([s]) => /employee_pins/.test(s)).length;
    await descida.snapshot(falso, { companyId: empresa, deviceId: aparelho, entidade: 'vendedores' });
    expect(falso.query.mock.calls.filter(([s]) => /employee_pins/.test(s)).length).toBe(antes);
  } finally {
    descida._esquecerTabelaDePin();
  }
});

test('6. unidade: PIN aceito e os óbvios recusados; sem aparelho não desce PIN', () => {
  expect(pinOp.problemaDoPin('2580')).toBeNull();
  expect(pinOp.problemaDoPin('0000')).toBe('PIN_FRACO');
  expect(pinOp.problemaDoPin('0123')).toBe('PIN_FRACO');
  expect(pinOp.problemaDoPin('3210')).toBe('PIN_FRACO');
  expect(pinOp.problemaDoPin('12345')).toBe('PIN_INVALIDO');
  expect(pinOp.problemaDoPin(undefined)).toBe('PIN_INVALIDO');
  expect(pinOp.pinParaOAparelho({ id: fAna, pin_hash: 'abc', pin_sal: 's', pin_iteracoes: 1 }, null)).toBeNull();
});
