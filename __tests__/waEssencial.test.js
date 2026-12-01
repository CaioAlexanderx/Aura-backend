// WhatsApp no Essencial (sem banco): e-mail do fim, adormecida, SQL e regras puras.
'use strict';

const fs = require('fs');
const path = require('path');
const waEssencial = require('../src/services/waEssencial');
const waSaldo = require('../src/services/waSaldo');

const fonte = fs.readFileSync(path.join(__dirname, '../src/services/waEssencial.js'), 'utf8');

describe('SQL: companies.plan e enum, nunca LOWER(plan)', () => {
  test('nenhum LOWER sobre o plano e o cast ::text aparece nas consultas', () => {
    expect(fonte).not.toMatch(/LOWER\(\s*(COALESCE\(\s*)?c?\.?plan/i);
    // o plano e lido pelo valor efetivo (filial segue a matriz), sempre com o cast ::text
    expect(fonte).toMatch(/\$\{ef\('plan'\)\}::text = 'essencial'/);
    expect(fonte).toMatch(/\$\{ef\('plan'\)\}::text IN \('negocio', 'expansao'\)/);
  });
});

describe('e-mail do fim dos 15 dias', () => {
  test('numero de hoje (coexistencia): numeros reais, assinado Caio, da Aura, sem promessa de voltar sem conectar', () => {
    const c = waEssencial.emailDoFim({ nome: 'Lorena', clientes: 23, coexistencia: true });
    expect(c.assunto).toBe('Seus 15 dias de WhatsApp na Aura, em números');
    expect(c.text).toContain('Nesses 15 dias você conversou com 23 clientes pela Aura.');
    expect(c.text).toContain('A partir de hoje, o WhatsApp da loja fica só no seu celular, como era antes.');
    // Ajuste da Nina (29/11): a frase do celular vem antes da linha do Negocio; a linha do Negocio cita conversas, respostas e fila do dia.
    const iCelular = c.text.indexOf('O WhatsApp do celular continua funcionando como sempre, e o botão de chamar a cliente pelo celular fica na Aura.');
    const iNegocio = c.text.indexOf('Se quiser as conversas, as respostas da Aura e a fila do dia de novo, o WhatsApp da loja faz parte do plano Negócio. A troca é na página de Planos.');
    expect(iCelular).toBeGreaterThan(-1);
    expect(iNegocio).toBeGreaterThan(iCelular);
    expect(c.text).not.toMatch(/aviso|automátic/i);
    expect(c.text.trim().endsWith('Caio, da Aura')).toBe(true);
    expect(c.text + c.html).not.toMatch(/sem conectar de novo|volta na hora|nenhuma conversa se perdeu|todas as conversas|degustação|oficial/i);
    expect(c.text).not.toMatch(/cobranças/i);
  });
  test('numero novo (so API): o texto da Nina, sem a frase do celular', () => {
    const c = waEssencial.emailDoFim({ nome: 'Lorena', clientes: 5, coexistencia: false });
    expect(c.text).toContain('O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela. A partir de hoje, as mensagens que as clientes mandarem para ele deixam de chegar até você. Para voltar a receber e responder, é só passar para o plano Negócio na página de Planos.');
    expect(c.text).not.toContain('fica só no seu celular');
    expect(c.text.trim().endsWith('Caio, da Aura')).toBe(true);
  });
  test('zero conversa: a frase inteira some, nunca "conversou com 0"', () => {
    expect(waEssencial.fraseDosNumeros({ clientes: 0 })).toBeNull();
    expect(waEssencial.fraseDosNumeros({ clientes: 7 })).toBe('Nesses 15 dias você conversou com 7 clientes pela Aura.');
    for (const clientes of [0, 7, 1]) {
      for (const coexistencia of [true, false]) {
        const t = waEssencial.emailDoFim({ nome: 'Ana', clientes, coexistencia }).text;
        expect(t).not.toMatch(/conversou com 0|mandou/);
      }
    }
    expect(waEssencial.emailDoFim({ nome: 'Ana', clientes: 0, coexistencia: false }).text).not.toContain('Nesses 15 dias');
  });
  test('singular: 1 cliente', () => {
    expect(waEssencial.fraseDosNumeros({ clientes: 1 })).toBe('Nesses 15 dias você conversou com 1 cliente pela Aura.');
  });
});

describe('numero novo: assunto proprio e o numero na abertura', () => {
  test('assuntos: numero de hoje o de sempre; numero novo "termina hoje"', () => {
    expect(waEssencial.emailDoFim({ nome: 'Ana', clientes: 2, coexistencia: true }).assunto).toBe('Seus 15 dias de WhatsApp na Aura, em números');
    expect(waEssencial.emailDoFim({ nome: 'Ana', coexistencia: false }).assunto).toBe('O WhatsApp da loja na Aura termina hoje');
  });
  test('formatacao: (DD) 9XXXX-XXXX, com ou sem 55 na frente e qualquer pontuacao', () => {
    for (const bruto of ['12996145447', '(12) 99614-5447', '5512996145447', '+55 12 99614-5447', '55 (12) 99614-5447']) {
      expect(waEssencial.formatarTelefone(bruto)).toBe('(12) 99614-5447');
    }
    expect(waEssencial.formatarTelefone('551233334444')).toBe('(12) 3333-4444');
    expect(waEssencial.formatarTelefone('55996145447')).toBe('(55) 99614-5447'); // DDD 55 (RS) nao e confundido com o codigo do pais
  });
  test('sem telefone (ou torto): cai no texto sem o numero', () => {
    for (const bruto of [null, undefined, '', '996145447', 'abc']) {
      expect(waEssencial.formatarTelefone(bruto)).toBeNull();
      const t = waEssencial.emailDoFim({ nome: 'Ana', coexistencia: false, telefone: bruto }).text;
      expect(t).toContain('O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela.');
      expect(t).not.toMatch(/O número \(/);
    }
  });
  test('com telefone: abre dizendo o numero; o resto do e-mail e igual', () => {
    const com = waEssencial.emailDoFim({ nome: 'Ana', coexistencia: false, telefone: '5512996145447' }).text;
    expect(com).toContain('O número (12) 99614-5447 foi ligado só na Aura, por isso ele não aparece no WhatsApp do celular. A partir de hoje, as mensagens que as clientes mandarem para ele deixam de chegar até você.');
    const sem = waEssencial.emailDoFim({ nome: 'Ana', coexistencia: false }).text;
    expect(com.replace('O número (12) 99614-5447 foi ligado só na Aura, por isso ele não aparece no WhatsApp do celular.', 'O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela.')).toBe(sem);
  });
  test('o telefone nao entra no e-mail do numero de hoje', () => {
    expect(waEssencial.emailDoFim({ nome: 'Ana', clientes: 1, coexistencia: true, telefone: '5512996145447' }).text).not.toContain('99614');
  });
});

describe('estaAdormecida', () => {
  beforeEach(() => { waEssencial._limparCache(); process.env.WA_SALDO_ATIVO = '1'; });
  afterEach(() => { delete process.env.WA_SALDO_ATIVO; });
  test('le uma vez e guarda por 60 s; erro de schema = nao adormecida', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [{ adormecida_em: '2026-12-01T00:00:00Z' }] }) };
    expect(await waEssencial.estaAdormecida('c1', { db, agora: 1000 })).toBe(true);
    expect(await waEssencial.estaAdormecida('c1', { db, agora: 2000 })).toBe(true);
    expect(db.query).toHaveBeenCalledTimes(1);
    const falha = { query: jest.fn().mockRejectedValue(Object.assign(new Error('x'), { code: '42P01' })) };
    expect(await waEssencial.estaAdormecida('c2', { db: falha, agora: 1000 })).toBe(false);
    expect(await waEssencial.estaAdormecida(null, { db })).toBe(false);
  });
  test('sem WA_SALDO_ATIVO nada fica adormecido e nenhuma consulta e feita (fila e webhook como sempre)', async () => {
    delete process.env.WA_SALDO_ATIVO;
    const db = { query: jest.fn() };
    expect(await waEssencial.estaAdormecida('c3', { db })).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });
  test('sem WA_SALDO_ATIVO o tick nao escreve nada', async () => {
    delete process.env.WA_SALDO_ATIVO;
    const db = { query: jest.fn(), connect: jest.fn() };
    expect(await waEssencial.tick({ db })).toEqual({ desligado: true });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('liberacao traz o tipo do numero (para a faixa dos 15 dias)', () => {
  test('coexistencia true so quando a loja tem o numero de hoje', () => {
    expect(waSaldo.liberacaoDe({ origem: 'bonus', coexistencia: true }).coexistencia).toBe(true);
    expect(waSaldo.liberacaoDe({ origem: 'bonus', coexistencia: false }).coexistencia).toBe(false);
    expect(waSaldo.liberacaoDe({ origem: 'bonus' }).coexistencia).toBe(false);
  });
});

describe('fases do Essencial', () => {
  test('bonus libera, encerrado e fechado nao', () => {
    expect(waSaldo.liberacaoDe({ origem: 'bonus', bonusFim: '2026-12-12T00:00:00.000Z' })).toEqual({ liberado: true, fase: 'bonus', teste_ate: null, bonus_ate: '2026-12-12T00:00:00.000Z', coexistencia: false, pago_liberado: false });
    expect(waSaldo.liberacaoDe({ origem: 'essencial', encerrada: true })).toMatchObject({ liberado: false, fase: 'encerrado' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial' })).toMatchObject({ liberado: false, fase: 'fechado' });
  });
});

describe('trava propria WA_ESSENCIAL_14D_LIGADO', () => {
  afterEach(() => { delete process.env.WA_ESSENCIAL_14D_LIGADO; delete process.env.WA_SALDO_ATIVO; });

  test('desligada por padrao; so valores verdadeiros ligam', () => {
    expect(waEssencial.ligado14d({})).toBe(false);
    expect(waEssencial.ligado14d({ WA_ESSENCIAL_14D_LIGADO: '' })).toBe(false);
    expect(waEssencial.ligado14d({ WA_ESSENCIAL_14D_LIGADO: 'nao' })).toBe(false);
    for (const v of ['1', 'true', 'TRUE', 'sim', 'on']) expect(waEssencial.ligado14d({ WA_ESSENCIAL_14D_LIGADO: v })).toBe(true);
  });

  test('desligada, todo SQL que concede, adormece ou manda e-mail fica restrito a sandbox; ligada, nao', () => {
    const off = {}; const on = { WA_ESSENCIAL_14D_LIGADO: '1' };
    expect(waEssencial.escopo(off)).toMatch(/is_sandbox/);
    // so a PROPRIA loja sandbox: a matriz (m) nao entra no escopo
    expect(waEssencial.escopo(off)).toBe('AND COALESCE(c.is_sandbox, false)');
    expect(waEssencial.escopo(off)).not.toMatch(/m\./);
    expect(waEssencial.escopo(on)).toBe('');
    expect(waEssencial.sqlElegiveis(off)).toMatch(/AND COALESCE\(c\.is_sandbox, false\)/);
    // ligada: o escopo some, mas conta interna (sandbox, equipe, @getaura.com.br) fica de fora
    expect(waEssencial.sqlElegiveis(on)).not.toMatch(/AND COALESCE\(c\.is_sandbox, false\)/);
    expect(waEssencial.sqlAdormecer(off)).toMatch(/is_sandbox/);
    expect(waEssencial.sqlAdormecer(on)).not.toMatch(/is_sandbox/);
  });

  test('desligada: o tick nao grava marco para loja real e nao consulta a base de teste', async () => {
    process.env.WA_SALDO_ATIVO = '1';
    const db = { query: jest.fn().mockResolvedValue({ rows: [] }), connect: jest.fn() };
    const r = await waEssencial.tick({ db });
    expect(r.trava14d).toBe('so_sandbox');
    expect(r.marcos).toBe(0);
    const sqls = db.query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((x) => /AS liberou/.test(x))).toBe(false); // SQL_TESTE nao rodou
    // todas as consultas que escrevem ou escolhem lojas carregam o filtro de sandbox
    // (acordar fica de fora de proposito: sempre seguro, roda sem a trava)
    const comEscolha = sqls.filter((x) => /UPDATE wa_essencial e|FROM wa_essencial e/.test(x) && !/AS addon_pago/.test(x) && !/wa:acordar-teste/.test(x)); // acordar do teste: sempre seguro, sem a trava dos 15 dias
    expect(comEscolha.length).toBeGreaterThan(0);
    for (const x of comEscolha) expect(x).toMatch(/is_sandbox/);
    const acordar = sqls.find((x) => /AS addon_pago/.test(x));
    expect(acordar).toBeDefined();
    expect(acordar).not.toMatch(/is_sandbox/);
  });

  test('ligada: o tick roda os marcos para todas as lojas', async () => {
    process.env.WA_SALDO_ATIVO = '1';
    process.env.WA_ESSENCIAL_14D_LIGADO = '1';
    const db = { query: jest.fn().mockResolvedValue({ rows: [] }), connect: jest.fn() };
    const r = await waEssencial.tick({ db });
    expect(r.trava14d).toBe('ligada');
    const sqls = db.query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((x) => /AS liberou/.test(x))).toBe(true); // SQL_TESTE rodou
  });
});

describe('multi-CNPJ: a filial segue a matriz em todo SQL do B2', () => {
  test('todas as consultas juntam a matriz e leem plano, teste e assinatura pelo valor efetivo', () => {
    const fonte = require('fs').readFileSync(require('path').join(__dirname, '../src/services/waEssencial.js'), 'utf8');
    expect(fonte).toMatch(/LEFT JOIN companies m ON m\.id = c\.billing_owner_company_id/);
    expect(waEssencial.sqlElegiveis({})).toMatch(/LEFT JOIN companies m/);
    expect(waEssencial.sqlElegiveis({})).toMatch(/CASE WHEN m\.id IS NOT NULL THEN m\.plan ELSE c\.plan END/);
    expect(waEssencial.sqlAdormecer({})).toMatch(/CASE WHEN m\.id IS NOT NULL THEN m\.plan ELSE c\.plan END/);
    expect(fonte).not.toMatch(/c\.plan::text = 'essencial'/); // nada le o plano so da filial
  });
});

describe('quem ganha os 15 dias (SQL de elegiveis)', () => {
  const off = {}; const on = { WA_ESSENCIAL_14D_LIGADO: '1' };
  test('sem "usou" nem numero conectado', () => {
    const q = waEssencial.sqlElegiveis(on);
    expect(q).not.toMatch(/usou_em/);
    expect(q).not.toMatch(/wa_phone_number_id/);
    expect(q).toMatch(/e\.bonus_inicio IS NULL/);
  });
  test('assinante ativo = billing_status active efetivo (filial pela matriz); assinatura Asaas sozinha nao basta', () => {
    const q = waEssencial.sqlElegiveis(on);
    expect(q).toMatch(/CASE WHEN m\.id IS NOT NULL THEN m\.plan ELSE c\.plan END\)::text = 'essencial'/);
    expect(q).toMatch(/billing_status ELSE c\.billing_status END\) = 'active'/);
    expect(q).not.toMatch(/asaas_subscription_id ELSE/);
  });
  test('fora: dojo/federacao, add-on pago e whatsapp = false (loja ou matriz)', () => {
    const q = waEssencial.sqlElegiveis(on);
    expect(q).toMatch(/karate_dojo/);
    expect(q).toMatch(/NOT EXISTS|NOT \(?EXISTS \(SELECT 1 FROM company_addons/);
    expect(q).toMatch(/to_jsonb\(c\) -> 'module_overrides' ->> 'whatsapp'/);
    expect(q).toMatch(/to_jsonb\(m\) -> 'module_overrides' ->> 'whatsapp'/);
  });
  test('ligada: fora conta interna (sandbox, dono da equipe, dono @getaura.com.br); desligada, so a sandbox', () => {
    const q = waEssencial.sqlElegiveis(on);
    expect(q).toMatch(/is_staff/);
    expect(q).toMatch(/%@getaura\.com\.br/);
    expect(q).toMatch(/AND NOT \(\(COALESCE\(c\.is_sandbox/);
    expect(waEssencial.sqlElegiveis(off)).not.toMatch(/@getaura/);
  });
});

describe('fim do bonus: 23:59:59 de Sao Paulo do 15o dia', () => {
  test('concessao ao meio-dia de SP: fim = 23:59:59 SP de 15 dias depois', () => {
    const fim = waEssencial.fimDoBonus(new Date('2026-12-01T15:00:00.000Z')); // 12:00 SP de 01/12
    expect(fim.toISOString()).toBe('2026-12-17T02:59:59.000Z'); // 23:59:59 SP de 16/12
    expect(waEssencial.partesSP(fim)).toMatchObject({ dia: 16, mes: 11, hora: 23 });
  });
  test('nunca menos de 15 dias cheios, e o "ate DD/MM" bate com o dia do fim', () => {
    for (const iso of ['2026-12-01T03:00:00.000Z', '2026-12-01T15:00:00.000Z', '2026-12-02T02:59:59.000Z']) { // 00:00, 12:00 e 23:59:59 SP de 01/12
      const agora = new Date(iso);
      const fim = waEssencial.fimDoBonus(agora);
      expect((fim.getTime() - agora.getTime()) / 86400000).toBeGreaterThanOrEqual(15);
      expect(waEssencial.partesSP(fim)).toMatchObject({ dia: 16, mes: 11 });
    }
  });
  test('concessao as 23h30 de SP vale o mesmo dia local (nao o dia UTC)', () => {
    const fim = waEssencial.fimDoBonus(new Date('2026-12-02T02:30:00.000Z')); // 23:30 SP de 01/12
    expect(fim.toISOString()).toBe('2026-12-17T02:59:59.000Z');
  });
});

describe('janela do e-mail "termina hoje"', () => {
  const fim = new Date('2026-12-17T02:59:59.000Z'); // 23:59:59 SP de 16/12
  const sp = (iso) => new Date(iso);
  test('so no ultimo dia, a partir das 09:00 de SP, antes do fim', () => {
    expect(waEssencial.dentroDaJanelaDoEmail(fim, sp('2026-12-16T11:59:00.000Z'))).toBe(false); // 08:59 SP
    expect(waEssencial.dentroDaJanelaDoEmail(fim, sp('2026-12-16T12:00:00.000Z'))).toBe(true);  // 09:00 SP
    expect(waEssencial.dentroDaJanelaDoEmail(fim, sp('2026-12-17T02:40:00.000Z'))).toBe(true);  // 23:40 SP
  });
  test('00h30 do dia seguinte e dias antes: nao manda', () => {
    expect(waEssencial.dentroDaJanelaDoEmail(fim, sp('2026-12-17T03:30:00.000Z'))).toBe(false); // 00:30 SP de 17/12
    expect(waEssencial.dentroDaJanelaDoEmail(fim, sp('2026-12-15T18:00:00.000Z'))).toBe(false); // 15:00 SP de 15/12
  });
});

describe('job: primeira rodada 2 a 5 min depois do boot', () => {
  const job = require('../src/jobs/waEssencialJob');
  afterEach(() => { job.stopWaEssencialJob(); jest.useRealTimers(); });

  test('o atraso fica entre 2 e 5 minutos', () => {
    expect(job.atrasoDaPrimeira(() => 0)).toBe(2 * 60 * 1000);
    expect(job.atrasoDaPrimeira(() => 0.999999)).toBeLessThan(5 * 60 * 1000);
    expect(job.atrasoDaPrimeira(() => 0.5)).toBe(3.5 * 60 * 1000);
  });

  test('init agenda a primeira rodada (alem do intervalo de 1 h)', () => {
    jest.useFakeTimers();
    const spy = jest.spyOn(global, 'setTimeout');
    job.initWaEssencialJob();
    const atraso = spy.mock.calls.map((c) => c[1]).find((ms) => ms >= job.PRIMEIRA_MIN_MS && ms < job.PRIMEIRA_MAX_MS);
    expect(atraso).toBeDefined();
    spy.mockRestore();
  });
});
