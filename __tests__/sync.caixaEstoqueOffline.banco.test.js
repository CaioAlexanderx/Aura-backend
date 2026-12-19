// ============================================================
// AURA. — Caixa e estoque offline (ap-13b) — Postgres real
//
//   1. PC A abre o caixa offline: sessão com a hora real; venda do PC A com
//      o sessao_local_id dele cai nessa sessão
//   2. PC B abre offline depois: JUNTA na mesma sessão (CAIXA_JUNTADO), não
//      cria outra; venda do PC B cai na mesma sessão
//   3. reenvio (mesmo op_id) e o mesmo sessao_local_id com outro op_id: não
//      duplica nada
//   4. sangria e suprimento offline: hora real; reenvio não duplica
//   5. sangria maior que a gaveta: entra, com SANGRIA_ACIMA_DO_CAIXA
//   6. sangria depois do fechamento online: entra na sessão fechada, com
//      SESSAO_FECHADA (snapshot do fechamento intacto)
//   7. abrir offline com hora antes do último fechamento: CAIXA_SOBREPOSTO
//   8. sessao_local_id desconhecido: sessão aberta + pendência; sem sessão
//      aberta, MOVIMENTO_SEM_SESSAO (nada gravado no caixa, nada perdido)
//   9. caixa.fechar não existe na fila (D7)
//  10. estoque.entrada: custo médio, hora real, reenvio não duplica
//  11. estoque.ajuste: delta negativo vira saldo negativo (D5) com pendência;
//      contado + saldo_visto aplica a diferença sobre o saldo atual
//  12. grade, variante, produto apagado, produto de outro dono, outra loja
//      do grupo
// Tudo dentro de UMA transação revertida no afterAll.
// ============================================================
'use strict';

jest.mock('../src/config/database', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../src/services/lojaEvents', () => ({ emit: jest.fn() }));
jest.mock('../src/services/trialRegra', () => ({ iniciarTrialPelaPrimeiraVenda: jest.fn() }));
jest.mock('../src/services/onboardingProgress', () => ({ avancarSemEsperar: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const lic = require('../src/services/sync/licencaOffline');
const caixaService = require('../src/services/caixaService');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(60000);

let pool;
let client;
let app;
const dona = uuid();
const outraDona = uuid();
const empresa = uuid();
const irma = uuid();
const deOutroDono = uuid();
const produto = uuid();
const comGrade = uuid();
const varP = uuid();
const varM = uuid();
const daIrma = uuid();
const alheio = uuid();
const apagado = uuid();
const pcA = 'dev_01JGGGGGGGGGGGGGGGGGGGGGGG';
const pcB = 'dev_01JHHHHHHHHHHHHHHHHHHHHHHH';
const seqs = { [pcA]: 0, [pcB]: 0 };
const q = (sql, params) => client.query(sql, params);
const H = 3600 * 1000;
const iso = (msAtras) => new Date(Date.now() - msAtras).toISOString();

beforeAll(async () => {
  process.env.OFFLINE_LICENSE_PRIVATE_KEY = crypto.generateKeyPairSync('ed25519')
    .privateKey.export({ format: 'pem', type: 'pkcs8' });
  process.env.PDV_SALE_TIMING = 'off';
  lic._limparCache();
  caixaService._resetCache();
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

  for (const u of [dona, outraDona]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona')`,
      [u, `fixture-${u}@example.test`]);
  }
  await q(`INSERT INTO companies (id, owner_id, legal_name, plan, pdv_settings, is_active)
           VALUES ($1, $2, 'Loja', 'negocio', '{"caixa_enabled": true}'::jsonb, true),
                  ($3, $2, 'Loja Irmã', 'negocio', '{}'::jsonb, true),
                  ($4, $5, 'Outra Dona', 'negocio', '{}'::jsonb, true)`,
    [empresa, dona, irma, deOutroDono, outraDona]);
  await q(`INSERT INTO products (id, company_id, name, price, cost_price, stock_qty)
           VALUES ($1, $2, 'Vestido', 39.80, 10, 1000),
                  ($3, $2, 'Camiseta', 20, 5, 0),
                  ($4, $5, 'Da irmã', 10, 2, 4),
                  ($6, $7, 'De outro dono', 10, 2, 4)`,
    [produto, empresa, comGrade, daIrma, irma, alheio, deOutroDono]);
  await q(`INSERT INTO product_variants (id, product_id, sku_suffix, stock_qty, is_active)
           VALUES ($1, $3, 'P', 2, true), ($2, $3, 'M', 1, true)`, [varP, varM, comGrade]);
  await q(`INSERT INTO sync_devices (id, company_id, nome, plataforma, criado_em)
           VALUES ($1, $3, 'Caixa 1', 'windows', now() - interval '30 days'),
                  ($2, $3, 'Caixa 2', 'windows', now() - interval '30 days')`, [pcA, pcB, empresa]);

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: quemEnvia || dona }; req.companyRole = quemEnvia ? 'employee' : 'owner'; next(); });
  app.use('/companies/:id/sync/push', require('../src/routes/syncPush'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ error: err.message }));
});

