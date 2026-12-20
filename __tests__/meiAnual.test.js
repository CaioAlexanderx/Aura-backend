// ============================================================
// AURA. — Números do MEI por ano (F1-1, reforma 2027) — testes puros
//
// Tabela por ano, virada do ano em São Paulo, INSS desconhecido em 2027,
// faixas da margem de 20%, atividade → partes do boleto, limite
// proporcional de quem abre no ano, e os pontos que antes tinham o número
// fixo (calculateMEIDAS, checkMEILimit, checklist).
// ============================================================
'use strict';

const M = require('../src/services/meiAnual');
const { calculateMEIDAS, checkMEILimit } = require('../src/services/fiscalObligations');
const { buildChecklistItems } = require('../src/routes/checklist');

describe('tabela por ano', () => {
  test('2026: limite 81.000, INSS 81,05 (5% de 1.621, Decreto 12.797/2025), sem CBS + IBS', () => {
    const n = M.numerosDoAno(2026);
    expect(n).toMatchObject({
      ano: 2026, ano_da_tabela: 2026, limite: 81000, limite_tolerancia: 97200,
      salario_minimo: 1621, inss: 81.05, inss_confirmado: true, icms: 1, iss: 5, cbs_ibs: 0,
    });
  });

  test('2027: limite 110.000, INSS desconhecido (null), CBS + IBS 1,00', () => {
    const n = M.numerosDoAno(2027);
    expect(n).toMatchObject({
      ano: 2027, limite: 110000, limite_tolerancia: 132000,
      salario_minimo: null, inss: null, inss_confirmado: false, cbs_ibs: 1,
    });
  });

  test('2028: limite 140.000, INSS desconhecido, CBS + IBS 1,00', () => {
    expect(M.numerosDoAno(2028)).toMatchObject({ limite: 140000, inss: null, cbs_ibs: 1 });
  });

  test('ano depois da tabela usa o último ano conhecido; antes, o primeiro', () => {
    expect(M.numerosDoAno(2031)).toMatchObject({ ano: 2031, ano_da_tabela: 2028, limite: 140000 });
    expect(M.numerosDoAno(2024)).toMatchObject({ ano: 2024, ano_da_tabela: 2026, limite: 81000 });
  });

  test('INSS é 5% do salário mínimo: quando a Célia informar, uma linha muda', () => {
    expect(M.INSS_PCT).toBe(0.05);
    expect(Object.keys(M.TABELA)).toEqual(['2026', '2027', '2028']);
  });
});

describe('ano em São Paulo, nunca UTC', () => {
  test('31/12 23h30 em São Paulo (já 01/01 em UTC) ainda é o ano que acaba', () => {
    const agora = new Date('2026-12-31T23:30:00-03:00');
    expect(agora.getUTCFullYear()).toBe(2027);
    expect(M.anoEmSaoPaulo(agora)).toBe(2026);
    expect(M.hojeEmSaoPaulo(agora)).toBe('2026-12-31');
  });

  test('01/01 00h10 em São Paulo já é o ano novo', () => {
    expect(M.anoEmSaoPaulo(new Date('2027-01-01T00:10:00-03:00'))).toBe(2027);
  });

  // A rota, pelo relógio, está em meiAnual.rota.test.js (virada do ano).
  test('o DAS de 31/12 23h30 sai com os números de 2026', () => {
    const ano = M.anoEmSaoPaulo(new Date('2026-12-31T23:30:00-03:00'));
    expect(calculateMEIDAS('services', ano)).toMatchObject({ ano: 2026, inss: 81.05, total: 86.05, boleto_confirmado: true });
  });
});

