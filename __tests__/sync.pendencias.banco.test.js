// ============================================================
// AURA. — Tela Para conferir (ap-34, migration 510) — Postgres real
//
//   1. lista as abertas da empresa: venda (nº, total, cliente), aparelho,
//      pendências com o nome atual do cliente/produto, contagem por tipo
//   2. rejeitada entra como REJEITADA com o resumo da operação crua
//   3. filtro por aparelho; outra empresa não vê nada
//   4. conferir: grava quem/quando, sai das abertas, entra nas conferidas;
//      a 2ª vez é idempotente (ja_estava) e não troca quem marcou
//   5. permissões: Estoque marca; Vendas vê mas não marca (403); "Estoque só
//      consulta" (sem valores) e membro sem nada não veem (403)
//   6. op aplicada ou de outra empresa → 404; resumo do menu
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
let quem = {};
const dona = uuid();
const estoquista = uuid();
const consulta = uuid();
const caixa = uuid();
const ninguem = uuid();
const empresa = uuid();
const outra = uuid();
const cliente = uuid();
const produto = uuid();
const venda1 = uuid();
const venda2 = uuid();
const opEstoque = uuid();
const opCred = uuid();
const opRejeitada = uuid();
const opAplicada = uuid();
const opDeOutra = uuid();
const cx1 = 'dev_01JAAAAAAAAAAAAAAAAAAAAAAA';
const cx2 = 'dev_01JBBBBBBBBBBBBBBBBBBBBBBB';
const cxOutra = 'dev_01JCCCCCCCCCCCCCCCCCCCCCCC';
const q = (sql, params) => client.query(sql, params);

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  require('../src/config/database').query.mockImplementation((sql, params) => client.query(sql, params));
  require('../src/services/sync/pendencias')._limparCache();

  for (const [id, nome] of [[dona, 'Dona'], [estoquista, 'Bia do Estoque'], [consulta, 'Consulta'], [caixa, 'Caixa'], [ninguem, 'Ninguém']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`, [id, `fixture-${id}@example.test`, nome]);
  }
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $3, 'Loja', 'negocio'), ($2, $3, 'Outra', 'negocio')`, [empresa, outra, dona]);
  const membro = (u, p) => q(`INSERT INTO company_members (company_id, user_id, role_label, permissions) VALUES ($1, $2, 'employee', $3::jsonb)`, [empresa, u, JSON.stringify(p)]);
  await membro(estoquista, { estoque: true });
  await membro(consulta, { estoque: true, estoque_consulta: true });
  await membro(caixa, { pdv: true, vendas: true });
  await membro(ninguem, {});
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma) VALUES ($1, $3, 'Caixa 1', 'windows'), ($2, $3, 'Caixa 2', 'windows'), ($4, $5, 'Lá', 'windows')`,
    [cx1, cx2, empresa, cxOutra, outra]);
  await q(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Maria Souza')`, [cliente, empresa]);
  await q(`INSERT INTO products (id, company_id, name) VALUES ($1, $2, 'Boné aba reta')`, [produto, empresa]);
  await q(`INSERT INTO sales (id, company_id, total_amount, customer_id) VALUES ($1, $3, 49.90, NULL), ($2, $3, 674.40, $4)`, [venda1, venda2, empresa, cliente]);

  const op = (id, co, dev, seq, status, extra) => q(
    `INSERT INTO sync_ops (company_id, op_id, device_id, device_seq, tipo, status, server_id, conteudo_hash, pendencias, erro, op_crua, recebido_em, enviado_por)
     VALUES ($1, $2, $3, $4, 'venda.criar', $5, $6, 'h', $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
    [co, id, dev, seq, status, extra.server_id || null, JSON.stringify(extra.pendencias || []),
      extra.erro ? JSON.stringify(extra.erro) : null, extra.op_crua ? JSON.stringify(extra.op_crua) : null, extra.em, dona]);
  await op(opEstoque, empresa, cx1, 1, 'pendente', {
    server_id: venda1, em: '2026-12-15T18:04:00Z',
    pendencias: [{ tipo: 'ESTOQUE_NEGATIVO', product_id: produto, variant_id: null, nome: null, quantidade: 1, saldo_antes: 0, saldo_depois: -1 }],
  });
  await op(opCred, empresa, cx1, 2, 'pendente', {
    server_id: venda2, em: '2026-12-15T18:10:00Z',
    pendencias: [{ tipo: 'LIMITE_CREDIARIO', customer_id: cliente, limite: 600, valor: 674.4, saldo_antes: 0, saldo_depois: 674.4, excedente: 74.4 }, { tipo: 'NOVO_TIPO_X', algo: 1 }],
  });
  await op(opRejeitada, empresa, cx2, 1, 'rejeitada', {
    em: '2026-12-14T21:10:00Z', erro: { code: 'PRODUTO_INVALIDO', mensagem: 'Produto de outra loja' },
    op_crua: { op_id: opRejeitada, payload: { itens: [{ product_id: produto, quantidade: 2, preco_unit: 16 }], pagamentos: [{ method: 'dinheiro', value: 32 }] } },
  });
  await op(opAplicada, empresa, cx1, 3, 'aplicada', { em: '2026-12-15T19:00:00Z' });
  await op(opDeOutra, outra, cxOutra, 1, 'pendente', { em: '2026-12-15T19:00:00Z', pendencias: [{ tipo: 'PAGAMENTO_DIVERGENTE', total: 10, pago: 9, diferenca: -1 }] });

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: quem.id }; req.companyRole = quem.papel; next(); });
  app.use('/companies/:id/sync/pendencias', require('../src/routes/syncPendencias'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const base = `/companies/${empresa}/sync/pendencias`;
const comoDona = () => { quem = { id: dona, papel: 'owner' }; };
const comoMembro = (id) => { quem = { id, papel: 'employee' }; };

test('1. abertas da empresa, com venda, aparelho, nomes e contagem', async () => {
  comoDona();
  const r = await request(app).get(base);
  expect(r.status).toBe(200);
  expect(r.body.pronto).toBe(true);
  expect(r.body.pode_conferir).toBe(true);
  expect(r.body.abertas).toBe(3);
  expect(r.body.itens.map((i) => i.op_id)).toEqual([opCred, opEstoque, opRejeitada]);
  expect(r.body.contagem).toEqual({ ESTOQUE_NEGATIVO: 1, LIMITE_CREDIARIO: 1, NOVO_TIPO_X: 1, REJEITADA: 1 });
  expect(r.body.aparelhos.map((a) => a.nome)).toEqual(['Caixa 1', 'Caixa 2']);
  const cred = r.body.itens[0];
  expect(cred.venda).toMatchObject({ id: venda2, total: 674.4, cliente_nome: 'Maria Souza' });
  expect(typeof cred.venda.numero).toBe('number');
  expect(cred.aparelho).toEqual({ device_id: cx1, nome: 'Caixa 1' });
  expect(cred.enviado_por_nome).toBe('Dona');
  expect(cred.pendencias[0]).toMatchObject({ tipo: 'LIMITE_CREDIARIO', cliente_nome: 'Maria Souza', excedente: 74.4 });
  expect(r.body.itens[1].pendencias[0]).toMatchObject({ tipo: 'ESTOQUE_NEGATIVO', nome: 'Boné aba reta', saldo_depois: -1 });
});

test('2. rejeitada: REJEITADA com o resumo da operação crua', async () => {
  comoDona();
  const r = await request(app).get(base);
  const rej = r.body.itens.find((i) => i.op_id === opRejeitada);
  expect(rej.venda).toBeNull();
  expect(rej.pendencias).toEqual([{ tipo: 'REJEITADA', code: 'PRODUTO_INVALIDO', mensagem: 'Produto de outra loja' }]);
  expect(rej.resumo).toEqual({ total: 32, itens: [{ nome: 'Boné aba reta', product_id: produto, quantidade: 2 }] });
});

test('3. filtro por aparelho e paginação; outra empresa não aparece', async () => {
  comoDona();
  const r = await request(app).get(`${base}?device_id=${cx2}`);
  expect(r.body.itens.map((i) => i.op_id)).toEqual([opRejeitada]);
  const p1 = await request(app).get(`${base}?limit=2`);
  expect(p1.body.itens).toHaveLength(2);
  expect(p1.body.proximo).toBeTruthy();
  const p2 = await request(app).get(`${base}?limit=2&antes=${encodeURIComponent(p1.body.proximo)}`);
  expect(p2.body.itens.map((i) => i.op_id)).toEqual([opRejeitada]);
  expect(p2.body.proximo).toBeNull();
  // Mesmo lote do /sync/push = mesmo recebido_em: a página seguinte não pula nem repete.
  await q('SAVEPOINT lote');
  await q(`UPDATE sync_ops SET recebido_em = '2026-12-15T18:00:00.123456Z' WHERE company_id = $1`, [empresa]);
  const vistos = [];
  let cursor = '';
  for (let i = 0; i < 5; i += 1) {
    const pg = await request(app).get(`${base}?limit=1${cursor ? `&antes=${cursor}` : ''}`);
    vistos.push(...pg.body.itens.map((it) => it.op_id));
    if (!pg.body.proximo) break;
    cursor = encodeURIComponent(pg.body.proximo);
  }
  await q('ROLLBACK TO SAVEPOINT lote');
  expect(vistos.sort()).toEqual([opCred, opEstoque, opRejeitada].sort());
});

test('4. conferir grava quem/quando e é idempotente', async () => {
  comoMembro(estoquista);
  const c = await request(app).post(`${base}/${opEstoque}/conferir`);
  expect(c.status).toBe(200);
  expect(c.body).toMatchObject({ op_id: opEstoque, conferido_por_nome: 'Bia do Estoque', ja_estava: false });
  comoDona();
  const de_novo = await request(app).post(`${base}/${opEstoque}/conferir`);
  expect(de_novo.body).toMatchObject({ conferido_por_nome: 'Bia do Estoque', ja_estava: true, conferido_em: c.body.conferido_em });
  const abertas = await request(app).get(base);
  expect(abertas.body.abertas).toBe(2);
  expect(abertas.body.itens.map((i) => i.op_id)).not.toContain(opEstoque);
  const conferidas = await request(app).get(`${base}?situacao=conferida`);
  expect(conferidas.body.itens.map((i) => i.op_id)).toEqual([opEstoque]);
  expect(conferidas.body.itens[0].conferido_por_nome).toBe('Bia do Estoque');
});

test('5. permissões: Vendas vê sem marcar; consulta e sem nada, 403', async () => {
  for (const id of [caixa]) {
    comoMembro(id);
    const r = await request(app).get(base);
    expect(r.status).toBe(200);
    expect(r.body.pode_conferir).toBe(false);
    const c = await request(app).post(`${base}/${opCred}/conferir`);
    expect(c.status).toBe(403);
    expect(c.body.code).toBe('SEM_PERMISSAO');
  }
  for (const id of [consulta, ninguem]) {
    comoMembro(id);
    expect((await request(app).get(base)).status).toBe(403);
    expect((await request(app).get(`${base}/resumo`)).status).toBe(403);
    expect((await request(app).post(`${base}/${opCred}/conferir`)).status).toBe(403);
  }
});

test('6. op aplicada, de outra empresa ou id torto → 404; resumo do menu', async () => {
  comoDona();
  expect((await request(app).post(`${base}/${opAplicada}/conferir`)).status).toBe(404);
  expect((await request(app).post(`${base}/${opDeOutra}/conferir`)).status).toBe(404);
  expect((await request(app).post(`${base}/nao-e-uuid/conferir`)).status).toBe(404);
  const r = await request(app).get(`${base}/resumo`);
  expect(r.body).toEqual({ pronto: true, abertas: 2, pode_conferir: true });
  const daOutra = await request(app).get(`/companies/${outra}/sync/pendencias/resumo`);
  expect(daOutra.body.abertas).toBe(1);
});
