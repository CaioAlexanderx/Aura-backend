// ============================================================
// AURA. — Documentos da conversa do WhatsApp: comprovante, carne e vale-troca (E6, 29/11/2026) — Postgres real.
//
// Cada teste prova uma regra do contrato e falharia sem ela. Nada e enviado a ninguem: a Meta e mockada (upload da
// midia e graphPost); o PNG que "subiria" e capturado e conferido (assinatura PNG, QR decodificado com jsqr).
//   GET /documentos: so a cliente LIGADA a conversa (nunca o telefone); sem cadastro, cadastro inativo ou de outra loja
//   = sem documentos; vendas nao canceladas, ate 10, ultimos 180 dias; vale desligado/vencido com o motivo; carne
//   (ledger) com o total e "Nenhuma parcela em aberto".
//   POST /send: venda de outra cliente/loja/cancelada/antiga/lixo = 404 e NADA gravado ou enviado; vale = o mesmo QR e o
//   mesmo prazo do cupom; carne ate 24 linhas; janela fechada, freio 980 e sem credenciais recusam sem gravar nada;
//   cada documento gasta 1 resposta do mes; quem mandou fica com a conversa.
// ============================================================
'use strict';

jest.mock('../src/services/whatsapp', () => ({
  sendTemplate: jest.fn(), sendText: jest.fn(),
  graphPost: jest.fn(async () => ({ messages: [{ id: `wamid.DOC${Math.random()}` }] })),
  graphError: jest.fn((d) => new Error(JSON.stringify(d))),
}));
const mockUploads = [];
jest.mock('../src/services/hubWhatsappMidia', () => ({
  ...jest.requireActual('../src/services/hubWhatsappMidia'),
  subirParaMeta: jest.fn(async (_creds, buffer, mime) => { mockUploads.push({ buffer, mime }); return 'MEDIA-DOC'; }),
  guardar: jest.fn(async () => null),
}));
jest.mock('../src/services/webPush', () => ({
  ...jest.requireActual('../src/services/webPush'),
  notifyCompany: jest.fn(async () => ({ enviados: 0, removidos: 0, falhas: 0 })),
}));

const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const jsQR = require('jsqr');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(120000);

const NOMES = ['lume', 'outra', 'limite', 'semwa'];
const ID = { dono: uuid(), julia: uuid(), outraDona: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const USUARIOS = [ID.dono, ID.julia, ID.outraDona];
const PN = (n) => `PN-DOC-${ID[n].slice(0, 8)}`;
const hub = (loja) => `/companies/${ID[loja]}/hub`;
const PNG_ASSINATURA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let pool; let app; let wa; let midia; let seq = 0;
let cliA; let cliB; let cliInativa; let cliOutra; let cliC; let cliVazia;
let convA; let convSem; let convInativa; let convOutraLoja; let convC; let convVazia; let convFechada;
let v1; let v2; let vCancelada; let vAntiga; let vB; let vOutra; let vVencida;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const esperar = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return fn(); };
const diasAtras = (n) => new Date(Date.now() - n * 86400000 - 3600000).toISOString();

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_respostas_mes WHERE company_id = ANY($1)',
    'DELETE FROM hub_agent_events WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_messages WHERE company_id = ANY($1)',
    'DELETE FROM customer_credit_transactions WHERE company_id = ANY($1)',
    'DELETE FROM credit_installments WHERE company_id = ANY($1)',
    'DELETE FROM sale_payments WHERE company_id = ANY($1)',
    'DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE company_id = ANY($1))',
    'DELETE FROM sales WHERE company_id = ANY($1)',
    'DELETE FROM products WHERE company_id = ANY($1)',
    'DELETE FROM customers WHERE company_id = ANY($1)',
    'DELETE FROM digital_channel_config WHERE company_id = ANY($1)',
    'DELETE FROM company_members WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [USUARIOS]); } catch (_) { /* idem */ }
}

