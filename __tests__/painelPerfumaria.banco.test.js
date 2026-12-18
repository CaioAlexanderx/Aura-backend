// ============================================================
// AURA. — Painel da perfumaria (Perfumaria fase 6) — Postgres real
//
//   1. loja: marcas (vendas e margem), mais vendidos, parado de 90 dias
//      (tester e kit fora), baixa Tester em reais, lote vencido e a vencer
//      em reais, kit vendido; venda cancelada e troca fora
//   2. grupo (escopo=grupo): soma a filial da frente perfumaria; a filial
//      fica fora para quem nela tem Painel desligado, só consulta ou nenhum
//      vínculo, e a loja do grupo sem o módulo no plano fica fora de todos
//   1b. perfume vendido só dentro de kit na hora (stock_movements com
//      kit_product_id): não é parado e entra no "vai faltar"
//   1c. mais de 5.000 itens: o painel soma todos (sem o teto da exportação)
//   3. gate: Essencial (403), outra frente (403), override por empresa (200)
//   4. pessoas: so consulta (403), Painel desligado (403), sem custo (null)
//   5. periodo invalido (400)
//
// Mesmo arranjo de kits.banco.test.js: tudo numa transacao revertida no
// afterAll; uma fila so para as consultas, cada uma num SAVEPOINT.
// ============================================================
'use strict';

jest.mock('../src/middleware/auth', () => {
  const passa = (req, res, next) => next();
  return {
    requireAuth: passa,
    requireCompanyAccess: () => passa,
    requireRole: () => passa,
    requirePlan: () => passa,
    requireFeature: () => passa,
  };
});

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(120000);

let pool;
let client;
let app;

const donoId = uuid();
const consultaId = uuid();
const semPainelId = uuid();
const semCustoId = uuid();
const filialSemPainelId = uuid();
const semVinculoId = uuid();
const filialConsultaId = uuid();
const grupoEssencial = uuid();
const grande = uuid();
const loja = uuid();
const filial = uuid();
const essencial = uuid();
const varejo = uuid();
const varejoLiberado = uuid();
const P = {};
let V100;
let VTester;

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

