// ============================================================
// AURA. — Teste sem custo (29-30/11/2026) — Postgres real.
//   Teste sem a liberacao da equipe = 'teste_conexao': conecta e conversa, mas nada que gasta saldo
//   ou sai pago sai (PLANO_NEGOCIO). Override true = 'teste' (20/5). Override false = 'teste_fechado'.
//   A1  Pix / cupom de dias gratis NAO tira a loja do teste; so pagar tira
//   M3  pacote guardado; compra de pacote recusada
//   M4  despacho com reserva ja feita confere o teste e devolve a reserva; B2 erro de leitura
//   fim do teste sem assinatura: a conexao adormece (sem disconnect), acorda ao assinar/prorrogar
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

const ID = { dono: uuid(), donoStaff: uuid(), donoGetaura: uuid() };
const NOMES = ['cupom', 'pix', 'pago', 'atrasoPago', 'atrasoNunca', 'liberada', 'fechada', 'negocio', 'dojo', 'addon', 'sandbox',
  'staff', 'getaura', 'essencial', 'pack', 'venc', 'vencDojo', 'vencStaff', 'vencGetaura', 'vencSandbox', 'vencAddon', 'vencNeg', 'vencEss', 'sandEss', 'staffEss', 'atrasoVenc', 'pendPago'];
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);

let pool; let waSaldo; let waOutbox; let waEssencial; let db; let wa;
const q = (sql, params) => pool.query(sql, params);

