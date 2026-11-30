// ============================================================
// AURA. — Respostas da Aura no WhatsApp da loja (E4, 29/11/2026) — Postgres real.
//
// Cada teste prova uma regra do contrato e falharia sem ela. Nada e enviado a ninguem: a Meta e mockada
// (sendText da fila, graphPost + upload da imagem). Cobre:
//   nasce desligada; config (GET/PUT, 422 sem Pix/horario, dojo 403, sem WhatsApp 403); parcelas, Pix (aceite em 29
//   e 31 min, "ok" x "ok obrigada", o mesmo codigo do botao), comprovante (imagem, venda cancelada, 60 dias), horario;
//   5 por dia (Sao Paulo); 10 min da lojista (a Aura e o eco do celular, e a Aura nao conta); identidade (sem
//   cadastro, dois cadastros, outra loja, 9o digito, nada vaza entre clientes); sem parcela, ledger, loja sem Pix;
//   reentrega e duas mensagens em paralelo; freio 980; opt-out; dojo, sem WhatsApp, precisa reconectar, mensagem
//   velha, conversa resolvida; despacho que recusa (opt-out, 980, lojista falou) devolve a conversa para
//   "Para responder"; o eco do proprio envio (texto e imagem) nao vira humano; o webhook (trava do servidor
//   desligada = nada acontece); o ponto de encaixe da E5.
//
// wa_messages e as colunas wa_* de companies nascem fora do schema do CI: o teste cria (IF NOT EXISTS).
// ============================================================
'use strict';

process.env.WA_VERIFY_TOKEN = 'verify-resp-aura';
process.env.WA_APP_SECRET = 'secret-test-resp-aura';

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: 'u' }; next(); },
  requireCompanyAccess: () => (req, _res, next) => next(),
  requirePlan: () => (req, _res, next) => next(),
  requireRole: () => (req, _res, next) => next(),
}));
let mockSeq = 0;
jest.mock('../src/services/whatsapp', () => ({
  sendTemplate: jest.fn(async () => ({ messages: [{ id: `wamid.TPL${++mockSeq}` }] })),
  sendText: jest.fn(async () => ({ messages: [{ id: `wamid.TXT${++mockSeq}` }] })),
  graphPost: jest.fn(async () => ({ messages: [{ id: `wamid.IMG${++mockSeq}` }] })),
  graphError: jest.fn((d) => new Error(JSON.stringify(d))),
}));
jest.mock('../src/services/hubWhatsappMidia', () => ({
  ...jest.requireActual('../src/services/hubWhatsappMidia'),
  subirParaMeta: jest.fn(async () => 'MEDIA1'),
  guardar: jest.fn(async () => null),
}));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(120000);

const R = require('../src/services/waFilaRegras');
const G = require('../src/services/waRespostasAuraRegras');
const HOJE = R.hojeBRT(new Date());

const NOMES = ['loja', 'semPix', 'outra', 'dojo', 'fechada', 'reconectar', 'web', 'webLigado', 'limite'];
const ID = { dono: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const PN = (n) => `PN-RESP-${ID[n].slice(0, 8)}`;

let pool; let app; let hubApp; let webhookApp; let respostas; let waOutbox; let wa; let midia; let hubWhatsapp; let codigoQr;
let comprovante; let collectionNotice; let seq = 0;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const FONE = (n) => `55119${String(20000000 + n)}`;        // 13 digitos, com o 9
const FONE_SEM_9 = (n) => `5511${String(20000000 + n)}`;   // 12 digitos, sem o 9
const esperar = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return fn(); };
const inicioDoDia = () => new Date(`${HOJE}T00:00:00-03:00`);
const seg = (d) => new Date(Math.floor(d.getTime() / 1000) * 1000);

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_respostas_mes WHERE company_id = ANY($1)',
    'DELETE FROM wa_respostas_aura WHERE company_id = ANY($1)',
    'DELETE FROM wa_respostas_aura_config WHERE company_id = ANY($1)',
    'DELETE FROM hub_agent_events WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM customer_credit_transactions WHERE company_id = ANY($1)',
    'DELETE FROM credit_installments WHERE company_id = ANY($1)',
    'DELETE FROM troca_returned_items WHERE troca_sale_id IN (SELECT id FROM sales WHERE company_id = ANY($1))',
    'DELETE FROM sale_payments WHERE company_id = ANY($1)',
    'DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE company_id = ANY($1))',
    'DELETE FROM sales WHERE company_id = ANY($1)',
    'DELETE FROM products WHERE company_id = ANY($1)',
    'DELETE FROM customers WHERE company_id = ANY($1)',
    'DELETE FROM digital_channel_config WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = $1', [ID.dono]); } catch (_) { /* idem */ }
}

// ── fixtures ────────────────────────────────────────────────
async function loja(chave, extra = {}) {
  const o = { plan: 'negocio', billing: 'active', sub: 'sub_x', ...extra };
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token)
     VALUES ($1, $2, $3, $3, $4, $5, '2100-01-01', $6, $7, 'tok')`,
    [ID[chave], ID.dono, `Loja ${chave}`, o.plan, o.billing, o.sub, PN(chave)]
  );
  if (o.vertical) await q('UPDATE companies SET vertical = $2, vertical_active = $2 WHERE id = $1', [ID[chave], o.vertical]);
}
const NOME = (chave) => `Loja ${chave}`;

const HORARIO = {
  seg: { open: '09:00', close: '18:00', closed: false }, ter: { open: '09:00', close: '18:00', closed: false },
  qua: { open: '09:00', close: '18:00', closed: false }, qui: { open: '09:00', close: '18:00', closed: false },
  sex: { open: '09:00', close: '18:00', closed: false }, sab: { open: '09:00', close: '13:00', closed: false },
  dom: { open: null, close: null, closed: true },
};
const TEXTO_HORARIO = (chave) => `Oi! A ${NOME(chave)} abre seg a sex, 9h às 18h; sáb, 9h às 13h; domingo fechado. Fica na Rua das Flores, 100.`;

async function ligar(chave, opcoes) {
  const o = { parcelas: false, pix: false, comprovante: false, horario: false, ...opcoes };
  await q(
    `INSERT INTO wa_respostas_aura_config (company_id, parcelas, pix, comprovante, horario) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id) DO UPDATE SET parcelas = $2, pix = $3, comprovante = $4, horario = $5`,
    [ID[chave], o.parcelas, o.pix, o.comprovante, o.horario]
  );
}

async function cliente(chave, { nome = 'Maria Souza', fone, ativo = true } = {}) {
  seq += 1;
  return (await um(`INSERT INTO customers (company_id, name, phone, is_active) VALUES ($1, $2, $3, $4) RETURNING id`,
    [ID[chave], nome, fone === undefined ? FONE(seq) : fone, ativo])).id;
}

// dias: 0 = vence hoje; 2 = venceu ha 2 dias; -30 = vence em 30 dias
async function parcela(chave, cli, { dias = 0, valor = 89.9, status = 'pending', n = 1, total = 3, ledger = true, coberto = 0 } = {}) {
  if (ledger) await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', $3)`, [ID[chave], cli, valor]);
  return (await um(
    `INSERT INTO credit_installments (company_id, customer_id, sale_id, installment_number, total_installments, amount_due, covered_amount, due_date, status)
     VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, $6, $7::date, $8) RETURNING id`,
    [ID[chave], cli, n, total, valor, coberto, R.somarDias(HOJE, -dias), status]
  )).id;
}

