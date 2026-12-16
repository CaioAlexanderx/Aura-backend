// ============================================================
// AURA. — Fila do dia do WhatsApp (E2a, 29/11/2026) — Postgres real.
//
// Cada teste prova uma regra do contrato (secoes 1 a 5) e falharia sem ela:
//   montagem (loja sem config, parcela de 5 dias entra e a de 6 nao, ledger, opt-out, teto de 30 com
//   excedente no dia seguinte, enviada nao volta e nao enviada volta, antes das 8h, leitura nao grava),
//   corrida de duas montagens, aniversarios (29/02, ano 1904, semana), faz tempo, estados (paga, respondeu,
//   comprou), toque com cupom sem duplicar (clique duplo), avulso, textos, porta (dojo 403) e o eco.
//
// wa_messages e as colunas wa_* de companies nascem fora do schema do CI: o teste cria (IF NOT EXISTS).
// O relogio do servico e fixado em meio-dia de Sao Paulo (as consultas de "agora" do banco seguem reais).
// ============================================================
'use strict';

process.env.WA_VERIFY_TOKEN = 'verify-fila';
process.env.WA_APP_SECRET = 'secret-test-fila-do-dia';

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, _res, next) => { req.user = { id: 'u' }; next(); },
  requireCompanyAccess: () => (req, _res, next) => next(),
  requirePlan: () => (req, _res, next) => next(),
  requireRole: () => (req, _res, next) => next(),
}));
jest.mock('../src/services/whatsapp', () => ({ sendTemplate: jest.fn(), sendText: jest.fn(), graphPost: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(120000);

const R = require('../src/services/waFilaRegras');
const HOJE = R.hojeBRT(new Date());

const NOMES = ['a', 'b', 'teto', 'corrida', 'aniv', 'aniv2', 'semana', 'faz', 'eco', 'webhook', 'webhookHub', 'resp', 'comprou', 'pix', 'semPix',
  'dojo', 'staff', 'fechada', 'antes', 'amanha', 'cinco', 'textos', 'presenteCupom', 'optDepois'];
const ID = { dono: uuid(), donoStaff: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const PN = (n) => `PN-FILA-${ID[n].slice(0, 8)}`;

let pool; let app; let hubApp; let webhookApp; let fila; let seq = 0;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const FONE = (n) => `55119${String(10000000 + n)}`;          // 13 digitos, com o 9
const FONE_SEM_9 = (n) => `5511${String(10000000 + n)}`;     // 12 digitos, sem o 9

const relogio = (iso = HOJE, hora = 15) => fila.definirRelogio(() => new Date(`${iso}T${String(hora).padStart(2, '0')}:00:00Z`));
const api = (metodo, id, caminho, corpo) => {
  const r = request(app)[metodo](`/companies/${id}/whatsapp/fila${caminho}`);
  return corpo === undefined ? r : r.send(corpo);
};
const ler = async (id) => { const r = await api('get', id, ''); expect(r.status).toBe(200); return r.body; };
const nomes = (corpo, tipo) => corpo.itens.filter((i) => !tipo || i.tipo === tipo).map((i) => i.nome);

async function limpar() {
  for (const sql of [
    'DELETE FROM customer_credit_transactions WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_fila_itens WHERE company_id = ANY($1)',
    'DELETE FROM coupons WHERE company_id = ANY($1)',
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM digital_channel_config WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [[ID.dono, ID.donoStaff]]); } catch (_) { /* idem */ }
}

// ── fixtures ────────────────────────────────────────────────
async function loja(chave, extra = {}) {
  const o = { plan: 'negocio', billing: 'active', owner: ID.dono, trialFim: '2100-01-01', sub: 'sub_x', ...extra };
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8, 'tok')`,
    [ID[chave], o.owner, `Loja ${chave}`, o.plan, o.billing, o.trialFim, o.sub, PN(chave)]
  );
  if (o.vertical) await q('UPDATE companies SET vertical = $2, vertical_active = $2 WHERE id = $1', [ID[chave], o.vertical]);
}

async function cliente(chave, { nome, fone, nasc = null, ativo = true, optout = false, gasto = 0, ultima = null }) {
  seq += 1;
  const r = await um(
    `INSERT INTO customers (company_id, name, phone, birth_date, is_active, marketing_opt_out, total_spent, last_purchase_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [ID[chave], nome, fone === undefined ? FONE(seq) : fone, nasc, ativo, optout, gasto, ultima]
  );
  return r.id;
}

async function divida(chave, cli, valor = 500) {
  await q(`INSERT INTO customer_credit_transactions (company_id, customer_id, type, amount) VALUES ($1, $2, 'debit', $3)`, [ID[chave], cli, valor]);
}

// dias: 0 = vence hoje; 5 = venceu ha 5 dias; -1 = vence amanha
async function parcela(chave, cli, { dias = 0, valor = 100, status = 'pending', n = 1, total = 3, ledger = true, coberto = 0 } = {}) {
  if (ledger) await divida(chave, cli, valor);
  const r = await um(
    `INSERT INTO credit_installments (company_id, customer_id, sale_id, installment_number, total_installments, amount_due, covered_amount, due_date, status)
     VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, $6, $7::date, $8) RETURNING id`,
    [ID[chave], cli, n, total, valor, coberto, R.somarDias(HOJE, -dias), status]
  );
  return r.id;
}

async function compra(chave, cli, diasAtras, { status = 'completed', peca = null, valor = 100 } = {}) {
  const em = `${R.somarDias(HOJE, -diasAtras)}T15:00:00Z`;
  const v = await um(`INSERT INTO sales (company_id, customer_id, total_amount, status, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [ID[chave], cli, valor, status, em]);
  if (peca) {
    const p = await um(`INSERT INTO products (company_id, name, price, stock_qty) VALUES ($1, $2, $3, 5) RETURNING id`, [ID[chave], peca, valor]);
    await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price) VALUES ($1, $2, 1, $3, $3)`, [v.id, p.id, valor]);
  }
  return v.id;
}
// O gatilho de vendas mexe em customers.last_purchase_at: fixa depois de inserir as vendas.
// (e o total gasto, que o mesmo gatilho recalcula pelas vendas)
const fixarUltima = (cli, diasAtras, gasto = 0) => q('UPDATE customers SET last_purchase_at = $2, total_spent = $3 WHERE id = $1', [cli, `${R.somarDias(HOJE, -diasAtras)}T15:00:00Z`, gasto]);

async function conversa(chave, fone, { cliente: cli = null, ultimoInbound = null } = {}) {
  const r = await um(
    `INSERT INTO hub_conversations (company_id, channel, external_id, customer_id, customer_name, last_inbound_at)
     VALUES ($1, 'whatsapp', $2, $3, 'Conversa', $4) RETURNING id`, [ID[chave], fone, cli, ultimoInbound]);
  return r.id;
}
const hubInbound = (chave, conv, texto, quando = 'NOW()') => q(
  `INSERT INTO hub_messages (company_id, conversation_id, channel, direction, author, content, created_at)
   VALUES ($1, $2, 'whatsapp', 'inbound', 'cliente', $3, ${quando})`, [ID[chave], conv, texto]);

const itensDoBanco = (chave, dia = HOJE) => q('SELECT * FROM wa_fila_itens WHERE company_id = $1 AND dia = $2 ORDER BY ordem', [ID[chave], dia]).then((r) => r.rows);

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
  await q('ALTER TABLE digital_channel_config ADD COLUMN IF NOT EXISTS slug text'); // existe em producao, nao no schema do CI
  await q(`CREATE TABLE IF NOT EXISTS wa_messages (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    direction VARCHAR(10) NOT NULL DEFAULT 'outbound',
    wa_message_id VARCHAR(100), to_phone VARCHAR(20), from_phone VARCHAR(20),
    template_name VARCHAR(100), content TEXT, status VARCHAR(20) DEFAULT 'sent',
    error_message TEXT, metadata JSONB, created_at TIMESTAMPTZ DEFAULT NOW())`);

  fila = require('../src/services/waFilaDoDia');
  relogio();
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES ($1, $2, 'x', 'Fixture Fila', false), ($3, $4, 'x', 'Staff Fila', true)`,
    [ID.dono, `fixture-${ID.dono}@example.test`, ID.donoStaff, `fixture-${ID.donoStaff}@example.test`]);

  for (const n of ['a', 'b', 'teto', 'corrida', 'aniv', 'aniv2', 'semana', 'faz', 'eco', 'webhook', 'webhookHub', 'resp', 'comprou', 'pix', 'semPix', 'antes', 'amanha', 'cinco', 'textos', 'presenteCupom', 'optDepois']) {
    await loja(n);
  }
  await loja('dojo', { plan: 'essencial', billing: 'trial', sub: null, vertical: 'karate_dojo' });
  await loja('staff', { billing: 'trial', sub: null, owner: ID.donoStaff });
  await loja('fechada', { plan: 'essencial', billing: 'active' });
  await q(`UPDATE companies SET wa_waba_id = 'WABA-FILA' WHERE id = $1`, [ID.pix]);

  app = express();
  app.use(express.json());
  app.use('/companies/:id', require('../src/routes/waFilaDoDia'));
  hubApp = express();
  hubApp.use(express.json());
  hubApp.use('/companies/:id/hub', require('../src/routes/hubSocialConvites'));
  webhookApp = express();
  webhookApp.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  webhookApp.use('/webhooks/whatsapp', require('../src/routes/webhookWhatsapp'));
});

afterAll(async () => {
  delete process.env.WA_HUB_LOJAS_LIGADO;
  if (fila) fila.definirRelogio(null);
  if (!pool) return;
  await new Promise((r) => setTimeout(r, 300));
  await limpar();
  await pool.end();
});

beforeEach(() => { relogio(); });
afterEach(() => { relogio(); }); // os beforeAll dos blocos leem o relogio padrao

// ── 1. montagem ─────────────────────────────────────────────
describe('montagem: parcelas', () => {
  let c; const quem = {};
  beforeAll(async () => {
    const fx = async (nome, opts = {}, parc = {}) => {
      const id = await cliente('a', { nome, ...opts });
      quem[nome] = id;
      if (parc !== null) await parcela('a', id, parc);
      return id;
    };
    await fx('Hoje', {}, { dias: 0, valor: 120 });
    await fx('Cinco', {}, { dias: 5, valor: 300 });
    await fx('Seis', {}, { dias: 6, valor: 300 });
    await fx('Amanha', {}, { dias: -1, valor: 300 });
    await fx('SemLedger', {}, { dias: 0, ledger: false });
    const optout = await fx('OptOut', { fone: FONE(900) }, { dias: 0 });
    await q(`INSERT INTO wa_contacts (company_id, phone, opted_out_at) VALUES ($1, $2, NOW())`, [ID.a, FONE_SEM_9(900)]); // 9o digito diferente
    await fx('Invalido', { fone: FONE(901) }, { dias: 0 });
    await q(`INSERT INTO wa_contacts (company_id, phone, invalid_at) VALUES ($1, $2, NOW())`, [ID.a, FONE(901)]);
    await fx('Inativo', { ativo: false }, { dias: 0 });
    await fx('SemFone', { fone: null }, { dias: 0 });
    await fx('FoneRuim', { fone: '123' }, { dias: 0 });
    await fx('MarketingOff', { optout: true }, { dias: 0, valor: 50 });
    await fx('Paga', {}, { dias: 0, status: 'paid' });
    await fx('Migalha', {}, { dias: 0, valor: 100, coberto: 99.996 });
    void optout;
    c = await ler(ID.a);
  });

  it('loja SEM configuracao de automaticas: parcela que vence hoje entra (nao le wa_automaticas)', async () => {
    expect((await um('SELECT COUNT(*)::int AS n FROM wa_automaticas WHERE company_id = $1', [ID.a])).n).toBe(0);
    expect(c.montada).toBe(true);
    expect(c.dia).toBe(HOJE);
    expect(nomes(c, 'parcela')).toContain('Hoje');
  });

  it('parcela de 5 dias entra e a de 6 nao; a de amanha tambem nao', () => {
    expect(nomes(c)).toContain('Cinco');
    expect(nomes(c)).not.toContain('Seis');
    expect(nomes(c)).not.toContain('Amanha');
  });

  it('fora: ledger quitado, opt-out (com 9o digito diferente), numero invalido, inativo, sem telefone, telefone ruim, paga, saldo de migalha', () => {
    for (const n of ['SemLedger', 'OptOut', 'Invalido', 'Inativo', 'SemFone', 'FoneRuim', 'Paga', 'Migalha']) expect(nomes(c)).not.toContain(n);
  });

  it('marketing_opt_out vale so para aniversario e faz tempo: a parcela dele entra', () => {
    expect(nomes(c, 'parcela')).toContain('MarketingOff');
  });

  it('ordem: valor em aberto, do maior para o menor', () => {
    expect(nomes(c, 'parcela')).toEqual(['Cinco', 'Hoje', 'MarketingOff']);
  });

  it('formato do item, selo, detalhe e texto (loja sem Pix usa parcela_hoje)', () => {
    const hoje = c.itens.find((i) => i.nome === 'Hoje');
    expect(Object.keys(hoje).sort()).toEqual(['customer_id', 'detalhe', 'enviada_em', 'enviada_por', 'estado', 'id', 'iniciais', 'nome', 'resolvida_em',
      'resposta', 'selo', 'telefone', 'texto', 'texto_pronto', 'tipo', 'tocada_em'].sort());
    expect(hoje).toMatchObject({ tipo: 'parcela', estado: 'pronta', selo: 'vence hoje', detalhe: 'Parcela 1 de 3 · R$ 120,00', texto_pronto: true, tocada_em: null, resposta: null });
    expect(hoje.texto).toBe(`Oi, Hoje. A parcela 1 de 3 do seu crediário na Loja a vence hoje, ${R.dataCurta(HOJE)}: R$ 120,00. Dá para pagar na loja.`);
    expect(hoje.telefone).toMatch(/^55119\d{8}$/);
    const cinco = c.itens.find((i) => i.nome === 'Cinco');
    expect(cinco.selo).toBe('venceu há 5 dias');
    expect(cinco.texto).toContain(`venceu ${R.vencimentoDoTexto(R.somarDias(HOJE, -5), HOJE)} e ainda está em aberto aqui`);
  });

  it('totais, excedente e config', () => {
    expect(c.totais).toEqual({ tudo: 3, parcela: 3, aniversario: 0, faz_tempo: 0, avulso: 0, prontas: 3, feitas: 0 });
    expect(c.excedente).toEqual({ parcela: 0, aniversario: 0, faz_tempo: 0 });
    expect(c.config).toEqual({ aniversario_quando: 'dia', presente: null, tem_pix: false });
    expect(c.proxima_em).toBe(`${R.somarDias(HOJE, 1)}T08:00:00-03:00`);
    expect(c.conectado).toBe(false);
  });

  it('leitura depois de montada nao grava itens: parcela nova so entra amanha', async () => {
    const novo = await cliente('a', { nome: 'Tardia' });
    await parcela('a', novo, { dias: 0, valor: 999 });
    const antes = (await itensDoBanco('a')).length;
    const depois = await ler(ID.a);
    expect(nomes(depois)).not.toContain('Tardia');
    expect((await itensDoBanco('a')).length).toBe(antes);
    expect((await um('SELECT COUNT(*)::int AS n FROM wa_fila_dias WHERE company_id = $1', [ID.a])).n).toBe(1);
  });

  it('paga sai: depois de paga o item vira "paga" (feita), e o toque e recusado', async () => {
    const id = c.itens.find((i) => i.nome === 'Hoje').id;
    await q(`UPDATE credit_installments SET covered_amount = amount_due, status = 'paid', paid_at = NOW() WHERE id = (SELECT ref_id FROM wa_fila_itens WHERE id = $1)`, [id]);
    const lido = await ler(ID.a);
    const it = lido.itens.find((i) => i.id === id);
    expect(it.estado).toBe('paga');
    expect(it.resolvida_em).toBeTruthy();
    expect(lido.totais.feitas).toBe(1);
    expect(lido.totais.prontas).toBe(2);
    const r = await api('post', ID.a, `/itens/${id}/abrir`);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ITEM_RESOLVIDO');
  });
});

describe('montagem: antes das 8h e corrida', () => {
  it('antes das 8h: montada=false, proxima_em hoje as 8h, lista vazia (mais o avulso) e nada gravado', async () => {
    const cli = await cliente('antes', { nome: 'Cedo' });
    await parcela('antes', cli, { dias: 0 });
    relogio(HOJE, 10); // 07:00 em Sao Paulo
    const cedo = await ler(ID.antes);
    expect(cedo).toMatchObject({ montada: false, itens: [], proxima_em: `${HOJE}T08:00:00-03:00` });
    expect((await um('SELECT COUNT(*)::int AS n FROM wa_fila_dias WHERE company_id = $1', [ID.antes])).n).toBe(0);
    const conv = await conversa('antes', FONE(777));
    const av = await api('post', ID.antes, '/itens', { conversation_id: conv, texto: 'Oi, tudo bem?' });
    expect(av.status).toBe(200);
    expect(nomes(await ler(ID.antes))).toEqual(['Conversa']);
    relogio(HOJE, 11); // 08:00
    const cheia = await ler(ID.antes);
    expect(cheia.montada).toBe(true);
    expect(cheia.itens.map((i) => i.tipo)).toEqual(['parcela', 'avulso']);
  });

  it('duas leituras ao mesmo tempo montam UMA fila', async () => {
    for (let i = 0; i < 5; i++) { const cli = await cliente('corrida', { nome: `C${i}` }); await parcela('corrida', cli, { dias: 0, valor: 100 + i }); }
    const rs = await Promise.all([1, 2, 3, 4].map(() => api('get', ID.corrida, '')));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const ids = rs.map((r) => r.body.itens.map((i) => i.id).join(','));
    expect(new Set(ids).size).toBe(1);
    expect(rs.every((r) => r.body.montada && r.body.itens.length === 5)).toBe(true);
    expect((await itensDoBanco('corrida')).length).toBe(5);
    expect((await um('SELECT COUNT(*)::int AS n FROM wa_fila_dias WHERE company_id = $1', [ID.corrida])).n).toBe(1);
  });
});

describe('teto de 30, excedente e dia seguinte', () => {
  it('30 por dia na ordem do maior valor; o excedente nao e gravado e entra no dia seguinte', async () => {
    for (let i = 0; i < 33; i++) { const cli = await cliente('teto', { nome: `T${i}` }); await parcela('teto', cli, { dias: 0, valor: 100 + i }); }
    const d1 = await ler(ID.teto);
    expect(d1.itens).toHaveLength(30);
    expect(d1.totais.parcela).toBe(30);
    expect(d1.excedente).toEqual({ parcela: 3, aniversario: 0, faz_tempo: 0 });
    expect(d1.itens[0].detalhe).toContain('R$ 132,00');
    expect(d1.itens[29].detalhe).toContain('R$ 103,00');
    expect((await itensDoBanco('teto')).length).toBe(30);
    // a fila do dia fica fixa: o excedente aparece como excedente em toda leitura do dia
    expect((await ler(ID.teto)).excedente.parcela).toBe(3);
    await q(`UPDATE wa_fila_itens SET tocada_em = NOW(), enviada_em = NOW(), enviada_por = 'manual' WHERE company_id = $1 AND dia = $2`, [ID.teto, HOJE]);
    relogio(R.somarDias(HOJE, 1));
    const d2 = await ler(ID.teto);
    expect(d2.dia).toBe(R.somarDias(HOJE, 1));
    expect(d2.itens.map((i) => i.detalhe.split('· ')[1])).toEqual(['R$ 102,00', 'R$ 101,00', 'R$ 100,00']);
    expect(d2.excedente.parcela).toBe(0);
  });

  it('"Por na fila do dia" fica fora do teto', async () => {
    relogio();
    const conv = await conversa('teto', FONE(5000));
    const r = await api('post', ID.teto, '/itens', { conversation_id: conv, texto: 'Oi!' });
    expect(r.status).toBe(200);
    const lido = await ler(ID.teto);
    expect(lido.itens).toHaveLength(31);
    expect(lido.totais.avulso).toBe(1);
  });
});

describe('enviada nao volta, nao enviada volta', () => {
  it('amanha: so volta quem nao foi enviado, ainda dentro dos 5 dias', async () => {
    const a = await cliente('amanha', { nome: 'Enviada' }); const b = await cliente('amanha', { nome: 'Pendente' });
    await parcela('amanha', a, { dias: 0, valor: 200 }); await parcela('amanha', b, { dias: 0, valor: 100 });
    const d1 = await ler(ID.amanha);
    expect(nomes(d1)).toEqual(['Enviada', 'Pendente']);
    const marcada = await api('post', ID.amanha, `/itens/${d1.itens[0].id}/enviada`);
    expect(marcada.status).toBe(200);
    expect(marcada.body.item).toMatchObject({ estado: 'enviada', enviada_por: 'manual' });
    expect(marcada.body.item.enviada_em).toBeTruthy();
    relogio(R.somarDias(HOJE, 1));
    const d2 = await ler(ID.amanha);
    expect(nomes(d2)).toEqual(['Pendente']);
    expect(d2.itens[0].selo).toBe('venceu ontem');
    expect(d2.itens[0].texto).toContain('venceu ontem e ainda está em aberto');
  });

  it('a parcela de 5 dias sai da fila no dia em que completa 6', async () => {
    const cli = await cliente('cinco', { nome: 'Cinco' });
    await parcela('cinco', cli, { dias: 4, valor: 100 });
    expect(nomes(await ler(ID.cinco))).toEqual(['Cinco']);
    relogio(R.somarDias(HOJE, 1)); // dia 5
    expect(nomes(await ler(ID.cinco))).toEqual(['Cinco']);
    relogio(R.somarDias(HOJE, 2)); // dia 6
    expect(nomes(await ler(ID.cinco))).toEqual([]);
  });
});

// ── 2. aniversarios ─────────────────────────────────────────
describe('aniversarios', () => {
  it('no dia: 29/02 vale 28/02 em ano comum, aniversario sem ano (1904) vale, quem fez ontem e quem nao quer marketing ficam fora; ordem por quem comprou mais', async () => {
    relogio('2027-02-28');
    await cliente('aniv', { nome: 'Dia28', nasc: '1990-02-28', gasto: 100 });
    await cliente('aniv', { nome: 'Bissexta', nasc: '1904-02-29', gasto: 500 });
    await cliente('aniv', { nome: 'Sem Ano 1904', nasc: '1904-02-28', gasto: 300 });
    await cliente('aniv', { nome: 'Dia01', nasc: '1990-03-01', gasto: 900 });
    await cliente('aniv', { nome: 'Dia27', nasc: '1990-02-27', gasto: 900 });
    await cliente('aniv', { nome: 'SemMarketing', nasc: '1990-02-28', optout: true, gasto: 900 });
    await cliente('aniv', { nome: 'SemFone', nasc: '1990-02-28', fone: null, gasto: 900 });
    const d = await ler(ID.aniv);
    expect(d.dia).toBe('2027-02-28');
    expect(nomes(d, 'aniversario')).toEqual(['Bissexta', 'Sem Ano 1904', 'Dia28']);
    expect(d.itens[0]).toMatchObject({ selo: 'hoje', texto_pronto: true });
    expect(d.itens[0].texto).toBe('Feliz aniversário, Bissexta. Obrigada por comprar com a gente na Loja aniv. Um ótimo dia para você.');
    expect(d.itens[0].detalhe).toMatch(/^Cliente desde [a-z]{3}\/\d{4}$/);
  });

  it('semana: do aniversario de hoje ate 6 dias atras, e volta ate ser enviado', async () => {
    relogio('2027-03-02');
    expect((await api('put', ID.semana, '/textos', { aniversario_quando: 'semana' })).status).toBe(200);
    await cliente('semana', { nome: 'Dia28', nasc: '1990-02-28', gasto: 300 });
    await cliente('semana', { nome: 'Bissexta', nasc: '1904-02-29', gasto: 200 });
    await cliente('semana', { nome: 'Ontem', nasc: '1990-03-01', gasto: 100 });
    await cliente('semana', { nome: 'Longe', nasc: '1990-02-20', gasto: 900 });
    await cliente('semana', { nome: 'Futuro', nasc: '1990-03-03', gasto: 900 });
    const d1 = await ler(ID.semana);
    expect(nomes(d1, 'aniversario')).toEqual(['Dia28', 'Bissexta', 'Ontem']);
    expect(d1.itens.map((i) => i.selo)).toEqual(['há 2 dias', 'há 2 dias', 'ontem']);
    await api('post', ID.semana, `/itens/${d1.itens[0].id}/enviada`);
    relogio('2027-03-03');
    const d2 = await ler(ID.semana);
    expect(nomes(d2, 'aniversario')).toEqual(['Futuro', 'Bissexta', 'Ontem']);
  });
});

// ── 3. faz tempo ────────────────────────────────────────────
describe('faz tempo que nao compra', () => {
  let d;
  beforeAll(async () => {
    const f = async (nome, compras, { gasto = 0, optout = false, peca = null, cancelada = null } = {}) => {
      const id = await cliente('faz', { nome, gasto, optout });
      for (const [i, dias] of compras.entries()) await compra('faz', id, dias, { peca: i === compras.length - 1 ? peca : null, valor: 219.9 });
      if (cancelada != null) await compra('faz', id, cancelada, { status: 'cancelled' });
      await fixarUltima(id, Math.min(...compras), gasto);
      return id;
    };
    await f('Tres', [80, 70, 40], { gasto: 300, peca: 'Vestido Verde - AB1234 (M)' });
    await f('Duas40', [100, 40], { gasto: 900 });
    await f('Duas50', [100, 50], { gasto: 400 });
    await f('Antiga', [181], { gasto: 900 });
    const conversou = await f('Conversou', [60], { gasto: 900 });
    await hubInbound('faz', await conversa('faz', FONE_SEM_9(1234)), 'oi');
    await q('UPDATE customers SET phone = $2 WHERE id = $1', [conversou, FONE(1234)]);
    const listada = await f('JaListada', [60], { gasto: 900 });
    await q(`INSERT INTO wa_fila_itens (company_id, dia, tipo, customer_id, phone) VALUES ($1, $2, 'faz_tempo', $3, $4)`,
      [ID.faz, R.somarDias(HOJE, -10), listada, FONE(55)]);
    await f('SemMarketing', [60], { gasto: 900, optout: true });
    await f('Intervalo60', [170, 110, 50], { gasto: 900 });
    await f('Cancelada', [60], { gasto: 100, cancelada: 10 });
    const wam = await f('SoWa', [60], { gasto: 900 });
    const fone = (await um('SELECT phone FROM customers WHERE id = $1', [wam])).phone;
    await q(`INSERT INTO wa_messages (company_id, direction, to_phone, content) VALUES ($1, 'outbound', $2, 'oi')`, [ID.faz, fone]);
    const comParcela = await f('ComParcela', [60], { gasto: 900 });
    await parcela('faz', comParcela, { dias: 0, valor: 80 });
    d = await ler(ID.faz);
  });

  it('entra: 3 compras com intervalo curto, menos de 3 passando de 45 dias, cancelada ignorada; fora o resto', () => {
    expect(nomes(d, 'faz_tempo')).toEqual(['Duas50', 'Tres', 'Cancelada']);
    for (const n of ['Duas40', 'Antiga', 'Conversou', 'JaListada', 'SemMarketing', 'Intervalo60', 'SoWa']) expect(nomes(d)).not.toContain(n);
  });

  it('quem ja tem item hoje (a parcela) nao entra de novo na lista de faz tempo', () => {
    expect(nomes(d)).toEqual(expect.arrayContaining(['ComParcela']));
    expect(d.itens.filter((i) => i.nome === 'ComParcela').map((i) => i.tipo)).toEqual(['parcela']);
  });

  it('texto e detalhe: com peca, e sem peca o trecho some', () => {
    const tres = d.itens.find((i) => i.nome === 'Tres');
    expect(tres).toMatchObject({ selo: '40 dias', detalhe: 'Última compra: vestido verde · R$ 219,90' });
    expect(tres.texto).toBe('Oi, Tres. Faz pouco mais de um mês da sua última compra aqui: vestido verde. Chegou novidade na Loja faz. Quer que eu mande fotos?');
    const duas = d.itens.find((i) => i.nome === 'Duas50');
    expect(duas.texto).toBe('Oi, Duas50. Faz pouco mais de um mês da sua última compra aqui. Chegou novidade na Loja faz. Quer que eu mande fotos?');
    expect(duas.detalhe).toBe(`Última compra em ${R.dataCurta(R.somarDias(HOJE, -50))}`);
  });
});

// ── 4. estados ──────────────────────────────────────────────
describe('estados: respondeu e comprou', () => {
  it('respondeu: depois do envio traz a resposta (ate 80 letras); sem envio so marca; antes da montagem nao conta', async () => {
    const mk = async (nome, n) => { const id = await cliente('resp', { nome, fone: FONE(n) }); await parcela('resp', id, { dias: 0, valor: 100 + n }); return id; };
    await mk('Enviou', 1); await mk('SemEnvio', 2); await mk('Antiga', 3); await mk('AntesDoEnvio', 4); await mk('Quieta', 5);
    const d0 = await ler(ID.resp);
    const por = (nome) => d0.itens.find((i) => i.nome === nome);
    // inbound antiga (antes da montagem) e ja conversa aberta
    const cAntiga = await conversa('resp', FONE(3), { ultimoInbound: new Date() });
    await hubInbound('resp', cAntiga, 'mensagem de ontem', "NOW() - INTERVAL '1 day'");
    // "AntesDoEnvio": a cliente escreveu, depois a lojista enviou
    const cAntes = await conversa('resp', FONE(4), { ultimoInbound: new Date() });
    await hubInbound('resp', cAntes, 'oi, queria saber da parcela');
    await api('post', ID.resp, `/itens/${por('AntesDoEnvio').id}/abrir`);
    await new Promise((r) => setTimeout(r, 30));
    await api('post', ID.resp, `/itens/${por('AntesDoEnvio').id}/enviada`);
    // "Enviou": enviou e a cliente respondeu
    await api('post', ID.resp, `/itens/${por('Enviou').id}/abrir`);
    await new Promise((r) => setTimeout(r, 30));
    await api('post', ID.resp, `/itens/${por('Enviou').id}/enviada`);
    await new Promise((r) => setTimeout(r, 30));
    const cEnviou = await conversa('resp', FONE_SEM_9(1), { ultimoInbound: new Date() });
    await hubInbound('resp', cEnviou, 'x'.repeat(200));
    // "SemEnvio": escreveu pelo wa_messages (hub da loja desligado)
    await q(`INSERT INTO wa_messages (company_id, direction, from_phone, content) VALUES ($1, 'inbound', $2, 'ola')`, [ID.resp, FONE(2)]);
    const d = await ler(ID.resp);
    const e = (nome) => d.itens.find((i) => i.nome === nome);
    expect(e('Enviou').estado).toBe('respondeu');
    expect(e('Enviou').resposta.texto).toHaveLength(80);
    expect(e('Enviou').resposta.em).toBeTruthy();
    expect(e('Enviou').enviada_em).toBeTruthy();
    expect(e('SemEnvio')).toMatchObject({ estado: 'respondeu', resposta: null, enviada_em: null });
    expect(e('Antiga').estado).toBe('pronta');
    expect(e('AntesDoEnvio').estado).toBe('enviada');
    expect(e('Quieta').estado).toBe('pronta');
    expect(d.totais.feitas).toBe(3);
    expect(d.totais.prontas).toBe(2);
  });

  it('comprou: quem compra depois da montagem (aniversario e faz tempo) vira "comprou" e o toque e recusado', async () => {
    const a = await cliente('comprou', { nome: 'Aniv', nasc: `1990-${HOJE.slice(5)}` });
    const f = await cliente('comprou', { nome: 'Sumida', gasto: 10 });
    await compra('comprou', f, 60); await fixarUltima(f, 60);
    const d1 = await ler(ID.comprou);
    expect(d1.itens.map((i) => [i.nome, i.tipo, i.estado])).toEqual([['Aniv', 'aniversario', 'pronta'], ['Sumida', 'faz_tempo', 'pronta']]);
    await q(`INSERT INTO sales (company_id, customer_id, total_amount) VALUES ($1, $2, 50), ($1, $3, 50)`, [ID.comprou, a, f]);
    const d2 = await ler(ID.comprou);
    expect(d2.itens.map((i) => i.estado)).toEqual(['comprou', 'comprou']);
    expect(d2.itens[0].resolvida_em).toBeTruthy();
    const r = await api('post', ID.comprou, `/itens/${d2.itens[0].id}/abrir`);
    expect(r.status).toBe(409);
  });
});

// ── 5. toque: cupom, Pix ────────────────────────────────────
describe('toque no aniversario com presente', () => {
  it('dois toques ao mesmo tempo criam UM cupom; validade ate o fim do dia prometido', async () => {
    expect((await api('put', ID.aniv2, '/textos', { presente: { tipo: 'percent', valor: 10 } })).status).toBe(200);
    const cli = await cliente('aniv2', { nome: 'Marta Souza', nasc: `1985-${HOJE.slice(5)}` });
    const d = await ler(ID.aniv2);
    const item = d.itens[0];
    const ate = R.somarDias(HOJE, R.VALIDADE_PRESENTE_DIAS);
    expect(item).toMatchObject({ tipo: 'aniversario', texto_pronto: false });
    expect(item.texto).toBe(`Feliz aniversário, Marta. Para comemorar, a Loja aniv2 te dá 10% de desconto em qualquer peça até ${R.dataCurta(ate)}. É só mostrar esta mensagem.`);
    expect((await um('SELECT COUNT(*)::int AS n FROM coupons WHERE company_id = $1', [ID.aniv2])).n).toBe(0);

    const rs = await Promise.all([1, 2, 3].map(() => api('post', ID.aniv2, `/itens/${item.id}/abrir`)));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200]);
    const cupons = (await q(`SELECT * FROM coupons WHERE company_id = $1 AND customer_id = $2 AND source = 'birthday'`, [ID.aniv2, cli])).rows;
    expect(cupons).toHaveLength(1);
    expect(new Date(cupons[0].expires_at).toISOString()).toBe(new Date(`${ate}T23:59:59-03:00`).toISOString());
    expect((await itensDoBanco('aniv2'))[0].coupon_id).toBe(cupons[0].id);
    for (const r of rs) {
      expect(r.body.item).toMatchObject({ texto_pronto: true, estado: 'tocada' });
      expect(r.body.item.detalhe).toContain(`cupom ${cupons[0].code}`);
      expect(r.body.texto).toBe(item.texto);
      expect(r.body.telefone).toBe(r.body.item.telefone);
    }
    // toque repetido: segue um cupom so, e o carimbo do toque e renovado
    const antes = (await itensDoBanco('aniv2'))[0].tocada_em;
    await new Promise((r) => setTimeout(r, 20));
    expect((await api('post', ID.aniv2, `/itens/${item.id}/abrir`)).status).toBe(200);
    expect((await um('SELECT COUNT(*)::int AS n FROM coupons WHERE company_id = $1', [ID.aniv2])).n).toBe(1);
    expect(new Date((await itensDoBanco('aniv2'))[0].tocada_em).getTime()).toBeGreaterThan(new Date(antes).getTime());
  });
});

describe('Pix na parcela que vence hoje', () => {
  it('loja com Pix: parcela de hoje leva o copia e cola com o valor em aberto; a de atraso nao', async () => {
    await q(`INSERT INTO digital_channel_config (company_id, pix_key, pix_key_type) VALUES ($1, 'pix@example.test', 'EMAIL')`, [ID.pix]);
    const a = await cliente('pix', { nome: 'Hoje' }); const b = await cliente('pix', { nome: 'Atraso' });
    await parcela('pix', a, { dias: 0, valor: 250.5 }); await parcela('pix', b, { dias: 2, valor: 100 });
    const d = await ler(ID.pix);
    expect(d.config.tem_pix).toBe(true);
    expect(d.conectado).toBe(true);
    const hoje = d.itens.find((i) => i.nome === 'Hoje');
    expect(hoje.texto).toMatch(/O Pix vai logo abaixo; se preferir, dá para pagar na loja\.\n\nPix copia e cola:\n000201/);
    expect(hoje.texto).toContain('R$ 250,50');
    expect(hoje.texto).toContain('250.50'); // valor no copia e cola (tag 54)
    expect(d.itens.find((i) => i.nome === 'Atraso').texto).not.toContain('Pix');
  });
});

// ── 6. avulso ───────────────────────────────────────────────
describe('"Por na fila do dia" (avulso)', () => {
  it('cria, atualiza o texto na mesma conversa e valida', async () => {
    const conv = await conversa('b', FONE(8000));
    const r1 = await api('post', ID.b, '/itens', { conversation_id: conv, texto: 'Oi, Bia!' });
    expect(r1.status).toBe(200);
    expect(r1.body.item).toMatchObject({ tipo: 'avulso', estado: 'pronta', texto: 'Oi, Bia!', texto_pronto: true });
    const r2 = await api('post', ID.b, '/itens', { conversation_id: conv, texto: 'Oi, Bia! Chegou o que pediu.' });
    expect(r2.body.item.id).toBe(r1.body.item.id);
    expect(r2.body.item.texto).toBe('Oi, Bia! Chegou o que pediu.');
    expect((await ler(ID.b)).totais.avulso).toBe(1);
    expect((await api('post', ID.b, '/itens', { conversation_id: conv, texto: 'y'.repeat(1000) })).status).toBe(200);
    for (const [corpo, campo] of [
      [{ conversation_id: conv, texto: 'y'.repeat(1001) }, 'texto'],
      [{ conversation_id: conv, texto: '   ' }, 'texto'],
      [{ conversation_id: conv, texto: '<img src=x onerror=alert(1)>' }, 'texto'],
      [{ conversation_id: 'nao-e-uuid', texto: 'oi' }, 'conversation_id'],
      [{ texto: 'oi' }, 'conversation_id'],
    ]) {
      const r = await api('post', ID.b, '/itens', corpo);
      expect(r.status).toBe(422);
      expect(r.body.campo).toBe(campo);
    }
  });

  it('conversa de outra loja = 404; numero que pediu para sair = 409', async () => {
    const dela = await conversa('a', FONE(8100));
    expect((await api('post', ID.b, '/itens', { conversation_id: dela, texto: 'oi' })).status).toBe(404);
    const conv = await conversa('b', FONE(8200));
    await q(`INSERT INTO wa_contacts (company_id, phone, opted_out_at) VALUES ($1, $2, NOW())`, [ID.b, FONE_SEM_9(8200)]);
    const r = await api('post', ID.b, '/itens', { conversation_id: conv, texto: 'oi' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('CLIENTE_NAO_RECEBE');
  });
});

// ── 7. multi-CNPJ e porta ───────────────────────────────────
describe('so company_id e a porta', () => {
  it('item de outra loja = 404 em abrir e enviada; a fila de uma nao mostra a da outra', async () => {
    const d = await ler(ID.a);
    const id = d.itens[0].id;
    expect((await api('post', ID.b, `/itens/${id}/abrir`)).status).toBe(404);
    expect((await api('post', ID.b, `/itens/${id}/enviada`)).status).toBe(404);
    expect((await api('post', ID.a, '/itens/nao-e-uuid/abrir')).status).toBe(404);
    expect((await um('SELECT tocada_em, enviada_em FROM wa_fila_itens WHERE id = $1', [id]))).toEqual({ tocada_em: null, enviada_em: null });
    expect((await ler(ID.b)).itens.map((i) => i.id)).not.toContain(id);
  });

  it('dojo/federacao: 403 FILA_INDISPONIVEL em todas as rotas', async () => {
    for (const [m, p, c] of [['get', '', undefined], ['get', '/textos', undefined], ['put', '/textos', {}], ['post', '/itens', {}],
      ['post', `/itens/${uuid()}/abrir`, undefined], ['post', `/itens/${uuid()}/enviada`, undefined]]) {
      const r = await api(m, ID.dojo, p, c);
      expect([r.status, r.body.code]).toEqual([403, 'FILA_INDISPONIVEL']);
    }
    expect((await um('SELECT COUNT(*)::int AS n FROM wa_fila_dias WHERE company_id = $1', [ID.dojo])).n).toBe(0);
  });

  it('conta da equipe TEM a fila (dojo nao)', async () => {
    const r = await api('get', ID.staff, '');
    expect(r.status).toBe(200);
  });

  it('sem WhatsApp no plano: 403 WHATSAPP_INDISPONIVEL', async () => {
    const r = await api('get', ID.fechada, '');
    expect([r.status, r.body.code]).toEqual([403, 'WHATSAPP_INDISPONIVEL']);
  });

  it('loja inexistente: 404 (nao 500)', async () => {
    expect((await api('get', uuid(), '')).status).toBe(404);
    expect((await api('get', 'nao-e-uuid', '')).status).toBe(404);
  });
});

// ── 8. textos ───────────────────────────────────────────────
describe('textos da loja', () => {
  it('GET traz os seis, com padrao e campos; PUT valida, salva, restaura', async () => {
    const g = await api('get', ID.textos, '/textos');
    expect(g.status).toBe(200);
    expect(g.body.textos.map((t) => t.chave)).toEqual(['parcela_hoje_pix', 'parcela_hoje', 'parcela_atraso', 'aniversario_com', 'aniversario_sem', 'faz_tempo']);
    expect(g.body.textos.every((t) => t.texto === t.padrao && t.personalizado === false && Array.isArray(t.campos))).toBe(true);
    expect(g.body).toMatchObject({ aniversario_quando: 'dia', presente: null, tem_pix: false });

    const novo = 'Oi {Nome}, a parcela {Parcela} venceu {Vencimento}.';
    const p = await api('put', ID.textos, '/textos', { textos: { parcela_atraso: novo }, aniversario_quando: 'semana', presente: { tipo: 'fixed', valor: 15 } });
    expect(p.status).toBe(200);
    expect(p.body.textos.find((t) => t.chave === 'parcela_atraso')).toMatchObject({ texto: novo, personalizado: true });
    expect(p.body).toMatchObject({ aniversario_quando: 'semana', presente: { tipo: 'fixed', valor: 15, validade_dias: R.VALIDADE_PRESENTE_DIAS } });
    expect((await api('get', ID.textos, '/textos')).body.textos.find((t) => t.chave === 'parcela_atraso').texto).toBe(novo);

    // o texto salvo vale na fila
    const cli = await cliente('textos', { nome: 'Lia' }); await parcela('textos', cli, { dias: 3 });
    expect((await ler(ID.textos)).itens[0].texto).toBe(`Oi Lia, a parcela 1 de 3 venceu ${R.vencimentoDoTexto(R.somarDias(HOJE, -3), HOJE)}.`);

    const r = await api('put', ID.textos, '/textos', { textos: { parcela_atraso: null }, presente: null });
    expect(r.body.textos.find((t) => t.chave === 'parcela_atraso').personalizado).toBe(false);
    expect(r.body.presente).toBeNull();
  });

  it.each([
    [{ textos: { parcela_atraso: 'Oi {Cor}' } }, 'parcela_atraso'],
    [{ textos: { parcela_atraso: '' } }, 'parcela_atraso'],
    [{ textos: { faz_tempo: 'x'.repeat(701) } }, 'faz_tempo'],
    [{ textos: { faz_tempo: '<b>oi</b>' } }, 'faz_tempo'],
    [{ textos: { aniversario_sem: 'Oi {Presente}' } }, 'aniversario_sem'],
    [{ textos: { nao_existe: 'oi' } }, 'nao_existe'],
    [{ aniversario_quando: 'mes' }, 'aniversario_quando'],
    [{ presente: { tipo: 'percent', valor: 150 } }, 'presente'],
    [{ presente: { tipo: 'fixed', valor: 0 } }, 'presente'],
    [{ presente: { tipo: 'brinde', valor: 5 } }, 'presente'],
    [{ presente: { tipo: 'percent', valor: 10, validade_dias: 90 } }, 'presente'],
  ])('422 com o campo: %j', async (corpo, campo) => {
    const r = await api('put', ID.textos, '/textos', corpo);
    expect(r.status).toBe(422);
    expect(r.body.campo).toBe(campo);
    expect(r.body.error).toBeTruthy();
  });

  it('700 letras passa', async () => {
    expect((await api('put', ID.textos, '/textos', { textos: { faz_tempo: 'x'.repeat(700) } })).status).toBe(200);
    await api('put', ID.textos, '/textos', { textos: { faz_tempo: null } });
  });

  it('conversa fechada: 4 textos sem a frase de responder; conversa de outra loja = 404', async () => {
    const conv = await conversa('a', FONE(9100));
    const r = await request(hubApp).get(`/companies/${ID.a}/hub/conversations/${conv}/textos`);
    expect(r.status).toBe(200);
    expect(r.body.textos.map((t) => t.key)).toEqual(['chegou', 'orcamento', 'retirada', 'pagamento']);
    expect(JSON.stringify(r.body)).not.toMatch(/responder esta mensagem|Responda esta/);
    expect(r.body.textos[0].campos.find((c) => c.key === 'loja')).toMatchObject({ auto: true, valor: 'Loja a' });
    expect((await request(hubApp).get(`/companies/${ID.b}/hub/conversations/${conv}/textos`)).status).toBe(404);
  });
});

// ── 9. eco ──────────────────────────────────────────────────
describe('eco do celular marca "enviada"', () => {
  const horas = (h) => new Date(Date.now() - h * 3600000);
  const item = (id) => um('SELECT enviada_em, enviada_por, tocada_em FROM wa_fila_itens WHERE id = $1', [id]);

  it('so com toque ate 2h antes, mesmo telefone (9o digito diferente), sem enviada, da propria loja', async () => {
    const mk = async (nome, n, valor) => { const id = await cliente('eco', { nome, fone: FONE(n) }); await parcela('eco', id, { dias: 0, valor }); };
    await mk('Marca', 1, 600); await mk('Velha', 2, 500); await mk('SemToque', 3, 400); await mk('Depois', 4, 300); await mk('Propria', 5, 200);
    const d = await ler(ID.eco);
    const id = (n) => d.itens.find((i) => i.nome === n).id;
    const toque = (n, quando) => q('UPDATE wa_fila_itens SET tocada_em = $2 WHERE id = $1', [id(n), quando]);
    await toque('Marca', horas(1)); await toque('Velha', horas(3)); await toque('Depois', horas(0.1)); await toque('Propria', horas(1));
    await q(`INSERT INTO wa_outbox (company_id, to_phone, kind, status, wa_message_id) VALUES ($1, $2, 'text', 'sent', 'wamid.PROPRIA')`, [ID.eco, FONE(5)]);

    expect(await fila.marcarPorEco(ID.eco, FONE_SEM_9(1), new Date(), 'wamid.X1')).toBe(true);   // sem o 9: mesma pessoa
    expect(await fila.marcarPorEco(ID.eco, FONE_SEM_9(2), new Date(), 'wamid.X2')).toBe(false);  // toque ha 3h
    expect(await fila.marcarPorEco(ID.eco, FONE_SEM_9(3), new Date(), 'wamid.X3')).toBe(false);  // sem toque
    expect(await fila.marcarPorEco(ID.eco, FONE(4), horas(1), 'wamid.X4')).toBe(false);          // toque DEPOIS do eco
    expect(await fila.marcarPorEco(ID.eco, FONE(5), new Date(), 'wamid.PROPRIA')).toBe(false);   // envio da propria Aura
    expect(await fila.marcarPorEco(ID.eco, FONE(1), new Date(), 'wamid.X5')).toBe(false);        // ja enviada
    expect(await fila.marcarPorEco(ID.eco, '999', new Date(), 'wamid.X6')).toBe(false);
    expect(await fila.marcarPorEco(ID.eco, null, new Date())).toBe(false);
    expect(await fila.marcarPorEco(null, FONE(1), new Date())).toBe(false);

    expect(await item(id('Marca'))).toMatchObject({ enviada_por: 'eco' });
    expect((await item(id('Marca'))).enviada_em).toBeTruthy();
    for (const n of ['Velha', 'SemToque', 'Depois', 'Propria']) expect((await item(id(n))).enviada_em).toBeNull();
    const lido = await ler(ID.eco);
    expect(lido.itens.find((i) => i.nome === 'Marca')).toMatchObject({ estado: 'enviada', enviada_por: 'eco' });
  });

  it('o eco de uma loja nunca marca o item de outra (mesmo telefone)', async () => {
    const y = await cliente('semPix', { nome: 'Mesma', fone: FONE(700) }); await parcela('semPix', y, { dias: 0 });
    const dB = await ler(ID.semPix);
    await q('UPDATE wa_fila_itens SET tocada_em = NOW() WHERE id = $1', [dB.itens[0].id]);
    expect(await fila.marcarPorEco(ID.eco, FONE(700), new Date(Date.now() + 2000), 'wamid.OUTRA')).toBe(false);
    expect((await item(dB.itens[0].id)).enviada_em).toBeNull();
    expect(await fila.marcarPorEco(ID.semPix, FONE(700), new Date(Date.now() + 2000), 'wamid.OUTRA2')).toBe(true);
  });

  it('com varios itens tocados do mesmo telefone, marca so o do toque mais recente', async () => {
    const cli = await cliente('eco', { nome: 'Dupla', fone: FONE(800) });
    const novo = (tipo, minutos) => um(
      `INSERT INTO wa_fila_itens (company_id, dia, tipo, customer_id, phone, tocada_em)
       VALUES ($1, $2, $3, $4, $5, NOW() - ($6 || ' minutes')::interval) RETURNING id`, [ID.eco, HOJE, tipo, cli, FONE(800), String(minutos)]);
    const ids = [(await novo('aniversario', 90)).id, (await novo('faz_tempo', 10)).id];
    expect(await fila.marcarPorEco(ID.eco, FONE(800), new Date(Date.now() + 2000), 'wamid.D')).toBe(true);
    const marcados = await Promise.all(ids.map(item));
    expect(marcados.filter((m) => m.enviada_em).length).toBe(1);
    expect((await item(ids[1])).enviada_por).toBe('eco');
  });

  const assinar = (body) => `sha256=${crypto.createHmac('sha256', 'secret-test-fila-do-dia').update(JSON.stringify(body)).digest('hex')}`;
  async function enviarEco(chave, to, wamid) {
    const body = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA-FILA', changes: [{ field: 'smb_message_echoes', value: {
        messaging_product: 'whatsapp', metadata: { phone_number_id: PN(chave), display_phone_number: '5511956305269' },
        message_echoes: [{ from: '5511956305269', to, id: wamid, type: 'text', text: { body: 'oi' }, timestamp: String(Math.floor(Date.now() / 1000)) }],
      } }] }],
    };
    const res = await request(webhookApp).post('/webhooks/whatsapp').set('x-hub-signature-256', assinar(body))
      .set('content-type', 'application/json').send(JSON.stringify(body));
    expect(res.status).toBe(200);
  }
  const esperar = async (fn) => { for (let i = 0; i < 80; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return fn(); };

  it('pelo webhook, com o hub das lojas DESLIGADO (nao depende de WA_HUB_LOJAS_LIGADO)', async () => {
    delete process.env.WA_HUB_LOJAS_LIGADO;
    const cli = await cliente('webhook', { nome: 'Via Webhook', fone: FONE(1100) }); await parcela('webhook', cli, { dias: 0 });
    const d = await ler(ID.webhook);
    await q(`UPDATE wa_fila_itens SET tocada_em = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [d.itens[0].id]);
    await enviarEco('webhook', FONE_SEM_9(1100), 'wamid.WEB1');
    const marcado = await esperar(async () => { const r = await item(d.itens[0].id); return r.enviada_em ? r : null; });
    expect(marcado.enviada_por).toBe('eco');
    expect((await q('SELECT 1 FROM hub_conversations WHERE company_id = $1', [ID.webhook])).rows).toHaveLength(0);
  });

  it('pelo webhook, com o hub das lojas LIGADO: marca antes de gravar o eco na conversa', async () => {
    process.env.WA_HUB_LOJAS_LIGADO = '1';
    try {
      const cli = await cliente('webhookHub', { nome: 'Via Hub', fone: FONE(1200) }); await parcela('webhookHub', cli, { dias: 0 });
      const d = await ler(ID.webhookHub);
      await q(`UPDATE wa_fila_itens SET tocada_em = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [d.itens[0].id]);
      await enviarEco('webhookHub', FONE_SEM_9(1200), 'wamid.WEB2');
      const marcado = await esperar(async () => { const r = await item(d.itens[0].id); return r.enviada_em ? r : null; });
      expect(marcado.enviada_por).toBe('eco');
      expect((await esperar(async () => (await q('SELECT 1 FROM hub_messages WHERE company_id = $1', [ID.webhookHub])).rows.length > 0))).toBe(true);
    } finally { delete process.env.WA_HUB_LOJAS_LIGADO; }
  });

  it('eco de envio da propria fila (wamid em wa_outbox) nao marca, nem pelo webhook', async () => {
    const cli = await cliente('webhook', { nome: 'Propria Web', fone: FONE(1300) });
    await q(`INSERT INTO wa_outbox (company_id, to_phone, kind, status, wa_message_id) VALUES ($1, $2, 'text', 'sent', 'wamid.WEBPROPRIA')`, [ID.webhook, FONE(1300)]);
    // item novo so entra amanha: cria o item de hoje direto (a fila do dia ja esta montada)
    const it = await um(`INSERT INTO wa_fila_itens (company_id, dia, tipo, customer_id, phone, tocada_em) VALUES ($1, $2, 'aniversario', $3, $4, NOW() - INTERVAL '5 minutes') RETURNING id`,
      [ID.webhook, HOJE, cli, FONE(1300)]);
    await enviarEco('webhook', FONE_SEM_9(1300), 'wamid.WEBPROPRIA');
    await new Promise((r) => setTimeout(r, 400));
    expect((await item(it.id)).enviada_em).toBeNull();
  });
});

// ── 10. ajustes da revisao ──────────────────────────────────
describe('eco: tolerancia de 60 s para o toque posterior ao timestamp', () => {
  it('toque ate 60 s depois do eco marca; 2 min depois nao', async () => {
    const mk = async (nome, n, seg) => {
      const id = await cliente('eco', { nome, fone: FONE(n) });
      return um(`INSERT INTO wa_fila_itens (company_id, dia, tipo, customer_id, phone, tocada_em)
                 VALUES ($1, $2, 'faz_tempo', $3, $4, NOW() + ($5 || ' seconds')::interval) RETURNING id`, [ID.eco, HOJE, id, FONE(n), String(seg)]);
    };
    const dentro = await mk('TolDentro', 2100, 30); const fora = await mk('TolFora', 2101, 120);
    const quando = new Date();
    expect(await fila.marcarPorEco(ID.eco, FONE(2101), quando, 'wamid.TOL2')).toBe(false);
    expect(await fila.marcarPorEco(ID.eco, FONE(2100), quando, 'wamid.TOL1')).toBe(true);
    expect((await um('SELECT enviada_por FROM wa_fila_itens WHERE id = $1', [dentro.id])).enviada_por).toBe('eco');
    expect((await um('SELECT enviada_em FROM wa_fila_itens WHERE id = $1', [fora.id])).enviada_em).toBeNull();
  });

  it('sem item tocado candidato, sai com UMA consulta (nao olha o envio proprio)', async () => {
    const db = require('../src/config/database');
    const antes = db.query.mock.calls.length;
    expect(await fila.marcarPorEco(ID.eco, FONE(2999), new Date(), 'wamid.NADA')).toBe(false);
    expect(db.query.mock.calls.length - antes).toBe(1);
  });
});

describe('presente: vale o desconto do cupom, nao o da configuracao de agora', () => {
  it('cupom ja criado mantem o desconto; item sem cupom segue a config nova', async () => {
    expect((await api('put', ID.presenteCupom, '/textos', { presente: { tipo: 'percent', valor: 10 } })).status).toBe(200);
    await cliente('presenteCupom', { nome: 'Com Cupom', nasc: `1980-${HOJE.slice(5)}`, gasto: 2 });
    await cliente('presenteCupom', { nome: 'Sem Cupom', nasc: `1981-${HOJE.slice(5)}`, gasto: 1 });
    const d = await ler(ID.presenteCupom);
    expect((await api('post', ID.presenteCupom, `/itens/${d.itens[0].id}/abrir`)).status).toBe(200);
    expect((await api('put', ID.presenteCupom, '/textos', { presente: { tipo: 'fixed', valor: 25 } })).status).toBe(200);
    const depois = await ler(ID.presenteCupom);
    const com = depois.itens.find((i) => i.nome === 'Com Cupom'); const sem = depois.itens.find((i) => i.nome === 'Sem Cupom');
    expect(com.texto).toContain('10% de desconto');
    expect(com.texto).not.toContain('R$ 25,00');
    expect(sem.texto).toContain('R$ 25,00 de desconto');
    expect(sem.texto_pronto).toBe(false);
  });
});

describe('opt-out depois da montagem', () => {
  it('sai da lista quem entrou em opt-out (wa_contacts; marketing_opt_out so nos nao-parcela)', async () => {
    const p = await cliente('optDepois', { nome: 'Fica', fone: FONE(3001) }); await parcela('optDepois', p, { dias: 0, valor: 90 });
    const w = await cliente('optDepois', { nome: 'SaiContato', fone: FONE(3002) }); await parcela('optDepois', w, { dias: 0, valor: 80 });
    const pm = await cliente('optDepois', { nome: 'ParcelaMkt', fone: FONE(3003) }); await parcela('optDepois', pm, { dias: 0, valor: 70 });
    const m = await cliente('optDepois', { nome: 'SaiMkt', fone: FONE(3004), nasc: `1990-${HOJE.slice(5)}` });
    expect(nomes(await ler(ID.optDepois))).toEqual(['Fica', 'SaiContato', 'ParcelaMkt', 'SaiMkt']);
    await q('UPDATE customers SET marketing_opt_out = true WHERE id = ANY($1)', [[pm, m]]);
    await q('INSERT INTO wa_contacts (company_id, phone, opted_out_at) VALUES ($1, $2, NOW())', [ID.optDepois, FONE_SEM_9(3002)]);
    const d = await ler(ID.optDepois);
    expect(nomes(d)).toEqual(['Fica', 'ParcelaMkt']);
    expect(d.totais.tudo).toBe(2);
  });
});

describe('conta da equipe com numero (AURA_COMPANY_ID) tem a fila; dojo segue 403', () => {
  it('o isento nao e recusado', async () => {
    process.env.AURA_COMPANY_ID = ID.staff;
    try {
      expect((await api('get', ID.staff, '')).status).toBe(200);
      expect((await api('get', ID.dojo, '')).status).toBe(403);
    } finally { delete process.env.AURA_COMPANY_ID; }
  });
});
