// ============================================================
// AURA. — Lotes e validade (Perfumaria fase 1, migration 516) — Postgres real
//
//   1. entrada de um produto (stock-entries) com lote e validade: o lote
//      nasce com o id do movimento; sem lote nada nasce; 400 para validade
//      que não existe e lote com mais de 40 caracteres; grade por linha
//   2. "Chegou mercadoria" (stock-receipts) com lote no item e na linha da
//      grade, apontando para o movimento do recebimento
//   3. acerto: a venda come o "sem lote" e depois o lote mais próximo
//   4. tela Validades: lista e resumo (60 dias cumulativos, testers),
//      ?dias=30 corta a lista e não o resumo; consulta vê, não baixa
//   5. visão "Todas as lojas" (/me/validades): loja em cada lote, resumo somado
//   6. baixa: 409 acima do que resta, motivo inválido 400, motivo tester;
//      tira do lote e do saldo; movimento out/baixa_lote com custo do dia
//   7. lista do Caixa; loja sem controle: controle false e nenhuma lista
//   8. trava: 409 PRODUTO_VENCIDO no Caixa (dois caminhos), na comanda e no
//      item somado à venda (sem lote, a mensagem sem "lote X, "); a venda
//      offline passa; o modo avisa passa
//   9. controle desligado: a venda não consulta stock_lots
//  10. pdv-settings: valor efetivo pela frente; o padrão não é gravado
//
// Mesmo arranjo de perfumaria.apresentacoes.banco.test.js: tudo numa
// transação revertida no afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram
// SAVEPOINT; uma fila só para as consultas.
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
const { hojeNoBrasil } = require('../src/services/modoDaLoja');
const { somarDias, dataBr } = require('../src/services/lotes');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
let sqlLog = [];

const donoId = uuid();
const outroDono = uuid();
const consultaId = uuid();
const lojaP = uuid();   // perfumaria (controle ligado sozinho)
const lojaP2 = uuid();  // outra loja do mesmo dono
const lojaV = uuid();   // varejo de outro dono (controle desligado)
const base = `/companies/${lojaP}`;
const baseP2 = `/companies/${lojaP2}`;
const baseV = `/companies/${lojaV}`;

const HOJE = hojeNoBrasil();
const d = (n) => somarDias(HOJE, n);

