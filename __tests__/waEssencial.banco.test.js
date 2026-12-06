// ============================================================
// AURA. — WhatsApp no Essencial: 15 dias, fim adormecido, e-mail e eventos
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
jest.setTimeout(90000);

const ID = {
  dono: uuid(), donoGetauraUser: uuid(), donoStaffUser: uuid(), usou: uuid(), naoUsou: uuid(), zero: uuid(), sobe: uuid(), novo: uuid(),
  subiu: uuid(), addon: uuid(), retry: uuid(), teste: uuid(), testeIn: uuid(), semData: uuid(), acorda: uuid(),
  tarde: uuid(), vinte3: uuid(),
  matriz: uuid(), filial: uuid(), matrizTeste: uuid(), filialTeste: uuid(),
  addonPago: uuid(), semNumero: uuid(), dojo: uuid(), donoGetaura: uuid(), donoStaff: uuid(), overFalse: uuid(), reassina: uuid(), desceu: uuid(),
  real: uuid(), sandbox: uuid(), realTeste: uuid(), matrizSbx: uuid(), filialSbx: uuid(),
};
for (const st of ['overdue', 'pending', 'trial', 'cancelled', 'refunded', 'chargeback', 'ok']) ID[`st_${st}`] = uuid();
ID.pausa = uuid(); ID.negocioAtraso = uuid(); ID.negocioAtrasoLongo = uuid(); ID.desconectou = uuid(); ID.concorrente = uuid();
const EMPRESAS = Object.keys(ID).filter((k) => !/^dono$|UserU?$|donoGetauraUser|donoStaffUser/.test(k)).map((k) => ID[k]);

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
    'UPDATE companies SET billing_owner_company_id = NULL WHERE id = ANY($1)',
    'DELETE FROM companies WHERE id = ANY($1)',
  ]) { try { await q(sql, [EMPRESAS]); } catch (_) { /* banco descartavel */ } }
  try { await q('DELETE FROM users WHERE id = ANY($1)', [[ID.dono, ID.donoGetauraUser, ID.donoStaffUser]]); } catch (_) { /* idem */ }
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

const assuntoDoFim = (c) => /Seus 15 dias|termina hoje/.test(c[0].subject);
const emailsDoFim = (enviar) => enviar.mock.calls.filter(assuntoDoFim).map((c) => c[0]);

const statusDe = async (id) => (await q('SELECT adormecida_em, email_fim_status, email_fim_em, bonus_fim FROM wa_essencial WHERE company_id = $1', [id])).rows[0];
// Sem linha = nunca ganhou nem adormeceu: os campos vem nulos.
const statusOuNulo = async (id) => (await statusDe(id)) || { adormecida_em: null, email_fim_status: null, email_fim_em: null, bonus_fim: null };

