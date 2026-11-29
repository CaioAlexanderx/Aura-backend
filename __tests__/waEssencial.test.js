// WhatsApp no Essencial (sem banco): e-mail do fim, adormecida e regras puras.
'use strict';

const waEssencial = require('../src/services/waEssencial');
const waSaldo = require('../src/services/waSaldo');

describe('e-mail do fim dos 14 dias', () => {
  const c = waEssencial.emailDoFim({ nome: 'Lorena', clientes: 23, avisos: 12 });
  test('numeros reais, assinado Caio, da Aura, sem promessa de voltar sem conectar', () => {
    expect(c.assunto).toBe('Seus 14 dias de WhatsApp na Aura, em números');
    expect(c.text).toContain('conversou com 23 clientes pela Aura e mandou 12 avisos');
    expect(c.text.trim().endsWith('Caio, da Aura')).toBe(true);
    expect(c.text).toContain('plano Negócio');
    expect(c.text + c.html).not.toMatch(/sem conectar de novo|volta na hora|nenhuma conversa se perdeu|degustação|oficial/i);
    expect(c.text).not.toMatch(/cobranças/i);
  });
  test('singular', () => {
    const u = waEssencial.emailDoFim({ nome: 'Ana', clientes: 1, avisos: 1 });
    expect(u.text).toContain('1 cliente pela Aura e mandou 1 aviso.');
  });
});

describe('estaAdormecida', () => {
  beforeEach(() => waEssencial._limparCache());
  test('le uma vez e guarda por 60 s; erro de schema = nao adormecida', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [{ adormecida_em: '2026-12-01T00:00:00Z' }] }) };
    expect(await waEssencial.estaAdormecida('c1', { db, agora: 1000 })).toBe(true);
    expect(await waEssencial.estaAdormecida('c1', { db, agora: 2000 })).toBe(true);
    expect(db.query).toHaveBeenCalledTimes(1);
    const falha = { query: jest.fn().mockRejectedValue(Object.assign(new Error('x'), { code: '42P01' })) };
    expect(await waEssencial.estaAdormecida('c2', { db: falha, agora: 1000 })).toBe(false);
    expect(await waEssencial.estaAdormecida(null, { db })).toBe(false);
  });
  test('sem WA_SALDO_ATIVO o tick nao escreve nada', async () => {
    delete process.env.WA_SALDO_ATIVO;
    const db = { query: jest.fn(), connect: jest.fn() };
    expect(await waEssencial.tick({ db })).toEqual({ desligado: true });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('fases do Essencial', () => {
  test('bonus libera, encerrado e fechado nao', () => {
    expect(waSaldo.liberacaoDe({ origem: 'bonus', bonusFim: '2026-12-12T00:00:00.000Z' })).toEqual({ liberado: true, fase: 'bonus', teste_ate: null, bonus_ate: '2026-12-12T00:00:00.000Z' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial', encerrada: true })).toMatchObject({ liberado: false, fase: 'encerrado' });
    expect(waSaldo.liberacaoDe({ origem: 'essencial' })).toMatchObject({ liberado: false, fase: 'fechado' });
  });
});
