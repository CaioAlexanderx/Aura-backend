// ============================================================
// AURA. — GET /auth/companies manda whatsapp_loja por loja (29/11/2026) — Postgres real.
//
// No consolidado o app escolhe a loja do WhatsApp por este seletor. O campo
// tem o formato e a regra do waSaldo.lerLiberacao (o do /auth/me), lido em
// lote. Erro de leitura = campo ausente, e a rota responde do mesmo jeito.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

let mockUser = { id: 'u' };
jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = mockUser; next(); },
  requireCompanyAccess: () => (req, _res, next) => next(),
  requirePlan: () => (req, _res, next) => next(),
  requireRole: () => (req, _res, next) => next(),
}));

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(60000);

const DONO = uuid(); const DONO_STAFF = uuid(); const DONO_MUITAS = uuid();
const USERS = [DONO, DONO_STAFF, DONO_MUITAS];
const NOMES = ['negocio', 'essencial', 'teste', 'testeEss', 'venc', 'fechada', 'bonus', 'bonusFim', 'bonusFalse', 'bonusAtraso',
  'trocaPendente', 'addon', 'addonTeste', 'dojo', 'sandbox', 'aura', 'matriz', 'filial', 'filialFechada', 'matrizFora', 'filialDeFora', 'equipe'];
const ID = Object.fromEntries(NOMES.map((n) => [n, uuid()]));
const MUITAS = Array.from({ length: 60 }, () => uuid());
const EMPRESAS = [...Object.values(ID), ...MUITAS];

