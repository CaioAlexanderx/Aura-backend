// ============================================================
// AURA. -- Testes: configuracao de impressao de etiqueta na CONTA
// (15/10/2026)
//
// Duas chaves novas em pdv_settings, para a loja nao perder a configuracao
// de etiqueta ao trocar de computador ou limpar o navegador:
//   - label_custom_specs: medidas proprias (ate 20), espelho de
//     aura-app customLabel.ts (MEDIDA_LIMITES)
//   - label_printer_prefs: calibracao por modelo fixo, espelho de
//     aura-app labelPrinterPrefs.ts / buildLabelHtml.ts
//
// O que estes testes travam:
//   1. GET: null para a loja que nunca salvou (o app migra o navegador uma vez)
//   2. PUT aceita, arredonda a decimos e completa os opcionais com o padrao
//   3. fora da faixa / forma errada => 400 com o campo na mensagem, nada gravado
//   4. limite de 20 medidas
//   5. chave desconhecida dentro da medida / modelo sem calibracao => descartada
//   6. GET devolve o que foi salvo; PUT de outra chave nao apaga
//   7. dobraMm (linha de dobra da tag): opcional, sem padrao; ausente/0 nao
//      cria a chave; menor que alturaMm
//   8. estilo "boutique": gravado so quando vale exatamente "boutique";
//      ausente ou outro valor => sem a chave, sem 400
//
// Mock por CONTEUDO DO SQL, nunca fila posicional.
// ============================================================
const request = require('supertest');
const jwt = require('jsonwebtoken');

let app, db;
beforeAll(() => {
  ({ app } = require('../../src/index'));
  db = require('../../src/config/database');
});
beforeEach(() => jest.resetAllMocks());

const SECRET = 'aura-test-secret-2026';
const cid = '00000000-0000-0000-0000-000000000001';
const auth = { Authorization: `Bearer ${jwt.sign({ id: 'u1', role: 'client', plan: 'essencial' }, SECRET, { expiresIn: '1h' })}` };
const url = `/api/v1/companies/${cid}/pdv-settings`;

function mockSql(saved) {
  db.query.mockImplementation((sql) => {
    const s = String(sql || '');
    if (/FROM company_members/i.test(s)) return Promise.resolve({ rows: [{ role: 'owner' }] });
    if (/SELECT pdv_settings(, vertical_active(, segment)?)? FROM companies/i.test(s)) return Promise.resolve({ rows: [{ pdv_settings: saved }] });
    return Promise.resolve({ rows: [] });
  });
}
const updates = () => db.query.mock.calls.filter((c) => /UPDATE companies SET pdv_settings/i.test(String(c[0] || '')));
const gravado = () => JSON.parse(updates()[0][1][0]);
const put = (settings) => request(app).put(url).set(auth).send({ settings });

const MEDIDA = {
  id: 'mabc123', larguraMm: 40, alturaMm: 25, colunas: 2,
  espacoLadoMm: 2, espacoLinhaMm: 2.5, ajusteXMm: -1.2, ajusteYMm: 0.5,
};

