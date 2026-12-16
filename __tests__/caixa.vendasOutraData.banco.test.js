// ============================================================
// AURA. — Caixa: vendas com outra data no fechamento — Postgres real
//
// A venda lançada hoje com data de ontem entra no caixa de hoje e, na DRE, em
// ontem. fechar() e getSessao() devolvem `vendas_outras_datas` para a tela
// dizer isso. Nenhum total muda.
//   1. duas vendas de ontem (uma com pagamento dividido) somam num dia só
//   2. venda de hoje, venda cancelada e troca ficam de fora
//   3. recebimento de crediário de venda antiga (sale_payments na venda
//      original, lançada antes desta sessão) fica de fora
//   4. recebimento na mesma sessão não passa do valor da receita da venda
//   5. venda de ontem em outra sessão não aparece nesta
//   6. caixa aberto há dias: venda datada do dia da abertura fica de fora
//
// Mesmo padrão de caixa.fechamentoTrocas.banco.test.js: UMA transação
// revertida no afterAll.
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let caixaService;

const userId = uuid();
const companyId = uuid();

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN')    { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT')   { return client.query(`RELEASE SAVEPOINT rota_${sp}`); }
      if (s === 'ROLLBACK') { return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`); }
      return client.query(sql, params);
    },
    release: () => {},
  }));
  caixaService = require('../src/services/caixaService');
  caixaService._resetCache();

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Fixture Caixa')`,
    [userId, `fixture-${userId}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, pdv_settings)
     VALUES ($1, $2, 'Fixture Loja', '{"caixa_enabled": true}'::jsonb)`,
    [companyId, userId]
  );
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const HOJE = `(NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;

/** Uma venda com a receita e os pagamentos, como o POST /pdv/sale grava. */
async function venda({ dias = 0, pagamentos, sessao, receita, status = 'completed', tipo = 'sale', lancadaHa = '0' }) {
  const total = pagamentos.reduce((s, p) => s + p, 0);
  const { rows } = await client.query(
    `INSERT INTO sales (company_id, total_amount, payment_method, status, type, created_at)
     VALUES ($1, $2, 'pix', $3, $4, (${HOJE} - $5::int)::timestamp AT TIME ZONE 'America/Sao_Paulo') RETURNING id`,
    [companyId, total, status, tipo, dias]
  );
  const id = rows[0].id;
  await client.query(
    `INSERT INTO transactions (company_id, type, status, amount, description, category, due_date, paid_at, created_at, idempotency_key)
     VALUES ($1, 'income', 'confirmed', $2, 'Venda', 'Vendas', ${HOJE} - $3::int, NOW(), NOW() - $4::interval, $5)`,
    [companyId, receita != null ? receita : total, dias, lancadaHa, 'pdv-sale-' + id]
  );
  for (let i = 0; i < pagamentos.length; i++) {
    await client.query(
      `INSERT INTO sale_payments (sale_id, company_id, method, amount, sessao_id) VALUES ($1, $2, $3, $4, $5)`,
      [id, companyId, i === 0 ? 'pix' : 'dinheiro', pagamentos[i], sessao]
    );
  }
  return id;
}

async function abrirCaixa(abertoHa) {
  const sessao = await caixaService.abrir(companyId, userId, 0);
  // NOW() fica parado na transação do teste: a abertura vai para trás.
  await client.query(`UPDATE caixa_sessoes SET opened_at = NOW() - $2::interval WHERE id = $1`, [sessao.id, abertoHa]);
  return sessao;
}

async function dia(atras) {
  const { rows } = await client.query(`SELECT to_char(${HOJE} - $1::int, 'YYYY-MM-DD') AS d`, [atras]);
  return rows[0].d;
}

test('fechar e o detalhe dizem quanto entrou de vendas com outra data', async () => {
  const { rows: outra } = await client.query(
    `INSERT INTO caixa_sessoes (company_id, opened_by, troco_inicial, status, opened_at, closed_at)
     VALUES ($1, $2, 0, 'fechada', NOW() - interval '9 days', NOW() - interval '8 days') RETURNING id`,
    [companyId, userId]
  );
  const sessao = await abrirCaixa('0');

  // 1. duas de ontem, uma com pagamento dividido
  await venda({ dias: 1, pagamentos: [20], sessao: sessao.id });
  await venda({ dias: 1, pagamentos: [35, 50], sessao: sessao.id });
  // 4. de anteontem: 30 de entrada e 10 recebidos depois na mesma sessão
  await venda({ dias: 2, pagamentos: [30, 10], receita: 30, sessao: sessao.id });
  // 2. de hoje, cancelada e troca
  await venda({ dias: 0, pagamentos: [100], sessao: sessao.id });
  await venda({ dias: 1, pagamentos: [7], sessao: sessao.id, status: 'cancelled' });
  await venda({ dias: 1, pagamentos: [8], sessao: sessao.id, tipo: 'troca' });
  // 3. venda antiga, lançada antes desta sessão e recebida agora
  await venda({ dias: 5, pagamentos: [60], sessao: sessao.id, lancadaHa: '4 days' });
  // 5. venda de ontem em outra sessão
  await venda({ dias: 1, pagamentos: [99], sessao: outra[0].id });

  const antes = (await caixaService.getStatus(companyId)).sessao_ativa.totais_ao_vivo.geral;
  const f = await caixaService.fechar(companyId, userId, 0, null);

  const esperado = [
    { data: await dia(2), quantidade: 1, total: 30 },
    { data: await dia(1), quantidade: 2, total: 105 },
  ];
  expect(f.vendas_outras_datas).toEqual(esperado);
  // O que entra no caixa é o de sempre.
  expect(parseFloat(f.total_geral)).toBe(antes);

  const s = await caixaService.getSessao(companyId, sessao.id);
  expect(s.vendas_outras_datas).toEqual(esperado);
});

test('caixa aberto há dias: a venda datada do dia da abertura não é de outra data', async () => {
  const sessao = await abrirCaixa('2 days');
  await venda({ dias: 2, pagamentos: [25], sessao: sessao.id });
  await venda({ dias: 1, pagamentos: [40], sessao: sessao.id });

  const f = await caixaService.fechar(companyId, userId, 0, null);
  expect(f.vendas_outras_datas).toEqual([{ data: await dia(1), quantidade: 1, total: 40 }]);
});

test('sem venda de outra data: lista vazia', async () => {
  const sessao = await abrirCaixa('0');
  await venda({ dias: 0, pagamentos: [10], sessao: sessao.id });
  const f = await caixaService.fechar(companyId, userId, 0, null);
  expect(f.vendas_outras_datas).toEqual([]);
});
