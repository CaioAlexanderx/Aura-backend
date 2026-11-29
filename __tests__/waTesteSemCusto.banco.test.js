// ============================================================
// AURA. — Teste sem custo (29/11/2026) — Postgres real.
//   A1  gerar Pix / usar cupom de dias gratis NAO tira a loja do teste; so pagar tira
//   M3  pacote comprado nao gasta em fase nao liberada; compra de pacote e conexao recusadas
//   M4  despacho com reserva ja feita confere o teste fechado e devolve a reserva
//   B2  erro de leitura bloqueia (envio) ou volta para a fila (despacho)
//   dojo em teste continua saindo; Negocio, add-on, dojo, equipe e sandbox conectam como hoje
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: 'u' }; next(); },
  requireCompanyAccess: () => (req, _res, next) => next(),
  requirePlan: () => (req, _res, next) => next(),
  requireRole: () => (req, _res, next) => next(),
}));

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(60000);

const ID = { dono: uuid() };
const NOMES = ['cupom', 'pix', 'pago', 'atrasoPago', 'atrasoNunca', 'liberada', 'negocio', 'dojo', 'addon', 'sandbox', 'staff', 'essencial', 'pack'];
for (const n of NOMES) ID[n] = uuid();
ID.donoStaff = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);

let pool; let waSaldo; let waOutbox; let db; let wa;
const q = (sql, params) => pool.query(sql, params);

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM wa_templates WHERE company_id = ANY($1)',
    'DELETE FROM wa_marketing_packs WHERE company_id = ANY($1)',
    'DELETE FROM company_addons WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [[ID.dono, ID.donoStaff]]); } catch (_) { /* idem */ }
}

const MSG = 'O WhatsApp da loja não está disponível no seu plano agora. Se quiser testar, fale com a gente pelo Suporte.';

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  waOutbox = require('../src/services/waOutbox');
  wa = require('../src/services/whatsapp');
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Teste'), ($3, $4, 'x', 'Staff')`,
    [ID.dono, `fixture-${ID.dono}@example.test`, ID.donoStaff, `fixture-${ID.donoStaff}@example.test`]);
  await q('UPDATE users SET is_staff = true WHERE id = $1', [ID.donoStaff]);
  const loja = (id, nome, plan, billing, extra = '') => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id ${extra ? ', ' + extra.cols : ''})
     VALUES ($1, $2, $3, $3, $4, $5, '2100-01-01', $6 ${extra ? ', ' + extra.vals : ''})`,
    [id, ID.dono, nome, plan, billing, 'sub_x']);
  await loja(ID.cupom, 'Cupom', 'negocio', 'trial');        // cupom de dias gratis: assinatura e trial
  await loja(ID.pix, 'Pix', 'negocio', 'pending');          // Pix gerado e nunca pago
  await loja(ID.pago, 'Pago', 'negocio', 'active');         // pagou
  await loja(ID.atrasoPago, 'Atraso Pago', 'negocio', 'overdue');
  await q(`UPDATE companies SET last_payment_date = '2026-10-01' WHERE id = $1`, [ID.atrasoPago]);
  await loja(ID.atrasoNunca, 'Atraso Nunca', 'negocio', 'overdue');
  await loja(ID.liberada, 'Liberada', 'negocio', 'trial');
  await q(`UPDATE companies SET module_overrides = '{"whatsapp": true}' WHERE id = $1`, [ID.liberada]);
  await loja(ID.negocio, 'Negocio', 'negocio', 'active');
  await loja(ID.dojo, 'Dojo Teste', 'essencial', 'trial');
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo', asaas_subscription_id = NULL WHERE id = $1`, [ID.dojo]);
  await loja(ID.addon, 'Addon', 'essencial', 'active');
  await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.addon]);
  await loja(ID.sandbox, 'Sandbox', 'negocio', 'trial');
  await q('UPDATE companies SET is_sandbox = true, asaas_subscription_id = NULL WHERE id = $1', [ID.sandbox]);
  await loja(ID.staff, 'Dono Staff', 'negocio', 'trial');
  await q('UPDATE companies SET owner_id = $2, asaas_subscription_id = NULL WHERE id = $1', [ID.staff, ID.donoStaff]);
  await loja(ID.essencial, 'Essencial Fechado', 'essencial', 'active');
  await loja(ID.pack, 'Pack', 'negocio', 'trial');
  await q('UPDATE companies SET asaas_subscription_id = NULL WHERE id = $1', [ID.pack]);
  for (const id of [ID.cupom, ID.liberada, ID.dojo, ID.pix, ID.atrasoNunca, ID.pack]) {
    await q(`INSERT INTO wa_templates (company_id, name, language, status) VALUES ($1, 'tpl_x', 'pt_BR', 'APPROVED')`, [id]);
  }
});

