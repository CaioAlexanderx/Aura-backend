// ============================================================
// AURA. -- Testes: services/regimeReconferir (F1-2 parte C, 21/12/2026)
// A segunda tentativa de consultar o regime na Receita para as empresas
// marcadas no cadastro ou na troca de CNPJ. Lookup sempre falso (sem rede).
// ============================================================
const svc = require('../../src/services/regimeReconferir');

const CNPJ = '11222333000181';
const limpo = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const receita = (regime, extra = {}) => ({
  cnpj_raw: CNPJ, suggested_regime: regime, regime_fonte: 'receita', regime_confirmar: false, ...extra,
});

function bancoCom(empresas) {
  const estado = { empresas: empresas.map((e) => ({ ...e })) };
  const query = jest.fn(async (sql, params) => {
    const s = limpo(sql);
    if (s.startsWith('SELECT c.id, c.cnpj, c.tax_regime, c.regime_reconferir_desde FROM companies c')) {
      return { rows: estado.empresas.filter((e) => e.regime_reconferir_desde).map((e) => ({ ...e })) };
    }
    if (s.startsWith('UPDATE companies c SET tax_regime = $2::tax_regime, regime_reconferir_desde = NULL')) {
      const e = estado.empresas.find((x) => x.id === params[0] && x.regime_reconferir_desde);
      if (!e) return { rows: [] };
      e.tax_regime = params[1]; e.regime_reconferir_desde = null;
      return { rows: [{ id: e.id }] };
    }
    if (s.startsWith('UPDATE companies SET regime_reconferir_desde = NULL')) {
      const e = estado.empresas.find((x) => x.id === params[0]);
      if (e) e.regime_reconferir_desde = null;
      return { rows: [] };
    }
    return { rows: [] };
  });
  return { query, estado };
}