afterAll(async () => {
  if (client) { await client.query('ROLLBACK'); client.release(); }
  if (pool) await pool.end();
});

const url = `/companies/${empresa}/sync/push`;

function op(aparelho, tipo, payload, { feitoEm = iso(5 * H), sessaoLocal = null } = {}) {
  seqs[aparelho] += 1;
  return {
    op_id: uuid(), device_seq: seqs[aparelho], tipo, feito_em: feitoEm,
    fuso: 'America/Sao_Paulo', sessao_local_id: sessaoLocal, user_id: dona, payload,
  };
}
const enviar = (aparelho, ops) =>
  request(app).post(url).set('X-Aura-Device', aparelho).set('X-Aura-App', 'desktop/1.6.0').send({ device_id: aparelho, ops });
const um = async (aparelho, o) => {
  const r = await enviar(aparelho, [o]);
  expect(r.status).toBe(200);
  return r.body.resultados[0];
};
const venda = (aparelho, sessaoLocal, feitoEm) => op(aparelho, 'venda.criar', {
  sale_id: uuid(),
  itens: [{ product_id: produto, variant_id: null, quantidade: 1, preco_unit: 39.80 }],
  pagamentos: [{ method: 'dinheiro', value: 39.80 }],
}, { sessaoLocal, feitoEm });
const sessoesAbertas = async () => (await q(
  `SELECT id, opened_at, troco_inicial FROM caixa_sessoes WHERE company_id = $1 AND status = 'aberta'`, [empresa])).rows;
const movimentos = async (sessaoId) => (await q(
  'SELECT tipo, valor::float AS valor, created_at, created_by FROM caixa_movimentos WHERE sessao_id = $1 ORDER BY created_at', [sessaoId])).rows;
const sessaoDaVenda = async (saleId) => (await q('SELECT sessao_id FROM sale_payments WHERE sale_id = $1', [saleId])).rows.map((r) => String(r.sessao_id));

const LA = 'local-A-' + uuid();
const LB = 'local-B-' + uuid();
let sessao;
let abrirA;
// Quem faz o push (null = a dona). Teste 13: funcionárias com acesso menor.
let quemEnvia = null;

test('1. PC A abre o caixa offline: sessão com a hora real; venda dele entra nela', async () => {
  const feito = iso(6 * H);
  abrirA = op(pcA, 'caixa.abrir', { sessao_local_id: LA, valor_inicial: 150, operador_id: dona }, { feitoEm: feito, sessaoLocal: LA });
  const r = await um(pcA, abrirA);
  expect(r).toMatchObject({ status: 'aplicada', pendencias: [] });
  const abertas = await sessoesAbertas();
  expect(abertas).toHaveLength(1);
  sessao = String(abertas[0].id);
  expect(r.server_id).toBe(sessao);
  expect(new Date(abertas[0].opened_at).toISOString()).toBe(feito);
  expect(Number(abertas[0].troco_inicial)).toBe(150);
  const { rows: mapa } = await q('SELECT sessao_id, device_id FROM sync_sessoes_caixa WHERE company_id = $1 AND sessao_local_id = $2', [empresa, LA]);
  expect(mapa).toEqual([{ sessao_id: sessao, device_id: pcA }]);

  const v = venda(pcA, LA, iso(5.5 * H));
  expect((await um(pcA, v)).status).toBe('aplicada');
  expect(await sessaoDaVenda(v.payload.sale_id)).toEqual([sessao]);
});

