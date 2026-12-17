// ============================================================
// AURA. — Perfumaria, fase 0 (migration 515) — Postgres real
//
//   1. grade: o GET das variacoes expoe prices, costs e nao_vende (mapas
//      paralelos ao matrix); o PUT grava os tres na combinacao que continua
//      e na nova; PUT sem os mapas (app antigo) deixa o gravado como esta;
//      chave fora do mapa que veio = sem valor proprio; valor invalido = 400
//   2. venda do tester: 409 APRESENTACAO_NAO_VENDE no POST /pdv/sale (nos
//      dois caminhos), no item somado a venda, na comanda e na troca; nada
//      gravado, estoque intacto
//   3. unit_cost da linha = COALESCE(v.cost_override, p.cost_price); o preco
//      e o que veio do Caixa
//   4. bipe: variant_nao_vende (e o code) no codigo do tester; nao_vende em
//      cada variante da lista; o seletor do Caixa (GET /:pid/variants) tambem
//   5. loja on-line: o tester nao aparece no payload, nao conta como saldo e
//      o pedido com ele e "indisponivel"
//   6. frente: CNAE 4772-5/00 sugere perfumaria; o banco aceita a frente e
//      ela nao liga nenhuma flag
//
// Mesmo arranjo de salao.mesas.banco.test.js: tudo numa transacao revertida
// no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT. Todas as
// consultas passam por uma fila so (a da rota e as de fundo, depois da
// resposta), para um SAVEPOINT nunca abrir no meio de outro.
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

jest.setTimeout(60000);

let pool;
let client;
let app;

const donoId = uuid();
const loja = uuid();
const base = `/companies/${loja}`;
const EAN = { edp100: '2990000000101', edp50: '2990000000102', tester: '2990000000103', linha: '2990000000100' };
const EDP100 = 'Eau de Parfum · 100 ml';
const EDP50 = 'Eau de Parfum · 50 ml';
const TESTER = 'Tester · 100 ml';
const K100 = `|${EDP100}`;
const K50 = `|${EDP50}`;
const KT = `|${TESTER}`;

let pid;          // a linha "Noite de Âmbar"
const V = {};     // id de cada apresentacao

async function q(sql, params) { return client.query(sql, params); }

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  // Uma fila so: o que a rota faz na conexao dela e o que roda pelo pool
  // (inclusive depois da resposta) entram em ordem. db.query vai num
  // SAVEPOINT proprio, como uma unidade: se falhar, nao envenena a transacao.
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
      // Abertura da venda num envio so (services/vendaRapida.abrir): o
      // BEGIN do comeco vira o SAVEPOINT da rota.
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

  // O PUT das variacoes le products.color/size, colunas que o banco de
  // producao tem e o schema montado pelas migrations nao. So nesta transacao.
  await q(`ALTER TABLE products ADD COLUMN IF NOT EXISTS color TEXT, ADD COLUMN IF NOT EXISTS size TEXT`);

  await q(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Perfumaria')`,
    [donoId, `fixture-${donoId}@example.test`]
  );
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings)
     VALUES ($1, $2, 'Fixture Perfumes LTDA', 'Perfumes', 'negocio', '{"comanda_enabled": true}'::jsonb)`,
    [loja, donoId]
  );
  const { rows } = await q(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, barcode)
     VALUES ($1, 'Noite de Âmbar', 300, 100, 0, $2) RETURNING id`,
    [loja, EAN.linha]
  );
  pid = rows[0].id;

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId, role: 'client', plan: 'negocio' }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/products', require('../src/routes/productsVariations'));
  app.use('/companies/:id/products', require('../src/routes/products'));
  app.use('/companies/:id/pdv', require('../src/routes/scanner'));
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id', require('../src/routes/transactionSale'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
});

