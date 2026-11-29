// ============================================================
// AURA. — Troca de plano pendente no Postgres de verdade (E3, migration 482)
//
// Os testes de rota provam a regra com banco em memoria; este prova o SQL:
// a migration (idempotente, indice de uma pendente por loja), o cast do enum
// de companies.plan, a reivindicacao atomica da linha, o pagamento tardio e a
// carencia de quem nunca pagou. Tudo numa transacao revertida (CI), cada
// teste num SAVEPOINT. O db mockado do jest.setup vai para esta conexao.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let db;
let dono;
let sp = 0;

const planoPendente = require('../src/services/planoPendente');
const { datasDoAtraso } = require('../src/services/cobrancaAssinatura');

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  // billing_cycle nasce em src/migrations/ (o CI nao aplica): criada dentro da
  // transacao revertida, como em acessosPendentesLive.
  await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(20) DEFAULT 'monthly'`);
  dono = uuid();
  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name, email_verified) VALUES ($1, $2, 'x', 'Fixture E3', true)`,
    [dono, `e3-${dono}@example.test`]
  );
});

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  sp += 1;
  await client.query(`SAVEPOINT e3_${sp}`);
});
afterEach(async () => {
  await client.query(`ROLLBACK TO SAVEPOINT e3_${sp}`);
  jest.restoreAllMocks();
});
afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