beforeEach(() => {
  svc._esquecerColunaAusente();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('reconferirRegimesPendentes', () => {
  test('empresa marcada e a Receita agora responde: grava o regime dela e tira a marca', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date() }]);
    const lookup = jest.fn(async () => receita('mei'));
    const auditar = jest.fn(async () => {});
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup, auditar });
    expect(lookup).toHaveBeenCalledWith(CNPJ, null);
    expect(db.estado.empresas[0]).toMatchObject({ tax_regime: 'mei', regime_reconferir_desde: null });
    expect(resumo).toMatchObject({ disponivel: true, vistas: 1, corrigidas: 1, pendentes: 0 });
    expect(auditar).toHaveBeenCalledWith(null, 'c1', 'tax_regime.changed', expect.any(String),
      { de: 'simples_nacional', para: 'mei', origem: 'receita_reconferida' });
  });

  test('Receita confirma o regime gravado: tira a marca sem auditoria', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date() }]);
    const auditar = jest.fn(async () => {});
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup: async () => receita('simples_nacional'), auditar });
    expect(resumo.confirmadas).toBe(1);
    expect(db.estado.empresas[0].regime_reconferir_desde).toBeNull();
    expect(auditar).not.toHaveBeenCalled();
  });

  test('fora do Simples e a loja escolheu Lucro Real: fica Lucro Real (a Receita nao distingue)', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'lucro_real', regime_reconferir_desde: new Date() }]);
    await svc.reconferirRegimesPendentes({ db, lookup: async () => receita('lucro_presumido', { regime_confirmar: true }), auditar: jest.fn() });
    expect(db.estado.empresas[0]).toMatchObject({ tax_regime: 'lucro_real', regime_reconferir_desde: null });
  });

  test('Receita ainda fora do ar: nada muda e a marca fica', async () => {
    const desde = new Date();
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: desde }]);
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup: async () => { throw new Error('CNPJ lookup timeout'); }, auditar: jest.fn() });
    expect(resumo).toMatchObject({ pendentes: 1, corrigidas: 0 });
    expect(db.estado.empresas[0]).toMatchObject({ tax_regime: 'simples_nacional', regime_reconferir_desde: desde });
  });

  test('Receita ainda sem o dado do Simples/MEI (estimado): a marca fica', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date() }]);
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup: async () => receita('simples_nacional', { regime_fonte: 'estimado' }), auditar: jest.fn() });
    expect(resumo.pendentes).toBe(1);
  });

  test('marca com mais de 30 dias sem resposta: desiste e tira a marca', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date(Date.now() - 31 * 86400000) }]);
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup: async () => { throw new Error('fora'); }, auditar: jest.fn() });
    expect(resumo.desistidas).toBe(1);
    expect(db.estado.empresas[0].regime_reconferir_desde).toBeNull();
  });

  test('a consulta respeita o prazo', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date() }]);
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup: () => new Promise(() => {}), prazoMs: 20, auditar: jest.fn() });
    expect(resumo.pendentes).toBe(1);
  });

  test('sem a coluna (migration 529 ainda nao aplicada): { disponivel: false }, sem lancar', async () => {
    const db = { query: jest.fn(async () => { throw Object.assign(new Error('column does not exist'), { code: '42703' }); }) };
    const resumo = await svc.reconferirRegimesPendentes({ db, lookup: jest.fn() });
    expect(resumo.disponivel).toBe(false);
  });

  test('empresa com nota autorizada ou cancelada fica de fora (SELECT e UPDATE)', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date() }]);
    await svc.reconferirRegimesPendentes({ db, lookup: async () => receita('mei'), auditar: jest.fn() });
    const sel = db.query.mock.calls[0];
    const upd = db.query.mock.calls.find((c) => /SET tax_regime/.test(c[0]));
    for (const [sql, params, p] of [[sel[0], sel[1], '$2'], [upd[0], upd[1], '$3']]) {
      expect(limpo(sql)).toContain(`NOT EXISTS (SELECT 1 FROM nfce_emissions e WHERE e.company_id = c.id AND lower(btrim(COALESCE(e.status, ''))) = ANY(${p}::text[]))`);
      expect(limpo(sql)).toContain(`NOT EXISTS (SELECT 1 FROM nfse n WHERE n.company_id = c.id AND lower(btrim(COALESCE(n.status, ''))) = ANY(${p}::text[]))`);
      expect(params[Number(p.slice(1)) - 1]).toBe(svc.STATUS_DE_NOTA_QUE_SAIU);
    }
    const { STATUS_GRUPOS } = require('../../src/services/relatorioNotas');
    expect(svc.STATUS_DE_NOTA_QUE_SAIU).toEqual([...STATUS_GRUPOS.autorizada, ...STATUS_GRUPOS.cancelada]);
    expect(svc.STATUS_DE_NOTA_QUE_SAIU).toEqual(expect.arrayContaining(['autorizada', 'autorizado', 'emitida', 'cancelada']));
  });

  test('o log nao leva o CNPJ', async () => {
    const db = bancoCom([{ id: 'c1', cnpj: CNPJ, tax_regime: 'simples_nacional', regime_reconferir_desde: new Date() }]);
    await svc.reconferirRegimesPendentes({ db, lookup: async () => receita('mei'), auditar: jest.fn() });
    const linhas = [...console.log.mock.calls, ...console.warn.mock.calls].map((c) => c.join(' '));
    expect(linhas.join('\n')).not.toContain(CNPJ);
  });
});

describe('precisaReconferir / marcar / limpar', () => {
  test('so com CNPJ de 14 digitos e sem resposta confiavel', () => {
    expect(svc.precisaReconferir({ origem: 'padrao', conferido: false }, CNPJ)).toBe(true);
    expect(svc.precisaReconferir({ origem: 'corpo', conferido: false }, CNPJ)).toBe(true);
    expect(svc.precisaReconferir({ origem: 'receita', conferido: true }, CNPJ)).toBe(false);
    expect(svc.precisaReconferir({ origem: 'cpf', conferido: false }, null)).toBe(false);
    expect(svc.precisaReconferir({ origem: 'padrao', conferido: false }, '52998224725')).toBe(false);
    expect(svc.precisaReconferir(null, CNPJ)).toBe(false);
  });

  test('sem a coluna, marcar e limpar nao lancam', async () => {
    const db = { query: jest.fn(async () => { throw Object.assign(new Error('x'), { code: '42703' }); }) };
    await expect(svc.marcarParaReconferir(db, 'c1')).resolves.toBe(false);
    await expect(svc.limparMarca(db, 'c1')).resolves.toBe(false);
    expect(db.query).toHaveBeenCalledTimes(1); // a segunda ja sabe que a coluna nao existe
  });
});
