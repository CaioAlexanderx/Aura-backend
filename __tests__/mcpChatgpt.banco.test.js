// ============================================================
// AURA. — App da Aura no ChatGPT (MCP), v1 só leitura — Postgres real
// (migration 489; routes/mcpRaiz.js, routes/mcpConexoes.js, services/mcp/*)
//
// O que este arquivo prova:
//   1. descoberta: metadados .well-known (RFC 9728 e 8414) e o challenge;
//   2. registro dinâmico recusa redirect fora da lista; authorize sem PKCE
//      recusa sem criar pedido; redirect não registrado nunca redireciona;
//   3. fluxo completo pedido -> aprovar -> código -> token -> MCP
//      tools/list e tools/call; código reusado recusa (e derruba a conexão);
//   4. refresh rotativo, e o reuso de um refresh velho revoga a conexão;
//      revogar (RFC 7009 e "Conexões com IA") mata o token na hora;
//   5. 401 com WWW-Authenticate apontando os metadados do recurso;
//   6. conta em teste e em pausa: bloqueadas no aprovar e na chamada;
//   7. vendedora sem Financeiro: "Fica de fora" no consentimento e recusa
//      em get_financial_summary; "todas" negado para quem não pode;
//   8. CPF e telefone mascarados; limite de 60 chamadas por minuto;
//   9. paridade: get_sales_summary = GET /sales/analytics no mesmo período;
//  10. plano: nada fica de fora pelo plano; no Essencial, Clientes básico e o
//      "A receber" do Financeiro sem crediário (override liga o crediário);
//      sem "ver custos" nenhuma ferramenta devolve custo, margem nem lucro;
//      estoque_consulta fica sem Produtos.
// Fixtures fictícias (repo público).
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN = process.env.SUPABASE_DB_URL || 'postgresql://aura_test:aura_test@localhost:5432/aura_test';
const BASE = 'https://api.fixture.test';
const APP = 'https://app.fixture.test';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

jest.setTimeout(120000);

const ID = {
  dono: uuid(), vendedora: uuid(), donoTeste: uuid(), donoPausa: uuid(), gerente: uuid(),
  lojaA: uuid(), lojaB: uuid(), lojaTeste: uuid(), lojaPausa: uuid(),
  prodA: uuid(), prodB: uuid(), cliente: uuid(),
};
const EMPRESAS = [ID.lojaA, ID.lojaB, ID.lojaTeste, ID.lojaPausa];
const USUARIOS = [ID.dono, ID.vendedora, ID.donoTeste, ID.donoPausa, ID.gerente];

const PERM_GERENTE = { painel: true, pdv: true, vendas: true, estoque: true, clientes: true, financeiro: true, custos: false };

let pool;
let app;
const q = (sql, params) => pool.query(sql, params);
const jwtDe = (id) => jwt.sign({ id, role: 'client', plan: 'negocio' }, 'aura-test-secret-2026', { expiresIn: '1h' });

function hojeBrt() { return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10); }
function diasAtras(n) { return new Date(Date.now() - 3 * 3600000 - n * 86400000).toISOString().slice(0, 10); }

async function limpar() {
  const passos = [
    ['DELETE FROM mcp_conexoes WHERE user_id = ANY($1)', [USUARIOS]],
    ['DELETE FROM mcp_oauth_pedidos WHERE client_id IN (SELECT client_id FROM mcp_oauth_clientes WHERE client_name = $1)', ['fixture-mcp']],
    ['DELETE FROM mcp_oauth_clientes WHERE client_name = $1', ['fixture-mcp']],
    ['DELETE FROM nfce_emissions WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE company_id = ANY($1))', [EMPRESAS]],
    ['DELETE FROM sales WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM transactions WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM customers WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM products WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM assinatura_cobrancas WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM company_members WHERE company_id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM companies WHERE id = ANY($1)', [EMPRESAS]],
    ['DELETE FROM users WHERE id = ANY($1)', [USUARIOS]],
  ];
  for (const [sql, params] of passos) {
    try { await q(sql, params); } catch (_) { /* banco descartável */ }
  }
}

// ── OAuth de ponta a ponta ──────────────────────────────────────
function pkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registrar() {
  const r = await request(app).post('/oauth/register').send({ redirect_uris: [REDIRECT], client_name: 'fixture-mcp' });
  expect(r.status).toBe(201);
  return r.body.client_id;
}

async function pedir(clientId, { challenge, state = 'st-123' } = {}) {
  const r = await request(app).get('/oauth/authorize').query({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'aura.read', resource: `${BASE}/mcp`,
  });
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.location);
  expect(`${loc.origin}${loc.pathname}`).toBe(`${APP}/conectar`);
  return loc.searchParams.get('pedido');
}

async function aprovar(pedidoId, userId, escopo) {
  return request(app).post(`/api/v1/oauth/pedidos/${pedidoId}/aprovar`)
    .set('Authorization', `Bearer ${jwtDe(userId)}`).send({ escopo });
}

async function trocar(clientId, code, verifier) {
  return request(app).post('/oauth/token').type('form').send({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier,
  });
}