test('2. PC B abre offline: junta na mesma sessão (sem duplicar), venda dele também', async () => {
  const r = await um(pcB, op(pcB, 'caixa.abrir', { valor_inicial: 100 }, { feitoEm: iso(5.8 * H), sessaoLocal: LB }));
  expect(r.status).toBe('pendente');
  expect(r.server_id).toBe(sessao);
  expect(r.juntada).toBe(true);
  expect(r.pendencias).toEqual([expect.objectContaining({
    tipo: 'CAIXA_JUNTADO', sessao_local_id: LB, sessao_id: sessao, troco_aparelho: 100, troco_sessao: 150,
  })]);
  expect(await sessoesAbertas()).toHaveLength(1);
  const v = venda(pcB, LB, iso(5.4 * H));
  expect((await um(pcB, v)).status).toBe('aplicada');
  expect(await sessaoDaVenda(v.payload.sale_id)).toEqual([sessao]);
});

test('3. reenvio e mesmo sessao_local_id com outro op_id: nada duplica', async () => {
  const r = await enviar(pcA, [abrirA]);
  expect(r.body.resultados[0]).toMatchObject({ status: 'repetida', server_id: sessao });
  const outroOp = await um(pcA, op(pcA, 'caixa.abrir', { sessao_local_id: LA, valor_inicial: 150 }, { feitoEm: iso(4 * H) }));
  expect(outroOp).toMatchObject({ status: 'aplicada', server_id: sessao, pendencias: [] });
  // PC B de novo (outro sessao_local_id, sessão já dele): junta sem nova pendência.
  const b2 = await um(pcB, op(pcB, 'caixa.abrir', { valor_inicial: 100 }, { feitoEm: iso(4 * H), sessaoLocal: 'local-B2-' + uuid() }));
  expect(b2).toMatchObject({ status: 'aplicada', server_id: sessao, pendencias: [] });
  const { rows } = await q('SELECT COUNT(*)::int AS n FROM caixa_sessoes WHERE company_id = $1', [empresa]);
  expect(rows[0].n).toBe(1);
});

test('4. sangria e suprimento offline: hora real; reenvio não duplica', async () => {
  const feito = iso(5 * H);
  const sangria = op(pcA, 'caixa.sangria', { valor: 50, motivo: '  depósito   no banco ' }, { feitoEm: feito, sessaoLocal: LA });
  const r = await um(pcA, sangria);
  expect(r.status).toBe('aplicada');
  expect((await enviar(pcA, [sangria])).body.resultados[0]).toMatchObject({ status: 'repetida', server_id: r.server_id });
  const sup = await um(pcB, op(pcB, 'caixa.suprimento', { valor: 20 }, { sessaoLocal: LB }));
  expect(sup.status).toBe('aplicada');
  const ms = await movimentos(sessao);
  expect(ms.map((m) => [m.tipo, m.valor])).toEqual([['sangria', 50], ['suprimento', 20]]);
  expect(new Date(ms[0].created_at).toISOString()).toBe(feito);
  expect(ms[0].created_by).toBe(dona);
  const { rows: [motivo] } = await q('SELECT motivo FROM caixa_movimentos WHERE id = $1', [r.server_id]);
  expect(motivo.motivo).toBe('depósito no banco');
});

