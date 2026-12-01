// ============================================================
// QR do WhatsApp nos papeis (E5) — OURO: sem ?wa_qr=1 o HTML e identico, byte a byte, ao da main.
// Os arquivos de __tests__/fixtures/waQrPapeis/ sao a saida da main (83ce19e0, antes da E5) para a loja
// ficticia Lume Moda. Nunca regenere para "fazer o teste passar": se este teste quebra, o papel de quem
// ja imprime mudou, e isso e o bug. Gerar (so numa main SEM a E5): GERAR_OURO_WAQR=1 npx jest waQrPapeis.ouro
// Tambem trava: sem o parametro nenhuma consulta de WhatsApp/QR e feita.
// ============================================================
jest.mock('../src/config/database');
const db = require('../src/config/database');
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 'user-1' }; next(); },
  requireCompanyAccess: () => (req, res, next) => next(),
  requirePlan: () => (req, res, next) => next(),
  requireRole: () => (req, res, next) => next(),
}));

const LOJA = '11111111-1111-4111-8111-111111111111';
const VENDA = '22222222-2222-4222-8222-222222222222';
const CLIENTE = '33333333-3333-4333-8333-333333333333';
const CARNE = '44444444-4444-4444-8444-444444444444';

const printRouter = require('../src/routes/print');
const app = express();
app.use(express.json());
app.use('/companies/:id/print', printRouter);
const FIX = path.join(__dirname, 'fixtures', 'waQrPapeis');

const inst = (id, n, extra = {}) => ({
  id, installment_number: n, total_installments: 5, amount_due: '89.90', covered_amount: '0.00',
  due_date: new Date('2026-12-29T00:00:00Z'), due_date_br: '29/12/2026', status: 'pending', past_due: false,
  paid_at: null, account_id: CARNE, ...extra,
});
const PARCELAS = [
  inst('a0000000-0000-4000-8000-000000000001', 1, { status: 'paid', covered_amount: '89.90', paid_at: '2026-10-29T14:00:00Z', due_date_br: '29/10/2026' }),
  inst('a0000000-0000-4000-8000-000000000002', 2, { due_date_br: '29/11/2026' }),
  inst('a0000000-0000-4000-8000-000000000003', 3),
  inst('a0000000-0000-4000-8000-000000000004', 4),
];

function despachar() {
  db.query.mockImplementation((sql) => {
    const s = String(sql || '');
    if (/FROM companies WHERE id = \$1/i.test(s)) {
      return Promise.resolve({ rows: [{
        display_name: 'Lume Moda', trade_name: 'Lume Moda', legal_name: 'Lume Moda LTDA', cnpj: '12345678000190',
        phone: '(11) 90000-0000', logo_url: null, address: null, address_street: 'Rua das Flores', address_number: '10',
        address_district: 'Centro', address_city: 'Sao Paulo', address_state: 'SP',
      }] });
    }
    if (/FROM companies WHERE id=\$1/i.test(s)) {
      return Promise.resolve({ rows: [{ legal_name: 'Lume Moda LTDA', trade_name: 'Lume Moda', cnpj: '12.345.678/0001-90', phone: '(11) 90000-0000',
        address_street: 'Rua das Flores', address_number: '10', address_city: 'Sao Paulo', address_state: 'SP' }] });
    }
    if (/FROM sales s/i.test(s)) {
      return Promise.resolve({ rows: [{ id: VENDA, sale_number: 77, total_amount: '319.80', discount_amount: '0.00', payment_method: 'crediario',
        created_at: '2026-11-30T15:30:00.000Z', seller_name: 'Ana', customer_name: 'Cliente Exemplo', pix_payload: null, notes: null }] });
    }
    if (/FROM sale_items si\s+LEFT JOIN products p ON p\.id=si\.product_id/i.test(s)) {
      return Promise.resolve({ rows: [
        { product_name: 'Saia midi', quantity: 1, unit_price: 189.9, total_price: 189.9, discount: 0, variant_label: null },
        { product_name: 'Blusa linho', quantity: 1, unit_price: 129.9, total_price: 129.9, discount: 0, variant_label: null },
      ] });
    }
    if (/FROM sale_payments/i.test(s)) return Promise.resolve({ rows: [] });
    if (/FROM customers WHERE id/i.test(s)) return Promise.resolve({ rows: [{ id: CLIENTE, name: 'Cliente Exemplo', phone: '11900000001', cpf_cnpj: null }] });
    if (/FROM customer_credit_balances/i.test(s)) return Promise.resolve({ rows: [{ balance: '269.70' }] });
    if (/FROM credit_installments/i.test(s)) {
      if (/customer_id = \$1 AND company_id = \$2/.test(s)) return Promise.resolve({ rows: PARCELAS.map((p) => ({ ...p })) });
      return Promise.resolve({ rows: [] });
    }
    if (/FROM credit_accounts/i.test(s)) return Promise.resolve({ rows: [{ id: CARNE, name: 'Carnê de novembro', status: 'active' }] });
    if (/FROM customer_credit_transactions/i.test(s)) return Promise.resolve({ rows: [] });
    if (/pix_key/i.test(s)) {
      return Promise.resolve({ rows: [{ pix_key: 'loja@lumemoda.example', pix_key_type: 'EMAIL', pix_holder_name: 'LUME MODA', pix_holder_city: 'SAO PAULO', site_name: null, address: null }] });
    }
    if (/FROM digital_channel_config/i.test(s)) return Promise.resolve({ rows: [{ logo_url: null, primary_color: '#7c3aed' }] });
    return Promise.resolve({ rows: [] });
  });
}