/** Fluxo inteiro; devolve { clientId, tokens, code, verifier }. */
async function conectar(userId, escopo) {
  const clientId = await registrar();
  const { verifier, challenge } = pkce();
  const pedidoId = await pedir(clientId, { challenge });
  const ap = await aprovar(pedidoId, userId, escopo);
  expect(ap.status).toBe(200);
  const code = new URL(ap.body.redirect).searchParams.get('code');
  const tk = await trocar(clientId, code, verifier);
  expect(tk.status).toBe(200);
  return { clientId, tokens: tk.body, code, verifier };
}

let seqRpc = 0;
function mcp(token, method, params) {
  seqRpc += 1;
  const r = request(app).post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Content-Type', 'application/json');
  if (token) r.set('Authorization', `Bearer ${token}`);
  return r.send({ jsonrpc: '2.0', id: seqRpc, method, params });
}

async function ferramenta(token, name, args = {}) {
  const r = await mcp(token, 'tools/call', { name, arguments: args });
  expect(r.status).toBe(200);
  return r.body.result;
}

// ── fixtures ────────────────────────────────────────────────────
beforeAll(async () => {
  process.env.MCP_PUBLIC_URL = BASE;
  process.env.APP_URL = APP;
  pool = new Pool({ connectionString: CONN.replace('?family=4', ''), max: 6 });
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => pool.query(sql, params));
  db.connect.mockImplementation(() => pool.connect());
  // Coluna de produção que nenhuma migration do repo cria (como em comClientes.banco).
  await q('ALTER TABLE products ADD COLUMN IF NOT EXISTS ncm TEXT');

  await limpar();
  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES
    ($1, $2, 'x', 'Dona Fixture'), ($3, $4, 'x', 'Vendedora Fixture'),
    ($5, $6, 'x', 'Dono Em Teste'), ($7, $8, 'x', 'Dono Em Pausa'), ($9, $10, 'x', 'Gerente Fixture')`,
  [ID.dono, `dona-${ID.dono}@example.test`, ID.vendedora, `vend-${ID.vendedora}@example.test`,
    ID.donoTeste, `teste-${ID.donoTeste}@example.test`, ID.donoPausa, `pausa-${ID.donoPausa}@example.test`,
    ID.gerente, `ger-${ID.gerente}@example.test`]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_status, is_active) VALUES
    ($1, $2, 'Fixture A Ltda', 'Loja Fixture Centro', 'negocio', 'active', true),
    ($3, $2, 'Fixture B Ltda', 'Loja Fixture Shopping', 'negocio', 'active', true),
    ($4, $5, 'Fixture Teste Ltda', 'Loja Em Teste', 'negocio', 'trial', true),
    ($6, $7, 'Fixture Pausa Ltda', 'Loja Em Pausa', 'negocio', 'overdue', true)`,
  [ID.lojaA, ID.dono, ID.lojaB, ID.lojaTeste, ID.donoTeste, ID.lojaPausa, ID.donoPausa]);
  // O gatilho da renovação (migration 393) põe 'active' em todo UPDATE de
  // last_payment_date: a data de pagamento entra por um UPDATE e o atraso por outro.
  await q(`UPDATE companies SET last_payment_date = NOW() - INTERVAL '40 days' WHERE id = $1`, [ID.lojaPausa]);
  await q(`UPDATE companies SET billing_status = 'overdue' WHERE id = $1`, [ID.lojaPausa]);
  await q(`INSERT INTO assinatura_cobrancas (asaas_payment_id, company_id, status, due_date)
           VALUES ($1, $2, 'OVERDUE', $3::date)`, [`pay_fixture_${ID.lojaPausa}`, ID.lojaPausa, diasAtras(10)]);
  // Vendedora da loja A: Caixa, Vendas, Estoque e Clientes; sem Financeiro.
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, status, is_active)
           VALUES ($1, $2, 'vendedor', $3::jsonb, 'active', true)`,
  [ID.lojaA, ID.vendedora, JSON.stringify({ painel: true, pdv: true, vendas: true, estoque: true, clientes: true, financeiro: false })]);
  // Gerente da loja A: tudo, menos "ver custos".
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, status, is_active)
           VALUES ($1, $2, 'gerente', $3::jsonb, 'active', true)`,
  [ID.lojaA, ID.gerente, JSON.stringify(PERM_GERENTE)]);

  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty, unit, is_active, ncm)
           VALUES ($1, $2, 'Vestido Fixture', 100, 40, 3, 'un', true, '61044200'),
                  ($3, $4, 'Bolsa Fixture', 80, 30, 10, 'un', true, NULL)`,
  [ID.prodA, ID.lojaA, ID.prodB, ID.lojaB]);
  await q(`INSERT INTO customers (id, company_id, name, cpf_cnpj, phone, email, street, city)
           VALUES ($1, $2, 'Cliente Fixture', '12345678909', '11988887766', 'cliente@example.test', 'Rua Fixture 1', 'Cidade')`,
  [ID.cliente, ID.lojaA]);

  // Vendas: 2 na loja A (uma com cliente), 1 na B, 1 cancelada na A; todas ontem.
  const venda = async (empresa, prod, qtd, valor, { cliente = null, status = 'completed' } = {}) => {
    const id = uuid();
    await q(`INSERT INTO sales (id, company_id, customer_id, total_amount, discount_amount, payment_method, status, type, created_at)
             VALUES ($1, $2, $3, $4, 0, 'pix', $5, 'sale', NOW() - INTERVAL '1 day')`, [id, empresa, cliente, valor, status]);
    await q(`INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, unit_cost, total_price)
             VALUES ($1, $2, $3, $4, 40, $5)`, [id, prod, qtd, valor / qtd, valor]);
    return id;
  };
  await venda(ID.lojaA, ID.prodA, 2, 200, { cliente: ID.cliente });
  await venda(ID.lojaA, ID.prodA, 1, 100);
  await venda(ID.lojaA, ID.prodA, 1, 100, { status: 'cancelled' });
  await venda(ID.lojaB, ID.prodB, 1, 80);
  await q(`INSERT INTO nfce_emissions (company_id, status, tipo, numero, serie, total_nfce, error_message, rejection_code, created_at)
           VALUES ($1, 'rejeitada', 'nfce', 10, 1, 100, '[778] Rejeicao: NCM inexistente', '778', NOW() - INTERVAL '1 day')`, [ID.lojaA]);

  app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(require('../src/routes/mcpRaiz'));
  const { pedidosRouter, conexoesRouter } = require('../src/routes/mcpConexoes');
  app.use('/api/v1/oauth', pedidosRouter);
  app.use('/api/v1/conexoes-ia', conexoesRouter);
  app.use('/companies/:id/sales/analytics', require('../src/routes/salesAnalytics'));
});

beforeEach(() => {
  require('../src/services/mcp/servidor').zerarLimites();
});

afterAll(async () => {
  await limpar();
  await pool.end();
});

// ── 1. descoberta ───────────────────────────────────────────────
describe('descoberta', () => {
  test('oauth-protected-resource e oauth-authorization-server', async () => {
    const pr = await request(app).get('/.well-known/oauth-protected-resource');
    expect(pr.status).toBe(200);
    expect(pr.body.resource).toBe(`${BASE}/mcp`);
    expect(pr.body.authorization_servers).toEqual([BASE]);

    const as = await request(app).get('/.well-known/oauth-authorization-server');
    expect(as.status).toBe(200);
    expect(as.body).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      registration_endpoint: `${BASE}/oauth/register`,
      revocation_endpoint: `${BASE}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      response_types_supported: ['code'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['aura.read'],
    });
  });

  test('openai-apps-challenge: 404 vazio, texto puro quando definido', async () => {
    delete process.env.OPENAI_APPS_CHALLENGE;
    expect((await request(app).get('/.well-known/openai-apps-challenge')).status).toBe(404);
    process.env.OPENAI_APPS_CHALLENGE = 'desafio-fixture';
    const r = await request(app).get('/.well-known/openai-apps-challenge');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/plain/);
    expect(r.text).toBe('desafio-fixture');
    delete process.env.OPENAI_APPS_CHALLENGE;
  });
});

