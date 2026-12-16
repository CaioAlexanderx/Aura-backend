// ============================================================
// AURA. — Atendentes do WhatsApp da loja (E6, 29/11/2026) — Postgres real.
//
// Cada teste prova uma regra do contrato e falharia sem ela. Nada e enviado a ninguem: a Meta e mockada
// (graphPost, sendText, upload da midia) e o aviso pessoal e o Web Push mockado. Cobre:
//   quem tem acesso ao hub (dono, membro sem restricao, clientes/agentes; sem financeiro, inativo) e `atendentes`;
//   loja com 1 pessoa (donos null, filtro ignorado); quem responde vira dono em cada tipo de envio (texto pela fila,
//   produto, Pix, link, foto, documento) com o autor na thread; eco do celular e Aura/Aurinha nao mudam o dono;
//   aviso a quem estava com a conversa: uma vez por troca, nunca a si, nunca sem acesso; passar-para-mim repetido;
//   filtros e contagens (so nao resolvidas do WhatsApp); dono legado sem assigned_em; duas pessoas ao mesmo tempo.
//
// Colunas wa_* de companies e wa_messages nascem fora do schema do CI: o teste cria (IF NOT EXISTS).
// ============================================================
'use strict';

process.env.WA_VERIFY_TOKEN = 'verify-atend';
process.env.WA_APP_SECRET = 'secret-test-atend';

jest.mock('../src/services/whatsapp', () => ({
  sendTemplate: jest.fn(async () => ({ messages: [{ id: `wamid.TPL${Math.random()}` }] })),
  sendText: jest.fn(async () => ({ messages: [{ id: `wamid.TXT${Math.random()}` }] })),
  graphPost: jest.fn(async () => ({ messages: [{ id: `wamid.G${Math.random()}` }] })),
  graphError: jest.fn((d) => new Error(JSON.stringify(d))),
}));
jest.mock('../src/services/hubWhatsappMidia', () => ({
  ...jest.requireActual('../src/services/hubWhatsappMidia'),
  subirParaMeta: jest.fn(async () => 'MEDIA1'),
  guardar: jest.fn(async () => null),
}));
jest.mock('../src/services/webPush', () => ({
  ...jest.requireActual('../src/services/webPush'),
  notifyCompany: jest.fn(async () => ({ enviados: 1, removidos: 0, falhas: 0 })),
}));

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(120000);

const NOMES = ['loja', 'solo', 'filtros', 'outra', 'dojo'];
const ID = { dono: uuid(), soloDono: uuid(), julia: uuid(), marcos: uuid(), bia: uuid(), inativo: uuid(), outraDona: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const USUARIOS = [ID.dono, ID.soloDono, ID.julia, ID.marcos, ID.bia, ID.inativo, ID.outraDona];
const PN = (n) => `PN-ATEND-${ID[n].slice(0, 8)}`;
const hub = (loja) => `/companies/${ID[loja]}/hub`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let pool; let app; let wa; let waOutbox; let webPush; let hubWhatsapp; let seq = 0;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const esperar = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return fn(); };
const como = (user) => ({ 'x-user': ID[user] });

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_respostas_mes WHERE company_id = ANY($1)',
    'DELETE FROM company_notification_prefs WHERE company_id = ANY($1)',
    'DELETE FROM hub_agent_events WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_messages WHERE company_id = ANY($1)',
    'DELETE FROM products WHERE company_id = ANY($1)',
    'DELETE FROM customers WHERE company_id = ANY($1)',
    'DELETE FROM digital_channel_config WHERE company_id = ANY($1)',
    'DELETE FROM company_members WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [USUARIOS]); } catch (_) { /* idem */ }
}

