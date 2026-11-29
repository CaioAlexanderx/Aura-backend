// ============================================================
// AURA. — Fundacao do hub do WhatsApp (E1a, 29/11/2026) — Postgres real.
//
//   1. tabela de fases do /auth/me (whatsapp_loja): uma linha por situacao
//   2. nada pago sai: enqueue, enqueueHub, despacho e rotas (409 ENVIO_PAGO_INDISPONIVEL)
//   3. contador de respostas (migration 481): borda 979 -> 980 sob corrida, N tudo-ou-nada,
//      devolucao em erro, timeout ambiguo, alerta e sino uma vez, dojo so conta
//   4. reply/send recusam sem marcar a conversa como respondida
//   5. conexao: so o numero que a loja ja usa; sem WhatsApp = 403
//   6. adormece (teste vencido) e acorda (pagamento); 15 dias uma vez, sob corrida
//   7. dojo e conta da equipe inalterados
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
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
jest.setTimeout(90000);

const ID = { dono: uuid(), donoStaff: uuid(), donoGetaura: uuid() };
const NOMES = ['cupom', 'pix', 'pago', 'atrasoPago', 'atrasoNunca', 'teste', 'fechada', 'negocio', 'dojo', 'addon', 'sandbox',
  'staff', 'getaura', 'essencial', 'bonus', 'bonusFim', 'bonusFalse', 'venc', 'vencDojo', 'vencStaff', 'vencGetaura', 'vencSandbox',
  'vencAddon', 'vencNeg', 'vencEss', 'atrasoVenc', 'pendPago', 'matrizT', 'filialT', 'ctNeg', 'ctDojo', 'ctSemFone', 'concorrente'];
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);

let pool; let waSaldo; let waOutbox; let waEssencial; let waRespostas; let db; let wa; let lojaEvents;
let sendT; let sendX; // nada chama a Meta de verdade
const OK_META = (id) => ({ messages: [{ id }] });
const q = (sql, params) => pool.query(sql, params);
const MES = (() => { const d = new Date(Date.now() - 3 * 3600000); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`; })();
const FONE = (id) => `pn_${id}`;
const MSG_ENVIO = 'Este envio não está disponível. Para chamar a cliente, use o WhatsApp do celular.';

async function limpar() {
  for (const sql of [
    'DELETE FROM audit_log WHERE company_id = ANY($1)',
    'DELETE FROM wa_respostas_mes WHERE company_id = ANY($1)',
    'DELETE FROM hub_agent_events WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM wa_templates WHERE company_id = ANY($1)',
    'DELETE FROM wa_automaticas WHERE company_id = ANY($1)',
    'DELETE FROM wa_marketing_packs WHERE company_id = ANY($1)',
    'DELETE FROM company_addons WHERE company_id = ANY($1)',
    'UPDATE companies SET billing_owner_company_id = NULL WHERE id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [[ID.dono, ID.donoStaff, ID.donoGetaura]]); } catch (_) { /* idem */ }
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 10 });
  db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  process.env.DOJO_BAAS_ENC_KEY = process.env.DOJO_BAAS_ENC_KEY || 'a'.repeat(64);
  delete process.env.WA_ESSENCIAL_14D_LIGADO;
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  waOutbox = require('../src/services/waOutbox');
  waEssencial = require('../src/services/waEssencial');
  waRespostas = require('../src/services/waRespostas');
  lojaEvents = require('../src/services/lojaEvents');
  wa = require('../src/services/whatsapp');
  sendT = jest.spyOn(wa, 'sendTemplate').mockResolvedValue(OK_META('wamid.T'));
  sendX = jest.spyOn(wa, 'sendText').mockResolvedValue(OK_META('wamid.X'));
  // Colunas wa_* de companies nascem em src/migrations/039 (fora do schema de teste do CI).
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_waba_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_number_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_display VARCHAR(20)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_access_token TEXT');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_connected_at TIMESTAMPTZ');
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES
           ($1, $2, 'x', 'Fixture Hub', false), ($3, $4, 'x', 'Staff', true), ($5, $6, 'x', 'Getaura', false)`,
  [ID.dono, `fixture-${ID.dono}@example.test`, ID.donoStaff, `fixture-${ID.donoStaff}@example.test`, ID.donoGetaura, `fixture-${ID.donoGetaura}@getaura.com.br`]);

  const loja = (id, nome, plan, billing, { sub = 'sub_x', trialFim = '2100-01-01', owner = ID.dono, fone = true } = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8, 'tok')`, [id, owner, nome, plan, billing, trialFim, sub, fone ? FONE(id) : null]);

  // Em teste (qualquer plano): cupom (trial + assinatura), Pix gerado (pending), atraso de quem nunca pagou, teste puro.
  await loja(ID.cupom, 'Cupom', 'negocio', 'trial');
  await loja(ID.pix, 'Pix', 'essencial', 'pending');
  await loja(ID.atrasoNunca, 'Atraso Nunca', 'negocio', 'overdue');
  await loja(ID.teste, 'Teste', 'negocio', 'trial', { sub: null });
  await loja(ID.fechada, 'Fechada', 'negocio', 'trial', { sub: null });
  await q(`UPDATE companies SET module_overrides = '{"whatsapp": false}' WHERE id = $1`, [ID.fechada]);
  // Pagaram.
  await loja(ID.pago, 'Pago', 'negocio', 'active');
  await loja(ID.atrasoPago, 'Atraso Pago', 'negocio', 'overdue');
  await q(`UPDATE companies SET last_payment_date = '2026-10-01' WHERE id = $1`, [ID.atrasoPago]);
  await loja(ID.pendPago, 'Pending de quem ja pagou', 'negocio', 'pending', { trialFim: '2026-11-01' });
  await q(`UPDATE companies SET last_payment_date = '2026-10-15' WHERE id = $1`, [ID.pendPago]);
  await loja(ID.negocio, 'Negocio', 'negocio', 'active');
  await loja(ID.addon, 'Addon', 'essencial', 'active');
  await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.addon]);
  // Dojo, equipe e sandbox.
  await loja(ID.dojo, 'Dojo Teste', 'essencial', 'trial', { sub: null });
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1`, [ID.dojo]);
  await loja(ID.staff, 'Dono Staff', 'negocio', 'trial', { sub: null, owner: ID.donoStaff });
  await loja(ID.getaura, 'Dono Getaura', 'negocio', 'trial', { sub: null, owner: ID.donoGetaura });
  await loja(ID.sandbox, 'Sandbox', 'negocio', 'trial', { sub: null });
  await q('UPDATE companies SET is_sandbox = true WHERE id = $1', [ID.sandbox]);
  // Essencial pago: sem os 15 dias (fechado), dentro (bonus), acabados (encerrado) e dentro com override false.
  await loja(ID.essencial, 'Essencial Fechado', 'essencial', 'active');
  await loja(ID.bonus, 'Essencial Bonus', 'essencial', 'active');
  await q(`INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, NOW() - INTERVAL '1 day', NOW() + INTERVAL '10 days')`, [ID.bonus]);
  await loja(ID.bonusFim, 'Essencial Bonus Acabou', 'essencial', 'active');
  await q(`INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, NOW() - INTERVAL '20 days', NOW() - INTERVAL '1 day')`, [ID.bonusFim]);
  await loja(ID.bonusFalse, 'Essencial Bonus Override False', 'essencial', 'active');
  await q(`UPDATE companies SET module_overrides = '{"whatsapp": false}' WHERE id = $1`, [ID.bonusFalse]);
  await q(`INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, NOW() - INTERVAL '1 day', NOW() + INTERVAL '10 days')`, [ID.bonusFalse]);
  // Teste vencido sem pagar.
  const venc = { sub: null, trialFim: '2026-11-01' };
  await loja(ID.venc, 'Vencido', 'negocio', 'trial', venc);
  await loja(ID.atrasoVenc, 'Pix venceu sem pagar', 'negocio', 'overdue', { trialFim: '2026-11-01' });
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
  // Filial cobrada por uma matriz em teste: herda a situacao da matriz.
  await loja(ID.matrizT, 'Matriz Teste', 'negocio', 'trial', { sub: null });
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, billing_owner_company_id)
           VALUES ($1, $2, 'Filial Teste', 'Filial Teste', 'negocio', 'active', $3)`, [ID.filialT, ID.dono, ID.matrizT]);
  // Contador: loja comum, dojo e loja sem numero.
  await loja(ID.ctNeg, 'Contador Negocio', 'negocio', 'active');
  await loja(ID.ctDojo, 'Contador Dojo', 'essencial', 'trial', { sub: null });
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1`, [ID.ctDojo]);
  await loja(ID.ctSemFone, 'Contador Sem Fone', 'negocio', 'active', { fone: false });
  await loja(ID.concorrente, 'Concorrente 15 dias', 'essencial', 'active');
  for (const id of [ID.cupom, ID.pix, ID.teste, ID.negocio, ID.addon, ID.dojo, ID.staff, ID.sandbox, ID.essencial, ID.venc, ID.atrasoVenc, ID.ctNeg, ID.ctDojo]) {
    await q(`INSERT INTO wa_templates (company_id, name, language, status) VALUES ($1, 'tpl_x', 'pt_BR', 'APPROVED')`, [id]);
  }
});