async function venda(chave, cli, diasAtras, { status = 'completed', total = 100, desconto = 0, tipo = 'sale' } = {}) {
  const em = new Date(Date.now() - diasAtras * 86400000 - 3600000).toISOString();
  return (await um(
    `INSERT INTO sales (company_id, customer_id, total_amount, discount_amount, status, type, payment_method, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'pix', $7) RETURNING id`, [ID[chave], cli, total, desconto, status, tipo, em])).id;
}
async function item(chave, vendaId, nome, { qtd = 1, preco = 100, desconto = 0 } = {}) {
  const p = await um(`INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, $2, $3, 5) RETURNING id`, [ID[chave], nome, preco]);
  await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, discount, total_price) VALUES ($1, $2, $3, $4, $5, $6)`,
    [vendaId, p.id, qtd, preco, desconto, qtd * preco - desconto]);
}
const pagamento = (chave, vendaId, metodo, valor) => q(
  `INSERT INTO sale_payments (sale_id, company_id, method, amount) VALUES ($1, $2, $3, $4)`, [vendaId, ID[chave], metodo, valor]);

// A cliente fala: cria/atualiza a conversa como o registrarInbound (aguardando a loja) e monta a mensagem da Meta.
async function preparar(chave, fone, texto, { quando = new Date(), tipo = 'text', status = 'precisa_humano', humanaHa = null, id } = {}) {
  const q0 = seg(quando);
  const conv = await um(
    `INSERT INTO hub_conversations (company_id, channel, external_id, customer_name, last_inbound_at, last_message_at, aguardando_resposta_desde, status,
                                    ultima_mensagem_humana_em)
     VALUES ($1, 'whatsapp', $2, 'Perfil', $3, $3, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE NOW() - ($5::int || ' minutes')::interval END)
     ON CONFLICT (company_id, channel, external_id) DO UPDATE SET
       last_inbound_at = GREATEST(hub_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
       aguardando_resposta_desde = COALESCE(hub_conversations.aguardando_resposta_desde, EXCLUDED.aguardando_resposta_desde),
       ultima_mensagem_humana_em = COALESCE(EXCLUDED.ultima_mensagem_humana_em, hub_conversations.ultima_mensagem_humana_em)
     RETURNING id`,
    [ID[chave], waOutbox.normalizePhone(fone), q0, status, humanaHa]);
  seq += 1;
  const msg = { from: fone, id: id || `wamid.IN${seq}`, timestamp: String(Math.floor(q0.getTime() / 1000)), type: tipo };
  if (tipo === 'text') msg.text = { body: texto };
  return { companyId: ID[chave], msg, conversationId: conv.id, agora: new Date(Math.max(Date.now(), q0.getTime())) };
}
const falar = async (chave, fone, texto, o = {}) => {
  const p = await preparar(chave, fone, texto, o);
  const r = await respostas.tratar(p);
  return { ...r, convId: p.conversationId, msg: p.msg };
};

const outboxDaConversa = (convId) => q(`SELECT * FROM wa_outbox WHERE hub_conversation_id = $1 AND source_type = 'resposta_aura' ORDER BY created_at, id`, [convId]).then((r) => r.rows);
const conversa = (convId) => um('SELECT * FROM hub_conversations WHERE id = $1', [convId]);
// O despacho e o envio gravam sem await (linha de hub_messages, status da fila, linha da Aura, volta da conversa a
// "Para responder"): espera aparecer (ate ~5 s) antes de ler, para o teste nao correr contra a escrita.
const mensagemDaThread = (convId, cols) => esperar(() => um(`SELECT ${cols} FROM hub_messages WHERE conversation_id = $1`, [convId]));
const naFila = async (convId, status) => { await esperar(async () => (((await outboxDaConversa(convId))[0]) || {}).status === status); return (await outboxDaConversa(convId))[0]; };
const linhaAte = async (convId, resultado) => { await esperar(async () => (((await linhasDaAura(convId))[0]) || {}).resultado === resultado); return (await linhasDaAura(convId))[0]; };
const voltou = async (convId) => { await esperar(async () => (await conversa(convId)).aguardando_resposta_desde !== null); return conversa(convId); };
const linhasDaAura = (convId) => q('SELECT * FROM wa_respostas_aura WHERE conversation_id = $1 ORDER BY created_at, id', [convId]).then((r) => r.rows);
const despachar = () => waOutbox.processBatch(500);
const textosEnviadosPara = (fone) => wa.sendText.mock.calls.filter((c) => waOutbox.normalizePhone(c[2]) === waOutbox.normalizePhone(fone)).map((c) => c[3]);
const periodo = () => { const d = new Date(Date.now() - 3 * 3600000); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`; };
const usadas = (chave, qtd) => q(
  `INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, $2::date, $3, $4)
   ON CONFLICT (phone_number_id, periodo) DO UPDATE SET qtd = $4`, [PN(chave), periodo(), ID[chave], qtd]);
const liberar = (chave) => q('DELETE FROM wa_respostas_mes WHERE company_id = $1', [ID[chave]]);