async function conversa(loja, { dono = null, desde = null, status = 'humano', canal = 'whatsapp', aguardando = false, clienteId = null, nome = 'Ana Cliente' } = {}) {
  seq += 1;
  return (await um(
    `INSERT INTO hub_conversations (company_id, channel, external_id, customer_name, customer_id, status, assigned_user_id, assigned_em,
                                    last_inbound_at, last_message_at, aguardando_resposta_desde)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() - interval '1 hour', NOW() - interval '1 hour', $9) RETURNING id`,
    [ID[loja], canal, `55119${String(30000000 + seq)}`, nome, clienteId, status, dono ? ID[dono] : null, desde,
      aguardando ? new Date(Date.now() - 12 * 60000) : null])).id;
}
const lerConversa = (id) => um('SELECT * FROM hub_conversations WHERE id = $1', [id]);
const mensagens = (id) => q('SELECT * FROM hub_messages WHERE conversation_id = $1 AND direction = $2 ORDER BY created_at', [id, 'outbound']).then((r) => r.rows);
const despachar = () => waOutbox.processBatch(500);
const avisos = () => webPush.notifyCompany.mock.calls.filter((c) => c[1] && c[1].type === 'loja_wa_conversa_passou');
const esperarAvisos = (n) => esperar(() => (avisos().length >= n ? true : null));
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

async function criarLoja(chave, dono) {
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token)
     VALUES ($1, $2, $3, $3, 'negocio', 'active', '2100-01-01', 'sub_x', $4, 'tok')`,
    [ID[chave], dono, `Loja ${chave}`, PN(chave)]
  );
  await q(`INSERT INTO digital_channel_config (company_id, pix_key, pix_key_type, slug, is_published) VALUES ($1, 'pix@example.test', 'EMAIL', $2, true)`,
    [ID[chave], `loja-${chave}-${ID[chave].slice(0, 6)}`]);
}
const membro = (loja, user, { permissions = {}, role = 'member', ativo = true, status = 'active' } = {}) => q(
  `INSERT INTO company_members (company_id, user_id, role_label, permissions, is_active, status) VALUES ($1, $2, $3, $4, $5, $6)`,
  [ID[loja], ID[user], role, JSON.stringify(permissions), ativo, status]);

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 12 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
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

  wa = require('../src/services/whatsapp');
  waOutbox = require('../src/services/waOutbox');
  webPush = require('../src/services/webPush');
  hubWhatsapp = require('../src/services/hubWhatsapp');

  await limpar();
  const usuario = (id, nome) => q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`, [id, `fixture-${id}@example.test`, nome]);
  await usuario(ID.dono, 'Dora Dona');
  await usuario(ID.soloDono, 'Solo Dona');
  await usuario(ID.julia, 'Júlia Souza');
  await usuario(ID.marcos, 'Marcos Lima');
  await usuario(ID.bia, 'Bia Financeiro');
  await usuario(ID.inativo, 'Inativo Antigo');
  await usuario(ID.outraDona, 'Outra Dona');
  await criarLoja('loja', ID.dono);
  await criarLoja('filtros', ID.dono);
  await criarLoja('solo', ID.soloDono);
  await criarLoja('outra', ID.outraDona);
  await criarLoja('dojo', ID.dono);
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1`, [ID.dojo]);
  await membro('dojo', 'julia', { permissions: { clientes: true } });
  await membro('dojo', 'marcos', { permissions: { agentes: true } });
  for (const l of ['loja', 'filtros']) {
    await membro(l, 'julia', { permissions: { clientes: true } });
    await membro(l, 'marcos', { permissions: { agentes: true } });
    await membro(l, 'bia', { permissions: { financeiro: true } });
    await membro(l, 'inativo', { permissions: { clientes: true }, ativo: false });
  }

  app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/companies/:id/hub', (req, _res, next) => { req.user = { id: req.headers['x-user'] || ID.dono }; next(); }, require('../src/routes/hubSocial'));
});

afterAll(async () => {
  if (!pool) return;
  await pausa(300);
  await limpar();
  await pool.end();
});

// A midia sobe pela propria funcao do modulo (nao pelo mock acima): fetch falso, nada vai a Meta de verdade.
const fetchOriginal = global.fetch;
beforeAll(() => { global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ id: 'MEDIA1' }) })); });
afterAll(() => { global.fetch = fetchOriginal; });

beforeEach(() => { jest.clearAllMocks(); });

// ── quem tem acesso ──────────────────────────────────────────
describe('atendentes da loja', () => {
  it('conta dono, membro sem restricao e quem tem clientes ou agentes; financeiro e inativo ficam de fora', async () => {
    await conversa('loja');
    const r = await request(app).get(`${hub('loja')}/conversations`);
    expect(r.status).toBe(200);
    expect(r.body.atendentes).toBe(3); // Dora (dono), Júlia (clientes), Marcos (agentes)
    expect(r.body.donos).toMatchObject({ minhas: 0 });
  });

  it('um membro com papel de dono (role_label owner) tambem conta, mesmo sem chaves de permissao', async () => {
    const gerente = uuid();
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Gerente Livre')`, [gerente, `g-${gerente}@example.test`]);
    USUARIOS.push(gerente);
    await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, is_active, status) VALUES ($1, $2, 'owner', '{}', true, 'active')`, [ID.outra, gerente]);
    await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, is_active, status) VALUES ($1, $2, 'member', '{"financeiro":true}', true, 'active')`, [ID.outra, ID.bia]);
    const r = await request(app).get(`${hub('outra')}/conversations`);
    expect(r.body.atendentes).toBe(2); // a dona e o co-dono; a Bia (so financeiro) nao
  });

  it('loja com UMA pessoa: atendentes 1, donos null e o filtro de dono e ignorado', async () => {
    const a = await conversa('solo', { dono: null });
    const r = await request(app).get(`${hub('solo')}/conversations?dono=minhas`).set('x-user', ID.soloDono);
    expect(r.body.atendentes).toBe(1);
    expect(r.body.donos).toBeNull();
    expect(r.body.conversations.map((c) => c.id)).toContain(a); // "minhas" teria escondido a conversa sem dono
  });
});

