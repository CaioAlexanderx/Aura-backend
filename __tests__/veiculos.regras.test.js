// ============================================================
// AURA. — Garagem do cliente (Mecanica fase 1, migration 521): regras puras
//
//   placa (dois padroes, forma Mercosul), RENAVAM (digito), chassi,
//   corpo da requisicao (textos de erro sem o valor recebido), anos,
//   chaveDoNome (compartilhada com a fase 2) e a frente pelo CNAE.
// Dados ficticios.
// ============================================================
'use strict';

const v = require('../src/services/veiculos');
const { chaveDoNome } = require('../src/services/aplicacoes');
const { nomeValido } = require('../src/services/veiculos');
const {
  SEGMENTS, suggestSegmentFromCnae, extrasSugeridosDoCnae,
} = require('../src/services/segment');

// Gera um RENAVAM valido a partir de 10 digitos (mesma conta do servico).
function renavamValido(dez) {
  const pesos = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3];
  const soma = dez.split('').reverse().reduce((t, d, i) => t + Number(d) * pesos[i], 0);
  const dv = (soma * 10) % 11;
  return dez + String(dv === 10 ? 0 : dv);
}

describe('placa', () => {
  test.each([
    ['abc-1234', 'ABC1234'],
    [' ABC 1D23 ', 'ABC1D23'],
    ['tst1a23', 'TST1A23'],
  ])('%s -> %s', (entrada, saida) => {
    expect(v.normalizarPlaca(entrada)).toBe(saida);
  });

  test.each(['', null, 'AB12345', 'ABCD123', 'ABC12345', '1234ABC', 'ABC1DD3'])('recusa %p', (p) => {
    expect(v.normalizarPlaca(p)).toBeNull();
  });

  test('a forma Mercosul junta as duas placas', () => {
    expect(v.placaChave('ABC1234')).toBe('ABC1C34');
    expect(v.placaChave('ABC1C34')).toBe('ABC1C34');
    expect(v.placaChave('XYZ9087')).toBe('XYZ9A87');
    expect(v.placaChave('ABC')).toBe('ABC');
  });

  test('final da placa: so os 4 ultimos', () => {
    expect(v.finalDaPlaca('TST9K88')).toBe('…9K88');
    expect(v.finalDaPlaca(null)).toBe('');
  });
});

describe('RENAVAM', () => {
  test('11 digitos com o digito certo passa; errado nao', () => {
    const ok = renavamValido('1234567890');
    expect(v.validarRenavam(ok)).toBe(ok);
    const errado = ok.slice(0, 10) + String((Number(ok[10]) + 1) % 10);
    expect(v.validarRenavam(errado)).toBeNull();
  });

  test('9 digitos ganham dois zeros', () => {
    const ok = renavamValido('0098765432');
    expect(v.validarRenavam(ok.slice(2))).toBe(ok);
  });

  test('letras e tamanho errado nao passam', () => {
    expect(v.validarRenavam('12345A78901')).toBeNull();
    expect(v.validarRenavam('123456789012')).toBeNull();
    expect(v.validarRenavam('')).toBeNull();
  });
});

describe('chassi', () => {
  test('17 letras e numeros, sem I, O e Q', () => {
    expect(v.validarChassi('aaaaa11111bbbbb22')).toBe('AAAAA11111BBBBB22');
    expect(v.validarChassi('AAAAA11111BBBBB2')).toBeNull();
    expect(v.validarChassi('AAAAA11111BBBBBI2')).toBeNull();
    expect(v.validarChassi('AAAAA11111BBBBBO2')).toBeNull();
    expect(v.validarChassi('AAAAA11111BBBBBQ2')).toBeNull();
  });
});

