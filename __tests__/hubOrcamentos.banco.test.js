// ============================================================
// AURA. — Orçamentos na conversa do WhatsApp (E10, 30/11/2026) — Postgres real.
//
// Cada teste prova uma regra do contrato. Nada é enviado a ninguém: Meta e R2 são mockados.
//   GET /orcamentos: Personalizados (rascunho ou enviado na validade, com ou sem link) e Materiais de construção
//     (aberto, na validade, função ligada), só da cliente da conversa (cadastro ou telefone) e só desta loja.
//   POST /send orcamento: vídeo com as condições na legenda (<= 1024) ou texto; marca enviado com as regras de
//     marcar-enviado (versão no reenvio de ajuste, validade do envio, cliente garantido) SÓ depois que saiu;
//     recusa = nada marcado, nada gravado; 1 resposta do mês; prévia velha = 409.
// ============================================================
'use strict';

jest.mock('../src/services/whatsapp', () => ({
  sendTemplate: jest.fn(), sendText: jest.fn(),
  graphPost: jest.fn(async () => ({ messages: [{ id: `wamid.ORC${Math.random()}` }] })),
  graphError: jest.fn((d) => new Error(JSON.stringify(d))),
}));
const mockUploads = [];
jest.mock('../src/services/hubWhatsappMidia', () => ({
  ...jest.requireActual('../src/services/hubWhatsappMidia'),
  subirParaMeta: jest.fn(async (_creds, buffer, mime) => { mockUploads.push({ buffer, mime }); return 'MEDIA-ORC'; }),
  guardar: jest.fn(async () => 'wa/copia.mp4'),
  urlDaMidia: jest.fn(async (k) => (k ? `https://assinada.test/${k}` : null)),
}));
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(64, 1)]);
const mockBaixar = jest.fn();
jest.mock('../src/utils/r2Storage', () => ({
  uploadToR2: jest.fn(), deleteFromR2: jest.fn(), downloadFromR2: (...a) => mockBaixar(...a),
}));
jest.mock('../src/services/webPush', () => ({
  ...jest.requireActual('../src/services/webPush'),
  notifyCompany: jest.fn(async () => ({ enviados: 0, removidos: 0, falhas: 0 })),
}));

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(120000);

const NOMES = ['lume', 'outra', 'obra', 'semobra'];
const ID = { dono: uuid(), julia: uuid() };
for (const n of NOMES) ID[n] = uuid();
const EMPRESAS = NOMES.map((n) => ID[n]);
const USUARIOS = [ID.dono, ID.julia];
const PN = (n) => `PN-ORC-${ID[n].slice(0, 8)}`;

let pool; let app; let wa; let seq = 0;
const q = (sql, params) => pool.query(sql, params);
const um = async (sql, params) => (await q(sql, params)).rows[0];
const esperar = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return fn(); };

