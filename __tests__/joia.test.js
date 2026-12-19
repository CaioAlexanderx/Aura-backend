// ============================================================
// AURA. — Ficha da peca (Joias fase 0, migration 520): leitura e
// normalizacao do corpo (services/joia.js), a migration e o caminho quente.
// O caminho no banco esta em joia.banco.test.js.
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const j = require('../src/services/joia');
const { kitsPadraoDaFrente } = require('../src/services/kits');
const { lerConfig } = require('../src/services/lotes');
const { painelNaFrente } = require('../src/services/painelPerfumaria');

function erroDe(fn) {
  try { fn(); } catch (e) { return e; }
  return null;
}

const FICHA = {
  tipo: 'semijoia', banho: 'Ouro 18k', pedra: 'Zircônia, sintética', acabamento: 'Dourado, polido',
  peso_g: '3,2', modelo: 'Solitário', fecho: '', colecao: 'Aurora, verão 26',
  garantia_banho_meses: '12', grade_eixo: 'aro',
};

describe('lerFicha', () => {
  test('ficha do mockup (tela 1), normalizada', () => {
    expect(j.lerFicha(FICHA)).toEqual({
      tipo: 'semijoia', banho: 'Ouro 18k', pedra: 'Zircônia, sintética', acabamento: 'Dourado, polido',
      peso_g: 3.2, modelo: 'Solitário', fecho: null, colecao: 'Aurora, verão 26',
      garantia_banho_meses: 12, grade_eixo: 'aro',
    });
  });

  test('campo ausente = vazio (o PUT troca a ficha inteira)', () => {
    expect(j.lerFicha({ tipo: 'joia' })).toEqual({
      tipo: 'joia', banho: null, pedra: null, acabamento: null, peso_g: null, modelo: null,
      fecho: null, colecao: null, garantia_banho_meses: null, grade_eixo: null,
    });
  });

  test('tipo e eixo sem diferenca de maiuscula; fora da lista = 400 com o rotulo', () => {
    expect(j.lerFicha({ tipo: 'Bijuteria', grade_eixo: 'Comprimento' })).toMatchObject({ tipo: 'bijuteria', grade_eixo: 'comprimento' });
    const e = erroDe(() => j.lerFicha({ tipo: 'relogio' }));
    expect(e.status).toBe(400);
    expect(e.body).toEqual({ error: 'Confira o campo Tipo.', code: 'JOIA_CAMPO_INVALIDO' });
    expect(erroDe(() => j.lerFicha({ grade_eixo: 'tamanho' })).body.error).toBe('Confira o campo Grade.');
  });

  test('peso: "3,2", "3.2" e 3.2; zero, negativo, 3 casas e texto = 400', () => {
    expect(j.lerPeso('3,2')).toBe(3.2);
    expect(j.lerPeso('3.25')).toBe(3.25);
    expect(j.lerPeso(3.2)).toBe(3.2);
    expect(j.lerPeso('')).toBeNull();
    for (const ruim of ['0', 0, -1, '3,255', 'três', '100000', 1.234, {}]) {
      expect(erroDe(() => j.lerPeso(ruim)).body.error).toBe('Confira o campo Peso.');
    }
  });

  test('garantia do banho: 0 a 120 meses, inteiro', () => {
    expect(j.lerGarantia('12')).toBe(12);
    expect(j.lerGarantia(0)).toBe(0);
    expect(j.lerGarantia(120)).toBe(120);
    for (const ruim of [121, '1,5', -1, 'um ano']) {
      expect(erroDe(() => j.lerGarantia(ruim)).body.error).toBe('Confira o campo Prazo desta peça.');
    }
  });

  test('texto: limpa controle e espacos; acima do limite = 400', () => {
    expect(j.lerFicha({ pedra: '  Zir\u0000cônia   sintética ' }).pedra).toBe('Zir cônia sintética');
    expect(erroDe(() => j.lerFicha({ banho: 'x'.repeat(41) })).body.error).toBe('Confira o campo Banho.');
    expect(j.lerFicha({ banho: 'x'.repeat(40) }).banho).toHaveLength(40);
    expect(erroDe(() => j.lerFicha({ acabamento: 'x'.repeat(81) })).body.error).toBe('Confira o campo Cor e acabamento.');
  });

  test('corpo vazio, tudo em branco e limpar com campo = 400; limpar sozinho = ficha vazia', () => {
    expect(erroDe(() => j.lerFicha({})).body).toEqual({ error: j.TEXTO_SEM_CAMPO, code: 'JOIA_INVALIDO' });
    expect(erroDe(() => j.lerFicha(null)).status).toBe(400);
    expect(erroDe(() => j.lerFicha({ banho: '', pedra: '  ' })).body.error).toBe(j.TEXTO_TUDO_EM_BRANCO);
    expect(erroDe(() => j.lerFicha({ limpar: true, banho: 'Ródio' })).body.error).toBe(j.TEXTO_LIMPAR_SOZINHO);
    expect(j.fichaVazia(j.lerFicha({ limpar: true }))).toBe(true);
  });
});

