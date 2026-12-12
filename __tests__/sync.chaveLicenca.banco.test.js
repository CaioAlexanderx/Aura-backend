// ============================================================
// AURA. — Chave da licença offline gerada pelo servidor (ap-07b,
// migration 501) — Postgres real
//
//   1. sem a variável: gera, cifra, grava e assina com ela
//   2. reinício (cache limpo): lê a MESMA chave do banco, não gera outra
//   3. o banco guarda só o envelope cifrado, nunca a chave crua
//   4. a variável, se existir, manda (não toca no banco)
//   5. sem CERT_MASTER_KEY ou sem a tabela: false, e assinar dá 503
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

const crypto = require('crypto');
const { Pool } = require('pg');
const lic = require('../src/services/sync/licencaOffline');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
const envAntes = { ...process.env };
const DADOS = { company_id: 'c', device_id: 'd', user_id: 'u', plano: 'negocio', modulos: ['pdv'] };

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  await client.query('DELETE FROM sync_chave_licenca');
});

afterAll(async () => {
  process.env = envAntes;
  lic._limparCache();
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

beforeEach(() => {
  lic._limparCache();
  delete process.env.OFFLINE_LICENSE_PRIVATE_KEY;
  process.env.CERT_MASTER_KEY = 'a'.repeat(64);
});

let publicaDaPrimeira;

test('1. sem a variável: gera, cifra, grava e assina', async () => {
  expect(() => lic.assinarLicenca(DADOS)).toThrow(lic.LicencaNaoConfigurada);
  expect(await lic.carregarChaveDoBanco(client)).toBe(true);
  const { rows } = await client.query('SELECT * FROM sync_chave_licenca');
  expect(rows).toHaveLength(1);
  publicaDaPrimeira = lic.chavePublicaTexto();
  expect(rows[0].publica).toBe(publicaDaPrimeira);
  const { licenca } = lic.assinarLicenca(DADOS);
  expect(lic.conferirLicenca(licenca, publicaDaPrimeira)).toMatchObject({ device_id: 'd' });
});

test('2. reinício: lê a mesma chave, não gera outra', async () => {
  expect(await lic.carregarChaveDoBanco(client)).toBe(true);
  expect(lic.chavePublicaTexto()).toBe(publicaDaPrimeira);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM sync_chave_licenca');
  expect(rows[0].n).toBe(1);
});

test('3. o banco só tem o envelope cifrado', async () => {
  const { rows } = await client.query('SELECT privada_cifrada FROM sync_chave_licenca');
  expect(rows[0].privada_cifrada).toMatch(/^v1:/);
  expect(rows[0].privada_cifrada).not.toMatch(/^MC4CAQAwBQYDK2Vw/); // início do PKCS#8 Ed25519 cru
  // chave-mestra errada não decifra: não carrega
  process.env.CERT_MASTER_KEY = 'b'.repeat(64);
  const erro = jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(await lic.carregarChaveDoBanco(client)).toBe(false);
  erro.mockRestore();
});

test('4. a variável manda', async () => {
  const der = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = der;
  const espiao = { query: jest.fn() };
  expect(await lic.carregarChaveDoBanco(espiao)).toBe(true);
  expect(espiao.query).not.toHaveBeenCalled();
  expect(lic.chavePublicaTexto()).not.toBe(publicaDaPrimeira);
});

test('5. sem chave-mestra ou sem a tabela: false e 503 continua', async () => {
  delete process.env.CERT_MASTER_KEY;
  expect(await lic.carregarChaveDoBanco(client)).toBe(false);
  expect(() => lic.assinarLicenca(DADOS)).toThrow(lic.LicencaNaoConfigurada);

  process.env.CERT_MASTER_KEY = 'a'.repeat(64);
  await client.query('SAVEPOINT sem_tabela');
  await client.query('DROP TABLE sync_chave_licenca');
  expect(await lic.carregarChaveDoBanco(client)).toBe(false);
  await client.query('ROLLBACK TO SAVEPOINT sem_tabela');
});