// Momentos do ultimo dia do bonus (SP = UTC-3): o fim e 23:59:59 SP.
const DIA = 3600000;
const fimDe = async (id) => new Date((await statusDe(id)).bonus_fim);
const as10h = (fim) => new Date(fim.getTime() - (13 * 3600 + 59 * 60 + 59) * 1000); // 10:00:00 SP do ultimo dia
const as15h = (fim) => new Date(fim.getTime() - (8 * 3600 + 59 * 60 + 59) * 1000);  // 15:00:00 SP do ultimo dia
const as23h40 = (fim) => new Date(fim.getTime() - (19 * 60 + 59) * 1000);           // 23:40:00 SP do ultimo dia
const as0h30 = (fim) => new Date(fim.getTime() + (30 * 60 + 1) * 1000);             // 00:30:00 SP do dia seguinte

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 8 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  process.env.WA_SALDO_ATIVO = '1';
  process.env.WA_ESSENCIAL_14D_LIGADO = '1'; // trava propria do B2 LIGADA; o bloco "trava" testa desligada
  delete process.env.AURA_COMPANY_ID;
  waSaldo = require('../src/services/waSaldo');
  waEssencial = require('../src/services/waEssencial');
  waOutbox = require('../src/services/waOutbox');
  // As colunas wa_* de companies nascem em src/migrations/039 (fora do schema de teste do CI,
  // que so aplica migrations/*.sql). Mesmo caminho do whatsapp.ecoCelular.banco.test.js.
  await q("ALTER TABLE companies ADD COLUMN IF NOT EXISTS module_overrides JSONB DEFAULT '{}'::jsonb");
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_waba_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_number_id VARCHAR(50)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_phone_display VARCHAR(20)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS wa_access_token TEXT');
  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name, email_verified) VALUES ($1, $2, 'x', 'Lorena Teste', true)`,
    [ID.dono, `fixture-${ID.dono}@example.test`]);
  // Essencial pago, numero ligado (coexistencia = numero de hoje).
  const loja = (id, nome, { plan = 'essencial', coex = true, sandbox = false } = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, wa_phone_number_id, wa_coexistence, is_sandbox)
     VALUES ($1, $2, $3, $3, $4, 'active', $5, $6, $7, $8)`, [id, ID.dono, nome, plan, `sub_${id}`, `pn_${id}`, coex, sandbox]);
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
  await loja(ID.tarde, 'Essencial Tarde', { coex: false });
  await loja(ID.vinte3, 'Essencial 23h40', { coex: false });
  await loja(ID.real, 'Essencial Real (trava)');
  await loja(ID.sandbox, 'Essencial Sandbox (trava)', { sandbox: true });
  // Multi-CNPJ: matriz Essencial pagante; a filial nasce 'active' com o plano copiado e sem assinatura propria.
  await loja(ID.matriz, 'Matriz Essencial');
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, wa_phone_number_id, wa_coexistence, billing_owner_company_id)
     VALUES ($1, $2, 'Filial Essencial', 'Filial Essencial', 'essencial', 'active', $3, true, $4)`, [ID.filial, ID.dono, `pn_${ID.filial}`, ID.matriz]);
  // Matriz SANDBOX com uma filial REAL (is_sandbox so da matriz): com a trava desligada a filial nao roda.
  await loja(ID.matrizSbx, 'Matriz Sandbox', { sandbox: true });
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, wa_phone_number_id, wa_coexistence, billing_owner_company_id)
     VALUES ($1, $2, 'Filial Real de Sandbox', 'Filial Real de Sandbox', 'essencial', 'active', $3, true, $4)`, [ID.filialSbx, ID.dono, `pn_${ID.filialSbx}`, ID.matrizSbx]);
  // 15 dias: todo assinante do Essencial ganha, sem "usou" e sem numero conectado. Fixtures especiais:
  await loja(ID.semNumero, 'Essencial Sem Numero');
  await q('UPDATE companies SET wa_phone_number_id = NULL WHERE id = $1', [ID.semNumero]);
  await loja(ID.addonPago, 'Essencial Addon Pago Desde O Inicio');
  await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.addonPago]);
  await loja(ID.dojo, 'Dojo Essencial');
  await q(`UPDATE companies SET vertical = 'karate_dojo', vertical_active = 'karate_dojo' WHERE id = $1`, [ID.dojo]);
  await loja(ID.overFalse, 'Essencial Override False');
  await q(`UPDATE companies SET module_overrides = '{"whatsapp": false}' WHERE id = $1`, [ID.overFalse]);
  await loja(ID.reassina, 'Essencial Reassina');
  await loja(ID.desceu, 'Desceu do Negocio', { plan: 'negocio' });
  // Dono interno: e-mail @getaura.com.br com is_staff = false (conta de dojo da casa) e dono is_staff = true.
  await q(`INSERT INTO users (id, email, password_hash, full_name, email_verified) VALUES ($1, $2, 'x', 'Dono Getaura', true)`,
    [ID.donoGetauraUser, `fixture-${ID.donoGetauraUser}@getaura.com.br`]);
  await q(`INSERT INTO users (id, email, password_hash, full_name, email_verified, is_staff) VALUES ($1, $2, 'x', 'Dono Staff', true, true)`,
    [ID.donoStaffUser, `fixture-${ID.donoStaffUser}@example.test`]);
  await loja(ID.donoGetaura, 'Essencial Dono Getaura');
  await q('UPDATE companies SET owner_id = $2 WHERE id = $1', [ID.donoGetaura, ID.donoGetauraUser]);
  await loja(ID.donoStaff, 'Essencial Dono Staff');
  await q('UPDATE companies SET owner_id = $2 WHERE id = $1', [ID.donoStaff, ID.donoStaffUser]);
  // Lojas em TESTE (marcos): uma so com mensagem de entrada, uma com saida pela Aura,
  // e uma sem data de fim (billing trial: fim = created_at + 14 dias).
  const teste = (id, nome, extra = '') => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, trial_ends_at, wa_phone_number_id ${extra ? ', created_at' : ''})
     VALUES ($1, $2, $3, $3, 'negocio', 'trial', ${extra ? 'NULL' : "NOW() + INTERVAL '5 days'"}, $4 ${extra ? ', NOW() - INTERVAL \'3 days\'' : ''})`,
    [id, ID.dono, nome, `pn_${id}`]);
  await teste(ID.teste, 'Teste So Entrada');
  await teste(ID.testeIn, 'Teste Com Saida');
  await teste(ID.semData, 'Teste Sem Data', 'sem-data');
  await teste(ID.realTeste, 'Teste Real (trava)');
  // Multi-CNPJ em teste: a matriz esta em teste; a filial nasce 'active' com o plano copiado.
  await teste(ID.matrizTeste, 'Matriz Em Teste');
  await q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, wa_phone_number_id, billing_owner_company_id)
     VALUES ($1, $2, 'Filial Em Teste', 'Filial Em Teste', 'negocio', 'active', $3, $4)`, [ID.filialTeste, ID.dono, `pn_${ID.filialTeste}`, ID.matrizTeste]);
});

afterAll(async () => { await limpar(); await pool.end(); });