async function limpar() {
  for (const sql of [
    'DELETE FROM wa_respostas_mes WHERE company_id = ANY($1)',
    'DELETE FROM hub_agent_events WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM studio_quote_ajustes WHERE company_id = ANY($1)',
    'DELETE FROM studio_quotes WHERE company_id = ANY($1)',
    'DELETE FROM matcon_quotes WHERE company_id = ANY($1)',
    'DELETE FROM company_matcon_quote_counters WHERE company_id = ANY($1)',
    'DELETE FROM customers WHERE company_id = ANY($1)',
    'DELETE FROM company_members WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [USUARIOS]); } catch (_) { /* idem */ }
}

async function criarLoja(chave, pdv = {}) {
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, asaas_subscription_id, wa_phone_number_id, wa_access_token, pdv_settings)
     VALUES ($1, $2, $3, $3, 'negocio', 'active', '2100-01-01', 'sub_x', $4, 'tok', $5)`,
    [ID[chave], ID.dono, `Loja ${chave}`, PN(chave), JSON.stringify(pdv)]);
}
async function cliente(loja, fone) {
  return (await um('INSERT INTO customers (company_id, name, phone, is_active) VALUES ($1, \'Ana Fixture\', $2, true) RETURNING id', [ID[loja], fone])).id;
}
const novoFone = () => { seq += 1; return `119${String(85000000 + seq)}`; };
async function conversa(loja, fone, { cli = null, aberta = true } = {}) {
  const ult = aberta ? "NOW() - interval '1 hour'" : "NOW() - interval '30 hours'";
  return (await um(
    `INSERT INTO hub_conversations (company_id, channel, external_id, customer_name, customer_id, status, last_inbound_at, last_message_at)
     VALUES ($1, 'whatsapp', $2, 'Perfil', $3, 'humano', ${ult}, ${ult}) RETURNING id`, [ID[loja], `55${fone}`, cli])).id;
}
async function orcamento(loja, campos = {}, itens = [['Camiseta fixture', 10, 12]]) {
  const c = {
    customer_name: 'ana souza', customer_phone: null, customer_id: null, status: 'draft', discount: 0, total: 120, validity_days: 7,
    token: null, expires_at: null, condicoes: null, deposit_pct: null, deposit_amount: null, video_key: null, video_content_type: null,
    video_gerado_em: null, video_expira_em: null, ajuste_pedido_em: null, ...campos,
  };
  const nomes = Object.keys(c);
  const { id } = await um(
    `INSERT INTO studio_quotes (company_id, ${nomes.join(', ')}) VALUES ($1, ${nomes.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
    [ID[loja], ...nomes.map((n) => (n === 'condicoes' && c[n] ? JSON.stringify(c[n]) : c[n]))]);
  for (const [i, [d, n, v]] of itens.entries()) {
    await q(`INSERT INTO studio_quote_items (quote_id, description, quantity, unit_price, sort_order, created_at) VALUES ($1, $2, $3, $4, $5, NOW() - interval '2 hours')`, [id, d, n, v, i]);
  }
  return id;
}
const emHoras = (h) => new Date(Date.now() + h * 3600000).toISOString();
const video = (extra = {}) => ({ video_key: 'orcamento-video/x.mp4', video_content_type: 'video/mp4', video_gerado_em: emHoras(-1), video_expira_em: emHoras(600), ...extra });
async function matcon(loja, campos = {}) {
  const c = {
    customer_name: 'João Pedro', customer_phone: null, customer_id: null, status: 'open', valid_until: null, discount: 0, total: 85, subtotal: 85,
    items: [{ product_id: null, name: 'Areia lavada', unit: 'm³', quantity: 2.5, unit_price: 30, discount: 0 }, { product_id: null, name: 'Cimento', unit: 'sc', quantity: 1, unit_price: 12, discount: 2 }],
    ...campos,
  };
  return um(
    `INSERT INTO matcon_quotes (company_id, status, customer_id, customer_name, customer_phone, valid_until, items, subtotal, discount, total)
     VALUES ($1,$2,$3,$4,$5, COALESCE($6::date, (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + 5), $7::jsonb, $8, $9, $10) RETURNING id, number, public_token`,
    [ID[loja], c.status, c.customer_id, c.customer_name, c.customer_phone, c.valid_until, JSON.stringify(c.items), c.subtotal, c.discount, c.total]);
}
const listar = (loja, conv) => request(app).get(`/companies/${ID[loja]}/hub/conversations/${conv}/orcamentos?v=2`);
const enviarCru = (loja, conv, corpo) => request(app).post(`/companies/${ID[loja]}/hub/conversations/${conv}/send`).set('x-user', ID.julia).send({ type: 'orcamento', ...corpo });
// Como o app: lê a prévia e manda a conferência dela (fora da lista, uma qualquer).
async function enviar(loja, conv, corpo) {
  const l = ((await listar(loja, conv)).body.quotes || []).find((x) => x.id === corpo.quote_id);
  return enviarCru(loja, conv, { conferencia: l ? l.conferencia : 'fora-da-lista', ...corpo });
}
const envelhecer = (conv) => q(`UPDATE hub_messages SET created_at = created_at - interval '2 minutes' WHERE conversation_id = $1`, [conv]);
const ultimo = () => wa.graphPost.mock.calls[wa.graphPost.mock.calls.length - 1][2];
const usadas = async (loja) => { const r = await um('SELECT qtd FROM wa_respostas_mes WHERE company_id = $1', [ID[loja]]); return r ? Number(r.qtd) : 0; };
const mensagem = (conv) => esperar(() => um(`SELECT * FROM hub_messages WHERE conversation_id = $1 AND direction = 'outbound' ORDER BY created_at DESC LIMIT 1`, [conv]));
const semMensagem = async (conv) => { const r = await um(`SELECT COUNT(*)::int AS n FROM hub_messages WHERE conversation_id = $1`, [conv]); return r.n === 0; };
const studio = (id) => um('SELECT * FROM studio_quotes WHERE id = $1', [id]);
const ddmm = (d) => new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 10 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  for (const [c, t] of [['wa_waba_id', 'VARCHAR(50)'], ['wa_phone_number_id', 'VARCHAR(50)'], ['wa_phone_display', 'VARCHAR(20)'], ['wa_access_token', 'TEXT'], ['wa_connected_at', 'TIMESTAMPTZ']]) {
    await q(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS ${c} ${t}`);
  }
  await q(`CREATE TABLE IF NOT EXISTS wa_messages (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY, company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    direction VARCHAR(10) NOT NULL DEFAULT 'outbound', wa_message_id VARCHAR(100), to_phone VARCHAR(20), from_phone VARCHAR(20),
    template_name VARCHAR(100), content TEXT, status VARCHAR(20) DEFAULT 'sent', error_message TEXT, metadata JSONB, created_at TIMESTAMPTZ DEFAULT NOW())`);
  wa = require('../src/services/whatsapp');
  await limpar();
  for (const [id, nome] of [[ID.dono, 'Dora Dona'], [ID.julia, 'Júlia Souza']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`, [id, `fixture-${id}@example.test`, nome]);
  }
  await criarLoja('lume');
  await criarLoja('outra');
  await criarLoja('obra', { matcon_enabled: true });
  await criarLoja('semobra', { matcon_enabled: false });
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, is_active, status) VALUES ($1, $2, 'member', '{"clientes":true}', true, 'active')`, [ID.lume, ID.julia]);
  app = express();
  app.use(express.json());
  app.use('/companies/:id/hub', (req, _res, next) => { req.user = { id: req.headers['x-user'] || ID.dono }; next(); }, require('../src/routes/hubSocial'));
});

afterAll(async () => {
  if (!pool) return;
  await new Promise((r) => setTimeout(r, 300));
  await limpar();
  await pool.end();
});

beforeEach(() => {
  wa.graphPost.mockClear();
  mockUploads.length = 0;
  mockBaixar.mockReset().mockResolvedValue(MP4);
});

describe('GET /orcamentos', () => {
  it('rascunho e enviado na validade entram, com ou sem link; vencido, sem valor e fechado ficam fora', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const rasc = await orcamento('lume', { customer_phone: fone });
    const env = await orcamento('lume', { customer_phone: fone, status: 'sent', expires_at: emHoras(48) });
    const comLink = await orcamento('lume', { customer_phone: fone, status: 'sent', token: `tk-${fone}`, expires_at: emHoras(48) });
    await orcamento('lume', { customer_phone: fone, status: 'sent', expires_at: emHoras(-30) });
    await orcamento('lume', { customer_phone: fone, total: 0 });
    for (const status of ['accepted', 'converted', 'closed']) await orcamento('lume', { customer_phone: fone, status });
    const r = await listar('lume', conv);
    expect(r.status).toBe(200);
    expect(r.body.cliente).toBe(false);
    expect(r.body.quotes.map((x) => x.id).sort()).toEqual([rasc, env, comLink].sort());
    const linhaRasc = r.body.quotes.find((x) => x.id === rasc);
    expect(linhaRasc).toMatchObject({ origem: 'personalizados', rascunho: true, expires_at: null, total: 120, resumo: 'Camiseta fixture (10)', envio: 'texto', video: 'sem' });
    expect(linhaRasc.texto).toMatch(/^Ana, segue o seu orçamento\./);
    expect(linhaRasc.fecho).toBe('Posso seguir com o pedido?');
    expect(r.body.quotes.find((x) => x.id === comLink).fecho).toMatch(new RegExp(`^Veja e aprove: .*/orcamento/tk-${fone}$`));
  });

  it('acha pelo cadastro ligado e pelo telefone (com 55, com máscara, sem o 9); não mostra o de outra cliente nem o de outra loja', async () => {
    const fone = novoFone();
    const cli = await cliente('lume', null);
    const conv = await conversa('lume', fone, { cli });
    const doCadastro = await orcamento('lume', { customer_id: cli });
    const comMascara = await orcamento('lume', { customer_phone: `+55 (11) ${fone.slice(2, 7)}-${fone.slice(7)}` });
    const semNove = await orcamento('lume', { customer_phone: `11${fone.slice(3)}` });
    await orcamento('lume', { customer_phone: novoFone() });
    await orcamento('outra', { customer_phone: fone });
    const r = await listar('lume', conv);
    expect(r.body.cliente).toBe(true);
    expect(r.body.quotes.map((x) => x.id).sort()).toEqual([doCadastro, comMascara, semNove].sort());
    expect((await listar('outra', conv)).status).toBe(404);
  });

  it('Materiais de construção: aberto e na validade, só com a função ligada; até 10 linhas, mais novo primeiro', async () => {
    const fone = novoFone();
    const conv = await conversa('obra', fone);
    const m = await matcon('obra', { customer_phone: fone });
    await matcon('obra', { customer_phone: fone, status: 'lost' });
    await matcon('obra', { customer_phone: fone, valid_until: '2020-01-01' });
    const r = await listar('obra', conv);
    expect(r.body.quotes).toHaveLength(1);
    expect(r.body.quotes[0]).toMatchObject({ id: m.id, origem: 'matcon', numero: m.number, rascunho: true, total: 85, resumo: 'Areia lavada (2,5 m³) e mais 1', envio: 'texto' });
    for (let i = 0; i < 12; i += 1) await matcon('obra', { customer_phone: fone, total: 100 + i });
    const cheia = (await listar('obra', conv)).body.quotes;
    expect(cheia).toHaveLength(10);
    expect(cheia[0].total).toBe(111);

    const conv2 = await conversa('semobra', fone);
    await matcon('semobra', { customer_phone: fone });
    expect((await listar('semobra', conv2)).body.quotes).toEqual([]);
  });

  it('o estado do vídeo: ok, vencido (guardado ou já apagado), WebM, peça mudada, ajuste pedido depois', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const caso = async (campos) => {
      const id = await orcamento('lume', { customer_phone: fone, ...campos });
      const l = (await listar('lume', conv)).body.quotes.find((x) => x.id === id);
      await q('DELETE FROM studio_quotes WHERE id = $1', [id]);
      return l;
    };
    expect(await caso(video())).toMatchObject({ envio: 'video', video: 'ok', aviso: null });
    const venc = await caso(video({ video_expira_em: emHoras(-1) }));
    expect(venc).toMatchObject({ envio: 'texto', video: 'vencido', aviso: 'O vídeo deste orçamento não está mais guardado. Vai só o texto.' });
    expect(venc.texto).not.toMatch(/fiz um vídeo/i);
    // o job de 30 dias tirou a chave; a data da gravação fica
    expect(await caso({ video_gerado_em: emHoras(-900) })).toMatchObject({ envio: 'texto', video: 'vencido' });
    expect(await caso(video({ video_content_type: 'video/webm' }))).toMatchObject({ envio: 'abrir', video: 'formato', aviso: 'Este vídeo vai pelo WhatsApp do celular.' });
    expect(await caso(video({ video_gerado_em: emHoras(-5) }))).toMatchObject({ envio: 'abrir', video: 'refazer', aviso: 'O orçamento mudou depois do vídeo. Grave de novo antes de mandar.' });
    expect(await caso(video({ ajuste_pedido_em: emHoras(0) }))).toMatchObject({ envio: 'abrir', video: 'refazer' });
    // ajuste pedido e vídeo regravado depois: pode sair
    expect(await caso(video({ ajuste_pedido_em: emHoras(-1.5) }))).toMatchObject({ envio: 'video', video: 'ok' });
  });

  it('conversa inexistente ou com id torto: 404', async () => {
    expect((await listar('lume', uuid())).status).toBe(404);
    expect((await listar('lume', 'x')).status).toBe(404);
  });
});

describe('POST /send orcamento: Personalizados', () => {
  it('vídeo com as condições na legenda; marca enviado, garante o cliente, conta 1 e grava o cartão com o vídeo', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', {
      customer_phone: fone, discount: 10, total: 110, validity_days: 5, deposit_pct: 50, deposit_amount: 55,
      condicoes: { pix_desconto_pct: 5, parcelas: 3, prazo_dias_uteis: 7, observacao: 'Entrega combinada.' }, ...video(),
    });
    const antes = await usadas('lume');
    const { conferencia } = (await listar('lume', conv)).body.quotes.find((x) => x.id === id);
    const r = await enviar('lume', conv, { quote_id: id, conferencia, complemento: '  Qualquer dúvida me chama!  ' });
    expect(r.status).toBe(200);
    expect(mockBaixar).toHaveBeenCalledWith('orcamento-video/x.mp4');
    expect(mockUploads).toEqual([{ buffer: MP4, mime: 'video/mp4' }]);
    const validade = ddmm(Date.now() + 5 * 86400000);
    const legenda = [
      'Ana, fiz um vídeo da peça para você ver como ela fica de todos os lados.', '',
      '*Camiseta fixture* · 10 unidades · R$ 120,00', 'Desconto: R$ 10,00', '*Total: R$ 110,00*',
      '• No Pix: R$ 104,50 (5% de desconto)', '• No cartão: até 3x de R$ 36,67 sem juros',
      '• Sinal de 50% (R$ 55,00) para começar a produção', '• Prazo: 7 dias úteis depois que você aprovar a arte', '• Entrega combinada.',
      `Vale até ${validade}.`, '', 'Qualquer dúvida me chama!', '', 'Posso seguir com o pedido?',
    ].join('\n');
    expect(ultimo()).toMatchObject({ to: `55${fone}`, type: 'video', video: { id: 'MEDIA-ORC', caption: legenda } });
    expect(await usadas('lume')).toBe(antes + 1);

    const s = await studio(id);
    expect(s).toMatchObject({ status: 'sent', canal_envio: 'conversa', token: null, versao: 1 });
    expect(Math.round((s.expires_at - s.sent_at) / 86400000)).toBe(5);
    expect(s.customer_id).not.toBeNull();
    expect(r.body.orcamento).toMatchObject({ id, rascunho: false });
    expect(r.body.orcamento.expires_at).toBe(s.expires_at.toISOString());

    const m = await mensagem(conv);
    expect(m.content).toBe(legenda);
    expect(m.sent_by_user_id).toBe(ID.julia);
    expect(m.metadata).toMatchObject({ tipo: 'orcamento', origem: 'personalizados', quote_id: id, url: null, media: { kind: 'video', mime: 'video/mp4' } });
    expect(m.metadata.cartao).toMatchObject({
      total: 110, desconto: 10, url: null, complemento: 'Qualquer dúvida me chama!', versao: null,
      itens: [{ nome: 'Camiseta fixture', qtd: 10, valor: 12, subtotal: 120 }],
    });
    expect(m.metadata.cartao.condicoes).toHaveLength(5);

    await esperar(async () => (await mensagem(conv)).metadata.media.key === 'wa/copia.mp4'); // a cópia sobe depois
    const lida = await request(app).get(`/companies/${ID.lume}/hub/conversations/${conv}/messages`);
    const msg = lida.body.messages.find((x) => x.tipo === 'orcamento');
    expect(msg.media).toEqual({ kind: 'video', mime: 'video/mp4', url: 'https://assinada.test/wa/copia.mp4' });
  });

  it('a cliente ligada à conversa fica no orçamento (não cria cadastro repetido)', async () => {
    const fone = novoFone();
    const cli = await cliente('lume', null);
    const conv = await conversa('lume', fone, { cli });
    const id = await orcamento('lume', { customer_phone: fone });
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
    expect((await studio(id)).customer_id).toBe(cli);
  });

  it('reenvio depois de ajuste: a versão sobe, o selo sai e o cartão mostra a versão', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone, ...video({ ajuste_pedido_em: emHoras(-1.5) }) });
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
    expect(await studio(id)).toMatchObject({ status: 'sent', versao: 2, ajuste_pedido_em: null });
    expect((await mensagem(conv)).metadata.cartao.versao).toBe(2);
    // mandar de novo sem ajuste não sobe a versão
    await envelhecer(conv);
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
    expect((await studio(id)).versao).toBe(2);
  });

  it('vídeo vencido: sai o texto, nunca "fiz um vídeo"; nada é baixado', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone, customer_name: null, ...video({ video_expira_em: emHoras(-1) }) });
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
    expect(mockBaixar).not.toHaveBeenCalled();
    expect(ultimo().type).toBe('text');
    expect(ultimo().text.body).toMatch(/^Segue o seu orçamento\./);
    expect((await mensagem(conv)).metadata.media).toBeUndefined();
  });

  it('legenda nunca passa de 1024: os itens encurtam, as condições ficam e sobra lugar para escrever', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const itens = Array.from({ length: 30 }, (_, i) => [`Camiseta personalizada com nome bem comprido da turma numero ${i + 1}`, 2, 50]);
    const id = await orcamento('lume', {
      customer_phone: fone, total: 3000, deposit_pct: 50, deposit_amount: 1500,
      condicoes: { pix_desconto_pct: 5, parcelas: 12, prazo_dias_uteis: 20, observacao: 'o'.repeat(280) }, ...video(),
    }, itens);
    const l = (await listar('lume', conv)).body.quotes.find((x) => x.id === id);
    expect(l.limite_complemento).toBeGreaterThanOrEqual(200);
    const r = await enviar('lume', conv, { quote_id: id, complemento: 'x'.repeat(l.limite_complemento) });
    expect(r.status).toBe(200);
    const cap = ultimo().video.caption;
    expect(cap.length).toBeLessThanOrEqual(1024);
    expect(cap).toMatch(/e mais \d+ itens/);
    expect(cap).toMatch(/Total: R\$ 3\.000,00/);
    expect(cap).toContain('o'.repeat(280));
    await envelhecer(conv);
    const demais = await enviar('lume', conv, { quote_id: id, complemento: 'x'.repeat(l.limite_complemento + 1) });
    expect(demais.status).toBe(400);
    expect(demais.body.code).toBe('TEXTO_LONGO');
  });
});

describe('POST /send orcamento: Materiais de construção', () => {
  it('itens com fração e unidade, desconto, total, validade e o link; carimba sent_at', async () => {
    const fone = novoFone();
    const conv = await conversa('obra', fone);
    const m = await matcon('obra', { customer_phone: fone, discount: 5, total: 80 });
    const r = await enviar('obra', conv, { quote_id: m.id, complemento: 'Entrego na quinta.' });
    expect(r.status).toBe(200);
    const num = String(m.number).padStart(4, '0');
    const corpo = ultimo().text.body;
    expect(corpo).toMatch(new RegExp(`^\\*Orçamento ${num}\\*\\n2,5 m³ Areia lavada · R\\$ 75,00\\n1 sc Cimento · R\\$ 10,00\\nDesconto: R\\$ 5,00\\n\\*Total: R\\$ 80,00\\*\\nVale até \\d\\d/\\d\\d\\n\\nEntrego na quinta\\.\\n\\nVeja e aprove: .*/orcamento/${m.public_token}$`));
    expect((await um('SELECT sent_at, status FROM matcon_quotes WHERE id = $1', [m.id]))).toMatchObject({ status: 'open', sent_at: expect.any(Date) });
    expect(r.body.orcamento).toMatchObject({ id: m.id, origem: 'matcon', rascunho: false });
    const msg = await mensagem(conv);
    expect(msg.metadata.cartao).toMatchObject({ numero: m.number, desconto: 5, total: 80, condicoes: [] });
    expect(msg.metadata.cartao.itens[0]).toEqual({ nome: 'Areia lavada', qtd: 2.5, valor: 30, unidade: 'm³', subtotal: 75 });
    expect(msg.metadata.cartao.url).toMatch(new RegExp(`/orcamento/${m.public_token}$`));
  });
});

describe('travas do envio', () => {
  it('app sem prévia (sem v=2 e sem conferência): só o enviado com link, e em texto; rascunho e Materiais não saem', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const rasc = await orcamento('lume', { customer_phone: fone, ...video() });
    const link = await orcamento('lume', { customer_phone: fone, status: 'sent', token: `tk3-${fone}`, expires_at: emHoras(48), ...video() });
    const velho = await request(app).get(`/companies/${ID.lume}/hub/conversations/${conv}/orcamentos`);
    expect(velho.body.quotes.map((x) => x.id)).toEqual([link]);
    const r = await enviarCru('lume', conv, { quote_id: rasc });
    expect([r.status, r.body.code]).toEqual([409, 'SEM_PREVIA']);
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect((await enviarCru('lume', conv, { quote_id: link })).status).toBe(200);
    expect(ultimo().type).toBe('text');
    expect(mockBaixar).not.toHaveBeenCalled();
    const convObra = await conversa('obra', fone);
    const m = await matcon('obra', { customer_phone: fone });
    expect((await enviarCru('obra', convObra, { quote_id: m.id })).body.code).toBe('SEM_PREVIA');
  });

  it('dois envios ao mesmo tempo, ou em seguida: sai um só', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone });
    const antes = await usadas('lume');
    const { conferencia } = (await listar('lume', conv)).body.quotes[0];
    const rs = await Promise.all([1, 2, 3].map(() => enviarCru('lume', conv, { quote_id: id, conferencia })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409).every((r) => ['ORCAMENTO_SAINDO', 'ORCAMENTO_REPETIDO'].includes(r.body.code))).toBe(true);
    await mensagem(conv);
    expect((await enviar('lume', conv, { quote_id: id })).body.code).toBe('ORCAMENTO_REPETIDO');
    expect(wa.graphPost).toHaveBeenCalledTimes(1);
    expect(await usadas('lume')).toBe(antes + 1);
  });

  it('preço mudado enquanto o vídeo subia: não sai', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone, ...video() });
    const { conferencia } = (await listar('lume', conv)).body.quotes[0];
    mockBaixar.mockImplementation(async () => { await q('UPDATE studio_quotes SET total = 150 WHERE id = $1', [id]); return MP4; });
    const r = await enviarCru('lume', conv, { quote_id: id, conferencia });
    expect([r.status, r.body.code]).toEqual([409, 'ORCAMENTO_MUDOU']);
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(await studio(id)).toMatchObject({ status: 'draft', sent_at: null });
  });

  it('emoji no corte do nome: a mensagem sai e grava', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone }, [[`${'a'.repeat(58)}🎂🎂${'b'.repeat(57)}🎂🎂🎂`, 1, 120]]);
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
    expect(ultimo().text.body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect((await mensagem(conv)).metadata.cartao.itens).toHaveLength(1);
  });

  it('vale até o fim do dia em São Paulo, como na página pública', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const hojeCedo = `${new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)}T00:00:01-03:00`;
    const id = await orcamento('lume', { customer_phone: fone, status: 'sent', expires_at: hojeCedo });
    expect((await listar('lume', conv)).body.quotes.map((x) => x.id)).toEqual([id]);
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
  });

  it('telefone fixo com os mesmos 8 finais de um celular não é a mesma pessoa', async () => {
    const conv = await conversa('lume', '11934561111');
    await orcamento('lume', { customer_phone: '1134561111' });
    expect((await listar('lume', conv)).body.quotes).toEqual([]);
  });
});

describe('recusas: nada sai, nada é marcado, nada é gravado', () => {
  const intacto = async (id, conv) => {
    expect(wa.graphPost).not.toHaveBeenCalled();
    expect(await studio(id)).toMatchObject({ status: 'draft', sent_at: null, canal_envio: null });
    expect(await semMensagem(conv)).toBe(true);
  };

  it('orçamento de outra cliente, de outra loja, inexistente ou id torto: 404 igual', async () => {
    const conv = await conversa('lume', novoFone());
    const deOutra = await orcamento('lume', { customer_phone: novoFone() });
    const daOutraLoja = await orcamento('outra', { customer_phone: novoFone() });
    for (const id of [deOutra, daOutraLoja, uuid(), 'abc']) {
      const r = await enviar('lume', conv, { quote_id: id });
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('ORCAMENTO_NAO_ENCONTRADO');
    }
    await intacto(deOutra, conv);
  });

  it('conversa fechada (mais de 24 h)', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone, { aberta: false });
    const id = await orcamento('lume', { customer_phone: fone, ...video() });
    const r = await enviar('lume', conv, { quote_id: id });
    expect(r.body.code).toBe('JANELA_FECHADA');
    expect(mockBaixar).not.toHaveBeenCalled();
    await intacto(id, conv);
    // a lista segue aparecendo (a tela da conversa fechada usa)
    expect((await listar('lume', conv)).body.quotes.map((x) => x.id)).toEqual([id]);
  });

  it('WebM, peça mudada depois do vídeo e vídeo que não é MP4 de verdade', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    for (const [campos, code] of [[video({ video_content_type: 'video/webm' }), 'VIDEO_FORMATO'], [video({ video_gerado_em: emHoras(-5) }), 'VIDEO_REFAZER']]) {
      const id = await orcamento('lume', { customer_phone: fone, ...campos });
      const r = await enviar('lume', conv, { quote_id: id });
      expect([r.status, r.body.code]).toEqual([422, code]);
      await intacto(id, conv);
    }
    mockBaixar.mockResolvedValue(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const id = await orcamento('lume', { customer_phone: fone, ...video() });
    expect((await enviar('lume', conv, { quote_id: id })).body.code).toBe('VIDEO_FORMATO');
    await intacto(id, conv);
  });

  it('vídeo que não vem do armazenamento: 502 com o texto, sem mandar só o texto por conta própria', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone, ...video() });
    mockBaixar.mockResolvedValue(null);
    const r = await enviar('lume', conv, { quote_id: id });
    expect(r.status).toBe(502);
    expect(r.body.error).toBe('Não consegui pegar o vídeo agora. Tente de novo.');
    await intacto(id, conv);
  });

  it('a Meta recusa: 502, orçamento intacto e a vaga volta', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone });
    const antes = await usadas('lume');
    wa.graphPost.mockRejectedValueOnce(Object.assign(new Error('boom'), { meta: { code: 131000 } }));
    const r = await enviar('lume', conv, { quote_id: id });
    expect(r.status).toBe(502);
    expect(await usadas('lume')).toBe(antes);
    expect(await studio(id)).toMatchObject({ status: 'draft', sent_at: null });
    expect(await semMensagem(conv)).toBe(true);
  });

  it('sem folga no mês (980): 409 e nada é tocado', async () => {
    const fone = novoFone();
    const conv = await conversa('outra', fone);
    const id = await orcamento('outra', { customer_phone: fone, ...video() });
    await q(`INSERT INTO wa_respostas_mes (phone_number_id, periodo, company_id, qtd) VALUES ($1, date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')::date, $2, 980)
             ON CONFLICT (phone_number_id, periodo) DO UPDATE SET qtd = 980`, [PN('outra'), ID.outra]);
    const r = await enviar('outra', conv, { quote_id: id });
    expect([r.status, r.body.code]).toEqual([409, 'LIMITE_RESPOSTAS']);
    expect(mockUploads).toHaveLength(0);
    await intacto(id, conv);
  });

  it('o preço mudou entre a prévia e o envio: 409 ORCAMENTO_MUDOU', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone });
    const { conferencia } = (await listar('lume', conv)).body.quotes.find((x) => x.id === id);
    await q('UPDATE studio_quotes SET total = 99 WHERE id = $1', [id]);
    const r = await enviar('lume', conv, { quote_id: id, conferencia });
    expect([r.status, r.body.code]).toEqual([409, 'ORCAMENTO_MUDOU']);
    await intacto(id, conv);
  });

  it('já virou pedido, sem valor ou vencido: 422 com o motivo', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const caso = async (campos) => (await enviar('lume', conv, { quote_id: await orcamento('lume', { customer_phone: fone, ...campos }) })).body.code;
    expect(await caso({ status: 'converted' })).toBe('ORCAMENTO_FECHADO');
    expect(await caso({ total: 0 })).toBe('ORCAMENTO_VAZIO');
    expect(await caso({ status: 'sent', expires_at: emHoras(-30) })).toBe('ORCAMENTO_VENCIDO');
    expect(wa.graphPost).not.toHaveBeenCalled();
  });

  it('aceito pela cliente no mesmo instante: o aceite não volta para enviado', async () => {
    const fone = novoFone();
    const conv = await conversa('lume', fone);
    const id = await orcamento('lume', { customer_phone: fone, status: 'sent', token: `tk2-${fone}`, expires_at: emHoras(48) });
    wa.graphPost.mockImplementationOnce(async () => {
      await q(`UPDATE studio_quotes SET status = 'accepted' WHERE id = $1`, [id]);
      return { messages: [{ id: 'wamid.ACEITO' }] };
    });
    expect((await enviar('lume', conv, { quote_id: id })).status).toBe(200);
    expect((await studio(id)).status).toBe('accepted');
  });
});
