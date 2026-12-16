// ============================================================
// AURA. — Cliente criada offline (ap-13a, migration 509) — Postgres real
//
//   1. cliente nova: id do servidor = customer_local_id; mapa; desce no pull
//   2. reenvio (mesmo op_id) e mesmo id local com outro op_id: não duplica
//   3. dois aparelhos criam a mesma cliente (mesmo CPF): o segundo junta,
//      pendência CLIENTE_JUNTADO com as diferenças, nada sobrescrito
//   4. venda do 2º aparelho com o customer_local_id dele: cliente do 1º;
//      venda a prazo com id local: crediário lançado na cliente certa
//   5. telefone igual: junta com o mesmo primeiro nome (completa e-mail
//      vazio); com outro nome cria nova + CLIENTE_PARECIDO
//   6. venda que chega ANTES da cliente: entra sem cliente, pendência
//      CLIENTE_LOCAL_DESCONHECIDO; o cliente.criar depois liga a venda
//   7. dado torto não recusa (CLIENTE_DADO_INVALIDO); sem id local: rejeitada
//   8. grupo: junta com a cliente da loja irmã (mesmo dono); nunca com a de
//      outro dono
//   9. descida: a cliente desce com ids_locais
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
jest.mock('../src/services/trialRegra', () => ({ iniciarTrialPelaPrimeiraVenda: jest.fn() }));
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');
const descida = require('../src/services/sync/descida');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
const dona = uuid();
const outraDona = uuid();
const empresa = uuid();
const irma = uuid();
const deOutroDono = uuid();
const produto = uuid();
const pcA = 'dev_01JEEEEEEEEEEEEEEEEEEEEEEE';
const pcB = 'dev_01JFFFFFFFFFFFFFFFFFFFFFFF';
const seqs = { [pcA]: 0, [pcB]: 0 };
const q = (sql, params) => client.query(sql, params);

