// ============================================================
// AURA. — Freio de emergência da sincronização (ap-14)
//
//   1. versão: lê major.minor.patch, ignora sufixo, compara
//   2. MIN_CLIENT_VERSION ausente/inválida = 0.0.0; SYNC_ENABLED só desliga
//      com um "não" explícito
//   3. quem é desktop: X-Aura-App desktop[/versão] ou Origin app://aura
//   4. 426 CLIENT_TOO_OLD só para o desktop abaixo do mínimo; versão ausente
//      conta como abaixo só com mínimo > 0.0.0; navegador nunca
//   5. 423 SYNC_DISABLED global (sem banco) e por empresa; coluna ausente
//      (42703) = ligada, sem repetir a consulta
//   6. nas rotas de aparelhos: versão em tudo; sync desligada só no
//      cadastro e na renovação (listar e bloquear seguem)
//   7. GET/PUT /sync/estado: PUT só equipe Aura (do banco), 503 sem migration
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn() }));

const express = require('express');
const request = require('supertest');
const db = require('../src/config/database');
const freio = require('../src/services/sync/freio');

const EMPRESA = '3a95021d-62e2-417c-8863-b9c4f0a5e155';
const USER = '9b1c7f3e-0000-4000-8000-000000000001';
const ENV_ORIGINAL = { ...process.env };

beforeEach(() => {
  db.query.mockReset();
  freio._limparCache();
  delete process.env.SYNC_ENABLED;
  delete process.env.MIN_CLIENT_VERSION;
});
afterAll(() => { process.env = ENV_ORIGINAL; });

const req = (headers = {}) => ({ headers, params: { id: EMPRESA } });

describe('1. versão', () => {
  test('lê e ignora sufixo', () => {
    expect(freio.lerVersao('1.4.0')).toEqual([1, 4, 0]);
    expect(freio.lerVersao('1.4.0-beta.2')).toEqual([1, 4, 0]);
    expect(freio.lerVersao('2.0.1+build.7')).toEqual([2, 0, 1]);
    expect(freio.lerVersao('1.4')).toEqual([1, 4, 0]);
    expect(freio.lerVersao('v3')).toEqual([3, 0, 0]);
    expect(freio.lerVersao('')).toBeNull();
    expect(freio.lerVersao('abc')).toBeNull();
    expect(freio.lerVersao('1.x.0')).toBeNull();
    expect(freio.lerVersao(null)).toBeNull();
  });
  test('compara número a número (10 > 9)', () => {
    expect(freio.compararVersoes([0, 10, 0], [0, 9, 9])).toBe(1);
    expect(freio.compararVersoes([1, 0, 0], [1, 0, 0])).toBe(0);
    expect(freio.compararVersoes([0, 1, 0], [0, 1, 1])).toBe(-1);
  });
});

describe('2. variáveis', () => {
  test('MIN_CLIENT_VERSION ausente ou inválida = 0.0.0', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(freio.versaoMinima({})).toEqual([0, 0, 0]);
    expect(freio.versaoMinima({ MIN_CLIENT_VERSION: ' ' })).toEqual([0, 0, 0]);
    expect(freio.versaoMinima({ MIN_CLIENT_VERSION: 'lixo' })).toEqual([0, 0, 0]);
    expect(freio.versaoMinima({ MIN_CLIENT_VERSION: '0.2.0' })).toEqual([0, 2, 0]);
    warn.mockRestore();
  });
  test('SYNC_ENABLED: ausente liga; false/0/off desliga', () => {
    expect(freio.syncLigadaGlobal({})).toBe(true);
    expect(freio.syncLigadaGlobal({ SYNC_ENABLED: 'true' })).toBe(true);
    for (const v of ['false', 'FALSE', ' 0 ', 'off', 'no']) expect(freio.syncLigadaGlobal({ SYNC_ENABLED: v })).toBe(false);
  });
});