afterAll(async () => { await limpar(); await pool.end(); });

const lib = async (id) => (await waSaldo.getSaldos(id)).liberacao;

// ── 1. Tabela de fases ───────────────────────────────────────
describe('1. whatsapp_loja: uma linha por situacao do contrato', () => {
  const linhas = [
    ['Negocio ativo', 'negocio', 'plano', true, false],
    ['Negocio que pagou e atrasou (ja pagou)', 'atrasoPago', 'plano', true, false],
    ['pending de quem ja pagou', 'pendPago', 'plano', true, false],
    ['add-on pago', 'addon', 'plano', true, false],
    ['dojo / federacao', 'dojo', 'plano', true, true],
    ['conta da equipe', 'staff', 'plano', true, true],
    ['sandbox segue o plano e NAO e pago_liberado', 'sandbox', 'plano', true, false],
    ['teste (trial com assinatura de cupom)', 'cupom', 'teste', true, false],
    ['teste (Pix gerado, pending sem pagamento)', 'pix', 'teste', true, false],
    ['teste (overdue de quem nunca pagou)', 'atrasoNunca', 'teste', true, false],
    ['teste puro', 'teste', 'teste', true, false],
    ['filial: situacao da matriz (teste)', 'filialT', 'teste', true, false],
    ['Essencial dentro dos 15 dias', 'bonus', 'bonus', true, false],
    ['Essencial que nunca teve os 15 dias', 'essencial', 'fechado', false, false],
    ['15 dias acabados', 'bonusFim', 'encerrado', false, false],
    ['teste vencido sem pagar (trial)', 'venc', 'encerrado', false, false],
    ['teste vencido sem pagar (overdue)', 'atrasoVenc', 'encerrado', false, false],
    ['override false no teste', 'fechada', 'fechado', false, false],
    ['override false nos 15 dias', 'bonusFalse', 'fechado', false, false],
  ];
  test.each(linhas)('%s', async (_nome, k, fase, liberado, pagoLiberado) => {
    const l = await lib(ID[k]);
    expect(l).toMatchObject({ fase, liberado, pago_liberado: pagoLiberado });
    expect(await waSaldo.lerLiberacao(ID[k])).toMatchObject({ fase, liberado, pago_liberado: pagoLiberado });
    if (fase === 'teste') expect(l.teste_ate).toEqual(expect.any(String));
    if (fase === 'bonus') expect(l.bonus_ate).toEqual(expect.any(String));
  });

  test('override true nao abre nada a mais: Essencial pago com true continua fechado; no teste e igual', async () => {
    await q(`UPDATE companies SET module_overrides = '{"whatsapp": true}' WHERE id = ANY($1)`, [[ID.essencial, ID.teste]]);
    try {
      expect(await lib(ID.essencial)).toMatchObject({ fase: 'fechado', liberado: false });
      expect(await lib(ID.teste)).toMatchObject({ fase: 'teste', liberado: true });
    } finally { await q(`UPDATE companies SET module_overrides = '{}' WHERE id = ANY($1)`, [[ID.essencial, ID.teste]]); }
  });

  test('o teste e os 15 dias nao tem saldo: nada a gastar', async () => {
    for (const k of ['teste', 'cupom', 'bonus']) {
      const s = await waSaldo.getSaldos(ID[k]);
      expect([s.saldos.novidades.total, s.saldos.avisos.total, s.saldos.aurinha.total]).toEqual([0, 0, 0]);
    }
  });
});

