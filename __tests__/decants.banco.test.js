// ============================================================
// AURA. — Decants (Perfumaria fase 3, migration 519) — Postgres real
//
//   1. estado: desligado por padrao; antes de 01/01/2027 nada liga
//   2. aceite (so o dono, versao, confirmar) e liga/desliga
//   3. criar o decant: preco digitado, UN, sem codigo, fiscal do frasco
//   4. abrir frasco: lote vencido trava, sem lote pede lote e validade,
//      um lote por frasco, baixa 1 do saldo e do lote
//   5. venda (rapido e fila): ml do frasco, registro, embalagem, custo,
//      etiqueta; sem frasco / fracao: 409; nada gravado
//   6. cancelar (Caixa e Vendas): registro fica, decant sem saldo
//   7. desligado depois de usar: 409; venda offline nunca recusa
//   8. loja sem a chave: a venda nao consulta decants
//   9. registro, encerrar frasco, abrir como tester, pdv-settings
//
// Mesmo arranjo de kits.banco.test.js: tudo numa transacao revertida no
// afterAll; BEGIN/COMMIT/ROLLBACK das rotas viram SAVEPOINT.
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
const outroUsuario = uuid();
const loja = uuid();
const lojaSemChave = uuid();
const aparelho = 'dev_01JDDDDDDDDDDDDDDDDDDDDDDD';
const base = `/companies/${loja}`;
let usuario = donoId;
let linha; // produto da linha (com apresentacoes)
let edp100; // apresentacao de venda
let tester; // apresentacao tester
let loteBom;
let loteVencido;
let embalagem;
let comum;
let comumOutra;
let decant10;
let frasco1;
let vendaA;
let vendaB;