describe('pdv_settings -- label_custom_specs', () => {
  test('GET: null para a loja que nunca salvou na conta', async () => {
    mockSql({ caixa_enabled: true });
    const res = await request(app).get(url).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.settings.label_custom_specs).toBeNull();
    expect(res.body.settings.label_printer_prefs).toBeNull();
  });

  test('GET: devolve as medidas salvas', async () => {
    mockSql({ label_custom_specs: [MEDIDA] });
    const res = await request(app).get(url).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.settings.label_custom_specs).toEqual([MEDIDA]);
  });

  test('PUT: grava a medida como veio', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, nome: '40x25 balcão' }] });
    expect(res.status).toBe(200);
    expect(res.body.settings.label_custom_specs).toEqual([{ ...MEDIDA, nome: '40x25 balcão' }]);
    expect(gravado().label_custom_specs).toEqual([{ ...MEDIDA, nome: '40x25 balcão' }]);
  });

  test('PUT: lista vazia e gravada (a loja apagou todas) e null volta a "nunca salvou"', async () => {
    mockSql({ label_custom_specs: [MEDIDA] });
    let res = await put({ label_custom_specs: [] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([]);
    jest.resetAllMocks();
    mockSql({ label_custom_specs: [MEDIDA] });
    res = await put({ label_custom_specs: null });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toBeNull();
  });

  test('PUT: arredonda a decimos, aceita virgula e completa os opcionais com o padrao', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ id: ' m1 ', larguraMm: '50,04', alturaMm: 29.96 }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{
      id: 'm1', larguraMm: 50, alturaMm: 30, colunas: 1,
      espacoLadoMm: 3, espacoLinhaMm: 2, ajusteXMm: 0, ajusteYMm: 0,
    }]);
  });

  test('PUT: chave desconhecida dentro da medida e descartada', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, cor: 'azul', __proto_hack: 1, html: '<b>' }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([MEDIDA]);
  });

  test('PUT: id repetido fica so a primeira medida', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [MEDIDA, { ...MEDIDA, larguraMm: 60 }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([MEDIDA]);
  });

  test.each([
    ['largura abaixo de 15', { larguraMm: 14.9 }, /larguraMm.*15 e 110/],
    ['largura acima de 110', { larguraMm: 110.1 }, /larguraMm.*15 e 110/],
    ['altura abaixo de 10', { alturaMm: 9 }, /alturaMm.*10 e 80/],
    ['altura acima de 80', { alturaMm: 81 }, /alturaMm.*10 e 80/],
    ['4 colunas', { colunas: 4 }, /colunas.*1 e 3/],
    ['coluna quebrada', { colunas: 1.5 }, /colunas/],
    ['espaco lado a lado acima de 10', { espacoLadoMm: 11 }, /espacoLadoMm.*0 e 10/],
    ['espaco entre linhas negativo', { espacoLinhaMm: -1 }, /espacoLinhaMm.*0 e 10/],
    ['ajuste X alem de 8', { ajusteXMm: 8.5 }, /ajusteXMm.*-8 e 8/],
    ['ajuste Y alem de -8', { ajusteYMm: -9 }, /ajusteYMm.*-8 e 8/],
    ['largura que nao e numero', { larguraMm: 'abc' }, /larguraMm/],
    ['largura boolean', { larguraMm: true }, /larguraMm/],
    ['sem altura', { alturaMm: undefined }, /alturaMm e obrigatorio/],
    ['sem id', { id: '' }, /id deve ser texto/],
    ['id longo demais', { id: 'x'.repeat(65) }, /id deve ser texto/],
    ['nome longo demais', { nome: 'n'.repeat(41) }, /nome deve ser texto de ate 40/],
    ['nome que nao e texto', { nome: 12 }, /nome/],
  ])('PUT: %s => 400 com mensagem e nada gravado', async (_rotulo, troca, msg) => {
    mockSql({ label_custom_specs: [MEDIDA] });
    const res = await put({ label_custom_specs: [{ ...MEDIDA, ...troca }] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(msg);
    expect(updates()).toHaveLength(0);
  });

  test.each([
    ['objeto em vez de lista', { a: MEDIDA }],
    ['texto', 'medidas'],
    ['item que nao e objeto', [MEDIDA, 3]],
  ])('PUT: forma errada (%s) => 400', async (_rotulo, valor) => {
    mockSql({});
    const res = await put({ label_custom_specs: valor });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/label_custom_specs/);
    expect(updates()).toHaveLength(0);
  });

  test('PUT: ate 20 medidas passa; 21 => 400', async () => {
    const vinte = Array.from({ length: 20 }, (_, i) => ({ ...MEDIDA, id: 'm' + i }));
    mockSql({});
    let res = await put({ label_custom_specs: vinte });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toHaveLength(20);

    jest.resetAllMocks();
    mockSql({});
    res = await put({ label_custom_specs: vinte.concat([{ ...MEDIDA, id: 'm20' }]) });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/ate 20 medidas/);
    expect(updates()).toHaveLength(0);
  });
});