async function criarLoja(chave, { dono = ID.dono, nome = `Loja ${chave}`, pdv = {}, comWa = true } = {}) {
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token, pdv_settings)
     VALUES ($1, $2, $3, $3, 'negocio', 'active', '2100-01-01', 'sub_x', $4, $5, $6)`,
    [ID[chave], dono, nome, comWa ? PN(chave) : null, comWa ? 'tok' : null, JSON.stringify(pdv)]
  );
}
async function cliente(chave, nome, { ativo = true } = {}) {
  seq += 1;
  return (await um(`INSERT INTO customers (company_id, name, phone, is_active) VALUES ($1, $2, $3, $4) RETURNING id`,
    [ID[chave], nome, `1198${String(1000000 + seq)}`, ativo])).id;
}
async function conversa(chave, clienteId, { aberta = true } = {}) {
  seq += 1;
  const ult = aberta ? "NOW() - interval '1 hour'" : "NOW() - interval '30 hours'";
  return (await um(
    `INSERT INTO hub_conversations (company_id, channel, external_id, customer_name, customer_id, status, last_inbound_at, last_message_at)
     VALUES ($1, 'whatsapp', $2, 'Perfil WhatsApp', $3, 'humano', ${ult}, ${ult}) RETURNING id`,
    [ID[chave], `55119${String(40000000 + seq)}`, clienteId])).id;
}
async function venda(chave, cli, quando, { status = 'completed', total = 189.9, itens = ['Saia midi plissada'], hidden = false } = {}) {
  const v = await um(
    `INSERT INTO sales (company_id, customer_id, total_amount, discount_amount, status, type, payment_method, created_at, hidden_at)
     VALUES ($1, $2, $3, 0, $4, 'sale', 'pix', $5, $6) RETURNING id`,
    [ID[chave], cli, total, status, quando, hidden ? new Date() : null]);
  for (const nome of itens) {
    const p = await um(`INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, $2, $3, 5) RETURNING id`, [ID[chave], nome, total / itens.length]);
    await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, discount, total_price) VALUES ($1, $2, 1, $3, 0, $3)`, [v.id, p.id, total / itens.length]);
  }
  await q(`INSERT INTO sale_payments (sale_id, company_id, method, amount) VALUES ($1, $2, 'pix', $3)`, [v.id, ID[chave], total]);
  return v.id;
}
async function parcela(chave, cli, { n, total, dias, valor = 89.9, ledger = true, status = 'pending' }) {
  if (ledger) await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', $3)`, [ID[chave], cli, valor]);
  await q(
    `INSERT INTO credit_installments (company_id, customer_id, sale_id, installment_number, total_installments, amount_due, covered_amount, due_date, status)
     VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, 0, (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + $6::int, $7)`,
    [ID[chave], cli, n, total, valor, dias, status]);
}
const usadas = async (chave) => {
  const r = await um('SELECT qtd FROM wa_respostas_mes WHERE company_id = $1', [ID[chave]]);
  return r ? Number(r.qtd) : 0;
};
const definirUsadas = (chave, qtd) => q(
  `INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')::date, $2, $3)
   ON CONFLICT (phone_number_id, periodo) DO UPDATE SET qtd = $3`, [PN(chave), ID[chave], qtd]);
const mensagens = (conv) => q(`SELECT * FROM hub_messages WHERE conversation_id = $1 AND direction = 'outbound' ORDER BY created_at`, [conv]).then((r) => r.rows);
const dono = async (conv) => (await um('SELECT assigned_user_id FROM hub_conversations WHERE id = $1', [conv])).assigned_user_id;
const enviar = (conv, corpo, loja = 'lume') => request(app).post(`${hub(loja)}/conversations/${conv}/send`).set('x-user', ID.julia).send(corpo);
const documentos = (conv, loja = 'lume') => request(app).get(`${hub(loja)}/conversations/${conv}/documentos`).set('x-user', ID.julia);
const dd = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const diaBR = (quando) => new Date(new Date(quando).getTime() - 3 * 3600000).toISOString().slice(0, 10);
const somar = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const curto = (iso) => (iso.slice(0, 4) === diaBR(new Date()).slice(0, 4) ? dd(iso) : `${dd(iso)}/${iso.slice(0, 4)}`);

