// ============================================================
// AURA — Respostas da Aura: regras PURAS (E4, 29/11/2026)
//
// Tabela de frases (reconhece, nao reconhece, ambiguas, negativas), o "sim" curto da oferta do Pix, o horario
// agrupado e os textos que a cliente le (parcelas com 1, 4 e 6; Pix; legenda do comprovante).
// ============================================================
'use strict';

const G = require('../src/services/waRespostasAuraRegras');

describe('reconhecer: o que a cliente pediu', () => {
  const tabela = [
    // parcelas
    ['quanto eu devo?', 'parcelas'],
    ['Quanto falta pagar', 'parcelas'],
    ['quanto falta', 'parcelas'],
    ['tô devendo quanto?', 'parcelas'],
    ['quais parcelas estão em aberto', 'parcelas'],
    ['em aberto', 'parcelas'],
    ['minha parcela', 'parcelas'],
    ['qual o valor do meu crediário', 'parcelas'],
    ['CARNÊ', 'parcelas'],
    // pix
    ['quero o pix', 'pix'],
    ['Pix', 'pix'],
    ['me manda o pix copia e cola', 'pix'],
    ['pode mandar o PIX?', 'pix'],
    ['preciso do copia e cola', 'pix'],
    // parcelas + pix = pix
    ['quanto devo e qual o pix', 'pix'],
    ['pix da parcela', 'pix'],
    ['quero pagar a parcela por pix', 'pix'],
    // comprovante
    ['me manda o comprovante da compra', 'comprovante'],
    ['preciso do recibo', 'comprovante'],
    ['queria o cupom da compra', 'comprovante'],
    ['Comprovante?', 'comprovante'],
    // horario
    ['que horas vocês abrem?', 'horario'],
    ['qual o horário de vocês', 'horario'],
    ['vocês abrem hoje?', 'horario'],
    ['tá aberto hoje?', 'horario'],
    ['que horas fecham', 'horario'],
    ['qual o endereço', 'horario'],
    ['onde fica a loja', 'horario'],
    ['me manda a localização', null],
    ['qual a localização da loja', 'horario'],
    ['me passa o endereço', 'horario'],
    ['endereço de vocês?', 'horario'],
    ['fecha que horas?', 'horario'],
    // aperta o falso positivo (duvida = nao responde)
    ['devo', 'parcelas'],
    ['quanto devo', 'parcelas'],
    ['devo quanto', 'parcelas'],
    ['o que eu devo?', 'parcelas'],
    ['estou devendo?', 'parcelas'],
    ['devo levar documento?', null],
    ['devo ir hoje?', null],
    ['meu carne', 'parcelas'],
    ['o carne ta em aberto?', 'parcelas'],
    ['carnê', 'parcelas'],
    ['tem carne?', null],
    ['vende carne?', null],
    ['parcela em quantas vezes?', null],
    ['posso parcelar em 3 vezes', null],
    ['parcelam no cartão?', null],
    ['tem juros na parcela?', null],
    ['vocês aceitam pix?', null],
    ['aceita pix', null],
    ['pix tem desconto?', null],
    ['posso parcelar no pix', null],
    ['fecha', null],
    ['vocês fecham?', null],
    ['fecham hoje?', 'horario'],
    ['fecha amanhã?', 'horario'],
    ['fecham às 18h?', 'horario'],
    ['qual o endereço', 'horario'],
    ['endereço da loja', 'horario'],
    ['endereço', null],
    ['meu endereço é rua x', null],
    ['qual o endereço de entrega?', null],
    ['quero marcar um horário', null],
    ['posso agendar? qual o horário', null],
    ['localização da loja', 'horario'],
    ['localização', null],
    // nao reconhece
    ['oi', null],
    ['bom dia', null],
    ['tem esse vestido no M?', null],
    ['obrigada', null],
    ['ok', null],
    ['ok obrigada', null],
    ['', null],
    ['👍', null],
    // negativas: quem manda comprovante, reclama ou quer trocar nao esta pedindo
    ['já paguei o pix', null],
    ['paguei a parcela', null],
    ['mandei o comprovante', null],
    ['enviei o comprovante do pix', null],
    ['segue o comprovante', null],
    ['vou mandar o comprovante', null],
    ['o valor da parcela está errado', null],
    ['quero reclamar da parcela', null],
    ['quero cancelar o crediário', null],
    ['preciso de estorno do pix', null],
    ['quero a troca, tenho o comprovante', null],
    ['posso devolver? me manda o comprovante', null],
    ['ja pago o carne amanha', null],
    // duas coisas diferentes: nao responde
    ['quero o comprovante e o pix', null],
    ['parcelas e comprovante', null],
    ['quanto devo e que horas vocês fecham', null],
    ['pix e horário', null],
    ['comprovante e onde fica', null],
    ['quanto devo, qual o pix e o comprovante', null],
  ];
  it.each(tabela)('%j -> %j', (texto, esperado) => {
    expect(G.reconhecer(texto).intencao).toBe(esperado);
  });

  it('negativa so tira parcelas, pix e comprovante: o horario ainda responde', () => {
    expect(G.reconhecer('posso trocar? que horas vocês fecham').intencao).toBe('horario');
    expect(G.reconhecer('já paguei, que horas vocês fecham hoje?').intencao).toBe('horario');
  });

  it('texto acima de 160 letras (normalizado) nao responde', () => {
    const longo = `quanto eu devo ${'de parcela '.repeat(20)}`;
    expect(G.normalizar(longo).length).toBeGreaterThan(160);
    expect(G.reconhecer(longo)).toEqual({ intencao: null, motivo: 'LONGO' });
    const curto = 'quanto eu devo';
    expect(G.reconhecer(curto).intencao).toBe('parcelas');
  });

  it('palavra e inteira: "devo" nao bate em "devolver", "pix" nao bate dentro de outra palavra', () => {
    expect(G.reconhecer('devolver').intencao).toBeNull();
    expect(G.reconhecer('espixar').intencao).toBeNull();
    expect(G.reconhecer('parcelamento').intencao).toBeNull();
  });

  it('sem acento e sem maiuscula, com pontuacao', () => {
    expect(G.normalizar('  Crediário!!! Quanto FALTA?  ')).toBe('crediario quanto falta');
  });
});

