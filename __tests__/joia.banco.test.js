// ============================================================
// AURA. — Ficha da peca (Joias e semijoias fase 0, migration 520)
// — Postgres real
//
//   0. a 520 roda DUAS vezes num banco que ja tem lojas 'perfumaria' e
//      'adega' (e as outras frentes): nenhuma frente se perde, 'joias' entra,
//      um valor fora da lista continua barrado; os CHECKs de product_joia
//   1. ficha: GET sem ficha, PUT/GET, troca inteira, "3,2" grava 3.20, 400 com
//      o rotulo e nada gravado, {} e tudo em branco = 400, limpar: true apaga;
//      produto compartilhado do grupo grava na dona; outro dono e id quebrado
//      = 404
//   2. acesso: "estoque so consulta" le e nao grava (403); membro sem a
//      chave estoque nao grava; membro com ela grava
//
// Mesmo arranjo de olfativo.banco.test.js: tudo numa transacao revertida no
// afterAll; uma fila so para as consultas, cada uma num SAVEPOINT. A 520 e
// aplicada dentro da transacao (no CI ela ja rodou: aqui roda a 2a e a 3a vez).
// ============================================================
'use strict';

jest.mock('../src/middleware/auth', () => {
  const passa = (req, res, next) => next();
  return {
    requireAuth: passa,
    requireCompanyAccess: () => passa,
    requireRole: () => passa,
    requirePlan: () => passa,
    requireFeature: () => passa,
  };
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(120000);

const MIGRATION = fs.readFileSync(path.join(__dirname, '..', 'migrations', '520_joias_ficha_da_peca.sql'), 'utf8');
const FRENTES_ANTIGAS = ['varejo', 'matcon', 'otica', 'assistencia', 'studio', 'adega', 'perfumaria', 'outro'];

let pool;
let client;
let app;

const donoId = uuid();
const outroDonoId = uuid();
const consultaId = uuid();
const semEstoqueId = uuid();
const vendedoraId = uuid();
const loja = uuid();      // matriz, frente joias
const filial = uuid();    // mesma dona, grupo da matriz
const alheia = uuid();    // outro dono
const lojasDasFrentes = {}; // uma loja por frente antiga, gravada ANTES da 520
const base = `/companies/${loja}/joia`;
const P = {};

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

/** Roda `sql` num SAVEPOINT e devolve o erro (ou null), sem estragar a transacao. */
async function erroDoBanco(sql, params) {
  await q('SAVEPOINT teste_erro');
  try {
    await q(sql, params);
    await q('RELEASE SAVEPOINT teste_erro');
    return null;
  } catch (err) {
    await q('ROLLBACK TO SAVEPOINT teste_erro');
    await q('RELEASE SAVEPOINT teste_erro');
    return err;
  }
}

const QUEM = {
  dono: () => ({ user: { id: donoId, role: 'client' }, companyRole: 'owner' }),
  consulta: () => ({ user: { id: consultaId, role: 'client' }, companyRole: 'member' }),
  semEstoque: () => ({ user: { id: semEstoqueId, role: 'client' }, companyRole: 'member' }),
  vendedora: () => ({ user: { id: vendedoraId, role: 'client' }, companyRole: 'member' }),
};

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  let fila = Promise.resolve();
  const enfileirar = (fn) => {
    const p = fila.then(fn);
    fila = p.catch(() => {});
    return p;
  };
  let qn = 0;
  db.query.mockImplementation((sql, params) => enfileirar(async () => {
    qn += 1;
    const sp = `q_${qn}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const r = await client.query(sql, params);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return r;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      throw err;
    }
  }));

  for (const [id, nome] of [[donoId, 'Dono'], [outroDonoId, 'Outro'], [consultaId, 'Consulta'], [semEstoqueId, 'Sem estoque'], [vendedoraId, 'Vendedora']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`,
      [id, `fixture-${id}@example.test`, `Fixture ${nome}`]);
  }

  // Uma loja por frente antiga, gravada antes da 520 (segment e sugestao).
  for (const frente of FRENTES_ANTIGAS) {
    lojasDasFrentes[frente] = uuid();
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, segment_suggested)
             VALUES ($1, $2, $3, $4, 'negocio', $5, $5)`,
    [lojasDasFrentes[frente], outroDonoId, `Fixture ${frente} LTDA`, `Fixture ${frente}`, frente]);
  }

  // A 520 duas vezes (idempotente), com as lojas acima ja gravadas.
  await q(MIGRATION);
  await q(MIGRATION);

  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment)
           VALUES ($1, $2, 'Fixture Ateliê LTDA', 'Ateliê Flor de Lis', 'essencial', 'joias')`, [loja, donoId]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_owner_company_id)
           VALUES ($1, $2, 'Fixture Filial LTDA', 'Filial', 'essencial', $3)`, [filial, donoId, loja]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan)
           VALUES ($1, $2, 'Fixture Alheia LTDA', 'Alheia', 'essencial')`, [alheia, outroDonoId]);
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions) VALUES
           ($1, $2, 'employee', '{"estoque": true, "estoque_consulta": true}'::jsonb),
           ($1, $3, 'employee', '{"estoque": false, "pdv": true}'::jsonb),
           ($1, $4, 'employee', '{"estoque": true, "pdv": true}'::jsonb)`,
  [loja, consultaId, semEstoqueId, vendedoraId]);

  const novo = async (company, nome, extra = {}) => (await um(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit, is_active, is_group_shared)
     VALUES ($1, $2, 119, 31, 12, 'un', true, $3) RETURNING id`,
    [company, nome, extra.compartilhado === true])).id;
  P.anel = await novo(loja, 'Anel Solitário Aurora');
  P.colar = await novo(loja, 'Colar Riviera');
  P.brinco = await novo(loja, 'Brinco Argola');
  P.daFilial = await novo(filial, 'Pulseira Veneziana', { compartilhado: true });
  P.soDaFilial = await novo(filial, 'Só da filial');
  P.alheio = await novo(alheia, 'De outro dono');

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const quem = (QUEM[req.headers['x-quem']] || QUEM.dono)();
    req.user = quem.user;
    req.companyRole = quem.companyRole;
    next();
  });
  const { somenteLeituraEmConsulta } = require('../src/middleware/estoqueSoConsulta');
  app.use('/companies/:id/joia/produtos', somenteLeituraEmConsulta);
  app.use('/companies/:id/joia', require('../src/routes/joia'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 200));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