async function venda(companyId, itens, { dias = 5, status = 'completed', type = 'sale' } = {}) {
  const total = itens.reduce((s, i) => s + i.qtd * i.preco, 0);
  const s = await um(
    `INSERT INTO sales (company_id, total_amount, status, type, created_at)
     VALUES ($1, $2, $3, $4, now() - ($5 || ' days')::interval) RETURNING id`,
    [companyId, total, status, type, String(dias)]
  );
  for (const i of itens) {
    await q(
      `INSERT INTO sale_items (sale_id, product_id, variant_id, quantity, unit_price, total_price, unit_cost)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [s.id, i.pid, i.vid || null, i.qtd, i.preco, i.qtd * i.preco, i.custo === undefined ? null : i.custo]
    );
  }
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  const db = require('../src/config/database');
  let fila = Promise.resolve();
  const enfileirar = (fn) => {
    const p = fila.then(fn);
    fila = p.catch(() => {});
    return p;
  };
  let qn = 0;
  db.query.mockImplementation((sql, params) => enfileirar(async () => {
    qn += 1;
    const sp = `q_${qn}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const r = await client.query(sql, params);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      return r;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      throw err;
    }
  }));

  for (const [id, nome] of [[donoId, 'Dono'], [consultaId, 'Consulta'], [semPainelId, 'Sem painel'], [semCustoId, 'Sem custo'],
    [filialSemPainelId, 'Filial sem painel'], [semVinculoId, 'Sem vinculo'], [filialConsultaId, 'Filial consulta']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`,
      [id, `fixture-${id}@example.test`, `Fixture ${nome}`]);
  }
  const empresa = (id, nome, plan, segment, extra = {}) => q(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, pdv_settings, billing_owner_company_id, module_overrides)
     VALUES ($1, $2, $3, $3, $4, $5, '{}'::jsonb, $6, $7::jsonb)`,
    [id, donoId, nome, plan, segment, extra.dona || null, JSON.stringify(extra.overrides || {})]
  );
  await empresa(loja, 'Fixture Perfumaria', 'negocio', 'perfumaria');
  await empresa(filial, 'Fixture Filial', 'negocio', 'perfumaria', { dona: loja });
  await empresa(essencial, 'Fixture Essencial', 'essencial', 'perfumaria');
  await empresa(varejo, 'Fixture Varejo', 'negocio', 'varejo');
  await empresa(varejoLiberado, 'Fixture Liberado', 'essencial', 'varejo', { overrides: { painel_perfumaria: true } });
  await empresa(grupoEssencial, 'Fixture Grupo Essencial', 'essencial', 'perfumaria', { dona: loja });
  await empresa(grande, 'Fixture Grande', 'negocio', 'perfumaria');
  for (const [uid, perms] of [
    [consultaId, { estoque_consulta: true, estoque: true }],
    [semPainelId, { painel: false, pdv: true }],
    [semCustoId, { painel: true, custos: false }],
    [filialSemPainelId, { painel: true, pdv: true }],
    [semVinculoId, { painel: true, pdv: true }],
    [filialConsultaId, { painel: true, pdv: true }],
  ]) {
    await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, status, is_active)
             VALUES ($1, $2, 'vendedor', $3::jsonb, 'active', true)`, [loja, uid, JSON.stringify(perms)]);
  }
  // Na filial: um com o Painel desligado, outro só consulta; semVinculo não é membro dela.
  for (const [uid, perms] of [
    [filialSemPainelId, { painel: false, pdv: true }],
    [filialConsultaId, { estoque_consulta: true, estoque: true }],
  ]) {
    await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions, status, is_active)
             VALUES ($1, $2, 'vendedor', $3::jsonb, 'active', true)`, [filial, uid, JSON.stringify(perms)]);
  }

  const novo = async (companyId, nome, { marca = null, preco = 10, custo = null, estoque = 0, criadoHa = 10, kit = null } = {}) => (await um(
    `INSERT INTO products (company_id, name, brand, price, cost_price, stock_qty, unit, created_at, kit_modo)
     VALUES ($1, $2, $3, $4, $5, $6, 'un', now() - ($7 || ' days')::interval, $8) RETURNING id`,
    [companyId, nome, marca, preco, custo, estoque, String(criadoHa), kit])).id;
  P.linha = await novo(loja, 'Linha Teste', { marca: 'Casa Teste', preco: 250, custo: 90, criadoHa: 300 });
  V100 = (await um(`INSERT INTO product_variants (product_id, sku_suffix, price_override, cost_override, stock_qty, is_active)
                    VALUES ($1, 'EDP 100 ml', 250, 100, 3, true) RETURNING id`, [P.linha])).id;
  VTester = (await um(`INSERT INTO product_variants (product_id, sku_suffix, cost_override, stock_qty, is_active, nao_vende)
                       VALUES ($1, 'Tester', 0, 1, true, true) RETURNING id`, [P.linha])).id;
  P.outra = await novo(loja, 'Body Splash', { marca: 'Outra Marca', preco: 50, custo: 25, estoque: 10, criadoHa: 300 });
  P.parado = await novo(loja, 'Colônia Esquecida', { preco: 80, custo: 30, estoque: 4, criadoHa: 200 });
  P.novo = await novo(loja, 'Lançamento', { preco: 80, custo: 30, estoque: 6, criadoHa: 20 });
  P.kit = await novo(loja, 'Kit Presente', { preco: 120, custo: 50, estoque: 0, criadoHa: 300, kit: 'na_hora' });
  P.filial = await novo(filial, 'Perfume da Filial', { marca: 'Filial Marca', preco: 80, custo: 30, estoque: 5, criadoHa: 300 });
  P.doKit = await novo(loja, 'Perfume do Kit', { preco: 90, custo: 40, estoque: 2, criadoHa: 300 });
  P.essencial = await novo(grupoEssencial, 'Perfume Essencial', { marca: 'Essencial Marca', preco: 60, custo: 20, estoque: 3, criadoHa: 300 });
  P.grande = await novo(grande, 'Linha Grande', { preco: 10, custo: 1, criadoHa: 300 });
  // 5.001 apresentações paradas (acima do teto de 5.000 da exportação).
  await q(`INSERT INTO product_variants (product_id, sku_suffix, cost_override, stock_qty, is_active)
           SELECT $1, 'G' || g, 1, 1, true FROM generate_series(1, 5001) g`, [P.grande]);
  P.varejo = await novo(varejoLiberado, 'Item Varejo', { marca: 'Varejo', preco: 40, custo: 10, estoque: 5, criadoHa: 300 });

  await venda(loja, [{ pid: P.linha, vid: V100, qtd: 2, preco: 250, custo: 100 }]);
  await venda(loja, [{ pid: P.outra, qtd: 4, preco: 50, custo: 25 }]);
  await venda(loja, [{ pid: P.kit, qtd: 1, preco: 120, custo: 50 }]);
  await venda(loja, [{ pid: P.outra, qtd: 50, preco: 50, custo: 25 }], { status: 'cancelled' });
  await venda(loja, [{ pid: P.outra, qtd: 7, preco: 50, custo: 25 }], { type: 'troca' });
  await venda(loja, [{ pid: P.outra, qtd: 3, preco: 50, custo: 25 }], { dias: 120 }); // fora dos 90 dias
  await venda(filial, [{ pid: P.filial, qtd: 1, preco: 80, custo: 30 }]);
  await venda(varejoLiberado, [{ pid: P.varejo, qtd: 2, preco: 40, custo: 10 }]);
  await venda(grupoEssencial, [{ pid: P.essencial, qtd: 1, preco: 60, custo: 20 }]);
  // O Perfume do Kit saiu só dentro do Kit Presente (kit na hora, 517): sem sale_items.
  await q(`INSERT INTO stock_movements (product_id, company_id, type, quantity, reference_type, notes, kit_product_id, created_at)
           VALUES ($1, $2, 'out', 4, 'sale', 'kit Kit Presente', $3, now() - interval '5 days')`,
    [P.doKit, loja, P.kit]);

  // Lotes (validade): 1 vencido na apresentacao (custo 100); 2 a vencer em 20 dias (custo 25).
  await q(`INSERT INTO stock_lots (company_id, product_id, variant_id, lote, validade, quantidade, quantidade_entrada)
           VALUES ($1, $2, $3, 'L1', (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1, 1, 1),
                  ($1, $4, NULL, 'L2', (now() AT TIME ZONE 'America/Sao_Paulo')::date + 20, 2, 2)`,
    [loja, P.linha, V100, P.outra]);
  // Baixas: Tester (entra) e Vencido (nao entra).
  await q(`INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_type, notes, unit_cost, created_at)
           VALUES ($1, $2, 'out', 1, $3, 'baixa_lote', 'Baixa de lote: Tester · aberto no balcão', 100, now() - interval '2 days'),
                  ($1, $2, 'out', 1, $3, 'baixa_lote', 'Baixa de lote: Vencido', 100, now() - interval '2 days'),
                  ($1, $2, 'out', 1, $3, 'baixa_lote', 'Baixa de lote: Tester', 100, now() - interval '200 days')`,
    [P.linha, loja, V100]);

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const quem = req.get('x-user') || 'dono';
    const ids = {
      dono: donoId, consulta: consultaId, sempainel: semPainelId, semcusto: semCustoId,
      filialsempainel: filialSemPainelId, semvinculo: semVinculoId, filialconsulta: filialConsultaId,
    };
    req.user = { id: ids[quem], role: 'client', plan: 'negocio' };
    req.companyRole = quem === 'dono' ? 'owner' : 'member';
    next();
  });
  app.use('/companies/:id/perfumaria', require('../src/routes/painelPerfumaria'));
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const painel = (cid, qs = '', quem = 'dono') => request(app).get(`/companies/${cid}/perfumaria/painel${qs}`).set('x-user', quem);

