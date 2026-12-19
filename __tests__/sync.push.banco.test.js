// ============================================================
// AURA. — Venda offline pelo POST /sync/push (ap-12a, migration 500) — Postgres real
//
//   1. venda nova: id do aparelho, hora real em created_at (e no pagamento,
//      na baixa e na receita), preço do aparelho mantido, sessão do
//      sessao_local_id (não a aberta na chegada), estoque negativo sem 409
//   2. reenvio do mesmo lote: repetida, mesmo server_id, nada duplicado
//   3. mesmo op_id com outro conteúdo: rejeitada OP_ID_REUSED
//   4. lote com operação inválida no meio: resposta por operação; tipo de
//      card futuro para a fila (adiar) e as seguintes aguardam
//   5. buraco no device_seq: 409 SEQ_GAP com esperado_seq
//   6. relógio adiantado: entra com pendência RELOGIO, na hora da chegada
//   7. cupom: rejeitada CUPOM_OFFLINE
//   8. mesma venda (sale_id) com outro op_id: repetida
//   9. aparelho de outra empresa: 404; aparelho bloqueado: 403, nada gravado
//  22. ap-12b: acima do estoque (produto e variante, duas linhas do mesmo
//      item) entra com ESTOQUE_NEGATIVO; serviço e item com saldo não
// Tudo dentro de UMA transação revertida no afterAll (BEGIN/COMMIT do
// handleSale viram SAVEPOINT).
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
// Depois do COMMIT: aviso, trial e passo do cadastro saem sem await e não
// fazem parte do que este teste confere.
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
jest.mock('../src/services/trialRegra', () => ({ iniciarTrialPelaPrimeiraVenda: jest.fn() }));
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
const userId = uuid();
const outroDono = uuid();
const irma = uuid();
const produtoDaIrma = uuid();
const empresa = uuid();
const outra = uuid();
const produto = uuid();
const produtoDeFora = uuid();
const sessaoDoAparelho = uuid();
const sessaoAberta = uuid();
const aparelho = 'dev_01JAAAAAAAAAAAAAAAAAAAAAAA';
const bloqueado = 'dev_01JBBBBBBBBBBBBBBBBBBBBBBB';
const deOutra = 'dev_01JCCCCCCCCCCCCCCCCCCCCCCC';
const q = (sql, params) => client.query(sql, params);

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  process.env.PDV_SALE_TIMING = 'off';
  lic._limparCache();
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');
  const db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  let sp = 0;
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => {
      const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
      if (s === 'BEGIN') { sp += 1; return client.query(`SAVEPOINT rota_${sp}`); }
      if (s === 'COMMIT') return client.query(`RELEASE SAVEPOINT rota_${sp}`);
      if (s === 'ROLLBACK') return client.query(`ROLLBACK TO SAVEPOINT rota_${sp}`);
      return client.query(sql, params);
    },
    release: () => {},
  }));

  await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona'), ($3, $4, 'x', 'Outro dono')`,
    [userId, `fixture-${userId}@example.test`, outroDono, `fixture-${outroDono}@example.test`]);
  // caixa_enabled: online, sem caixa aberto seria 409. Offline nunca.
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings)
           VALUES ($1, $3, 'Loja', 'negocio', '{"caixa_enabled": true}'::jsonb), ($2, $4, 'Outra', 'negocio', '{}'::jsonb),
                  ($5, $3, 'Irmã', 'negocio', '{}'::jsonb)`,
    [empresa, outra, userId, outroDono, irma]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty)
           VALUES ($1, $3, 'Camiseta', 24.90, 10, 1), ($2, $4, 'De fora', 5, 1, 10), ($5, $6, 'Da irmã', 7, 1, 10)`,
    [produto, produtoDeFora, empresa, outra, produtoDaIrma, irma]);
  // A sessão em que o aparelho vendeu (aberta online, fechada depois por
  // outro computador) e a que está aberta agora, na chegada da venda.
  await q(`INSERT INTO caixa_sessoes (id, company_id, opened_by, status, opened_at, closed_at)
           VALUES ($1, $3, $4, 'fechada', now() - interval '1 day', now() - interval '20 hours'),
                  ($2, $3, $4, 'aberta', now(), NULL)`,
    [sessaoDoAparelho, sessaoAberta, empresa, userId]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em, revogado_em)
           VALUES ($1, $4, 'Caixa 1', 'windows', now() - interval '30 days', NULL),
                  ($2, $4, 'Caixa velho', 'windows', now() - interval '30 days', now()),
                  ($3, $5, 'Da outra', 'windows', now() - interval '30 days', NULL)`,
    [aparelho, bloqueado, deOutra, empresa, outra]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: userId }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const url = `/companies/${empresa}/sync/push`;
const FEITO_EM = '2026-12-05T14:32:10.512-03:00';

function venda({ saleId = uuid(), itens, pagamentos, ...resto } = {}) {
  return {
    sale_id: saleId,
    itens: itens || [{ product_id: produto, variant_id: null, quantidade: 2, preco_unit: 19.90, preco_lista: 24.90,
      promocao: { id: 'promo-1', valida_ate: '2026-12-05T23:59:59-03:00' } }],
    desconto_manual: null,
    pagamentos: pagamentos || [{ method: 'dinheiro', value: 39.80, troco: 0.20 }],
    customer_id: null, customer_local_id: null, seller_id: null, notes: null,
    ...resto,
  };
}
function op(seq, payload, extra = {}) {
  return {
    op_id: uuid(), device_seq: seq, tipo: 'venda.criar', feito_em: FEITO_EM,
    fuso: 'America/Sao_Paulo', sessao_local_id: sessaoDoAparelho, user_id: userId, payload, ...extra,
  };
}
const enviar = (ops, device = aparelho, u = url) =>
  request(app).post(u).set('X-Aura-Device', device).set('X-Aura-App', 'desktop/1.4.0').send({ device_id: device, ops });

let primeira;
let primeiraOp;

test('1. venda nova: hora real, preço do aparelho, sessão do aparelho, estoque negativo', async () => {
  primeiraOp = op(1, venda());
  primeira = primeiraOp.payload.sale_id;
  const r = await enviar([primeiraOp]);
  expect(r.status).toBe(200);
  // ap-12b: vendeu 2 com saldo 1. A venda entra igual (D5), com pendência.
  const negativo = { tipo: 'ESTOQUE_NEGATIVO', product_id: produto, variant_id: null, nome: 'Camiseta', quantidade: 2, saldo_antes: 1, saldo_depois: -1 };
  expect(r.body.resultados).toEqual([{ op_id: primeiraOp.op_id, status: 'pendente', server_id: primeira, pendencias: [negativo] }]);
  expect(r.body.pull_sugerido).toBe(true);
  expect(lic.conferirLicenca(r.body.licenca, lic.chavePublicaTexto()).device_id).toBe(aparelho);

  const { rows: [s] } = await q('SELECT * FROM sales WHERE id = $1', [primeira]);
  expect(s.company_id).toBe(empresa);
  expect(s.sync_device_id).toBe(aparelho);
  expect(new Date(s.created_at).toISOString()).toBe('2026-12-05T17:32:10.512Z');
  expect(new Date(s.feito_em).toISOString()).toBe('2026-12-05T17:32:10.512Z');
  expect(Number(s.total_amount)).toBe(39.8);
  expect(s.seller_id).toBe(userId);

  const { rows: itens } = await q('SELECT unit_price, quantity, preco_lista, em_promocao FROM sale_items WHERE sale_id = $1', [primeira]);
  expect(itens.map((i) => [Number(i.unit_price), Number(i.quantity), Number(i.preco_lista), i.em_promocao])).toEqual([[19.9, 2, 24.9, true]]);

  const { rows: pags } = await q('SELECT method, amount, sessao_id, created_at FROM sale_payments WHERE sale_id = $1', [primeira]);
  expect(pags).toHaveLength(1);
  expect(pags[0]).toMatchObject({ method: 'dinheiro', sessao_id: sessaoDoAparelho });
  expect(Number(pags[0].amount)).toBe(39.8);
  expect(new Date(pags[0].created_at).toISOString()).toBe('2026-12-05T17:32:10.512Z');

  const { rows: [p] } = await q('SELECT stock_qty FROM products WHERE id = $1', [produto]);
  expect(Number(p.stock_qty)).toBe(-1);
  const { rows: mov } = await q(`SELECT created_at, notes FROM stock_movements WHERE reference_id = $1`, [primeira]);
  expect(mov.map((m) => [new Date(m.created_at).toISOString(), m.notes])).toEqual([['2026-12-05T17:32:10.512Z', 'Venda offline']]);

  const { rows: [tx] } = await q(`SELECT to_char(due_date, 'YYYY-MM-DD') AS d, description, amount FROM transactions WHERE idempotency_key = $1`, ['pdv-sale-' + primeira]);
  expect(tx.d).toBe('2026-12-05');
  expect(tx.description).toMatch(/^Venda offline - Camiseta/);
  expect(Number(tx.amount)).toBe(39.8);

  const { rows: [o] } = await q('SELECT status, server_id, device_seq, enviado_por, op_crua FROM sync_ops WHERE company_id = $1 AND op_id = $2', [empresa, primeiraOp.op_id]);
  expect(o).toMatchObject({ status: 'pendente', server_id: primeira, enviado_por: userId, op_crua: null });
  const { rows: [d] } = await q('SELECT ultimo_seq, visto_em > now() - interval \'1 minute\' AS visto FROM sync_devices WHERE id = $1', [aparelho]);
  expect(Number(d.ultimo_seq)).toBe(1);
});

test('2. reenvio do mesmo lote: repetida, nada duplicado', async () => {
  const r = await enviar([primeiraOp]);
  expect(r.status).toBe(200);
  expect(r.body.resultados).toEqual([{ op_id: primeiraOp.op_id, status: 'repetida', server_id: primeira,
    pendencias: [expect.objectContaining({ tipo: 'ESTOQUE_NEGATIVO', saldo_depois: -1 })] }]);
  const { rows: [c] } = await q(`SELECT
      (SELECT count(*) FROM sales WHERE id = $1)::int AS vendas,
      (SELECT count(*) FROM sale_payments WHERE sale_id = $1)::int AS pags,
      (SELECT count(*) FROM transactions WHERE idempotency_key = 'pdv-sale-' || $1)::int AS receitas,
      (SELECT stock_qty FROM products WHERE id = $2)::int AS estoque`, [primeira, produto]);
  expect(c).toEqual({ vendas: 1, pags: 1, receitas: 1, estoque: -1 });
});

test('3. mesmo op_id com outro conteúdo: OP_ID_REUSED', async () => {
  const outraVenda = { ...primeiraOp, payload: { ...primeiraOp.payload, notes: 'mudei' } };
  const r = await enviar([outraVenda]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'rejeitada', erro: { code: 'OP_ID_REUSED' } });
});

test('4. lote com operação inválida no meio: resposta por operação', async () => {
  // Daqui em diante o saldo não é o assunto: repõe para não somar ESTOQUE_NEGATIVO.
  await q('UPDATE products SET stock_qty = 1000 WHERE id = $1', [produto]);
  const ops = [
    op(2, venda({ pagamentos: [{ method: 'pix', value: 39.80 }] })),
    op(3, venda({ itens: [{ product_id: produtoDeFora, quantidade: 1, preco_unit: 5 }], pagamentos: [{ method: 'pix', value: 5 }] })),
    op(4, venda({ desconto_manual: { discount_type: 'fixed', discount_value: 4.8 }, pagamentos: [{ method: 'cartao', value: 35 }] })),
    // Operação que fica na fila (adiar). Desde o ap-13b o estoque.ajuste é
    // aplicado: aqui ele simula uma falha temporária.
    { op_id: uuid(), device_seq: 5, tipo: 'estoque.ajuste', feito_em: FEITO_EM, payload: { delta: 1 } },
    op(6, venda()),
  ];
  const espiao = jest.spyOn(require('../src/services/sync/estoqueOffline'), 'ajuste')
    .mockResolvedValue({ status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 30 } });
  const r = await enviar(ops);
  espiao.mockRestore();
  expect(r.status).toBe(200);
  expect(r.body.resultados.map((x) => [x.op_id, x.status, x.erro && x.erro.code])).toEqual([
    [ops[0].op_id, 'aplicada', undefined],
    [ops[1].op_id, 'rejeitada', 'PRODUTO_INVALIDO'],
    [ops[2].op_id, 'aplicada', undefined],
    [ops[3].op_id, 'adiar', 'TEMPORARIO'],
    [ops[4].op_id, 'adiar', 'AGUARDA_ANTERIOR'],
  ]);
  const { rows: [v4] } = await q('SELECT total_amount, discount_amount FROM sales WHERE id = $1', [ops[2].payload.sale_id]);
  expect([Number(v4.total_amount), Number(v4.discount_amount)]).toEqual([35, 4.8]);
  const { rows: rej } = await q(`SELECT status, erro->>'code' AS code, op_crua->>'op_id' AS crua FROM sync_ops WHERE company_id = $1 AND op_id = $2`, [empresa, ops[1].op_id]);
  expect(rej).toEqual([{ status: 'rejeitada', code: 'PRODUTO_INVALIDO', crua: ops[1].op_id }]);
  const { rows: nada } = await q('SELECT 1 FROM sales WHERE id = ANY($1::uuid[])', [[ops[1].payload.sale_id, ops[4].payload.sale_id]]);
  expect(nada).toHaveLength(0);
  // A rejeitada sai da fila; o adiar não: ultimo_seq para no 4.
  const { rows: [d] } = await q('SELECT ultimo_seq FROM sync_devices WHERE id = $1', [aparelho]);
  expect(Number(d.ultimo_seq)).toBe(4);
  // Reenviar a rejeitada devolve a mesma rejeição.
  const again = await enviar([ops[1]]);
  expect(again.body.resultados[0]).toMatchObject({ status: 'rejeitada', erro: { code: 'PRODUTO_INVALIDO' } });
});

test('5. buraco no device_seq: 409 SEQ_GAP', async () => {
  const r = await enviar([op(9, venda())]);
  expect(r.status).toBe(409);
  expect(r.body).toMatchObject({ code: 'SEQ_GAP', esperado_seq: 5 });
});

test('6. relógio adiantado: pendente RELOGIO, created_at na chegada', async () => {
  const o = op(5, venda(), { feito_em: '2031-01-01T10:00:00-03:00' });
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente', server_id: o.payload.sale_id });
  expect(r.body.resultados[0].pendencias[0].tipo).toBe('RELOGIO');
  const { rows: [s] } = await q('SELECT created_at, feito_em FROM sales WHERE id = $1', [o.payload.sale_id]);
  expect(new Date(s.feito_em).toISOString()).toBe('2031-01-01T13:00:00.000Z');
  expect(Math.abs(new Date(s.created_at).getTime() - Date.now())).toBeLessThan(60000);
});

test('7. cupom na venda offline: CUPOM_OFFLINE', async () => {
  const o = op(6, venda({ coupon_code: 'DEZ' }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'rejeitada', erro: { code: 'CUPOM_OFFLINE' } });
});

test('8. mesma venda com outro op_id: repetida, sem duplicar', async () => {
  const o = { ...primeiraOp, op_id: uuid(), device_seq: 7 };
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: primeira });
  const { rows } = await q('SELECT count(*)::int AS n FROM sale_payments WHERE sale_id = $1', [primeira]);
  expect(rows[0].n).toBe(1);
});

test('9. aparelho de outra empresa → 404; bloqueado → 403, nada gravado', async () => {
  const fora = await enviar([op(1, venda())], deOutra);
  expect(fora.status).toBe(404);
  expect(fora.body.code).toBe('DEVICE_NOT_FOUND');
  const o = op(1, venda());
  const b = await enviar([o], bloqueado);
  expect(b.status).toBe(403);
  expect(b.body.code).toBe('DEVICE_REVOKED');
  const { rows } = await q('SELECT (SELECT count(*) FROM sales WHERE id = $1)::int + (SELECT count(*) FROM sync_ops WHERE op_id = $2)::int AS n', [o.payload.sale_id, o.op_id]);
  expect(rows[0].n).toBe(0);
});

test('10. NUL num texto e tipo "constructor": rejeitadas sem travar o lote', async () => {
  const comNul = op(8, venda({ notes: 'abc\u0000def' }));
  const construtor = { op_id: uuid(), device_seq: 9, tipo: 'constructor', feito_em: FEITO_EM, payload: {} };
  const r = await enviar([comNul, construtor]);
  expect(r.status).toBe(200);
  expect(r.body.resultados.map((x) => [x.status, x.erro && x.erro.code])).toEqual([
    ['rejeitada', 'DADO_INVALIDO'],
    ['rejeitada', 'TIPO_DESCONHECIDO'],
  ]);
  const { rows } = await q(`SELECT op_crua->'payload'->>'notes' AS notes FROM sync_ops WHERE company_id = $1 AND op_id = $2`, [empresa, comNul.op_id]);
  expect(rows).toEqual([{ notes: 'abcdef' }]);
});

test('11. duplicidade fora do sale_id (numeração dessincronizada): fica na fila, não é rejeitada', async () => {
  const { rows: [antes] } = await q('SELECT last_number FROM company_sale_counters WHERE company_id = $1', [empresa]);
  await q('UPDATE company_sale_counters SET last_number = 0 WHERE company_id = $1', [empresa]);
  const o = op(10, venda());
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'adiar', erro: { code: 'TEMPORARIO' } });
  const { rows: [c] } = await q(`SELECT (SELECT count(*) FROM sales WHERE id = $1)::int AS vendas,
      (SELECT count(*) FROM sync_ops WHERE company_id = $2 AND op_id = $3)::int AS ops`, [o.payload.sale_id, empresa, o.op_id]);
  expect(c).toEqual({ vendas: 0, ops: 0 });
  // Consertado o contador, o reenvio entra normalmente.
  await q('UPDATE company_sale_counters SET last_number = $2 WHERE company_id = $1', [empresa, antes.last_number]);
  const de = await enviar([o]);
  expect(de.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: o.payload.sale_id });
});

test('12. entrada torta não trava a fila: chave com NUL, emoji cortado, sessão com NUL, operação renumerada', async () => {
  const chave = { op_id: uuid(), device_seq: 11, tipo: 'nada', feito_em: FEITO_EM, payload: { 'a\u0000b': 'x\udc00y' } };
  const emoji = { op_id: uuid(), device_seq: 12, tipo: `${'x'.repeat(59)}😀`, feito_em: FEITO_EM, payload: {} };
  const sessao = op(13, venda(), { sessao_local_id: 'caixa\u00001' });
  const r = await enviar([chave, emoji, sessao]);
  expect(r.status).toBe(200);
  expect(r.body.resultados.map((x) => x.status)).toEqual(['rejeitada', 'rejeitada', 'aplicada']);
  // A mesma operação reenviada com outro número: repetida, e a fila anda.
  const renumerada = await enviar([{ ...sessao, device_seq: 14 }]);
  expect(renumerada.body.resultados[0].status).toBe('repetida');
  const seguinte = await enviar([op(15, venda())]);
  expect(seguinte.status).toBe(200);
  expect(seguinte.body.resultados[0].status).toBe('aplicada');
});

test('13. D5: produto, variante, cliente e funcionária apagados no servidor; pago diferente do total', async () => {
  const apagado = uuid();
  const varApagada = uuid();
  const o = op(16, venda({
    itens: [
      { product_id: apagado, variant_id: null, quantidade: 1, preco_unit: 10, nome: 'Boné azul' },
      { product_id: produto, variant_id: varApagada, quantidade: 1, preco_unit: 20, nome: 'Camiseta P' },
    ],
    pagamentos: [{ method: 'dinheiro', value: 50 }],
    customer_id: uuid(),
    employee_id: uuid(),
  }));
  const { rows: [antes] } = await q('SELECT stock_qty FROM products WHERE id = $1', [produto]);
  const r = await enviar([o]);
  expect(r.status).toBe(200);
  const res = r.body.resultados[0];
  expect(res).toMatchObject({ status: 'pendente', server_id: o.payload.sale_id });
  expect(res.pendencias.map((p) => p.tipo).sort()).toEqual(
    ['CLIENTE_APAGADO', 'FUNCIONARIO_APAGADO', 'PAGAMENTO_DIVERGENTE', 'PRODUTO_APAGADO', 'VARIANTE_APAGADA']);
  expect(res.pendencias.find((p) => p.tipo === 'PAGAMENTO_DIVERGENTE')).toMatchObject({ total: 30, pago: 50, diferenca: 20 });
  const { rows: itens } = await q(
    'SELECT product_id, variant_id, product_name_snapshot FROM sale_items WHERE sale_id = $1 ORDER BY total_price', [o.payload.sale_id]);
  expect(itens).toEqual([
    { product_id: null, variant_id: null, product_name_snapshot: 'Boné azul' },
    { product_id: null, variant_id: null, product_name_snapshot: 'Camiseta P' },
  ]);
  const { rows: [s] } = await q('SELECT customer_id, total_amount FROM sales WHERE id = $1', [o.payload.sale_id]);
  expect(s.customer_id).toBeNull();
  expect(Number(s.total_amount)).toBe(30);
  // Nenhuma baixa: o produto apagado não existe e o saldo da variante apagada sumiu com ela.
  const { rows: [depois] } = await q('SELECT stock_qty FROM products WHERE id = $1', [produto]);
  expect(Number(depois.stock_qty)).toBe(Number(antes.stock_qty));
  const { rows: [g] } = await q('SELECT status, jsonb_array_length(pendencias) AS n FROM sync_ops WHERE company_id = $1 AND op_id = $2', [empresa, o.op_id]);
  expect(g).toEqual({ status: 'pendente', n: 5 });
});

test('14. produto de OUTRA empresa continua rejeitado; pago igual ao total não gera pendência', async () => {
  const fora = op(17, venda({ itens: [{ product_id: produtoDeFora, quantidade: 1, preco_unit: 5 }], pagamentos: [{ method: 'pix', value: 5 }] }));
  const certo = op(18, venda({ itens: [{ product_id: produto, quantidade: 1, preco_unit: 10 }], pagamentos: [{ method: 'pix', value: 10.004 }] }));
  const r = await enviar([fora, certo]);
  expect(r.body.resultados.map((x) => [x.status, x.erro && x.erro.code])).toEqual([
    ['rejeitada', 'PRODUTO_INVALIDO'], ['aplicada', undefined]]);
});

test('15. produto da loja irmã (mesmo dono) que deixou de ser compartilhado: PRODUTO_INDISPONIVEL; NUL no nome', async () => {
  const o = op(19, venda({ itens: [{ product_id: produtoDaIrma, quantidade: 1, preco_unit: 7, nome: 'Bon\u0000é' }], pagamentos: [{ method: 'pix', value: 7 }] }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente' });
  expect(r.body.resultados[0].pendencias.map((p) => p.tipo)).toEqual(['PRODUTO_INDISPONIVEL']);
  const { rows } = await q('SELECT product_id, product_name_snapshot FROM sale_items WHERE sale_id = $1', [o.payload.sale_id]);
  expect(rows).toEqual([{ product_id: null, product_name_snapshot: 'Boné' }]);
  const { rows: [p] } = await q('SELECT stock_qty FROM products WHERE id = $1', [produtoDaIrma]);
  expect(Number(p.stock_qty)).toBe(10);
});

test('16. pendência de pessoa + erro permanente do PDV: rejeitada, nunca adiar eterno; funcionária da loja irmã', async () => {
  const torto = op(20, venda({ customer_id: uuid(), desconto_manual: { discount_type: 'percent', discount_value: 500 } }));
  const r = await enviar([torto]);
  expect(r.body.resultados[0].status).toBe('rejeitada');
  const { rows: [f] } = await q(`INSERT INTO employees (company_id, name) VALUES ($1, 'Ana') RETURNING id`, [irma]);
  const comIrma = op(21, venda({ employee_id: f.id }));
  const r2 = await enviar([comIrma]);
  expect(r2.body.resultados[0]).toMatchObject({ status: 'pendente' });
  expect(r2.body.resultados[0].pendencias.map((p) => p.tipo)).toEqual(['FUNCIONARIO_INDISPONIVEL']);
});

// ap-30 (14/12/2026): o app para PC usa a chave do carrinho (Idempotency-Key
// da tentativa online) como sale_id da venda offline.
const produtoComEstoque = uuid();
const itensDoOnline = [{ product_id: produtoComEstoque, variant_id: null, quantidade: 2, preco_unit: 19.90 }];
async function vendaOnline(chave, quantidade) {
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty) VALUES ($1, $2, 'Meia', 19.90, 5, 100)
           ON CONFLICT (id) DO NOTHING`, [produtoComEstoque, empresa]);
  const { handleSale } = require('../src/routes/pdv');
  // O caminho rápido manda BEGIN junto de outros comandos num envio só; o
  // banco de teste troca BEGIN por SAVEPOINT só no comando sozinho.
  const antes = process.env.PDV_VENDA_CAMINHO;
  process.env.PDV_VENDA_CAMINHO = 'fila';
  const res = {
    statusCode: 200, corpo: undefined, headersSent: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.corpo = b; this.headersSent = true; return this; },
    setHeader() { return this; }, set() { return this; },
  };
  await handleSale({
    params: { id: empresa }, user: { id: userId }, headers: { 'idempotency-key': chave },
    body: { items: [{ product_id: produtoComEstoque, quantity: quantidade, unit_price: 19.9 }], payments: [{ method: 'dinheiro', value: 19.9 * quantidade }], payment_method: 'dinheiro' },
  }, res);
  if (antes === undefined) delete process.env.PDV_VENDA_CAMINHO; else process.env.PDV_VENDA_CAMINHO = antes;
  if (res.statusCode !== 201) throw new Error(JSON.stringify(res.corpo));
  return res.corpo.sale.id;
}

