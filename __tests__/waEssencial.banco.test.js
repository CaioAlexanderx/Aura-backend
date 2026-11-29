// ============================================================
// AURA. — WhatsApp no Essencial: 14 dias, fim adormecido, e-mail e eventos
// (migration 478) — Postgres real. services/waEssencial.js + waSaldo.js +
// waOutbox (guarda da loja adormecida e opt-out).
//
// Estes SQLs usam companies.plan (enum plan_type): LOWER(plan) daria 42883. Todo
// teste abaixo que chama conceder/acordar/encerrar roda a consulta de verdade.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
jest.setTimeout(60000);

const ID = {
  dono: uuid(), usou: uuid(), naoUsou: uuid(), zero: uuid(), sobe: uuid(), novo: uuid(),
  subiu: uuid(), addon: uuid(), retry: uuid(), teste: uuid(), testeIn: uuid(), semData: uuid(), acorda: uuid(),
};
const EMPRESAS = Object.keys(ID).filter((k) => k !== 'dono').map((k) => ID[k]);

let pool; let waSaldo; let waEssencial; let waOutbox;
const q = (sql, params) => pool.query(sql, params);

async function limpar() {
  for (const sql of [
    'DELETE FROM audit_log WHERE company_id = ANY($1)',
    'DELETE FROM email_log WHERE company_id = ANY($1)',
    'DELETE FROM hub_messages WHERE company_id = ANY($1)',
    'DELETE FROM hub_conversations WHERE company_id = ANY($1)',
    'DELETE FROM wa_contacts WHERE company_id = ANY($1)',
    'DELETE FROM wa_outbox WHERE company_id = ANY($1)',
    'DELETE FROM wa_templates WHERE company_id = ANY($1)',
    'DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)',
    'DELETE FROM wa_essencial WHERE company_id = ANY($1)',
    'DELETE FROM company_addons WHERE company_id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = $1', [ID.dono]); } catch (_) { /* idem */ }
}

// Conversa com mensagens de entrada e, opcionalmente, saida mandada PELA AURA
// (source_type humano) ou eco do celular (source smb_app).
async function conversa(companyId, telefone, { entrada = 1, pelaAura = 0, eco = 0 } = {}) {
  const c = await q(
    `INSERT INTO hub_conversations (company_id, channel, external_id) VALUES ($1, 'whatsapp', $2) RETURNING id`,
    [companyId, telefone]);
  const id = c.rows[0].id;
  const msg = (direction, author, metadata) => q(
    `INSERT INTO hub_messages (company_id, conversation_id, channel, direction, author, content, metadata)
     VALUES ($1, $2, 'whatsapp', $3, $4, 'oi', $5)`, [companyId, id, direction, author, metadata ? JSON.stringify(metadata) : null]);
  for (let i = 0; i < entrada; i++) await msg('inbound', 'cliente', null);
  for (let i = 0; i < pelaAura; i++) await msg('outbound', 'humano', { source_type: 'humano', sessao: true });
  for (let i = 0; i < eco; i++) await msg('outbound', 'humano', { source: 'smb_app' });
}

const reservar = (companyId, bucket) =>
  waSaldo.reservarAvulso({ companyId, bucket, refKey: `t:${uuid()}` });