// ── 2. registro e authorize ─────────────────────────────────────
describe('registro e authorize', () => {
  test('DCR recusa redirect fora da lista e o nome vem do host', async () => {
    const fora = await request(app).post('/oauth/register')
      .send({ redirect_uris: ['https://evil.example/cb'], client_name: 'fixture-mcp' });
    expect(fora.status).toBe(400);
    expect(fora.body.error).toBe('invalid_redirect_uri');
    const http = await request(app).post('/oauth/register')
      .send({ redirect_uris: ['http://chatgpt.com/cb'], client_name: 'fixture-mcp' });
    expect(http.status).toBe(400);

    const ok = await request(app).post('/oauth/register')
      .send({ redirect_uris: [REDIRECT], client_name: 'fixture-mcp' });
    expect(ok.status).toBe(201);
    expect(ok.body.client_name).toBe('ChatGPT');
    expect(ok.body.token_endpoint_auth_method).toBe('none');
  });

  test('authorize sem PKCE recusa, sem criar pedido', async () => {
    const clientId = await registrar();
    const antes = await q('SELECT COUNT(*)::int AS n FROM mcp_oauth_pedidos WHERE client_id = $1', [clientId]);
    const r = await request(app).get('/oauth/authorize').query({
      response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'abc',
    });
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.location);
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get('error')).toBe('invalid_request');
    expect(loc.searchParams.get('state')).toBe('abc');
    const depois = await q('SELECT COUNT(*)::int AS n FROM mcp_oauth_pedidos WHERE client_id = $1', [clientId]);
    expect(depois.rows[0].n).toBe(antes.rows[0].n);

    const plain = await request(app).get('/oauth/authorize').query({
      response_type: 'code', client_id: clientId, redirect_uri: REDIRECT,
      code_challenge: pkce().challenge, code_challenge_method: 'plain',
    });
    expect(new URL(plain.headers.location).searchParams.get('error')).toBe('invalid_request');
  });

  test('pedido inexistente 404; vencido ou já decidido 410 { expirado: true }', async () => {
    const auth = `Bearer ${jwtDe(ID.dono)}`;
    expect((await request(app).get(`/api/v1/oauth/pedidos/${uuid()}`).set('Authorization', auth)).status).toBe(404);
    const clientId = await registrar();
    const pedidoId = await pedir(clientId, { challenge: pkce().challenge });
    await q(`UPDATE mcp_oauth_pedidos SET expira_em = NOW() - INTERVAL '1 minute' WHERE id = $1`, [pedidoId]);
    const g = await request(app).get(`/api/v1/oauth/pedidos/${pedidoId}`).set('Authorization', auth);
    expect(g.status).toBe(410);
    expect(g.body.expirado).toBe(true);
    const a = await aprovar(pedidoId, ID.dono, ID.lojaA);
    expect(a.status).toBe(410);
    expect(a.body.expirado).toBe(true);
  });

  test('redirect não registrado: página de erro, nunca redireciona', async () => {
    const clientId = await registrar();
    const r = await request(app).get('/oauth/authorize').query({
      response_type: 'code', client_id: clientId, redirect_uri: 'https://chatgpt.com/outro',
      code_challenge: pkce().challenge, code_challenge_method: 'S256',
    });
    expect(r.status).toBe(400);
    expect(r.headers.location).toBeUndefined();
    const semCliente = await request(app).get('/oauth/authorize').query({ client_id: 'nao-existe', redirect_uri: REDIRECT });
    expect(semCliente.status).toBe(400);
    expect(semCliente.headers.location).toBeUndefined();
  });
});