test('17. ap-30: a tentativa online gravou (resposta perdida) e a mesma venda chega pela fila: repetida, sem duplicar', async () => {
  const chave = uuid();
  const online = await vendaOnline(chave, 2);
  const o = op(22, venda({ saleId: chave, itens: itensDoOnline }));
  const r = await enviar([o]);
  if (!r.body.resultados) throw new Error(r.status + ' ' + JSON.stringify(r.body));
  expect(r.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: online });
  const { rows } = await q('SELECT count(*)::int AS n FROM sales WHERE company_id = $1 AND (id = $2 OR idempotency_key = $3)', [empresa, chave, chave]);
  expect(rows[0].n).toBe(1);
  const { rows: [guardada] } = await q('SELECT status, server_id FROM sync_ops WHERE company_id = $1 AND op_id = $2', [empresa, o.op_id]);
  expect(guardada).toEqual({ status: 'aplicada', server_id: online });
  const { rows: [m] } = await q('SELECT stock_qty FROM products WHERE id = $1', [produtoComEstoque]);
  expect(Number(m.stock_qty)).toBe(98); // baixou uma vez só
  // Reenvio da mesma operação: o mesmo resultado, guardado.
  const r2 = await enviar([{ ...o, device_seq: 23 }]);
  expect(r2.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: online });
});