describe('corpo da requisicao', () => {
  const erro = (body) => {
    try { v.lerCorpo(body); } catch (e) { return e; }
    return null;
  };

  test('le e normaliza; chave ausente nao aparece', () => {
    const r = v.lerCorpo({
      placa: 'tst-1a23', renavam: renavamValido('1234567890'), chassi: 'aaaaa11111bbbbb22',
      ano_fabricacao: 2019, ano_modelo: '2020', combustivel: 'Flex', km_atual: '62480',
      versao: '  LT ', montadora_nome: ' Fiat ', modelo_nome: 'Argo',
    });
    expect(r.campos).toEqual({
      placa: 'TST1A23', placa_chave: 'TST1A23', renavam: renavamValido('1234567890'), chassi: 'AAAAA11111BBBBB22',
      ano_fabricacao: 2019, ano_modelo: 2020, combustivel: 'flex', km_atual: 62480, versao: 'LT',
    });
    expect(r.montadora).toEqual({ nome: 'Fiat' });
    expect(r.modelo).toEqual({ nome: 'Argo' });
    expect(v.lerCorpo({ km_atual: 10 }).campos).toEqual({ km_atual: 10 });
  });

  test('vazio limpa (null)', () => {
    expect(v.lerCorpo({ placa: '', renavam: null, chassi: ' ', montadora_id: '' })).toEqual({
      campos: { placa: null, placa_chave: null, renavam: null, chassi: null },
      montadora: null,
      modelo: undefined,
    });
  });

  test.each([
    [{ placa: 'TS1234' }, 'PLACA_INVALIDA', v.MSG.PLACA_INVALIDA],
    [{ renavam: '12345678901' }, 'RENAVAM_INVALIDO', v.MSG.RENAVAM_INVALIDO],
    [{ chassi: 'AAAAA11111BBBBBO2' }, 'CHASSI_INVALIDO', v.MSG.CHASSI_INVALIDO],
    [{ ano_modelo: 19 }, 'ANO_INVALIDO', v.MSG.ANO_FORA],
    [{ combustivel: 'querosene' }, 'COMBUSTIVEL_INVALIDO', v.MSG.COMBUSTIVEL_INVALIDO],
    [{ km_atual: -3 }, 'KM_INVALIDO', v.MSG.KM_INVALIDO],
    [{ tipo: 'aviao' }, 'TIPO_INVALIDO', v.MSG.TIPO_INVALIDO],
  ])('%p -> 400 %s com o texto da tela', (body, code, texto) => {
    const e = erro(body);
    expect(e).toBeInstanceOf(v.ErroVeiculo);
    expect(e.status).toBe(400);
    expect(e.body.code).toBe(code);
    expect(e.body.error).toBe(texto);
  });

  test('o erro nunca devolve o valor recebido', () => {
    const renavamRuim = '98765432100';
    const chassiRuim = 'ZZZZZ99999YYYYYO9';
    for (const body of [{ placa: 'TSTX99' }, { renavam: renavamRuim }, { chassi: chassiRuim }]) {
      const e = erro(body);
      const texto = JSON.stringify(e.body) + e.message;
      expect(texto).not.toMatch(/TSTX99|98765432100|ZZZZZ99999YYYYYO9/);
    }
  });

  test('texto longo: 400 com o campo', () => {
    const e = erro({ versao: 'x'.repeat(61) });
    expect(e.body).toEqual(expect.objectContaining({ code: 'TEXTO_LONGO', campo: 'versao' }));
  });
});

