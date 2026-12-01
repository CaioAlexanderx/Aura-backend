// ============================================================
// AURA. — QR do WhatsApp nos papeis (E5, 29/11/2026) — Postgres real. Nada e enviado a ninguem (Meta mockada).
//
// Cobre: o cupom (80, preview, A4) e o carne (bobina e A4) com ?wa_qr=1 num banco de verdade; o codigo e reaproveitado
// na 2a via; parcela paga sem QR; resposta desligada, papel desligado, sem numero, dojo e sem WhatsApp = papel sem QR;
// criacao concorrente do codigo; GET/PUT /whatsapp/papeis; e o caminho de volta: a mensagem pronta (cada forma) chega na
// E4 e responde com a imagem SEM nome e SEM crediario / com o Pix da parcela, so para o telefone do cadastro; codigo de
// outra loja nao responde; limite de tentativas. Loja ficticia: Lume Moda.
//
// wa_messages e as colunas wa_* de companies nascem fora do schema do CI: o teste cria (IF NOT EXISTS).
// ============================================================
'use strict';

process.env.WA_VERIFY_TOKEN = 'verify-qr-papeis';
process.env.WA_APP_SECRET = 'secret-test-qr-papeis';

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

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const sharp = require('sharp');
const jsQR = require('jsqr');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(120000);

const R = require('../src/services/waFilaRegras');
const HOJE = R.hojeBRT(new Date());