describe('3. quem é desktop', () => {
  test('cabeçalho e Origin', () => {
    expect(freio.clienteDaRequisicao(req({ 'x-aura-app': 'desktop/0.1.0' }))).toEqual({ desktop: true, versao: [0, 1, 0], versaoTexto: '0.1.0' });
    expect(freio.clienteDaRequisicao(req({ 'x-aura-app': 'Desktop' }))).toMatchObject({ desktop: true, versao: null });
    expect(freio.clienteDaRequisicao(req({ 'x-aura-app': 'desktop/lixo' }))).toMatchObject({ desktop: true, versao: null });
    expect(freio.clienteDaRequisicao(req({ origin: 'app://aura' }))).toMatchObject({ desktop: true, versao: null });
    expect(freio.clienteDaRequisicao(req({ 'x-aura-app': 'standalone' }))).toMatchObject({ desktop: false });
    expect(freio.clienteDaRequisicao(req({ 'x-aura-app': 'desktopx/1.0.0' }))).toMatchObject({ desktop: false });
    expect(freio.clienteDaRequisicao(req({ origin: 'https://app.getaura.com.br' }))).toMatchObject({ desktop: false });
  });
});

describe('4. versão mínima (426)', () => {
  const cli = (h) => freio.clienteDaRequisicao(req(h));
  test('mínimo 0.0.0: ninguém atualiza, nem sem versão', () => {
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'desktop' }), [0, 0, 0])).toBe(false);
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'desktop/0.0.1' }), [0, 0, 0])).toBe(false);
  });
  test('mínimo 0.2.0', () => {
    const min = [0, 2, 0];
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'desktop/0.1.9' }), min)).toBe(true);
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'desktop/0.2.0-beta.1' }), min)).toBe(false);
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'desktop/0.10.0' }), min)).toBe(false);
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'desktop' }), min)).toBe(true);
    expect(freio.precisaAtualizar(cli({ origin: 'app://aura' }), min)).toBe(true);
    expect(freio.precisaAtualizar(cli({}), min)).toBe(false);
    expect(freio.precisaAtualizar(cli({ 'x-aura-app': 'standalone' }), min)).toBe(false);
  });
  test('resposta', () => {
    const r = freio.conferirVersao(req({ 'x-aura-app': 'desktop/0.1.0' }), { MIN_CLIENT_VERSION: '0.2.0' });
    expect(r).toEqual({ status: 426, corpo: expect.objectContaining({ code: 'CLIENT_TOO_OLD', min_version: '0.2.0' }) });
    expect(freio.conferirVersao(req({ 'x-aura-app': 'desktop/0.2.0' }), { MIN_CLIENT_VERSION: '0.2.0' })).toBeNull();
  });
});

describe('5. sync desligada (423)', () => {
  test('global: sem banco', async () => {
    const r = await freio.conferirSyncLigada(EMPRESA, { SYNC_ENABLED: 'false' });
    expect(r).toEqual({ status: 423, corpo: expect.objectContaining({ code: 'SYNC_DISABLED', escopo: 'global' }) });
    expect(db.query).not.toHaveBeenCalled();
  });
  test('por empresa', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ sync_desligado_em: new Date(), sync_desligado_motivo: 'bug' }] });
    const r = await freio.conferirSyncLigada(EMPRESA, {});
    expect(r.status).toBe(423);
    expect(r.corpo.escopo).toBe('empresa');
    db.query.mockResolvedValueOnce({ rows: [{ sync_desligado_em: null }] });
    expect(await freio.conferirSyncLigada(EMPRESA, {})).toBeNull();
  });
  test('coluna ausente (42703) = ligada, e não consulta de novo', async () => {
    db.query.mockRejectedValueOnce(Object.assign(new Error('column does not exist'), { code: '42703' }));
    expect(await freio.conferirSyncLigada(EMPRESA, {})).toBeNull();
    expect(await freio.conferirSyncLigada(EMPRESA, {})).toBeNull();
    expect(db.query).toHaveBeenCalledTimes(1);
  });
  test('outro erro do banco sobe', async () => {
    db.query.mockRejectedValueOnce(Object.assign(new Error('caiu'), { code: '57P01' }));
    await expect(freio.conferirSyncLigada(EMPRESA, {})).rejects.toThrow('caiu');
  });
});

