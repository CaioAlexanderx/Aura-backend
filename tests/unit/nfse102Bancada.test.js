// ============================================================
// NFS-e Nacional — bancada do leiaute 1.02 (scripts/nfse102-bancada.js).
//
// Sefin SIMULADO (transport injetado) e banco em memória (repo trocado por
// um fake com a mesma semântica, como em nfseNacionalTeste.test.js).
//
// O que fica provado aqui:
//   • sem --executar nada é gravado nem transmitido; cada DPS é montada e
//     passa no XSD 1.02 oficial (e o evento de cancelamento também);
//   • com --executar: só o host da produção restrita, tpAmb 2, versao 1.02,
//     série 49999 com o contador de teste (a numeração da loja não anda),
//     mesmo com a loja em produção; ultimo_teste_* da tela não muda;
//   • caso 6 vai com cClassTrib 200039 e a recusa do gov.br é registrada;
//     caso 7 cancela a 1ª nota autorizada com o pedido 1.02;
//   • competência 01/2027 antes de 01/01/2027: caso adiado, nenhum número gasto;
//   • nada do certificado, da senha ou do XML assinado vai para a saída;
//   • ambiente resolvido que não é a produção restrita: aborta antes de tudo.
// ============================================================
'use strict';

const zlib = require('zlib');

jest.mock('../../src/services/sefazSp/certStore', () => ({
  loadCertificate: jest.fn(),
  getCertificateInfo: jest.fn(),
  saveCertificate: jest.fn(),
}));

jest.mock('../../src/services/nfseNacional/repo', () => {
  const state = { config: null, company: null, notas: [], seq: 0 };
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);
  const find = (id) => state.notas.find((n) => n.id === id);
  return {
    __state: state,
    __reset(over = {}) { Object.assign(state, { config: null, company: null, notas: [], seq: 0 }, over); },
    buscarPorChave: jest.fn(async (db, companyId, key) => clone(state.notas.find((n) => n.company_id === companyId && n.idempotency_key === key)) || null),
    buscarPorId: jest.fn(async (db, companyId, id) => clone(state.notas.find((n) => n.company_id === companyId && n.id === id)) || null),
    carregarContexto: jest.fn(async () => ({ config: clone(state.config), company: clone(state.company), certInfo: null })),
    reservar: jest.fn(async (db, { companyId, key, fp, entrada, nota, ambiente, serieTeste }) => {
      if (!state.config) return { semConfig: true };
      const col = serieTeste ? 'teste_next_dps_number' : 'next_dps_number';
      const n = state.config[col]++;
      const row = {
        id: `nota-${++state.seq}`, company_id: companyId, status: 'pendente', provider: 'nacional',
        idempotency_key: key, idempotency_fingerprint: fp, ambiente, source_type: nota.source_type || 'manual',
        dps_serie: serieTeste || String(parseInt(state.config.serie || '1', 10)), dps_number: String(n), dps_id: null,
        dps_dados: clone(entrada), xml_dps: null, transmitted_at: null, chave_acesso: null, nfse_number: null,
        xml_nfse: null, error_codes: null, rejection_reason: null,
      };
      state.notas.push(row);
      return { row: clone(row) };
    }),
    marcarTransmitindo: jest.fn(async (db, id, { idDps, xml }) => Object.assign(find(id), { dps_id: idDps, xml_dps: xml, transmitted_at: new Date().toISOString(), status: 'pendente' })),
    marcarSemConfirmacao: jest.fn(async (db, id, msg) => { find(id).rejection_reason = msg; }),
    marcarErro: jest.fn(async (db, id, msg, codigos) => Object.assign(find(id), { status: 'erro', rejection_reason: msg, error_codes: codigos || null })),
    marcarNumeroJaUsado: jest.fn(async () => true),
    anexarEvidencia: jest.fn(async () => {}),
    gravarAutorizada: jest.fn(async (db, id, { chaveAcesso, nfseXml }) => {
      Object.assign(find(id), { status: 'autorizada', chave_acesso: chaveAcesso, xml_nfse: nfseXml });
      return { gravada: true, nota: clone(find(id)) };
    }),
    gravarRejeitada: jest.fn(async (db, id, { texto, erros }) => Object.assign(find(id), { status: 'rejeitada', rejection_reason: texto, error_codes: erros })),
    gravarCancelada: jest.fn(async (db, id, { eventoXml }) => Object.assign(find(id), { status: 'cancelada', cancel_event_xml: eventoXml })),
    gravarCancelamentoRecusado: jest.fn(async () => {}),
    atualizarXmlNfse: jest.fn(async () => {}),
    gravarResultadoTeste: jest.fn(async () => {}),
  };
});