describe('ehAceite: a mensagem INTEIRA e o sim', () => {
  it.each([
    'quero', 'Quero!', 'sim', 'Sim.', 'pode', 'manda', 'Pode mandar', 'ok', 'OK', 'Ok!', 'isso', 'por favor', 'Por favor!',
  ])('%j aceita', (t) => { expect(G.ehAceite(t)).toBe(true); });

  it.each([
    'ok obrigada', 'sim obrigada', 'quero sim', 'pode ser', 'ok, manda o pix', 'não', 'nao quero', 'ok mas depois', 'obrigada', '', 'oi', 'manda o pix',
  ])('%j nao aceita', (t) => { expect(G.ehAceite(t)).toBe(false); });
});

describe('textos das parcelas', () => {
  const parcela = (n, total, saldo, due) => ({ installment_number: n, total_installments: total, saldo, due_iso: due });
  const hoje = '2026-11-29';

  it('1 parcela: sem "e mais", com a oferta do Pix', () => {
    const t = G.textoParcelas({ nome: 'maria silva', loja: 'Lume Moda', parcelas: [parcela(3, 5, 89.9, '2026-11-29')], hoje, oferecePix: true });
    expect(t).toBe([
      'Oi, maria. No seu crediário da Lume Moda estão em aberto:',
      '· Parcela 3 de 5, R$ 89,90, vence hoje',
      'Quer o Pix da parcela 3?',
    ].join('\n'));
  });

  it('4 parcelas: as quatro linhas e nenhum "e mais"', () => {
    const ps = [parcela(1, 6, 100, '2026-11-20'), parcela(2, 6, 100, '2026-11-29'), parcela(3, 6, 100, '2026-12-29'), parcela(4, 6, 1234.5, '2027-01-29')];
    const linhas = G.textoParcelas({ nome: 'Ana', loja: 'Lume', parcelas: ps, hoje, oferecePix: false }).split('\n');
    expect(linhas).toEqual([
      'Oi, Ana. No seu crediário da Lume estão em aberto:',
      '· Parcela 1 de 6, R$ 100,00, venceu em 20/11',
      '· Parcela 2 de 6, R$ 100,00, vence hoje',
      '· Parcela 3 de 6, R$ 100,00, vence em 29/12',
      '· Parcela 4 de 6, R$ 1.234,50, vence em 29/01',
    ]);
  });

  it('6 parcelas: quatro linhas + "e mais 2 parcelas"; o Pix e da MAIS ANTIGA', () => {
    const ps = [1, 2, 3, 4, 5, 6].map((n) => parcela(n, 6, 50, `2026-${String(9 + n).padStart(2, '0')}-10`.replace('2026-13', '2027-01').replace('2026-14', '2027-02').replace('2026-15', '2027-03')));
    const linhas = G.textoParcelas({ nome: 'Ana', loja: 'Lume', parcelas: ps, hoje, oferecePix: true }).split('\n');
    expect(linhas).toHaveLength(7);
    expect(linhas[1]).toBe('· Parcela 1 de 6, R$ 50,00, venceu em 10/10');
    expect(linhas[4]).toMatch(/^· Parcela 4 de 6/);
    expect(linhas[5]).toBe('e mais 2 parcelas');
    expect(linhas[6]).toBe('Quer o Pix da parcela 1?');
  });

  it('5 parcelas: "e mais 1 parcela" no singular', () => {
    const ps = [1, 2, 3, 4, 5].map((n) => parcela(n, 5, 10, '2026-12-01'));
    expect(G.textoParcelas({ nome: 'Ana', loja: 'L', parcelas: ps, hoje, oferecePix: false })).toContain('\ne mais 1 parcela');
  });

  it('sem Pix (desligado ou loja sem chave): nao oferece', () => {
    expect(G.textoParcelas({ nome: 'Ana', loja: 'L', parcelas: [parcela(1, 2, 10, '2026-12-01')], hoje, oferecePix: false })).not.toContain('Quer o Pix');
  });
});

