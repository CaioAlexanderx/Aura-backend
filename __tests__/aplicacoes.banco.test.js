// ============================================================
// AURA. — Em que carro a peca serve (Mecanica fase 2, migrations 523 e
// 524) — Postgres real
//
//   1. catalogo e "Outra montadora" (Aura + grupo; apelido acha a da Aura)
//   2. ficha da peca: PUT/GET, chave ausente mantem, linhas iguais ficam
//      com o id, conflito do "qualquer carro", modelo criado no PUT e
//      reaproveitado pela filial; peca de outro dono e privada da filial 404
//   3. modelo repetido no grupo (duas filiais criaram "Gol"): o indice e o
//      catalogo juntam por (montadora, chave)
//   4. indice da loja e de todas as lojas (/me)
//   5. "pecas para este carro" e "serve neste carro?" por id e por texto
//   6. planilha: so acrescenta, ja_tinha, puladas com motivo, codigo similar
//      acha a peca; desfazer apaga so o lote (lote misto e linhas que ja
//      existiam); 5.000 linhas numa transacao
//   7. acesso: "so consulta" le e nao grava; DELETE do produto apaga em cascata
//
// Mesmo arranjo de olfativo.banco.test.js: tudo numa transacao revertida no
// afterAll; uma fila so para as consultas, cada uma num SAVEPOINT; o BEGIN
// das rotas vira SAVEPOINT (kits.banco.test.js).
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

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(180000);

let pool;
let client;
let app;

const donoId = uuid();
const outroDonoId = uuid();
const consultaId = uuid();
const loja = uuid();
const filial = uuid();
const alheia = uuid();
const base = `/companies/${loja}/aplicacoes`;
const baseFilial = `/companies/${filial}/aplicacoes`;
const P = {};
const M = {};

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

const QUEM = {
  dono: () => ({ user: { id: donoId, role: 'client' }, companyRole: 'owner' }),
  outro: () => ({ user: { id: outroDonoId, role: 'client' }, companyRole: 'owner' }),
  consulta: () => ({ user: { id: consultaId, role: 'client' }, companyRole: 'member' }),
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
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => enfileirar(() => {
      const texto = typeof sql === 'string' ? sql : (sql && sql.text) || '';
      const s = texto.trim().toUpperCase();
      if (s === 'BEGIN') { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT') return client.query(`RELEASE SAVEPOINT rota_${sp}`);
      if (s === 'ROLLBACK') return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`);
      return client.query(sql, params);
    }),
    release: () => {},
  }));

  for (const [id, nome] of [[donoId, 'Dono'], [outroDonoId, 'Outro'], [consultaId, 'Consulta']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`,
      [id, `fixture-${id}@example.test`, `Fixture ${nome}`]);
  }
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment)
           VALUES ($1, $2, 'Fixture Autopecas LTDA', 'Matriz', 'essencial', 'mecanica')`, [loja, donoId]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, billing_owner_company_id)
           VALUES ($1, $2, 'Fixture Filial LTDA', 'Filial', 'essencial', 'mecanica', $3)`, [filial, donoId, loja]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan)
           VALUES ($1, $2, 'Fixture Alheia LTDA', 'Alheia', 'essencial')`, [alheia, outroDonoId]);
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions) VALUES
           ($1, $2, 'employee', '{"estoque": true, "estoque_consulta": true}'::jsonb)`, [loja, consultaId]);

  const novo = async (company, nome, sku, extra = {}) => (await um(
    `INSERT INTO products (company_id, name, sku, brand, price, cost_price, stock_qty, unit, is_active, is_group_shared)
     VALUES ($1, $2, $3, $4, 100, 50, 5, 'un', $5, $6) RETURNING id`,
    [company, nome, sku, extra.marca || null, extra.ativo !== false, extra.compartilhado === true])).id;
  P.pastilha = await novo(loja, 'Pastilha de freio dianteira', 'FM-1042', { marca: 'Freiomax' });
  P.disco = await novo(loja, 'Disco de freio dianteiro', 'FM-3310', { marca: 'Freiomax' });
  P.aditivo = await novo(loja, 'Aditivo de radiador', 'AD-01');
  P.parado = await novo(loja, 'Peca arquivada', 'PA-01', { ativo: false });
  P.filtro = await novo(filial, 'Filtro de oleo', 'FP-077', { compartilhado: true, marca: 'Filtra+' });
  P.soFilial = await novo(filial, 'Correia so da filial', 'RT-5581');
  P.alheio = await novo(alheia, 'Peca de outro dono', 'XX-1');

  for (const [k, chave] of [['vw', 'volkswagen'], ['fiat', 'fiat'], ['gm', 'chevrolet']]) {
    M[k] = (await um(`SELECT id FROM montadoras WHERE company_id IS NULL AND chave = $1`, [chave])).id;
  }

  app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, res, next) => {
    const quem = (QUEM[req.headers['x-quem']] || QUEM.dono)();
    req.user = quem.user;
    req.companyRole = quem.companyRole;
    next();
  });
  const { somenteLeituraEmConsulta, semCustoEmConsulta } = require('../src/middleware/estoqueSoConsulta');
  const rotas = require('../src/routes/aplicacoes');
  app.use('/companies/:id/aplicacoes', somenteLeituraEmConsulta);
  app.use('/companies/:id/aplicacoes', semCustoEmConsulta());
  app.use('/companies/:id/aplicacoes', rotas.companyRouter);
  app.use('/me', rotas.meRouter);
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

