// ============================================================
// AURA. — Toda consulta que ganhou o filtro do vale-presente roda no Postgres
// (22/12/2026, migration 532)
//
// Várias rotas engolem o erro da consulta e respondem 200 com zero: a resposta
// não prova que a consulta funciona. Aqui cada consulta é gravada quando roda:
//   1. nenhuma pode falhar;
//   2. toda linha do código com o filtro tem de ter rodado (a varredura lê src/);
//   3. na loja sem vale, o resultado é o mesmo da consulta sem o filtro;
//   4. depois de vender vale (hoje, no mês passado e no ano passado), a mesma
//      consulta dá o mesmo resultado, e sem o filtro daria outro.
// Uma transação revertida no fim. Dados fictícios.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { v4: uuid } = require('uuid');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/config/database', () => {
  const query = jest.fn();
  return { query, queryRetry: (...a) => query(...a), isTransientConnError: () => false, connect: jest.fn() };
});
// O plano não é o assunto: /prolabore recusa todo mundo hoje, com ou sem vale.
jest.mock('../src/middleware/auth', () => ({
  ...jest.requireActual('../src/middleware/auth'), requirePlan: () => (req, res, next) => next(),
}));
const db = require('../src/config/database');
const { abrir } = require('./helpers/bancoRevertido');
const { SEM_VALE, SEM_VALE_T } = require('../src/utils/valePresenteTexto');

jest.setTimeout(90000);
const SRC = path.join(__dirname, '..', 'src');
const dono = uuid(); const loja = uuid(); const vestido = uuid(); const pessoa = uuid(); const cliente = uuid(); const noite = uuid();
const token = (role) => ({ Authorization: `Bearer ${jwt.sign({ id: dono, role, plan: 'expansao', is_staff: role === 'admin' }, 'aura-test-secret-2026', { expiresIn: '1h' })}` });
const auth = token('client'); const equipe = token('admin');
const c = (resto) => `/api/v1/companies/${loja}${resto}`;
let banco; let app; let hoje; let mes;

// ── Gravador ────────────────────────────────────────────────
const gravadas = [];
const TEM_FILTRO = /pdv-vale-presente-|(<>\s*|, )'vale_presente'/;
const local = () => {
  const m = [...String(new Error().stack).matchAll(/[\\/]src[\\/]([^\s():]+\.js):(\d+)/g)].map((x) => [x[1].replace(/\\/g, '/'), Number(x[2])]);
  return m.filter(([f]) => f !== 'config/database.js');
};
const gravar = (fn) => (sql, params) => {
  if (typeof sql !== 'string' || !TEM_FILTRO.test(sql)) return fn(sql, params);
  const g = { sql, params: params ? [...params] : params, onde: local(), erro: null };
  gravadas.push(g);
  const p = fn(sql, params);
  p.catch((e) => { g.erro = `${e.code} ${e.message}`; });
  return p;
};

/** A consulta como era antes da 532. */
const semFiltro = (sql) => sql.split(SEM_VALE).join('TRUE').split(SEM_VALE_T).join('TRUE')
  .replace(/COALESCE\((\w+\.)?type,\s*'sale'\)\s*<>\s*'vale_presente'/g, 'TRUE')
  .replace(/NOT IN \('troca', 'vale_presente'\)/g, "NOT IN ('troca')")
  .replace(/AND idempotency_key NOT LIKE 'pdv-vale-presente-%'/g, '')
  .replace("v.idempotency_key LIKE 'pdv-vale-presente-%'", 'FALSE');
// O que muda de propósito com a venda do vale: contagem de registros (a venda e
// o lançamento existem), a linha do vale na lista do quadro e o sinal que manda
// o fechamento ler as formas em que o vale foi pago. Nenhum é valor de receita.
const MUDA_MESMO = {
  'routes/adminClients360.js': ['total_transactions', 'tx_30d', 'tx_7d', 'total_sales', 'sales_30d'],
  'services/clients360.js': ['tx_count', 'sale_count'],
  'routes/financialAnalysis.js': ['total_lancamentos'],
  'routes/financeiroInsights.js': ['tx_count'],
  'routes/transactions.js': ['total', 'qtd_coluna', 'ordem'],
  'services/caixaService.js': ['tem_vale_presente'],
};
const lerDeNovo = async (g, sql) => {
  const fora = MUDA_MESMO[g.onde[0][0]] || [];
  const linhas = await banco.q(sql || g.sql, g.params);
  return JSON.stringify(linhas.filter((l) => !String(l.idempotency_key || '').startsWith('pdv-vale-presente-')), (k, v) => (fora.includes(k) ? undefined : v));
};
// Onde o filtro nunca encontra um vale hoje; fica pela regra (toda soma de
// receita leva) e para o caso de a consulta mudar.
const SEM_EFEITO_HOJE = {
  'routes/financialAnalysis.js': 1, // melhores clientes: só descrição "Venda %"
  'routes/financeiroInsights.js': 2, // atrasados e linha do tempo: só pendentes, e o vale nasce confirmado
  'routes/guides.js': 3, // comércio e serviços: categorias product, commerce e service
  // a venda só de vale tem total 0, sem itens e sem sale_payments
  'services/caixaService.js': 3,
  'services/noites.js': 2,
};

