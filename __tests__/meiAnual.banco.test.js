// ============================================================
// AURA. — Números do MEI por ano (F1-1) — Postgres real
//
// "Agora" = 31/12/2026 23h30 em São Paulo (já 01/01/2027 em UTC).
// Loja A (MEI, comércio pelo CNAE):
//   V1  31/12/2025 23h30 SP   1000  → ano anterior, fora
//   V2  01/01/2026 00h10 SP    200  → dentro
//   V3  10/06/2026             500  cancelada → fora
//   T1  11/06/2026             300  troca (type 'troca') → fora pela venda;
//       lançamentos Troca - Venda 50 e Troca - Devolucao 20 → +30
//   V4  31/12/2026 23h30 SP    100  → dentro (ainda é 2026 em São Paulo)
//   V5  01/01/2027 00h10 SP   5000  → depois de hoje, fora
//   Faturamento do ano = 200 + 100 + 50 − 20 = 330.
// Loja B (mesmo dono, MEI aberto em julho/2026, sem CNAE): venda de 700.
// Cada CNPJ com os seus números (multi-CNPJ).
//
// F1-3 (Painel do MEI): faturamento_por_mes, 12 números que somam o ano.
// Loja C (MEI):
//   jan  venda 1000
//   mar  fiado (crediário) 400 → conta inteiro no dia da venda; a parcela
//        recebida em maio ('Crediario - Recebido', 100) não conta de novo
//   mar  cancelada 999 → fora
//   jun  Troca - Venda 80 e Troca - Devolucao 30 → +50
//   jul  venda 300 e devolução manual ('devolucao') de 25 → 275
//   ago  vendas 10,10 e 20,20 → 30,30 (centavos)
//   nov  30/11 23h30 SP (já 01/12 em UTC) 60 → novembro
//   dez  31/12 23h30 SP (já 2027 em UTC) 90 → dezembro
//   fora: 31/12/2025 23h30 SP (500) e 01/01/2027 00h10 SP (7000)
//   Ano = 1905,30.
//
// Tudo numa transação revertida no afterAll (padrão dos *.banco).
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const M = require('../src/services/meiAnual');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;

const dono = uuid();
const A = uuid();
const B = uuid();
const C = uuid();
const AGORA = new Date('2026-12-31T23:30:00-03:00');

async function venda(empresa, total, quando, { status = 'completed', type = 'sale', pagamento = 'pix' } = {}) {
  await client.query(
    `INSERT INTO sales (id, company_id, total_amount, payment_method, status, type, created_at)
     VALUES ($1, $2, $3, $7, $4, $5, $6::timestamptz)`,
    [uuid(), empresa, total, status, type, quando, pagamento]
  );
}

