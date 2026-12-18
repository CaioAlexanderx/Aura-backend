// ============================================================
// AURA. — Relatório de notas fiscais: o ZIP com o XML de cada nota
// (18/12/2026). O zip é lido de volta (zipMinimo.lerZip confere o CRC).
// XML e documentos fictícios.
// ============================================================
'use strict';

const zlib = require('zlib');
const db = require('../src/config/database');
const rel = require('../src/services/relatorioNotas');
const { criarZip, lerZip, crc32 } = require('../src/utils/zipMinimo');
const { gerarZip, baixarXml, nomeBase, LIMITE_ZIP, MSG_ZIP } = require('../src/services/relatorioNotasZip');

const CID = '0f0f0f0f-1111-4222-8333-444444444444';
const F = rel.lerFiltros({ de: '2026-12-01', ate: '2026-12-31', formato: 'xml' });
const EMPRESA = { legal_name: 'LOJA FICTÍCIA DE TESTES LTDA', cnpj: '11222333000181' };
const AGORA = new Date('2026-12-18T17:30:00Z');

const CH65 = '35261211222333000181650010000000101000000010';
const CH55 = '35261211222333000181550010000000201000000020';
const CH_NFSE = '35503082112223330001810000000000000526120000000001';

const nfeAssinada = (chave, nome) => '<?xml version="1.0" encoding="UTF-8"?>'
  + `<NFe xmlns="http://www.portalfiscal.inf.br/nfe"><infNFe Id="NFe${chave}" versao="4.00"><ide><tpAmb>1</tpAmb></ide>`
  + `<dest><xNome>${nome}</xNome></dest></infNFe>`
  + '<Signature><SignedInfo/><DigestValue>ZGlnZXN0LWZpY3RpY2lv</DigestValue></Signature></NFe>';
const protNFe = (chave) => `<protNFe versao="4.00"><infProt><tpAmb>1</tpAmb><chNFe>${chave}</chNFe><nProt>135260000000001</nProt><cStat>100</cStat></infProt></protNFe>`;
const XML_NFSE = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse"><infNFSe Id="NFS${CH_NFSE}"><xNome>Tomador &amp; Cia</xNome></infNFSe></NFSe>`;

function nota(o) {
  return {
    id: o.id, tipo: 'nfce', numero: '10', serie: '1', chave: CH65, protocolo: null, codigo_verificacao: null,
    status: 'autorizada', status_original: 'autorizada', data: new Date('2026-12-05T15:00:00Z'),
    destinatario_nome: '', destinatario_doc: '', valor: 10, iss: null, iss_retido: null, provider: null,
    tem_xml_guardado: true, tem_protocolo: true, tem_xml_url: false,
    ...o,
  };
}

function banco({ emissoes = [], nfse = [] } = {}) {
  db.query.mockReset();
  db.query.mockImplementation(async (sql, params) => {
    const s = String(sql);
    const ids = params && params[1];
    if (/FROM nfce_emissions\s+WHERE company_id = \$1 AND id = ANY/.test(s)) return { rows: emissoes.filter((r) => ids.includes(r.id)) };
    if (/FROM nfse\s+WHERE company_id = \$1 AND id = ANY/.test(s)) return { rows: nfse.filter((r) => ids.includes(r.id)) };
    return { rows: [] };
  });
}

const porNome = (arquivos) => Object.fromEntries(arquivos.map((a) => [a.nome, a.conteudo.toString('utf8')]));