// ── quem responde fica com a conversa ────────────────────────
describe('quem responde vira dono', () => {
  it('texto pela fila: dono, assigned_em, autor na fila e na thread (so depois do despacho)', async () => {
    const c = await conversa('loja');
    const r = await request(app).post(`${hub('loja')}/conversations/${c}/reply`).set(como('julia')).send({ text: 'Oi, Ana! Já separei sua peça.' });
    expect(r.status).toBe(200);
    const conv = await lerConversa(c);
    expect(conv.assigned_user_id).toBe(ID.julia);
    expect(conv.assigned_em).not.toBeNull();
    expect((await um('SELECT hub_user_id FROM wa_outbox WHERE hub_conversation_id = $1', [c])).hub_user_id).toBe(ID.julia);

    await despachar();
    const msg = await esperar(async () => (await mensagens(c))[0]);
    expect(msg.sent_by_user_id).toBe(ID.julia);

    const t = await request(app).get(`${hub('loja')}/conversations/${c}/messages`).set(como('marcos'));
    const saida = t.body.messages.find((m) => m.direction === 'outbound');
    expect(saida).toMatchObject({ autor_nome: 'Júlia', autor_origem: 'painel', autor_voce: false });
    const minha = await request(app).get(`${hub('loja')}/conversations/${c}/messages`).set(como('julia'));
    expect(minha.body.messages.find((m) => m.direction === 'outbound').autor_voce).toBe(true);
    expect(t.body.conversation).toMatchObject({ assigned_user_id: ID.julia, assigned_user_name: 'Júlia' });
    expect(t.body.conversation.assigned_em).not.toBeNull();
  });

  it.each([
    ['produto', async (c) => {
      const p = await um(`INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, 'Saia Lume', 189.9, 3) RETURNING id`, [ID.loja]);
      return request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'produto', product_id: p.id });
    }],
    ['pix', (c) => request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'pix', amount: 50 })],
    ['link da loja', (c) => request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' })],
    ['foto', (c) => request(app).post(`${hub('loja')}/conversations/${c}/midia`).set(como('marcos')).send({ kind: 'foto', mime: 'image/png', data: PNG.toString('base64') })],
  ])('%s: quem mandou fica com a conversa e a mensagem leva o autor', async (_nome, enviar) => {
    const c = await conversa('loja', { dono: 'julia' });
    const r = await enviar(c);
    expect(r.status).toBe(200);
    const conv = await lerConversa(c);
    expect(conv.assigned_user_id).toBe(ID.marcos);
    const msg = (await mensagens(c))[0];
    expect(msg.sent_by_user_id).toBe(ID.marcos);
  });

  it('o envio RECUSADO (janela fechada) nao muda o dono', async () => {
    const c = await conversa('loja', { dono: 'julia' });
    await q(`UPDATE hub_conversations SET last_inbound_at = NOW() - interval '30 hours' WHERE id = $1`, [c]);
    const r = await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' });
    expect(r.status).toBe(422);
    expect((await lerConversa(c)).assigned_user_id).toBe(ID.julia);
    expect(webPush.notifyCompany).not.toHaveBeenCalled();
  });

  it('o eco do celular da loja NAO muda o dono nem ganha autor', async () => {
    const c = await conversa('loja', { dono: 'julia', desde: new Date(Date.now() - 3600000) });
    const fone = (await lerConversa(c)).external_id;
    const r = await hubWhatsapp.registrarEcho({ companyId: ID.loja }, { id: `wamid.ECO${seq}`, to: fone, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'respondi pelo celular' } });
    expect(r.ok).toBe(true);
    const conv = await lerConversa(c);
    expect(conv.assigned_user_id).toBe(ID.julia);
    const msg = (await mensagens(c))[0];
    expect(msg.sent_by_user_id).toBeNull();
    const t = await request(app).get(`${hub('loja')}/conversations/${c}/messages`);
    expect(t.body.messages.find((m) => m.direction === 'outbound')).toMatchObject({ autor_origem: 'celular', autor_nome: null });
    expect(webPush.notifyCompany).not.toHaveBeenCalled();
  });

  it('a Aurinha (e a resposta da Aura) saem sem autor e nao mudam o dono', async () => {
    const c = await conversa('loja', { dono: 'julia', status: 'ia' });
    const fone = (await lerConversa(c)).external_id;
    const enq = await waOutbox.enqueueHub({ companyId: ID.loja, conversationId: c, toPhone: fone, textBody: 'Oi! Aqui é a Aurinha.', sourceType: 'aurinha', lastInboundAt: new Date() });
    expect(enq.queued).toBe(true);
    await despachar();
    const msg = await esperar(async () => (await mensagens(c))[0]);
    expect(msg.sent_by_user_id).toBeNull();
    expect((await lerConversa(c)).assigned_user_id).toBe(ID.julia);
    const t = await request(app).get(`${hub('loja')}/conversations/${c}/messages`);
    expect(t.body.messages.find((m) => m.direction === 'outbound')).toMatchObject({ autor_origem: null, autor_nome: null });
  });

  it('mensagem ANTIGA (sem autor) continua como hoje: sem nome e sem origem', async () => {
    const c = await conversa('loja', { dono: 'julia' });
    await q(`INSERT INTO hub_messages (company_id, conversation_id, channel, direction, author, content, metadata)
             VALUES ($1, $2, 'whatsapp', 'outbound', 'humano', 'antiga', '{"source_type":"humano"}')`, [ID.loja, c]);
    const t = await request(app).get(`${hub('loja')}/conversations/${c}/messages`);
    expect(t.body.messages.find((m) => m.content === 'antiga')).toMatchObject({ autor_origem: null, autor_nome: null });
  });

  it('dono LEGADO (sem assigned_em): ele mesmo responde e nada muda; outra pessoa responde e assigned_em nasce', async () => {
    const c = await conversa('loja', { dono: 'julia', desde: null });
    await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('julia')).send({ type: 'link_loja' });
    let conv = await lerConversa(c);
    expect(conv.assigned_user_id).toBe(ID.julia);
    expect(conv.assigned_em).toBeNull();
    expect(webPush.notifyCompany).not.toHaveBeenCalled();
    await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' });
    conv = await lerConversa(c);
    expect(conv.assigned_user_id).toBe(ID.marcos);
    expect(conv.assigned_em).not.toBeNull();
  });

  it('duas pessoas respondendo juntas: fica com a ultima e nenhuma mensagem se perde', async () => {
    const c = await conversa('loja');
    await Promise.all([
      request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('julia')).send({ type: 'link_loja' }),
      request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'pix' }),
    ]);
    const msgs = await mensagens(c);
    expect(msgs).toHaveLength(2);
    expect(msgs.map((m) => m.sent_by_user_id).sort()).toEqual([ID.julia, ID.marcos].sort());
    expect([ID.julia, ID.marcos]).toContain((await lerConversa(c)).assigned_user_id);
  });
});