describe('1. painel da loja (90 dias)', () => {
  let r;
  beforeAll(async () => { r = await painel(loja); });

  test('200, periodo e escopo', () => {
    expect(r.status).toBe(200);
    expect(r.body.periodo).toMatchObject({ chave: '90', dias: 90 });
    expect(r.body.escopo).toBe('loja');
    expect(r.body.pode_ver_custo).toBe(true);
  });

  test('marcas: cancelada, troca e venda de 120 dias fora; kit e tester fora', () => {
    expect(r.body.marcas_vendas).toEqual([
      { marca: 'Casa Teste', faturamento: 500, parte: 71.4 },
      { marca: 'Outra Marca', faturamento: 200, parte: 28.6 },
    ]);
    expect(r.body.marcas_margem).toEqual([
      { marca: 'Casa Teste', margem: 60, faturamento: 500 },
      { marca: 'Outra Marca', margem: 50, faturamento: 200 },
    ]);
  });

  test('mais vendidos (apresentacao com o rotulo)', () => {
    expect(r.body.mais_vendidos.map((x) => x.vendidos)).toEqual([4, 2]);
    expect(r.body.mais_vendidos[0].nome).toBe('Body Splash');
    expect(r.body.mais_vendidos[1].nome).toMatch(/^Linha Teste · .*EDP 100 ml/);
  });

  test('parados ha 90 dias: so o produto antigo sem venda; tester, kit e o lancamento fora', () => {
    expect(r.body.parados).toMatchObject({ dias: 90, produtos: 1, itens: 1, valor_custo: 120, sem_custo: 0 });
    expect(r.body.parados.lista).toEqual([{ nome: 'Colônia Esquecida', estoque: 4, dias_sem_vender: null, valor_custo: 120 }]);
  });

  test('validade em reais, testers abertos no periodo, kits', () => {
    expect(r.body.validade).toEqual({
      controle: true,
      vencidos: { unidades: 1, valor_custo: 100, sem_custo: 0 },
      ate_60: { unidades: 2, valor_custo: 50, sem_custo: 0 },
    });
    expect(r.body.testers).toEqual({ unidades: 1, valor_custo: 100, sem_custo: 0 });
    expect(r.body.kits).toEqual({
      vendidos: 1, faturamento: 120, margem: 58.3,
      top: [{ nome: 'Kit Presente', vendidos: 1, faturamento: 120 }],
    });
  });

  test('vendido so dentro de kit na hora: nao e parado e entra no vai faltar', () => {
    expect(r.body.parados.lista.map((x) => x.nome)).not.toContain('Perfume do Kit');
    expect(r.body.vai_faltar.map((x) => x.nome)).toContain('Perfume do Kit');
    expect(r.body.mais_vendidos.map((x) => x.nome)).not.toContain('Perfume do Kit');
  });

  test('GET nao grava: o lote vencido fica como estava', async () => {
    const l = await um(`SELECT quantidade FROM stock_lots WHERE product_id = $1 AND lote = 'L1'`, [P.linha]);
    expect(Number(l.quantidade)).toBe(1);
  });

  test('periodo "mes" e 365: a baixa Tester de 200 dias so entra nos 12 meses', async () => {
    const ano = await painel(loja, '?periodo=365');
    expect(ano.status).toBe(200);
    expect(ano.body.testers).toEqual({ unidades: 2, valor_custo: 200, sem_custo: 0 });
    expect(ano.body.marcas_vendas.find((m) => m.marca === 'Outra Marca').faturamento).toBe(350);
    const mes = await painel(loja, '?periodo=mes');
    expect(mes.status).toBe(200);
    expect(mes.body.periodo.chave).toBe('mes');
  });
});

