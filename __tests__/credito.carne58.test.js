// ============================================================
// Crediário — carnê na bobina de 58 mm: ?format=58 (29/11/2026)
//   1. nada de tabela e nada mais largo que 46 mm (a cabeça da 58 imprime 48);
//   2. todo QR do Pix decodifica do PNG na resolução da térmica (203 dpi), em
//      pontos inteiros, e é o MESMO copia-e-cola da bobina de sempre;
//   3. mesmo conteúdo da bobina; cancelada fora; texto do banco escapado;
//   4. só format=58 muda de desenho (80/thermal/vazio = bobina de sempre).
// A bobina sem format e o A4 byte a byte: waQrPapeis.ouro.test.js.
// ============================================================
jest.mock('../src/config/database');
const db = require('../src/config/database');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const jsQR = require('jsqr');

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 'user-1' }; next(); },
  requireCompanyAccess: () => (req, res, next) => next(),
  requirePlan: () => (req, res, next) => next(),
  requireRole: () => (req, res, next) => next(),
}));

const LOJA = '11111111-1111-4111-8111-111111111111';
const CLIENTE = '33333333-3333-4333-8333-333333333333';
const CARNE = '44444444-4444-4444-8444-444444444444';
const URL = `/companies/${LOJA}/print/credit/${CLIENTE}/carne`;

const app = express();
app.use('/companies/:id/print', require('../src/routes/print'));

const inst = (n, extra = {}) => ({
  id: `a000000${n}-0000-4000-8000-000000000000`, installment_number: n, total_installments: 16,
  amount_due: '3198.40', covered_amount: '0.00', due_date: new Date('2026-12-29T00:00:00Z'), due_date_br: '29/12/2026',
  status: 'pending', past_due: false, paid_at: null, account_id: CARNE, ...extra,
});
const PARCELAS = [
  inst(1, { status: 'paid', covered_amount: '3198.40', paid_at: '2026-10-29T14:00:00Z' }),
  inst(2, { covered_amount: '198.40', past_due: true }),
  inst(3),
  inst(4, { status: 'cancelled', amount_due: '7777.00' }),
  inst(5, { account_id: null, amount_due: '55.00' }),
];

let pix;
// E10: a trava das Respostas da Aura sai desligada; este teste exercita a funcao ligada (restaura no fim).
const TRAVA_ANTES = process.env.WA_RESPOSTAS_AURA_LIBERADA;
beforeAll(() => { process.env.WA_RESPOSTAS_AURA_LIBERADA = '1'; });
afterAll(() => { if (TRAVA_ANTES === undefined) delete process.env.WA_RESPOSTAS_AURA_LIBERADA; else process.env.WA_RESPOSTAS_AURA_LIBERADA = TRAVA_ANTES; });

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockReset();
  pix = { pix_key: 'aura-carne-exemplo-longo@lojalumemoda.example', pix_key_type: 'EMAIL', pix_holder_name: 'LUME MODA FEMININA COMERCIO DE ROUPAS LTDA', pix_holder_city: 'SAO JOSE DO RIO PRETO' };
  db.query.mockImplementation((sql) => {
    const s = String(sql || '');
    const rows = (r) => Promise.resolve({ rows: r });
    if (/FROM companies WHERE id = \$1/i.test(s)) return rows([{ display_name: 'Lume <Moda>', trade_name: 'Lume <Moda>', legal_name: 'Lume', cnpj: '12345678000190', phone: '(11) 90000-0000', address_city: 'Sao Paulo', address_state: 'SP' }]);
    if (/FROM customers WHERE id/i.test(s)) return rows([{ id: CLIENTE, name: 'Cliente <b>Exemplo</b>', phone: '11900000001', cpf_cnpj: null }]);
    if (/FROM customer_credit_balances/i.test(s)) return rows([{ balance: '6253.40' }]);
    if (/FROM credit_installments/i.test(s)) return rows(PARCELAS.map((p) => ({ ...p })));
    if (/FROM credit_accounts/i.test(s)) return rows([{ id: CARNE, name: 'Carnê de novembro', status: 'closed' }]);
    if (/FROM customer_credit_transactions/i.test(s)) return rows([{ id: 'd', sale_id: 's', account_id: CARNE, amount: '9595.20', notes: null, created_at: '2026-09-13T15:00:00Z' }]);
    if (/FROM sale_items/i.test(s)) return rows([{ sale_id: 's', product_name: 'Saia <i>midi</i>', quantity: '2', unit_price: '4797.60', total_price: '9595.20' }]);
    if (/pix_key/i.test(s)) return rows(pix ? [pix] : []);
    return rows([]);
  });
});

