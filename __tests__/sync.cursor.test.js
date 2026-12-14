// ============================================================
// AURA. — Cursor seguro da descida (ap-08b) — sem banco
//
//   1. codificar/decodificar: ida e volta, sem cursor = começo
//   2. cursor adulterado, malformado, de outra versão ou de outra empresa
//      → 400 CURSOR_INVALIDO
//   3. lerMudancas: consulta por (xid, seq) até pg_snapshot_xmin, limite,
//      tem_mais, próximo cursor (igual ao anterior quando vem vazio)
//   4. tabela ausente (42P01) → 503 MIGRATION_PENDENTE
// ============================================================
'use strict';

const crypto = require('crypto');
const cur = require('../src/services/sync/cursor');

const EMPRESA = '3a95021d-62e2-417c-8863-b9c4f0a5e155';
const OUTRA = '7f0c1d2e-3b4a-4c5d-8e6f-000000000002';

// Só a leitura da sync_changes (a conferência da limpeza, sync_changes_poda, fica de fora).
const leituras = (db) => db.query.mock.calls.filter(([sql]) => /FROM sync_changes(?!_poda)/.test(sql));

function esperaInvalido(fn, motivo) {
  try {
    fn();
  } catch (e) {
    expect(e.statusCode).toBe(400);
    expect(e.details.code).toBe('CURSOR_INVALIDO');
    if (motivo) expect(e.details.motivo).toBe(motivo);
    return;
  }
  throw new Error('não lançou');
}

describe('1. codificar e decodificar', () => {
  test('ida e volta', () => {
    const c = cur.codificarCursor(EMPRESA, { xid: '123456', seq: 42 });
    expect(c).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(cur.decodificarCursor(EMPRESA, c)).toEqual({ xid: '123456', seq: '42' });
  });

  test('números acima de 2^53 não perdem precisão', () => {
    const c = cur.codificarCursor(EMPRESA, { xid: '18446744073709551000', seq: '9223372036854775000' });
    expect(cur.decodificarCursor(EMPRESA, c)).toEqual({ xid: '18446744073709551000', seq: '9223372036854775000' });
  });

  test('sem cursor = do começo', () => {
    expect(cur.decodificarCursor(EMPRESA, null)).toEqual({ xid: '0', seq: '0' });
    expect(cur.decodificarCursor(EMPRESA, undefined)).toEqual({ xid: '0', seq: '0' });
    expect(cur.decodificarCursor(EMPRESA, '')).toEqual({ xid: '0', seq: '0' });
  });

  test('company_id em maiúsculas vale o mesmo', () => {
    const c = cur.codificarCursor(EMPRESA, { xid: 1, seq: 1 });
    expect(cur.decodificarCursor(EMPRESA.toUpperCase(), c)).toEqual({ xid: '1', seq: '1' });
  });
});

describe('2. cursor inválido', () => {
  const bom = () => cur.codificarCursor(EMPRESA, { xid: '500', seq: '10' });

  test('de outra empresa', () => {
    esperaInvalido(() => cur.decodificarCursor(OUTRA, bom()), 'assinatura');
  });

  test('payload adulterado (seq trocado) com a assinatura antiga', () => {
    const [, mac] = bom().split('.');
    const falso = Buffer.from(JSON.stringify({ v: 1, x: '500', s: '1' })).toString('base64url');
    esperaInvalido(() => cur.decodificarCursor(EMPRESA, `${falso}.${mac}`), 'assinatura');
  });

  test('assinado com outro segredo', () => {
    const c = cur.codificarCursor(EMPRESA, { xid: 1, seq: 1 }, { env: { JWT_SECRET: 'outro' } });
    esperaInvalido(() => cur.decodificarCursor(EMPRESA, c), 'assinatura');
  });

  test('malformado', () => {
    for (const c of ['abc', 'a.b.c', '.x', 'x.', 123, {}, 'x'.repeat(600)]) {
      esperaInvalido(() => cur.decodificarCursor(EMPRESA, c));
    }
  });

  test('outra versão, mesmo bem assinado', () => {
    const payload = Buffer.from(JSON.stringify({ v: 2, x: '1', s: '1' })).toString('base64url');
    const mac = crypto.createHmac('sha256', process.env.JWT_SECRET)
      .update(`aura-sync-cursor|${EMPRESA}|${payload}`).digest('base64url');
    esperaInvalido(() => cur.decodificarCursor(EMPRESA, `${payload}.${mac}`), 'versao');
  });

  test('posição que não é inteiro, mesmo bem assinada', () => {
    const payload = Buffer.from(JSON.stringify({ v: 1, x: '1; drop', s: '1' })).toString('base64url');
    const mac = crypto.createHmac('sha256', process.env.JWT_SECRET)
      .update(`aura-sync-cursor|${EMPRESA}|${payload}`).digest('base64url');
    esperaInvalido(() => cur.decodificarCursor(EMPRESA, `${payload}.${mac}`), 'formato');
  });

  test('codificar recusa posição que não é inteiro', () => {
    expect(() => cur.codificarCursor(EMPRESA, { xid: '-1', seq: 1 })).toThrow();
  });

  test('sem JWT_SECRET não assina', () => {
    expect(() => cur.codificarCursor(EMPRESA, { xid: 1, seq: 1 }, { env: {} })).toThrow(/JWT_SECRET/);
  });
});