describe('pdv_settings -- label_custom_specs.precoYMm (so o preco desce ou sobe)', () => {
  const MEDIDA = {
    id: 'mtag35x60v1', nome: 'Tag 35x60 (3 col)', colunas: 3, alturaMm: 60, larguraMm: 35,
    ajusteXMm: 0, ajusteYMm: 0, espacoLadoMm: 0, espacoLinhaMm: 0, dobraMm: 40,
  };

  test.each([[undefined], [null], [0], [''], ['0']])('PUT: precoYMm %p = sem a chave', async (valor) => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, precoYMm: valor }] });
    expect(res.status).toBe(200);
    const salvo = gravado().label_custom_specs[0];
    expect(salvo).toEqual(MEDIDA);
    expect(Object.prototype.hasOwnProperty.call(salvo, 'precoYMm')).toBe(false);
  });

  test('PUT: grava meio milimetro para baixo, com virgula, e para cima', async () => {
    mockSql({});
    let res = await put({ label_custom_specs: [{ ...MEDIDA, precoYMm: '0,5' }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{ ...MEDIDA, precoYMm: 0.5 }]);
    jest.resetAllMocks();
    mockSql({});
    res = await put({ label_custom_specs: [{ ...MEDIDA, precoYMm: -1.2 }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs[0].precoYMm).toBe(-1.2);
  });

  test.each([[6], [-6], ['muito']])('PUT: precoYMm %p => 400 e nada gravado', async (valor) => {
    mockSql({ label_custom_specs: [MEDIDA] });
    const res = await put({ label_custom_specs: [{ ...MEDIDA, precoYMm: valor }] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/precoYMm/);
    expect(updates()).toHaveLength(0);
  });
});

describe('pdv_settings -- label_custom_specs.dobraMm (linha de dobra da tag)', () => {
  // Medida real da Doce Encanto (tag couche 35x60, 3 colunas), como esta gravada.
  const TAG = {
    id: 'mtag35x60v1', nome: 'Tag 35x60 (3 col)', colunas: 3, alturaMm: 60, larguraMm: 35,
    ajusteXMm: 0, ajusteYMm: 0, espacoLadoMm: 0, espacoLinhaMm: 0,
  };

  test('PUT: medida sem dobraMm continua sem a chave (o que ja esta gravado nao muda)', async () => {
    mockSql({ label_custom_specs: [TAG] });
    const res = await put({ label_custom_specs: [TAG] });
    expect(res.status).toBe(200);
    const salvo = gravado().label_custom_specs[0];
    expect(salvo).toEqual(TAG);
    expect(Object.prototype.hasOwnProperty.call(salvo, 'dobraMm')).toBe(false);
  });

  test.each([[null], [0], [''], ['0']])('PUT: dobraMm %p = sem dobra, a chave nao entra', async (valor) => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...TAG, dobraMm: valor }] });
    expect(res.status).toBe(200);
    const salvo = gravado().label_custom_specs[0];
    expect(salvo).toEqual(TAG);
    expect(Object.prototype.hasOwnProperty.call(salvo, 'dobraMm')).toBe(false);
  });

  test('PUT: grava a dobra, arredondada a decimos e aceitando virgula', async () => {
    mockSql({});
    let res = await put({ label_custom_specs: [{ ...TAG, dobraMm: 43 }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{ ...TAG, dobraMm: 43 }]);

    jest.resetAllMocks();
    mockSql({});
    res = await put({ label_custom_specs: [{ ...TAG, dobraMm: '42,96' }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs[0].dobraMm).toBe(43);
  });

  test('GET: devolve a dobra salva', async () => {
    mockSql({ label_custom_specs: [{ ...TAG, dobraMm: 43 }] });
    const res = await request(app).get(url).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.settings.label_custom_specs).toEqual([{ ...TAG, dobraMm: 43 }]);
  });

  test.each([
    ['dobra negativa', { dobraMm: -1 }, /dobraMm.*0 e 300/],
    ['dobra acima de 300', { dobraMm: 301 }, /dobraMm.*0 e 300/],
    ['dobra que nao e numero', { dobraMm: 'meio' }, /dobraMm/],
    ['dobra boolean', { dobraMm: true }, /dobraMm/],
    ['dobra igual a altura', { dobraMm: 60 }, /dobraMm \(linha de dobra\) deve ser menor que alturaMm \(60 mm\)/],
    ['dobra abaixo da etiqueta', { dobraMm: 75 }, /dobraMm.*menor que alturaMm/],
  ])('PUT: %s => 400 com mensagem e nada gravado', async (_rotulo, troca, msg) => {
    mockSql({ label_custom_specs: [TAG] });
    const res = await put({ label_custom_specs: [{ ...TAG, ...troca }] });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(msg);
    expect(updates()).toHaveLength(0);
  });
});