/** CPF válido a partir de 9 dígitos. */
function cpf(base9) {
  const d = String(base9).padStart(9, '0').split('').map(Number);
  const dv = (arr) => {
    const s = arr.reduce((acc, n, i) => acc + n * (arr.length + 1 - i), 0);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  const d1 = dv(d);
  const d2 = dv([...d, d1]);
  return [...d, d1, d2].join('');
}

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  process.env.PDV_SALE_TIMING = 'off';
  lic._limparCache();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN') { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT') return client.query(`RELEASE SAVEPOINT rota_${sp}`);
      if (s === 'ROLLBACK') return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`);
      return client.query(sql, params);
    },
    release: () => {},
  }));

  for (const u of [dona, outraDona]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`,
      [u, `fixture-${u}@example.test`]);
  }
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings, is_active)
           VALUES ($1, $2, 'Loja', 'negocio', '{"caixa_enabled": true}'::jsonb, true),
                  ($3, $2, 'Loja Irmã', 'negocio', '{}'::jsonb, true),
                  ($4, $5, 'Outra Dona', 'negocio', '{}'::jsonb, true)`,
    [empresa, dona, irma, deOutroDono, outraDona]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty)
           VALUES ($1, $2, 'Vestido', 39.80, 10, 1000)`, [produto, empresa]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $3, 'Caixa 1', 'windows', now() - interval '30 days'),
                  ($2, $3, 'Caixa 2', 'windows', now() - interval '30 days')`, [pcA, pcB, empresa]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: dona }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const url = `/companies/${empresa}/sync/push`;
const FEITO_EM = '2026-12-05T14:32:10.512-03:00';

function op(aparelho, tipo, payload) {
  seqs[aparelho] += 1;
  return {
    op_id: uuid(), device_seq: seqs[aparelho], tipo, feito_em: FEITO_EM,
    fuso: 'America/Sao_Paulo', sessao_local_id: null, user_id: dona, payload,
  };
}
const novaCliente = (aparelho, dados) => op(aparelho, 'cliente.criar', { customer_local_id: uuid(), ...dados });
function venda(aparelho, { customerLocalId = null, customerId = null, pagamentos } = {}) {
  return op(aparelho, 'venda.criar', {
    sale_id: uuid(),
    itens: [{ product_id: produto, variant_id: null, quantidade: 1, preco_unit: 39.80 }],
    pagamentos: pagamentos || [{ method: 'pix', value: 39.80 }],
    customer_id: customerId, customer_local_id: customerLocalId, seller_id: null, notes: null,
  });
}
const enviar = (aparelho, ops) =>
  request(app).post(url).set('X-Aura-Device', aparelho).set('X-Aura-App', 'desktop/1.4.0').send({ device_id: aparelho, ops });

async function clientesComDoc(doc) {
  const { rows } = await q(`SELECT id, company_id, name, phone, email FROM customers
                             WHERE regexp_replace(COALESCE(cpf_cnpj, ''), '[^0-9]', '', 'g') = $1`, [doc]);
  return rows;
}

const cpfMaria = cpf(123456780);
let mariaA; // op do pcA
let mariaB; // op do pcB

test('1. cliente nova: id do servidor = customer_local_id, mapa gravado, desce no pull', async () => {
  mariaA = novaCliente(pcA, { nome: 'Maria Souza', telefone: '(11) 99999-0001', cpf: cpfMaria });
  const local = mariaA.payload.customer_local_id;
  const r = await enviar(pcA, [mariaA]);
  expect(r.status).toBe(200);
  expect(r.body.resultados).toEqual([{ op_id: mariaA.op_id, status: 'aplicada', server_id: local, pendencias: [] }]);
  const cs = await clientesComDoc(cpfMaria);
  expect(cs).toEqual([{ id: local, company_id: empresa, name: 'Maria Souza', phone: '(11) 99999-0001', email: null }]);
  const { rows: mapa } = await q('SELECT customer_id, device_id, juntado FROM sync_clientes_locais WHERE company_id = $1 AND customer_local_id = $2', [empresa, local]);
  expect(mapa).toEqual([{ customer_id: local, device_id: pcA, juntado: false }]);
  const { rows: mud } = await q(`SELECT count(*)::int AS n FROM sync_changes WHERE company_id = $1 AND entidade = 'cliente' AND entidade_id = $2`, [empresa, local]);
  expect(mud[0].n).toBeGreaterThanOrEqual(1);
});

test('2. reenvio e mesmo id local com outro op_id: repetida/mesma cliente, nada duplicado', async () => {
  const local = mariaA.payload.customer_local_id;
  const de = await enviar(pcA, [mariaA]);
  expect(de.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: local });
  const outroOp = { ...mariaA, op_id: uuid(), device_seq: ++seqs[pcA] };
  const r = await enviar(pcA, [outroOp]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: local });
  expect(await clientesComDoc(cpfMaria)).toHaveLength(1);
});

test('3. dois aparelhos criam a mesma cliente: o segundo junta, com pendência das diferenças', async () => {
  mariaB = novaCliente(pcB, { nome: 'Maria S. Lima', telefone: '11 98888-0002', cpf: cpfMaria.replace(/^(\d{3})(\d{3})(\d{3})/, '$1.$2.$3-'), email: 'MARIA@EX.COM' });
  const r = await enviar(pcB, [mariaB]);
  const idA = mariaA.payload.customer_local_id;
  expect(r.body.resultados[0]).toMatchObject({
    status: 'pendente', server_id: idA, merged_into: idA, criterio: 'cpf_cnpj',
    pendencias: [{
      tipo: 'CLIENTE_JUNTADO', customer_local_id: mariaB.payload.customer_local_id, customer_id: idA, criterio: 'cpf_cnpj',
      diferencas: [
        { campo: 'nome', aparelho: 'Maria S. Lima', servidor: 'Maria Souza' },
        { campo: 'telefone', aparelho: '11 98888-0002', servidor: '(11) 99999-0001' },
      ],
    }],
  });
  // Nada sobrescrito; só o e-mail vazio foi completado. Um cadastro só.
  expect(await clientesComDoc(cpfMaria)).toEqual([{ id: idA, company_id: empresa, name: 'Maria Souza', phone: '(11) 99999-0001', email: 'maria@ex.com' }]);
  const { rows: mapa } = await q('SELECT customer_id, juntado, criterio FROM sync_clientes_locais WHERE company_id = $1 AND customer_local_id = $2', [empresa, mariaB.payload.customer_local_id]);
  expect(mapa).toEqual([{ customer_id: idA, juntado: true, criterio: 'cpf_cnpj' }]);
  // Reenvio da junção: repetida, mesma cliente, mesmas pendências.
  const de = await enviar(pcB, [mariaB]);
  expect(de.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: idA, pendencias: [{ tipo: 'CLIENTE_JUNTADO' }] });
});

test('4. venda com o customer_local_id do 2º aparelho vai para a cliente do servidor; a prazo também', async () => {
  const idA = mariaA.payload.customer_local_id;
  const v = venda(pcB, { customerLocalId: mariaB.payload.customer_local_id });
  const r = await enviar(pcB, [v]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: v.payload.sale_id, pendencias: [] });
  const { rows: [s] } = await q('SELECT customer_id FROM sales WHERE id = $1', [v.payload.sale_id]);
  expect(s.customer_id).toBe(idA);

  const prazo = venda(pcB, {
    customerLocalId: mariaB.payload.customer_local_id,
    pagamentos: [{ method: 'dinheiro', value: 9.80 }, { method: 'crediario', value: 30, crediario: { parcelas: 3, primeiro_vencimento: '2027-01-05' } }],
  });
  const rp = await enviar(pcB, [prazo]);
  expect(rp.body.resultados[0]).toMatchObject({ status: 'aplicada' });
  const { rows: deb } = await q(`SELECT customer_id, amount::float AS v FROM customer_credit_transactions WHERE sale_id = $1 AND type = 'debit'`, [prazo.payload.sale_id]);
  expect(deb).toEqual([{ customer_id: idA, v: 30 }]);
  // Reenvio da venda: nada duplica.
  const de = await enviar(pcB, [prazo]);
  expect(de.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: prazo.payload.sale_id });
  const { rows: [n] } = await q('SELECT count(*)::int AS n FROM sales WHERE id = $1', [prazo.payload.sale_id]);
  expect(n.n).toBe(1);
});

test('5. telefone igual: mesmo primeiro nome junta; outro nome cria nova com CLIENTE_PARECIDO', async () => {
  const ana = novaCliente(pcA, { nome: 'Ana Paula', telefone: '21977770000' });
  const r1 = await enviar(pcA, [ana]);
  expect(r1.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: ana.payload.customer_local_id });

  // +55 e máscara: mesmo número. Mesmo primeiro nome: junta, completa o e-mail.
  const ana2 = novaCliente(pcB, { nome: 'ana', telefone: '+55 (21) 97777-0000', email: 'ana@ex.com' });
  const r2 = await enviar(pcB, [ana2]);
  expect(r2.body.resultados[0]).toMatchObject({
    status: 'pendente', server_id: ana.payload.customer_local_id, criterio: 'telefone',
    pendencias: [{ tipo: 'CLIENTE_JUNTADO', diferencas: [{ campo: 'nome', aparelho: 'ana', servidor: 'Ana Paula' }] }],
  });
  const { rows: [c] } = await q('SELECT email FROM customers WHERE id = $1', [ana.payload.customer_local_id]);
  expect(c.email).toBe('ana@ex.com');

  // Mesmo telefone (da casa), outro nome: outra pessoa. Cria e avisa.
  const bia = novaCliente(pcB, { nome: 'Beatriz', telefone: '21977770000' });
  const r3 = await enviar(pcB, [bia]);
  expect(r3.body.resultados[0]).toMatchObject({
    status: 'pendente', server_id: bia.payload.customer_local_id,
    pendencias: [{ tipo: 'CLIENTE_PARECIDO', customer_id: bia.payload.customer_local_id, parecido_com: ana.payload.customer_local_id, criterio: 'telefone' }],
  });
  expect(r3.body.resultados[0].merged_into).toBeUndefined();
});

test('6. venda antes da cliente: entra sem cliente; o cliente.criar depois liga a venda', async () => {
  const localId = uuid();
  const v = venda(pcA, { customerLocalId: localId });
  const r = await enviar(pcA, [v]);
  expect(r.body.resultados[0]).toMatchObject({
    status: 'pendente', server_id: v.payload.sale_id,
    pendencias: [{ tipo: 'CLIENTE_LOCAL_DESCONHECIDO', customer_local_id: localId }],
  });
  const { rows: [s0] } = await q('SELECT customer_id FROM sales WHERE id = $1', [v.payload.sale_id]);
  expect(s0.customer_id).toBeNull();

  const cli = op(pcA, 'cliente.criar', { customer_local_id: localId, nome: 'Carla Dias' });
  const rc = await enviar(pcA, [cli]);
  expect(rc.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: localId, vendas_ligadas: [v.payload.sale_id] });
  const { rows: [s1] } = await q('SELECT customer_id FROM sales WHERE id = $1', [v.payload.sale_id]);
  expect(s1.customer_id).toBe(localId);
  const { rows: [c] } = await q('SELECT total_purchases::int AS n FROM customers WHERE id = $1', [localId]);
  expect(c.n).toBe(1);
  // Reenvio da venda: repetida, com a pendência marcada como resolvida.
  const de = await enviar(pcA, [v]);
  expect(de.body.resultados[0]).toMatchObject({
    status: 'repetida',
    pendencias: [{ tipo: 'CLIENTE_LOCAL_DESCONHECIDO', customer_local_id: localId, customer_id: localId }],
  });
  expect(de.body.resultados[0].pendencias[0].resolvida_em).toBeTruthy();
});

test('7. dado torto não recusa; sem customer_local_id é rejeitada', async () => {
  const torta = novaCliente(pcA, { nome: '  ', telefone: '5511999990000123', cpf: '123.456.789-00' });
  const r = await enviar(pcA, [torta]);
  const res = r.body.resultados[0];
  expect(res).toMatchObject({ status: 'pendente', server_id: torta.payload.customer_local_id });
  expect(res.pendencias.map((p) => [p.tipo, p.campo])).toEqual([
    ['CLIENTE_DADO_INVALIDO', 'nome'], ['CLIENTE_DADO_INVALIDO', 'telefone'], ['CLIENTE_DADO_INVALIDO', 'cpf'],
  ]);
  const { rows: [c] } = await q('SELECT name, phone, cpf_cnpj FROM customers WHERE id = $1', [torta.payload.customer_local_id]);
  expect(c).toEqual({ name: 'Cliente sem nome', phone: null, cpf_cnpj: null });

  const sem = op(pcA, 'cliente.criar', { nome: 'Sem id' });
  const seguinte = venda(pcA);
  const r2 = await enviar(pcA, [sem, seguinte]);
  expect(r2.body.resultados.map((x) => [x.status, x.erro && x.erro.code])).toEqual([
    ['rejeitada', 'PAYLOAD_INVALIDO'], ['aplicada', undefined],
  ]);
});

test('8. grupo do dono: junta com a cliente da loja irmã; nunca com a de outro dono', async () => {
  const cpfIrma = cpf(222333444);
  const daIrma = uuid();
  await q('INSERT INTO customers (id, company_id, name, cpf_cnpj) VALUES ($1, $2, $3, $4)', [daIrma, irma, 'Rita Alves', cpfIrma]);
  const rita = novaCliente(pcA, { nome: 'Rita Alves', cpf: cpfIrma });
  const r = await enviar(pcA, [rita]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: daIrma, merged_into: daIrma, criterio: 'cpf_cnpj' });
  const v = venda(pcA, { customerLocalId: rita.payload.customer_local_id });
  const rv = await enviar(pcA, [v]);
  expect(rv.body.resultados[0]).toMatchObject({ status: 'aplicada' });
  const { rows: [s] } = await q('SELECT customer_id FROM sales WHERE id = $1', [v.payload.sale_id]);
  expect(s.customer_id).toBe(daIrma);

  const cpfAlheio = cpf(555666777);
  const alheia = uuid();
  await q('INSERT INTO customers (id, company_id, name, cpf_cnpj) VALUES ($1, $2, $3, $4)', [alheia, deOutroDono, 'Sara', cpfAlheio]);
  const sara = novaCliente(pcA, { nome: 'Sara', cpf: cpfAlheio });
  const r2 = await enviar(pcA, [sara]);
  expect(r2.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: sara.payload.customer_local_id });
  expect((await clientesComDoc(cpfAlheio)).map((c) => c.company_id).sort()).toEqual([empresa, deOutroDono].sort());
});

test('10. telefone genérico em 55 cadastros não esconde a cliente do CPF, nem junta com a "de mais compras"', async () => {
  const doc = cpf(777888999);
  const generico = '11900000000';
  for (let i = 0; i < 55; i++) {
    await q(`INSERT INTO customers (company_id, name, phone, total_purchases) VALUES ($1, $2, $3, 5)`,
      [empresa, `Joana Balcao ${i}`, generico]);
  }
  const { rows: [real] } = await q(
    `INSERT INTO customers (company_id, name, phone, cpf_cnpj) VALUES ($1, 'Joana Real', $2, $3) RETURNING id`,
    [empresa, generico, doc]);
  // Mesmo CPF: junta com a Joana Real, mesmo ela sendo a 56ª pela ordem antiga (LIMIT 50).
  const comCpf = novaCliente(pcA, { nome: 'Joana Real', cpf: doc, telefone: generico });
  const r1 = await enviar(pcA, [comCpf]);
  expect(r1.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: real.id, merged_into: real.id, criterio: 'cpf_cnpj' });
  expect(await clientesComDoc(doc)).toHaveLength(1);
  // Sem CPF, "Joana Nova" no telefone genérico: 56 Joanas servem, nenhuma é ela. Cria e avisa.
  const semCpf = novaCliente(pcA, { nome: 'Joana Nova', telefone: generico });
  const r2 = await enviar(pcA, [semCpf]);
  expect(r2.body.resultados[0]).toMatchObject({
    status: 'pendente', server_id: semCpf.payload.customer_local_id,
    pendencias: [{ tipo: 'CLIENTE_PARECIDO', criterio: 'telefone' }],
  });
  expect(r2.body.resultados[0].merged_into).toBeUndefined();
});

test('11. nascimento com ano 0000 não rejeita a cliente', async () => {
  const cli = novaCliente(pcA, { nome: 'Ano Zero', nascimento: '0000-01-01' });
  const r = await enviar(pcA, [cli]);
  expect(r.body.resultados[0]).toMatchObject({
    status: 'pendente', server_id: cli.payload.customer_local_id,
    pendencias: [{ tipo: 'CLIENTE_DADO_INVALIDO', campo: 'nascimento' }],
  });
});

test('9. descida: a cliente desce com ids_locais (os dois aparelhos)', async () => {
  const db = { query: (sql, params) => client.query(sql, params) };
  const idA = mariaA.payload.customer_local_id;
  let pagina = null;
  let achou = null;
  do {
    const r = await descida.snapshot(db, { companyId: empresa, entidade: 'clientes', pagina, limite: 1000 });
    achou = achou || r.itens.find((i) => i.id === idA);
    pagina = r.proxima_pagina;
  } while (pagina && !achou);
  expect(achou.dados.ids_locais.sort()).toEqual([idA, mariaB.payload.customer_local_id].sort());
});
