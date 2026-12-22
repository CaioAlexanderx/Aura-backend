// ============================================================
// AURA. -- Testes: PUT /companies/:id/profile e o regime tributario
// (F1-2 parte C, 21/12/2026)
//
//   1. tax_regime so aceita os valores do enum do banco (mei,
//      simples_nacional, lucro_presumido, lucro_real); o resto e 400
//   2. troca de CNPJ consulta a Receita de novo: resposta confiavel vale
//      mais que o tax_regime do corpo; sem ela fica o de hoje e a empresa
//      e marcada para conferir de novo
//   3. CPF (11 digitos) e CNPJ igual ao gravado nao consultam
//
// A consulta externa e o mock de tests/jest.setup.js (nunca a rede).
// ============================================================
const express = require('express');
const request = require('supertest');
const db = require('../../src/config/database');
const cnpjService = require('../../src/services/cnpj');

const LOJA = '08c05f0e-b75b-4c12-870e-d7fb65f1dca0';
const CNPJ_NOVO = '11222333000181';
const limpo = (s) => String(s || '').replace(/\s+/g, ' ').trim();

const companyRouter = require('../../src/routes/company');
const app = express();
app.use(express.json());
app.use('/companies/:id', companyRouter);

const receita = (regime, extra = {}) => ({
  cnpj_raw: CNPJ_NOVO, suggested_regime: regime, regime_fonte: 'receita', regime_confirmar: false,
  mei_optante: regime === 'mei', simples_optante: regime !== 'lucro_presumido', rf_fonte: 'cnpj.ws', ...extra,
});

// UPDATE companies devolve a linha com o que o SET gravou.
function despachar({ antes = { cnpj: '', tax_regime: 'simples_nacional', trade_name: 'Loja', legal_name: 'Loja' } } = {}) {
  db.query.mockImplementation(async (sql, params) => {
    const s = limpo(sql);
    if (s.startsWith('SELECT cnpj FROM companies WHERE id')) return { rows: [{ cnpj: antes.cnpj }] };
    if (/^UPDATE companies SET (?!regime_reconferir_desde)/.test(s)) {
      const linha = { id: LOJA, ...antes };
      for (const m of s.matchAll(/(\w+) = \$(\d+)/g)) linha[m[1]] = params[Number(m[2]) - 1];
      return { rows: [linha] };
    }
    return { rows: [] };
  });
}
const sqls = () => db.query.mock.calls.map(([s, p]) => ({ s: limpo(s), p }));
const updateDaEmpresa = () => sqls().find((q) => /^UPDATE companies SET (?!regime_reconferir_desde)/.test(q.s));
const regimeGravado = () => {
  const u = updateDaEmpresa();
  const m = u && u.s.match(/tax_regime = \$(\d+)/);
  return m ? u.p[Number(m[1]) - 1] : undefined;
};
const marcou = () => sqls().some((q) => /SET regime_reconferir_desde = COALESCE/.test(q.s));
const limpou = () => sqls().some((q) => /SET regime_reconferir_desde = NULL/.test(q.s));

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('PUT /profile -- tax_regime so com os valores do banco', () => {
  test.each(['simples', 'pessoa_fisica', 'MEI', '', null, 'qualquer'])('%p -> 400 sem gravar', async (valor) => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: valor });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TAX_REGIME_INVALID');
    expect(res.body.error).toMatch(/Regime tributário inválido/);
    expect(updateDaEmpresa()).toBeUndefined();
  });

  test('aceita mei', async () => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: 'mei' });
    expect(res.status).toBe(200);
    expect(regimeGravado()).toBe('mei');
    expect(res.body.tax_regime).toBe('mei');
    // escolha da lojista: tira a marca de conferir na Receita
    expect(limpou()).toBe(true);
    expect(cnpjService.lookupCNPJ).not.toHaveBeenCalled();
  });

  test.each(['simples_nacional', 'lucro_presumido', 'lucro_real'])('aceita %s', async (valor) => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: valor });
    expect(res.status).toBe(200);
    expect(regimeGravado()).toBe(valor);
  });
});

describe('PUT /profile -- troca de CNPJ consulta a Receita de novo', () => {
  test('MEI na Receita vale mais que o regime do corpo', async () => {
    despachar({ antes: { cnpj: '', tax_regime: 'simples_nacional' } });
    cnpjService.lookupCNPJ.mockResolvedValueOnce(receita('mei'));
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO, tax_regime: 'simples_nacional' });
    expect(res.status).toBe(200);
    expect(cnpjService.lookupCNPJ).toHaveBeenCalledTimes(1);
    expect(cnpjService.lookupCNPJ.mock.calls[0][0]).toBe(CNPJ_NOVO);
    expect(regimeGravado()).toBe('mei');
    expect(res.body).toMatchObject({ tax_regime: 'mei', regime_pela_receita: true });
    expect(marcou()).toBe(false);
    expect(limpou()).toBe(true);
  });

  test('sem tax_regime no corpo: o regime da Receita entra no UPDATE', async () => {
    despachar({ antes: { cnpj: '99888777000166', tax_regime: 'mei' } });
    cnpjService.lookupCNPJ.mockResolvedValueOnce(receita('simples_nacional'));
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO });
    expect(res.status).toBe(200);
    expect(regimeGravado()).toBe('simples_nacional');
  });

  test('consulta falhou: fica o regime do corpo, salva e marca para conferir de novo', async () => {
    despachar({ antes: { cnpj: '', tax_regime: 'simples_nacional' } });
    cnpjService.lookupCNPJ.mockRejectedValueOnce(Object.assign(new Error('Nao conseguimos consultar a Receita agora.'), { status: 503 }));
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO, tax_regime: 'lucro_presumido' });
    expect(res.status).toBe(200);
    expect(regimeGravado()).toBe('lucro_presumido');
    expect(res.body.regime_pela_receita).toBe(false);
    expect(marcou()).toBe(true);
  });

  test('consulta falhou e o corpo nao traz regime: o gravado nao muda', async () => {
    despachar({ antes: { cnpj: '', tax_regime: 'simples_nacional' } });
    cnpjService.lookupCNPJ.mockRejectedValueOnce(new Error('CNPJ lookup timeout'));
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO });
    expect(res.status).toBe(200);
    expect(regimeGravado()).toBeUndefined();
    expect(marcou()).toBe(true);
  });

  test('CNPJ igual ao gravado: nao consulta', async () => {
    despachar({ antes: { cnpj: CNPJ_NOVO, tax_regime: 'mei' } });
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO, trade_name: 'Outra' });
    expect(res.status).toBe(200);
    expect(cnpjService.lookupCNPJ).not.toHaveBeenCalled();
    expect(res.body.regime_pela_receita).toBeUndefined();
  });

  test('CPF (11 digitos) no campo: nao consulta', async () => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: '52998224725' });
    expect(res.status).toBe(200);
    expect(cnpjService.lookupCNPJ).not.toHaveBeenCalled();
    expect(marcou()).toBe(false);
  });
});