const repo = require('../../src/services/nfseNacional/repo');
const certStore = require('../../src/services/sefazSp/certStore');
const endpoints = require('../../src/services/nfseNacional/endpoints');
const nacional = require('../../src/services/nfseNacional');
const { leiauteForcado, buildDps } = require('../../src/services/nfseNacional/dpsBuilder');
const bancada = require('../../scripts/nfse102-bancada');
const { gerarA1 } = require('../helpers/certA1Teste');

const CID = '0b6f1a52-0000-4000-8000-000000000001';
const AURA = '0b6f1a52-0000-4000-8000-000000000002';
const CNPJ = '11222333000181';
const CNPJ_TOMADORA = '11444777000161';
const RESTRITA = 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional';

const gz = (s) => zlib.gzipSync(Buffer.from(s, 'utf8')).toString('base64');
const ungz = (b) => zlib.gunzipSync(Buffer.from(b, 'base64')).toString('utf8');
const json = (status, body) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
const chaveN = (i) => '35244022' + '2' + CNPJ + String(i).padStart(13, '0') + '2701' + '123456789' + '1';

/** NFS-e devolvida: traz a DPS que acabou de ser enviada (mesmo Id) e os campos de conferência. */
function nfseDaPostada(req, chave) {
  const dps = ungz(req.body.dpsXmlGZipB64).replace(/^<\?xml[^>]*\?>/, '');
  return `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.02"><infNFSe Id="NFS${chave}">`
    + '<nNFSe>12</nNFSe><cStat>100</cStat><dhProc>2027-01-10T10:00:05-03:00</dhProc>'
    + '<valores><vLiq>10.00</vLiq></valores>'
    + '<IBSCBS><gTribSN><pCBSSN>0.10</pCBSSN><pIBSSN>0.05</pIBSSN></gTribSN><vReceitaBrutaSN>123.45</vReceitaBrutaSN></IBSCBS>'
    + `${dps}</infNFSe></NFSe>`;
}