afterAll(async () => {
  delete process.env.PDV_VENDA_CAMINHO;
  // O que a venda grava depois da resposta (avisos, contadores) ainda pode
  // estar na fila: espera antes de reverter.
  await new Promise((r) => setTimeout(r, 300));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

async function apresentacoes() {
  const { rows } = await q(
    `SELECT pv.id, pv.is_active, pv.stock_qty::int AS estoque, pv.barcode,
            pv.price_override::float AS preco, pv.cost_override::float AS custo, pv.nao_vende,
            MAX(pvv.value) FILTER (WHERE pvv.attribute_name = 'Tamanho') AS tamanho
       FROM product_variants pv
       LEFT JOIN product_variant_values pvv ON pvv.variant_id = pv.id
      WHERE pv.product_id = $1
      GROUP BY pv.id`,
    [pid]
  );
  const por = {};
  for (const r of rows) if (r.is_active) por[r.tamanho] = r;
  return por;
}

async function contar(sql, params) {
  const { rows } = await q(sql, params);
  return Number(rows[0].n);
}

// O corpo do 409 do tester, igual em todo caminho que vende.
const ESPERADO = {
  error: 'Este item é tester e não pode ser vendido.',
  code: 'APRESENTACAO_NAO_VENDE',
};

const vendasDaLoja = () => contar('SELECT COUNT(*) AS n FROM sales WHERE company_id = $1', [loja]);

describe('grade da perfumaria: prices, costs e nao_vende', () => {
  test('PUT grava os tres mapas e o GET devolve do mesmo jeito', async () => {
    const put = await request(app).put(`${base}/products/${pid}/variations`).send({
      colors: [],
      sizes: [EDP100, EDP50, TESTER],
      matrix: { [K100]: 4, [K50]: 6, [KT]: 1 },
      barcodes: { [K100]: EAN.edp100, [K50]: EAN.edp50, [KT]: EAN.tester },
      prices: { [K100]: 389.9, [K50]: '249,90' },
      costs: { [K100]: 142.5, [KT]: 142.5 },
      nao_vende: { [KT]: true },
    });
    expect(put.status).toBe(200);

    const a = await apresentacoes();
    V.edp100 = a[EDP100].id; V.edp50 = a[EDP50].id; V.tester = a[TESTER].id;
    expect(a[EDP100]).toMatchObject({ preco: 389.9, custo: 142.5, nao_vende: false, estoque: 4 });
    expect(a[EDP50]).toMatchObject({ preco: 249.9, custo: null, nao_vende: false, estoque: 6 });
    expect(a[TESTER]).toMatchObject({ preco: null, custo: 142.5, nao_vende: true, estoque: 1 });

    const get = await request(app).get(`${base}/products/${pid}/variations`);
    expect(get.status).toBe(200);
    expect(get.body.mode).toBe('size');
    expect(get.body.matrix).toEqual({ [K100]: 4, [K50]: 6, [KT]: 1 });
    expect(get.body.prices).toEqual({ [K100]: 389.9, [K50]: 249.9 });
    expect(get.body.costs).toEqual({ [K100]: 142.5, [KT]: 142.5 });
    expect(get.body.nao_vende).toEqual({ [KT]: true });
  });

  test('PUT sem os mapas (app antigo) nao apaga preco, custo nem tester', async () => {
    const put = await request(app).put(`${base}/products/${pid}/variations`).send({
      colors: [],
      sizes: [EDP100, EDP50, TESTER],
      matrix: { [K100]: 5, [K50]: 6, [KT]: 1 },
      barcodes: { [K100]: EAN.edp100, [K50]: EAN.edp50, [KT]: EAN.tester },
    });
    expect(put.status).toBe(200);
    const a = await apresentacoes();
    // Mesma linha (mesmo id), estoque novo, o resto como estava.
    expect(a[EDP100]).toMatchObject({ id: V.edp100, estoque: 5, preco: 389.9, custo: 142.5, nao_vende: false });
    expect(a[EDP50]).toMatchObject({ id: V.edp50, preco: 249.9, custo: null });
    expect(a[TESTER]).toMatchObject({ id: V.tester, custo: 142.5, nao_vende: true });
  });

  test('mapa que veio: chave ausente ou vazia volta a usar o do produto; so o mapa que veio muda', async () => {
    const put = await request(app).put(`${base}/products/${pid}/variations`).send({
      colors: [],
      sizes: [EDP100, EDP50, TESTER],
      matrix: { [K100]: 5, [K50]: 6, [KT]: 1 },
      barcodes: { [K100]: EAN.edp100, [K50]: EAN.edp50, [KT]: EAN.tester },
      prices: { [K100]: 399, [K50]: '' },
    });
    expect(put.status).toBe(200);
    const a = await apresentacoes();
    expect(a[EDP100]).toMatchObject({ preco: 399, custo: 142.5 });
    expect(a[EDP50]).toMatchObject({ preco: null });
    // costs e nao_vende nao vieram: ficaram.
    expect(a[TESTER]).toMatchObject({ custo: 142.5, nao_vende: true });
  });

  test('apresentacao nova nasce com o preco, o custo e o tester do corpo', async () => {
    const EDT = 'Eau de Toilette · 30 ml';
    const put = await request(app).put(`${base}/products/${pid}/variations`).send({
      colors: [],
      sizes: [EDP100, EDP50, TESTER, EDT],
      matrix: { [K100]: 5, [K50]: 6, [KT]: 1, [`|${EDT}`]: 2 },
      barcodes: { [K100]: EAN.edp100, [K50]: EAN.edp50, [KT]: EAN.tester },
      prices: { [K100]: 399, [`|${EDT}`]: 159.9 },
      costs: { [K100]: 142.5, [KT]: 142.5, [`|${EDT}`]: 55 },
      nao_vende: { [KT]: true },
    });
    expect(put.status).toBe(200);
    const a = await apresentacoes();
    expect(a[EDT]).toMatchObject({ preco: 159.9, custo: 55, nao_vende: false, estoque: 2 });
    expect(a[TESTER]).toMatchObject({ id: V.tester, nao_vende: true });
    // Tira a EDT de novo (com confirmacao: tem estoque) para os testes abaixo.
    const volta = await request(app).put(`${base}/products/${pid}/variations`).send({
      colors: [], sizes: [EDP100, EDP50, TESTER],
      matrix: { [K100]: 5, [K50]: 6, [KT]: 1 },
      barcodes: { [K100]: EAN.edp100, [K50]: EAN.edp50, [KT]: EAN.tester },
      confirmar_remocao_com_estoque: true,
    });
    expect(volta.status).toBe(200);
  });

  test('valor que nao e numero a partir de zero: 400 e nada muda', async () => {
    for (const corpo of [{ prices: { [K100]: 'caro' } }, { costs: { [K100]: -1 } }, { prices: [1, 2] }]) {
      const r = await request(app).put(`${base}/products/${pid}/variations`).send({
        colors: [], sizes: [EDP100, EDP50, TESTER], matrix: { [K100]: 9, [K50]: 6, [KT]: 1 }, ...corpo,
      });
      expect(r.status).toBe(400);
    }
    const r = await request(app).put(`${base}/products/${pid}/variations`).send({
      colors: [], sizes: [EDP100], matrix: { [K100]: 9 }, prices: { [K100]: 'caro' },
    });
    expect(r.body.error).toBe('Preço inválido: "caro". Use um valor a partir de zero.');
    const a = await apresentacoes();
    expect(a[EDP100]).toMatchObject({ estoque: 5, preco: 399 });
  });

  test('o seletor do Caixa (GET /:pid/variants e o lote) traz nao_vende e cost_override', async () => {
    const campos = (v) => [v.id, { nao_vende: v.nao_vende, cost_override: v.cost_override }];
    const ESPERADO_SELETOR = {
      [V.edp100]: { nao_vende: false, cost_override: '142.50' },
      [V.edp50]: { nao_vende: false, cost_override: null },
      [V.tester]: { nao_vende: true, cost_override: '142.50' },
    };
    // Em producao quem responde e routes/products.js (montado antes de
    // routes/variants.js): os dois devolvem os mesmos campos.
    const um = await request(app).get(`${base}/products/${pid}/variants`);
    expect(um.status).toBe(200);
    expect(Object.fromEntries(um.body.variants.map(campos))).toEqual(ESPERADO_SELETOR);

    const soVariants = express();
    soVariants.use(express.json());
    soVariants.use('/companies/:id/products/:pid/variants', require('../src/routes/variants'));
    const doVariants = await request(soVariants).get(`${base}/products/${pid}/variants`);
    expect(doVariants.status).toBe(200);
    const ativas = doVariants.body.variants.filter((v) => v.is_active);
    expect(Object.fromEntries(ativas.map(campos))).toEqual(ESPERADO_SELETOR);

    const lote = await request(app).get(`${base}/products/variants`).query({ product_ids: pid });
    expect(Object.fromEntries(lote.body.variants_by_product[pid].map(campos))).toEqual(ESPERADO_SELETOR);
  });
});

describe('venda do tester: 409 APRESENTACAO_NAO_VENDE', () => {

  test.each(['rapido', 'fila'])('POST /pdv/sale (caminho %s): recusa e nao grava nada', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    const antes = await vendasDaLoja();
    const r = await request(app).post(`${base}/pdv/sale`).send({
      payment_method: 'dinheiro',
      items: [
        { product_id: pid, variant_id: V.edp50, quantity: 1, unit_price: 300, product_name_snapshot: 'Noite de Âmbar' },
        { product_id: pid, variant_id: V.tester, quantity: 1, unit_price: 300, product_name_snapshot: 'Noite de Âmbar' },
      ],
    });
    delete process.env.PDV_VENDA_CAMINHO;
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ ...ESPERADO, product_id: pid, variant_id: V.tester });
    expect(await vendasDaLoja()).toBe(antes);
    const a = await apresentacoes();
    expect(a[TESTER].estoque).toBe(1);
    expect(a[EDP50].estoque).toBe(6);
  });

  test('comanda: o tester nao e lancado (e a comanda nao abre)', async () => {
    const r = await request(app).post(`${base}/comandas/5/items`).send({
      items: [{ name: 'Noite de Âmbar (Tester)', product_id: pid, variant_id: V.tester, quantity: 1, unit_price: 300 }],
    });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ ...ESPERADO, product_id: pid, variant_id: V.tester });
    expect(await contar('SELECT COUNT(*) AS n FROM pdv_comandas WHERE company_id = $1', [loja])).toBe(0);

    const ok = await request(app).post(`${base}/comandas/5/items`).send({
      items: [{ name: 'Noite de Âmbar (50 ml)', product_id: pid, variant_id: V.edp50, quantity: 1, unit_price: 249.9 }],
    });
    expect([200, 201]).toContain(ok.status);
  });
});