// ── 3–5. fluxo, tokens, revogação ───────────────────────────────
describe('fluxo completo', () => {
  test('pedido -> aprovar -> código -> token -> tools/list e tools/call', async () => {
    const clientId = await registrar();
    const { verifier, challenge } = pkce();
    const pedidoId = await pedir(clientId, { challenge, state: 'estado-xyz' });

    const ped = await request(app).get(`/api/v1/oauth/pedidos/${pedidoId}`).set('Authorization', `Bearer ${jwtDe(ID.dono)}`);
    expect(ped.status).toBe(200);
    expect(ped.body.cliente).toBe('ChatGPT');
    expect(ped.body.bloqueio).toBeNull();
    expect(ped.body.expirado).toBe(false);
    expect(ped.body.pode_consolidado).toBe(true);
    expect(ped.body.loja_fixa).toBeNull();
    expect(ped.body.lojas.map((l) => l.id).sort()).toEqual([ID.lojaA, ID.lojaB].sort());
    expect(ped.body.itens.every((i) => i.liberado)).toBe(true);

    const ap = await aprovar(pedidoId, ID.dono, ID.lojaA);
    expect(ap.status).toBe(200);
    const volta = new URL(ap.body.redirect);
    expect(`${volta.origin}${volta.pathname}`).toBe(REDIRECT);
    expect(volta.searchParams.get('state')).toBe('estado-xyz');
    const code = volta.searchParams.get('code');

    // verifier errado não troca
    expect((await trocar(clientId, code + 'x', verifier)).status).toBe(400);
    const tk = await trocar(clientId, code, verifier);
    expect(tk.status).toBe(200);
    expect(tk.headers['cache-control']).toMatch(/no-store/);
    expect(tk.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'aura.read' });

    // só hash no banco
    const linha = await q('SELECT access_hash, refresh_hash FROM mcp_conexoes WHERE user_id = $1 ORDER BY criada_em DESC LIMIT 1', [ID.dono]);
    expect(linha.rows[0].access_hash).toBe(crypto.createHash('sha256').update(tk.body.access_token).digest('hex'));
    expect(JSON.stringify(linha.rows[0])).not.toContain(tk.body.access_token);

    const lista = await mcp(tk.body.access_token, 'tools/list', {});
    expect(lista.status).toBe(200);
    const nomes = lista.body.result.tools.map((t) => t.name).sort();
    expect(nomes).toEqual([
      'audit_fiscal_documents', 'generate_management_report', 'get_accounts_receivable', 'get_customer_insights',
      'get_financial_summary', 'get_inventory_status', 'get_product_performance', 'get_sales_history', 'get_sales_summary',
    ]);
    for (const t of lista.body.result.tools) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }

    const res = await ferramenta(tk.body.access_token, 'get_sales_summary', {});
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.lojas).toEqual([{ id: ID.lojaA, nome: 'Loja Fixture Centro' }]);
    expect(res.structuredContent.resumo.vendas).toBe(2);
    expect(res.structuredContent.resumo.faturamento).toBe(300);
    expect(res.content[0].type).toBe('text');

    const reg = await q(`SELECT ferramenta, ok FROM mcp_chamadas WHERE conexao_id IN
                          (SELECT id FROM mcp_conexoes WHERE user_id = $1) ORDER BY id DESC LIMIT 1`, [ID.dono]);
    expect(reg.rows[0]).toEqual({ ferramenta: 'get_sales_summary', ok: true });
    const uso = await q('SELECT ultimo_uso_em FROM mcp_conexoes WHERE access_hash = $1',
      [crypto.createHash('sha256').update(tk.body.access_token).digest('hex')]);
    expect(uso.rows[0].ultimo_uso_em).not.toBeNull();

    // As outras ferramentas respondem (escopo de uma loja, dona).
    for (const nome of ['get_sales_history', 'get_product_performance', 'get_customer_insights', 'get_financial_summary',
      'get_accounts_receivable', 'get_inventory_status', 'audit_fiscal_documents', 'generate_management_report']) {
      const r = await ferramenta(tk.body.access_token, nome, {});
      expect({ nome, erro: r.isError ? r.content[0].text : null }).toEqual({ nome, erro: null });
      expect(r.structuredContent.lojas).toBeDefined();
    }
    const fiscal = await ferramenta(tk.body.access_token, 'audit_fiscal_documents', {});
    expect(fiscal.structuredContent.rejeitadas.total).toBe(1);
    expect(fiscal.structuredContent.rejeitadas.notas[0].motivo).toBeTruthy();
    const hist = await ferramenta(tk.body.access_token, 'get_sales_history', { situacao: 'canceladas' });
    expect(hist.structuredContent.total_no_periodo).toBe(1);
  });

  test('código reusado recusa e derruba a conexão emitida por ele', async () => {
    const { clientId, tokens, code, verifier } = await conectar(ID.dono, ID.lojaA);
    const de_novo = await trocar(clientId, code, verifier);
    expect(de_novo.status).toBe(400);
    expect(de_novo.body.error).toBe('invalid_grant');
    expect((await mcp(tokens.access_token, 'tools/list', {})).status).toBe(401);
  });

  test('refresh rotativo; reuso do refresh velho revoga a conexão', async () => {
    const { clientId, tokens } = await conectar(ID.dono, ID.lojaA);
    const r1 = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(tokens.refresh_token);
    expect(r1.body.access_token).not.toBe(tokens.access_token);
    // o access antigo morreu com a rotação; o novo vale
    expect((await mcp(tokens.access_token, 'tools/list', {})).status).toBe(401);
    expect((await mcp(r1.body.access_token, 'tools/list', {})).status).toBe(200);

    const reuso = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(reuso.status).toBe(400);
    expect(reuso.body.error).toBe('invalid_grant');
    // a conexão inteira caiu: o par novo também não vale
    expect((await mcp(r1.body.access_token, 'tools/list', {})).status).toBe(401);
    const r2 = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: clientId });
    expect(r2.status).toBe(400);
  });

  test('revogar (RFC 7009 e Conexões com IA) mata o token na hora', async () => {
    const a = await conectar(ID.dono, ID.lojaA);
    expect((await mcp(a.tokens.access_token, 'tools/list', {})).status).toBe(200);
    const rv = await request(app).post('/oauth/revoke').type('form').send({ token: a.tokens.refresh_token });
    expect(rv.status).toBe(200);
    expect((await mcp(a.tokens.access_token, 'tools/list', {})).status).toBe(401);

    const b = await conectar(ID.vendedora, ID.lojaA);
    // a dona vê a conexão da vendedora como da equipe e pode revogar
    const lista = await request(app).get('/api/v1/conexoes-ia').set('Authorization', `Bearer ${jwtDe(ID.dono)}`);
    expect(lista.status).toBe(200);
    const daEquipe = lista.body.conexoes.find((c) => c.da_equipe && c.quem.nome === 'Vendedora Fixture');
    expect(daEquipe).toMatchObject({
      cliente: 'ChatGPT', eu: false, quem: { nome: 'Vendedora Fixture', papel: 'vendedor' },
      escopo: { id: ID.lojaA, nome: 'Loja Fixture Centro' }, ultimo_uso_em: null,
    });
    expect(lista.body.conexoes.filter((c) => c.eu).every((c) => c.quem.papel === 'owner' && !c.da_equipe)).toBe(true);
    expect(daEquipe.itens_fora).toEqual(expect.arrayContaining(['financeiro', 'contas_a_receber', 'relatorio']));
    // a vendedora não vê as da dona
    const daVendedora = await request(app).get('/api/v1/conexoes-ia').set('Authorization', `Bearer ${jwtDe(ID.vendedora)}`);
    expect(daVendedora.body.conexoes.every((c) => !c.da_equipe)).toBe(true);
    const del = await request(app).delete(`/api/v1/conexoes-ia/${daEquipe.id}`).set('Authorization', `Bearer ${jwtDe(ID.dono)}`);
    expect(del.status).toBe(200);
    expect((await mcp(b.tokens.access_token, 'tools/list', {})).status).toBe(401);
    const refresh = await request(app).post('/oauth/token').type('form')
      .send({ grant_type: 'refresh_token', refresh_token: b.tokens.refresh_token, client_id: b.clientId });
    expect(refresh.status).toBe(400);
  });

  test('401 com WWW-Authenticate apontando os metadados do recurso', async () => {
    const sem = await mcp(null, 'tools/list', {});
    expect(sem.status).toBe(401);
    expect(sem.headers['www-authenticate']).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
    const invalido = await mcp('aura_at_invalido', 'tools/list', {});
    expect(invalido.status).toBe(401);
    expect(invalido.headers['www-authenticate']).toMatch(new RegExp(`^Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`));
  });
});