beforeAll(async () => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  banco = await abrir(db);
  const { q } = banco;
  hoje = (await q(`SELECT ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date)::text AS d`))[0].d;
  mes = hoje.slice(0, 7);
  // Colunas e tabelas que o código já usava e as migrations não criam: sem
  // elas a consulta falha antes de chegar ao filtro. Somem no ROLLBACK.
  await q('ALTER TABLE transactions ADD COLUMN IF NOT EXISTS date DATE, ADD COLUMN IF NOT EXISTS customer_id UUID, ADD COLUMN IF NOT EXISTS retention_iss NUMERIC');
  await q('CREATE TABLE IF NOT EXISTS employee_goals (id UUID, company_id UUID, employee_id UUID, reference_month DATE, goal_amount NUMERIC, bonus_pct NUMERIC)');
  await q('CREATE TABLE IF NOT EXISTS recurring_transactions (company_id UUID, type TEXT, description TEXT, amount NUMERIC, category TEXT, day_of_month INT, is_active BOOLEAN)');
  await q('CREATE TABLE IF NOT EXISTS client_health_scores (company_id UUID, score INT, risk_level TEXT, activity_score INT, usage_score INT, payment_score INT, adoption_score INT)');
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS cnae_code TEXT, ADD COLUMN IF NOT EXISTS address TEXT');
  await q(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'`);
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`, [dono, `fx-${dono}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, pdv_settings) VALUES ($1, $2, 'Loja Teste', 'Loja Teste', 'expansao', '{"caixa_enabled":true}')`, [loja, dono]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1, $2, 'Vestido', 100, 40, 500)`, [vestido, loja]);
  await q(`INSERT INTO customers (id, company_id, name) VALUES ($1, $2, 'Cliente Teste')`, [cliente, loja]);
  await q(`INSERT INTO employees (id, company_id, name) VALUES ($1, $2, 'Pessoa Teste')`, [pessoa, loja]);
  await q(`INSERT INTO transactions (company_id, type, status, amount, description, category, due_date, paid_at) VALUES ($1, 'income', 'confirmed', 50, 'Aluguel de sala', 'Outros', $2, NOW()), ($1, 'expense', 'confirmed', 30, 'Luz', 'Energia', $2, NOW())`, [loja, hoje]);
  await q(`INSERT INTO pdv_noites (id, company_id, data, hora, atracao) VALUES ($1, $2, $3, '20:00', 'Banda Teste')`, [noite, loja, hoje]);
  ({ app } = require('../src/index'));
  db.query.mockImplementation(gravar(db.query.getMockImplementation()));
  const conectar = db.connect.getMockImplementation();
  db.connect.mockImplementation(async () => { const cl = await conectar(); return { ...cl, query: gravar(cl.query) }; });
});
afterAll(async () => { if (banco) await banco.fechar(); });

const vender = async (corpo) => {
  const r = await request(app).post(c('/pdv/sale')).set(auth).send({ employee_id: pessoa, ...corpo });
  expect([r.status, r.body.error]).toEqual([201, undefined]);
  return r.body;
};
/** Uma venda hoje, uma no mês passado e uma no ano passado, com o lançamento delas. */
async function venderEmTresDatas(corpo) {
  for (const atras of ['0 days', '1 month', '1 year']) {
    const { sale } = await vender(corpo);
    await banco.q(`UPDATE sales SET created_at = created_at - $2::interval, customer_id = COALESCE(customer_id, $3) WHERE id = $1`, [sale.id, atras, cliente]);
    await banco.q(`UPDATE transactions SET created_at = created_at - $2::interval, paid_at = paid_at - $2::interval, due_date = (due_date - $2::interval)::date,
        date = (due_date - $2::interval)::date, employee_id = $3, employee_name = 'Pessoa Teste', retention_iss = 1
      WHERE company_id = $4 AND idempotency_key LIKE '%' || $1::text`, [sale.id, atras, pessoa, loja]);
  }
}