// ── onde a E6 vale ───────────────────────────────────────────
describe('dono automatico so onde a E6 vale', () => {
  it('dojo com 2+ pessoas respondendo: assigned_user_id nao muda', async () => {
    const c = await conversa('dojo');
    await request(app).post(`${hub('dojo')}/conversations/${c}/send`).set(como('julia')).send({ type: 'link_loja' });
    await request(app).post(`${hub('dojo')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'pix' });
    expect((await lerConversa(c)).assigned_user_id).toBeNull();
    expect((await lerConversa(c)).assigned_em).toBeNull();
    const p = await request(app).post(`${hub('dojo')}/conversations/${c}/passar-para-mim`).set(como('julia'));
    expect(p.status).toBe(200);
    expect((await lerConversa(c)).assigned_user_id).toBeNull();
    expect(webPush.notifyCompany).not.toHaveBeenCalled();
  });

  it('loja solo (1 atendente): responder nao muda o dono', async () => {
    const c = await conversa('solo');
    await request(app).post(`${hub('solo')}/conversations/${c}/send`).set('x-user', ID.soloDono).send({ type: 'link_loja' });
    expect((await lerConversa(c)).assigned_user_id).toBeNull();
  });

  it('o convite da conversa fechada NAO muda o dono (mantem o autor na fila)', async () => {
    const hubWa = require('../src/services/hubWhatsapp');
    const c = await conversa('loja', { dono: 'julia' });
    await hubWa.marcarRespostaHumana(ID.loja, c, ID.marcos, { semDono: true });
    expect((await lerConversa(c)).assigned_user_id).toBe(ID.julia);
  });
});

describe('dono que perdeu o acesso vale como SEM dono', () => {
  it('lista, thread, filtros e donos tratam como sem ninguem', async () => {
    const c = await conversa('filtros', { dono: 'bia', desde: new Date() }); // Bia so tem financeiro
    const lista = await request(app).get(`${hub('filtros')}/conversations?dono=sem_ninguem`).set(como('julia'));
    const linha = lista.body.conversations.find((x) => x.id === c);
    expect(linha).toMatchObject({ assigned_user_id: null, assigned_user_name: null, assigned_em: null });
    const todas = await request(app).get(`${hub('filtros')}/conversations`).set(como('julia'));
    expect(todas.body.conversations.find((x) => x.id === c)).toMatchObject({ assigned_user_id: null, assigned_em: null });
    expect(todas.body.donos.sem_ninguem).toBeGreaterThanOrEqual(1);
    const t = await request(app).get(`${hub('filtros')}/conversations/${c}/messages`).set(como('julia'));
    expect(t.body.conversation).toMatchObject({ assigned_user_id: null, assigned_user_name: null, assigned_em: null });
    // e responder nao dispara aviso a quem nao tem acesso
    await request(app).post(`${hub('filtros')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' });
    await pausa(300);
    expect(avisos()).toHaveLength(0);
    await q('DELETE FROM hub_conversations WHERE id = $1', [c]);
  });
});

// ── aviso a quem estava com a conversa ───────────────────────
describe('aviso no sino (push pessoal) a quem estava com a conversa', () => {
  it('avisa SO a anterior, uma vez por troca, com o texto do contrato', async () => {
    const c = await conversa('loja', { dono: 'julia', nome: 'Ana Cliente' });
    await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' });
    await esperarAvisos(1);
    expect(avisos()).toHaveLength(1);
    const [companyId, aviso, opts] = avisos()[0];
    expect(companyId).toBe(ID.loja);
    expect(opts).toEqual({ userIds: [ID.julia] }); // so ela: nunca a loja toda
    expect(aviso.body).toBe('Marcos está com a conversa de Ana Cliente.');

    // Marcos continua respondendo: nao ha nova troca, nao ha novo aviso
    await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'pix' });
    await pausa(300);
    expect(avisos()).toHaveLength(1);

    // A Julia volta: nova troca, avisa o Marcos
    await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('julia')).send({ type: 'pix' });
    await esperarAvisos(2);
    expect(avisos()[1][2]).toEqual({ userIds: [ID.marcos] });
    expect(avisos()[1][1].body).toBe('Júlia está com a conversa de Ana Cliente.');
  });

  it('nunca avisa a si mesma (respondeu a propria conversa) nem quando a conversa era de ninguem', async () => {
    const minha = await conversa('loja', { dono: 'julia' });
    await request(app).post(`${hub('loja')}/conversations/${minha}/send`).set(como('julia')).send({ type: 'link_loja' });
    const livre = await conversa('loja');
    await request(app).post(`${hub('loja')}/conversations/${livre}/send`).set(como('julia')).send({ type: 'link_loja' });
    await pausa(400);
    expect(avisos()).toHaveLength(0);
  });

  it('so avisa quem ainda tem acesso: dono antigo sem permissao de clientes/agentes (ou removido) nao recebe', async () => {
    const c = await conversa('loja');
    await q('UPDATE hub_conversations SET assigned_user_id = $2 WHERE id = $1', [c, ID.bia]); // Bia so tem financeiro
    await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' });
    const c2 = await conversa('loja');
    await q('UPDATE hub_conversations SET assigned_user_id = $2 WHERE id = $1', [c2, ID.inativo]); // membro desativado
    await request(app).post(`${hub('loja')}/conversations/${c2}/send`).set(como('marcos')).send({ type: 'link_loja' });
    await pausa(400);
    expect(avisos()).toHaveLength(0);
    expect((await lerConversa(c)).assigned_user_id).toBe(ID.marcos); // a conversa mudou de dono do mesmo jeito
  });

  it('o aviso respeita o interruptor da loja (preferencia desligada = ninguem recebe)', async () => {
    const lojaEvents = require('../src/services/lojaEvents');
    await q(`INSERT INTO company_notification_prefs (company_id, event_type, enabled) VALUES ($1, 'loja_wa_conversa_passou', false)`, [ID.loja]);
    lojaEvents._resetCaches();
    try {
      const c = await conversa('loja', { dono: 'julia' });
      await request(app).post(`${hub('loja')}/conversations/${c}/send`).set(como('marcos')).send({ type: 'link_loja' });
      await pausa(400);
      expect(avisos()).toHaveLength(0);
      expect((await lerConversa(c)).assigned_user_id).toBe(ID.marcos);
    } finally {
      await q(`DELETE FROM company_notification_prefs WHERE company_id = $1`, [ID.loja]);
      lojaEvents._resetCaches();
    }
  });
});