// E10: a trava das Respostas da Aura sai desligada; este teste exercita a funcao ligada (restaura no fim).
const TRAVA_ANTES = process.env.WA_RESPOSTAS_AURA_LIBERADA;
beforeAll(() => { process.env.WA_RESPOSTAS_AURA_LIBERADA = '1'; });
afterAll(() => { if (TRAVA_ANTES === undefined) delete process.env.WA_RESPOSTAS_AURA_LIBERADA; else process.env.WA_RESPOSTAS_AURA_LIBERADA = TRAVA_ANTES; });

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 12 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  process.env.DOJO_BAAS_ENC_KEY = process.env.DOJO_BAAS_ENC_KEY || 'a'.repeat(64);
  delete process.env.AURA_COMPANY_ID;
  delete process.env.WA_HUB_LOJAS_LIGADO;
  // Fora do schema que o CI aplica (src/migrations/039): o teste cria, como o banco de producao.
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

  respostas = require('../src/services/waRespostasAura');
  waOutbox = require('../src/services/waOutbox');
  wa = require('../src/services/whatsapp');
  midia = require('../src/services/hubWhatsappMidia');
  hubWhatsapp = require('../src/services/hubWhatsapp');
  codigoQr = require('../src/services/waRespostasAuraCodigo');
  comprovante = require('../src/services/waComprovanteImagem');
  collectionNotice = require('../src/services/credit/collectionNotice');

  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES ($1, $2, 'x', 'Fixture Respostas', false)`,
    [ID.dono, `fixture-${ID.dono}@example.test`]);
  for (const n of ['loja', 'semPix', 'outra', 'reconectar', 'web', 'webLigado', 'limite']) await loja(n);
  await loja('dojo', { plan: 'essencial', billing: 'trial', sub: null, vertical: 'karate_dojo' });
  await loja('fechada', { plan: 'essencial', billing: 'active' });
  // Canal digital: Pix e horario na loja principal (e nas do webhook); a semPix nao tem nem um nem outro.
  for (const n of ['loja', 'web', 'webLigado', 'limite', 'reconectar', 'dojo', 'fechada']) {
    await q(`INSERT INTO digital_channel_config (company_id, pix_key, pix_key_type, business_hours, address) VALUES ($1, 'pix@example.test', 'EMAIL', $2, 'Rua das Flores, 100')`,
      [ID[n], JSON.stringify(HORARIO)]);
  }

  app = express();
  app.use(express.json());
  app.use('/companies/:id', require('../src/routes/waRespostasAura'));
  hubApp = express();
  hubApp.use(express.json());
  hubApp.use('/companies/:id/hub', require('../src/routes/hubSocial'));
  webhookApp = express();
  webhookApp.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  webhookApp.use('/webhooks/whatsapp', require('../src/routes/webhookWhatsapp'));
});

afterAll(async () => {
  delete process.env.WA_HUB_LOJAS_LIGADO;
  if (!pool) return;
  await new Promise((r) => setTimeout(r, 300));
  await limpar();
  await pool.end();
});

beforeEach(() => { jest.clearAllMocks(); });

// ── 1. nasce desligada e a configuracao ─────────────────────
describe('configuracao', () => {
  it('nasce TUDO desligada: a mensagem nao responde nada nem deixa rastro', async () => {
    const cli = await cliente('loja', { fone: FONE(1) });
    await parcela('loja', cli);
    const r = await falar('loja', FONE(1), 'quanto eu devo?');
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'DESLIGADA' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(0);
    expect(await linhasDaAura(r.convId)).toHaveLength(0);
    expect((await conversa(r.convId)).aguardando_resposta_desde).not.toBeNull();
  });

  it('GET: quatro opcoes desligadas, com disponibilidade e o texto exato do horario', async () => {
    const res = await request(app).get(`/companies/${ID.loja}/whatsapp/respostas-aura`);
    expect(res.status).toBe(200);
    const o = res.body.opcoes;
    for (const k of ['parcelas', 'pix', 'comprovante', 'horario']) expect(o[k]).toMatchObject({ ligada: false, disponivel: true, motivo: null });
    expect(o.horario.detalhe).toBe(TEXTO_HORARIO('loja'));
  });

  it('PUT liga e desliga uma a uma; valor que nao e verdadeiro/falso e corpo vazio = 400', async () => {
    const url = `/companies/${ID.loja}/whatsapp/respostas-aura`;
    let res = await request(app).put(url).send({ parcelas: true, horario: true });
    expect(res.status).toBe(200);
    expect(res.body.opcoes.parcelas.ligada).toBe(true);
    expect(res.body.opcoes.horario.ligada).toBe(true);
    expect(res.body.opcoes.pix.ligada).toBe(false);
    res = await request(app).put(url).send({ parcelas: false });
    expect(res.body.opcoes.parcelas.ligada).toBe(false);
    expect(res.body.opcoes.horario.ligada).toBe(true);
    expect((await request(app).put(url).send({ pix: 'sim' })).status).toBe(400);
    expect((await request(app).put(url).send({})).status).toBe(400);
    expect((await request(app).put(url).send({ qualquer: true })).status).toBe(400);
    await q('DELETE FROM wa_respostas_aura_config WHERE company_id = $1', [ID.loja]);
  });

  it('sem chave Pix e sem horario cadastrado: indisponivel e ligar e 422 (e nada do pedido e salvo)', async () => {
    const url = `/companies/${ID.semPix}/whatsapp/respostas-aura`;
    const g = await request(app).get(url);
    expect(g.body.opcoes.pix).toMatchObject({ ligada: false, disponivel: false, motivo: 'Cadastre a chave Pix em Canal digital.' });
    expect(g.body.opcoes.horario).toMatchObject({ disponivel: false, detalhe: null });
    expect(g.body.opcoes.horario.motivo).toMatch(/horário/);
    expect(g.body.opcoes.parcelas.disponivel).toBe(true);
    let res = await request(app).put(url).send({ pix: true });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'OPCAO_INDISPONIVEL', error: 'Cadastre a chave Pix em Canal digital.' });
    expect((await request(app).put(url).send({ horario: true })).status).toBe(422);
    res = await request(app).put(url).send({ parcelas: true, pix: true });
    expect(res.status).toBe(422);
    expect((await request(app).get(url)).body.opcoes.parcelas.ligada).toBe(false);
    // desligar sempre pode, mesmo indisponivel
    expect((await request(app).put(url).send({ pix: false })).status).toBe(200);
  });

  it('dojo = 403 e sem WhatsApp no plano = 403', async () => {
    let res = await request(app).get(`/companies/${ID.dojo}/whatsapp/respostas-aura`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('RESPOSTAS_INDISPONIVEL');
    res = await request(app).put(`/companies/${ID.dojo}/whatsapp/respostas-aura`).send({ parcelas: true });
    expect(res.status).toBe(403);
    res = await request(app).get(`/companies/${ID.fechada}/whatsapp/respostas-aura`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('WHATSAPP_INDISPONIVEL');
    expect((await request(app).get(`/companies/${uuid()}/whatsapp/respostas-aura`)).status).toBe(404);
    expect((await request(app).get('/companies/nao-e-uuid/whatsapp/respostas-aura')).status).toBe(404);
  });
});

// ── 2. parcelas, Pix e o aceite ─────────────────────────────
describe('parcelas e Pix', () => {
  it('parcelas: texto exato, sai pela fila, marca a Aura e a conversa sai de "Para responder"', async () => {
    await ligar('loja', { parcelas: true, pix: true });
    const cli = await cliente('loja', { nome: 'Maria Souza', fone: FONE(10) });
    const p3 = await parcela('loja', cli, { dias: 2, n: 3, total: 5 });
    await parcela('loja', cli, { dias: -30, n: 4, total: 5 });
    const r = await falar('loja', FONE(10), 'Quanto eu devo?');
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'parcelas' });
    const esperado = [
      `Oi, Maria. No seu crediário da ${NOME('loja')} estão em aberto:`,
      `· Parcela 3 de 5, R$ 89,90, venceu em ${R.dataCurta(R.somarDias(HOJE, -2))}`,
      `· Parcela 4 de 5, R$ 89,90, vence em ${R.dataCurta(R.somarDias(HOJE, 30))}`,
      'Quer o Pix da parcela 3?',
    ].join('\n');
    const fila = await outboxDaConversa(r.convId);
    expect(fila).toHaveLength(1);
    expect(fila[0]).toMatchObject({ kind: 'text', status: 'pending', text_body: esperado, source_type: 'resposta_aura' });
    expect((await conversa(r.convId)).aguardando_resposta_desde).toBeNull();
    const [linha] = await linhasDaAura(r.convId);
    expect(linha).toMatchObject({ tipo: 'parcelas', resultado: 'respondeu', oferta_ref_id: p3 });
    expect(fila[0].source_id).toBe(linha.id);

    // despacho: sai pela Meta como texto livre, entra na thread como 'aurinha' com o marcador, sem virar humana
    await despachar();
    expect(textosEnviadosPara(FONE(10))).toEqual([esperado]);
    const msg = await mensagemDaThread(r.convId, 'author, direction, metadata');
    expect(msg).toMatchObject({ author: 'aurinha', direction: 'outbound' });
    expect(msg.metadata).toMatchObject({ resposta_aura: true, resposta_aura_tipo: 'parcelas', source_type: 'resposta_aura' });
    expect((await conversa(r.convId)).ultima_mensagem_humana_em).toBeNull();
    expect((await naFila(r.convId, 'sent')).status).toBe('sent');
  });

  it('sem Pix ligado a oferta nao aparece; parcela paga em parte mostra o saldo', async () => {
    await ligar('loja', { parcelas: true });
    const cli = await cliente('loja', { nome: 'Ana', fone: FONE(11) });
    await parcela('loja', cli, { dias: 0, n: 1, total: 2, valor: 100, coberto: 40 });
    const r = await falar('loja', FONE(11), 'parcelas em aberto');
    const [f] = await outboxDaConversa(r.convId);
    expect(f.text_body).toContain('· Parcela 1 de 2, R$ 60,00, vence hoje');
    expect(f.text_body).not.toContain('Quer o Pix');
    expect((await linhasDaAura(r.convId))[0].oferta_ref_id).toBeNull();
  });

  it('seis parcelas: quatro linhas + "e mais 2 parcelas"; a oferta e da mais antiga', async () => {
    await ligar('loja', { parcelas: true, pix: true });
    const cli = await cliente('loja', { nome: 'Bia', fone: FONE(12) });
    for (let n = 1; n <= 6; n++) await parcela('loja', cli, { dias: 10 - n * 5, n, total: 6, valor: 50 });
    const r = await falar('loja', FONE(12), 'crediário');
    const linhas = (await outboxDaConversa(r.convId))[0].text_body.split('\n');
    expect(linhas).toHaveLength(7);
    expect(linhas[5]).toBe('e mais 2 parcelas');
    expect(linhas[6]).toBe('Quer o Pix da parcela 1?');
  });

  it('Pix pedido: a parcela mais antiga, o MESMO codigo e valor do botao "Quero o Pix", em UMA mensagem', async () => {
    await ligar('loja', { pix: true });
    const cli = await cliente('loja', { nome: 'Carla', fone: FONE(13) });
    const p1 = await parcela('loja', cli, { dias: 5, n: 1, total: 3 });
    await parcela('loja', cli, { dias: -25, n: 2, total: 3 });
    const r = await falar('loja', FONE(13), 'me manda o pix');
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'pix' });
    const inst = await collectionNotice.loadInstallment(pool, ID.loja, p1);
    const aviso = await collectionNotice.composeNotice({ companyId: ID.loja, template: 'lembrete', row: inst });
    expect(aviso.pix_copia_cola).toMatch(/^000201/);
    const fila = await outboxDaConversa(r.convId);
    // UMA mensagem (uma vaga): valor + "Pix copia e cola:" + o codigo do botao
    expect(fila.map((f) => f.text_body)).toEqual([
      G.textoPix({ numero: 1, total: 3, valor: aviso.total_due, comEncargos: false, codigo: aviso.pix_copia_cola }),
    ]);
    expect((await linhasDaAura(r.convId))[0]).toMatchObject({ tipo: 'pix', ref_id: p1, resultado: 'respondeu' });
    // a mesma parcela, de novo, dentro de 10 min: nao repete
    const de_novo = await falar('loja', FONE(13), 'pix', { quando: new Date(Date.now() + 1000) });
    expect(de_novo).toMatchObject({ resultado: 'IGNORADA', motivo: 'REPETIDA' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(1);
  });

  it('aceite: "ok" em ate 30 min manda o Pix da parcela oferecida; em 31 min, nao; "ok obrigada" nunca', async () => {
    await ligar('loja', { parcelas: true, pix: true });
    const prepara = async (n, nome) => {
      const cli = await cliente('loja', { nome, fone: FONE(n) });
      const p = await parcela('loja', cli, { dias: 3, n: 3, total: 5 });
      const r = await falar('loja', FONE(n), 'quanto devo');
      expect((await linhasDaAura(r.convId))[0].oferta_ref_id).toBe(p);
      return { r, p };
    };
    const recuar = (convId, minutos) => q(`UPDATE wa_respostas_aura SET created_at = NOW() - ($2 || ' minutes')::interval WHERE conversation_id = $1`, [convId, String(minutos)]);
    const agora = () => ({ quando: new Date(Date.now() + 2000) });

    // 29 min: manda
    const a = await prepara(20, 'Dora');
    await recuar(a.r.convId, 29);
    const ok = await falar('loja', FONE(20), 'ok', agora());
    expect(ok).toMatchObject({ resultado: 'RESPONDEU', tipo: 'pix' });
    const filaA = await outboxDaConversa(a.r.convId);
    expect(filaA).toHaveLength(2);
    expect(filaA[1].text_body).toMatch(/^Pix da parcela 3 de 5 · R\$ 89,90\nPix copia e cola:\n000201/);
    // a oferta foi consumida: outro "quero" nao manda nada
    expect((await falar('loja', FONE(20), 'quero', { quando: new Date(Date.now() + 4000) })).resultado).toBe('IGNORADA');
    expect(await outboxDaConversa(a.r.convId)).toHaveLength(2);

    // 31 min: nao manda
    const b = await prepara(21, 'Eva');
    await recuar(b.r.convId, 31);
    const tarde = await falar('loja', FONE(21), 'ok', agora());
    expect(tarde.resultado).toBe('IGNORADA');
    expect(await outboxDaConversa(b.r.convId)).toHaveLength(1);
    expect((await conversa(b.r.convId)).aguardando_resposta_desde).not.toBeNull();

    // "ok obrigada": a mensagem inteira nao e o sim
    const c = await prepara(22, 'Fabi');
    await recuar(c.r.convId, 5);
    const obrigada = await falar('loja', FONE(22), 'ok obrigada', agora());
    expect(obrigada).toMatchObject({ resultado: 'IGNORADA' });
    expect(await outboxDaConversa(c.r.convId)).toHaveLength(1);
    // e sem oferta ("ok" solto) tambem nao responde
    const d = await cliente('loja', { fone: FONE(23) });
    await parcela('loja', d);
    expect((await falar('loja', FONE(23), 'ok')).resultado).toBe('IGNORADA');
  });

  it('o aceite vale para a parcela OFERECIDA: se ela foi paga nesse meio tempo, nao manda outra no lugar', async () => {
    await ligar('loja', { parcelas: true, pix: true });
    const cli = await cliente('loja', { nome: 'Gabi', fone: FONE(24) });
    const p1 = await parcela('loja', cli, { dias: 3, n: 1, total: 2 });
    await parcela('loja', cli, { dias: -20, n: 2, total: 2 });
    const r = await falar('loja', FONE(24), 'quanto devo');
    await q(`UPDATE credit_installments SET status = 'paid', covered_amount = amount_due WHERE id = $1`, [p1]);
    await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'payment', 89.9)`, [ID.loja, cli]);
    const ok = await falar('loja', FONE(24), 'quero', { quando: new Date(Date.now() + 2000) });
    expect(ok).toMatchObject({ resultado: 'IGNORADA', motivo: 'OFERTA_SEM_PARCELA' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(1);
  });

  it('loja sem Pix: parcelas sai sem oferta e o Pix pedido nao responde (a conversa fica para a lojista)', async () => {
    await ligar('semPix', { parcelas: true });
    const cli = await cliente('semPix', { nome: 'Helena', fone: FONE(30) });
    await parcela('semPix', cli);
    const r = await falar('semPix', FONE(30), 'quanto devo');
    expect(r.resultado).toBe('RESPONDEU');
    expect((await outboxDaConversa(r.convId))[0].text_body).not.toContain('Quer o Pix');
    // chave removida depois de ligar (configuracao antiga): nao inventa codigo
    await ligar('semPix', { parcelas: true, pix: true });
    const cli2 = await cliente('semPix', { nome: 'Iara', fone: FONE(31) });
    await parcela('semPix', cli2);
    const p = await falar('semPix', FONE(31), 'me manda o pix');
    expect(p).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_PIX' });
    expect(await outboxDaConversa(p.convId)).toHaveLength(0);
    expect((await conversa(p.convId)).aguardando_resposta_desde).not.toBeNull();
    expect((await linhasDaAura(p.convId))[0]).toMatchObject({ resultado: 'ignorada', motivo: 'SEM_PIX' });
    await q('DELETE FROM wa_respostas_aura_config WHERE company_id = $1', [ID.semPix]);
  });

  it('sem parcela em aberto: parcela paga, cancelada ou sem divida no ledger nao respondem', async () => {
    await ligar('loja', { parcelas: true, pix: true });
    const sem = await cliente('loja', { fone: FONE(40) });
    expect((await falar('loja', FONE(40), 'quanto devo')).motivo).toBe('SEM_PARCELA');
    const paga = await cliente('loja', { fone: FONE(41) });
    await parcela('loja', paga, { status: 'paid' });
    expect((await falar('loja', FONE(41), 'quanto devo')).motivo).toBe('SEM_PARCELA');
    const cancelada = await cliente('loja', { fone: FONE(42) });
    await parcela('loja', cancelada, { status: 'cancelled' });
    expect((await falar('loja', FONE(42), 'me manda o pix')).motivo).toBe('SEM_PARCELA');
    // parcela viva, mas o ledger diz que a cliente nao deve nada (mesmo filtro da fila do dia e do botao)
    const ledger = await cliente('loja', { fone: FONE(43) });
    await parcela('loja', ledger, { ledger: false });
    const r = await falar('loja', FONE(43), 'quanto devo');
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_PARCELA' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(0);
    expect(sem).toBeTruthy();
  });
});