function sefinFalso() {
  const chamadas = [];
  let i = 0;
  const t = jest.fn(async (req) => {
    chamadas.push({ method: req.method, url: req.url, body: req.body });
    const p = new URL(req.url).pathname;
    if (req.method === 'POST' && p.endsWith('/SefinNacional/nfse')) {
      const dps = ungz(req.body.dpsXmlGZipB64);
      if (dps.includes('<cClassTrib>200039</cClassTrib>')) {
        return json(400, { erros: [{ Codigo: 'E0959', Descricao: 'cClassTrib incompatível com o CST', Complemento: `CNPJ ${CNPJ}` }] });
      }
      const chave = chaveN(++i);
      return json(201, { chaveAcesso: chave, nfseXmlGZipB64: gz(nfseDaPostada(req, chave)), alertas: [] });
    }
    if (req.method === 'POST' && /\/eventos$/.test(p)) return json(201, { eventoXmlGZipB64: gz('<evento/>') });
    if (req.method === 'GET' && /\/dps\//.test(p)) return json(404, { erro: { codigo: 'E2404' } });
    return json(500, {});
  });
  t.chamadas = chamadas;
  t.posts = () => chamadas.filter((c) => c.method === 'POST' && c.url.endsWith('/nfse'));
  t.eventos = () => chamadas.filter((c) => c.method === 'POST' && /\/eventos$/.test(c.url));
  return t;
}

function configBase(over = {}) {
  return {
    company_id: CID, provider: 'nacional', is_active: true, ambiente: 'producao',
    municipio_ibge: '3524402', ctribnac_padrao: '130501', cnbs_padrao: null, serie: '1', next_dps_number: 48,
    teste_next_dps_number: 7, op_simp_nac: 3, reg_ap_trib_sn: 1, p_tot_trib_sn: 6, aliquota_iss_retencao_sn: 2.5,
    ultimo_teste_status: 'ok', ultimo_teste_nfse_id: 'nota-antiga', ultimo_teste_em: '2026-12-01T10:00:00Z',
    ...over,
  };
}

// banco só para a tomadora (o resto é o repo em memória)
const db = {
  query: jest.fn(async (sql, params) => {
    if (/FROM companies WHERE id = \$1/.test(sql) && params[0] === AURA) {
      return {
        rows: [{
          id: AURA, cnpj: CNPJ_TOMADORA, legal_name: 'Tomadora Teste Ltda', ibge_code: '3524402', address_zip: '12327000',
          address_street: 'Rua Um', address_number: '10', address_district: 'Centro', neighborhood: null,
        }],
      };
    }
    return { rows: [] };
  }),
};

let a1;
beforeAll(() => { a1 = gerarA1({ cnpj: CNPJ }); });

beforeEach(() => {
  process.env.NFSE_NACIONAL_ENABLED = 'true';
  delete process.env.NFSE_NACIONAL_LEIAUTE_102;
  nacional._breaker.reset();
  repo.__reset({ config: configBase(), company: { id: CID, cnpj: CNPJ, nome: 'Loja Teste', address_city: 'Jacareí' } });
  jest.clearAllMocks();
  certStore.loadCertificate.mockResolvedValue({ pfx: a1.pfx, password: a1.senha });
});
afterAll(() => { delete process.env.NFSE_NACIONAL_ENABLED; });

async function rodar({ executar, casos = [1, 2, 3, 4, 5, 6, 7], agora = '2027-01-10T13:00:00Z', transport = sefinFalso(), semIm = false, semGrupo = false } = {}) {
  const saida = [];
  const r = await bancada.executarBancada(
    { empresa: CID, casos, executar, tomadorEmpresa: AURA, semIm, semGrupo },
    { db, log: (s) => saida.push(String(s)), agora: () => new Date(agora), transport, env: {} }
  );
  return { ...r, saida: saida.join('\n'), transport };
}

describe('argumentos', () => {
  test('sem --executar é simulação; --casos filtra e ordena', () => {
    const a = bancada.lerArgs(['--empresa', CID, '--casos', '7,1,3']);
    expect(a).toMatchObject({ empresa: CID, executar: false, casos: [1, 3, 7], erros: [] });
    expect(bancada.lerArgs(['--empresa', CID]).casos).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(bancada.lerArgs(['--empresa', CID, '--executar']).executar).toBe(true);
    expect(bancada.lerArgs(['--empresa', 'x']).erros.length).toBe(1);
    expect(bancada.lerArgs(['--empresa', CID, '--casos', '8']).erros.length).toBe(1);
    expect(bancada.lerArgs(['--empresa', CID]).semIm).toBe(false);
    expect(bancada.lerArgs(['--empresa', CID, '--sem-im', '--executar']).semIm).toBe(true);
    expect(bancada.lerArgs(['--empresa', CID]).semGrupo).toBe(false);
    expect(bancada.lerArgs(['--empresa', CID, '--sem-grupo']).semGrupo).toBe(true);
  });

  test('competência: o dia no mês corrente, o último dia num mês passado, nada num mês futuro', () => {
    expect(bancada.competenciaParaHoje('2026-12', '2026-12-21')).toBe('2026-12-21');
    expect(bancada.competenciaParaHoje('2026-12', '2027-01-10')).toBe('2026-12-31');
    expect(bancada.competenciaParaHoje('2027-01', '2026-12-21')).toBeNull();
  });
});

describe('simulação (sem --executar)', () => {
  test('monta os 7 casos, tudo no XSD 1.02, e não grava nem transmite nada', async () => {
    const { resultados, saida, transport } = await rodar({ executar: false, agora: '2026-12-21T13:00:00Z' });
    expect(resultados.map((r) => [r.caso, r.status])).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => [n, 'simulado']));
    expect(resultados.every((r) => Array.isArray(r.xsd) && r.xsd.length === 0)).toBe(true);
    expect(transport).not.toHaveBeenCalled();
    expect(repo.reservar).not.toHaveBeenCalled();
    expect(repo.marcarTransmitindo).not.toHaveBeenCalled();
    expect(repo.gravarResultadoTeste).not.toHaveBeenCalled();
    expect(repo.__state.config.teste_next_dps_number).toBe(7);
    // o grupo pedido em cada caso
    expect(resultados[0].ibscbs).toMatchObject({ CST: '000', cClassTrib: '000001', cIndOp: '050101', indFinal: 1 });
    expect(resultados[2].ibscbs).toMatchObject({ cIndOp: '030101' });
    expect(resultados[3].ibscbs).toMatchObject({ cIndOp: '100301', indFinal: 0 });
    expect(saida).toMatch(/emissão simulada em 2027-01/);
    expect(saida).toMatch(/série 49999, nº previsto 7/);
    expect(saida).toMatch(/cClassTrib 200039 \(a Aura barraria: .*E0959/);
    expect(saida).toMatch(/Simulação: nada transmitido/);
  });
});

