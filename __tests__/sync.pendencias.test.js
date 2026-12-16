// ============================================================
// AURA. — Para conferir (ap-34): regras puras e o caminho sem a migration 510
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn() }));

const db = require('../src/config/database');
const p = require('../src/services/sync/pendencias');

beforeEach(() => { db.query.mockReset(); p._limparCache(); });

test('regras: dono/admin marcam; Estoque marca; Vendas e Financeiro só veem; consulta e Caixa não veem', () => {
  expect(p.regras({ papel: 'owner' })).toEqual({ podeVer: true, podeConferir: true });
  expect(p.regras({ papel: 'admin' })).toEqual({ podeVer: true, podeConferir: true });
  expect(p.regras({ papel: 'employee', permissions: { estoque: true } })).toEqual({ podeVer: true, podeConferir: true });
  expect(p.regras({ papel: 'employee', permissions: '{"estoque":true,"estoque_consulta":true}' })).toEqual({ podeVer: false, podeConferir: false });
  expect(p.regras({ papel: 'employee', permissions: { estoque: true, estoque_consulta: true, vendas: true } })).toEqual({ podeVer: true, podeConferir: false });
  expect(p.regras({ papel: 'employee', permissions: { pdv: true } })).toEqual({ podeVer: false, podeConferir: false });
  expect(p.regras({ papel: 'employee', permissions: { vendas: true } })).toEqual({ podeVer: true, podeConferir: false });
  expect(p.regras({ papel: 'employee', permissions: { financeiro: true } })).toEqual({ podeVer: true, podeConferir: false });
  expect(p.regras({ papel: 'employee', permissions: {} })).toEqual({ podeVer: false, podeConferir: false });
  expect(p.regras({ papel: 'employee', permissions: null })).toEqual({ podeVer: false, podeConferir: false });
});

test('resumo da operação crua e pendências da linha (tipo desconhecido passa, lixo sai)', () => {
  expect(p.resumoDaOpCrua({ payload: { itens: [{ nome: 'Brinde', quantidade: '2' }], pagamentos: [{ value: 10.1 }, { value: 21.9 }] } }))
    .toEqual({ total: 32, itens: [{ nome: 'Brinde', product_id: null, quantidade: 2 }] });
  expect(p.resumoDaOpCrua(null)).toBeNull();
  expect(p.pendenciasDaLinha({ status: 'pendente', pendencias: [{ tipo: 'X_NOVO' }, null, { sem: 1 }] })).toEqual([{ tipo: 'X_NOVO' }]);
  expect(p.pendenciasDaLinha({ status: 'rejeitada', erro: { code: 'CUPOM_OFFLINE' } }))
    .toEqual([{ tipo: 'REJEITADA', code: 'CUPOM_OFFLINE', mensagem: null }]);
});

test('cursor: só aceita o formato do `proximo`', () => {
  expect(p.lerCursor('1765821840000000_0193A6F0-1111-4111-8111-111111111111'))
    .toEqual({ us: '1765821840000000', opId: '0193a6f0-1111-4111-8111-111111111111' });
  expect(p.lerCursor('2026-12-15T18:00:00Z')).toBeNull();
  expect(p.lerCursor("1_x' OR 1=1")).toBeNull();
});

test('sem a 510 (42703): lista tudo como aberto e o conferir responde 503', async () => {
  const semColuna = Object.assign(new Error('column "conferido_em" does not exist'), { code: '42703' });
  db.query.mockImplementation(async (sql) => {
    if (/o\.conferido_|SET conferido_em/.test(sql)) throw semColuna;
    if (/jsonb_array_elements/.test(sql)) return { rows: [{ tipo: 'ESTOQUE_NEGATIVO', n: 1 }] };
    if (/COUNT\(\*\)/.test(sql)) return { rows: [{ n: 1 }] };
    if (/DISTINCT d.id/.test(sql)) return { rows: [] };
    return { rows: [{ op_id: 'a', status: 'pendente', pendencias: [{ tipo: 'ESTOQUE_NEGATIVO' }], recebido_em: new Date(), cursor_us: '1' }] };
  });
  const r = await p.listar('c1');
  expect(r.pronto).toBe('sem_conferencia');
  expect(r.itens).toHaveLength(1);
  expect(r.itens[0].conferido_em).toBeNull();
  expect(r.abertas).toBe(1);
  expect((await p.listar('c1', { situacao: 'conferida' })).itens).toEqual([]);
  await expect(p.conferir('c1', '0193a6f0-1111-4111-8111-111111111111', 'u')).rejects.toMatchObject({ statusCode: 503 });
});

test('sem a 500 (42P01): lista vazia com pronto:false', async () => {
  db.query.mockRejectedValue(Object.assign(new Error('relation "sync_ops" does not exist'), { code: '42P01' }));
  expect(await p.listar('c1')).toMatchObject({ pronto: false, itens: [] });
  expect(await p.contarAbertas('c1')).toEqual({ pronto: false, abertas: 0 });
});