// ── 6. teste e pausa ────────────────────────────────────────────
describe('quem pode conectar', () => {
  test('conta em teste: bloqueio no pedido e no aprovar', async () => {
    const clientId = await registrar();
    const pedidoId = await pedir(clientId, { challenge: pkce().challenge });
    const ped = await request(app).get(`/api/v1/oauth/pedidos/${pedidoId}`).set('Authorization', `Bearer ${jwtDe(ID.donoTeste)}`);
    expect(ped.body.bloqueio).toMatchObject({ tipo: 'teste' });
    expect(ped.body.lojas).toEqual([]);
    const ap = await aprovar(pedidoId, ID.donoTeste, ID.lojaTeste);
    expect(ap.status).toBe(403);
    expect(ap.body.bloqueio.tipo).toBe('teste');
  });

  test('conta em pausa: bloqueio no pedido e no aprovar', async () => {
    const clientId = await registrar();
    const pedidoId = await pedir(clientId, { challenge: pkce().challenge });
    const ped = await request(app).get(`/api/v1/oauth/pedidos/${pedidoId}`).set('Authorization', `Bearer ${jwtDe(ID.donoPausa)}`);
    expect(ped.body.bloqueio).toMatchObject({ tipo: 'pausa' });
    const ap = await aprovar(pedidoId, ID.donoPausa, ID.lojaPausa);
    expect(ap.status).toBe(403);
    expect(ap.body.bloqueio.tipo).toBe('pausa');
  });

  test('conta que entra em pausa ou volta ao teste depois de conectada: a ferramenta recusa, sem dado', async () => {
    const { tokens } = await conectar(ID.dono, ID.lojaB);
    await q(`UPDATE companies SET last_payment_date = NOW() - INTERVAL '40 days' WHERE id = $1`, [ID.lojaB]);
    await q(`UPDATE companies SET billing_status = 'overdue' WHERE id = $1`, [ID.lojaB]);
    await q(`INSERT INTO assinatura_cobrancas (asaas_payment_id, company_id, status, due_date) VALUES ($1, $2, 'OVERDUE', $3::date)`,
      [`pay_fixture_b_${ID.lojaB}`, ID.lojaB, diasAtras(5)]);
    try {
      const r = await ferramenta(tokens.access_token, 'get_sales_summary', {});
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toBeUndefined();
      expect(r.content[0].text).toMatch(/mensalidade em aberto/);

      await q(`UPDATE companies SET billing_status = 'trial', last_payment_date = NULL WHERE id = $1`, [ID.lojaB]);
      const t = await ferramenta(tokens.access_token, 'get_sales_summary', {});
      expect(t.isError).toBe(true);
      expect(t.content[0].text).toMatch(/planos pagos/);
    } finally {
      await q(`UPDATE companies SET billing_status = 'active', last_payment_date = NULL WHERE id = $1`, [ID.lojaB]);
      await q('DELETE FROM assinatura_cobrancas WHERE company_id = $1', [ID.lojaB]);
    }
    // de volta ao pago, volta a ler
    const ok = await ferramenta(tokens.access_token, 'get_sales_summary', {});
    expect(ok.isError).toBeFalsy();
  });
});