// ── 3. quem e a cliente ─────────────────────────────────────
describe('identidade: um telefone, um cadastro ativo, da mesma loja', () => {
  beforeAll(async () => { await ligar('loja', { parcelas: true, pix: true, comprovante: true }); });

  it('9o digito: o cadastro com 9 casa com a mensagem sem 9, e vice-versa', async () => {
    const a = await cliente('loja', { nome: 'Joana', fone: FONE(50) });
    await parcela('loja', a);
    expect((await falar('loja', FONE_SEM_9(50), 'quanto devo')).resultado).toBe('RESPONDEU');
    // cadastro digitado com mascara e sem o 9: (11) 2000-0051
    const b = await cliente('loja', { nome: 'Karen', fone: '(11) 2000-0051' });
    await parcela('loja', b);
    expect((await falar('loja', FONE(51), 'quanto devo')).resultado).toBe('RESPONDEU');
  });

  it('DDD diferente nao casa; sem cadastro nao responde parcelas, Pix nem comprovante', async () => {
    const a = await cliente('loja', { nome: 'Lia', fone: FONE(52) });
    await parcela('loja', a);
    expect((await falar('loja', '5521920000052', 'quanto devo')).motivo).toBe('SEM_CADASTRO'); // mesmo final, DDD 21
    for (const t of ['quanto devo', 'me manda o pix', 'quero o comprovante']) {
      const r = await falar('loja', FONE(900), t);
      expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_CADASTRO' });
      expect(await outboxDaConversa(r.convId)).toHaveLength(0);
    }
  });

  it('dois cadastros ativos com o mesmo telefone (mesmo com e sem o 9): nao responde nada', async () => {
    const a = await cliente('loja', { nome: 'Mara', fone: FONE(53) });
    const b = await cliente('loja', { nome: 'Nina', fone: FONE_SEM_9(53) });
    await parcela('loja', a); await parcela('loja', b);
    const r = await falar('loja', FONE(53), 'quanto devo');
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'VARIOS_CADASTROS' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(0);
    // um deles inativo: sobra um so, responde
    await q('UPDATE customers SET is_active = false WHERE id = $1', [b]);
    expect((await falar('loja', FONE(53), 'parcelas', { quando: new Date(Date.now() + 2000) })).resultado).toBe('RESPONDEU');
  });

  it('cadastro INATIVO nao conta; cadastro de OUTRA loja nao conta', async () => {
    const inativa = await cliente('loja', { nome: 'Olga', fone: FONE(54), ativo: false });
    await parcela('loja', inativa);
    expect((await falar('loja', FONE(54), 'quanto devo')).motivo).toBe('SEM_CADASTRO');
    const daOutra = await cliente('outra', { nome: 'Paula', fone: FONE(55) });
    await parcela('outra', daOutra);
    expect((await falar('loja', FONE(55), 'quanto devo')).motivo).toBe('SEM_CADASTRO');
  });

  it('nada vaza entre clientes: cada telefone ve so as proprias parcelas', async () => {
    const a = await cliente('loja', { nome: 'Rita Alfa', fone: FONE(56) });
    const b = await cliente('loja', { nome: 'Sara Beta', fone: FONE(57) });
    await parcela('loja', a, { valor: 111.11, n: 1, total: 2 });
    await parcela('loja', b, { valor: 222.22, n: 1, total: 2 });
    const ra = await falar('loja', FONE(56), 'quanto devo');
    const rb = await falar('loja', FONE(57), 'quanto devo');
    const ta = (await outboxDaConversa(ra.convId))[0].text_body;
    const tb = (await outboxDaConversa(rb.convId))[0].text_body;
    expect(ta).toContain('Rita'); expect(ta).toContain('R$ 111,11'); expect(ta).not.toMatch(/Sara|222,22/);
    expect(tb).toContain('Sara'); expect(tb).toContain('R$ 222,22'); expect(tb).not.toMatch(/Rita|111,11/);
  });
});

