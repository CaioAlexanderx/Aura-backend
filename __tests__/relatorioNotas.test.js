// ============================================================
// AURA. — Relatório de notas fiscais: filtros, status, janela de datas e
// resumo (18/12/2026). Banco de mentira (regex no SQL). Dados fictícios.
// ============================================================
'use strict';

const db = require('../src/config/database');
const rel = require('../src/services/relatorioNotas');

const CID = '0f0f0f0f-1111-4222-8333-444444444444';

function nota(over = {}) {
  return {
    id: over.id || `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`,
    tipo: 'nfce', numero: '10', serie: '1', chave: null, protocolo: null, codigo_verificacao: null,
    status_original: 'autorizada', grupo: undefined, data: '2026-12-05T15:00:00.000Z',
    destinatario_nome: '', destinatario_doc: '', valor: '10.00', iss: null, iss_retido: null, provider: null,
    tem_xml_guardado: true, tem_protocolo: true, tem_xml_url: false,
    ...over,
  };
}

function banco({ emissoes = [], nfse = [] } = {}) {
  db.query.mockReset();
  db.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (/FROM nfce_emissions e/.test(s)) return { rows: emissoes };
    if (/FROM nfse n/.test(s)) return { rows: nfse };
    return { rows: [] };
  });
}

describe('lerFiltros', () => {
  test('padrões: os três tipos, os quatro status, pdf', () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' });
    expect(f.tipos).toEqual(['nfce', 'nfe', 'nfse']);
    expect(f.status).toEqual(['autorizada', 'cancelada', 'rejeitada', 'pendente']);
    expect(f.formato).toBe('pdf');
  });

  test('listas por vírgula ou repetidas, sem caixa e sem repetição, em ordem canônica', () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', tipos: ['NFSE,nfce', 'nfce'], status: 'cancelada, autorizada', formato: 'XML' });
    expect(f.tipos).toEqual(['nfce', 'nfse']);
    expect(f.status).toEqual(['autorizada', 'cancelada']);
    expect(f.formato).toBe('xml');
  });

  test('janela em Brasília: de 00:00 a 23:59:59.999 (-03:00), inclusive', () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' });
    expect(f.inicio).toBe('2026-12-01T00:00:00.000-03:00');
    expect(f.fim).toBe('2026-12-31T23:59:59.999-03:00');
    expect(new Date(f.inicio).toISOString()).toBe('2026-12-01T03:00:00.000Z');
    expect(new Date(f.fim).toISOString()).toBe('2027-01-01T02:59:59.999Z');
  });

  test.each([
    [{}, 'PERIODO_INVALIDO'],
    [{ de: '2026-12-01' }, 'PERIODO_INVALIDO'],
    [{ de: '01/12/2026', ate: '2026-12-31' }, 'PERIODO_INVALIDO'],
    [{ de: '2026-02-30', ate: '2026-03-01' }, 'PERIODO_INVALIDO'],
    [{ de: '2026-12-31', ate: '2026-12-01' }, 'PERIODO_INVALIDO'],
    [{ de: '2026-01-01', ate: '2027-01-02' }, 'PERIODO_INVALIDO'], // 367 dias
    [{ de: '2026-12-01', ate: '2026-12-31', tipos: 'nfce,cte' }, 'FILTRO_INVALIDO'],
    [{ de: '2026-12-01', ate: '2026-12-31', status: 'aprovada' }, 'FILTRO_INVALIDO'],
  ])('%j → 400 %s', (q, code) => {
    try {
      rel.lerFiltros(q);
      throw new Error('devia falhar');
    } catch (e) {
      expect(e).toBeInstanceOf(rel.RelatorioErro);
      expect(e.status).toBe(400);
      expect(e.code).toBe(code);
    }
  });

  test('366 dias cabem (ano bissexto inteiro)', () => {
    expect(() => rel.lerFiltros({ de: '2028-01-01', ate: '2028-12-31' })).not.toThrow();
    expect(() => rel.lerFiltros({ de: '2026-01-01', ate: '2027-01-01' })).not.toThrow();
  });

  test('formato inválido só reprova quando exigido (download)', () => {
    expect(rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-02', formato: 'csv' }).formato).toBe('pdf');
    expect(() => rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-02', formato: 'csv' }, { exigirFormato: true }))
      .toThrow(expect.objectContaining({ code: 'FORMATO_INVALIDO' }));
  });
});

describe('normalizarStatus', () => {
  test.each([
    ['autorizada', 'autorizada'], ['Autorizado', 'autorizada'], ['authorized', 'autorizada'], ['emitida', 'autorizada'],
    ['cancelada', 'cancelada'], ['cancelled', 'cancelada'],
    ['rejeitada', 'rejeitada'], ['erro', 'rejeitada'], ['denegada', 'rejeitada'], ['inutilizada', 'rejeitada'],
    ['pendente', 'pendente'], ['processando', 'pendente'], ['emitindo', 'pendente'], ['contingencia', 'pendente'],
    [null, 'pendente'], ['qualquer_coisa', 'pendente'],
  ])('%s → %s', (raw, grupo) => {
    expect(rel.normalizarStatus(raw)).toBe(grupo);
  });
});