async function lerQr(buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const r = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  return r && r.data;
}
const ultimoEnvio = () => {
  const c = wa.graphPost.mock.calls[wa.graphPost.mock.calls.length - 1];
  return c && c[2];
};

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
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
  wa = require('../src/services/whatsapp');
  midia = require('../src/services/hubWhatsappMidia');

  await limpar();
  for (const [id, nome] of [[ID.dono, 'Dora Dona'], [ID.julia, 'Júlia Souza'], [ID.outraDona, 'Outra Dona']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`, [id, `fixture-${id}@example.test`, nome]);
  }
  await criarLoja('lume', { nome: 'Lume Moda', pdv: { vale_troca_enabled: true, vale_troca_prazo_dias: 30 } });
  await criarLoja('outra', { dono: ID.outraDona, nome: 'Outra Loja' });
  await criarLoja('limite', { nome: 'Loja Limite' });
  await criarLoja('semwa', { nome: 'Loja Sem WhatsApp', comWa: false });
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, is_active, status) VALUES ($1, $2, 'member', '{"clientes":true}', true, 'active')`, [ID.lume, ID.julia]);

  cliA = await cliente('lume', 'Maria Souza');
  cliB = await cliente('lume', 'Joana Prado');
  cliInativa = await cliente('lume', 'Cadastro Inativo', { ativo: false });
  cliC = await cliente('lume', 'Cliente Muitas Compras');
  cliVazia = await cliente('lume', 'Cliente Sem Nada');
  cliOutra = await cliente('outra', 'Cliente de Outra Loja');

  v1 = await venda('lume', cliA, diasAtras(2), { total: 189.9, itens: ['Saia midi plissada', 'Cinto couro'] });
  v2 = await venda('lume', cliA, diasAtras(10), { total: 99.9, itens: ['Blusa linho', 'Brinco', 'Lenço'] });
  vVencida = await venda('lume', cliA, diasAtras(40), { total: 59.9, itens: ['Camiseta basica'] });
  vCancelada = await venda('lume', cliA, diasAtras(3), { status: 'cancelled' });
  vAntiga = await venda('lume', cliA, diasAtras(200));
  vB = await venda('lume', cliB, diasAtras(1));
  vOutra = await venda('outra', cliOutra, diasAtras(1));
  for (let i = 0; i < 12; i++) await venda('lume', cliC, diasAtras(5 + i), { total: 10 + i });

  convA = await conversa('lume', cliA);
  convSem = await conversa('lume', null);
  convInativa = await conversa('lume', cliInativa);
  convOutraLoja = await conversa('lume', cliOutra); // ligada a um cadastro que NAO e desta loja
  convC = await conversa('lume', cliC);
  convVazia = await conversa('lume', cliVazia);
  convFechada = await conversa('lume', cliA, { aberta: false });

  app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/companies/:id/hub', (req, _res, next) => { req.user = { id: req.headers['x-user'] || ID.dono }; next(); }, require('../src/routes/hubSocial'));
});

afterAll(async () => {
  if (!pool) return;
  await new Promise((r) => setTimeout(r, 300));
  await limpar();
  await pool.end();
});

beforeEach(() => { jest.clearAllMocks(); mockUploads.length = 0; });