const assuntoDoFim = (c) => /Seus 14 dias|termina hoje/.test(c[0].subject);
const emailsDoFim = (enviar) => enviar.mock.calls.filter(assuntoDoFim).map((c) => c[0]);

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  waEssencial = require('../src/services/waEssencial');
  waOutbox = require('../src/services/waOutbox');
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, email_verified) VALUES ($1, $2, 'x', 'Lorena Teste', true)`,
    [ID.dono, `fixture-${ID.dono}@example.test`]);
  // Essencial pago, numero ligado (coexistencia = numero de hoje).
  const loja = (id, nome, { plan = 'essencial', coex = true } = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, wa_phone_number_id, wa_coexistence)
     VALUES ($1, $2, $3, $3, $4, 'active', $5, $6, $7)`, [id, ID.dono, nome, plan, `sub_${id}`, `pn_${id}`, coex]);
  await loja(ID.usou, 'Essencial Usou');
  await loja(ID.naoUsou, 'Essencial Nao Usou');
  await loja(ID.zero, 'Essencial Zero');
  await loja(ID.sobe, 'Essencial Sobe');
  await loja(ID.novo, 'Essencial Numero Novo', { coex: false });
  await q(`UPDATE companies SET wa_phone_display = '5512996145447' WHERE id = $1`, [ID.novo]);
  await loja(ID.subiu, 'Essencial Ja Subiu');
  await loja(ID.addon, 'Essencial Addon Pago');
  await loja(ID.retry, 'Essencial Retry');
  await loja(ID.acorda, 'Essencial Acorda');
  // "usou" foi marcado ainda no teste.
  for (const id of [ID.usou, ID.zero, ID.sobe, ID.novo, ID.subiu, ID.addon, ID.retry, ID.acorda]) {
    await q('INSERT INTO wa_essencial (company_id, usou_em) VALUES ($1, NOW())', [id]);
  }
  // Lojas em TESTE (marcos): uma so com mensagem de entrada, uma com saida pela Aura,
  // e uma sem data de fim (billing trial: fim = created_at + 14 dias).
  const teste = (id, nome, extra = '') => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, wa_phone_number_id ${extra ? ', created_at' : ''})
     VALUES ($1, $2, $3, $3, 'negocio', 'trial', ${extra ? 'NULL' : "NOW() + INTERVAL '5 days'"}, $4 ${extra ? ', NOW() - INTERVAL \'3 days\'' : ''})`,
    [id, ID.dono, nome, `pn_${id}`]);
  await teste(ID.teste, 'Teste So Entrada');
  await teste(ID.testeIn, 'Teste Com Saida');
  await teste(ID.semData, 'Teste Sem Data', 'sem-data');
});

afterAll(async () => { await limpar(); await pool.end(); });

describe('marcos do teste e "usou" = a Aura mandou mensagem', () => {
  test('so mensagem de entrada nao e usar; saida pela Aura e; eco do celular nao conta', async () => {
    await conversa(ID.teste, '5511900000001', { entrada: 3, eco: 2 });
    await conversa(ID.testeIn, '5511900000002', { entrada: 1, pelaAura: 1 });
    await conversa(ID.semData, '5511900000003', { entrada: 1, pelaAura: 1 });
    await waEssencial.marcosDoTeste(pool);
    const usou = async (id) => (await q('SELECT usou_em FROM wa_essencial WHERE company_id = $1', [id])).rows[0];
    expect(await usou(ID.teste)).toBeUndefined();
    expect((await usou(ID.testeIn)).usou_em).not.toBeNull();
    // sem data de fim: created_at + 14 dias ainda no prazo (criada ha 3 dias) = em teste
    expect((await usou(ID.semData)).usou_em).not.toBeNull();
    const ev = await q(`SELECT action FROM audit_log WHERE company_id = $1`, [ID.testeIn]);
    expect(ev.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['wa.teste.ligou', 'wa.teste.usou']));
  });
});

describe('14 dias', () => {
  test('quem usou ganha 50 avisos e 5 novidades; quem nao usou continua fechado', async () => {
    const n = await waEssencial.conceder(pool);
    expect(n).toBeGreaterThanOrEqual(3);
    const s = await waSaldo.getSaldos(ID.usou);
    expect(s.liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
    expect([s.saldos.avisos.total, s.saldos.novidades.total, s.saldos.aurinha.total]).toEqual([50, 5, 0]);
    const nao = await waSaldo.getSaldos(ID.naoUsou);
    expect(nao.liberacao).toMatchObject({ liberado: false, fase: 'fechado' });
    expect(nao.saldos.avisos.total).toBe(0);
  });

  test('conceder duas vezes nao credita duas vezes', async () => {
    await waEssencial.conceder(pool);
    expect((await waSaldo.getSaldos(ID.usou)).saldos.avisos.total).toBe(50);
  });

  test('gasta no grupo bonus14', async () => {
    const r = await reservar(ID.usou, 'avisos');
    expect(r).toMatchObject({ ok: true, fonte: 'boas_vindas' });
    const { rows } = await q(`SELECT grupo FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'consumo'`, [ID.usou]);
    expect(rows[0].grupo).toBe('bonus14');
    expect((await waSaldo.getSaldos(ID.usou)).saldos.avisos.restante).toBe(49);
  });

  test('o evento ganhou14dias e gravado uma vez', async () => {
    const { rows } = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.ganhou14dias'`, [ID.usou]);
    expect(rows[0].n).toBe(1);
  });
});

