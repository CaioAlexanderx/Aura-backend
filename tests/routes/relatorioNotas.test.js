// ============================================================
// Relatório de notas fiscais (18/12/2026) — as rotas, com o pg de mentira.
//
//   GET /companies/:id/notas/relatorio/resumo
//   GET /companies/:id/notas/relatorio?formato=pdf|xml
//
// Montadas pelo src/routes/private.js de verdade (requireAuth +
// requireCompanyAccess, como a lista de Notas). Confere cabeçalhos, nome do
// arquivo, gate do módulo lido do banco, só notas da empresa da rota, loja
// sem certificado e sem logo, e que GET não grava. Dados fictícios.
// ============================================================
'use strict';

process.env.DOJO_BAAS_ENC_KEY = process.env.DOJO_BAAS_ENC_KEY || 'a'.repeat(64);

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const db = require('../../src/config/database');
const { lerZip } = require('../../src/utils/zipMinimo');

const SECRET = 'aura-test-secret-2026';
const CID = '0f0f0f0f-1111-4222-8333-444444444444';
const OUTRA = '0f0f0f0f-1111-4222-8333-555555555555';
const USER = '9a9a9a9a-1111-4222-8333-666666666666';
const dono = jwt.sign({ id: USER, role: 'client', plan: 'essencial', company: CID }, SECRET);

const CH65 = '35261211222333000181650010000000101000000010';
const XML_NFCE = `<NFe xmlns="http://www.portalfiscal.inf.br/nfe"><infNFe Id="NFe${CH65}" versao="4.00"><ide><tpAmb>1</tpAmb></ide></infNFe>`
  + '<Signature><DigestValue>ZmljdGljaW8=</DigestValue></Signature></NFe>';

const EMPRESA = {
  id: CID, plan: 'essencial', module_overrides: null,
  legal_name: 'LOJA FICTÍCIA DE TESTES LTDA', trade_name: 'Loja Fictícia', cnpj: '11222333000181',
  address_city: 'São Paulo', address_state: 'SP', logo_url: null,
};

function linha(o) {
  return {
    id: 'e1', tipo: 'nfce', numero: '10', serie: '1', chave: CH65, protocolo: '135260000000001', codigo_verificacao: null,
    status_original: 'autorizada', grupo: 'autorizada', data: new Date('2026-12-05T15:00:00Z'),
    destinatario_nome: 'Cliente & Filhos <Fictício> "ME"', destinatario_doc: '12345678909', valor: '25.00',
    iss: null, iss_retido: null, provider: null, tem_xml_guardado: true, tem_protocolo: true, tem_xml_url: false,
    ...o,
  };
}

let estado;
function banco({ empresa = EMPRESA, emissoes = [linha({})], nfse = [], membro = 'owner' } = {}) {
  estado = { escritas: [] };
  db.query.mockReset();
  db.query.mockImplementation(async (sql, params) => {
    const s = String(sql);
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(s)) { estado.escritas.push(s); return { rows: [], rowCount: 0 }; }
    if (/SELECT 'owner' AS role/.test(s)) return { rows: membro && params[0] === CID ? [{ role: membro, is_sandbox: false }] : [] };
    if (/FROM companies c\s+WHERE c\.id = \$1/.test(s)) return { rows: empresa && params[0] === CID ? [empresa] : [] };
    if (/FROM nfce_emissions e/.test(s)) return { rows: params[0] === CID ? emissoes : [] };
    if (/FROM nfse n/.test(s)) return { rows: params[0] === CID ? nfse : [] };
    if (/FROM nfce_emissions\s+WHERE company_id = \$1 AND id = ANY/.test(s)) {
      return { rows: [{ id: 'e1', xml_signed: XML_NFCE, xml_url: null, protocolo: '135260000000001', authorized_at: '2026-12-05T15:00:00Z', metadata: null }] };
    }
    return { rows: [] };
  });
}

let app;
beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/companies/:id', require('../../src/routes/private'));
});
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  banco();
});
afterEach(() => jest.restoreAllMocks());

const binario = (res, cb) => {
  const partes = [];
  res.on('data', (c) => partes.push(c));
  res.on('end', () => cb(null, Buffer.concat(partes)));
};
const get = (caminho, cid = CID, token = dono) => {
  const r = request(app).get(`/companies/${cid}/notas/relatorio${caminho}`).buffer(true).parse(binario);
  return token ? r.set('Authorization', 'Bearer ' + token) : r;
};
const json = (res) => JSON.parse(res.body.toString('utf8'));
const consultas = (re) => db.query.mock.calls.filter(([s]) => re.test(String(s)));

