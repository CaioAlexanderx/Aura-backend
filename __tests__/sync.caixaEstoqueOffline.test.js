// ============================================================
// AURA. — Caixa e estoque offline (ap-13b): leitura do payload, sem banco.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));

const { lerAbertura, lerMovimento, sessaoLocalDaOp } = require('../src/services/sync/caixaOffline');
const { lerEstoque, desencontroDeGrade } = require('../src/services/sync/estoqueOffline');
const push = require('../src/services/sync/push');

const P = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';

test('caixa.* e estoque.* não ficam mais parados na fila', () => {
  expect(push.TIPOS_FUTUROS).toEqual({});
});

test('sessao_local_id: payload ou envelope; os dois diferentes é payload torto', () => {
  expect(sessaoLocalDaOp({ sessao_local_id: 'a', payload: {} })).toEqual({ valor: 'a' });
  expect(sessaoLocalDaOp({ sessao_local_id: null, payload: { sessao_local_id: 'b' } })).toEqual({ valor: 'b' });
  expect(sessaoLocalDaOp({ sessao_local_id: 'a', payload: { sessao_local_id: 'b' } }).erro).toBeTruthy();
  expect(sessaoLocalDaOp({ payload: { sessao_local_id: 'x\u0000' } }).erro).toBeTruthy();
  expect(sessaoLocalDaOp({ payload: { sessao_local_id: 'x'.repeat(81) } }).erro).toBeTruthy();
});

test('caixa.abrir: troco torto abre com 0 e avisa; sem sessao_local_id é rejeitada', () => {
  expect(lerAbertura({ sessao_local_id: 'L', payload: { valor_inicial: 150.456, operador_id: P } }))
    .toEqual({ abertura: { local: 'L', troco: 150.46, operador: P }, pendencias: [] });
  const torto = lerAbertura({ sessao_local_id: 'L', payload: { valor_inicial: -5 } });
  expect(torto.abertura.troco).toBe(0);
  expect(torto.pendencias[0]).toMatchObject({ tipo: 'CAIXA_DADO_INVALIDO', campo: 'valor_inicial', valor: '-5' });
  expect(lerAbertura({ payload: { valor_inicial: 1 } })).toMatchObject({ status: 'rejeitada', erro: { code: 'PAYLOAD_INVALIDO' } });
  expect(lerAbertura({ sessao_local_id: 'L', payload: null }).status).toBe('rejeitada');
});

test('sangria/suprimento: valor positivo até 1 milhão; motivo limpo', () => {
  expect(lerMovimento({ sessao_local_id: 'L', payload: { valor: 10, motivo: ' a   b ' } }, 'sangria'))
    .toEqual({ movimento: { tipo: 'sangria', local: 'L', valor: 10, motivo: 'a b', chave: null } });
  for (const valor of [0, -1, '10', NaN, 1e7, 0.001]) {
    expect(lerMovimento({ payload: { valor } }, 'sangria').status).toBe('rejeitada');
  }
});

test('estoque.entrada: delta (ou quantidade) > 0', () => {
  expect(lerEstoque({ product_id: P, delta: 12, custo_unit: 8.5 }, 'entrada').item)
    .toMatchObject({ product_id: P, variant_id: null, delta: 12, custo: 8.5, atualizar_custo: true });
  expect(lerEstoque({ product_id: P, quantidade: 2 }, 'entrada').item.delta).toBe(2);
  expect(lerEstoque({ product_id: P, delta: -1 }, 'entrada').status).toBe('rejeitada');
  expect(lerEstoque({ product_id: 'x', delta: 1 }, 'entrada').status).toBe('rejeitada');
  expect(lerEstoque({ product_id: P, delta: 1, custo_unit: -1 }, 'entrada').status).toBe('rejeitada');
});

test('estoque.ajuste: delta com sinal, ou contado - saldo_visto', () => {
  expect(lerEstoque({ product_id: P, variant_id: V, delta: -3 }, 'ajuste').item).toMatchObject({ variant_id: V, delta: -3 });
  expect(lerEstoque({ product_id: P, contado: 3, saldo_visto: 5 }, 'ajuste').item.delta).toBe(-2);
  expect(lerEstoque({ product_id: P, contado: 3, saldo_visto: -2 }, 'ajuste').item.delta).toBe(5);
  expect(lerEstoque({ product_id: P }, 'ajuste').status).toBe('rejeitada');
  expect(lerEstoque({ product_id: P, contado: -1, saldo_visto: 0 }, 'ajuste').status).toBe('rejeitada');
});

test('grade: produto com grade sem variante, variante que não está ativa', () => {
  const item = { product_id: P, variant_id: null, nome: null, delta: 1 };
  expect(desencontroDeGrade(item, [{ id: V }], 'estoque.entrada')).toMatchObject({ tipo: 'GRADE_DIVERGENTE' });
  expect(desencontroDeGrade({ ...item, variant_id: V }, [], 'estoque.entrada')).toMatchObject({ tipo: 'VARIANTE_INATIVA' });
  expect(desencontroDeGrade({ ...item, variant_id: V }, [{ id: V }], 'estoque.entrada')).toBeNull();
  expect(desencontroDeGrade(item, [], 'estoque.entrada')).toBeNull();
});