describe('fim dos 14 dias', () => {
  const depois = new Date(Date.now() + 15 * 86400000);

  test('quem ja subiu para o Negocio ou tem add-on pago NAO adormece', async () => {
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.subiu]);
    await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.addon]);
    const enviar = jest.fn().mockResolvedValue({ id: 'resend-1' });
    await waEssencial.encerrar(pool, { agora: depois, enviar });
    for (const id of [ID.subiu, ID.addon]) {
      const { rows } = await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [id]);
      expect(rows[0].adormecida_em).toBeNull();
    }
    expect(await waEssencial.estaAdormecida(ID.subiu, { db: pool, agora: Date.now() + 1 })).toBe(false);
  });

  test('coexistencia: adormece, conta so conversas respondidas pela Aura e manda o e-mail do numero de hoje', async () => {
    await conversa(ID.usou, '5511999990001', { entrada: 2, pelaAura: 1 });
    await conversa(ID.usou, '5511999990002', { entrada: 1, pelaAura: 2 });
    await conversa(ID.usou, '5511999990003', { entrada: 4, eco: 3 }); // eco do celular: nao conta
    await conversa(ID.usou, '5511999990004', { entrada: 2 });          // so entrada: nao conta
    await reservar(ID.usou, 'avisos'); // 2 avisos no total
    const enviar = jest.fn().mockResolvedValue({ id: 'resend-1' });
    const r = await waEssencial.encerrar(pool, { agora: depois, enviar });
    expect(r.encerradas).toBeGreaterThanOrEqual(1);
    const { rows } = await q('SELECT adormecida_em, email_fim_status FROM wa_essencial WHERE company_id = $1', [ID.usou]);
    expect(rows[0].adormecida_em).not.toBeNull();
    expect(rows[0].email_fim_status).toBe('enviado');
    const msg = emailsDoFim(enviar).find((m) => /conversou/.test(m.text));
    expect(msg).toBeDefined();
    expect(msg.text).toContain('conversou com 2 clientes pela Aura e mandou 2 avisos');
    expect(msg.text).toContain('A partir de hoje, o WhatsApp da loja fica só no seu celular, como era antes.');
    expect(msg.text).toContain('Caio, da Aura');
    expect(msg.text).not.toMatch(/sem conectar de novo|volta na hora|todas as conversas|conversou com 0/i);
    expect(await waEssencial.estaAdormecida(ID.usou, { db: pool, agora: Date.now() + 120000 })).toBe(true);
    // Numero novo: assunto proprio e o numero da conexao formatado na abertura.
    const novo = enviar.mock.calls.map((c) => c[0]).find((m) => m.subject === 'O WhatsApp da loja na Aura termina hoje');
    expect(novo).toBeDefined();
    expect(novo.text).toContain('O número (12) 99614-5447 foi ligado só na Aura, por isso ele não aparece no WhatsApp do celular.');
    // O de numero de hoje continua com o assunto de sempre.
    expect(emailsDoFim(enviar).filter((m) => m.subject === 'Seus 14 dias de WhatsApp na Aura, em números').length).toBeGreaterThanOrEqual(1);
  });

  test('coexistencia sem conversa e sem aviso: adormece e NAO manda e-mail', async () => {
    const { rows } = await q('SELECT adormecida_em, email_fim_status FROM wa_essencial WHERE company_id = $1', [ID.zero]);
    expect(rows[0].adormecida_em).not.toBeNull();
    expect(rows[0].email_fim_status).toBe('sem_numeros');
  });

  test('numero novo (so API): o e-mail sai SEMPRE, mesmo sem conversa, com o aviso de que as mensagens vao parar', async () => {
    const { rows } = await q('SELECT adormecida_em, email_fim_status FROM wa_essencial WHERE company_id = $1', [ID.novo]);
    expect(rows[0].adormecida_em).not.toBeNull();
    expect(rows[0].email_fim_status).toBe('enviado');
    const { rows: log } = await q(`SELECT metadata FROM email_log WHERE company_id = $1 AND tipo = 'wa_essencial_fim'`, [ID.novo]);
    expect(log).toHaveLength(1);
    expect(log[0].metadata.coexistencia).toBe(false);
  });

  test('o texto do numero novo e os zeros somem da frase', () => {
    const novo = waEssencial.emailDoFim({ nome: 'Ana', clientes: 0, avisos: 0, coexistencia: false });
    expect(novo.text).not.toMatch(/Nesses 14 dias|conversou com 0|mandou 0/);
    expect(novo.text).toContain('O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela.');
    expect(novo.text).toContain('deixam de chegar até você');
    const so = waEssencial.emailDoFim({ nome: 'Ana', clientes: 3, avisos: 0 });
    expect(so.text).toContain('Nesses 14 dias você conversou com 3 clientes pela Aura.');
    expect(so.text).not.toMatch(/mandou/);
  });

  test('depois do fim nao ha saldo (a fila nao envia) e a fase e encerrada', async () => {
    const s = await waSaldo.getSaldos(ID.usou, { agora: depois });
    expect(s.liberacao).toMatchObject({ liberado: false, fase: 'encerrado' });
    expect(s.saldos.avisos.total).toBe(0);
    const r = await waSaldo.reservarAvulso({ companyId: ID.usou, bucket: 'avisos', refKey: `fim:${uuid()}`, agora: depois });
    expect(r).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
  });

  test('a fila respeita a loja adormecida, ate a origem FORA_DO_SALDO', async () => {
    waEssencial._limparCache();
    expect(await waOutbox.loadPauseReason(ID.usou)).toBe('LOJA_ADORMECIDA');
    expect(await waOutbox.loadGuardaDaConexao(ID.usou)).toBe('LOJA_ADORMECIDA');
    expect(await waOutbox.loadPauseReason(ID.subiu)).not.toBe('LOJA_ADORMECIDA');
    await q(`INSERT INTO wa_templates (company_id, name, language, status) VALUES ($1, 'parcela_lembrete', 'pt_BR', 'APPROVED')`, [ID.usou]);
    const r = await waOutbox.enqueue({ companyId: ID.usou, toPhone: '5511999990001', kind: 'template', templateName: 'parcela_lembrete', sourceType: 'dojo_mensalidade' });
    expect(r.queued).toBe(false);
    expect(r.status).toBe('skipped');
    expect(r.reason).toBe('PAUSADO');
  });

  test('o webhook adormecido ainda trata o opt-out e descarta o resto', async () => {
    const parar = await waOutbox.registrarOptOutSomente(ID.usou, '5511988880001', 'Parar');
    expect(parar).toMatchObject({ opt_out: true });
    const { rows } = await q(`SELECT opted_out_at FROM wa_contacts WHERE company_id = $1 AND phone = '5511988880001'`, [ID.usou]);
    expect(rows[0].opted_out_at).not.toBeNull();
    expect(await waOutbox.registrarOptOutSomente(ID.usou, '5511988880002', 'oi, tem o produto?')).toBeNull();
    const nada = await q(`SELECT COUNT(*)::int AS n FROM wa_contacts WHERE company_id = $1 AND phone = '5511988880002'`, [ID.usou]);
    expect(nada.rows[0].n).toBe(0);
  });

  test('rodar o fim de novo nao manda outro e-mail', async () => {
    const enviar = jest.fn().mockResolvedValue({ id: 'x' });
    await waEssencial.encerrar(pool, { agora: depois, enviar });
    expect(emailsDoFim(enviar)).toHaveLength(0);
  });

  test('queda no envio: a linha fica pendente e o proximo tick manda (nao perde o e-mail)', async () => {
    await conversa(ID.retry, '5511977770001', { entrada: 1, pelaAura: 1 });
    const cai = jest.fn().mockRejectedValue(new Error('Resend fora'));
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    await waEssencial.encerrar(pool, { agora: depois, enviar: cai });
    erro.mockRestore();
    let { rows } = await q('SELECT adormecida_em, email_fim_status, email_fim_em FROM wa_essencial WHERE company_id = $1', [ID.retry]);
    expect(rows[0].adormecida_em).not.toBeNull();
    expect(rows[0].email_fim_status).toBe('pendente');
    expect(rows[0].email_fim_em).toBeNull();
    const ok = jest.fn().mockResolvedValue({ id: 'resend-2' });
    await waEssencial.encerrar(pool, { agora: depois, enviar: ok });
    expect(emailsDoFim(ok)).toHaveLength(1);
    ({ rows } = await q('SELECT email_fim_status, email_fim_em FROM wa_essencial WHERE company_id = $1', [ID.retry]));
    expect(rows[0].email_fim_status).toBe('enviado');
    expect(rows[0].email_fim_em).not.toBeNull();
  });
});