let quem = { id: donoId, papel: 'owner' };
const P = {};   // produtos
const V = {};   // variantes

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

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
  const textoDe = (sql) => (typeof sql === 'string' ? sql : (sql && sql.text) || '');
  let qn = 0;
  db.query.mockImplementation((sql, params) => enfileirar(async () => {
    sqlLog.push(textoDe(sql));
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
      const texto = textoDe(sql);
      sqlLog.push(texto);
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

  await q(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES
       ($1, $4, 'x', 'Fixture Dono Lotes'), ($2, $5, 'x', 'Fixture Outro Dono'), ($3, $6, 'x', 'Fixture Consulta')`,
    [donoId, outroDono, consultaId,
      `fixture-${donoId}@example.test`, `fixture-${outroDono}@example.test`, `fixture-${consultaId}@example.test`]
  );
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, pdv_settings) VALUES
       ($1, $4, 'Fixture Perfumes LTDA', 'Perfumes Centro', 'negocio', 'perfumaria', '{"comanda_enabled": true}'::jsonb),
       ($2, $4, 'Fixture Perfumes 2 LTDA', 'Perfumes Shopping', 'negocio', 'perfumaria', '{}'::jsonb),
       ($3, $5, 'Fixture Mercadinho LTDA', 'Mercadinho', 'negocio', 'varejo', '{}'::jsonb)`,
    [lojaP, lojaP2, lojaV, donoId, outroDono]
  );
  await q(
    `INSERT INTO company_members (company_id, user_id, role_label, permissions)
     VALUES ($1, $2, 'employee', '{"estoque_consulta": true, "estoque": true}'::jsonb)`,
    [lojaP, consultaId]
  );

  const prod = async (loja, nome, extra = {}) => {
    const campos = { name: nome, price: 200, cost_price: 80, stock_qty: 0, ...extra };
    const cols = Object.keys(campos);
    const { rows } = await q(
      `INSERT INTO products (company_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
      [loja, ...Object.values(campos)]
    );
    return rows[0].id;
  };
  P.simples = await prod(lojaP, 'Água de Rosas', { stock_qty: 3 });
  P.recebido = await prod(lojaP, 'Brisa do Mar');
  P.semCodigo = await prod(lojaP, 'Hidratante Lavanda');
  P.grade = await prod(lojaP, 'Noite de Âmbar', { cost_price: 100 });
  P.daOutra = await prod(lojaP2, 'Flor de Laranjeira');
  P.mercado = await prod(lojaV, 'Iogurte', { stock_qty: 5 });
  P.cedro = await prod(lojaP, 'Cedro');
  P.comanda = await prod(lojaP, 'Vetiver', { stock_qty: 7 });

  const variante = async (pid, rotulo, extra = {}) => {
    const campos = { stock_qty: 0, is_active: true, nao_vende: false, ...extra };
    const cols = Object.keys(campos);
    const { rows } = await q(
      `INSERT INTO product_variants (product_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
      [pid, ...Object.values(campos)]
    );
    await q(`INSERT INTO product_variant_values (variant_id, attribute_name, value) VALUES ($1, 'Tamanho', $2)`, [rows[0].id, rotulo]);
    return rows[0].id;
  };
  V.edp100 = await variante(P.grade, 'Eau de Parfum · 100 ml', { cost_override: 142.5 });
  V.edp50 = await variante(P.grade, 'Eau de Parfum · 50 ml');
  V.tester = await variante(P.grade, 'Tester · 100 ml', { stock_qty: 1, nao_vende: true });

  // Lote vencido no mercadinho, gravado direto (a loja desligada nunca o
  // veria pela tela; serve para provar que a venda nao consulta).
  await q(
    `INSERT INTO stock_lots (company_id, product_id, lote, validade, quantidade, quantidade_entrada)
     VALUES ($1, $2, 'M1', $3, 5, 5)`,
    [lojaV, P.mercado, d(-3)]
  );

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: quem.id, role: 'client', plan: 'negocio' };
    req.companyRole = quem.papel;
    next();
  });
  app.use('/companies/:id/products', require('../src/routes/stockReceipts'));
  app.use('/companies/:id/products', require('../src/routes/productSuppliers'));
  app.use('/companies/:id/validades', require('../src/routes/validades').companyRouter);
  app.use('/me', require('../src/routes/validades').meRouter);
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
  app.post('/companies/:id/pdv/sale-offline', (req, res) => require('../src/routes/pdv').handleSale(req, res, {
    offline: { saleId: uuid(), criadoEm: new Date().toISOString(), feitoEm: new Date().toISOString(), deviceId: uuid() },
  }));
  app.use('/companies/:id/comandas', require('../src/routes/comandas'));
  app.use('/companies/:id', require('../src/routes/transactionSale'));
  app.use('/companies/:id', require('../src/routes/pdvSettings'));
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

const lotesDo = async (pid) => (await q(
  `SELECT id, variant_id, lote, to_char(validade, 'YYYY-MM-DD') AS validade, quantidade::float AS quantidade,
          quantidade_entrada::float AS entrada, stock_movement_id, company_id, zerado_em
     FROM stock_lots WHERE product_id = $1 ORDER BY lote NULLS LAST, variant_id`, [pid])).rows;
const saldo = async (pid) => Number((await um('SELECT stock_qty FROM products WHERE id = $1', [pid])).stock_qty);
const saldoVar = async (vid) => Number((await um('SELECT stock_qty FROM product_variants WHERE id = $1', [vid])).stock_qty);

function vender(loja, itens, extra = {}) {
  return request(app).post(`/companies/${loja}/pdv/sale`).send({ payment_method: 'dinheiro', items: itens, ...extra });
}

let saleIdP1;

describe('entrada com lote e validade', () => {
  test('um produto: o lote nasce com o movimento; sem lote nada nasce', async () => {
    const r = await request(app).post(`${base}/products/${P.simples}/stock-entries`)
      .send({ quantity: 5, lote: '  L-A ', validade: d(23) });
    expect(r.status).toBe(201);
    expect(r.body.after.stock_qty).toBe(8);
    let ls = await lotesDo(P.simples);
    expect(ls).toHaveLength(1);
    expect(ls[0]).toMatchObject({ lote: 'L-A', validade: d(23), quantidade: 5, entrada: 5, variant_id: null, company_id: lojaP });
    const mov = await um(`SELECT product_id, type, quantity::float AS q, reference_type FROM stock_movements WHERE id = $1`, [ls[0].stock_movement_id]);
    expect(mov).toEqual({ product_id: P.simples, type: 'in', q: 5, reference_type: 'entrada' });

    const sem = await request(app).post(`${base}/products/${P.simples}/stock-entries`).send({ quantity: 2 });
    expect(sem.status).toBe(201);
    expect(await lotesDo(P.simples)).toHaveLength(1);

    const b = await request(app).post(`${base}/products/${P.simples}/stock-entries`)
      .send({ quantity: 2, lote: 'L-B', validade: d(5) });
    expect(b.status).toBe(201);
    ls = await lotesDo(P.simples);
    expect(ls.map((l) => [l.lote, l.quantidade])).toEqual([['L-A', 5], ['L-B', 2]]);
    expect(await saldo(P.simples)).toBe(12);
  });

  test('validade que não existe e lote longo: 400 e nada grava', async () => {
    const r1 = await request(app).post(`${base}/products/${P.simples}/stock-entries`)
      .send({ quantity: 1, validade: '2027-02-30' });
    expect(r1.status).toBe(400);
    expect(r1.body.error).toBe('Validade inválida: "2027-02-30". Use uma data que exista, no formato AAAA-MM-DD.');
    const r2 = await request(app).post(`${base}/products/${P.simples}/stock-entries`)
      .send({ quantity: 1, lote: 'x'.repeat(41) });
    expect(r2.status).toBe(400);
    expect(r2.body.error).toBe('O lote tem no máximo 40 caracteres.');
    expect(await saldo(P.simples)).toBe(12);
  });

  test('só validade (sem código) e grade por linha', async () => {
    const r = await request(app).post(`${base}/products/${P.semCodigo}/stock-entries`)
      .send({ quantity: 2, validade: d(-1) });
    expect(r.status).toBe(201);
    expect((await lotesDo(P.semCodigo))[0]).toMatchObject({ lote: null, validade: d(-1), quantidade: 2 });

    const g = await request(app).post(`${base}/products/${P.grade}/stock-entries`).send({
      items: [
        { variant_id: V.edp100, quantity: 4, lote: 'G1', validade: d(-10) },
        { variant_id: V.edp50, quantity: 3 },
      ],
    });
    expect(g.status).toBe(201);
    const ls = await lotesDo(P.grade);
    expect(ls).toHaveLength(1);
    expect(ls[0]).toMatchObject({ variant_id: V.edp100, lote: 'G1', quantidade: 4 });
    expect(await saldoVar(V.edp100)).toBe(4);
    expect(await saldoVar(V.edp50)).toBe(3);
  });

  test('Chegou mercadoria: lote no item e na linha da grade', async () => {
    const r = await request(app).post(`${base}/products/stock-receipts`).send({
      idempotency_key: `lotes-${uuid()}`,
      items: [
        { product_id: P.recebido, quantity: 6, lote: 'R1', validade: d(40) },
        { product_id: P.grade, variants: [{ variant_id: V.edp50, quantity: 2, validade: d(45) }] },
      ],
    });
    expect(r.status).toBe(201);
    const [r1] = await lotesDo(P.recebido);
    expect(r1).toMatchObject({ lote: 'R1', validade: d(40), quantidade: 6 });
    const mov = await um(`SELECT reference_id, product_id, quantity::float AS q FROM stock_movements WHERE id = $1`, [r1.stock_movement_id]);
    expect(mov).toEqual({ reference_id: r.body.receipt.id, product_id: P.recebido, q: 6 });
    const v50 = (await lotesDo(P.grade)).find((l) => l.variant_id === V.edp50);
    expect(v50).toMatchObject({ lote: null, validade: d(45), quantidade: 2 });
    expect(v50.stock_movement_id).toBeTruthy();
    expect(await saldo(P.recebido)).toBe(6);
  });

  test('a loja da outra frente recebe a mesma entrada (vale para qualquer frente)', async () => {
    const r = await request(app).post(`${baseP2}/products/${P.daOutra}/stock-entries`)
      .send({ quantity: 3, lote: 'F1', validade: d(10) });
    expect(r.status).toBe(201);
    expect((await lotesDo(P.daOutra))[0]).toMatchObject({ lote: 'F1', quantidade: 3, company_id: lojaP2 });
  });
});

describe('acerto pela venda', () => {
  test('a venda come o "sem lote" e depois o lote mais próximo', async () => {
    // saldo 12 = sem lote 5 + L-A 5 + L-B 2. Vende 6: sai o sem lote e 1 do L-B.
    const r = await vender(lojaP, [{ product_id: P.simples, quantity: 6, unit_price: 200, product_name_snapshot: 'Água de Rosas' }]);
    expect(r.status).toBe(201);
    saleIdP1 = r.body.sale ? r.body.sale.id : r.body.id;
    expect(await saldo(P.simples)).toBe(6);
    // A venda não mexe no lote: o acerto vem na leitura.
    expect((await lotesDo(P.simples)).map((l) => [l.lote, l.quantidade])).toEqual([['L-A', 5], ['L-B', 2]]);
    const t = await request(app).get(`${base}/validades`);
    expect(t.status).toBe(200);
    expect((await lotesDo(P.simples)).map((l) => [l.lote, l.quantidade])).toEqual([['L-A', 5], ['L-B', 1]]);
  });
});

describe('entrada sem lote depois da venda', () => {
  test('a carga nova não ressuscita o lote que já saiu', async () => {
    const e = await request(app).post(`${base}/products/${P.cedro}/stock-entries`)
      .send({ quantity: 5, lote: 'C1', validade: d(-4) });
    expect(e.status).toBe(201);
    // Modo avisa: a venda das 5 passa e não mexe no lote.
    const v = await vender(lojaP, [{ product_id: P.cedro, quantity: 5, unit_price: 90, product_name_snapshot: 'Cedro' }]);
    expect(v.status).toBe(201);
    expect((await lotesDo(P.cedro))[0].quantidade).toBe(5);
    const carga = await request(app).post(`${base}/products/${P.cedro}/stock-entries`).send({ quantity: 10 });
    expect(carga.status).toBe(201);
    expect(await saldo(P.cedro)).toBe(10);
    expect((await lotesDo(P.cedro))[0]).toMatchObject({ lote: 'C1', quantidade: 0 });
    const t = await request(app).get(`${base}/validades`);
    expect(t.body.lotes.find((l) => l.lote === 'C1')).toBeUndefined();
    const cx = await request(app).get(`${base}/validades/caixa`);
    expect(cx.body.itens.find((i) => i.product_id === P.cedro)).toBeUndefined();
  });

  test('pela Chegou mercadoria também', async () => {
    const e = await request(app).post(`${base}/products/${P.cedro}/stock-entries`)
      .send({ quantity: 3, lote: 'C2', validade: d(-2) });
    expect(e.status).toBe(201);
    await q('UPDATE products SET stock_qty = stock_qty - 13 WHERE id = $1', [P.cedro]); // vendeu tudo
    const r = await request(app).post(`${base}/products/stock-receipts`).send({
      idempotency_key: `lotes-${uuid()}`, items: [{ product_id: P.cedro, quantity: 4 }],
    });
    expect(r.status).toBe(201);
    expect((await lotesDo(P.cedro)).map((l) => [l.lote, l.quantidade])).toEqual([['C1', 0], ['C2', 0]]);
    await q('UPDATE products SET stock_qty = 0 WHERE id = $1', [P.cedro]);
  });
});

describe('tela Validades', () => {
  test('lista e resumo: 60 dias cumulativos e testers', async () => {
    const r = await request(app).get(`${base}/validades`);
    expect(r.status).toBe(200);
    expect(r.body.controle).toBe(true);
    expect(r.body.vencido_no_caixa).toBe('avisa');
    expect(r.body.resumo).toEqual({
      vencidos: { unidades: 6, lotes: 2 },
      ate_30: { unidades: 6, lotes: 2 },
      ate_60: { unidades: 14, lotes: 4 },
      testers: 1,
    });
    expect(r.body.lotes.map((l) => [l.produto, l.apresentacao, l.lote, l.validade, l.quantidade, l.situacao])).toEqual([
      ['Noite de Âmbar', 'Eau de Parfum · 100 ml', 'G1', d(-10), 4, 'vencido'],
      ['Hidratante Lavanda', null, null, d(-1), 2, 'vencido'],
      ['Água de Rosas', null, 'L-B', d(5), 1, 'ate_30'],
      ['Água de Rosas', null, 'L-A', d(23), 5, 'ate_30'],
      ['Brisa do Mar', null, 'R1', d(40), 6, 'ate_60'],
      ['Noite de Âmbar', 'Eau de Parfum · 50 ml', null, d(45), 2, 'ate_60'],
    ]);
    expect(Object.keys(r.body.lotes[0]).sort()).toEqual(
      ['apresentacao', 'id', 'lote', 'product_id', 'produto', 'quantidade', 'situacao', 'validade', 'variant_id']);
  });

  test('?dias=30 corta a lista, não o resumo', async () => {
    const r = await request(app).get(`${base}/validades?dias=30`);
    expect(r.body.lotes).toHaveLength(4);
    expect(r.body.resumo.ate_60.unidades).toBe(14);
  });

  test('produto inativo não entra', async () => {
    await q('UPDATE products SET is_active = false WHERE id = $1', [P.recebido]);
    const r = await request(app).get(`${base}/validades`);
    expect(r.body.lotes.find((l) => l.lote === 'R1')).toBeUndefined();
    await q('UPDATE products SET is_active = true WHERE id = $1', [P.recebido]);
  });

  test('visão Todas as lojas: loja em cada lote e resumo somado', async () => {
    const r = await request(app).get('/me/validades');
    expect(r.status).toBe(200);
    expect(r.body.resumo.ate_30).toEqual({ unidades: 9, lotes: 3 });
    expect(r.body.resumo.vencidos).toEqual({ unidades: 6, lotes: 2 });
    const flor = r.body.lotes.find((l) => l.lote === 'F1');
    expect(flor.loja).toEqual({ id: lojaP2, nome: 'Perfumes Shopping' });
    expect(r.body.lotes.find((l) => l.lote === 'G1').loja).toEqual({ id: lojaP, nome: 'Perfumes Centro' });
    // O mercadinho é de outro dono: nada dele aparece.
    expect(r.body.lotes.find((l) => l.lote === 'M1')).toBeUndefined();
    expect(r.body.lojas.map((l) => l.id).sort()).toEqual([lojaP, lojaP2].sort());
    expect(r.body.controle).toBe(true);
  });
});

describe('baixa do lote', () => {
  const loteG1 = async () => (await lotesDo(P.grade)).find((l) => l.lote === 'G1');

  test('quem só consulta vê a tela e não baixa', async () => {
    quem = { id: consultaId, papel: undefined };
    try {
      const ver = await request(app).get(`${base}/validades`);
      expect(ver.status).toBe(200);
      const g = await loteG1();
      const b = await request(app).post(`${base}/validades/${g.id}/baixa`).send({ quantidade: 1, motivo: 'vencido' });
      expect(b.status).toBe(403);
      expect(b.body.code).toBe('ESTOQUE_SO_CONSULTA');
    } finally {
      quem = { id: donoId, papel: 'owner' };
    }
  });

  test('acima do que resta: 409; motivo inválido: 400; nada muda', async () => {
    const g = await loteG1();
    const r = await request(app).post(`${base}/validades/${g.id}/baixa`).send({ quantidade: 5, motivo: 'vencido' });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'Este lote tem só 4 no estoque. Confira a quantidade.', code: 'LOTE_SEM_QUANTIDADE', disponivel: 4 });
    const m = await request(app).post(`${base}/validades/${g.id}/baixa`).send({ quantidade: 1, motivo: 'perdido' });
    expect(m.status).toBe(400);
    expect(m.body.error).toBe('Escolha o motivo: Vencido, Avariado, Tester ou Outro.');
    expect(await saldoVar(V.edp100)).toBe(4);
  });

  test('tester: tira do lote e do saldo; movimento com motivo e custo do dia', async () => {
    const g = await loteG1();
    const r = await request(app).post(`${base}/validades/${g.id}/baixa`)
      .send({ quantidade: 1, motivo: 'tester', observacao: ' aberto para provar ' });
    expect(r.status).toBe(200);
    expect(r.body.lote).toMatchObject({ id: g.id, variant_id: V.edp100, lote: 'G1', validade: d(-10), quantidade: 3, quantidade_entrada: 4, zerado_em: null });
    expect(await saldoVar(V.edp100)).toBe(3);
    const mov = await um(
      `SELECT type, quantity::float AS q, variant_id, reference_type, notes, unit_cost::float AS custo, company_id
         FROM stock_movements WHERE reference_id = $1`, [g.id]);
    expect(mov).toEqual({
      type: 'out', q: 1, variant_id: V.edp100, reference_type: 'baixa_lote',
      notes: 'Baixa de lote: Tester · aberto para provar', custo: 142.5, company_id: lojaP,
    });
  });

  test('quantidade que arredonda para zero: 400 e nenhum movimento', async () => {
    const g = await loteG1();
    const r = await request(app).post(`${base}/validades/${g.id}/baixa`).send({ quantidade: 0.0004, motivo: 'vencido' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'Informe a quantidade que sai do estoque.', code: 'QUANTIDADE_INVALIDA' });
    const { n } = await um(`SELECT COUNT(*)::int AS n FROM stock_movements WHERE reference_id = $1`, [g.id]);
    expect(n).toBe(1); // só a baixa do tester
  });

  test('lote de outro dono: 404', async () => {
    const { id } = await um('SELECT id FROM stock_lots WHERE product_id = $1', [P.mercado]);
    const r = await request(app).post(`${base}/validades/${id}/baixa`).send({ quantidade: 1, motivo: 'vencido' });
    expect(r.status).toBe(404);
  });
});