async function novaLoja({ plano = 'essencial', status = 'active', sub = 'sub_antiga', ultimo = '2026-11-01' } = {}) {
  const id = uuid();
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, billing_status, asaas_subscription_id, last_payment_date, next_billing_date)
     VALUES ($1, $2, 'Loja E3', $3, $4, $5, $6, '2026-12-01')`,
    [id, dono, plano, status, sub, ultimo]
  );
  return id;
}

const asaasOk = () => jest.fn(async () => ({}));
const base = (id, extra = {}) => ({
  companyId: id, plano: 'negocio', ciclo: 'monthly', billingType: 'PIX', valor: 169,
  subscriptionId: 'sub_nova', paymentId: 'pay_nova', proximoVencimento: '2026-11-30',
  expiraEm: new Date('2026-12-05T02:59:59Z'), antigaSubscriptionId: 'sub_antiga', dados: {}, ...extra,
});
const loja = async (id) => (await client.query(
  `SELECT plan::text AS plan, billing_cycle::text AS ciclo, asaas_subscription_id AS sub, billing_status::text AS status,
          to_char(next_billing_date, 'YYYY-MM-DD') AS prox FROM companies WHERE id = $1`, [id])).rows[0];

test('a 482 e idempotente e cria o indice de uma pendente por loja', async () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '482_plano_pendencias.sql'), 'utf8');
  await client.query(sql);
  await client.query(sql);
  const { rows } = await client.query(
    `SELECT indexdef FROM pg_indexes WHERE indexname = 'ux_plano_pendencias_uma_pendente'`
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].indexdef).toMatch(/UNIQUE/);
  expect(rows[0].indexdef).toMatch(/pendente/);
});

test('duas pendentes na mesma loja: o banco recusa; a segunda chamada substitui a primeira', async () => {
  const id = await novaLoja();
  const a = await planoPendente.criarPendencia(base(id), { db: client });
  expect(a.nova.status).toBe('pendente');
  const b = await planoPendente.criarPendencia(base(id, { subscriptionId: 'sub_nova2', paymentId: 'pay_nova2' }), { db: client });
  expect(b.substituidas.map((r) => r.asaas_subscription_id)).toEqual(['sub_nova']);
  const { rows } = await client.query(`SELECT status, asaas_subscription_id FROM plano_pendencias WHERE company_id = $1`, [id]);
  expect(rows.filter((r) => r.status === 'pendente')).toEqual([{ status: 'pendente', asaas_subscription_id: 'sub_nova2' }]);
  await client.query('SAVEPOINT dupla');
  await expect(client.query(
    `INSERT INTO plano_pendencias (company_id, plano, ciclo, billing_type, asaas_subscription_id, expira_em)
     VALUES ($1, 'negocio', 'monthly', 'PIX', 'sub_x', NOW())`, [id]
  )).rejects.toMatchObject({ code: '23505' });
  await client.query('ROLLBACK TO SAVEPOINT dupla');
});

test('gerar nao muda a loja; o pagamento grava plano (enum), ciclo, assinatura e data, e cancela a antiga', async () => {
  const id = await novaLoja();
  await planoPendente.criarPendencia(base(id, { ciclo: 'annual' }), { db: client });
  expect(await loja(id)).toMatchObject({ plan: 'essencial', sub: 'sub_antiga', status: 'active', prox: '2026-12-01' });

  const asaas = asaasOk();
  const r = await planoPendente.promover(
    { company: { id, asaas_subscription_id: 'sub_antiga' }, payment: { id: 'pay_nova', subscription: 'sub_nova' } },
    { db: client, asaas }
  );
  expect(r).toMatchObject({ tardio: false, antiga: 'sub_antiga', cancelamento: 'ok' });
  expect(await loja(id)).toMatchObject({ plan: 'negocio', ciclo: 'annual', sub: 'sub_nova', status: 'active', prox: '2026-11-30' });
  expect(asaas).toHaveBeenCalledWith('DELETE', '/subscriptions/sub_antiga');
  const { rows } = await client.query(
    `SELECT status, motivo, antiga_cancelada_em IS NOT NULL AS cancelada FROM plano_pendencias WHERE company_id = $1`, [id]
  );
  expect(rows).toEqual([{ status: 'aplicada', motivo: 'pago', cancelada: true }]);

  // reenvio: nada de novo
  const de = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova' } }, { db: client, asaas }
  );
  expect(de).toBeNull();
  expect(asaas).toHaveBeenCalledTimes(1);
});

test('o pagamento da assinatura antiga nao casa com a pendencia', async () => {
  const id = await novaLoja();
  await planoPendente.criarPendencia(base(id), { db: client });
  const r = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_da_antiga', subscription: 'sub_antiga' } }, { db: client, asaas: asaasOk() }
  );
  expect(r).toBeNull();
  expect((await loja(id)).plan).toBe('essencial');
});

test('vencida: expira, encerra a assinatura e a loja fica como estava', async () => {
  const id = await novaLoja();
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  const asaas = asaasOk();
  const morta = await planoPendente.encerrarSeVencida(nova, 'nao_pago', { db: client, asaas });
  expect(morta.status).toBe('expirada');
  expect(asaas).toHaveBeenCalledWith('DELETE', '/subscriptions/sub_nova');
  expect(await loja(id)).toMatchObject({ plan: 'essencial', sub: 'sub_antiga', status: 'active' });
  const { rows } = await client.query(`SELECT subscription_ended_at IS NOT NULL AS fim FROM plano_pendencias WHERE id = $1`, [nova.id]);
  expect(rows[0].fim).toBe(true);
});

test('pagamento tardio de pendencia expirada: aplica o plano pago e deixa log, sem trocar a assinatura', async () => {
  const id = await novaLoja();
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  await planoPendente.encerrarSeVencida(nova, 'nao_pago', { db: client, asaas: asaasOk() });
  const r = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova' } }, { db: client, asaas: asaasOk() }
  );
  expect(r).toMatchObject({ tardio: true });
  expect(await loja(id)).toMatchObject({ plan: 'negocio', sub: 'sub_antiga' });
  const { rows } = await client.query(`SELECT 1 FROM audit_log WHERE company_id = $1 AND action = 'plano_pendente.pagamento_tardio'`, [id]);
  expect(rows).toHaveLength(1);
});

test('carencia (E3): quem nunca pagou fica sem datas de pausa; quem ja pagou mantem +7/+14', async () => {
  const nunca = await novaLoja({ status: 'overdue', ultimo: null });
  const pagou = await novaLoja({ status: 'overdue', ultimo: '2026-10-01' });
  for (const id of [nunca, pagou]) {
    await client.query(
      `INSERT INTO assinatura_cobrancas (company_id, asaas_payment_id, status, due_date, valor)
       VALUES ($1, $2, 'OVERDUE', '2026-11-10', 169)`, [id, 'pay_' + id.slice(0, 8)]
    );
  }
  expect(await datasDoAtraso({ db: client, companyId: nunca, billingStatus: 'overdue' })).toEqual({
    billing_overdue_since: '2026-11-10', billing_pause_screens_on: null, billing_pause_caixa_on: null,
  });
  expect(await datasDoAtraso({ db: client, companyId: pagou, billingStatus: 'overdue' })).toEqual({
    billing_overdue_since: '2026-11-10', billing_pause_screens_on: '2026-11-17', billing_pause_caixa_on: '2026-11-24',
  });
});