describe('3. lerMudancas', () => {
  const linha = (xid, seq) => ({
    seq: String(seq), xid: String(xid), entidade: 'produto', entidade_id: `id-${seq}`,
    pai_id: null, acao: 'upsert', tipo: 'cadastro', criado_em: new Date(0),
  });

  test('consulta por (xid, seq) depois do cursor, até a menor transação aberta', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const c = cur.codificarCursor(EMPRESA, { xid: '700', seq: '15' });
    const r = await cur.lerMudancas(db, EMPRESA, c, 50);
    const [sql, params] = leituras(db)[0];
    expect(sql).toMatch(/\(xid, seq\) > \(\$2::xid8, \$3::bigint\)/);
    expect(sql).toMatch(/xid < pg_snapshot_xmin\(pg_current_snapshot\(\)\)/);
    expect(sql).toMatch(/ORDER BY xid, seq/);
    expect(params).toEqual([EMPRESA, '700', '15', 51]);
    // vazio: o cursor continua no mesmo lugar
    expect(r.mudancas).toEqual([]);
    expect(r.tem_mais).toBe(false);
    expect(cur.decodificarCursor(EMPRESA, r.proximo_cursor)).toEqual({ xid: '700', seq: '15' });
  });

  test('limite, tem_mais e próximo cursor na última entregue', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [linha(9, 3), linha(9, 4), linha(12, 2)] }) };
    const r = await cur.lerMudancas(db, EMPRESA, null, 2);
    expect(leituras(db)[0][1]).toEqual([EMPRESA, '0', '0', 3]);
    expect(r.tem_mais).toBe(true);
    expect(r.mudancas).toEqual([
      { seq: '3', entidade: 'produto', acao: 'upsert', id: 'id-3', pai_id: null, tipo: 'cadastro', criado_em: new Date(0) },
      { seq: '4', entidade: 'produto', acao: 'upsert', id: 'id-4', pai_id: null, tipo: 'cadastro', criado_em: new Date(0) },
    ]);
    expect(cur.decodificarCursor(EMPRESA, r.proximo_cursor)).toEqual({ xid: '9', seq: '4' });
  });

  test('limite: padrão 500, teto 1000, mínimo 1', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    await cur.lerMudancas(db, EMPRESA, null);
    await cur.lerMudancas(db, EMPRESA, null, 'abc');
    await cur.lerMudancas(db, EMPRESA, null, 999999);
    await cur.lerMudancas(db, EMPRESA, null, 0);
    expect(leituras(db).map((c) => c[1][3])).toEqual([501, 501, 1001, 2]);
  });

  test('cursor antes do que a limpeza apagou: 410 CURSOR_EXPIRED (conferido depois da leitura)', async () => {
    cur._resetarCacheParaTeste();
    const db = { query: jest.fn().mockResolvedValue({ rows: [{ expirou: true }] }) };
    await expect(cur.lerMudancas(db, EMPRESA, null, 10)).rejects.toMatchObject({
      statusCode: 410, details: { code: 'CURSOR_EXPIRED' },
    });
    const ordem = db.query.mock.calls.map(([sql]) => (/sync_changes_poda/.test(sql) ? 'poda' : 'lista'));
    expect(ordem).toEqual(['lista', 'poda']);
  });

  test('sem a migration 504: não confere a limpeza e segue', async () => {
    cur._resetarCacheParaTeste();
    const db = { query: jest.fn((sql) => (/sync_changes_poda/.test(sql)
      ? Promise.reject(Object.assign(new Error('x'), { code: '42P01' }))
      : Promise.resolve({ rows: [] }))) };
    await expect(cur.lerMudancas(db, EMPRESA, null, 10)).resolves.toHaveProperty('mudancas', []);
  });

  test('cursor de outra empresa não chega ao banco', async () => {
    const db = { query: jest.fn() };
    const c = cur.codificarCursor(OUTRA, { xid: 1, seq: 1 });
    await expect(cur.lerMudancas(db, EMPRESA, c, 10)).rejects.toMatchObject({
      statusCode: 400, details: { code: 'CURSOR_INVALIDO' },
    });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('companyId que não é UUID é erro de programação', async () => {
    await expect(cur.lerMudancas({ query: jest.fn() }, 'x', null)).rejects.toThrow(/companyId/);
  });
});

describe('4. migration pendente', () => {
  test('42P01 → 503 MIGRATION_PENDENTE', async () => {
    const e = Object.assign(new Error('relation "sync_changes" does not exist'), { code: '42P01' });
    const db = { query: jest.fn().mockRejectedValue(e) };
    await expect(cur.lerMudancas(db, EMPRESA, null)).rejects.toMatchObject({
      statusCode: 503, details: { code: 'MIGRATION_PENDENTE' },
    });
  });

  test('outro erro passa adiante', async () => {
    const db = { query: jest.fn().mockRejectedValue(new Error('caiu')) };
    await expect(cur.lerMudancas(db, EMPRESA, null)).rejects.toThrow('caiu');
  });
});