test('5. sangria maior que a gaveta: entra, com SANGRIA_ACIMA_DO_CAIXA', async () => {
  // gaveta: 150 + 39,80 + 39,80 (vendas em dinheiro) + 20 - 50 = 199,60
  const r = await um(pcA, op(pcA, 'caixa.sangria', { valor: 500 }, { sessaoLocal: LA, feitoEm: iso(4.5 * H) }));
  expect(r.status).toBe('pendente');
  expect(r.pendencias).toEqual([expect.objectContaining({ tipo: 'SANGRIA_ACIMA_DO_CAIXA', valor: 500, em_caixa: 199.6 })]);
  expect((await movimentos(sessao)).map((m) => m.valor)).toEqual([50, 20, 500]);
});

let fechadaEm;
test('6. sangria que chega depois do fechamento online: entra na sessão fechada, com pendência', async () => {
  const f = await caixaService.fechar(empresa, dona, 0, null);
  fechadaEm = new Date(f.closed_at).toISOString();
  const esperado = Number(f.dinheiro_esperado);
  const r = await um(pcB, op(pcB, 'caixa.sangria', { valor: 10, motivo: 'motoboy' }, { sessaoLocal: LB, feitoEm: iso(4 * H) }));
  expect(r.status).toBe('pendente');
  expect(r.pendencias).toEqual([expect.objectContaining({ tipo: 'SESSAO_FECHADA', sessao_id: sessao, fechada_em: fechadaEm, valor: 10 })]);
  expect((await movimentos(sessao)).map((m) => m.valor)).toEqual([50, 20, 500, 10]);
  const { rows: [snap] } = await q('SELECT dinheiro_esperado::float AS e FROM caixa_fechamentos WHERE sessao_id = $1', [sessao]);
  expect(snap.e).toBe(esperado);
  // O detalhe da sessão fechada mostra o movimento.
  const det = await caixaService.getSessao(empresa, sessao);
  expect(det.movimentos).toHaveLength(4);
});

let sessao2;
test('7. abrir offline com hora antes do último fechamento: abre no fechamento (CAIXA_SOBREPOSTO)', async () => {
  const LA2 = 'local-A2-' + uuid();
  const r = await um(pcA, op(pcA, 'caixa.abrir', { valor_inicial: 80 }, { sessaoLocal: LA2, feitoEm: iso(3 * H) }));
  expect(r.status).toBe('pendente');
  expect(r.pendencias).toEqual([expect.objectContaining({ tipo: 'CAIXA_SOBREPOSTO', aberta_em: fechadaEm })]);
  const abertas = await sessoesAbertas();
  expect(abertas).toHaveLength(1);
  sessao2 = String(abertas[0].id);
  expect(sessao2).not.toBe(sessao);
  expect(new Date(abertas[0].opened_at).toISOString()).toBe(fechadaEm);
});

test('8. sessao_local_id desconhecido: na sessão aberta com pendência; sem sessão aberta, só a pendência', async () => {
  const r = await um(pcA, op(pcA, 'caixa.suprimento', { valor: 5 }, { sessaoLocal: 'nunca-abriu' }));
  expect(r.status).toBe('pendente');
  expect(r.pendencias).toEqual([expect.objectContaining({ tipo: 'SESSAO_LOCAL_DESCONHECIDA', sessao_id: sessao2 })]);
  expect((await movimentos(sessao2)).map((m) => m.valor)).toEqual([5]);

  await caixaService.fechar(empresa, dona, 0, null);
  const antes = (await q('SELECT COUNT(*)::int AS n FROM caixa_movimentos WHERE company_id = $1', [empresa])).rows[0].n;
  const o = op(pcA, 'caixa.sangria', { valor: 7, motivo: 'troco' }, { sessaoLocal: 'nunca-abriu' });
  const s = await um(pcA, o);
  expect(s).toMatchObject({ status: 'pendente', server_id: null });
  expect(s.pendencias).toEqual([expect.objectContaining({ tipo: 'MOVIMENTO_SEM_SESSAO', movimento: 'sangria', valor: 7, motivo: 'troco' })]);
  expect((await q('SELECT COUNT(*)::int AS n FROM caixa_movimentos WHERE company_id = $1', [empresa])).rows[0].n).toBe(antes);
  const { rows: [g] } = await q('SELECT status, pendencias FROM sync_ops WHERE company_id = $1 AND op_id = $2', [empresa, o.op_id]);
  expect(g.status).toBe('pendente');
  expect((await enviar(pcA, [o])).body.resultados[0].status).toBe('repetida');
});