const GOL = () => ({ montadora_id: M.vw, modelo_nome: 'Gol', ano_de: 2009, ano_ate: 2016, motores: ['1.0', '1.6'] });
const VOYAGE = () => ({ montadora_id: M.vw, modelo_nome: 'Voyage', ano_de: 2009, ano_ate: 2016, motores: ['1.0', '1.6'] });

describe('1. catalogo e outra montadora', () => {
  test('a lista da Aura aparece para qualquer loja', async () => {
    const r = await request(app).get(`${base}/catalogo`);
    expect(r.status).toBe(200);
    const vw = r.body.montadoras.find((m) => m.chave === 'volkswagen');
    expect(vw).toEqual({ id: M.vw, nome: 'Volkswagen', chave: 'volkswagen', apelidos: ['vw'], da_loja: false });
  });

  test('"Outra montadora": cria na loja, acha de novo pela chave, apelido acha a da Aura', async () => {
    const r1 = await request(app).post(`${base}/montadoras`).send({ nome: 'Agrale' });
    expect(r1.status).toBe(201);
    expect(r1.body.montadora).toMatchObject({ nome: 'Agrale', chave: 'agrale', da_loja: true });
    const r2 = await request(app).post(`${base}/montadoras`).send({ nome: ' AGRALE ' });
    expect(r2.status).toBe(200);
    expect(r2.body.montadora.id).toBe(r1.body.montadora.id);
    const r3 = await request(app).post(`${base}/montadoras`).send({ nome: 'VW' });
    expect(r3.status).toBe(200);
    expect(r3.body.montadora.id).toBe(M.vw);
    // a filial ve; outro dono nao
    const f = await request(app).get(`${baseFilial}/catalogo`);
    expect(f.body.montadoras.some((m) => m.chave === 'agrale')).toBe(true);
    const a = await request(app).get(`/companies/${alheia}/aplicacoes/catalogo`).set('x-quem', 'outro');
    expect(a.body.montadoras.some((m) => m.chave === 'agrale')).toBe(false);
    const vazio = await request(app).post(`${base}/montadoras`).send({ nome: '  ' });
    expect(vazio.status).toBe(400);
  });
});

