// ============================================================
// AURA. — Kits (517): riscos deixados para janeiro — Postgres real
//
//   1. PATCH do produto: o stock_qty que o cadastro comum manda sempre e
//      ignorado no kit (na hora: era o "da para montar"); no kit pronto, um
//      numero diferente do saldo recusa (400 KIT_ESTOQUE_PELO_KIT); produto
//      comum igual a antes
//   2. componente arquivado ou que virou tester depois de o kit existir: o
//      kit na hora nao vende (409 KIT_COMPONENTE_FORA_DE_VENDA, Caixa e item
//      somado no Financeiro); o editor mostra; o kit pronto vende; a venda
//      offline passa
//   3. vencido (516): a trava confere os componentes do kit na hora (Caixa,
//      comanda); a lista do Caixa traz o kit; offline e 'avisa' passam
//   4. descida offline: o kit desce com kit_modo e, na hora, os componentes;
//      produto comum desce igual a antes
//
// Mesmo arranjo de kits.banco.test.js: tudo numa transacao revertida no
// afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT. Dados proprios
// (uuid novo), nada de cliente real.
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
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
jest.mock('../src/services/trialRegra', () => ({ iniciarTrialPelaPrimeiraVenda: jest.fn() }));
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const { hojeNoBrasil } = require('../src/services/modoDaLoja');
const { somarDias, dataBr } = require('../src/services/lotes');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(120000);

let pool;
let client;
let app;

const donoId = uuid();
const loja = uuid();
const base = `/companies/${loja}`;
const d = (n) => somarDias(hojeNoBrasil(), n);
const P = {};
const V = {};
const K = {};

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }
async function saldo(id) { return Number((await um('SELECT stock_qty FROM products WHERE id = $1', [id])).stock_qty); }
async function saldoVar(id) { return Number((await um('SELECT stock_qty FROM product_variants WHERE id = $1', [id])).stock_qty); }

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
      if (s === 'BEGIN')    { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT')   { return client.query(`RELEASE SAVEPOINT rota_${sp}`); }
      if (s === 'ROLLBACK') { return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`); }
      if (/^BEGIN;/.test(s)) {
        sp += 1;
        return client.query(texto.trim().replace(/^BEGIN;/i, `SAVEPOINT rota_${sp};`));
      }
      return client.query(sql, params);
    }),
    release: () => {},
  }));
  require('../src/services/comandaSaleHooks')._resetCache();
  require('../src/routes/comandas')._resetCache();
  require('../src/services/vendaRapida')._resetarParaTeste();

  await q(`ALTER TABLE products ADD COLUMN IF NOT EXISTS color TEXT, ADD COLUMN IF NOT EXISTS size TEXT`);
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Kits Riscos')`,
    [donoId, `fixture-${donoId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, pdv_settings)
           VALUES ($1, $2, 'Fixture Kits Riscos LTDA', 'Kits Riscos', 'negocio', 'perfumaria',
                   '{"comanda_enabled": true}'::jsonb)`, [loja, donoId]);
  const novo = async (nome, preco, custo, estoque) => (await um(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit)
     VALUES ($1, $2, $3, $4, $5, 'un') RETURNING id`, [loja, nome, preco, custo, estoque])).id;
  P.cedro = await novo('Perfume Cedro', 120, 60, 10);
  P.locao = await novo('Loção Cedro', 40, 20, 10);
  P.sabonete = await novo('Sabonete Cedro', 15, 6, 10);
  P.vela = await novo('Vela Cedro', 30, 12, 10);
  P.grade = await novo('Colônia Brisa', 90, 40, 0);
  V.v50 = (await um(`INSERT INTO product_variants (product_id, sku_suffix, stock_qty, is_active)
                     VALUES ($1, '50 ml', 6, true) RETURNING id`, [P.grade])).id;

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId, role: 'client', plan: 'negocio' }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/kits', require('../src/routes/kits'));
  app.use('/companies/:id/products', require('../src/routes/products'));
  app.use('/companies/:id/validades', require('../src/routes/validades').companyRouter);
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
  app.post('/companies/:id/pdv/sale-offline', (req, res) => require('../src/routes/pdv').handleSale(req, res, {
    offline: { saleId: uuid(), criadoEm: new Date().toISOString(), feitoEm: new Date().toISOString(), deviceId: uuid() },
  }));
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id', require('../src/routes/transactionSale'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));

  const criar = async (corpo) => {
    const r = await request(app).post(`${base}/kits`).send(corpo);
    if (r.status !== 201) throw new Error(`kit nao criado: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.kit.id;
  };
  K.naHora = await criar({ nome: 'Kit Cedro', preco: 150, kit_modo: 'na_hora',
    itens: [{ product_id: P.cedro, quantidade: 1 }, { product_id: P.locao, quantidade: 1 }] });
  K.pronto = await criar({ nome: 'Kit Banho Cedro', preco: 50, kit_modo: 'pronto',
    itens: [{ product_id: P.sabonete, quantidade: 2 }, { product_id: P.locao, quantidade: 1 }] });
  const m = await request(app).post(`${base}/kits/${K.pronto}/montar`).send({ quantidade: 2 });
  if (m.status !== 200) throw new Error('montar falhou');
  K.vela = await criar({ nome: 'Presente Vela', preco: 60, kit_modo: 'na_hora',
    itens: [{ product_id: P.vela, quantidade: 1 }, { product_id: P.sabonete, quantidade: 1 }] });
  K.colonia = await criar({ nome: 'Kit Brisa', preco: 100, kit_modo: 'na_hora',
    itens: [{ product_id: P.grade, variant_id: V.v50, quantidade: 1 }, { product_id: P.sabonete, quantidade: 1 }] });
  K.velaPronto = await criar({ nome: 'Kit Vela Pronto', preco: 45, kit_modo: 'pronto',
    itens: [{ product_id: P.vela, quantidade: 1 }] });
  const m2 = await request(app).post(`${base}/kits/${K.velaPronto}/montar`).send({ quantidade: 1 });
  if (m2.status !== 200) throw new Error('montar falhou');
});