describe('zipMinimo', () => {
  test('escreve e lê de volta: deflate, guardado, UTF-8 e CRC-32', () => {
    const grande = '<a>' + 'texto repetido '.repeat(500) + '</a>';
    const buf = criarZip([
      { nome: 'pasta/grande.xml', conteudo: grande },
      { nome: 'um-byte.txt', conteudo: Buffer.from('x') },
      { nome: 'vazio.txt', conteudo: '' },
      { nome: 'acentos-ção.txt', conteudo: 'São Paulo · ção' },
    ], { data: new Date(2026, 11, 18, 14, 30, 0) });
    expect(buf.readUInt32LE(0)).toBe(0x04034b50);
    const lido = lerZip(buf);
    expect(lido.map((a) => a.nome)).toEqual(['pasta/grande.xml', 'um-byte.txt', 'vazio.txt', 'acentos-ção.txt']);
    expect(lido[0].conteudo.toString()).toBe(grande);
    expect(lido[3].conteudo.toString()).toBe('São Paulo · ção');
    // o arquivo grande foi comprimido (método 8) e o de 1 byte guardado (método 0)
    expect(buf.readUInt16LE(8)).toBe(8);
    expect(buf.length).toBeLessThan(grande.length);
  });

  test('crc32 confere com o valor conhecido de "123456789"', () => {
    expect(crc32(Buffer.from('123456789')).toString(16)).toBe('cbf43926');
  });

  test('o deflate é o raw do zlib (o leitor infla sem cabeçalho)', () => {
    const raw = zlib.deflateRawSync(Buffer.from('abc'.repeat(100)));
    expect(zlib.inflateRawSync(raw).toString()).toBe('abc'.repeat(100));
  });
});