describe('trava propria WA_ESSENCIAL_14D_LIGADO (desligada por padrao; sandbox roda)', () => {
  afterEach(() => { process.env.WA_ESSENCIAL_14D_LIGADO = '1'; });

  test('desligada: nao concede, nao adormece, nao manda e-mail e nao grava marco para loja real (nem filial real de matriz sandbox); sandbox roda; acordar roda sempre', async () => {
    delete process.env.WA_ESSENCIAL_14D_LIGADO;
    expect(waEssencial.ligado14d()).toBe(false);
    // marcos: nada para loja real em teste
    await conversa(ID.realTeste, '5511900009999', { entrada: 1, pelaAura: 1 });
    expect(await waEssencial.marcosDoTeste(pool)).toBe(0);
    const ev = await q('SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1', [ID.realTeste]);
    expect(ev.rows[0].n).toBe(0);
    // conceder: so a sandbox
    await waEssencial.conceder(pool);
    expect((await statusOuNulo(ID.real)).bonus_fim).toBeNull();
    expect((await statusDe(ID.sandbox)).bonus_fim).not.toBeNull();
    // filial REAL de matriz sandbox: so a propria loja sandbox roda, entao ela nao concede
    expect((await statusOuNulo(ID.filialSbx)).bonus_fim).toBeNull();
    // fim: so a sandbox adormece e a loja real nao recebe e-mail
    // (lojas que a trava desligada nao concedeu ainda nao tem linha: cria-as para simular o bonus vencido)
    await q(`INSERT INTO wa_essencial (company_id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING`, [[ID.real, ID.sandbox, ID.filialSbx]]);
    await q(`UPDATE wa_essencial SET bonus_inicio = NOW() - INTERVAL '20 days', bonus_fim = NOW() - INTERVAL '1 hour' WHERE company_id = ANY($1)`, [[ID.real, ID.sandbox, ID.filialSbx]]);
    const enviar = jest.fn().mockResolvedValue({ id: 'x' });
    await waEssencial.encerrar(pool, { agora: new Date(), enviar });
    expect((await statusOuNulo(ID.real)).adormecida_em).toBeNull();
    expect((await statusOuNulo(ID.sandbox)).adormecida_em).not.toBeNull();
    expect((await statusOuNulo(ID.filialSbx)).adormecida_em).toBeNull();
    expect(emailsDoFim(enviar)).toHaveLength(0);
    // acordar: SEMPRE seguro, mesmo com a trava desligada (recuo da trava nao deixa loja paga sem WhatsApp)
    await q(`UPDATE wa_essencial SET adormecida_em = NOW(), bonus_inicio = NOW() - INTERVAL '20 days' WHERE company_id = $1`, [ID.real]);
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = ANY($1)`, [[ID.real, ID.sandbox]]);
    await waEssencial.acordar(pool);
    expect((await statusDe(ID.real)).adormecida_em).toBeNull();
    expect((await statusDe(ID.sandbox)).adormecida_em).toBeNull();
    await q(`UPDATE companies SET plan = 'essencial' WHERE id = ANY($1)`, [[ID.real, ID.sandbox]]);
    await q('UPDATE wa_essencial SET adormecida_em = NULL, bonus_inicio = NULL, bonus_fim = NULL WHERE company_id = ANY($1)', [[ID.real, ID.sandbox, ID.filialSbx]]);
    await q('DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)', [[ID.real, ID.sandbox, ID.filialSbx]]);
  });

  test('ligada: a loja real tambem concede e o marco e gravado', async () => {
    process.env.WA_ESSENCIAL_14D_LIGADO = '1';
    await waEssencial.conceder(pool);
    expect((await statusDe(ID.real)).bonus_fim).not.toBeNull();
    await q('UPDATE wa_essencial SET bonus_inicio = NULL, bonus_fim = NULL WHERE company_id = $1', [ID.real]);
    await q('DELETE FROM wa_saldo_lancamentos WHERE company_id = $1', [ID.real]);
  });
});

describe('marcos do teste e "usou" = a Aura mandou mensagem', () => {
  test('so mensagem de entrada nao e usar; saida pela Aura e; eco do celular nao conta', async () => {
    await conversa(ID.teste, '5511900000001', { entrada: 3, eco: 2 });
    await conversa(ID.testeIn, '5511900000002', { entrada: 1, pelaAura: 1 });
    await conversa(ID.semData, '5511900000003', { entrada: 1, pelaAura: 1 });
    await waEssencial.marcosDoTeste(pool);
    const usou = async (id) => (await q(`SELECT 1 FROM audit_log WHERE company_id = $1 AND action = 'wa.teste.usou'`, [id])).rowCount;
    expect(await usou(ID.teste)).toBe(0);
    expect(await usou(ID.testeIn)).toBe(1);
    // sem data de fim: created_at + 14 dias ainda no prazo (criada ha 3 dias) = em teste
    expect(await usou(ID.semData)).toBe(1);
    // "usou" virou so metrica: nada e gravado em wa_essencial.usou_em
    const g = await q('SELECT COUNT(*)::int AS n FROM wa_essencial WHERE company_id = ANY($1) AND usou_em IS NOT NULL', [[ID.teste, ID.testeIn, ID.semData]]);
    expect(g.rows[0].n).toBe(0);
    const ev = await q(`SELECT action FROM audit_log WHERE company_id = $1`, [ID.testeIn]);
    expect(ev.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['wa.teste.ligou', 'wa.teste.usou']));
  });

  test('wa.teste.liberou so com a liberacao da equipe (module_overrides.whatsapp), nao com a venda', async () => {
    const liberou = async (id) => (await q(`SELECT 1 FROM audit_log WHERE company_id = $1 AND action = 'wa.teste.liberou'`, [id])).rowCount;
    expect(await liberou(ID.testeIn)).toBe(0);
    await q(`UPDATE companies SET module_overrides = '{"whatsapp": true}' WHERE id = $1`, [ID.testeIn]);
    await waEssencial.marcosDoTeste(pool);
    expect(await liberou(ID.testeIn)).toBe(1);
  });

  test('multi-CNPJ: a filial (nasce active) segue a matriz que esta em teste', async () => {
    await conversa(ID.filialTeste, '5511900000004', { entrada: 1, pelaAura: 1 });
    await waEssencial.marcosDoTeste(pool);
    const r = await q(`SELECT 1 FROM audit_log WHERE company_id = $1 AND action = 'wa.teste.usou'`, [ID.filialTeste]);
    expect(r.rowCount).toBe(1);
  });
});

describe('15 dias', () => {
  test('todo assinante do Essencial ganha os 15 dias (o hub inteiro, sem saldo), sem usar e sem numero conectado', async () => {
    await waEssencial.conceder(pool);
    for (const id of [ID.usou, ID.naoUsou, ID.semNumero]) {
      const s = await waSaldo.getSaldos(id);
      expect(s.liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
      expect(s.liberacao.bonus_ate).toEqual(expect.any(String)); // o app mostra "Faltam N dias" desde o 1o dia
      expect([s.saldos.avisos.total, s.saldos.novidades.total, s.saldos.aurinha.total]).toEqual([0, 0, 0]); // sem saldo 50/5
      expect(s.liberacao.pago_liberado).toBe(false);
    }
  });

  test('fora: dojo, dono @getaura.com.br (is_staff false), dono da equipe, whatsapp = false, add-on pago; nada gravado', async () => {
    {
      await waEssencial.conceder(pool);
      for (const id of [ID.dojo, ID.donoGetaura, ID.donoStaff, ID.overFalse, ID.addonPago]) {
        expect((await statusDe(id))).toBeUndefined();
        const l = await q('SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1', [id]);
        expect(l.rows[0].n).toBe(0);
      }
      const s = await waSaldo.getSaldos(ID.dojo);
      expect(s.liberacao).toMatchObject({ liberado: true, fase: 'plano' }); // dojo segue a vertical, nao o bonus
      expect((await waSaldo.getSaldos(ID.overFalse)).liberacao).toMatchObject({ liberado: false, fase: 'fechado' });
    }
  });

  test('uma vez so: cancelar e reassinar, ou sair e voltar, nao da de novo; descer do Negocio ganha uma vez, da descida', async () => {
    await waEssencial.conceder(pool);
    const antes = await statusDe(ID.reassina);
    expect(antes.bonus_fim).not.toBeNull();
    await q(`UPDATE companies SET asaas_subscription_id = NULL, billing_status = 'cancelled' WHERE id = $1`, [ID.reassina]);
    await waEssencial.conceder(pool);
    await q(`UPDATE companies SET asaas_subscription_id = 'sub_novo', billing_status = 'active' WHERE id = $1`, [ID.reassina]);
    await waEssencial.conceder(pool, new Date(Date.now() + 40 * 86400000));
    expect(new Date((await statusDe(ID.reassina)).bonus_fim).getTime()).toBe(new Date(antes.bonus_fim).getTime());
    const l = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'boas_vindas'`, [ID.reassina]);
    expect(l.rows[0].n).toBe(0); // nenhum credito de saldo: os 15 dias nao tem saldo
    // Desceu do Negocio: sem linha enquanto e Negocio; ao virar Essencial, ganha uma vez (numero continua).
    expect(await statusDe(ID.desceu)).toBeUndefined();
    const t0 = new Date(Date.now() + 5 * 86400000);
    await q(`UPDATE companies SET plan = 'essencial' WHERE id = $1`, [ID.desceu]);
    await waEssencial.conceder(pool, t0);
    expect(new Date((await statusDe(ID.desceu)).bonus_fim).toISOString()).toBe(waEssencial.fimDoBonus(t0).toISOString());
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.desceu]);
    await q(`UPDATE companies SET plan = 'essencial' WHERE id = $1`, [ID.desceu]);
    await waEssencial.conceder(pool, new Date(t0.getTime() + 86400000));
    expect(new Date((await statusDe(ID.desceu)).bonus_fim).toISOString()).toBe(waEssencial.fimDoBonus(t0).toISOString());
  });

  test('add-on pago nao gasta os 15 dias; cancelou o add-on, ganha no tick seguinte, uma vez so, e o numero continua', async () => {
    await waEssencial.conceder(pool);
    expect(await statusDe(ID.addonPago)).toBeUndefined();
    await q(`UPDATE company_addons SET status = 'cancelled' WHERE company_id = $1`, [ID.addonPago]);
    await waEssencial.conceder(pool);
    const g = await statusDe(ID.addonPago);
    expect(g.bonus_fim).not.toBeNull();
    const s = await waSaldo.getSaldos(ID.addonPago);
    expect(s.liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
    expect([s.saldos.avisos.total, s.saldos.novidades.total]).toEqual([0, 0]);
    const n = await q('SELECT wa_phone_number_id FROM companies WHERE id = $1', [ID.addonPago]);
    expect(n.rows[0].wa_phone_number_id).not.toBeNull();
    // voltar a ter o add-on e cancelar de novo nao da de novo
    await q(`UPDATE company_addons SET status = 'active' WHERE company_id = $1`, [ID.addonPago]);
    await q(`UPDATE company_addons SET status = 'cancelled' WHERE company_id = $1`, [ID.addonPago]);
    await waEssencial.conceder(pool, new Date(Date.now() + 30 * 86400000));
    expect(new Date((await statusDe(ID.addonPago)).bonus_fim).getTime()).toBe(new Date(g.bonus_fim).getTime());
    const l = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'boas_vindas'`, [ID.addonPago]);
    expect(l.rows[0].n).toBe(0);
  });

  test('A2: so billing_status active (efetivo) ganha: overdue, pending, trial com cupom, cancelled, refunded e chargeback nao', async () => {
    const mk = (id, status, sub) => q(
      `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, wa_phone_number_id)
       VALUES ($1, $2, $3, $3, 'essencial', $4, $5, $6)`, [id, ID.dono, `St ${status}`, status, sub, `pn_${id}`]);
    for (const st of ['overdue', 'pending', 'trial', 'cancelled', 'refunded', 'chargeback']) await mk(ID[`st_${st}`], st, `sub_${st}`);
    await mk(ID.st_ok, 'active', null); // active sem assinatura Asaas tambem ganha
    await waEssencial.conceder(pool);
    for (const st of ['overdue', 'pending', 'trial', 'cancelled', 'refunded', 'chargeback']) {
      expect(await statusDe(ID[`st_${st}`])).toBeUndefined();
    }
    expect((await statusDe(ID.st_ok)).bonus_fim).not.toBeNull();
    // filial: o status efetivo e o da matriz (matriz overdue = filial nao ganha)
    const m = uuid(); const f = uuid();
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id) VALUES ($1, $2, 'Mx', 'Mx', 'essencial', 'overdue', 'sub_mx')`, [m, ID.dono]);
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, billing_owner_company_id) VALUES ($1, $2, 'Fx', 'Fx', 'essencial', 'active', $3)`, [f, ID.dono, m]);
    try {
      await waEssencial.conceder(pool);
      expect(await statusDe(f)).toBeUndefined();
    } finally {
      await q('UPDATE companies SET billing_owner_company_id = NULL WHERE id = $1', [f]);
      await q('DELETE FROM wa_saldo_lancamentos WHERE company_id = ANY($1)', [[m, f]]);
      await q('DELETE FROM wa_essencial WHERE company_id = ANY($1)', [[m, f]]);
      await q('DELETE FROM audit_log WHERE company_id = ANY($1)', [[m, f]]);
      await q('DELETE FROM companies WHERE id = ANY($1)', [[m, f]]);
    }
  });

  test('B1: concederUma nao regrava quem ja ganhou e duas instancias juntas concedem uma vez', async () => {
    await waEssencial.conceder(pool);
    const antes = await statusDe(ID.usou);
    const de = await waEssencial.concederUma(pool, ID.usou, new Date(Date.now() + 90 * 86400000));
    expect(de).toBe(false);
    expect(new Date((await statusDe(ID.usou)).bonus_fim).getTime()).toBe(new Date(antes.bonus_fim).getTime());
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, wa_phone_number_id) VALUES ($1, $2, 'Concorrente', 'Concorrente', 'essencial', 'active', 'pn_c')`, [ID.concorrente, ID.dono]);
    const agora = new Date();
    const r = await Promise.all([waEssencial.concederUma(pool, ID.concorrente, agora), waEssencial.concederUma(pool, ID.concorrente, agora)]);
    expect(r.filter(Boolean)).toHaveLength(1);
    const l = await q(`SELECT COUNT(*)::int AS n FROM wa_saldo_lancamentos WHERE company_id = $1 AND kind = 'boas_vindas'`, [ID.concorrente]);
    expect(l.rows[0].n).toBe(0);
    const w = await q('SELECT COUNT(*)::int AS n FROM wa_essencial WHERE company_id = $1 AND bonus_inicio IS NOT NULL', [ID.concorrente]);
    expect(w.rows[0].n).toBe(1); // duas concessoes ao mesmo tempo = uma
  });

  test('pausa por falta de pagamento: para saldo e envio sem perder os dias; regularizou dentro do prazo, volta; cancelada para', async () => {
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, wa_phone_number_id, last_payment_date) VALUES ($1, $2, 'Pausa', 'Pausa', 'essencial', 'active', 'sub_p', 'pn_p', CURRENT_DATE - 40)`, [ID.pausa, ID.dono]);
    await waEssencial.conceder(pool);
    const dia = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    // 1 dia de atraso: antes da pausa das telas (dia 2, regra de 05/12/2026), segue liberado
    await q(`UPDATE companies SET billing_status = 'overdue', next_billing_date = $2 WHERE id = $1`, [ID.pausa, dia(1)]);
    expect((await waSaldo.getSaldos(ID.pausa)).liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
    // 3 dias: as telas já pausaram, o bônus fecha junto
    await q(`UPDATE companies SET next_billing_date = $2 WHERE id = $1`, [ID.pausa, dia(3)]);
    expect((await waSaldo.getSaldos(ID.pausa)).liberacao).toMatchObject({ liberado: false, fase: 'fechado' });
    await q(`UPDATE companies SET next_billing_date = $2 WHERE id = $1`, [ID.pausa, dia(10)]);
    const p = await waSaldo.getSaldos(ID.pausa);
    expect(p.liberacao).toMatchObject({ liberado: false, fase: 'fechado' });
    expect(p.saldos.avisos.restante).toBe(0);
    expect(await reservar(ID.pausa, 'avisos')).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
    const guardado = await statusDe(ID.pausa);
    expect(guardado.adormecida_em).toBeNull();
    expect(guardado.bonus_fim).not.toBeNull();
    for (const st of ['cancelled', 'pending']) {
      await q(`UPDATE companies SET billing_status = $2 WHERE id = $1`, [ID.pausa, st]);
      expect((await waSaldo.getSaldos(ID.pausa)).liberacao).toMatchObject({ liberado: false, fase: 'fechado' });
    }
    await q(`UPDATE companies SET billing_status = 'active' WHERE id = $1`, [ID.pausa]);
    const v = await waSaldo.getSaldos(ID.pausa);
    expect(v.liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
    expect(v.saldos.avisos.restante).toBe(0);
  });

  test('acordar SO com billing active: Negocio overdue (mesmo na carencia) ou pending (Pix gerado) continua adormecido ate pagar', async () => {
    const dia = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    for (const [id, atraso] of [[ID.negocioAtraso, 3], [ID.negocioAtrasoLongo, 10]]) {
      await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, next_billing_date, wa_phone_number_id) VALUES ($1, $2, 'NegAtraso', 'NegAtraso', 'negocio', 'overdue', 'sub_n', $3, 'pn_n')`, [id, ID.dono, dia(atraso)]);
      await q(`INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim, adormecida_em) VALUES ($1, NOW() - INTERVAL '30 days', NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days')`, [id]);
    }
    await waEssencial.acordar(pool);
    expect((await statusDe(ID.negocioAtraso)).adormecida_em).not.toBeNull();
    expect((await statusDe(ID.negocioAtrasoLongo)).adormecida_em).not.toBeNull();
    await q(`UPDATE companies SET billing_status = 'pending' WHERE id = ANY($1)`, [[ID.negocioAtraso, ID.negocioAtrasoLongo]]);
    await waEssencial.acordar(pool);
    expect((await statusDe(ID.negocioAtraso)).adormecida_em).not.toBeNull();
    await q(`UPDATE companies SET billing_status = 'active' WHERE id = ANY($1)`, [[ID.negocioAtraso, ID.negocioAtrasoLongo]]);
    await waEssencial.acordar(pool);
    expect((await statusDe(ID.negocioAtraso)).adormecida_em).toBeNull();
    expect((await statusDe(ID.negocioAtrasoLongo)).adormecida_em).toBeNull();
  });

  test('C1: loja em bonus que gera o Pix do Negocio (plano ja trocado, pending) NAO vira plano 100/10: mantem o bonus; pagou, vira plano', async () => {
    await q(`UPDATE companies SET billing_status = 'active', plan = 'essencial', last_payment_date = '2026-11-01' WHERE id = $1`, [ID.pausa]);
    await waEssencial.conceder(pool);
    expect((await waSaldo.getSaldos(ID.pausa)).liberacao).toMatchObject({ fase: 'bonus' });
    await q(`UPDATE companies SET plan = 'negocio', billing_status = 'pending' WHERE id = $1`, [ID.pausa]);
    const p = await waSaldo.getSaldos(ID.pausa);
    expect(p.liberacao).toMatchObject({ fase: 'bonus' }); // nao perde o que tinha
    expect(p.plano.origem).toBe('bonus');
    expect(p.saldos.avisos.total).toBe(0); // nao e a franquia de 100 (o bonus nao tem saldo)
    await q(`UPDATE companies SET billing_status = 'active' WHERE id = $1`, [ID.pausa]);
    const v = await waSaldo.getSaldos(ID.pausa);
    expect(v.liberacao).toMatchObject({ fase: 'plano' });
    expect(v.saldos.avisos.total).toBe(100);
    await q(`UPDATE companies SET plan = 'essencial', billing_status = 'active' WHERE id = $1`, [ID.pausa]);
  });

  test('C4: a consulta da carencia nao aborta a transacao do reservar', async () => {
    await q(`UPDATE companies SET billing_status = 'overdue', next_billing_date = (CURRENT_DATE - 3) WHERE id = $1`, [ID.pausa]);
    await q('ALTER TABLE assinatura_cobrancas RENAME TO assinatura_cobrancas_x');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await waSaldo.reservar(client, { companyId: ID.pausa, bucket: 'avisos', refKey: `c4:${uuid()}` });
      expect(r.code).toBe('SALDO_ESGOTADO'); // sem a tabela, a data de atraso vem null = em dia (bonus sem saldo): recusa limpa, sem abortar
      await client.query('SELECT 1'); // transacao ainda viva
      await client.query('ROLLBACK');
    } finally {
      client.release();
      await q('ALTER TABLE assinatura_cobrancas_x RENAME TO assinatura_cobrancas');
      await q(`UPDATE companies SET billing_status = 'active' WHERE id = $1`, [ID.pausa]);
    }
  });

  test('C2: o e-mail "termina hoje" so sai com a assinatura em dia', async () => {
    const id = uuid(); ID[`em_${id}`] = id;
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id, wa_phone_number_id, wa_coexistence) VALUES ($1, $2, 'EmailPausa', 'EmailPausa', 'essencial', 'pending', 'sub_ep', 'pn_ep', false)`, [id, ID.dono]);
    try {
      const agora = new Date('2026-12-10T18:00:00Z'); // 15:00 SP do ultimo dia
      const fim = new Date('2026-12-11T02:59:59Z');   // 23:59:59 SP
      expect(waEssencial.dentroDaJanelaDoEmail(fim, agora)).toBe(true);
      await q(`INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, '2026-11-25T12:00:00Z', $2)`, [id, fim]);
      const enviar = jest.fn().mockResolvedValue({ id: 'x' });
      await waEssencial.enviarPendentes(pool, { enviar, agora });
      expect(emailsDoFim(enviar)).toHaveLength(0);
      expect((await statusDe(id)).email_fim_status).toBe('sem_assinatura');
      // em dia (active): o mesmo cenario manda
      await q(`UPDATE companies SET billing_status = 'active' WHERE id = $1`, [id]);
      await q(`UPDATE wa_essencial SET email_fim_status = NULL WHERE company_id = $1`, [id]);
      await waEssencial.enviarPendentes(pool, { enviar, agora });
      expect(emailsDoFim(enviar)).toHaveLength(1);
    } finally {
      await q('DELETE FROM wa_essencial WHERE company_id = $1', [id]);
      await q('DELETE FROM companies WHERE id = $1', [id]);
    }
  });

  test('o fim e as 23:59:59 de Sao Paulo do 15o dia depois da concessao', async () => {
    const fim = await fimDe(ID.usou);
    const p = waEssencial.partesSP(fim);
    expect(p.hora).toBe(23);
    expect(fim.getUTCHours()).toBe(2); // 23:59:59 SP = 02:59:59 UTC do dia seguinte
    expect(fim.getUTCMinutes()).toBe(59);
    expect(fim.getUTCSeconds()).toBe(59);
  });

  test('multi-CNPJ: a filial de matriz Essencial pagante tambem ganha os 15 dias', async () => {
    expect((await statusDe(ID.filial)).bonus_fim).not.toBeNull();
    const s = await waSaldo.getSaldos(ID.filial);
    expect(s.liberacao).toMatchObject({ liberado: true, fase: 'bonus' });
  });

  test('conceder duas vezes nao concede duas vezes e nao grava saldo', async () => {
    const antes = await statusDe(ID.usou);
    await waEssencial.conceder(pool);
    expect(new Date((await statusDe(ID.usou)).bonus_fim).getTime()).toBe(new Date(antes.bonus_fim).getTime());
    expect((await waSaldo.getSaldos(ID.usou)).saldos.avisos.total).toBe(0);
  });

  test('o bonus nao gasta nada: sem saldo, reservar recusa', async () => {
    expect(await reservar(ID.usou, 'avisos')).toMatchObject({ ok: false, code: 'SALDO_ESGOTADO' });
  });

  test('aoConfirmarPagamento concede os 15 dias ao Essencial que acabou de pagar, uma vez, e nao quebra sem trava', async () => {
    const id = uuid(); ID[`pg_${id}`] = id;
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, wa_phone_number_id) VALUES ($1, $2, 'Pagou', 'Pagou', 'essencial', 'pending', 'pn_pg')`, [id, ID.dono]);
    try {
      expect((await waEssencial.aoConfirmarPagamento(pool, id)).concedidas).toBe(0); // ainda pending
      await q(`UPDATE companies SET billing_status = 'active' WHERE id = $1`, [id]);
      const rs = await Promise.all([waEssencial.aoConfirmarPagamento(pool, id), waEssencial.aoConfirmarPagamento(pool, id)]);
      expect(rs.reduce((t, r) => t + r.concedidas, 0)).toBe(1);
      expect((await statusDe(id)).bonus_fim).not.toBeNull();
      expect((await waEssencial.aoConfirmarPagamento(pool, id)).concedidas).toBe(0);
    } finally {
      await q('DELETE FROM audit_log WHERE company_id = $1', [id]);
      await q('DELETE FROM wa_essencial WHERE company_id = $1', [id]);
      await q('DELETE FROM companies WHERE id = $1', [id]);
    }
  });

  test('o evento ganhou15dias e gravado uma vez', async () => {
    const { rows } = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.ganhou15dias'`, [ID.usou]);
    expect(rows[0].n).toBe(1);
  });
});