describe('boleto pela atividade', () => {
  test('2026: comércio 82,05, serviço 86,05, os dois 87,05', () => {
    expect(M.boletoDoMes(2026, 'comercio')).toMatchObject({ inss: 81.05, icms: 1, iss: 0, cbs_ibs: 0, total: 82.05, boleto_confirmado: true });
    expect(M.boletoDoMes(2026, 'servico')).toMatchObject({ icms: 0, iss: 5, total: 86.05 });
    expect(M.boletoDoMes(2026, 'ambos')).toMatchObject({ icms: 1, iss: 5, total: 87.05 });
  });

  test('2027: INSS null, total null, boleto não confirmado; parte conhecida com CBS + IBS', () => {
    expect(M.boletoDoMes(2027, 'comercio')).toMatchObject({
      inss: null, icms: 1, iss: 0, cbs_ibs: 1, parte_conhecida: 2, total: null, boleto_confirmado: false,
    });
    expect(M.boletoDoMes(2027, 'servico')).toMatchObject({ iss: 5, parte_conhecida: 6, total: null });
    expect(M.boletoDoMes(2027, 'ambos')).toMatchObject({ parte_conhecida: 7, total: null });
  });

  test('códigos antigos (commerce/services/both) continuam valendo', () => {
    expect(M.normalizarAtividade('commerce')).toBe('comercio');
    expect(M.normalizarAtividade('services')).toBe('servico');
    expect(M.normalizarAtividade('both')).toBe('ambos');
    expect(M.normalizarAtividade('xpto')).toBeNull();
    expect(calculateMEIDAS('commerce', 2026)).toMatchObject({ inss: 81.05, icms: 1, iss: 0, total: 82.05 });
    expect(calculateMEIDAS('qualquer', 2026)).toMatchObject({ atividade: 'servico', total: 86.05 });
  });

  test('calculateMEIDAS em 2027 avisa sem inventar o INSS', () => {
    const d = calculateMEIDAS('services', 2027);
    expect(d).toMatchObject({ inss: null, total: null, cbs_ibs: 1, boleto_confirmado: false });
    expect(d.disclaimer).toMatch(/salário mínimo/);
  });
});

describe('atividade da loja pelo CNAE', () => {
  test('46/47 é comércio; demais divisões conhecidas são serviço', () => {
    expect(M.classificarCnae('4781-4/00')).toBe('comercio');
    expect(M.classificarCnae('4635499')).toBe('comercio');
    expect(M.classificarCnae('9602501')).toBe('servico');
    expect(M.classificarCnae('7319002')).toBe('servico');
  });

  test('divisões incertas (indústria, 45, 49, 56) e vazio ficam sem classificação', () => {
    ['1091102', '4520001', '4930201', '5611201', '', null, '4'].forEach((c) => {
      expect(M.classificarCnae(c)).toBeNull();
    });
  });

  test('loja com CNAE de comércio e de serviço paga os dois', () => {
    const loja = { cnae_principal: '4781400', cnaes: { principal: { code: '4781400' }, secundarios: [{ code: '9602501' }] } };
    expect(M.atividadeDaLoja(loja)).toEqual({ atividade: 'ambos', origem: 'cnae', confirmada: true });
  });

  test('cnaes como texto JSON também é lido', () => {
    const loja = { cnaes: JSON.stringify({ principal: { code: '4781400' }, secundarios: [] }) };
    expect(M.atividadeDaLoja(loja)).toEqual({ atividade: 'comercio', origem: 'cnae', confirmada: true });
  });

  test('sem CNAE classificável: o comportamento de antes (serviço), não confirmada', () => {
    expect(M.atividadeDaLoja({})).toEqual({ atividade: 'servico', origem: 'padrao', confirmada: false });
    expect(M.atividadeDaLoja({ cnae_principal: '5611201' })).toEqual({ atividade: 'servico', origem: 'padrao', confirmada: false });
    expect(M.atividadeDaLoja(null)).toEqual({ atividade: 'servico', origem: 'padrao', confirmada: false });
  });

  test('indústria, 45, 49 e 56 dependem do CNAE completo (Anexo XI): não confirmada', () => {
    for (const c of ['1091102', '4520001', '4930201', '5611201']) {
      expect(M.atividadeDaLoja({ cnae_principal: c })).toMatchObject({ atividade: 'servico', confirmada: false });
    }
    // Comércio confirmado, mas um secundário incerto pode somar ICMS ou ISS.
    const loja = { cnae_principal: '4781400', cnaes: { secundarios: [{ code: '1412601' }] } };
    expect(M.atividadeDaLoja(loja)).toEqual({ atividade: 'comercio', origem: 'cnae', confirmada: false });
  });
});

