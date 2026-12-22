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
    if (s.startsWith('SELECT cnpj, tax_regime FROM companies WHERE id')) return { rows: [{ cnpj: antes.cnpj, tax_regime: antes.tax_regime }] };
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
const auditorias = () => sqls().filter((q) => /^INSERT INTO audit_log/.test(q.s))
  .map((q) => ({ action: q.p[2], metadata: JSON.parse(q.p[4]) }));
const limpou = () => sqls().some((q) => /SET regime_reconferir_desde = NULL/.test(q.s));

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('PUT /profile -- tax_regime so com os valores do banco', () => {
  test.each(['simples', 'pessoa_fisica', 'MEI', 'qualquer', 7])('%p -> 400 sem gravar', async (valor) => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: valor });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TAX_REGIME_INVALID');
    expect(res.body.error).toMatch(/Regime tributário inválido/);
    expect(updateDaEmpresa()).toBeUndefined();
  });

  // Revisao fiscal (21/12): nulo, vazio ou so espacos e ignorado, como antes.
  test('tax_regime "" com outro campo valido: o outro campo e salvo, 200', async () => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: '', trade_name: 'Loja Nova' });
    expect(res.status).toBe(200);
    const u = updateDaEmpresa();
    expect(u.s).toMatch(/trade_name = \$/);
    expect(u.s).not.toMatch(/tax_regime = \$/);
    expect(res.body.trade_name).toBe('Loja Nova');
    expect(limpou()).toBe(false);
  });

  test('tax_regime "   " (so espacos) com outro campo: ignorado, 200', async () => {
    despachar();
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: '   ', phone: '11987654321' });
    expect(res.status).toBe(200);
    expect(updateDaEmpresa().s).not.toMatch(/tax_regime = \$/);
  });

  test('so tax_regime null: a mesma resposta de quando nenhum campo vem', async () => {
    despachar();
    const vazio = await request(app).put(`/companies/${LOJA}/profile`).send({});
    const soNulo = await request(app).put(`/companies/${LOJA}/profile`).send({ tax_regime: null });
    expect(soNulo.status).toBe(vazio.status);
    expect(soNulo.body).toEqual(vazio.body);
    expect(soNulo.status).toBe(400);
    expect(soNulo.body).toEqual({ error: 'Nenhum campo para atualizar' });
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
    // a Receita mudou o regime gravado: auditoria com de, para e origem
    expect(auditorias()).toEqual([{ action: 'tax_regime.changed',
      metadata: { de: 'simples_nacional', para: 'mei', origem: 'receita_troca_cnpj' } }]);
  });

  test('Receita confirma o regime gravado: sem auditoria', async () => {
    despachar({ antes: { cnpj: '', tax_regime: 'mei' } });
    cnpjService.lookupCNPJ.mockResolvedValueOnce(receita('mei'));
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO });
    expect(res.status).toBe(200);
    expect(auditorias()).toEqual([]);
  });

  test('loja em Lucro Real troca de CNPJ sem tax_regime e a Receita diz fora do Simples: continua lucro_real', async () => {
    despachar({ antes: { cnpj: '99888777000166', tax_regime: 'lucro_real' } });
    cnpjService.lookupCNPJ.mockResolvedValueOnce(receita('lucro_presumido', { regime_confirmar: true, simples_optante: false }));
    const res = await request(app).put(`/companies/${LOJA}/profile`).send({ cnpj: CNPJ_NOVO });
    expect(res.status).toBe(200);
    const g = regimeGravado();
    expect(g === undefined || g === 'lucro_real').toBe(true);
    expect(res.body.tax_regime).toBe('lucro_real');
    expect(res.body.regime_pela_receita).toBe(true);
    expect(auditorias()).toEqual([]);
    expect(marcou()).toBe(false);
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
    expect(auditorias()).toEqual([]);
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
