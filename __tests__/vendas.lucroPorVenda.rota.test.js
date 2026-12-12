// ============================================================
// AURA. — Lucro por venda nas rotas (09/12/2026)
//
// GET /companies/:id/sales, GET /companies/:id/sales/:sale_id e GET /me/sales
// com o pool mockado. Dados fictícios.
//   1. sem lucro=1 a resposta não ganha campo novo (nem consulta nova);
//      listarVendas chamada como o app no ChatGPT chama sai igual
//   2. lucro=1 de quem não vê custo: pode_ver_custo false, sem lucro e
//      sem nenhuma consulta de custo
//   3. lucro=1 do dono: lucro por venda, stats.lucro e itens com itens=1
//   4. todas=1 sobe o teto do limit de 200 para 5000
//   5. detalhe: lucro da venda e de cada item; troca com lucro null no item
//   6. /me/sales: uma loja sem permissão de custo → sem lucro; todas
//      liberadas → lucro, stats.lucro e breakdown[i].lucro
// ============================================================
'use strict';

jest.mock('../src/config/database');
const db = require('../src/config/database');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const saleNumber = require('../src/utils/saleNumber');
const saleHidden = require('../src/utils/saleHidden');

const CID = 'loja-a';
const CID2 = 'loja-b';
const sqls = () => db.query.mock.calls.map(([s]) => String(s));
const temSqlDeLucro = () => sqls().some((s) => /AS devolvido|_rotulo_attrs|tv AS \(/.test(s));

// Permissões do membro por loja (null = dono).
let membro;
let tipoDoDetalhe;

const VENDAS = [
  { id: 'v1', company_id: CID, sale_number: 11, total_amount: 287.82, discount_amount: 31.98, payment_method: 'credit', status: 'completed', type: 'sale', cancelled_at: null, created_at: '2026-12-05T14:00:00Z', items_count: 2, returned_value: 0, transaction_id: null },
  { id: 'v2', company_id: CID, sale_number: 12, total_amount: 200, discount_amount: 0, payment_method: 'pix', status: 'completed', type: 'troca', cancelled_at: null, created_at: '2026-12-05T13:00:00Z', items_count: 1, returned_value: 150, transaction_id: null },
];

function instalarBanco() {
  db.query.mockImplementation((sql, params) => {
    const s = String(sql || '');
    if (/column_name = 'hidden_at'/.test(s)) return Promise.resolve({ rows: [{ n: '1' }] });
    if (/column_name = 'sale_number'/.test(s)) return Promise.resolve({ rows: [{ n: '1' }] });
    if (/to_regclass\('public\.matcon_deliveries'\)/.test(s)) return Promise.resolve({ rows: [{ ok: false }] });

    // lerConsulta (custo oculto, por loja)
    if (/cm\.role_label, cm\.permissions/.test(s) && /LIMIT 1/.test(s)) {
      const p = membro[params[0]];
      return Promise.resolve({ rows: [p === null ? { is_owner: true, role_label: null, permissions: null } : { is_owner: false, role_label: 'member', permissions: p }] });
    }
    // /me: permissão de custo das lojas da lista (uma consulta)
    if (/AS is_owner, cm\.role_label, cm\.permissions/.test(s) && /ANY\(\$1::uuid\[\]\)/.test(s)) {
      return Promise.resolve({ rows: params[0].map((id) => (membro[id] === null
        ? { id, is_owner: true, role_label: null, permissions: null }
        : { id, is_owner: false, role_label: 'member', permissions: membro[id] })) });
    }
    // getUserCompanies
    if (/SELECT DISTINCT ON \(c\.id\)/.test(s)) {
      return Promise.resolve({ rows: [
        { id: CID, trade_name: 'Loja Teste A', is_primary: true, created_at: '2026-01-01' },
        { id: CID2, trade_name: 'Loja Teste B', is_primary: false, created_at: '2026-02-01' },
      ] });
    }

    // Lucro: por venda, itens e totais
    if (/AS devolvido/.test(s)) {
      return Promise.resolve({ rows: params[0].map((id) => (id === 'v1' || id === 'S'
        ? { sale_id: id, company_id: CID, tipo: id === 'S' ? tipoDoDetalhe : 'sale', situacao: 'completed', total: 287.82, devolvido: 0, receita_com_custo: 287.82, custo: 168, itens_com_custo: 2, itens_sem_custo: 0 }
        : { sale_id: id, company_id: CID, tipo: 'troca', situacao: 'completed', total: 200, devolvido: 150, receita_com_custo: 0, custo: 0, itens_com_custo: 0, itens_sem_custo: 0 })) });
    }
    if (/_rotulo_attrs/.test(s)) {
      const sid = params[0][0] === 'S' ? 'S' : 'v1';
      return Promise.resolve({ rows: [
        { sale_id: sid, item_id: 'i1', nome: 'Legging Teste', qtd: 1, custo_unit: 98, com_custo: true, receita: 161.91, _rotulo_color_name: 'Preto', _rotulo_sku_suffix: 'PRETO-M', _rotulo_attrs: [{ attribute: 'Tamanho', value: 'M' }] },
        { sale_id: sid, item_id: 'i2', nome: 'Top Teste', qtd: 1, custo_unit: 70, com_custo: true, receita: 125.91, _rotulo_color_name: null, _rotulo_sku_suffix: null, _rotulo_attrs: null },
      ] });
    }
    if (/tv AS \(/.test(s)) {
      const rows = [{ company_id: CID, n_vendas: 1, faturamento: 287.82, receita_com_custo: 287.82, custo: 168, itens_com_custo: 2, itens_sem_custo: 0 }];
      if (/ANY\(\$1\)/.test(s)) rows.push({ company_id: CID2, n_vendas: 1, faturamento: 40, receita_com_custo: 40, custo: 10, itens_com_custo: 1, itens_sem_custo: 0 });
      return Promise.resolve({ rows });
    }

    // Lista
    if (/SELECT COUNT\(\*\)::int AS total/.test(s)) return Promise.resolve({ rows: [{ total: VENDAS.length }] });
    if (/AS active_sales/.test(s)) {
      const r = { total_sales: 2, active_sales: 2, cancelled_sales: 0, revenue: 337.82, avg_ticket: 287.82 };
      if (/GROUP BY s\.company_id/.test(s)) return Promise.resolve({ rows: [{ ...r, company_id: CID }] });
      return Promise.resolve({ rows: [r] });
    }
    if (/ORDER BY s\.created_at DESC/.test(s)) return Promise.resolve({ rows: VENDAS.map((v) => ({ ...v })) });

    // Detalhe
    if (/FROM sales s\s+LEFT JOIN customers/i.test(s)) {
      return Promise.resolve({ rows: [{ id: 'S', company_id: CID, type: tipoDoDetalhe, status: 'completed', sale_number: 11, total_amount: 287.82, created_at: '2026-12-05T14:00:00Z' }] });
    }
    if (/FROM sale_items si\s+LEFT JOIN products p ON p\.id = si\.product_id\s+WHERE si\.sale_id = \$1/i.test(s)) {
      return Promise.resolve({ rows: [
        { id: 'i1', quantity: '1', unit_price: '179.90', total_price: '179.90', product_name: 'Legging Teste' },
        { id: 'i2', quantity: '1', unit_price: '139.90', total_price: '139.90', product_name: 'Top Teste' },
      ] });
    }
    return Promise.resolve({ rows: [] });
  });
}

function appDaLoja() {
  const app = express();
  app.use(express.json());
  // Dono passa pela papel 'owner' do requireCompanyAccess; membro não.
  app.use((req, res, next) => {
    req.user = { id: 'u1' };
    next();
  });
  app.use('/companies/:id', (req, res, next) => {
    if (membro[req.params.id] === null) req.companyRole = 'owner';
    next();
  });
  app.use('/companies/:id/sales', require('../src/routes/sales'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
  return app;
}

const SEM_CUSTO = { pdv: true, estoque: true, painel: false };
const COM_FINANCEIRO = { pdv: true, financeiro: true, painel: false };

beforeEach(() => {
  db.query.mockReset();
  saleNumber._resetCache();
  saleHidden._resetCache();
  membro = { [CID]: null, [CID2]: null };
  tipoDoDetalhe = 'sale';
  instalarBanco();
});

const app = appDaLoja();

describe('GET /companies/:id/sales', () => {
  test('1. sem lucro=1: nenhum campo novo e nenhuma consulta nova', async () => {
    const res = await request(app).get(`/companies/${CID}/sales`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['limit', 'offset', 'sales', 'stats', 'total']);
    expect(Object.keys(res.body.stats).sort()).toEqual(['active_sales', 'avg_ticket', 'cancelled_sales', 'revenue', 'total_sales']);
    expect(Object.keys(res.body.sales[0]).sort()).toEqual([
      'cancelled_at', 'created_at', 'customer', 'discount_amount', 'exchange_of_sale_id', 'has_pending_delivery',
      'id', 'items_count', 'net_amount', 'payment_method', 'returned_value', 'sale_number', 'seller', 'status',
      'total_amount', 'transaction_id', 'type',
    ]);
    expect(temSqlDeLucro()).toBe(false);
    expect(sqls().some((s) => /cm\.permissions/.test(s))).toBe(false);
  });

  test('1b. listarVendas como o app no ChatGPT chama: igual à rota sem lucro', async () => {
    const { listarVendas } = require('../src/routes/sales');
    const viaRota = (await request(app).get(`/companies/${CID}/sales?limit=10`)).body;
    db.query.mockClear();
    const direto = await listarVendas(CID, { limit: 10, offset: 0 });
    expect(JSON.parse(JSON.stringify(direto))).toEqual(viaRota);
    expect(temSqlDeLucro()).toBe(false);
  });

  test('1c. listarVendas com lucro=1 mas sem opts: não vê custo', async () => {
    const { listarVendas } = require('../src/routes/sales');
    const r = await listarVendas(CID, { lucro: '1' });
    expect(r.pode_ver_custo).toBe(false);
    expect(r.sales[0].lucro).toBeUndefined();
    expect(temSqlDeLucro()).toBe(false);
  });

  test('2. lucro=1 de quem não vê custo: pode_ver_custo false e nada de lucro', async () => {
    membro[CID] = SEM_CUSTO;
    const res = await request(app).get(`/companies/${CID}/sales?lucro=1&itens=1`);
    expect(res.status).toBe(200);
    expect(res.body.pode_ver_custo).toBe(false);
    expect(res.body.stats.lucro).toBeUndefined();
    res.body.sales.forEach((s) => {
      expect(s.lucro).toBeUndefined();
      expect(s.itens).toBeUndefined();
    });
    expect(JSON.stringify(res.body)).not.toMatch(/"custo"|"lucro"|"margem_pct"|"itens"/);
    expect(temSqlDeLucro()).toBe(false);
  });

  test('3. lucro=1 do dono: lucro por venda, stats.lucro e itens', async () => {
    const res = await request(app).get(`/companies/${CID}/sales?lucro=1&itens=1`);
    expect(res.status).toBe(200);
    expect(res.body.pode_ver_custo).toBe(true);
    const [v1, v2] = res.body.sales;
    expect(v1.lucro).toEqual({
      situacao: 'ok', faturamento: 287.82, custo: 168, lucro: 119.82, margem_pct: 41.6,
      receita_com_custo: 287.82, receita_sem_custo: 0, itens_sem_custo: 0,
    });
    expect(v1.itens).toEqual([
      { nome: 'Legging Teste', variacao: 'M', quantidade: 1, receita: 161.91, custo_unitario: 98, custo: 98, lucro: 63.91, margem_pct: 39.5, sem_custo: false },
      { nome: 'Top Teste', variacao: null, quantidade: 1, receita: 125.91, custo_unitario: 70, custo: 70, lucro: 55.91, margem_pct: 44.4, sem_custo: false },
    ]);
    expect(v2.lucro).toMatchObject({ situacao: 'troca', faturamento: 50, lucro: null });
    expect(v2.itens).toEqual([]);
    expect(res.body.stats.lucro).toEqual({
      n_vendas: 1, faturamento: 287.82, custo: 168, lucro: 119.82, margem_pct: 41.6,
      receita_com_custo: 287.82, receita_sem_custo: 0, itens_sem_custo: 0,
    });
    // Os totais usam o mesmo WHERE da lista, sem a condição de "excluída da lista".
    const totais = sqls().find((s) => /tv AS \(/.test(s));
    expect(totais).toMatch(/s\.company_id = \$1/);
    expect(totais).not.toMatch(/hidden_at/);
  });

  test('3b. membro com Financeiro vê o lucro', async () => {
    membro[CID] = COM_FINANCEIRO;
    const res = await request(app).get(`/companies/${CID}/sales?lucro=1`);
    expect(res.body.pode_ver_custo).toBe(true);
    expect(res.body.sales[0].lucro.situacao).toBe('ok');
    expect(res.body.sales[0].itens).toBeUndefined();
    expect(sqls().some((s) => /_rotulo_attrs/.test(s))).toBe(false);
  });

  test('4. todas=1 sobe o teto de 200 para 5000', async () => {
    const sem = await request(app).get(`/companies/${CID}/sales?limit=3000`);
    expect(sem.body.limit).toBe(200);
    const com = await request(app).get(`/companies/${CID}/sales?limit=3000&todas=1`);
    expect(com.body.limit).toBe(3000);
    const teto = await request(app).get(`/companies/${CID}/sales?limit=99999&todas=1`);
    expect(teto.body.limit).toBe(5000);
    const lista = db.query.mock.calls.filter(([s]) => /ORDER BY s\.created_at DESC/.test(String(s))).pop();
    expect(lista[1].slice(-2)).toEqual([5000, 0]);
  });
});

describe('GET /companies/:id/sales/:sale_id', () => {
  test('5. sem lucro=1: nada novo', async () => {
    const res = await request(app).get(`/companies/${CID}/sales/S`);
    expect(res.status).toBe(200);
    expect(res.body.pode_ver_custo).toBeUndefined();
    expect(res.body.sale.lucro).toBeUndefined();
    expect(res.body.items[0].lucro).toBeUndefined();
    expect(temSqlDeLucro()).toBe(false);
  });

  test('5b. lucro=1 do dono: lucro da venda e de cada item', async () => {
    const res = await request(app).get(`/companies/${CID}/sales/S?lucro=1`);
    expect(res.status).toBe(200);
    expect(res.body.pode_ver_custo).toBe(true);
    expect(res.body.sale.lucro).toMatchObject({ situacao: 'ok', lucro: 119.82, margem_pct: 41.6 });
    expect(res.body.items.map((i) => i.lucro)).toEqual([
      { receita: 161.91, custo_unitario: 98, custo: 98, lucro: 63.91, margem_pct: 39.5, sem_custo: false },
      { receita: 125.91, custo_unitario: 70, custo: 70, lucro: 55.91, margem_pct: 44.4, sem_custo: false },
    ]);
  });

  test('5c. troca: lucro null no item', async () => {
    tipoDoDetalhe = 'troca';
    const res = await request(app).get(`/companies/${CID}/sales/S?lucro=1`);
    expect(res.body.sale.lucro).toMatchObject({ situacao: 'troca', lucro: null });
    res.body.items.forEach((i) => expect(i.lucro).toBeNull());
  });

  test('5d. quem não vê custo: pode_ver_custo false, sem lucro', async () => {
    membro[CID] = SEM_CUSTO;
    const res = await request(app).get(`/companies/${CID}/sales/S?lucro=1`);
    expect(res.body.pode_ver_custo).toBe(false);
    expect(res.body.sale.lucro).toBeUndefined();
    res.body.items.forEach((i) => expect(i.lucro).toBeUndefined());
    expect(temSqlDeLucro()).toBe(false);
  });
});

describe('GET /me/sales', () => {
  const meApp = express();
  meApp.use(express.json());
  meApp.use('/me', require('../src/routes/meAggregates'));
  const token = jwt.sign({ id: 'u1', plan: 'negocio' }, process.env.JWT_SECRET);
  const get = (q) => request(meApp).get('/me/sales' + q).set('Authorization', 'Bearer ' + token);

  test('6. sem lucro=1: nenhum campo novo', async () => {
    const res = await get('');
    expect(res.status).toBe(200);
    expect(res.body.pode_ver_custo).toBeUndefined();
    expect(res.body.stats.lucro).toBeUndefined();
    expect(res.body.breakdown[0].lucro).toBeUndefined();
    expect(res.body.sales[0].lucro).toBeUndefined();
    expect(temSqlDeLucro()).toBe(false);
  });

  test('6b. uma loja sem permissão de custo: a resposta sai sem lucro', async () => {
    membro[CID2] = SEM_CUSTO;
    const res = await get('?lucro=1&itens=1');
    expect(res.status).toBe(200);
    expect(res.body.pode_ver_custo).toBe(false);
    expect(res.body.stats.lucro).toBeUndefined();
    res.body.breakdown.forEach((b) => expect(b.lucro).toBeUndefined());
    res.body.sales.forEach((s) => { expect(s.lucro).toBeUndefined(); expect(s.itens).toBeUndefined(); });
    expect(temSqlDeLucro()).toBe(false);
    // Uma consulta só para a permissão das lojas.
    expect(sqls().filter((s) => /AS is_owner, cm\.role_label/.test(s))).toHaveLength(1);
  });

  test('6c. filtrando a loja em que vê custo: lucro volta', async () => {
    membro[CID2] = SEM_CUSTO;
    const res = await get(`?lucro=1&company_id=${CID}`);
    expect(res.body.pode_ver_custo).toBe(true);
    expect(res.body.sales[0].lucro.situacao).toBe('ok');
  });

  test('6d. todas liberadas: lucro, stats.lucro e breakdown[i].lucro', async () => {
    membro[CID2] = COM_FINANCEIRO;
    const res = await get('?lucro=1&todas=1&limit=1000');
    expect(res.status).toBe(200);
    expect(res.body.limit).toBe(1000);
    expect(res.body.pode_ver_custo).toBe(true);
    expect(res.body.sales[0].lucro).toMatchObject({ situacao: 'ok', lucro: 119.82 });
    expect(res.body.sales[1].lucro).toMatchObject({ situacao: 'troca', faturamento: 50 });
    expect(res.body.stats.lucro).toMatchObject({ n_vendas: 2, faturamento: 327.82, custo: 178, lucro: 149.82 });
    expect(res.body.breakdown.map((b) => [b.company_id, b.lucro.lucro])).toEqual([[CID, 119.82], [CID2, 30]]);
  });

  test('6e. staff vê sem consultar permissão', async () => {
    membro[CID2] = SEM_CUSTO;
    const staff = jwt.sign({ id: 'u1', plan: 'negocio', role: 'admin' }, process.env.JWT_SECRET);
    const res = await request(meApp).get('/me/sales?lucro=1').set('Authorization', 'Bearer ' + staff);
    expect(res.body.pode_ver_custo).toBe(true);
    expect(sqls().some((s) => /AS is_owner, cm\.role_label/.test(s))).toBe(false);
  });
});