// ── 2. Nada pago sai ─────────────────────────────────────────
describe('2. nada pago sai', () => {
  const app = express(); app.use(express.json());
  let seq = 0;
  const fone = () => `55119777${String(++seq).padStart(5, '0')}`;
  const enviar = (companyId, sourceType, extra = {}) => waOutbox.enqueue({
    companyId, toPhone: fone(), kind: 'template', templateName: 'tpl_x', sourceType, sourceId: `pg-${seq}`, ...extra,
  });
  const pendentes = async (id) => (await q(`SELECT COUNT(*)::int AS n FROM wa_outbox WHERE company_id = $1 AND status = 'pending'`, [id])).rows[0].n;
  const consumos = async (id) => (await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'consumo'`, [id])).rows[0].n;

  beforeAll(() => {
    app.use('/companies/:id', require('../src/routes/waAutomaticas'));
    app.use('/companies/:id', require('../src/routes/whatsappSaldo'));
    app.use('/companies/:id', require('../src/routes/whatsappCloud'));
  });

  test('enqueue: todo template de loja sem envio pago e recusado (qualquer origem, inclusive as FORA_DO_SALDO e o teste)', async () => {
    const origens = ['aniversario', 'venda_mais', 'crediario_oferta', 'campanha', 'reativacao', 'crediario', 'crediario_manual',
      'convite_conversa', 'teste', 'placar_dia', 'otica_pronta', 'otica_adaptacao', 'otica_revisao', 'dojo_mensalidade', 'origem_nova'];
    for (const k of ['cupom', 'teste', 'negocio', 'addon', 'sandbox', 'essencial', 'bonus', 'venc']) {
      for (const src of origens) {
        const r = await enviar(ID[k], src);
        expect(r).toMatchObject({ queued: false, status: 'skipped' });
        // loja adormecida/pausada ou template nao aprovado podem parar antes; nunca entra na fila
        if (!['PAUSADO', 'TEMPLATE_NAO_APROVADO'].includes(r.reason)) expect(r.reason).toBe('ENVIO_PAGO_INDISPONIVEL');
      }
      expect(await pendentes(ID[k])).toBe(0);
      expect(await consumos(ID[k])).toBe(0);
    }
    const linha = await q(`SELECT status, skip_reason FROM wa_outbox WHERE company_id = $1 AND source_type = 'placar_dia'`, [ID.negocio]);
    expect(linha.rows[0]).toEqual({ status: 'skipped', skip_reason: 'ENVIO_PAGO_INDISPONIVEL' });
  });

  test('nao depende da trava WA_SALDO_ATIVO', async () => {
    process.env.WA_SALDO_ATIVO = '0';
    try {
      expect(await enviar(ID.negocio, 'crediario')).toMatchObject({ queued: false, reason: 'ENVIO_PAGO_INDISPONIVEL' });
    } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });

  test('a recusa nao segura a chave de deduplicacao: depois de liberada, a mesma mensagem entra', async () => {
    const dedupeKey = `pg-dedupe-${uuid()}`;
    expect(await enviar(ID.negocio, 'crediario', { dedupeKey })).toMatchObject({ queued: false, reason: 'ENVIO_PAGO_INDISPONIVEL' });
    const espiao = jest.spyOn(waSaldo, 'pagoLiberado').mockResolvedValue(true);
    try {
      const r = await enviar(ID.negocio, 'placar_dia', { dedupeKey });
      expect(r.reason).not.toBe('DUPLICADO');
    } finally { espiao.mockRestore(); }
  });

  test('erro de leitura no enqueue: recusa com SALDO_INDISPONIVEL (nada sai)', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await enviar(ID.dojo, 'dojo_mensalidade')).toMatchObject({ queued: false, status: 'skipped', reason: 'SALDO_INDISPONIVEL' });
    } finally { db.query.mockImplementation(orig); spy.mockRestore(); }
  });

  test('enqueueHub: o convite (template da conversa fechada) e recusado; texto na janela nao e', async () => {
    const c = await q(`INSERT INTO hub_conversations (company_id, channel, external_id) VALUES ($1, 'whatsapp', '5511977770000') RETURNING id`, [ID.negocio]);
    const conv = c.rows[0].id;
    const r = await waOutbox.enqueueHub({
      companyId: ID.negocio, conversationId: conv, toPhone: '5511977770000', textBody: 'oi', sourceType: 'convite_conversa',
      template: { nome: 'tpl_x' }, lastInboundAt: new Date(Date.now() - 48 * 3600000),
    });
    expect(r).toMatchObject({ queued: false, status: 'skipped', reason: 'ENVIO_PAGO_INDISPONIVEL' });
    const t = await waOutbox.enqueueHub({
      companyId: ID.negocio, conversationId: conv, toPhone: '5511977770000', textBody: 'oi', sourceType: 'humano', lastInboundAt: new Date(),
    });
    expect(t.reason).not.toBe('ENVIO_PAGO_INDISPONIVEL');
  });

  test('despacho: linha de loja sem envio pago que ja estava na fila nao sai e a reserva volta', async () => {
    const id = uuid();
    await q(`INSERT INTO wa_outbox (id, company_id, to_phone, kind, template_name, template_language, status, source_type)
             VALUES ($1, $2, '5511977771111', 'template', 'tpl_x', 'pt_BR', 'pending', 'crediario')`, [id, ID.negocio]);
    await q(`INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key, outbox_id)
             VALUES ($1, 'avisos', 'consumo', 'boas_vindas', -1, $2, $3)`, [ID.negocio, `outbox:${id}`, id]);
    await waOutbox.processBatch(500);
    expect(sendT.mock.calls.filter((c) => c[2] === '5511977771111')).toHaveLength(0);
    const l = await q('SELECT status, skip_reason FROM wa_outbox WHERE id = $1', [id]);
    expect(l.rows[0]).toEqual({ status: 'skipped', skip_reason: 'ENVIO_PAGO_INDISPONIVEL' });
    const est = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE outbox_id = $1 AND kind = 'estorno'`, [id]);
    expect(est.rows[0].n).toBe(1);
  });

  test('despacho: erro de leitura devolve a linha para a fila, sem contar tentativa e sem chamar a Meta', async () => {
    const id = uuid();
    await q(`INSERT INTO wa_outbox (id, company_id, to_phone, kind, template_name, template_language, status, source_type)
             VALUES ($1, $2, '5511977772222', 'template', 'tpl_x', 'pt_BR', 'pending', 'crediario')`, [id, ID.negocio]);
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    try {
      await waOutbox.processBatch(500);
      expect(sendT.mock.calls.filter((c) => c[2] === '5511977772222')).toHaveLength(0);
    } finally { db.query.mockImplementation(orig); }
    const l = await q('SELECT status, attempts, last_error FROM wa_outbox WHERE id = $1', [id]);
    expect(l.rows[0].status).toBe('pending');
    expect(Number(l.rows[0].attempts || 0)).toBe(0);
    expect(l.rows[0].last_error).toMatch(/^SALDO_INDISPONIVEL/);
    await q(`UPDATE wa_outbox SET status = 'cancelled' WHERE id = $1`, [id]);
  });

  test('despacho: dojo e conta da equipe seguem enviando por modelo', async () => {
    const fones = [];
    for (const k of ['dojo', 'staff']) {
      const f = fone(); fones.push(f);
      const r = await waOutbox.enqueue({ companyId: ID[k], toPhone: f, kind: 'template', templateName: 'tpl_x', sourceType: 'dojo_mensalidade', sourceId: `dj-${k}` });
      expect(r.queued).toBe(true);
    }
    await waOutbox.processBatch(500);
    for (const f of fones) expect(sendT.mock.calls.filter((c) => c[2] === f)).toHaveLength(1);
  });

  test('rotas: ligar automatica, enviar agora, envio de teste, pacotes e marketing-packs: 409 ENVIO_PAGO_INDISPONIVEL', async () => {
    const corpo = { code: 'ENVIO_PAGO_INDISPONIVEL', error: MSG_ENVIO };
    for (const k of ['negocio', 'cupom', 'bonus']) {
      const a = await request(app).put(`/companies/${ID[k]}/whatsapp/automaticas/crediario_cobrar`).send({ ligada: true });
      expect(a.status).toBe(409); expect(a.body).toMatchObject(corpo);
      const e = await request(app).post(`/companies/${ID[k]}/whatsapp/automaticas/venda_mais/enviar-agora`).send({});
      expect(e.status).toBe(409); expect(e.body).toMatchObject(corpo);
      const t = await request(app).post(`/companies/${ID[k]}/whatsapp/test-send`).send({ to: '5511999990000', template_name: 'tpl_x' });
      expect(t.status).toBe(409); expect(t.body).toMatchObject(corpo);
      const p = await request(app).post(`/companies/${ID[k]}/whatsapp/saldo/pacotes`).send({ bucket: 'avisos' });
      expect(p.status).toBe(409); expect(p.body).toMatchObject(corpo);
      const m = await request(app).post(`/companies/${ID[k]}/whatsapp/marketing-packs`).send({});
      expect(m.status).toBe(409); expect(m.body).toMatchObject(corpo);
    }
    const g = await q('SELECT COUNT(*)::int AS n FROM wa_automaticas WHERE company_id = ANY($1)', [[ID.negocio, ID.cupom, ID.bonus]]);
    expect(g.rows[0].n).toBe(0);
    const pk = await q('SELECT COUNT(*)::int AS n FROM wa_marketing_packs WHERE company_id = ANY($1)', [[ID.negocio, ID.cupom, ID.bonus]]);
    expect(pk.rows[0].n).toBe(0);
  });

  test('preparo de modelos na conexao: pulado sem envio pago; o item modelos fica ok na hora', async () => {
    const posConexao = require('../src/services/waConexao/posConexao');
    const registrados = [];
    const progresso = require('../src/services/waConexao/progresso');
    const reg = jest.spyOn(progresso, 'registrarItem').mockImplementation(async (_c, item, estado) => { registrados.push([item, estado]); });
    const passo = jest.spyOn(progresso, 'registrarPasso').mockResolvedValue(undefined);
    const sinoP = jest.spyOn(progresso, 'avisarNoSino').mockResolvedValue(undefined);
    const prepararPadroesSeguro = jest.fn().mockResolvedValue({ ok: true });
    try {
      await posConexao.executar(ID.negocio, { registered: true, subscribed: true, wabaId: 'W1', phoneNumberId: 'P1', accessToken: 't' },
        { perfil: { aplicarPerfil: jest.fn().mockResolvedValue({ ok: true }) }, modelos: () => ({ prepararPadroesSeguro }) });
      expect(prepararPadroesSeguro).not.toHaveBeenCalled();
      expect(registrados).toContainEqual(['modelos', 'ok']);
      await posConexao.executar(ID.dojo, { registered: true, subscribed: true, wabaId: 'W1', phoneNumberId: 'P1', accessToken: 't' },
        { perfil: { aplicarPerfil: jest.fn().mockResolvedValue({ ok: true }) }, modelos: () => ({ prepararPadroesSeguro }) });
      expect(prepararPadroesSeguro).toHaveBeenCalledTimes(1); // dojo continua preparando
    } finally { reg.mockRestore(); passo.mockRestore(); sinoP.mockRestore(); }
  });
});