async function lancamento(empresa, type, category, amount, due) {
  await client.query(
    `INSERT INTO transactions (company_id, type, status, amount, description, category, due_date)
     VALUES ($1, $2, 'confirmed', $3, $4, $4, $5::date)`,
    [empresa, type, amount, category, due]
  );
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona Fixture')`,
    [dono, `mei-${dono.slice(0, 8)}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, is_primary, tax_regime, cnae_principal, opening_date)
     VALUES ($1, $3, 'A MEI', 'Loja A', true, 'mei', '4781400', '2019-03-01'),
            ($2, $3, 'B MEI', 'Loja B', false, 'mei', NULL, '2026-07-10'),
            ($4, $3, 'C MEI', 'Loja C', false, 'mei', '4781400', '2018-05-01')`,
    [A, B, dono, C]
  );

  await venda(A, 1000, '2025-12-31T23:30:00-03:00');
  await venda(A, 200, '2026-01-01T00:10:00-03:00');
  await venda(A, 500, '2026-06-10T10:00:00-03:00', { status: 'cancelled' });
  await venda(A, 300, '2026-06-11T10:00:00-03:00', { type: 'troca' });
  await lancamento(A, 'income', 'Troca - Venda', 50, '2026-06-11');
  await lancamento(A, 'expense', 'Troca - Devolucao', 20, '2026-06-11');
  await venda(A, 100, '2026-12-31T23:30:00-03:00');
  await venda(A, 5000, '2027-01-01T00:10:00-03:00');

  await venda(B, 700, '2026-08-01T12:00:00-03:00');

  await venda(C, 500, '2025-12-31T23:30:00-03:00');
  await venda(C, 1000, '2026-01-15T10:00:00-03:00');
  await venda(C, 400, '2026-03-10T10:00:00-03:00', { pagamento: 'crediario' });
  await lancamento(C, 'income', 'Crediario - Recebido', 100, '2026-05-10');
  await venda(C, 999, '2026-03-20T10:00:00-03:00', { status: 'cancelled' });
  await lancamento(C, 'income', 'Troca - Venda', 80, '2026-06-02');
  await lancamento(C, 'expense', 'Troca - Devolucao', 30, '2026-06-02');
  await venda(C, 300, '2026-07-05T10:00:00-03:00');
  await lancamento(C, 'expense', 'devolucao', 25, '2026-07-06');
  await venda(C, 10.1, '2026-08-01T10:00:00-03:00');
  await venda(C, 20.2, '2026-08-02T10:00:00-03:00');
  await venda(C, 60, '2026-11-30T23:30:00-03:00');
  await venda(C, 90, '2026-12-31T23:30:00-03:00');
  await venda(C, 7000, '2027-01-01T00:10:00-03:00');
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

describe('meiAnual — banco real', () => {
  test('faturamento do ano-calendário: 1/1 até hoje em São Paulo, sem cancelada, com troca líquida', async () => {
    const r = await M.faturamentoDoAno(A, { agora: AGORA, client });
    expect(r).toEqual({
      ano: 2026, de: '2026-01-01', ate: '2026-12-31', faturamento: 330,
      por_mes: [200, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 100],
    });
  });

  test('ano passado fecha em 31/12 (a venda de 31/12/2025 23h30 é de 2025)', async () => {
    const r = await M.faturamentoDoAno(A, { ano: 2025, agora: AGORA, client });
    expect(r.faturamento).toBe(1000);
  });

  test('números da loja A: comércio pelo CNAE, boleto de 2026, limite cheio', async () => {
    const r = await M.meiDaEmpresa(A, { agora: AGORA, client });
    expect(r).toMatchObject({
      company_id: A, e_mei: true, ano: 2026, hoje: '2026-12-31',
      atividade: 'comercio', atividade_origem: 'cnae',
      faturamento_do_ano: 330,
    });
    expect(r.boleto).toMatchObject({ inss: 81.05, icms: 1, iss: 0, cbs_ibs: 0, total: 82.05, boleto_confirmado: true });
    expect(r.limite).toMatchObject({ valor: 81000, anual: 81000, proporcional: false, tolerancia: 97200 });
    expect(r.situacao).toMatchObject({ faixa: 'dentro_do_limite', alert_level: null });
  });

  test('multi-CNPJ: a loja B tem os seus números (aberta em julho, limite proporcional)', async () => {
    const r = await M.meiDaEmpresa(B, { agora: AGORA, client });
    expect(r).toMatchObject({ company_id: B, faturamento_do_ano: 700, atividade: 'servico', atividade_origem: 'padrao' });
    expect(r.limite).toMatchObject({ valor: 40500, proporcional: true, meses_de_atividade: 6 });
    expect(r.boleto.total).toBe(86.05);
  });

  test('01/01/2027: limite e vendas de 2027; o boleto do mês ainda é de dez/2026 (competência)', async () => {
    const r = await M.meiDaEmpresa(A, { agora: new Date('2027-01-01T00:30:00-03:00'), client });
    expect(r.ano).toBe(2027);
    expect(r.competencia).toEqual({ ano: 2026, mes: 12, vencimento: '2027-01-20' });
    expect(r.boleto).toMatchObject({ ano: 2026, inss: 81.05, total: 82.05, boleto_confirmado: true, cbs_ibs: 0 });
    expect(r.limite.valor).toBe(110000);
    expect(r.faturamento_do_ano).toBe(5000);
  });

  test('em fevereiro de 2027 o boleto (competência jan/2027) sai sem INSS e não confirmado', async () => {
    const r = await M.meiDaEmpresa(A, { agora: new Date('2027-02-10T12:00:00-03:00'), client });
    expect(r.boleto).toMatchObject({ ano: 2027, inss: null, total: null, boleto_confirmado: false, cbs_ibs: 1, parte_conhecida: 2 });
  });
});

describe('meiAnual — faturamento mês a mês (F1-3, Painel do MEI)', () => {
  const emCentavos = (n) => Math.round(n * 100);
  const soma = (xs) => xs.reduce((a, b) => a + emCentavos(b), 0);

  test('12 números, jan..dez, somando exatamente o faturamento do ano', async () => {
    const r = await M.meiDaEmpresa(C, { agora: AGORA, client });
    expect(r.faturamento_do_ano).toBe(1905.3);
    expect(r.faturamento_por_mes).toEqual([1000, 0, 400, 0, 0, 50, 275, 30.3, 0, 0, 60, 90]);
    expect(soma(r.faturamento_por_mes)).toBe(emCentavos(r.faturamento_do_ano));
  });

  test('mesma regra da aba Receitas: o total bate com resultadoDoPeriodo', async () => {
    const { resultadoDoPeriodo } = require('../src/services/resultadoDoPeriodo');
    const rec = await resultadoDoPeriodo({ empresas: [C], de: '2026-01-01', ate: '2026-12-31', comProdutos: false, client });
    const ano = await M.faturamentoDoAno(C, { agora: AGORA, client });
    expect(ano.faturamento).toBe(rec.faturamento);
    const recA = await resultadoDoPeriodo({ empresas: [A], de: '2026-01-01', ate: '2026-12-31', comProdutos: false, client });
    expect((await M.faturamentoDoAno(A, { agora: AGORA, client })).faturamento).toBe(recA.faturamento);
  });

  test('virada em Brasília (loja A): a venda de 31/12 23h30 fica em dezembro', async () => {
    const r = await M.meiDaEmpresa(A, { agora: AGORA, client });
    expect(r.faturamento_por_mes).toEqual([200, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 100]);
    expect(soma(r.faturamento_por_mes)).toBe(emCentavos(r.faturamento_do_ano));
  });

  test('meses que ainda não chegaram saem 0', async () => {
    const r = await M.meiDaEmpresa(C, { agora: new Date('2026-07-31T12:00:00-03:00'), client });
    expect(r.faturamento_por_mes).toEqual([1000, 0, 400, 0, 0, 50, 275, 0, 0, 0, 0, 0]);
    expect(r.faturamento_do_ano).toBe(1725);
  });

  test('01/01/2027: o ano novo começa só com a venda de 2027', async () => {
    const r = await M.meiDaEmpresa(C, { agora: new Date('2027-01-01T00:30:00-03:00'), client });
    expect(r.faturamento_por_mes).toEqual([7000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(r.faturamento_do_ano).toBe(7000);
  });

  test('ano passado: os 12 meses de 2025', async () => {
    const r = await M.faturamentoDoAno(C, { ano: 2025, agora: AGORA, client });
    expect(r.por_mes[11]).toBe(500);
    expect(r.faturamento).toBe(500);
  });
});