describe('pdv_settings -- label_custom_specs.estilo (boutique)', () => {
  const MEDIDA = {
    id: 'm40x25', nome: '40x25 balcao', larguraMm: 40, alturaMm: 25, colunas: 1,
    espacoLadoMm: 3, espacoLinhaMm: 2, ajusteXMm: 0, ajusteYMm: 0,
  };

  test('PUT: estilo "boutique" e gravado e o GET devolve', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, estilo: 'boutique' }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{ ...MEDIDA, estilo: 'boutique' }]);

    jest.resetAllMocks();
    mockSql({ label_custom_specs: [{ ...MEDIDA, estilo: 'boutique' }] });
    const get = await request(app).get(url).set(auth);
    expect(get.status).toBe(200);
    expect(get.body.settings.label_custom_specs).toEqual([{ ...MEDIDA, estilo: 'boutique' }]);
  });

  test('PUT: estilo e dobraMm convivem na mesma medida', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, dobraMm: 12, estilo: 'boutique' }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{ ...MEDIDA, dobraMm: 12, estilo: 'boutique' }]);
  });

  test('PUT: medida sem estilo continua sem a chave', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [MEDIDA] });
    expect(res.status).toBe(200);
    const salvo = gravado().label_custom_specs[0];
    expect(salvo).toEqual(MEDIDA);
    expect(Object.prototype.hasOwnProperty.call(salvo, 'estilo')).toBe(false);
  });

  test.each([
    ['classico'], ['Boutique'], [' boutique'], [''], [null], [true], [1], [['boutique']], [{ a: 1 }],
  ])('PUT: estilo %p e ignorado (sem a chave, sem 400)', async (valor) => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, estilo: valor }] });
    expect(res.status).toBe(200);
    const salvo = gravado().label_custom_specs[0];
    expect(salvo).toEqual(MEDIDA);
    expect(Object.prototype.hasOwnProperty.call(salvo, 'estilo')).toBe(false);
  });
});

describe('pdv_settings -- label_printer_prefs', () => {
  const PREFS = {
    '105x21': { continuous: true, rowPitchMm: 23.3, offsetYMm: 0.1 },
    '40x25': { continuous: false, rowPitchMm: 28, offsetYMm: -1.5 },
  };

  test('PUT: grava a calibracao por modelo e o GET devolve', async () => {
    mockSql({});
    let res = await put({ label_printer_prefs: PREFS });
    expect(res.status).toBe(200);
    expect(gravado().label_printer_prefs).toEqual(PREFS);

    jest.resetAllMocks();
    mockSql({ label_printer_prefs: PREFS });
    res = await request(app).get(url).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.settings.label_printer_prefs).toEqual(PREFS);
  });

  test('PUT: modelo sem calibracao (99x21, 58mm) ou desconhecido e chave desconhecida sao descartados', async () => {
    mockSql({});
    const res = await put({ label_printer_prefs: {
      '105x21': { continuous: true, rowPitchMm: 23, offsetYMm: 1, lixo: 'x' },
      '99x21': { continuous: true, rowPitchMm: 20, offsetYMm: 1 },
      '58mm': { continuous: true },
      'abc': { continuous: true },
    } });
    expect(res.status).toBe(200);
    expect(gravado().label_printer_prefs).toEqual({ '105x21': { continuous: true, rowPitchMm: 23, offsetYMm: 1 } });
  });

  test('PUT: objeto vazio e gravado (loja sem calibracao) e arredonda a decimos', async () => {
    mockSql({});
    let res = await put({ label_printer_prefs: {} });
    expect(res.status).toBe(200);
    expect(gravado().label_printer_prefs).toEqual({});

    jest.resetAllMocks();
    mockSql({});
    res = await put({ label_printer_prefs: { '30x25': { rowPitchMm: 27.04, offsetYMm: '-0,26' } } });
    expect(res.status).toBe(200);
    expect(gravado().label_printer_prefs).toEqual({ '30x25': { rowPitchMm: 27, offsetYMm: -0.3 } });
  });

  test.each([
    ['passo abaixo da etiqueta (105x21)', { '105x21': { rowPitchMm: 20.9 } }, /105x21\.rowPitchMm.*21 e 26.5/],
    ['passo acima do limite (105x21)', { '105x21': { rowPitchMm: 26.6 } }, /105x21\.rowPitchMm.*21 e 26.5/],
    ['passo abaixo da etiqueta (30x25)', { '30x25': { rowPitchMm: 24.9 } }, /30x25\.rowPitchMm.*25 e 30/],
    ['passo acima do limite (40x25)', { '40x25': { rowPitchMm: 31 } }, /40x25\.rowPitchMm.*25 e 30.5/],
    ['deslocamento alem de 10', { '40x25': { offsetYMm: 10.5 } }, /offsetYMm.*-10 e 10/],
    ['deslocamento alem de -10', { '30x25': { offsetYMm: -11 } }, /offsetYMm.*-10 e 10/],
    ['continuo que nao e boolean', { '105x21': { continuous: 'sim' } }, /continuous deve ser boolean/],
    ['modelo que nao e objeto', { '105x21': 5 }, /105x21 deve ser objeto/],
  ])('PUT: %s => 400 com mensagem e nada gravado', async (_rotulo, valor, msg) => {
    mockSql({ label_printer_prefs: PREFS });
    const res = await put({ label_printer_prefs: valor });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(msg);
    expect(updates()).toHaveLength(0);
  });

  test.each([[['105x21']], ['texto'], [true]])('PUT: forma errada (%p) => 400', async (valor) => {
    mockSql({});
    const res = await put({ label_printer_prefs: valor });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/label_printer_prefs/);
    expect(updates()).toHaveLength(0);
  });
});