describe('acordar', () => {
  test('a loja adormecida que assina o Negocio acorda e o evento conta', async () => {
    const depois = new Date(Date.now() + 15 * 86400000);
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.sobe]);
    const n = await waEssencial.acordar(pool, { agora: depois });
    expect(n).toBeGreaterThanOrEqual(1);
    const { rows } = await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [ID.sobe]);
    expect(rows[0].adormecida_em).toBeNull();
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.subiu_negocio'`, [ID.sobe]);
    expect(ev.rows[0].n).toBe(1);
    const s = await waSaldo.getSaldos(ID.sobe, { agora: depois });
    expect(s.saldos.avisos.total).toBe(100);
  });

  test('a loja Essencial adormecida que passa a ter add-on whatsapp_auto pago tambem acorda (sem contar como subida ao Negocio)', async () => {
    const depois = new Date(Date.now() + 15 * 86400000);
    await q(`UPDATE wa_essencial SET adormecida_em = NOW(), email_fim_status = 'sem_numeros' WHERE company_id = $1`, [ID.acorda]);
    await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.acorda]);
    waEssencial._limparCache();
    await waEssencial.acordar(pool, { agora: depois });
    const { rows } = await q('SELECT adormecida_em FROM wa_essencial WHERE company_id = $1', [ID.acorda]);
    expect(rows[0].adormecida_em).toBeNull();
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.subiu_negocio'`, [ID.acorda]);
    expect(ev.rows[0].n).toBe(0);
  });
});