// ── GET /documentos ──────────────────────────────────────────
describe('GET /conversations/:id/documentos', () => {
  it('conversa SEM cadastro ligado: sem documentos e o motivo no carne', async () => {
    const r = await documentos(convSem);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      cliente: false, vendas: [],
      carne: { disponivel: false, motivo: 'Ligue a conversa a uma cliente para mandar comprovante, carnê ou vale-troca.', abertas: 0, total: 0 },
    });
  });

  it('cadastro INATIVO, de OUTRA loja ou conversa de outro canal: sem documentos', async () => {
    expect((await documentos(convInativa)).body.cliente).toBe(false);
    const dela = await documentos(convOutraLoja);
    expect(dela.body.cliente).toBe(false);
    expect(dela.body.vendas).toEqual([]);
  });

  it('so as vendas da cliente LIGADA (nao a de outra cliente, nao a de outra loja), sem cancelada e sem as de mais de 180 dias', async () => {
    const r = await documentos(convA);
    expect(r.body.cliente).toBe(true);
    expect(r.body.vendas.map((v) => v.id)).toEqual([v1, v2, vVencida]); // da mais nova para a mais antiga
    expect(r.body.vendas.map((v) => v.id)).not.toContain(vB);
    expect(r.body.vendas.map((v) => v.id)).not.toContain(vOutra);
    expect(r.body.vendas.map((v) => v.id)).not.toContain(vCancelada);
    expect(r.body.vendas.map((v) => v.id)).not.toContain(vAntiga);
    expect(r.body.vendas[0]).toMatchObject({ id: v1, total: 189.9, resumo: '2 itens: Cinto couro, Saia midi plissada' });
    expect(r.body.vendas[1].resumo).toMatch(/^3 itens: .+, .+ e mais 1$/);
    expect(new Date(r.body.vendas[0].quando).getTime()).toBeLessThan(Date.now());
  });

  it('venda escondida (hidden_at) tambem fica de fora', async () => {
    const escondida = await venda('lume', cliVazia, diasAtras(1), { hidden: true });
    const r = await documentos(convVazia);
    expect(r.body.vendas.map((v) => v.id)).not.toContain(escondida);
    await q('DELETE FROM sale_payments WHERE sale_id = $1', [escondida]);
    await q('DELETE FROM sale_items WHERE sale_id = $1', [escondida]);
    await q('DELETE FROM sales WHERE id = $1', [escondida]);
  });

  it('no maximo 10 vendas', async () => {
    const r = await documentos(convC);
    expect(r.body.vendas).toHaveLength(10);
  });

  it('vale: disponivel com o prazo da loja; vencido com o motivo; desligado com o motivo', async () => {
    const r = await documentos(convA);
    const [a, b, venc] = r.body.vendas;
    expect(a.vale).toMatchObject({ disponivel: true, motivo: null, ate: somar(diaBR(a.quando), 30) });
    expect(b.vale).toMatchObject({ disponivel: true, ate: somar(diaBR(b.quando), 30) });
    expect(venc.vale.disponivel).toBe(false);
    expect(venc.vale.ate).toBe(somar(diaBR(venc.quando), 30));
    expect(venc.vale.motivo).toBe(`O prazo de troca acabou em ${curto(venc.vale.ate)}.`);

    await q(`UPDATE companies SET pdv_settings = '{}' WHERE id = $1`, [ID.lume]);
    try {
      const off = await documentos(convA);
      expect(off.body.vendas.every((v) => v.vale.disponivel === false)).toBe(true);
      expect(off.body.vendas[0].vale.motivo).toBe('O vale-troca está desligado nesta loja.');
    } finally {
      await q(`UPDATE companies SET pdv_settings = $2 WHERE id = $1`, [ID.lume, JSON.stringify({ vale_troca_enabled: true, vale_troca_prazo_dias: 30 })]);
    }
  });

  it('o prazo da loja manda: 7 dias vence a compra de 10 dias atras', async () => {
    await q(`UPDATE companies SET pdv_settings = $2 WHERE id = $1`, [ID.lume, JSON.stringify({ vale_troca_enabled: true, vale_troca_prazo_dias: 7 })]);
    try {
      const r = await documentos(convA);
      expect(r.body.vendas[0].vale.disponivel).toBe(true);   // 2 dias
      expect(r.body.vendas[1].vale.disponivel).toBe(false);  // 10 dias
    } finally {
      await q(`UPDATE companies SET pdv_settings = $2 WHERE id = $1`, [ID.lume, JSON.stringify({ vale_troca_enabled: true, vale_troca_prazo_dias: 30 })]);
    }
  });

  it('carne: sem parcela = indisponivel com o motivo; com parcela conta e soma so as ABERTAS', async () => {
    const vazio = await documentos(convA);
    expect(vazio.body.carne).toEqual({ disponivel: false, motivo: 'Nenhuma parcela em aberto', abertas: 0, total: 0 });
    await parcela('lume', cliA, { n: 1, total: 3, dias: -5, valor: 100 });
    await parcela('lume', cliA, { n: 2, total: 3, dias: 25, valor: 50.5 });
    await parcela('lume', cliA, { n: 3, total: 3, dias: 55, valor: 70, ledger: false, status: 'paid' }); // paga: nao entra
    const r = await documentos(convA);
    expect(r.body.carne).toEqual({ disponivel: true, motivo: null, abertas: 2, total: 150.5 });
    await q('DELETE FROM customer_credit_transactions WHERE company_id = $1', [ID.lume]);
    // mesmo filtro do ledger (fila do dia, Pix da Aura): parcela viva, mas a cliente nao deve nada no razao = nao ha carne
    const semDivida = await documentos(convA);
    expect(semDivida.body.carne).toEqual({ disponivel: false, motivo: 'Nenhuma parcela em aberto', abertas: 0, total: 0 });
    await q('DELETE FROM customer_credit_transactions WHERE company_id = $1', [ID.lume]);
    await q('DELETE FROM credit_installments WHERE company_id = $1', [ID.lume]);
  });

  it('conversa de outra loja e 404', async () => {
    const r = await documentos(convA, 'outra');
    expect(r.status).toBe(404);
  });
});

