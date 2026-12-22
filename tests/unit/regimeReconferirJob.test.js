// ============================================================
// AURA. -- Testes: conferência diária do regime pendente (F1-2 parte C)
//   1. o job está registrado no boot (src/server.js)
//   2. às 05h BRT chama reconferirRegimesPendentes com limite 10, uma vez
//      por dia; fora da hora e com o kill switch não chama
// ============================================================
const fs = require('fs');
const path = require('path');

jest.mock('../../src/services/regimeReconferir', () => ({
  reconferirRegimesPendentes: jest.fn(async () => ({
    disponivel: true, vistas: 1, corrigidas: 1, confirmadas: 0, pendentes: 0, desistidas: 0, erros: 0,
  })),
}));
const { reconferirRegimesPendentes } = require('../../src/services/regimeReconferir');
const job = require('../../src/jobs/regimeReconferirJob');

// 05h10 BRT = 08h10 UTC
const AS_5H_BRT = Date.UTC(2026, 11, 22, 8, 10);

beforeEach(() => {
  job._resetForTests();
  reconferirRegimesPendentes.mockClear();
  delete process.env.REGIME_RECONFERIR_ENABLED;
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('o boot registra o job', () => {
  const server = fs.readFileSync(path.join(__dirname, '../../src/server.js'), 'utf8');
  expect(server).toMatch(/const \{ initRegimeReconferirJob \} = require\('\.\/jobs\/regimeReconferirJob'\);\s*\n\s*initRegimeReconferirJob\(\);/);
});

test('05h BRT: chama reconferirRegimesPendentes com limite 10, uma vez por dia', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(AS_5H_BRT);
  await job.tick();
  await job.tick();
  expect(reconferirRegimesPendentes).toHaveBeenCalledTimes(1);
  expect(reconferirRegimesPendentes.mock.calls[0][0]).toMatchObject({ limite: 10 });
  expect(reconferirRegimesPendentes.mock.calls[0][0].db).toBeDefined();
  expect(job.LIMITE).toBe(10);
});

test('fora das 05h BRT nao chama', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(AS_5H_BRT + 2 * 3600000);
  await job.tick();
  expect(reconferirRegimesPendentes).not.toHaveBeenCalled();
});

test('kill switch REGIME_RECONFERIR_ENABLED=false nao chama', async () => {
  process.env.REGIME_RECONFERIR_ENABLED = 'false';
  jest.spyOn(Date, 'now').mockReturnValue(AS_5H_BRT);
  await job.tick();
  expect(reconferirRegimesPendentes).not.toHaveBeenCalled();
});

test('falhou: tenta de novo no minuto seguinte da mesma hora', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  reconferirRegimesPendentes.mockRejectedValueOnce(new Error('banco fora'));
  jest.spyOn(Date, 'now').mockReturnValue(AS_5H_BRT);
  await job.tick();
  await job.tick();
  expect(reconferirRegimesPendentes).toHaveBeenCalledTimes(2);
});