describe('GET /resumo', () => {
  test('200 com o formato do contrato (sem_xml no topo, autorizados em por_status.autorizada.valor)', async () => {
    banco({ emissoes: [linha({}), linha({ id: 'e2', grupo: 'cancelada', valor: '5.00' }), linha({ id: 'e3', grupo: 'pendente', valor: '7.00', chave: null })] });
    const res = await get('/resumo?de=2026-12-01&ate=2026-12-31');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(json(res)).toEqual({
      periodo: { de: '2026-12-01', ate: '2026-12-31' },
      total: { quantidade: 3, valor: 25 },
      por_tipo: { nfce: { quantidade: 3, valor: 25 }, nfe: { quantidade: 0, valor: 0 }, nfse: { quantidade: 0, valor: 0 } },
      por_status: {
        autorizada: { quantidade: 1, valor: 25 }, cancelada: { quantidade: 1, valor: 5 },
        rejeitada: { quantidade: 0, valor: 0 }, pendente: { quantidade: 1, valor: 7 },
      },
      sem_xml: 1,
      limite_pdf: 5000,
    });
  });

  test('período sem notas: zeros', async () => {
    banco({ emissoes: [], nfse: [] });
    const res = await get('/resumo?de=2026-12-01&ate=2026-12-31');
    expect(res.status).toBe(200);
    expect(json(res).total).toEqual({ quantidade: 0, valor: 0 });
  });

  test('400 PERIODO_INVALIDO e FILTRO_INVALIDO', async () => {
    expect(json(await get('/resumo?de=2026-01-01&ate=2027-06-01'))).toMatchObject({ code: 'PERIODO_INVALIDO' });
    expect((await get('/resumo?de=2026-12-01')).status).toBe(400);
    expect(json(await get('/resumo?de=2026-12-01&ate=2026-12-31&tipos=boleto'))).toMatchObject({ code: 'FILTRO_INVALIDO' });
  });

  test('sem token: 401; quem não é da loja: 403 (requireCompanyAccess)', async () => {
    expect((await get('/resumo?de=2026-12-01&ate=2026-12-31', CID, null)).status).toBe(401);
    banco({ membro: null });
    expect((await get('/resumo?de=2026-12-01&ate=2026-12-31')).status).toBe(403);
    expect(consultas(/FROM nfce_emissions e/)).toHaveLength(0);
  });

  test('módulo Notas fiscais escondido no banco (override): 403, mesmo com o plano do token', async () => {
    banco({ empresa: { ...EMPRESA, module_overrides: { nfe: false } } });
    const res = await get('/resumo?de=2026-12-01&ate=2026-12-31');
    expect(res.status).toBe(403);
    expect(json(res).code).toBe('MODULO_SEM_ACESSO');
  });

  test('só a empresa da rota entra nas consultas', async () => {
    await get('/resumo?de=2026-12-01&ate=2026-12-31');
    for (const [, params] of consultas(/FROM (nfce_emissions e|nfse n)/)) expect(params[0]).toBe(CID);
  });
});