describe('buscarNotas', () => {
  beforeEach(() => banco());

  test('uma consulta por fonte, com a empresa da rota, a janela e os grupos', async () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', status: 'autorizada,cancelada' });
    await rel.buscarNotas(db, CID, f);
    expect(db.query).toHaveBeenCalledTimes(2);
    for (const [, params] of db.query.mock.calls) {
      expect(params[0]).toBe(CID);
      expect(params[1]).toBe('2026-12-01T00:00:00.000-03:00');
      expect(params[2]).toBe('2026-12-31T23:59:59.999-03:00');
      expect(params[3]).toEqual(rel.STATUS_GRUPOS.autorizada);
      expect(params[6]).toEqual(['autorizada', 'cancelada']);
      expect(params[7]).toBe(rel.LIMITE_NOTAS + 1);
    }
  });

  test('datas: NFC-e/NF-e por authorized_at, NFS-e por issued_at (com created_at de reserva)', async () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' });
    await rel.buscarNotas(db, CID, f);
    const [emissoes] = db.query.mock.calls.find(([s]) => /FROM nfce_emissions e/.test(s));
    const [nfse] = db.query.mock.calls.find(([s]) => /FROM nfse n/.test(s));
    expect(emissoes).toMatch(/COALESCE\(e\.authorized_at, e\.created_at\) >= \$2::timestamptz/);
    expect(emissoes).toMatch(/COALESCE\(e\.authorized_at, e\.created_at\) <= \$3::timestamptz/);
    expect(nfse).toMatch(/COALESCE\(n\.issued_at, n\.created_at\) >= \$2::timestamptz/);
    expect(nfse).toMatch(/COALESCE\(n\.issued_at, n\.created_at\) <= \$3::timestamptz/);
  });

  test('NFS-e de homologação fica fora; ambiente nulo fica; nota de teste fica fora', async () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', tipos: 'nfse' });
    await rel.buscarNotas(db, CID, f);
    const [sql] = db.query.mock.calls[0];
    expect(sql).toMatch(/\(n\.ambiente IS NULL OR n\.ambiente = 'producao'\)/);
    expect(sql).toMatch(/n\.source_type IS DISTINCT FROM 'teste'/);
  });

  test('pula a fonte não pedida e filtra o tipo da nfce_emissions', async () => {
    await rel.buscarNotas(db, CID, rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', tipos: 'nfse' }));
    expect(db.query.mock.calls.some(([s]) => /nfce_emissions/.test(s))).toBe(false);

    db.query.mockClear();
    await rel.buscarNotas(db, CID, rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', tipos: 'nfe' }));
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toMatch(/AND e\.tipo = 'nfe'/);

    db.query.mockClear();
    await rel.buscarNotas(db, CID, rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', tipos: 'nfce' }));
    expect(db.query.mock.calls[0][0]).toMatch(/\(e\.tipo = 'nfce' OR e\.tipo IS NULL\)/);
  });

  test('junta as fontes em ordem de data e normaliza a linha', async () => {
    banco({
      emissoes: [nota({ id: 'b', data: '2026-12-10T12:00:00Z', grupo: 'autorizada', valor: '25.50', destinatario_doc: '123.456.789-09' })],
      nfse: [nota({ id: 'a', tipo: 'nfse', data: '2026-12-02T12:00:00Z', grupo: 'pendente', status_original: 'emitindo', iss: '1.20', iss_retido: true })],
    });
    const notas = await rel.buscarNotas(db, CID, rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' }));
    expect(notas.map((n) => n.id)).toEqual(['a', 'b']);
    expect(notas[0]).toMatchObject({ tipo: 'nfse', status: 'pendente', iss: 1.2, iss_retido: true });
    expect(notas[1]).toMatchObject({ valor: 25.5, destinatario_doc: '12345678909' });
  });

  test('mais de 10.000 notas → 422 RELATORIO_GRANDE', async () => {
    const muitas = Array.from({ length: 6001 }, (_, i) => nota({ id: `e${i}`, grupo: 'autorizada' }));
    const outras = Array.from({ length: 4000 }, (_, i) => nota({ id: `s${i}`, tipo: 'nfse', grupo: 'autorizada' }));
    banco({ emissoes: muitas, nfse: outras });
    await expect(rel.buscarNotas(db, CID, rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' })))
      .rejects.toMatchObject({ status: 422, code: 'RELATORIO_GRANDE', message: 'Período com muitas notas. Escolha um período menor.' });
  });

  test('período sem notas: lista vazia', async () => {
    const notas = await rel.buscarNotas(db, CID, rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' }));
    expect(notas).toEqual([]);
  });
});

describe('resumir', () => {
  const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' });
  const n = (o) => ({ tipo: 'nfce', status: 'autorizada', valor: 0, tem_xml_guardado: true, tem_protocolo: true, tem_xml_url: false, ...o });

  test('total autorizado não soma cancelada, rejeitada nem pendente; centavos sem erro', () => {
    const r = rel.resumir([
      n({ valor: 0.1 }), n({ valor: 0.2 }),
      n({ tipo: 'nfse', valor: 100 }),
      n({ status: 'cancelada', valor: 50 }),
      n({ tipo: 'nfe', status: 'rejeitada', valor: 70 }),
      n({ tipo: 'nfse', status: 'pendente', valor: 33 }),
    ], f);
    expect(r.total).toEqual({ quantidade: 6, valor: 100.3 });
    expect(r.por_tipo).toEqual({
      nfce: { quantidade: 3, valor: 0.3 },
      nfe: { quantidade: 1, valor: 0 },
      nfse: { quantidade: 2, valor: 100 },
    });
    expect(r.por_status).toEqual({
      autorizada: { quantidade: 3, valor: 100.3 },
      cancelada: { quantidade: 1, valor: 50 },
      rejeitada: { quantidade: 1, valor: 70 },
      pendente: { quantidade: 1, valor: 33 },
    });
    expect(r.periodo).toEqual({ de: '2026-12-01', ate: '2026-12-31' });
  });

  test('sem_xml: não autorizada, sem XML guardado ou sem protocolo', () => {
    const r = rel.resumir([
      n({}), // tem
      n({ status: 'cancelada' }), // tem
      n({ status: 'pendente' }), // não
      n({ tem_xml_guardado: false }), // não
      n({ tem_xml_guardado: false, tem_xml_url: true }), // tem (link do provedor)
      n({ tem_protocolo: false }), // não
      n({ tipo: 'nfse', tem_xml_guardado: false, tem_xml_url: false }), // não
    ], f);
    expect(r.sem_xml).toBe(4);
  });

  test('lista vazia: tudo zero, com as chaves de sempre', () => {
    const r = rel.resumir([], f);
    expect(r.total).toEqual({ quantidade: 0, valor: 0 });
    expect(Object.keys(r.por_tipo)).toEqual(['nfce', 'nfe', 'nfse']);
    expect(Object.keys(r.por_status)).toEqual(['autorizada', 'cancelada', 'rejeitada', 'pendente']);
    expect(r.sem_xml).toBe(0);
    expect(r.limite_pdf).toBe(rel.LIMITE_PDF);
  });
});

describe('carregarEmpresa (gate do módulo lido do banco)', () => {
  test('override nfe=false → 403', async () => {
    db.query.mockReset();
    db.query.mockResolvedValueOnce({ rows: [{ id: CID, plan: 'essencial', module_overrides: { nfe: false } }] });
    await expect(rel.carregarEmpresa(db, CID)).rejects.toMatchObject({ status: 403, code: 'MODULO_SEM_ACESSO' });
  });

  test('empresa inexistente → 404', async () => {
    db.query.mockReset();
    db.query.mockResolvedValueOnce({ rows: [] });
    await expect(rel.carregarEmpresa(db, CID)).rejects.toMatchObject({ status: 404 });
  });

  test('Essencial sem override: libera; overrides em texto também são lidos', async () => {
    db.query.mockReset();
    db.query.mockResolvedValueOnce({ rows: [{ id: CID, plan: 'essencial', module_overrides: '{"nfe": true}' }] });
    await expect(rel.carregarEmpresa(db, CID)).resolves.toMatchObject({ id: CID });
  });
});

describe('formatação', () => {
  test('CPF e CNPJ', () => {
    expect(rel.formatarDoc('12345678909')).toBe('123.456.789-09');
    expect(rel.formatarDoc('11222333000181')).toBe('11.222.333/0001-81');
    expect(rel.formatarDoc('')).toBe('');
  });
  test('brl e Brasília', () => {
    expect(rel.brl(1234567.8)).toBe('R$ 1.234.567,80');
    expect(rel.emBrasilia('2026-12-01T02:59:00Z')).toMatchObject({ data: '30/11/2026', hhmm: '23:59' });
    expect(rel.emBrasilia('2026-12-01T03:00:00Z').iso).toBe('2026-12-01T00:00:00-03:00');
  });
  test('nome do arquivo', () => {
    const f = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31' });
    expect(rel.nomeDoArquivo(f, '.pdf')).toBe('relatorio-notas-2026-12-01_a_2026-12-31.pdf');
  });
});
