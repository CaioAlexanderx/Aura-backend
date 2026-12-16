// ============================================================
// QR do WhatsApp nos papeis (E5) — unidade (sem banco): rotas de impressao com ?wa_qr=1, codigo, reconhecimento,
// limite de tentativas e GET/PUT /whatsapp/papeis. O banco de verdade esta em waQrPapeis.banco.test.js (so no CI).
// Loja ficticia: Lume Moda. Nada e enviado a ninguem.
// ============================================================
jest.mock('../src/config/database');
jest.mock('../src/services/waRespostasAura', () => {
  const actual = jest.requireActual('../src/services/waRespostasAura');
  return {
    ...actual,
    lerConfig: jest.fn(),
    motivoSemRespostas: jest.fn(),
    exigirRespostas: jest.fn(),
    estado: jest.fn(),
  };
});
jest.mock('../src/middleware/auth', () => ({
  requireAuth: (req, res, next) => { req.user = { id: 'user-1' }; next(); },
  requireCompanyAccess: () => (req, res, next) => next(),
  requirePlan: () => (req, res, next) => next(),
  requireRole: () => (req, res, next) => next(),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const jsQR = require('jsqr');
const db = require('../src/config/database');
const respostas = require('../src/services/waRespostasAura');
const waQr = require('../src/services/waQrPapeis');
const codigo = require('../src/services/waRespostasAuraCodigo');

const LOJA = '11111111-1111-4111-8111-111111111111';
const OUTRA = '99999999-9999-4999-8999-999999999999';
const VENDA = '22222222-2222-4222-8222-222222222222';
const CLIENTE = '33333333-3333-4333-8333-333333333333';
const CARNE = '44444444-4444-4444-8444-444444444444';
const pid = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const app = express();
app.use(express.json());
app.use('/companies/:id/print', require('../src/routes/print'));
app.use('/companies/:id', require('../src/routes/waPapeis'));
const FIX = path.join(__dirname, 'fixtures', 'waQrPapeis');
const ouro = (n) => fs.readFileSync(path.join(FIX, `${n}.html`), 'utf8');
const congelar = (t) => t.replace(/Emitido em:? [^<]*/g, 'Emitido em X');

const inst = (id, n, extra = {}) => ({
  id, installment_number: n, total_installments: 5, amount_due: '89.90', covered_amount: '0.00',
  due_date: new Date('2026-12-29T00:00:00Z'), due_date_br: '29/12/2026', status: 'pending', past_due: false,
  paid_at: null, account_id: CARNE, ...extra,
});
let PARCELAS;

// ── banco simulado: codigos e config em memoria ──────────────
let est;
function reiniciar() {
  PARCELAS = [
    inst(pid(1), 1, { status: 'paid', covered_amount: '89.90', paid_at: '2026-10-29T14:00:00Z', due_date_br: '29/10/2026' }),
    inst(pid(2), 2, { due_date_br: '29/11/2026' }), inst(pid(3), 3), inst(pid(4), 4),
  ];
  est = {
    codigos: [], papeis: { cupom: true, carne: true, texto_cupom: null, texto_carne: null }, conectado: true, display: '(11) 98765-0000', lento: false, falha: false,
    resp: { parcelas: false, pix: true, comprovante: true, horario: false }, motivo: null, nUnnest: 0,
  };
}

function sqlDoPapel(s, p) {
  if (/-- waqr:config/.test(s)) return { rows: est.papeis ? [est.papeis] : [] };
  if (/-- waqr:ligacao/.test(s)) {
    return { rows: [{ wa_phone_number_id: est.conectado ? 'PN1' : null, wa_phone_display: est.display, tem_token: est.conectado, wa_token_invalid_at: null }] };
  }
  if (/-- waqr:le\b/.test(s)) {
    const [c, tipo, refs] = p;
    return { rows: est.codigos.filter((x) => x.company_id === c && x.tipo === tipo && refs.includes(x.ref_id)).map((x) => ({ ref_id: x.ref_id, codigo: x.codigo })) };
  }
  if (/-- waqr:cria/.test(s)) {
    est.nUnnest++;
    const [c, tipo, cods, refs] = p;
    cods.forEach((cod, i) => {
      const dup = est.codigos.some((x) => x.company_id === c && (x.codigo === cod || (x.tipo === tipo && x.ref_id === refs[i])));
      if (!dup) est.codigos.push({ company_id: c, codigo: cod, tipo, ref_id: refs[i] });
    });
    return { rows: [] };
  }
  if (/-- waqr:reconhece/.test(s)) {
    const [c, toks] = p;
    return { rows: est.codigos.filter((x) => x.company_id === c && toks.includes(x.codigo)) };
  }
  if (/-- waqr:salva/.test(s)) {
    const cols = s.match(/INSERT INTO wa_papeis_config \(company_id, ([^)]*)\)/)[1].split(',').map((x) => x.trim());
    est.papeis = { cupom: false, carne: false, texto_cupom: null, texto_carne: null, ...(est.papeis || {}) };
    cols.forEach((c, i) => { est.papeis[c] = p[i + 1]; });
    est.salvou = cols;
    return { rows: [] };
  }
  if (/-- waqr:loja/.test(s)) return { rows: [{ trade_name: 'Lume Moda', legal_name: 'Lume Moda LTDA', primary_color: '#7c3aed' }] };
  if (/-- waqr:crediario/.test(s)) return { rows: [{ usa: true }] };
  return null;
}

function despachar() {
  db.query.mockImplementation((sql, params) => {
    const s = String(sql || '');
    if (/-- waqr:/.test(s)) {
      if (est.falha) return Promise.reject(new Error('banco caiu'));
      if (est.lento) return new Promise(() => {});
      return Promise.resolve(sqlDoPapel(s, params));
    }
    if (/FROM companies WHERE id = \$1/i.test(s)) {
      return Promise.resolve({ rows: [{ display_name: 'Lume Moda', trade_name: 'Lume Moda', legal_name: 'Lume Moda LTDA', cnpj: '12345678000190',
        phone: '(11) 90000-0000', logo_url: null, address: null, address_street: 'Rua das Flores', address_number: '10',
        address_district: 'Centro', address_city: 'Sao Paulo', address_state: 'SP' }] });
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
    if (/FROM credit_installments/i.test(s) && /customer_id = \$1 AND company_id = \$2/.test(s)) return Promise.resolve({ rows: PARCELAS.map((x) => ({ ...x })) });
    if (/FROM credit_accounts/i.test(s)) return Promise.resolve({ rows: [{ id: CARNE, name: 'Carnê de novembro', status: 'active' }] });
    if (/pix_key/i.test(s)) {
      return Promise.resolve({ rows: [{ pix_key: 'loja@lumemoda.example', pix_key_type: 'EMAIL', pix_holder_name: 'LUME MODA', pix_holder_city: 'SAO PAULO', site_name: null, address: null }] });
    }
    if (/FROM digital_channel_config/i.test(s)) return Promise.resolve({ rows: [{ logo_url: null, primary_color: '#7c3aed' }] });
    return Promise.resolve({ rows: [] });
  });
  respostas.lerConfig.mockImplementation(async () => ({ ...est.resp }));
  respostas.motivoSemRespostas.mockImplementation(async () => est.motivo);
  respostas.exigirRespostas.mockImplementation(async () => {
    if (est.motivo === 'DOJO') throw new respostas.ErroRespostas(403, 'RESPOSTAS_INDISPONIVEL', 'indisponivel');
    if (est.motivo === 'SEM_WHATSAPP') throw new respostas.ErroRespostas(403, 'WHATSAPP_INDISPONIVEL', 'sem whatsapp');
  });
  respostas.estado.mockImplementation(async () => ({
    opcoes: { comprovante: { ligada: est.resp.comprovante }, pix: { ligada: est.resp.pix } },
  }));
}

const ROTAS = {
  'cupom-80': `/companies/${LOJA}/print/receipt/${VENDA}`,
  'cupom-80-preview': `/companies/${LOJA}/print/receipt/${VENDA}/preview`,
  'cupom-a4': `/companies/${LOJA}/print/receipt/${VENDA}/a4`,
  'carne-bobina': `/companies/${LOJA}/print/credit/${CLIENTE}/carne`,
  'carne-a4': `/companies/${LOJA}/print/credit/${CLIENTE}/carne?format=a4`,
};
const CUPONS = ['cupom-80', 'cupom-80-preview', 'cupom-a4'];
const CARNES = ['carne-bobina', 'carne-a4'];
const com = (url, extra = '') => `${url}${url.includes('?') ? '&' : '?'}wa_qr=1${extra}`;
const pegar = async (url) => congelar((await request(app).get(url)).text);

// SVG -> pixels -> jsQR: devolve o texto do QR
async function decodificar(svg) {
  const { data, info } = await sharp(Buffer.from(svg), { density: 300 }).resize(700, 700).flatten({ background: '#fff' }).ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const r = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  return r && r.data;
}
const blocos = (html) => (html.match(/data-wa-qr="1"/g) || []).length;
const svgs = (html) => html.match(/<svg[^>]*aria-label="QR Code do WhatsApp"[\s\S]*?<\/svg>/g) || [];
const urlDe = (txt) => ({ numero: txt.match(/wa\.me\/(\d+)/)[1], texto: decodeURIComponent(txt.split('?text=')[1]) });

// E10: a trava das Respostas da Aura sai desligada; este teste exercita a funcao ligada (restaura no fim).
const TRAVA_ANTES = process.env.WA_RESPOSTAS_AURA_LIBERADA;
beforeAll(() => { process.env.WA_RESPOSTAS_AURA_LIBERADA = '1'; });
afterAll(() => { if (TRAVA_ANTES === undefined) delete process.env.WA_RESPOSTAS_AURA_LIBERADA; else process.env.WA_RESPOSTAS_AURA_LIBERADA = TRAVA_ANTES; });

beforeEach(() => {
  jest.clearAllMocks(); db.query.mockReset(); reiniciar(); despachar(); waQr.definirTeto(1500); codigo.zerarTentativas();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { console.error.mockRestore(); });

describe('com wa_qr=1 e tudo ligado', () => {
  test.each(CUPONS)('%s: bloco com o QR certo, o texto do quadro e a mensagem pronta', async (n) => {
    const html = await pegar(com(ROTAS[n]));
    expect(html).toContain('data-wa-qr="1"');
    expect(html).toContain('Aponte a câmera e receba este comprovante no seu WhatsApp');
    const [svg] = svgs(html);
    const { numero, texto } = urlDe(await decodificar(svg));
    expect(numero).toBe('5511987650000');
    expect(texto).toMatch(/^Quero o comprovante da compra de 30\/11 · [A-HJKMNP-Z2-9]{6}$/);
    expect(est.codigos).toHaveLength(1);
    expect(texto.endsWith(est.codigos[0].codigo)).toBe(true);
    expect(est.codigos[0]).toMatchObject({ company_id: LOJA, tipo: 'cupom', ref_id: VENDA });
  });

  test('o resto do cupom nao muda: tirando o bloco o HTML e o ouro', async () => {
    const html = await pegar(com(ROTAS['cupom-80']));
    expect(html.replace(/<div data-wa-qr="1"[\s\S]*?<\/svg>[\s\S]*?<\/div><\/div>/, '')).toBe(ouro('cupom-80'));
  });

  test('o bloco vem DEPOIS do rodape (o app poe o vale-troca antes dele) e sem a palavra footer', async () => {
    const html = await pegar(com(ROTAS['cupom-80']));
    const rodape = html.indexOf('class="footer"');
    const bloco = html.indexOf('data-wa-qr');
    expect(rodape).toBeGreaterThan(0);
    expect(bloco).toBeGreaterThan(rodape);
    expect(html.slice(bloco)).not.toMatch(/footer/);
    // a busca do app (valeTrocaCupom) acha o MESMO rodape de sempre
    expect(html.search(/<div[^>]*class=["'][^"']*\bfooter\b[^"']*["'][^>]*>/i)).toBe(rodape - '<div '.length);
    expect(html).not.toContain('data-vale-troca');
  });

  test.each(['cupom-80', 'cupom-80-preview'])('%s: QR de 5 pontos por modulo (0,625 mm), simbolo de ~25 mm, zona de silencio, cabe nos 48 mm', async (n) => {
    const [svg] = svgs(await pegar(com(ROTAS[n])));
    const dim = Number(svg.match(/viewBox="0 0 (\d+) \d+"/)[1]);
    const mm = Number(svg.match(/width="([\d.]+)mm"/)[1]);
    expect(Math.round(mm / dim * 100000) / 100000).toBe(0.625);
    expect(mm / dim * 8).toBeCloseTo(5, 5); // 8 pontos/mm (203 dpi)
    expect(dim - 8).toBe(41);               // versao 6 fixa: o mesmo tamanho no cupom e na bobina do carne
    expect((dim - 8) * 0.625).toBeGreaterThanOrEqual(22);
    expect((dim - 8) * 0.625).toBeLessThan(27);
    expect(mm).toBeLessThanOrEqual(46); // cabe nos 48 mm da bobina de 58
    expect(svg).toMatch(/<rect width="\d+" height="\d+" fill="#fff"\/>/);
    expect(svg).not.toMatch(/<image|href=|http:\/\/(?!www\.w3\.org)/);
  });

  test('cupom A4: o QR segue no tamanho de antes (7 pontos, 0,875 mm)', async () => {
    const [svg] = svgs(await pegar(com(ROTAS['cupom-a4'])));
    const dim = Number(svg.match(/viewBox="0 0 (\d+) \d+"/)[1]);
    const mm = Number(svg.match(/width="([\d.]+)mm"/)[1]);
    expect(Math.round(mm / dim * 100000) / 100000).toBe(0.875);
    expect((dim - 8) * 0.875).toBeGreaterThanOrEqual(22);
  });

  test('carne A4: um QR por parcela em aberto, com a mensagem da parcela e o codigo dela', async () => {
    const html = await pegar(com(ROTAS['carne-a4']));
    const lista = svgs(html);
    expect(lista).toHaveLength(3);
    const textos = [];
    for (const sv of lista) textos.push(urlDe(await decodificar(sv)).texto);
    expect(textos.map((t) => t.replace(/ · .*/, ''))).toEqual(['Quero pagar a parcela 2 de 5', 'Quero pagar a parcela 3 de 5', 'Quero pagar a parcela 4 de 5']);
    expect((html.match(/<span>Pelo WhatsApp<\/span>/g) || []).length).toBe(3); // rotulo embaixo do QR, no estilo de "Pague com Pix"
    expect(html).not.toContain('receba no WhatsApp o Pix');
    expect(est.codigos.map((c) => c.ref_id).sort()).toEqual([pid(2), pid(3), pid(4)]);
    expect(est.codigos.every((c) => c.tipo === 'parcela')).toBe(true);
    expect(est.codigos.some((c) => c.ref_id === pid(1))).toBe(false); // a paga nao tem codigo
  });

  test('carne A4: QR na coluna do meio (direita, abaixo do valor), longe do Pix; modulo de 13 pontos a 600 dpi, simbolo >= 22 mm', async () => {
    const html = await pegar(com(ROTAS['carne-a4']));
    const slip = html.match(/<div class="slip wa">[\s\S]*?<div class="qr">/)[0];
    expect(slip).toContain('class="main wa"');
    expect(slip.indexOf('class="val"')).toBeLessThan(slip.indexOf('data-wa-qr="1"')); // o valor vem antes do QR
    expect(slip.indexOf('data-wa-qr="1"')).toBeLessThan(slip.indexOf('Pelo WhatsApp'));  // o rotulo vem embaixo do QR
    expect(slip).not.toContain('class="fr"');                                           // sem a frase longa embaixo do copia e cola
    expect((html.match(/class="main"/g) || []).length).toBe(0);
    const [sv] = svgs(html);
    const dim = Number(sv.match(/viewBox="0 0 (\d+) \d+"/)[1]);
    expect(Number(sv.match(/width="([\d.]+)mm"/)[1])).toBeCloseTo(dim * 0.55033, 3);
    expect((dim - 8) * 0.55033).toBeGreaterThanOrEqual(22);
  });

  test('carne na bobina: UM bloco so, depois das parcelas, sem codigo (nada gravado), mensagem "Me manda o Pix da minha parcela"', async () => {
    const html = await pegar(com(ROTAS['carne-bobina']));
    expect(blocos(html)).toBe(1);
    expect(html).toContain('Aponte a câmera e receba no WhatsApp o Pix da próxima parcela');
    const { numero, texto } = urlDe(await decodificar(svgs(html)[0]));
    expect(numero).toBe('5511987650000');
    expect(texto).toBe('Me manda o Pix da minha parcela');
    expect(est.codigos).toHaveLength(0);
    expect(db.query.mock.calls.map(([q]) => String(q)).some((q) => /waqr:(le|cria)\b/.test(q))).toBe(false);
    expect(html.indexOf('data-wa-qr')).toBeGreaterThan(html.lastIndexOf('Pix da parcela 4/5'));
    // mesmo tamanho do cupom (5 pontos, 41 modulos)
    const sv = svgs(html)[0];
    const dim = Number(sv.match(/viewBox="0 0 (\d+) \d+"/)[1]);
    expect(Math.round(Number(sv.match(/width="([\d.]+)mm"/)[1]) / dim * 100000) / 100000).toBe(0.625);
    expect(dim - 8).toBe(41);
    // tirando o bloco, o carne e o ouro
    expect(html.replace(/<div data-wa-qr="1"[\s\S]*?<\/svg>[\s\S]*?<\/div><\/div>/, '')).toBe(ouro('carne-bobina'));
  });

  test('carne na bobina sem parcela em aberto: sem bloco', async () => {
    PARCELAS = [inst(pid(1), 1, { status: 'paid', covered_amount: '89.90', paid_at: '2026-10-29T14:00:00Z' })];
    expect(blocos(await pegar(com(ROTAS['carne-bobina'])))).toBe(0);
  });

  test('a mensagem da bobina cai na intencao "pix" da E4 (e nao e barrada pelas palavras de comprovante/erro)', () => {
    const G = require('../src/services/waRespostasAuraRegras');
    expect(G.reconhecer(waQr.MENSAGEM_PIX_BOBINA).intencao).toBe('pix');
    expect(G.reconhecer('me manda o pix da minha parcela').intencao).toBe('pix');
    expect(G.temNegativa(G.normalizar(waQr.MENSAGEM_PIX_BOBINA))).toBe(false);
  });

  test('combina com ?entrega=1, ?format=, ?account= e a 2a via', async () => {
    const a = await request(app).get(com(ROTAS['cupom-80'], '&entrega=1'));
    expect(a.status).toBe(200);
    expect(a.text).toContain('data-wa-qr');
    const b = await request(app).get(`/companies/${LOJA}/print/credit/${CLIENTE}/carne?wa_qr=1&format=a4&account=${CARNE}`);
    expect(b.status).toBe(200);
    expect(b.text).toContain('data-wa-qr');
    const c = await request(app).get(`/companies/${LOJA}/print/credit/${CLIENTE}/carne?account=${CARNE}&wa_qr=1`);
    expect(c.text).toContain('data-wa-qr');
    // 2a via: mesmo codigo da primeira impressao
    const antes = est.codigos.length;
    const d = await request(app).get(com(ROTAS['cupom-80']));
    const e = await request(app).get(com(ROTAS['cupom-80']));
    expect(d.text).toBe(e.text);
    expect(est.codigos.filter((x) => x.tipo === 'cupom')).toHaveLength(1);
    expect(est.codigos.length).toBeGreaterThanOrEqual(antes);
  });
});

describe('papel sem QR (HTML igual ao ouro)', () => {
  const todos = [...CUPONS, ...CARNES];
  const casos = {
    'papel desligado (cupom e carne)': () => { est.papeis = { cupom: false, carne: false }; },
    'resposta desligada (comprovante e pix)': () => { est.resp = { parcelas: true, pix: false, comprovante: false, horario: true }; },
    'sem numero conectado': () => { est.conectado = false; },
    'numero sem digitos validos': () => { est.display = 'abc'; },
    'dojo': () => { est.motivo = 'DOJO'; },
    'sem WhatsApp no plano': () => { est.motivo = 'SEM_WHATSAPP'; },
    'erro no banco': () => { est.falha = true; },
    'lentidao (nunca responde)': () => { est.lento = true; waQr.definirTeto(60); },
  };
  for (const [nome, f] of Object.entries(casos)) {
    test.each(todos)(`${nome} -> %s`, async (n) => {
      f();
      const t0 = Date.now();
      expect(await pegar(com(ROTAS[n]))).toBe(ouro(n));
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(est.codigos).toHaveLength(0);
    });
  }

  test('so o papel desligado some: cupom desligado, carne continua', async () => {
    est.papeis = { cupom: false, carne: true };
    expect(await pegar(com(ROTAS['cupom-80']))).toBe(ouro('cupom-80'));
    expect(await pegar(com(ROTAS['carne-a4']))).toContain('data-wa-qr');
  });

  test('o carne sem chave Pix na loja tambem sai sem QR', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation((sql, p) => (/pix_key/i.test(String(sql)) ? Promise.resolve({ rows: [] }) : orig(sql, p)));
    const html = await pegar(com(ROTAS['carne-bobina']));
    expect(html).not.toContain('data-wa-qr');
  });

  test('o teto de 1,5 s vale de verdade (lento sem encurtar o teto)', async () => {
    est.lento = true;
    const t0 = Date.now();
    const html = await pegar(com(ROTAS['cupom-80']));
    const dt = Date.now() - t0;
    expect(html).toBe(ouro('cupom-80'));
    expect(dt).toBeGreaterThanOrEqual(1400);
    expect(dt).toBeLessThan(2500);
  });
});

describe('carne com 60 parcelas', () => {
  test('A4: uma leitura + um INSERT para as 60; as 60 com QR; a 2a impressao so le', async () => {
    PARCELAS = Array.from({ length: 60 }, (_, i) => inst(pid(100 + i), (i % 12) + 1, { total_installments: 12 }));
    est.codigos = []; est.nUnnest = 0; db.query.mockClear();
    const html = await pegar(com(ROTAS['carne-a4']));
    expect(blocos(html)).toBe(60);
    expect(est.codigos).toHaveLength(60);
    expect(new Set(est.codigos.map((c) => c.codigo)).size).toBe(60);
    const qs = db.query.mock.calls.map(([q]) => String(q));
    expect(qs.filter((q) => /-- waqr:le\b/.test(q))).toHaveLength(2); // volta 1 (vazia) e a conferencia
    expect(est.nUnnest).toBe(1);
    expect(qs.filter((q) => /-- waqr:/.test(q)).length).toBeLessThanOrEqual(8);
    est.nUnnest = 0;
    await pegar(com(ROTAS['carne-a4']));
    expect(est.nUnnest).toBe(0);
  });
  test('bobina: continua UM bloco, sem codigo e sem consulta de codigo', async () => {
    PARCELAS = Array.from({ length: 60 }, (_, i) => inst(pid(100 + i), (i % 12) + 1, { total_installments: 12 }));
    est.codigos = []; db.query.mockClear();
    expect(blocos(await pegar(com(ROTAS['carne-bobina'])))).toBe(1);
    expect(est.codigos).toHaveLength(0);
    expect(db.query.mock.calls.map(([q]) => String(q)).some((q) => /waqr:(le|cria)\b/.test(q))).toBe(false);
  });
});

describe('codigo', () => {
  test('alfabeto sem 0, O, 1, I, L; 6 caracteres', () => {
    for (let i = 0; i < 3000; i++) expect(waQr.gerarCodigo()).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    expect(waQr.ALFABETO).not.toMatch(/[01OIL]/);
  });
  test('colisao tenta de novo e a criacao concorrente devolve o mesmo codigo', async () => {
    // a 1a volta do INSERT perde (colisao simulada): a proxima gera outro codigo
    let n = 0;
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation((sql, p) => {
      if (/-- waqr:cria/.test(String(sql)) && n++ === 0) return Promise.resolve({ rows: [] }); // nada gravado
      return orig(sql, p);
    });
    const m = await waQr.garantirCodigos(LOJA, 'cupom', [VENDA]);
    expect(m.get(VENDA)).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    expect(n).toBe(2);
    // duas impressoes ao mesmo tempo: um codigo so
    est.codigos = [];
    db.query.mockImplementation(orig);
    const [a, b] = await Promise.all([waQr.garantirCodigos(LOJA, 'cupom', [VENDA]), waQr.garantirCodigos(LOJA, 'cupom', [VENDA])]);
    expect(a.get(VENDA)).toBe(b.get(VENDA));
    expect(est.codigos).toHaveLength(1);
  });
});

describe('reconhecer o codigo na mensagem (passo 5 da E4)', () => {
  const conv = { external_id: '5511987654321' };
  const rec = (texto, c = conv, loja = LOJA) => codigo.reconhecer({ companyId: loja, texto, msg: {}, conversa: c });
  beforeEach(() => {
    est.codigos = [
      { company_id: LOJA, codigo: 'C7K2MP', tipo: 'cupom', ref_id: VENDA },
      { company_id: LOJA, codigo: 'Q4RT9X', tipo: 'parcela', ref_id: pid(3) },
      { company_id: OUTRA, codigo: 'H8N5WZ', tipo: 'cupom', ref_id: pid(77) },
    ];
  });

  test.each([
    ['Quero o comprovante da compra de 30/11 · C7K2MP', 'comprovante', VENDA],
    ['quero o comprovante da compra de 30/11 · c7k2mp', 'comprovante', VENDA],
    ['Quero o comprovante da compra de 30/11 C7K2MP', 'comprovante', VENDA],
    ['Quero o comprovante da compra de 30/11 ·C7K2MP', 'comprovante', VENDA],
    ['Oi, boa tarde! Quero o comprovante da compra de 30/11 · C7K2MP obrigada', 'comprovante', VENDA],
    ['Quero pagar a parcela 3 de 5 · Q4RT9X', 'pix', pid(3)],
    ['quero pagar a parcela 3 de 5 · q4rt9x', 'pix', pid(3)],
    ['C7K2MP', 'comprovante', VENDA],
    ['c7k2mp', 'comprovante', VENDA],
    ['meu código é Q4RT9X, pode mandar?', 'pix', pid(3)],
  ])('%s', async (texto, tipo, ref) => {
    expect(await rec(texto)).toEqual({ tipo, ref });
  });

  test('codigo de outra loja, inexistente ou texto comum devolvem null', async () => {
    expect(await rec('Quero o comprovante da compra de 30/11 · H8N5WZ')).toBeNull();
    expect(await rec('H8N5WZ')).toBeNull();
    expect(await rec('Quero o comprovante da compra de 30/11 · ZZZZZ2')).toBeNull();
    expect(await rec('quanto devo?')).toBeNull();
    expect(await rec('')).toBeNull();
    expect(await rec('0O1IL0')).toBeNull(); // caracteres fora do alfabeto
    expect(await rec('C7K2MPX')).toBeNull(); // 7 caracteres: nao e o codigo
  });

  test('erro do banco ou tabela ausente = null (nunca lanca)', async () => {
    db.query.mockImplementation(() => Promise.reject(Object.assign(new Error('x'), { code: '42P01' })));
    expect(await rec('C7K2MP')).toBeNull();
    db.query.mockImplementation(() => Promise.reject(new Error('caiu')));
    expect(await rec('C7K2MP')).toBeNull();
  });

  test('mais de 10 codigos inexistentes do mesmo telefone em 1 h: para de consultar', async () => {
    for (let i = 0; i < 11; i++) expect(await rec(`Quero o comprovante da compra de 30/11 · ZZ${String(1000 + i).slice(0, 4)}`.replace(/[01]/g, '2'))).toBeNull();
    db.query.mockClear();
    // agora nem o codigo bom e consultado
    expect(await rec('C7K2MP')).toBeNull();
    expect(db.query).not.toHaveBeenCalled();
    // outro telefone nao e afetado
    expect(await rec('C7K2MP', { external_id: '5511911112222' })).toEqual({ tipo: 'comprovante', ref: VENDA });
  });

  test('ate 10 tentativas erradas ainda deixam acertar; palavra comum de 6 letras nao conta', async () => {
    for (let i = 0; i < 10; i++) await rec(`quero o comprovante da compra de 30/11 · ABCD2${i + 2}`.slice(0, 70));
    expect(await rec('C7K2MP')).toEqual({ tipo: 'comprovante', ref: VENDA });
    codigo.zerarTentativas();
    for (let i = 0; i < 30; i++) await rec('Bastante');
    expect(await rec('C7K2MP')).toEqual({ tipo: 'comprovante', ref: VENDA });
  });
});

describe('papeis opcionais: sem linha = desligado, texto da loja', () => {
  const todos = [...CUPONS, ...CARNES];
  test.each(todos)('sem linha, com wa_qr=1: %s e identico ao ouro e nada e gravado', async (n) => {
    est.papeis = null;
    expect(await pegar(com(ROTAS[n]))).toBe(ouro(n));
    expect(est.codigos).toHaveLength(0);
  });
  test.each(todos)('linha desligada (false/false), com wa_qr=1: %s e identico ao ouro', async (n) => {
    est.papeis = { cupom: false, carne: false, texto_cupom: 'Frase da loja', texto_carne: 'Frase da loja' };
    expect(await pegar(com(ROTAS[n]))).toBe(ouro(n));
  });
  test('tabela ausente (42P01) = desligado', async () => {
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation((sql, p) => (/-- waqr:config/.test(String(sql)) ? Promise.reject(Object.assign(new Error('x'), { code: '42P01' })) : orig(sql, p)));
    expect(await pegar(com(ROTAS['cupom-80']))).toBe(ouro('cupom-80'));
  });
  test('linha antiga da 485 (true/true, sem texto) continua ligada, com o texto padrao', async () => {
    est.papeis = { cupom: true, carne: true };
    for (const n of ['cupom-80', 'cupom-a4']) expect(await pegar(com(ROTAS[n]))).toContain('Aponte a câmera e receba este comprovante no seu WhatsApp');
    expect(await pegar(com(ROTAS['carne-bobina']))).toContain('Aponte a câmera e receba no WhatsApp o Pix da próxima parcela');
  });
  test.each(CUPONS)('texto da loja no cupom (%s), o QR decodificado nao muda', async (n) => {
    const padrao = await pegar(com(ROTAS[n]));
    est.papeis = { cupom: true, carne: true, texto_cupom: 'Peça seu comprovante pelo Zap', texto_carne: null };
    const html = await pegar(com(ROTAS[n]));
    expect(html).toContain('Peça seu comprovante pelo Zap');
    expect(html).not.toContain('Aponte a câmera');
    expect(html.replace('Peça seu comprovante pelo Zap', 'Aponte a câmera e receba este comprovante no seu WhatsApp')).toBe(padrao);
    expect(urlDe(await decodificar(svgs(html)[0])).texto).toMatch(/^Quero o comprovante da compra de 30\/11 · /);
  });
  test('texto da loja na bobina do carne; no carne A4 o rotulo nao muda', async () => {
    est.papeis = { cupom: true, carne: true, texto_cupom: null, texto_carne: 'Pague a parcela pelo Zap' };
    const b = await pegar(com(ROTAS['carne-bobina']));
    expect(b).toContain('Pague a parcela pelo Zap');
    expect(b).not.toContain('receba no WhatsApp o Pix');
    expect(urlDe(await decodificar(svgs(b)[0])).texto).toBe('Me manda o Pix da minha parcela');
    const a4 = await pegar(com(ROTAS['carne-a4']));
    expect(a4).not.toContain('Pague a parcela pelo Zap');
    expect((a4.match(/<span>Pelo WhatsApp<\/span>/g) || []).length).toBe(3);
  });
  test('o texto da loja e escapado no papel (<, &, aspas)', async () => {
    est.papeis = { cupom: true, carne: true, texto_cupom: 'Joao & "Maria" <b>x</b> d\'ouro', texto_carne: 'a < b & c' };
    const c = await pegar(com(ROTAS['cupom-80']));
    expect(c).toContain('Joao &amp; &quot;Maria&quot; &lt;b&gt;x&lt;/b&gt; d&#39;ouro');
    expect(c).not.toContain('<b>x</b>');
    expect(await pegar(com(ROTAS['carne-bobina']))).toContain('a &lt; b &amp; c');
  });
  test('texto so com espacos ou vazio no banco cai no padrao', async () => {
    est.papeis = { cupom: true, carne: true, texto_cupom: '   ', texto_carne: '' };
    expect(await pegar(com(ROTAS['cupom-80']))).toContain('Aponte a câmera e receba este comprovante no seu WhatsApp');
  });
});

describe('GET/PUT /whatsapp/papeis', () => {
  const url = `/companies/${LOJA}/whatsapp/papeis`;
  const PAD_CUPOM = 'Aponte a câmera e receba este comprovante no seu WhatsApp';
  const PAD_CARNE = 'Aponte a câmera e receba no WhatsApp o Pix da próxima parcela';
  test('nenhum texto padrao passa de 70 letras', () => {
    expect([...PAD_CUPOM].length).toBeLessThanOrEqual(waQr.MAX_TEXTO);
    expect([...PAD_CARNE].length).toBeLessThanOrEqual(waQr.MAX_TEXTO);
    expect([...waQr.FRASE_CUPOM].length).toBeLessThanOrEqual(70);
    expect([...waQr.FRASE_CARNE_BOBINA].length).toBeLessThanOrEqual(70);
  });
  test('sem linha: os dois desligados, com motivo, texto padrao e personalizado=false; cartaz com o numero', async () => {
    est.papeis = null;
    const r = await request(app).get(url);
    expect(r.status).toBe(200);
    const off = (pad) => ({ ligado: false, sai: false, motivo: 'Desligado: o papel sai como hoje.', texto: pad, texto_padrao: pad, personalizado: false });
    expect(r.body.cupom).toEqual(off(PAD_CUPOM));
    expect(r.body.carne).toEqual(off(PAD_CARNE));
    expect(r.body.cartaz).toEqual({
      disponivel: true, motivo: null, telefone: '(11) 98765-0000', loja: 'Lume Moda', cor: '#7c3aed', crediario: true,
      url: 'https://wa.me/5511987650000?text=Oi!%20Vim%20pelo%20cartaz%20da%20loja.',
    });
  });
  test('ligado: sai, texto padrao; com texto da loja: texto, personalizado', async () => {
    let r = await request(app).get(url);
    expect(r.body.cupom).toEqual({ ligado: true, sai: true, motivo: null, texto: PAD_CUPOM, texto_padrao: PAD_CUPOM, personalizado: false });
    est.papeis = { cupom: true, carne: true, texto_cupom: 'Zap da loja', texto_carne: null };
    r = await request(app).get(url);
    expect(r.body.cupom).toEqual({ ligado: true, sai: true, motivo: null, texto: 'Zap da loja', texto_padrao: PAD_CUPOM, personalizado: true });
    expect(r.body.carne.personalizado).toBe(false);
  });
  test('motivos: resposta desligada e sem numero', async () => {
    est.resp = { parcelas: false, pix: false, comprovante: false, horario: false };
    let r = await request(app).get(url);
    expect(r.body.cupom).toMatchObject({ ligado: true, sai: false, motivo: 'Sai quando a resposta de comprovante estiver ligada.' });
    expect(r.body.carne).toMatchObject({ ligado: true, sai: false, motivo: 'Sai quando a resposta de Pix da parcela estiver ligada.' });
    est.conectado = false;
    r = await request(app).get(url);
    expect(r.body.cupom.motivo).toBe('Conecte o número da loja.');
    expect(r.body.cartaz).toMatchObject({ disponivel: false, url: null, motivo: 'Conecte o número da loja.' });
  });
  test('PUT liga/desliga um de cada vez e valida', async () => {
    const r = await request(app).put(url).send({ cupom: false });
    expect(r.status).toBe(200);
    expect(r.body.cupom.ligado).toBe(false);
    expect(r.body.carne.ligado).toBe(true);
    expect(est.papeis).toMatchObject({ cupom: false, carne: true });
    expect((await request(app).put(url).send({ carne: 'sim' })).status).toBe(400);
    expect((await request(app).put(url).send({})).status).toBe(400);
  });
  test('PUT parcial grava so o que veio e nao mexe no resto', async () => {
    est.papeis = { cupom: true, carne: false, texto_cupom: 'Zap da loja', texto_carne: 'Outro texto' };
    await request(app).put(url).send({ carne: true });
    expect(est.salvou).toEqual(['carne']);
    expect(est.papeis).toEqual({ cupom: true, carne: true, texto_cupom: 'Zap da loja', texto_carne: 'Outro texto' });
    const r = await request(app).put(url).send({ texto_cupom: '  Novo texto  ' });
    expect(est.salvou).toEqual(['texto_cupom']);
    expect(est.papeis).toEqual({ cupom: true, carne: true, texto_cupom: 'Novo texto', texto_carne: 'Outro texto' });
    expect(r.body.cupom).toMatchObject({ texto: 'Novo texto', personalizado: true });
  });
  test('PUT em loja sem linha: so o pedido sai do padrao (o outro continua desligado)', async () => {
    est.papeis = null;
    const r = await request(app).put(url).send({ texto_carne: 'Zap' });
    expect(est.papeis).toEqual({ cupom: false, carne: false, texto_cupom: null, texto_carne: 'Zap' });
    expect(r.body.cupom.ligado).toBe(false);
    expect(r.body.carne).toMatchObject({ ligado: false, texto: 'Zap', personalizado: true });
  });
  test('null restaura o texto padrao', async () => {
    est.papeis = { cupom: true, carne: true, texto_cupom: 'Zap da loja', texto_carne: null };
    const r = await request(app).put(url).send({ texto_cupom: null });
    expect(est.papeis.texto_cupom).toBeNull();
    expect(r.body.cupom).toMatchObject({ texto: PAD_CUPOM, personalizado: false });
  });
  test('texto de 70 letras passa, de 71 nao (conta letras, nao bytes)', async () => {
    const t70 = 'ã'.repeat(70);
    let r = await request(app).put(url).send({ texto_cupom: t70 });
    expect(r.status).toBe(200);
    expect(est.papeis.texto_cupom).toBe(t70);
    est.salvou = null;
    r = await request(app).put(url).send({ texto_cupom: 'ã'.repeat(71) });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'TEXTO_INVALIDO', campo: 'texto_cupom' });
    expect(est.salvou).toBeNull();
  });
  test.each([
    ['quebra de linha', 'linha 1\nlinha 2'],
    ['retorno de carro', 'linha 1\rlinha 2'],
    ['HTML', 'oi <b>x</b>'],
    ['vazio', ''],
    ['so espacos', '   '],
    ['numero', 42],
  ])('texto invalido (%s) = 422 TEXTO_INVALIDO com o campo, sem gravar', async (_n, valor) => {
    est.salvou = null;
    const r = await request(app).put(url).send({ cupom: true, texto_carne: valor });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'TEXTO_INVALIDO', campo: 'texto_carne' });
    expect(est.salvou).toBeNull();
  });
  test('aceita < e & soltos (sao escapados no papel)', async () => {
    const r = await request(app).put(url).send({ texto_cupom: 'Joao & "Maria" 2 < 3' });
    expect(r.status).toBe(200);
  });
  test('dojo 403, sem WhatsApp 403, schema pendente 409, loja que nao e uuid 404', async () => {
    est.motivo = 'DOJO';
    let r = await request(app).get(url);
    expect(r.status).toBe(403); expect(r.body.code).toBe('RESPOSTAS_INDISPONIVEL');
    est.motivo = 'SEM_WHATSAPP';
    r = await request(app).put(url).send({ cupom: true });
    expect(r.status).toBe(403); expect(r.body.code).toBe('WHATSAPP_INDISPONIVEL');
    est.motivo = null;
    const orig = db.query.getMockImplementation();
    db.query.mockImplementation((sql, p) => (/-- waqr:salva/.test(String(sql)) ? Promise.reject(Object.assign(new Error('x'), { code: '42P01' })) : orig(sql, p)));
    r = await request(app).put(url).send({ cupom: true });
    expect(r.status).toBe(409); expect(r.body.code).toBe('SCHEMA_PENDENTE');
    expect((await request(app).get('/companies/abc/whatsapp/papeis')).status).toBe(404);
  });
});
