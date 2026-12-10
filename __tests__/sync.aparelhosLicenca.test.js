// ============================================================
// AURA. — Aparelhos do modo offline e licença assinada (ap-07)
//
//   1. licença: assina com Ed25519, confere com a chave pública crua
//      ("ed25519:..."), recusa adulterada, vencida ou de outra chave;
//      7 dias de prazo e aviso no 3º (D4); horário em -03:00
//   2. chave ausente/errada: 503 LICENSE_NOT_CONFIGURED, nada gravado
//   3. cadastro: plano e módulos vêm do banco (não do JWT); plano sem
//      Caixa → 403 PLAN_WITHOUT_CAIXA; nome e plataforma validados
//   4. renovar: aparelho bloqueado → 403 DEVICE_REVOKED; de outra empresa → 404
//   5. bloquear: só dono/admin; idempotente
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const db = require('../src/config/database');
const lic = require('../src/services/sync/licencaOffline');
const { novoDeviceId } = require('../src/services/sync/aparelhos');

const EMPRESA = '3a95021d-62e2-417c-8863-b9c4f0a5e155';
const USER = '9b1c7f3e-0000-4000-8000-000000000001';

function novaChave() {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  return privateKey.export({ format: 'pem', type: 'pkcs8' });
}
const PEM = novaChave();

function app(role = 'owner', jwtPlan = 'expansao') {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { id: USER, plan: jwtPlan };
    req.companyRole = role;
    next();
  });
  a.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  // espelha o handler geral do app.js
  // eslint-disable-next-line no-unused-vars
  a.use((err, req, res, next) => {
    const status = err.statusCode || 500;
    res.status(status).json({ error: status >= 500 ? 'Erro interno do servidor' : err.message });
  });
  return a;
}

let aparelhoNoBanco = null;
function banco({ plan = 'essencial', overrides = {} } = {}) {
  db.query.mockImplementation((sql, params) => {
    const s = String(sql);
    if (s.includes('FROM companies')) return Promise.resolve({ rows: [{ plan, module_overrides: overrides }] });
    if (s.includes('SELECT * FROM sync_devices')) {
      const ok = aparelhoNoBanco && aparelhoNoBanco.id === params[0] && aparelhoNoBanco.company_id === params[1];
      return Promise.resolve({ rows: ok ? [aparelhoNoBanco] : [] });
    }
    if (s.includes('UPDATE sync_devices SET revogado_em')) return Promise.resolve({ rows: [{ revogado_em: new Date('2026-12-09T12:00:00Z') }] });
    return Promise.resolve({ rows: [] });
  });
}

const gravou = (trecho) => db.query.mock.calls.filter((c) => String(c[0]).includes(trecho));

beforeEach(() => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = PEM;
  lic._limparCache();
  db.query.mockReset();
  aparelhoNoBanco = null;
  banco();
});

describe('licença', () => {
  const dados = { company_id: EMPRESA, device_id: 'dev_X', user_id: USER, plano: 'negocio', modulos: ['pdv'] };

  test('assina e o aparelho confere com a chave pública crua', () => {
    const agora = new Date('2026-12-05T19:00:00.123Z');
    const a = lic.assinarLicenca(dados, { agora });
    const pub = lic.chavePublicaTexto();
    expect(pub).toMatch(/^ed25519:[A-Za-z0-9_-]{43}$/);
    const p = lic.conferirLicenca(a.licenca, pub, { agora });
    expect(p).toMatchObject({ v: 1, company_id: EMPRESA, device_id: 'dev_X', plano: 'negocio', modulos: ['pdv'] });
    // D4: 7 dias, aviso a partir do 3º, sempre em -03:00 e sem milissegundos
    expect(p.emitida_em).toBe('2026-12-05T16:00:00-03:00');
    expect(p.aviso_a_partir_de).toBe('2026-12-08T16:00:00-03:00');
    expect(p.expira_em).toBe('2026-12-12T16:00:00-03:00');
  });

  test('recusa adulterada, vencida e de outra chave', () => {
    const agora = new Date('2026-12-05T19:00:00Z');
    const { licenca } = lic.assinarLicenca(dados, { agora });
    const pub = lic.chavePublicaTexto();
    const [corpo, sig] = licenca.split('.');
    const outroCorpo = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(corpo, 'base64url')), plano: 'expansao' })).toString('base64url');
    expect(lic.conferirLicenca(outroCorpo + '.' + sig, pub, { agora })).toBeNull();
    expect(lic.conferirLicenca(licenca, pub, { agora: new Date('2026-12-12T19:00:01Z') })).toBeNull();
    expect(lic.conferirLicenca('lixo', pub, { agora })).toBeNull();
    process.env.OFFLINE_LICENSE_PRIVATE_KEY = novaChave();
    expect(lic.conferirLicenca(licenca, lic.chavePublicaTexto(), { agora })).toBeNull();
  });

  test('aceita a chave em DER base64 e o PEM com \\n literal', () => {
    const der = crypto.createPrivateKey(PEM).export({ format: 'der', type: 'pkcs8' }).toString('base64');
    process.env.OFFLINE_LICENSE_PRIVATE_KEY = der;
    const pubDer = lic.chavePublicaTexto();
    process.env.OFFLINE_LICENSE_PRIVATE_KEY = PEM.replace(/\n/g, '\\n');
    expect(lic.chavePublicaTexto()).toBe(pubDer);
  });

  test('chave RSA ou vazia não serve', () => {
    process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 })
      .privateKey.export({ format: 'pem', type: 'pkcs8' });
    expect(() => lic.chavePublicaTexto()).toThrow(lic.LicencaNaoConfigurada);
    process.env.OFFLINE_LICENSE_PRIVATE_KEY = '';
    expect(() => lic.chavePublicaTexto()).toThrow(lic.LicencaNaoConfigurada);
  });

  test('device_id: dev_ + 26 letras Crockford, em ordem de criação', () => {
    const a = novoDeviceId(Date.parse('2026-12-09T10:00:00Z'));
    const b = novoDeviceId(Date.parse('2026-12-09T10:00:01Z'));
    expect(a).toMatch(/^dev_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 14) < b.slice(0, 14)).toBe(true);
  });
});