const decants = require('../src/services/decants');

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }
const n = (v) => Number(v);
const quando = (iso) => decants._definirRelogio(() => new Date(iso));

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

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Decants'), ($3, $4, 'x', 'Fixture Outro')`,
    [donoId, `fixture-${donoId}@example.test`, outroUsuario, `fixture-${outroUsuario}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, cnpj, plan, segment, pdv_settings)
           VALUES ($1, $2, 'Fixture Decants LTDA', 'Decants', '12345678000190', 'negocio', 'perfumaria', '{}'::jsonb),
                  ($3, $2, 'Fixture Sem Chave LTDA', 'Sem chave', NULL, 'negocio', 'perfumaria', '{}'::jsonb)`,
  [loja, donoId, lojaSemChave]);
  linha = (await um(`INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit, barcode, ncm, cest, origem, icms_st_paid)
                     VALUES ($1, 'Noite de Âmbar', 749, 420, 0, 'un', '7890000000017', '33030020', '2001900', 2, false) RETURNING id`, [loja])).id;
  edp100 = (await um(`INSERT INTO product_variants (product_id, sku_suffix, price_override, cost_override, stock_qty, is_active)
                      VALUES ($1, 'Eau de Parfum · 100 ml', 749, 420, 3, true) RETURNING id`, [linha])).id;
  tester = (await um(`INSERT INTO product_variants (product_id, sku_suffix, stock_qty, is_active, nao_vende)
                      VALUES ($1, 'Tester · Eau de Parfum 100 ml', 0, true, true) RETURNING id`, [linha])).id;
  loteBom = (await um(`INSERT INTO stock_lots (company_id, product_id, variant_id, lote, validade, quantidade, quantidade_entrada)
                       VALUES ($1, $2, $3, 'L2409', '2028-09-30', 1, 1) RETURNING id`, [loja, linha, edp100])).id;
  loteVencido = (await um(`INSERT INTO stock_lots (company_id, product_id, variant_id, lote, validade, quantidade, quantidade_entrada)
                           VALUES ($1, $2, $3, 'L1901', '2026-11-30', 1, 1) RETURNING id`, [loja, linha, edp100])).id;
  embalagem = (await um(`INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit)
                         VALUES ($1, 'Frasco vazio 10 ml', 0, 2.8, 50, 'un') RETURNING id`, [loja])).id;
  comum = (await um(`INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit)
                     VALUES ($1, 'Sabonete', 18, 8, 20, 'un') RETURNING id`, [loja])).id;
  comumOutra = (await um(`INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit)
                          VALUES ($1, 'Sabonete', 18, 8, 20, 'un') RETURNING id`, [lojaSemChave])).id;
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $2, 'Caixa 1', 'windows', now() - interval '30 days')`, [aparelho, loja]);

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: usuario, role: 'client', plan: 'negocio' };
    req.companyRole = usuario === donoId ? 'owner' : 'member';
    next();
  });
  app.use('/companies/:id/decants', require('../src/routes/decants'));
  app.use('/companies/:id/testers', require('../src/routes/decants').testers);
  app.use('/companies/:id/pdv', require('../src/routes/pdv'));
  app.use('/companies/:id/sales', require('../src/routes/sales'));
  app.use('/companies/:id', require('../src/routes/pdvSettings'));
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
});

afterAll(async () => {
  decants._definirRelogio(null);
  delete process.env.PDV_VENDA_CAMINHO;
  await new Promise((r) => setTimeout(r, 300));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const vender = (itens, extra = {}, companyBase = base) =>
  request(app).post(`${companyBase}/pdv/sale`).send({ payment_method: 'dinheiro', items: itens, ...extra });
const linhaDecant = (qtd = 1) => ({ product_id: decant10, quantity: qtd, unit_price: 89, product_name_snapshot: 'Decant 10 ml' });
const frascoMl = async (id) => n((await um('SELECT ml_restante FROM decant_frascos WHERE id = $1', [id])).ml_restante);
const saldoV = async (id) => n((await um('SELECT stock_qty FROM product_variants WHERE id = $1', [id])).stock_qty);
const saldoP = async (id) => n((await um('SELECT stock_qty FROM products WHERE id = $1', [id])).stock_qty);

describe('1. estado: desligado por padrao; antes de 2027 nada liga', () => {
  test('GET: sem chave = desligado, com o texto do aceite', async () => {
    quando('2026-12-20T15:00:00Z');
    const r = await request(app).get(`${base}/decants`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      liberado: false, liberado_em: '2027-01-01', plano: true, frente: true, ligado: false,
      aceite: null, aceite_vigente: false, pode_fracionar: false, motivo: 'DECANTS_ANTES_DE_2027',
    });
    expect(r.body.texto_aceite.titulo).toBe('Antes de fracionar');
    expect(r.body.sou_dono).toBe(true);
    expect(r.body.rodape.link).toBe('Ver o que a regra pede');
  });

  test('antes de 01/01/2027: com aceite, ligar da 409 e nada grava', async () => {
    const a = await request(app).put(`${base}/decants/aceite`).send({ versao: '2026-12', entendi: true });
    expect(a.status).toBe(200);
    const r = await request(app).put(`${base}/decants/ligado`).send({ ligado: true });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DECANTS_ANTES_DE_2027');
    expect((await um('SELECT pdv_settings FROM companies WHERE id = $1', [loja])).pdv_settings).toEqual({});
    const criar = await request(app).post(`${base}/decants`).send({ origem_product_id: linha, origem_variant_id: edp100, ml: 10, preco: 89 });
    expect(criar.status).toBe(409);
    expect(criar.body.code).toBe('DECANTS_ANTES_DE_2027');
  });
});

describe('2. aceite e liga/desliga', () => {
  test('so o dono aceita e liga; versao velha e sem confirmar recusam', async () => {
    quando('2027-01-05T15:00:00Z');
    usuario = outroUsuario;
    const nao = await request(app).put(`${base}/decants/aceite`).send({ versao: '2026-12', entendi: true });
    usuario = donoId;
    expect(nao.status).toBe(403);
    expect(nao.body.code).toBe('DECANTS_SO_DONO');
    const velha = await request(app).put(`${base}/decants/aceite`).send({ versao: '2025-01', entendi: true });
    expect(velha.status).toBe(409);
    expect(velha.body.code).toBe('DECANTS_ACEITE_DESATUALIZADO');
    const semMarcar = await request(app).put(`${base}/decants/aceite`).send({ versao: '2026-12' });
    expect(semMarcar.status).toBe(400);
  });

  test('o aceite fica gravado com versao, quem e quando (uma linha)', async () => {
    const r = await request(app).put(`${base}/decants/aceite`).send({ versao: '2026-12', entendi: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ aceite_vigente: true, aceite: { versao: '2026-12', aceito_por_nome: 'Fixture Decants' }, motivo: 'DECANTS_DESLIGADO' });
    const linhas = (await q('SELECT versao, aceito_por FROM decant_aceites WHERE company_id = $1', [loja])).rows;
    expect(linhas).toEqual([{ versao: '2026-12', aceito_por: donoId }]);
  });

  test('desligado: criar decant da 409 DECANTS_DESLIGADO', async () => {
    const r = await request(app).post(`${base}/decants`).send({ origem_product_id: linha, origem_variant_id: edp100, ml: 10, preco: 89 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DECANTS_DESLIGADO');
  });

  test('o dono liga; pdv-settings mostra e nao muda a chave', async () => {
    usuario = outroUsuario;
    const nao = await request(app).put(`${base}/decants/ligado`).send({ ligado: true });
    usuario = donoId;
    expect(nao.status).toBe(403);
    const r = await request(app).put(`${base}/decants/ligado`).send({ ligado: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ligado: true, pode_fracionar: true });
    const g = await request(app).get(`${base}/pdv-settings`);
    expect(g.body.settings.decants).toBe(true);
    const p = await request(app).put(`${base}/pdv-settings`).send({ settings: { ...g.body.settings, decants: false } });
    expect(p.status).toBe(200);
    expect(p.body.settings.decants).toBe(true);
    expect((await um('SELECT pdv_settings FROM companies WHERE id = $1', [loja])).pdv_settings.decants).toBe(true);
  });
});

describe('3. criar o decant', () => {
  test('validacoes', async () => {
    const semPreco = await request(app).post(`${base}/decants`).send({ origem_product_id: linha, origem_variant_id: edp100, ml: 10, preco: '' });
    expect(semPreco.body).toEqual({ error: 'Digite o preço do decant.', code: 'DECANT_SEM_PRECO' });
    const semAp = await request(app).post(`${base}/decants`).send({ origem_product_id: linha, ml: 10, preco: 89 });
    expect(semAp.body.code).toBe('DECANT_ESCOLHA_APRESENTACAO');
    const doTester = await request(app).post(`${base}/decants`).send({ origem_product_id: linha, origem_variant_id: tester, ml: 10, preco: 89 });
    expect(doTester.body.code).toBe('DECANT_ORIGEM_TESTER');
    const alheio = await request(app).post(`${base}/decants`).send({ origem_product_id: comumOutra, ml: 10, preco: 89 });
    expect(alheio.body.code).toBe('DECANT_ORIGEM_DE_OUTRA_LOJA');
  });

  test('produto com o preco digitado, UN, sem codigo e o fiscal do frasco', async () => {
    const r = await request(app).post(`${base}/decants`).send({
      origem_product_id: linha, origem_variant_id: edp100, ml: 10, preco: 89, embalagem_product_id: embalagem,
    });
    expect(r.status).toBe(201);
    decant10 = r.body.decant.product_id;
    expect(r.body.decant).toMatchObject({
      nome: 'Noite de Âmbar · Eau de Parfum · 100 ml · decant 10 ml', preco: 89, ml: 10,
      origem: { product_id: linha, variant_id: edp100 }, embalagem: { product_id: embalagem, custo: 2.8 },
      custo: null, da_para_fazer: 0, loja_online: false,
    });
    const p = await um(`SELECT price::float AS preco, unit, barcode, ncm, cest, origem, icms_st_paid, stock_qty::float AS estoque
                          FROM products WHERE id = $1`, [decant10]);
    expect(p).toEqual({ preco: 89, unit: 'un', barcode: null, ncm: '33030020', cest: '2001900', origem: 2, icms_st_paid: false, estoque: 0 });
  });
});

describe('4. abrir frasco', () => {
  test('lotes do frasco: so le; vencido marcado; sem lote = saldo menos os lotes', async () => {
    const r = await request(app).get(`${base}/decants/lotes`).query({ product_id: linha, variant_id: edp100 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      saldo: 3,
      lotes: [
        { id: loteVencido, lote: 'L1901', validade: '2026-11-30', quantidade: 1, vencido: true },
        { id: loteBom, lote: 'L2409', validade: '2028-09-30', quantidade: 1, vencido: false },
      ],
      sem_lote: 1,
    });
    const ruim = await request(app).get(`${base}/decants/lotes`).query({ product_id: 'x' });
    expect(ruim.status).toBe(400);
  });

  test('lote vencido nao abre', async () => {
    const r = await request(app).post(`${base}/decants/frascos`).send({ product_id: linha, variant_id: edp100, lote_id: loteVencido, ml_total: 100 });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'Este frasco está vencido e não pode ser fracionado.', code: 'FRASCO_VENCIDO' });
  });

  test('do "sem lote": pede lote e validade da embalagem; vencido tambem trava', async () => {
    const sem = await request(app).post(`${base}/decants/frascos`).send({ product_id: linha, variant_id: edp100, ml_total: 100 });
    expect(sem.status).toBe(400);
    expect(sem.body.code).toBe('FRASCO_SEM_LOTE');
    const venc = await request(app).post(`${base}/decants/frascos`).send({ product_id: linha, variant_id: edp100, ml_total: 100, lote: 'X1', validade: '2027-01-04' });
    expect(venc.body.code).toBe('FRASCO_VENCIDO');
    expect(await saldoV(edp100)).toBe(3);
  });

  test('do lote L2409: sai 1 do saldo e do lote; custo por ml aproveitado', async () => {
    const r = await request(app).post(`${base}/decants/frascos`).send({ product_id: linha, variant_id: edp100, lote_id: loteBom, ml_total: 100, perda_ml: 5 });
    expect(r.status).toBe(201);
    frasco1 = r.body.frasco.id;
    expect(r.body.frasco).toMatchObject({ lote: 'L2409', validade: '2028-09-30', ml_total: 100, ml_restante: 95, custo: 420, vencido: false });
    expect(await saldoV(edp100)).toBe(2);
    expect(n((await um('SELECT quantidade FROM stock_lots WHERE id = $1', [loteBom])).quantidade)).toBe(0);
    const mov = await um(`SELECT type, quantity::float AS q, unit_cost::float AS custo, variant_id FROM stock_movements
                            WHERE reference_id = $1 AND reference_type = 'decant_frasco'`, [frasco1]);
    expect(mov).toEqual({ type: 'out', q: 1, custo: 420, variant_id: edp100 });
  });

  test('lista: custo 47,01, margem e "da para fazer"', async () => {
    const r = await request(app).get(`${base}/decants/lista`);
    expect(r.status).toBe(200);
    expect(r.body.decants[0]).toMatchObject({ product_id: decant10, custo: 47.01, margem: 0.4718, da_para_fazer: 9 });
    expect(r.body.frascos).toHaveLength(1);
    const c = await request(app).get(`${base}/decants/caixa`);
    expect(c.body.itens).toEqual([{ product_id: decant10, ml: 10, da_para_fazer: 9 }]);
  });
});

describe('5. venda: fraciona no ato', () => {
  test.each(['rapido', 'fila'])('caminho %s: ml do frasco, registro, embalagem, custo e etiqueta', async (caminho) => {
    if (caminho === 'fila') process.env.PDV_VENDA_CAMINHO = 'fila';
    else delete process.env.PDV_VENDA_CAMINHO;
    const mlAntes = await frascoMl(frasco1);
    const embAntes = await saldoP(embalagem);
    const r = await vender([linhaDecant(2)]);
    delete process.env.PDV_VENDA_CAMINHO;
    expect(r.status).toBe(201);
    const saleId = r.body.sale.id;
    if (caminho === 'rapido') vendaA = saleId; else vendaB = saleId;
    expect(await frascoMl(frasco1)).toBe(mlAntes - 20);
    expect(await saldoP(embalagem)).toBe(embAntes - 2);
    expect(await saldoP(decant10)).toBe(0);
    const si = await um('SELECT id, unit_cost::float AS custo FROM sale_items WHERE sale_id = $1', [saleId]);
    expect(si.custo).toBe(47.01);
    const reg = (await q(`SELECT frasco_id, lote, to_char(validade, 'YYYY-MM-DD') AS validade, ml::float AS ml, quantidade,
                                 situacao, sale_item_id, feito_por, custo_unitario::float AS custo
                            FROM decant_fracionamentos WHERE sale_id = $1`, [saleId])).rows;
    expect(reg).toEqual([{ frasco_id: frasco1, lote: 'L2409', validade: '2028-09-30', ml: 10, quantidade: 2, situacao: 'feito', sale_item_id: si.id, feito_por: donoId, custo: 47.01 }]);
    const movDecant = (await q(`SELECT 1 FROM stock_movements WHERE reference_id = $1 AND product_id = $2`, [saleId, decant10])).rows;
    expect(movDecant).toHaveLength(0);
    const movEmb = await um(`SELECT quantity::float AS q, reference_type FROM stock_movements WHERE reference_id = $1 AND product_id = $2`, [saleId, embalagem]);
    expect(movEmb).toEqual({ q: 2, reference_type: 'decant_embalagem' });
    expect(r.body.decants).toEqual([expect.objectContaining({
      sale_item_id: si.id, quantidade: 2, volume: '10 ml', lote: 'L2409', validade: '30/09/2028',
      fracionado_em: 'Fracionado em 05/01/2027', razao_social: 'Fixture Decants LTDA', cnpj: '12.345.678/0001-90',
    })]);
  });

  test('sem frasco que de: 409 DECANT_SEM_FRASCO e nada gravado', async () => {
    const ml = await frascoMl(frasco1); // 55
    const r = await vender([linhaDecant(6)]);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DECANT_SEM_FRASCO');
    expect(r.body.error).toMatch(/Abra um frasco em Decants\./);
    expect(await frascoMl(frasco1)).toBe(ml);
  });

  test('fracao: 409 DECANT_POR_UNIDADE', async () => {
    const r = await vender([linhaDecant(1.5)]);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DECANT_POR_UNIDADE');
  });

  test('venda comum na loja com decants: igual a antes', async () => {
    const r = await vender([{ product_id: comum, quantity: 1, unit_price: 18 }]);
    expect(r.status).toBe(201);
    expect(r.body).not.toHaveProperty('decants');
    expect(await saldoP(comum)).toBe(19);
  });
});

describe('6. cancelar', () => {
  test('pelo Caixa: o registro fica marcado; os ml nao voltam; decant sem saldo', async () => {
    const ml = await frascoMl(frasco1);
    const r = await request(app).delete(`${base}/pdv/sale/${vendaA}`);
    expect(r.status).toBe(200);
    expect(await frascoMl(frasco1)).toBe(ml);
    expect(await saldoP(decant10)).toBe(0);
    const reg = await um('SELECT venda_cancelada_em IS NOT NULL AS c FROM decant_fracionamentos WHERE sale_id = $1', [vendaA]);
    expect(reg.c).toBe(true);
  });

  test('pela tela de Vendas: igual', async () => {
    const r = await request(app).post(`${base}/sales/${vendaB}/cancel`).send({ reason: 'teste' });
    expect(r.status).toBe(200);
    expect(await saldoP(decant10)).toBe(0);
    const reg = await um('SELECT venda_cancelada_em IS NOT NULL AS c FROM decant_fracionamentos WHERE sale_id = $1', [vendaB]);
    expect(reg.c).toBe(true);
  });
});

describe('7. desligado depois de usar; venda offline', () => {
  test('desligar: a venda do decant da 409; o produto comum vende', async () => {
    const off = await request(app).put(`${base}/decants/ligado`).send({ ligado: false });
    expect(off.body).toMatchObject({ ligado: false, pode_fracionar: false });
    const r = await vender([linhaDecant(1)]);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('DECANTS_DESLIGADO');
    const c = await vender([{ product_id: comum, quantity: 1, unit_price: 18 }]);
    expect(c.status).toBe(201);
  });

  let seq = 0;
  const pushVenda = (saleId, qtd) => request(app).post(`${base}/sync/push`)
    .set('X-Aura-Device', aparelho).set('X-Aura-App', 'desktop/1.4.0')
    .send({
      device_id: aparelho,
      ops: [{
        op_id: uuid(), device_seq: (seq += 1), tipo: 'venda.criar', feito_em: new Date(Date.now() - 60000).toISOString(),
        fuso: 'America/Sao_Paulo', sessao_local_id: null, user_id: donoId,
        payload: {
          sale_id: saleId, itens: [{ product_id: decant10, variant_id: null, quantidade: qtd, preco_unit: 89 }],
          pagamentos: [{ method: 'dinheiro', value: 89 * qtd }],
          customer_id: null, customer_local_id: null, seller_id: null, notes: null,
        },
      }],
    });

  test('offline nunca recusa: fraciona do frasco; sem frasco grava "sem_frasco"', async () => {
    const ml = await frascoMl(frasco1); // 55
    const s1 = uuid();
    const r1 = await pushVenda(s1, 1);
    expect(r1.status).toBe(200);
    expect(r1.body.resultados[0]).toMatchObject({ server_id: s1 });
    expect(await frascoMl(frasco1)).toBe(ml - 10);
    const s2 = uuid();
    const r2 = await pushVenda(s2, 6); // 45 ml: 4 do frasco, 2 sem frasco
    if (!r2.body.resultados) throw new Error(JSON.stringify(r2.body));
    expect(r2.body.resultados[0]).toMatchObject({ server_id: s2 });
    const reg = (await q(`SELECT situacao, quantidade, frasco_id FROM decant_fracionamentos WHERE sale_id = $1 ORDER BY situacao`, [s2])).rows;
    expect(reg).toEqual([{ situacao: 'feito', quantidade: 4, frasco_id: frasco1 }, { situacao: 'sem_frasco', quantidade: 2, frasco_id: null }]);
    expect(await frascoMl(frasco1)).toBe(5);
    expect(await saldoP(decant10)).toBe(0);
  });
});

describe('8. loja sem a chave: a venda nao consulta decants', () => {
  test('nenhuma consulta a decants nem a decant_frascos', async () => {
    const espiao = jest.spyOn(client, 'query');
    const r = await vender([{ product_id: comumOutra, quantity: 1, unit_price: 18 }], {}, `/companies/${lojaSemChave}`);
    const textos = espiao.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] && c[0].text) || ''));
    espiao.mockRestore();
    expect(r.status).toBe(201);
    expect(textos.some((t) => /decant/i.test(t))).toBe(false);
  });
});

describe('9. registro, encerrar, tester, pdv-settings', () => {
  test('registro: tudo, com a etiqueta, e nada apaga', async () => {
    const r = await request(app).get(`${base}/decants/registro`);
    expect(r.status).toBe(200);
    expect(r.body.fracionamentos.length).toBe(5);
    expect(r.body.fracionamentos.filter((x) => x.venda_cancelada)).toHaveLength(2);
    const feito = r.body.fracionamentos.find((x) => x.situacao === 'feito');
    expect(feito.etiqueta).toMatchObject({ lote: 'L2409', validade: '30/09/2028', razao_social: 'Fixture Decants LTDA', cnpj: '12.345.678/0001-90' });
    expect(feito.feito_por_nome).toBe('Fixture Decants');
  });

  test('encerrar o frasco grava a sobra como perda (sem gate)', async () => {
    const r = await request(app).post(`${base}/decants/frascos/${frasco1}/encerrar`).send({ motivo: 'vazio' });
    expect(r.status).toBe(200);
    expect(r.body.frasco).toMatchObject({ perda_final_ml: 5, motivo: 'vazio' });
    const de = await request(app).post(`${base}/decants/frascos/${frasco1}/encerrar`).send({});
    expect(de.body.code).toBe('FRASCO_JA_ENCERRADO');
  });

  test('abrir como tester: sai 1 da venda (custo), entra 1 no tester (custo zero)', async () => {
    const antesV = await saldoV(edp100);
    const r = await request(app).post(`/companies/${loja}/testers/abrir`).send({ product_id: linha, variant_id: edp100, tester_variant_id: tester });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      lembrete: 'Cole a etiqueta "Venda Proibida" no frasco.', custo: 420,
      venda: { variant_id: edp100, estoque: antesV - 1 }, tester: { variant_id: tester, estoque: 1 },
    });
    const movs = (await q(`SELECT type, variant_id, unit_cost::float AS custo FROM stock_movements
                             WHERE reference_type = 'tester_aberto' AND product_id = $1 ORDER BY type`, [linha])).rows;
    expect(movs).toEqual([{ type: 'in', variant_id: tester, custo: 0 }, { type: 'out', variant_id: edp100, custo: 420 }]);
    const invertido = await request(app).post(`/companies/${loja}/testers/abrir`).send({ product_id: linha, variant_id: tester, tester_variant_id: edp100 });
    expect(invertido.status).toBe(400);
  });

  test('pdv-settings: loja sem a chave le decants false', async () => {
    const g = await request(app).get(`/companies/${lojaSemChave}/pdv-settings`);
    expect(g.body.settings.decants).toBe(false);
  });
});