let pool; let db; let waSaldo; let app;
const q = (sql, params) => pool.query(sql, params);
const real = (sql, params) => pool.query(sql, params);

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM assinatura_cobrancas WHERE company_id = ANY($1)',
    'DELETE FROM company_addons WHERE company_id = ANY($1)',
    'UPDATE companies SET billing_owner_company_id = NULL WHERE id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [USERS]); } catch (_) { /* idem */ }
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 5 });
  db = require('../src/config/database');
  db.query.mockImplementation(real);
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  app = express();
  app.use(express.json());
  app.use('/auth', require('../src/routes/authSwitchCompany'));
  // Nasce em src/migrations (fora do schema de teste do CI).
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await limpar();
  for (const id of USERS) {
    await q("INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES ($1, $2, 'x', 'Fixture', $3)",
      [id, `fixture-${id}@example.test`, id === DONO_STAFF]);
  }
  // Datas no INSERT: o gatilho de cobranca da companies mexe no status em UPDATE.
  const loja = (id, plan, billing, { fim = null, owner = DONO, matriz = null, ativa = true, pago = null, vence = null } = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, billing_owner_company_id, is_active, last_payment_date, next_billing_date)
     VALUES ($1, $2, 'Loja', 'Loja', $3, $4, $5, $6, $7, $8, $9)`, [id, owner, plan, billing, fim, matriz, ativa, pago, vence]);
  const FUTURO = '2100-01-01'; const PASSADO = '2026-11-01';
  const override = (id, v) => q('UPDATE companies SET module_overrides = $2::jsonb WHERE id = $1', [id, JSON.stringify({ whatsapp: v })]);
  const quinze = (id, dias) => q(
    "INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, NOW() - INTERVAL '20 days', NOW() + ($2 || ' days')::interval)", [id, String(dias)]);
  const addon = (id, cents, source) => q(
    "INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', $2, $3)", [id, cents, source]);

  await loja(ID.negocio, 'negocio', 'active');
  await loja(ID.essencial, 'essencial', 'active');
  await loja(ID.teste, 'negocio', 'trial', { fim: FUTURO });
  await loja(ID.testeEss, 'essencial', 'trial', { fim: FUTURO });
  await loja(ID.venc, 'negocio', 'trial', { fim: PASSADO });
  await loja(ID.fechada, 'negocio', 'trial', { fim: FUTURO }); await override(ID.fechada, false);
  await loja(ID.bonus, 'essencial', 'active'); await quinze(ID.bonus, 5);
  await loja(ID.bonusFim, 'essencial', 'active'); await quinze(ID.bonusFim, -1);
  await loja(ID.bonusFalse, 'essencial', 'active'); await quinze(ID.bonusFalse, 5); await override(ID.bonusFalse, false);
  await loja(ID.bonusAtraso, 'essencial', 'overdue', { pago: '2026-01-10', vence: '2026-02-10' }); await quinze(ID.bonusAtraso, 5);
  await loja(ID.trocaPendente, 'negocio', 'pending', { fim: PASSADO, pago: '2026-11-10' }); await quinze(ID.trocaPendente, 5);
  await loja(ID.addon, 'essencial', 'active'); await addon(ID.addon, 2900, 'asaas');
  await loja(ID.addonTeste, 'essencial', 'active'); await addon(ID.addonTeste, 0, 'trial');
  await loja(ID.dojo, 'essencial', 'trial', { fim: PASSADO });
  await q("UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1", [ID.dojo]);
  await loja(ID.sandbox, 'negocio', 'trial', { fim: FUTURO });
  await q('UPDATE companies SET is_sandbox = true WHERE id = $1', [ID.sandbox]);
  await loja(ID.aura, 'essencial', 'active');
  await loja(ID.matriz, 'negocio', 'trial', { fim: FUTURO });
  await loja(ID.filial, 'essencial', 'active', { matriz: ID.matriz });
  // Matriz de outro dono e inativa (fora da lista); e matriz com override false, que fecha a filial.
  await loja(ID.matrizFora, 'negocio', 'trial', { fim: FUTURO, owner: DONO_MUITAS, ativa: false });
  await loja(ID.filialDeFora, 'essencial', 'active', { matriz: ID.matrizFora });
  await loja(ID.filialFechada, 'negocio', 'active', { matriz: ID.fechada });
  await loja(ID.equipe, 'essencial', 'trial', { fim: PASSADO, owner: DONO_STAFF });
  for (const id of MUITAS) await loja(id, 'essencial', 'active', { owner: DONO_MUITAS });
  await quinze(MUITAS[0], 5);
});

afterAll(async () => { await limpar(); await pool.end(); });

beforeEach(() => {
  mockUser = { id: DONO, company: ID.negocio, consolidated_view: true };
  delete process.env.AURA_COMPANY_ID;
  db.query.mockReset();
  db.query.mockImplementation(real);
});

const listar = async () => {
  const r = await request(app).get('/auth/companies');
  expect(r.status).toBe(200);
  return r.body;
};
const porId = (body) => Object.fromEntries(body.companies.map((c) => [c.id, c]));
const consultas = (marca) => db.query.mock.calls.filter(([sql]) => sql.includes(marca)).length;

describe('GET /auth/companies: whatsapp_loja por loja', () => {
  test.each([
    ['Negocio ativo', 'negocio', 'plano', true, false],
    ['Essencial que nunca teve os 15 dias', 'essencial', 'fechado', false, false],
    ['em teste', 'teste', 'teste', true, false],
    ['em teste com o Essencial escolhido', 'testeEss', 'teste', true, false],
    ['teste vencido sem pagar', 'venc', 'encerrado', false, false],
    ['override false no teste', 'fechada', 'fechado', false, false],
    ['Essencial nos 15 dias', 'bonus', 'bonus', true, false],
    ['15 dias acabados', 'bonusFim', 'encerrado', false, false],
    ['override false nos 15 dias', 'bonusFalse', 'fechado', false, false],
    ['15 dias com a assinatura pausada por atraso', 'bonusAtraso', 'fechado', false, false],
    ['troca de plano pendente nos 15 dias', 'trocaPendente', 'bonus', true, false],
    ['add-on pago no Essencial', 'addon', 'plano', true, false],
    ['add-on de teste nao libera', 'addonTeste', 'fechado', false, false],
    ['dojo, mesmo com o teste vencido', 'dojo', 'plano', true, true],
    ['sandbox segue o plano', 'sandbox', 'plano', true, false],
    ['filial: situacao da matriz', 'filial', 'teste', true, false],
    ['filial de matriz fora da lista', 'filialDeFora', 'teste', true, false],
    ['filial de matriz com override false', 'filialFechada', 'fechado', false, false],
  ])('%s', async (_nome, k, fase, liberado, pagoLiberado) => {
    const loja = porId(await listar())[ID[k]];
    expect(loja.whatsapp_loja).toMatchObject({ fase, liberado, pago_liberado: pagoLiberado });
    // Mesmo formato e mesma decisao do /auth/me.
    expect(loja.whatsapp_loja).toEqual(await waSaldo.lerLiberacao(ID[k]));
  });

  test('conta da equipe', async () => {
    mockUser = { id: DONO_STAFF };
    const loja = porId(await listar())[ID.equipe];
    expect(loja.whatsapp_loja).toMatchObject({ liberado: true, fase: 'plano', pago_liberado: true });
    expect(loja.whatsapp_loja).toEqual(await waSaldo.lerLiberacao(ID.equipe));
  });

  test('AURA_COMPANY_ID: so a propria Aura fica liberada e sem freio', async () => {
    expect(porId(await listar())[ID.aura].whatsapp_loja).toMatchObject({ liberado: false, fase: 'fechado' });
    process.env.AURA_COMPANY_ID = ID.aura;
    const lojas = porId(await listar());
    expect(lojas[ID.aura].whatsapp_loja).toEqual(await waSaldo.lerLiberacao(ID.aura));
    expect(lojas[ID.aura].whatsapp_loja).toMatchObject({ liberado: true, fase: 'plano', pago_liberado: true });
    expect(lojas[ID.essencial].whatsapp_loja).toMatchObject({ liberado: false });
  });

  test('a lista nao muda: a matriz de outro dono nao aparece e os campos de antes seguem', async () => {
    const body = await listar();
    expect(body.companies.map((c) => c.id)).not.toContain(ID.matrizFora);
    expect(body).toMatchObject({ current_company_id: ID.negocio, consolidated_view: true, total: body.companies.length });
    expect(porId(body)[ID.negocio]).toMatchObject({ plan: 'negocio', role: 'owner', is_current: true, billing_status: 'active' });
  });
});

describe('sem uma consulta por loja', () => {
  test('60 lojas: a lista, uma da situacao e uma dos 15 dias', async () => {
    mockUser = { id: DONO_MUITAS };
    const body = await listar();
    expect(body.total).toBe(60);
    expect(body.companies.every((c) => typeof c.whatsapp_loja.liberado === 'boolean')).toBe(true);
    expect(body.companies.filter((c) => c.whatsapp_loja.liberado).map((c) => c.id)).toEqual([MUITAS[0]]);
    expect(db.query).toHaveBeenCalledTimes(3);
    expect(consultas('wa:saldo-empresas')).toBe(1);
    expect(consultas('wa:essencial-ler-lote')).toBe(1);
  });

  test('sem loja no Essencial, nem a consulta dos 15 dias; lista vazia nao consulta', async () => {
    const m = await waSaldo.lerLiberacoes([ID.negocio, ID.teste, ID.dojo, ID.negocio, null]);
    expect([...m.keys()].sort()).toEqual([ID.negocio, ID.teste, ID.dojo].sort());
    expect(db.query).toHaveBeenCalledTimes(1);
    db.query.mockClear();
    expect((await waSaldo.lerLiberacoes([])).size).toBe(0);
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('erro de leitura nunca derruba a lista', () => {
  const falhando = (marca, erro) => db.query.mockImplementation((sql, params) => (
    sql.includes(marca) ? Promise.reject(erro) : pool.query(sql, params)));
  let log;
  beforeEach(() => { log = jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => log.mockRestore());

  test('a situacao nao leu: todas as lojas, sem o campo', async () => {
    falhando('wa:saldo-empresas', new Error('timeout'));
    const body = await listar();
    expect(body.companies.length).toBeGreaterThan(10);
    expect(body.companies.some((c) => 'whatsapp_loja' in c)).toBe(false);
  });

  test('os 15 dias nao leram: so quem depende deles fica sem o campo', async () => {
    falhando('wa:essencial-ler-lote', new Error('timeout'));
    const lojas = porId(await listar());
    for (const k of ['essencial', 'bonus', 'bonusFim', 'trocaPendente']) expect(lojas[ID[k]]).not.toHaveProperty('whatsapp_loja');
    for (const k of ['negocio', 'teste', 'addon', 'dojo']) expect(lojas[ID[k]].whatsapp_loja.liberado).toBe(true);
    expect(consultas('wa:essencial-ler-lote')).toBe(1);
  });

  test('tabela dos 15 dias ausente (42P01): Essencial fechado, como no /auth/me', async () => {
    falhando('wa:essencial-ler-lote', Object.assign(new Error('x'), { code: '42P01' }));
    const lojas = porId(await listar());
    expect(lojas[ID.bonus].whatsapp_loja).toMatchObject({ liberado: false, fase: 'fechado' });
    expect(lojas[ID.teste].whatsapp_loja).toMatchObject({ liberado: true });
  });

  test('ate um erro inesperado do servico deixa a rota de pe', async () => {
    const spy = jest.spyOn(waSaldo, 'lerLiberacoes').mockRejectedValue(new Error('x'));
    try {
      const body = await listar();
      expect(body.total).toBeGreaterThan(10);
      expect(body.companies.some((c) => 'whatsapp_loja' in c)).toBe(false);
    } finally { spy.mockRestore(); }
  });
});