describe('texto do Pix e legenda do comprovante', () => {
  it('Pix em UMA mensagem: parcela, valor, (encargos) e o copia e cola', () => {
    expect(G.textoPix({ numero: 3, total: 5, valor: 89.9, comEncargos: false, codigo: '000201ABC' }))
      .toBe('Pix da parcela 3 de 5 · R$ 89,90\nPix copia e cola:\n000201ABC');
    expect(G.textoPix({ numero: 3, total: 5, valor: 93.2, comEncargos: true, codigo: 'X' }))
      .toBe('Pix da parcela 3 de 5 · R$ 93,20 (com os encargos do atraso)\nPix copia e cola:\nX');
  });

  it('legenda: a data da compra em Sao Paulo (23h de 30/11 em SP e ja 01/12 em UTC)', () => {
    expect(G.legendaComprovante({ quando: '2026-12-01T02:30:00Z', loja: 'Lume Moda' })).toBe('Comprovante da sua compra de 30/11 na Lume Moda.');
  });
});

describe('horario agrupado por dias iguais', () => {
  const dia = (open, close) => ({ open, close, closed: false });
  const fechado = { open: null, close: null, closed: true };
  const padrao = {
    seg: dia('09:00', '18:00'), ter: dia('09:00', '18:00'), qua: dia('09:00', '18:00'), qui: dia('09:00', '18:00'), sex: dia('09:00', '18:00'),
    sab: dia('09:00', '13:00'), dom: fechado,
  };

  it('o exemplo do contrato', () => {
    expect(G.resumoDoHorario(padrao)).toBe('seg a sex, 9h às 18h; sáb, 9h às 13h; domingo fechado');
    expect(G.textoHorario({ loja: 'Lume Moda', horarios: padrao, endereco: 'Rua das Flores, 100' }))
      .toBe('Oi! A Lume Moda abre seg a sex, 9h às 18h; sáb, 9h às 13h; domingo fechado. Fica na Rua das Flores, 100.');
  });

  it('sem endereco, a ultima frase some; endereco com ponto final nao duplica', () => {
    expect(G.textoHorario({ loja: 'Lume', horarios: padrao, endereco: '  ' })).toBe('Oi! A Lume abre seg a sex, 9h às 18h; sáb, 9h às 13h; domingo fechado.');
    expect(G.textoHorario({ loja: 'Lume', horarios: padrao, endereco: 'Av. Brasil, 10.' })).toMatch(/Fica na Av\. Brasil, 10\.$/);
  });

  it('minutos so quando houver (9h30), e a virada de noite (18h as 2h)', () => {
    expect(G.resumoDoHorario({ ...padrao, sab: dia('09:30', '13:15') })).toBe('seg a sex, 9h às 18h; sáb, 9h30 às 13h15; domingo fechado');
    expect(G.resumoDoHorario({ seg: dia('18:00', '02:00') })).toBe('seg, 18h às 2h; ter a dom fechados');
  });

  it('todos os dias iguais', () => {
    const t = {}; for (const d of ['seg', 'ter', 'qua', 'qui', 'sex', 'sab', 'dom']) t[d] = dia('08:00', '20:00');
    expect(G.resumoDoHorario(t)).toBe('todos os dias, 8h às 20h');
  });

  it('dias iguais que nao sao vizinhos entram juntos', () => {
    const h = { ...padrao, qua: fechado, sab: dia('09:00', '18:00') };
    expect(G.resumoDoHorario(h)).toBe('seg, ter e qui a sáb, 9h às 18h; qua e dom fechados');
  });

  it('fechado em varios dias', () => {
    const h = { seg: fechado, ter: dia('10:00', '19:00'), qua: dia('10:00', '19:00'), qui: dia('10:00', '19:00'), sex: dia('10:00', '19:00'), sab: dia('10:00', '19:00'), dom: fechado };
    expect(G.resumoDoHorario(h)).toBe('seg e dom fechados; ter a sáb, 10h às 19h');
  });

  it('um dia fechado no meio da semana usa o nome inteiro e o genero certo', () => {
    expect(G.resumoDoHorario({ ...padrao, sab: dia('09:00', '18:00'), dom: dia('09:00', '18:00'), qua: fechado })).toBe('seg, ter e qui a dom, 9h às 18h; quarta fechada');
  });

  it('sem dado valido = null (a opcao fica indisponivel)', () => {
    expect(G.resumoDoHorario(null)).toBeNull();
    expect(G.resumoDoHorario({})).toBeNull();
    expect(G.resumoDoHorario('lixo')).toBeNull();
    expect(G.resumoDoHorario({ seg: dia('abc', '18:00') })).toBeNull();
    expect(G.resumoDoHorario({ seg: dia('09:00', '09:00') })).toBeNull();
    expect(G.resumoDoHorario({ seg: fechado, ter: fechado })).toBeNull();
    expect(G.textoHorario({ loja: 'L', horarios: null, endereco: 'x' })).toBeNull();
  });

  it('aceita o JSON como texto (coluna em jsonb pode vir string)', () => {
    expect(G.resumoDoHorario(JSON.stringify(padrao))).toBe('seg a sex, 9h às 18h; sáb, 9h às 13h; domingo fechado');
  });
});
