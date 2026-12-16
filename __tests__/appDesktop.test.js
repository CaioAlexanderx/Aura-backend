// ============================================================
// AURA. — App da Aura para PC (ap-23b, 12/12/2026)
//
// O app para PC (Electron) serve o painel pelo endereco proprio app://aura:
// toda requisicao dele chega com Origin: app://aura, e ele se identifica com
// X-Aura-App: desktop/<versao>. Este teste sobe o app DE VERDADE
// (src/app.js) com uma lista de origens de producao e segura:
//
//   1. CORS: app://aura passa (preflight e requisicao), sempre, alem da
//      lista do ALLOWED_ORIGINS; app://evil, 'null' e file:// nao passam;
//      as origens da lista seguem passando;
//   2. login e /refresh do app para PC saem com o refresh deslizante de 30
//      dias (sl: 1, app_mode 'desktop'), como o PWA instalado;
//   3. o navegador comum segue com os 7 dias do login, sem deslizar.
// ============================================================
'use strict';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const SECRET = 'aura-test-secret-2026'; // tests/jest.setup.js
const UID = '22222222-2222-4222-8222-222222222222';
const DIA = 24 * 60 * 60 * 1000;
const LISTA = 'https://getaura.com.br,https://app.getaura.com.br';

let app;
let query;
let ambienteOriginal;
let senhaHash;
let gravados; // INSERTs em refresh_tokens

beforeAll(async () => {
  ambienteOriginal = process.env.ALLOWED_ORIGINS;
  process.env.ALLOWED_ORIGINS = LISTA;
  query = require('../src/config/database').query;
  app = require('../src/app');
  senhaHash = await bcrypt.hash('senha-certa', 4);
});

afterAll(() => {
  if (ambienteOriginal === undefined) delete process.env.ALLOWED_ORIGINS;
  else process.env.ALLOWED_ORIGINS = ambienteOriginal;
});