// ── 4. comprovante (imagem) ─────────────────────────────────
describe('comprovante', () => {
  beforeAll(async () => { await ligar('loja', { comprovante: true }); });

  it('ultima venda NAO cancelada: imagem PNG pela Meta, legenda com a data, na thread como Aura, sem virar humana', async () => {
    const cli = await cliente('loja', { nome: 'Tati', fone: FONE(60) });
    const v1 = await venda('loja', cli, 10); await item('loja', v1, 'Blusa Linho', { preco: 100 });
    await venda('loja', cli, 3, { status: 'cancelled' });
    const r = await falar('loja', FONE(60), 'me manda o comprovante da compra');
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'comprovante' });
    const dataV1 = (await um('SELECT created_at FROM sales WHERE id = $1', [v1])).created_at;
    expect(midia.subirParaMeta).toHaveBeenCalledTimes(1);
    const [, png, mime] = midia.subirParaMeta.mock.calls[0];
    expect(mime).toBe('image/png');
    expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(png.length).toBeLessThan(1024 * 1024);
    expect(wa.graphPost).toHaveBeenCalledTimes(1);
    const [caminho, token, corpo] = wa.graphPost.mock.calls[0];
    expect(caminho).toBe(`/${PN('loja')}/messages`);
    expect(token).toBe('tok');
    expect(corpo).toMatchObject({ type: 'image', image: { id: 'MEDIA1', caption: `Comprovante da sua compra de ${R.dataCurta(R.dataBRT(dataV1))} na ${NOME('loja')}.` } });
    // texto nenhum pela fila: 1 mensagem = 1 vaga
    expect(await outboxDaConversa(r.convId)).toHaveLength(0);
    const msg = await mensagemDaThread(r.convId, 'author, direction, content, external_message_id, metadata');
    expect(msg).toMatchObject({ author: 'aurinha', direction: 'outbound' });
    expect(msg.metadata).toMatchObject({ resposta_aura: true, resposta_aura_tipo: 'comprovante' });
    expect((await conversa(r.convId)).ultima_mensagem_humana_em).toBeNull();
    expect((await conversa(r.convId)).aguardando_resposta_desde).toBeNull();
    // o eco da propria imagem (wamid ja na thread) nao vira "a lojista falou"
    const eco = await hubWhatsapp.registrarEcho({ companyId: ID.loja }, { id: msg.external_message_id, to: FONE(60), timestamp: String(Math.floor(Date.now() / 1000)), type: 'image' });
    expect(eco).toMatchObject({ ok: true, duplicate: true });
    expect((await conversa(r.convId)).ultima_mensagem_humana_em).toBeNull();
    // conta uma vaga no contador de respostas
    expect(Number((await um('SELECT qtd FROM wa_respostas_mes WHERE company_id = $1 AND periodo = $2::date', [ID.loja, periodo()])).qtd)).toBeGreaterThanOrEqual(1);
    await liberar('loja');
  });

  it('so venda cancelada, venda de mais de 60 dias ou nenhuma venda: nao responde', async () => {
    const a = await cliente('loja', { fone: FONE(61) });
    await venda('loja', a, 2, { status: 'cancelled' });
    expect((await falar('loja', FONE(61), 'comprovante')).motivo).toBe('SEM_VENDA');
    const b = await cliente('loja', { fone: FONE(62) });
    await venda('loja', b, 61);
    expect((await falar('loja', FONE(62), 'comprovante')).motivo).toBe('SEM_VENDA');
    const c = await cliente('loja', { fone: FONE(63) });
    await venda('loja', c, 59);
    expect((await falar('loja', FONE(63), 'comprovante')).resultado).toBe('RESPONDEU');
    expect(wa.graphPost).toHaveBeenCalledTimes(1);
    await liberar('loja');
  });

  it('a venda como a imagem a le: descontos, formas de pagamento, crediario so como "Crediário", troca com devolvidos', async () => {
    const cli = await cliente('loja', { fone: FONE(64) });
    const v = await venda('loja', cli, 1, { total: 175, desconto: 5 });
    await item('loja', v, 'Calça', { qtd: 1, preco: 100, desconto: 10 });
    await item('loja', v, 'Camiseta', { qtd: 2, preco: 45 });
    await pagamento('loja', v, 'pix', 100); await pagamento('loja', v, 'crediario', 75);
    const d = await respostas.dadosDaVenda(ID.loja, v);
    expect(d).toMatchObject({ subtotal: 180, desconto: 5, total: 175, troca: false });
    expect(d.itens.map((i) => [i.nome, i.qtd, i.total, i.desconto])).toEqual([['Calça', 1, 90, 10], ['Camiseta', 2, 90, 0]]);
    expect(d.formas).toEqual([{ rotulo: 'Pix', valor: 100 }, { rotulo: 'Crediário', valor: 75 }]);
    expect(JSON.stringify(d)).not.toMatch(/parcela|installment/i);
    // papel com QR: sem crediario nenhum
    expect((await respostas.dadosDaVenda(ID.loja, v, { anonimo: true })).formas).toEqual([{ rotulo: 'Pix', valor: 100 }]);
    // venda cancelada some
    const c = await venda('loja', cli, 1, { status: 'cancelled' });
    expect(await respostas.dadosDaVenda(ID.loja, c)).toBeNull();
    // troca: itens novos + devolvidos
    const t = await venda('loja', cli, 0, { total: 50, tipo: 'troca' });
    await item('loja', t, 'Blusa nova', { preco: 50 });
    const prod = await um(`SELECT id FROM products WHERE company_id = $1 AND name = 'Calça'`, [ID.loja]);
    await q(`INSERT INTO troca_returned_items (troca_sale_id, original_sale_id, product_id, quantity, unit_price, product_name_snapshot) VALUES ($1, $2, $3, 1, 90, 'Calça')`, [t, v, prod.id]);
    const dt = await respostas.dadosDaVenda(ID.loja, t);
    expect(dt.troca).toBe(true);
    expect(dt.devolvidos).toEqual([{ nome: 'Calça', qtd: 1, valor: 90 }]);
  });
});

// ── 5. horario ──────────────────────────────────────────────
describe('horario', () => {
  it('responde com o texto do Canal digital mesmo SEM cadastro; sem horario gravado nao responde', async () => {
    await ligar('loja', { horario: true });
    const r = await falar('loja', FONE(901), 'Que horas vocês fecham hoje?');
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'horario' });
    expect((await outboxDaConversa(r.convId))[0].text_body).toBe(TEXTO_HORARIO('loja'));
    expect((await conversa(r.convId)).aguardando_resposta_desde).toBeNull();

    await ligar('semPix', { horario: true });
    const s = await falar('semPix', FONE(902), 'qual o horário');
    expect(s).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_HORARIO' });
    expect((await conversa(s.convId)).aguardando_resposta_desde).not.toBeNull();
    await q('DELETE FROM wa_respostas_aura_config WHERE company_id = $1', [ID.semPix]);
  });

  it('a opcao desligada nao responde, mesmo com as outras ligadas', async () => {
    await ligar('loja', { parcelas: true, pix: true, comprovante: true });
    const r = await falar('loja', FONE(903), 'qual o horário de vocês?');
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'OPCAO_DESLIGADA' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(0);
  });
});

// ── 6. 5 por dia, 10 min da lojista, 980 ────────────────────
describe('limites e a vez da lojista', () => {
  beforeAll(async () => { await ligar('loja', { parcelas: true, pix: true, comprovante: true, horario: true }); });

  const marcar = async (convId, quantas, quando) => {
    for (let i = 0; i < quantas; i++) {
      await q(`INSERT INTO wa_respostas_aura (company_id, conversation_id, message_id, tipo, resultado, created_at) VALUES ($1, $2, $3, 'horario', 'respondeu', $4)`,
        [ID.loja, convId, `wamid.ANTES${++seq}`, quando]);
    }
  };

  it('5 respostas da Aura na conversa hoje (Sao Paulo): a sexta nao responde e fica "Para responder"', async () => {
    const cli = await cliente('loja', { fone: FONE(70) });
    await parcela('loja', cli);
    const p = await preparar('loja', FONE(70), 'quanto devo');
    await marcar(p.conversationId, 5, inicioDoDia());
    const r = await respostas.tratar(p);
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'LIMITE_DIA' });
    expect(await outboxDaConversa(p.conversationId)).toHaveLength(0);
    expect((await conversa(p.conversationId)).aguardando_resposta_desde).not.toBeNull();
  });

  it('4 respostas ainda deixam a quinta passar; as de ontem (Sao Paulo) e as que falharam nao contam', async () => {
    const cli = await cliente('loja', { fone: FONE(71) });
    await parcela('loja', cli);
    const p = await preparar('loja', FONE(71), 'quanto devo');
    await marcar(p.conversationId, 4, inicioDoDia());
    await marcar(p.conversationId, 3, new Date(inicioDoDia().getTime() - 1000)); // 23h59 de ontem
    await q(`INSERT INTO wa_respostas_aura (company_id, conversation_id, message_id, tipo, resultado, created_at) VALUES ($1, $2, 'wamid.FALHOU1', 'pix', 'recusada', $3)`, [ID.loja, p.conversationId, inicioDoDia()]);
    expect((await respostas.tratar(p)).resultado).toBe('RESPONDEU');
  });

  it('a lojista falou ha 5 min: nao responde; ha 11 min: responde', async () => {
    const cli = await cliente('loja', { fone: FONE(72) });
    await parcela('loja', cli);
    const cedo = await falar('loja', FONE(72), 'quanto devo', { humanaHa: 5 });
    expect(cedo).toMatchObject({ resultado: 'IGNORADA', motivo: 'LOJISTA_FALOU' });
    expect(await outboxDaConversa(cedo.convId)).toHaveLength(0);
    const cli2 = await cliente('loja', { fone: FONE(73) });
    await parcela('loja', cli2);
    expect((await falar('loja', FONE(73), 'quanto devo', { humanaHa: 11 })).resultado).toBe('RESPONDEU');
  });

  it('a lojista falou pelo CELULAR (eco): nao responde; a Aura falando nao conta, nem o eco do que ela mesma mandou', async () => {
    const cli = await cliente('loja', { fone: FONE(74) });
    await parcela('loja', cli);
    await hubWhatsapp.registrarEcho({ companyId: ID.loja }, { id: 'wamid.ECOHUMANO1', to: FONE(74), timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'oi, já te ajudo' } });
    const bloqueada = await falar('loja', FONE(74), 'quanto devo');
    expect(bloqueada).toMatchObject({ resultado: 'IGNORADA', motivo: 'LOJISTA_FALOU' });

    // outra conversa: a Aura responde, o despacho manda, o eco do proprio envio volta e NAO conta como a lojista
    const cli2 = await cliente('loja', { fone: FONE(75) });
    await parcela('loja', cli2);
    const a = await falar('loja', FONE(75), 'quanto devo');
    expect(a.resultado).toBe('RESPONDEU');
    await despachar();
    const enviado = await naFila(a.convId, 'sent');
    expect(enviado.status).toBe('sent');
    const eco = await hubWhatsapp.registrarEcho({ companyId: ID.loja }, { id: enviado.wa_message_id, to: FONE(75), timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: enviado.text_body } });
    expect(eco).toMatchObject({ ok: true, proprio: true });
    expect((await conversa(a.convId)).ultima_mensagem_humana_em).toBeNull();
    const b = await falar('loja', FONE(75), 'qual o horário', { quando: new Date(Date.now() + 2000) });
    expect(b).toMatchObject({ resultado: 'RESPONDEU', tipo: 'horario' });
  });

  it('sem folga nas 980: texto e Pix nao respondem; o Pix e UMA vaga (979 ainda passa, e a fila conta)', async () => {
    await ligar('limite', { parcelas: true, pix: true, horario: true });
    try {
      const cli = await cliente('limite', { nome: 'Uma', fone: FONE(76) });
      await parcela('limite', cli);
      await usadas('limite', 980);
      const cheio = await falar('limite', FONE(76), 'quanto devo');
      expect(cheio).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_FOLGA' });
      expect(await outboxDaConversa(cheio.convId)).toHaveLength(0);
      expect((await conversa(cheio.convId)).aguardando_resposta_desde).not.toBeNull();
      expect((await falar('limite', FONE(76), 'me manda o pix', { quando: new Date(Date.now() + 1000) })).motivo).toBe('SEM_FOLGA');

      await usadas('limite', 979);
      const pix = await falar('limite', FONE(76), 'me manda o pix', { quando: new Date(Date.now() + 2000) });
      expect(pix).toMatchObject({ resultado: 'RESPONDEU', tipo: 'pix' });
      expect(await outboxDaConversa(pix.convId)).toHaveLength(1);
      // 979 usadas + 1 na fila: a proxima nao cabe
      const outra = await falar('limite', FONE(76), 'quanto devo', { quando: new Date(Date.now() + 4000) });
      expect(outra).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_FOLGA' });
    } finally { await liberar('limite'); }
  });
});

