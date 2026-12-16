// ============================================================
// AURA. — Saúde de cada aparelho (ap-15) — sem banco
//
//   1. fila: só inteiro >= 0; o resto vira null (campo opcional)
//   2. resumo do lote por status
//   3. sem a migration 508 (42703): não lança, não pergunta de novo por 1 min
//   4. erro qualquer no registro não sobe (a sync não pode travar)
//   5. lista sem a 508: contagens de sync_ops seguem; sem a 500 também não quebra
// ============================================================
'use strict';

const db = require('../src/config/database');
const saude = require('../src/services/sync/saudeAparelhos');

const EMP = '11111111-1111-4111-8111-111111111111';
const DEV = 'dev_01JSAAAAAAAAAAAAAAAAAAAAAA';
const erro = (code) => Object.assign(new Error('x'), { code });

beforeEach(() => { db.query.mockReset(); saude._resetarParaTeste(); });

test('1. fila', () => {
  expect(saude.lerFila(3)).toBe(3);
  expect(saude.lerFila('12')).toBe(12);
  expect(saude.lerFila(0)).toBe(0);
  for (const v of [undefined, null, '', -1, 1.5, 'abc', '1e3x', {}]) expect(saude.lerFila(v)).toBeNull();
  expect(saude.lerFila(10 ** 9)).toBe(1_000_000);
});

test('1b. fila_desde: só com fila > 0, data válida e não muito no futuro', () => {
  expect(saude.lerFilaDesde('2026-12-15T09:00:00-03:00', 2).toISOString()).toBe('2026-12-15T12:00:00.000Z');
  expect(saude.lerFilaDesde('2026-12-15T09:00:00-03:00', 0)).toBeNull();
  expect(saude.lerFilaDesde('ontem', 2)).toBeNull();
  expect(saude.lerFilaDesde(new Date(Date.now() + 3 * 86400000).toISOString(), 2)).toBeNull();
});

test('2. resumo do lote', () => {
  expect(saude.resumoDoLote([{ status: 'aplicada' }, { status: 'adiar' }, { status: 'adiar' }, { status: 'estranho' }, null]))
    .toEqual({ aplicada: 1, repetida: 0, pendente: 0, rejeitada: 0, adiar: 2 });
  expect(saude.resumoDoLote(undefined)).toEqual({ aplicada: 0, repetida: 0, pendente: 0, rejeitada: 0, adiar: 0 });
});

test('3. sem a 508: não lança e não pergunta de novo', async () => {
  db.query.mockRejectedValueOnce(erro('42703'));
  expect(await saude.registrarContato({ companyId: EMP, deviceId: DEV, tipo: 'push', fila: 1 })).toBe(false);
  expect(await saude.registrarContato({ companyId: EMP, deviceId: DEV, tipo: 'pull', fila: 1 })).toBe(false);
  expect(db.query).toHaveBeenCalledTimes(1);
});

test('4. outro erro do banco não sobe', async () => {
  const aviso = jest.spyOn(console, 'warn').mockImplementation(() => {});
  db.query.mockRejectedValueOnce(new Error('conexão caiu'));
  await expect(saude.registrarContato({ companyId: EMP, deviceId: DEV, tipo: 'erro', erroCode: 'SEQ_GAP' })).resolves.toBe(false);
  expect(aviso).toHaveBeenCalled();
  aviso.mockRestore();
  // Tipo desconhecido ou sem aparelho: nem consulta.
  expect(await saude.registrarContato({ companyId: EMP, deviceId: DEV, tipo: 'outro' })).toBe(false);
  expect(await saude.registrarContato({ companyId: EMP, deviceId: null, tipo: 'push' })).toBe(false);
  expect(db.query).toHaveBeenCalledTimes(1);
});

test('5. lista sem a 508 e sem a 500', async () => {
  db.query
    .mockRejectedValueOnce(erro('42703'))
    .mockResolvedValueOnce({ rows: [{ device_id: DEV, aplicadas: '3', pendentes: '1', rejeitadas: '0', pendentes_7d: '1', rejeitadas_7d: '0', ultima_em: null }] });
  const m = await saude.saudeDosAparelhos(EMP);
  expect(m.get(DEV).operacoes).toMatchObject({ aplicadas: 3, pendentes: 1 });
  expect(m.get(DEV).fila_reportada).toBeNull();

  saude._resetarParaTeste();
  db.query.mockReset();
  db.query.mockRejectedValueOnce(erro('42703')).mockRejectedValueOnce(erro('42P01'));
  expect((await saude.saudeDosAparelhos(EMP)).size).toBe(0);
  // Cache: as duas partes esperam 1 min antes de perguntar de novo.
  expect((await saude.saudeDosAparelhos(EMP)).size).toBe(0);
  expect(db.query).toHaveBeenCalledTimes(2);
  expect(saude.saudeVazia().operacoes.pendentes).toBe(0);
});