/** Chama tudo o que tem uma consulta com o filtro. */
async function chamarTudo() {
  const de = `${mes}-01`; const ano = hoje.slice(0, 4);
  const rotas = [
    '/dashboard', '/dashboard/sparkline', '/dre', '/dre/monthly', '/dre/cashflow', '/dre-simples', '/dre-simples/evolution',
    '/financial/analysis', '/financial/analysis?period=week', `/financeiro/comparative?start=${de}&end=${hoje}`, `/financeiro/insights?start=${de}&end=${hoje}`,
    '/goals/tracking', '/alerts', '/cashflow', '/studio/painel', '/studio/preco-certo/custos', '/export/dre?format=csv', '/export/sales?format=csv',
    '/sales/analytics', '/sales?limit=5', '/pdv/summary', '/pdv/employee-ranking', '/pdv/sales-for-troca', '/transactions?limit=5',
    '/transactions/board?type=income',
    '/obligations/das-sn/pdf', '/obligations/dasn/report', '/obligations/das/auto-preview', '/obligations/defis/report',
    '/prolabore/preview', '/prolabore/distribution', '/caixa/status', '/ai/insights/financeiro', '/ai/insights/dashboard',
    ...['pgdas_d', 'dasn_simei', 'defis', 'pro_labore', 'fator_r', 'irpf_mei'].flatMap((s) => [`/guides/${s}?period=${s === 'pgdas_d' ? mes : ano}`]),
  ].map(c).concat(['/api/v1/me/dashboard', '/api/v1/me/sales/analytics', '/api/v1/me/sales?limit=5', '/api/v1/me/transactions?limit=5',
    `/api/v1/me/financeiro/comparative?start=${de}&end=${hoje}`, `/api/v1/me/financeiro/insights?start=${de}&end=${hoje}`]);
  for (const rota of rotas) expect([rota, (await request(app).get(rota).set(auth)).status]).toEqual([rota, 200]);
  // DAS do MEI: só responde para MEI.
  await banco.q(`UPDATE companies SET tax_regime = 'mei' WHERE id = $1`, [loja]);
  expect((await request(app).get(c('/obligations/das-mei/pdf')).set(auth)).status).toBe(200);
  // O /pdv/summary do app é o de pdv-summary-patch.js, montado antes; o de
  // pdv.js fica atrás dele e aqui é chamado direto.
  const soPdv = require('express')().use('/c/:id', require('../src/routes/pdv'));
  expect((await request(soPdv).get(`/c/${loja}/summary`)).status).toBe(200);
  const fechou = await request(app).post(c('/caixa/fechar')).set(auth).send({ dinheiro_contado: 0 });
  expect([fechou.status < 300, fechou.body.error]).toEqual([true, undefined]);
  for (const rota of [`/api/v1/admin/clients/${loja}/activity`, '/api/v1/admin/clients-360']) {
    expect([rota, (await request(app).get(rota).set(equipe)).status]).toEqual([rota, 200]);
  }
  const s = (nome) => require(`../src/services/${nome}`);
  for (const ctx of ['financeiro', 'marketing']) await s('aiContext').getContextData(loja, ctx);
  await s('clients360').listarClients360({ companyId: loja });
  await s('financialHistory').getFinancialHistory(loja, {});
  await s('financialHistory').getYearSummary(loja, Number(ano));
  await s('reportDataQueries').fetchSalesHeatmap(loja, de, hoje);
  await s('placarDoDia').montarPlacar(loja, hoje);
  // sem a view sales_liquid, o placar conta direto na tabela
  await s('placarDoDia').montarPlacar(loja, hoje, { db: { query: (sql, p) => (/sales_liquid/.test(sql) ? Promise.reject(Object.assign(new Error('x'), { code: '42P01' })) : db.query(sql, p)) } });
  await s('noites').resultadoDaNoite(db, loja, { id: noite, cache: 0 });
  await s('marketingAttribution').fetchVendas(loja, { customerIds: [cliente], fromTs: `${ano}-01-01`, toDatePlus: `${Number(ano) + 1}-01-01` });
  const h = s('obligationReportGenerator').HANDLERS; const pf = s('obligationReportHandlersPF');
  await h.das_sn_darf(loja); await h.nfe_emit(loja); await pf.carne_leao(loja); await pf.livro_caixa_pf(loja);
}