// ── 7. permissões e escopo ──────────────────────────────────────
describe('permissões da equipe', () => {
  test('vendedora sem Financeiro: fica de fora no consentimento e recusa na ferramenta', async () => {
    const clientId = await registrar();
    const { verifier, challenge } = pkce();
    const pedidoId = await pedir(clientId, { challenge });
    const ped = await request(app).get(`/api/v1/oauth/pedidos/${pedidoId}`).set('Authorization', `Bearer ${jwtDe(ID.vendedora)}`);
    expect(ped.status).toBe(200);
    expect(ped.body.loja_fixa).toEqual({ id: ID.lojaA, nome: 'Loja Fixture Centro' });
    expect(ped.body.pode_consolidado).toBe(false);
    const item = (k) => ped.body.itens.find((i) => i.chave === k);
    expect(item('vendas').liberado).toBe(true);
    expect(item('financeiro')).toMatchObject({ liberado: false, motivo: 'financeiro' });
    // NF-e no app vem do Financeiro: Vendas sozinha não libera o fiscal.
    expect(item('fiscal')).toMatchObject({ liberado: false, motivo: 'financeiro' });
    expect(item('contas_a_receber').liberado).toBe(false);
    expect(item('relatorio').liberado).toBe(false);
    expect(ped.body.itens.map((i) => i.chave)).toEqual(
      ['vendas', 'produtos', 'estoque', 'clientes', 'fiscal', 'financeiro', 'contas_a_receber', 'relatorio']);

    // "todas" negado para quem não pode
    const todas = await aprovar(pedidoId, ID.vendedora, 'todas');
    expect(todas.status).toBe(403);
    expect(todas.body.code).toBe('ESCOPO_TODAS_NEGADO');
    // loja que ela não alcança
    expect((await aprovar(pedidoId, ID.vendedora, ID.lojaB)).status).toBe(400);

    const ap = await aprovar(pedidoId, ID.vendedora, ID.lojaA);
    expect(ap.status).toBe(200);
    const tk = await trocar(clientId, new URL(ap.body.redirect).searchParams.get('code'), verifier);
    const r = await ferramenta(tk.body.access_token, 'get_financial_summary', {});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Seu acesso na equipe não inclui o Financeiro/);
    // o que ela tem continua liberado
    expect((await ferramenta(tk.body.access_token, 'get_sales_summary', {})).isError).toBeFalsy();

    // mudança de papel vale na próxima chamada
    await q(`UPDATE company_members SET permissions = permissions || '{"financeiro": true}'::jsonb WHERE user_id = $1`, [ID.vendedora]);
    try {
      expect((await ferramenta(tk.body.access_token, 'get_financial_summary', {})).isError).toBeFalsy();
    } finally {
      await q(`UPDATE company_members SET permissions = permissions || '{"financeiro": false}'::jsonb WHERE user_id = $1`, [ID.vendedora]);
    }
  });

  test('escopo "todas" da dona soma as duas lojas e diz de onde veio', async () => {
    const { tokens } = await conectar(ID.dono, 'todas');
    const r = await ferramenta(tokens.access_token, 'get_sales_summary', {});
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.lojas.map((l) => l.nome).sort()).toEqual(['Loja Fixture Centro', 'Loja Fixture Shopping']);
    expect(r.structuredContent.resumo.vendas).toBe(3);
    expect(r.structuredContent.resumo.faturamento).toBe(380);
    expect(r.structuredContent.por_loja).toHaveLength(2);
    const lista = await request(app).get('/api/v1/conexoes-ia').set('Authorization', `Bearer ${jwtDe(ID.dono)}`);
    expect(lista.body.conexoes.some((c) => c.escopo.id === null && c.escopo.nome === 'Todas as lojas')).toBe(true);
  });
});