async function limpar() {
  for (const sql of [
    'DELETE FROM audit_log WHERE company_id = ANY($1)',
    'DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM wa_templates WHERE company_id = ANY($1)',
    'DELETE FROM wa_marketing_packs WHERE company_id = ANY($1)',
    'DELETE FROM wa_automaticas WHERE company_id = ANY($1)',
    'DELETE FROM company_addons WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [[ID.dono, ID.donoStaff, ID.donoGetaura]]); } catch (_) { /* idem */ }
}

const MSG = 'O WhatsApp da loja não está disponível no seu plano agora. Se quiser testar, fale com a gente pelo Suporte.';
const MSG_PLANO = 'As mensagens automáticas estão disponíveis no plano Negócio, depois da assinatura.';

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  delete process.env.WA_ESSENCIAL_14D_LIGADO; // o adormecer/acordar do teste nao depende da trava dos 15 dias
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  waOutbox = require('../src/services/waOutbox');
  waEssencial = require('../src/services/waEssencial');
  wa = require('../src/services/whatsapp');
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_waba_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_number_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_display VARCHAR(20)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_access_token TEXT');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_connected_at TIMESTAMPTZ');
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES
           ($1, $2, 'x', 'Fixture Teste', false), ($3, $4, 'x', 'Staff', true), ($5, $6, 'x', 'Getaura', false)`,
  [ID.dono, `fixture-${ID.dono}@example.test`, ID.donoStaff, `fixture-${ID.donoStaff}@example.test`, ID.donoGetaura, `fixture-${ID.donoGetaura}@getaura.com.br`]);
  const loja = (id, nome, plan, billing, { sub = 'sub_x', trialFim = '2100-01-01', owner = ID.dono } = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8, 'tok')`, [id, owner, nome, plan, billing, trialFim, sub, `pn_${id}`]);
  await loja(ID.cupom, 'Cupom', 'negocio', 'trial');
  await loja(ID.pix, 'Pix', 'negocio', 'pending');
  await loja(ID.pago, 'Pago', 'negocio', 'active');
  await loja(ID.atrasoPago, 'Atraso Pago', 'negocio', 'overdue');
  await q(`UPDATE companies SET last_payment_date = '2026-10-01' WHERE id = $1`, [ID.atrasoPago]);
  await loja(ID.atrasoNunca, 'Atraso Nunca', 'negocio', 'overdue');
  await loja(ID.liberada, 'Liberada', 'negocio', 'trial', { sub: null });
  await q(`UPDATE companies SET module_overrides = '{"whatsapp": true}' WHERE id = $1`, [ID.liberada]);
  await loja(ID.fechada, 'Fechada', 'negocio', 'trial', { sub: null });
  await q(`UPDATE companies SET module_overrides = '{"whatsapp": false}' WHERE id = $1`, [ID.fechada]);
  await loja(ID.negocio, 'Negocio', 'negocio', 'active');
  await loja(ID.dojo, 'Dojo Teste', 'essencial', 'trial', { sub: null });
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1`, [ID.dojo]);
  await loja(ID.addon, 'Addon', 'essencial', 'active');
  await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.addon]);
  await loja(ID.sandbox, 'Sandbox', 'negocio', 'trial', { sub: null });
  await q('UPDATE companies SET is_sandbox = true WHERE id = $1', [ID.sandbox]);
  await loja(ID.staff, 'Dono Staff', 'negocio', 'trial', { sub: null, owner: ID.donoStaff });
  await loja(ID.getaura, 'Dono Getaura', 'negocio', 'trial', { sub: null, owner: ID.donoGetaura });
  await loja(ID.essencial, 'Essencial Fechado', 'essencial', 'active');
  await loja(ID.pack, 'Pack', 'negocio', 'trial', { sub: null });
  const venc = { sub: null, trialFim: '2026-11-01' };
  await loja(ID.venc, 'Vencido', 'negocio', 'trial', venc);
  await loja(ID.vencDojo, 'Vencido Dojo', 'essencial', 'trial', venc);
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1`, [ID.vencDojo]);
  await loja(ID.vencStaff, 'Vencido Staff', 'negocio', 'trial', { ...venc, owner: ID.donoStaff });
  await loja(ID.vencGetaura, 'Vencido Getaura', 'negocio', 'trial', { ...venc, owner: ID.donoGetaura });
  await loja(ID.vencSandbox, 'Vencido Sandbox', 'negocio', 'trial', venc);
  await q('UPDATE companies SET is_sandbox = true WHERE id = $1', [ID.vencSandbox]);
  await loja(ID.vencAddon, 'Vencido Addon', 'essencial', 'trial', venc);
  await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.vencAddon]);
  await loja(ID.vencNeg, 'Vencido Assina Negocio', 'negocio', 'trial', venc);
  await loja(ID.vencEss, 'Vencido Assina Essencial', 'essencial', 'trial', venc);
  await loja(ID.sandEss, 'Sandbox Essencial', 'essencial', 'active');
  await q('UPDATE companies SET is_sandbox = true WHERE id = $1', [ID.sandEss]);
  await loja(ID.staffEss, 'Equipe Essencial', 'essencial', 'active', { owner: ID.donoStaff });
  await loja(ID.atrasoVenc, 'Pix venceu sem pagar', 'negocio', 'overdue', { trialFim: '2026-11-01' });
  await loja(ID.pendPago, 'Pending de quem ja pagou', 'negocio', 'pending', { trialFim: '2026-11-01' });
  await q(`UPDATE companies SET last_payment_date = '2026-10-15' WHERE id = $1`, [ID.pendPago]);
  for (const id of [ID.cupom, ID.liberada, ID.dojo, ID.pix, ID.atrasoNunca, ID.pack, ID.fechada, ID.essencial, ID.venc, ID.negocio, ID.addon, ID.sandEss, ID.staffEss, ID.sandbox, ID.atrasoVenc, ID.pendPago]) {
    await q(`INSERT INTO wa_templates (company_id, name, language, status) VALUES ($1, 'tpl_x', 'pt_BR', 'APPROVED')`, [id]);
  }
});

afterAll(async () => { await limpar(); await pool.end(); });

const liberacao = async (id) => (await waSaldo.getSaldos(id)).liberacao;
const fase = async (id) => (await liberacao(id)).fase;
const reservar = (companyId, bucket = 'avisos') =>
  waSaldo.reservarAvulso({ companyId, bucket, refKey: `t:${uuid()}` });

describe('contrato whatsapp_loja: teste_conexao, teste, teste_fechado', () => {
  test('teste sem liberacao: teste_conexao (liberado, sem envio pago); getSaldos com totais 0 e envio_pago false', async () => {
    const s = await waSaldo.getSaldos(ID.cupom);
    expect(s.liberacao).toMatchObject({ liberado: true, fase: 'teste_conexao', envio_pago: false });
    expect(s.envio_pago).toBe(false);
    for (const b of ['novidades', 'avisos', 'aurinha']) expect(s.saldos[b]).toMatchObject({ total: 0, restante: 0 });
    expect(await waSaldo.lerLiberacao(ID.cupom)).toMatchObject({ liberado: true, fase: 'teste_conexao', envio_pago: false });
  });
  test('liberada pela equipe: teste com 20/5; override false: teste_fechado; plano/addon: envio pago', async () => {
    expect(await liberacao(ID.liberada)).toMatchObject({ liberado: true, fase: 'teste', envio_pago: true });
    expect(await liberacao(ID.fechada)).toMatchObject({ liberado: false, fase: 'teste_fechado', envio_pago: false });
    for (const id of [ID.negocio, ID.addon, ID.dojo, ID.pago]) {
      expect(await liberacao(id)).toMatchObject({ liberado: true, envio_pago: true });
    }
    expect(await liberacao(ID.essencial)).toMatchObject({ liberado: false, fase: 'fechado', envio_pago: false });
  });
});