describe('unit_cost da linha: o custo da apresentacao, senao o do produto', () => {
  let saleId;

  test.each(['rapido', 'fila'])('caminho %s: preco do Caixa, custo da apresentacao', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    const r = await request(app).post(`${base}/pdv/sale`).send({
      payment_method: 'dinheiro',
      items: [
        { product_id: pid, variant_id: V.edp100, quantity: 1, unit_price: 399, product_name_snapshot: 'Noite de Âmbar' },
        { product_id: pid, variant_id: V.edp50, quantity: 1, unit_price: 300, product_name_snapshot: 'Noite de Âmbar' },
      ],
    });
    delete process.env.PDV_VENDA_CAMINHO;
    expect(r.status).toBe(201);
    saleId = r.body.sale.id;
    const { rows } = await q(
      `SELECT variant_id, unit_price::float AS preco, unit_cost::float AS custo FROM sale_items WHERE sale_id = $1`,
      [saleId]
    );
    const por = Object.fromEntries(rows.map((x) => [x.variant_id, x]));
    expect(por[V.edp100]).toMatchObject({ preco: 399, custo: 142.5 });
    // 50 ml sem custo proprio: o do produto (100). Preco: o que o Caixa mandou.
    expect(por[V.edp50]).toMatchObject({ preco: 300, custo: 100 });
  });

  test('somar o tester a uma venda feita (Financeiro): 409, venda intacta', async () => {
    const { rows } = await q(
      `SELECT id FROM transactions WHERE company_id = $1 AND idempotency_key = $2`,
      [loja, `pdv-sale-${saleId}`]
    );
    expect(rows.length).toBe(1);
    const antes = await contar('SELECT COUNT(*) AS n FROM sale_items WHERE sale_id = $1', [saleId]);
    const r = await request(app).post(`${base}/transactions/${rows[0].id}/sale-items`).send({
      product_id: pid, variant_id: V.tester, quantity: 1,
    });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ ...ESPERADO, product_id: pid, variant_id: V.tester });
    expect(await contar('SELECT COUNT(*) AS n FROM sale_items WHERE sale_id = $1', [saleId])).toBe(antes);
  });

  test('troca que leva o tester: 409, nada gravado', async () => {
    const { rows: itens } = await q(
      `SELECT id, product_id, variant_id, quantity, unit_price FROM sale_items WHERE sale_id = $1 AND variant_id = $2`,
      [saleId, V.edp50]
    );
    const antes = await vendasDaLoja();
    const r = await request(app).post(`${base}/pdv/troca`).send({
      original_sale_ids: [saleId],
      returned_items: [{
        original_sale_id: saleId, original_sale_item_id: itens[0].id,
        product_id: pid, variant_id: V.edp50, quantity: 1, unit_price: 300,
      }],
      new_items: [{ product_id: pid, variant_id: V.tester, quantity: 1, unit_price: 300 }],
    });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ ...ESPERADO, product_id: pid, variant_id: V.tester });
    expect(await vendasDaLoja()).toBe(antes);
    expect((await apresentacoes())[TESTER].estoque).toBe(1);
  });
});

