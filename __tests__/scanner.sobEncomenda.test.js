// O bipe do Caixa devolve sob_encomenda pela mesma regra do Estoque
// (utils/sobEncomenda.js): personalizável com customization_config.
jest.mock('../src/config/database');
const db = require('../src/config/database');
const express = require('express');
const request = require('supertest');

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 'user-1' }; next(); },
  requireCompanyAccess: () => (req, res, next) => next(),
  requirePlan: () => (req, res, next) => next(),
  requireRole: () => (req, res, next) => next(),
}));

const { sobEncomendaSql } = require('../src/utils/sobEncomenda');
const scannerRouter = require('../src/routes/scanner');
const app = express();
app.use(express.json());
app.use('/companies/:id/pdv', scannerRouter);

const REGRA = sobEncomendaSql('p.').replace(/\s+/g, ' ');
const sqls = () => db.query.mock.calls.map(([s]) => s.replace(/\s+/g, ' '));

beforeEach(() => { db.query = jest.fn(); });

// Responde só a consulta escolhida, com a linha dada.
const responde = (teste, row) => db.query.mockImplementation(async (sql) => (
  teste.test(sql) ? { rows: [row] } : { rows: [] }));

describe.each([
  ['barcode', /pv\.barcode/, false, 'barcode'],
  ['variante', /pv\.barcode=ANY/, true, 'variant_barcode'],
  ['SKU', /p\.sku=\$2/, false, 'sku'],
])('GET /pdv/scan/:code por %s', (_nome, teste, ehVariante, source) => {
  const base = { id: 'p1', name: 'Peça', price: '10', ...(ehVariante ? { variant_id: 'v1' } : {}) };
  const pelo = ehVariante ? teste : (source === 'barcode' ? /p\.barcode=ANY/ : teste);

  it('personalizável com config dá true', async () => {
    responde(pelo, { ...base, sob_encomenda: true });
    const res = await request(app).get('/companies/c1/pdv/scan/123');
    expect(res.body.source).toBe(source);
    expect(res.body.product.sob_encomenda).toBe(true);
    expect(sqls().some((s) => s.includes(REGRA))).toBe(true);
  });

  it('produto comum dá false (também sem o campo na linha)', async () => {
    responde(pelo, { ...base, sob_encomenda: false });
    expect((await request(app).get('/companies/c1/pdv/scan/123')).body.product.sob_encomenda).toBe(false);
    responde(pelo, { ...base });
    expect((await request(app).get('/companies/c1/pdv/scan/123')).body.product.sob_encomenda).toBe(false);
  });
});

it('sugestões e lote também trazem o campo', async () => {
  db.query.mockResolvedValue({ rows: [{ id: 'p1', name: 'X', barcode: 'b', sku: 's', sob_encomenda: true }] });
  const parcial = await request(app).get('/companies/c1/pdv/scan/x');
  expect(parcial.status === 200 || parcial.status === 207).toBe(true);
  const lote = await request(app).post('/companies/c1/pdv/scan/batch').send({ codes: ['b'] });
  expect(lote.body.products.b.sob_encomenda).toBe(true);
  expect(sqls().every((s) => s.includes(REGRA))).toBe(true);
});