describe('gerarZip', () => {
  test('nfeProc da NFC-e e da NF-e: XML guardado intacto + protNFe da SEFAZ; cancelamento guardado da NF-e', async () => {
    const nome = 'Cliente &amp; Filhos &lt;Fictício&gt; &quot;ME&quot;';
    banco({
      emissoes: [
        { id: 'e1', xml_signed: nfeAssinada(CH65, nome), protocolo: '135260000000001', authorized_at: '2026-12-05T15:00:00Z', metadata: { prot_xml: protNFe(CH65) } },
        { id: 'e2', xml_signed: nfeAssinada(CH55, 'Outro'), protocolo: '135260000000002', authorized_at: '2026-12-06T15:00:00Z',
          metadata: JSON.stringify({ nfe55_venda: { prot_xml: protNFe(CH55) }, cancelamento: { xml: '<procEventoNFe>cancelamento fictício</procEventoNFe>' } }) },
      ],
    });
    const notas = [
      nota({ id: 'e1', numero: '10', serie: '1' }),
      nota({ id: 'e2', tipo: 'nfe', numero: '20', serie: '1', chave: CH55, status: 'cancelada', data: new Date('2026-12-06T15:00:00Z') }),
    ];
    const zip = await gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA, agora: AGORA });
    const arq = porNome(lerZip(zip.buffer));
    expect(Object.keys(arq).sort()).toEqual([
      `nfce/NFCe-1-10-${CH65}.xml`,
      `nfe/NFe-1-20-${CH55}-cancelamento.xml`,
      `nfe/NFe-1-20-${CH55}.xml`,
    ]);
    const proc = arq[`nfce/NFCe-1-10-${CH65}.xml`];
    expect(proc).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?><nfeProc /);
    expect(proc).toContain(`<xNome>${nome}</xNome>`); // escapes do XML original intactos
    expect(proc).toContain(protNFe(CH65));
    expect(arq[`nfe/NFe-1-20-${CH55}-cancelamento.xml`]).toBe('<procEventoNFe>cancelamento fictício</procEventoNFe>');
    expect(zip).toMatchObject({ arquivos: 2, sem_xml: 0 });
    // só a empresa da rota
    for (const [, params] of db.query.mock.calls) expect(params[0]).toBe(CID);
  });

  test('NFC-e com o protocolo remontado: LEIA-ME sempre, com o aviso exato', async () => {
    banco({ emissoes: [
      { id: 'e1', xml_signed: nfeAssinada(CH65, 'X'), protocolo: '135260000000009', authorized_at: '2026-12-05T15:00:00Z', metadata: null },
    ] });
    const zip = await gerarZip(db, { companyId: CID, notas: [nota({ id: 'e1' })], filtros: F, empresa: EMPRESA, agora: AGORA });
    const arq = porNome(lerZip(zip.buffer));
    expect(arq[`nfce/NFCe-1-10-${CH65}.xml`]).toContain('<verAplic>AURA</verAplic>');
    const leia = arq['LEIA-ME.txt'];
    expect(leia).toBeDefined();
    expect(leia).toContain('NFC-e e NF-e: o protocolo de autorização foi remontado com o número e a data guardados na Aura (verAplic AURA), porque a SEFAZ não devolveu o arquivo do protocolo para guardarmos. A nota e a assinatura são as originais.');
    expect(leia).toContain('1 nota no filtro: 1 com XML neste arquivo e 0 sem XML.');
    expect(leia).not.toContain('NOTAS SEM XML');
    expect(zip).toMatchObject({ remontados: 1, sem_xml: 0 });
  });

  test('protocolo remontado e notas sem XML: o aviso e a lista no mesmo LEIA-ME', async () => {
    banco({ emissoes: [
      { id: 'e1', xml_signed: nfeAssinada(CH65, 'X'), protocolo: '135260000000009', authorized_at: '2026-12-05T15:00:00Z', metadata: null },
    ] });
    const zip = await gerarZip(db, { companyId: CID, notas: [nota({ id: 'e1' }), nota({ id: 'e2', numero: '11', status: 'rejeitada' })], filtros: F, empresa: EMPRESA, agora: AGORA });
    const leia = porNome(lerZip(zip.buffer))['LEIA-ME.txt'];
    expect(leia).toContain(MSG_ZIP.remontado);
    expect(leia).toContain('NOTAS SEM XML');
    expect(leia).toContain('NFC-e nº 11');
  });

  test('só protNFe guardado (NF-e 55) e NFS-e: sem LEIA-ME', async () => {
    banco({
      emissoes: [{ id: 'e1', xml_signed: nfeAssinada(CH55, 'X'), protocolo: '135260000000001', authorized_at: '2026-12-05T15:00:00Z', metadata: { nfe55_venda: { prot_xml: protNFe(CH55) } } }],
      nfse: [{ id: 's1', status: 'autorizada', provider: 'nacional', xml_nfse: XML_NFSE, xml_dps: null }],
    });
    const notas = [nota({ id: 'e1', tipo: 'nfe', chave: CH55 }), nota({ id: 's1', tipo: 'nfse', numero: '5', chave: CH_NFSE })];
    const zip = await gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA, agora: AGORA });
    const nomes = lerZip(zip.buffer).map((a) => a.nome);
    expect(nomes).toEqual([`nfe/NFe-1-10-${CH55}.xml`, `nfse/NFSe-5-${CH_NFSE}.xml`]);
    expect(zip).toMatchObject({ remontados: 0, sem_xml: 0 });
  });

  test('NFS-e: xml_nfse como está gravado + evento de cancelamento; nunca a nota de outro emissor', async () => {
    banco({
      nfse: [
        { id: 's1', status: 'autorizada', provider: 'nacional', xml_nfse: XML_NFSE, xml_dps: null, error_codes: null, rejection_reason: null },
        { id: 's2', status: 'cancelada', provider: 'nacional', xml_nfse: XML_NFSE.replace('Tomador', 'Outro'), xml_dps: null, cancel_event_xml: '<evento>cancelado</evento>' },
        { id: 's3', status: 'autorizada', provider: 'nacional', xml_nfse: '<NFSe/>', xml_dps: null, error_codes: [{ codigo: 'DPS_NUMERO_JA_USADO' }] },
      ],
    });
    const notas = [
      nota({ id: 's1', tipo: 'nfse', numero: '5', chave: CH_NFSE }),
      nota({ id: 's2', tipo: 'nfse', numero: '6', chave: CH_NFSE.replace(/1$/, '2'), status: 'cancelada' }),
      nota({ id: 's3', tipo: 'nfse', numero: '7', chave: CH_NFSE.replace(/1$/, '3') }),
    ];
    const zip = await gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA, agora: AGORA });
    const arq = porNome(lerZip(zip.buffer));
    expect(arq[`nfse/NFSe-5-${CH_NFSE}.xml`]).toBe(XML_NFSE);
    expect(arq[`nfse/NFSe-6-${CH_NFSE.replace(/1$/, '2')}-cancelamento.xml`]).toBe('<evento>cancelado</evento>');
    expect(Object.keys(arq).some((n) => n.includes('NFSe-7'))).toBe(false);
    expect(arq['LEIA-ME.txt']).toMatch(/NFS-e nº 7/);
    expect(zip.sem_xml).toBe(1);
  });

  test('notas sem XML vão para o LEIA-ME com tipo, número, data, status e motivo', async () => {
    banco({ emissoes: [{ id: 'e1', xml_signed: nfeAssinada(CH65, 'X'), protocolo: '1', authorized_at: '2026-12-05T15:00:00Z', metadata: null }] });
    const notas = [
      nota({ id: 'e1' }),
      nota({ id: 'e2', numero: '11', status: 'rejeitada', data: new Date('2026-12-07T13:05:00Z') }),
      nota({ id: 'e3', numero: null, status: 'pendente' }),
      nota({ id: 'e4', numero: '12' }), // autorizada, mas a linha não tem XML (provedor antigo)
    ];
    const zip = await gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA, agora: AGORA });
    const leia = porNome(lerZip(zip.buffer))['LEIA-ME.txt'];
    expect(leia.charCodeAt(0)).toBe(0xfeff);
    expect(leia).toContain('Período: 01/12/2026 a 31/12/2026');
    expect(leia).toContain('4 notas no filtro: 1 com XML neste arquivo e 3 sem XML');
    expect(leia).toContain('NFC-e nº 11 (série 1) · 07/12/2026 10:05 · Rejeitada');
    expect(leia).toContain(MSG_ZIP.rejeitada);
    expect(leia).toContain('NFC-e sem número (série 1)');
    expect(leia).toContain(MSG_ZIP.pendente);
    expect(leia).toContain(MSG_ZIP.naoGuardado);
    expect(zip.sem_xml).toBe(3);
  });

  test('nenhuma nota com XML → 422 SEM_XML (sem zip vazio)', async () => {
    banco();
    const notas = [nota({ id: 'e1', status: 'pendente' }), nota({ id: 'e2', status: 'rejeitada' })];
    await expect(gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA }))
      .rejects.toMatchObject({ status: 422, code: 'SEM_XML', message: 'Nenhuma das notas filtradas tem XML autorizado guardado.' });
  });

  test('lista vazia → 422 SEM_XML, sem consultar o banco', async () => {
    banco();
    await expect(gerarZip(db, { companyId: CID, notas: [], filtros: F, empresa: EMPRESA })).rejects.toMatchObject({ code: 'SEM_XML' });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('mais de 3.000 notas → 422 RELATORIO_GRANDE', async () => {
    banco();
    const notas = Array.from({ length: LIMITE_ZIP + 1 }, (_, i) => nota({ id: `e${i}` }));
    await expect(gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA })).rejects.toMatchObject({ status: 422, code: 'RELATORIO_GRANDE' });
  });

  test('xml_url do provedor antigo: no máximo 5 downloads por vez; falha vira LEIA-ME', async () => {
    const emissoes = Array.from({ length: 12 }, (_, i) => ({ id: `e${i}`, xml_signed: null, xml_url: `https://provedor.invalid/xml/${i}`, metadata: null }));
    banco({ emissoes });
    let ativos = 0;
    let pico = 0;
    const fetchImpl = jest.fn(async (url) => {
      ativos += 1;
      pico = Math.max(pico, ativos);
      await new Promise((r) => setTimeout(r, 5));
      ativos -= 1;
      if (url.endsWith('/11')) return { ok: false };
      return { ok: true, arrayBuffer: async () => Buffer.from(`<nfeProc>${url}</nfeProc>`) };
    });
    const notas = emissoes.map((e, i) => nota({ id: e.id, numero: String(i), chave: `${CH65.slice(0, 42)}${String(i).padStart(2, '0')}`, tem_xml_guardado: false, tem_xml_url: true }));
    const zip = await gerarZip(db, { companyId: CID, notas, filtros: F, empresa: EMPRESA, agora: AGORA, fetchImpl });
    expect(pico).toBeLessThanOrEqual(5);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
    expect(zip).toMatchObject({ arquivos: 11, sem_xml: 1 });
    expect(porNome(lerZip(zip.buffer))['LEIA-ME.txt']).toContain(MSG_ZIP.download);
  });

  test('NF-e sem o protocolo de autorização gravado e sem link: LEIA-ME (XML incompleto)', async () => {
    banco({ emissoes: [
      { id: 'e1', xml_signed: nfeAssinada(CH65, 'X'), protocolo: null, authorized_at: null, metadata: null },
      { id: 'e2', xml_signed: nfeAssinada(CH55, 'Y'), protocolo: '135260000000002', authorized_at: '2026-12-05T15:00:00Z', metadata: null },
    ] });
    const zip = await gerarZip(db, { companyId: CID, notas: [nota({ id: 'e1' }), nota({ id: 'e2', tipo: 'nfe', chave: CH55 })], filtros: F, empresa: EMPRESA, agora: AGORA });
    const arq = porNome(lerZip(zip.buffer));
    expect(arq['LEIA-ME.txt']).toContain(MSG_ZIP.incompleto);
    expect(arq[`nfe/NFe-1-10-${CH55}.xml`]).toContain('<nProt>135260000000002</nProt>');
  });

  test('nome de cada arquivo no zip: tipo, série, número e chave', () => {
    expect(nomeBase(nota({ id: 'x', numero: '1', serie: '2' }))).toBe(`nfce/NFCe-2-1-${CH65}`);
    expect(nomeBase(nota({ id: 'abcdef12-0000', tipo: 'nfse', numero: null, chave: null }))).toBe('nfse/NFSe-sn-abcdef12');
  });
});

