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
  await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS asaas_pending_payment_id VARCHAR(50)`);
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

// GET /payments/:id devolve uma cobranca ainda pendente (a conferencia de "nao foi paga"); a assinatura
// esta ativa; as listas, vazias; o resto (DELETE), vazio.
const asaasOk = () => jest.fn(async (metodo, caminho) => {
  if (metodo !== 'GET') return {};
  if (/^\/payments\/[^/?]+$/.test(caminho)) return { id: caminho.split('/')[2], status: 'PENDING' };
  if (/^\/subscriptions\/[^/?]+$/.test(caminho)) return { id: caminho.split('/')[2], status: 'ACTIVE', nextDueDate: '2099-12-30' };
  return { data: [] };
});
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
  expect(asaas.mock.calls.filter((c) => c[0] === 'DELETE')).toHaveLength(1);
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
  const asaas = jest.fn(async (metodo, caminho) => (metodo === 'POST' && caminho === '/subscriptions' ? { id: 'sub_recriada', nextDueDate: '2026-12-29' } : { data: [] }));
  const r = await planoPendente.promover(
    { company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova', paymentDate: '2026-11-29' } },
    { db: client, asaas, notificar: jest.fn() }
  );
  expect(r).toMatchObject({ tardio: true });
  const corpo = asaas.mock.calls.find((c) => c[0] === 'POST')[2];
  expect(corpo).toMatchObject({ value: 169.9, billingType: 'PIX' });
  expect(corpo.nextDueDate >= '2026-12-29').toBe(true);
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

// ── 2a revisao (itens 1, 2, 3, 4, 6 e 7) ────────────────────────────────

const imediata = (id, extra = {}) => ({
  companyId: id, plano: 'expansao', ciclo: 'monthly', billingType: 'CREDIT_CARD', valor: 269,
  billingStatus: 'active', subscriptionId: 'sub_cartao', paymentId: 'pay_cartao', pendingPaymentId: null,
  pagoEm: '2026-11-29', proximoVencimento: '2099-12-29', ...extra,
});
const deps = (asaas = asaasOk()) => ({ db: client, asaas, notificar: jest.fn() });

test('item 1: troca imediata grava empresa (enum, datas) e linha juntas; a vencida da antiga nao conta antes do DELETE', async () => {
  const id = await novaLoja({ status: 'overdue' });
  await client.query(
    `INSERT INTO assinatura_cobrancas (company_id, asaas_payment_id, asaas_subscription_id, status, due_date, valor)
     VALUES ($1, 'pay_velha', 'sub_antiga', 'OVERDUE', '2026-10-20', 89)`, [id]
  );
  const linha = await planoPendente.aplicarTrocaImediata(imediata(id), deps());
  expect(linha).toMatchObject({ status: 'aplicada', motivo: 'troca_imediata', antiga_subscription_id: 'sub_antiga', antiga_cancelada_em: null, asaas_payment_id: 'pay_cartao' });
  expect(linha.proximo_vencimento).toBeInstanceOf(Date);
  expect(await loja(id)).toMatchObject({ plan: 'expansao', ciclo: 'monthly', sub: 'sub_cartao', status: 'active', prox: '2099-12-29' });
  expect((await planoPendente.ignoradasDaEmpresa(id, deps())).subs).toEqual(['sub_antiga']);
  expect(await planoPendente.ehDaAntigaTrocada(id, { subscription: 'sub_antiga' }, deps())).toBe(true);

  // um webhook atrasado escreve o atraso da antiga por cima; a conclusao recompoe
  await client.query(`UPDATE companies SET billing_status = 'overdue', next_billing_date = '2026-10-20' WHERE id = $1`, [id]);
  const filial = await novaLoja({ status: 'overdue', sub: null });
  await client.query(`UPDATE companies SET is_primary = true WHERE id = $1`, [id]);
  await client.query(`UPDATE companies SET billing_owner_company_id = $1, is_active = true, is_primary = false WHERE id = $2`, [id, filial]);
  const asaas = asaasOk();
  expect(await planoPendente.concluirTrocaImediata(linha, deps(asaas))).toBe('ok');
  expect(asaas).toHaveBeenCalledWith('DELETE', '/subscriptions/sub_antiga');
  expect(await loja(id)).toMatchObject({ status: 'active', prox: '2099-12-29' });
  expect((await loja(filial)).status).toBe('active');
  expect((await linhaDe(linha.id)).antiga_cancelada_em).toBeInstanceOf(Date);
});

test('item 1: dias gratis (trial) e cartao sem recorrencia nova', async () => {
  const id = await novaLoja();
  const t = await planoPendente.aplicarTrocaImediata(imediata(id, {
    billingType: 'PIX', billingStatus: 'trial', trialAte: '2099-01-30', pagoEm: null, pendingPaymentId: undefined, proximoVencimento: '2099-01-30',
  }), deps());
  expect(await loja(id)).toMatchObject({ plan: 'expansao', status: 'trial', sub: 'sub_cartao', prox: '2099-01-30' });
  await client.query(`UPDATE companies SET billing_status = 'overdue' WHERE id = $1`, [id]);
  await planoPendente.concluirTrocaImediata(t, deps());
  expect((await loja(id)).status).toBe('trial');

  const sem = await novaLoja({ sub: null });
  const s = await planoPendente.aplicarTrocaImediata(imediata(sem, { subscriptionId: null, pendingPaymentId: 'pay_cartao', proximoVencimento: null }), deps());
  expect(s).toMatchObject({ antiga_subscription_id: null, asaas_subscription_id: 'sem_assinatura' });
  expect(await loja(sem)).toMatchObject({ plan: 'expansao', sub: null, status: 'active' });

  const fora = await novaLoja();
  await client.query('SAVEPOINT imediata');
  await expect(planoPendente.aplicarTrocaImediata(imediata(fora, { plano: 'plano_que_nao_existe' }), deps())).rejects.toThrow();
  await client.query('ROLLBACK TO SAVEPOINT imediata');
  expect((await loja(fora)).plan).toBe('essencial');
});

test('itens 2 e 3: Pix ainda pendente pago depois da troca imediata nao sobrescreve; a assinatura dele vai para a fila', async () => {
  const id = await novaLoja();
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  await planoPendente.aplicarTrocaImediata(imediata(id), deps());
  const asaas = jest.fn(async (metodo, caminho) => {
    if (metodo === 'DELETE') throw Object.assign(new Error('Asaas error 500'), { asaasStatus: 500 });
    return asaasOk()(metodo, caminho);
  });
  const r = await planoPendente.promover({ company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova', paymentDate: '2026-11-29' } }, deps(asaas));
  expect(r).toMatchObject({ sobreposto: true, antiga: 'sub_nova', cancelamento: 'falhou' });
  expect(await loja(id)).toMatchObject({ plan: 'expansao', sub: 'sub_cartao' });
  expect(await linhaDe(nova.id)).toMatchObject({ motivo: 'pago_tardio_sobreposto', antiga_subscription_id: 'sub_nova', antiga_cancelada_em: null });
  const ok = asaasOk();
  await planoPendente.manutencao({ agora: new Date(Date.now() + 2 * 86400000) }, deps(ok));
  expect(ok).toHaveBeenCalledWith('DELETE', '/subscriptions/sub_nova');
  expect(ok).not.toHaveBeenCalledWith('DELETE', '/subscriptions/sub_cartao');
});

test('item 3: se a assinatura da loja muda entre a leitura e a gravacao, nem a empresa nem a linha mudam', async () => {
  const id = await novaLoja();
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  // a primeira leitura da empresa volta velha; a segunda (releitura), certa
  let leituras = 0;
  const depoisDaPrimeira = [];
  const fake = { query: async (sql, params) => {
    const r = await client.query(sql, params);
    if (/^SELECT asaas_subscription_id FROM companies WHERE id = \$1/.test(sql)) {
      leituras += 1;
      if (leituras === 1) r.rows[0].asaas_subscription_id = 'sub_velha';
      else depoisDaPrimeira.push((await linhaDe(nova.id)).status, (await loja(id)).plan);
    }
    return r;
  } };
  const asaas = asaasOk();
  const r = await planoPendente.promover({ company: { id }, payment: { id: 'pay_nova', subscription: 'sub_nova' } }, { db: fake, asaas, notificar: jest.fn() });
  expect(leituras).toBe(2);
  expect(depoisDaPrimeira).toEqual(['pendente', 'essencial']);
  expect(r).toMatchObject({ antiga: 'sub_antiga' });
  expect(asaas).not.toHaveBeenCalledWith('DELETE', '/subscriptions/sub_velha');
  expect((await linhaDe(nova.id)).status).toBe('aplicada');
});

test('item 4: o job recria com pago_em vindo do pg (Date) e adota a que uma tentativa anterior deixou', async () => {
  const id = await novaLoja();
  await client.query(`UPDATE companies SET asaas_customer_id = 'cus_e3' WHERE id = $1`, [id]);
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  await client.query(
    `UPDATE plano_pendencias SET status = 'aplicada', motivo = 'pago_tardio', aplicada_em = NOW(), subscription_ended_at = NOW(),
            antiga_subscription_id = NULL, recriar_pendente = TRUE, pago_em = '2099-11-29' WHERE id = $1`, [nova.id]
  );
  expect((await linhaDe(nova.id)).pago_em).toBeInstanceOf(Date);
  await client.query('SAVEPOINT recria');
  const asaas = jest.fn(async (metodo, caminho) => (metodo === 'POST' ? { id: 'sub_recriada', nextDueDate: '2099-12-29' } : asaasOk()(metodo, caminho)));
  expect((await planoPendente.manutencao({}, deps(asaas))).recorrenciasRecriadas).toBe(1);
  expect(asaas.mock.calls.find((c) => c[0] === 'POST')[2].nextDueDate).toBe('2099-12-29');
  expect(await loja(id)).toMatchObject({ sub: 'sub_recriada', prox: '2099-12-29' });

  await client.query('ROLLBACK TO SAVEPOINT recria');
  const existe = jest.fn(async (metodo, caminho) => (metodo === 'GET' && caminho.startsWith('/subscriptions?customer=')
    ? { data: [{ id: 'sub_orfa', status: 'ACTIVE', nextDueDate: '2099-12-29', externalReference: id, description: 'Aura — recorrencia retomada (negocio)' }] }
    : asaasOk()(metodo, caminho)));
  expect((await planoPendente.manutencao({}, deps(existe))).recorrenciasRecriadas).toBe(1);
  expect(existe.mock.calls.some((c) => c[0] === 'POST')).toBe(false);
  expect((await loja(id)).sub).toBe('sub_orfa');
  expect(existe).toHaveBeenCalledWith('DELETE', '/subscriptions/sub_antiga');
});

test('item 6: expirada e paga cuja promocao falhou fica marcada; o job promove, libera e limpa a marca', async () => {
  const gancho = jest.spyOn(require('../src/services/waEssencial'), 'aoConfirmarPagamento').mockResolvedValue({});
  const id = await novaLoja({ status: 'trial', ultimo: null });
  const { nova } = await planoPendente.criarPendencia(base(id), { db: client });
  await client.query(`UPDATE plano_pendencias SET status = 'expirada', subscription_ended_at = NULL WHERE id = $1`, [nova.id]);
  expect(await planoPendente.marcarPromocaoPendente(nova, 'pay_nova', deps())).toBe(true);
  expect(await linhaDe(nova.id)).toMatchObject({ promocao_payment_id: 'pay_nova' });
  const asaas = jest.fn(async (metodo, caminho) => {
    if (metodo === 'GET' && caminho === '/payments/pay_nova') return { id: 'pay_nova', status: 'RECEIVED', subscription: 'sub_nova', paymentDate: '2026-11-29' };
    return asaasOk()(metodo, caminho);
  });
  expect(await planoPendente.promoverSePaga(id, deps())).toBeNull(); // a Asaas ainda diz PENDING: nada
  const resumo = await planoPendente.manutencao({}, deps(asaas));
  expect(resumo).toMatchObject({ promovidasPeloJob: 1, falhas: 0 });
  expect(await loja(id)).toMatchObject({ plan: 'negocio', sub: 'sub_nova', status: 'active', prox: '2099-12-30' });
  const { rows } = await client.query(`SELECT to_char(last_payment_date, 'YYYY-MM-DD') AS d FROM companies WHERE id = $1`, [id]);
  expect(rows[0].d).toBe('2026-11-29');
  expect(gancho).toHaveBeenCalledWith(client, id);
  expect((await linhaDe(nova.id)).promocao_pendente_em).toBeNull();
});

test('item 7: a antiga que voltou a ser a atual conta como atraso e o job limpa a linha', async () => {
  const id = await novaLoja({ status: 'overdue' });
  await planoPendente.aplicarTrocaImediata(imediata(id), deps());
  await client.query(
    `INSERT INTO assinatura_cobrancas (company_id, asaas_payment_id, asaas_subscription_id, status, due_date, valor)
     VALUES ($1, 'pay_velha', 'sub_antiga', 'OVERDUE', '2026-10-20', 89)`, [id]
  );
  await client.query(`UPDATE companies SET asaas_subscription_id = 'sub_antiga', billing_status = 'overdue' WHERE id = $1`, [id]);
  expect((await planoPendente.ignoradasDaEmpresa(id, deps())).subs).toEqual([]);
  expect(await planoPendente.ehDaAntigaTrocada(id, { subscription: 'sub_antiga' }, deps())).toBe(false);
  expect((await datasDoAtraso({ db: client, companyId: id, billingStatus: 'overdue' })).billing_overdue_since).toBe('2026-10-20');
  const asaas = asaasOk();
  await planoPendente.manutencao({ agora: new Date(Date.now() + 2 * 86400000) }, deps(asaas));
  expect(asaas).not.toHaveBeenCalledWith('DELETE', '/subscriptions/sub_antiga');
  const { rows } = await client.query(`SELECT antiga_subscription_id FROM plano_pendencias WHERE company_id = $1`, [id]);
  expect(rows).toEqual([{ antiga_subscription_id: null }]);
});
