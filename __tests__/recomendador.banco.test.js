// ============================================================
// AURA. — Recomendador e venda complementar (Perfumaria fase 5) — Postgres real
//
//   1. "Parecido com": so com estoque vendavel (apresentacao sem tester, kit
//      que da para montar), ativos, visiveis (compartilhado do grupo entra;
//      nao compartilhado da filial e de outro dono ficam fora); tira o que o
//      cliente evita; tamanho preferido no motivo; sem preco na resposta
//   2. "Pode gostar" so pelo cliente; cliente de outro dono 404
//   3. "Combina com a compra": vendas desta loja, 180 dias, sem cancelada e
//      sem troca, 2 vendas ou mais
//   4. gate: Essencial 403, outra frente 403, override true libera
//   5. GET nao grava; instabilidade = 503 DB_CONN_TRANSIENT
//   6. "estoque so consulta": 403 (vezes e volume de venda)
//   7. "junto": 40 fora de linha/sem estoque na frente nao escondem o valido
//
// Mesmo arranjo de olfativo.banco.test.js: transacao revertida no afterAll.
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
const sqls = [];

const donoId = uuid();
const outroDonoId = uuid();
const consultaId = uuid();
const loja = uuid();        // matriz, Negocio, perfumaria
const filial = uuid();      // mesmo dono e grupo
const alheia = uuid();      // outro dono
const essencial = uuid();   // perfumaria no Essencial
const varejo = uuid();      // Negocio, outra frente
const varejoLiberado = uuid(); // outra frente com override true
const P = {};
const C = {};

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

