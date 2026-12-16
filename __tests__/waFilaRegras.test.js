// Regras puras da fila do dia (E2a): datas, ordem, teto, intervalo de compra, textos, telefone.
'use strict';

const R = require('../src/services/waFilaRegras');

describe('hora e proxima fila (Sao Paulo)', () => {
  it.each([
    ['2026-11-30T10:59:00Z', false, '2026-11-30T08:00:00-03:00'], // 07:59 em SP
    ['2026-11-30T11:00:00Z', true, '2026-12-01T08:00:00-03:00'], // 08:00 em SP
    ['2026-11-30T02:30:00Z', true, '2026-11-30T08:00:00-03:00'], // 23:30 de 29/11 em SP: ainda e o dia 29
  ])('%s -> monta=%s proxima=%s', (iso, monta, prox) => {
    const t = new Date(iso);
    expect(R.jaPodeMontar(t)).toBe(monta);
    expect(R.proximaEm(t)).toBe(prox);
  });
  it('o dia e o de Sao Paulo, nunca o do UTC', () => {
    expect(R.hojeBRT(new Date('2026-12-01T01:00:00Z'))).toBe('2026-11-30');
  });
});

describe('aniversario: codigos mes*100+dia', () => {
  it('dia = so hoje', () => expect(R.codigosDoAniversario('2026-11-30', 'dia')).toEqual([1130]));
  it('semana = hoje e os 6 dias anteriores, virando o mes', () => {
    expect(R.codigosDoAniversario('2026-12-03', 'semana').sort((a, b) => a - b)).toEqual([1127, 1128, 1129, 1130, 1201, 1202, 1203]);
  });
  it('29/02 vale 28/02 em ano comum (2027) e so 29/02 em bissexto (2028)', () => {
    expect(R.codigosDoAniversario('2027-02-28', 'dia').sort()).toEqual([228, 229]);
    expect(R.codigosDoAniversario('2028-02-28', 'dia')).toEqual([228]);
    expect(R.codigosDoAniversario('2028-02-29', 'dia')).toEqual([229]);
  });
  it('semana que atravessa 28/02 de ano comum inclui 29/02', () => {
    expect(R.codigosDoAniversario('2027-03-02', 'semana')).toEqual(expect.arrayContaining([228, 229, 301, 302]));
  });
  it('semana na virada do ano (2027-01-02) alcanca 27/12', () => {
    expect(R.codigosDoAniversario('2027-01-02', 'semana')).toEqual(expect.arrayContaining([1227, 1231, 101, 102]));
  });
});

describe('dias desde o aniversario', () => {
  it.each([
    ['1990-11-30', '2026-11-30', 0],
    ['1990-11-27', '2026-11-30', 3],
    ['1904-11-30', '2026-11-30', 0], // importacao sem ano guarda 1904
    ['1904-02-29', '2027-02-28', 0], // 29/02 em ano comum celebra 28/02
    ['1904-02-29', '2027-03-02', 2],
    ['1990-12-30', '2027-01-02', 3], // virou o ano
  ])('%s em %s = %s', (nasc, hoje, n) => expect(R.diasDesdeAniversario(nasc, hoje)).toBe(n));
  it('data invalida = null', () => expect(R.diasDesdeAniversario(null, '2026-11-30')).toBeNull());
});

describe('faz tempo que nao compra', () => {
  it.each([
    // compras, dias, intervalo medio, entra?
    [3, 31, 10, true], // limite = max(30, 15) = 30
    [3, 30, 10, false], // exatamente 30 nao passa
    [3, 60, 40, false], // limite = 1,5 x 40 = 60
    [3, 61, 40, true],
    [5, 90, 60, false], // limite = 90
    [5, 91, 60, true],
    [2, 45, 0, false], // menos de 3: mais de 45
    [2, 46, 0, true],
    [1, 46, 0, true],
    [0, 46, 0, true],
    [3, 181, 10, false], // teto de 180
    [3, 180, 10, true],
    [2, 181, 0, false],
    [4, 170, 150, false], // intervalo longo: 1,5 x 150 = 225 > 180, nunca entra
  ])('compras=%s dias=%s intervalo=%s -> %s', (compras, dias, intervaloMedio, esperado) => {
    expect(R.entraFazTempo({ compras, dias, intervaloMedio })).toBe(esperado);
  });
  it.each([[31, 'pouco mais de um mês'], [59, 'pouco mais de um mês'], [60, 'uns 2 meses'], [90, 'uns 3 meses'], [180, 'uns 6 meses']])(
    'tempo de %s dias = %s', (d, t) => expect(R.tempoDesde(d)).toBe(t)
  );
});