describe('baixarXml', () => {
  test('só https; resposta que não é XML vira null', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => Buffer.from('{"erro":1}') });
    expect(await baixarXml('http://provedor.invalid/a.xml', { fetchImpl })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await baixarXml('https://provedor.invalid/a.xml', { fetchImpl })).toBeNull();
  });

  test('tempo-limite por arquivo', async () => {
    const fetchImpl = jest.fn((url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('abortado')))));
    expect(await baixarXml('https://provedor.invalid/a.xml', { fetchImpl, timeoutMs: 30 })).toBeNull();
  });
});

describe('LEIA-ME: nome da loja na frente, razão social na linha fiscal', () => {
  const { textoLeiaMe } = require('../src/services/relatorioNotasZip');
  const f = { de: '2026-12-01', ate: '2026-12-18' };
  const base = { f, notas: [], faltando: [], arquivos: [], remontados: 1, agora: new Date('2026-12-18T15:00:00-03:00') };

  test('com nome fantasia: título com a loja, razão social e CNPJ abaixo', () => {
    const txt = textoLeiaMe({ ...base, empresa: { trade_name: 'Loja Exemplo', legal_name: 'LOJA FICTÍCIA DE TESTES LTDA', cnpj: '11222333000181' } });
    const linhas = txt.replace(/^\uFEFF/, '').split(/\r?\n/);
    expect(linhas[1]).toBe('Loja Exemplo');
    expect(linhas[2]).toBe('Razão social: LOJA FICTÍCIA DE TESTES LTDA · CNPJ 11.222.333/0001-81');
  });

  test('sem nome fantasia: a razão social é o nome da loja', () => {
    const txt = textoLeiaMe({ ...base, empresa: { trade_name: '  ', legal_name: 'LOJA FICTÍCIA DE TESTES LTDA', cnpj: '11222333000181' } });
    expect(txt.replace(/^\uFEFF/, '').split(/\r?\n/)[1]).toBe('LOJA FICTÍCIA DE TESTES LTDA');
  });
});
