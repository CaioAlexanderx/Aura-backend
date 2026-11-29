// ============================================================
// AURA. — Freio de respostas (migration 481) — Postgres real.
// Borda, virada do mes em Sao Paulo, concorrencia, coexistencia x numero novo, fora do teste.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(60000);

const ID = { dono: uuid(), teste: uuid(), novo: uuid(), negocio: uuid(), semNumero: uuid() };
const EMPRESAS = [ID.teste, ID.novo, ID.negocio, ID.semNumero];
const PHONE = (k) => `pn_resp_${ID[k]}`;
const ENV3 = { WA_LIMITE_RESPOSTAS_TESTE: '3' };

let pool; let db; let waRespostas; let waSaldo;
const q = (sql, params) => pool.query(sql, params);
const NOV = new Date('2026-11-15T15:00:00Z');

async function limpar() {
  try { await q('DELETE FROM wa_respostas_mes WHERE company_id = ANY($1)', [EMPRESAS]); } catch (_) { /* descartavel */ }
  try { await q('DELETE FROM companies WHERE id = ANY($1)', [EMPRESAS]); } catch (_) { /* idem */ }
  try { await q('DELETE FROM users WHERE id = $1', [ID.dono]); } catch (_) { /* idem */ }
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 12 });
  db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  delete process.env.AURA_COMPANY_ID;
  waRespostas = require('../src/services/waRespostas');
  waSaldo = require('../src/services/waSaldo');
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_number_id VARCHAR(50)');
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture')`, [ID.dono, `fixture-${ID.dono}@example.test`]);
  const loja = (k, plan, billing, coex, phone = true) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, wa_phone_number_id, wa_coexistence)
     VALUES ($1, $2, $3, $3, $4, $5, '2100-01-01', $6, $7)`, [ID[k], ID.dono, `Resp ${k}`, plan, billing, phone ? PHONE(k) : null, coex]);
  await loja('teste', 'negocio', 'trial', true);       // teste com numero de hoje
  await loja('novo', 'negocio', 'trial', false);       // teste com numero novo (so API)
  await loja('negocio', 'negocio', 'active', true);    // fora do teste
  await loja('semNumero', 'negocio', 'trial', true, false);
});

afterAll(async () => { await limpar(); await pool.end(); });

const consumir = (k, extra = {}) => waRespostas.consumir(ID[k], { agora: NOV, env: ENV3, ...extra });
const qtd = async (k, agora = NOV) => (await waRespostas.doMes(PHONE(k), { agora })).qtd;

describe('limite e periodo', () => {
  test('padrao 800; env valido muda; lixo cai no padrao', () => {
    expect(waRespostas.limite({})).toBe(800);
    expect(waRespostas.limite({ WA_LIMITE_RESPOSTAS_TESTE: '5' })).toBe(5);
    for (const v of ['0', '-1', 'abc', '1.5', '']) expect(waRespostas.limite({ WA_LIMITE_RESPOSTAS_TESTE: v })).toBe(800);
  });
  test('o mes vira a meia-noite de Sao Paulo, nao de UTC', () => {
    expect(waRespostas.periodoDe(new Date('2026-12-01T02:59:59Z'))).toBe('2026-11-01');
    expect(waRespostas.periodoDe(new Date('2026-12-01T03:00:00Z'))).toBe('2026-12-01');
  });
});

describe('teste com numero de hoje (coexistencia): freia no limite', () => {
  test('borda: as 3 primeiras passam, a 4a e recusada com o texto; a contagem para em 3', async () => {
    for (let i = 1; i <= 3; i++) expect(await consumir('teste')).toMatchObject({ ok: true, contou: true, qtd: i });
    const r = await consumir('teste');
    expect(r).toMatchObject({ ok: false, code: 'LIMITE_RESPOSTAS_TESTE' });
    expect(r.error).toBe('Você chegou ao limite de respostas pela Aura no teste. As próximas, responda pelo WhatsApp do celular; a conversa continua aparecendo aqui.');
    expect(await qtd('teste')).toBe(3);
    expect(await waRespostas.noLimite(ID.teste, { agora: NOV, env: ENV3 })).toBe(true);
  });

  test('virada do mes em Sao Paulo: no mes seguinte a contagem recomeca', async () => {
    const ultimo = new Date('2026-12-01T02:59:00Z'); // 30/11 23:59 SP: ainda novembro
    const primeiro = new Date('2026-12-01T03:00:00Z'); // 01/12 00:00 SP
    expect(await consumir('teste', { agora: ultimo })).toMatchObject({ ok: false });
    expect(await consumir('teste', { agora: primeiro })).toMatchObject({ ok: true, qtd: 1 });
    expect(await qtd('teste', primeiro)).toBe(1);
    expect(await qtd('teste', ultimo)).toBe(3);
  });

  test('concorrencia: 12 respostas ao mesmo tempo com 2 vagas sobrando passam so 2', async () => {
    await q('DELETE FROM wa_respostas_mes WHERE phone_number_id = $1', [PHONE('teste')]);
    await q(`INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, '2026-11-01', $2, 1)`, [PHONE('teste'), ID.teste]);
    const r = await Promise.all(Array.from({ length: 12 }, () => consumir('teste')));
    expect(r.filter((x) => x.ok)).toHaveLength(2);
    expect(r.filter((x) => !x.ok).every((x) => x.code === 'LIMITE_RESPOSTAS_TESTE')).toBe(true);
    expect(await qtd('teste')).toBe(3);
  });

  test('devolver (o envio falhou depois de contar) libera a vaga', async () => {
    const c = await waRespostas.consumir(ID.teste, { agora: NOV, env: { WA_LIMITE_RESPOSTAS_TESTE: '10' } });
    expect(c.contou).toBe(true);
    const antes = await qtd('teste');
    await waRespostas.devolver(c);
    expect(await qtd('teste')).toBe(antes - 1);
  });

  test('sem numero conectado: nao conta nem bloqueia', async () => {
    expect(await consumir('semNumero')).toEqual({ ok: true, contou: false });
  });
});

describe('numero novo (so API) no teste e fora do teste: nao bloqueia, so mede e alerta uma vez', () => {
  let warn;
  beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });
  const alertas = () => warn.mock.calls.map((c) => String(c[0])).filter((t) => t.includes('wa_respostas_acima_do_limite'));

  test('numero novo no teste passa do limite sem bloquear e alerta uma vez no mes', async () => {
    for (let i = 0; i < 6; i++) expect(await consumir('novo')).toMatchObject({ ok: true, contou: true });
    expect(await qtd('novo')).toBe(6);
    expect(alertas()).toHaveLength(1);
    const j = JSON.parse(alertas()[0]);
    expect(j).toMatchObject({ evt: 'wa_respostas_acima_do_limite', company_id: ID.novo, phone_number_id: PHONE('novo'), limite: 3, em_teste: true, coexistencia: false });
    expect(await waRespostas.noLimite(ID.novo, { agora: NOV, env: ENV3 })).toBe(false);
  });

  test('fora do teste (Negocio): nunca bloqueia, conta, e alerta uma vez', async () => {
    for (let i = 0; i < 7; i++) expect(await consumir('negocio')).toMatchObject({ ok: true, contou: true });
    expect(await qtd('negocio')).toBe(7);
    expect(alertas()).toHaveLength(1);
    expect(JSON.parse(alertas()[0])).toMatchObject({ em_teste: false });
    const { alertado_em: a } = await waRespostas.doMes(PHONE('negocio'), { agora: NOV });
    expect(a).not.toBeNull();
  });

  test('o alerta de novo no mes seguinte (uma vez por numero e mes)', async () => {
    const dez = new Date('2026-12-10T15:00:00Z');
    for (let i = 0; i < 5; i++) await consumir('negocio', { agora: dez });
    expect(alertas()).toHaveLength(1);
  });
});

describe('erro de leitura nunca derruba o envio', () => {
  test('banco fora: deixa passar e loga (no teste e fora dele)', async () => {
    const orig = db.query.getMockImplementation();
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    db.query.mockImplementation(async () => { throw new Error('banco fora'); });
    try {
      expect(await waRespostas.consumir(ID.teste, { agora: NOV, env: ENV3 })).toMatchObject({ ok: true, contou: false });
      expect(await waRespostas.consumir(ID.negocio, { agora: NOV, env: ENV3 })).toMatchObject({ ok: true, contou: false });
      expect(await waRespostas.noLimite(ID.teste, { agora: NOV, env: ENV3 })).toBe(false);
    } finally { db.query.mockImplementation(orig); err.mockRestore(); }
  });

  test('com WA_SALDO_ATIVO desligado, o teste nao e freado (so mede)', async () => {
    process.env.WA_SALDO_ATIVO = '0';
    try {
      expect(await waSaldo.estaEmTeste(ID.teste)).toBe(false);
      await q('DELETE FROM wa_respostas_mes WHERE phone_number_id = $1', [PHONE('teste')]);
      for (let i = 0; i < 5; i++) expect(await consumir('teste')).toMatchObject({ ok: true, contou: true });
    } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });
});
