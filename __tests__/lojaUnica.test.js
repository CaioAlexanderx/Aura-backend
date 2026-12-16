// ============================================================
// Loja única (13/12/2026): a vitrine de personalizados vai sair.
//
// `pdv_settings.loja_unica` troca só a loja publicada de quem tem a frente:
//   - home e peça passam a ser a loja comum;
//   - pedido, acompanhar e aprovação seguem no app (links já enviados);
//   - os demais endereços antigos vão ao equivalente da loja comum;
//   - sem a chave, nada muda.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');

jest.mock('../src/services/storefrontBuilder', () => ({
  ...jest.requireActual('../src/services/storefrontBuilder'),
  buildStorefront: jest.fn(async () => ({ products: [] })),
  produtoPublicoPorId: jest.fn(async () => null),
}));
jest.mock('../src/templates/storefrontPage', () => jest.fn(() => '<html>LOJA COMUM</html>'));

const db = require('../src/config/database');
const { customDomainMiddleware } = require('../src/middleware/customDomain');
const { limparCache, ehLojaUnica, recadoParaOApp } = require('../src/services/vitrineStudioShell');
const { produtoPublicoPorId } = require('../src/services/storefrontBuilder');
const storefront = require('../src/routes/storefront');

const PECA = '8f21c4a9-5b1e-4c7a-9d3e-2a6f0b1c9e77';
const CASCA = '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Aura.</title>'
  + '</head><body><div id="root"></div>'
  + '<script src="/_expo/static/js/web/entry-abc.js" defer></script></body></html>';

const LOJAS = {
  unificada: {
    company_id: 'cid-u', slug: 'unificada', site_name: 'Loja U', whatsapp: '(12) 99999-0000',
    company_pdv_settings: { studio_enabled: true, loja_unica: true }, company_display_name: 'U',
  },
  'sem-zap': {
    company_id: 'cid-z', slug: 'sem-zap', site_name: 'Loja Z',
    company_pdv_settings: { studio_enabled: true, loja_unica: true }, company_display_name: 'Z',
  },
  antiga: {
    company_id: 'cid-a', slug: 'antiga', site_name: 'Loja A',
    company_pdv_settings: { studio_enabled: true }, company_display_name: 'A',
  },
};

beforeEach(() => {
  limparCache();
  produtoPublicoPorId.mockClear();
  db.query.mockReset();
  db.query.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('company_pdv_settings')) return { rows: LOJAS[params[0]] ? [LOJAS[params[0]]] : [] };
    if (s.includes('FROM product_categories')) {
      return { rows: params[1] === 'canecas' ? [{ path: '/presentes/canecas' }] : [] };
    }
    return { rows: [] };
  });
  global.fetch = jest.fn(async (_url, opts = {}) => (opts.method === 'HEAD'
    ? { ok: true, status: 200, headers: { get: () => 'text/javascript' } }
    : { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => CASCA }));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

const app = express();
app.set('trust proxy', 1);
app.use(customDomainMiddleware);
app.use('/api/v1/storefront', storefront);
const naLoja = (url) => request(app).get(url).set('Host', 'loja.getaura.com.br');

describe('a chave', () => {
  test('só o verdadeiro liga', () => {
    expect(ehLojaUnica({ pdv_settings: { loja_unica: true } })).toBe(true);
    expect(ehLojaUnica({ pdv_settings: { loja_unica: 'true' } })).toBe(true);
    expect(ehLojaUnica({ pdv_settings: { loja_unica: false } })).toBe(false);
    expect(ehLojaUnica({ pdv_settings: {} })).toBe(false);
    expect(ehLojaUnica(null)).toBe(false);
  });

  test('o app é avisado só na loja única', () => {
    expect(recadoParaOApp('x')).not.toContain('unica');
    expect(recadoParaOApp('x', { unica: true })).toContain('unica:true');
  });
});

describe('a loja publicada com a chave', () => {
  test('a home é a loja comum', async () => {
    const r = await naLoja('/unificada');
    expect(r.status).toBe(200);
    expect(r.text).toContain('LOJA COMUM');
  });

  test('o link da Aurinha abre a peça na loja comum', async () => {
    await naLoja(`/unificada?produto=${PECA}`);
    expect(produtoPublicoPorId).toHaveBeenCalledWith(expect.objectContaining({ id: PECA }));
  });

  test.each(['/pedido/tk_1', '/acompanhar/tk_1', '/aprovacao/tk_1'])(
    'o link já enviado %s segue no app, avisado da loja única', async (caminho) => {
      const r = await naLoja('/unificada' + caminho);
      expect(r.status).toBe(200);
      expect(r.text).toContain('window.__AURA_VITRINE__');
      expect(r.text).toContain('unica:true');
    });

  test.each(['/sacola', '/finalizar', '/c/nao-existe'])('%s volta para a home', async (caminho) => {
    const r = await naLoja('/unificada' + caminho);
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/unificada');
  });

  test('a categoria antiga vai para a mesma categoria', async () => {
    const r = await naLoja('/unificada/c/canecas');
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/unificada#cat=/presentes/canecas');
  });

  test('o lote abre o WhatsApp da loja', async () => {
    const r = await naLoja('/unificada/orcamento');
    expect(r.status).toBe(302);
    expect(r.headers.location).toMatch(/^https:\/\/wa\.me\/5512999990000\?text=/);
  });

  test('lote em loja sem WhatsApp volta para a home', async () => {
    const r = await naLoja('/sem-zap/orcamento');
    expect(r.headers.location).toBe('/sem-zap');
  });
});

describe('sem a chave, como antes', () => {
  test.each(['', '/c/canecas', '/sacola', '/orcamento', '/pedido/tk_1'])(
    '/antiga%s é a vitrine de personalizados', async (caminho) => {
      const r = await naLoja('/antiga' + caminho);
      expect(r.status).toBe(200);
      expect(r.text).toContain('window.__AURA_VITRINE__');
      expect(r.text).not.toContain('unica:true');
    });
});

describe('"Ocultar" do Personalizados vale na loja comum', () => {
  test('a peça personalizável oculta não entra na loja única', () => {
    const { NA_VITRINE } = require('../src/services/catalogoPaginado');
    expect(NA_VITRINE).toContain('studio_storefront_visible IS FALSE');
  });
});