// ── 7. despacho: o que recusa devolve a conversa para "Para responder" ──
describe('despacho recusa', () => {
  beforeAll(async () => { await ligar('loja', { parcelas: true, pix: true, comprovante: true, horario: true }); });

  const respondeParcelas = async (n) => {
    const cli = await cliente('loja', { fone: FONE(n) });
    await parcela('loja', cli);
    const r = await falar('loja', FONE(n), 'quanto devo');
    expect(r.resultado).toBe('RESPONDEU');
    const antes = (await linhasDaAura(r.convId))[0].aguardando_antes;
    expect(antes).not.toBeNull();
    expect((await conversa(r.convId)).aguardando_resposta_desde).toBeNull();
    return { ...r, antes };
  };
  const aguardando = async (r) => (await conversa(r.convId)).aguardando_resposta_desde;

  it('o contato pediu para parar entre o enqueue e o despacho: nao sai e a conversa volta', async () => {
    const r = await respondeParcelas(80);
    await q(`INSERT INTO wa_contacts (company_id, phone, opted_out_at) VALUES ($1, $2, NOW())`, [ID.loja, waOutbox.normalizePhone(FONE(80))]);
    await despachar();
    expect(textosEnviadosPara(FONE(80))).toHaveLength(0);
    const f = await naFila(r.convId, 'skipped');
    expect(f).toMatchObject({ status: 'skipped', skip_reason: 'OPT_OUT' });
    expect(await linhaAte(r.convId, 'recusada')).toMatchObject({ resultado: 'recusada', motivo: 'OPT_OUT' });
    await voltou(r.convId);
    expect(new Date(await aguardando(r)).getTime()).toBe(new Date(r.antes).getTime());
  });

  it('chegou ao 980 entre o enqueue e o despacho: nao sai e a conversa volta', async () => {
    const r = await respondeParcelas(81);
    await usadas('loja', 980);
    try {
      await despachar();
    } finally { await liberar('loja'); }
    expect(textosEnviadosPara(FONE(81))).toHaveLength(0);
    expect(await naFila(r.convId, 'skipped')).toMatchObject({ status: 'skipped', skip_reason: 'LIMITE_RESPOSTAS' });
    expect((await linhaAte(r.convId, 'recusada')).resultado).toBe('recusada');
    expect(await voltou(r.convId)).toMatchObject({ aguardando_resposta_desde: expect.anything() });
  });

  it('a lojista falou entre o enqueue e o despacho: a Aura nao fala por cima (e a conversa NAO volta, a lojista ja respondeu)', async () => {
    const r = await respondeParcelas(82);
    await hubWhatsapp.marcarRespostaHumana(ID.loja, r.convId);
    await despachar();
    expect(textosEnviadosPara(FONE(82))).toHaveLength(0);
    expect(await naFila(r.convId, 'skipped')).toMatchObject({ status: 'skipped', skip_reason: 'HUMANO_RESPONDEU' });
    expect((await linhaAte(r.convId, 'recusada')).resultado).toBe('recusada');
    expect(await aguardando(r)).toBeNull();
  });

  it('a lojista falou ha menos de 10 min mesmo ANTES do enqueue... e depois dele a regra dos 10 min tambem vale no despacho', async () => {
    const r = await respondeParcelas(83);
    // o relogio da lojista anda para 3 min atras (sem passar por marcarRespostaHumana): o despacho reconfere
    await q(`UPDATE hub_conversations SET ultima_mensagem_humana_em = NOW() - INTERVAL '3 minutes' WHERE id = $1`, [r.convId]);
    await despachar();
    expect(await naFila(r.convId, 'skipped')).toMatchObject({ status: 'skipped', skip_reason: 'HUMANO_RESPONDEU' });
  });

  it('o que saiu normalmente NAO volta para "Para responder"', async () => {
    const r = await respondeParcelas(84);
    await despachar();
    expect((await naFila(r.convId, 'sent')).status).toBe('sent');
    expect((await linhaAte(r.convId, 'respondeu')).resultado).toBe('respondeu');
    expect(await aguardando(r)).toBeNull();
  });

  it('comprovante sem folga nas 980: nem sobe a imagem para a Meta e a conversa fica para a lojista', async () => {
    const cli = await cliente('loja', { fone: FONE(85) });
    await venda('loja', cli, 1);
    await usadas('loja', 980);
    try {
      const r = await falar('loja', FONE(85), 'comprovante');
      expect(r.resultado).toBe('IGNORADA');
      expect(wa.graphPost).not.toHaveBeenCalled();
      expect(midia.subirParaMeta).not.toHaveBeenCalled();
      expect(await aguardando({ convId: r.convId })).not.toBeNull();
    } finally { await liberar('loja'); }
  });

  it('comprovante: a Meta falha ao mandar a imagem: a resposta vira "falhou" e a conversa volta', async () => {
    const cli = await cliente('loja', { fone: FONE(86) });
    await venda('loja', cli, 1);
    wa.graphPost.mockRejectedValueOnce(Object.assign(new Error('meta fora'), { httpStatus: 500, meta: { code: 1 } }));
    const r = await falar('loja', FONE(86), 'comprovante');
    expect(r.resultado).toBe('FALHOU');
    expect((await linhasDaAura(r.convId))[0].resultado).toBe('falhou');
    expect(await aguardando({ convId: r.convId })).not.toBeNull();
    await liberar('loja');
  });
});

