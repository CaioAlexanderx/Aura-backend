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
    expect(fonte).toMatch(/c\.plan::text = 'essencial'/);
    expect(fonte).toMatch(/c\.plan::text IN \('negocio', 'expansao'\)/);
  });
});

describe('e-mail do fim dos 14 dias', () => {
  test('numero de hoje (coexistencia): numeros reais, assinado Caio, da Aura, sem promessa de voltar sem conectar', () => {
    const c = waEssencial.emailDoFim({ nome: 'Lorena', clientes: 23, avisos: 12, coexistencia: true });
    expect(c.assunto).toBe('Seus 14 dias de WhatsApp na Aura, em números');
    expect(c.text).toContain('Nesses 14 dias você conversou com 23 clientes pela Aura e mandou 12 avisos.');
    expect(c.text).toContain('A partir de hoje, o WhatsApp da loja fica só no seu celular, como era antes.');
    expect(c.text.trim().endsWith('Caio, da Aura')).toBe(true);
    expect(c.text + c.html).not.toMatch(/sem conectar de novo|volta na hora|nenhuma conversa se perdeu|todas as conversas|degustação|oficial/i);
    expect(c.text).not.toMatch(/cobranças/i);
  });
  test('numero novo (so API): o texto da Nina, sem a frase do celular', () => {
    const c = waEssencial.emailDoFim({ nome: 'Lorena', clientes: 5, avisos: 2, coexistencia: false });
    expect(c.text).toContain('O número que você ligou na Aura não aparece no WhatsApp do celular, porque foi ligado só nela. A partir de hoje, as mensagens que as clientes mandarem para ele deixam de chegar até você. Para voltar a receber e responder, é só passar para o plano Negócio na página de Planos.');
    expect(c.text).not.toContain('fica só no seu celular');
    expect(c.text.trim().endsWith('Caio, da Aura')).toBe(true);
  });
  test('zero some, nunca "conversou com 0"; os dois zeros, a frase inteira some', () => {
    expect(waEssencial.fraseDosNumeros({ clientes: 0, avisos: 4 })).toBe('Nesses 14 dias você mandou 4 avisos.');
    expect(waEssencial.fraseDosNumeros({ clientes: 7, avisos: 0 })).toBe('Nesses 14 dias você conversou com 7 clientes pela Aura.');
    expect(waEssencial.fraseDosNumeros({ clientes: 0, avisos: 0 })).toBeNull();
    for (const [clientes, avisos] of [[0, 4], [7, 0], [0, 0], [1, 1]]) {
      for (const coexistencia of [true, false]) {
        const t = waEssencial.emailDoFim({ nome: 'Ana', clientes, avisos, coexistencia }).text;
        expect(t).not.toMatch(/conversou com 0|mandou 0/);
      }
    }
    expect(waEssencial.emailDoFim({ nome: 'Ana', clientes: 0, avisos: 0, coexistencia: false }).text).not.toContain('Nesses 14 dias');
  });
  test('singular', () => {
    expect(waEssencial.fraseDosNumeros({ clientes: 1, avisos: 1 })).toBe('Nesses 14 dias você conversou com 1 cliente pela Aura e mandou 1 aviso.');
  });
});

describe('numero novo: assunto proprio e o numero na abertura', () => {
  test('assuntos: numero de hoje o de sempre; numero novo "termina hoje"', () => {
    expect(waEssencial.emailDoFim({ nome: 'Ana', clientes: 2, avisos: 1, coexistencia: true }).assunto).toBe('Seus 14 dias de WhatsApp na Aura, em números');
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
    expect(waEssencial.emailDoFim({ nome: 'Ana', clientes: 1, avisos: 0, coexistencia: true, telefone: '5512996145447' }).text).not.toContain('99614');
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

describe('liberacao traz o tipo do numero (para a faixa dos 14 dias)', () => {
  test('coexistencia true so quando a loja tem o numero de hoje', () => {
    expect(waSaldo.liberacaoDe({ origem: 'bonus', coexistencia: true }).coexistencia).toBe(true);
    expect(waSaldo.liberacaoDe({ origem: 'bonus', coexistencia: false }).coexistencia).toBe(false);
    expect(waSaldo.liberacaoDe({ origem: 'bonus' }).coexistencia).toBe(false);
  });
});

describe('fases do Essencial', () => {
  test('bonus libera, encerrado e fechado nao', () => {
    expect(waSaldo.liberacaoDe({ origem: 'bonus', bonusFim: '2026-12-12T00:00:00.000Z' })).toEqual({ liberado: true, fase: 'bonus', teste_ate: null, bonus_ate: '2026-12-12T00:00:00.000Z', coexistencia: false });
    expect(waSaldo.liberacaoDe({ origem: 'essencial', encerrada: true })).toMatchObject({ liberado: false, fase: 'encerrado' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial' })).toMatchObject({ liberado: false, fase: 'fechado' });
  });
});
