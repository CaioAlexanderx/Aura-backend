// ============================================================
// AURA. — Kits e presentes (Perfumaria fase 2, migration 517) — Postgres real
//
//   1. criar, abrir, listar, editar e desfazer; as contas (custo, soma dos
//      separados, margem, da para montar); validacoes (sem preco, lista
//      vazia, de outra loja, kit dentro de kit, o proprio kit, apresentacao)
//   2. catalogo: GET /products, bipe e vitrine mostram o kit na hora com o
//      "da para montar"; o kit pronto, o proprio saldo
//   3. venda de produto comum: igual a antes (sem kit aberto, sem kit_product_id)
//   4. venda na hora (rapido e fila): tira os componentes, nao o kit;
//      unit_cost = custo do kit; um movimento por componente; kit aberto
//      (169 x 189: vDesc 12,61 / 4,44 / 1,90 / 1,05, regra da nota; embalagem a R$ 0)
//   5. falta componente: 409 com o nome do kit; vender sem estoque ligado passa
//   6. cancelamento devolve os componentes; NFC-e abre o kit pela venda,
//      igual depois de o kit mudar (reemissao)
//   7. item somado a venda (Financeiro) e a remocao dele
//   8. kit pronto: montar, desmontar, 409s, venda como produto comum
//   9. venda offline sincronizada
//  10. pdv_settings.kits: ausente = so perfumaria; valor efetivo no GET/PUT
//
// Mesmo arranjo de perfumaria.apresentacoes.banco.test.js: tudo numa
// transacao revertida no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram
// SAVEPOINT; uma fila so para as consultas.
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

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(120000);

let pool;
let client;
let app;