describe('Caixa', () => {
  test('lista do Caixa: só o que tem lote vencido, com o que sai antes', async () => {
    const r = await request(app).get(`${base}/validades/caixa`);
    expect(r.status).toBe(200);
    expect(r.body.controle).toBe(true);
    expect(r.body.vencido_no_caixa).toBe('avisa');
    const por = Object.fromEntries(r.body.itens.map((i) => [i.variant_id || i.product_id, i]));
    expect(Object.keys(por).sort()).toEqual([P.semCodigo, V.edp100].sort());
    expect(por[V.edp100]).toEqual({ product_id: P.grade, variant_id: V.edp100, antes_do_vencido: 0, lote: 'G1', validade: d(-10), vencidas: 3 });
    expect(por[P.semCodigo]).toEqual({ product_id: P.semCodigo, variant_id: null, antes_do_vencido: 0, lote: null, validade: d(-1), vencidas: 2 });
  });

  test('loja sem o controle: controle false e nenhuma leitura de lote', async () => {
    sqlLog = [];
    const r = await request(app).get(`${baseV}/validades/caixa`);
    expect(r.body).toEqual({ controle: false, vencido_no_caixa: 'avisa', itens: [] });
    expect(sqlLog.filter((s) => /stock_lots/.test(s))).toEqual([]);
  });
});