const NOMES = ['loja', 'outra', 'semNumero', 'dojo', 'fechada'];
const ID = { dono: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const PN = (n) => `PN-QR-${ID[n].slice(0, 8)}`;
const DISPLAY = '(11) 98765-0000';
const NUMERO = '5511987650000';

let pool; let printApp; let papeisApp; let respostas; let waOutbox; let wa; let waQr; let codigoQr; let comprovante;
let seq = 0;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const FONE = (n) => `55119${String(30000000 + n)}`;
const seg = (d) => new Date(Math.floor(d.getTime() / 1000) * 1000);

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_qr_codigos WHERE company_id = ANY($1)',
    'DELETE FROM wa_papeis_config WHERE company_id = ANY($1)',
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

async function loja(chave, extra = {}) {
  const o = { plan: 'negocio', billing: 'active', sub: 'sub_x', numero: true, ...extra };
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id,
                            wa_phone_number_id, wa_phone_display, wa_access_token)
     VALUES ($1, $2, $3, $3, $4, $5, '2100-01-01', $6, $7, $8, $9)`,
    [ID[chave], ID.dono, 'Lume Moda', o.plan, o.billing, o.sub, o.numero ? PN(chave) : null, o.numero ? DISPLAY : null, o.numero ? 'tok' : null]
  );
  if (o.vertical) await q('UPDATE companies SET vertical = $2, vertical_active = $2 WHERE id = $1', [ID[chave], o.vertical]);
  await q(`INSERT INTO digital_channel_config (company_id, pix_key, pix_key_type) VALUES ($1, 'pix@example.test', 'EMAIL')`, [ID[chave]]);
}

const ligar = (chave, o = {}) => q(
  `INSERT INTO wa_respostas_aura_config (company_id, parcelas, pix, comprovante, horario) VALUES ($1, $2, $3, $4, false)
   ON CONFLICT (company_id) DO UPDATE SET parcelas = $2, pix = $3, comprovante = $4`,
  [ID[chave], !!o.parcelas, !!o.pix, !!o.comprovante]);
const papeis = (chave, cupom, carne) => q(
  `INSERT INTO wa_papeis_config (company_id, cupom, carne) VALUES ($1, $2, $3)
   ON CONFLICT (company_id) DO UPDATE SET cupom = $2, carne = $3`, [ID[chave], cupom, carne]);

async function cliente(chave, { nome = 'Maria Souza', fone } = {}) {
  seq += 1;
  return (await um(`INSERT INTO customers (company_id, name, phone, is_active) VALUES ($1, $2, $3, true) RETURNING id`,
    [ID[chave], nome, fone === undefined ? FONE(seq) : fone])).id;
}
async function parcela(chave, cli, { dias = -20, valor = 89.9, status = 'pending', n = 1, total = 3, ledger = true } = {}) {
  if (ledger) await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', $3)`, [ID[chave], cli, valor]);
  return (await um(
    `INSERT INTO credit_installments (company_id, customer_id, sale_id, installment_number, total_installments, amount_due, covered_amount, due_date, status)
     VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, 0, $6::date, $7) RETURNING id`,
    [ID[chave], cli, n, total, valor, R.somarDias(HOJE, -dias), status]
  )).id;
}
async function venda(chave, cli, { total = 100 } = {}) {
  const v = await um(
    `INSERT INTO sales (company_id, customer_id, total_amount, discount_amount, status, type, payment_method, created_at)
     VALUES ($1, $2, $3, 0, 'completed', 'sale', 'pix', NOW() - interval '2 hours') RETURNING id`, [ID[chave], cli, total]);
  const p = await um(`INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, 'Saia midi', $2, 5) RETURNING id`, [ID[chave], total]);
  await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, discount, total_price) VALUES ($1, $2, 1, $3, 0, $3)`, [v.id, p.id, total]);
  return v.id;
}

async function preparar(chave, fone, texto, { quando = new Date() } = {}) {
  const q0 = seg(quando);
  const conv = await um(
    `INSERT INTO hub_conversations (company_id, channel, external_id, customer_name, last_inbound_at, last_message_at, aguardando_resposta_desde, status)
     VALUES ($1, 'whatsapp', $2, 'Perfil', $3, $3, $3, 'precisa_humano')
     ON CONFLICT (company_id, channel, external_id) DO UPDATE SET
       last_inbound_at = GREATEST(hub_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
       aguardando_resposta_desde = COALESCE(hub_conversations.aguardando_resposta_desde, EXCLUDED.aguardando_resposta_desde)
     RETURNING id`,
    [ID[chave], waOutbox.normalizePhone(fone), q0]);
  seq += 1;
  const msg = { from: fone, id: `wamid.INQR${seq}`, timestamp: String(Math.floor(q0.getTime() / 1000)), type: 'text', text: { body: texto } };
  return { companyId: ID[chave], msg, conversationId: conv.id, agora: new Date(Math.max(Date.now(), q0.getTime())) };
}
const falar = async (chave, fone, texto, o = {}) => {
  const p = await preparar(chave, fone, texto, o);
  const r = await respostas.tratar(p);
  return { ...r, convId: p.conversationId };
};
const outbox = (convId) => q(`SELECT * FROM wa_outbox WHERE hub_conversation_id = $1 AND source_type = 'resposta_aura' ORDER BY created_at, id`, [convId]).then((r) => r.rows);

const imprimir = async (chave, rota) => (await request(printApp).get(`/companies/${ID[chave]}/print/${rota}`)).text;
const blocos = (html) => (html.match(/data-wa-qr="1"/g) || []).length;
const svgs = (html) => (html.match(/<svg[^>]*aria-label="QR Code do WhatsApp"[\s\S]*?<\/svg>/g) || []);
async function decodificar(svg) {
  const { data, info } = await sharp(Buffer.from(svg), { density: 300 }).resize(700, 700).flatten({ background: '#fff' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const r = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  return r && r.data;
}
const textoDoQr = (url) => decodeURIComponent(url.split('?text=')[1]);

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
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_waba_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_number_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_display VARCHAR(20)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_access_token TEXT');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_connected_at TIMESTAMPTZ');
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
  waQr = require('../src/services/waQrPapeis');
  codigoQr = require('../src/services/waRespostasAuraCodigo');
  comprovante = require('../src/services/waComprovanteImagem');

  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES ($1, $2, 'x', 'Fixture QR', false)`,
    [ID.dono, `fixture-${ID.dono}@example.test`]);
  await loja('loja'); await loja('outra'); await loja('semNumero', { numero: false });
  await loja('dojo', { plan: 'essencial', billing: 'trial', sub: null, vertical: 'karate_dojo' });
  await loja('fechada', { plan: 'essencial', billing: 'active' });

  printApp = express(); printApp.use(express.json());
  printApp.use('/companies/:id/print', require('../src/routes/print'));
  papeisApp = express(); papeisApp.use(express.json());
  papeisApp.use('/companies/:id', require('../src/routes/waPapeis'));
});