describe('A1: so pagar tira a loja do teste', () => {
  test('cupom, Pix gerado e atraso de quem nunca pagou continuam em teste_conexao, sem saldo (PLANO_NEGOCIO)', async () => {
    for (const id of [ID.cupom, ID.pix, ID.atrasoNunca]) {
      expect(await fase(id)).toBe('teste_conexao');
      expect(await reservar(id)).toMatchObject({ ok: false, code: 'PLANO_NEGOCIO' });
    }
  });
  test('pagou (active) ou atraso de quem ja pagou: sai do teste e segue o plano', async () => {
    expect(await fase(ID.pago)).toBe('plano');
    expect(await fase(ID.atrasoPago)).toBe('plano');
    expect(await reservar(ID.pago)).toMatchObject({ ok: true, fonte: 'franquia' });
  });
  test('A1-b: Pix que venceu sem nenhum pagamento (overdue sem last_payment_date) fecha como teste vencido, nao vira plano 100/10', async () => {
    expect(await fase(ID.atrasoVenc)).toBe('encerrado');
    expect(await reservar(ID.atrasoVenc)).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
  });
  test('A1-c: pending de quem ja pagou (trocando forma/plano) nao cai no teste: segue o plano', async () => {
    expect(await fase(ID.pendPago)).toBe('plano');
  });
  test('teste liberado pela equipe continua com o saldo do teste, mesmo com cupom', async () => {
    expect(await reservar(ID.liberada)).toMatchObject({ ok: true, fonte: 'boas_vindas' });
  });
});