describe('trava do vencido', () => {
  const G1 = () => `Pelo controle de lotes, este produto está vencido (lote G1, venceu em ${dataBr(d(-10))}). Tire do estoque em Validades.`;
  const SEM = () => `Pelo controle de lotes, este produto está vencido (venceu em ${dataBr(d(-1))}). Tire do estoque em Validades.`;

  beforeAll(async () => {
    await q(`UPDATE companies SET pdv_settings = pdv_settings || '{"vencido_no_caixa": "trava"}'::jsonb WHERE id = $1`, [lojaP]);
  });

  test.each(['rapido', 'fila'])('Caixa (caminho %s): 409 PRODUTO_VENCIDO e nada grava', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    try {
      const r = await vender(lojaP, [{ product_id: P.grade, variant_id: V.edp100, quantity: 1, unit_price: 399, product_name_snapshot: 'Noite de Âmbar' }]);
      expect(r.status).toBe(409);
      expect(r.body).toEqual({
        error: G1(), code: 'PRODUTO_VENCIDO', product_id: P.grade, variant_id: V.edp100,
        lote: 'G1', validade: d(-10), antes_do_vencido: 0,
      });
      expect(await saldoVar(V.edp100)).toBe(3);
    } finally {
      delete process.env.PDV_VENDA_CAMINHO;
    }
  });

  test('o que sai antes do vencido passa', async () => {
    // Água de Rosas não tem lote vencido; a apresentação de 50 ml também não.
    const r = await vender(lojaP, [{ product_id: P.grade, variant_id: V.edp50, quantity: 1, unit_price: 250, product_name_snapshot: 'Noite de Âmbar' }]);
    expect(r.status).toBe(201);
  });

  test('comanda: o vencido não entra', async () => {
    const r = await request(app).post(`${base}/comandas/7/items`).send({
      items: [{ name: 'Hidratante Lavanda', product_id: P.semCodigo, quantity: 1, unit_price: 40 }],
    });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe(SEM());
    expect(r.body.code).toBe('PRODUTO_VENCIDO');
  });

  test('comanda: o pendente desta e das outras comandas abertas conta', async () => {
    // Vetiver: saldo 7 = sem lote 2 + lote V1 vencido 5. Lançar 1 por vez:
    // a 1ª e a 2ª passam; a 3ª (em outra comanda) já seria vencida.
    await q(
      `INSERT INTO stock_lots (company_id, product_id, lote, validade, quantidade, quantidade_entrada)
       VALUES ($1, $2, 'V1', $3, 5, 5)`, [lojaP, P.comanda, d(-2)]);
    const lanca = (n) => request(app).post(`${base}/comandas/${n}/items`).send({
      items: [{ name: 'Vetiver', product_id: P.comanda, quantity: 1, unit_price: 120 }],
    });
    expect((await lanca(21)).status).toBe(201);
    expect((await lanca(21)).status).toBe(201);
    const r3 = await lanca(22);
    expect(r3.status).toBe(409);
    expect(r3.body).toMatchObject({ code: 'PRODUTO_VENCIDO', product_id: P.comanda, lote: 'V1', antes_do_vencido: 2 });
    expect((await lanca(21)).status).toBe(409);
    // Item cancelado ou já cobrado não conta: cancela um e o próximo passa.
    await q(
      `UPDATE pdv_comanda_items SET cancelled_at = NOW()
        WHERE id = (SELECT id FROM pdv_comanda_items WHERE product_id = $1 AND company_id = $2 ORDER BY seq LIMIT 1)`,
      [P.comanda, lojaP]);
    expect((await lanca(22)).status).toBe(201);
  });

  test('item somado a uma venda feita (Financeiro): 409, sem "lote X, "', async () => {
    const tx = await um(`SELECT id FROM transactions WHERE company_id = $1 AND idempotency_key = $2`, [lojaP, `pdv-sale-${saleIdP1}`]);
    expect(tx).toBeTruthy();
    const r = await request(app).post(`${base}/transactions/${tx.id}/sale-items`).send({ product_id: P.semCodigo, quantity: 1, unit_price: 40 });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: SEM(), code: 'PRODUTO_VENCIDO', product_id: P.semCodigo, variant_id: null, lote: null });
  });

  test('a venda que chega offline nunca é recusada', async () => {
    const r = await request(app).post(`${base}/pdv/sale-offline`).send({
      payment_method: 'dinheiro',
      items: [{ product_id: P.semCodigo, quantity: 1, unit_price: 40, product_name_snapshot: 'Hidratante Lavanda' }],
    });
    expect(r.status).toBe(201);
    expect(await saldo(P.semCodigo)).toBe(1);
  });

  test('modo avisa: o servidor deixa passar', async () => {
    await q(`UPDATE companies SET pdv_settings = pdv_settings || '{"vencido_no_caixa": "avisa"}'::jsonb WHERE id = $1`, [lojaP]);
    const r = await vender(lojaP, [{ product_id: P.grade, variant_id: V.edp100, quantity: 1, unit_price: 399, product_name_snapshot: 'Noite de Âmbar' }]);
    expect(r.status).toBe(201);
    expect(await saldoVar(V.edp100)).toBe(2);
  });
});