// ── 3. Contador de respostas ─────────────────────────────────
describe('3. contador de respostas (migration 481)', () => {
  const qtdDe = async (k) => {
    const { rows } = await q('SELECT qtd FROM wa_respostas_mes WHERE phone_number_id = $1 AND periodo = $2::date', [FONE(ID[k]), MES]);
    return rows[0] ? Number(rows[0].qtd) : 0;
  };
  const poeQtd = (k, n) => q(
    `INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, $4)
     ON CONFLICT (phone_number_id, periodo) DO UPDATE SET qtd = $4, alerta_900_em = NULL, sino_900_em = NULL, sino_980_em = NULL`,
    [FONE(ID[k]), MES, ID[k], n]);
  const comVaga = (k, n, fn) => waRespostas.comVaga({ companyId: ID[k], n }, fn);
  let sino;
  beforeAll(() => { sino = jest.spyOn(lojaEvents, 'emitLojaEvent').mockResolvedValue(null); });
  afterAll(() => { sino.mockRestore(); });

  test('borda 979 -> 980 sob corrida: duas reservas ao mesmo tempo, so uma passa', async () => {
    await poeQtd('ctNeg', 979);
    const meta = jest.fn().mockResolvedValue('ok');
    const rs = await Promise.allSettled([comVaga('ctNeg', 1, meta), comVaga('ctNeg', 1, meta)]);
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rec = rs.find((r) => r.status === 'rejected');
    expect(rec.reason).toMatchObject({ code: 'LIMITE_RESPOSTAS', status: 409 });
    expect(meta).toHaveBeenCalledTimes(1);
    expect(await qtdDe('ctNeg')).toBe(980);
  });

  test('muitas reservas juntas num contador em 970: exatamente 10 passam', async () => {
    await poeQtd('ctNeg', 970);
    const meta = jest.fn().mockResolvedValue('ok');
    const rs = await Promise.allSettled(Array.from({ length: 25 }, () => comVaga('ctNeg', 1, meta)));
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    expect(meta).toHaveBeenCalledTimes(10);
    expect(await qtdDe('ctNeg')).toBe(980);
  });

  test('produto com N mensagens e tudo ou nada', async () => {
    await poeQtd('ctNeg', 978);
    const meta = jest.fn();
    await expect(comVaga('ctNeg', 3, meta)).rejects.toMatchObject({ code: 'LIMITE_RESPOSTAS' });
    expect(meta).not.toHaveBeenCalled();
    expect(await qtdDe('ctNeg')).toBe(978);
    await comVaga('ctNeg', 2, async () => 'ok');
    expect(await qtdDe('ctNeg')).toBe(980);
  });

  test('devolucao: erro da Meta e chamada que nem saiu devolvem; timeout ambiguo nao devolve; as N que nao sairam voltam', async () => {
    await poeQtd('ctNeg', 10);
    await expect(comVaga('ctNeg', 1, async () => { throw Object.assign(new Error('recusou'), { meta: { code: 131030 }, httpStatus: 400 }); })).rejects.toThrow('recusou');
    expect(await qtdDe('ctNeg')).toBe(10);
    await expect(comVaga('ctNeg', 1, async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); })).rejects.toThrow();
    expect(await qtdDe('ctNeg')).toBe(10);
    await expect(comVaga('ctNeg', 1, async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); })).rejects.toThrow('timeout');
    expect(await qtdDe('ctNeg')).toBe(11);
    await expect(comVaga('ctNeg', 4, async (v) => {
      v.confirmar(); v.confirmar();
      throw Object.assign(new Error('recusou a 3a'), { meta: { code: 131030 } });
    })).rejects.toThrow();
    expect(await qtdDe('ctNeg')).toBe(13); // 11 + 4 reservadas - 2 devolvidas
  });

  test('alerta interno e sino da loja: uma vez por numero e mes, em 900 e em 980', async () => {
    await poeQtd('ctNeg', 898);
    sino.mockClear();
    const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await comVaga('ctNeg', 1, async () => 'ok'); // 899: nada
      expect(sino).not.toHaveBeenCalled();
      await comVaga('ctNeg', 1, async () => 'ok'); // 900
      await comVaga('ctNeg', 1, async () => 'ok'); // 901: nao repete
      expect(sino).toHaveBeenCalledTimes(1);
      expect(sino.mock.calls[0][0]).toBe('loja_wa_respostas_limite');
      expect(sino.mock.calls[0][1]).toMatchObject({ company_id: ID.ctNeg, nivel: 'perto', faltam: 80 });
      const logs = aviso.mock.calls.map((c) => String(c[0])).filter((t) => t.includes('wa_respostas_perto_do_limite'));
      expect(logs).toHaveLength(1);
      await poeQtd('ctNeg', 979);
      await q('UPDATE wa_respostas_mes SET sino_900_em = NOW() WHERE phone_number_id = $1 AND periodo = $2::date', [FONE(ID.ctNeg), MES]);
      await comVaga('ctNeg', 1, async () => 'ok'); // 980
      expect(sino).toHaveBeenCalledTimes(2);
      expect(sino.mock.calls[1][1]).toMatchObject({ nivel: 'limite' });
      await expect(comVaga('ctNeg', 1, async () => 'ok')).rejects.toMatchObject({ code: 'LIMITE_RESPOSTAS' });
      expect(sino).toHaveBeenCalledTimes(2); // o sino de 980 nao repete
    } finally { aviso.mockRestore(); }
  });

  test('dojo/federacao e conta da equipe: so contam, nao freiam', async () => {
    await poeQtd('ctDojo', 980);
    await comVaga('ctDojo', 1, async () => 'ok');
    expect(await qtdDe('ctDojo')).toBe(981);
    const r = await waRespostas.resumo(ID.ctDojo);
    expect(r).toMatchObject({ conta: false, nivel: 'normal', usadas: 981 });
  });

  test('loja sem numero: nada a contar, passa', async () => {
    await expect(comVaga('ctSemFone', 1, async () => 'ok')).resolves.toBe('ok');
    expect(await waRespostas.resumo(ID.ctSemFone)).toMatchObject({ conta: false, usadas: 0 });
  });

  test('GET /whatsapp/respostas: o objeto do contrato', async () => {
    await poeQtd('ctNeg', 912);
    const app = express(); app.use(express.json());
    app.use('/companies/:id', require('../src/routes/whatsappSaldo'));
    const r = await request(app).get(`/companies/${ID.ctNeg}/whatsapp/respostas`);
    expect(r.status).toBe(200);
    const d = new Date(`${MES}T12:00:00Z`);
    const nome = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'][d.getUTCMonth()];
    expect(r.body).toEqual({
      conta: true, mes: MES, mes_nome: nome, usadas: 912, limite: 1000, freio: 980, restantes: 68, nivel: 'perto',
      volta_em: waRespostas.voltaEmDe(MES),
    });
    expect((await request(app).get(`/companies/${ID.ctDojo}/whatsapp/respostas`)).body).toMatchObject({ conta: false });
  });
});