// ── 8. máscara e limite ─────────────────────────────────────────
describe('dado pessoal e limite', () => {
  test('CPF, telefone e e-mail mascarados; sem endereço', async () => {
    const { tokens } = await conectar(ID.dono, ID.lojaA);
    const r = await ferramenta(tokens.access_token, 'get_customer_insights', {});
    expect(r.isError).toBeFalsy();
    const c = r.structuredContent.clientes.find((x) => x.nome === 'Cliente Fixture');
    expect(c.documento).toBe('***.456.789-**');
    expect(c.telefone).toBe('****-7766');
    expect(c.email).toBe('c***@example.test');
    const tudo = JSON.stringify(r);
    expect(tudo).not.toContain('12345678909');
    expect(tudo).not.toContain('988887766');
    expect(tudo).not.toContain('Rua Fixture');
  });

  test('61ª chamada no mesmo minuto: 429 amigável', async () => {
    const { tokens } = await conectar(ID.dono, ID.lojaA);
    for (let i = 0; i < 60; i += 1) {
      const r = await mcp(tokens.access_token, 'tools/call', { name: 'nao_existe', arguments: {} });
      expect(r.status).toBe(200);
    }
    const r = await mcp(tokens.access_token, 'tools/call', { name: 'nao_existe', arguments: {} });
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    expect(r.body.error.message).toMatch(/muitas perguntas/i);
    // tools/list não conta no limite
    expect((await mcp(tokens.access_token, 'tools/list', {})).status).toBe(200);
  });
});