afterAll(async () => {
  if (!pool) return;
  await new Promise((r) => setTimeout(r, 300));
  await limpar();
  await pool.end();
});

beforeEach(() => { jest.clearAllMocks(); codigoQr.zerarTentativas(); });

describe('impressao com ?wa_qr=1 (banco real)', () => {
  let cli; let v; let p1; let p2; let paga;
  beforeAll(async () => {
    await ligar('loja', { pix: true, comprovante: true });
    await papeis('loja', true, true); // sem linha o papel sai desligado (487)
    cli = await cliente('loja', { nome: 'Dona Da Compra', fone: FONE(900) });
    v = await venda('loja', cli, { total: 319.8 });
    paga = await parcela('loja', cli, { n: 1, total: 3, status: 'paid', ledger: false });
    p1 = await parcela('loja', cli, { n: 2, total: 3 });
    p2 = await parcela('loja', cli, { n: 3, total: 3 });
  });

  it('sem o parametro o HTML nao muda e nada e gravado', async () => {
    const antes = (await um('SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1', [ID.loja])).n;
    for (const rota of [`receipt/${v}`, `receipt/${v}/preview`, `receipt/${v}/a4`, `credit/${cli}/carne`, `credit/${cli}/carne?format=a4`]) {
      expect(blocos(await imprimir('loja', rota))).toBe(0);
    }
    expect((await um('SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1', [ID.loja])).n).toBe(antes);
  });

  it('cupom 80, preview e A4: QR com o numero da loja e a mensagem pronta; a 2a via reaproveita o codigo', async () => {
    const htmls = [];
    for (const rota of [`receipt/${v}?wa_qr=1`, `receipt/${v}/preview?wa_qr=1`, `receipt/${v}/a4?wa_qr=1`, `receipt/${v}?wa_qr=1&entrega=1`]) htmls.push(await imprimir('loja', rota));
    for (const h of htmls) {
      expect(blocos(h)).toBe(1);
      expect(h).toContain('Aponte a câmera e receba este comprovante no seu WhatsApp');
    }
    const lidos = [];
    for (const h of htmls) lidos.push(await decodificar(svgs(h)[0]));
    expect(lidos.every((u) => u.startsWith(`https://wa.me/${NUMERO}?text=`))).toBe(true);
    const linhas = (await q(`SELECT codigo, ref_id, tipo FROM wa_qr_codigos WHERE company_id = $1 AND tipo = 'cupom'`, [ID.loja])).rows;
    expect(linhas).toHaveLength(1);
    expect(linhas[0]).toMatchObject({ ref_id: v, tipo: 'cupom' });
    expect(new Set(lidos.map(textoDoQr)).size).toBe(1);
    expect(textoDoQr(lidos[0])).toMatch(/^Quero o comprovante da compra de \d{2}\/\d{2} · [A-HJKMNP-Z2-9]{6}$/);
    expect(textoDoQr(lidos[0]).endsWith(linhas[0].codigo)).toBe(true);
  });

  it('carne na bobina: UM bloco sem codigo (nada gravado); no A4, um por parcela em aberto (a paga fica sem QR)', async () => {
    const a = await imprimir('loja', `credit/${cli}/carne?wa_qr=1`);
    expect(blocos(a)).toBe(1);
    expect(textoDoQr(await decodificar(svgs(a)[0]))).toBe('Me manda o Pix da minha parcela');
    expect((await um(`SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1 AND tipo = 'parcela'`, [ID.loja])).n).toBe(0);
    const b = await imprimir('loja', `credit/${cli}/carne?wa_qr=1&format=a4`);
    expect(blocos(b)).toBe(2);
    const textos = [];
    for (const sv of svgs(b)) textos.push(textoDoQr(await decodificar(sv)));
    expect(textos.map((t) => t.replace(/ · .*/, '')).sort()).toEqual(['Quero pagar a parcela 2 de 3', 'Quero pagar a parcela 3 de 3']);
    const linhas = (await q(`SELECT ref_id FROM wa_qr_codigos WHERE company_id = $1 AND tipo = 'parcela'`, [ID.loja])).rows.map((r) => r.ref_id).sort();
    expect(linhas).toEqual([p1, p2].sort());
    expect(linhas).not.toContain(paga);
  });

  it('resposta desligada, papel desligado, sem numero, dojo e sem WhatsApp: o papel sai sem QR', async () => {
    const rotas = (id, c, vv) => [`receipt/${vv}?wa_qr=1`, `credit/${c}/carne?wa_qr=1`, `credit/${c}/carne?wa_qr=1&format=a4`];
    // resposta desligada
    await ligar('loja', { parcelas: true });
    for (const r of rotas(ID.loja, cli, v)) expect(blocos(await imprimir('loja', r))).toBe(0);
    // so o Pix desligado: o cupom sai, o carne nao (e o inverso)
    await ligar('loja', { comprovante: true });
    expect(blocos(await imprimir('loja', `receipt/${v}?wa_qr=1`))).toBe(1);
    expect(blocos(await imprimir('loja', `credit/${cli}/carne?wa_qr=1`))).toBe(0);
    await ligar('loja', { pix: true });
    expect(blocos(await imprimir('loja', `receipt/${v}?wa_qr=1`))).toBe(0);
    expect(blocos(await imprimir('loja', `credit/${cli}/carne?wa_qr=1`))).toBe(1);
    await ligar('loja', { pix: true, comprovante: true });
    // papel desligado
    await papeis('loja', false, true);
    expect(blocos(await imprimir('loja', `receipt/${v}?wa_qr=1`))).toBe(0);
    expect(blocos(await imprimir('loja', `credit/${cli}/carne?wa_qr=1`))).toBe(1);
    await papeis('loja', true, false);
    expect(blocos(await imprimir('loja', `receipt/${v}?wa_qr=1`))).toBe(1);
    expect(blocos(await imprimir('loja', `credit/${cli}/carne?wa_qr=1`))).toBe(0);
    await papeis('loja', true, true);
    // sem numero conectado / dojo / sem WhatsApp
    for (const chave of ['semNumero', 'dojo', 'fechada']) {
      await ligar(chave, { pix: true, comprovante: true });
      const c = await cliente(chave, { fone: FONE(910) });
      await parcela(chave, c);
      const vv = await venda(chave, c);
      expect(blocos(await imprimir(chave, `receipt/${vv}?wa_qr=1`))).toBe(0);
      expect(blocos(await imprimir(chave, `credit/${c}/carne?wa_qr=1`))).toBe(0);
      expect((await um('SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1', [ID[chave]])).n).toBe(0);
    }
  });

  it('criacao concorrente: 20 impressoes ao mesmo tempo, um codigo por venda e por parcela', async () => {
    const outraVenda = await venda('loja', cli);
    const todas = await Promise.all(Array.from({ length: 20 }, () => waQr.garantirCodigos(ID.loja, 'cupom', [outraVenda])));
    expect(new Set(todas.map((m) => m.get(outraVenda))).size).toBe(1);
    const muitas = Array.from({ length: 20 }, () => waQr.garantirCodigos(ID.loja, 'parcela', [p1, p2, paga]));
    const rs = await Promise.all(muitas);
    for (const m of rs) { expect(m.get(p1)).toBe(rs[0].get(p1)); expect(m.get(p2)).toBe(rs[0].get(p2)); }
    expect((await um(`SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1 AND tipo = 'cupom' AND ref_id = $2`, [ID.loja, outraVenda])).n).toBe(1);
    expect((await um(`SELECT count(DISTINCT codigo)::int AS n FROM wa_qr_codigos WHERE company_id = $1`, [ID.loja])).n)
      .toBe((await um(`SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1`, [ID.loja])).n);
  });

  it('carne com 60 parcelas em aberto: todas com QR e as consultas de codigo em lote', async () => {
    const c = await cliente('loja', { fone: FONE(901) });
    for (let i = 1; i <= 60; i++) await parcela('loja', c, { n: i, total: 60, dias: -i });
    const t0 = Date.now();
    const h = await imprimir('loja', `credit/${c}/carne?wa_qr=1&format=a4`);
    expect(blocos(h)).toBe(60);
    expect(blocos(await imprimir('loja', `credit/${c}/carne?wa_qr=1`))).toBe(1); // bobina: um bloco so
    expect(Date.now() - t0).toBeLessThan(1500 + 4000);
    expect((await um(`SELECT count(*)::int AS n FROM wa_qr_codigos WHERE company_id = $1 AND tipo = 'parcela'`, [ID.loja])).n).toBeGreaterThanOrEqual(60);
  });
});