// ── POST /send: comprovante ──────────────────────────────────
describe('POST /send comprovante', () => {
  it('manda a imagem com a legenda do contrato, grava na thread com autor, conta 1 resposta e passa a conversa', async () => {
    const antes = await usadas('lume');
    const r = await enviar(convA, { type: 'comprovante', sale_id: v1 });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(mockUploads).toHaveLength(1);
    expect(mockUploads[0].mime).toBe('image/png');
    expect(mockUploads[0].buffer.subarray(0, 8).equals(PNG_ASSINATURA)).toBe(true);
    const envio = ultimoEnvio();
    expect(envio).toMatchObject({ type: 'image', image: { id: 'MEDIA-DOC' } });
    expect(envio.image.caption).toBe(`Comprovante da sua compra de ${dd(diaBR(await um('SELECT created_at FROM sales WHERE id = $1', [v1]).then((x) => x.created_at)))} na Lume Moda.`);
    expect(await usadas('lume')).toBe(antes + 1);
    const msg = await esperar(async () => (await mensagens(convA)).find((m) => m.metadata.tipo === 'comprovante'));
    expect(msg.sent_by_user_id).toBe(ID.julia);
    expect(msg.content).toBe(envio.image.caption);
    expect(await dono(convA)).toBe(ID.julia);
  });

  it('a thread devolve tipo e autor (a imagem vem em media quando ha armazenamento)', async () => {
    const t = await request(app).get(`${hub('lume')}/conversations/${convA}/messages`).set('x-user', ID.julia);
    const m = t.body.messages.find((x) => x.tipo === 'comprovante');
    expect(m).toMatchObject({ autor_nome: 'Júlia', autor_origem: 'painel', direction: 'outbound' });
    expect(m).toHaveProperty('media'); // null sem R2 neste teste; nunca a chave
    expect(JSON.stringify(t.body)).not.toMatch(/"key"/);
  });

  it.each([
    ['venda de outra cliente da mesma loja', () => vB],
    ['venda de outra loja', () => vOutra],
    ['venda cancelada', () => vCancelada],
    ['venda de mais de 180 dias', () => vAntiga],
    ['id que nao e uuid', () => 'nao-e-uuid'],
    ['id inexistente', () => uuid()],
    ['sem id', () => undefined],
  ])('%s: 404, nada enviado, nada gravado, nada contado', async (_nome, id) => {
    const antes = await usadas('lume');
    const msgsAntes = (await mensagens(convA)).length;
    const dono0 = await dono(convC);
    for (const tipo of ['comprovante', 'vale_troca']) {
      const r = await enviar(convA, { type: tipo, sale_id: id() });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('VENDA_NAO_ENCONTRADA');
    }
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(mockUploads).toHaveLength(0);
    expect(await usadas('lume')).toBe(antes);
    expect((await mensagens(convA)).length).toBe(msgsAntes);
    expect(await dono(convC)).toBe(dono0);
  });

  it('conversa sem cadastro / com cadastro inativo / com cadastro de outra loja: 422 SEM_CLIENTE e nada sai', async () => {
    for (const c of [convSem, convInativa, convOutraLoja]) {
      for (const corpo of [{ type: 'comprovante', sale_id: v1 }, { type: 'carne' }, { type: 'vale_troca', sale_id: v1 }]) {
        const r = await enviar(c, corpo);
        expect(r.status).toBe(422);
        expect(r.body.code).toBe('SEM_CLIENTE');
      }
    }
    expect(wa.graphPost).not.toHaveBeenCalled();
  });

  it('conversa fechada (24 h): recusa, nada gravado, a Meta nem e chamada e o dono nao muda', async () => {
    const r = await enviar(convFechada, { type: 'comprovante', sale_id: v1 });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('JANELA_FECHADA');
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(mockUploads).toHaveLength(0);
    expect(await mensagens(convFechada)).toHaveLength(0);
    expect(await dono(convFechada)).toBeNull();
  });

  it('freio 980: 409 LIMITE_RESPOSTAS e NADA gravado, enviado ou contado', async () => {
    const cli = await cliente('limite', 'Cliente Limite');
    const c = await conversa('limite', cli);
    const v = await venda('limite', cli, diasAtras(1));
    await definirUsadas('limite', 980);
    for (const corpo of [{ type: 'comprovante', sale_id: v }, { type: 'carne' }, { type: 'vale_troca', sale_id: v }]) {
      const r = await enviar(c, corpo, 'limite');
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('LIMITE_RESPOSTAS');
    }
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(mockUploads).toHaveLength(0);
    expect(await usadas('limite')).toBe(980);
    expect(await mensagens(c)).toHaveLength(0);
    expect(await dono(c)).toBeNull();
  });

  it('979 usadas: passa e vai a 980 (cada documento gasta UMA resposta)', async () => {
    const cli = await cliente('limite', 'Cliente Borda');
    const c = await conversa('limite', cli);
    const v = await venda('limite', cli, diasAtras(1));
    await definirUsadas('limite', 979);
    expect((await enviar(c, { type: 'comprovante', sale_id: v }, 'limite')).status).toBe(200);
    expect(await usadas('limite')).toBe(980);
    expect((await enviar(c, { type: 'vale_troca', sale_id: v }, 'limite')).status).toBe(409);
  });

  it('loja sem WhatsApp conectado: 409 SEM_CREDENCIAIS e nada gravado', async () => {
    const cli = await cliente('semwa', 'Cliente Sem Zap');
    const c = await conversa('semwa', cli);
    const v = await venda('semwa', cli, diasAtras(1));
    const r = await enviar(c, { type: 'comprovante', sale_id: v }, 'semwa');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('SEM_CREDENCIAIS');
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(mockUploads).toHaveLength(0);
    expect(await mensagens(c)).toHaveLength(0);
  });

  it('a Meta recusa: 502, nada gravado e a resposta do mes volta', async () => {
    const antes = await usadas('lume');
    const msgsAntes = (await mensagens(convA)).length;
    wa.graphPost.mockRejectedValueOnce(Object.assign(new Error('recusou'), { meta: { code: 131000 }, httpStatus: 400 }));
    const r = await enviar(convA, { type: 'comprovante', sale_id: v2 });
    expect(r.status).toBe(502);
    expect(await usadas('lume')).toBe(antes);
    expect((await mensagens(convA)).length).toBe(msgsAntes);
  });
});

