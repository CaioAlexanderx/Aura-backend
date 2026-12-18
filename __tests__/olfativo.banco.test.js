// ============================================================
// AURA. — Mapa olfativo e preferencias (Perfumaria fase 4, migration 518)
// — Postgres real
//
//   1. ficha do produto: PUT/GET, troca inteira, so limpar: true apaga
//      (corpo vazio e tudo em branco = 400, nada apagado), NUL nao da 500, 400 fora
//      da lista; produto compartilhado do grupo (visivel) grava na dona;
//      produto de outro dono e id quebrado = 404
//   2. lista do Caixa: so produtos ativos que a loja ve
//   3. acesso: "estoque so consulta" le e nao grava (403); membro sem a
//      chave estoque nao grava; membro comum grava
//   4. preferencias do cliente: PUT/GET, so limpar: true apaga, cliente de outra
//      loja do mesmo dono vale, de outro dono 404
//   5. "ja levou": soma por familia, sem cancelada e sem troca, lojas do dono
//
// Mesmo arranjo de kits.banco.test.js: tudo numa transacao revertida no
// afterAll; uma fila so para as consultas, cada uma num SAVEPOINT.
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

jest.setTimeout(120000);

let pool;
let client;
let app;

const donoId = uuid();
const outroDonoId = uuid();
const consultaId = uuid();
const semEstoqueId = uuid();
const vendedoraId = uuid();
const loja = uuid();      // matriz
const filial = uuid();    // mesma dona, grupo da matriz
const alheia = uuid();    // outro dono
const base = `/companies/${loja}/olfativo`;
const P = {};
const C = {};

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

// Quem pede: header x-quem (dono por padrao).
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
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment)
           VALUES ($1, $2, 'Fixture Perfumaria LTDA', 'Matriz', 'essencial', 'perfumaria')`, [loja, donoId]);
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
     VALUES ($1, $2, 100, 50, 5, 'un', $3, $4) RETURNING id`,
    [company, nome, extra.ativo !== false, extra.compartilhado === true])).id;
  P.noite = await novo(loja, 'Noite de Âmbar');
  P.brisa = await novo(loja, 'Brisa Cítrica');
  P.flor = await novo(loja, 'Flor do Cerrado');
  P.parado = await novo(loja, 'Linha parada', { ativo: false });
  P.daFilial = await novo(filial, 'Cedro & Sal', { compartilhado: true });
  P.soDaFilial = await novo(filial, 'Só da filial');
  P.alheio = await novo(alheia, 'De outro dono');

  const cliente = async (company, nome) => (await um(
    `INSERT INTO customers (company_id, name) VALUES ($1, $2) RETURNING id`, [company, nome])).id;
  C.marcos = await cliente(loja, 'Cliente Fixture Um');
  C.daFilial = await cliente(filial, 'Cliente Fixture Dois');
  C.alheio = await cliente(alheia, 'Cliente Fixture Tres');

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const quem = (QUEM[req.headers['x-quem']] || QUEM.dono)();
    req.user = quem.user;
    req.companyRole = quem.companyRole;
    next();
  });
  const { somenteLeituraEmConsulta } = require('../src/middleware/estoqueSoConsulta');
  app.use('/companies/:id/olfativo/produtos', somenteLeituraEmConsulta);
  app.use('/companies/:id/olfativo', require('../src/routes/olfativo'));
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

const FICHA_NOITE = {
  familia: 'amadeirado', notas_saida: ['Bergamota', 'pimenta'], notas_coracao: ['Lavanda', 'Gerânio'],
  notas_fundo: ['Âmbar', 'Cedro'], fixacao: 'longa', projecao: 'forte', ocasioes: ['noite', 'frio'], classificacao: 'masculino',
};