// ── passar para mim ──────────────────────────────────────────
describe('POST /conversations/:id/passar-para-mim', () => {
  it('passa a conversa, avisa a anterior UMA vez e repetir e idempotente', async () => {
    const c = await conversa('loja', { dono: 'julia', nome: 'Beatriz' });
    const a = await request(app).post(`${hub('loja')}/conversations/${c}/passar-para-mim`).set(como('marcos'));
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ ok: true, mudou: true, assigned_user_id: ID.marcos, assigned_user_name: 'Marcos' });
    expect(a.body.assigned_em).not.toBeNull();
    await esperarAvisos(1);

    const b = await request(app).post(`${hub('loja')}/conversations/${c}/passar-para-mim`).set(como('marcos'));
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ ok: true, mudou: false, assigned_user_id: ID.marcos });
    expect(new Date(b.body.assigned_em).getTime()).toBe(new Date(a.body.assigned_em).getTime()); // o "desde" nao anda
    await pausa(300);
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0][1].body).toBe('Marcos está com a conversa de Beatriz.');
  });

  it('conversa de outra loja e 404; conversa que nao e do WhatsApp e 400; nao mexe em nada', async () => {
    const dela = await conversa('outra');
    const r404 = await request(app).post(`${hub('loja')}/conversations/${dela}/passar-para-mim`).set(como('marcos'));
    expect(r404.status).toBe(404);
    expect((await lerConversa(dela)).assigned_user_id).toBeNull();
    const ig = await conversa('loja', { canal: 'instagram' });
    expect((await request(app).post(`${hub('loja')}/conversations/${ig}/passar-para-mim`).set(como('marcos'))).status).toBe(400);
    expect((await lerConversa(ig)).assigned_user_id).toBeNull();
    expect((await request(app).post(`${hub('loja')}/conversations/nao-e-uuid/passar-para-mim`).set(como('marcos'))).status).toBe(404);
  });
});