function appAparelhos() {
  const a = express();
  a.use(express.json());
  a.use((r, _res, next) => { r.user = { id: USER }; r.companyRole = 'owner'; next(); });
  a.use('/companies/:id/sync/devices', require('../src/routes/syncDevices'));
  // eslint-disable-next-line no-unused-vars
  a.use((err, r, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
  return a;
}

describe('6. rotas de aparelhos', () => {
  const base = `/companies/${EMPRESA}/sync/devices`;
  const DEV = 'dev_' + '0'.repeat(26);

  test('desktop velho: 426 em tudo, sem tocar no banco', async () => {
    process.env.MIN_CLIENT_VERSION = '0.2.0';
    const a = appAparelhos();
    const h = { 'X-Aura-App': 'desktop/0.1.0' };
    for (const r of [
      request(a).get(base).set(h),
      request(a).post(base).set(h).send({ nome: 'Caixa 1', plataforma: 'windows' }),
      request(a).post(`${base}/${DEV}/renovar`).set(h),
      request(a).delete(`${base}/${DEV}`).set(h),
    ]) {
      const res = await r;
      expect(res.status).toBe(426);
      expect(res.body).toMatchObject({ code: 'CLIENT_TOO_OLD', min_version: '0.2.0' });
    }
    expect(db.query).not.toHaveBeenCalled();
  });

  test('navegador com mínimo alto passa (lista normal)', async () => {
    process.env.MIN_CLIENT_VERSION = '9.0.0';
    db.query.mockResolvedValueOnce({ rows: [] });
    const res = await request(appAparelhos()).get(base);
    expect(res.status).toBe(200);
    expect(res.body.aparelhos).toEqual([]); // ap-54a: + nfce { emite_nfce }
  });

  test('SYNC_ENABLED=false: cadastro e renovação 423; listar segue', async () => {
    process.env.SYNC_ENABLED = 'false';
    const a = appAparelhos();
    const c = await request(a).post(base).set('X-Aura-App', 'desktop/0.1.0').send({ nome: 'Caixa 1', plataforma: 'windows' });
    expect(c.status).toBe(423);
    expect(c.body).toMatchObject({ code: 'SYNC_DISABLED', escopo: 'global' });
    const rn = await request(a).post(`${base}/${DEV}/renovar`);
    expect(rn.status).toBe(423);
    expect(db.query).not.toHaveBeenCalled();
    db.query.mockResolvedValueOnce({ rows: [] });
    expect((await request(a).get(base)).status).toBe(200);
  });

  test('empresa desligada: cadastro 423 escopo empresa', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ sync_desligado_em: new Date(), sync_desligado_motivo: null }] });
    const c = await request(appAparelhos()).post(base).send({ nome: 'Caixa 1', plataforma: 'windows' });
    expect(c.status).toBe(423);
    expect(c.body).toMatchObject({ code: 'SYNC_DISABLED', escopo: 'empresa' });
  });
});

function appEstado() {
  const a = express();
  a.use(express.json());
  a.use((r, _res, next) => { r.user = { id: USER }; r.companyRole = 'owner'; next(); });
  a.use('/companies/:id/sync/estado', require('../src/routes/syncEstado'));
  // eslint-disable-next-line no-unused-vars
  a.use((err, r, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
  return a;
}

describe('7. /sync/estado', () => {
  const base = `/companies/${EMPRESA}/sync/estado`;

  test('GET devolve ligada e min_version, mesmo para desktop velho', async () => {
    process.env.MIN_CLIENT_VERSION = '0.2.0';
    process.env.SYNC_ENABLED = 'false';
    db.query.mockResolvedValueOnce({ rows: [{ sync_desligado_em: null }] });
    const r = await request(appEstado()).get(base).set('X-Aura-App', 'desktop/0.1.0');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      sync_ligada: false, global_ligada: false, empresa_ligada: true,
      empresa_desligada_em: null, motivo: null, min_version: '0.2.0',
    });
  });

  test('PUT de quem não é da equipe: 403', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ is_staff: false, role: 'user' }] });
    const r = await request(appEstado()).put(base).send({ ligada: false });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('SOMENTE_EQUIPE_AURA');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('PUT sem ligada boolean: 400', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ is_staff: true }] });
    const r = await request(appEstado()).put(base).send({ ligada: 'nao' });
    expect(r.status).toBe(400);
  });

  test('PUT com migration pendente: 503 MIGRATION_PENDENTE', async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ is_staff: true }] })
      .mockRejectedValueOnce(Object.assign(new Error('column does not exist'), { code: '42703' }));
    const r = await request(appEstado()).put(base).send({ ligada: false });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('MIGRATION_PENDENTE');
  });
});