describe('0. migration 520', () => {
  test('rodou duas vezes e nenhuma frente antiga se perdeu', async () => {
    for (const frente of FRENTES_ANTIGAS) {
      const c = await um('SELECT segment, segment_suggested FROM companies WHERE id = $1', [lojasDasFrentes[frente]]);
      expect(c).toEqual({ segment: frente, segment_suggested: frente });
    }
    for (const nome of ['chk_companies_segment', 'chk_companies_segment_suggested']) {
      const { def } = await um(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`, [nome]);
      for (const frente of [...FRENTES_ANTIGAS, 'joias']) expect(def).toContain(`'${frente}'`);
    }
    // depois da 520, cada frente antiga ainda pode ser gravada de novo
    for (const frente of FRENTES_ANTIGAS) {
      expect(await erroDoBanco('UPDATE companies SET segment = $2, segment_suggested = $2 WHERE id = $1',
        [lojasDasFrentes.varejo, frente])).toBeNull();
    }
  });

  test("'joias' entra nos dois campos; valor fora da lista continua barrado", async () => {
    expect(await erroDoBanco(`UPDATE companies SET segment_suggested = 'joias' WHERE id = $1`, [loja])).toBeNull();
    const ruim = await erroDoBanco(`UPDATE companies SET segment = 'relojoaria' WHERE id = $1`, [loja]);
    expect(ruim && ruim.code).toBe('23514');
    const ruim2 = await erroDoBanco(`UPDATE companies SET segment_suggested = 'xpto' WHERE id = $1`, [loja]);
    expect(ruim2 && ruim2.code).toBe('23514');
  });

  test('os CHECKs de product_joia barram tipo, eixo, peso e garantia fora da faixa', async () => {
    const tentar = (col, valor) => erroDoBanco(
      `INSERT INTO product_joia (product_id, company_id, ${col}) VALUES ($1, $2, $3)`, [P.brinco, loja, valor]);
    expect((await tentar('tipo', 'relogio')).code).toBe('23514');
    expect((await tentar('grade_eixo', 'tamanho')).code).toBe('23514');
    expect((await tentar('peso_g', 0)).code).toBe('23514');
    expect((await tentar('garantia_banho_meses', 121)).code).toBe('23514');
    expect(await tentar('garantia_banho_meses', 0)).toBeNull();
    await q('DELETE FROM product_joia WHERE product_id = $1', [P.brinco]);
  });
});

const FICHA_ANEL = {
  tipo: 'semijoia', banho: 'Ouro 18k', pedra: 'Zircônia, sintética', acabamento: 'Dourado, polido',
  peso_g: '3,2', modelo: 'Solitário', fecho: '', colecao: 'Aurora, verão 26',
  garantia_banho_meses: 12, grade_eixo: 'aro',
};
const ANEL_GRAVADO = { ...FICHA_ANEL, peso_g: 3.2, fecho: null };

describe('1. ficha da peça', () => {
  test('sem ficha: { ficha: null }', async () => {
    const r = await request(app).get(`${base}/produtos/${P.anel}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ficha: null });
  });

  test('PUT grava e o GET devolve a ficha normalizada', async () => {
    const r = await request(app).put(`${base}/produtos/${P.anel}`).send(FICHA_ANEL);
    expect(r.status).toBe(200);
    expect(r.body.ficha).toEqual(ANEL_GRAVADO);
    const g = await request(app).get(`${base}/produtos/${P.anel}`);
    expect(g.body.ficha).toEqual(ANEL_GRAVADO);
    const linha = await um('SELECT company_id, atualizado_por, peso_g::text AS peso FROM product_joia WHERE product_id = $1', [P.anel]);
    expect(linha).toEqual({ company_id: loja, atualizado_por: donoId, peso: '3.20' });
  });

  test('o PUT troca a ficha inteira (campo ausente = vazio)', async () => {
    await request(app).put(`${base}/produtos/${P.colar}`).send({ tipo: 'semijoia', banho: 'Ródio', grade_eixo: 'comprimento' });
    const r = await request(app).put(`${base}/produtos/${P.colar}`).send({ tipo: 'semijoia', grade_eixo: 'comprimento' });
    expect(r.body.ficha.banho).toBeNull();
    expect(r.body.ficha.grade_eixo).toBe('comprimento');
  });

  test('400 com o rótulo do campo e nada gravado', async () => {
    const r = await request(app).put(`${base}/produtos/${P.anel}`).send({ ...FICHA_ANEL, peso_g: '-1' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Confira o campo Peso.', code: 'JOIA_CAMPO_INVALIDO' });
    expect((await um('SELECT banho FROM product_joia WHERE product_id = $1', [P.anel])).banho).toBe('Ouro 18k');
  });

  test('PUT {} (e tudo em branco) responde 400 e não apaga nada', async () => {
    const vazio = await request(app).put(`${base}/produtos/${P.anel}`).send({});
    expect(vazio.status).toBe(400);
    expect(vazio.body.code).toBe('JOIA_INVALIDO');
    const semTipo = await request(app).put(`${base}/produtos/${P.anel}`);
    expect(semTipo.status).toBe(400);
    const branco = await request(app).put(`${base}/produtos/${P.anel}`).send({ banho: '', pedra: '  ' });
    expect(branco.status).toBe(400);
    expect((await um('SELECT tipo FROM product_joia WHERE product_id = $1', [P.anel])).tipo).toBe('semijoia');
  });

  test('limpar: true apaga a linha', async () => {
    await request(app).put(`${base}/produtos/${P.brinco}`).send({ tipo: 'bijuteria' });
    const r = await request(app).put(`${base}/produtos/${P.brinco}`).send({ limpar: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ficha: null });
    expect(await um('SELECT count(*)::int AS n FROM product_joia WHERE product_id = $1', [P.brinco])).toEqual({ n: 0 });
  });

  test('produto compartilhado da filial: a matriz vê e grava; a ficha é da dona do produto', async () => {
    const r = await request(app).put(`${base}/produtos/${P.daFilial}`).send({ tipo: 'semijoia', grade_eixo: 'comprimento', banho: 'Ouro 18k' });
    expect(r.status).toBe(200);
    expect((await um('SELECT company_id FROM product_joia WHERE product_id = $1', [P.daFilial])).company_id).toBe(filial);
    const g = await request(app).get(`/companies/${filial}/joia/produtos/${P.daFilial}`);
    expect(g.body.ficha.grade_eixo).toBe('comprimento');
  });

  test('produto que a loja não vê (não compartilhado, outro dono) e id quebrado: 404', async () => {
    for (const pid of [P.soDaFilial, P.alheio, 'nao-e-uuid']) {
      const g = await request(app).get(`${base}/produtos/${pid}`);
      expect(g.status).toBe(404);
      expect(g.body).toEqual({ error: 'Produto não encontrado.', code: 'PRODUTO_NAO_ENCONTRADO' });
      const p = await request(app).put(`${base}/produtos/${pid}`).send({ tipo: 'joia' });
      expect(p.status).toBe(404);
    }
    expect(await um('SELECT count(*)::int AS n FROM product_joia WHERE product_id = ANY($1)', [[P.soDaFilial, P.alheio]])).toEqual({ n: 0 });
  });

  test('apagar o produto leva a ficha junto (ON DELETE CASCADE)', async () => {
    const id = (await um(`INSERT INTO products (company_id, name, price, unit) VALUES ($1, 'Peça descartável', 10, 'un') RETURNING id`, [loja])).id;
    await request(app).put(`${base}/produtos/${id}`).send({ tipo: 'joia' });
    await q('DELETE FROM products WHERE id = $1', [id]);
    expect(await um('SELECT count(*)::int AS n FROM product_joia WHERE product_id = $1', [id])).toEqual({ n: 0 });
  });
});

describe('2. acesso', () => {
  test('"estoque só consulta" lê e não grava', async () => {
    const g = await request(app).get(`${base}/produtos/${P.anel}`).set('x-quem', 'consulta');
    expect(g.status).toBe(200);
    expect(g.body.ficha.tipo).toBe('semijoia');
    const p = await request(app).put(`${base}/produtos/${P.anel}`).set('x-quem', 'consulta').send({ tipo: 'joia' });
    expect(p.status).toBe(403);
    expect(p.body.code).toBe('ESTOQUE_SO_CONSULTA');
  });

  test('membro sem a chave estoque não grava a ficha; com ela grava', async () => {
    const p = await request(app).put(`${base}/produtos/${P.anel}`).set('x-quem', 'semEstoque').send(FICHA_ANEL);
    expect(p.status).toBe(403);
    expect(p.body).toEqual({ error: 'Seu acesso não permite mexer no estoque.', code: 'JOIA_SEM_PERMISSAO' });
    const ok = await request(app).put(`${base}/produtos/${P.anel}`).set('x-quem', 'vendedora').send(FICHA_ANEL);
    expect(ok.status).toBe(200);
  });
});
