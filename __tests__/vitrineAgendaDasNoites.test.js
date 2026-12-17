// ============================================================
// AURA. — Vitrine: secao "Agenda" das noites (fase 3, migration 514)
//
// A pagina da loja on-line mostra as proximas noites publicadas (no maximo
// 6) so na loja com plano Negocio ou superior. O que este arquivo cobre,
// pela rota de verdade (storefront.js -> buildStorefront ->
// buildStorefrontPage), com as lojas congeladas de
// lojaSemPersonalizavel.fixture.test.js:
//   1. loja Negocio SEM noite, loja Essencial e banco sem a 514: a home sai
//      byte a byte igual ao hash gravado antes desta mudanca
//   2. loja Negocio com noites: a secao aparece com dia, hora, atracao e
//      couvert ("sem couvert" quando 0), nunca o cache; tirando a secao e o
//      CSS dela, o resto da pagina e a pagina de antes
//   3. no maximo 6 noites; atracao com HTML sai escapada
//   4. a consulta pede so publicar_na_loja, nao canceladas, da loja certa
// ============================================================
'use strict';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const db = require('../src/config/database');
const { esquecerPagina } = require('../src/services/cacheDaPaginaDaLoja');
const storefront = require('../src/routes/storefront');
const agenda = require('../src/templates/storefront/parts/agenda');
const { AGORA, cenarios } = require('./fixtures/lojaSemPersonalizavel/dados');
const hashes = require('./fixtures/lojaSemPersonalizavel/hashes.json');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Mesmo mock de lojaSemPersonalizavel.fixture.test.js (copiado: aquele
// arquivo e o guarda byte a byte e nao exporta nada), com as noites a mais.
let naoRespondidas = [];
let consultasDasNoites = [];
function bancoDa(loja, noites) {
  return async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    const cabeca = s.split(' WHERE ')[0];
    const ids = Array.isArray(params[0]) ? params[0] : [];

    if (s.includes('FROM pdv_noites')) {
      consultasDasNoites.push({ s, params });
      if (noites instanceof Error) throw noites;
      return { rows: noites || [] };
    }
    if (s.startsWith('WITH todos AS')) return { rows: loja.resumo ? [loja.resumo] : [] };
    if (s.startsWith('WITH visiveis AS')) return { rows: loja.arvore };
    if (s.startsWith('WITH pecas AS')) return { rows: loja.capas };
    if (s.includes(' AS restam')) return { rows: loja.ultimas };
    if (s.includes(' AS vendidos')) return { rows: loja.mais_vendidos };
    if (s.includes(' AS atributo')) return { rows: loja.facetas };
    if (s.includes('category AS nome')) return { rows: loja.barra };
    if (s.includes('::float AS min')) return { rows: [loja.faixa] };
    if (s.includes('COUNT(*)::int AS n')) return { rows: [{ n: loja.total }] };
    if (/FROM product_variants pv /.test(s)) return { rows: loja.variantes.filter((v) => ids.includes(v.product_id)) };

    if (cabeca.includes('company_pdv_settings') || cabeca === 'SELECT * FROM digital_channel_config') {
      return { rows: params[0] === loja.config.slug ? [loja.config] : [] };
    }
    if (cabeca.includes('FROM companies_payment_gateways')) return { rows: loja.gateway };
    if (cabeca.startsWith('SELECT trade_name')) return { rows: [loja.empresa] };
    if (cabeca.includes('FROM product_category_links')) return { rows: loja.vinculos.filter((l) => ids.includes(l.product_id)) };
    if (cabeca.includes('FROM product_categories')) return { rows: loja.categorias };
    if (cabeca.includes('FROM product_images')) return { rows: [] };
    if (cabeca.includes('FROM products')) {
      if (cabeca.includes('stock_min')) return { rows: loja.novidades };
      if (s.includes('AND id = $2')) return { rows: loja.produtos.filter((p) => p.id === params[1]) };
      return { rows: loja.produtos };
    }
    naoRespondidas.push(s.slice(0, 160));
    throw new Error('consulta sem resposta no teste: ' + s.slice(0, 160));
  };
}

const app = express();
app.use('/api/v1/storefront', storefront);

