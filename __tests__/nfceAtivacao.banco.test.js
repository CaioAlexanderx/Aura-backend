// ============================================================
// AURA. — A loja liga a própria NFC-e (F1-8, migration 527) — Postgres real
//
//   1. acesso: outra empresa 403 em toda rota; conta sem CNPJ
//   2. passo 1: IE ausente, ISENTO, zeros e tamanho; CEP de outro estado
//   3. passo 2: CSC cifrado, nunca devolvido nem em log ou auditoria
//   4. passo 3: série e número; número não volta; série de aparelho
//   5. passo 4: certificado de outra raiz não chega à Sefaz; filial com o da
//      matriz passa; homologação nunca entra
//   6. ligar: sem teste, vencido, config mudada; grava produção e auditoria
//   7. estado que a equipe liga: pedido idempotente e a lista da equipe
//   8. loja já ativa intocada; troca pede teste novo sem desligar
//   9. rejeição da primeira nota devolve o item a pendente
//
// Tudo dentro de UMA transação revertida no afterAll. Sefaz, CEP e consulta
// do CNPJ sempre de mentira. Dados fictícios.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/services/sefazSp', () => ({ statusServico: jest.fn() }));
jest.mock('../src/services/ibgePeloCep', () => ({ ibgePeloCep: jest.fn() }));
jest.mock('../src/services/nfseNacional/municipio', () => ({
  ...jest.requireActual('../src/services/nfseNacional/municipio'),
  ibgePeloNome: jest.fn(async () => null),
}));
jest.mock('../src/middleware/auth', () => ({
  ...jest.requireActual('../src/middleware/auth'),
  requireAuth: (req, res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const { gerarA1 } = require('../tests/helpers/certA1Teste');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
const CNPJ = '11222333000181';
const CNPJ_FILIAL = '11222333000262';
const CSC = 'AbCdEf12-3456-7890-ABCD-EF1234569F2A';

let pool;
let client;
let app;
let rota;
let sefazSp;
let ibgePeloCep;
let lookupDadosFiscais;
let usuario;
const dona = uuid();
const estranha = uuid();
const vendedora = uuid();
const impressos = [];
const certs = {}; // gerar a chave demora: uma vez por CNPJ, no beforeAll

// Uma consulta por vez, cada uma no próprio savepoint (a transação inteira é
// revertida no fim). O BEGIN/COMMIT das rotas vira savepoint também.
let fila = Promise.resolve();
function emFila(fn) {
  const vez = fila.then(fn);
  fila = vez.catch(() => {});
  return vez;
}
async function umaConsulta(sql, params) {
  await client.query('SAVEPOINT q');
  try {
    const r = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT q');
    return r;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT q');
    throw e;
  }
}
const q = (sql, params) => emFila(() => umaConsulta(sql, params));
const clienteDaRota = {
  query: (sql, params) => emFila(() => {
    if (sql === 'BEGIN') return client.query('SAVEPOINT rota');
    if (sql === 'COMMIT') return client.query('RELEASE SAVEPOINT rota');
    if (sql === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT rota');
    return umaConsulta(sql, params);
  }),
  release: () => {},
};

const base = (cid) => `/companies/${cid}/nfce/ativacao`;
const endereco = { ie: '148.392.017.115', cep: '01304-001', rua: 'Rua Teste', numero: '10', complemento: '', bairro: 'Centro', cidade: 'São Paulo', confirmado: true };
const item = (pr, chave) => pr.itens.find((i) => i.chave === chave);

async function novaEmpresa({ cnpj = CNPJ, uf = 'SP', certCnpj = cnpj, dono = dona, ie = null } = {}) {
  const id = uuid();
  // O CNPJ é único: a empresa do teste anterior devolve o dela.
  await q('UPDATE companies SET cnpj = NULL WHERE cnpj = $1', [cnpj]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, cnpj, plan, address_state, inscricao_estadual)
           VALUES ($1, $2, 'Loja Fictícia Ltda', $3, 'essencial', $4, $5)`, [id, dono, cnpj, uf, ie]);
  if (certCnpj) {
    const { encryptBuffer, encryptString } = require('../src/utils/secretCrypto');
    const a1 = certs[certCnpj];
    const { enc, iv } = encryptBuffer(a1.pfx);
    await q(`INSERT INTO company_certificates (company_id, pfx_enc, pfx_iv, password_enc, not_before, not_after, subject_cn)
             VALUES ($1, $2, $3, $4, now() - interval '1 day', $5, $6)`,
      [id, enc, iv, encryptString(a1.senha), a1.notAfter, `EMPRESA TESTE LTDA:${certCnpj}`]);
  }
  return id;
}

async function preparar(opts = {}) {
  const id = await novaEmpresa(opts);
  let r = await request(app).put(base(id) + '/dados').send({ ...endereco, ...(opts.dados || {}) });
  expect(r.status).toBe(200);
  r = await request(app).put(base(id) + '/csc').send({ csc_id: '000001', csc_token: CSC, ...(opts.csc || {}) });
  expect(r.status).toBe(200);
  r = await request(app).put(base(id) + '/numeracao').send({ modo: 'nova' });
  expect(r.status).toBe(200);
  return id;
}
async function ligada(opts) {
  const id = await preparar(opts);
  expect((await request(app).post(base(id) + '/testar')).body.resultado.ok).toBe(true);
  const r = await request(app).post(base(id) + '/ligar').send({});
  expect(r.status).toBe(200);
  return id;
}
const config = async (id) => (await q('SELECT * FROM nfce_config WHERE company_id = $1', [id])).rows[0];

beforeAll(async () => {
  process.env.CERT_MASTER_KEY = 'a1'.repeat(32);
  for (const c of [CNPJ, '99888777000166']) certs[c] = gerarA1({ cnpj: c });
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const dbMock = require('../src/config/database');
  dbMock.query.mockImplementation((sql, params) => emFila(() => umaConsulta(sql, params)));
  dbMock.connect.mockImplementation(async () => clienteDaRota);
  // Em produção existe; nenhuma migration a cria.
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS ibge_code TEXT');
  for (const [id, nome] of [[dona, 'Dona'], [estranha, 'Outra'], [vendedora, 'Vendedora']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`, [id, `fixture-${id}@example.test`, nome]);
  }

  sefazSp = require('../src/services/sefazSp');
  ({ ibgePeloCep } = require('../src/services/ibgePeloCep'));
  ({ lookupDadosFiscais } = require('../src/services/cnpj'));
  rota = require('../src/routes/nfceAtivacao');
  const { requireCompanyAccess } = require('../src/middleware/auth');
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = usuario; next(); });
  app.use('/companies/:id/nfce/ativacao', requireCompanyAccess(), rota);
  app.use('/admin/aura-notas', require('../src/routes/adminAuraNotas'));
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { impressos.push(a.map(String).join(' ')); });
}, 60000);

