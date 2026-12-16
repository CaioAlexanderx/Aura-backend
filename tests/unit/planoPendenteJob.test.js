// E3 — job da troca de plano pendente: kill switch e uma volta por vez.
'use strict';

jest.mock('../../src/services/planoPendente', () => ({
  manutencao: jest.fn(async () => ({ expiradas: 0, pagasSemWebhook: 0, mortasEncerradas: 0, antigasCanceladas: 0, falhas: 0 })),
}));

const planoPendente = require('../../src/services/planoPendente');
const job = require('../../src/jobs/planoPendenteJob');

beforeEach(() => {
  jest.clearAllMocks();
  job._resetForTests();
  delete process.env.PLANO_PENDENTE_JOB_ENABLED;
});

test('nasce ligado; PLANO_PENDENTE_JOB_ENABLED=false desliga', async () => {
  expect(job.ligado({})).toBe(true);
  expect(job.ligado({ PLANO_PENDENTE_JOB_ENABLED: 'false' })).toBe(false);
  expect(job.ligado({ PLANO_PENDENTE_JOB_ENABLED: '0' })).toBe(false);
  process.env.PLANO_PENDENTE_JOB_ENABLED = 'false';
  expect(await job.runOnce()).toBeNull();
  expect(planoPendente.manutencao).not.toHaveBeenCalled();
});

test('uma volta chama a manutencao e devolve o resumo', async () => {
  const r = await job.runOnce(new Date('2026-11-29T12:00:00Z'));
  expect(planoPendente.manutencao).toHaveBeenCalledTimes(1);
  expect(r).toMatchObject({ falhas: 0 });
});

test('volta que quebra nao derruba o processo', async () => {
  planoPendente.manutencao.mockRejectedValueOnce(new Error('caiu'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(await job.runOnce()).toBeNull();
  jest.restoreAllMocks();
});