describe('2. ficha da peca', () => {
  test('sem nada: ficha vazia', async () => {
    const r = await request(app).get(`${base}/produtos/${P.disco}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ qualquer_carro: false, aplicacoes: [], codigos: { original: [], similares: [] } });
  });

  test('PUT grava aplicacoes e codigos; o GET devolve igual; modelo nasce na loja', async () => {
    const r = await request(app).put(`${base}/produtos/${P.pastilha}`).send({
      aplicacoes: [GOL(), VOYAGE()],
      codigos: { original: ['5U0 698 151'], similares: ['TF-220', 'N-1368'] },
    });
    expect(r.status).toBe(200);
    expect(r.body.qualquer_carro).toBe(false);
    expect(r.body.aplicacoes.map((x) => [x.montadora.nome, x.modelo.nome, x.ano_de, x.ano_ate, x.motores]))
      .toEqual([['Volkswagen', 'Gol', 2009, 2016, ['1.0', '1.6']], ['Volkswagen', 'Voyage', 2009, 2016, ['1.0', '1.6']]]);
    expect(r.body.codigos).toEqual({ original: ['5U0 698 151'], similares: ['TF-220', 'N-1368'] });
    const g = await request(app).get(`${base}/produtos/${P.pastilha}`);
    expect(g.body).toEqual(r.body);
    const mo = await um(`SELECT company_id FROM veiculo_modelos WHERE montadora_id = $1 AND chave = 'gol'`, [M.vw]);
    expect(mo.company_id).toBe(loja);
    const linha = await um(`SELECT company_id, criado_por FROM peca_aplicacoes WHERE product_id = $1 LIMIT 1`, [P.pastilha]);
    expect(linha).toEqual({ company_id: loja, criado_por: donoId });
  });

  test('chave ausente mantem; linha igual fica com o mesmo id', async () => {
    const antes = (await request(app).get(`${base}/produtos/${P.pastilha}`)).body;
    const r = await request(app).put(`${base}/produtos/${P.pastilha}`).send({ codigos: { original: ['5U0 698 151'] } });
    expect(r.body.aplicacoes).toEqual(antes.aplicacoes);
    expect(r.body.codigos).toEqual({ original: ['5U0 698 151'], similares: [] });
    const golId = antes.aplicacoes[0].id;
    const r2 = await request(app).put(`${base}/produtos/${P.pastilha}`).send({
      aplicacoes: [{ ...GOL(), modelo_id: antes.aplicacoes[0].modelo.id, modelo_nome: undefined },
        { montadora_id: M.vw, modelo_nome: 'Fox', ano_de: 2004, ano_ate: 2014, motores: ['1.0', '1.6'] }],
    });
    expect(r2.status).toBe(200);
    expect(r2.body.aplicacoes.map((x) => x.modelo.nome)).toEqual(['Fox', 'Gol']);
    expect(r2.body.aplicacoes.find((x) => x.modelo.nome === 'Gol').id).toBe(golId);
  });

  test('"serve em qualquer carro" com veiculos na lista = 400; sozinho grava', async () => {
    const r = await request(app).put(`${base}/produtos/${P.pastilha}`).send({ qualquer_carro: true });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('APLICACAO_CONFLITO');
    const ok = await request(app).put(`${base}/produtos/${P.aditivo}`).send({ qualquer_carro: true, aplicacoes: [] });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ qualquer_carro: true, aplicacoes: [] });
    const de2 = await request(app).put(`${base}/produtos/${P.aditivo}`).send({ qualquer_carro: true });
    expect(de2.status).toBe(200);
    expect((await um(`SELECT count(*)::int n FROM peca_aplicacoes WHERE product_id = $1`, [P.aditivo])).n).toBe(1);
  });

  test('validacao: ano invertido, montadora de outro dono, modelo de outra montadora', async () => {
    const r1 = await request(app).put(`${base}/produtos/${P.disco}`).send({ aplicacoes: [{ montadora_id: M.vw, ano_de: 2016, ano_ate: 2009 }] });
    expect(r1.status).toBe(400);
    const deFora = (await request(app).post(`/companies/${alheia}/aplicacoes/montadoras`).set('x-quem', 'outro').send({ nome: 'Marca Fixture' })).body.montadora;
    const r2 = await request(app).put(`${base}/produtos/${P.disco}`).send({ aplicacoes: [{ montadora_id: deFora.id }] });
    expect(r2.status).toBe(400);
    expect(r2.body.error).toBe('Montadora não encontrada.');
    const gol = await um(`SELECT id FROM veiculo_modelos WHERE chave = 'gol' AND company_id = $1`, [loja]);
    const r3 = await request(app).put(`${base}/produtos/${P.disco}`).send({ aplicacoes: [{ montadora_id: M.fiat, modelo_id: gol.id }] });
    expect(r3.status).toBe(400);
  });

  test('filial grava na peca compartilhada e reaproveita o "Gol" da matriz', async () => {
    const r = await request(app).put(`${baseFilial}/produtos/${P.filtro}`).send({ aplicacoes: [{ montadora_id: M.vw, modelo_nome: 'GOL', motores: [] }] });
    expect(r.status).toBe(200);
    const n = await um(`SELECT count(*)::int n FROM veiculo_modelos WHERE montadora_id = $1 AND chave = 'gol'
                         AND company_id IN ($2, $3)`, [M.vw, loja, filial]);
    expect(n.n).toBe(1);
    expect((await um(`SELECT company_id FROM peca_aplicacoes WHERE product_id = $1`, [P.filtro])).company_id).toBe(filial);
    // a matriz ve e edita a compartilhada da filial
    const m = await request(app).get(`${base}/produtos/${P.filtro}`);
    expect(m.body.aplicacoes).toHaveLength(1);
  });

  test('404: peca de outro dono, privada da filial, id quebrado', async () => {
    expect((await request(app).get(`${base}/produtos/${P.alheio}`)).status).toBe(404);
    expect((await request(app).get(`${base}/produtos/${P.soFilial}`)).status).toBe(404);
    expect((await request(app).put(`${base}/produtos/${P.alheio}`).send({ qualquer_carro: true })).status).toBe(404);
    expect((await request(app).get(`${base}/produtos/nao-e-id`)).status).toBe(404);
  });
});

describe('3. modelo repetido no grupo', () => {
  test('duas filiais com "Gol": catalogo e indice mostram um so; PUT com o id da filial funciona', async () => {
    // a corrida: a filial criou o seu "Gol" ao mesmo tempo (UNIQUE e por empresa)
    const dup = await um(`INSERT INTO veiculo_modelos (company_id, montadora_id, nome, chave, criado_em)
                          VALUES ($1, $2, 'Gol', 'gol', now() + interval '1 second') RETURNING id`, [filial, M.vw]);
    await request(app).put(`${baseFilial}/produtos/${P.soFilial}`).send({ aplicacoes: [{ montadora_id: M.vw, modelo_id: dup.id, ano_de: 2013, ano_ate: 2016 }] });
    const cat = await request(app).get(`${base}/catalogo`);
    expect(cat.body.modelos.filter((x) => x.chave === 'gol' && x.montadora_id === M.vw)).toHaveLength(1);
    const idx = (await request(app).get(`/me/aplicacoes/indice`)).body;
    const gols = idx.modelos.filter((x) => x[1] === 'gol');
    expect(gols).toHaveLength(1);
    const moi = idx.modelos.indexOf(gols[0]);
    const daFilial = idx.pecas.find((p) => p[0] === P.soFilial);
    const daMatriz = idx.pecas.find((p) => p[0] === P.pastilha);
    expect(daFilial[2][0][1]).toBe(moi);
    expect(daMatriz[2].some((ap) => ap[1] === moi)).toBe(true);
    // "pecas para este carro" na filial acha pelos dois "Gol" (o dela e o da matriz)
    const pecas = await request(app).get(`/companies/${filial}/aplicacoes/pecas`).query({ montadora: 'vw', modelo: 'gol', ano: 2015 });
    expect(pecas.body.pecas.map((p) => p.product_id).sort()).toEqual([P.filtro, P.soFilial].sort());
  });
});

describe('4. indice', () => {
  test('a loja ve as suas e as compartilhadas do grupo; nao a privada da filial nem a arquivada', async () => {
    await q(`INSERT INTO peca_aplicacoes (company_id, product_id, montadora_id) VALUES ($1, $2, $3)`, [loja, P.parado, M.vw]);
    const r = await request(app).get(`${base}/indice`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ versao: 1, completo: true });
    const ids = r.body.pecas.map((p) => p[0]);
    expect(ids).toEqual(expect.arrayContaining([P.pastilha, P.aditivo, P.filtro]));
    expect(ids).not.toContain(P.soFilial);
    expect(ids).not.toContain(P.parado);
    const aditivo = r.body.pecas.find((p) => p[0] === P.aditivo);
    expect(aditivo[1]).toBe(1);
    const pastilha = r.body.pecas.find((p) => p[0] === P.pastilha);
    expect(pastilha[3]).toEqual(['5U0 698 151']);
    const mi = r.body.montadoras.findIndex((m) => m.id === M.vw);
    expect(pastilha[2]).toEqual(expect.arrayContaining([[mi, expect.any(Number), 2009, 2016, '1.0 1.6']]));
    expect(r.body.total_aplicacoes).toBe(r.body.pecas.reduce((s, p) => s + p[2].length + p[1], 0));
  });

  test('outro dono nao ve nada da loja', async () => {
    const r = await request(app).get(`/companies/${alheia}/aplicacoes/indice`).set('x-quem', 'outro');
    expect(r.body.pecas).toEqual([]);
    const me = await request(app).get('/me/aplicacoes/indice').set('x-quem', 'outro');
    expect(me.body.pecas).toEqual([]);
  });

  test('por montadora: so as aplicacoes daquela montadora', async () => {
    const r = await request(app).get(`${base}/indice`).query({ montadora_id: M.fiat });
    expect(r.body.pecas.every((p) => p[2].length === 0 || p[2].every((ap) => r.body.montadoras[ap[0]].id === M.fiat))).toBe(true);
    expect((await request(app).get(`${base}/indice`).query({ montadora_id: 'x' })).status).toBe(400);
  });

  test('gzip quando o navegador aceita e o corpo passa de 32 KB', async () => {
    const r = await request(app).get(`${base}/indice`).set('Accept-Encoding', 'gzip');
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBeUndefined(); // corpo pequeno vai cru
  });
});

describe('5. pecas para este carro e serve', () => {
  test('por texto e apelido: marcadas primeiro, depois as de qualquer carro', async () => {
    const r = await request(app).get(`${base}/pecas`).query({ montadora: 'VW', modelo: 'gol', ano: 2015, motor: '1.6' });
    expect(r.status).toBe(200);
    expect(r.body.carro).toMatchObject({ montadora_id: M.vw, montadora: 'Volkswagen', modelo_chave: 'gol', ano: 2015, motor: '1.6' });
    const ids = r.body.pecas.map((p) => [p.product_id, p.como]);
    expect(ids).toEqual([[P.filtro, 'marcada'], [P.pastilha, 'marcada'], [P.aditivo, 'qualquer_carro']]);
    expect(ids).not.toContainEqual([P.soFilial, 'marcada']); // privada da filial
    expect(r.body.pecas[1]).toMatchObject({ nome: 'Pastilha de freio dianteira', marca: 'Freiomax', codigo: 'FM-1042', estoque: 5, preco: 100 });
  });

  test('ano fora tira a pastilha; montadora que nao existe devolve vazio', async () => {
    const r = await request(app).get(`${base}/pecas`).query({ montadora_id: M.vw, modelo: 'Gol', ano: 2020 });
    expect(r.body.pecas.map((p) => p.product_id)).not.toContain(P.pastilha);
    const n = await request(app).get(`${base}/pecas`).query({ montadora: 'Marca que nao existe' });
    expect(n.body).toEqual({ carro: null, pecas: [] });
    expect((await request(app).get(`${base}/pecas`)).status).toBe(400);
  });

  test('serve: serve, nao marcada com aviso, sem marcacao, qualquer carro, 404', async () => {
    const s = (query) => request(app).get(`${base}/serve`).query(query);
    expect((await s({ product_id: P.pastilha, montadora: 'vw', modelo: 'gol', ano: 2015 })).body).toEqual({ resultado: 'serve', aviso: null });
    expect((await s({ product_id: P.pastilha, montadora: 'vw', modelo: 'gol', ano: 2020 })).body)
      .toEqual({ resultado: 'nao_marcada', aviso: 'Esta peça não está marcada para Gol 2020. Confira antes de aplicar.' });
    expect((await s({ product_id: P.disco, montadora: 'fiat', modelo: 'uno' })).body)
      .toEqual({ resultado: 'sem_marcacao', aviso: 'Esta peça ainda não tem veículo ligado.' });
    expect((await s({ product_id: P.aditivo, montadora_id: M.fiat })).body).toEqual({ resultado: 'qualquer_carro', aviso: null });
    expect((await s({ product_id: P.alheio, montadora: 'vw' })).status).toBe(404);
  });
});

describe('6. planilha', () => {
  let lote;
  test('so acrescenta: ja_tinha, repetida na planilha, puladas com motivo, similar acha a peca', async () => {
    const r = await request(app).post(`${base}/importar`).send({
      linhas: [
        { linha: 2, codigo: 'fm-1042', montadora: 'Volkswagen', modelo: 'Gol', ano_de: '2009', ano_ate: '2016', motor: '1.0 · 1.6' }, // ja existe
        { linha: 3, codigo: 'FM-1042', montadora: 'Fiat', modelo: 'Palio', ano_de: '2010', ano_ate: '2017', motor: '' },
        { linha: 4, codigo: 'FM 1042', montadora: 'fiat', modelo: 'palio', ano_de: 2010, ano_ate: 2017, motor: '' }, // repetida
        { linha: 5, codigo: 'FM-3310', montadora: 'GM', modelo: 'Onix', ano_de: '2013', ano_ate: '', motor: '1.0' },
        { linha: 6, codigo: '5u0698151', montadora: 'VW', modelo: 'Polo', ano_de: '2003', ano_ate: '2014', motor: '1.6' }, // codigo original
        { linha: 7, codigo: 'FP-077', montadora: 'Volkswagen', modelo: 'Up', ano_de: '2014', ano_ate: '2017', motor: '1.0' }, // da filial, compartilhada
        { linha: 8, codigo: 'NAO-EXISTE', montadora: 'Fiat', modelo: 'Uno' },
        { linha: 9, codigo: 'FM-3310', montadora: 'Montadora Fixture', modelo: 'X' },
        { linha: 10, codigo: 'FM-3310', montadora: 'Fiat', modelo: 'Uno', ano_de: '15' },
        { linha: 11, codigo: 'RT-5581', montadora: 'Fiat', modelo: 'Uno' }, // privada da filial: a matriz nao ve
        { linha: 12, codigo: 'FM-3310', montadora: 'Fiat', modelo: 'Uno', motor: 'turbo' },
      ],
    });
    expect(r.status).toBe(200);
    lote = r.body.batch_id;
    expect(r.body).toMatchObject({ gravadas: 4, pecas: 3, ja_tinha: 2 });
    expect(r.body.puladas).toEqual([
      { linha: 8, motivo: 'Peça não encontrada pelo código' },
      { linha: 9, motivo: 'Montadora não reconhecida' },
      { linha: 10, motivo: 'Ano inválido' },
      { linha: 11, motivo: 'Peça não encontrada pelo código' },
      { linha: 12, motivo: 'Motor não reconhecido' },
    ]);
    const filtro = await um(`SELECT a.company_id, a.import_batch_id FROM peca_aplicacoes a JOIN veiculo_modelos mo ON mo.id = a.modelo_id
                             WHERE a.product_id = $1 AND mo.chave = 'up'`, [P.filtro]);
    expect(filtro).toEqual({ company_id: filial, import_batch_id: lote });
  });

  test('PUT depois da planilha mantem a linha importada (com o lote)', async () => {
    const f = (await request(app).get(`${base}/produtos/${P.disco}`)).body;
    const r = await request(app).put(`${base}/produtos/${P.disco}`).send({
      aplicacoes: [...f.aplicacoes.map((x) => ({ montadora_id: x.montadora.id, modelo_id: x.modelo && x.modelo.id, ano_de: x.ano_de, ano_ate: x.ano_ate, motores: x.motores })),
        { montadora_id: M.fiat, modelo_nome: 'Strada' }],
    });
    expect(r.status).toBe(200);
    expect(r.body.aplicacoes.find((x) => x.modelo.nome === 'Onix').id).toBe(f.aplicacoes[0].id);
  });

  test('desfazer apaga so o lote (lote misto: matriz e filial), nada que ja existia', async () => {
    const antes = await um(`SELECT count(*)::int n FROM peca_aplicacoes WHERE import_batch_id = $1`, [lote]);
    expect(antes.n).toBe(4);
    const r = await request(app).delete(`${base}/importacoes/${lote}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ apagadas: 4 });
    const pastilha = (await request(app).get(`${base}/produtos/${P.pastilha}`)).body;
    expect(pastilha.aplicacoes.map((x) => x.modelo.nome)).toEqual(['Fox', 'Gol']); // as do PUT ficaram
    const disco = (await request(app).get(`${base}/produtos/${P.disco}`)).body;
    expect(disco.aplicacoes.map((x) => x.modelo.nome)).toEqual(['Strada']);
    expect((await request(app).get(`${baseFilial}/produtos/${P.filtro}`)).body.aplicacoes.map((x) => x.modelo.nome)).toEqual(['Gol']);
    expect((await request(app).delete(`${base}/importacoes/${lote}`)).body).toEqual({ apagadas: 0 });
    // outro dono nao desfaz o lote de ninguem
    expect((await request(app).delete(`/companies/${alheia}/aplicacoes/importacoes/${lote}`).set('x-quem', 'outro')).body).toEqual({ apagadas: 0 });
  });

  test('limites: vazia e acima de 5.000 linhas = 400', async () => {
    expect((await request(app).post(`${base}/importar`).send({ linhas: [] })).status).toBe(400);
    const r = await request(app).post(`${base}/importar`).send({ linhas: new Array(5001).fill({ codigo: 'x', montadora: 'fiat' }) });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('No máximo 5000 linhas por vez.');
  });

  test('5.000 linhas numa transacao, insercao em lote', async () => {
    await q(`INSERT INTO products (company_id, name, sku, price, unit, is_active)
             SELECT $1, 'Peca lote ' || g, 'LT-' || g, 10, 'un', true FROM generate_series(1, 1000) g`, [loja]);
    const linhas = [];
    for (let i = 0; i < 5000; i += 1) {
      linhas.push({ linha: i + 2, codigo: `LT-${(i % 1000) + 1}`, montadora: i % 2 ? 'Fiat' : 'VW', modelo: `Modelo ${i % 37}`, ano_de: 2000 + (i % 10), ano_ate: 2010 + (i % 10), motor: '1.0' });
    }
    const t0 = Date.now();
    const r = await request(app).post(`${base}/importar`).send({ linhas });
    const ms = Date.now() - t0;
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ gravadas: 5000, ja_tinha: 0, pecas: 1000 });
    expect(r.body.puladas).toEqual([]);
    // eslint-disable-next-line no-console
    console.log(`[aplicacoes] planilha de 5000 linhas: ${ms} ms (gravadas ${r.body.gravadas})`);
    // indice grande sai em gzip quando o navegador aceita
    const idx = await request(app).get(`${base}/indice`).set('Accept-Encoding', 'gzip');
    expect(idx.headers['content-encoding']).toBe('gzip');
    expect(idx.body.pecas.length).toBeGreaterThanOrEqual(1000);
    const cru = await request(app).get(`${base}/indice`).set('Accept-Encoding', 'identity');
    expect(cru.headers['content-encoding']).toBeUndefined();
    const desf = await request(app).delete(`${base}/importacoes/${r.body.batch_id}`);
    expect(desf.body.apagadas).toBe(r.body.gravadas);
  });
});