describe('GET/PUT /whatsapp/papeis (banco real)', () => {
  const url = (c) => `/companies/${ID[c]}/whatsapp/papeis`;
  it('sem linha = desligado; PUT liga um de cada vez, grava so o pedido e guarda o texto da loja', async () => {
    await q('DELETE FROM wa_papeis_config WHERE company_id = $1', [ID.loja]);
    await ligar('loja', { pix: true, comprovante: true });
    let r = await request(papeisApp).get(url('loja'));
    expect(r.status).toBe(200);
    expect(r.body.cupom).toMatchObject({ ligado: false, sai: false, motivo: 'Desligado: o papel sai como hoje.', personalizado: false });
    expect(r.body.carne).toMatchObject({ ligado: false, sai: false, motivo: 'Desligado: o papel sai como hoje.', personalizado: false });
    expect(r.body.cartaz).toMatchObject({ disponivel: true, telefone: DISPLAY, loja: 'Lume Moda', crediario: true });
    expect(r.body.cartaz.url).toBe(`https://wa.me/${NUMERO}?text=Oi!%20Vim%20pelo%20cartaz%20da%20loja.`);
    r = await request(papeisApp).put(url('loja')).send({ carne: true });
    expect(r.body.carne).toMatchObject({ ligado: true, sai: true, motivo: null });
    expect(r.body.cupom.ligado).toBe(false);
    expect(await um('SELECT cupom, carne, texto_cupom, texto_carne FROM wa_papeis_config WHERE company_id = $1', [ID.loja]))
      .toEqual({ cupom: false, carne: true, texto_cupom: null, texto_carne: null });
    r = await request(papeisApp).put(url('loja')).send({ texto_cupom: 'Comprovante pelo Zap' });
    expect(r.body.cupom).toMatchObject({ ligado: false, texto: 'Comprovante pelo Zap', personalizado: true });
    expect(r.body.carne.ligado).toBe(true);
    r = await request(papeisApp).put(url('loja')).send({ texto_cupom: null });
    expect(r.body.cupom.personalizado).toBe(false);
    r = await request(papeisApp).put(url('loja')).send({ texto_carne: 'x'.repeat(71) });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'TEXTO_INVALIDO', campo: 'texto_carne' });
    await ligar('loja', { pix: true });
    r = await request(papeisApp).put(url('loja')).send({ cupom: true });
    expect(r.body.cupom).toEqual(expect.objectContaining({ ligado: true, sai: false, motivo: 'Sai quando a resposta de comprovante estiver ligada.' }));
    await ligar('loja', { comprovante: true });
    r = await request(papeisApp).put(url('loja')).send({ carne: false });
    expect(r.body.carne).toMatchObject({ ligado: false, motivo: 'Desligado: o papel sai como hoje.' });
    expect((await request(papeisApp).put(url('loja')).send({ cupom: 'x' })).status).toBe(400);
    await papeis('loja', true, true);
    await ligar('loja', { pix: true, comprovante: true });
  });
  it('impressao com o texto da loja (escapado) e linha antiga da 485 continua ligada', async () => {
    await q(`UPDATE wa_papeis_config SET texto_cupom = $2 WHERE company_id = $1`, [ID.loja, 'Joao & <i>Maria</i>']);
    const c = await cliente('loja', { fone: FONE(920) });
    const v = await venda('loja', c);
    const h = await imprimir('loja', `receipt/${v}?wa_qr=1`);
    expect(h).toContain('Joao &amp; &lt;i&gt;Maria&lt;/i&gt;');
    await q(`UPDATE wa_papeis_config SET texto_cupom = NULL WHERE company_id = $1`, [ID.loja]);
    expect(blocos(await imprimir('loja', `receipt/${v}?wa_qr=1`))).toBe(1);
  });
  it('sem numero: motivo e cartaz indisponivel; dojo 403; sem WhatsApp 403', async () => {
    await papeis('semNumero', true, true); // sem linha o papel esta desligado e o motivo seria outro
    const r = await request(papeisApp).get(url('semNumero'));
    expect(r.status).toBe(200);
    expect(r.body.cupom).toMatchObject({ sai: false, motivo: 'Conecte o número da loja.' });
    expect(r.body.cartaz).toMatchObject({ disponivel: false, url: null, motivo: 'Conecte o número da loja.' });
    const d = await request(papeisApp).get(url('dojo'));
    expect(d.status).toBe(403); expect(d.body.code).toBe('RESPOSTAS_INDISPONIVEL');
    const f = await request(papeisApp).put(url('fechada')).send({ cupom: false });
    expect(f.status).toBe(403);
  });
});