beforeEach(() => {
  usuario = { id: dona, role: 'client' };
  rota._limparMemoria();
  sefazSp.statusServico.mockReset().mockResolvedValue({ cStat: '107', xMotivo: 'Servico em Operacao', online: true });
  ibgePeloCep.mockReset().mockResolvedValue({ ibge: '3550308', uf: 'SP', municipio: 'São Paulo' });
  lookupDadosFiscais.mockReset().mockRejectedValue(new Error('sem rede'));
});

afterAll(async () => {
  jest.restoreAllMocks();
  try { await fila; } catch (_) { /* já respondido */ }
  await client.query('ROLLBACK');
  client.release();
  await pool.end();
});

describe('acesso', () => {
  test('funcionária da loja vê, mas só a dona (ou a equipe) grava, testa, liga ou pede', async () => {
    const id = await preparar();
    const antes = await config(id);
    await q(`INSERT INTO company_members (company_id, user_id, role_label, is_active) VALUES ($1, $2, 'Vendedora', true)`, [id, vendedora]);
    usuario = { id: vendedora, role: 'client' };
    expect((await request(app).get(base(id))).body).toMatchObject({ pode_configurar: false });
    const escrita = [
      ['put', '/dados', endereco], ['put', '/csc', { csc_id: '1', csc_token: CSC }], ['put', '/numeracao', { modo: 'nova' }],
      ['post', '/testar', {}], ['post', '/ligar', {}], ['post', '/pedir', {}],
    ];
    for (const [metodo, r, corpo] of escrita) {
      const resp = await request(app)[metodo](base(id) + r).send(corpo);
      expect([r, resp.status, resp.body.code]).toEqual([r, 403, 'APENAS_DONO']);
    }
    expect(await config(id)).toEqual(antes);
    expect(sefazSp.statusServico).not.toHaveBeenCalled();

    usuario = { id: estranha, role: 'admin', is_staff: true };
    expect((await request(app).get(base(id))).body.pode_configurar).toBe(true);
    expect((await request(app).put(base(id) + '/numeracao').send({ modo: 'nova' })).status).toBe(200);
  });

  test('usuária de outra empresa: 403 em toda rota e nada muda', async () => {
    const id = await preparar();
    const antes = await config(id);
    usuario = { id: estranha, role: 'client' };
    const chamadas = [
      request(app).get(base(id)), request(app).get(base(id) + '/dados-do-cnpj'),
      request(app).put(base(id) + '/dados').send(endereco),
      request(app).put(base(id) + '/csc').send({ csc_id: '1', csc_token: CSC }),
      request(app).put(base(id) + '/numeracao').send({ modo: 'nova' }),
      request(app).post(base(id) + '/testar'), request(app).post(base(id) + '/ligar'), request(app).post(base(id) + '/pedir'),
    ];
    for (const c of chamadas) expect((await c).status).toBe(403);
    expect(await config(id)).toEqual(antes);
    expect(sefazSp.statusServico).not.toHaveBeenCalled();
  });

  test('conta sem CNPJ: leitura diz sem_cnpj; gravação responde CNPJ_REQUIRED', async () => {
    const id = await novaEmpresa({ cnpj: null, certCnpj: null });
    const r = await request(app).get(base(id));
    expect(r.body).toMatchObject({ situacao: 'sem_cnpj' });
    const g = await request(app).put(base(id) + '/dados').send(endereco);
    expect(g.status).toBe(400);
    expect(g.body.code).toBe('CNPJ_REQUIRED');
  });

  test('a rota vem antes de /nfce, que tem GET /:nfceId', () => {
    const src = require('fs').readFileSync(require.resolve('../src/routes/private.js'), 'utf8');
    expect(src.indexOf("'/nfce/ativacao'")).toBeGreaterThan(0);
    expect(src.indexOf("'/nfce/ativacao'")).toBeLessThan(src.indexOf("router.use('/nfce',"));
  });
});

