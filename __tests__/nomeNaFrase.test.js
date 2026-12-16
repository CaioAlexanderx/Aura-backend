// ============================================================
// Nome da loja com ponto final ("Loja."): entra sem o ponto quando o texto já pontua depois (nada de "..").
// Uma função só (utils/nomeDaLoja.nomeNaFrase); aqui ela e cada lugar que a usa.
// ============================================================
jest.mock('../src/config/database');
const db = require('../src/config/database');

const { nomeNaFrase } = require('../src/utils/nomeDaLoja');
const R = require('../src/services/waFilaRegras');
const G = require('../src/services/waRespostasAuraRegras');
const convites = require('../src/services/hubConvites');

describe('nomeNaFrase', () => {
  test('com ponto final e pontuação depois, sai sem o ponto', () => {
    expect(nomeNaFrase('Lume Moda.', '. Chegou')).toBe('Lume Moda');
    expect(nomeNaFrase('Lume Moda.', ', com vencimento')).toBe('Lume Moda');
    expect(nomeNaFrase('Lume Moda.', ': troque')).toBe('Lume Moda');
  });
  test('sem o segundo argumento o ponto sai sempre; vários pontos e espaços também', () => {
    expect(nomeNaFrase('Lume Moda.')).toBe('Lume Moda');
    expect(nomeNaFrase('Lume Moda. . ')).toBe('Lume Moda');
  });
  test('sem pontuação depois (ou no fim do texto) o nome fica como está', () => {
    expect(nomeNaFrase('Lume Moda.', ' te dá')).toBe('Lume Moda.');
    expect(nomeNaFrase('Lume Moda.', '')).toBe('Lume Moda.');
  });
  test('nome sem ponto, vazio ou só pontos não muda', () => {
    expect(nomeNaFrase('Lume Moda', '.')).toBe('Lume Moda');
    expect(nomeNaFrase('', '.')).toBe('');
    expect(nomeNaFrase('...', '.')).toBe('...');
    expect(nomeNaFrase(null)).toBe('');
  });
});

describe('texto da fila (preencher)', () => {
  const t = 'Oi, {Nome}. Obrigada por comprar na {Nome da loja}. Um ótimo dia.';
  test('"Loja." e "Loja" dão o mesmo texto, sem ".."', () => {
    const a = R.preencher(t, { Nome: 'Bia', 'Nome da loja': 'Lume Moda.' });
    const b = R.preencher(t, { Nome: 'Bia', 'Nome da loja': 'Lume Moda' });
    expect(a).toBe('Oi, Bia. Obrigada por comprar na Lume Moda. Um ótimo dia.');
    expect(a).toBe(b);
    expect(a.includes('..')).toBe(false);
  });
  test('sem pontuação depois o nome sai como foi gravado', () => {
    expect(R.preencher('a {Nome da loja} te dá {Nome}', { Nome: 'Bia', 'Nome da loja': 'Lume Moda.' })).toBe('a Lume Moda. te dá Bia');
  });
});

describe('respostas da Aura e legendas', () => {
  test('legenda do comprovante', () => {
    expect(G.legendaComprovante({ quando: '2026-11-20', loja: 'Lume Moda.' })).toBe(G.legendaComprovante({ quando: '2026-11-20', loja: 'Lume Moda' }));
    expect(G.legendaComprovante({ quando: '2026-11-20', loja: 'Lume Moda.' }).endsWith('na Lume Moda.')).toBe(true);
    expect(G.legendaComprovante({ quando: '2026-11-20', loja: 'Lume Moda.' }).includes('..')).toBe(false);
  });
});

describe('textos do hub (conversa fechada)', () => {
  const ID = '11111111-2222-3333-4444-555555555555';
  const texto = (x) => x.partes.map((p) => (typeof p === 'string' ? p : (x.campos.find((c) => c.key === p.campo).valor || `[${p.campo}]`))).join('');
  async function textosCom(trade) {
    db.query.mockImplementation(async (sql) => {
      if (String(sql).includes('hubconvite:conv')) return { rows: [{ id: ID, channel: 'whatsapp', nome: 'Bia Torres' }] };
      if (String(sql).includes('hubconvite:loja')) return { rows: [{ trade_name: trade, legal_name: 'X', wa_phone_display: null, wa_waba_id: null, has_token: false }] };
      return { rows: [] };
    });
    return (await convites.textosDaConversa({ companyId: 'c1', conversationId: ID })).textos;
  }
  test('"Loja." e "Loja" dão o mesmo texto nos 4 modelos, sem ".."', async () => {
    const a = (await textosCom('Lume Moda.')).map(texto);
    const b = (await textosCom('Lume Moda')).map(texto);
    expect(a).toEqual(b);
    expect(a.some((x) => x.includes('Lume Moda'))).toBe(true);
    expect(a.every((x) => !x.includes('..'))).toBe(true);
  });
});