const rec = (companyId, qs) => request(app).get(`/companies/${companyId}/olfativo/recomendar${qs || ''}`);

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
    sqls.push(String(sql));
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

  for (const [id, nome] of [[donoId, 'Dono'], [outroDonoId, 'Outro'], [consultaId, 'Consulta']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`,
      [id, `fixture-${id}@example.test`, `Fixture ${nome}`]);
  }
  const empresa = (id, dono, nome, plan, segment, extra = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, billing_owner_company_id, module_overrides)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7::jsonb)`,
    [id, dono, `Fixture ${nome} LTDA`, plan, segment, extra.grupo || null, JSON.stringify(extra.overrides || {})]);
  await empresa(loja, donoId, 'Matriz', 'negocio', 'perfumaria');
  await empresa(filial, donoId, 'Filial', 'negocio', 'perfumaria', { grupo: loja });
  await empresa(alheia, outroDonoId, 'Alheia', 'negocio', 'perfumaria');
  await empresa(essencial, donoId, 'Essencial', 'essencial', 'perfumaria');
  await empresa(varejo, donoId, 'Varejo', 'negocio', 'varejo');
  await empresa(varejoLiberado, donoId, 'Varejo liberado', 'negocio', 'varejo', { overrides: { recomendador_perfumaria: true } });

  const novo = async (company, nome, extra = {}) => (await um(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit, is_active, is_group_shared, kit_modo)
     VALUES ($1, $2, 100, 50, $3, 'un', $4, $5, $6) RETURNING id`,
    [company, nome, extra.estoque === undefined ? 5 : extra.estoque, extra.ativo !== false, extra.compartilhado === true, extra.kit || null])).id;
  const ficha = (pid, company, familia, notas) => q(
    `INSERT INTO product_olfativo (product_id, company_id, familia, notas_fundo) VALUES ($1, $2, $3, $4)`,
    [pid, company, familia, notas || []]);
  const variante = (pid, rotulo, estoque, naoVende = false) => q(
    `WITH v AS (INSERT INTO product_variants (product_id, sku_suffix, stock_qty, is_active, nao_vende)
                VALUES ($1, $2, $3, true, $4) RETURNING id)
     INSERT INTO product_variant_values (variant_id, attribute_name, value) SELECT id, 'Tamanho', $2 FROM v`,
    [pid, rotulo, estoque, naoVende]);

  P.noite = await novo(loja, 'Noite de Âmbar');
  await ficha(P.noite, loja, 'amadeirado', ['Âmbar', 'Cedro']);
  P.cedro = await novo(loja, 'Cedro & Sal');
  await ficha(P.cedro, loja, 'amadeirado', ['Cedro', 'Âmbar']);
  P.mata = await novo(loja, 'Mata Fria', { estoque: 0 });
  await ficha(P.mata, loja, 'amadeirado', ['Cedro']);
  await variante(P.mata, 'EDT 50 ml', 0);
  await variante(P.mata, 'EDT 100 ml', 2);
  await variante(P.mata, 'Tester', 1, true);
  P.soTester = await novo(loja, 'Só tester', { estoque: 0 });
  await ficha(P.soTester, loja, 'amadeirado', ['Cedro']);
  await variante(P.soTester, 'EDP 100 ml', 0);
  await variante(P.soTester, 'Tester', 1, true);
  P.zerado = await novo(loja, 'Zerado', { estoque: 0 });
  await ficha(P.zerado, loja, 'amadeirado', ['Cedro']);
  P.inativo = await novo(loja, 'Inativo', { ativo: false });
  await ficha(P.inativo, loja, 'amadeirado', ['Cedro']);
  P.patchouli = await novo(loja, 'Com patchouli');
  await ficha(P.patchouli, loja, 'amadeirado', ['Patchouli']);
  P.kitSem = await novo(loja, 'Kit sem montar', { estoque: 0, kit: 'na_hora' });
  await ficha(P.kitSem, loja, 'amadeirado', []);
  await q(`INSERT INTO product_kit_items (company_id, kit_product_id, product_id, quantidade) VALUES ($1, $2, $3, 1)`, [loja, P.kitSem, P.zerado]);
  P.kitOk = await novo(loja, 'Kit que monta', { estoque: 0, kit: 'na_hora' });
  await ficha(P.kitOk, loja, 'amadeirado', []);
  await q(`INSERT INTO product_kit_items (company_id, kit_product_id, product_id, quantidade) VALUES ($1, $2, $3, 1)`, [loja, P.kitOk, P.cedro]);
  P.gourmand = await novo(loja, 'Baunilha Doce');
  await ficha(P.gourmand, loja, 'gourmand', ['Baunilha']);
  P.daFilial = await novo(filial, 'Compartilhado do grupo', { compartilhado: true });
  await ficha(P.daFilial, filial, 'amadeirado', []);
  P.soDaFilial = await novo(filial, 'Só da filial');
  await ficha(P.soDaFilial, filial, 'amadeirado', ['Cedro']);
  P.alheio = await novo(alheia, 'De outro dono', { compartilhado: true });
  await ficha(P.alheio, alheia, 'amadeirado', ['Cedro']);
  // sem ficha: so para a venda complementar
  P.deso = await novo(loja, 'Desodorante Cedro & Sal', { estoque: 10 });
  P.hidratante = await novo(loja, 'Hidratante');
  P.locao = await novo(loja, 'Loção');
  P.antigo = await novo(loja, 'Antigo');
  P.daOutraLoja = await novo(loja, 'Vendido junto na filial');
  P.desoZerado = await novo(loja, 'Desodorante zerado', { estoque: 0 });

  const venda = async (company, itens, extra = {}) => {
    const s = await um(
      `INSERT INTO sales (company_id, customer_id, total_amount, payment_method, status, type, created_at)
       VALUES ($1, $2, 100, 'dinheiro', $3, $4, now() - ($5 || ' days')::interval) RETURNING id`,
      [company, extra.customer || null, extra.status || 'completed', extra.type || 'sale', String(extra.dias || 1)]);
    for (const pid of itens) {
      await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price) VALUES ($1, $2, 1, 100, 100)`, [s.id, pid]);
    }
  };
  for (let i = 0; i < 3; i += 1) await venda(loja, [P.noite, P.deso, P.desoZerado]);
  await venda(loja, [P.noite, P.hidratante]);
  await venda(loja, [P.noite, P.locao], { status: 'cancelled' });
  await venda(loja, [P.noite, P.locao], { type: 'troca' });
  await venda(loja, [P.noite, P.antigo], { dias: 200 });
  await venda(loja, [P.noite, P.antigo], { dias: 200 });
  await venda(filial, [P.noite, P.daOutraLoja]);
  await venda(filial, [P.noite, P.daOutraLoja]);

  // 7: 40 produtos que saem mais junto, mas fora de linha ou sem estoque, e
  // um valido abaixo deles.
  P.base2 = await novo(loja, 'Base do corte');
  const ruins = [];
  for (let i = 0; i < 40; i += 1) {
    ruins.push(await novo(loja, `Ruim ${i}`, i % 2 ? { ativo: false } : { estoque: 0 }));
  }
  P.valido = await novo(loja, 'Valido abaixo');
  for (let i = 0; i < 3; i += 1) await venda(loja, [P.base2, ...ruins]);
  await venda(loja, [P.base2, P.valido]);
  await venda(loja, [P.base2, P.valido]);

  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions)
           VALUES ($1, $2, 'employee', '{"estoque": true, "estoque_consulta": true, "pdv": true}'::jsonb)`,
  [loja, consultaId]);

  const cliente = async (company, nome) => (await um(
    `INSERT INTO customers (company_id, name) VALUES ($1, $2) RETURNING id`, [company, nome])).id;
  C.um = await cliente(loja, 'Cliente Fixture Um');
  C.semNada = await cliente(loja, 'Cliente Fixture Dois');
  C.alheio = await cliente(alheia, 'Cliente Fixture Tres');
  await q(`INSERT INTO customer_preferencias_olfativas (customer_id, company_id, gosta_familias, evita_notas, tamanho_ml)
           VALUES ($1, $2, '{gourmand}', '{patchouli}', 100)`, [C.um, loja]);
  await venda(loja, [P.cedro], { customer: C.um, dias: 30 });

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.headers['x-quem'] === 'consulta') {
      req.user = { id: consultaId, role: 'client' };
      req.companyRole = 'member';
    } else {
      req.user = { id: donoId, role: 'client' };
      req.companyRole = 'owner';
    }
    next();
  });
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

const nomes = (lista) => lista.map((i) => i.nome);

describe('1. parecido com o perfume do carrinho', () => {
  test('so com estoque vendavel, ativos e visiveis; motivo explicado; sem preco', async () => {
    const r = await rec(loja, `?produtos=${P.noite}`);
    expect(r.status).toBe(200);
    expect(r.body.base).toBe(P.noite);
    const n = nomes(r.body.parecidos);
    expect(n[0]).toBe('Cedro & Sal');
    expect(r.body.parecidos[0]).toEqual({
      product_id: P.cedro, nome: 'Cedro & Sal', pontos: 5,
      motivo: 'mesma família: Amadeirado · cedro e âmbar em comum',
    });
    expect(n).toEqual(expect.arrayContaining(['Mata Fria', 'Compartilhado do grupo', 'Kit que monta', 'Com patchouli']));
    for (const fora of ['Noite de Âmbar', 'Só tester', 'Zerado', 'Inativo', 'Kit sem montar', 'Só da filial', 'De outro dono', 'Baunilha Doce']) {
      expect(n).not.toContain(fora);
    }
    for (const i of [...r.body.parecidos, ...r.body.junto]) {
      expect(i).not.toHaveProperty('price');
      expect(i).not.toHaveProperty('preco');
      expect(i).not.toHaveProperty('cost_price');
    }
  });

  test('com cliente: tira a nota que ele evita, soma o gosto e o tamanho preferido', async () => {
    const r = await rec(loja, `?produtos=${P.noite}&cliente=${C.um}`);
    expect(r.status).toBe(200);
    const n = nomes(r.body.parecidos);
    expect(n).not.toContain('Com patchouli');
    const mata = r.body.parecidos.find((i) => i.product_id === P.mata);
    expect(mata.motivo).toBe('mesma família: Amadeirado · cedro em comum · tem 100 ml');
    // ja levou amadeirado (Cedro & Sal) soma 1 ao amadeirado; gourmand entra pelo gosto
    expect(n).toContain('Baunilha Doce');
    expect(r.body.parecidos.find((i) => i.product_id === P.gourmand).motivo).toBe('gosta de Gourmand');
  });
});

describe('2. pode gostar (so o cliente)', () => {
  test('sem carrinho, pelo gosto e pelo que ja levou', async () => {
    const r = await rec(loja, `?cliente=${C.um}`);
    expect(r.status).toBe(200);
    expect(r.body.base).toBeNull();
    expect(r.body.parecidos[0]).toMatchObject({ nome: 'Baunilha Doce', motivo: 'gosta de Gourmand' });
    expect(nomes(r.body.parecidos)).toContain('Cedro & Sal');
    expect(r.body.parecidos.find((i) => i.product_id === P.cedro).motivo).toBe('já levou Amadeirado');
    expect(r.body.junto).toEqual([]);
  });

  test('cliente sem nada anotado e sem compra: listas vazias', async () => {
    const r = await rec(loja, `?cliente=${C.semNada}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ base: null, parecidos: [], junto: [] });
  });

  test('cliente de outro dono: 404', async () => {
    const r = await rec(loja, `?cliente=${C.alheio}`);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('CLIENTE_NAO_ENCONTRADO');
  });

  test('sem carrinho e sem cliente: vazio, sem consulta alem do gate', async () => {
    const r = await rec(loja, '?produtos=lixo');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ base: null, parecidos: [], junto: [] });
  });
});

