// ============================================================
// GET /companies/:id/nfce/:nfceId/danfe-termica?formato=a4
// A DANFE NFC-e também em folha A4, com o mesmo conteúdo legal do cupom.
// Sem o parâmetro, o HTML de 80 mm sai exatamente como antes.
// Dados fictícios.
// ============================================================
const supertest = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../../src/services/sefazSp', () => ({ emitNfce: jest.fn() }));
jest.mock('../../src/services/nuvemfiscal', () => ({
  emitNfce: jest.fn(), emitNfe: jest.fn(), queryNfce: jest.fn(), queryNfe: jest.fn(),
  ufToCodigo: () => 35, isoBR: () => '2026-11-11T10:00:00-03:00',
}));
jest.mock('../../src/middleware/auditLog', () => ({ logAuditAction: jest.fn() }));

const { buildDanfeNfceHtml, QR_OPTS } = require('../../src/utils/buildDanfeNfceHtml');
const { buildDanfeNfceA4Html, QR_OPTS_A4 } = require('../../src/utils/buildDanfeNfceA4Html');
const { qrInlineSvg } = require('../../src/utils/qrInline');

const SECRET = 'aura-test-secret-2026';
const CID = '00000000-0000-0000-0000-0000000000a4';
const OUTRA = '00000000-0000-0000-0000-0000000000b5';
const auth = { Authorization: `Bearer ${jwt.sign({ id: 'u1', role: 'client', plan: 'essencial' }, SECRET, { expiresIn: '1h' })}` };

const COMPANY = {
  id: CID, cnpj: '11222333000181', legal_name: 'Loja Teste Ltda', trade_name: 'Loja Teste',
  inscricao_estadual: '111222333444', address_street: 'Rua XV', address_number: '123',
  address_district: 'Centro', address_city: 'Cidade Teste', address_state: 'SP', address_zip: '12327-000',
  logo_url: null,
};
const CHAVE = '35260611222333000181650010000002311123456786';
const QR = 'https://www.nfce.fazenda.sp.gov.br/qrcode?p=3526|2|1|HASH';

function emission(over = {}) {
  return {
    id: 'em-1', company_id: CID, numero: 231, serie: 1, chave_acesso: CHAVE,
    protocolo: '135260000000099', status: 'autorizada', tp_emis: 1,
    items: [{ product_name: 'Item de teste', quantity: 2, unit_price: 10 }],
    total_products: 20, total_discount: 0, total_nfce: 20,
    payment_method: 'pix', payment_change: 0,
    authorized_at: '2026-06-10T13:00:00Z', qr_code: QR,
    ...over,
  };
}

function appCom(em) {
  jest.resetModules();
  jest.doMock('../../src/services/sefazSp', () => ({ emitNfce: jest.fn() }));
  jest.doMock('../../src/services/nuvemfiscal', () => ({
    emitNfce: jest.fn(), emitNfe: jest.fn(), queryNfce: jest.fn(), queryNfe: jest.fn(),
    ufToCodigo: () => 35, isoBR: () => '2026-11-11T10:00:00-03:00',
  }));
  jest.doMock('../../src/middleware/auditLog', () => ({ logAuditAction: jest.fn() }));
  const db = require('../../src/config/database');
  db.query.mockReset();
  db.query.mockImplementation(async (sql, params) => {
    if (/FROM nfce_emissions WHERE id=\$1 AND company_id=\$2/.test(sql)) {
      return { rows: em && params[1] === em.company_id && params[0] === em.id ? [em] : [] };
    }
    if (/FROM companies WHERE id=\$1/.test(sql)) return { rows: params[0] === CID ? [COMPANY] : [] };
    return { rows: [] };
  });
  const a = express();
  a.use('/c/:id/nfce', require('../../src/routes/nfce'));
  return a;
}

const get = (a, cid, q = '') => supertest(a).get(`/c/${cid}/nfce/em-1/danfe-termica${q}`).set(auth);

let errorSpy;
beforeEach(() => { errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => errorSpy.mockRestore());

describe('DANFE NFC-e A4', () => {
  test('autorizada: folha A4 com chave, QR e protocolo', async () => {
    const res = await get(appCom(emission()), CID, '?formato=a4');
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(res.text).toContain('size:A4 portrait;margin:12mm');
    expect(res.text).not.toContain('size:80mm');
    expect(res.text).toContain('3526 0611 2223 3300 0181 6500 1000 0002 3111 2345 6786');
    expect(res.text).toContain('135260000000099');
    expect(res.text).toContain(qrInlineSvg(QR, QR_OPTS_A4));
    expect(res.text).toContain('Loja Teste');
    expect(res.text).toContain('Item de teste');
    expect(res.text).toContain('PIX');
    expect(res.text).toContain('R$ 20,00');
  });

  test('contingência pendente: sai, com faixa e as duas vias', async () => {
    const res = await get(appCom(emission({ tp_emis: 9, status: 'processando', protocolo: null })), CID, '?formato=a4');
    expect(res.status).toBe(200);
    expect(res.text).toContain('EMITIDA EM CONTINGÊNCIA');
    expect(res.text).toContain('Pendente de autorização da SEFAZ');
    expect(res.text).toContain('Via do Consumidor');
    expect(res.text).toContain('Via do Estabelecimento');
  });

  test('status recusado: 409, mesma regra do cupom', async () => {
    const res = await get(appCom(emission({ status: 'rejeitada' })), CID, '?formato=a4');
    expect(res.status).toBe(409);
    expect(res.text).toContain('rejeitada');
  });

  test('em processamento sem contingência: 409', async () => {
    const res = await get(appCom(emission({ status: 'processando' })), CID, '?formato=a4');
    expect(res.status).toBe(409);
  });

  test('empresa errada: 404 e nada de nota alheia', async () => {
    const res = await get(appCom(emission()), OUTRA, '?formato=a4');
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(CHAVE);
  });

  test('homologação: faixa de sem valor fiscal', async () => {
    const res = await get(appCom(emission({ protocolo: 'HOMOLOG-1' })), CID, '?formato=a4');
    expect(res.text).toContain('SEM VALOR FISCAL');
  });
});

describe('cupom térmico segue igual', () => {
  test('sem o parâmetro: byte a byte o HTML de 80 mm do construtor', async () => {
    const em = emission();
    const res = await get(appCom(em), CID);
    expect(res.status).toBe(200);
    expect(res.text).toBe(buildDanfeNfceHtml({ emission: em, company: COMPANY }));
    expect(res.text).toContain('@page{size:80mm auto;margin:0}');
    expect(res.text).toContain(qrInlineSvg(QR, QR_OPTS));
  });

  test('formato desconhecido cai no térmico, como hoje', async () => {
    const em = emission();
    const res = await get(appCom(em), CID, '?formato=xyz');
    expect(res.text).toBe(buildDanfeNfceHtml({ emission: em, company: COMPANY }));
  });

  test('o A4 é outro documento (não o cupom)', () => {
    const em = emission();
    expect(buildDanfeNfceA4Html({ emission: em, company: COMPANY }))
      .not.toBe(buildDanfeNfceHtml({ emission: em, company: COMPANY }));
  });
});