// ── 9. paridade ─────────────────────────────────────────────────
describe('paridade com a tela', () => {
  test('get_sales_summary = GET /sales/analytics no mesmo período', async () => {
    const { tokens } = await conectar(ID.dono, ID.lojaA);
    const de = diasAtras(6);
    const ate = hojeBrt();
    const rota = await request(app).get(`/companies/${ID.lojaA}/sales/analytics`)
      .query({ period: 'custom', start_date: de, end_date: ate });
    expect(rota.status).toBe(200);
    const r = await ferramenta(tokens.access_token, 'get_sales_summary', { de, ate });
    expect(r.structuredContent.resumo).toEqual({
      vendas: rota.body.summary.total_sales,
      faturamento: rota.body.summary.total_revenue,
      ticket_medio: rota.body.summary.avg_ticket,
      descontos: rota.body.summary.total_discounts,
      clientes_unicos: rota.body.summary.unique_customers,
    });
    expect(r.structuredContent.por_forma_de_pagamento).toEqual(
      rota.body.by_payment.map((p) => ({ forma: p.method, vendas: p.total_sales, faturamento: p.total_revenue }))
    );
  });

  test('período inválido responde em português, sem dado', async () => {
    const { tokens } = await conectar(ID.dono, ID.lojaA);
    const r = await ferramenta(tokens.access_token, 'get_sales_summary', { de: '2025-01-01', ate: '2026-06-30' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/no máximo 366 dias/);
  });
});

// ── 10. plano e custo ───────────────────────────────────────────
describe('plano e custo', () => {
  test('Essencial: nada fica de fora pelo plano; Clientes básico e A receber sem crediário', async () => {
    await q(`INSERT INTO transactions (company_id, type, status, amount, description, category, due_date, idempotency_key) VALUES
      ($1, 'income', 'pending', 150, 'Aluguel do espaco fixture', 'Outros', $2::date, NULL),
      ($1, 'income', 'pending', 90, 'Parcela fixture', 'Crediario - A Receber', $3::date, $4)`,
    [ID.lojaA, diasAtras(5), diasAtras(-10), `pdv-credit-receivable-fixture-${ID.lojaA}`]);
    await q(`UPDATE companies SET plan = 'essencial' WHERE id = $1`, [ID.lojaA]);
    try {
      const clientId = await registrar();
      const pedidoId = await pedir(clientId, { challenge: pkce().challenge });
      const ped = await request(app).get(`/api/v1/oauth/pedidos/${pedidoId}`).set('Authorization', `Bearer ${jwtDe(ID.dono)}`);
      expect(ped.body.itens.every((i) => i.liberado)).toBe(true);
      expect(ped.body.itens.some((i) => i.motivo === 'plano')).toBe(false);

      const { tokens } = await conectar(ID.dono, ID.lojaA);
      const cli = await ferramenta(tokens.access_token, 'get_customer_insights', {});
      expect(cli.isError).toBeFalsy();
      expect(cli.structuredContent).toMatchObject({ ranking: false, total_de_clientes: 1, novos_no_periodo: 1, ordenado_por: 'ultima_compra' });
      const c = cli.structuredContent.clientes[0];
      expect(c).toHaveProperty('total_gasto');
      expect(c).toHaveProperty('ultima_compra');
      expect(c).not.toHaveProperty('marcadores');
      expect(c.documento).toBe('***.456.789-**');

      const rec = await ferramenta(tokens.access_token, 'get_accounts_receivable', {});
      expect(rec.isError).toBeFalsy();
      expect(rec.structuredContent.crediario).toBeNull();
      expect(rec.structuredContent.a_receber_do_financeiro.total).toBe(150);
      expect(rec.structuredContent.a_receber_do_financeiro.atrasadas.valor).toBe(150);

      // override do admin liga o crediário no Essencial
      await q(`UPDATE companies SET module_overrides = '{"crediario": true}'::jsonb WHERE id = $1`, [ID.lojaA]);
      const comCred = await ferramenta(tokens.access_token, 'get_accounts_receivable', {});
      expect(comCred.structuredContent.crediario.total_em_aberto).toBe(90);
      expect(comCred.structuredContent.a_receber_do_financeiro.total).toBe(150);

      // Negócio: ranking com marcadores
      await q(`UPDATE companies SET plan = 'negocio', module_overrides = '{}'::jsonb WHERE id = $1`, [ID.lojaA]);
      const rank = await ferramenta(tokens.access_token, 'get_customer_insights', {});
      expect(rank.structuredContent.ranking).toBe(true);
      expect(rank.structuredContent.clientes[0]).toHaveProperty('marcadores');
      const neg = await ferramenta(tokens.access_token, 'get_accounts_receivable', {});
      expect(neg.structuredContent.crediario.total_em_aberto).toBe(90);
    } finally {
      await q(`UPDATE companies SET plan = 'negocio', module_overrides = '{}'::jsonb WHERE id = $1`, [ID.lojaA]);
      await q(`DELETE FROM transactions WHERE company_id = $1`, [ID.lojaA]);
    }
  });

  test('sem "ver custos" nenhuma ferramenta devolve custo, margem nem lucro; estoque_consulta fica sem Produtos', async () => {
    const { tokens } = await conectar(ID.gerente, ID.lojaA);
    const prod = await ferramenta(tokens.access_token, 'get_product_performance', {});
    expect(prod.isError).toBeFalsy();
    expect(prod.structuredContent.custo_visivel).toBe(false);
    expect(prod.structuredContent.produtos.length).toBeGreaterThan(0);
    for (const l of prod.structuredContent.produtos) expect([l.lucro, l.margem_pct]).toEqual([null, null]);

    const fin = await ferramenta(tokens.access_token, 'get_financial_summary', {});
    expect(fin.isError).toBeFalsy();
    expect(fin.structuredContent).toMatchObject({ custos: null, lucro_bruto: null, margem_pct: null, resultado: null });

    const rel = await ferramenta(tokens.access_token, 'generate_management_report', {});
    expect(rel.isError).toBeFalsy();
    expect(rel.structuredContent.resultado).toMatchObject({ custos: null, lucro_bruto: null, margem_pct: null, resultado: null });
    for (const l of rel.structuredContent.top_produtos) expect(l.lucro).toBeNull();

    const est = await ferramenta(tokens.access_token, 'get_inventory_status', {});
    expect(JSON.stringify(est.structuredContent)).not.toMatch(/custo|valor_parado|valor_estoque/);

    // Só consulta de estoque: Produtos fica de fora; Estoque continua.
    await q(`UPDATE company_members SET permissions = $2::jsonb WHERE user_id = $1`,
      [ID.gerente, JSON.stringify({ ...PERM_GERENTE, estoque: false, estoque_consulta: true })]);
    try {
      const semProd = await ferramenta(tokens.access_token, 'get_product_performance', {});
      expect(semProd.isError).toBe(true);
      expect(semProd.content[0].text).toMatch(/não inclui os Produtos/);
      expect((await ferramenta(tokens.access_token, 'get_inventory_status', {})).isError).toBeFalsy();
    } finally {
      await q(`UPDATE company_members SET permissions = $2::jsonb WHERE user_id = $1`, [ID.gerente, JSON.stringify(PERM_GERENTE)]);
    }
  });
});