describe('pdv_settings -- as chaves de etiqueta convivem com as demais', () => {
  test('PUT de outra chave mantem medidas e calibracao ja salvas', async () => {
    const PREFS = { '105x21': { continuous: true, rowPitchMm: 23.3, offsetYMm: 0.1 } };
    mockSql({ label_custom_specs: [MEDIDA], label_printer_prefs: PREFS, label_size: '40x25' });
    const res = await put({ require_customer: true });
    expect(res.status).toBe(200);
    expect(gravado()).toMatchObject({ require_customer: true, label_size: '40x25', label_custom_specs: [MEDIDA], label_printer_prefs: PREFS });
  });

  test('PUT das chaves de etiqueta nao apaga o restante', async () => {
    mockSql({ caixa_enabled: true, label_size: '58mm', label_offset_mm: -1.5 });
    const res = await put({ label_custom_specs: [MEDIDA] });
    expect(res.status).toBe(200);
    expect(gravado()).toMatchObject({ caixa_enabled: true, label_size: '58mm', label_offset_mm: -1.5, label_custom_specs: [MEDIDA], label_printer_prefs: null });
  });
});

// 04/11/2026: pagina em pe (varias linhas por pagina, para o driver que
// imprime a pagina deitada — Lulume, LABEL-9X20 no Mac). So `true` e gravado.
describe('pdv_settings -- label_custom_specs.paginaEmPe (pagina em pe)', () => {
  test('PUT: true e gravado; GET devolve', async () => {
    mockSql(null);
    const res = await put({ label_custom_specs: [{ ...MEDIDA, paginaEmPe: true }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{ ...MEDIDA, paginaEmPe: true }]);
    mockSql({ label_custom_specs: [{ ...MEDIDA, paginaEmPe: true }] });
    const get = await request(app).get(url).set(auth);
    expect(get.body.settings.label_custom_specs[0].paginaEmPe).toBe(true);
  });

  test.each([[false], ['true'], [1], [null], ['sim']])('PUT: paginaEmPe %p nao cria a chave (medida identica a de antes)', async (valor) => {
    mockSql(null);
    const res = await put({ label_custom_specs: [{ ...MEDIDA, paginaEmPe: valor }] });
    expect(res.status).toBe(200);
    const salvo = gravado().label_custom_specs[0];
    expect(Object.prototype.hasOwnProperty.call(salvo, 'paginaEmPe')).toBe(false);
    expect(salvo).toEqual(MEDIDA);
  });
});

// 04/11/2026: codigo de barras da termica (Lulume, LABEL-9X20 de 203 dpi).
describe('pdv_settings -- label_custom_specs.barrasTermicas', () => {
  test('PUT: true e gravado; GET devolve', async () => {
    mockSql(null);
    const res = await put({ label_custom_specs: [{ ...MEDIDA, barrasTermicas: true }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([{ ...MEDIDA, barrasTermicas: true }]);
    mockSql({ label_custom_specs: [{ ...MEDIDA, barrasTermicas: true }] });
    const get = await request(app).get(url).set(auth);
    expect(get.body.settings.label_custom_specs[0].barrasTermicas).toBe(true);
  });

  test.each([[false], ['true'], [1], [null]])('PUT: barrasTermicas %p nao cria a chave', async (valor) => {
    mockSql(null);
    const res = await put({ label_custom_specs: [{ ...MEDIDA, barrasTermicas: valor }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs[0]).toEqual(MEDIDA);
  });
});

describe('pdv_settings -- label_custom_specs.folhaA4 (folha A4)', () => {
  const FOLHA = {
    id: 'mfolha1', larguraMm: 38.2, alturaMm: 21.2, colunas: 5, espacoLadoMm: 0, espacoLinhaMm: 0,
    ajusteXMm: 0, ajusteYMm: 0, folhaA4: true, linhas: 13, margemEsquerdaMm: 9.5, margemTopoMm: 10.7,
  };

  test('PUT: folha de 65 (5 x 13) e gravada e devolvida', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [FOLHA] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs).toEqual([FOLHA]);
    mockSql({ label_custom_specs: [FOLHA] });
    const get = await request(app).get(url).set(auth);
    expect(get.body.settings.label_custom_specs[0]).toEqual(FOLHA);
  });

  test('PUT: colunas ate 8 so com folhaA4; sem ela continua 1-3', async () => {
    mockSql({});
    const ok = await put({ label_custom_specs: [{ ...FOLHA, larguraMm: 20, colunas: 8, margemEsquerdaMm: 5 }] });
    expect(ok.status).toBe(200);
    jest.resetAllMocks(); mockSql({});
    const ruim = await put({ label_custom_specs: [{ ...MEDIDA, colunas: 4 }] });
    expect(ruim.status).toBe(400);
    expect(updates()).toHaveLength(0);
  });

  test('PUT: sem folhaA4, linhas e margens sao ignoradas (medida igual a de hoje)', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...MEDIDA, linhas: 5, margemTopoMm: 3, margemEsquerdaMm: 3, folhaA4: false }] });
    expect(res.status).toBe(200);
    expect(gravado().label_custom_specs[0]).toEqual({ ...MEDIDA });
  });

  test.each([
    ['linhas 41', { linhas: 41, alturaMm: 5 }],
    ['margem 41', { margemTopoMm: 41 }],
    ['linhas decimal', { linhas: 2.5 }],
  ])('PUT: %s => 400 e nada gravado', async (_n, extra) => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...FOLHA, ...extra }] });
    expect(res.status).toBe(400);
    expect(updates()).toHaveLength(0);
  });

  test('PUT: folha que nao cabe na largura ou na altura da A4 => 400 em portugues', async () => {
    mockSql({});
    const larg = await put({ label_custom_specs: [{ ...FOLHA, margemEsquerdaMm: 20 }] });
    expect(larg.status).toBe(400);
    expect(JSON.stringify(larg.body)).toMatch(/nao cabe na largura da A4/);
    const alt = await put({ label_custom_specs: [{ ...FOLHA, margemTopoMm: 30 }] });
    expect(alt.status).toBe(400);
    expect(JSON.stringify(alt.body)).toMatch(/nao cabe na altura da A4/);
    expect(updates()).toHaveLength(0);
  });

  test('PUT: folha no limite exato da A4 e aceita', async () => {
    mockSql({});
    const res = await put({ label_custom_specs: [{ ...FOLHA, larguraMm: 40, colunas: 5, margemEsquerdaMm: 10, margemTopoMm: 0.6, alturaMm: 22.8, linhas: 13, espacoLinhaMm: 0 }] });
    expect(res.status).toBe(200);
  });
});