/** Cada linha de src/ com o filtro dentro de um SQL: { arquivo, linha, trecho }. */
function linhasComFiltro() {
  const saida = [];
  const andar = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return andar(p);
    if (!d.name.endsWith('.js')) return undefined;
    const texto = fs.readFileSync(p, 'utf8');
    const consts = Object.fromEntries([...texto.matchAll(/(?:var|const) (CANCEL_FILTER\w*) = "([^"]+)"/g)].map((m) => [m[1], m[2]]));
    texto.split('\n').forEach((bruta, i) => {
      if (/^\s*(\/\/|\*|\/\*|(var|const) CANCEL_FILTER)|require\(/.test(bruta)) return;
      let l = bruta;
      for (const [nome, valor] of [['SEM_VALE_T', SEM_VALE_T], ['SEM_VALE', SEM_VALE], ...Object.entries(consts).sort((a, b) => b[0].length - a[0].length)]) {
        l = l.split('${' + nome + '}').join(valor).split(`" + ${nome} + "`).join(valor).split(`' + ${nome} + '`).join(valor)
          .split(`" + ${nome} + `).join(valor + '"').split(`" + ${nome}`).join(valor + '"');
      }
      for (const parte of l.split(/["`]|\$\{[^}]*\}/)) {
        if (!TEM_FILTRO.test(parte) || /===|^const [A-Z]/.test(parte.trim())) continue;
        saida.push({ arquivo: path.relative(SRC, p).replace(/\\/g, '/'), linha: i + 1, trecho: parte.trim().replace(/^'\s*(.*?),?'(\s*\+)?$/, '$1') });
      }
    });
    return undefined;
  });
  andar(SRC);
  return saida;
}

test('toda consulta com o filtro roda sem erro, e na loja sem vale dá o mesmo de antes', async () => {
  expect((await request(app).post(c('/caixa/abrir')).set(auth).send({ troco_inicial: 0 })).status).toBeLessThan(300);
  await venderEmTresDatas({ items: [{ product_id: vestido, quantity: 1, unit_price: 100 }], payment_method: 'pix' });
  await chamarTudo();
  expect(gravadas.filter((g) => g.erro).map((g) => [g.onde[0], g.erro])).toEqual([]);

  const faltam = linhasComFiltro().filter(({ arquivo, trecho }, _, todas) => {
    const deste = arquivo === 'utils/quadroFinanceiro.js' ? 'routes/transactions.js' : arquivo;
    const lugares = new Map();
    for (const g of gravadas) {
      const l = g.onde.find(([f]) => f === deste);
      if (l) lugares.set(l[1], Math.max(lugares.get(l[1]) || 0, g.sql.split(trecho).length - 1));
    }
    const rodou = [...lugares.values()].reduce((s, n) => s + n, 0);
    return rodou < todas.filter((t) => t.arquivo === arquivo && t.trecho === trecho).length;
  });
  expect(faltam.map((f) => `${f.arquivo}:${f.linha} ${f.trecho.slice(0, 90)}`)).toEqual([]);

  for (const g of gravadas.filter((x) => /^\s*(--.*\n\s*)?(SELECT|WITH)/i.test(x.sql))) {
    const antiga = semFiltro(g.sql);
    expect([g.onde[0], TEM_FILTRO.test(antiga)]).toEqual([g.onde[0], false]);
    g.antes = await lerDeNovo(g);
    expect([g.onde[0], g.antes]).toEqual([g.onde[0], await lerDeNovo(g, antiga)]);
  }
});

test('com vale vendido, a mesma consulta dá o mesmo resultado; sem o filtro daria outro', async () => {
  const repetir = gravadas.filter((g) => g.antes !== undefined);
  expect((await request(app).post(c('/caixa/abrir')).set(auth).send({ troco_inicial: 0 })).status).toBeLessThan(300);
  await venderEmTresDatas({ items: [], vales_presente: [{ valor: 777.77 }], payment_method: 'pix' });
  const mudou = new Set(); const lugares = new Map();
  for (const g of repetir) {
    const lugar = g.onde[0].join(':');
    if (await lerDeNovo(g) !== g.antes) mudou.add(lugar);
    // a mesma consulta roda para receita e para despesa: basta uma delas pegar o vale
    lugares.set(lugar, lugares.get(lugar) || await lerDeNovo(g, semFiltro(g.sql)) !== g.antes);
  }
  expect([...mudou]).toEqual([]);
  const semEfeito = {};
  for (const [lugar, teve] of lugares) { const f = lugar.split(':')[0]; if (!teve) semEfeito[f] = (semEfeito[f] || 0) + 1; }
  expect(semEfeito).toEqual(SEM_EFEITO_HOJE);
});