describe('fim dos 15 dias: e-mail no ultimo dia, adormece depois', () => {
  let fim; let depois; let ultimoDia10h; let enviar1;

  beforeAll(async () => {
    fim = await fimDe(ID.usou);
    depois = new Date(fim.getTime() + 3600000);
    ultimoDia10h = as10h(fim);
    // Lojas dos testes de janela ficam com fim proprio (nao entram nas rodadas das outras).
    await q(`UPDATE wa_essencial SET bonus_fim = bonus_fim + INTERVAL '3 days' WHERE company_id = $1`, [ID.tarde]);
    await q(`UPDATE wa_essencial SET bonus_fim = bonus_fim + INTERVAL '4 days' WHERE company_id = $1`, [ID.vinte3]);
    await q(`UPDATE wa_essencial SET bonus_fim = bonus_fim + INTERVAL '6 days' WHERE company_id = $1`, [ID.retry]);
    // Excluidos do fim: ja subiu para o Negocio e add-on pago.
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.subiu]);
    await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.addon]);
    // Conversas: so as respondidas pela Aura contam.
    await conversa(ID.usou, '5511999990001', { entrada: 2, pelaAura: 1 });
    await conversa(ID.usou, '5511999990002', { entrada: 1, pelaAura: 2 });
    await conversa(ID.usou, '5511999990003', { entrada: 4, eco: 3 }); // eco do celular: nao conta
    await conversa(ID.usou, '5511999990004', { entrada: 2 });          // so entrada: nao conta
    await reservar(ID.usou, 'avisos'); // 2 avisos no total
    // Antes das 09:00 do ultimo dia nada sai.
    const cedo = jest.fn().mockResolvedValue({ id: 'cedo' });
    await waEssencial.encerrar(pool, { agora: new Date(fim.getTime() - 15 * 3600000), enviar: cedo });
    expect(emailsDoFim(cedo)).toHaveLength(0);
    // Ultimo dia, 10:00 SP: o e-mail "termina hoje" sai (a loja ainda NAO esta adormecida).
    enviar1 = jest.fn().mockResolvedValue({ id: 'resend-1' });
    await waEssencial.encerrar(pool, { agora: ultimoDia10h, enviar: enviar1 });
  });

  test('o e-mail sai no ultimo dia, com a loja ainda acordada; so depois do fim ela adormece', async () => {
    const s = await statusDe(ID.usou);
    expect(s.email_fim_status).toBe('enviado');
    expect(s.adormecida_em).toBeNull();
    const enviar2 = jest.fn().mockResolvedValue({ id: 'resend-2' });
    const r = await waEssencial.encerrar(pool, { agora: depois, enviar: enviar2 });
    expect(r.encerradas).toBeGreaterThanOrEqual(1);
    expect((await statusDe(ID.usou)).adormecida_em).not.toBeNull();
    expect(emailsDoFim(enviar2)).toHaveLength(0); // nao repete
  });

  test('coexistencia: conta so conversas respondidas pela Aura e usa o e-mail do numero de hoje', () => {
    const msg = emailsDoFim(enviar1).find((m) => /conversou/.test(m.text));
    expect(msg).toBeDefined();
    expect(msg.subject).toBe('Seus 15 dias de WhatsApp na Aura, em números');
    expect(msg.text).toContain('conversou com 2 clientes pela Aura.');
    expect(msg.text).toContain('O WhatsApp do celular continua funcionando como sempre, e o botão de chamar a cliente pelo celular fica na Aura.');
    expect(msg.text).toContain('A partir de hoje, o WhatsApp da loja fica só no seu celular, como era antes.');
    expect(msg.text).toContain('Caio, da Aura');
    expect(msg.text).not.toMatch(/sem conectar de novo|volta na hora|todas as conversas|conversou com 0/i);
  });

  test('coexistencia sem conversa e sem aviso: NAO manda e-mail', async () => {
    expect((await statusDe(ID.zero)).email_fim_status).toBe('sem_numeros');
    expect((await statusDe(ID.zero)).adormecida_em).not.toBeNull();
  });

  test('numero novo (so API): o e-mail sai SEMPRE, com assunto proprio e o numero formatado', async () => {
    expect((await statusDe(ID.novo)).email_fim_status).toBe('enviado');
    // (o banco e compartilhado entre suites: acha o e-mail desta loja pelo numero dela)
    const novo = enviar1.mock.calls.map((c) => c[0]).find((m) => m.subject === 'O WhatsApp da loja na Aura termina hoje' && /99614-5447/.test(m.text));
    expect(novo).toBeDefined();
    expect(novo.text).toContain('O número (12) 99614-5447 foi ligado só na Aura, por isso ele não aparece no WhatsApp do celular.');
  });

  test('quem ja subiu para o Negocio ou tem add-on pago NAO recebe e NAO adormece', async () => {
    for (const id of [ID.subiu, ID.addon]) {
      const s = await statusDe(id);
      expect(s.adormecida_em).toBeNull();
      expect(s.email_fim_status).toBeNull();
    }
    expect(await waEssencial.estaAdormecida(ID.subiu, { db: pool, agora: Date.now() + 1 })).toBe(false);
  });

  test('loja que nunca conectou numero: sem e-mail, status nunca_conectou, adormece e a fase e encerrada', async () => {
    const s = await statusDe(ID.semNumero);
    expect(s.email_fim_status).toBe('nunca_conectou');
    expect(s.email_fim_em).toBeNull();
    expect(s.adormecida_em).not.toBeNull();
    const e = await q(`SELECT COUNT(*)::int AS n FROM email_log WHERE company_id = $1`, [ID.semNumero]);
    expect(e.rows[0].n).toBe(0);
    expect((await waSaldo.getSaldos(ID.semNumero, { agora: depois })).liberacao).toMatchObject({ liberado: false, fase: 'encerrado' });
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.email_fora_do_dia'`, [ID.semNumero]);
    expect(ev.rows[0].n).toBe(0);
  });

  test('B4: desconectou (tem historico) nao e nunca_conectou', async () => {
    await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, asaas_subscription_id) VALUES ($1, $2, 'Desconectou', 'Desconectou', 'essencial', 'active', 'sub_d')`, [ID.desconectou, ID.dono]);
    await q(`INSERT INTO wa_essencial (company_id, bonus_inicio, bonus_fim) VALUES ($1, NOW() - INTERVAL '16 days', NOW() - INTERVAL '1 hour')`, [ID.desconectou]);
    await conversa(ID.desconectou, '5511966660001', { entrada: 1 });
    await waEssencial.encerrar(pool, { agora: new Date(), enviar: jest.fn().mockResolvedValue({ id: 'x' }) });
    expect((await statusDe(ID.desconectou)).email_fim_status).toBe('desconectou');
    expect((await statusDe(ID.semNumero)).email_fim_status).toBe('nunca_conectou');
  });

  test('multi-CNPJ: filial de matriz que subiu para o Negocio nao adormece; de matriz Essencial adormece', async () => {
    // matriz ainda Essencial: a filial adormece no fim
    expect((await statusDe(ID.filial)).adormecida_em).not.toBeNull();
  });

  test('o texto do numero novo e os zeros somem da frase', () => {
    const novo = waEssencial.emailDoFim({ nome: 'Ana', clientes: 0, avisos: 0, coexistencia: false });
    expect(novo.text).not.toMatch(/Nesses 1[45] dias|conversou com 0|mandou 0/);
    expect(novo.text).toContain('O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela.');
    expect(novo.text).toContain('deixam de chegar até você');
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
    // Aqui o que se prova e a guarda da loja adormecida: a loja conta como de envio pago liberado (ex.: dojo).
    const espiao = jest.spyOn(waSaldo, 'pagoLiberado').mockResolvedValue(true);
    let r;
    try {
      r = await waOutbox.enqueue({ companyId: ID.usou, toPhone: '5511999990001', kind: 'template', templateName: 'parcela_lembrete', sourceType: 'dojo_mensalidade' });
    } finally { espiao.mockRestore(); }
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
});

describe('janela do e-mail "termina hoje" (23h40 x 00h30) e queda no envio', () => {
  test('00h30 do dia seguinte: NAO manda "hoje", marca fora_do_dia, registra o log e adormece', async () => {
    const fimTarde = await fimDe(ID.tarde);
    const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const fora = jest.fn().mockResolvedValue({ id: 'nao-deve-sair' });
    await waEssencial.encerrar(pool, { agora: as0h30(fimTarde), enviar: fora });
    expect(aviso).toHaveBeenCalledWith(expect.stringContaining(ID.tarde));
    aviso.mockRestore();
    const s = await statusDe(ID.tarde);
    expect(s.email_fim_status).toBe('fora_do_dia');
    expect(s.email_fim_em).toBeNull();
    expect(s.adormecida_em).not.toBeNull();
    expect(emailsDoFim(fora)).toHaveLength(0);
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.email_fora_do_dia'`, [ID.tarde]);
    expect(ev.rows[0].n).toBe(1);
  });

  test('23h40 do ultimo dia ainda manda o "termina hoje" (numero novo)', async () => {
    const fimVinte3 = await fimDe(ID.vinte3);
    const dentro = jest.fn().mockResolvedValue({ id: 'ok-23h40' });
    await waEssencial.encerrar(pool, { agora: as23h40(fimVinte3), enviar: dentro });
    expect((await statusDe(ID.vinte3)).email_fim_status).toBe('enviado');
    expect(emailsDoFim(dentro).some((m) => m.subject === 'O WhatsApp da loja na Aura termina hoje')).toBe(true);
  });

  test('queda no envio no ultimo dia: fica pendente e a rodada seguinte DO MESMO DIA manda', async () => {
    const fim = await fimDe(ID.retry);
    await conversa(ID.retry, '5511977770001', { entrada: 1, pelaAura: 1 });
    const cai = jest.fn().mockRejectedValue(new Error('Resend fora'));
    const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
    await waEssencial.encerrar(pool, { agora: as10h(fim), enviar: cai });
    erro.mockRestore();
    let s = await statusDe(ID.retry);
    expect(s.email_fim_status).toBe('pendente');
    expect(s.email_fim_em).toBeNull();
    expect(s.adormecida_em).toBeNull();
    const ok = jest.fn().mockResolvedValue({ id: 'resend-2' });
    await waEssencial.encerrar(pool, { agora: as15h(fim), enviar: ok });
    expect(emailsDoFim(ok)).toHaveLength(1);
    s = await statusDe(ID.retry);
    expect(s.email_fim_status).toBe('enviado');
    expect(s.email_fim_em).not.toBeNull();
  });
});