afterAll(async () => { await limpar(); await pool.end(); });

const fase = async (id) => (await waSaldo.getSaldos(id)).liberacao.fase;
const reservar = (companyId, bucket = 'avisos') =>
  waSaldo.reservarAvulso({ companyId, bucket, refKey: `t:${uuid()}` });

describe('A1: so pagar tira a loja do teste', () => {
  test('cupom (trial com assinatura), Pix gerado (pending) e atraso de quem nunca pagou continuam em teste fechado', async () => {
    for (const id of [ID.cupom, ID.pix, ID.atrasoNunca]) {
      expect(await fase(id)).toBe('teste_fechado');
      expect(await reservar(id)).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
    }
  });
  test('pagou (active) ou atraso de quem ja pagou: sai do teste e segue o plano', async () => {
    expect(await fase(ID.pago)).toBe('plano');
    expect(await fase(ID.atrasoPago)).toBe('plano');
    expect(await reservar(ID.pago)).toMatchObject({ ok: true, fonte: 'franquia' });
  });
  test('teste liberado pela equipe continua com o saldo do teste, mesmo com cupom', async () => {
    expect(await fase(ID.liberada)).toBe('teste');
    expect(await reservar(ID.liberada)).toMatchObject({ ok: true, fonte: 'boas_vindas' });
  });
});

describe('M3: pacote guardado, nao gasto, em fase nao liberada', () => {
  test('pacote comprado nao reserva no teste fechado, e continua guardado', async () => {
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key) VALUES ($1, 'avisos', 'pacote', 'pacote', 200, $2)`, [ID.pack, `pk:${uuid()}`]);
    expect(await reservar(ID.pack)).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
    const { rows } = await q(`SELECT COALESCE(SUM(qty), 0)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND bucket = 'avisos'`, [ID.pack]);
    expect(rows[0].n).toBe(200); // nenhum consumo, nada perdido
    // a equipe libera: o pacote volta a valer
    await q(`UPDATE companies SET module_overrides = '{"whatsapp": true}' WHERE id = $1`, [ID.pack]);
    expect(await reservar(ID.pack)).toMatchObject({ ok: true });
    await q(`UPDATE companies SET module_overrides = '{}' WHERE id = $1`, [ID.pack]);
  });

  test('Essencial fechado com pacote tambem nao gasta', async () => {
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key) VALUES ($1, 'avisos', 'pacote', 'pacote', 200, $2)`, [ID.essencial, `pk:${uuid()}`]);
    expect(await reservar(ID.essencial)).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
  });

  test('POST /whatsapp/saldo/pacotes recusa com a mensagem sem bastidor quando a loja nao tem o WhatsApp', async () => {
    const app = express(); app.use(express.json());
    app.use('/companies/:id', require('../src/routes/whatsappSaldo'));
    const r = await request(app).post(`/companies/${ID.cupom}/whatsapp/saldo/pacotes`).send({ bucket: 'avisos' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL', error: MSG });
    const { rows } = await q('SELECT COUNT(*)::int AS n FROM wa_marketing_packs WHERE company_id = $1', [ID.cupom]);
    expect(rows[0].n).toBe(0);
  });
});

describe('conexao: so quem tem o WhatsApp conecta; desconectar sempre pode', () => {
  let app;
  beforeAll(() => {
    app = express(); app.use(express.json());
    app.use('/companies/:id', require('../src/routes/whatsappCloud'));
    jest.spyOn(wa, 'exchangeCodeForToken').mockRejectedValue(new Error('sem Meta no teste'));
  });
  const conectar = (id) => request(app).post(`/companies/${id}/whatsapp/connect`).send({ code: 'abc' });

  test('teste fechado, cupom, Pix e Essencial fechado: 403 com a mensagem', async () => {
    for (const id of [ID.cupom, ID.pix, ID.essencial]) {
      const r = await conectar(id);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL', error: MSG });
    }
    const link = await request(app).post(`/companies/${ID.cupom}/whatsapp/connect/link-por-email`).send({});
    expect(link.status).toBe(403);
  });

  test('Negocio, dojo, add-on, equipe, sandbox e teste liberado conectam como hoje (nao sao barrados)', async () => {
    for (const id of [ID.negocio, ID.dojo, ID.addon, ID.staff, ID.sandbox, ID.liberada]) {
      const r = await conectar(id);
      expect(r.body.code).not.toBe('WHATSAPP_INDISPONIVEL');
      expect(r.status).not.toBe(403);
    }
  });

  test('desconectar nunca e barrado, nem em teste fechado', async () => {
    const r = await request(app).post(`/companies/${ID.cupom}/whatsapp/disconnect`).send({});
    expect(r.body.code).not.toBe('WHATSAPP_INDISPONIVEL');
    expect(r.status).not.toBe(403);
  });

  test('erro de leitura da liberacao nao bloqueia a conexao; com a trava desligada, ninguem e barrado', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    try {
      const r = await conectar(ID.cupom);
      expect(r.body.code).not.toBe('WHATSAPP_INDISPONIVEL');
    } finally { db.query.mockImplementation(orig); }
    process.env.WA_SALDO_ATIVO = '0';
    try { expect(await waSaldo.indisponivel(ID.cupom)).toBe(false); } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });
});