describe('bipe do Caixa', () => {
  test('codigo do tester: variant_nao_vende, code e aviso', async () => {
    const r = await request(app).get(`${base}/pdv/scan/${EAN.tester}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      source: 'variant_barcode', variant_id: V.tester, variant_nao_vende: true,
      code: 'APRESENTACAO_NAO_VENDE', aviso: 'Este item é tester e não pode ser vendido.',
    });
  });

  test('codigo de uma apresentacao que vende: variant_nao_vende false, sem code', async () => {
    const r = await request(app).get(`${base}/pdv/scan/${EAN.edp100}`);
    expect(r.body).toMatchObject({ source: 'variant_barcode', variant_id: V.edp100, variant_nao_vende: false });
    expect(r.body.code).toBeUndefined();
  });

  test('codigo da linha: cada variante da lista traz nao_vende', async () => {
    const r = await request(app).get(`${base}/pdv/scan/${EAN.linha}`);
    expect(r.body.source).toBe('barcode');
    const porId = Object.fromEntries(r.body.product.variants.map((v) => [v.id, v.nao_vende]));
    expect(porId).toEqual({ [V.edp100]: false, [V.edp50]: false, [V.tester]: true });
  });
});

describe('loja on-line', () => {
  test('o payload publico nao traz o tester', async () => {
    const { fetchVariantesPorProduto } = require('../src/services/storefrontBuilder');
    const por = await fetchVariantesPorProduto([pid]);
    expect(por[pid].map((v) => v.id).sort()).toEqual([V.edp100, V.edp50].sort());
  });

  test('tester nao conta como saldo na vitrine (EM_ESTOQUE)', async () => {
    const { EM_ESTOQUE } = require('../src/services/catalogoPaginado');
    const { rows: [linha] } = await q(
      `INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, 'Linha so com tester', 200, 3) RETURNING id`,
      [loja]
    );
    await q(`INSERT INTO product_variants (product_id, sku_suffix, stock_qty, nao_vende) VALUES ($1, 'TESTER', 3, true)`, [linha.id]);
    const emEstoque = async (id) => (await q(`SELECT ${EM_ESTOQUE} AS ok FROM products WHERE id = $1`, [id])).rows[0].ok;
    expect(await emEstoque(linha.id)).toBe(false);
    expect(await emEstoque(pid)).toBe(true);
  });

  test('pedido com o tester na sacola: indisponivel', async () => {
    const { carregarPecas, conferirItem } = require('../src/services/itensDoPedidoOnline');
    const itens = [
      { product_id: pid, variant_id: V.tester, quantity: 1 },
      { product_id: pid, variant_id: V.edp100, quantity: 1 },
    ];
    const pecas = await carregarPecas(loja, itens);
    expect(conferirItem(itens[0], pecas)).toMatchObject({ motivo: 'indisponivel' });
    expect(conferirItem(itens[1], pecas)).toMatchObject({ variantId: V.edp100, preco: 399 });
  });
});

describe('frente perfumaria', () => {
  test('CNAE 4772-5/00 sugere perfumaria; o banco aceita e nada liga', async () => {
    const { suggestSegmentFromCnae, applySegment } = require('../src/services/segment');
    expect(suggestSegmentFromCnae('4772-5/00')).toBe('perfumaria');
    await q('SAVEPOINT frente');
    const out = await applySegment(client, loja, {
      segment: 'perfumaria', source: 'cnae',
      meta: { segment_suggested: 'perfumaria', cnae_principal: '4772500', cnae_descricao: 'Comercio varejista de cosmeticos' },
    });
    await q('RELEASE SAVEPOINT frente');
    expect(out.flags).toEqual({ matcon_enabled: false, otica_enabled: false, os_enabled: false, studio_enabled: false });
    const { rows: [c] } = await q(
      'SELECT segment, segment_suggested, segment_source, pdv_settings FROM companies WHERE id = $1',
      [loja]
    );
    expect(c).toMatchObject({ segment: 'perfumaria', segment_suggested: 'perfumaria', segment_source: 'cnae' });
    expect(c.pdv_settings).toEqual({ comanda_enabled: true });
  });
});