describe('passo 1 — dados da empresa', () => {
  test('loja nova começa com CNPJ e certificado prontos', async () => {
    const id = await novaEmpresa({ uf: null });
    const { body } = await request(app).get(base(id));
    expect(body.itens.filter((i) => i.pronto).map((i) => i.chave)).toEqual(['cnpj', 'certificado']);
    expect(body).toMatchObject({ situacao: 'em_preparo', caminho: null, prontos: 2, total: 7 });
    expect(item(body, 'teste').bloqueado).toBe(true);
    await q(`UPDATE companies SET tax_regime = 'mei' WHERE id = $1`, [id]);
    expect((await request(app).get(base(id))).body.empresa.mei).toBe(true);
  });

  test.each([['', /Falta a inscrição/], ['ISENTO', /Falta a inscrição/], ['isenta', /Falta a inscrição/],
    ['000000000000', /Falta a inscrição/], ['12345', /tem 12 números/]])('IE "%s" não vale', async (ie, frase) => {
    const id = await novaEmpresa();
    const r = await request(app).put(base(id) + '/dados').send({ ...endereco, ie });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'DADOS_INVALIDOS', campo: 'ie' });
    expect(r.body.error).toMatch(frase);
    expect(await config(id)).toBeUndefined();
  });

  test('IE ISENTO ou só zeros que já estava gravada não conta como pronta', async () => {
    for (const ie of ['ISENTO', '000000000000']) {
      const id = await novaEmpresa({ ie });
      const { body } = await request(app).get(base(id));
      expect(item(body, 'ie')).toMatchObject({ pronto: false, motivo: 'falta_ie' });
      expect(body.dados.ie).toBeNull();
    }
  });

  test('confirmar grava empresa, IBGE pelo CEP e config desligada em homologação', async () => {
    const id = await novaEmpresa({ uf: null });
    const r = await request(app).put(base(id) + '/dados').send(endereco);
    expect(r.status).toBe(200);
    expect(r.body.dados).toMatchObject({ ie: '148392017115', cep: '01304001', uf: 'SP', ibge: '3550308' });
    expect(item(r.body, 'ie').pronto && item(r.body, 'endereco').pronto).toBe(true);
    expect(await config(id)).toMatchObject({ is_active: false, ambiente: 'homologacao', uf: 'SP' });
  });

  test('CEP de outro estado e falta de confirmação são recusados com gentileza', async () => {
    const id = await novaEmpresa();
    ibgePeloCep.mockResolvedValue({ ibge: '1600303', uf: 'AP', municipio: 'Macapá' });
    let r = await request(app).put(base(id) + '/dados').send(endereco);
    expect(r.body).toMatchObject({ campo: 'cep' });
    r = await request(app).put(base(id) + '/dados').send({ ...endereco, confirmado: false });
    expect(r.body).toMatchObject({ campo: 'confirmado' });
  });

  test('dados-do-cnpj traz estado, endereço, IBGE e a IE ativa do estado; não grava', async () => {
    const id = await novaEmpresa({ uf: null });
    lookupDadosFiscais.mockResolvedValue({
      address_street: 'Rua da Consulta', address_number: '5', address_complement: '', address_district: 'Centro',
      address_city: 'São Paulo', address_state: 'SP', address_zip: '01304001', ibge: '3550308',
      inscricoes: [{ uf: 'RJ', numero: '86412305', ativa: true }, { uf: 'SP', numero: '148.392.017.115', ativa: true }],
    });
    const r = await request(app).get(base(id) + '/dados-do-cnpj');
    expect(r.body).toMatchObject({
      consulta: 'ok', ie_inativa: false, origem: { ie: 'cnpj', endereco: 'cnpj' },
      dados: { ie: '148392017115', uf: 'SP', rua: 'Rua da Consulta', ibge: '3550308' },
    });
    expect((await request(app).get(base(id))).body.dados.rua).toBeNull();
  });

  test.each([
    ['simples_nacional', 'mei', 'receita', { cadastro: 'simples_nacional', receita: 'mei' }],
    ['lucro_presumido', 'mei', 'receita', { cadastro: 'normal', receita: 'mei' }],
    ['mei', 'mei', 'receita', null],
    ['lucro_real', 'lucro_presumido', 'receita', null],
    ['mei', 'simples_nacional', 'estimado', null],
  ])('regime na Aura %s, na Receita %s (%s) → %j, e nada é gravado', async (cadastro, receita, fonte, esperado) => {
    const id = await novaEmpresa();
    await q('UPDATE companies SET tax_regime = $2 WHERE id = $1', [id, cadastro]);
    lookupDadosFiscais.mockResolvedValueOnce({ address_state: 'SP', inscricoes: [], suggested_regime: receita, regime_fonte: fonte });
    const r = await request(app).get(base(id) + '/dados-do-cnpj');
    expect(r.body.regime_diverge).toEqual(esperado);
    expect((await q('SELECT tax_regime FROM companies WHERE id = $1', [id])).rows[0].tax_regime).toBe(cadastro);
  });

  test('IE inativa não é sugerida; consulta fora do ar não derruba a tela', async () => {
    const id = await novaEmpresa();
    lookupDadosFiscais.mockResolvedValueOnce({ address_state: 'SP', inscricoes: [{ uf: 'SP', numero: '148392017115', ativa: false }] });
    let r = await request(app).get(base(id) + '/dados-do-cnpj');
    expect(r.body).toMatchObject({ ie_inativa: true, dados: { ie: null } });
    rota._limparMemoria();
    r = await request(app).get(base(id) + '/dados-do-cnpj');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ consulta: 'falhou', dados: { ie: null } });
  });
});