describe('teto de 30 na ordem parcelas, aniversarios, faz tempo', () => {
  const lista = (n, p) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}` }));
  it('cabe tudo: nada de excedente', () => {
    const r = R.aplicarTeto({ parcela: lista(5, 'p'), aniversario: lista(3, 'a'), faz_tempo: lista(2, 'f') });
    expect(r.itens).toHaveLength(10);
    expect(r.excedente).toEqual({ parcela: 0, aniversario: 0, faz_tempo: 0 });
    expect(r.itens.map((i) => i.tipo)).toEqual([...Array(5).fill('parcela'), ...Array(3).fill('aniversario'), ...Array(2).fill('faz_tempo')]);
  });
  it('parcelas ocupam o teto e empurram o resto', () => {
    const r = R.aplicarTeto({ parcela: lista(35, 'p'), aniversario: lista(4, 'a'), faz_tempo: lista(6, 'f') });
    expect(r.itens).toHaveLength(30);
    expect(r.itens.every((i) => i.tipo === 'parcela')).toBe(true);
    expect(r.excedente).toEqual({ parcela: 5, aniversario: 4, faz_tempo: 6 });
  });
  it('corta no meio de uma lista e preserva a ordem de dentro', () => {
    const r = R.aplicarTeto({ parcela: lista(10, 'p'), aniversario: lista(15, 'a'), faz_tempo: lista(20, 'f') });
    expect(r.itens.filter((i) => i.tipo === 'aniversario')).toHaveLength(15);
    expect(r.itens.filter((i) => i.tipo === 'faz_tempo').map((i) => i.id)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4']);
    expect(r.excedente).toEqual({ parcela: 0, aniversario: 0, faz_tempo: 15 });
  });
  it('exatamente 30 nao deixa excedente', () => {
    expect(R.aplicarTeto({ parcela: lista(30, 'p') }).excedente.parcela).toBe(0);
  });
});

describe('telefone: DDD + ultimos 8 digitos', () => {
  it.each([
    ['11987654321', '1187654321'],
    ['1187654321', '1187654321'], // sem o 9
    ['5511987654321', '1187654321'], // com 55 e 9
    ['551187654321', '1187654321'], // com 55 e sem 9
    ['+55 (11) 98765-4321', '1187654321'],
  ])('%s -> %s', (raw, chave) => expect(R.chaveFone(raw)).toBe(chave));
  it.each([[''], [null], ['123'], ['999999999999999']])('invalido %s', (raw) => expect(R.chaveFone(raw)).toBeNull());
  it('9o digito diferente e a mesma pessoa; DDD diferente nao', () => {
    expect(R.chaveFone('5511987654321')).toBe(R.chaveFone('551187654321'));
    expect(R.chaveFone('5511987654321')).not.toBe(R.chaveFone('5521987654321'));
  });
});

describe('vencimento, selo e textos', () => {
  const hoje = '2026-11-30';
  it.each([
    ['2026-11-30', '30/11'], ['2026-11-29', 'ontem'], ['2026-11-26', 'na quinta, 26/11'],
    ['2026-11-25', 'na quarta, 25/11'], ['2026-11-28', 'no sábado, 28/11'], ['2026-11-24', 'na terça, 24/11'],
  ])('vencimento %s -> %s', (due, txt) => expect(R.vencimentoDoTexto(due, hoje)).toBe(txt));
  it.each([['2026-11-30', 'vence hoje'], ['2026-11-29', 'venceu ontem'], ['2026-11-27', 'venceu há 3 dias']])(
    'selo %s -> %s', (due, s) => expect(R.seloDaParcela(due, hoje)).toBe(s)
  );
  it.each([[0, 'hoje'], [1, 'ontem'], [4, 'há 4 dias']])('selo aniversario %s -> %s', (d, s) => expect(R.seloDoAniversario(d)).toBe(s));

  const padrao = (k) => R.TEXTO_POR_CHAVE.get(k).padrao;
  it('parcela de hoje sem Pix e com valor', () => {
    expect(R.preencher(padrao('parcela_hoje'), { Nome: 'Marta', 'Nome da loja': 'Lume', Parcela: '2 de 4', Vencimento: '30/11', Valor: R.reais(120) }))
      .toBe('Oi, Marta. A parcela 2 de 4 do seu crediário na Lume vence hoje, 30/11: R$ 120,00. Dá para pagar na loja.');
  });
  it('parcela de hoje com Pix fala do Pix logo abaixo', () => {
    expect(padrao('parcela_hoje_pix')).toContain('O Pix vai logo abaixo');
    expect(padrao('parcela_hoje')).not.toContain('Pix');
  });
  it('aniversario com e sem presente', () => {
    expect(R.preencher(padrao('aniversario_com'), { Nome: 'Bia', 'Nome da loja': 'Lume', Presente: '10% de desconto', Validade: '15/12' }))
      .toBe('Feliz aniversário, Bia. Para comemorar, a Lume te dá 10% de desconto em qualquer peça até 15/12. É só mostrar esta mensagem.');
    expect(R.preencher(padrao('aniversario_sem'), { Nome: 'Bia', 'Nome da loja': 'Lume' })).toContain('Obrigada por comprar com a gente na Lume.');
  });
  it('faz tempo: com peca e sem peca (o trecho some)', () => {
    const v = { Nome: 'Ana', 'Nome da loja': 'Lume', Tempo: 'uns 3 meses', 'Última compra': 'vestido verde' };
    expect(R.preencher(padrao('faz_tempo'), v)).toBe('Oi, Ana. Faz uns 3 meses da sua última compra aqui: vestido verde. Chegou novidade na Lume. Quer que eu mande fotos?');
    expect(R.preencher(R.semPecaDaUltimaCompra(padrao('faz_tempo')), { ...v, 'Última compra': '' }))
      .toBe('Oi, Ana. Faz uns 3 meses da sua última compra aqui. Chegou novidade na Lume. Quer que eu mande fotos?');
    expect(R.semPecaDaUltimaCompra('Da sua {Última compra}!')).toBe('Da sua uma peça!');
  });
  it('reais e primeiro nome', () => {
    expect(R.reais(1234.5)).toBe('R$ 1.234,50');
    expect(R.primeiroNome('  Marta  Souza ')).toBe('Marta');
    expect(R.primeiroNome('')).toBe('Cliente');
  });
  it('cabecalho: mes/ano e resposta com ate 80 letras', () => {
    expect(R.mesAno('2025-03-15T12:00:00Z')).toBe('mar/2025');
    expect(R.cortarResposta('a'.repeat(200))).toHaveLength(80);
    expect(R.cortarResposta('  oi   tudo bem ')).toBe('oi tudo bem');
  });
});

describe('validacao de texto', () => {
  const campos = ['Nome', 'Valor'];
  it('aceita campos conhecidos', () => expect(R.validarTexto('Oi, {Nome}: {Valor}', campos)).toEqual({ ok: true, texto: 'Oi, {Nome}: {Valor}' }));
  it.each([
    ['', 'VAZIO'], ['   ', 'VAZIO'], [null, 'VAZIO'], [42, 'VAZIO'],
    ['x'.repeat(701), 'LONGO'],
    ['Oi {Cor}', 'CAMPO'],
    ['Oi {Nome', 'CHAVES'],
    ['Oi <b>{Nome}</b>', 'HTML'],
    ['<script>alert(1)</script>', 'HTML'],
  ])('recusa %j -> %s', (t, motivo) => expect(R.validarTexto(t, campos)).toMatchObject({ ok: false, motivo }));
  it('700 letras passa, 701 nao; "<3" nao e HTML', () => {
    expect(R.validarTexto('x'.repeat(700), campos).ok).toBe(true);
    expect(R.validarTexto('Obrigada <3', campos).ok).toBe(true);
  });
  it('texto avulso vai ate 1000', () => {
    expect(R.validarTexto('y'.repeat(1000), null, R.MAX_TEXTO_AVULSO).ok).toBe(true);
    expect(R.validarTexto('y'.repeat(1001), null, R.MAX_TEXTO_AVULSO).motivo).toBe('LONGO');
  });
  it('tira caracteres de controle', () => expect(R.validarTexto('Oi\u0000 tudo\r\nbem', null).texto).toBe('Oi tudo\nbem'));
});

describe('estado e eco', () => {
  const t = new Date('2026-11-30T15:00:00Z');
  it.each([
    [{}, {}, 'pronta'],
    [{ tocada_em: t }, {}, 'tocada'],
    [{ tocada_em: t, enviada_em: t }, {}, 'enviada'],
    [{ tocada_em: t, enviada_em: t }, { respondeuDepois: true }, 'respondeu'],
    [{}, { respondeuDepois: true }, 'respondeu'],
    [{ enviada_em: t }, { resolvida: 'paga', respondeuDepois: true }, 'paga'],
    [{}, { resolvida: 'comprou' }, 'comprou'],
  ])('%j %j -> %s', (item, ctx, estado) => expect(R.estadoDoItem(item, ctx)).toBe(estado));

  const eco = new Date('2026-11-30T15:00:00Z');
  it.each([
    ['2026-11-30T14:59:00Z', true], ['2026-11-30T13:00:00Z', true], ['2026-11-30T12:59:59Z', false],
    ['2026-11-30T15:00:00Z', true], ['2026-11-30T15:00:59Z', true], ['2026-11-30T15:01:00Z', true], ['2026-11-30T15:01:01Z', false], [null, false],
  ])('toque %s -> marca=%s', (toque, marca) => expect(R.ecoMarca(toque, eco)).toBe(marca));
});