beforeEach(() => {
  gravados = [];
  query.mockReset();
  query.mockImplementation(async (sql, params) => {
    const s = String(sql);
    if (/FROM users WHERE email = \$1/.test(s)) {
      return { rows: [{ id: UID, name: 'Dona', email: 'dona@loja.com.br', password_hash: senhaHash, role: 'user', is_active: true, is_staff: false, totp_enabled: false, email_verified: true }] };
    }
    if (/SELECT id, role, is_staff FROM users WHERE id = \$1 AND is_active = true/.test(s)) {
      return { rows: [{ id: params[0], role: 'user', is_staff: false }] };
    }
    if (/^INSERT INTO refresh_tokens/.test(s)) {
      gravados.push({ expires_at: params[2], app_mode: params[5] === undefined ? null : params[5] });
      return { rows: [] };
    }
    return { rows: [] };
  });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

function preflight(origem) {
  return request(app)
    .options('/api/v1/auth/refresh')
    .set('Origin', origem)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,authorization,x-aura-app');
}

describe('CORS do app para PC', () => {
  test('preflight de app://aura passa, com credenciais e o cabecalho X-Aura-App', async () => {
    const r = await preflight('app://aura');
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-origin']).toBe('app://aura');
    expect(r.headers['access-control-allow-credentials']).toBe('true');
    expect(r.headers['access-control-allow-headers']).toMatch(/X-Aura-App/);
    expect(r.headers['access-control-allow-headers']).toMatch(/X-Aura-Device/);
  });

  test('requisicao de verdade de app://aura leva Allow-Origin app://aura', async () => {
    const r = await request(app).get('/api/v1/nao-existe').set('Origin', 'app://aura');
    expect(r.headers['access-control-allow-origin']).toBe('app://aura');
    expect(r.headers.vary).toMatch(/Origin/);
  });

  test.each([
    'app://evil',
    'app://aura.evil.com',
    'app://aura:8080',
    'APP://AURA',
    'null',
    'file://',
    'https://evil.com',
  ])('%s nao passa (preflight nem requisicao)', async (origem) => {
    const p = await preflight(origem);
    expect(p.headers['access-control-allow-origin']).toBeUndefined();
    const r = await request(app).get('/api/v1/nao-existe').set('Origin', origem);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('as origens do ALLOWED_ORIGINS seguem passando', async () => {
    for (const origem of LISTA.split(',')) {
      const p = await preflight(origem);
      expect(p.status).toBe(204);
      expect(p.headers['access-control-allow-origin']).toBe(origem);
      const r = await request(app).get('/api/v1/nao-existe').set('Origin', origem);
      expect(r.headers['access-control-allow-origin']).toBe(origem);
    }
  });

  test('app://aura fica fora do CSP (connect-src e so da lista)', async () => {
    const r = await request(app).get('/health');
    expect(r.headers['content-security-policy']).not.toMatch(/app:\/\/aura/);
  });
});

function login(cabecalhos = {}) {
  let r = request(app).post('/api/v1/auth/login');
  for (const [k, v] of Object.entries(cabecalhos)) r = r.set(k, v);
  return r.send({ email: 'dona@loja.com.br', password: 'senha-certa' });
}

const DESKTOP = { Origin: 'app://aura', 'X-Aura-App': 'desktop/1.4.0' };

describe('login: sessao de 30 dias deslizantes no app para PC', () => {
  test.each([
    ['Origin app://aura + X-Aura-App desktop/1.4.0', DESKTOP],
    ['so o X-Aura-App desktop/1.4.0', { 'X-Aura-App': 'desktop/1.4.0' }],
    ['so a Origin app://aura', { Origin: 'app://aura' }],
  ])('%s: refresh deslizante (sl: 1), linha com 30 dias e app_mode desktop', async (_nome, cab) => {
    const r = await login(cab);
    expect(r.status).toBe(200);
    const d = jwt.verify(r.body.refresh_token, SECRET);
    expect(d.sl).toBe(1);
    expect(gravados).toHaveLength(1);
    expect(gravados[0].app_mode).toBe('desktop');
    const prazo = new Date(gravados[0].expires_at).getTime() - Date.now();
    expect(prazo).toBeGreaterThan(29 * DIA);
    expect(prazo).toBeLessThanOrEqual(30 * DIA);
  });

  test.each([
    ['sem cabecalho nenhum', {}],
    ['navegador do painel na web', { Origin: 'https://app.getaura.com.br', 'X-Aura-App': 'browser' }],
    ['X-Aura-App estranho', { 'X-Aura-App': 'desktop/../../x' }],
    ['Origin parecida', { Origin: 'app://evil' }],
  ])('%s: 7 dias do login, sem sl', async (_nome, cab) => {
    const r = await login(cab);
    expect(r.status).toBe(200);
    const d = jwt.verify(r.body.refresh_token, SECRET);
    expect(d.sl).toBeUndefined();
    expect(d.exp * 1000 - Date.now()).toBeLessThanOrEqual(7 * DIA);
    expect(gravados[0].app_mode).not.toBe('desktop');
    expect(new Date(gravados[0].expires_at).getTime() - Date.now()).toBeLessThanOrEqual(7 * DIA);
  });
});

describe('/auth/refresh do app para PC', () => {
  const tokenDe7Dias = () => jwt.sign({ id: UID, type: 'refresh', jti: 'x' }, SECRET, { expiresIn: '7d' });

  test('token antigo de 7 dias, vindo do app para PC: ganha refresh deslizante novo', async () => {
    const r = await request(app).post('/api/v1/auth/refresh')
      .set('Origin', 'app://aura').set('X-Aura-App', 'desktop/1.4.0')
      .send({ refresh_token: tokenDe7Dias() });
    expect(r.status).toBe(200);
    expect(r.headers['access-control-allow-origin']).toBe('app://aura');
    expect(r.body.refresh_token).toBeTruthy();
    expect(jwt.verify(r.body.refresh_token, SECRET).sl).toBe(1);
    expect(gravados.map((g) => g.app_mode)).toEqual(['desktop']);
  });

  test('o mesmo token no navegador comum: so o access token, sem deslizar', async () => {
    const r = await request(app).post('/api/v1/auth/refresh')
      .set('Origin', 'https://app.getaura.com.br')
      .send({ refresh_token: tokenDe7Dias() });
    expect(r.status).toBe(200);
    expect(r.body.token).toBeTruthy();
    expect(r.body.refresh_token).toBeUndefined();
    expect(gravados).toHaveLength(0);
  });
});