describe('passo 2 — CSC', () => {
  test('grava cifrado e só devolve os 4 últimos caracteres; nada em log nem auditoria', async () => {
    const id = await novaEmpresa();
    await request(app).put(base(id) + '/dados').send(endereco);
    await q("UPDATE nfce_config SET csc_token = 'LEGADO-EM-CLARO-0001' WHERE company_id = $1", [id]);
    const r = await request(app).put(base(id) + '/csc').send({ csc_id: '000001', csc_token: CSC });
    const g = await request(app).get(base(id));
    expect(g.body.csc).toEqual({ id: '000001', final: '9F2A' });
    const c = await config(id);
    expect(c.csc_token).toBeNull();
    expect(c.csc_token_enc).toBeTruthy();
    expect(c.csc_token_enc).not.toContain(CSC);
    const { rows } = await q('SELECT detail, metadata FROM audit_log WHERE company_id = $1', [id]);
    const tudo = [r.text, g.text, JSON.stringify(rows), impressos.join('\n')].join('\n');
    expect(tudo).not.toContain(CSC);
    expect(tudo).not.toContain(CSC.slice(0, 12));
    expect(tudo).not.toContain(c.csc_token_enc);
  });

  test('código curto: 422 sem repetir o que foi digitado', async () => {
    const id = await novaEmpresa();
    await request(app).put(base(id) + '/dados').send(endereco);
    const r = await request(app).put(base(id) + '/csc').send({ csc_id: '1', csc_token: 'CURTO-123' });
    expect(r.body).toMatchObject({ campo: 'csc_token' });
    expect(r.text).not.toContain('CURTO-123');
  });

  test('MG: o CSC fica salvo, mas o item espera a liberação da produção', async () => {
    ibgePeloCep.mockResolvedValue({ ibge: '3106200', uf: 'MG', municipio: 'Belo Horizonte' });
    const id = await preparar({ uf: 'MG', dados: { ie: '0623079040081' } });
    let { body } = await request(app).get(base(id));
    expect(item(body, 'csc')).toMatchObject({ pronto: false, motivo: 'liberar_producao' });
    expect(body.csc.final).toBe('9F2A');
    ({ body } = await request(app).put(base(id) + '/csc').send({ producao_liberada: true }));
    expect(item(body, 'csc').pronto).toBe(true);
  });
});