// ── 8. idempotencia e trava por conversa ────────────────────
describe('reentrega e mensagens em paralelo', () => {
  beforeAll(async () => { await ligar('loja', { parcelas: true, pix: true, comprovante: true, horario: true }); });

  it('a Meta reentrega a mesma mensagem: uma resposta so', async () => {
    const cli = await cliente('loja', { fone: FONE(90) });
    await parcela('loja', cli);
    const p = await preparar('loja', FONE(90), 'quanto devo');
    expect((await respostas.tratar(p)).resultado).toBe('RESPONDEU');
    expect(await respostas.tratar(p)).toMatchObject({ resultado: 'DUPLICADA' });
    expect(await respostas.tratar(p)).toMatchObject({ resultado: 'DUPLICADA' });
    expect(await outboxDaConversa(p.conversationId)).toHaveLength(1);
    expect(await linhasDaAura(p.conversationId)).toHaveLength(1);
  });

  it('a mesma mensagem chegando em duas entregas AO MESMO TEMPO: uma resposta so', async () => {
    const cli = await cliente('loja', { fone: FONE(91) });
    await parcela('loja', cli);
    const p = await preparar('loja', FONE(91), 'quanto devo');
    const rs = await Promise.all([respostas.tratar(p), respostas.tratar(p), respostas.tratar(p)]);
    expect(rs.filter((r) => r.resultado === 'RESPONDEU')).toHaveLength(1);
    expect(rs.filter((r) => r.resultado === 'DUPLICADA')).toHaveLength(2);
    expect(await outboxDaConversa(p.conversationId)).toHaveLength(1);
  });

  it('duas mensagens da cliente em 1 s pedindo a mesma coisa: responde uma vez so (trava por conversa)', async () => {
    const cli = await cliente('loja', { fone: FONE(92) });
    await parcela('loja', cli);
    const a = await preparar('loja', FONE(92), 'quanto devo');
    const b = await preparar('loja', FONE(92), 'quanto eu devo mesmo?', { quando: new Date(Date.now() + 1000) });
    const [ra, rb] = await Promise.all([respostas.tratar(a), respostas.tratar(b)]);
    expect([ra.resultado, rb.resultado].sort()).toEqual(['IGNORADA', 'RESPONDEU']);
    expect([ra, rb].find((r) => r.resultado === 'IGNORADA').motivo).toBe('REPETIDA');
    expect(await outboxDaConversa(a.conversationId)).toHaveLength(1);
  });

  it('duas mensagens em 1 s pedindo COISAS DIFERENTES: as duas respostas saem', async () => {
    const cli = await cliente('loja', { fone: FONE(93) });
    await parcela('loja', cli);
    const a = await preparar('loja', FONE(93), 'quanto devo');
    const b = await preparar('loja', FONE(93), 'e qual o horário de vocês?', { quando: new Date(Date.now() + 1000) });
    const rs = await Promise.all([respostas.tratar(a), respostas.tratar(b)]);
    expect(rs.map((r) => r.resultado)).toEqual(['RESPONDEU', 'RESPONDEU']);
    expect(await outboxDaConversa(a.conversationId)).toHaveLength(2);
  });

  it('a conversa nova (mensagem mais nova) NAO e limpa por uma resposta que ficou para tras', async () => {
    const cli = await cliente('loja', { fone: FONE(94) });
    await parcela('loja', cli);
    const a = await preparar('loja', FONE(94), 'quanto devo');
    // chegou outra mensagem ANTES de a resposta marcar: ela continua esperando a lojista
    const b = await preparar('loja', FONE(94), 'tem esse vestido no M?', { quando: new Date(Date.now() + 3000) });
    expect(b.conversationId).toBe(a.conversationId);
    expect((await respostas.tratar(a)).resultado).toBe('RESPONDEU');
    expect((await conversa(a.conversationId)).aguardando_resposta_desde).not.toBeNull();
  });
});

// ── 9. o que nao roda ───────────────────────────────────────
describe('portas: o que nao roda', () => {
  it('contato em opt-out ou telefone recusado pela Meta: nao responde', async () => {
    await ligar('loja', { parcelas: true, horario: true });
    await q(`INSERT INTO wa_contacts (company_id, phone, opted_out_at) VALUES ($1, $2, NOW())`, [ID.loja, waOutbox.normalizePhone(FONE(100))]);
    const a = await falar('loja', FONE_SEM_9(100), 'qual o horário');
    expect(a).toMatchObject({ resultado: 'IGNORADA', motivo: 'OPT_OUT' });
    await q(`INSERT INTO wa_contacts (company_id, phone, invalid_at) VALUES ($1, $2, NOW())`, [ID.loja, waOutbox.normalizePhone(FONE(101))]);
    expect((await falar('loja', FONE(101), 'qual o horário')).motivo).toBe('OPT_OUT');
    expect(await outboxDaConversa(a.convId)).toHaveLength(0);
  });

  it('dojo/federacao e loja sem WhatsApp no plano: nao respondem, mesmo com tudo ligado', async () => {
    for (const n of ['dojo', 'fechada']) await ligar(n, { horario: true });
    const d = await falar('dojo', FONE(110), 'qual o horário');
    expect(d).toMatchObject({ resultado: 'IGNORADA', motivo: 'DOJO' });
    const f = await falar('fechada', FONE(111), 'qual o horário');
    expect(f).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_WHATSAPP' });
    expect(await outboxDaConversa(d.convId)).toHaveLength(0);
    expect(await outboxDaConversa(f.convId)).toHaveLength(0);
  });

  it('numero com "precisa reconectar" nao responde', async () => {
    await ligar('reconectar', { horario: true });
    expect((await falar('reconectar', FONE(112), 'qual o horário')).resultado).toBe('RESPONDEU');
    await q('UPDATE companies SET wa_token_invalid_at = NOW() WHERE id = $1', [ID.reconectar]);
    const r = await falar('reconectar', FONE(113), 'qual o horário');
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'PRECISA_RECONECTAR' });
    expect(await outboxDaConversa(r.convId)).toHaveLength(0);
  });

  it('mensagem com mais de 15 min, que nao e texto, ou conversa resolvida: nao responde', async () => {
    await ligar('loja', { horario: true });
    const velha = await falar('loja', FONE(114), 'qual o horário', { quando: new Date(Date.now() - 16 * 60000) });
    expect(velha).toMatchObject({ resultado: 'IGNORADA', motivo: 'MENSAGEM_ANTIGA' });
    const ok = await falar('loja', FONE(115), 'qual o horário', { quando: new Date(Date.now() - 14 * 60000) });
    expect(ok.resultado).toBe('RESPONDEU');
    const foto = await falar('loja', FONE(116), '', { tipo: 'image' });
    expect(foto).toMatchObject({ resultado: 'IGNORADA', motivo: 'NAO_TEXTO' });
    const resolvida = await falar('loja', FONE(117), 'qual o horário', { status: 'resolvida' });
    expect(resolvida).toMatchObject({ resultado: 'IGNORADA', motivo: 'RESOLVIDA' });
    expect(await outboxDaConversa(resolvida.convId)).toHaveLength(0);
  });

  it('o que nao reconhece (e as negativas) fica para a lojista: nada na fila, conversa esperando', async () => {
    await ligar('loja', { parcelas: true, pix: true, comprovante: true, horario: true });
    const cli = await cliente('loja', { fone: FONE(120) });
    await parcela('loja', cli);
    for (const t of ['tem esse vestido no M?', 'já paguei o pix', 'mandei o comprovante', 'quero trocar', 'quanto devo e qual o horário', 'ok obrigada']) {
      const r = await falar('loja', FONE(120), t, { quando: new Date() });
      expect(r.resultado).toBe('IGNORADA');
      expect(await outboxDaConversa(r.convId)).toHaveLength(0);
      expect((await conversa(r.convId)).aguardando_resposta_desde).not.toBeNull();
    }
  });
});

// ── 10. "Para responder" na lista de conversas ──────────────
describe('GET /hub/conversations: para_responder', () => {
  const lista = async (chave) => {
    const res = await request(hubApp).get(`/companies/${ID[chave]}/hub/conversations?channel=whatsapp&limit=200`);
    expect(res.status).toBe(200);
    return res.body.conversations;
  };
  const de = (conversas, convId) => conversas.find((c) => c.id === convId);

  it('some quando a Aura responde, fica quando nao reconhece, e nunca aparece em conversa resolvida', async () => {
    await ligar('loja', { parcelas: true });
    const cli = await cliente('loja', { fone: FONE(130) });
    await parcela('loja', cli);
    const respondida = await falar('loja', FONE(130), 'quanto devo');
    const muda = await falar('loja', FONE(131), 'tem esse vestido no M?');
    const resolvida = await preparar('loja', FONE(132), 'oi', { status: 'resolvida' });
    const l = await lista('loja');
    expect(de(l, respondida.convId).para_responder).toBe(false);
    expect(de(l, muda.convId).para_responder).toBe(true);
    expect(de(l, resolvida.conversationId).para_responder).toBe(false);
  });
});