describe('controle desligado', () => {
  const venda = () => vender(lojaV, [{ product_id: P.mercado, quantity: 1, unit_price: 5, product_name_snapshot: 'Iogurte' }]);

  test.each(['rapido', 'fila'])('loja que não escolheu trava (caminho %s): nenhuma consulta de lote', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    try {
      sqlLog = [];
      const r = await venda();
      expect(r.status).toBe(201);
      expect(sqlLog.filter((s) => /stock_lots/.test(s))).toEqual([]);
    } finally {
      delete process.env.PDV_VENDA_CAMINHO;
    }
  });

  test('trava gravada com o controle desligado: nenhuma consulta e a venda passa', async () => {
    await q(`UPDATE companies SET pdv_settings = '{"vencido_no_caixa": "trava", "lote_validade": false}'::jsonb WHERE id = $1`, [lojaV]);
    sqlLog = [];
    const r = await venda();
    expect(r.status).toBe(201);
    expect(sqlLog.filter((s) => /stock_lots/.test(s))).toEqual([]);
  });

  test('trava gravada sem a chave, frente varejo: a consulta confere a frente e a venda passa', async () => {
    await q(`UPDATE companies SET pdv_settings = '{"vencido_no_caixa": "trava"}'::jsonb WHERE id = $1`, [lojaV]);
    const r = await venda();
    expect(r.status).toBe(201);
  });
});

