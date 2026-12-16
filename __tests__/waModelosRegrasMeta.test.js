// ============================================================
// AURA — WhatsApp: os 15 modelos contra as regras de CRIAÇÃO da Meta
//
// Em 28/11 o preparo dos modelos da Aura criou aura_aniv_carinhoso_com,
// aura_aniv_carinhoso_sem e aura_aniv_direto_com (todos APPROVED) e levou
// "Invalid parameter" no 4º, aura_aniv_direto_sem — o primeiro do
// catálogo cujo corpo termina numa variável seguida só de ponto
// ("...da equipe da {{2}}."). Regra da Meta: 2388299 "Leading or trailing
// parameters not allowed" (doc "Error codes" › template creation).
//
// Aqui o payload EXATO de cada modelo (montarTemplateMeta) passa pelas
// regras sem chamar a Meta. Os 3 que terminavam em variável ganharam texto
// novo da Nina (28/11): agora os 15 têm de passar limpos.
// ============================================================
'use strict';

jest.mock('../src/config/database');

const catalogo = require('../src/services/waAutomaticas/modelos');
const store = require('../src/services/waAutomaticas/modelosStore');


function payloadDe(m) {
  return store.montarTemplateMeta({ name: m.template_base, categoria: m.categoria, texto: m.texto_padrao, botoes: m.botoes });
}

describe('payload de cada um dos 15 modelos', () => {
  test.each(catalogo.MODELOS.map((m) => [m.key, m]))('%s', (key, m) => {
    const tpl = payloadDe(m);
    const regras = catalogo.problemasNaMeta(tpl).map((p) => p.regra);
    expect(regras).toEqual([]);

    // Estrutura que vai para POST /{waba_id}/message_templates
    expect(tpl.name).toMatch(/^aura_[a-z0-9_]+$/);
    expect(tpl.language).toBe('pt_BR');
    expect(['UTILITY', 'MARKETING']).toContain(tpl.category);
    const body = tpl.components.find((c) => c.type === 'BODY');
    const n = (body.text.match(/\{\{\d+\}\}/g) || []).length;
    expect(n).toBe(catalogo.tokensDe(m.texto_padrao).length);
    if (n) {
      expect(body.example.body_text).toHaveLength(1);
      expect(body.example.body_text[0]).toHaveLength(n);
      body.example.body_text[0].forEach((ex) => expect(String(ex).trim()).not.toBe(''));
    }
    expect(body.text).not.toMatch(/\}\}\s*\{\{/); // variáveis coladas
    expect(body.text.length).toBeLessThanOrEqual(1024);
    const footer = tpl.components.find((c) => c.type === 'FOOTER');
    expect(footer.text).toBe(catalogo.RODAPE);
    expect(footer.text.length).toBeLessThanOrEqual(60);
  });

  test('o aura_aniv_direto_sem: o texto recusado em 28/11 cai na regra; o texto novo passa', () => {
    const recusado = store.montarTemplateMeta({
      name: 'aura_aniv_direto_sem', categoria: 'MARKETING',
      texto: 'Parabéns pelo seu dia, {Nome}. Um abraço da equipe da {Nome da loja}.',
    });
    expect(catalogo.problemasNaMeta(recusado)).toEqual([expect.objectContaining({ regra: 'variavel_no_fim' })]);

    const tpl = payloadDe(catalogo.obter('aniv_direto_sem'));
    expect(tpl).toEqual({
      name: 'aura_aniv_direto_sem', language: 'pt_BR', category: 'MARKETING',
      components: [
        { type: 'BODY', text: 'Parabéns pelo seu dia, {{1}}. A {{2}} manda um abraço.', example: { body_text: [['Marta', 'Lume Moda']] } },
        { type: 'FOOTER', text: 'Para não receber mais, responda SAIR.' },
      ],
    });
    expect(catalogo.problemasNaMeta(tpl)).toEqual([]);
  });

  test('os dois de Venda+ com presente terminam na pergunta das fotos', () => {
    for (const key of ['venda_sumindo_com', 'venda_sumiu_com']) {
      const body = payloadDe(catalogo.obter(key)).components[0].text;
      expect(body).toMatch(/até \{\{\d+\}\}\. Quer que eu mande fotos\?$/);
    }
  });

  test('os 3 de cobrança levam o botão QUICK_REPLY "Quero o Pix" e são UTILITY', () => {
    for (const key of ['cred_antes', 'cred_dia', 'cred_atraso']) {
      const tpl = payloadDe(catalogo.obter(key));
      expect(tpl.category).toBe('UTILITY');
      expect(tpl.components.find((c) => c.type === 'BUTTONS')).toEqual({
        type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Quero o Pix' }],
      });
      expect(tpl.name).toBe(`aura_${key}_pix`);
    }
    // Nenhum outro leva botão.
    const outros = catalogo.MODELOS.filter((m) => !['cred_antes', 'cred_dia', 'cred_atraso'].includes(m.key));
    outros.forEach((m) => expect(payloadDe(m).components.find((c) => c.type === 'BUTTONS')).toBeUndefined());
  });

  test('o preparo não deixa nenhum de fora: os 15 vão para a Meta', () => {
    expect(store.padroesForaDaRegra()).toEqual([]);
    expect(store.padroesQueAMetaAceita()).toHaveLength(15);
  });
});

