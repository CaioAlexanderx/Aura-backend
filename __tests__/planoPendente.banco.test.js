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

// GET /payments/:id devolve uma cobranca ainda pendente (a conferencia de "nao foi paga"); o resto, vazio.
const asaasOk = () => jest.fn(async (metodo, caminho) => (
  metodo === 'GET' && /^\/payments\/[^/?]+$/.test(caminho) ? { id: caminho.split('/')[2], status: 'PENDING' } : {}
));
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
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova' } }, { db: client, asaas: asaasOk(), notificar: jest.fn() }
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

// ── revisao adversaria (itens 1, 2, 3, 4, 8, 9) ─────────────────────────

async function linhaDe(id) {
  return (await client.query(`SELECT * FROM plano_pendencias WHERE id = $1`, [id])).rows[0];
}

test('item 1: troca invalida nao deixa a linha aplicada (claim e empresa numa instrucao so)', async () => {
  const id = await novaLoja();
  const { nova } = await planoPendente.criarPendencia(base(id, { plano: 'plano_que_nao_existe' }), { db: client });
  await client.query('SAVEPOINT atomica');
  const r = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova' } }, { db: client, asaas: asaasOk() }
  );
  expect(r).toMatchObject({ erro: true });
  await client.query('ROLLBACK TO SAVEPOINT atomica');
  expect((await linhaDe(nova.id)).status).toBe('pendente');
  expect((await loja(id)).plan).toBe('essencial');
});

test('item 1 e 9: dois eventos do mesmo pagamento aplicam uma vez so; a data usa o fallback da confirmacao', async () => {
  const id = await novaLoja();
  await planoPendente.criarPendencia(base(id), { db: client });
  const asaas = asaasOk();
  const pagamento = { id: 'pay_nova', subscription: 'sub_nova', confirmedDate: '2026-11-29' };
  const a = await planoPendente.promover({ company: { id }, payment: pagamento }, { db: client, asaas });
  const b = await planoPendente.promover({ company: { id }, payment: pagamento }, { db: client, asaas });
  expect(a).toMatchObject({ tardio: false });
  expect(b).toBeNull();
  const { rows } = await client.query(`SELECT to_char(pago_em, 'YYYY-MM-DD') AS pago FROM plano_pendencias WHERE company_id = $1`, [id]);
  expect(rows[0].pago).toBe('2026-11-29');
});

test('itens 2 e 8: cobranca da assinatura antiga trocada e de pendencia morta nao contam como atraso', async () => {
  const id = await novaLoja({ status: 'overdue' });
  const morta = await planoPendente.criarPendencia(base(id), { db: client });
  await planoPendente.encerrarSeVencida(morta.nova, 'nao_pago', { db: client, asaas: asaasOk() }, { semChecar: true });
  const aplicada = await planoPendente.criarPendencia(base(id, { subscriptionId: 'sub_n2', paymentId: 'pay_n2' }), { db: client });
  await planoPendente.promover({ company: { id }, payment: { id: 'pay_n2', subscription: 'sub_n2' } }, { db: client, asaas: asaasOk() });
  expect(aplicada.nova.id).toBeTruthy();
  await client.query(
    `INSERT INTO assinatura_cobrancas (company_id, asaas_payment_id, asaas_subscription_id, status, due_date, valor)
     VALUES ($1, 'pay_nova', 'sub_nova', 'OVERDUE', '2026-11-25', 169), ($1, 'pay_da_antiga', 'sub_antiga', 'OVERDUE', '2026-10-20', 89)`, [id]
  );
  const ign = await planoPendente.ignoradasDaEmpresa(id, { db: client });
  expect(ign.subs).toEqual(expect.arrayContaining(['sub_nova', 'sub_antiga']));
  expect(ign.pays).toContain('pay_nova');
  await client.query(`UPDATE companies SET next_billing_date = '2099-01-01' WHERE id = $1`, [id]);
  const datas = await datasDoAtraso({ db: client, companyId: id, billingStatus: 'overdue' });
  expect(datas.billing_overdue_since).toBeNull(); // nada que realmente atrase a loja
});

test('item 8: encerrar a pendencia tira a cobranca do espelho de atraso', async () => {
  const id = await novaLoja({ status: 'active' });
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  await client.query(
    `INSERT INTO assinatura_cobrancas (company_id, asaas_payment_id, asaas_subscription_id, status, due_date, valor)
     VALUES ($1, 'pay_nova', 'sub_nova', 'OVERDUE', '2026-11-25', 169)`, [id]
  );
  await planoPendente.encerrarSeVencida(nova, 'nao_pago', { db: client, asaas: asaasOk() }, { semChecar: true });
  const { rows } = await client.query(`SELECT status FROM assinatura_cobrancas WHERE asaas_payment_id = 'pay_nova'`);
  expect(rows[0].status).toBe('DELETED');
});

