// ============================================================
// AURA. — Cofre fiscal do computador (ap-54b, migration 531) — Postgres real
//
//   1. estado sem segredo; antes de tudo, `apagar: true` e as pendências
//   2. a chave do computador: só o app para PC e o próprio computador
//   3. permitir: só dono/admin, exige a chave e a NFC-e pronta; auditado
//   4. entrega: selo que só a chave do computador abre; nada em claro na
//      resposta; auditada; versao igual à do estado
//   5. chave travada enquanto permitido
//   6. certificado trocado → versao nova; vencido → apagar
//   7. UF sem regra lida (AL) → não permite
//   8. desligar limpa a chave, apaga, auditado
//   9. bloquear o computador: entrega 403 DEVICE_REVOKED, estado apagar
//  10. outra empresa na URL: 404 (um computador, uma empresa)
//  11. lista de aparelhos: cofre_fiscal e validade do A1, sem segredo
// A1 de mentira (tests/helpers/certA1Teste), CERT_MASTER_KEY e CSC gerados
// aqui. Tudo numa transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

// Chave-mestra de TESTE, gerada agora (nunca a do ambiente).
process.env.CERT_MASTER_KEY = crypto.randomBytes(32).toString('hex');

// Carregado antes (o auditLog o carrega na primeira requisição e o
// express-rate-limit avisa quando o limitador nasce dentro de um handler).
require('../src/middleware/limitesDeAcesso');
const lic = require('../src/services/sync/licencaOffline');
const nfceSerie = require('../src/services/sync/nfceSerieAparelho');
const cofre = require('../src/services/sync/cofreFiscal');
const selo = require('../src/services/sync/cofreFiscalSelo');
const { saveCertificate } = require('../src/services/sefazSp/certStore');
const { encryptString } = require('../src/utils/secretCrypto');
const { gerarA1 } = require('../tests/helpers/certA1Teste');

let pool;
let client;
let app;
let papel = 'owner';
const userId = uuid();
const loja = uuid();
const outra = uuid();
const CSC_TOKEN = 'CSC-DE-TESTE-' + crypto.randomBytes(8).toString('hex');
const SENHA = 'senha-de-teste-' + crypto.randomBytes(4).toString('hex');
const q = (sql, params) => client.query(sql, params);

let fila = Promise.resolve();
function comSavepoint(sql, params) {
  const vez = fila.then(() => umaConsulta(sql, params));
  fila = vez.catch(() => {});
  return vez;
}
async function umaConsulta(sql, params) {
  await client.query('SAVEPOINT q');
  try {
    const r = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT q');
    return r;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT q');
    throw e;
  }
}
const dbFalso = { query: (sql, params) => comSavepoint(sql, params) };