describe('limite e margem de 20%', () => {
  test('faixas em 2027: dentro, paga a diferença em janeiro, sai do MEI', () => {
    expect(M.situacaoDoLimite(110000, 110000).faixa).toBe('dentro_do_limite');
    expect(M.situacaoDoLimite(110000.01, 110000).faixa).toBe('paga_diferenca_em_janeiro');
    expect(M.situacaoDoLimite(132000, 110000).faixa).toBe('paga_diferenca_em_janeiro');
    expect(M.situacaoDoLimite(132000.01, 110000).faixa).toBe('sai_do_mei');
  });

  test('alertas em 60, 80 e 100%', () => {
    expect(M.situacaoDoLimite(48599, 81000).alert_level).toBeNull();
    expect(M.situacaoDoLimite(48600, 81000).alert_level).toBe('info');
    expect(M.situacaoDoLimite(64800, 81000).alert_level).toBe('warning');
    expect(M.situacaoDoLimite(81000, 81000).alert_level).toBe('critical');
    expect(M.ALERTAS_PCT).toEqual([60, 80, 100]);
  });

  test('mensagens: gentis e com o próximo passo', () => {
    expect(M.situacaoDoLimite(10000, 81000).mensagem).toBeNull();
    expect(M.situacaoDoLimite(66000, 81000).mensagem).toMatch(/81% do limite/);
    expect(M.situacaoDoLimite(90000, 81000).mensagem).toMatch(/pagar a diferença de imposto em janeiro/);
    expect(M.situacaoDoLimite(98000, 81000).mensagem).toMatch(/desde 1º de janeiro deste ano/);
    expect(M.situacaoDoLimite(98000, 81000, { proporcional: true }).mensagem).toMatch(/desde a abertura da empresa/);
  });

  test('saldo e percentual', () => {
    expect(M.situacaoDoLimite(55000, 110000)).toMatchObject({ used_pct: 50, remaining: 55000, limite_tolerancia: 132000 });
    expect(M.situacaoDoLimite(120000, 110000).remaining).toBe(0);
  });

  test('MEI aberto no ano: R$ 9.166,67 (valor do mês, em centavos) × meses; o mês da abertura conta', () => {
    // 12 × 9.166,67 daria 110.000,04: nunca passa do limite do ano.
    expect(M.limiteDoAno(2027, '2027-01-15')).toMatchObject({ limite: 110000, proporcional: true, meses_de_atividade: 12 });
    expect(M.limiteDoAno(2027, '2027-07-01')).toMatchObject({ limite: 55000.02, meses_de_atividade: 6 });
    expect(M.limiteDoAno(2027, '2027-10-31')).toMatchObject({ limite: 27500.01, meses_de_atividade: 3 });
    expect(M.limiteDoAno(2027, '2027-12-20')).toMatchObject({ limite: 9166.67, meses_de_atividade: 1 });
    expect(M.limiteDoAno(2027, '2020-03-01')).toMatchObject({ limite: 110000, proporcional: false });
    expect(M.limiteDoAno(2027, null)).toMatchObject({ limite: 110000, proporcional: false });
  });

  test('checkMEILimit compara com o limite do ano pedido', () => {
    const c26 = checkMEILimit(90000, { ano: 2026 });
    expect(c26).toMatchObject({ annual_limit: 81000, faixa: 'paga_diferenca_em_janeiro', alert_level: 'critical' });
    const c27 = checkMEILimit(90000, { ano: 2027 });
    expect(c27).toMatchObject({ annual_limit: 110000, faixa: 'dentro_do_limite', alert_level: 'warning', used_pct: 81.8 });
    expect(checkMEILimit(30000, { ano: 2027, abertura: '2027-07-10' })).toMatchObject({ annual_limit: 55000.02, proporcional: true });
  });
});