describe('o que sai pago e automatico fica recusado no teste_conexao; resposta gratis segue', () => {
  const app = express(); app.use(express.json());
  beforeAll(() => {
    app.use('/companies/:id', require('../src/routes/waAutomaticas'));
    app.use('/companies/:id', require('../src/routes/whatsappSaldo'));
    app.use('/companies/:id', require('../src/routes/whatsappCloud'));
    jest.spyOn(wa, 'exchangeCodeForToken').mockRejectedValue(new Error('sem Meta no teste'));
  });
  const enviar = (companyId, n, sourceType, kind = 'template') => waOutbox.enqueue({
    companyId, toPhone: `55119666${String(n).padStart(5, '0')}`, kind, templateName: kind === 'template' ? 'tpl_x' : null,
    textBody: kind === 'text' ? 'oi' : null, sourceType, sourceId: `pn-${n}`,
  });

  test('automaticas, lembretes, novidades, campanhas, envio de teste e as origens FORA_DO_SALDO: nada enfileira (PLANO_NEGOCIO)', async () => {
    let n = 0;
    for (const src of ['aniversario', 'venda_mais', 'crediario_oferta', 'campanha', 'reativacao', 'crediario', 'convite_conversa',
      'teste', 'placar_dia', 'otica_pronta', 'otica_adaptacao']) {
      const r = await enviar(ID.cupom, ++n, src);
      // as de marketing podem parar antes, no consentimento do cliente; de qualquer jeito nada entra na fila
      const mkt = ['aniversario', 'venda_mais', 'crediario_oferta', 'campanha', 'reativacao'].includes(src);
      expect(r.queued).toBe(false);
      if (mkt) expect(['PLANO_NEGOCIO', 'SEM_CONSENTIMENTO']).toContain(r.reason); else expect(r.reason).toBe('PLANO_NEGOCIO');
    }
    const { rows } = await q(`SELECT COUNT(*)::int AS n FROM wa_outbox WHERE company_id = $1 AND status = 'pending'`, [ID.cupom]);
    expect(rows[0].n).toBe(0);
    const l = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'consumo'`, [ID.cupom]);
    expect(l.rows[0].n).toBe(0);
  });

  test('resposta de graca na janela (texto) nao e barrada pelo plano; dojo em teste continua saindo', async () => {
    const t = await enviar(ID.cupom, 50, 'humano', 'text');
    expect(t.reason).not.toBe('PLANO_NEGOCIO');
    expect((await enviar(ID.dojo, 51, 'dojo_mensalidade')).queued).toBe(true);
  });

  test('ligar automatica: 403 PLANO_NEGOCIO e nada e gravado; ja ligada nao dispara e a configuracao fica', async () => {
    const r = await request(app).put(`/companies/${ID.cupom}/whatsapp/automaticas/crediario_cobrar`).send({ ligada: true });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'PLANO_NEGOCIO', error: MSG_PLANO });
    const g = await q('SELECT COUNT(*)::int AS n FROM wa_automaticas WHERE company_id = $1', [ID.cupom]);
    expect(g.rows[0].n).toBe(0);
    await q(`INSERT INTO wa_automaticas (company_id, automatica, ligada, config) VALUES ($1, 'crediario_cobrar', true, '{}'::jsonb)`, [ID.cupom]);
    const executor = require('../src/services/waAutomaticas/executor');
    const run = await executor.rodar(ID.cupom, 'crediario_cobrar');
    expect(run).toMatchObject({ enfileiradas: 0, parou_por: 'PLANO_NEGOCIO' });
    const cfg = await q('SELECT ligada FROM wa_automaticas WHERE company_id = $1', [ID.cupom]);
    expect(cfg.rows[0].ligada).toBe(true);
  });

  test('envio de teste de modelo e compra de pacote: 403 PLANO_NEGOCIO (teste_conexao); 403 WHATSAPP_INDISPONIVEL (fechado)', async () => {
    const ts = await request(app).post(`/companies/${ID.cupom}/whatsapp/test-send`).send({ to: '5511999990000', template_name: 'tpl_x' });
    expect(ts.status).toBe(403);
    expect(ts.body).toMatchObject({ code: 'PLANO_NEGOCIO' });
    const pk = await request(app).post(`/companies/${ID.cupom}/whatsapp/saldo/pacotes`).send({ bucket: 'avisos' });
    expect(pk.status).toBe(403);
    expect(pk.body).toMatchObject({ code: 'PLANO_NEGOCIO', error: MSG_PLANO });
    const pf = await request(app).post(`/companies/${ID.fechada}/whatsapp/saldo/pacotes`).send({ bucket: 'avisos' });
    expect(pf.status).toBe(403);
    expect(pf.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL', error: MSG });
    const { rows } = await q('SELECT COUNT(*)::int AS n FROM wa_marketing_packs WHERE company_id = ANY($1)', [[ID.cupom, ID.fechada]]);
    expect(rows[0].n).toBe(0);
  });

  test('pacote comprado antes fica guardado: nao gasta no teste_conexao e volta quando a equipe libera', async () => {
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key) VALUES ($1, 'avisos', 'pacote', 'pacote', 200, $2)`, [ID.pack, `pk:${uuid()}`]);
    expect(await reservar(ID.pack)).toMatchObject({ ok: false, code: 'PLANO_NEGOCIO' });
    expect((await waSaldo.getSaldos(ID.pack)).saldos.avisos.total).toBe(0);
    await q(`UPDATE companies SET module_overrides = '{"whatsapp": true}' WHERE id = $1`, [ID.pack]);
    expect(await reservar(ID.pack)).toMatchObject({ ok: true });
    await q(`UPDATE companies SET module_overrides = '{}' WHERE id = $1`, [ID.pack]);
  });

  test('Essencial fechado e teste_fechado tambem nao gastam pacote (SALDO_ESGOTADO)', async () => {
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key) VALUES ($1, 'avisos', 'pacote', 'pacote', 200, $2)`, [ID.essencial, `pk:${uuid()}`]);
    expect(await reservar(ID.essencial)).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
    expect(await reservar(ID.fechada)).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
  });

  const conectar = (id) => request(app).post(`/companies/${id}/whatsapp/connect`).send({ code: 'abc' });

  test('conexao: teste_conexao, Negocio, dojo, add-on, equipe, sandbox e liberada conectam; fechado e Essencial fechado: 403', async () => {
    for (const id of [ID.cupom, ID.pix, ID.negocio, ID.dojo, ID.addon, ID.staff, ID.sandbox, ID.liberada]) {
      const r = await conectar(id);
      expect(r.status).not.toBe(403);
      expect(r.body.code).not.toBe('WHATSAPP_INDISPONIVEL');
    }
    for (const id of [ID.fechada, ID.essencial]) {
      const r = await conectar(id);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL', error: MSG });
    }
  });

  test('sandbox e equipe no Essencial nunca sao barradas na conexao (nem nas origens FORA_DO_SALDO)', async () => {
    for (const id of [ID.sandEss, ID.staffEss]) {
      const r = await conectar(id);
      expect(r.status).not.toBe(403);
      expect(await waSaldo.indisponivel(id)).toBe(false);
      expect(await waSaldo.testeFechado(id)).toBe(false);
    }
  });

  test('rota antiga POST /whatsapp/marketing-packs recusa igual ao pacote novo', async () => {
    const a = await request(app).post(`/companies/${ID.cupom}/whatsapp/marketing-packs`).send({});
    expect(a.status).toBe(403);
    expect(a.body).toMatchObject({ code: 'PLANO_NEGOCIO' });
    const b = await request(app).post(`/companies/${ID.fechada}/whatsapp/marketing-packs`).send({});
    expect(b.status).toBe(403);
    expect(b.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL' });
    const c = await request(app).post(`/companies/${ID.essencial}/whatsapp/marketing-packs`).send({});
    expect(c.status).toBe(403);
  });

  test('F1: FORA_DO_SALDO nao reabre em Essencial fechado nem em teste vencido; dojo, Negocio, add-on e sandbox Negocio saem como hoje', async () => {
    let n = 100;
    for (const id of [ID.essencial, ID.venc, ID.atrasoVenc]) {
      for (const src of ['placar_dia', 'otica_pronta']) {
        const r = await enviar(id, ++n, src);
        expect(r).toMatchObject({ queued: false, reason: 'SALDO_ESGOTADO' });
      }
    }
    for (const id of [ID.dojo, ID.negocio, ID.addon, ID.sandbox, ID.sandEss, ID.staffEss]) {
      const r = await enviar(id, ++n, 'placar_dia');
      expect(r.reason).not.toBe('SALDO_ESGOTADO');
      expect(r.reason).not.toBe('PLANO_NEGOCIO');
    }
  });

  test('desconectar nunca e barrado; erro de leitura nao bloqueia a conexao; trava desligada = ninguem barrado', async () => {
    const d = await request(app).post(`/companies/${ID.fechada}/whatsapp/disconnect`).send({});
    expect(d.status).not.toBe(403);
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    try {
      const r = await conectar(ID.fechada);
      expect(r.body.code).not.toBe('WHATSAPP_INDISPONIVEL');
    } finally { db.query.mockImplementation(orig); }
    process.env.WA_SALDO_ATIVO = '0';
    try {
      expect(await waSaldo.indisponivel(ID.fechada)).toBe(false);
      expect(await waSaldo.bloqueioDeEnvioPago(ID.cupom)).toBeNull();
    } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });
});

describe('M4 e B2: despacho', () => {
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

  test('teste sem liberacao: nao envia, a reserva volta (estorno), codigo PLANO_NEGOCIO; liberada: segue reservada', async () => {
    const g = await waOutbox.garantirReservaNoDespacho(await linhaDoDespacho(ID.cupom));
    expect(g).toMatchObject({ ok: false, code: 'PLANO_NEGOCIO' });
    const est = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'estorno'`, [ID.cupom]);
    expect(est.rows[0].n).toBe(1);
    expect(await waOutbox.garantirReservaNoDespacho(await linhaDoDespacho(ID.liberada))).toMatchObject({ ok: true, jaReservado: true });
    const est2 = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'estorno'`, [ID.liberada]);
    expect(est2.rows[0].n).toBe(0);
  });

  test('B2: erro ao ler o estado: o despacho volta para a fila; o envio FORA_DO_SALDO bloqueia', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    try {
      const g = await waOutbox.garantirReservaNoDespacho({ id: uuid(), company_id: ID.cupom, source_type: 'placar_dia', template_name: 'tpl_x', template_language: 'pt_BR' });
      expect(g).toMatchObject({ ok: false, transitorio: true, code: 'SALDO_INDISPONIVEL' });
      expect(await waSaldo.testeFechado(ID.liberada)).toBe(true);
      const r = await waOutbox.enqueue({ companyId: ID.liberada, toPhone: '5511988800001', kind: 'template', templateName: 'tpl_x', sourceType: 'placar_dia', sourceId: 'b2' });
      expect(r).toMatchObject({ queued: false, reason: 'SALDO_INDISPONIVEL' });
    } finally { db.query.mockImplementation(orig); }
  });
});

describe('fim do teste sem assinatura: a conexao adormece, sem disconnect e sem e-mail', () => {
  const adormecida = async (id) => (await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [id])).rows[0];
  const cred = async (id) => (await q('SELECT wa_phone_number_id, wa_access_token FROM companies WHERE id = $1', [id])).rows[0];

  test('teste vencido com numero: adormece, fase encerrado, credencial intacta; sem a trava dos 15 dias', async () => {
    expect(waEssencial.ligado14d()).toBe(false);
    const n = await waEssencial.adormecerTestes(pool);
    expect(n).toBeGreaterThanOrEqual(1);
    expect((await adormecida(ID.venc)).adormecida_em).not.toBeNull();
    expect(await cred(ID.venc)).toEqual({ wa_phone_number_id: `pn_${ID.venc}`, wa_access_token: 'tok' });
    expect(await fase(ID.venc)).toBe('encerrado');
    expect(await liberacao(ID.venc)).toMatchObject({ liberado: false, envio_pago: false });
    waEssencial._limparCache();
    expect(await waEssencial.estaAdormecida(ID.venc, { db: pool })).toBe(true);
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.teste.encerrou'`, [ID.venc]);
    expect(ev.rows[0].n).toBe(1);
    const em = await q('SELECT email_fim_status FROM wa_essencial WHERE company_id = $1', [ID.venc]);
    expect(em.rows[0].email_fim_status).toBeNull();
    await waEssencial.adormecerTestes(pool);
    const ev2 = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.teste.encerrou'`, [ID.venc]);
    expect(ev2.rows[0].n).toBe(1);
  });

  test('MEDIDO: dojo em teste vencido, conta da equipe, dono @getaura, sandbox, add-on, e quem ainda esta no teste NAO adormecem', async () => {
    for (const id of [ID.vencDojo, ID.vencStaff, ID.vencGetaura, ID.vencSandbox, ID.vencAddon, ID.cupom, ID.pix, ID.liberada, ID.negocio, ID.addon, ID.dojo]) {
      expect(await adormecida(id)).toBeUndefined();
    }
  });

  test('assinou o Negocio: acorda sem reconectar; prorrogou o teste: acorda; Essencial: fica ate os 15 dias', async () => {
    await waEssencial.adormecerTestes(pool);
    for (const id of [ID.vencNeg, ID.vencEss]) expect((await adormecida(id)).adormecida_em).not.toBeNull();
    await q(`UPDATE companies SET billing_status = 'active', asaas_subscription_id = 'sub_n', last_payment_date = '2026-11-20' WHERE id = $1`, [ID.vencNeg]);
    await q(`UPDATE companies SET billing_status = 'active', asaas_subscription_id = 'sub_e', last_payment_date = '2026-11-20' WHERE id = $1`, [ID.vencEss]);
    await q(`UPDATE companies SET trial_ends_at = '2100-01-01' WHERE id = $1`, [ID.venc]);
    await waEssencial.acordarTestes(pool);
    expect((await adormecida(ID.vencNeg)).adormecida_em).toBeNull();
    expect((await adormecida(ID.venc)).adormecida_em).toBeNull();
    expect((await adormecida(ID.vencEss)).adormecida_em).not.toBeNull();
    expect(await cred(ID.vencNeg)).toEqual({ wa_phone_number_id: `pn_${ID.vencNeg}`, wa_access_token: 'tok' });
    await q('UPDATE wa_essencial SET usou_em = NOW() WHERE company_id = $1', [ID.vencEss]);
    expect(await waEssencial.concederUma(pool, ID.vencEss, new Date())).toBeTruthy();
    expect((await adormecida(ID.vencEss)).adormecida_em).toBeNull();
  });

  test('o tick faz os dois lados sem a trava dos 15 dias, so com WA_SALDO_ATIVO', async () => {
    await q(`UPDATE companies SET trial_ends_at = '2026-11-01' WHERE id = $1`, [ID.venc]);
    const r = await waEssencial.tick({ db: pool, enviar: jest.fn() });
    expect(r.testesAdormecidos).toBeGreaterThanOrEqual(1);
    expect((await adormecida(ID.venc)).adormecida_em).not.toBeNull();
    process.env.WA_SALDO_ATIVO = '0';
    try { expect(await waEssencial.tick({ db: pool })).toEqual({ desligado: true }); } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });
});