describe('passo 3 — numeração', () => {
  let id;
  beforeEach(async () => {
    id = await novaEmpresa();
    await request(app).put(base(id) + '/dados').send(endereco);
  });
  const num = (body) => request(app).put(base(id) + '/numeracao').send(body);

  test('primeira vez: série 2, número 1; já emitia: último + 1', async () => {
    expect((await num({ modo: 'nova' })).body.numeracao).toEqual({ modo: 'nova', serie: 2, proximo_numero: 1 });
    expect((await num({ modo: 'continua', serie: '1', ultimo_numero: '1.284' })).body.numeracao)
      .toEqual({ modo: 'continua', serie: 1, proximo_numero: 1285 });
    expect((await num({ modo: 'serie_propria', serie: 5 })).body.numeracao).toMatchObject({ serie: 5, proximo_numero: 1 });
  });

  test('o número não volta abaixo do que a Aura já usou na série', async () => {
    await q(`INSERT INTO nfce_emissions (company_id, numero, serie, tipo, status) VALUES ($1, 50, 1, 'nfce', 'autorizada'), ($1, 7, 2, 'nfce', 'autorizada')`, [id]);
    const r = await num({ modo: 'continua', serie: 1, ultimo_numero: 10 });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'NUMERO_NAO_VOLTA', proximo_numero: 51 });
    expect((await num({ modo: 'nova' })).body.numeracao).toMatchObject({ serie: 2, proximo_numero: 8 });
  });

  test('série de um computador do Caixa: 409 gentil e a numeração fica como estava', async () => {
    await num({ modo: 'nova' });
    const dev = 'dev_' + '0'.repeat(26);
    await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma) VALUES ($1, $2, 'Caixa 1', 'windows')`, [dev, id]);
    await q('INSERT INTO nfce_series_aparelho (company_id, device_id, serie) VALUES ($1, $2, 107)', [id, dev]);
    const r = await num({ modo: 'serie_propria', serie: 107 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('SERIE_DE_APARELHO');
    expect(r.body.error).not.toMatch(/offline|aparelho|device/i);
    expect((await config(id)).serie_sefaz_sp).toBe(2);
  });

  test.each([[{ modo: 'continua', serie: 1 }, 'ultimo_numero'], [{ modo: 'continua', serie: 0, ultimo_numero: 1 }, 'serie'],
    [{ modo: 'serie_propria', serie: 900 }, 'serie'], [{}, 'modo']])('%j é recusado em %s', async (body, campo) => {
    expect((await num(body)).body).toMatchObject({ code: 'DADOS_INVALIDOS', campo });
  });
});

describe('passo 4 — testar e ligar', () => {
  test('caminho feliz: produção, provider nulo, automática desligada e auditoria sem CSC', async () => {
    const id = await preparar();
    const t = await request(app).post(base(id) + '/testar');
    expect(t.body.resultado).toMatchObject({ ok: true, motivo: null });
    expect(t.body.prontidao.teste.valido).toBe(true);
    // A pergunta vai para a produção, e a config continua em homologação até ligar.
    expect(sefazSp.statusServico.mock.calls[0][0].config).toMatchObject({ ambiente: 'producao', uf: 'SP' });
    expect((await config(id)).ambiente).toBe('homologacao');
    expect((await config(id)).is_active).toBe(false);

    const r = await request(app).post(base(id) + '/ligar').send({});
    expect(r.body).toMatchObject({ ligada: true, ja_estava: false, prontidao: { situacao: 'ativa', prontos: 7, ambiente: 'producao', emissao_automatica: false } });
    expect(await config(id)).toMatchObject({ is_active: true, ambiente: 'producao', provider: null, auto_emit_nfce: false });
    const { rows } = await q(`SELECT user_id, metadata FROM audit_log WHERE company_id = $1 AND action = 'nfce.ligada_pela_loja'`, [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(dona);
    expect(JSON.stringify(rows)).not.toContain(CSC);
  });

  test('a emissão automática só liga se a loja pedir', async () => {
    const id = await preparar();
    await request(app).post(base(id) + '/testar');
    await request(app).post(base(id) + '/ligar').send({ emissao_automatica: true });
    expect((await config(id)).auto_emit_nfce).toBe(true);
  });

  test('sem teste, com teste que não passou, vencido ou de config mudada: não liga', async () => {
    const id = await preparar();
    const ligar = async () => (await request(app).post(base(id) + '/ligar').send({})).body;
    expect(await ligar()).toMatchObject({ code: 'TESTE_NECESSARIO', motivo: 'sem_teste' });

    sefazSp.statusServico.mockResolvedValueOnce({ cStat: '108', xMotivo: 'Paralisado', online: false });
    const ruim = await request(app).post(base(id) + '/testar');
    expect(ruim.status).toBe(200);
    expect(ruim.body.resultado).toMatchObject({ ok: false, motivo: 'sefaz' });
    expect(await ligar()).toMatchObject({ motivo: 'nao_passou' });

    await request(app).post(base(id) + '/testar');
    await q(`UPDATE nfce_ativacao SET teste_em = clock_timestamp() - interval '16 minutes' WHERE company_id = $1`, [id]);
    expect(await ligar()).toMatchObject({ motivo: 'vencido' });

    // Cada mudança, sozinha, invalida o teste.
    await q('UPDATE companies SET cnpj = NULL WHERE cnpj = $1', [CNPJ_FILIAL]);
    const mudancas = [
      () => request(app).put(base(id) + '/csc').send({ csc_id: '000002', csc_token: CSC }),
      () => request(app).put(base(id) + '/numeracao').send({ modo: 'continua', serie: 2, ultimo_numero: 9 }),
      () => request(app).put(base(id) + '/dados').send({ ...endereco, numero: '11' }),
      () => q(`UPDATE company_certificates SET updated_at = now() + interval '1 hour' WHERE company_id = $1`, [id]),
      () => q(`UPDATE companies SET cnpj = $2 WHERE id = $1`, [id, CNPJ_FILIAL]),
    ];
    for (const mudar of mudancas) {
      rota._limparMemoria();
      expect((await request(app).post(base(id) + '/testar')).body.resultado.ok).toBe(true);
      await mudar();
      expect(await ligar()).toMatchObject({ code: 'TESTE_NECESSARIO', motivo: 'mudou' });
    }
    expect((await config(id)).is_active).toBe(false);
  });

  test('com item pendente não testa nem liga, e a Sefaz não é chamada', async () => {
    const id = await novaEmpresa();
    await request(app).put(base(id) + '/dados').send(endereco);
    for (const rotaPost of ['/testar', '/ligar']) {
      const r = await request(app).post(base(id) + rotaPost).send({});
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: 'ITENS_PENDENTES', itens: ['csc', 'numeracao'] });
    }
    expect(sefazSp.statusServico).not.toHaveBeenCalled();
  });

  test('certificado de outra empresa: item pendente; filial com o da matriz passa', async () => {
    const id = await novaEmpresa({ certCnpj: '99888777000166' });
    const { body } = await request(app).get(base(id));
    expect(item(body, 'certificado')).toMatchObject({ pronto: false, motivo: 'outra_empresa' });

    const filial = await preparar({ cnpj: CNPJ_FILIAL, certCnpj: CNPJ });
    expect((await request(app).post(base(filial) + '/testar')).body.resultado.ok).toBe(true);
  });

  test('nome do certificado sem CNPJ: quem decide é o arquivo aberto, antes da Sefaz', async () => {
    const id = await preparar({ certCnpj: CNPJ });
    // O nome gravado não diz o CNPJ, e o arquivo é de outra raiz.
    const { encryptBuffer } = require('../src/utils/secretCrypto');
    const outro = encryptBuffer(certs['99888777000166'].pfx);
    await q(`UPDATE company_certificates SET subject_cn = 'EMPRESA SEM NUMERO', pfx_enc = $2, pfx_iv = $3 WHERE company_id = $1`, [id, outro.enc, outro.iv]);
    const r = await request(app).post(base(id) + '/testar');
    expect(r.body.resultado).toMatchObject({ ok: false, motivo: 'certificado_outra_empresa', cnpj_do_certificado: '99888777000166' });
    expect(sefazSp.statusServico).not.toHaveBeenCalled();
  });

  test('Sefaz fora do ar é diagnóstico (200), e muitos testes seguidos pedem pausa', async () => {
    const id = await preparar();
    sefazSp.statusServico.mockRejectedValue(new Error('ECONNRESET segredo-interno'));
    for (let i = 0; i < 8; i++) {
      const r = await request(app).post(base(id) + '/testar');
      expect(r.status).toBe(200);
      expect(r.text).not.toContain('segredo-interno');
    }
    expect((await request(app).post(base(id) + '/testar')).status).toBe(429);
  });
});

describe('estado que a equipe liga', () => {
  test('pede uma vez só; a equipe vê; testar e ligar são recusados', async () => {
    ibgePeloCep.mockResolvedValue({ ibge: '4106902', uf: 'PR', municipio: 'Curitiba' });
    const id = await preparar({ uf: 'PR', dados: { ie: '1234567890' } });
    const antes = await request(app).get(base(id));
    expect(antes.body).toMatchObject({ caminho: 'equipe', situacao: 'em_preparo' });
    expect(item(antes.body, 'teste')).toMatchObject({ motivo: 'pedir', bloqueado: false });
    for (const r of ['/testar', '/ligar']) {
      expect((await request(app).post(base(id) + r).send({})).body.code).toBe('CAMINHO_DA_EQUIPE');
    }
    const um = await request(app).post(base(id) + '/pedir');
    expect(um.body).toMatchObject({ ja_existia: false, pedido: { status: 'pendente' }, prontidao: { situacao: 'com_a_equipe' } });
    const dois = await request(app).post(base(id) + '/pedir');
    expect(dois.body.ja_existia).toBe(true);
    expect((await q('SELECT count(*)::int AS n FROM nfce_ativacao_pedidos WHERE company_id = $1', [id])).rows[0].n).toBe(1);

    expect((await request(app).get('/admin/aura-notas/pedidos-ativacao')).status).toBe(403);
    usuario = { id: dona, role: 'admin', is_staff: true };
    let lista = await request(app).get('/admin/aura-notas/pedidos-ativacao');
    expect(lista.body.pedidos).toEqual([expect.objectContaining({ company_id: id, uf: 'PR', status: 'pendente' })]);
    await q('UPDATE nfce_config SET is_active = true WHERE company_id = $1', [id]);
    lista = await request(app).get('/admin/aura-notas/pedidos-ativacao');
    expect(lista.body.pedidos).toEqual([]);
  });

  test.each(['lucro_presumido', 'lucro_real'])('%s em estado da emissão própria: a equipe liga, não a loja', async (regime) => {
    const id = await preparar();
    await q('UPDATE companies SET tax_regime = $2 WHERE id = $1', [id, regime]);
    expect((await request(app).get(base(id))).body).toMatchObject({ caminho: 'equipe', caminho_motivo: 'regime' });
    for (const r of ['/testar', '/ligar']) {
      const { body } = await request(app).post(base(id) + r).send({});
      expect(body.code).toBe('CAMINHO_DA_EQUIPE');
      expect(body.error).toContain('Para a sua empresa');
    }
    expect((await config(id)).is_active).toBe(false);
    expect((await request(app).post(base(id) + '/pedir')).body.prontidao.situacao).toBe('com_a_equipe');
    await q('UPDATE nfce_config SET is_active = true WHERE company_id = $1', [id]);
    expect((await request(app).get(base(id))).body).toMatchObject({ situacao: 'ativa', caminho: 'propria', caminho_motivo: null });
  });

  test('loja que a equipe desligou só volta pela equipe', async () => {
    const id = await ligada();
    const fiscal = (corpo) => {
      usuario = { id: dona, role: 'admin', is_staff: true };
      return request(app).put(`/admin/aura-notas/${id}/fiscal`).send(corpo);
    };
    expect((await fiscal({ is_active: false })).status).toBe(200);
    usuario = { id: dona, role: 'client' };
    expect((await request(app).get(base(id))).body).toMatchObject({ caminho: 'equipe', caminho_motivo: 'reativacao' });
    expect((await request(app).post(base(id) + '/ligar').send({})).body.code).toBe('CAMINHO_DA_EQUIPE');
    expect((await config(id)).is_active).toBe(false);
    expect((await fiscal({ is_active: true })).status).toBe(200);
    expect((await request(app).get(base(id))).body).toMatchObject({ situacao: 'ativa', caminho_motivo: null });
    expect((await q('SELECT desligada_em FROM nfce_ativacao WHERE company_id = $1', [id])).rows[0].desligada_em).toBeNull();
  });

  test('os textos nunca dizem que o estado não é atendido', async () => {
    const srcs = ['../src/routes/nfceAtivacao.js', '../src/services/nfceProntidao.js'].map((f) => require('fs').readFileSync(require.resolve(f), 'utf8'));
    expect(srcs.join('\n')).not.toMatch(/não atendid|indisponível/i);
  });

  test('em estado da emissão própria não se pede à equipe', async () => {
    const id = await preparar();
    expect((await request(app).post(base(id) + '/pedir')).body.code).toBe('CAMINHO_PROPRIO');
  });
});

describe('loja que já emite', () => {
  async function ativaPelaEquipe() {
    const id = await novaEmpresa({ ie: '148392017115' });
    await q(`UPDATE companies SET ibge_code = '3550308' WHERE id = $1`, [id]);
    await q(`INSERT INTO nfce_config (company_id, is_active, ambiente, provider, uf, csc_id, csc_token, serie_sefaz_sp, next_number_sefaz_sp, auto_emit_nfce)
             VALUES ($1, true, 'producao', 'sefaz_sp', 'SP', '000001', $2, 2, 340, true)`, [id, CSC]);
    return id;
  }

  test('ligada pela equipe: tudo pronto, e ligar de novo não muda nada', async () => {
    const id = await ativaPelaEquipe();
    const antes = await config(id);
    const { body } = await request(app).get(base(id));
    expect(body).toMatchObject({ situacao: 'ativa', prontos: 7, pede_teste_novo: false, emissao_automatica: true, ativada_em: null });
    expect(JSON.stringify(body)).not.toContain(CSC);
    const r = await request(app).post(base(id) + '/ligar').send({ emissao_automatica: false });
    expect(r.body).toMatchObject({ ligada: true, ja_estava: true });
    expect(await config(id)).toEqual(antes);
  });

  test('emite pelo parceiro, sem CSC nem certificado na Aura: também vê tudo pronto; sem IE, não', async () => {
    const id = await novaEmpresa({ ie: '148392017115', certCnpj: null });
    await q(`INSERT INTO nfce_config (company_id, is_active, ambiente, provider, uf) VALUES ($1, true, 'producao', 'nuvemfiscal', 'SP')`, [id]);
    expect((await request(app).get(base(id))).body).toMatchObject({ situacao: 'ativa', prontos: 7, csc: null, certificado: null, numeracao: null });
    await q(`UPDATE companies SET inscricao_estadual = 'ISENTO' WHERE id = $1`, [id]);
    expect(item((await request(app).get(base(id))).body, 'ie')).toMatchObject({ pronto: false, motivo: 'falta_ie' });
  });

  test('trocar o CSC pede teste novo, mas a nota continua ligada e o número não anda para trás', async () => {
    const id = await ativaPelaEquipe();
    let r = await request(app).put(base(id) + '/csc').send({ csc_id: '000002', csc_token: CSC });
    expect(r.body).toMatchObject({ situacao: 'ativa', pede_teste_novo: true });
    expect(item(r.body, 'teste')).toMatchObject({ pronto: false, motivo: 'testar_de_novo', bloqueado: false });
    expect(await config(id)).toMatchObject({ is_active: true, ambiente: 'producao', provider: 'sefaz_sp', next_number_sefaz_sp: 340 });
    for (const corpo of [{ modo: 'continua', serie: 2, ultimo_numero: 100 }, { modo: 'continua', serie: 2, ultimo_numero: 999999998 }, { modo: 'nova' }, { modo: 'serie_propria', serie: 5 }]) {
      r = await request(app).put(base(id) + '/numeracao').send(corpo);
      expect([r.status, r.body.code]).toEqual([409, 'NUMERACAO_EM_USO']);
    }
    expect(await config(id)).toMatchObject({ serie_sefaz_sp: 2, next_number_sefaz_sp: 340 });
    r = await request(app).post(base(id) + '/testar');
    expect(r.body.prontidao).toMatchObject({ pede_teste_novo: false, prontos: 7 });
  });

  test('a nota emitida anda o número e não pede teste novo', async () => {
    const id = await ligada();
    await q('UPDATE nfce_config SET next_number_sefaz_sp = 20 WHERE company_id = $1', [id]);
    expect((await request(app).get(base(id))).body).toMatchObject({ pede_teste_novo: false, prontos: 7, numeracao: { proximo_numero: 20 } });
  });
});

describe('primeira nota recusada', () => {
  async function rejeitar(id, codigo) {
    await q(`INSERT INTO nfce_emissions (company_id, numero, serie, tipo, status, rejection_code, created_at)
             VALUES ($1, 1, 2, 'nfce', 'rejeitada', $2, clock_timestamp() + interval '1 second')`, [id, codigo]);
  }

  test.each([['464', 'csc', 'rejeitado'], ['463', 'csc', 'rejeitado'], ['203', 'csc', 'credenciar'], ['230', 'ie', 'rejeitada'], ['156', 'ie', 'rejeitada']])(
    'rejeição %s devolve %s a pendente sem desligar', async (codigo, chave, motivo) => {
      const id = await ligada();
      await rejeitar(id, codigo);
      const { body } = await request(app).get(base(id));
      expect(item(body, chave)).toMatchObject({ pronto: false, motivo });
      expect(body.situacao).toBe('ativa');
      expect((await config(id)).is_active).toBe(true);
    });

  test('corrigir o CSC ou ter uma nota autorizada limpa o item', async () => {
    const id = await ligada();
    await rejeitar(id, '464');
    await q(`UPDATE nfce_ativacao SET csc_salvo_em = clock_timestamp() + interval '2 seconds' WHERE company_id = $1`, [id]);
    expect(item((await request(app).get(base(id))).body, 'csc').pronto).toBe(true);

    const outra = await ligada();
    await rejeitar(outra, '230');
    await q(`INSERT INTO nfce_emissions (company_id, numero, serie, tipo, status, created_at)
             VALUES ($1, 2, 2, 'nfce', 'autorizada', clock_timestamp() + interval '3 seconds')`, [outra]);
    expect(item((await request(app).get(base(outra))).body, 'ie').pronto).toBe(true);
  });

  test('179 e 180 têm mensagem própria e não mexem nos itens', async () => {
    const { lookup } = require('../src/services/sefazSp/rejectionCatalog');
    expect(lookup('180')).toMatchObject({ conhecida: true, quem: 'aura' });
    expect(lookup('179')).toMatchObject({ conhecida: true, quem: 'config' });
    const id = await ligada();
    await rejeitar(id, '180');
    expect((await request(app).get(base(id))).body.prontos).toBe(7);
  });

  test('rejeição de produto (NCM) não mexe nos itens', async () => {
    const id = await ligada();
    await rejeitar(id, '778');
    expect((await request(app).get(base(id))).body.prontos).toBe(7);
  });
});

test('sem a migration 527, 503 ATIVACAO_INDISPONIVEL', async () => {
  const id = await novaEmpresa();
  const dbMock = require('../src/config/database');
  const real = dbMock.query.getMockImplementation();
  dbMock.query.mockImplementation((sql, params) => (/nfce_ativacao/.test(sql)
    ? Promise.reject(Object.assign(new Error('relation does not exist'), { code: '42P01' }))
    : real(sql, params)));
  const r = await request(app).get(base(id));
  dbMock.query.mockImplementation(real);
  expect(r.status).toBe(503);
  expect(r.body.code).toBe('ATIVACAO_INDISPONIVEL');
});
