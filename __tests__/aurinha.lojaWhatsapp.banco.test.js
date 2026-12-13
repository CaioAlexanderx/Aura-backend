// ============================================================
// AURA — Aurinha no WhatsApp das LOJAS, ponta a ponta (Postgres real, 10/12/2026)
//
// Webhook de verdade (assinado) → conversa no hub → Aurinha (modelo
// mockado) → resposta na fila do WhatsApp (wa_outbox, origem aurinha).
//   1. loja no piloto com o interruptor ligado: conversa nasce 'ia' e a
//      resposta da Aurinha entra na fila para o telefone da cliente
//   2. loja fora do piloto: conversa "precisa de você", modelo nem é chamado
//   3. escalada: a conversa vai para a lojista e o acolhimento sai
//   4. job por minuto: pega a pendência da loja quando o relógio libera
// ============================================================
'use strict';

process.env.WA_VERIFY_TOKEN = 'verify-aurinha-loja';
process.env.WA_APP_SECRET = 'secret-aurinha-loja';

jest.mock('../src/services/whatsapp', () => ({
  sendTemplate: jest.fn(async () => ({ messages: [{ id: 'wamid.T' }] })),
  sendText: jest.fn(async () => ({ messages: [{ id: 'wamid.X' }] })),
}));
jest.mock('../src/services/hubWhatsappMidia', () => ({ midiaDaMensagem: () => false, guardarRecebida: async () => null }));
jest.mock('../src/services/claudeClient', () => ({ callClaude: jest.fn() }));
jest.mock('../src/services/appNotifications', () => ({ notifyCompany: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(90000);

const NOMES = ['piloto', 'fora', 'escala', 'job'];
const ID = { dono: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const PN = (n) => `PN-AURL-${ID[n].slice(0, 8)}`;
const FONE = (n) => `55119${String(30000000 + n)}`;

let pool; let webhookApp; let callClaude; let hubWhatsapp; let seq = 0;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const esperar = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return fn(); };

const ENV = ['WA_HUB_LOJAS_LIGADO', 'AURINHA_LOJAS_LIBERADAS', 'AURINHA_WA_LIBERADA', 'AURA_COMPANY_ID', 'WA_SALDO_ATIVO', 'WA_RESPOSTAS_AURA_LIBERADA'];
const envAntes = {};

async function limpar() {
  for (const sql of [
    'DELETE FROM hub_agent_events WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_messages WHERE company_id = ANY($1)',
    'DELETE FROM hub_agent_settings WHERE company_id = ANY($1)',
    'DELETE FROM digital_channel_config WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = $1', [ID.dono]); } catch (_) { /* idem */ }
}

const assinar = (body) => `sha256=${crypto.createHmac('sha256', 'secret-aurinha-loja').update(JSON.stringify(body)).digest('hex')}`;
async function chegar(chave, fone, texto) {
  const body = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA-AURL', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: PN(chave), display_phone_number: '5511900000000' },
      contacts: [{ wa_id: fone, profile: { name: 'Cliente Teste' } }],
      messages: [{ from: fone, id: `wamid.AURL${++seq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: texto } }],
    } }] }],
  };
  const res = await request(webhookApp).post('/webhooks/whatsapp').set('x-hub-signature-256', assinar(body))
    .set('content-type', 'application/json').send(JSON.stringify(body));
  expect(res.status).toBe(200);
}

const respostaDoModelo = (json) => ({
  stopReason: 'end_turn', content: [], toolUses: [], text: JSON.stringify(json),
  inputTokens: 1, outputTokens: 1, model: 'test-model',
});
const filaDaAurinha = (chave) => q(
  `SELECT o.*, c.status AS conv_status FROM wa_outbox o JOIN hub_conversations c ON c.id = o.hub_conversation_id
    WHERE o.company_id = $1 AND o.source_type = 'aurinha'`, [ID[chave]]).then((r) => r.rows);

beforeAll(async () => {
  for (const k of ENV) envAntes[k] = process.env[k];
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  delete process.env.AURA_COMPANY_ID;
  delete process.env.AURINHA_WA_LIBERADA;
  delete process.env.WA_SALDO_ATIVO;
  delete process.env.WA_RESPOSTAS_AURA_LIBERADA;
  process.env.WA_HUB_LOJAS_LIGADO = '1';
  process.env.AURINHA_LOJAS_LIBERADAS = [ID.piloto, ID.escala, ID.job].join(',');

  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_waba_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_number_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_display VARCHAR(20)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_access_token TEXT');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_connected_at TIMESTAMPTZ');
  await q('ALTER TABLE digital_channel_config ADD COLUMN IF NOT EXISTS slug text');
  await q(`CREATE TABLE IF NOT EXISTS wa_messages (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    direction VARCHAR(10) NOT NULL DEFAULT 'outbound',
    wa_message_id VARCHAR(100), to_phone VARCHAR(20), from_phone VARCHAR(20),
    template_name VARCHAR(100), content TEXT, status VARCHAR(20) DEFAULT 'sent',
    error_message TEXT, metadata JSONB, created_at TIMESTAMPTZ DEFAULT NOW())`);

  ({ callClaude } = require('../src/services/claudeClient'));
  hubWhatsapp = require('../src/services/hubWhatsapp');

  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES ($1, $2, 'x', 'Fixture Aurinha Loja', false)`,
    [ID.dono, `fixture-${ID.dono}@example.test`]);
  for (const n of NOMES) {
    await q(
      `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token)
       VALUES ($1, $2, $3, $3, 'negocio', 'active', '2100-01-01', 'sub_x', $4, 'tok')`,
      [ID[n], ID.dono, `Loja ${n}`, PN(n)]
    );
    // Interruptor da loja ligado em todas; só o piloto decide. Espera de 0 min: o relógio libera na hora.
    await q(`INSERT INTO hub_agent_settings (company_id, enabled, approval_mode) VALUES ($1, true, true)`, [ID[n]]);
    await q(`UPDATE hub_agent_settings SET plantao = '{"espera_minutos": 0}'::jsonb WHERE company_id = $1`, [ID[n]]);
  }
  // O job: de dia a Aurinha espera 15 min (o padrão); o teste vence o prazo pelo relógio.
  await q(`UPDATE hub_agent_settings SET plantao = '{"noite_inicio": "23:59", "noite_fim": "00:00", "espera_minutos": 15}'::jsonb WHERE company_id = $1`, [ID.job]);

  webhookApp = express();
  webhookApp.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  webhookApp.use('/webhooks/whatsapp', require('../src/routes/webhookWhatsapp'));
});

afterAll(async () => {
  for (const k of ENV) { if (envAntes[k] === undefined) delete process.env[k]; else process.env[k] = envAntes[k]; }
  if (!pool) return;
  await new Promise((r) => setTimeout(r, 300));
  await limpar();
  await pool.end();
});

beforeEach(() => { callClaude.mockReset(); });

test('1. loja no piloto: conversa ia e a resposta da Aurinha entra na fila do WhatsApp', async () => {
  callClaude.mockResolvedValueOnce(respostaDoModelo({ resposta: 'Oi! Temos sim, no P, M e G.', categoria: 'produto', escalar: false }));
  await chegar('piloto', FONE(1), 'tem a blusa canelada?');
  const fila = await esperar(async () => { const r = await filaDaAurinha('piloto'); return r.length ? r : null; });
  expect(fila).toHaveLength(1);
  expect(fila[0].text_body).toBe('Oi! Temos sim, no P, M e G.');
  expect(fila[0].to_phone).toBe(FONE(1));
  expect(fila[0].status).toBe('pending');
  expect(fila[0].conv_status).toBe('ia');
  const { system } = callClaude.mock.calls[0][0];
  expect(system).toContain('Loja piloto');
  expect(system).toContain('no WhatsApp');
  const conv = await um('SELECT aguardando_resposta_desde FROM hub_conversations WHERE company_id = $1', [ID.piloto]);
  expect(conv.aguardando_resposta_desde).toBeNull();
});

test('2. loja fora do piloto: "precisa de você", sem chamar o modelo', async () => {
  await chegar('fora', FONE(2), 'tem a blusa canelada?');
  const conv = await esperar(() => um('SELECT status FROM hub_conversations WHERE company_id = $1', [ID.fora]));
  expect(conv.status).toBe('precisa_humano');
  await new Promise((r) => setTimeout(r, 400));
  expect(callClaude).not.toHaveBeenCalled();
  expect(await filaDaAurinha('fora')).toHaveLength(0);
});

test('3. escalada: a conversa vai para a lojista e o acolhimento sai', async () => {
  callClaude.mockResolvedValueOnce(respostaDoModelo({
    resposta: 'Sinto muito! Já chamei a equipe da loja.', categoria: 'reclamacao', escalar: { motivo: 'defeito na peça' },
  }));
  await chegar('escala', FONE(3), 'a blusa veio rasgada!!');
  const fila = await esperar(async () => { const r = await filaDaAurinha('escala'); return r.length ? r : null; });
  expect(fila[0].text_body).toBe('Sinto muito! Já chamei a equipe da loja.');
  const conv = await um('SELECT status, handoff_reason FROM hub_conversations WHERE company_id = $1', [ID.escala]);
  expect(conv.status).toBe('precisa_humano');
  expect(conv.handoff_reason).toBe('defeito na peça');
});

test('4. job por minuto: de dia espera 15 min pela lojista e depois a Aurinha entra', async () => {
  await chegar('job', FONE(4), 'qual o horário de vocês?');
  const conv = await esperar(() => um('SELECT id, aguardando_resposta_desde FROM hub_conversations WHERE company_id = $1', [ID.job]));
  expect(conv.aguardando_resposta_desde).not.toBeNull();
  await new Promise((r) => setTimeout(r, 300));
  expect(callClaude).not.toHaveBeenCalled();

  callClaude.mockResolvedValueOnce(respostaDoModelo({ resposta: 'Abrimos das 9h às 18h!', categoria: 'outro', escalar: false }));
  const r = await hubWhatsapp.processarPendentes({ agora: new Date(Date.now() + 16 * 60000) });
  expect(r.respondidas).toBeGreaterThanOrEqual(1);
  const fila = await filaDaAurinha('job');
  expect(fila).toHaveLength(1);
  expect(fila[0].text_body).toBe('Abrimos das 9h às 18h!');
});
