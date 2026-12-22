// ============================================================
// AURA. — Vale-presente num banco ainda sem a migration 532 — Postgres real
//
// Quem lê vale DENTRO de uma transação não pode errar: o 42P01 engolido no
// JavaScript deixa a transação abortada, e a consulta seguinte dá 25P02. O
// helper bancoRevertido põe um SAVEPOINT por consulta e esconde isso, então
// aqui a conexão é crua. As tabelas "somem" trocando o nome delas no SQL: o
// erro é o do Postgres, sem travar os testes que rodam ao lado.
// Tudo dentro de UMA transação revertida no fim. Dados fictícios.
// ============================================================
'use strict';

const { v4: uuid } = require('uuid');
const { Pool } = require('pg');

jest.mock('../src/config/database', () => {
  const query = jest.fn();
  return { query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() };
});
const db = require('../src/config/database');
const vale = require('../src/services/valePresente');
const editarVenda = require('../src/services/editarVenda');
const { refundCreditSale } = require('../src/services/credit/refund');

const semA532 = (sql) => String(sql).replace(/\b(vale_presente_movimentos|vale_presente_pagamentos|vales_presente)\b/g, '$1_ausente');
const dono = uuid(); const loja = uuid(); const venda = uuid(); const cliente = uuid();
let pool; let client; let q;

beforeAll(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  pool = new Pool({ connectionString: process.env.SUPABASE_DB_URL, max: 1 });
  client = await pool.connect();
  await client.query('BEGIN');
  q = { query: (sql, params) => client.query(semA532(sql), params) };
  db.query.mockImplementation(q.query);
  await client.query(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [dono, `fx-${dono}@example.test`]);
  await client.query(`INSERT INTO companies (id, owner_id, legal_name, plan) VALUES ($1, $2, 'Loja', 'essencial')`, [loja, dono]);
  await client.query(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Cliente Teste')`, [cliente, loja]);
  await client.query(`INSERT INTO sales (id, company_id, customer_id, total_amount, payment_method, status, type) VALUES ($1, $2, $3, 60, 'pix', 'completed', 'sale')`, [venda, loja, cliente]);
  await client.query(`INSERT INTO sale_payments (sale_id, company_id, method, amount) VALUES ($1, $2, 'pix', 60)`, [venda, loja]);
});
afterAll(async () => { if (client) { await client.query('ROLLBACK').catch(() => {}); client.release(); } if (pool) await pool.end(); });
beforeEach(async () => { vale._resetCache(); await client.query('SAVEPOINT caso'); });
afterEach(async () => { await client.query('ROLLBACK TO SAVEPOINT caso'); });

const viva = async () => (await client.query('SELECT 1 AS n')).rows[0].n;

test('o cenário é de verdade: sem a conferência, a consulta seguinte dá 25P02', async () => {
  await expect(q.query('SELECT 1 FROM vale_presente_movimentos')).rejects.toMatchObject({ code: '42P01' });
  await expect(viva()).rejects.toMatchObject({ code: '25P02' });
});

const ids = { companyId: loja, saleId: venda };
test.each([
  ['usadoNaVenda', () => vale.usadoNaVenda(q, ids), 0],
  ['pagamentoDaVendaNoVale', () => vale.pagamentoDaVendaNoVale(q, ids), []],
  ['vendaComVale', () => vale.vendaComVale(q, ids), null],
  ['lancamentoDeVendaComVale', () => vale.lancamentoDeVendaComVale(q, { companyId: loja, txId: uuid() }), null],
  ['daVenda', () => vale.daVenda(q, ids), null],
  ['usosQueVoltam', () => vale.usosQueVoltam(q, [venda]), []],
  ['planejarDevolucao', () => vale.planejarDevolucao(q, { saleIds: [venda], valor: 60 }), { total: 0, itens: [] }],
  ['voltaPorVenda', () => vale.voltaPorVenda(q, [venda]), new Map()],
  ['desfazerDaVenda', () => vale.desfazerDaVenda(q, { ...ids, userId: dono }), null],
  ['pagamentosSemVale', () => vale.pagamentosSemVale(q, { ...ids, payments: [{ method: 'pix', value: 60 }] }), null],
  ['vendaSoDeVale', () => vale.vendaSoDeVale(q, { ...ids, items: [], tirou: false }), false],
  ['repartirPorForma', () => vale.repartirPorForma(q, { empresas: [loja], de: '2026-01-01', ate: '2027-01-01', formas: [] }), []],
])('%s responde "sem vale" e a transação segue viva', async (_nome, ler, esperado) => {
  expect(await ler()).toEqual(esperado);
  expect(await viva()).toBe(1);
});

test('"Editar venda" carrega a venda travada e a transação segue viva', async () => {
  const ctx = await editarVenda.carregarContexto(q, { ...ids, lock: true });
  expect([ctx.sale.id, ctx.vale_presente, ctx.pagamentos.lista.map((p) => [p.method, p.amount])]).toEqual([venda, { vendido: 0, usado: 0, ja_usado: false }, [['pix', 60]]]);
  expect(await viva()).toBe(1);
});

test('devolução do crediário com parte paga em Pix: segue até o fim', async () => {
  await client.query(`INSERT INTO sale_items (sale_id, quantity, unit_price, total_price, product_name_snapshot) VALUES ($1, 1, 60, 60, 'Blusa')`, [venda]);
  await client.query(`INSERT INTO customer_credit_transactions (company_id, customer_id, sale_id, type, amount) VALUES ($1, $2, $3, 'debit', 40)`, [loja, cliente, venda]);
  const [i] = (await client.query('SELECT id FROM sale_items WHERE sale_id = $1', [venda])).rows;
  const r = await refundCreditSale(q, { companyId: loja, saleId: venda, items: [{ sale_item_id: i.id, quantity: 1 }] });
  expect([r.refund_value, r.pago_fora_do_crediario]).toEqual([40, 20]);
  expect(await viva()).toBe(1);
});