test('18. ap-30: a tentativa online gravou outros itens: a venda da fila entra como nova, com pendência', async () => {
  const chave = uuid();
  const online = await vendaOnline(chave, 1);
  const o = op(24, venda({ saleId: chave, itens: itensDoOnline }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente', server_id: chave });
  expect(r.body.resultados[0].pendencias).toEqual([expect.objectContaining({ tipo: 'VENDA_ONLINE_PARECIDA', sale_id: online })]);
  const { rows } = await q('SELECT id FROM sales WHERE id IN ($1, $2) ORDER BY id', [online, chave]);
  expect(rows).toHaveLength(2);
});

test('19. ap-30: a venda chega pela fila ANTES da tentativa online atrasada: a online acha a da fila e não grava outra', async () => {
  const chave = uuid();
  const r = await enviar([op(25, venda({ saleId: chave, itens: itensDoOnline, pagamentos: [{ method: 'dinheiro', value: 39.80 }] }))]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: chave });
  const online = await vendaOnline(chave, 2);
  expect(online).toBe(chave);
  const { rows } = await q('SELECT count(*)::int AS n FROM sales WHERE company_id = $1 AND idempotency_key = $2', [empresa, chave]);
  expect(rows[0].n).toBe(1);
});

test('20. ap-30: a online tinha outro pagamento: repetida vira pendente com PAGAMENTO_DIVERGENTE; reenvio da fila com outro op_id segue o caminho do sale_id', async () => {
  const chave = uuid();
  const online = await vendaOnline(chave, 2);
  const o = op(26, venda({ saleId: chave, itens: itensDoOnline, pagamentos: [{ method: 'pix', value: 30 }] }));
  const r = await enviar([o]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'pendente', server_id: online });
  expect(r.body.resultados[0].pendencias.map((p) => p.tipo)).toEqual(['PAGAMENTO_DIVERGENTE']);
  // A da fila do teste 19 reenviada com outro op_id: repetida pelo caminho de sempre.
  const outra = uuid();
  const r19 = await enviar([op(27, venda({ saleId: outra, itens: itensDoOnline, pagamentos: [{ method: 'dinheiro', value: 39.80 }] }))]);
  expect(r19.body.resultados[0].status).toBe('aplicada');
  const de19 = await enviar([op(28, venda({ saleId: outra, itens: itensDoOnline, pagamentos: [{ method: 'dinheiro', value: 39.80 }] }))]);
  expect(de19.body.resultados[0]).toMatchObject({ server_id: outra });
  expect(de19.body.resultados[0].status).toBe('repetida');
});