afterAll(async () => {
  delete process.env.PDV_VENDA_CAMINHO;
  await new Promise((r) => setTimeout(r, 300));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const vender = (itens, extra = {}) =>
  request(app).post(`${base}/pdv/sale`).send({ payment_method: 'dinheiro', items: itens, ...extra });
const linha = (id, nome, preco, qtd = 1) => ({ product_id: id, quantity: qtd, unit_price: preco, product_name_snapshot: nome });

describe('1. PATCH do produto no kit', () => {
  test('kit na hora: o stock_qty do cadastro comum e ignorado, o resto grava', async () => {
    const r = await request(app).patch(`${base}/products/${K.naHora}`).send({ name: 'Kit Cedro Especial', stock_qty: 10, price: 155 });
    expect(r.status).toBe(200);
    const k = await um('SELECT name, price::float AS price, stock_qty::float AS s FROM products WHERE id = $1', [K.naHora]);
    expect(k).toEqual({ name: 'Kit Cedro Especial', price: 155, s: 0 });
  });

  test('kit pronto: o mesmo saldo passa; outro numero recusa e nada grava', async () => {
    const igual = await request(app).patch(`${base}/products/${K.pronto}`).send({ name: 'Kit Banho', stock_qty: 2 });
    expect(igual.status).toBe(200);
    expect(await saldo(K.pronto)).toBe(2);
    const outro = await request(app).patch(`${base}/products/${K.pronto}`).send({ name: 'Kit Banho Novo', stock_qty: 9 });
    expect(outro.status).toBe(400);
    expect(outro.body).toEqual({ error: 'O estoque do kit pronto muda em Kits, com Montar ou Desmontar.', code: 'KIT_ESTOQUE_PELO_KIT' });
    expect(await saldo(K.pronto)).toBe(2);
    expect((await um('SELECT name FROM products WHERE id = $1', [K.pronto])).name).toBe('Kit Banho');
  });

  test('produto comum: igual a antes; produto que nao existe: 404', async () => {
    const r = await request(app).patch(`${base}/products/${P.vela}`).send({ stock_qty: 11 });
    expect(r.status).toBe(200);
    expect(Number(r.body.stock_qty)).toBe(11);
    await q('UPDATE products SET stock_qty = 10 WHERE id = $1', [P.vela]);
    const nada = await request(app).patch(`${base}/products/${uuid()}`).send({ stock_qty: 3 });
    expect(nada.status).toBe(404);
  });
});

describe('2. componente arquivado ou tester', () => {
  test('arquivado: o kit na hora nao vende, nada baixa; o editor mostra', async () => {
    await q('UPDATE products SET is_active = false WHERE id = $1', [P.vela]);
    const antes = await saldo(P.sabonete);
    const r = await vender([linha(K.vela, 'Presente Vela', 60)]);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      error: 'O kit Presente Vela leva "Vela Cedro", que está arquivado. Troque esse item em Kits para vender o kit.',
      code: 'KIT_COMPONENTE_FORA_DE_VENDA',
      product_id: K.vela,
      componente: { product_id: P.vela, variant_id: null, nome: 'Vela Cedro', motivo: 'arquivado' },
    });
    expect(await saldo(P.sabonete)).toBe(antes);
    const ed = await request(app).get(`${base}/kits/${K.vela}`);
    expect(ed.status).toBe(200);
    expect(ed.body.kit.itens.find((i) => i.product_id === P.vela).fora_de_venda).toBe('arquivado');
    expect(ed.body.kit.itens.find((i) => i.product_id === P.sabonete).fora_de_venda).toBeUndefined();
  });

  test('caminho fila: 409 tambem', async () => {
    process.env.PDV_VENDA_CAMINHO = 'fila';
    try {
      const r = await vender([linha(K.vela, 'Presente Vela', 60)]);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('KIT_COMPONENTE_FORA_DE_VENDA');
    } finally {
      delete process.env.PDV_VENDA_CAMINHO;
    }
  });

  test('item somado a uma venda (Financeiro): 409 tambem', async () => {
    const v = await vender([linha(P.locao, 'Loção Cedro', 40)]);
    expect(v.status).toBe(201);
    const tx = await um(`SELECT id FROM transactions WHERE company_id = $1 AND idempotency_key = $2`, [loja, `pdv-sale-${v.body.sale.id}`]);
    const add = await request(app).post(`${base}/transactions/${tx.id}/sale-items`).send({ product_id: K.vela, quantity: 1, unit_price: 60 });
    expect(add.status).toBe(409);
    expect(add.body.code).toBe('KIT_COMPONENTE_FORA_DE_VENDA');
  });

  test('o kit pronto com o mesmo item arquivado vende (ja foi montado)', async () => {
    const r = await vender([linha(K.velaPronto, 'Kit Vela Pronto', 45)]);
    expect(r.status).toBe(201);
    expect(await saldo(K.velaPronto)).toBe(0);
  });

  test('a venda offline passa (ja aconteceu)', async () => {
    const antes = await saldo(P.vela);
    const r = await request(app).post(`${base}/pdv/sale-offline`).send({
      payment_method: 'dinheiro', items: [linha(K.vela, 'Presente Vela', 60)],
    });
    expect(r.status).toBe(201);
    expect(await saldo(P.vela)).toBe(antes - 1);
    await q('UPDATE products SET is_active = true WHERE id = $1', [P.vela]);
  });

  test('apresentacao que virou tester: 409 com "virou tester"', async () => {
    await q('UPDATE product_variants SET nao_vende = true WHERE id = $1', [V.v50]);
    const r = await vender([linha(K.colonia, 'Kit Brisa', 100)]);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('O Kit Brisa leva "Colônia Brisa (50 ml)", que virou tester. Troque esse item em Kits para vender o kit.');
    expect(r.body.componente).toMatchObject({ variant_id: V.v50, motivo: 'tester' });
    expect(await saldoVar(V.v50)).toBe(6);
    await q('UPDATE product_variants SET nao_vende = false WHERE id = $1', [V.v50]);
    const ok = await vender([linha(K.colonia, 'Kit Brisa', 100)]);
    expect(ok.status).toBe(201);
    expect(await saldoVar(V.v50)).toBe(5);
  });
});