beforeAll(() => {
  jest.useFakeTimers({
    now: new Date(AGORA),
    doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
      'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  });
});
afterAll(() => jest.useRealTimers());
beforeEach(() => {
  naoRespondidas = [];
  consultasDasNoites = [];
  esquecerPagina();
  db.query.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  expect(naoRespondidas).toEqual([]);
});

function lojaComPlano(plan, comandaEnabled = true) {
  const loja = cenarios.loja_simples();
  loja.config = {
    ...loja.config,
    company_plan: plan,
    company_pdv_settings: { ...(loja.config.company_pdv_settings || {}), comanda_enabled: comandaEnabled },
  };
  return loja;
}

async function home(loja, noites) {
  db.query.mockImplementation(bancoDa(loja, noites));
  const r = await request(app).get(`/api/v1/storefront/${loja.config.slug}/page`);
  expect(r.status).toBe(200);
  return r.text;
}

const ANTES = hashes['loja_simples.home'];

// Como sai do banco (listarNoites): data e hora em texto, valores numeric.
const NOITE = (data, hora, atracao, couvert, extra = {}) => ({
  id: `00000000-0000-4000-8000-${String(data).replace(/-/g, '')}${hora.replace(':', '').padEnd(4, '0')}`.slice(0, 36),
  data, hora, atracao, couvert, cache: 4321.77, observacao: 'Pagar o cachê no Pix do baterista', publicar_na_loja: true,
  cancelada_em: null, ...extra,
});

describe('sem noite, a pagina de antes, byte a byte', () => {
  test('loja Negocio sem noite publicada', async () => {
    const html = await home(lojaComPlano('negocio'), []);
    expect(consultasDasNoites).toHaveLength(1);
    expect({ bytes: Buffer.byteLength(html), sha256: sha(html) }).toEqual(ANTES);
  });

  test('loja Essencial: nem consulta as noites', async () => {
    const html = await home(lojaComPlano('essencial'), [NOITE('2026-11-20', '21:00', 'Trio', 15)]);
    expect(consultasDasNoites).toHaveLength(0);
    expect({ bytes: Buffer.byteLength(html), sha256: sha(html) }).toEqual(ANTES);
  });

  test('comanda desligada: nem consulta as noites, a pagina sai igual', async () => {
    const html = await home(lojaComPlano('negocio', false), [NOITE('2026-11-20', '21:00', 'Trio', 15)]);
    expect(consultasDasNoites).toHaveLength(0);
    expect({ bytes: Buffer.byteLength(html), sha256: sha(html) }).toEqual(ANTES);
  });

  test('banco sem a 514 (42P01): a pagina sai igual, sem erro no log', async () => {
    const semTabela = Object.assign(new Error('relation "pdv_noites" does not exist'), { code: '42P01' });
    const html = await home(lojaComPlano('expansao'), semTabela);
    expect({ bytes: Buffer.byteLength(html), sha256: sha(html) }).toEqual(ANTES);
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('agenda'), expect.anything());
  });
});

describe('com noites', () => {
  const noites = [
    NOITE('2026-11-20', '21:00', 'Trio Marambaia', 15),
    NOITE('2026-11-21', '18:30', 'Voz e Violão', 0),
    NOITE('2026-11-22', '20:00', 'Roda <b>de</b> Samba $& Cia', 12.5),
  ];

  test('a secao Agenda aparece com dia, hora, atracao e couvert, nunca o cache', async () => {
    const html = await home(lojaComPlano('negocio'), noites);
    expect(html).toContain('<section class="home-sec agenda-sec" id="agendaNoites" aria-label="Agenda">');
    expect(html).toContain('<h2 class="home-sec-tit">Agenda</h2><span class="agenda-sub">Próximas noites</span>');
    expect(html).toContain('<span class="agenda-dia">Sex 20/11</span><span class="agenda-hora mono">21h</span>');
    expect(html).toContain('<div class="agenda-atracao">Trio Marambaia</div>');
    expect(html).toContain('<div class="agenda-couvert">couvert R$ 15</div>');
    expect(html).toContain('<span class="agenda-dia">Sáb 21/11</span><span class="agenda-hora mono">18h30</span>');
    expect(html).toContain('<div class="agenda-couvert">sem couvert</div>');
    expect(html).toContain('<div class="agenda-atracao">Roda &lt;b&gt;de&lt;/b&gt; Samba $&amp; Cia</div>');
    expect(html).toContain('<div class="agenda-couvert">couvert R$ 12,50</div>');
    expect(html).not.toContain('4321');
    expect(html).not.toContain('4.321');
    expect(html).not.toContain('baterista');
    // A agenda vem antes dos blocos da home, uma vez so.
    expect(html.split('id="agendaNoites"')).toHaveLength(2);
    expect(html.indexOf('id="agendaNoites"')).toBeLessThan(html.indexOf('id="tiraCats"'));

    // A consulta: so as publicas, nao canceladas, desta loja, no maximo 6.
    expect(consultasDasNoites).toHaveLength(1);
    const q = consultasDasNoites[0];
    expect(q.s).toContain('publicar_na_loja = true');
    expect(q.s).toContain('cancelada_em IS NULL');
    expect(q.s).toContain('LIMIT 6');
    expect(q.params[0]).toBe(lojaComPlano('negocio').config.company_id);

    // Tirando a secao e o CSS dela, sobra a pagina de antes.
    const semAgenda = html
      .replace(agenda.htmlDe(agenda.noitesDaAgenda(noites.map(publica))) + '\n', '')
      .replace(`<style>${agenda.CSS}</style>\n`, '');
    expect({ bytes: Buffer.byteLength(semAgenda), sha256: sha(semAgenda) }).toEqual(ANTES);
  });

  test('no maximo 6 noites na pagina', () => {
    const muitas = Array.from({ length: 9 }, (_, i) => publica(NOITE(`2026-12-${String(10 + i)}`, '21:00', `Show ${i + 1}`, 10)));
    const lista = agenda.noitesDaAgenda(muitas);
    expect(lista.map((n) => n.atracao)).toEqual(['Show 1', 'Show 2', 'Show 3', 'Show 4', 'Show 5', 'Show 6']);
    expect(agenda.htmlDe(lista).split('class="agenda-noite"')).toHaveLength(7);
    expect(agenda.noitesDaAgenda(null)).toEqual([]);
  });
});

// O que noitesDaVitrine entrega a pagina (forma publica).
function publica(n) {
  return { data: n.data, hora: n.hora, atracao: n.atracao, couvert: Number(n.couvert) };
}
