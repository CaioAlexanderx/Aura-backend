// ============================================================
// AURA. Regime a conferir de novo na Receita (F1-2 parte C) — Postgres real
//
// Prova no banco de verdade (migration 529 + nfce_emissions + nfse):
//   1. empresa marcada sem nota autorizada: a segunda consulta grava o
//      regime da Receita e tira a marca
//   2. empresa marcada com NFC-e autorizada fica de fora: regime e marca
//      ficam como estavam (ligar a nota não grava o regime)
//   3. o mesmo com NFS-e autorizada, NFS-e 'emitida' (variação do mesmo
//      grupo) e NFC-e cancelada (foi autorizada antes)
//   4. nota só rejeitada não conta: a empresa é conferida
// A consulta à Receita é falsa; nunca vai à rede.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
const userId = uuid();
const semNota = uuid();
const comNfce = uuid();
const comNfse = uuid();
const soRejeitada = uuid();
const comNfseEmitida = uuid();
const comNfceCancelada = uuid();
const todas = [semNota, comNfce, comNfse, soRejeitada, comNfseEmitida, comNfceCancelada];
const seguradas = [comNfce, comNfse, comNfseEmitida, comNfceCancelada];
// CNPJs de mentira (só o tamanho importa: a consulta é falsa).
const CNPJ = {
  [semNota]: '11222333000181', [comNfce]: '11444777000161', [comNfse]: '45723174000110',
  [soRejeitada]: '04252011000110', [comNfseEmitida]: '90000000000191', [comNfceCancelada]: '90000000000272',
};

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 4 });
  await pool.query(fs.readFileSync(path.join(__dirname, '../migrations/529_regime_reconferir.sql'), 'utf8'));
  await pool.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Regime')`,
    [userId, `fixture-${userId}@example.test`]
  );
  for (const id of todas) {
    await pool.query(
      `INSERT INTO companies (id, owner_id, legal_name, cnpj, tax_regime, regime_reconferir_desde)
       VALUES ($1, $2, 'Fixture Regime', $3, 'simples_nacional', NOW() - interval '1 day')`,
      [id, userId, CNPJ[id]]
    );
  }
  await pool.query(`INSERT INTO nfce_emissions (company_id, status) VALUES ($1, 'autorizada')`, [comNfce]);
  await pool.query(
    `INSERT INTO nfse (company_id, service_code, service_description, service_amount, iss_rate, iss_value, status)
     VALUES ($1, '0107', 'Servico de teste', 100, 2, 2, 'autorizada')`, [comNfse]);
  await pool.query(`INSERT INTO nfce_emissions (company_id, status) VALUES ($1, 'rejeitada')`, [soRejeitada]);
  await pool.query(
    `INSERT INTO nfse (company_id, service_code, service_description, service_amount, iss_rate, iss_value, status)
     VALUES ($1, '0107', 'Servico de teste', 100, 2, 2, 'emitida')`, [comNfseEmitida]);
  await pool.query(`INSERT INTO nfce_emissions (company_id, status) VALUES ($1, 'cancelada')`, [comNfceCancelada]);
});

afterAll(async () => {
  if (!pool) return;
  for (const [sql, params] of [
    [`DELETE FROM nfce_emissions WHERE company_id = ANY($1)`, [todas]],
    [`DELETE FROM nfse WHERE company_id = ANY($1)`, [todas]],
    [`DELETE FROM audit_log WHERE company_id = ANY($1)`, [todas]],
    [`DELETE FROM companies WHERE id = ANY($1)`, [todas]],
    [`DELETE FROM users WHERE id = $1`, [userId]],
  ]) {
    try { await pool.query(sql, params); } catch (e) { /* banco de CI e descartavel */ }
  }
  await pool.end();
});

test('so a empresa sem nota autorizada e conferida; as com nota ficam como estavam', async () => {
  const svc = require('../src/services/regimeReconferir');
  svc._esquecerColunaAusente();
  const consultados = [];
  const lookup = async (cnpj) => {
    consultados.push(cnpj);
    return { cnpj_raw: cnpj, suggested_regime: 'mei', regime_fonte: 'receita', regime_confirmar: false };
  };
  // Só as empresas deste teste (o banco de CI pode ter outras marcadas).
  const db = {
    query: (sql, params) => (/^\s*SELECT c\.id, c\.cnpj/.test(sql)
      ? pool.query(sql.replace('WHERE c.regime_reconferir_desde IS NOT NULL', 'WHERE c.regime_reconferir_desde IS NOT NULL AND c.id = ANY($3)'), [...params, todas])
      : pool.query(sql, params)),
  };
  jest.spyOn(console, 'log').mockImplementation(() => {});
  const resumo = await svc.reconferirRegimesPendentes({ db, lookup, auditar: async () => {} });

  expect(resumo.vistas).toBe(2);
  expect(consultados.sort()).toEqual([CNPJ[semNota], CNPJ[soRejeitada]].sort());

  const { rows } = await pool.query(
    'SELECT id, tax_regime::text AS tax_regime, regime_reconferir_desde FROM companies WHERE id = ANY($1)', [todas]);
  const por = Object.fromEntries(rows.map((r) => [r.id, r]));
  expect(por[semNota]).toMatchObject({ tax_regime: 'mei', regime_reconferir_desde: null });
  expect(por[soRejeitada]).toMatchObject({ tax_regime: 'mei', regime_reconferir_desde: null });
  for (const id of seguradas) {
    expect(por[id].tax_regime).toBe('simples_nacional');
    expect(por[id].regime_reconferir_desde).not.toBeNull();
  }
});