describe('checklist do MEI', () => {
  const mei = { tax_regime: 'mei', vertical_active: null };
  const item = (itens, code) => itens.find((i) => i.code === code);

  test('2026: limite de R$ 81 mil e nota nas vendas para empresa; sem a regra dos R$ 400', () => {
    const itens = buildChecklistItems(mei, new Date(2026, 11, 1));
    expect(item(itens, 'LIMITE_MEI').description).toMatch(/81\.000,00/);
    const nota = item(itens, 'NFS_MEI');
    expect(nota.title).toBe('Emitir nota fiscal nas vendas para empresas');
    expect(nota.description).toBe('Venda para empresa (CNPJ) precisa de nota fiscal. A partir de 01/01/2027, toda venda vai precisar de documento fiscal. A Aura pode emitir a nota pelo Caixa.');
    expect(nota.description).not.toMatch(/400/);
    expect(nota.is_required).toBe(false);
  });

  test('2027: limite de R$ 110 mil e documento fiscal em toda venda (art. 106-C)', () => {
    const itens = buildChecklistItems(mei, new Date(2027, 0, 1));
    expect(item(itens, 'LIMITE_MEI').description).toMatch(/110\.000,00/);
    const nota = item(itens, 'NFS_MEI');
    expect(nota.title).toBe('Documento fiscal em toda venda');
    expect(nota.description).toBe('Desde 01/01/2027, toda venda do MEI precisa de documento fiscal, para pessoa física ou empresa. A Aura pode emitir a nota pelo Caixa.');
    expect(nota.is_required).toBe(true);
  });

  test('declaração anual só em maio, prazo 31/05', () => {
    expect(item(buildChecklistItems(mei, new Date(2027, 3, 1)), 'DASN_SIMEI')).toBeUndefined();
    const dasn = item(buildChecklistItems(mei, new Date(2027, 4, 1)), 'DASN_SIMEI');
    expect(dasn.due_date).toBe('2027-05-31');
    expect(dasn.description).toContain('prazo até 31/05');
  });
});

describe('documento fiscal, não "nota em toda venda" (art. 106-C)', () => {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '525_mei_textos_reforma_2027.sql'), 'utf8');

  test('migration 525, NFE_MEI: texto da Célia', () => {
    expect(sql).toContain("'Até 31/12/2026: nota fiscal nas vendas para empresa (CNPJ). A partir de 01/01/2027: documento fiscal em toda venda, para pessoa física ou empresa.'");
    expect(sql).not.toMatch(/nota fiscal em toda venda/);
  });

  test('análise de CNPJ: documento fiscal em toda venda', () => {
    const { recommendPlan } = require('../src/services/cnpjAnalysis');
    const mei = recommendPlan('mei', false).pitch_points.join(' | ');
    expect(mei).toContain('Documento fiscal em toda venda a partir de 01/01/2027; a Aura emite a nota pelo Caixa');
    expect(mei).not.toMatch(/Nota fiscal em toda venda/i);
    const me = recommendPlan('simples_nacional', false).pitch_points.join(' | ');
    expect(me).not.toMatch(/Nota fiscal em toda venda/i);
    // Célia (c): a frase sai do texto do Simples.
    expect(me).not.toMatch(/toda venda/i);
  });
});

