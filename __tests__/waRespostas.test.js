// ============================================================
// AURA. — Contador de respostas (E1a, migration 481), sem banco.
//   1. varredura de src/: toda mensagem sem template para a Cloud API passa por waRespostas.comVaga
//   2. comVaga: reserva antes, recusa sem chamar a Meta, devolve quando a Meta recusou ou nem saiu,
//      NAO devolve em timeout ambiguo, tudo ou nada para N mensagens
//   3. resumo / niveis / textos do contrato
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../src/config/database');
const db = require('../src/config/database');
const waRespostas = require('../src/services/waRespostas');

const SRC = path.join(__dirname, '..', 'src');

function arquivos(dir) {
  const out = [];
  for (const nome of fs.readdirSync(dir)) {
    const p = path.join(dir, nome);
    const st = fs.statSync(p);
    if (st.isDirectory()) out.push(...arquivos(p));
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

describe('varredura de src/: nenhuma mensagem sem template sai da Cloud API sem contar', () => {
  const todos = arquivos(SRC).map((p) => ({ rel: path.relative(SRC, p).replace(/\\/g, '/'), txt: fs.readFileSync(p, 'utf8') }));
  // Instagram nao e a Cloud API do WhatsApp; whatsapp.js define as funcoes (quem as chama e que conta).
  const IGNORAR = new Set(['services/whatsapp.js', 'services/instagram.js', 'services/igOutbox.js']);

  test('POST para /messages (graphPost) so em arquivo que conta com comVaga', () => {
    const infratores = todos.filter((f) => !IGNORAR.has(f.rel) && /\$\{[^}]+\}\/messages/.test(f.txt) && !/waRespostas\.comVaga\(/.test(f.txt)).map((f) => f.rel);
    expect(infratores).toEqual([]);
  });

  test('wa.sendText e wa.sendMedia (texto e midia) so em arquivo que conta com comVaga', () => {
    const infratores = todos
      .filter((f) => !IGNORAR.has(f.rel) && /\b(wa|whatsapp)\.(sendText|sendMedia)\(/.test(f.txt) && !/\.comVaga\(/.test(f.txt))
      .map((f) => f.rel);
    expect(infratores).toEqual([]);
  });

  test('a varredura enxerga os pontos conhecidos (nao passa em vazio)', () => {
    const comMessages = todos.filter((f) => !IGNORAR.has(f.rel) && /\$\{[^}]+\}\/messages/.test(f.txt)).map((f) => f.rel).sort();
    expect(comMessages).toEqual(['services/hubDocumentos.js', 'services/hubOrcamentos.js', 'services/hubProdutoGrade.js', 'services/hubWhatsappEnvio.js', 'services/hubWhatsappMidia.js', 'services/waRespostasAura.js']);
    const texto = todos.filter((f) => !IGNORAR.has(f.rel) && /\b(wa|whatsapp)\.sendText\(/.test(f.txt)).map((f) => f.rel);
    expect(texto).toContain('services/waOutbox.js');
  });

  test('o despacho da fila conta o texto e nao conta o template', () => {
    const ob = todos.find((f) => f.rel === 'services/waOutbox.js').txt;
    expect(ob).toMatch(/comVaga\(\{ companyId: row\.company_id \},\s*\n?\s*\(\) => wa\.sendText\(/);
    expect(ob).toMatch(/wa\.sendTemplate\(/);
  });
});

describe('contrato: constantes, niveis e textos', () => {
  test('freio 980, limite 1000, alerta em 900', () => {
    expect([waRespostas.FREIO, waRespostas.LIMITE, waRespostas.PERTO]).toEqual([980, 1000, 900]);
  });
  test('periodo vira a meia-noite de Sao Paulo; volta_em e o dia 1 seguinte', () => {
    expect(waRespostas.periodoDe(new Date('2026-12-01T02:59:59Z'))).toBe('2026-11-01');
    expect(waRespostas.periodoDe(new Date('2026-12-01T03:00:00Z'))).toBe('2026-12-01');
    expect(waRespostas.voltaEmDe('2026-11-01')).toBe('2026-12-01');
    expect(waRespostas.voltaEmDe('2026-12-01')).toBe('2027-01-01');
  });
  test('niveis: normal ate 899, perto de 900 a 979, limite em 980; conta=false nunca mostra nivel', () => {
    expect(waRespostas.nivelDe(899, true)).toBe('normal');
    expect(waRespostas.nivelDe(900, true)).toBe('perto');
    expect(waRespostas.nivelDe(979, true)).toBe('perto');
    expect(waRespostas.nivelDe(980, true)).toBe('limite');
    expect(waRespostas.nivelDe(1200, false)).toBe('normal');
  });
  test('objeto de respostas do contrato', () => {
    expect(waRespostas.montarResumo({ conta: true, periodo: '2026-11-01', usadas: 912 })).toEqual({
      conta: true, mes: '2026-11-01', mes_nome: 'novembro', usadas: 912, limite: 1000, freio: 980,
      restantes: 68, nivel: 'perto', volta_em: '2026-12-01',
    });
    expect(waRespostas.montarResumo({ conta: true, periodo: '2026-11-01', usadas: 1000 })).toMatchObject({ restantes: 0, nivel: 'limite' });
  });
  test('texto do limite, sem bastidor', () => {
    const t = waRespostas.mensagemLimite('2026-11-01');
    expect(t).toBe('Você chegou ao limite de respostas pela Aura em novembro. Responda pelo WhatsApp do celular até o dia 1º; a conversa continua aparecendo aqui.');
    expect(t).not.toMatch(/Meta|template|janela/i);
  });
});

describe('ambiguo: quando NAO se sabe se a mensagem saiu', () => {
  test('resposta de erro da Meta e conexao que nem abriu: nao e ambiguo (devolve)', () => {
    expect(waRespostas.ambiguo(Object.assign(new Error('x'), { meta: { code: 131047 }, httpStatus: 400 }))).toBe(false);
    expect(waRespostas.ambiguo(Object.assign(new Error('x'), { httpStatus: 500 }))).toBe(false);
    expect(waRespostas.ambiguo(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe(false);
    expect(waRespostas.ambiguo(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toBe(false);
    expect(waRespostas.ambiguo(Object.assign(new Error('x'), { naoSaiu: true }))).toBe(false);
  });
  test('timeout, reset, aborto e erro desconhecido: ambiguo (nao devolve)', () => {
    expect(waRespostas.ambiguo(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))).toBe(true);
    expect(waRespostas.ambiguo(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(waRespostas.ambiguo(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe(true);
    expect(waRespostas.ambiguo(new Error('Unexpected end of JSON input'))).toBe(true);
  });
});

describe('comVaga (banco simulado em memoria)', () => {
  // companies -> numero; wa_respostas_mes -> contador; pagoLiberado simulado pelo spy.
  let qtd; let pago; let calls;
  beforeEach(() => {
    qtd = 0; pago = false; calls = [];
    jest.spyOn(require('../src/services/waSaldo'), 'pagoLiberado').mockImplementation(async () => pago);
    db.query.mockImplementation(async (sql, params) => {
      const s = String(sql);
      calls.push(s);
      if (s.includes('-- wa:respostas-numero')) return { rows: [{ wa_phone_number_id: 'pn_1' }] };
      if (s.includes('-- wa:respostas-reservar-freia')) {
        if (qtd + params[3] > 980) return { rows: [] };
        qtd += params[3]; return { rows: [{ qtd }] };
      }
      if (s.includes('-- wa:respostas-reservar-conta')) { qtd += params[3]; return { rows: [{ qtd }] }; }
      if (s.includes('-- wa:respostas-devolver')) { qtd = Math.max(0, qtd - params[2]); return { rows: [] }; }
      return { rows: [] }; // alerta/sino: nada a avisar
    });
  });
  afterEach(() => jest.restoreAllMocks());
  const AGORA = new Date('2026-11-15T15:00:00Z');
  const vaga = (n, fn) => waRespostas.comVaga({ companyId: 'c1', n, agora: AGORA }, fn);

  test('reserva ANTES de chamar a Meta; sucesso mantem a contagem', async () => {
    let vistoDentro;
    const r = await vaga(1, async () => { vistoDentro = qtd; return 'ok'; });
    expect(r).toBe('ok');
    expect(vistoDentro).toBe(1);
    expect(qtd).toBe(1);
  });

  test('borda: em 979 entra 1; em 980 a Meta nem e chamada e o erro e LIMITE_RESPOSTAS (409)', async () => {
    qtd = 979;
    await vaga(1, async () => 'ok');
    expect(qtd).toBe(980);
    const meta = jest.fn();
    await expect(vaga(1, meta)).rejects.toMatchObject({ code: 'LIMITE_RESPOSTAS', status: 409, limiteRespostas: true });
    expect(meta).not.toHaveBeenCalled();
    expect(qtd).toBe(980);
  });

  test('produto com N mensagens: tudo ou nada na borda', async () => {
    qtd = 978;
    const meta = jest.fn();
    await expect(vaga(3, meta)).rejects.toMatchObject({ code: 'LIMITE_RESPOSTAS' });
    expect(meta).not.toHaveBeenCalled();
    expect(qtd).toBe(978); // nada reservado
    await vaga(2, async () => 'ok');
    expect(qtd).toBe(980);
  });

  test('a Meta respondeu erro ou a chamada nem saiu: a vaga volta', async () => {
    await expect(vaga(1, async () => { throw Object.assign(new Error('recusou'), { meta: { code: 131030 } }); })).rejects.toThrow('recusou');
    expect(qtd).toBe(0);
    await expect(vaga(1, async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); })).rejects.toThrow();
    expect(qtd).toBe(0);
  });

  test('timeout ambiguo NAO devolve; retentativa reserva de novo', async () => {
    await expect(vaga(1, async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); })).rejects.toThrow('timeout');
    expect(qtd).toBe(1);
    await vaga(1, async () => 'ok');
    expect(qtd).toBe(2);
  });

  test('N mensagens: as que nao sairam voltam; a em voo no timeout fica contada', async () => {
    await expect(vaga(4, async (v) => {
      v.confirmar(); v.confirmar(); // 2 sairam
      throw Object.assign(new Error('Meta recusou a 3a'), { meta: { code: 131030 } });
    })).rejects.toThrow();
    expect(qtd).toBe(2); // 4 reservadas, 2 sairam, 2 voltaram
    qtd = 0;
    await expect(vaga(4, async (v) => {
      v.confirmar();
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    })).rejects.toThrow();
    expect(qtd).toBe(2); // 1 saiu + 1 em voo (ambigua); 2 nunca sairam e voltaram
  });

  test('dojo/federacao e equipe (envio pago liberado): so conta, nao freia', async () => {
    pago = true; qtd = 980;
    await vaga(1, async () => 'ok');
    expect(qtd).toBe(981);
    expect(calls.some((c) => c.includes('reservar-conta'))).toBe(true);
  });

  test('erro de banco ao contar: deixa passar e nao devolve nada', async () => {
    db.query.mockImplementation(async () => { throw new Error('banco fora'); });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const meta = jest.fn().mockResolvedValue('ok');
    await expect(vaga(1, meta)).resolves.toBe('ok');
    expect(meta).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('loja sem numero conectado: nada a contar, passa', async () => {
    db.query.mockImplementation(async (sql) => (String(sql).includes('-- wa:respostas-numero') ? { rows: [{ wa_phone_number_id: null }] } : { rows: [] }));
    await expect(vaga(1, async () => 'ok')).resolves.toBe('ok');
  });
});