// ── 11. o ponto de encaixe da E5 (passo 5) ──────────────────
describe('passo 5: codigo de QR (E5 pluga em waRespostasAuraCodigo)', () => {
  let qr; let gerarSpy;
  beforeAll(async () => {
    await ligar('loja', { parcelas: true, pix: true, comprovante: true, horario: true });
    qr = jest.spyOn(codigoQr, 'reconhecer'); // sem mock, chama o original (null)
    gerarSpy = jest.spyOn(comprovante, 'gerar');
  });
  afterEach(() => { qr.mockReset(); qr.mockImplementation(async () => null); });
  afterAll(() => { qr.mockRestore(); gerarSpy.mockRestore(); });

  it('sem a E5, o passo devolve null e a decisao segue para as palavras', async () => {
    qr.mockRestore();
    try {
      expect(await codigoQr.reconhecer({ companyId: ID.loja, texto: 'Quero o comprovante da compra de 30/11 · C7K2MP' })).toBeNull();
    } finally { qr = jest.spyOn(codigoQr, 'reconhecer'); }
  });

  it('cupom: manda a imagem a quem tem o papel, sem cadastro, e sem nome nem crediario na imagem', async () => {
    const dona = await cliente('loja', { nome: 'Dona Do Cupom', fone: FONE(140) });
    const v = await venda('loja', dona, 2, { total: 175 });
    await item('loja', v, 'Vestido', { preco: 175 });
    await pagamento('loja', v, 'pix', 100); await pagamento('loja', v, 'crediario', 75);
    qr.mockResolvedValueOnce({ tipo: 'comprovante', ref: v });
    gerarSpy.mockClear();
    const r = await falar('loja', FONE(999), 'Quero o comprovante da compra de 30/11 · C7K2MP');
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'comprovante' });
    expect(wa.graphPost).toHaveBeenCalledTimes(1);
    const dados = gerarSpy.mock.calls[0][0];
    expect(dados.formas).toEqual([{ rotulo: 'Pix', valor: 100 }]);
    expect(JSON.stringify(dados)).not.toMatch(/Dona Do Cupom|crediário|parcela/i);
    expect((await linhasDaAura(r.convId))[0]).toMatchObject({ tipo: 'comprovante', ref_id: v, cliente_id: null });
    await liberar('loja');
  });

  it('cupom com a opcao Comprovante desligada, venda cancelada ou ref inexistente: nao responde', async () => {
    const dona = await cliente('loja', { fone: FONE(141) });
    const v = await venda('loja', dona, 2);
    const cancelada = await venda('loja', dona, 2, { status: 'cancelled' });
    await ligar('loja', { parcelas: true, pix: true, horario: true });
    qr.mockResolvedValue({ tipo: 'comprovante', ref: v });
    expect((await falar('loja', FONE(998), 'C7K2MP')).motivo).toBe('OPCAO_DESLIGADA');
    await ligar('loja', { parcelas: true, pix: true, comprovante: true, horario: true });
    qr.mockResolvedValue({ tipo: 'comprovante', ref: cancelada });
    expect((await falar('loja', FONE(997), 'C7K2MP')).motivo).toBe('CODIGO_SEM_VENDA');
    qr.mockResolvedValue({ tipo: 'comprovante', ref: uuid() });
    expect((await falar('loja', FONE(996), 'C7K2MP')).motivo).toBe('CODIGO_SEM_VENDA');
    expect(wa.graphPost).not.toHaveBeenCalled();
  });

  it('parcela: so com o telefone do cadastro da parcela; paga ou de outro telefone nao responde', async () => {
    const dona = await cliente('loja', { nome: 'Dona Da Parcela', fone: FONE(142) });
    const p = await parcela('loja', dona, { n: 2, total: 4 });
    const paga = await parcela('loja', dona, { n: 1, total: 4, status: 'paid', ledger: false });
    qr.mockResolvedValue({ tipo: 'pix', ref: p });
    // outro telefone: nao responde
    expect((await falar('loja', FONE(995), 'Quero pagar a parcela 2 de 4 · C7K2MP')).motivo).toBe('TELEFONE_DIFERENTE');
    // o telefone do cadastro (sem o 9): responde o Pix daquela parcela
    const ok = await falar('loja', FONE_SEM_9(142), 'Quero pagar a parcela 2 de 4 · C7K2MP');
    expect(ok).toMatchObject({ resultado: 'RESPONDEU', tipo: 'pix' });
    expect((await linhasDaAura(ok.convId))[0].ref_id).toBe(p);
    expect((await outboxDaConversa(ok.convId))[0].text_body).toMatch(/^Pix da parcela 2 de 4/);
    // parcela paga: nao responde
    qr.mockResolvedValue({ tipo: 'pix', ref: paga });
    expect((await falar('loja', FONE(142), 'Quero pagar a parcela 1 de 4 · C7K2MP', { quando: new Date(Date.now() + 2000) })).motivo).toBe('PARCELA_PAGA');
    // Pix desligado: nao responde
    await ligar('loja', { comprovante: true });
    qr.mockResolvedValue({ tipo: 'pix', ref: p });
    expect((await falar('loja', FONE(142), 'C7K2MP', { quando: new Date(Date.now() + 4000) })).motivo).toBe('OPCAO_DESLIGADA');
  });

  it('o passo 5 vem DEPOIS de 2, 3 e 4: lojista falou, 5 por dia e 980 ganham do codigo', async () => {
    await ligar('loja', { comprovante: true });
    const dona = await cliente('loja', { fone: FONE(143) });
    const v = await venda('loja', dona, 2);
    qr.mockResolvedValue({ tipo: 'comprovante', ref: v });
    expect((await falar('loja', FONE(994), 'C7K2MP', { humanaHa: 2 })).motivo).toBe('LOJISTA_FALOU');
    const cheia = await preparar('loja', FONE(993), 'C7K2MP');
    for (let i = 0; i < 5; i++) {
      await q(`INSERT INTO wa_respostas_aura (company_id, conversation_id, message_id, tipo, resultado, created_at) VALUES ($1, $2, $3, 'horario', 'respondeu', $4)`,
        [ID.loja, cheia.conversationId, `wamid.C5${++seq}`, inicioDoDia()]);
    }
    expect((await respostas.tratar(cheia)).motivo).toBe('LIMITE_DIA');
    await usadas('loja', 980);
    try { expect((await falar('loja', FONE(992), 'C7K2MP')).motivo).toBe('SEM_FOLGA'); } finally { await liberar('loja'); }
    expect(wa.graphPost).not.toHaveBeenCalled();
  });

  it('erro no passo 5 vale como "nao reconheceu" (cai nas palavras)', async () => {
    qr.mockRejectedValue(new Error('banco caiu'));
    await ligar('loja', { horario: true });
    const r = await falar('loja', FONE(991), 'qual o horário');
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'horario' });
  });
});

// ── 12. o webhook ───────────────────────────────────────────
describe('webhook', () => {
  const assinar = (body) => `sha256=${crypto.createHmac('sha256', 'secret-test-resp-aura').update(JSON.stringify(body)).digest('hex')}`;
  async function chegar(chave, fone, texto) {
    const body = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA-RESP', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { phone_number_id: PN(chave), display_phone_number: '5511956305269' },
        contacts: [{ wa_id: fone, profile: { name: 'Cliente Teste' } }],
        messages: [{ from: fone, id: `wamid.WEB${++seq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: texto } }],
      } }] }],
    };
    const res = await request(webhookApp).post('/webhooks/whatsapp').set('x-hub-signature-256', assinar(body))
      .set('content-type', 'application/json').send(JSON.stringify(body));
    expect(res.status).toBe(200);
  }

  it('com WA_HUB_LOJAS_LIGADO desligada NADA acontece (nem conversa, nem resposta)', async () => {
    delete process.env.WA_HUB_LOJAS_LIGADO;
    await ligar('web', { parcelas: true });
    const cli = await cliente('web', { nome: 'Via Web', fone: FONE(150) });
    await parcela('web', cli);
    await chegar('web', FONE(150), 'quanto devo');
    await new Promise((r) => setTimeout(r, 800));
    expect((await q('SELECT 1 FROM hub_conversations WHERE company_id = $1', [ID.web])).rows).toHaveLength(0);
    expect((await q(`SELECT 1 FROM wa_outbox WHERE company_id = $1 AND source_type = 'resposta_aura'`, [ID.web])).rows).toHaveLength(0);
    expect((await q('SELECT 1 FROM wa_respostas_aura WHERE company_id = $1', [ID.web])).rows).toHaveLength(0);
  });

  it('com a trava ligada: a conversa e gravada e a Aura responde, sem atrasar o webhook', async () => {
    process.env.WA_HUB_LOJAS_LIGADO = '1';
    try {
      await ligar('webLigado', { parcelas: true });
      const cli = await cliente('webLigado', { nome: 'Via Hub', fone: FONE(151) });
      await parcela('webLigado', cli);
      await chegar('webLigado', FONE(151), 'Quanto eu devo?');
      const fila = await esperar(async () => {
        const { rows } = await q(`SELECT * FROM wa_outbox WHERE company_id = $1 AND source_type = 'resposta_aura'`, [ID.webLigado]);
        return rows.length ? rows : null;
      });
      expect(fila).toHaveLength(1);
      expect(fila[0].text_body).toMatch(/^Oi, Via\. No seu crediário da Loja webLigado estão em aberto:/);
      const conv = await um('SELECT aguardando_resposta_desde, status FROM hub_conversations WHERE company_id = $1', [ID.webLigado]);
      expect(conv.status).toBe('precisa_humano');
      expect(await esperar(async () => (await um('SELECT aguardando_resposta_desde FROM hub_conversations WHERE company_id = $1', [ID.webLigado])).aguardando_resposta_desde === null)).toBe(true);
    } finally { delete process.env.WA_HUB_LOJAS_LIGADO; }
  });

  it('com a trava ligada e a opcao desligada: grava a conversa e fica "Para responder"', async () => {
    process.env.WA_HUB_LOJAS_LIGADO = '1';
    try {
      await q('DELETE FROM wa_respostas_aura_config WHERE company_id = $1', [ID.web]);
      await chegar('web', FONE(152), 'quanto devo');
      const conv = await esperar(async () => um('SELECT aguardando_resposta_desde FROM hub_conversations WHERE company_id = $1', [ID.web]));
      expect(conv.aguardando_resposta_desde).not.toBeNull();
      await new Promise((r) => setTimeout(r, 500));
      expect((await q(`SELECT 1 FROM wa_outbox WHERE company_id = $1 AND source_type = 'resposta_aura'`, [ID.web])).rows).toHaveLength(0);
    } finally { delete process.env.WA_HUB_LOJAS_LIGADO; }
  });
});