describe('margem de 20%: a mesma frase em toda parte (portão fiscal, item 3)', () => {
  const ATE_20 = (x) => `Passou do limite. Até ${x} (20% a mais), a regra é pagar a diferença de imposto em janeiro, sem multa, e deixar o MEI no ano seguinte. A saída é comunicada no Portal do Simples até o fim do mês seguinte. Fale com o seu contador.`;
  const ACIMA = 'Passou de 20% do limite. A regra é deixar o MEI desde 1º de janeiro deste ano, com o imposto do ano recalculado. A saída é comunicada no Portal do Simples até o fim do mês seguinte. Fale com o seu contador.';
  const ACIMA_ABERTURA = 'Passou de 20% do limite. A regra é deixar o MEI desde a abertura da empresa, com o imposto do ano recalculado. A saída é comunicada no Portal do Simples até o fim do mês seguinte. Fale com o seu contador.';

  test('2027, até 20%: o teto da margem é R$ 132.000', () => {
    expect(M.situacaoDoLimite(120000, 110000).mensagem).toBe(ATE_20('R$ 132.000'));
    expect(checkMEILimit(132000, { ano: 2027 }).alert_message).toBe(ATE_20('R$ 132.000'));
  });

  test('2026, até 20%: R$ 97.200', () => {
    expect(checkMEILimit(90000, { ano: 2026 }).alert_message).toBe(ATE_20('R$ 97.200'));
  });

  test('acima de 20%: desde 1º de janeiro', () => {
    expect(M.situacaoDoLimite(132000.01, 110000).mensagem).toBe(ACIMA);
  });

  test('ano da abertura: teto proporcional e "desde a abertura da empresa"', () => {
    // Aberta em julho de 2027: a margem é 20% sobre o limite proporcional.
    const r = checkMEILimit(60000, { ano: 2027, abertura: '2027-07-10' });
    expect(r.proporcional).toBe(true);
    const x = 'R$ ' + r.limite_tolerancia.toLocaleString('pt-BR', { minimumFractionDigits: Number.isInteger(r.limite_tolerancia) ? 0 : 2, maximumFractionDigits: 2 });
    expect(r.alert_message).toBe(ATE_20(x));
    // 6 × 9.166,67 = 55.000,02; margem de 20% sobre ele: 66.000,02.
    expect(r.alert_message).toBe(ATE_20('R$ 66.000,02'));
    expect(checkMEILimit(70000, { ano: 2027, abertura: '2027-07-10' }).alert_message).toBe(ACIMA_ABERTURA);
  });

  test('checklist e migration 525 (MEI_LIMIT): a loja deixa o MEI no ano seguinte', () => {
    const fs = require('fs');
    const path = require('path');
    const FRASE = 'Até 20% acima, a diferença é paga em janeiro e a loja deixa o MEI no ano seguinte; acima disso, sai do MEI desde o início do ano.';
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '525_mei_textos_reforma_2027.sql'), 'utf8');
    expect(sql).toContain(FRASE);
    const limite = buildChecklistItems({ tax_regime: 'mei' }, new Date(2027, 0, 1)).find((i) => i.code === 'LIMITE_MEI');
    expect(limite.description).toContain(FRASE);
  });
});

describe('abertura como DATE do pg (meia-noite no fuso do servidor)', () => {
  // O pg entrega DATE como meia-noite LOCAL do servidor. No Railway o fuso é
  // UTC: Date.UTC(...) simula isso em qualquer máquina. new Date(y, m, d)
  // simula um servidor no fuso local. Nos dois casos o dia é o gravado.
  const casos = [
    // [ano, mesIndex, dia, ano do limite, meses esperados]
    [2027, 1, 1, 2027, 11],
    [2027, 2, 1, 2027, 10],
    [2026, 6, 1, 2026, 6],
    [2027, 0, 1, 2027, 12],
  ];
  test.each(casos)('servidor em UTC: %i-%i-%i', (a, m, d, ano, meses) => {
    const r = M.limiteDoAno(ano, new Date(Date.UTC(a, m, d)));
    expect(r).toMatchObject({ proporcional: true, meses_de_atividade: meses });
  });
  test.each(casos)('servidor no fuso local: %i-%i-%i', (a, m, d, ano, meses) => {
    expect(M.limiteDoAno(ano, new Date(a, m, d))).toMatchObject({ proporcional: true, meses_de_atividade: meses });
  });
  test('fevereiro de 2027: 11 meses = R$ 100.833,37 (11 × 9.166,67)', () => {
    expect(M.limiteDoAno(2027, new Date(Date.UTC(2027, 1, 1))).limite).toBe(100833.37);
    expect(M.limiteDoAno(2027, '2027-02-01').limite).toBe(100833.37);
  });
});

