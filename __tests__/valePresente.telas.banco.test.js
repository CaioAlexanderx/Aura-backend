// ============================================================
// AURA. — Vender um vale-presente não muda número de receita em tela nenhuma
// — Postgres real (22/12/2026). Parecer fiscal, condições 1, 4 e 6.
//
// Pelo app inteiro (src/index.js): cada leitura que soma receita é chamada
// antes e depois de vender um vale de R$ 777,77. A resposta tem de ser a mesma
// (o SQL de cada uma roda de verdade). Depois a compra paga com ele soma.
// Uma transação revertida no fim. Dados fictícios.
// ============================================================
'use strict';

const { v4: uuid } = require('uuid');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/config/database', () => {
  const query = jest.fn();
  return { query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() };
});
const db = require('../src/config/database');
const { abrir } = require('./helpers/bancoRevertido');

jest.setTimeout(60000);
const dono = uuid(); const loja = uuid(); const vestido = uuid();
const auth = { Authorization: `Bearer ${jwt.sign({ id: dono, role: 'client', plan: 'expansao' }, 'aura-test-secret-2026', { expiresIn: '1h' })}` };
let banco; let app; let hoje; let mes;
const c = (resto) => `/api/v1/companies/${loja}${resto}`;

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  banco = await abrir(db);
  hoje = (await banco.q(`SELECT ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date)::text AS d`))[0].d;
  mes = hoje.slice(0, 7);
  await banco.q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [dono, `fx-${dono}@example.test`]);
  await banco.q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, subscription_status) VALUES ($1, $2, 'Loja Teste', 'Loja Teste', 'expansao', 'active', 'active')`, [loja, dono])
    .catch(() => banco.q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan) VALUES ($1, $2, 'Loja Teste', 'Loja Teste', 'expansao')`, [loja, dono]));
  await banco.q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1, $2, 'Vestido', 100, 40, 500)`, [vestido, loja]);
  // Tabelas que existem em produção e não nas migrations: vazias, some no ROLLBACK.
  await banco.q(`CREATE TABLE IF NOT EXISTS employee_goals (id UUID, company_id UUID, employee_id UUID, reference_month DATE, goal_amount NUMERIC, bonus_pct NUMERIC)`);
  await banco.q(`CREATE TABLE IF NOT EXISTS recurring_transactions (company_id UUID, type TEXT, description TEXT, amount NUMERIC, category TEXT, day_of_month INT, is_active BOOLEAN)`);
  ({ app } = require('../src/index'));
});
afterAll(async () => { if (banco) await banco.fechar(); });

const vender = async (corpo) => {
  const r = await request(app).post(c('/pdv/sale')).set(auth).send(corpo);
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return r.body;
};
// Horário da resposta não é número de receita; "lancamentos" conta linhas do
// Financeiro, e a entrada do vale é uma linha de verdade.
const limpo = (corpo) => JSON.parse(JSON.stringify(corpo), (k, v) => (/^(generated_at|gerado_em|updated_at|timestamp|as_of|calculated_at|computed_at|ts|lancamentos)$/.test(k) ? undefined : v));

const ROTAS = () => [
  c('/dashboard'), c('/dashboard/sparkline'), c('/dre'), c('/dre/monthly'), c('/dre/cashflow'),
  c('/dre-simples'), c('/dre-simples/evolution'), c('/financial/analysis'),
  c(`/financeiro/comparative?start=${mes}-01&end=${hoje}`), c(`/financeiro/insights?start=${mes}-01&end=${hoje}`),
  c('/goals/tracking'),
  c('/alerts'), c('/cashflow'), c('/studio/painel'), c('/studio/preco-certo/custos'), c('/export/dre'), c('/export/sales'), c('/sales/analytics'),
  c('/obligations/dasn/report'), c('/obligations/das/auto-preview'), c('/obligations/defis/report'),
  c(`/pdv/summary?date=${hoje}`), c(`/financeiro/resultado?de=${hoje}&ate=${hoje}`),
  '/api/v1/me/dashboard', '/api/v1/me/sales/analytics', '/api/v1/me/marketing/results',
  `/api/v1/me/financeiro/comparative?start=${mes}-01&end=${hoje}`, `/api/v1/me/financeiro/insights?start=${mes}-01&end=${hoje}`,
];

test('nenhuma tela que soma receita muda com a venda do vale, e todas respondem', async () => {
  await vender({ items: [{ product_id: vestido, quantity: 1, unit_price: 100 }], payment_method: 'pix' });
  const ler = async () => {
    const saida = {};
    for (const rota of ROTAS()) {
      const r = await request(app).get(rota).set(auth);
      saida[rota] = [r.status, /json/.test(r.type) ? limpo(r.body) : String(r.text || '').split('\n').filter((l) => !/gerado em/i.test(l))];
    }
    return saida;
  };
  const antes = await ler();
  const situacao = Object.fromEntries(Object.entries(antes).map(([k, [s]]) => [k.replace(loja, ':id'), s]));
  expect(Object.entries(situacao).filter(([, s]) => s !== 200)).toEqual([]);
  const r = await vender({ items: [], vales_presente: [{ valor: 777.77 }], payment_method: 'pix' });
  const depois = await ler();
  for (const k of Object.keys(antes)) expect([k, depois[k]]).toEqual([k, antes[k]]);

  // usar o vale: aí sim é venda
  await vender({ items: [{ product_id: vestido, quantity: 1, unit_price: 777.77 }], payments: [{ method: 'vale_presente', value: 777.77, codigo: r.vale_presente.vendidos[0].codigo }] });
  const painel = await request(app).get('/api/v1/me/dashboard').set(auth);
  expect(JSON.stringify(painel.body)).toContain('877.77');
});

test('listas: Financeiro mostra a entrada com o nome certo, sem somar; Vendas mostra a venda do vale', async () => {
  for (const base of [c('/transactions?limit=50'), '/api/v1/me/transactions?limit=50']) {
    const r = await request(app).get(base).set(auth);
    expect([base, r.status]).toEqual([base, 200]);
    const lista = r.body.transactions || r.body.data || r.body.items || [];
    expect(lista.some((t) => t.category === 'Vale-presente vendido')).toBe(true);
    const receita = r.body.summary && (r.body.summary.income ?? r.body.summary.receitas);
    if (receita !== undefined && receita !== null) expect(Number(receita)).toBeCloseTo(877.77, 2);
  }
  const v = await request(app).get('/api/v1/me/sales?limit=50').set(auth);
  expect(v.status).toBe(200);
  expect(v.body.sales.filter((s) => s.type === 'vale_presente').map((s) => s.vale_presente_vendido)).toEqual([777.77]);
  expect(Number(v.body.stats.revenue)).toBeCloseTo(877.77, 2);
});

// ── Complemento do parecer (22/12/2026) ─────────────────────
// O dinheiro do vale é adiantamento da cliente: vira receita só quando o vale é usado.
const pegar = async (rota) => {
  const r = await request(app).get(rota).set(auth);
  expect([rota, r.status]).toEqual([rota, 200]);
  return r;
};
const r2 = (n) => Math.round(Number(n) * 100) / 100;
/**
 * O DRE que a lojista vê (simples e completo) é montado no app com a lista de
 * lançamentos confirmados, sem a linha do vale (utils/dreReport.ts): a lista
 * precisa trazer idempotency_key, numa loja e no consolidado.
 */
async function doApp() {
  const saida = {};
  for (const [nome, rota] of [['dreDoApp', c('/transactions?limit=100')], ['dreDoAppConsolidado', '/api/v1/me/transactions?limit=100']]) {
    const { body } = await pegar(rota);
    const conf = (body.transactions || body.data || body.items).filter((t) => t.status === 'confirmed' && !String(t.idempotency_key || '').startsWith('pdv-vale-presente-'));
    const soma = (tipo) => r2(conf.filter((t) => t.type === tipo).reduce((x, t) => x + Number(t.amount), 0));
    saida[nome] = soma('income'); saida[nome + 'Resultado'] = r2(soma('income') - soma('expense'));
  }
  return saida;
}
/** Receita e despesa em cada DRE, no faturamento e no resumo do Financeiro; e as formas de pagamento. */
async function numeros() {
  const dre = (await pegar(c('/dre'))).body;
  const simples = (await pegar(c('/dre-simples/evolution'))).body.months.find((m) => m.month === mes) || {};
  const mensal = (await pegar(c('/dre/monthly'))).body.find((m) => m.month === mes) || {};
  const csv = (await pegar(c('/export/dre?format=csv'))).text;
  const lista = (await pegar(c('/transactions?limit=100'))).body;
  const vendas = (await pegar(c('/sales/analytics'))).body;
  const porForma = (corpo) => Object.fromEntries(corpo.by_payment.map((p) => [p.method, r2(p.total_revenue)]));
  const formas = porForma(vendas);
  expect(porForma((await pegar('/api/v1/me/sales/analytics')).body)).toEqual(formas); // uma loja e consolidado
  return {
    dre: r2(dre.income.total), dreDespesas: r2(dre.expenses.total), dreLucro: r2(dre.summary.lucro_liquido),
    simples: r2(simples.receita || 0), simplesDespesa: r2(simples.despesa || 0),
    mensal: r2(mensal.receita || 0), mensalDespesa: r2(mensal.despesa || 0),
    csvResultado: r2((csv.match(/Resultado L[^\d-]*(-?[\d.]+)/) || [])[1] || 0),
    csvTemVale: /Vale-presente vendido/.test(csv),
    entrou: r2(lista.summary.income), saiu: r2(lista.summary.expenses),
    pix: formas.pix || 0, vale: formas.vale_presente || 0,
    ...(await doApp()),
    linhas: (lista.transactions || lista.data || lista.items).map((t) => ({ tipo: t.type, categoria: t.category, valor: r2(t.amount) })),
  };
}
const RECEITAS = ['dreDoApp', 'dreDoAppResultado', 'dreDoAppConsolidado', 'dreDoAppConsolidadoResultado', 'mensal', 'csvResultado', 'entrou'];
// Rotas antigas, sem tela no app, com conta própria de receita: o vale não pode
// mudar o resultado delas em relação à mesma compra toda em Pix.
const ANTIGAS = ['dre', 'dreLucro', 'simples'];
const soNumeros = ({ linhas, ...n }) => n;

test('compra de R$ 100 com R$ 60 de vale e R$ 40 em Pix: receita de R$ 100 nos DREs, e só R$ 40 em Pix', async () => {
  const v = await vender({ items: [], vales_presente: [{ valor: 60 }], payment_method: 'pix' });
  const a = await numeros();
  await vender({ items: [{ product_id: vestido, quantity: 1, unit_price: 100 }], payments: [
    { method: 'vale_presente', value: 60, codigo: v.vale_presente.vendidos[0].codigo }, { method: 'pix', value: 40 }] });
  const b = await numeros();
  await vender({ items: [{ product_id: vestido, quantity: 1, unit_price: 100 }], payment_method: 'pix' });
  const d = await numeros(); // a mesma compra, toda em Pix
  expect(RECEITAS.map((k) => [k, r2(b[k] - a[k])])).toEqual(RECEITAS.map((k) => [k, 100]));
  for (const k of [...RECEITAS, ...ANTIGAS]) expect([k, r2(b[k] - a[k])]).toEqual([k, r2(d[k] - b[k])]);
  expect([r2(b.pix - a.pix), r2(b.vale - a.vale)]).toEqual([40, 60]);
  expect([b.saiu, b.dreDespesas, b.csvTemVale]).toEqual([a.saiu, a.dreDespesas, false]);
});

test('vender e estornar o vale: nada soma em receita, nada vira despesa, e a entrada sai do Financeiro', async () => {
  const a = await numeros();
  const v = await vender({ items: [], vales_presente: [{ valor: 90 }], payment_method: 'pix' });
  const vendido = await numeros();
  expect(soNumeros(vendido)).toEqual(soNumeros(a));
  expect(vendido.linhas.filter((l) => l.valor === 90)).toEqual([{ tipo: 'income', categoria: 'Vale-presente vendido', valor: 90 }]);
  const r = await request(app).post(c(`/sales/${v.sale.id}/cancel`)).set(auth).send({ reason: 'teste' });
  expect(r.status).toBe(200);
  expect(await numeros()).toEqual(a);
});