const donoId = uuid();
const loja = uuid();
const outraLoja = uuid();
const aparelho = 'dev_01JKKKKKKKKKKKKKKKKKKKKKKK';
const base = `/companies/${loja}`;
const P = {}; // produtos
let V100; // apresentacao 100 ml
let alheio; // produto de outra loja
let kitA; // na hora
let kitB; // pronto

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }
async function saldo(id) { return Number((await um('SELECT stock_qty FROM products WHERE id = $1', [id])).stock_qty); }
async function saldos() {
  const r = {};
  for (const k of Object.keys(P)) r[k] = await saldo(P[k]);
  return r;
}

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
  require('../src/services/vendaRapida')._resetarParaTeste();

  await q(`ALTER TABLE products ADD COLUMN IF NOT EXISTS color TEXT, ADD COLUMN IF NOT EXISTS size TEXT`);
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Kits')`,
    [donoId, `fixture-${donoId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings)
           VALUES ($1, $2, 'Fixture Kits LTDA', 'Kits', 'negocio', '{}'::jsonb),
                  ($3, $2, 'Fixture Outra LTDA', 'Outra', 'negocio', '{}'::jsonb)`, [loja, donoId, outraLoja]);
  const novo = async (nome, preco, custo, estoque, barcode = null) => (await um(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, barcode, unit)
     VALUES ($1, $2, $3, $4, $5, $6, 'un') RETURNING id`, [loja, nome, preco, custo, estoque, barcode])).id;
  P.perfume = await novo('Perfume Âmbar', 119, 60, 10, '2990000001001');
  P.locao = await novo('Loção Âmbar', 42, 20, 7, '2990000001002');
  P.sabonete = await novo('Sabonete Âmbar', 18, 8, 20);
  P.necessaire = await novo('Necessaire', 10, 4, 5);
  P.caixa = await novo('Caixa de presente', 0, 1.5, 100);
  P.linha = await novo('Linha Noite', 300, 100, 0);
  V100 = (await um(`INSERT INTO product_variants (product_id, sku_suffix, price_override, cost_override, stock_qty, is_active)
                    VALUES ($1, 'EDP 100 ml', 399, 142.5, 4, true) RETURNING id`, [P.linha])).id;
  alheio = (await um(`INSERT INTO products (company_id, name, price, cost_price, stock_qty)
                      VALUES ($1, 'De outra loja', 10, 5, 10) RETURNING id`, [outraLoja])).id;
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $2, 'Caixa 1', 'windows', now() - interval '30 days')`, [aparelho, loja]);

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId, role: 'client', plan: 'negocio' }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/kits', require('../src/routes/kits'));
  app.use('/companies/:id/products', require('../src/routes/products'));
  app.use('/companies/:id/pdv', require('../src/routes/scanner'));
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
  app.use('/companies/:id/sales', require('../src/routes/sales'));
  app.use('/companies/:id', require('../src/routes/transactionSale'));
  app.use('/companies/:id', require('../src/routes/pdvSettings'));
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  app.use('/companies/:id/credit', require('../src/routes/creditRefund'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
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

const corpoKitA = () => ({
  nome: 'Kit Dia das Mães', preco: 169, kit_modo: 'na_hora', barcode: '2990000009001',
  itens: [
    { product_id: P.perfume, quantidade: 1 },
    { product_id: P.locao, quantidade: 1 },
    { product_id: P.sabonete, quantidade: 1 },
    { product_id: P.necessaire, quantidade: 1 },
    { product_id: P.caixa, quantidade: 1 },
  ],
});

async function vender(itens, extra = {}) {
  return request(app).post(`${base}/pdv/sale`).send({ payment_method: 'dinheiro', items: itens, ...extra });
}
const linhaKitA = (qtd = 1) => ({ product_id: kitA, quantity: qtd, unit_price: 169, product_name_snapshot: 'Kit Dia das Mães' });

describe('1. criar, abrir, listar, editar; contas e validacoes', () => {
  test('validacoes: 400 com o code', async () => {
    const semPreco = await request(app).post(`${base}/kits`).send({ ...corpoKitA(), preco: '' });
    expect(semPreco.status).toBe(400);
    expect(semPreco.body).toEqual({ error: 'Digite o preço do kit.', code: 'KIT_SEM_PRECO' });
    const zero = await request(app).post(`${base}/kits`).send({ ...corpoKitA(), preco: 0 });
    expect(zero.body.code).toBe('KIT_SEM_PRECO');
    const vazio = await request(app).post(`${base}/kits`).send({ ...corpoKitA(), itens: [] });
    expect(vazio.status).toBe(400);
    expect(vazio.body.code).toBe('KIT_SEM_ITENS');
    const fora = await request(app).post(`${base}/kits`).send({ ...corpoKitA(), itens: [{ product_id: alheio, quantidade: 1 }] });
    expect(fora.status).toBe(400);
    expect(fora.body.code).toBe('KIT_COMPONENTE_DE_OUTRA_LOJA');
    const semApresentacao = await request(app).post(`${base}/kits`).send({ ...corpoKitA(), itens: [{ product_id: P.linha, quantidade: 1 }] });
    expect(semApresentacao.status).toBe(400);
    expect(semApresentacao.body.code).toBe('KIT_ESCOLHA_APRESENTACAO');
    expect(Number((await um('SELECT count(*) AS n FROM products WHERE company_id = $1 AND kit_modo IS NOT NULL', [loja])).n)).toBe(0);
  });

  test('criar: produto com kit_modo, preco digitado, custo do kit e os itens', async () => {
    const r = await request(app).post(`${base}/kits`).send(corpoKitA());
    expect(r.status).toBe(201);
    kitA = r.body.kit.id;
    expect(r.body.kit).toMatchObject({
      nome: 'Kit Dia das Mães', kit_modo: 'na_hora', preco: 169, custo: 93.5, soma_separados: 189,
      margem: 0.4467, da_para_montar: 5, estoque: 0, barcode: '2990000009001',
    });
    expect(r.body.kit.itens).toHaveLength(5);
    expect(r.body.kit.itens[0]).toEqual({
      product_id: P.perfume, variant_id: null, nome: 'Perfume Âmbar', apresentacao: null,
      quantidade: 1, estoque: 10, custo: 60, preco_sozinho: 119,
    });
    const p = await um('SELECT kit_modo, price::float AS preco, cost_price::float AS custo, stock_qty::float AS estoque FROM products WHERE id = $1', [kitA]);
    expect(p).toEqual({ kit_modo: 'na_hora', preco: 169, custo: 93.5, estoque: 0 });
  });

  test('kit dentro de kit e o proprio kit: 400', async () => {
    const dentro = await request(app).post(`${base}/kits`).send({ ...corpoKitA(), barcode: null, itens: [{ product_id: kitA, quantidade: 1 }] });
    expect(dentro.status).toBe(400);
    expect(dentro.body.code).toBe('KIT_DENTRO_DE_KIT');
    const proprio = await request(app).put(`${base}/kits/${kitA}`).send({ ...corpoKitA(), itens: [{ product_id: kitA, quantidade: 1 }] });
    expect(proprio.status).toBe(400);
    expect(proprio.body.code).toBe('KIT_NELE_MESMO');
  });

  test('apresentacao como componente: estoque, custo e preco da apresentacao', async () => {
    const r = await request(app).post(`${base}/kits`).send({
      nome: 'Presente Noite', preco: 450, itens: [{ product_id: P.linha, variant_id: V100, quantidade: 1 }, { product_id: P.caixa, quantidade: 1 }],
    });
    expect(r.status).toBe(201);
    expect(r.body.kit).toMatchObject({ custo: 144, soma_separados: 399, da_para_montar: 4 });
    expect(r.body.kit.itens[0]).toMatchObject({ variant_id: V100, apresentacao: 'EDP 100 ml', custo: 142.5, preco_sozinho: 399 });
    const del = await request(app).delete(`${base}/kits/${r.body.kit.id}`);
    expect(del.status).toBe(200);
    expect(await um('SELECT id FROM products WHERE id = $1', [r.body.kit.id])).toBeUndefined();
    expect(Number((await um('SELECT count(*) AS n FROM product_kit_items WHERE kit_product_id = $1', [r.body.kit.id])).n)).toBe(0);
  });

  test('listar', async () => {
    const r = await request(app).get(`${base}/kits`);
    expect(r.status).toBe(200);
    expect(r.body.kits).toEqual([expect.objectContaining({ id: kitA, nome: 'Kit Dia das Mães', da_para_montar: 5, margem: 0.4467 })]);
    const nao = await request(app).get(`${base}/kits/${uuid()}`);
    expect(nao.status).toBe(404);
  });
});

describe('2. catalogo com o "da para montar"', () => {
  test('GET /products (Caixa e Estoque)', async () => {
    const r = await request(app).get(`${base}/products`);
    const k = r.body.products.find((p) => p.id === kitA);
    expect(k).toMatchObject({ stock_qty: 5, kit_modo: 'na_hora' });
    const comum = r.body.products.find((p) => p.id === P.perfume);
    expect(comum.stock_qty).toBe(10);
    expect(comum).not.toHaveProperty('kit_modo');
  });

  test('bipe do codigo do kit', async () => {
    const r = await request(app).get(`${base}/pdv/scan/2990000009001`);
    expect(r.status).toBe(200);
    expect(r.body.product.id).toBe(kitA);
    expect(Number(r.body.product.stock_qty)).toBe(5);
  });

  test('vitrine: o kit aparece em estoque com o "da para montar"', async () => {
    const { EM_ESTOQUE, COLUNA_ESTOQUE } = require('../src/services/catalogoPaginado');
    const r = await um(`SELECT ${COLUNA_ESTOQUE} FROM products WHERE id = $1 AND ${EM_ESTOQUE}`, [kitA]);
    expect(Number(r.stock_qty)).toBe(5);
  });
});

describe('3 a 6. venda', () => {
  let vendaRapida;
  let vendaFila;

  test('produto comum: igual a antes', async () => {
    const r = await vender([{ product_id: P.sabonete, quantity: 2, unit_price: 18, product_name_snapshot: 'Sabonete Âmbar' }]);
    expect(r.status).toBe(201);
    const si = await um('SELECT unit_cost::float AS custo, quantity::float AS q FROM sale_items WHERE sale_id = $1', [r.body.sale.id]);
    expect(si).toEqual({ custo: 8, q: 2 });
    const mov = (await q('SELECT product_id, quantity::float AS q, notes, kit_product_id, variant_id FROM stock_movements WHERE reference_id = $1', [r.body.sale.id])).rows;
    expect(mov).toEqual([{ product_id: P.sabonete, q: 2, notes: 'Venda PDV', kit_product_id: null, variant_id: null }]);
    expect(Number((await um('SELECT count(*) AS n FROM sale_item_kit_components WHERE sale_id = $1', [r.body.sale.id])).n)).toBe(0);
    expect(await saldo(P.sabonete)).toBe(18);
    await request(app).delete(`${base}/pdv/sale/${r.body.sale.id}`);
    expect(await saldo(P.sabonete)).toBe(20);
  });

  test.each(['rapido', 'fila'])('kit na hora (caminho %s): tira os componentes, nao o kit', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    const antes = await saldos();
    const r = await vender([linhaKitA(1)]);
    delete process.env.PDV_VENDA_CAMINHO;
    expect(r.status).toBe(201);
    const saleId = r.body.sale.id;
    if (caminho === 'rapido') vendaRapida = saleId; else vendaFila = saleId;
    const depois = await saldos();
    for (const k of ['perfume', 'locao', 'sabonete', 'necessaire', 'caixa']) expect(depois[k]).toBe(antes[k] - 1);
    expect(await saldo(kitA)).toBe(0);
    const si = await um('SELECT id, unit_cost::float AS custo, total_price::float AS total FROM sale_items WHERE sale_id = $1', [saleId]);
    expect(si).toMatchObject({ custo: 93.5, total: 169 });
    const mov = (await q(`SELECT product_id, quantity::float AS q, type, notes, kit_product_id, reference_type
                            FROM stock_movements WHERE reference_id = $1 ORDER BY quantity, product_id`, [saleId])).rows;
    expect(mov).toHaveLength(5);
    expect(mov.every((m) => m.kit_product_id === kitA && m.type === 'out' && m.reference_type === 'sale' && m.notes === 'Kit Dia das Mães')).toBe(true);
    expect(mov.some((m) => m.product_id === kitA)).toBe(false);
    const aberto = (await q(`SELECT product_id, quantidade::float AS q, preco_sozinho::float AS preco, valor::float AS valor,
                                    desconto::float AS desconto, custo::float AS custo, kit_modo, sale_item_id
                               FROM sale_item_kit_components WHERE sale_id = $1 ORDER BY ordem`, [saleId])).rows;
    expect(aberto.map((x) => [x.valor, x.desconto])).toEqual([[119, 12.61], [42, 4.44], [18, 1.9], [10, 1.05], [0, 0]]);
    expect(aberto.every((x) => x.sale_item_id === si.id && x.kit_modo === 'na_hora')).toBe(true);
    expect(aberto[4]).toMatchObject({ product_id: P.caixa, preco: 0, custo: 1.5 });
  });

  test('falta componente: 409 com o nome do kit; nada gravado', async () => {
    const antes = await saldos();
    const r = await vender([linhaKitA(4)]);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('Estoque insuficiente para "Kit Dia das Mães". Disponivel: 3');
    expect(await saldos()).toEqual(antes);
  });

  test('cancelar a venda devolve os componentes (o kit fica em 0)', async () => {
    const antes = await saldos();
    const r = await request(app).delete(`${base}/pdv/sale/${vendaRapida}`);
    expect(r.status).toBe(200);
    const depois = await saldos();
    for (const k of ['perfume', 'locao', 'sabonete', 'necessaire', 'caixa']) expect(depois[k]).toBe(antes[k] + 1);
    expect(await saldo(kitA)).toBe(0);
    const voltou = (await q(`SELECT count(*)::int AS n FROM stock_movements
                              WHERE reference_id = $1 AND type = 'in' AND kit_product_id = $2 AND reference_type = 'sale_cancel'`,
      [vendaRapida, kitA])).rows[0].n;
    expect(voltou).toBe(5);
  });

  test('NFC-e: o kit sai aberto pela venda, igual depois de o kit mudar', async () => {
    const { abrirKitsNaNota } = require('../src/services/kitNaNota');
    const db = require('../src/config/database');
    const itens = [{ product_id: kitA, product_name: 'Kit Dia das Mães', quantity: 1, unit_price: 169, barcode: '2990000009001' }];
    const antes = await abrirKitsNaNota(db, { companyId: loja, saleId: vendaFila, itens });
    expect(antes.map((x) => [x.product_id, x.quantity, x.unit_price, x.discount || 0])).toEqual([
      [P.perfume, 1, 119, 12.61], [P.locao, 1, 42, 4.44], [P.sabonete, 1, 18, 1.9], [P.necessaire, 1, 10, 1.05],
    ]);
    expect(antes[0]).toMatchObject({ barcode: '2990000001001', infAdProd: 'Kit Dia das Mães' });
    expect(antes.some((x) => x.barcode === '2990000009001')).toBe(false);
    // Outra loja nao le a venda.
    expect(await abrirKitsNaNota(db, { companyId: outraLoja, saleId: vendaFila, itens })).toBeNull();

    // O kit muda (sem a necessaire, outro preco): a reemissao sai igual.
    const put = await request(app).put(`${base}/kits/${kitA}`).send({
      ...corpoKitA(), preco: 159, itens: corpoKitA().itens.filter((i) => i.product_id !== P.necessaire),
    });
    expect(put.status).toBe(200);
    expect(put.body.kit).toMatchObject({ preco: 159, custo: 89.5, soma_separados: 179 });
    expect(put.body.kit.itens).toHaveLength(4);
    const depois = await abrirKitsNaNota(db, { companyId: loja, saleId: vendaFila, itens });
    expect(depois).toEqual(antes);
    // volta o kit como era, para os proximos testes
    const volta = await request(app).put(`${base}/kits/${kitA}`).send(corpoKitA());
    expect(volta.status).toBe(200);
  });

  test('NFC-e do kit mais caro que a soma: valor sobe, sem vDesc, cupom da venda na linha liquida', async () => {
    const { abrirKitsNaNota } = require('../src/services/kitNaNota');
    const db = require('../src/config/database');
    const r = await vender([{ ...linhaKitA(1), unit_price: 200 }]);
    expect(r.status).toBe(201);
    const itens = [{ product_id: kitA, quantity: 1, unit_price: 200, discount: 10 }]; // R$ 10 de cupom rateado na linha
    const abertos = await abrirKitsNaNota(db, { companyId: loja, saleId: r.body.sale.id, itens });
    const vProd = abertos.reduce((s, x) => s + Math.round(x.quantity * x.unit_price * 100), 0);
    const vDesc = abertos.reduce((s, x) => s + Math.round((x.discount || 0) * 100), 0);
    expect(vProd).toBe(20000);
    expect(vDesc).toBe(1000);
    expect(abertos[0].unit_price).toBeGreaterThan(119);
    await request(app).delete(`${base}/pdv/sale/${r.body.sale.id}`);
  });

  test('vender sem estoque ligado: o kit passa e o saldo pode ficar negativo', async () => {
    await q(`UPDATE companies SET pdv_settings = '{"allow_sale_without_stock": true}'::jsonb WHERE id = $1`, [loja]);
    const antes = await saldo(P.necessaire);
    const r = await vender([linhaKitA(antes + 1)]);
    expect(r.status).toBe(201);
    expect(await saldo(P.necessaire)).toBe(-1);
    await request(app).delete(`${base}/pdv/sale/${r.body.sale.id}`);
    expect(await saldo(P.necessaire)).toBe(antes);
    await q(`UPDATE companies SET pdv_settings = '{}'::jsonb WHERE id = $1`, [loja]);
  });
});

describe('7. item somado a venda e removido (Financeiro)', () => {
  test('somar o kit tira os componentes; remover devolve', async () => {
    const v = await vender([{ product_id: P.sabonete, quantity: 1, unit_price: 18, product_name_snapshot: 'Sabonete Âmbar' }]);
    expect(v.status).toBe(201);
    const tx = await um(`SELECT id FROM transactions WHERE company_id = $1 AND idempotency_key = $2`, [loja, `pdv-sale-${v.body.sale.id}`]);
    const antes = await saldos();
    const add = await request(app).post(`${base}/transactions/${tx.id}/sale-items`).send({ product_id: kitA, quantity: 1, unit_price: 169 });
    expect(add.status).toBe(201);
    let depois = await saldos();
    expect(depois.perfume).toBe(antes.perfume - 1);
    expect(depois.caixa).toBe(antes.caixa - 1);
    expect(await saldo(kitA)).toBe(0);
    const n = Number((await um('SELECT count(*) AS n FROM sale_item_kit_components WHERE sale_item_id = $1', [add.body.item.id])).n);
    expect(n).toBe(5);
    const del = await request(app).delete(`${base}/transactions/${tx.id}/sale-items/${add.body.item.id}`);
    expect(del.status).toBe(200);
    depois = await saldos();
    expect(depois).toEqual(antes);
    expect(await saldo(kitA)).toBe(0);
  });

  test('cancelar pela tela de Vendas devolve os componentes', async () => {
    const antes = await saldos();
    const v = await vender([linhaKitA(1)]);
    expect(v.status).toBe(201);
    expect((await saldos()).locao).toBe(antes.locao - 1);
    const c = await request(app).post(`${base}/sales/${v.body.sale.id}/cancel`).send({ reason: 'teste' });
    expect(c.status).toBe(200);
    expect(await saldos()).toEqual(antes);
    expect(await saldo(kitA)).toBe(0);
  });
});

describe('7b. troca', () => {
  test('devolve 1 de 2 kits e leva outro: entra a parte de 1 kit, sai a do novo', async () => {
    const v = await vender([linhaKitA(2)]);
    expect(v.status).toBe(201);
    const saleId = v.body.sale.id;
    const item = await um('SELECT id FROM sale_items WHERE sale_id = $1', [saleId]);
    const antes = await saldos();
    const r = await request(app).post(`${base}/pdv/troca`).send({
      original_sale_ids: [saleId],
      returned_items: [{
        original_sale_id: saleId, original_sale_item_id: item.id,
        product_id: kitA, quantity: 1, unit_price: 169, product_name_snapshot: 'Kit Dia das Mães',
      }],
      new_items: [{ product_id: kitA, quantity: 1, unit_price: 169, product_name_snapshot: 'Kit Dia das Mães' }],
    });
    if (![200, 201].includes(r.status)) throw new Error(JSON.stringify(r.body));
    expect(await saldos()).toEqual(antes);
    expect(await saldo(kitA)).toBe(0);
    const voltou = (await q(`SELECT product_id, quantity::float AS q FROM stock_movements
                              WHERE reference_id = $1 AND type = 'in' AND reference_type = 'troca'`, [saleId])).rows;
    expect(voltou).toHaveLength(5);
    expect(voltou.every((m) => m.q === 1)).toBe(true);
    const troca = await um(`SELECT id FROM sales WHERE exchange_of_sale_id = $1 AND type = 'troca'`, [saleId]);
    const saiu = Number((await um(`SELECT count(*) AS n FROM stock_movements WHERE reference_id = $1 AND kit_product_id = $2 AND type = 'out'`,
      [troca.id, kitA])).n);
    expect(saiu).toBe(5);
    expect(Number((await um('SELECT unit_cost FROM sale_items WHERE sale_id = $1', [troca.id])).unit_cost)).toBe(93.5);
    expect(Number((await um('SELECT count(*) AS n FROM sale_item_kit_components WHERE sale_id = $1', [troca.id])).n)).toBe(5);
    // Na venda original fica com a cliente 1 kit: 1 de cada componente.
    const { rows: liquido } = await q(`SELECT product_id, SUM(CASE WHEN type = 'out' THEN quantity ELSE -quantity END)::float AS n
                                         FROM stock_movements WHERE reference_id = $1 AND kit_product_id = $2 GROUP BY product_id`, [saleId, kitA]);
    expect(liquido).toHaveLength(5);
    expect(liquido.every((x) => x.n === 1)).toBe(true);
  });
});

describe('8. kit pronto', () => {
  test('criar, montar, desmontar e os 409', async () => {
    const r = await request(app).post(`${base}/kits`).send({
      nome: 'Kit Banho', preco: 70, kit_modo: 'pronto',
      itens: [{ product_id: P.sabonete, quantidade: 2 }, { product_id: P.locao, quantidade: 1 }],
    });
    expect(r.status).toBe(201);
    kitB = r.body.kit.id;
    const antes = await saldos();
    const m = await request(app).post(`${base}/kits/${kitB}/montar`).send({ quantidade: 2 });
    expect(m.status).toBe(200);
    expect(m.body.kit).toMatchObject({ estoque: 2, kit_modo: 'pronto' });
    let s = await saldos();
    expect(s.sabonete).toBe(antes.sabonete - 4);
    expect(s.locao).toBe(antes.locao - 2);
    const tipos = (await q(`SELECT reference_type, type, count(*)::int AS n FROM stock_movements WHERE reference_id = $1
                             GROUP BY 1, 2 ORDER BY 1, 2`, [kitB])).rows;
    expect(tipos).toEqual([{ reference_type: 'kit_montagem', type: 'in', n: 1 }, { reference_type: 'kit_montagem', type: 'out', n: 2 }]);

    const demais = await request(app).post(`${base}/kits/${kitB}/montar`).send({ quantidade: 50 });
    expect(demais.status).toBe(409);
    expect(demais.body.code).toBe('KIT_SEM_COMPONENTES');
    expect(demais.body.faltam.length).toBeGreaterThan(0);

    const d = await request(app).post(`${base}/kits/${kitB}/desmontar`).send({ quantidade: 1 });
    expect(d.status).toBe(200);
    expect(d.body.kit.estoque).toBe(1);
    s = await saldos();
    expect(s.sabonete).toBe(antes.sabonete - 2);
    const dd = await request(app).post(`${base}/kits/${kitB}/desmontar`).send({ quantidade: 5 });
    expect(dd.status).toBe(409);
    expect(dd.body.code).toBe('KIT_SEM_ESTOQUE');
    const naHora = await request(app).post(`${base}/kits/${kitA}/montar`).send({ quantidade: 1 });
    expect(naHora.status).toBe(409);
    expect(naHora.body.code).toBe('KIT_NAO_E_PRONTO');
  });

  test('catalogo do kit pronto: o proprio saldo', async () => {
    const r = await request(app).get(`${base}/products`);
    expect(r.body.products.find((p) => p.id === kitB)).toMatchObject({ stock_qty: 1, kit_modo: 'pronto' });
  });

  test('venda do kit pronto: sai do kit, como produto comum; o kit vai aberto', async () => {
    const antes = await saldos();
    const r = await vender([{ product_id: kitB, quantity: 1, unit_price: 70, product_name_snapshot: 'Kit Banho' }]);
    expect(r.status).toBe(201);
    expect(await saldo(kitB)).toBe(0);
    expect(await saldos()).toEqual(antes);
    const aberto = (await q('SELECT kit_modo, quantidade::float AS q FROM sale_item_kit_components WHERE sale_id = $1 ORDER BY ordem', [r.body.sale.id])).rows;
    expect(aberto).toEqual([{ kit_modo: 'pronto', q: 2 }, { kit_modo: 'pronto', q: 1 }]);
    const c = await request(app).delete(`${base}/pdv/sale/${r.body.sale.id}`);
    expect(c.status).toBe(200);
    expect(await saldo(kitB)).toBe(1);
    expect(await saldos()).toEqual(antes);
  });

  test('desfazer kit pronto com estoque: 409; mudar para na hora com estoque: 409', async () => {
    const del = await request(app).delete(`${base}/kits/${kitB}`);
    expect(del.status).toBe(409);
    expect(del.body.code).toBe('KIT_COM_ESTOQUE');
    const put = await request(app).put(`${base}/kits/${kitB}`).send({
      nome: 'Kit Banho', preco: 70, kit_modo: 'na_hora', itens: [{ product_id: P.sabonete, quantidade: 2 }],
    });
    expect(put.status).toBe(409);
    expect(put.body.code).toBe('KIT_COM_ESTOQUE');
    await request(app).post(`${base}/kits/${kitB}/desmontar`).send({ quantidade: 1 });
    const ok = await request(app).delete(`${base}/kits/${kitB}`);
    expect(ok.status).toBe(200);
    expect(ok.body.deleted).toBe(true);
  });
});

describe('9. venda offline sincronizada', () => {
  test('tira os componentes do kit na hora', async () => {
    const antes = await saldos();
    const saleId = uuid();
    const r = await request(app).post(`${base}/sync/push`)
      .set('X-Aura-Device', aparelho).set('X-Aura-App', 'desktop/1.4.0')
      .send({
        device_id: aparelho,
        ops: [{
          op_id: uuid(), device_seq: 1, tipo: 'venda.criar', feito_em: new Date(Date.now() - 60000).toISOString(),
          fuso: 'America/Sao_Paulo', sessao_local_id: null, user_id: donoId,
          payload: {
            sale_id: saleId, itens: [{ product_id: kitA, variant_id: null, quantidade: 1, preco_unit: 169 }],
            pagamentos: [{ method: 'dinheiro', value: 169 }],
            customer_id: null, customer_local_id: null, seller_id: null, notes: null,
          },
        }],
      });
    expect(r.status).toBe(200);
    expect(r.body.resultados[0]).toMatchObject({ server_id: saleId });
    const depois = await saldos();
    for (const k of ['perfume', 'locao', 'sabonete', 'necessaire', 'caixa']) expect(depois[k]).toBe(antes[k] - 1);
    expect(await saldo(kitA)).toBe(0);
    const n = Number((await um(`SELECT count(*) AS n FROM stock_movements WHERE reference_id = $1 AND kit_product_id = $2`, [saleId, kitA])).n);
    expect(n).toBe(5);
    expect(Number((await um('SELECT unit_cost FROM sale_items WHERE sale_id = $1', [saleId])).unit_cost)).toBe(93.5);
  });
});

describe('9b. pedido da loja on-line', () => {
  test('confirmar tira os componentes do kit na hora; cancelar devolve', async () => {
    await q('ALTER TABLE digital_order_items ADD COLUMN IF NOT EXISTS variant_id UUID');
    const orderId = uuid();
    await q(`INSERT INTO digital_orders (id, company_id, order_number, customer_name, customer_phone, subtotal, total, status, payment_method)
             VALUES ($1, $2, 9001, 'Cliente Fixture', '11999990000', 338, 338, 'confirmed', 'pix')`, [orderId, loja]);
    await q(`INSERT INTO digital_order_items (order_id, product_id, variant_id, product_name, unit_price, quantity, subtotal)
             VALUES ($1, $2, NULL, 'Kit Dia das Mães', 169, 2, 338)`, [orderId, kitA]);
    const { baixarEstoqueDoPedido } = require('../src/services/digitalOrderConfirmation');
    const { devolverEstoqueDoPedido } = require('../src/services/devolucaoDoEstoqueDoPedido');
    const db = require('../src/config/database');
    const conn = await db.connect();
    const antes = await saldos();
    const order = await um('SELECT * FROM digital_orders WHERE id = $1', [orderId]);
    const r = await baixarEstoqueDoPedido(conn, order);
    expect(r.baixou).toBe(true);
    const depois = await saldos();
    for (const k of ['perfume', 'locao', 'sabonete', 'necessaire', 'caixa']) expect(depois[k]).toBe(antes[k] - 2);
    expect(await saldo(kitA)).toBe(0);
    await q(`UPDATE digital_orders SET status = 'cancelled', cancelled_at = NOW(), cancel_kind = 'cancelado_pela_loja' WHERE id = $1`, [orderId]);
    expect(await devolverEstoqueDoPedido(orderId, { client: conn })).toEqual({ devolvido: true, itens: 1 });
    expect(await saldos()).toEqual(antes);
    expect(await saldo(kitA)).toBe(0);
  });
});

describe('11. devolucao do crediario, cancelar troca e desfazer kit com historico', () => {
  const COMPS = ['perfume', 'locao', 'sabonete', 'necessaire', 'caixa'];
  const cliente = uuid();

  beforeAll(async () => {
    await q(`UPDATE companies SET pdv_settings = '{"crediario_enabled": true}'::jsonb WHERE id = $1`, [loja]);
    await q(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Cliente Fixture Kit')`, [cliente, loja]);
    await q(`UPDATE products SET stock_qty = stock_qty + 20 WHERE id = ANY($1::uuid[])`, [COMPS.map((k) => P[k])]);
  });
  afterAll(async () => {
    await q(`UPDATE companies SET pdv_settings = '{}'::jsonb WHERE id = $1`, [loja]);
  });

  test('crediario: devolver 1 de 2 kits volta 1 de cada componente; cancelar a devolucao retira de novo', async () => {
    const v = await vender([linhaKitA(2)], { customer_id: cliente, payment_method: 'crediario', installments: 2 });
    if (v.status !== 201) throw new Error(JSON.stringify(v.body));
    const saleId = v.body.sale.id;
    const item = await um('SELECT id FROM sale_items WHERE sale_id = $1', [saleId]);
    const depoisDaVenda = await saldos();

    const d = await request(app).post(`${base}/credit/sales/${saleId}/refund`).send({ items: [{ sale_item_id: item.id, quantity: 1 }] });
    if (d.status !== 201) throw new Error(JSON.stringify(d.body));
    let s = await saldos();
    for (const k of COMPS) expect(s[k]).toBe(depoisDaVenda[k] + 1);
    expect(await saldo(kitA)).toBe(0);

    const c = await request(app).post(`${base}/sales/${d.body.devolucao_sale_id}/cancel`).send({ reason: 'teste' });
    if (c.status !== 200) throw new Error(JSON.stringify(c.body));
    s = await saldos();
    expect(s).toEqual(depoisDaVenda);
    expect(await saldo(kitA)).toBe(0);

    // A venda inteira cancelada agora devolve os 2 kits.
    const fim = await request(app).post(`${base}/sales/${saleId}/cancel`).send({ reason: 'teste' });
    if (fim.status !== 200) throw new Error(JSON.stringify(fim.body));
    s = await saldos();
    for (const k of COMPS) expect(s[k]).toBe(depoisDaVenda[k] + 2);
    expect(await saldo(kitA)).toBe(0);
  });

  test('cancelar a troca: os componentes devolvidos saem de novo e os do kit novo voltam', async () => {
    const v = await vender([linhaKitA(2)]);
    expect(v.status).toBe(201);
    const saleId = v.body.sale.id;
    const item = await um('SELECT id FROM sale_items WHERE sale_id = $1', [saleId]);
    const depoisDaVenda = await saldos();
    const t = await request(app).post(`${base}/pdv/troca`).send({
      original_sale_ids: [saleId],
      returned_items: [{ original_sale_id: saleId, original_sale_item_id: item.id, product_id: kitA, quantity: 1, unit_price: 169 }],
      new_items: [{ product_id: P.sabonete, quantity: 1, unit_price: 169, product_name_snapshot: 'Sabonete Âmbar' }],
    });
    if (![200, 201].includes(t.status)) throw new Error(JSON.stringify(t.body));
    let s = await saldos();
    expect(s.perfume).toBe(depoisDaVenda.perfume + 1);
    expect(s.sabonete).toBe(depoisDaVenda.sabonete); // +1 do kit, -1 levado
    const troca = await um(`SELECT id FROM sales WHERE exchange_of_sale_id = $1 AND type = 'troca'`, [saleId]);
    const c = await request(app).post(`${base}/sales/${troca.id}/cancel`).send({ reason: 'teste' });
    if (c.status !== 200) throw new Error(JSON.stringify(c.body));
    s = await saldos();
    expect(s).toEqual(depoisDaVenda);
    expect(await saldo(kitA)).toBe(0);
    const fim = await request(app).post(`${base}/sales/${saleId}/cancel`).send({ reason: 'teste' });
    if (fim.status !== 200) throw new Error(JSON.stringify(fim.body));
    s = await saldos();
    for (const k of COMPS) expect(s[k]).toBe(depoisDaVenda[k] + 2);
  });

  test('desfazer kit com venda: so arquiva; cancelar devolve os componentes e a nota segue aberta', async () => {
    const k = await request(app).post(`${base}/kits`).send({
      nome: 'Kit Viagem', preco: 50, itens: [{ product_id: P.sabonete, quantidade: 2 }, { product_id: P.necessaire, quantidade: 1 }],
    });
    expect(k.status).toBe(201);
    const kitV = k.body.kit.id;
    const antes = await saldos();
    const v = await vender([{ product_id: kitV, quantity: 1, unit_price: 50, product_name_snapshot: 'Kit Viagem' }]);
    expect(v.status).toBe(201);
    const del = await request(app).delete(`${base}/kits/${kitV}`);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true, id: kitV, archived: true });
    expect(await um('SELECT is_active, kit_modo FROM products WHERE id = $1', [kitV])).toEqual({ is_active: false, kit_modo: 'na_hora' });
    expect((await um('SELECT product_id FROM sale_items WHERE sale_id = $1', [v.body.sale.id])).product_id).toBe(kitV);
    expect((await request(app).get(`${base}/kits`)).body.kits.some((x) => x.id === kitV)).toBe(false);

    const { abrirKitsNaNota } = require('../src/services/kitNaNota');
    const abertos = await abrirKitsNaNota(require('../src/config/database'), {
      companyId: loja, saleId: v.body.sale.id, itens: [{ product_id: kitV, quantity: 1, unit_price: 50 }],
    });
    expect(abertos.map((x) => x.product_id)).toEqual([P.sabonete, P.necessaire]);

    const c = await request(app).delete(`${base}/pdv/sale/${v.body.sale.id}`);
    expect(c.status).toBe(200);
    expect(await saldos()).toEqual(antes);
  });

  test('so consulta de estoque, sem Caixa: nao ve preco, soma, custo nem margem do kit, e nao grava', async () => {
    const { somenteLeituraEmConsulta, semCustoEmConsulta } = require('../src/middleware/estoqueSoConsulta');
    const membro = uuid();
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Consulta')`,
      [membro, `fixture-${membro}@example.test`]);
    await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, status, is_active)
             VALUES ($1, $2, 'estoquista', '{"estoque": true, "estoque_consulta": true}'::jsonb, 'active', true)`, [loja, membro]);
    const consulta = express();
    consulta.use(express.json());
    consulta.use((req, res, next) => { req.user = { id: membro, role: 'client', plan: 'negocio' }; req.companyRole = 'estoquista'; next(); });
    consulta.use('/companies/:id/kits', somenteLeituraEmConsulta);
    consulta.use('/companies/:id/kits', semCustoEmConsulta(['custo', 'margem']));
    consulta.use('/companies/:id/kits', require('../src/routes/kits'));
    const r = await request(consulta).get(`${base}/kits/${kitA}`);
    expect(r.status).toBe(200);
    expect(r.body.kit.nome).toBe('Kit Dia das Mães');
    for (const campo of ['preco', 'custo', 'margem', 'soma_separados']) expect(r.body.kit).not.toHaveProperty(campo);
    for (const campo of ['preco_sozinho', 'custo']) expect(r.body.kit.itens[0]).not.toHaveProperty(campo);
    expect(r.body.kit.itens[0]).toHaveProperty('estoque');
    const w = await request(consulta).post(`${base}/kits/${kitA}/montar`).send({ quantidade: 1 });
    expect(w.status).toBe(403);
  });
});

describe('10. pdv_settings.kits', () => {
  test('ausente = so perfumaria; o GET e o PUT devolvem o valor efetivo', async () => {
    let r = await request(app).get(`${base}/pdv-settings`);
    expect(r.body.settings.kits).toBe(false);
    await q(`UPDATE companies SET segment = 'perfumaria' WHERE id = $1`, [loja]);
    r = await request(app).get(`${base}/pdv-settings`);
    expect(r.body.settings.kits).toBe(true);
    // O app salva o objeto inteiro: kits igual ao da frente nao grava nada.
    r = await request(app).put(`${base}/pdv-settings`).send({ settings: { ...r.body.settings } });
    expect(r.status).toBe(200);
    expect(r.body.settings.kits).toBe(true);
    expect((await um('SELECT pdv_settings FROM companies WHERE id = $1', [loja])).pdv_settings).not.toHaveProperty('kits');
    r = await request(app).put(`${base}/pdv-settings`).send({ settings: { kits: false } });
    expect(r.body.settings.kits).toBe(false);
    expect((await um('SELECT pdv_settings FROM companies WHERE id = $1', [loja])).pdv_settings.kits).toBe(false);
    r = await request(app).put(`${base}/pdv-settings`).send({ settings: { allow_sale_without_stock: false } });
    expect(r.body.settings.kits).toBe(false);
    r = await request(app).put(`${base}/pdv-settings`).send({ settings: { kits: null } });
    expect(r.body.settings.kits).toBe(true);
    expect((await um('SELECT pdv_settings FROM companies WHERE id = $1', [loja])).pdv_settings).not.toHaveProperty('kits');
    r = await request(app).put(`${base}/pdv-settings`).send({ settings: { kits: 'sim' } });
    expect(r.status).toBe(400);
  });
});

