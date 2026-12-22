// ============================================================
// AURA. — Cofre fiscal do computador (ap-54b): partes puras.
//
//   1. selo: abre com a chave certa, recusa chave errada e cabeçalho mexido
//   2. vetor fixo (o mesmo do desktop/src/cofreFiscal.js, aura-app)
//   3. chave do computador: formato x25519:<base64url>, recusa a toda zero
//   4. Sentry: pfx, senha e CSC saem de request.data, extra e breadcrumbs
//   5. sem a migration 531: 503 MIGRATION_PENDENTE e lista com null
// Nenhum segredo real: chaves e dados gerados aqui.
// ============================================================
'use strict';

const crypto = require('crypto');
const selo = require('../src/services/sync/cofreFiscalSelo');
const { limparSegredosFiscais, REMOVIDO } = require('../src/utils/limparSegredosFiscais');

const PKCS8_X25519 = '302e020100300506032b656e04220420';
const chaveDe = (hex) => crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from(PKCS8_X25519, 'hex'), Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8',
});
const publicaTexto = (priv) => 'x25519:' + crypto.createPublicKey(priv).export({ format: 'jwk' }).x;
const meta = { company_id: 'c1', device_id: 'dev_X', versao: 'v1', emitido_em: '2026-12-22T12:00:00.000Z' };

describe('selo', () => {
  test('abre com a chave do computador e devolve o material', () => {
    const { privateKey } = crypto.generateKeyPairSync('x25519');
    const s = selo.selar({ senha: 'segredo-de-teste' }, publicaTexto(privateKey), meta);
    expect(JSON.stringify(s)).not.toContain('segredo-de-teste');
    expect(s).toMatchObject({ v: 1, alg: selo.ALG, company_id: 'c1', device_id: 'dev_X', versao: 'v1' });
    expect(selo.abrir(s, privateKey)).toEqual({ senha: 'segredo-de-teste' });
  });

  test('outra chave não abre', () => {
    const a = crypto.generateKeyPairSync('x25519').privateKey;
    const b = crypto.generateKeyPairSync('x25519').privateKey;
    const s = selo.selar({ x: 1 }, publicaTexto(a), meta);
    expect(() => selo.abrir(s, b)).toThrow();
  });

  test('cabeçalho mexido (outra empresa, outro computador, outra versão) não abre', () => {
    const { privateKey } = crypto.generateKeyPairSync('x25519');
    const s = selo.selar({ x: 1 }, publicaTexto(privateKey), meta);
    for (const campo of ['company_id', 'device_id', 'versao', 'emitido_em']) {
      expect(() => selo.abrir({ ...s, [campo]: s[campo] + 'x' }, privateKey)).toThrow();
    }
    expect(() => selo.abrir({ ...s, ct: selo.b64url(Buffer.from('xx')) }, privateKey)).toThrow();
  });

  test('cada entrega usa efêmera e iv novos', () => {
    const { privateKey } = crypto.generateKeyPairSync('x25519');
    const a = selo.selar({ x: 1 }, publicaTexto(privateKey), meta);
    const b = selo.selar({ x: 1 }, publicaTexto(privateKey), meta);
    expect(a.epk).not.toBe(b.epk);
    expect(a.iv).not.toBe(b.iv);
  });

  test('vetor fixo (igual ao do desktop)', () => {
    const dev = chaveDe('11'.repeat(32));
    const pub = publicaTexto(dev);
    expect(pub).toBe('x25519:e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM');
    const s = selo.selar({ teste: 'vetor ap-54b', n: 1 }, pub, {
      company_id: '00000000-0000-4000-8000-000000000001', device_id: 'dev_01JTESTEVETOR0000000000000',
      versao: 'v-teste', emitido_em: '2026-12-22T12:00:00.000Z',
    }, { _efemera: chaveDe('22'.repeat(32)), _iv: Buffer.from('33'.repeat(12), 'hex') });
    expect(s).toEqual({
      v: 1,
      alg: 'X25519-HKDF-SHA256-A256GCM',
      company_id: '00000000-0000-4000-8000-000000000001',
      device_id: 'dev_01JTESTEVETOR0000000000000',
      versao: 'v-teste',
      emitido_em: '2026-12-22T12:00:00.000Z',
      epk: 'D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA',
      iv: 'MzMzMzMzMzMzMzMz',
      ct: 'DRyPT6mTXLUkWGwuoupzNlrL2zCzR8F0b8deyswg',
      tag: '39Ht4-IbGzy9JuLJGBWnow',
    });
    expect(selo.abrir(s, dev)).toEqual({ teste: 'vetor ap-54b', n: 1 });
  });
});

