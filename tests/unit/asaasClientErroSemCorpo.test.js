// E3 — erro da Asaas sem corpo (404 do DELETE, 5xx do gateway) carrega o status:
// o cancelamento da assinatura antiga depende de saber que 404 = ja nao existe.
'use strict';

describe('asaasClient: erro sem corpo', () => {
  const fetchReal = global.fetch;
  let asaas;
  beforeAll(() => {
    process.env.ASAAS_API_KEY = process.env.ASAAS_API_KEY || 'chave-de-teste';
    jest.isolateModules(() => { ({ asaas } = jest.requireActual('../../src/services/asaasClient')); });
  });
  afterEach(() => { global.fetch = fetchReal; });
  const resposta = (status) => { global.fetch = jest.fn(async () => new Response(null, { status })); };

  test.each([404, 502])('%i sem corpo: erro com asaasStatus, nao SyntaxError', async (status) => {
    resposta(status);
    const err = await asaas('DELETE', '/subscriptions/sub_x').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).not.toBe('SyntaxError');
    expect(err.asaasStatus).toBe(status);
    expect(err.message).toBe('Asaas error ' + status);
  });

  test('404 sem corpo conta como assinatura que ja nao existe', async () => {
    const { jaNaoExiste } = require('../../src/services/planoPendente');
    resposta(404);
    const err = await asaas('DELETE', '/subscriptions/sub_x').catch((e) => e);
    expect(jaNaoExiste(err)).toBe(true);
  });

  test('erro com corpo segue igual', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ errors: [{ code: 'x', description: 'Recusado' }] }), { status: 400 }));
    const err = await asaas('POST', '/payments', {}).catch((e) => e);
    expect(err).toMatchObject({ message: 'Recusado', asaasStatus: 400, asaasCode: 'x' });
  });
});