// ── POST /send: vale-troca ───────────────────────────────────
describe('POST /send vale_troca', () => {
  it('o QR e o MESMO do cupom (AURA-TROCA:<ID EM MAIUSCULAS>) e a legenda traz o prazo da loja', async () => {
    const r = await enviar(convA, { type: 'vale_troca', sale_id: v2 });
    expect(r.status).toBe(200);
    expect(mockUploads).toHaveLength(1);
    const qr = await lerQr(mockUploads[0].buffer);
    expect(qr).toBe(`AURA-TROCA:${v2.toUpperCase()}`);
    const venda2 = await um('SELECT created_at FROM sales WHERE id = $1', [v2]);
    const ate = somar(diaBR(venda2.created_at), 30);
    expect(ultimoEnvio().image.caption).toBe(`Vale-troca da sua compra de ${dd(diaBR(venda2.created_at))} na Lume Moda: troque até ${curto(ate)}.`);
    const msg = await esperar(async () => (await mensagens(convA)).find((m) => m.metadata.tipo === 'vale_troca'));
    expect(msg.metadata.sale_id).toBe(v2);
    expect(msg.sent_by_user_id).toBe(ID.julia);
  });

  it('loja com o vale DESLIGADO: 422 com o motivo e nada sai', async () => {
    await q(`UPDATE companies SET pdv_settings = '{}' WHERE id = $1`, [ID.lume]);
    try {
      const r = await enviar(convA, { type: 'vale_troca', sale_id: v1 });
      expect(r.status).toBe(422);
      expect(r.body.code).toBe('VALE_INDISPONIVEL');
      expect(r.body.error).toMatch(/desligado/);
      expect(wa.graphPost).not.toHaveBeenCalled();
    } finally {
      await q(`UPDATE companies SET pdv_settings = $2 WHERE id = $1`, [ID.lume, JSON.stringify({ vale_troca_enabled: true, vale_troca_prazo_dias: 30 })]);
    }
  });

  it('prazo VENCIDO: 422 "O prazo de troca acabou em ..." e nada sai', async () => {
    const before = (await mensagens(convA)).length;
    const r = await enviar(convA, { type: 'vale_troca', sale_id: vVencida });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('VALE_INDISPONIVEL');
    const venc = await um('SELECT created_at FROM sales WHERE id = $1', [vVencida]);
    expect(r.body.error).toBe(`O prazo de troca acabou em ${curto(somar(diaBR(venc.created_at), 30))}.`);
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect((await mensagens(convA)).length).toBe(before);
  });

  it('o ULTIMO dia do prazo ainda vale; no dia seguinte nao (mesma regra do cupom)', async () => {
    const hoje = diaBR(new Date());
    const noLimite = await venda('lume', cliVazia, `${somar(hoje, -30)}T12:00:00-03:00`, { total: 20 });
    const vencida = await venda('lume', cliVazia, `${somar(hoje, -31)}T12:00:00-03:00`, { total: 21 });
    const lista = (await documentos(convVazia)).body.vendas;
    expect(lista.find((x) => x.id === noLimite).vale).toMatchObject({ disponivel: true, ate: hoje });
    expect(lista.find((x) => x.id === vencida).vale).toMatchObject({ disponivel: false, ate: somar(hoje, -1) });
    expect((await enviar(convVazia, { type: 'vale_troca', sale_id: noLimite })).status).toBe(200);
    expect((await enviar(convVazia, { type: 'vale_troca', sale_id: vencida })).status).toBe(422);
    expect(await lerQr(mockUploads[0].buffer)).toBe(`AURA-TROCA:${noLimite.toUpperCase()}`);
  });
});