describe('percentual e nível concordam (revisão M3)', () => {
  test('99,96% não aparece como 100% com nível de aviso de 80%', () => {
    const s = M.situacaoDoLimite(80967.6, 81000);
    expect(s.alert_level).toBe('warning');
    expect(s.used_pct).toBeLessThan(100);
    expect(s.used_pct).toBe(99.9);
    expect(s.mensagem).toBe('Você já usou 99% do limite do MEI deste ano. Vale conversar com seu contador.');
  });
  test('79,96% fica no nível de 60%, com 79% no texto', () => {
    const s = M.situacaoDoLimite(64767.6, 81000);
    expect(s.alert_level).toBe('info');
    expect(s.used_pct).toBe(79.9);
    expect(s.mensagem).toBe('Você já usou 79% do limite do MEI deste ano.');
  });
  test('exatos 100%, 80% e 60% em centavos', () => {
    expect(M.situacaoDoLimite(81000, 81000)).toMatchObject({ used_pct: 100, alert_level: 'critical' });
    expect(M.situacaoDoLimite(64800, 81000)).toMatchObject({ used_pct: 80, alert_level: 'warning' });
    expect(M.situacaoDoLimite(48600, 81000)).toMatchObject({ used_pct: 60, alert_level: 'info' });
    expect(M.situacaoDoLimite(48599.99, 81000)).toMatchObject({ used_pct: 59.9, alert_level: null });
  });
});

describe('ano do boleto pela competência (Célia, D1)', () => {
  test('hoje 10/01/2027: boleto que vence em 20/01/2027 é a competência dez/2026', () => {
    expect(M.competenciaDoBoleto(new Date('2027-01-10T12:00:00-03:00'))).toEqual({ ano: 2026, mes: 12, vencimento: '2027-01-20' });
    expect(M.competenciaDoBoleto(new Date('2027-02-10T12:00:00-03:00'))).toEqual({ ano: 2027, mes: 1, vencimento: '2027-02-20' });
    // 31/12 23h30 em São Paulo (já 01/01 em UTC): competência nov/2026.
    expect(M.competenciaDoBoleto(new Date('2026-12-31T23:30:00-03:00'))).toEqual({ ano: 2026, mes: 11, vencimento: '2026-12-20' });
  });

  test('vencimento em jan/2027 = competência dez/2026: valores de 2026 (82,05 / 86,05 / 87,05)', () => {
    expect(M.competenciaDoVencimento(2027, 1)).toEqual({ ano: 2026, mes: 12 });
    expect(M.competenciaDoVencimento(2027, 2)).toEqual({ ano: 2027, mes: 1 });
  });

  test('calculateMEIDAS sem ano usa a competência do boleto do mês', () => {
    jest.useFakeTimers({ now: new Date('2027-01-10T12:00:00-03:00') });
    try {
      expect(calculateMEIDAS('services')).toMatchObject({ ano: 2026, inss: 81.05, cbs_ibs: 0, total: 86.05, boleto_confirmado: true });
      expect(calculateMEIDAS('commerce')).toMatchObject({ total: 82.05 });
      expect(calculateMEIDAS('both')).toMatchObject({ total: 87.05 });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('textos dos modelos (migration 525, Célia a/b)', () => {
  const fs = require('fs');
  const path = require('path');
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '525_mei_textos_reforma_2027.sql'), 'utf8');
  test('MEI_LIMIT: acompanha e compara, sem "avisa em 60%, 80% e 100%"', () => {
    expect(sql).toContain("aura_action  = 'Acompanha as vendas do ano e compara com o limite'");
    expect(sql).not.toMatch(/avisa em 60%/);
  });
  test('DAS_MEI: valor pela atividade e o INSS "a confirmar" enquanto o salário mínimo não sai', () => {
    expect(sql).toContain("aura_action = 'Calcula o valor do boleto pela atividade da loja e gera o QR Code que abre o portal do MEI para pagar. Enquanto o salário mínimo do ano não é publicado, o INSS aparece como ''a confirmar''.'");
  });
});