describe('3. combina com a compra', () => {
  test('so vendas desta loja, 180 dias, sem cancelada/troca, 2 vezes ou mais, com estoque', async () => {
    const r = await rec(loja, `?produtos=${P.noite}`);
    expect(r.body.junto).toEqual([
      { product_id: P.deso, nome: 'Desodorante Cedro & Sal', vezes: 3, motivo: 'Saiu junto em 3 vendas' },
    ]);
  });
});

describe('4. gate', () => {
  test('Essencial: 403 PLANO_SEM_RECOMENDADOR', async () => {
    const r = await rec(essencial, `?produtos=${P.noite}`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PLANO_SEM_RECOMENDADOR');
  });
  test('outra frente: 403 RECOMENDADOR_SO_PERFUMARIA', async () => {
    const r = await rec(varejo, `?produtos=${P.noite}`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('RECOMENDADOR_SO_PERFUMARIA');
  });
  test('override true por empresa libera', async () => {
    const r = await rec(varejoLiberado, '');
    expect(r.status).toBe(200);
  });
  test('filial do grupo ve o compartilhado e nao o que e so da matriz sem compartilhar', async () => {
    const r = await rec(filial, `?produtos=${P.daFilial}`);
    expect(r.status).toBe(200);
    const n = nomes(r.body.parecidos);
    expect(n).toContain('Só da filial');
    expect(n).not.toContain('Cedro & Sal');
    expect(n).not.toContain('De outro dono');
  });
});

describe('5. so leitura e instabilidade', () => {
  test('o GET nao grava nada', async () => {
    sqls.length = 0;
    const r = await rec(loja, `?produtos=${P.noite},${P.deso}&cliente=${C.um}`);
    expect(r.status).toBe(200);
    expect(sqls.length).toBeGreaterThan(0);
    for (const s of sqls) expect(s).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
  });

  test('falha de conexao: 503 DB_CONN_TRANSIENT', async () => {
    const db = require('../src/config/database');
    const antes = db.isTransientConnError;
    db.isTransientConnError = () => true;
    db.query.mockImplementationOnce(() => Promise.reject(new Error('Connection terminated unexpectedly')));
    try {
      const r = await rec(loja, `?produtos=${P.noite}`);
      expect(r.status).toBe(503);
      expect(r.body.code).toBe('DB_CONN_TRANSIENT');
    } finally {
      db.isTransientConnError = antes;
    }
  });
});

describe('6. estoque so consulta', () => {
  test('403 ESTOQUE_SO_CONSULTA', async () => {
    const r = await rec(loja, `?produtos=${P.noite}`).set('x-quem', 'consulta');
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'Este acesso é só para consultar o estoque.', code: 'ESTOQUE_SO_CONSULTA' });
  });
});

describe('7. corte do "junto" depois dos filtros', () => {
  test('40 fora de linha/sem estoque na frente nao escondem o valido', async () => {
    const r = await rec(loja, `?produtos=${P.base2}`);
    expect(r.status).toBe(200);
    expect(r.body.junto).toEqual([
      { product_id: P.valido, nome: 'Valido abaixo', vezes: 2, motivo: 'Saiu junto em 2 vendas' },
    ]);
  });
});