describe('cada regra, isolada', () => {
  const base = () => ({
    name: 'aura_teste', language: 'pt_BR', category: 'UTILITY',
    components: [
      { type: 'BODY', text: 'Oi, {{1}}. Sua parcela vence hoje.', example: { body_text: [['Marta']] } },
      { type: 'FOOTER', text: 'Para não receber mais, responda SAIR.' },
    ],
  });
  const regras = (tpl) => catalogo.problemasNaMeta(tpl).map((p) => p.regra);
  const comCorpo = (text, ex) => { const t = base(); t.components[0] = { type: 'BODY', text, ...(ex ? { example: { body_text: [ex] } } : {}) }; return t; };

  test('payload limpo passa', () => expect(regras(base())).toEqual([]));
  test('variável no começo (mesmo depois de aspas)', () => {
    expect(regras(comCorpo('{{1}}, sua parcela vence hoje.', ['Marta']))).toEqual(['variavel_no_comeco']);
    expect(regras(comCorpo('"{{1}}", sua parcela vence hoje.', ['Marta']))).toEqual(['variavel_no_comeco']);
  });
  test('variável no fim, com ou sem pontuação depois', () => {
    expect(regras(comCorpo('Sua parcela vence {{1}}', ['hoje']))).toEqual(['variavel_no_fim']);
    expect(regras(comCorpo('Sua parcela vence {{1}}.', ['hoje']))).toEqual(['variavel_no_fim']);
    expect(regras(comCorpo('Sua parcela vence {{1}}! ', ['hoje']))).toEqual(['variavel_no_fim']);
  });
  test('variáveis coladas, com ou sem espaço', () => {
    expect(regras(comCorpo('Oi, {{1}}{{2}} vence hoje.', ['a', 'b']))).toEqual(['variaveis_coladas']);
    expect(regras(comCorpo('Oi, {{1}} {{2}} vence hoje.', ['a', 'b']))).toEqual(['variaveis_coladas']);
    expect(regras(comCorpo('Oi, {{1}}, {{2}} vence hoje.', ['a', 'b']))).toEqual([]);
  });
  test('exemplo faltando ou vazio', () => {
    expect(regras(comCorpo('Oi, {{1}}. Vence hoje.'))).toEqual(['exemplo']);
    expect(regras(comCorpo('Oi, {{1}} e {{2}} aqui.', ['a']))).toEqual(['exemplo']);
    expect(regras(comCorpo('Oi, {{1}}. Vence hoje.', ['  ']))).toEqual(['exemplo_vazio']);
  });
  test('numeração fora de ordem e chave solta', () => {
    expect(regras(comCorpo('Oi, {{2}}. Vence hoje.', ['a']))).toContain('numeracao');
    expect(regras(comCorpo('Oi, {{1}}. Vence { hoje.', ['a']))).toContain('chaves');
  });
  test('nome, idioma, categoria, rodapé e botão', () => {
    expect(regras({ ...base(), name: 'Aura-Teste' })).toEqual(['nome']);
    expect(regras({ ...base(), language: 'português' })).toEqual(['idioma']);
    expect(regras({ ...base(), category: 'AVISO' })).toEqual(['categoria']);
    const r = base(); r.components[1] = { type: 'FOOTER', text: 'x'.repeat(61) };
    expect(regras(r)).toEqual(['rodape']);
    const b = base(); b.components.push({ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Quero o Pix agora mesmo, por favor' }] });
    expect(regras(b)).toEqual(['botoes']);
  });
});

describe('textos para a lojista: sem Meta, template ou aprovação', () => {
  test('motivos de recusa', () => {
    for (const k of ['TAG_CONTENT_MISMATCH', 'INVALID_FORMAT', 'ABUSIVE_CONTENT', 'SCAM', 'OUTRO']) {
      expect(store.frasePorMotivo(k)).not.toMatch(/meta|template|aprova/i);
    }
  });
  test('mensagens do Editor', () => {
    const m = catalogo.obter('cred_antes');
    const todas = [
      ...catalogo.validar(m, '').checks,
      ...catalogo.validar(m, '{Nome} {Parcela} oi {Valor}').checks,
    ].map((c) => c.texto);
    todas.forEach((t) => expect(t).not.toMatch(/meta|template|aprova/i));
  });
});