const pegar = async (qs = '') => {
  const r = await request(app).get(URL + qs);
  expect(r.status).toBe(200);
  return r.text;
};
const codigos = (html) => html.match(/000201[^<]+/g) || [];
const svgs = (html) => html.match(/<svg[\s\S]*?<\/svg>/g) || [];

/** Rasteriza o SVG no tamanho em mm que ele declara, a 203 dpi, e decodifica. */
async function lerQr(svg) {
  const mm = parseFloat(svg.match(/width="([\d.]+)mm"/)[1]);
  const px = Math.round((mm * 203) / 25.4);
  const { data, info } = await sharp(Buffer.from(svg.replace(/width="[\d.]+mm" height="[\d.]+mm"/, `width="${px}" height="${px}"`)))
    .flatten({ background: '#fff' }).threshold(128).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const lido = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  return { mm, modulo: mm / parseInt(svg.match(/viewBox="0 0 (\d+)/)[1], 10), texto: lido && lido.data };
}

test('cabe na largura: sem tabela, corpo de 46 mm', async () => {
  const html = await pegar('?format=58');
  expect(html).not.toMatch(/<table/);
  expect(html).toContain('max-width:46mm');
  expect(html).toContain('overflow-wrap:anywhere');
});

test('todo QR decodifica a 203 dpi, em pontos inteiros, com o copia-e-cola da bobina de sempre', async () => {
  const html = await pegar('?format=58');
  const esperado = codigos(await pegar());
  expect(esperado).toHaveLength(4); // 3 parcelas a pagar + pagar tudo
  expect(new Set(esperado).size).toBe(4);
  expect(codigos(html)).toEqual(esperado);
  const qrs = await Promise.all(svgs(html).map(lerQr));
  expect(qrs.map((q) => q.texto)).toEqual(esperado);
  for (const q of qrs) {
    expect(q.mm).toBeLessThanOrEqual(46);
    expect([0.625, 0.5]).toContain(Math.round(q.modulo * 1000) / 1000);
  }
});

test('mesmo conteúdo da bobina: compras, pagas, a pagar, atraso, abatimento, saldos', async () => {
  const html = await pegar('?format=58');
  for (const t of ['CARNE / EXTRATO DE CREDIARIO', 'O que foi comprado', '2x Saia', '13/09/2026', 'R$9595.20',
    'Parcelas pagas', 'Pago 29/10/2026', 'Parcelas a pagar', '<strong>Atrasada</strong>', 'Pendente',
    'Valor R$3198.40', 'Resta R$3000.00', 'Carnê de novembro (encerrado)', 'Sem carne',
    'SALDO TOTAL EM ABERTO: R$6253.40', 'Pagar tudo de uma vez via Pix — R$6253.40',
    'Saldo em aberto: <strong>R$6198.40</strong>', 'Saldo em aberto: <strong>R$55.00</strong>']) expect(html).toContain(t);
  expect(html).not.toContain('7777');
});

test('texto do banco é escapado', async () => {
  const html = await pegar('?format=58');
  expect(html).not.toMatch(/<Moda>|<b>Exemplo|<i>midi/);
  expect(html).toContain('Lume &lt;Moda&gt;');
});

test('um carnê só (?account): saldo e Pix são dele', async () => {
  const html = await pegar(`?format=58&account=${CARNE}`);
  expect(html).toContain('SALDO DESTE CARNE: R$6198.40');
  expect(html).toContain('Pagar este carne de uma vez via Pix — R$6198.40');
  expect(html).not.toContain('Sem carne');
});

test('sem chave Pix: sem QR, com o aviso de sempre', async () => {
  pix = null;
  const html = await pegar('?format=58');
  expect(svgs(html)).toHaveLength(0);
  expect(html).toContain('Nenhuma chave Pix configurada');
});

test('sem ?wa_qr=1 nenhuma consulta de WhatsApp', async () => {
  await pegar('?format=58');
  expect(db.query.mock.calls.map(([q]) => String(q)).join('\n')).not.toMatch(/wa_papeis_config|wa_phone_display/);
});

test('só format=58 muda o desenho: 80, thermal e vazio são a bobina de sempre', async () => {
  const congelar = (t) => t.replace(/Emitido em:? [^<]*/g, '');
  const base = congelar(await pegar());
  expect(base).toContain('<table');
  for (const f of ['80', 'thermal', '', '580', 'A58']) expect(congelar(await pegar(`?format=${f}`))).toBe(base);
});