describe('3. vencido no kit na hora', () => {
  const FRASE = () => `Pelo controle de lotes, "Perfume Cedro" do Kit Cedro Especial está vencido (venceu em ${dataBr(d(-5))}). Tire do estoque em Validades.`;

  beforeAll(async () => {
    // Todo o saldo do perfume e de um lote vencido (sem codigo de lote).
    const s = await saldo(P.cedro);
    await q(`INSERT INTO stock_lots (company_id, product_id, lote, validade, quantidade, quantidade_entrada)
             VALUES ($1, $2, NULL, $3, $4, $4)`, [loja, P.cedro, d(-5), s]);
    await q(`UPDATE companies SET pdv_settings = pdv_settings || '{"vencido_no_caixa": "trava"}'::jsonb WHERE id = $1`, [loja]);
  });

  test('a lista do Caixa traz o kit, com 0 antes do vencido', async () => {
    const r = await request(app).get(`${base}/validades/caixa`);
    expect(r.status).toBe(200);
    expect(r.body.itens).toEqual(expect.arrayContaining([
      expect.objectContaining({ product_id: P.cedro, antes_do_vencido: 0 }),
      { product_id: K.naHora, variant_id: null, antes_do_vencido: 0, lote: null, validade: d(-5), vencidas: 1, kit: true },
    ]));
    expect(r.body.itens.some((i) => i.product_id === K.pronto)).toBe(false);
  });

  test.each(['rapido', 'fila'])('Caixa (caminho %s): 409 PRODUTO_VENCIDO pelo componente e nada baixa', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    try {
      const antes = [await saldo(P.cedro), await saldo(P.locao)];
      const r = await vender([linha(K.naHora, 'Kit Cedro Especial', 155)]);
      expect(r.status).toBe(409);
      expect(r.body).toEqual({
        error: FRASE(), code: 'PRODUTO_VENCIDO', product_id: P.cedro, variant_id: null,
        lote: null, validade: d(-5), antes_do_vencido: 0, kit_product_id: K.naHora,
      });
      expect([await saldo(P.cedro), await saldo(P.locao)]).toEqual(antes);
    } finally {
      delete process.env.PDV_VENDA_CAMINHO;
    }
  });

  test('o kit sem componente vencido vende', async () => {
    const r = await vender([linha(K.vela, 'Presente Vela', 60)]);
    expect(r.status).toBe(201);
  });

  test('comanda: o kit vencido nao entra', async () => {
    const r = await request(app).post(`${base}/comandas/31/items`).send({
      items: [{ name: 'Kit Cedro Especial', product_id: K.naHora, quantity: 1, unit_price: 155 }],
    });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'PRODUTO_VENCIDO', product_id: P.cedro, kit_product_id: K.naHora });
  });

  test('a venda offline nunca e recusada', async () => {
    const antes = await saldo(P.cedro);
    const r = await request(app).post(`${base}/pdv/sale-offline`).send({
      payment_method: 'dinheiro', items: [linha(K.naHora, 'Kit Cedro Especial', 155)],
    });
    expect(r.status).toBe(201);
    expect(await saldo(P.cedro)).toBe(antes - 1);
  });

  test("modo 'avisa': o servidor deixa passar", async () => {
    await q(`UPDATE companies SET pdv_settings = pdv_settings || '{"vencido_no_caixa": "avisa"}'::jsonb WHERE id = $1`, [loja]);
    const r = await vender([linha(K.naHora, 'Kit Cedro Especial', 155)]);
    expect(r.status).toBe(201);
  });
});

describe('4. descida para o PC offline', () => {
  test('o kit desce com kit_modo e os componentes; produto comum sem as chaves', async () => {
    const db = require('../src/config/database');
    const { snapshot } = require('../src/services/sync/descida');
    const r = await snapshot(db, { companyId: loja, entidade: 'produtos', pagina: null, limite: 1000 });
    const de = (id) => r.itens.find((i) => i.id === String(id)).dados;
    expect(de(K.naHora)).toMatchObject({
      kit_modo: 'na_hora',
      kit_componentes: [
        { product_id: P.cedro, variant_id: null, quantidade: 1 },
        { product_id: P.locao, variant_id: null, quantidade: 1 },
      ],
    });
    expect(de(K.colonia).kit_componentes).toEqual([
      { product_id: P.grade, variant_id: V.v50, quantidade: 1 },
      { product_id: P.sabonete, variant_id: null, quantidade: 1 },
    ]);
    expect(de(K.pronto)).toMatchObject({ kit_modo: 'pronto', kit_componentes: [], stock_qty: 2 });
    expect(Object.keys(de(P.locao))).not.toContain('kit_modo');
    expect(Object.keys(de(P.locao))).not.toContain('kit_componentes');
  });
});
