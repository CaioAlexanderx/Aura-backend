// ============================================================
// Situação no Simples da NFS-e (opSimpNac), 22/12/2026.
// Coluna explícita (nfse_config.op_simp_nac) primeiro; vazia, o cadastro da
// empresa (companies.tax_regime). O regime_tributario da configuração não é
// mais lido: numa loja MEI ele dizia 'simples_nacional'.
// A equipe vê quando a coluna discorda do cadastro (bloco Reforma do admin).
// ============================================================
'use strict';

const { resolverRegime, regimeDaNfse, faltasParaLigar, validarRetencao } = require('../../src/services/nfseNacional/config');

describe('resolverRegime', () => {
  test('a coluna explícita vence o cadastro', () => {
    expect(resolverRegime({ op_simp_nac: 2 }, { tax_regime: 'simples_nacional' }).opSimpNac).toBe(2);
    expect(resolverRegime({ op_simp_nac: 3 }, { tax_regime: 'mei' }).opSimpNac).toBe(3);
  });

  test('coluna vazia: vem do cadastro da empresa, não do regime_tributario da configuração', () => {
    const cfgMei = { op_simp_nac: null, regime_tributario: 'simples_nacional' };
    expect(resolverRegime(cfgMei, { tax_regime: 'mei' })).toEqual({ opSimpNac: 2, regApTribSN: null, regEspTrib: 0 });
    expect(resolverRegime({ regime_tributario: 'mei' }, { tax_regime: 'simples_nacional' }).opSimpNac).toBe(3);
    expect(resolverRegime({}, { tax_regime: 'lucro_presumido' }).opSimpNac).toBe(1);
    expect(resolverRegime({}, { tax_regime: 'simples_nacional' })).toEqual({ opSimpNac: 3, regApTribSN: 1, regEspTrib: 0 });
  });

  test('sem coluna e sem cadastro: optante antigo; sem ele, ME/EPP', () => {
    expect(resolverRegime({ regime_tributario: 'mei' }).opSimpNac).toBe(3);
    expect(resolverRegime({ optante_simples_nacional: false }).opSimpNac).toBe(1);
    expect(resolverRegime({}, { tax_regime: null }).opSimpNac).toBe(3);
  });

  test('o percentual do Simples só falta para ME/EPP: a loja MEI pelo cadastro não é cobrada', () => {
    expect(faltasParaLigar({ op_simp_nac: null }, { tax_regime: 'mei' })).toEqual([]);
    expect(faltasParaLigar({ op_simp_nac: null }, { tax_regime: 'simples_nacional' }).length).toBeGreaterThan(0);
  });
});

test('alíquota do ISSQN retido no Simples: a loja MEI pelo cadastro não salva; ME/EPP salva', () => {
  const dados = () => ({ cliente_retem_iss: true, aliquota_iss_retencao_sn: 2 });
  expect(validarRetencao({ op_simp_nac: null }, dados(), { tax_regime: 'mei' })).toHaveLength(1);
  expect(validarRetencao({ op_simp_nac: null }, dados(), { tax_regime: 'simples_nacional' })).toEqual([]);
  expect(validarRetencao({ op_simp_nac: 2 }, dados(), { tax_regime: 'simples_nacional' })).toHaveLength(1);
});

describe('regimeDaNfse (só a equipe vê)', () => {
  test('coluna em 2 e cadastro em Simples: diverge', () => {
    expect(regimeDaNfse({ op_simp_nac: 2 }, { tax_regime: 'simples_nacional' }))
      .toEqual({ coluna: 2, cadastro: 'simples_nacional', do_cadastro: 3, diverge: true });
  });
  test('iguais, ou um dos dois sem valor: não diverge', () => {
    expect(regimeDaNfse({ op_simp_nac: 2 }, { tax_regime: 'mei' }).diverge).toBe(false);
    expect(regimeDaNfse({ op_simp_nac: null }, { tax_regime: 'mei' }).diverge).toBe(false);
    expect(regimeDaNfse({ op_simp_nac: 3 }, { tax_regime: null }).diverge).toBe(false);
    expect(regimeDaNfse(null, null)).toEqual({ coluna: null, cadastro: null, do_cadastro: null, diverge: false });
  });
});