describe('M4: despacho com reserva ja feita confere o teste fechado e devolve a reserva', () => {
  const linhaDoDespacho = async (companyId, sourceType = 'crediario') => {
    const id = uuid();
    await q(`INSERT INTO wa_outbox (id, company_id, to_phone, kind, template_name, template_language, status, source_type)
             VALUES ($1, $2, '5511900000000', 'template', 'tpl_x', 'pt_BR', 'pending', $3)`, [id, companyId, sourceType]);
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key, outbox_id)
             VALUES ($1, 'avisos', 'boas_vindas', 'boas_vindas', 20, $2, NULL)
             ON CONFLICT (company_id, ref_key) DO NOTHING`, [companyId, 'boas_vindas:avisos']);
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key, outbox_id)
             VALUES ($1, 'avisos', 'consumo', 'boas_vindas', -1, $2, $3)`, [companyId, `outbox:${id}`, id]);
    return { id, company_id: companyId, source_type: sourceType, template_name: 'tpl_x', template_language: 'pt_BR', hub_conversation_id: null };
  };

  test('teste fechado: nao envia e a reserva volta (estorno); liberada: segue como reservada', async () => {
    const fechada = await linhaDoDespacho(ID.cupom);
    const g = await waOutbox.garantirReservaNoDespacho(fechada);
    expect(g).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
    const est = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'estorno'`, [ID.cupom]);
    expect(est.rows[0].n).toBe(1);
    const aberta = await linhaDoDespacho(ID.liberada);
    expect(await waOutbox.garantirReservaNoDespacho(aberta)).toMatchObject({ ok: true, jaReservado: true });
    const est2 = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'estorno'`, [ID.liberada]);
    expect(est2.rows[0].n).toBe(0);
  });

  test('B2: erro ao ler o estado do teste: o despacho volta para a fila (transitorio) e o envio de origem fora do saldo bloqueia', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    try {
      const g = await waOutbox.garantirReservaNoDespacho({ id: uuid(), company_id: ID.cupom, source_type: 'placar_dia', template_name: 'tpl_x', template_language: 'pt_BR' });
      expect(g).toMatchObject({ ok: false, transitorio: true, code: 'SALDO_INDISPONIVEL' });
      expect(await waSaldo.testeFechado(ID.liberada)).toBe(true); // erro = bloqueia
      const r = await waOutbox.enqueue({ companyId: ID.liberada, toPhone: '5511988800001', kind: 'template', templateName: 'tpl_x', sourceType: 'placar_dia', sourceId: 'b2' });
      expect(r).toMatchObject({ queued: false, reason: 'SALDO_INDISPONIVEL' });
    } finally { db.query.mockImplementation(orig); }
  });
});

describe('origem FORA_DO_SALDO', () => {
  const enviar = (companyId, n, sourceType) => waOutbox.enqueue({
    companyId, toPhone: `55119777${String(n).padStart(5, '0')}`, kind: 'template', templateName: 'tpl_x', sourceType, sourceId: `fs-${n}`,
  });
  test('teste fechado barra placar_dia; dojo_mensalidade em dojo no teste continua saindo', async () => {
    expect((await enviar(ID.cupom, 1, 'placar_dia')).reason).toBe('SALDO_ESGOTADO');
    expect((await enviar(ID.dojo, 2, 'dojo_mensalidade')).reason).not.toBe('SALDO_ESGOTADO');
    expect((await enviar(ID.dojo, 3, 'dojo_mensalidade')).queued).toBe(true);
    expect(await waSaldo.testeFechado(ID.dojo)).toBe(false);
  });
});