// ── filtros e contagens ──────────────────────────────────────
describe('filtros e contagens da lista', () => {
  let A; let B; let C; let D; let E; let F; let IG;
  beforeAll(async () => {
    A = await conversa('filtros', { dono: 'julia', desde: new Date() });
    B = await conversa('filtros', { dono: 'julia' });
    C = await conversa('filtros', { dono: 'marcos' });
    D = await conversa('filtros', { aguardando: true, status: 'precisa_humano' });
    E = await conversa('filtros', { status: 'resolvida' });            // sem dono, resolvida
    F = await conversa('filtros', { dono: 'julia', status: 'resolvida' });
    IG = await conversa('filtros', { canal: 'instagram' });            // outro canal: fora das contagens
  });
  const ids = (r) => r.body.conversations.map((c) => c.id).sort();

  it('Minhas, Sem ninguem e as contagens (so nao resolvidas do WhatsApp), por pessoa', async () => {
    const julia = await request(app).get(`${hub('filtros')}/conversations`).set(como('julia'));
    expect(julia.body.atendentes).toBe(3);
    expect(julia.body.donos).toEqual({ todas: 4, minhas: 2, sem_ninguem: 1 }); // A B C D; F e E resolvidas; IG fora
    const marcos = await request(app).get(`${hub('filtros')}/conversations`).set(como('marcos'));
    expect(marcos.body.donos).toEqual({ todas: 4, minhas: 1, sem_ninguem: 1 });

    expect(ids(await request(app).get(`${hub('filtros')}/conversations?dono=minhas`).set(como('julia')))).toEqual([A, B].sort());
    expect(ids(await request(app).get(`${hub('filtros')}/conversations?dono=minhas`).set(como('marcos')))).toEqual([C]);
    expect(ids(await request(app).get(`${hub('filtros')}/conversations?dono=sem_ninguem`).set(como('julia')))).toEqual([D]);
  });

  it('a lista traz assigned_em, o nome do dono e desde quando a cliente espera', async () => {
    const r = await request(app).get(`${hub('filtros')}/conversations`).set(como('julia'));
    const lA = r.body.conversations.find((c) => c.id === A);
    const lD = r.body.conversations.find((c) => c.id === D);
    expect(lA).toMatchObject({ assigned_user_id: ID.julia, assigned_user_name: 'Júlia' });
    expect(lA.assigned_em).not.toBeNull();
    expect(r.body.conversations.find((c) => c.id === B).assigned_em).toBeNull(); // dono legado
    expect(lD.assigned_user_id).toBeNull();
    expect(new Date(lD.aguardando_resposta_desde).getTime()).toBeLessThan(Date.now() - 10 * 60000);
    expect(lD.para_responder).toBe(true);
  });

  it('valor de filtro desconhecido nao filtra nada (os de hoje continuam funcionando)', async () => {
    const r = await request(app).get(`${hub('filtros')}/conversations?dono=qualquer`).set(como('julia'));
    expect(ids(r)).toEqual([A, B, C, D, E, F, IG].sort());
    const res = await request(app).get(`${hub('filtros')}/conversations?status=resolvida`).set(como('julia'));
    expect(ids(res)).toEqual([E, F].sort());
  });

  it('com 2 atendentes o filtro vale; com menos, so o conjunto inteiro (atendentes 2)', async () => {
    await q(`UPDATE company_members SET is_active = false WHERE company_id = $1 AND user_id = $2`, [ID.filtros, ID.marcos]);
    try {
      const r = await request(app).get(`${hub('filtros')}/conversations?dono=minhas`).set(como('julia'));
      expect(r.body.atendentes).toBe(2); // Dora e Julia
      expect(ids(r)).toEqual([A, B].sort());
    } finally {
      await q(`UPDATE company_members SET is_active = true WHERE company_id = $1 AND user_id = $2`, [ID.filtros, ID.marcos]);
    }
    await q(`UPDATE company_members SET is_active = false WHERE company_id = $1 AND user_id IN ($2, $3)`, [ID.filtros, ID.marcos, ID.julia]);
    try {
      const r = await request(app).get(`${hub('filtros')}/conversations?dono=minhas`).set(como('julia'));
      expect(r.body.atendentes).toBe(1);
      expect(r.body.donos).toBeNull();
      expect(ids(r)).toEqual([A, B, C, D, E, F, IG].sort());
    } finally {
      await q(`UPDATE company_members SET is_active = true WHERE company_id = $1`, [ID.filtros]);
      await q(`UPDATE company_members SET is_active = false WHERE company_id = $1 AND user_id = $2`, [ID.filtros, ID.inativo]);
    }
  });
});