describe('1. ficha do produto', () => {
  test('sem ficha: { ficha: null }', async () => {
    const r = await request(app).get(`${base}/produtos/${P.noite}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ficha: null });
  });

  test('PUT grava e o GET devolve a ficha normalizada', async () => {
    const r = await request(app).put(`${base}/produtos/${P.noite}`).send(FICHA_NOITE);
    expect(r.status).toBe(200);
    expect(r.body.ficha).toEqual({ ...FICHA_NOITE, notas_saida: ['Bergamota', 'Pimenta'] });
    const g = await request(app).get(`${base}/produtos/${P.noite}`);
    expect(g.body.ficha).toEqual(r.body.ficha);
    const linha = await um('SELECT company_id, atualizado_por FROM product_olfativo WHERE product_id = $1', [P.noite]);
    expect(linha).toEqual({ company_id: loja, atualizado_por: donoId });
  });

  test('o PUT troca a ficha inteira (campo ausente = vazio)', async () => {
    await request(app).put(`${base}/produtos/${P.flor}`).send({ familia: 'floral', notas_coracao: ['Rosa'], classificacao: 'feminino' });
    const r = await request(app).put(`${base}/produtos/${P.flor}`).send({ familia: 'floral', classificacao: 'feminino' });
    expect(r.body.ficha.notas_coracao).toEqual([]);
  });

  test('PUT {} (e tudo em branco) responde 400 e nao apaga nada', async () => {
    await request(app).put(`${base}/produtos/${P.brisa}`).send({ familia: 'citrico' });
    const vazio = await request(app).put(`${base}/produtos/${P.brisa}`).send({});
    expect(vazio.status).toBe(400);
    expect(vazio.body).toEqual({
      error: 'Nada para gravar: mande ao menos um campo, ou limpar: true para apagar tudo.', code: 'OLFATIVO_INVALIDO',
    });
    // sem Content-Type: o corpo chega vazio
    const semTipo = await request(app).put(`${base}/produtos/${P.brisa}`);
    expect(semTipo.status).toBe(400);
    const branco = await request(app).put(`${base}/produtos/${P.brisa}`).send({ familia: '', notas_saida: [] });
    expect(branco.status).toBe(400);
    expect(branco.body.error).toBe('Tudo em branco apagaria o que está gravado. Para apagar, mande limpar: true.');
    expect((await um('SELECT familia FROM product_olfativo WHERE product_id = $1', [P.brisa])).familia).toBe('citrico');
  });

  test('NUL e outros caracteres de controle: grava limpo, sem 500', async () => {
    const r = await request(app).put(`${base}/produtos/${P.brisa}`).send({ familia: 'citrico', notas_saida: ['Li\u0000mão', 'Ver\u0007bena'] });
    expect(r.status).toBe(200);
    expect(r.body.ficha.notas_saida).toEqual(['Li mão', 'Ver bena']);
  });

  test('limpar: true apaga a linha', async () => {
    await request(app).put(`${base}/produtos/${P.brisa}`).send({ familia: 'citrico' });
    const r = await request(app).put(`${base}/produtos/${P.brisa}`).send({ limpar: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ficha: null });
    expect(await um('SELECT count(*)::int AS n FROM product_olfativo WHERE product_id = $1', [P.brisa])).toEqual({ n: 0 });
    // volta a ter ficha para a lista do Caixa
    await request(app).put(`${base}/produtos/${P.brisa}`).send({ familia: 'citrico', notas_saida: ['Limão'] });
  });

  test('fora da lista: 400 e nada gravado', async () => {
    const r = await request(app).put(`${base}/produtos/${P.noite}`).send({ ...FICHA_NOITE, familia: 'doce' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Família: escolha uma das opções.', code: 'OLFATIVO_INVALIDO' });
    expect((await um('SELECT familia FROM product_olfativo WHERE product_id = $1', [P.noite])).familia).toBe('amadeirado');
  });

  test('produto compartilhado da filial: a matriz ve e grava; a ficha e da dona do produto', async () => {
    const r = await request(app).put(`${base}/produtos/${P.daFilial}`).send({ familia: 'amadeirado', notas_fundo: ['Cedro', 'Sal'], projecao: 'media' });
    expect(r.status).toBe(200);
    expect((await um('SELECT company_id FROM product_olfativo WHERE product_id = $1', [P.daFilial])).company_id).toBe(filial);
    // a filial le a mesma ficha do proprio produto
    const g = await request(app).get(`/companies/${filial}/olfativo/produtos/${P.daFilial}`);
    expect(g.body.ficha.familia).toBe('amadeirado');
  });

  test('produto que a loja nao ve (nao compartilhado, outro dono) e id quebrado: 404', async () => {
    for (const pid of [P.soDaFilial, P.alheio, 'nao-e-uuid']) {
      const g = await request(app).get(`${base}/produtos/${pid}`);
      expect(g.status).toBe(404);
      expect(g.body.code).toBe('PRODUTO_NAO_ENCONTRADO');
      const p = await request(app).put(`${base}/produtos/${pid}`).send({ familia: 'floral' });
      expect(p.status).toBe(404);
    }
    expect(await um('SELECT count(*)::int AS n FROM product_olfativo WHERE product_id = ANY($1)', [[P.soDaFilial, P.alheio]])).toEqual({ n: 0 });
  });
});

describe('2. lista do Caixa', () => {
  test('so os ativos que a loja ve, com a ficha', async () => {
    // ficha num produto inativo e num de outro dono (gravadas direto): nao aparecem
    await q(`INSERT INTO product_olfativo (product_id, company_id, familia) VALUES ($1, $2, 'verde'), ($3, $4, 'verde')`,
      [P.parado, loja, P.alheio, alheia]);
    const r = await request(app).get(`${base}/produtos`);
    expect(r.status).toBe(200);
    const ids = r.body.produtos.map((x) => x.product_id).sort();
    expect(ids).toEqual([P.noite, P.brisa, P.flor, P.daFilial].sort());
    const noite = r.body.produtos.find((x) => x.product_id === P.noite);
    expect(noite).toEqual({ product_id: P.noite, ...FICHA_NOITE, notas_saida: ['Bergamota', 'Pimenta'] });
  });
});

describe('3. acesso', () => {
  test('"estoque so consulta" le e nao grava', async () => {
    const g = await request(app).get(`${base}/produtos/${P.noite}`).set('x-quem', 'consulta');
    expect(g.status).toBe(200);
    expect(g.body.ficha.familia).toBe('amadeirado');
    const l = await request(app).get(`${base}/produtos`).set('x-quem', 'consulta');
    expect(l.status).toBe(200);
    const p = await request(app).put(`${base}/produtos/${P.noite}`).set('x-quem', 'consulta').send({ familia: 'floral' });
    expect(p.status).toBe(403);
    expect(p.body.code).toBe('ESTOQUE_SO_CONSULTA');
  });

  test('membro sem a chave estoque nao grava a ficha; com ela grava', async () => {
    const p = await request(app).put(`${base}/produtos/${P.noite}`).set('x-quem', 'semEstoque').send(FICHA_NOITE);
    expect(p.status).toBe(403);
    expect(p.body.code).toBe('OLFATIVO_SEM_PERMISSAO');
    const ok = await request(app).put(`${base}/produtos/${P.noite}`).set('x-quem', 'vendedora').send(FICHA_NOITE);
    expect(ok.status).toBe(200);
  });

  test('preferencias do cliente: quem so consulta ou nao mexe no estoque tambem grava (o Caixa grava no balcao)', async () => {
    for (const quem of ['consulta', 'semEstoque']) {
      const r = await request(app).put(`${base}/clientes/${C.marcos}`).set('x-quem', quem).send({ gosta_familias: ['floral'] });
      expect(r.status).toBe(200);
    }
  });
});

describe('4. preferencias do cliente', () => {
  test('PUT grava e o GET devolve', async () => {
    const corpo = {
      gosta_familias: ['amadeirado', 'oriental'], evita_familias: ['gourmand'],
      gosta_notas: ['cedro', 'Âmbar'], evita_notas: ['Baunilha'], tamanho_ml: 100, observacao: 'Prefere frascos de 100 ml',
    };
    const r = await request(app).put(`${base}/clientes/${C.marcos}`).send(corpo);
    expect(r.status).toBe(200);
    expect(r.body.preferencias).toEqual({ ...corpo, gosta_notas: ['Cedro', 'Âmbar'] });
    const g = await request(app).get(`${base}/clientes/${C.marcos}`);
    expect(g.body.preferencias).toEqual(r.body.preferencias);
    const linha = await um('SELECT company_id FROM customer_preferencias_olfativas WHERE customer_id = $1', [C.marcos]);
    expect(linha.company_id).toBe(loja);
  });

  test('cliente cadastrado na filial (mesmo dono) vale na matriz; grava com a loja do cadastro', async () => {
    // NUL na nota e na observacao (dava 500, Postgres 22021): grava limpo.
    const r = await request(app).put(`${base}/clientes/${C.daFilial}`)
      .send({ gosta_familias: ['floral'], gosta_notas: ['Ro\u0000sa'], tamanho_ml: '50', observacao: 'Pre\u0000sente\u0007' });
    expect(r.status).toBe(200);
    expect(r.body.preferencias.tamanho_ml).toBe(50);
    expect(r.body.preferencias.gosta_notas).toEqual(['Ro sa']);
    expect(r.body.preferencias.observacao).toBe('Pre sente');
    expect((await um('SELECT company_id FROM customer_preferencias_olfativas WHERE customer_id = $1', [C.daFilial])).company_id).toBe(filial);
  });

  test('PUT {} responde 400 e nao apaga; limpar: true apaga; sem preferencias = null', async () => {
    const vazio = await request(app).put(`${base}/clientes/${C.daFilial}`).send({});
    expect(vazio.status).toBe(400);
    expect(vazio.body.code).toBe('OLFATIVO_INVALIDO');
    expect(vazio.body.error).toBe('Nada para gravar: mande ao menos um campo, ou limpar: true para apagar tudo.');
    expect((await um('SELECT tamanho_ml FROM customer_preferencias_olfativas WHERE customer_id = $1', [C.daFilial])).tamanho_ml).toBe(50);
    const branco = await request(app).put(`${base}/clientes/${C.daFilial}`).send({ observacao: ' ', tamanho_ml: '' });
    expect(branco.status).toBe(400);
    const r = await request(app).put(`${base}/clientes/${C.daFilial}`).send({ limpar: true });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ preferencias: null });
    const g = await request(app).get(`${base}/clientes/${C.daFilial}`);
    expect(g.body).toEqual({ preferencias: null, levou: [] });
  });

  test('cliente de outro dono e id quebrado: 404', async () => {
    for (const cid of [C.alheio, '123']) {
      expect((await request(app).get(`${base}/clientes/${cid}`)).status).toBe(404);
      const p = await request(app).put(`${base}/clientes/${cid}`).send({ gosta_familias: ['floral'] });
      expect(p.status).toBe(404);
      expect(p.body.code).toBe('CLIENTE_NAO_ENCONTRADO');
    }
  });

  test('a mesma familia nos dois lados: 400', async () => {
    const r = await request(app).put(`${base}/clientes/${C.marcos}`).send({ gosta_familias: ['floral'], evita_familias: ['floral'] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('OLFATIVO_INVALIDO');
  });
});

describe('5. "ja levou"', () => {
  async function venda(company, itens, extra = {}) {
    const s = await um(
      `INSERT INTO sales (company_id, customer_id, total_amount, payment_method, status, type)
       VALUES ($1, $2, 100, 'dinheiro', $3, $4) RETURNING id`,
      [company, extra.customer || C.marcos, extra.status || 'completed', extra.type || 'sale']);
    for (const [pid, qtd] of itens) {
      await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price) VALUES ($1, $2, $3, 100, $4)`,
        [s.id, pid, qtd, 100 * qtd]);
    }
    return s.id;
  }

  test('soma por familia nas lojas do dono, sem cancelada e sem troca', async () => {
    await venda(loja, [[P.noite, 2], [P.flor, 1], [P.brisa, 1]]);
    await venda(filial, [[P.daFilial, 1]]);                       // outra loja do dono conta
    await venda(loja, [[P.noite, 5]], { status: 'cancelled' });  // cancelada nao conta
    await venda(loja, [[P.flor, 3]], { type: 'troca' });         // troca nao conta
    await venda(loja, [[P.soDaFilial, 1]]);                      // sem ficha nao conta
    await venda(loja, [[P.noite, 1]], { customer: C.daFilial });  // outro cliente
    const g = await request(app).get(`${base}/clientes/${C.marcos}`);
    expect(g.status).toBe(200);
    expect(g.body.levou).toEqual([
      { familia: 'amadeirado', quantidade: 3 },
      { familia: 'citrico', quantidade: 1 },
      { familia: 'floral', quantidade: 1 },
    ]);
  });
});