test('item 3: pendencia morta paga, assinatura ja apagada: aplica e recria a recorrencia (valor da pendencia, um ciclo a frente)', async () => {
  const id = await novaLoja();
  await client.query(`UPDATE companies SET asaas_customer_id = 'cus_e3' WHERE id = $1`, [id]);
  const { nova } = await planoPendente.criarPendencia(base(id, { valor: 169.9 }), { db: client });
  await planoPendente.encerrarSeVencida(nova, 'nao_pago', { db: client, asaas: asaasOk() }, { semChecar: true });
  await client.query(`UPDATE plano_pendencias SET subscription_ended_at = NOW() WHERE id = $1`, [nova.id]);
  const asaas = jest.fn(async (metodo, caminho) => (metodo === 'POST' && caminho === '/subscriptions' ? { id: 'sub_recriada', nextDueDate: '2026-12-29' } : {}));
  const r = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova', paymentDate: '2026-11-29' } },
    { db: client, asaas, notificar: jest.fn() }
  );
  expect(r).toMatchObject({ tardio: true });
  const corpo = asaas.mock.calls.find((c) => c[1] === '/subscriptions')[2];
  expect(corpo).toMatchObject({ value: 169.9, nextDueDate: '2026-12-29', billingType: 'PIX' });
  expect(await loja(id)).toMatchObject({ plan: 'negocio', sub: 'sub_recriada' });
  expect(asaas).toHaveBeenCalledWith('DELETE', '/subscriptions/sub_antiga');
  const l = await linhaDe(nova.id);
  expect(l.recriar_pendente).toBe(false);
  expect(l.dados.recriada_como).toBe('sub_recriada');
});

test('item 3: troca mais nova ja aplicada: o tardio so registra, o plano da loja nao muda', async () => {
  const id = await novaLoja();
  const velha = await planoPendente.criarPendencia(base(id), { db: client });
  await planoPendente.criarPendencia(base(id, { plano: 'expansao', subscriptionId: 'sub_2', paymentId: 'pay_2' }), { db: client });
  await client.query(`UPDATE plano_pendencias SET subscription_ended_at = NOW(), created_at = created_at - INTERVAL '1 hour' WHERE id = $1`, [velha.nova.id]);
  await planoPendente.promover({ company: { id }, payment: { id: 'pay_2', subscription: 'sub_2' } }, { db: client, asaas: asaasOk() });
  expect((await loja(id)).plan).toBe('expansao');
  const r = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova' } }, { db: client, asaas: asaasOk(), notificar: jest.fn() }
  );
  expect(r).toMatchObject({ sobreposto: true });
  expect((await loja(id)).plan).toBe('expansao');
  expect((await linhaDe(velha.nova.id)).motivo).toBe('pago_tardio_sobreposto');
});

test('item 4: a falha marca espera crescente (teto de 1 dia), sem teto de tentativas, e alerta a partir da 5a', async () => {
  const id = await novaLoja();
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  await client.query(`UPDATE plano_pendencias SET tentativas = 60 WHERE id = $1`, [nova.id]);
  const notificar = jest.fn();
  const n = await planoPendente.marcarFalhaParaTeste(nova, 'Asaas error 500', 'teste', { db: client, notificar });
  expect(n).toBe(61);
  const l = await linhaDe(nova.id);
  const espera = new Date(l.proxima_tentativa_em).getTime() - Date.now();
  expect(espera).toBeGreaterThan(23 * 3600000);
  expect(espera).toBeLessThanOrEqual(24 * 3600000 + 5000);
  expect(notificar).toHaveBeenCalled();
});

test('item 9: "nunca pagou" exige last_payment_date nulo E nenhuma cobranca paga no espelho', async () => {
  const comPago = await novaLoja({ status: 'overdue', ultimo: null });
  await client.query(
    `INSERT INTO assinatura_cobrancas (company_id, asaas_payment_id, status, due_date, valor) VALUES
       ($1::uuid, $2::text, 'PAID', '2026-09-10', 169),
       ($1::uuid, $3::text, 'OVERDUE', '2026-11-10', 169)`,
    [comPago, 'pay_pg_' + comPago.slice(0, 8), 'pay_vc_' + comPago.slice(0, 8)]
  );
  expect(await datasDoAtraso({ db: client, companyId: comPago, billingStatus: 'overdue' })).toMatchObject({
    billing_pause_screens_on: '2026-11-17', billing_pause_caixa_on: '2026-11-24',
  });
});