describe('chave do computador', () => {
  test('formato e valores recusados', () => {
    const { privateKey } = crypto.generateKeyPairSync('x25519');
    expect(selo.chaveValida(publicaTexto(privateKey))).toBe(true);
    expect(selo.chaveValida('x25519:' + selo.b64url(Buffer.alloc(32)))).toBe(false);
    expect(selo.chaveValida('ed25519:' + selo.b64url(Buffer.alloc(32, 1)))).toBe(false);
    expect(selo.chaveValida('x25519:curta')).toBe(false);
    expect(selo.chaveValida(null)).toBe(false);
    expect(() => selo.selar({}, 'x25519:' + selo.b64url(Buffer.alloc(32)), meta)).toThrow('inválida');
    expect(selo.impressaoDaChave(publicaTexto(privateKey))).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('Sentry sem segredo fiscal', () => {
  test('corpo de rota do cofre/certificado sai inteiro', () => {
    const e = limparSegredosFiscais({ request: { url: 'https://api/companies/x/fiscal-certificate', data: { pfx_base64: 'AAAA', password: 'p' } } });
    expect(e.request.data).toBe(REMOVIDO);
    const f = limparSegredosFiscais({ request: { url: 'https://api/companies/x/sync/devices/dev_1/cofre-fiscal/material', data: '{}' } });
    expect(f.request.data).toBe(REMOVIDO);
  });

  test('campos com nome de segredo, em qualquer lugar e profundidade', () => {
    const e = limparSegredosFiscais({
      request: { url: 'https://api/nfce/config', data: { csc_id: '1', csc_token: 'TOKEN-TESTE', outro: { senha: 's' } } },
      extra: { selo: { ct: 'x' }, ok: 1 },
      contexts: { a: { password: 'p' } },
      breadcrumbs: [{ data: { pfx: 'AAA', url: '/x' } }, { message: 'sem data' }],
    });
    expect(JSON.stringify(e)).not.toMatch(/TOKEN-TESTE|"s"|AAA/);
    expect(e.request.data.csc_id).toBe('1');
    expect(e.request.data.outro.senha).toBe(REMOVIDO);
    expect(e.extra).toEqual({ selo: REMOVIDO, ok: 1 });
    expect(e.contexts.a.password).toBe(REMOVIDO);
    expect(e.breadcrumbs[0].data).toEqual({ pfx: REMOVIDO, url: '/x' });
    expect(e.breadcrumbs[1]).toEqual({ message: 'sem data' });
  });

  test('corpo em texto com segredo sai inteiro', () => {
    const e = limparSegredosFiscais({ request: { url: '/nfce/config', data: '{"csc_token":"x"}' } });
    expect(e.request.data).toBe(REMOVIDO);
  });
});

describe('sem a migration 531', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  test('rotas 503 MIGRATION_PENDENTE; lista com null', async () => {
    const db = require('../src/config/database');
    db.query.mockReset();
    db.query.mockRejectedValue(Object.assign(new Error('relation "sync_cofre_fiscal" does not exist'), { code: '42P01' }));
    const cofre = require('../src/services/sync/cofreFiscal');
    cofre._resetarParaTeste();
    await expect(cofre.estado('c', 'dev_X')).rejects.toMatchObject({ statusCode: 503, details: { code: 'MIGRATION_PENDENTE' } });
    // Depois do primeiro 42P01, nem consulta (cache de 10 min).
    const n = db.query.mock.calls.length;
    await expect(cofre.entregar('c', 'dev_X', 'u')).rejects.toMatchObject({ statusCode: 503 });
    expect(await cofre.resumoDaEmpresa('c')).toBeNull();
    await expect(cofre.aoRevogar('c', 'dev_X', 'u')).resolves.toBeUndefined();
    expect(db.query.mock.calls.length).toBe(n);
  });
});