test('9. caixa.fechar não existe na fila (D7); valor inválido rejeitado', async () => {
  const f = await um(pcA, op(pcA, 'caixa.fechar', { dinheiro_contado: 10 }));
  expect(f).toMatchObject({ status: 'rejeitada', erro: { code: 'TIPO_DESCONHECIDO' } });
  const s = await um(pcA, op(pcA, 'caixa.sangria', { valor: -3 }, { sessaoLocal: LA }));
  expect(s).toMatchObject({ status: 'rejeitada', erro: { code: 'PAYLOAD_INVALIDO', campo: 'valor' } });
  const a = await um(pcA, op(pcA, 'caixa.abrir', { valor_inicial: 10 }));
  expect(a).toMatchObject({ status: 'rejeitada', erro: { code: 'PAYLOAD_INVALIDO' } });
});

const saldo = async (id) => Number((await q('SELECT stock_qty FROM products WHERE id = $1', [id])).rows[0].stock_qty);
const saldoVar = async (id) => Number((await q('SELECT stock_qty FROM product_variants WHERE id = $1', [id])).rows[0].stock_qty);

test('10. estoque.entrada: soma, custo médio, hora real; reenvio não duplica', async () => {
  await q('UPDATE products SET stock_qty = 10, cost_price = 10, weighted_avg_cost = NULL WHERE id = $1', [produto]);
  const feito = iso(2 * H);
  const e = op(pcA, 'estoque.entrada', { product_id: produto, delta: 10, custo_unit: 20, nota: '123' }, { feitoEm: feito });
  const r = await um(pcA, e);
  expect(r).toMatchObject({ status: 'aplicada', pendencias: [] });
  expect(await saldo(produto)).toBe(20);
  const { rows: [p] } = await q('SELECT weighted_avg_cost::float AS m FROM products WHERE id = $1', [produto]);
  expect(p.m).toBe(15);
  const { rows: ms } = await q(
    `SELECT id, type, quantity::float AS q, created_at, notes FROM stock_movements WHERE reference_id = $1`, [e.op_id]);
  expect(ms).toHaveLength(1);
  expect(ms[0]).toMatchObject({ type: 'in', q: 10, notes: 'Entrada offline · NF 123' });
  expect(String(ms[0].id)).toBe(r.server_id);
  expect(new Date(ms[0].created_at).toISOString()).toBe(feito);
  expect((await enviar(pcA, [e])).body.resultados[0]).toMatchObject({ status: 'repetida', server_id: r.server_id });
  expect(await saldo(produto)).toBe(20);
});

test('11. estoque.ajuste: negativo vira pendência (D5); contado + saldo_visto sobre o saldo atual', async () => {
  const a = op(pcA, 'estoque.ajuste', { product_id: produto, delta: -30, motivo: 'quebra' });
  const r = await um(pcA, a);
  expect(r.status).toBe('pendente');
  expect(r.pendencias).toEqual([{
    tipo: 'ESTOQUE_NEGATIVO', product_id: produto, variant_id: null, nome: null, quantidade: -30, saldo_antes: 20, saldo_depois: -10,
  }]);
  expect(await saldo(produto)).toBe(-10);
  const { rows: ms } = await q(
    `SELECT type, quantity::float AS q, reference_type, notes FROM stock_movements WHERE reference_id = $1`, [a.op_id]);
  expect(ms).toEqual([{ type: 'adjustment', q: 30, reference_type: 'ajuste_offline', notes: 'Ajuste offline: -30 · quebra' }]);
  expect((await enviar(pcA, [a])).body.resultados[0].status).toBe('repetida');
  expect(await saldo(produto)).toBe(-10);
  // O aparelho via 5 e contou 8 (+3): aplica +3 sobre o -10 de agora.
  const c = await um(pcA, op(pcA, 'estoque.ajuste', { product_id: produto, contado: 8, saldo_visto: 5 }));
  expect(c.status).toBe('pendente');
  expect(await saldo(produto)).toBe(-7);
});