describe('a mensagem pronta chega na E4 (codigo reconhecido de verdade)', () => {
  let gerar; let dona; let v; let p; let codVenda; let codParcela; let codOutra;
  beforeAll(async () => {
    await ligar('loja', { parcelas: true, pix: true, comprovante: true });
    await ligar('outra', { pix: true, comprovante: true });
    await papeis('loja', true, true); await papeis('outra', true, true);
    dona = await cliente('loja', { nome: 'Dona Do Cupom', fone: FONE(920) });
    v = await venda('loja', dona, { total: 175 });
    await q(`UPDATE sales SET payment_method = 'crediario' WHERE id = $1`, [v]);
    await q(`INSERT INTO sale_payments (sale_id, company_id, method, amount) VALUES ($1, $2, 'pix', 100), ($1, $2, 'crediario', 75)`, [v, ID.loja]);
    p = await parcela('loja', dona, { n: 3, total: 5 });
    codVenda = (await waQr.garantirCodigos(ID.loja, 'cupom', [v])).get(v);
    codParcela = (await waQr.garantirCodigos(ID.loja, 'parcela', [p])).get(p);
    const vo = await venda('outra', await cliente('outra', { fone: FONE(921) }));
    codOutra = (await waQr.garantirCodigos(ID.outra, 'cupom', [vo])).get(vo);
    gerar = jest.spyOn(comprovante, 'gerar');
  });
  afterAll(() => gerar.mockRestore());
  let contador = 0;
  const midiaEnviada = () => wa.graphPost.mock.calls.length === 1;
  const depois = (s) => ({ quando: new Date(Date.now() + s * 1000) });

  it.each([
    ['forma pronta, maiuscula', (c) => `Quero o comprovante da compra de 30/11 · ${c}`],
    ['minuscula', (c) => `quero o comprovante da compra de 30/11 · ${c.toLowerCase()}`],
    ['sem o ponto do meio', (c) => `Quero o comprovante da compra de 30/11 ${c}`],
    ['com texto antes', (c) => `Oi, tudo bem? Quero o comprovante da compra de 30/11 · ${c}`],
    ['codigo isolado', (c) => c.toLowerCase()],
  ])('comprovante: %s -> imagem sem nome, CPF, endereco nem crediario, para quem NAO tem cadastro', async (_n, f) => {
    gerar.mockClear(); wa.graphPost.mockClear();
    const r = await falar('loja', FONE(950 + (contador += 1)), f(codVenda));
    expect(r).toMatchObject({ resultado: 'RESPONDEU', tipo: 'comprovante' });
    expect(wa.graphPost).toHaveBeenCalledTimes(1);
    const dados = gerar.mock.calls[0][0];
    expect(dados.formas).toEqual([{ rotulo: 'Pix', valor: 100 }]);
    expect(JSON.stringify(dados)).not.toMatch(/Dona Do Cupom|crediário|crediario|parcela|cpf/i);
    expect(midiaEnviada()).toBe(true);
  });

  it('parcela: so o telefone do cadastro recebe o Pix; outro telefone fica para a lojista', async () => {
    const texto = `Quero pagar a parcela 3 de 5 · ${codParcela}`;
    const outro = await falar('loja', FONE(930), texto);
    expect(outro).toMatchObject({ resultado: 'IGNORADA', motivo: 'TELEFONE_DIFERENTE' });
    expect(await outbox(outro.convId)).toHaveLength(0);
    const ok = await falar('loja', FONE(920), texto, depois(3));
    expect(ok).toMatchObject({ resultado: 'RESPONDEU', tipo: 'pix' });
    expect((await outbox(ok.convId))[0].text_body).toMatch(/^Pix da parcela 3 de 5/);
  });

  it('bobina do carne: "Me manda o Pix da minha parcela" -> Pix da parcela mais antiga em aberto, so para o telefone do cadastro', async () => {
    const c2 = await cliente('loja', { nome: 'Cliente Bobina', fone: FONE(960) });
    const velha = await parcela('loja', c2, { n: 1, total: 2, dias: 40 });
    await parcela('loja', c2, { n: 2, total: 2, dias: -10 });
    const texto = 'Me manda o Pix da minha parcela';
    const sem = await falar('loja', FONE(961), texto);
    expect(sem).toMatchObject({ resultado: 'IGNORADA', motivo: 'SEM_CADASTRO' });
    expect(await outbox(sem.convId)).toHaveLength(0);
    const ok = await falar('loja', FONE(960), texto, depois(8));
    expect(ok).toMatchObject({ resultado: 'RESPONDEU', tipo: 'pix' });
    expect((await outbox(ok.convId))[0].text_body).toMatch(/^Pix da parcela 1 de 2/);
    expect((await q('SELECT ref_id FROM wa_respostas_aura WHERE conversation_id = $1', [ok.convId])).rows[0].ref_id).toBe(velha);
  });

  it('parcela paga: nao responde', async () => {
    await q(`UPDATE credit_installments SET status = 'paid', covered_amount = amount_due WHERE id = $1`, [p]);
    const r = await falar('loja', FONE(920), `Quero pagar a parcela 3 de 5 · ${codParcela}`, depois(6));
    expect(r).toMatchObject({ resultado: 'IGNORADA' });
    expect(r.motivo).toBe('PARCELA_PAGA');
    await q(`UPDATE credit_installments SET status = 'pending', covered_amount = 0 WHERE id = $1`, [p]);
  });

  it('codigo de outra loja nao responde o comprovante (cai nas palavras)', async () => {
    gerar.mockClear();
    const r = await falar('loja', FONE(931), `Quero o comprovante da compra de 30/11 · ${codOutra}`);
    expect(r.resultado).toBe('IGNORADA');
    expect(gerar).not.toHaveBeenCalled();
  });

  it('resposta desligada: o codigo existe mas nao responde', async () => {
    await ligar('loja', { parcelas: true, pix: true });
    gerar.mockClear();
    const r = await falar('loja', FONE(932), `Quero o comprovante da compra de 30/11 · ${codVenda}`);
    expect(r).toMatchObject({ resultado: 'IGNORADA', motivo: 'OPCAO_DESLIGADA' });
    expect(gerar).not.toHaveBeenCalled();
    await ligar('loja', { parcelas: true, pix: true, comprovante: true });
  });

  it('mais de 10 codigos inexistentes do mesmo telefone em 1 h: para de consultar', async () => {
    const fone = FONE(940);
    for (let i = 0; i < 11; i++) {
      await falar('loja', fone, `Quero o comprovante da compra de 30/11 · ZZZZ${2 + (i % 8)}${2 + ((i * 3) % 8)}`, depois(10 + i));
    }
    gerar.mockClear();
    const r = await falar('loja', fone, `Quero o comprovante da compra de 30/11 · ${codVenda}`, depois(40));
    expect(r.resultado).toBe('IGNORADA');
    expect(gerar).not.toHaveBeenCalled();
    // outro telefone nao e afetado
    const ok = await falar('loja', FONE(941), `Quero o comprovante da compra de 30/11 · ${codVenda}`, depois(45));
    expect(ok.resultado).toBe('RESPONDEU');
  });
});