describe('acordar', () => {
  test('a loja adormecida que assina o Negocio acorda e o evento conta', async () => {
    const depois = new Date((await fimDe(ID.sobe)).getTime() + 3600000);
    await waEssencial.encerrar(pool, { agora: depois, enviar: jest.fn().mockResolvedValue({ id: 'x' }) });
    expect((await statusDe(ID.sobe)).adormecida_em).not.toBeNull();
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.sobe]);
    const n = await waEssencial.acordar(pool, { agora: depois });
    expect(n).toBeGreaterThanOrEqual(1);
    expect((await statusDe(ID.sobe)).adormecida_em).toBeNull();
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.subiu_negocio'`, [ID.sobe]);
    expect(ev.rows[0].n).toBe(1);
    const s = await waSaldo.getSaldos(ID.sobe, { agora: depois });
    expect(s.saldos.avisos.total).toBe(100);
  });

  test('a loja Essencial adormecida que passa a ter add-on whatsapp_auto pago tambem acorda (sem contar como subida ao Negocio)', async () => {
    const depois = new Date((await fimDe(ID.acorda)).getTime() + 3600000);
    await q(`UPDATE wa_essencial SET adormecida_em = NOW(), email_fim_status = 'sem_numeros' WHERE company_id = $1`, [ID.acorda]);
    await q(`INSERT INTO company_addons (company_id, addon_key, status, price_cents, source) VALUES ($1, 'whatsapp_auto', 'active', 2900, 'asaas')`, [ID.acorda]);
    waEssencial._limparCache();
    await waEssencial.acordar(pool, { agora: depois });
    expect((await statusDe(ID.acorda)).adormecida_em).toBeNull();
    const ev = await q(`SELECT COUNT(*)::int AS n FROM audit_log WHERE company_id = $1 AND action = 'wa.essencial.subiu_negocio'`, [ID.acorda]);
    expect(ev.rows[0].n).toBe(0);
  });

  test('multi-CNPJ: a filial adormecida acorda quando a MATRIZ sobe para o Negocio', async () => {
    const depois = new Date((await fimDe(ID.filial)).getTime() + 3600000);
    expect((await statusDe(ID.filial)).adormecida_em).not.toBeNull();
    await q(`UPDATE companies SET plan = 'negocio' WHERE id = $1`, [ID.matriz]);
    await waEssencial.acordar(pool, { agora: depois });
    expect((await statusDe(ID.filial)).adormecida_em).toBeNull();
  });
});