test('12. grade, variante, apagado, outro dono e loja irmã', async () => {
  const semVar = await um(pcA, op(pcA, 'estoque.entrada', { product_id: comGrade, delta: 3 }));
  expect(semVar).toMatchObject({ status: 'pendente', server_id: null });
  expect(semVar.pendencias).toEqual([expect.objectContaining({ tipo: 'GRADE_DIVERGENTE', operacao: 'estoque.entrada', delta: 3 })]);
  const comVar = await um(pcA, op(pcA, 'estoque.entrada', { product_id: comGrade, variant_id: varP, delta: 3 }));
  expect(comVar.status).toBe('aplicada');
  expect(await saldoVar(varP)).toBe(5);
  const ajVar = await um(pcB, op(pcB, 'estoque.ajuste', { product_id: comGrade, variant_id: varM, delta: -2 }));
  expect(ajVar.status).toBe('pendente');
  expect(ajVar.pendencias[0]).toMatchObject({ tipo: 'ESTOQUE_NEGATIVO', variant_id: varM, saldo_depois: -1 });
  expect(await saldoVar(varM)).toBe(-1);

  const sumiu = await um(pcA, op(pcA, 'estoque.ajuste', { product_id: apagado, delta: 2, nome: 'Saia' }));
  expect(sumiu).toMatchObject({ status: 'pendente', server_id: null });
  expect(sumiu.pendencias).toEqual([expect.objectContaining({ tipo: 'PRODUTO_APAGADO', product_id: apagado, nome: 'Saia', delta: 2 })]);

  const fora = await um(pcA, op(pcA, 'estoque.entrada', { product_id: alheio, delta: 1 }));
  expect(fora).toMatchObject({ status: 'rejeitada', erro: { code: 'PRODUTO_INVALIDO' } });
  const varErrada = await um(pcA, op(pcA, 'estoque.ajuste', { product_id: produto, variant_id: varP, delta: 1 }));
  expect(varErrada).toMatchObject({ status: 'rejeitada', erro: { code: 'VARIANTE_INVALIDA' } });

  // Produto compartilhado da loja irmã: o estoque mora lá; o ajuste não é aplicado aqui.
  await q('UPDATE products SET is_group_shared = true WHERE id = $1', [daIrma]);
  await q('UPDATE companies SET billing_owner_company_id = $1 WHERE id = $2', [empresa, irma]);
  const irmaAj = await um(pcA, op(pcA, 'estoque.ajuste', { product_id: daIrma, delta: -1 }));
  expect(irmaAj.status).toBe('pendente');
  expect(irmaAj.pendencias).toEqual([expect.objectContaining({ tipo: 'PRODUTO_DE_OUTRA_LOJA', loja_dona: irma })]);
  expect(await saldo(daIrma)).toBe(4);
});