describe('GET / (arquivo)', () => {
  test('PDF: cabeçalhos e nome do arquivo; loja sem logo e sem certificado', async () => {
    const res = await get('?de=2026-12-01&ate=2026-12-31&formato=pdf');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="relatorio-notas-2026-12-01_a_2026-12-31.pdf"');
    expect(res.body.slice(0, 5).toString()).toBe('%PDF-');
    // o relatório não depende do certificado A1
    expect(consultas(/company_certificates/)).toHaveLength(0);
  });

  test('PDF sem formato na query (padrão) e com lista vazia', async () => {
    banco({ emissoes: [], nfse: [] });
    const res = await get('?de=2026-12-01&ate=2026-12-31');
    expect(res.status).toBe(200);
    expect(res.body.slice(0, 5).toString()).toBe('%PDF-');
  });

  test('XML: zip com o nfeProc da nota (NFC-e sem protNFe guardado: protocolo remontado, avisado no LEIA-ME)', async () => {
    const res = await get('?de=2026-12-01&ate=2026-12-31&formato=xml&tipos=nfce');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe('attachment; filename="relatorio-notas-2026-12-01_a_2026-12-31-xml.zip"');
    const arquivos = lerZip(res.body);
    expect(arquivos.map((a) => a.nome)).toEqual([`nfce/NFCe-1-10-${CH65}.xml`, 'LEIA-ME.txt']);
    expect(arquivos[1].conteudo.toString()).toContain('verAplic AURA');
    expect(arquivos[0].conteudo.toString()).toContain('<nProt>135260000000001</nProt>');
    expect(consultas(/FROM nfse( n|\s+WHERE)/)).toHaveLength(0);
  });

  test('XML sem nenhuma nota com XML: 422 SEM_XML', async () => {
    banco({ emissoes: [linha({ grupo: 'rejeitada' })] });
    const res = await get('?de=2026-12-01&ate=2026-12-31&formato=xml');
    expect(res.status).toBe(422);
    expect(json(res).code).toBe('SEM_XML');
  });

  test('PDF acima de 5.000 notas: 422 RELATORIO_GRANDE; o /resumo ainda conta e avisa o limite', async () => {
    const muitas = Array.from({ length: 5001 }, (_, i) => linha({ id: `e${i}` }));
    banco({ emissoes: muitas });
    const pdf = await get('?de=2026-01-01&ate=2026-12-31&formato=pdf&tipos=nfce');
    expect(pdf.status).toBe(422);
    expect(json(pdf)).toEqual({ error: 'Período com muitas notas. Escolha um período menor.', code: 'RELATORIO_GRANDE' });
    // a consulta do PDF já pede só até o teto + 1
    const [, params] = consultas(/FROM nfce_emissions e/)[0];
    expect(params[7]).toBe(5001);

    const resumo = await get('/resumo?de=2026-01-01&ate=2026-12-31&tipos=nfce');
    expect(resumo.status).toBe(200);
    expect(json(resumo)).toMatchObject({ total: { quantidade: 5001 }, limite_pdf: 5000 });
  });

  test('PDF com exatamente 5.000 notas sai', async () => {
    banco({ emissoes: Array.from({ length: 5000 }, (_, i) => linha({ id: `e${i}` })) });
    const res = await get('?de=2026-01-01&ate=2026-12-31&formato=pdf&tipos=nfce');
    expect(res.status).toBe(200);
    expect(res.body.slice(0, 5).toString()).toBe('%PDF-');
  }, 60000);

  test('ZIP acima de 3.000 notas: 422 RELATORIO_GRANDE, sem ler XML', async () => {
    banco({ emissoes: Array.from({ length: 3001 }, (_, i) => linha({ id: `e${i}` })) });
    const res = await get('?de=2026-01-01&ate=2026-12-31&formato=xml&tipos=nfce');
    expect(res.status).toBe(422);
    expect(json(res).code).toBe('RELATORIO_GRANDE');
    expect(consultas(/WHERE company_id = \$1 AND id = ANY/)).toHaveLength(0);
  });

  test('formato desconhecido: 400 FORMATO_INVALIDO', async () => {
    const res = await get('?de=2026-12-01&ate=2026-12-31&formato=csv');
    expect(res.status).toBe(400);
    expect(json(res).code).toBe('FORMATO_INVALIDO');
  });

  test('banco caiu: 500 com mensagem amigável, sem detalhe técnico', async () => {
    db.query.mockImplementation(async (sql) => {
      if (/SELECT 'owner' AS role/.test(String(sql))) return { rows: [{ role: 'owner' }] };
      throw new Error('relation "nfce_emissions" does not exist');
    });
    const res = await get('?de=2026-12-01&ate=2026-12-31');
    expect(res.status).toBe(500);
    expect(json(res)).toEqual({ error: 'Não foi possível gerar o relatório agora. Tente de novo em instantes.', code: 'RELATORIO_FALHOU' });
  });

  test('GET nunca grava', async () => {
    await get('/resumo?de=2026-12-01&ate=2026-12-31');
    await get('?de=2026-12-01&ate=2026-12-31&formato=pdf');
    await get('?de=2026-12-01&ate=2026-12-31&formato=xml');
    expect(estado.escritas).toEqual([]);
  });

  test('loja do grupo sem vínculo do usuário: 403, nada lido', async () => {
    banco({ membro: null });
    const res = await get('?de=2026-12-01&ate=2026-12-31', OUTRA);
    expect(res.status).toBe(403);
  });
});