describe('pdv-settings', () => {
  test('a trava do vencido só muda com dono ou gerente', async () => {
    const lido = (await request(app).get(`${base}/pdv-settings`)).body.settings;
    quem = { id: consultaId, papel: 'Operador de caixa' };
    try {
      const muda = await request(app).put(`${base}/pdv-settings`).send({ settings: { ...lido, vencido_no_caixa: 'trava' } });
      expect(muda.status).toBe(403);
      expect(muda.body.error).toBe('Só o dono ou o gerente muda o que o Caixa faz com produto vencido.');
      // O objeto inteiro de volta, sem mudar a trava, passa.
      const igual = await request(app).put(`${base}/pdv-settings`).send({ settings: lido });
      expect(igual.status).toBe(200);
      quem = { id: consultaId, papel: 'Gerente' };
      const gerente = await request(app).put(`${base}/pdv-settings`).send({ settings: { vencido_no_caixa: 'trava' } });
      expect(gerente.status).toBe(200);
      expect(gerente.body.settings.vencido_no_caixa).toBe('trava');
    } finally {
      quem = { id: donoId, papel: 'owner' };
    }
    const volta = await request(app).put(`${base}/pdv-settings`).send({ settings: { vencido_no_caixa: 'avisa' } });
    expect(volta.status).toBe(200);
  });

  test('GET devolve o valor efetivo pela frente', async () => {
    const p = await request(app).get(`${base}/pdv-settings`);
    expect(p.body.settings).toMatchObject({ lote_validade: true, vencido_no_caixa: 'avisa', comanda_enabled: true });
    await q(`UPDATE companies SET pdv_settings = '{}'::jsonb WHERE id = $1`, [lojaV]);
    const v = await request(app).get(`${baseV}/pdv-settings`);
    expect(v.body.settings).toMatchObject({ lote_validade: false, vencido_no_caixa: 'avisa' });
  });

  test('PUT: o padrão da frente não é gravado; o diferente é; valor inválido 400', async () => {
    const lido = (await request(app).get(`${baseV}/pdv-settings`)).body.settings;
    const igual = await request(app).put(`${baseV}/pdv-settings`).send({ settings: lido });
    expect(igual.status).toBe(200);
    expect(igual.body.settings.lote_validade).toBe(false);
    let gravado = (await um('SELECT pdv_settings FROM companies WHERE id = $1', [lojaV])).pdv_settings;
    expect('lote_validade' in gravado).toBe(false);
    expect(gravado.vencido_no_caixa).toBe('avisa');

    const liga = await request(app).put(`${baseV}/pdv-settings`).send({ settings: { lote_validade: true, vencido_no_caixa: 'trava' } });
    expect(liga.status).toBe(200);
    expect(liga.body.settings).toMatchObject({ lote_validade: true, vencido_no_caixa: 'trava' });
    gravado = (await um('SELECT pdv_settings FROM companies WHERE id = $1', [lojaV])).pdv_settings;
    expect(gravado).toMatchObject({ lote_validade: true, vencido_no_caixa: 'trava' });

    // Gravada, a chave fica gravada (mesmo voltando ao padrão da frente).
    const desliga = await request(app).put(`${baseV}/pdv-settings`).send({ settings: { lote_validade: false } });
    expect(desliga.body.settings.lote_validade).toBe(false);
    gravado = (await um('SELECT pdv_settings FROM companies WHERE id = $1', [lojaV])).pdv_settings;
    expect(gravado.lote_validade).toBe(false);

    const ruim = await request(app).put(`${baseV}/pdv-settings`).send({ settings: { vencido_no_caixa: 'bloqueia' } });
    expect(ruim.status).toBe(400);
    const ruim2 = await request(app).put(`${baseV}/pdv-settings`).send({ settings: { lote_validade: 'sim' } });
    expect(ruim2.status).toBe(400);
  });
});