test('13. o push não dá mais acesso ao estoque do que o login tem online', async () => {
  const soConsulta = uuid();
  const semEstoque = uuid();
  const semCusto = uuid();
  for (const u of [soConsulta, semEstoque, semCusto]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Funcionária')`,
      [u, `fixture-${u}@example.test`]);
  }
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions) VALUES
             ($1, $2, 'employee', '{"pdv": true, "estoque_consulta": true}'::jsonb),
             ($1, $3, 'employee', '{"pdv": true, "estoque": false}'::jsonb),
             ($1, $4, 'employee', '{"pdv": true, "estoque": true, "painel": false}'::jsonb)`,
    [empresa, soConsulta, semEstoque, semCusto]);
  await q('UPDATE products SET stock_qty = 10, cost_price = 10, weighted_avg_cost = 10 WHERE id = $1', [produto]);
  const custo = async () => (await q(
    'SELECT cost_price::float AS c, weighted_avg_cost::float AS m FROM products WHERE id = $1', [produto])).rows[0];
  const movs = async (opId) => (await q('SELECT 1 FROM stock_movements WHERE reference_id = $1', [opId])).rows.length;

  try {
    // "Estoque só consulta": online é 403 na entrada e no ajuste. Aqui a
    // operação fica guardada como pendente e o estoque não muda.
    quemEnvia = soConsulta;
    const e1 = op(pcA, 'estoque.entrada', { product_id: produto, delta: 50, custo_unit: 999, nome: 'Vestido' });
    const r1 = await um(pcA, e1);
    expect(r1).toMatchObject({ status: 'pendente', server_id: null });
    expect(r1.pendencias).toEqual([expect.objectContaining({ tipo: 'SEM_PERMISSAO_ESTOQUE', operacao: 'estoque.entrada', product_id: produto, delta: 50 })]);
    const a1 = op(pcA, 'estoque.ajuste', { product_id: produto, delta: -7 });
    const r2 = await um(pcA, a1);
    expect(r2).toMatchObject({ status: 'pendente', server_id: null });
    expect(r2.pendencias).toEqual([expect.objectContaining({ tipo: 'SEM_PERMISSAO_ESTOQUE', operacao: 'estoque.ajuste', delta: -7 })]);
    expect(await saldo(produto)).toBe(10);
    expect(await custo()).toEqual({ c: 10, m: 10 });
    expect(await movs(e1.op_id) + await movs(a1.op_id)).toBe(0);
    // Reenvio: a mesma resposta, nada aplicado.
    expect((await enviar(pcA, [e1])).body.resultados[0]).toMatchObject({ status: 'repetida', server_id: null });
    expect(await saldo(produto)).toBe(10);

    // Chave estoque desligada: não ajusta (como o aplicar da conferência).
    quemEnvia = semEstoque;
    const r3 = await um(pcA, op(pcA, 'estoque.ajuste', { product_id: produto, delta: 4 }));
    expect(r3.pendencias).toEqual([expect.objectContaining({ tipo: 'SEM_PERMISSAO_ESTOQUE', operacao: 'estoque.ajuste', delta: 4 })]);
    expect(await saldo(produto)).toBe(10);

    // Mexe no estoque mas não vê custo: a entrada entra, o custo não.
    quemEnvia = semCusto;
    const e2 = op(pcA, 'estoque.entrada', { product_id: produto, delta: 5, custo_unit: 999 });
    const r4 = await um(pcA, e2);
    expect(r4.status).toBe('pendente');
    expect(r4.server_id).toBeTruthy();
    expect(r4.pendencias).toEqual([{ tipo: 'CUSTO_NAO_APLICADO', operacao: 'estoque.entrada', product_id: produto, variant_id: null, nome: null }]);
    expect(await saldo(produto)).toBe(15);
    expect(await custo()).toEqual({ c: 10, m: 10 });
    const { rows: [m] } = await q('SELECT unit_cost FROM stock_movements WHERE reference_id = $1', [e2.op_id]);
    expect(m.unit_cost).toBeNull();
    // E ajusta normalmente.
    expect((await um(pcA, op(pcA, 'estoque.ajuste', { product_id: produto, delta: -1 }))).status).toBe('aplicada');
    expect(await saldo(produto)).toBe(14);
  } finally {
    quemEnvia = null;
  }
  // A dona continua gravando tudo, com custo.
  const r5 = await um(pcA, op(pcA, 'estoque.entrada', { product_id: produto, delta: 14, custo_unit: 20 }));
  expect(r5).toMatchObject({ status: 'aplicada', pendencias: [] });
  expect((await custo()).m).toBe(15);
});