test('21. ap-30: o nome de quem vendeu (seller_name) digitado no Caixa vai junto, como na venda online', async () => {
  const chave = uuid();
  const r = await enviar([op(29, venda({ saleId: chave, itens: itensDoOnline, pagamentos: [{ method: 'dinheiro', value: 39.80 }], seller_name: '  Ana  ' }))]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'aplicada', server_id: chave });
  const { rows: [s] } = await q('SELECT seller_name FROM sales WHERE id = $1', [chave]);
  expect(s.seller_name).toBe('Ana');
  const torto = await enviar([op(30, venda({ seller_name: 42 }))]);
  expect(torto.body.resultados[0]).toMatchObject({ status: 'rejeitada' });
});

test('22. ap-12b: venda acima do estoque nunca é recusada; ESTOQUE_NEGATIVO por produto e por variante', async () => {
  const pouco = uuid();
  const comGrade = uuid();
  const tamanhoP = uuid();
  const sobra = uuid();
  const servico = uuid();
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty, unit)
           VALUES ($1, $5, 'Boné', 30, 10, 2, 'un'), ($2, $5, 'Vestido', 80, 30, 0, 'un'),
                  ($3, $5, 'Meião', 15, 5, 50, 'un'), ($4, $5, 'Ajuste', 20, 0, 0, 'srv')`,
    [pouco, comGrade, sobra, servico, empresa]);
  await q(`INSERT INTO product_variants (id, product_id, sku_suffix, stock_qty) VALUES ($1, $2, 'P', 1)`,
    [tamanhoP, comGrade]);
  const o = op(31, venda({
    itens: [
      // Duas linhas do mesmo boné: 2 + 3 com saldo 2 → uma pendência só, 2 → -3.
      { product_id: pouco, variant_id: null, quantidade: 2, preco_unit: 30 },
      { product_id: comGrade, variant_id: tamanhoP, quantidade: 4, preco_unit: 80 },
      { product_id: pouco, variant_id: null, quantidade: 3, preco_unit: 30 },
      { product_id: sobra, variant_id: null, quantidade: 1, preco_unit: 15 },
      { product_id: servico, variant_id: null, quantidade: 1, preco_unit: 20 },
    ],
    pagamentos: [{ method: 'pix', value: 505 }],
  }));
  const r = await enviar([o]);
  expect(r.status).toBe(200);
  const res = r.body.resultados[0];
  expect(res).toMatchObject({ status: 'pendente', server_id: o.payload.sale_id });
  expect(res.pendencias).toEqual([
    { tipo: 'ESTOQUE_NEGATIVO', product_id: pouco, variant_id: null, nome: 'Boné', quantidade: 5, saldo_antes: 2, saldo_depois: -3 },
    { tipo: 'ESTOQUE_NEGATIVO', product_id: comGrade, variant_id: tamanhoP, nome: 'Vestido', quantidade: 4, saldo_antes: 1, saldo_depois: -3 },
  ]);
  const { rows: saldos } = await q(
    `SELECT (SELECT stock_qty FROM products WHERE id = $1)::int AS bone,
            (SELECT stock_qty FROM product_variants WHERE id = $2)::int AS p,
            (SELECT stock_qty FROM products WHERE id = $3)::int AS meiao,
            (SELECT stock_qty FROM products WHERE id = $4)::int AS servico`, [pouco, tamanhoP, sobra, servico]);
  expect(saldos[0]).toEqual({ bone: -3, p: -3, meiao: 49, servico: 0 });
  const { rows: [g] } = await q(`SELECT status, pendencias FROM sync_ops WHERE company_id = $1 AND op_id = $2`, [empresa, o.op_id]);
  expect(g.status).toBe('pendente');
  expect(g.pendencias).toEqual(res.pendencias);
  // Reenvio: as mesmas pendências, nada baixa de novo.
  const de = await enviar([o]);
  expect(de.body.resultados[0]).toMatchObject({ status: 'repetida', pendencias: res.pendencias });
  const { rows: [b] } = await q('SELECT stock_qty::int AS s FROM products WHERE id = $1', [pouco]);
  expect(b.s).toBe(-3);
  // Saldo que já estava negativo: a próxima venda também avisa (antes -3, depois -4).
  const outra = await enviar([op(32, venda({ itens: [{ product_id: pouco, quantidade: 1, preco_unit: 30 }], pagamentos: [{ method: 'pix', value: 30 }] }))]);
  expect(outra.body.resultados[0].pendencias).toEqual([expect.objectContaining({ saldo_antes: -3, saldo_depois: -4 })]);
});