describe('execução (--executar)', () => {
  test('só a produção restrita, versao 1.02, série 49999 com o contador de teste; ultimo_teste_* intacto', async () => {
    const { resultados, saida, transport } = await rodar({ executar: true });
    expect(resultados.map((r) => [r.caso, r.status])).toEqual([
      [1, 'autorizada'], [2, 'autorizada'], [3, 'autorizada'], [4, 'autorizada'], [5, 'autorizada'], [6, 'rejeitada'], [7, 'cancelada'],
    ]);
    // todas as requisições na produção restrita, mesmo com a loja em ambiente 'producao'
    expect(transport.chamadas.length).toBeGreaterThan(0);
    expect(transport.chamadas.every((c) => c.url.startsWith(`${RESTRITA}/`))).toBe(true);
    expect(transport.posts()).toHaveLength(6);
    for (const p of transport.posts()) {
      const dps = ungz(p.body.dpsXmlGZipB64);
      expect(dps).toContain('versao="1.02"');
      expect(dps).toContain('<tpAmb>2</tpAmb>');
      expect(dps).toContain('<serie>49999</serie>');
      expect(dps).toContain('<IBSCBS>');
    }
    const st = repo.__state;
    expect(st.notas.map((n) => n.dps_number)).toEqual(['7', '8', '9', '10', '11', '12']);
    expect(st.notas.every((n) => n.dps_serie === '49999' && n.ambiente === 'producao_restrita' && n.source_type === 'teste')).toBe(true);
    expect(st.notas.every((n) => n.idempotency_key.startsWith('teste:bancada-'))).toBe(true);
    expect(st.config.next_dps_number).toBe(48); // numeração de verdade não andou
    expect(st.config.teste_next_dps_number).toBe(13);
    expect(repo.gravarResultadoTeste).not.toHaveBeenCalled();
    expect(st.config).toMatchObject({ ultimo_teste_status: 'ok', ultimo_teste_nfse_id: 'nota-antiga' });
    // caso 4 com a tomadora completa e o 100301; caso 5 com retenção e pAliq da config
    const dps4 = ungz(transport.posts()[3].body.dpsXmlGZipB64);
    expect(dps4).toMatch(/<toma><CNPJ>11444777000161<\/CNPJ>.*<end><endNac>/);
    expect(dps4).toContain('<cIndOp>100301</cIndOp>');
    const dps5 = ungz(transport.posts()[4].body.dpsXmlGZipB64);
    expect(dps5).toContain('<tpRetISSQN>2</tpRetISSQN><pAliq>2.50</pAliq>');
    // caso 6: o XML foi com o campo trocado e a recusa ficou registrada
    expect(ungz(transport.posts()[5].body.dpsXmlGZipB64)).toContain('<CST>000</CST><cClassTrib>200039</cClassTrib>');
    expect(saida).toMatch(/E0959 - cClassTrib incompatível com o CST/);
    expect(saida).toMatch(/Esperado: recusa — confere/);
    // caso 7: o pedido de evento 1.02 da 1ª nota autorizada
    expect(transport.eventos()).toHaveLength(1);
    expect(transport.eventos()[0].url).toBe(`${RESTRITA}/nfse/${chaveN(1)}/eventos`);
    expect(ungz(transport.eventos()[0].body.pedidoRegistroEventoXmlGZipB64)).toMatch(/<pedRegEvento [^>]*versao="1.02"><infPedReg [^>]*><tpAmb>2<\/tpAmb>/);
    expect(st.notas[0].status).toBe('cancelada');
    // conferência pedida pelo Financeiro
    expect(resultados[0].conferencia).toMatchObject({
      gTribSN: true, pCBSSN: '0.10', pIBSSN: '0.05', vReceitaBrutaSN: '123.45',
      identificador: { tamanho: 53, prefixo: 'NFS', formato: 'só dígitos' },
      chave: { tamanho: 50, tschave102: true },
    });
    expect(saida).toMatch(/cStat: 100/);
    expect(saida).toContain(`Chave de acesso: ${chaveN(1)}`);
  });

  test('antes de 01/01/2027 os casos de competência 01/2027 ficam adiados, sem gastar número', async () => {
    const { resultados, transport, saida } = await rodar({ executar: true, casos: [1, 2, 6], agora: '2026-12-21T13:00:00Z' });
    expect(resultados.map((r) => [r.caso, r.status])).toEqual([[1, 'autorizada'], [2, 'adiado'], [6, 'adiado']]);
    expect(transport.posts()).toHaveLength(1);
    expect(repo.reservar).toHaveBeenCalledTimes(1);
    expect(repo.__state.config.teste_next_dps_number).toBe(8);
    expect(saida).toMatch(/Adiado: .*E0015/);
    expect(ungz(transport.posts()[0].body.dpsXmlGZipB64)).toContain('<dCompet>2026-12-21</dCompet>');
  });

  test('--sem-im: a DPS sai sem a IM do prestador (E0120 da produção restrita); sem a opção, a IM vai', async () => {
    repo.__reset({ config: configBase({ inscricao_municipal: '123456' }), company: { id: CID, cnpj: CNPJ, nome: 'Loja Teste', address_city: 'Jacareí' } });
    const com = await rodar({ executar: true, casos: [1, 3] });
    const dpsCom = com.transport.posts().map((p) => ungz(p.body.dpsXmlGZipB64));
    expect(dpsCom).toHaveLength(2);
    dpsCom.forEach((x) => expect(x).toMatch(/<prest>.*<IM>123456<\/IM>/));

    repo.__reset({ config: configBase({ inscricao_municipal: '123456' }), company: { id: CID, cnpj: CNPJ, nome: 'Loja Teste', address_city: 'Jacareí' } });
    const sem = await rodar({ executar: true, casos: [1, 3], semIm: true });
    const dpsSem = sem.transport.posts().map((p) => ungz(p.body.dpsXmlGZipB64));
    expect(dpsSem).toHaveLength(2);
    dpsSem.forEach((x) => expect(x).not.toContain('<IM>'));
    // o caso 3 continua sem o cNBS (os dois ajustes juntos)
    expect(dpsSem[1]).toContain('<cTribNac>130301</cTribNac>');
    expect(dpsSem[1]).not.toContain('<cNBS>');
    expect(sem.saida).toMatch(/Inscrição Municipal do prestador: fora da DPS/);
    expect(sem.resultados.map((r) => r.status)).toEqual(['autorizada', 'autorizada']);
  });

  test('--sem-grupo: loja do Simples em competência de 2026 sai SEM o grupo IBSCBS; sem a opção, o grupo é forçado', async () => {
    const forcado = await rodar({ executar: true, casos: [1], agora: '2026-12-22T13:00:00Z' });
    const dpsF = forcado.transport.posts().map((p) => ungz(p.body.dpsXmlGZipB64));
    expect(dpsF).toHaveLength(1);
    expect(dpsF[0]).toContain('<IBSCBS>');

    const sem = await rodar({ executar: true, casos: [1], agora: '2026-12-22T13:00:00Z', semGrupo: true });
    const dpsS = sem.transport.posts().map((p) => ungz(p.body.dpsXmlGZipB64));
    expect(dpsS).toHaveLength(1);
    expect(dpsS[0]).toContain('versao="1.02"');
    expect(dpsS[0]).not.toContain('<IBSCBS>');
    expect(sem.saida).toMatch(/Grupo IBSCBS: não forçado/);
    expect(sem.saida).toMatch(/Totais IBS\/CBS no retorno: totCIBS/);
  });

  test('sem nota autorizada na execução, o cancelamento não é montado', async () => {
    const { resultados, transport } = await rodar({ executar: true, casos: [7] });
    expect(resultados).toEqual([expect.objectContaining({ caso: 7, status: 'nao_montado' })]);
    expect(transport).not.toHaveBeenCalled();
  });

  test('nada do certificado, da senha ou do XML assinado vai para a saída; CNPJ nas mensagens sai mascarado', async () => {
    const { saida } = await rodar({ executar: true });
    expect(saida).not.toContain(a1.senha);
    expect(saida).not.toContain(a1.pfx.toString('base64').slice(0, 40));
    expect(saida).not.toContain(a1.keyPem.split('\n')[1]);
    expect(saida).not.toContain(a1.certDerBase64.slice(0, 40));
    expect(saida).not.toMatch(/BEGIN|PRIVATE KEY|<Signature|SignatureValue|X509Certificate|<DPS|<infDPS/);
    expect(saida).not.toContain(CNPJ_TOMADORA);
    expect(saida).toContain(`CNPJ ${'*'.repeat(10)}0181`); // complemento do gov.br mascarado
  });
});