// ── POST /send: carne ────────────────────────────────────────
describe('POST /send carne', () => {
  afterEach(async () => {
    await q('DELETE FROM customer_credit_transactions WHERE company_id = $1', [ID.lume]);
    await q('DELETE FROM credit_installments WHERE company_id = $1', [ID.lume]);
  });

  it('sem parcela em aberto: 422 "Nenhuma parcela em aberto" e nada sai', async () => {
    const r = await enviar(convA, { type: 'carne' });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'SEM_PARCELAS', error: 'Nenhuma parcela em aberto' });
    expect(wa.graphPost).not.toHaveBeenCalled();
  });

  it('manda a imagem so com as parcelas EM ABERTO do ledger, com a legenda do contrato', async () => {
    await parcela('lume', cliA, { n: 1, total: 3, dias: -5 });
    await parcela('lume', cliA, { n: 2, total: 3, dias: 25 });
    await parcela('lume', cliA, { n: 3, total: 3, dias: 55, ledger: false, status: 'paid' });
    const r = await enviar(convA, { type: 'carne' });
    expect(r.status).toBe(200);
    expect(ultimoEnvio().image.caption).toBe('Suas parcelas em aberto na Lume Moda.');
    expect(mockUploads[0].buffer.subarray(0, 8).equals(PNG_ASSINATURA)).toBe(true);
    const msg = await esperar(async () => (await mensagens(convA)).find((m) => m.metadata.tipo === 'carne'));
    expect(msg.metadata.parcelas).toBe(2);
    expect(msg.content).toBe('Suas parcelas em aberto na Lume Moda.');
  });

  it('30 parcelas: a imagem sai (24 linhas + "e mais 6 parcelas") e o resumo conta as 30', async () => {
    for (let i = 1; i <= 30; i++) await parcela('lume', cliC, { n: i, total: 30, dias: i * 30 - 60, valor: 120 });
    const lista = await documentos(convC);
    expect(lista.body.carne).toEqual({ disponivel: true, motivo: null, abertas: 30, total: 3600 });
    const r = await enviar(convC, { type: 'carne' });
    expect(r.status).toBe(200);
    expect(mockUploads).toHaveLength(1);
    const meta = await sharp(mockUploads[0].buffer).metadata();
    expect(meta.width).toBe(720);
    expect(meta.height).toBeGreaterThan(800);
    const msg = await esperar(async () => (await mensagens(convC)).find((m) => m.metadata.tipo === 'carne'));
    expect(msg.metadata.parcelas).toBe(30);
  });

  it('cliente sem divida no ledger: parcela viva nao gera carne (422)', async () => {
    await parcela('lume', cliVazia, { n: 1, total: 2, dias: 3, ledger: false });
    const r = await enviar(convVazia, { type: 'carne' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('SEM_PARCELAS');
    expect(wa.graphPost).not.toHaveBeenCalled();
  });

  it('parcela de OUTRA cliente da mesma loja nao entra no carne desta', async () => {
    await parcela('lume', cliB, { n: 1, total: 2, dias: 3 });
    const r = await enviar(convA, { type: 'carne' });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('SEM_PARCELAS');
  });
});

describe('tipo desconhecido', () => {
  it('continua 400 e a lista de tipos inclui os novos', async () => {
    const r = await enviar(convA, { type: 'outra_coisa' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/comprovante, carne, vale_troca/);
  });
});