describe('1c. mais de 5.000 itens', () => {
  test('o painel soma todos: nada cortado pelo teto da exportacao', async () => {
    const r = await painel(grande);
    expect(r.status).toBe(200);
    expect(r.body.parados).toMatchObject({ produtos: 1, itens: 5001, valor_custo: 5001, sem_custo: 0 });
    expect(r.body.parados.lista).toHaveLength(30);
  });
});

describe('2. grupo', () => {
  test('escopo=grupo soma a filial da frente perfumaria', async () => {
    const r = await painel(loja, '?escopo=grupo');
    expect(r.status).toBe(200);
    expect(r.body.escopo).toBe('grupo');
    expect(r.body.marcas_vendas.map((m) => m.marca)).toEqual(['Casa Teste', 'Outra Marca', 'Filial Marca']);
    expect(r.body.mais_vendidos.find((x) => x.nome === 'Perfume da Filial')).toMatchObject({ loja: 'Fixture Filial' });
  });
  test('loja do grupo sem o modulo no plano (Essencial) fica fora, mesmo para a dona', async () => {
    const r = await painel(loja, '?escopo=grupo');
    expect(r.body.marcas_vendas.map((m) => m.marca)).not.toContain('Essencial Marca');
  });
  test.each([
    ['filialsempainel', 'Painel desligado na filial'],
    ['filialconsulta', 'so consulta na filial'],
    ['semvinculo', 'sem vinculo com a filial'],
  ])('%s (%s): a filial fica fora do grupo', async (quem) => {
    const r = await painel(loja, '?escopo=grupo', quem);
    expect(r.status).toBe(200);
    expect(r.body.escopo).toBe('loja');
    expect(r.body.marcas_vendas.map((m) => m.marca)).toEqual(['Casa Teste', 'Outra Marca']);
  });
  test('escopo invalido: 400', async () => {
    const r = await painel(loja, '?escopo=tudo');
    expect(r.status).toBe(400);
  });
});

