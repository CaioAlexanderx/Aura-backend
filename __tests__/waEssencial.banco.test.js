// ============================================================
// AURA. — WhatsApp no Essencial: 14 dias, fim adormecido, e-mail e eventos
// (migration 477) — Postgres real. services/waEssencial.js + waSaldo.js.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(60000);

const ID = { dono: uuid(), usou: uuid(), naoUsou: uuid(), zero: uuid(), sobe: uuid() };
const EMPRESAS = [ID.usou, ID.naoUsou, ID.zero, ID.sobe];

let pool; let waSaldo; let waEssencial;
const q = (sql, params) => pool.query(sql, params);

async function limpar() {
  for (const sql of [
    'DELETE FROM audit_log WHERE company_id = ANY($1)',
    'DELETE FROM email_log WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)',
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = $1', [ID.dono]); } catch (_) { /* idem */ }
}

async function conversa(companyId, telefone, mensagens = 1) {
  const c = await q(
    `INSERT INTO hub_conversations (company_id, channel, external_id) VALUES ($1, 'whatsapp', $2) RETURNING id`,
    [companyId, telefone]);
  for (let i = 0; i < mensagens; i++) {
    await q(`INSERT INTO hub_messages (company_id, conversation_id, channel, direction, author, content)
             VALUES ($1, $2, 'whatsapp', 'inbound', 'cliente', 'oi')`, [companyId, c.rows[0].id]);
  }
}

const reservar = (companyId, bucket) =>
  waSaldo.reservarAvulso({ companyId, bucket, refKey: `t:${uuid()}` });

const assuntoDoFim = (c) => /Seus 14 dias/.test(c[0].subject);

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  waEssencial = require('../src/services/waEssencial');
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, email_verified) VALUES ($1, $2, 'x', 'Lorena Teste', true)`,
    [ID.dono, `fixture-${ID.dono}@example.test`]);
  // Essencial pago, com numero ligado.
  const loja = (id, nome) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, wa_phone_number_id)
     VALUES ($1, $2, $3, $3, 'essencial', 'active', $4, $5)`, [id, ID.dono, nome, `sub_${id}`, `pn_${id}`]);
  await loja(ID.usou, 'Essencial Usou');
  await loja(ID.naoUsou, 'Essencial Nao Usou');
  await loja(ID.zero, 'Essencial Zero');
  await loja(ID.sobe, 'Essencial Sobe');
  // "usou" foi marcado ainda no teste.
  for (const id of [ID.usou, ID.zero, ID.sobe]) {
    await q('INSERT INTO wa_essencial (company_id, usou_em) VALUES ($1, NOW())', [id]);
  }
});

afterAll(async () => { await limpar(); await pool.end(); });

describe('14 dias', () => {
  test('quem usou ganha 50 avisos e 5 novidades; quem nao usou continua fechado', async () => {
    const n = await waEssencial.conceder(pool);
    expect(n).toBeGreaterThanOrEqual(3);
    const s = await waSaldo.getSaldos(ID.usou);
    expect(s.liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
    expect([s.saldos.avisos.total, s.saldos.novidades.total, s.saldos.aurinha.total]).toEqual([50, 5, 0]);
    const nao = await waSaldo.getSaldos(ID.naoUsou);
    expect(nao.liberacao).toMatchObject({ liberado: false, fase: 'fechado' });
    expect(nao.saldos.avisos.total).toBe(0);
  });

  test('conceder duas vezes nao credita duas vezes', async () => {
    await waEssencial.conceder(pool);
    expect((await waSaldo.getSaldos(ID.usou)).saldos.avisos.total).toBe(50);
  });

  test('gasta no grupo bonus14', async () => {
    const r = await reservar(ID.usou, 'avisos');
    expect(r).toMatchObject({ ok: true, fonte: 'boas_vindas' });
    const { rows } = await q(`SELECT grupo FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'consumo'`, [ID.usou]);
    expect(rows[0].grupo).toBe('bonus14');
    expect((await waSaldo.getSaldos(ID.usou)).saldos.avisos.restante).toBe(49);
  });

  test('o evento ganhou14dias e gravado uma vez', async () => {
    const { rows } = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.ganhou14dias'`, [ID.usou]);
    expect(rows[0].n).toBe(1);
  });
});

describe('fim dos 14 dias', () => {
  const depois = new Date(Date.now() + 15 * 86400000);

  test('adormece, conta clientes e avisos e manda o e-mail assinado Caio, da Aura', async () => {
    await conversa(ID.usou, '5511999990001', 2);
    await conversa(ID.usou, '5511999990002', 1);
    await reservar(ID.usou, 'avisos'); // 2 avisos no total
    const enviar = jest.fn().mockResolvedValue({ id: 'resend-1' });
    const r = await waEssencial.encerrar(pool, { agora: depois, enviar });
    expect(r.encerradas).toBeGreaterThanOrEqual(1);
    const { rows } = await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [ID.usou]);
    expect(rows[0].adormecida_em).not.toBeNull();
    const chamada = enviar.mock.calls.find(assuntoDoFim);
    expect(chamada).toBeDefined();
    const msg = chamada[0];
    expect(msg.text).toContain('2 clientes');
    expect(msg.text).toContain('2 avisos');
    expect(msg.text).toContain('Caio, da Aura');
    expect(msg.text).not.toMatch(/sem conectar de novo|volta na hora/i);
    expect(await waEssencial.estaAdormecida(ID.usou, { db: pool, agora: Date.now() + 120000 })).toBe(true);
  });

  test('0 clientes: adormece e NAO manda e-mail', async () => {
    const { rows } = await q('SELECT adormecida_em, email_fim_status FROM wa_essencial WHERE company_id = $1', [ID.zero]);
    expect(rows[0].adormecida_em).not.toBeNull();
    expect(rows[0].email_fim_status).toBe('sem_clientes');
  });

  test('depois do fim nao ha saldo (a fila nao envia) e a fase e encerrada', async () => {
    const s = await waSaldo.getSaldos(ID.usou, { agora: depois });
    expect(s.liberacao).toMatchObject({ liberado: false, fase: 'encerrado' });
    expect(s.saldos.avisos.total).toBe(0);
    const r = await waSaldo.reservarAvulso({ companyId: ID.usou, bucket: 'avisos', refKey: `fim:${uuid()}`, agora: depois });
    expect(r).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
  });

  test('rodar o fim de novo nao manda outro e-mail', async () => {
    const enviar = jest.fn().mockResolvedValue({ id: 'x' });
    await waEssencial.encerrar(pool, { agora: depois, enviar });
    expect(enviar.mock.calls.filter(assuntoDoFim)).toHaveLength(0);
  });
});

describe('subiu para o Negocio', () => {
  test('a loja adormecida que assina o Negocio acorda e o evento conta', async () => {
    const depois = new Date(Date.now() + 15 * 86400000);
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.sobe]);
    const n = await waEssencial.acordar(pool, { agora: depois });
    expect(n).toBeGreaterThanOrEqual(1);
    const { rows } = await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [ID.sobe]);
    expect(rows[0].adormecida_em).toBeNull();
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.subiu_negocio'`, [ID.sobe]);
    expect(ev.rows[0].n).toBe(1);
    const s = await waSaldo.getSaldos(ID.sobe, { agora: depois });
    expect(s.saldos.avisos.total).toBe(100);
  });
});
