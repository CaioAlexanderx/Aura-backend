// ============================================================
// AURA. — Cliente criada offline (ap-13a): regras puras e sem migration
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const db = require('../src/config/database');
const c = require('../src/services/sync/clienteOffline');

const L = '0193a6e9-0000-7000-8000-000000000001';
const base = (extra) => c.lerCliente({ customer_local_id: L, nome: 'Maria Souza', ...extra }).cliente;

describe('lerCliente', () => {
  test('sem id local ou payload torto: rejeitada', () => {
    expect(c.lerCliente(null)).toMatchObject({ status: 'rejeitada', erro: { code: 'PAYLOAD_INVALIDO' } });
    expect(c.lerCliente({ nome: 'X' })).toMatchObject({ status: 'rejeitada', erro: { campo: 'customer_local_id' } });
    expect(c.lerCliente({ customer_local_id: 'cli-1', nome: 'X' })).toMatchObject({ status: 'rejeitada' });
  });

  test('normaliza; dado torto vira pendência, nunca recusa', () => {
    const r = c.lerCliente({ customer_local_id: L.toUpperCase(), nome: ' Ana ', telefone: '+55 11 99999-0000', cpf: '529.982.247-25', email: ' A@B.COM ', nascimento: '1990-02-30' });
    expect(r.cliente).toMatchObject({ local_id: L, nome: 'Ana', telefone: '11999990000', telefone_e164: '5511999990000', doc: '52998224725', email: 'a@b.com', nascimento: null });
    expect(r.pendencias).toEqual([expect.objectContaining({ tipo: 'CLIENTE_DADO_INVALIDO', campo: 'nascimento', valor: '1990-02-30' })]);
    const torta = c.lerCliente({ customer_local_id: L, nome: null, cpf: '111', email: 'x', telefone: { a: 1 } });
    expect(torta.cliente).toMatchObject({ nome: 'Cliente sem nome', semNome: true, doc: null, email: null, telefone: null });
    expect(torta.pendencias.map((p) => p.campo)).toEqual(['nome', 'telefone', 'cpf', 'email']);
  });
});

describe('decidir', () => {
  const cand = (x) => ({ id: x.id || 'c1', name: 'Maria', phone_e164: null, email: null, cpf_cnpj: null, ...x });

  test('mesmo CPF/CNPJ junta, mesmo com nome diferente e documento formatado', () => {
    const r = c.decidir(base({ cpf: '52998224725', nome: 'Joana' }), [cand({ cpf_cnpj: '529.982.247-25' })]);
    expect(r).toMatchObject({ juntar: { id: 'c1' }, criterio: 'cpf_cnpj' });
  });

  test('telefone igual: só junta com o mesmo primeiro nome e sem documento em conflito', () => {
    const cli = base({ telefone: '11999990000' });
    expect(c.decidir(cli, [cand({ name: 'maría', phone_e164: '5511999990000' })])).toMatchObject({ juntar: { id: 'c1' }, criterio: 'telefone' });
    expect(c.decidir(cli, [cand({ name: 'Joana', phone_e164: '5511999990000' })])).toMatchObject({ parecido: { id: 'c1' }, criterio: 'telefone' });
    const comCpf = base({ telefone: '11999990000', cpf: '52998224725' });
    expect(c.decidir(comCpf, [cand({ phone_e164: '5511999990000', cpf_cnpj: '11144477735' })])).toMatchObject({ parecido: { id: 'c1' } });
    // Sem nome no aparelho: não junta por telefone.
    const semNome = c.lerCliente({ customer_local_id: L, telefone: '11999990000' }).cliente;
    expect(c.decidir(semNome, [cand({ phone_e164: '5511999990000' })])).toMatchObject({ parecido: { id: 'c1' } });
  });

  test('e-mail igual junta; nada igual: cria', () => {
    expect(c.decidir(base({ email: 'm@x.com' }), [cand({ email: ' M@X.com ' })])).toMatchObject({ criterio: 'email' });
    expect(c.decidir(base({}), [])).toEqual({});
  });

  test('diferenças e campos completados', () => {
    const r = c.compararComServidor(base({ telefone: '11999990000', email: 'n@x.com', nascimento: '1990-01-02' }),
      { name: 'MARIA  SOUZA', phone: '(11) 99999-0000', email: null, birth_date: '1990-01-03', cpf_cnpj: null });
    expect(r).toEqual({
      diferencas: [{ campo: 'nascimento', aparelho: '1990-01-02', servidor: '1990-01-03' }],
      completar: { email: 'n@x.com' },
    });
  });
});

describe('sem a migration 509', () => {
  beforeEach(() => { c._resetarParaTeste(); db.query.mockReset(); db.connect.mockReset(); });

  test('cliente.criar fica na fila (adiar), sem abrir transação', async () => {
    db.query.mockResolvedValue({ rows: [{ ok: false }] });
    const r = await c.aplicar({ companyId: 'x', aparelho: { id: 'dev' } }, { payload: { customer_local_id: L, nome: 'A' } }, { registrar: jest.fn() });
    expect(r).toMatchObject({ status: 'adiar', erro: { code: 'CLIENTE_OFFLINE_NAO_PRONTO' } });
    expect(db.connect).not.toHaveBeenCalled();
    expect(await c.clienteDoIdLocal('x', L)).toBeUndefined();
  });
});