let a1;
beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  lic._limparCache();
  nfceSerie._resetarParaTeste();
  cofre._resetarParaTeste();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  require('../src/config/database').query.mockImplementation(comSavepoint);

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`,
    [userId, `fixture-${userId}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, cnpj, plan, address_state)
           VALUES ($1, $3, 'Loja Fiscal Ltda', '11222333000181', 'negocio', 'SP'),
                  ($2, $3, 'Outra Loja', '11222333000262', 'negocio', 'SP')`, [loja, outra, userId]);
  await q(`INSERT INTO nfce_config (company_id, serie_nfce, is_active, uf, ambiente, csc_id, csc_token_enc)
           VALUES ($1, 1, true, 'SP', 'homologacao', '000001', $2)`, [loja, encryptString(CSC_TOKEN)]);
  a1 = gerarA1({ senha: SENHA });
  await saveCertificate(dbFalso, loja, a1.pfx, SENHA);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: userId }; req.companyRole = papel; next(); });
  app.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
}, 60000);

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const base = (c) => `/companies/${c}/sync/devices`;
const dispositivo = crypto.generateKeyPairSync('x25519').privateKey;
const chaveTexto = (k) => 'x25519:' + crypto.createPublicKey(k).export({ format: 'jwk' }).x;
let caixa;
const doPc = (r) => r.set('X-Aura-App', 'desktop/0.9.0').set('X-Aura-Device', caixa);
const semSegredo = (texto) => {
  expect(texto).not.toContain(CSC_TOKEN);
  expect(texto).not.toContain(SENHA);
  expect(texto).not.toContain(a1.pfx.toString('base64').slice(0, 64));
};

test('1. estado sem segredo; antes de tudo, apagar e pendências', async () => {
  const c = await request(app).post(base(loja)).send({ nome: 'Caixa 1', plataforma: 'windows' });
  caixa = c.body.device_id;
  const r = await request(app).get(`${base(loja)}/${caixa}/cofre-fiscal`);
  expect(r.status).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.body).toMatchObject({
    device_id: caixa, permitido: false, chave_registrada: false, emite_nfce: true, uf: 'SP',
    csc_presente: true, pronto: false, apagar: true, versao: null,
    certificado: { presente: true, vencido: false },
  });
  expect(new Date(r.body.certificado.not_after).getTime()).toBeGreaterThan(Date.now());
  expect(r.body.pendencias.map((p) => p.code)).toEqual(['CONTINGENCIA_NAO_PERMITIDA', 'SEM_CHAVE_DO_APARELHO']);
  semSegredo(JSON.stringify(r.body));
});

test('2. a chave: só o app para PC e o próprio computador', async () => {
  const url = `${base(loja)}/${caixa}/cofre-fiscal/chave`;
  const navegador = await request(app).put(url).set('X-Aura-Device', caixa).send({ chave_publica: chaveTexto(dispositivo) });
  expect(navegador.status).toBe(403);
  expect(navegador.body.code).toBe('SOMENTE_APP_DESKTOP');
  const outroPc = await request(app).put(url).set('X-Aura-App', 'desktop/0.9.0').set('X-Aura-Device', 'dev_01JAAAAAAAAAAAAAAAAAAAAAAA').send({ chave_publica: chaveTexto(dispositivo) });
  expect(outroPc.body.code).toBe('DEVICE_MISMATCH');
  const ruim = await doPc(request(app).put(url)).send({ chave_publica: 'x25519:nada' });
  expect(ruim.status).toBe(400);
  expect(ruim.body.code).toBe('CHAVE_INVALIDA');
  const ok = await doPc(request(app).put(url)).send({ chave_publica: chaveTexto(dispositivo) });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ chave_registrada: true, repetido: false, chave_impressao: selo.impressaoDaChave(chaveTexto(dispositivo)) });
  const de_novo = await doPc(request(app).put(url)).send({ chave_publica: chaveTexto(dispositivo) });
  expect(de_novo.body.repetido).toBe(true);
});

test('3. permitir: só dono/admin; auditado', async () => {
  const url = `${base(loja)}/${caixa}/cofre-fiscal/permissao`;
  const semPermissao = await doPc(request(app).post(`${base(loja)}/${caixa}/cofre-fiscal/material`));
  expect(semPermissao.status).toBe(403);
  expect(semPermissao.body).toMatchObject({ code: 'CONTINGENCIA_NAO_PERMITIDA', apagar: true });

  papel = 'member';
  const caixaComum = await request(app).put(url).send({ permitir: true });
  papel = 'owner';
  expect(caixaComum.status).toBe(403);
  expect(caixaComum.body.code).toBe('SOMENTE_DONO');
  expect((await request(app).put(url).send({ permitir: 'sim' })).body.code).toBe('PERMITIR_INVALIDO');

  // Sem a impressão lida no próprio computador não permite (revisão de segurança).
  const semImpressao = await request(app).put(url).send({ permitir: true });
  expect(semImpressao.status).toBe(400);
  expect(semImpressao.body.code).toBe('IMPRESSAO_OBRIGATORIA');
  const r = await request(app).put(url).send({ permitir: true, chave_impressao: selo.impressaoDaChave(chaveTexto(dispositivo)) });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ permitido: true, pronto: true, apagar: false, pendencias: [] });
  expect(r.body.versao).toMatch(/^[0-9a-f]{32}$/);
  await new Promise((ok) => setTimeout(ok, 20));
  const { rows } = await q(`SELECT action, user_id, metadata FROM audit_log WHERE company_id = $1 AND action = 'cofre_fiscal_permitido'`, [loja]);
  expect(rows).toHaveLength(1);
  expect(rows[0].user_id).toBe(userId);
  expect(rows[0].metadata.device_id).toBe(caixa);
});

let versao1;
test('4. entrega: selo que só a chave do computador abre', async () => {
  const url = `${base(loja)}/${caixa}/cofre-fiscal/material`;
  const navegador = await request(app).post(url).set('X-Aura-Device', caixa);
  expect(navegador.body.code).toBe('SOMENTE_APP_DESKTOP');

  const r = await doPc(request(app).post(url));
  expect(r.status).toBe(200);
  expect(r.headers['cache-control']).toBe('no-store');
  semSegredo(r.text);
  const estado = (await request(app).get(`${base(loja)}/${caixa}/cofre-fiscal`)).body;
  expect(r.body.versao).toBe(estado.versao);
  versao1 = r.body.versao;
  expect(r.body.selo).toMatchObject({ v: 1, company_id: loja, device_id: caixa, versao: versao1 });

  const m = selo.abrir(r.body.selo, dispositivo);
  expect(Buffer.from(m.certificado.pfx, 'base64').equals(a1.pfx)).toBe(true);
  expect(m.certificado.senha).toBe(SENHA);
  expect(m.csc).toEqual({ id: '000001', token: CSC_TOKEN });
  expect(m).toMatchObject({ tipo: 'aura-cofre-fiscal', company_id: loja, device_id: caixa, ambiente: 'homologacao', uf: 'SP' });
  expect(m.certificado.not_after).toBe(r.body.certificado.not_after);

  const outra = crypto.generateKeyPairSync('x25519').privateKey;
  expect(() => selo.abrir(r.body.selo, outra)).toThrow();

  await new Promise((ok) => setTimeout(ok, 20));
  const { rows } = await q(`SELECT metadata FROM audit_log WHERE company_id = $1 AND action = 'cofre_fiscal_entregue'`, [loja]);
  expect(rows).toHaveLength(1);
  semSegredo(JSON.stringify(rows));
  const linha = (await q('SELECT entregas, ultima_versao FROM sync_cofre_fiscal WHERE device_id = $1', [caixa])).rows[0];
  expect(linha).toEqual({ entregas: 1, ultima_versao: versao1 });
});

test('5. chave travada enquanto permitido', async () => {
  const outraChave = chaveTexto(crypto.generateKeyPairSync('x25519').privateKey);
  const r = await doPc(request(app).put(`${base(loja)}/${caixa}/cofre-fiscal/chave`)).send({ chave_publica: outraChave });
  expect(r.status).toBe(409);
  expect(r.body.code).toBe('CHAVE_TRAVADA');
});

test('6. certificado trocado → versao nova; vencido → apagar', async () => {
  const novo = gerarA1({ senha: SENHA, dias: 400 });
  await saveCertificate(dbFalso, loja, novo.pfx, SENHA);
  const e = (await request(app).get(`${base(loja)}/${caixa}/cofre-fiscal`)).body;
  expect(e.versao).toMatch(/^[0-9a-f]{32}$/);
  expect(e.versao).not.toBe(versao1);

  await q(`UPDATE company_certificates SET not_after = now() - interval '1 day' WHERE company_id = $1`, [loja]);
  const v = (await request(app).get(`${base(loja)}/${caixa}/cofre-fiscal`)).body;
  expect(v).toMatchObject({ apagar: true, pronto: false, certificado: { vencido: true } });
  expect(v.pendencias.map((p) => p.code)).toEqual(['CERTIFICADO_VENCIDO']);
  const m = await doPc(request(app).post(`${base(loja)}/${caixa}/cofre-fiscal/material`));
  expect(m.status).toBe(409);
  expect(m.body).toMatchObject({ code: 'CERTIFICADO_VENCIDO', apagar: true });
  await q(`UPDATE company_certificates SET not_after = now() + interval '300 days' WHERE company_id = $1`, [loja]);
});

test('7. UF sem regra lida (AL): não permite', async () => {
  await q(`UPDATE nfce_config SET uf = 'AL' WHERE company_id = $1`, [loja]);
  const e = (await request(app).get(`${base(loja)}/${caixa}/cofre-fiscal`)).body;
  expect(e.pendencias.map((p) => p.code)).toEqual(['UF_NAO_CONFIRMADA']);
  expect(e.apagar).toBe(true);
  await q(`UPDATE nfce_config SET uf = 'SP' WHERE company_id = $1`, [loja]);
});

test('8. desligar limpa a chave, manda apagar e é auditado', async () => {
  const r = await request(app).put(`${base(loja)}/${caixa}/cofre-fiscal/permissao`).send({ permitir: false });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ permitido: false, chave_registrada: false, apagar: true });
  await new Promise((ok) => setTimeout(ok, 20));
  const { rows } = await q(`SELECT 1 FROM audit_log WHERE company_id = $1 AND action = 'cofre_fiscal_desligado'`, [loja]);
  expect(rows).toHaveLength(1);
  // Sem chave não dá para permitir.
  const p = await request(app).put(`${base(loja)}/${caixa}/cofre-fiscal/permissao`).send({ permitir: true, chave_impressao: selo.impressaoDaChave(chaveTexto(dispositivo)) });
  expect(p.status).toBe(409);
  expect(p.body.code).toBe('SEM_CHAVE_DO_APARELHO');
  // Chave nova (o computador refez o par) e o dono permite de novo.
  const nova = crypto.generateKeyPairSync('x25519').privateKey;
  expect((await doPc(request(app).put(`${base(loja)}/${caixa}/cofre-fiscal/chave`)).send({ chave_publica: chaveTexto(nova) })).status).toBe(200);
  expect((await request(app).put(`${base(loja)}/${caixa}/cofre-fiscal/permissao`).send({ permitir: true, chave_impressao: selo.impressaoDaChave(chaveTexto(nova)) })).body.pronto).toBe(true);
  const m = await doPc(request(app).post(`${base(loja)}/${caixa}/cofre-fiscal/material`));
  expect(selo.abrir(m.body.selo, nova).csc.token).toBe(CSC_TOKEN);
  expect(() => selo.abrir(m.body.selo, dispositivo)).toThrow();
});

test('9. bloquear o computador: 403 DEVICE_REVOKED e apagar', async () => {
  expect((await request(app).delete(`${base(loja)}/${caixa}`)).status).toBe(200);
  const m = await doPc(request(app).post(`${base(loja)}/${caixa}/cofre-fiscal/material`));
  expect(m.status).toBe(403);
  expect(m.body).toMatchObject({ code: 'DEVICE_REVOKED', apagar: true });
  const e = (await request(app).get(`${base(loja)}/${caixa}/cofre-fiscal`)).body;
  expect(e).toMatchObject({ permitido: false, apagar: true });
  expect(e.pendencias[0].code).toBe('DEVICE_REVOKED');
  const p = await request(app).put(`${base(loja)}/${caixa}/cofre-fiscal/permissao`).send({ permitir: true, chave_impressao: selo.impressaoDaChave(chaveTexto(dispositivo)) });
  expect(p.status).toBe(403);
});

test('10. outra empresa na URL: 404', async () => {
  const r = await request(app).get(`${base(outra)}/${caixa}/cofre-fiscal`);
  expect(r.status).toBe(404);
  const m = await doPc(request(app).post(`${base(outra)}/${caixa}/cofre-fiscal/material`));
  expect(m.status).toBe(404);
});

test('11. lista: cofre_fiscal e validade do A1, sem segredo', async () => {
  const c = await request(app).post(base(loja)).send({ nome: 'Caixa 2', plataforma: 'windows' });
  const l = await request(app).get(base(loja));
  expect(l.status).toBe(200);
  semSegredo(l.text);
  expect(l.body.nfce.certificado).toMatchObject({ presente: true, vencido: false });
  const porId = Object.fromEntries(l.body.aparelhos.map((x) => [x.device_id, x]));
  expect(porId[caixa].cofre_fiscal).toMatchObject({ permitido: false, chave_registrada: true });
  expect(porId[c.body.device_id].cofre_fiscal).toEqual({ permitido: false, permitido_em: null, chave_registrada: false, ultima_entrega_em: null });
  const sem = await request(app).get(base(outra));
  expect(sem.body.nfce.certificado).toEqual({ presente: false, not_before: null, not_after: null, vencido: false });
});

// Revisão de segurança (ap-54b): quem tem login na loja consegue cadastrar a
// própria chave no lugar da do computador (o cabeçalho de app para PC dá para
// forjar). A aprovação do dono tem de valer para a chave que ele conferiu.
test('12. permitir amarrado à chave: impressão que não confere, troca no meio e auditoria', async () => {
  const c = await request(app).post(base(loja)).send({ nome: 'Caixa 2', plataforma: 'windows' });
  const pc = c.body.device_id;
  const noPc = (r) => r.set('X-Aura-App', 'desktop/0.9.0').set('X-Aura-Device', pc);
  const urlChave = `${base(loja)}/${pc}/cofre-fiscal/chave`;
  const urlPermissao = `${base(loja)}/${pc}/cofre-fiscal/permissao`;
  const dePc = chaveTexto(crypto.generateKeyPairSync('x25519').privateKey);
  const deOutro = chaveTexto(crypto.generateKeyPairSync('x25519').privateKey);

  // Um funcionário (ou uma sessão roubada) cadastra a chave dele primeiro.
  papel = 'member';
  expect((await noPc(request(app).put(urlChave)).send({ chave_publica: deOutro })).status).toBe(200);
  papel = 'owner';

  // O dono permite dizendo a impressão que viu no computador: não confere.
  const naoConfere = await request(app).put(urlPermissao).send({ permitir: true, chave_impressao: selo.impressaoDaChave(dePc) });
  expect(naoConfere.status).toBe(409);
  expect(naoConfere.body.code).toBe('CHAVE_NAO_CONFERE');
  expect((await request(app).get(`${base(loja)}/${pc}/cofre-fiscal`)).body.permitido).toBe(false);
  expect((await noPc(request(app).post(`${base(loja)}/${pc}/cofre-fiscal/material`))).body.code).toBe('CONTINGENCIA_NAO_PERMITIDA');
  expect((await request(app).put(urlPermissao).send({ permitir: true, chave_impressao: 'zz' })).body.code).toBe('IMPRESSAO_INVALIDA');

  // O computador de verdade cadastra a dele por cima; as duas ficam no audit_log.
  expect((await noPc(request(app).put(urlChave)).send({ chave_publica: dePc })).status).toBe(200);
  await new Promise((ok) => setTimeout(ok, 20));
  const chaves = await q(
    `SELECT metadata FROM audit_log WHERE company_id = $1 AND action = 'cofre_fiscal_chave_cadastrada' AND metadata->>'device_id' = $2 ORDER BY created_at, id`,
    [loja, pc]
  );
  expect(chaves.rows.map((r) => r.metadata.chave_impressao).sort()).toEqual([selo.impressaoDaChave(deOutro), selo.impressaoDaChave(dePc)].sort());
  expect(chaves.rows.some((r) => r.metadata.chave_impressao_anterior === selo.impressaoDaChave(deOutro))).toBe(true);

  // Troca da chave entre a leitura e o UPDATE da permissão: não aprova.
  const banco = require('../src/config/database');
  banco.query.mockImplementation(async (sql, params) => {
    if (/SET permitido_em = now\(\)/.test(sql)) {
      await comSavepoint('UPDATE sync_cofre_fiscal SET chave_publica = $2 WHERE device_id = $1', [pc, deOutro]);
    }
    return comSavepoint(sql, params);
  });
  let noMeio;
  try {
    noMeio = await request(app).put(urlPermissao).send({ permitir: true, chave_impressao: selo.impressaoDaChave(dePc) });
  } finally {
    banco.query.mockImplementation(comSavepoint);
  }
  expect(noMeio.status).toBe(409);
  expect(noMeio.body.code).toBe('CHAVE_MUDOU');
  expect((await request(app).get(`${base(loja)}/${pc}/cofre-fiscal`)).body.permitido).toBe(false);

  // Com a chave certa de volta e a impressão conferida: permite, e o selo é para ela.
  expect((await noPc(request(app).put(urlChave)).send({ chave_publica: dePc })).status).toBe(200);
  const ok = await request(app).put(urlPermissao).send({ permitir: true, chave_impressao: selo.impressaoDaChave(dePc).toUpperCase() });
  expect(ok.status).toBe(200);
  expect(ok.body).toMatchObject({ permitido: true, chave_impressao: selo.impressaoDaChave(dePc) });
  await new Promise((r) => setTimeout(r, 20));
  const permitidos = await q(
    `SELECT metadata FROM audit_log WHERE company_id = $1 AND action = 'cofre_fiscal_permitido' AND metadata->>'device_id' = $2`,
    [loja, pc]
  );
  expect(permitidos.rows).toHaveLength(1);
  expect(permitidos.rows[0].metadata).toMatchObject({ chave_impressao: selo.impressaoDaChave(dePc), chave_conferida: true });
});