describe('POST /sync/devices', () => {
  test('cadastra com plano do banco e devolve a licença', async () => {
    banco({ plan: 'essencial' }); // o JWT diz expansao: vale o banco
    const r = await request(app()).post(`/companies/${EMPRESA}/sync/devices`)
      .send({ nome: '  Caixa 1 ', plataforma: 'Windows', app_version: '1.4.0', public_key_cliente: null });
    expect(r.status).toBe(201);
    expect(r.body.device_id).toMatch(/^dev_/);
    const p = lic.conferirLicenca(r.body.licenca, r.body.chave_publica_servidor);
    expect(p).toMatchObject({ company_id: EMPRESA, device_id: r.body.device_id, user_id: USER, plano: 'essencial' });
    expect(p.modulos).toContain('pdv');
    expect(r.body.licenca_expira_em).toBe(p.expira_em);
    expect(r.body.aviso_a_partir_de).toBe(p.aviso_a_partir_de);
    const ins = gravou('INSERT INTO sync_devices');
    expect(ins).toHaveLength(1);
    expect(ins[0][1].slice(0, 7)).toEqual([r.body.device_id, EMPRESA, 'Caixa 1', 'windows', '1.4.0', null, USER]);
  });

  test('plano sem Caixa (pdv escondido pelo admin) → 403', async () => {
    banco({ plan: 'expansao', overrides: { pdv: false } });
    const r = await request(app()).post(`/companies/${EMPRESA}/sync/devices`).send({ nome: 'Caixa', plataforma: 'mac' });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PLAN_WITHOUT_CAIXA');
    expect(gravou('INSERT INTO sync_devices')).toHaveLength(0);
  });

  test('nome e plataforma inválidos → 400', async () => {
    const a = await request(app()).post(`/companies/${EMPRESA}/sync/devices`).send({ nome: ' ', plataforma: 'windows' });
    expect(a.status).toBe(400);
    expect(a.body.code).toBe('NOME_INVALIDO');
    const b = await request(app()).post(`/companies/${EMPRESA}/sync/devices`).send({ nome: 'Caixa', plataforma: 'beos' });
    expect(b.status).toBe(400);
    expect(b.body.code).toBe('PLATAFORMA_INVALIDA');
  });

  test('sem a chave no servidor → 503 LICENSE_NOT_CONFIGURED e nada gravado', async () => {
    delete process.env.OFFLINE_LICENSE_PRIVATE_KEY;
    const r = await request(app()).post(`/companies/${EMPRESA}/sync/devices`).send({ nome: 'Caixa', plataforma: 'windows' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('LICENSE_NOT_CONFIGURED');
    expect(gravou('INSERT INTO sync_devices')).toHaveLength(0);
  });
});

describe('renovar e bloquear', () => {
  const ID = 'dev_01JZZZZZZZZZZZZZZZZZZZZZZZ';

  test('renova a licença e atualiza visto_em', async () => {
    aparelhoNoBanco = { id: ID, company_id: EMPRESA, revogado_em: null };
    const r = await request(app('membro')).post(`/companies/${EMPRESA}/sync/devices/${ID}/renovar`).send({ app_version: '1.5.0' });
    expect(r.status).toBe(200);
    expect(lic.conferirLicenca(r.body.licenca, r.body.chave_publica_servidor).device_id).toBe(ID);
    expect(gravou('UPDATE sync_devices')[0][1][4]).toBe('1.5.0');
  });

  test('aparelho bloqueado → 403 DEVICE_REVOKED', async () => {
    aparelhoNoBanco = { id: ID, company_id: EMPRESA, revogado_em: new Date() };
    const r = await request(app()).post(`/companies/${EMPRESA}/sync/devices/${ID}/renovar`).send({});
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('DEVICE_REVOKED');
  });

  test('aparelho de outra empresa ou id torto → 404', async () => {
    aparelhoNoBanco = { id: ID, company_id: 'outra', revogado_em: null };
    const a = await request(app()).post(`/companies/${EMPRESA}/sync/devices/${ID}/renovar`).send({});
    expect(a.status).toBe(404);
    const b = await request(app()).delete(`/companies/${EMPRESA}/sync/devices/abc`);
    expect(b.status).toBe(404);
  });

  test('bloquear: só dono ou admin, e repetir não muda nada', async () => {
    aparelhoNoBanco = { id: ID, company_id: EMPRESA, revogado_em: null };
    const negado = await request(app('vendedor')).delete(`/companies/${EMPRESA}/sync/devices/${ID}`);
    expect(negado.status).toBe(403);
    expect(negado.body.code).toBe('SOMENTE_DONO');
    const ok = await request(app('owner')).delete(`/companies/${EMPRESA}/sync/devices/${ID}`);
    expect(ok.status).toBe(200);
    expect(ok.body.bloqueado).toBe(true);
    aparelhoNoBanco.revogado_em = new Date('2026-12-09T12:00:00Z');
    db.query.mockClear();
    const de_novo = await request(app('admin')).delete(`/companies/${EMPRESA}/sync/devices/${ID}`);
    expect(de_novo.status).toBe(200);
    expect(gravou('UPDATE sync_devices')).toHaveLength(0);
  });
});