describe('regras que cruzam campos', () => {
  test('ano do modelo e o de fabricacao ou o seguinte', () => {
    expect(() => v.conferirVeiculo({ placa: 'TST1A23', ano_fabricacao: 2019, ano_modelo: 2019 })).not.toThrow();
    expect(() => v.conferirVeiculo({ placa: 'TST1A23', ano_fabricacao: 2019, ano_modelo: 2020 })).not.toThrow();
    expect(() => v.conferirVeiculo({ placa: 'TST1A23', ano_fabricacao: 2019, ano_modelo: 2021 }))
      .toThrow(expect.objectContaining({ body: expect.objectContaining({ error: v.MSG.ANO_INVALIDO }) }));
    expect(() => v.conferirVeiculo({ placa: 'TST1A23', ano_fabricacao: 2019, ano_modelo: 2018 })).toThrow();
  });

  test('placa ou modelo e obrigatorio', () => {
    expect(() => v.conferirVeiculo({ placa: null, modelo_id: null }))
      .toThrow(expect.objectContaining({ body: expect.objectContaining({ code: 'IDENTIFICACAO' }) }));
    expect(() => v.conferirVeiculo({ placa: null, modelo_id: 'm1' })).not.toThrow();
  });
});

describe('chaveDoNome (compartilhada com a fase 2)', () => {
  test('sem acento, minusculo, espaco unico; hifen fica', () => {
    expect(chaveDoNome('  Citroën   C4 ')).toBe('citroen c4');
    expect(chaveDoNome('Mercedes-Benz')).toBe('mercedes-benz');
    expect(chaveDoNome(null)).toBe('');
  });
  test('nome de 1 a 60 caracteres', () => {
    expect(nomeValido('Gol')).toBe(true);
    expect(nomeValido('  ')).toBe(false);
    expect(nomeValido('x'.repeat(61))).toBe(false);
  });
});

describe('frente mecanica pelo CNAE', () => {
  test('SEGMENTS tem mecanica', () => {
    expect(SEGMENTS).toContain('mecanica');
  });

  test.each([
    ['4520-0/01', ['os']], ['4520008', ['os']], ['4543-9/00', ['os']],
    ['4530-7/03', []], ['4541206', []], ['4530701', []],
  ])('%s -> mecanica, extras %p', (cnae, extras) => {
    expect(suggestSegmentFromCnae(cnae, [])).toBe('mecanica');
    expect(extrasSugeridosDoCnae(cnae, [])).toEqual(extras);
  });

  test('representante comercial e venda de motos ficam fora', () => {
    for (const c of ['4530706', '4541201', '4541203', '4541204']) {
      expect(suggestSegmentFromCnae(c, [])).toBeNull();
    }
  });

  test('secundario de oficina sugere a frente e o extra quando o principal nao e reconhecido', () => {
    expect(suggestSegmentFromCnae('0000000', ['4530703', '4520001'])).toBe('mecanica');
    expect(extrasSugeridosDoCnae('0000000', ['4530703', '4520001'])).toEqual(['os']);
    expect(extrasSugeridosDoCnae('4781400', ['4520001'])).toEqual([]); // principal varejo decide
    expect(extrasSugeridosDoCnae(null, [])).toEqual([]);
  });
});

describe('Sentry: placa, RENAVAM e chassi mascarados', () => {
  test('maskSensitive troca os tres (e placa_chave) por ***', () => {
    const { maskSensitive } = require('../src/middleware/sentryContext');
    expect(maskSensitive({ placa: 'TST1A23', placa_chave: 'TST1A23', renavam: '00998877660', chassi: 'X', km_atual: 1 }))
      .toEqual({ placa: '***', placa_chave: '***', renavam: '***', chassi: '***', km_atual: 1 });
  });
});

describe('Painel: toda frente tem rotulo', () => {
  test('cadastros e frentes rotulam todas as SEGMENTS (mecanica = Mecânica e autopeças)', () => {
    const { SEGMENTS } = require('../src/services/segment');
    const { FRENTE } = require('../src/services/painelBlocos/cadastros');
    const { ROTULO } = require('../src/services/painelBlocos/frentes');
    for (const s of SEGMENTS) {
      expect(typeof FRENTE[s]).toBe('string');
      expect(typeof ROTULO[s]).toBe('string');
    }
    expect(FRENTE.mecanica).toBe('Mecânica e autopeças');
    expect(ROTULO.mecanica).toBe('Mecânica e autopeças');
  });
});