// ── 4. reply / send recusam sem marcar respondida ────────────
describe('4. reply e send: recusa sincrona, sem marcar a conversa', () => {
  const app = express(); app.use(express.json());
  let conv;
  const poeQtd = (n) => q(
    `INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, $4)
     ON CONFLICT (phone_number_id, periodo) DO UPDATE SET qtd = $4`, [FONE(ID.ctNeg), MES, ID.ctNeg, n]);
  const estado = async () => (await q('SELECT ultima_mensagem_humana_em FROM hub_conversations WHERE id = $1', [conv])).rows[0];
  const filaDe = async () => (await q(`SELECT COUNT(*)::int AS n FROM wa_outbox WHERE company_id = $1 AND source_type = 'humano'`, [ID.ctNeg])).rows[0].n;

  beforeAll(async () => {
    app.use('/companies/:id/hub', require('../src/routes/hubSocial'));
    const c = await q(`INSERT INTO hub_conversations (company_id, channel, external_id, last_inbound_at)
                       VALUES ($1, 'whatsapp', '5511977773333', NOW()) RETURNING id`, [ID.ctNeg]);
    conv = c.rows[0].id;
  });

  test('em 980: 409 LIMITE_RESPOSTAS com o texto do contrato, nada na fila e a conversa NAO vira respondida', async () => {
    await poeQtd(980);
    const r = await request(app).post(`/companies/${ID.ctNeg}/hub/conversations/${conv}/reply`).send({ text: 'oi' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('LIMITE_RESPOSTAS');
    expect(r.body.error).toMatch(/^Você chegou ao limite de respostas pela Aura em [a-zç]+\. Responda pelo WhatsApp do celular até o dia 1º; a conversa continua aparecendo aqui\.$/);
    expect(r.body.respostas).toMatchObject({ conta: true, nivel: 'limite', restantes: 0 });
    expect(await filaDe()).toBe(0);
    expect((await estado()).ultima_mensagem_humana_em).toBeNull();
  });

  test('em 979 com 1 texto ja na fila: a segunda tambem e recusada (conta as pendentes)', async () => {
    await poeQtd(979);
    const ok = await request(app).post(`/companies/${ID.ctNeg}/hub/conversations/${conv}/reply`).send({ text: 'primeira' });
    expect(ok.status).toBe(200);
    expect(await filaDe()).toBe(1);
    const r = await request(app).post(`/companies/${ID.ctNeg}/hub/conversations/${conv}/reply`).send({ text: 'segunda' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('LIMITE_RESPOSTAS');
    expect(await filaDe()).toBe(1);
  });

  test('com folga: 200, entra na fila e traz o contador; o despacho conta uma vez e devolve quando a Meta recusa', async () => {
    await q(`UPDATE wa_outbox SET status = 'cancelled' WHERE company_id = $1`, [ID.ctNeg]);
    await poeQtd(100);
    const r = await request(app).post(`/companies/${ID.ctNeg}/hub/conversations/${conv}/reply`).send({ text: 'com folga' });
    expect(r.status).toBe(200);
    expect(r.body.respostas).toMatchObject({ conta: true, usadas: 100 });
    expect((await estado()).ultima_mensagem_humana_em).not.toBeNull();
    sendX.mockRejectedValueOnce(Object.assign(new Error('recusou'), { meta: { code: 1 }, httpStatus: 400 }));
    await waOutbox.processBatch(500);
    const { rows } = await q('SELECT qtd FROM wa_respostas_mes WHERE phone_number_id = $1 AND periodo = $2::date', [FONE(ID.ctNeg), MES]);
    expect(Number(rows[0].qtd)).toBe(100); // reservou 101 e devolveu
    await q(`UPDATE wa_outbox SET next_attempt_at = NOW() WHERE company_id = $1 AND status = 'pending'`, [ID.ctNeg]);
    await waOutbox.processBatch(500);
    const { rows: depois } = await q('SELECT qtd FROM wa_respostas_mes WHERE phone_number_id = $1 AND periodo = $2::date', [FONE(ID.ctNeg), MES]);
    expect(Number(depois[0].qtd)).toBe(101);
  });

  test('despacho: texto que chega com o contador em 980 e pulado com LIMITE_RESPOSTAS e a Meta nem e chamada', async () => {
    const id = uuid();
    await q(`INSERT INTO wa_outbox (id, company_id, to_phone, kind, text_body, status, source_type, hub_conversation_id)
             VALUES ($1, $2, '5511977773333', 'text', 'oi', 'pending', 'humano', $3)`, [id, ID.ctNeg, conv]);
    await poeQtd(980);
    sendX.mockClear();
    await waOutbox.processBatch(500);
    expect(sendX.mock.calls.filter((c) => c[2] === '5511977773333')).toHaveLength(0);
    expect((await q('SELECT status, skip_reason FROM wa_outbox WHERE id = $1', [id])).rows[0]).toEqual({ status: 'skipped', skip_reason: 'LIMITE_RESPOSTAS' });
  });

  test('send (produto, Pix, link): 409 LIMITE_RESPOSTAS antes de montar ou chamar qualquer coisa', async () => {
    await poeQtd(980);
    const rico = express(); rico.use(express.json());
    rico.use('/companies/:id/hub', require('../src/routes/hubSocialRico'));
    const r = await request(rico).post(`/companies/${ID.ctNeg}/hub/conversations/${conv}/send`).send({ type: 'link_loja' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'LIMITE_RESPOSTAS', respostas: { nivel: 'limite' } });
  });
});

// ── 5. Conexao ───────────────────────────────────────────────
describe('5. conexao', () => {
  const app = express(); app.use(express.json());
  let spies;
  beforeAll(() => {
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

  test('numero novo: 403 NUMERO_NOVO_INDISPONIVEL em toda loja comum, antes de inscrever, registrar ou gravar', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    for (const k of ['negocio', 'cupom', 'addon', 'bonus']) {
      const r = await conectar(ID[k]);
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ code: 'NUMERO_NOVO_INDISPONIVEL', error: 'A Aura liga o número que a loja já usa no WhatsApp. Escolha esse número e tente de novo.' });
    }
    expect(spies.inscreve).not.toHaveBeenCalled();
    expect(spies.registra).not.toHaveBeenCalled();
    const c = await q('SELECT wa_waba_id, wa_access_token FROM companies WHERE id = $1', [ID.negocio]);
    expect(c.rows[0]).toEqual({ wa_waba_id: null, wa_access_token: 'tok' }); // nada gravado
  });

  test('o dado da Meta vence o mode; sem resposta da Meta vale o mode', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    expect((await conectar(ID.negocio, { mode: 'coexistence' })).status).toBe(403);
    spies.onboarding.mockResolvedValue({ is_on_biz_app: true });
    const ok = await conectar(ID.negocio);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ connected: true, coexistence: true });
    spies.onboarding.mockRejectedValue(new Error('Meta fora'));
    expect((await conectar(ID.cupom, { mode: 'coexistence' })).status).toBe(200);
    expect((await conectar(ID.cupom)).status).toBe(403);
  });

  test('dojo e conta da equipe seguem como antes (numero novo conecta)', async () => {
    spies.onboarding.mockResolvedValue({ is_on_biz_app: false });
    for (const k of ['dojo', 'staff']) {
      const r = await conectar(ID[k]);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ connected: true, coexistence: false });
    }
  });

  test('sem WhatsApp (liberado = false): 403 WHATSAPP_INDISPONIVEL em connect e link-por-email; desconectar sempre pode', async () => {
    for (const k of ['essencial', 'fechada', 'venc', 'bonusFim']) {
      const r = await conectar(ID[k]);
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL' });
      const l = await request(app).post(`/companies/${ID[k]}/whatsapp/connect/link-por-email`).send({});
      expect(l.status).toBe(403);
      expect(l.body).toMatchObject({ code: 'WHATSAPP_INDISPONIVEL' });
    }
    const d = await request(app).post(`/companies/${ID.fechada}/whatsapp/disconnect`).send({});
    expect(d.status).not.toBe(403);
  });

  test('erro de leitura nao bloqueia a conexao; trava desligada = ninguem barrado por falta de plano', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (/wa:saldo-empresa/.test(String(sql))) throw new Error('banco fora');
      return orig(sql, params);
    });
    try {
      spies.onboarding.mockResolvedValue({ is_on_biz_app: true });
      const r = await conectar(ID.fechada);
      expect(r.body.code).not.toBe('WHATSAPP_INDISPONIVEL');
    } finally { db.query.mockImplementation(orig); }
    process.env.WA_SALDO_ATIVO = '0';
    try { expect(await waSaldo.indisponivel(ID.fechada)).toBe(false); } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });
});