const ROTAS = {
  'cupom-80': `/companies/${LOJA}/print/receipt/${VENDA}`,
  'cupom-80-preview': `/companies/${LOJA}/print/receipt/${VENDA}/preview`,
  'cupom-a4': `/companies/${LOJA}/print/receipt/${VENDA}/a4`,
  'carne-bobina': `/companies/${LOJA}/print/credit/${CLIENTE}/carne`,
  'carne-a4': `/companies/${LOJA}/print/credit/${CLIENTE}/carne?format=a4`,
};
// o relogio do carne ("Emitido em") varia: congela
const congelar = (t) => t.replace(/Emitido em:? [^<]*/g, 'Emitido em X');
const pegar = async (url) => congelar((await request(app).get(url)).text);

// E10: a trava das Respostas da Aura sai desligada; este teste exercita a funcao ligada (restaura no fim).
const TRAVA_ANTES = process.env.WA_RESPOSTAS_AURA_LIBERADA;
beforeAll(() => { process.env.WA_RESPOSTAS_AURA_LIBERADA = '1'; });
afterAll(() => { if (TRAVA_ANTES === undefined) delete process.env.WA_RESPOSTAS_AURA_LIBERADA; else process.env.WA_RESPOSTAS_AURA_LIBERADA = TRAVA_ANTES; });

beforeEach(() => { jest.clearAllMocks(); db.query.mockReset(); despachar(); });

if (process.env.GERAR_OURO_WAQR) {
  test('gera o ouro (GERAR_OURO_WAQR)', async () => {
    fs.mkdirSync(FIX, { recursive: true });
    for (const [n, url] of Object.entries(ROTAS)) fs.writeFileSync(path.join(FIX, `${n}.html`), await pegar(url));
  });
} else {
  describe('sem wa_qr o papel e identico ao da main', () => {
    for (const [n, url] of Object.entries(ROTAS)) {
      test(n, async () => {
        const esperado = fs.readFileSync(path.join(FIX, `${n}.html`), 'utf8');
        expect(await pegar(url)).toBe(esperado);
        const sqls = db.query.mock.calls.map(([q]) => String(q)).join('\n');
        expect(sqls).not.toMatch(/wa_qr_codigos|wa_papeis_config|wa_respostas_aura_config|wa_phone_display/);
      });
      test(`${n} com wa_qr=0 ou vazio tambem e identico`, async () => {
        const esperado = fs.readFileSync(path.join(FIX, `${n}.html`), 'utf8');
        const sep = url.includes('?') ? '&' : '?';
        expect(await pegar(`${url}${sep}wa_qr=0`)).toBe(esperado);
        expect(await pegar(`${url}${sep}wa_qr=`)).toBe(esperado);
      });
    }
  });
}

// E10: com a trava das Respostas da Aura DESLIGADA (padrao), ?wa_qr=1 devolve o papel byte a byte igual ao de antes,
// sem tocar na config nem criar codigo de QR.
if (!process.env.GERAR_OURO_WAQR) {
  describe('trava desligada: wa_qr=1 e identico ao papel sem QR', () => {
    beforeAll(() => { delete process.env.WA_RESPOSTAS_AURA_LIBERADA; });
    afterAll(() => { process.env.WA_RESPOSTAS_AURA_LIBERADA = '1'; });
    for (const [n, url] of Object.entries(ROTAS)) {
      test(n, async () => {
        const esperado = fs.readFileSync(path.join(FIX, `${n}.html`), 'utf8');
        const sep = url.includes('?') ? '&' : '?';
        expect(await pegar(`${url}${sep}wa_qr=1`)).toBe(esperado);
        const sqls = db.query.mock.calls.map(([q]) => String(q)).join('\n');
        expect(sqls).not.toMatch(/wa_qr_codigos|wa_papeis_config|wa_respostas_aura_config|wa_phone_display/);
      });
    }
  });
}