describe('7. acesso e cascata', () => {
  test('"so consulta" le e nao grava', async () => {
    expect((await request(app).get(`${base}/produtos/${P.pastilha}`).set('x-quem', 'consulta')).status).toBe(200);
    expect((await request(app).get(`${base}/indice`).set('x-quem', 'consulta')).status).toBe(200);
    expect((await request(app).put(`${base}/produtos/${P.pastilha}`).set('x-quem', 'consulta').send({ qualquer_carro: false })).status).toBe(403);
    expect((await request(app).post(`${base}/importar`).set('x-quem', 'consulta').send({ linhas: [{}] })).status).toBe(403);
  });

  test('DELETE do produto apaga as aplicacoes e os codigos', async () => {
    await q(`DELETE FROM products WHERE id = $1`, [P.pastilha]);
    expect((await um(`SELECT count(*)::int n FROM peca_aplicacoes WHERE product_id = $1`, [P.pastilha])).n).toBe(0);
    expect((await um(`SELECT count(*)::int n FROM peca_codigos WHERE product_id = $1`, [P.pastilha])).n).toBe(0);
  });
});

describe('8. revisao be#1272', () => {
  test('1. so consulta sem pdv: /pecas, /indice e /serve sem preco nem custo; private.js monta semCustoEmConsulta', async () => {
    const fonte = require('fs').readFileSync(require('path').join(__dirname, '../src/routes/private.js'), 'utf8');
    const i1 = fonte.indexOf("router.use('/aplicacoes', somenteLeituraEmConsulta);");
    const i2 = fonte.indexOf("router.use('/aplicacoes', semCustoEmConsulta());");
    const i3 = fonte.indexOf("router.use('/aplicacoes', require('./aplicacoes').companyRouter);");
    expect(i1).toBeGreaterThan(0);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    const temDinheiro = (corpo) => /"(preco|price|custo|cost_price|cost)"/.test(JSON.stringify(corpo));
    const pecas = await request(app).get(`${base}/pecas`).set('x-quem', 'consulta').query({ montadora: 'vw', modelo: 'gol', ano: 2015 });
    expect(pecas.status).toBe(200);
    expect(pecas.body.pecas.length).toBeGreaterThan(0);
    expect(temDinheiro(pecas.body)).toBe(false);
    const dono = await request(app).get(`${base}/pecas`).query({ montadora: 'vw', modelo: 'gol', ano: 2015 });
    expect(dono.body.pecas[0].preco).toBe(100);
    const idx = await request(app).get(`${base}/indice`).set('x-quem', 'consulta');
    expect(idx.status).toBe(200);
    expect(temDinheiro(idx.body)).toBe(false);
    const sv = await request(app).get(`${base}/serve`).set('x-quem', 'consulta').query({ product_id: P.filtro, montadora: 'vw', modelo: 'gol' });
    expect(sv.status).toBe(200);
    expect(temDinheiro(sv.body)).toBe(false);
  });

  test('2. planilha respeita 300 veiculos por peca (os que ja tinha + os do lote)', async () => {
    const pid = (await um(`INSERT INTO products (company_id, name, sku, price, unit, is_active) VALUES ($1, 'Peca teto', 'TETO-300', 10, 'un', true) RETURNING id`, [loja])).id;
    await q(`INSERT INTO peca_aplicacoes (company_id, product_id, montadora_id, ano_de) SELECT $1, $2, $3, 1990 + g FROM generate_series(1, 5) g`, [loja, pid, M.fiat]);
    const linhas = [];
    for (let i = 0; i < 300; i += 1) linhas.push({ linha: i + 2, codigo: 'TETO-300', montadora: 'VW', modelo: `Teto ${i}` });
    const r = await request(app).post(`${base}/importar`).send({ linhas });
    expect(r.status).toBe(200);
    expect(r.body.gravadas).toBe(295);
    expect(r.body.puladas).toHaveLength(5);
    expect(r.body.puladas[0]).toEqual({ linha: 297, motivo: 'A peça já tem 300 veículos' });
    expect((await um(`SELECT count(*)::int n FROM peca_aplicacoes WHERE product_id = $1`, [pid])).n).toBe(300);
    // So os modelos das linhas gravadas nascem.
    expect((await um(`SELECT count(*)::int n FROM veiculo_modelos WHERE chave LIKE 'teto %'`)).n).toBe(295);
    // A ficha continua gravavel depois da planilha.
    const ficha = await request(app).get(`${base}/produtos/${pid}`);
    const corpo = { aplicacoes: ficha.body.aplicacoes.map((a) => ({ montadora_id: a.montadora.id, modelo_id: a.modelo ? a.modelo.id : null, ano_de: a.ano_de, ano_ate: a.ano_ate, motores: a.motores })) };
    expect((await request(app).put(`${base}/produtos/${pid}`).send(corpo)).status).toBe(200);
  });

  test('3. apelidos sem hifen: "mercedes benz" e "harley davidson"', async () => {
    const r = await request(app).get(`${base}/catalogo`);
    const ap = (chave) => r.body.montadoras.find((m) => m.chave === chave).apelidos;
    expect(ap('mercedes-benz')).toContain('mercedes benz');
    expect(ap('harley-davidson')).toContain('harley davidson');
  });

  test('4. /indice com montadora_id que nao e uuid: 400, nunca 500', async () => {
    const r = await request(app).get(`${base}/indice`).query({ montadora_id: '-'.repeat(36) });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('APLICACAO_INVALIDA');
  });

  test('5. codigo com acento: SKU "Ção-1" e a planilha "cao 1" acham a mesma peca', async () => {
    const pid = (await um(`INSERT INTO products (company_id, name, sku, price, unit, is_active) VALUES ($1, 'Peca acento', 'Ção-1', 10, 'un', true) RETURNING id`, [loja])).id;
    const r = await request(app).post(`${base}/importar`).send({ linhas: [{ linha: 2, codigo: 'cao 1', montadora: 'Fiat', modelo: 'Uno' }] });
    expect(r.body).toMatchObject({ gravadas: 1, puladas: [] });
    expect((await um(`SELECT count(*)::int n FROM peca_aplicacoes WHERE product_id = $1`, [pid])).n).toBe(1);
  });

  test('6. modelo_id desconhecido ou de outro dono: lista vazia, nao a montadora inteira', async () => {
    const alheio = (await um(`INSERT INTO veiculo_modelos (company_id, montadora_id, nome, chave) VALUES ($1, $2, 'Gol', 'gol') RETURNING id`, [alheia, M.vw])).id;
    for (const modelo_id of [alheio, uuid(), 'nao-e-uuid']) {
      const r = await request(app).get(`${base}/pecas`).query({ montadora_id: M.vw, modelo_id });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ carro: null, pecas: [] });
    }
    const outraMontadora = (await um(`SELECT id FROM veiculo_modelos WHERE company_id = $1 AND chave = 'gol'`, [loja])).id;
    expect((await request(app).get(`${base}/pecas`).query({ montadora_id: M.fiat, modelo_id: outraMontadora })).body).toEqual({ carro: null, pecas: [] });
  });
});