describe('3. gate de plano e de frente', () => {
  test('Essencial: 403 PLANO_SEM_PAINEL_PERFUMARIA', async () => {
    const r = await painel(essencial);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PLANO_SEM_PAINEL_PERFUMARIA');
  });
  test('outra frente: 403 PAINEL_SO_PERFUMARIA', async () => {
    const r = await painel(varejo);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PAINEL_SO_PERFUMARIA');
  });
  test('override por empresa: 200 mesmo no Essencial e fora da frente', async () => {
    const r = await painel(varejoLiberado);
    expect(r.status).toBe(200);
    expect(r.body.marcas_vendas).toEqual([{ marca: 'Varejo', faturamento: 80, parte: 100 }]);
    expect(r.body.validade.controle).toBe(false);
  });
});

describe('4. pessoas', () => {
  test('so consulta: 403', async () => {
    const r = await painel(loja, '', 'consulta');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('ESTOQUE_SO_CONSULTA');
  });
  test('Painel desligado: 403', async () => {
    const r = await painel(loja, '', 'sempainel');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('SEM_ACESSO_AO_PAINEL');
  });
  test('sem custo: margem e valores a custo em null; vendas e contagens ficam', async () => {
    const r = await painel(loja, '', 'semcusto');
    expect(r.status).toBe(200);
    expect(r.body.pode_ver_custo).toBe(false);
    expect(r.body.marcas_margem).toEqual([]);
    expect(r.body.parados).toMatchObject({ produtos: 1, valor_custo: null, sem_custo: null });
    expect(r.body.validade.vencidos).toEqual({ unidades: 1, valor_custo: null, sem_custo: null });
    expect(r.body.testers).toEqual({ unidades: 1, valor_custo: null, sem_custo: null });
    expect(r.body.kits.margem).toBeNull();
    expect(r.body.marcas_vendas[0]).toEqual({ marca: 'Casa Teste', faturamento: 500, parte: 71.4 });
  });
});

describe('4b. instabilidade', () => {
  test('falha de conexao ao ler a permissao: 503 DB_CONN_TRANSIENT', async () => {
    const db = require('../src/config/database');
    const real = db.query.getMockImplementation();
    db.query
      .mockImplementationOnce(real) // gate (companies)
      .mockImplementationOnce(() => Promise.reject(new Error('Connection terminated unexpectedly')));
    const r = await painel(loja, '', 'semcusto');
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('DB_CONN_TRANSIENT');
  });
});

describe('5. parametros', () => {
  test('periodo invalido: 400', async () => {
    const r = await painel(loja, '?periodo=7');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PAINEL_PARAMETRO');
  });
});