describe('travas de ambiente', () => {
  test('ambiente resolvido fora da produção restrita: aborta antes de ler a empresa ou transmitir', async () => {
    const spy = jest.spyOn(endpoints, 'getEndpoints').mockReturnValue({
      ambiente: 'producao', tpAmb: 1, sefin: 'https://sefin.nfse.gov.br/SefinNacional', danfse: 'https://adn.nfse.gov.br/danfse',
    });
    try {
      const { abortado, transport, resultados } = await rodar({ executar: true });
      expect(abortado).toMatch(/produção restrita/);
      expect(resultados).toEqual([]);
      expect(transport).not.toHaveBeenCalled();
      expect(repo.carregarContexto).not.toHaveBeenCalled();
      expect(repo.reservar).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('exigirProducaoRestrita só aceita os hosts da restrita com tpAmb 2', () => {
    expect(() => endpoints.exigirProducaoRestrita(endpoints.getEndpoints('producao_restrita'))).not.toThrow();
    expect(() => endpoints.exigirProducaoRestrita(endpoints.getEndpoints('producao'))).toThrow(/produção restrita/);
    const ep = endpoints.getEndpoints('producao_restrita');
    expect(() => endpoints.exigirProducaoRestrita({ ...ep, tpAmb: 1 })).toThrow();
    expect(() => endpoints.exigirProducaoRestrita({ ...ep, sefin: 'https://sefin.producaorestrita.nfse.gov.br.evil.com/x' })).toThrow();
    expect(() => endpoints.exigirProducaoRestrita({ ...ep, sefin: 'http://sefin.producaorestrita.nfse.gov.br/SefinNacional' })).toThrow();
  });

  test('o transporte da bancada recusa qualquer host fora da restrita', () => {
    const base = jest.fn();
    const t = bancada.transporteSoRestrita(base);
    expect(() => t({ method: 'POST', url: 'https://sefin.nfse.gov.br/SefinNacional/nfse' })).toThrow(/fora da produção restrita/);
    expect(() => t({ method: 'GET', url: 'https://example.com/x' })).toThrow();
    expect(base).not.toHaveBeenCalled();
    t({ method: 'POST', url: `${RESTRITA}/nfse` });
    expect(base).toHaveBeenCalledTimes(1);
  });

  test('emitirNaBancada recusa transmitir com a liga geral desligada', async () => {
    process.env.NFSE_NACIONAL_ENABLED = 'false';
    await expect(nacional.emitirNaBancada(db, { companyId: CID, idempotencyKey: 'x', nota: {} }, {})).rejects.toMatchObject({ code: 'NACIONAL_DESLIGADO' });
    const { abortado } = await rodar({ executar: true });
    expect(abortado).toMatch(/NFSE_NACIONAL_ENABLED/);
  });

  test('cancelarNaBancada só cancela nota da bancada', async () => {
    repo.__state.notas.push({ id: 'n-loja', company_id: CID, idempotency_key: 'venda-1', status: 'autorizada', ambiente: 'producao_restrita', provider: 'nacional' });
    await expect(nacional.cancelarNaBancada(db, { companyId: CID, nfseId: 'n-loja', xMotivo: 'motivo com mais de quinze letras' }, {}))
      .rejects.toMatchObject({ code: 'ESTADO_INVALIDO' });
  });
});

describe('leiaute forçado (sem a chave NFSE_NACIONAL_LEIAUTE_102)', () => {
  test('o 1.02 sai só na nota que pede e só com tpAmb 2', () => {
    expect(leiauteForcado(2, 'v1.02-PRODREST-20261208').versao).toBe('1.02');
    expect(() => leiauteForcado(1, 'v1.02-PRODREST-20261208')).toThrow(/não é do ambiente/);
    expect(() => leiauteForcado(2, 'v9')).toThrow(/desconhecido/);
    const base = {
      tpAmb: 2, dhEmi: new Date('2026-12-21T13:00:00Z'), dCompet: '2026-12-21', cLocEmi: '3524402', serie: '49999', nDPS: '1',
      prestador: { cnpj: CNPJ, opSimpNac: 3, regApTribSN: 1, regEspTrib: 0 },
      servico: { cTribNac: '130501', descricao: 'teste', cLocPrestacao: '3524402' },
      valores: { vServ: 10, tpRetISSQN: 1, pTotTribSN: 6 },
    };
    expect(buildDps(base).versao).toBe('1.01'); // sem chave e sem forçar: como antes
    expect(buildDps({ ...base, leiaute: 'v1.02-PRODREST-20261208' }).versao).toBe('1.02');
  });
});