describe('teste: so conecta o numero de hoje (coexistencia); numero novo so depois da assinatura', () => {
  const app = express(); app.use(express.json());
  const MSG_NOVO = 'No teste, a Aura liga o número que a loja já usa. Um número novo entra depois da assinatura.';
  let spies;
  beforeAll(() => {
    process.env.DOJO_BAAS_ENC_KEY = process.env.DOJO_BAAS_ENC_KEY || 'a'.repeat(64); // cifra a credencial
    app.use('/companies/:id', require('../src/routes/whatsappCloud'));
    spies = {
      troca: jest.spyOn(wa, 'exchangeCodeForToken').mockResolvedValue('tok_novo'),
      lista: jest.spyOn(wa, 'listPhoneNumbers').mockResolvedValue([{ id: 'pn_novo', display_phone_number: '5511900000001' }]),
      inscreve: jest.spyOn(wa, 'subscribeApp').mockResolvedValue({}),
      registra: jest.spyOn(wa, 'registerPhone').mockResolvedValue({}),
      info: jest.spyOn(wa, 'getPhoneInfo').mockResolvedValue({ display_phone_number: '5511900000001', quality_rating: 'GREEN' }),
      onboarding: jest.spyOn(wa, 'getPhoneOnboarding'),
    };
    jest.spyOn(require('../src/services/waTokenSaude'), 'registrarNaConexao').mockResolvedValue({});
    jest.spyOn(require('../src/services/waConexao/posConexao'), 'dispararSeguro').mockImplementation(() => {});
  });
  beforeEach(() => { for (const k of ['inscreve', 'registra', 'info']) spies[k].mockClear(); });
  const conectar = (id, body = {}) => request(app).post(`/companies/${id}/whatsapp/connect`).send({ code: 'abc', waba_id: 'waba_1', ...body });

  test('numero novo em loja em teste (sem liberacao e liberada): 403 antes de inscrever, registrar ou gravar credencial', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    for (const id of [ID.cupom, ID.liberada]) {
      const r = await conectar(id);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'NUMERO_NOVO_NO_TESTE', error: MSG_NOVO });
    }
    expect(spies.inscreve).not.toHaveBeenCalled();
    expect(spies.registra).not.toHaveBeenCalled();
    const c = await q('SELECT wa_waba_id, wa_phone_number_id, wa_access_token FROM companies WHERE id = $1', [ID.cupom]);
    expect(c.rows[0]).toEqual({ wa_waba_id: null, wa_phone_number_id: `pn_${ID.cupom}`, wa_access_token: 'tok' }); // nada gravado
  });

  test('o dado da Meta vence o mode do app: mode=coexistence mas a Meta diz que nao esta no app = recusa', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    const r = await conectar(ID.cupom, { mode: 'coexistence' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('NUMERO_NOVO_NO_TESTE');
  });

  test('coexistencia (o numero ja esta no app do celular): aceita no teste; sem resposta da Meta vale o mode', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: true });
    const ok = await conectar(ID.cupom);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ connected: true, coexistence: true });
    expect(spies.registra).not.toHaveBeenCalled(); // coexistencia nunca chama /register
    spies.onboarding.mockRejectedValue(new Error('Meta fora'));
    expect((await conectar(ID.liberada, { mode: 'coexistence' })).status).toBe(200);
    expect((await conectar(ID.cupom)).status).toBe(403); // sem resposta e sem mode: conservador
  });

  test('Negocio, dojo, equipe, sandbox e add-on conectam numero novo como hoje', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    for (const id of [ID.negocio, ID.dojo, ID.staff, ID.sandbox, ID.addon]) {
      const r = await conectar(id);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ connected: true, coexistence: false });
    }
    expect(spies.inscreve).toHaveBeenCalled();
  });

  test('com WA_SALDO_ATIVO desligado nada muda: numero novo no teste conecta', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    process.env.WA_SALDO_ATIVO = '0';
    try { expect((await conectar(ID.pix)).status).toBe(200); } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });
});