describe('sem a migration 520 (42P01)', () => {
  test('GET e PUT respondem 503 JOIA_INDISPONIVEL', async () => {
    const produto = { rows: [{ id: '00000000-0000-4000-8000-000000000001', company_id: 'c' }] };
    const semTabela = Object.assign(new Error('relation "product_joia" does not exist'), { code: '42P01' });
    const db = { query: jest.fn().mockResolvedValueOnce(produto).mockRejectedValueOnce(semTabela) };
    const args = { companyId: 'c', productId: produto.rows[0].id };
    await expect(j.abrirFicha(db, args)).rejects.toMatchObject({ status: 503, body: { code: 'JOIA_INDISPONIVEL' } });
    db.query.mockResolvedValueOnce(produto).mockRejectedValueOnce(semTabela);
    await expect(j.gravarFicha(db, { ...args, ficha: j.lerFicha({ tipo: 'joia' }) }))
      .rejects.toMatchObject({ status: 503 });
  });
});

describe('a frente joias nao liga o que e da perfumaria', () => {
  test('kits, lote e validade e o painel da perfumaria ficam desligados', () => {
    expect(kitsPadraoDaFrente('joias')).toBe(false);
    expect(lerConfig({}, 'joias').controle).toBe(false);
    expect(painelNaFrente('joias', {})).toBe(false);
  });
});

describe('caminho quente: venda, Caixa, lista e catalogo nao leem a ficha da peca', () => {
  test.each([
    'src/routes/products.js', 'src/routes/pdv.js', 'src/routes/transactionSale.js',
    'src/routes/scanner.js', 'src/routes/sales.js', 'src/services/catalogoPaginado.js',
    'src/routes/storefront.js', 'src/routes/productsVariations.js',
  ])('%s', (arquivo) => {
    const texto = fs.readFileSync(path.join(__dirname, '..', arquivo), 'utf8');
    expect(texto).not.toMatch(/product_joia/);
  });
});

describe('migration 520', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '520_joias_ficha_da_peca.sql'), 'utf8');
  const TODAS = ['varejo', 'matcon', 'otica', 'assistencia', 'studio', 'adega', 'perfumaria', 'joias', 'outro'];
  const lista = TODAS.map((s) => `'${s}'`).join(',');

  test('os dois CHECKs trazem a lista completa, sem perder nenhuma frente', () => {
    expect(sql).toContain(`CHECK (segment IS NULL OR segment IN (${lista}))`);
    expect(sql).toContain(`CHECK (segment_suggested IS NULL OR segment_suggested IN (${lista}))`);
  });

  test('a lista do banco e a mesma de services/segment.js', () => {
    // 'mecanica' entrou depois (523 e 521, Mecanica): o resto e a lista da 520.
    expect(require('../src/services/segment').SEGMENTS.filter((v) => v !== 'mecanica')).toEqual(TODAS);
  });

  test('so acrescimos: nenhum gatilho e nenhuma coluna em products/product_variants', () => {
    const semComentario = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    expect(semComentario).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?TRIGGER/i);
    expect(semComentario).not.toMatch(/ALTER\s+TABLE\s+(products|product_variants)\b/i);
    expect(semComentario).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/i);
    expect(semComentario).not.toMatch(/\bDELETE\s+FROM\b/i);
  });

  test('LF, sem CRLF', () => {
    expect(sql).not.toContain('\r');
  });
});