// ── 6. Adormecer, acordar e 15 dias ──────────────────────────
describe('6. adormece, acorda e os 15 dias', () => {
  const adormecida = async (id) => (await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [id])).rows[0];
  const cred = async (id) => (await q('SELECT wa_phone_number_id, wa_access_token FROM companies WHERE id = $1', [id])).rows[0];

  test('teste vencido com numero conectado adormece (sem disconnect, sem e-mail), so com WA_SALDO_ATIVO', async () => {
    expect(waEssencial.ligado14d()).toBe(false);
    const n = await waEssencial.adormecerTestes(pool);
    expect(n).toBeGreaterThanOrEqual(1);
    for (const k of ['venc', 'atrasoVenc', 'vencNeg', 'vencEss']) expect((await adormecida(ID[k])).adormecida_em).not.toBeNull();
    expect(await cred(ID.venc)).toEqual({ wa_phone_number_id: FONE(ID.venc), wa_access_token: 'tok' });
    expect(await lib(ID.venc)).toMatchObject({ liberado: false, fase: 'encerrado' });
    waEssencial._limparCache();
    expect(await waEssencial.estaAdormecida(ID.venc, { db: pool })).toBe(true);
    const em = await q('SELECT email_fim_status FROM wa_essencial WHERE company_id = $1', [ID.venc]);
    expect(em.rows[0].email_fim_status).toBeNull();
  });

  test('fora: dojo, equipe, @getaura, sandbox, add-on pago e quem ainda esta em teste', async () => {
    for (const k of ['vencDojo', 'vencStaff', 'vencGetaura', 'vencSandbox', 'vencAddon', 'cupom', 'teste', 'negocio', 'dojo']) {
      expect(await adormecida(ID[k])).toBeUndefined();
    }
  });

  test('o tick faz os dois lados sem a trava dos 15 dias e para sem WA_SALDO_ATIVO', async () => {
    const r = await waEssencial.tick({ db: pool, enviar: jest.fn() });
    expect(r.testesAdormecidos).toEqual(expect.any(Number));
    process.env.WA_SALDO_ATIVO = '0';
    try { expect(await waEssencial.tick({ db: pool })).toEqual({ desligado: true }); } finally { process.env.WA_SALDO_ATIVO = '1'; }
  });

  test('pagou: aoConfirmarPagamento acorda o teste vencido que assinou o Negocio, sem reconectar', async () => {
    await q(`UPDATE companies SET billing_status = 'active', asaas_subscription_id = 'sub_n', last_payment_date = '2026-11-20' WHERE id = $1`, [ID.vencNeg]);
    const r = await waEssencial.aoConfirmarPagamento(pool, ID.vencNeg);
    expect(r.acordadas).toBeGreaterThanOrEqual(1);
    expect((await adormecida(ID.vencNeg)).adormecida_em).toBeNull();
    expect(await cred(ID.vencNeg)).toEqual({ wa_phone_number_id: FONE(ID.vencNeg), wa_access_token: 'tok' });
    expect(await lib(ID.vencNeg)).toMatchObject({ liberado: true, fase: 'plano' });
  });

  test('prorrogou o teste: o job acorda', async () => {
    await q(`UPDATE companies SET trial_ends_at = '2100-01-01' WHERE id = $1`, [ID.venc]);
    await waEssencial.acordarTestes(pool);
    expect((await adormecida(ID.venc)).adormecida_em).toBeNull();
  });

  test('override false nao acorda (continua fechado)', async () => {
    await q(`UPDATE wa_essencial SET adormecida_em = NOW() WHERE company_id = $1`, [ID.venc]);
    await q(`UPDATE companies SET module_overrides = '{"whatsapp": false}' WHERE id = $1`, [ID.venc]);
    try {
      await waEssencial.acordarTestes(pool);
      expect((await adormecida(ID.venc)).adormecida_em).not.toBeNull();
    } finally { await q(`UPDATE companies SET module_overrides = '{}' WHERE id = $1`, [ID.venc]); }
    await waEssencial.acordarTestes(pool);
    expect((await adormecida(ID.venc)).adormecida_em).toBeNull();
  });

  test('Essencial que pagou: aoConfirmarPagamento concede os 15 dias (e acorda) e a concessao sob corrida e uma so', async () => {
    process.env.WA_ESSENCIAL_14D_LIGADO = '1';
    try {
      await q(`UPDATE companies SET billing_status = 'active', last_payment_date = '2026-11-20' WHERE id = $1`, [ID.vencEss]);
      const rs = await Promise.all([waEssencial.aoConfirmarPagamento(pool, ID.vencEss), waEssencial.aoConfirmarPagamento(pool, ID.vencEss)]);
      expect(rs.reduce((t, r) => t + r.concedidas, 0)).toBe(1);
      const w = await q('SELECT adormecida_em, bonus_inicio, bonus_fim FROM wa_essencial WHERE company_id = $1', [ID.vencEss]);
      expect(w.rows[0].adormecida_em).toBeNull();
      expect(w.rows[0].bonus_fim).not.toBeNull();
      expect(await lib(ID.vencEss)).toMatchObject({ liberado: true, fase: 'bonus' });
      const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.ganhou15dias'`, [ID.vencEss]);
      expect(ev.rows[0].n).toBe(1);
      // nunca grava saldo
      const l = await q('SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1', [ID.vencEss]);
      expect(l.rows[0].n).toBe(0);
      // e uma nova concessao (job) nao reabre os 15 dias
      expect(await waEssencial.concederUma(pool, ID.vencEss, new Date(Date.now() + 40 * 86400000))).toBe(false);
      const w2 = await q('SELECT bonus_fim FROM wa_essencial WHERE company_id = $1', [ID.vencEss]);
      expect(new Date(w2.rows[0].bonus_fim).getTime()).toBe(new Date(w.rows[0].bonus_fim).getTime());
    } finally { delete process.env.WA_ESSENCIAL_14D_LIGADO; }
  });

  test('15 dias: duas concessoes ao mesmo tempo viram uma', async () => {
    const agora = new Date();
    const r = await Promise.all([waEssencial.concederUma(pool, ID.concorrente, agora), waEssencial.concederUma(pool, ID.concorrente, agora)]);
    expect(r.filter(Boolean)).toHaveLength(1);
    const w = await q('SELECT COUNT(*)::int AS n FROM wa_essencial WHERE company_id = $1 AND bonus_inicio IS NOT NULL', [ID.concorrente]);
    expect(w.rows[0].n).toBe(1);
  });

  test('o webhook da Asaas chama o gancho DEPOIS de responder, sem await e dentro de try/catch', () => {
    const fonte = fs.readFileSync(path.join(__dirname, '../src/routes/webhookAsaas.js'), 'utf8');
    const iResp = fonte.indexOf('res.status(200).json(corpo);');
    const iGancho = fonte.indexOf('aoConfirmarPagamento', iResp);
    expect(iResp).toBeGreaterThan(-1);
    expect(iGancho).toBeGreaterThan(iResp);
    const trecho = fonte.slice(iResp, iGancho + 200);
    expect(trecho).toMatch(/setImmediate\(/);
    expect(trecho).toMatch(/try \{/);
    expect(trecho).not.toMatch(/await[^\n]*aoConfirmarPagamento/);
  });
});

// ── 7. Dojo e equipe inalterados ─────────────────────────────
describe('7. dojo e conta da equipe nao mudam de comportamento', () => {
  test('a mensalidade do dojo continua saindo por modelo, sem saldo e sem freio', async () => {
    const e = await waOutbox.enqueue({
      companyId: ID.dojo, toPhone: '5511977774444', kind: 'template', templateName: 'tpl_x', sourceType: 'dojo_mensalidade', sourceId: 'dj-1',
    });
    expect(e.queued).toBe(true);
    const l = await q('SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = $2', [ID.dojo, 'consumo']);
    expect(l.rows[0].n).toBe(0);
  });

  test('o dojo segue com a franquia da vertical (reserva por saldo funciona)', async () => {
    const s = await waSaldo.getSaldos(ID.dojo);
    expect(s.plano).toEqual({ renova: true, origem: 'vertical' });
    expect(await waSaldo.reservarAvulso({ companyId: ID.dojo, bucket: 'avisos', refKey: `dj:${uuid()}` })).toMatchObject({ ok: true, fonte: 'franquia' });
  });

  test('a propria Aura (AURA_COMPANY_ID) e liberada e nao freia', async () => {
    process.env.AURA_COMPANY_ID = ID.ctSemFone;
    try {
      expect(await waSaldo.pagoLiberado(ID.ctSemFone)).toBe(true);
      expect(await waSaldo.lerLiberacao(ID.ctSemFone)).toMatchObject({ liberado: true, fase: 'plano', pago_liberado: true });
    } finally { delete process.env.AURA_COMPANY_ID; }
  });
});
