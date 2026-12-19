// ============================================================
// AURA. — OS do veiculo (Mecanica fase 1, migration 522) — Postgres real
//
//   1. gate: OS desligada ou outra frente -> 403
//   2. abrir: carro de outro cliente 409; km menor 409 (confirmado passa e
//      vira o km do carro); mecanico de outra loja 404; servicos, linhas,
//      peca do cliente sem valor, custo do dia da peca
//   3. reparo continua igual e recusa os tipos da oficina
//   4. etapas: caminho, aprovacao antes da execucao, status acompanha,
//      /status so entrega e cancela, venda de outro cliente 409
//   5. ficha do veiculo: historico, visitas, dono na epoca
//   6. dado pessoal: RENAVAM e chassi fora da OS, da lista, do A4, do link
//      e do log/500
//   7. FISCAL ponta a ponta: as linhas do Caixa no /nfce/emit de verdade
//      (homologacao): a NFC-e leva so a peca do estoque; a NFS-e (pela OS)
//      leva mao de obra e feito fora; a peca do cliente em nenhuma e nao
//      soma; a peca digitada vai na NFC-e com NCM 00000000 (aviso antes)
//   8. primeiros passos: a OS do veiculo conta
//
// Mesmo arranjo de veiculos.banco.test.js: tudo numa transacao revertida no
// afterAll; uma fila so para as consultas, cada uma num SAVEPOINT.
// Dados ficticios.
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
jest.mock('../src/middleware/auditLog', () => ({ logAuditAction: jest.fn() }));
// O gateway (producao) nao sai da maquina: grava o que iria para a Sefaz.
const mockEnviado = [];
jest.mock('../src/services/nuvemfiscal', () => {
  const real = jest.requireActual('../src/services/nuvemfiscal');
  const ok = async (company, payload) => {
    mockEnviado.push(JSON.parse(JSON.stringify(payload)));
    return { id: 'nf-teste', status: 'autorizado', chave_acesso: '4'.repeat(44), numero_protocolo: 'P1',
      codigo_status: '100', motivo_status: 'Autorizado' };
  };
  return { ...real, emitNfce: jest.fn(ok), emitNfe: jest.fn(ok) };
});

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

jest.setTimeout(120000);

let antesDaEtapa = null;
let pool;
let client;
let app;
let db;

const donoId = uuid();
const outroDonoId = uuid();
const loja = uuid();      // oficina, OS ligada, mecanica
const filial = uuid();    // mesmo dono
const semOs = uuid();     // mecanica sem OS (loja de pecas)
const varejoOs = uuid();  // OS ligada, frente varejo
const C = {};
const E = {};
const P = {};
const V = {};
const OS = {};

function renavamValido(dez) {
  const pesos = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3];
  const soma = dez.split('').reverse().reduce((t, d, i) => t + Number(d) * pesos[i], 0);
  const dv = (soma * 10) % 11;
  return dez + String(dv === 10 ? 0 : dv);
}
const RENAVAM = renavamValido('0099887766');
const CHASSI = 'CCCCC33333DDDDD44';
const semPii = (obj) => {
  const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
  expect(s).not.toContain(RENAVAM);
  expect(s).not.toContain(CHASSI);
};

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

const so = (cid = loja) => `/companies/${cid}/service-orders`;

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  db = require('../src/config/database');
  let fila = Promise.resolve();
  const enfileirar = (fn) => {
    const p = fila.then(fn);
    fila = p.catch(() => {});
    return p;
  };
  let qn = 0;
  const rodar = async (sql, params) => {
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
  };
  db.query.mockImplementation((sql, params) => enfileirar(async () => {
    // Corrida simulada: outra aba entrega/cancela a OS entre a leitura e a
    // UPDATE da etapa (ver secao 4).
    if (antesDaEtapa && /UPDATE service_orders SET etapa_veiculo/.test(sql)) {
      const fn = antesDaEtapa;
      antesDaEtapa = null;
      await fn();
    }
    return rodar(sql, params);
  }));
  if (db.queryRetry && db.queryRetry.mockImplementation) {
    db.queryRetry.mockImplementation((sql, params) => enfileirar(() => rodar(sql, params)));
  }
  // Transacao das rotas = um SAVEPOINT dentro da do teste.
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => enfileirar(() => {
      if (sql === 'BEGIN') return client.query('SAVEPOINT rota_tx');
      if (sql === 'COMMIT') return client.query('RELEASE SAVEPOINT rota_tx');
      if (sql === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT rota_tx');
      return client.query(sql, params);
    }),
    release: () => {},
  }));

  for (const [id, nome] of [[donoId, 'Dono'], [outroDonoId, 'Outro']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`,
      [id, `fixture-${id}@example.test`, `Fixture ${nome}`]);
  }
  // companies.ibge_code e products.ncm existem em producao mas nenhuma
  // migration do repo as cria: so dentro desta transacao (revertida no fim)
  // para o /nfce/emit.
  await q('ALTER TABLE companies ADD COLUMN IF NOT EXISTS ibge_code TEXT');
  await q('ALTER TABLE products ADD COLUMN IF NOT EXISTS ncm TEXT');
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, pdv_settings,
                                  cnpj, ibge_code, inscricao_estadual, address_state, address_city, tax_regime)
           VALUES ($1, $2, 'Fixture Oficina LTDA', 'Oficina Centro', 'essencial', 'mecanica', '{"os_enabled": true}'::jsonb,
                   '11222333000181', '3524402', '111222333444', 'SP', 'Cidade Ficticia', 'simples_nacional')`, [loja, donoId]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_owner_company_id, segment, pdv_settings)
           VALUES ($1, $2, 'Fixture Oficina Filial LTDA', 'Oficina Bairro', 'essencial', $3, 'mecanica', '{"os_enabled": true}'::jsonb)`,
  [filial, donoId, loja]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, pdv_settings)
           VALUES ($1, $2, 'Fixture Pecas LTDA', 'Pecas Sem OS', 'essencial', 'mecanica', '{}'::jsonb)`, [semOs, outroDonoId]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment, pdv_settings)
           VALUES ($1, $2, 'Fixture Varejo LTDA', 'Varejo Com OS', 'essencial', 'varejo', '{"os_enabled": true}'::jsonb)`, [varejoOs, outroDonoId]);
  await q(`INSERT INTO nfce_config (company_id, provider, ambiente, is_active, uf, serie_nfce, next_number, inscricao_estadual)
           VALUES ($1, 'nuvemfiscal', 'homologacao', true, 'SP', 1, 1, '111222333444')`, [loja]);

  const cliente = async (company, nome) => (await um(
    `INSERT INTO customers (company_id, name) VALUES ($1, $2) RETURNING id`, [company, nome])).id;
  C.um = await cliente(loja, 'Cliente Fixture Um');
  C.dois = await cliente(loja, 'Cliente Fixture Dois');
  E.mec = (await um(`INSERT INTO employees (company_id, name) VALUES ($1, 'Mecanico Fixture') RETURNING id`, [loja])).id;
  E.daFilial = (await um(`INSERT INTO employees (company_id, name) VALUES ($1, 'Mecanico Filial') RETURNING id`, [filial])).id;
  P.pastilha = (await um(
    `INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit, ncm, is_active)
     VALUES ($1, 'Pastilha de freio fixture', 210, 120, 10, 'UN', '87083090', true) RETURNING id`, [loja])).id;

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: donoId, role: 'client' }; req.companyRole = 'owner'; next(); });
  app.use('/companies/:id/service-orders', require('../src/routes/serviceOrders'));
  app.use('/companies/:id/veiculos', require('../src/routes/veiculos'));
  app.use('/companies/:id/print', require('../src/routes/print'));
  app.use('/companies/:id/nfce', require('../src/routes/nfce'));
  app.use('/companies/:id/onboarding', require('../src/routes/onboardingFirstSteps'));

  const carro = async (customer, placa, km) => (await request(app).post(`/companies/${loja}/veiculos`).send({
    customer_id: customer, placa, renavam: customer === C.um ? RENAVAM : undefined,
    chassi: customer === C.um ? CHASSI : undefined,
    montadora_nome: 'vw', modelo_nome: 'Gol', versao: 'Trendline', ano_fabricacao: 2019, ano_modelo: 2020, km_atual: km,
  })).body.veiculo.id;
  V.gol = await carro(C.um, 'TST1A23', 60000);
  V.doDois = await carro(C.dois, 'TST2B34', 10000);
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 300));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const corpo = (extra = {}) => ({
  kind: 'veiculo', customer_id: C.um, vehicle_id: V.gol, reported_issue: 'Barulho ao frear', km_entrada: 62480,
  warranty_days: 90,
  jobs: [{ titulo: 'Freios dianteiros', mechanic_id: E.mec, itens: [
    { kind: 'servico', description: 'Mao de obra freios', quantity: 1, unit_price: 180 },
    { kind: 'peca', description: 'Pastilha de freio fixture', product_id: P.pastilha, quantity: 1, unit_price: 210 },
    { kind: 'peca_do_cliente', description: 'Oleo trazido pelo cliente', quantity: 4, unit_price: 50 },
  ] }],
  items: [{ kind: 'feito_fora', description: 'Retifica do cabecote', quantity: 1, unit_price: 300, unit_cost: 220, terceiro: 'Retifica Parceira' }],
  ...extra,
});

describe('1. gate', () => {
  test('mecanica sem OS e varejo com OS: 403', async () => {
    for (const cid of [semOs, varejoOs]) {
      const r = await request(app).post(so(cid)).send(corpo());
      expect(r.status).toBe(403);
      expect(r.body.code).toBe('OS_VEICULO_DESLIGADA');
    }
  });
});

describe('2. abrir a ordem', () => {
  test('carro de outro cliente: 409', async () => {
    const r = await request(app).post(so()).send(corpo({ vehicle_id: V.doDois }));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VEICULO_DE_OUTRO_CLIENTE');
  });

  test('km menor que o do carro: 409 com o km; nada gravado', async () => {
    const antes = Number((await um('SELECT count(*)::int AS n FROM service_orders WHERE company_id = $1', [loja])).n);
    const r = await request(app).post(so()).send(corpo({ km_entrada: 59000 }));
    expect(r.status).toBe(409);
    expect(r.body).toEqual(expect.objectContaining({ code: 'KM_MENOR', km_atual: 60000 }));
    expect(r.body.error).toContain('60000');
    expect(Number((await um('SELECT count(*)::int AS n FROM service_orders WHERE company_id = $1', [loja])).n)).toBe(antes);
  });

  test('mecanico de outra loja: 404', async () => {
    const c = corpo();
    c.jobs[0].mechanic_id = E.daFilial;
    const r = await request(app).post(so()).send(c);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('MECANICO_NAO_ENCONTRADO');
  });

  test('abre: servicos, linhas, peca do cliente sem valor, custo do dia, km do carro', async () => {
    const r = await request(app).post(so()).send(corpo());
    expect(r.status).toBe(201);
    OS.a = r.body.order.id;
    expect(r.body.order).toEqual(expect.objectContaining({
      kind: 'veiculo', status: 'aberta', etapa_veiculo: 'recebido', vehicle_id: V.gol, km_entrada: 62480,
      equipment_type: 'veiculo', equipment_brand: 'Volkswagen', equipment_model: 'Gol Trendline 2020', equipment_serial: 'TST1A23',
    }));
    expect(Number(r.body.order.estimated_amount)).toBe(690);
    expect(r.body.jobs).toEqual([expect.objectContaining({ titulo: 'Freios dianteiros', mechanic_name: 'Mecanico Fixture' })]);
    const porTipo = Object.fromEntries(r.body.items.map((i) => [i.kind, i]));
    expect(Number(porTipo.peca_do_cliente.unit_price)).toBe(0);
    expect(Number(porTipo.peca_do_cliente.total_price)).toBe(0);
    expect(porTipo.peca.unit_cost).toBe(null);            // custo do estoque nao sai na resposta
    expect(Number(porTipo.feito_fora.unit_cost)).toBe(220);
    expect(porTipo.feito_fora.terceiro).toBe('Retifica Parceira');
    expect(porTipo.servico.job_id).toBe(r.body.jobs[0].id);
    const custo = await um(`SELECT unit_cost FROM service_order_items WHERE service_order_id = $1 AND kind = 'peca'`, [OS.a]);
    expect(Number(custo.unit_cost)).toBe(120);
    expect((await um('SELECT km_atual FROM veiculos WHERE id = $1', [V.gol])).km_atual).toBe(62480);
    expect(r.body.veiculo).toEqual(expect.objectContaining({ id: V.gol, placa: 'TST1A23', montadora: 'Volkswagen', modelo: 'Gol' }));
    expect(r.body.caixa.nfce_vai_recusar).toBe(false);
    semPii(r.body);
  });

  test('km menor confirmado (painel trocado) passa e vira o km do carro', async () => {
    const r = await request(app).post(so()).send(corpo({ km_entrada: 100, confirmar_km_menor: true, jobs: [], items: [] }));
    expect(r.status).toBe(201);
    OS.km = r.body.order.id;
    expect((await um('SELECT km_atual FROM veiculos WHERE id = $1', [V.gol])).km_atual).toBe(100);
    await request(app).post(`${so()}/${OS.km}/status`).send({ status: 'cancelada', cancel_reason: 'teste' });
    await q('UPDATE veiculos SET km_atual = 62480 WHERE id = $1', [V.gol]);
  });
});

describe('3. reparo continua igual', () => {
  test('recusa peca do cliente, feito fora e servicos com mecanico', async () => {
    for (const extra of [
      { items: [{ kind: 'peca_do_cliente', description: 'X', quantity: 1, unit_price: 0 }] },
      { items: [{ kind: 'feito_fora', description: 'X', quantity: 1, unit_price: 1, terceiro: 'Y' }] },
      { jobs: [{ titulo: 'A', itens: [] }] },
    ]) {
      const r = await request(app).post(so()).send({ kind: 'reparo', customer_id: C.um, reported_issue: 'Nao liga', ...extra });
      expect(r.status).toBe(400);
      expect(['TIPO_DE_LINHA_SO_VEICULO', 'JOBS_SO_VEICULO']).toContain(r.body.code);
    }
  });

  test('reparo abre como sempre (sem jobs, veiculo nem caixa)', async () => {
    const r = await request(app).post(so()).send({ customer_id: C.um, reported_issue: 'Nao liga',
      items: [{ kind: 'servico', description: 'Diagnostico', quantity: 1, unit_price: 50 }] });
    expect(r.status).toBe(201);
    expect(r.body.order.kind).toBe('reparo');
    expect(r.body.jobs).toBeUndefined();
    expect(r.body.caixa).toBeUndefined();
    const g = await request(app).get(`${so()}/${r.body.order.id}`);
    expect(Object.keys(g.body).sort()).toEqual(['items', 'order']);
    const e = await request(app).post(`${so()}/${r.body.order.id}/etapa`).send({ etapa: 'em_diagnostico' });
    expect(e.status).toBe(400);
    expect(e.body.code).toBe('OS_NAO_E_VEICULO');
  });
});

describe('4. etapas e entrega', () => {
  const etapa = (e) => request(app).post(`${so()}/${OS.a}/etapa`).send({ etapa: e });
  const status = (body) => request(app).post(`${so()}/${OS.a}/status`).send(body);

  test('caminho invalido: 409 com as permitidas', async () => {
    const r = await etapa('pronto_retirada');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ETAPA_INVALIDA');
    expect(r.body.permitidas).toEqual(['em_diagnostico', 'aguardando_aprovacao', 'em_execucao']);
  });

  test('execucao antes da aprovacao: 409', async () => {
    const r = await etapa('em_execucao');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('ORCAMENTO_NAO_APROVADO');
  });

  test('/status nao anda a oficina; entregar antes de pronto e 409', async () => {
    let r = await status({ status: 'em_execucao' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('USE_A_ETAPA');
    r = await status({ status: 'entregue' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VEICULO_NAO_PRONTO');
  });

  test('diagnostico -> aprovacao -> execucao -> pecas -> finalizado -> pronto; status acompanha', async () => {
    let r = await etapa('em_diagnostico');
    expect(r.status).toBe(200);
    expect(r.body.order).toEqual(expect.objectContaining({ etapa_veiculo: 'em_diagnostico', status: 'aberta' }));
    expect(r.body.etapa_label).toBe('Em diagnóstico');
    expect((await etapa('aguardando_aprovacao')).status).toBe(200);
    expect((await request(app).post(`${so()}/${OS.a}/approve`).send({})).status).toBe(200);
    // Aprovado: a lista de itens so muda com nova aprovacao (fase 3: jobs pela rota propria).
    const put = await request(app).put(`${so()}/${OS.a}/items`).send({ jobs: [], items: [] });
    expect(put.status).toBe(409);
    expect(put.body.code).toBe('ORCAMENTO_APROVADO');
    r = await etapa('em_execucao');
    expect(r.body.order.status).toBe('em_execucao');
    expect((await etapa('aguardando_pecas')).body.order.status).toBe('em_execucao');
    expect((await etapa('em_execucao')).status).toBe(200);
    expect((await etapa('finalizado')).status).toBe(200);
    r = await etapa('pronto_retirada');
    expect(r.body.order).toEqual(expect.objectContaining({ etapa_veiculo: 'pronto_retirada', status: 'pronta' }));
  });

  test('corrida: OS cancelada entre a leitura e a UPDATE nao volta pela etapa (409)', async () => {
    const r0 = await request(app).post(so()).send(corpo({ jobs: [], items: [] }));
    const id = r0.body.order.id;
    antesDaEtapa = () => client.query(`UPDATE service_orders SET status = 'cancelada' WHERE id = $1`, [id]);
    const r = await request(app).post(`${so()}/${id}/etapa`).send({ etapa: 'em_diagnostico' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('OS_FECHADA');
    expect(await um('SELECT status, etapa_veiculo FROM service_orders WHERE id = $1', [id]))
      .toEqual({ status: 'cancelada', etapa_veiculo: 'recebido' });
  });

  test('venda de outro cliente: 409; do cliente da ordem: entregue', async () => {
    const vendaOutro = uuid();
    const vendaDele = uuid();
    await q(`INSERT INTO sales (id, company_id, total_amount, customer_id) VALUES ($1, $2, 690, $3), ($4, $2, 690, $5)`,
      [vendaOutro, loja, C.dois, vendaDele, C.um]);
    let r = await status({ status: 'entregue', sale_id: vendaOutro });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('VENDA_DE_OUTRO_CLIENTE');
    r = await status({ status: 'entregue', sale_id: vendaDele });
    expect(r.status).toBe(200);
    expect(r.body.order.status).toBe('entregue');
    expect((await etapa('em_execucao')).body.code).toBe('OS_FECHADA');
  });
});

describe('5. ficha do veiculo', () => {
  test('lista com visitas; filtro por veiculo e busca pela placa na OS', async () => {
    const l = await request(app).get(`/companies/${loja}/veiculos`);
    const gol = l.body.veiculos.find((v) => v.id === V.gol);
    expect(gol.visitas).toBe(1);   // a cancelada nao conta
    expect(gol.ultima_visita).toBeTruthy();
    semPii(l.body);
    const porVeiculo = await request(app).get(`${so()}?vehicle_id=${V.gol}`);
    expect(porVeiculo.status).toBe(200);
    const ids = JSON.stringify(porVeiculo.body);
    expect(ids).toContain(OS.a);
    semPii(porVeiculo.body);
    const porPlaca = await request(app).get(`${so()}?q=tst-1a23`);
    expect(JSON.stringify(porPlaca.body)).toContain(OS.a);
    const semVoltar = await request(app).get(`/companies/${loja}/veiculos?sem_voltar_meses=6`);
    expect(semVoltar.body.veiculos.map((v) => v.id)).not.toContain(V.gol);
  });

  test('historico: servicos, pecas, peca do cliente, feito fora, garantia; dono na epoca depois de passar', async () => {
    let f = await request(app).get(`/companies/${loja}/veiculos/${V.gol}`);
    expect(f.status).toBe(200);
    const h = f.body.historico.find((o) => o.id === OS.a);
    expect(h).toEqual(expect.objectContaining({
      status: 'entregue', km_entrada: 62480, total: 690, dono_na_epoca: null,
      servicos: [{ titulo: 'Freios dianteiros', mecanico: 'Mecanico Fixture' }],
      pecas: ['Pastilha de freio fixture'],
      pecas_do_cliente: ['Oleo trazido pelo cliente'],
      feito_fora: [{ descricao: 'Retifica do cabecote', terceiro: 'Retifica Parceira' }],
    }));
    expect(h.garantia_ate).toBeTruthy();
    expect(f.body.resumo).toEqual(expect.objectContaining({ visitas: 1, total: 690 }));
    const t = await request(app).post(`/companies/${loja}/veiculos/${V.gol}/transferir`).send({ para_customer_id: C.dois, customer_id: C.dois });
    expect(t.status).toBe(200);
    f = await request(app).get(`/companies/${loja}/veiculos/${V.gol}`);
    expect(f.body.historico.find((o) => o.id === OS.a).dono_na_epoca).toEqual({ id: C.um, nome: 'Cliente Fixture Um' });
    await q('UPDATE veiculos SET customer_id = $2 WHERE id = $1', [V.gol, C.um]);
  });
});

describe('6. dado pessoal fora da OS, do A4 e do link', () => {
  test('500 com valor no erro do Postgres (22xxx): log so com o codigo, corpo generico', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = await request(app).post(so()).send(corpo({ promised_at: `x${RENAVAM}`, jobs: [], items: [] }));
      expect(r.status).toBe(500);
      semPii(r.body);
      expect(log).toHaveBeenCalled();
      semPii(log.mock.calls.map((c) => c.map(String).join(' ')).join('\n'));
    } finally {
      log.mockRestore();
    }
  });

  test('GET da ordem e lista: sem RENAVAM e chassi', async () => {
    const g = await request(app).get(`${so()}/${OS.a}`);
    expect(g.status).toBe(200);
    semPii(g.body);
    semPii((await request(app).get(so())).body);
  });

  test('A4: bloco do veiculo, servicos com mecanico, peca do cliente sem valor, feito por; sem RENAVAM e chassi', async () => {
    const r = await request(app).get(`/companies/${loja}/print/os/${OS.a}`);
    expect(r.status).toBe(200);
    const html = r.text;
    expect(html).toContain('Ordem de Serviço — Veículo');
    expect(html).toContain('TST1A23');
    expect(html).toContain('Km na entrada');
    expect(html).toContain('Freios dianteiros');
    expect(html).toContain('mecânico Mecanico Fixture');
    expect(html).toContain('trazida pelo cliente');
    expect(html).toContain('feito por Retifica Parceira');
    expect(html).not.toContain('Equipamento recebido');
    semPii(html);
  });

  test('link do cliente: etapas do veiculo, sem placa, RENAVAM e chassi', async () => {
    const track = require('../src/routes/studioTrackPublic');
    const token = `tok${Date.now()}`;
    await q('UPDATE service_orders SET tracker_token = $2 WHERE id = $1', [OS.a, token]);
    const os = await track._ordemDeServico(token);
    const resp = await track._respostaDaOs(os);
    expect(resp.etapas).toEqual(track._ETAPAS_VEICULO);
    expect(resp.etapa_atual).toBe(2);
    semPii(resp);
    expect(JSON.stringify(resp)).not.toContain('TST1A23');
  });
});

describe('7. fiscal ponta a ponta', () => {
  const nfseRepo = require('../src/services/nfseAutomaticaRepo');
  const nfse = require('../src/services/nfseAutomatica');
  const emitir = (itens, saleId) => request(app).post(`/companies/${loja}/nfce/emit`).send({
    tipo: 'nfce', payment_method: 'pix', sale_id: saleId,
    items: itens.map((i) => ({
      product_id: i.product_id || undefined, product_name: i.description, quantity: i.quantity,
      unit_price: i.unit_price, unit: i.unit, nota_fiscal: i.nota_fiscal,
    })),
  });
  const emissao = (saleId) => um(`SELECT items, total_nfce FROM nfce_emissions WHERE company_id = $1 AND sale_id = $2`, [loja, saleId]);

  test('NFC-e so com a peca do estoque; a peca do cliente nao entra nem soma', async () => {
    const g = await request(app).get(`${so()}/${OS.a}`);
    const caixa = g.body.caixa;
    expect(caixa.itens.map((i) => i.nota)).toEqual(['nfse', 'nfce', 'nfse']);
    expect(caixa.itens.reduce((t, i) => t + i.quantity * i.unit_price, 0)).toBe(690);
    const saleId = uuid();
    const r = await emitir(caixa.itens, saleId);
    expect(r.status).toBeLessThan(300);
    const e = await emissao(saleId);
    const itens = typeof e.items === 'string' ? JSON.parse(e.items) : e.items;
    expect(itens).toHaveLength(1);
    expect(itens[0]).toEqual(expect.objectContaining({ product_id: P.pastilha, unit_price: 210 }));
    expect(JSON.stringify(itens)).not.toMatch(/Oleo|Mao de obra|Retifica/);
    expect(Number(e.total_nfce)).toBe(210);
  });

  test('NFS-e pela OS: mao de obra e feito fora; sem a peca do cliente', async () => {
    const linhas = await nfseRepo.itensDaOs(loja, OS.a);
    expect(linhas.map((l) => l.kind).sort()).toEqual(['feito_fora', 'peca', 'servico']);
    const itens = linhas.map(nfse.itemDaOs);
    const r = nfse.agruparPorCodigo(itens, { ctribnac_padrao: '140101' });
    const total = r.grupos.reduce((t, g) => t + g.valor, 0);
    expect(total).toBe(480);
    expect(JSON.stringify(r)).not.toMatch(/Oleo|Pastilha/);
  });

  test('peca digitada (sem cadastro): aviso antes; na NFC-e sai com NCM 00000000', async () => {
    const r = await request(app).post(so()).send(corpo({
      jobs: [],
      items: [
        { kind: 'peca', description: 'Parafuso digitado', quantity: 2, unit_price: 5 },
        { kind: 'peca', description: 'Pastilha de freio fixture', product_id: P.pastilha, quantity: 1, unit_price: 210 },
      ],
    }));
    expect(r.status).toBe(201);
    expect(r.body.caixa.nfce_vai_recusar).toBe(true);
    expect(r.body.caixa.avisos[0].code).toBe('PECA_DIGITADA_SEM_NCM');
    // Producao pelo gateway (mockado): o que iria para a Sefaz.
    await q(`UPDATE nfce_config SET ambiente = 'producao' WHERE company_id = $1`, [loja]);
    const env = { id: process.env.NUVEM_FISCAL_CLIENT_ID, secret: process.env.NUVEM_FISCAL_CLIENT_SECRET };
    process.env.NUVEM_FISCAL_CLIENT_ID = 'teste';
    process.env.NUVEM_FISCAL_CLIENT_SECRET = 'teste';
    try {
      mockEnviado.length = 0;
      const e = await emitir(r.body.caixa.itens, uuid());
      expect(e.status).toBeLessThan(300);
      expect(mockEnviado).toHaveLength(1);
      const itens = mockEnviado[0].items;
      expect(itens).toHaveLength(2);
      const doEstoque = itens.find((i) => i.code === P.pastilha);
      const digitada = itens.find((i) => i.code === '');
      expect(doEstoque.ncm).toBe('87083090');
      // A Aura nao barra: sai como mercadoria sem NCM (a Sefaz recusa, 778).
      expect(digitada).toEqual(expect.objectContaining({ ncm: '00000000', cfop: '5102', name: 'Parafuso digitado' }));
    } finally {
      if (env.id === undefined) delete process.env.NUVEM_FISCAL_CLIENT_ID; else process.env.NUVEM_FISCAL_CLIENT_ID = env.id;
      if (env.secret === undefined) delete process.env.NUVEM_FISCAL_CLIENT_SECRET; else process.env.NUVEM_FISCAL_CLIENT_SECRET = env.secret;
      await q(`UPDATE nfce_config SET ambiente = 'homologacao' WHERE company_id = $1`, [loja]);
    }
  });
});

describe('7b. peca cadastrada sem NCM', () => {
  test('aviso PECA_SEM_NCM antes do Caixa (a NFC-e sairia com 00000000)', async () => {
    const semNcm = (await um(
      `INSERT INTO products (company_id, name, price, cost_price, stock_qty, unit, ncm, is_active)
       VALUES ($1, 'Junta sem NCM fixture', 30, 10, 5, 'UN', NULL, true) RETURNING id`, [loja])).id;
    const r = await request(app).post(so()).send(corpo({
      jobs: [], items: [{ kind: 'peca', description: 'Junta sem NCM fixture', product_id: semNcm, quantity: 1, unit_price: 30 }],
    }));
    expect(r.status).toBe(201);
    expect(r.body.caixa.nfce_vai_recusar).toBe(true);
    expect(r.body.caixa.avisos.map((a) => a.code)).toEqual(['PECA_SEM_NCM']);
  });
});

describe('8. primeiros passos', () => {
  test('mecanica com OS: passos da assistencia e a OS do veiculo conta', async () => {
    const r = await request(app).get(`/companies/${loja}/onboarding/first-steps`);
    expect(r.status).toBe(200);
    expect(r.body.steps[0]).toEqual({ key: 'primeira_os', done: true });
  });
});

describe('9. mesclagem de clientes leva as ordens do carro repetido', () => {
  test('a ordem do veiculo arquivado passa para o que fica', async () => {
    const merge = require('../src/services/customerMerge');
    const fica = (await um(`INSERT INTO customers (company_id, name) VALUES ($1, 'Cliente Fixture Fica') RETURNING id`, [loja])).id;
    const sai = (await um(`INSERT INTO customers (company_id, name) VALUES ($1, 'Cliente Fixture Sai') RETURNING id`, [filial])).id;
    const velho = (await um(`INSERT INTO veiculos (company_id, customer_id, placa, placa_chave, criado_em)
      VALUES ($1, $2, 'TST5E67', 'TST5E67', now() - interval '1 day') RETURNING id`, [loja, fica])).id;
    // A mesma placa na filial (corrida que a API nao deixa passar).
    const novo = (await um(`INSERT INTO veiculos (company_id, customer_id, placa, placa_chave)
      VALUES ($1, $2, 'TST5467', 'TST5E67') RETURNING id`, [filial, sai])).id;
    const ordem = (await um(`INSERT INTO service_orders (company_id, customer_id, status, reported_issue, kind, vehicle_id, etapa_veiculo)
      VALUES ($1, $2, 'aberta', 'Revisao', 'veiculo', $3, 'recebido') RETURNING id`, [filial, sai, novo])).id;

    const r = await merge.executeMerge({ ownerCompanyIds: [loja, filial], targetId: fica, sourceId: sai, fields: {}, user: { id: donoId } });
    expect(r.merged).toBe(true);
    expect(r.veiculos_arquivados).toBe(1);
    expect(await um('SELECT customer_id, vehicle_id FROM service_orders WHERE id = $1', [ordem]))
      .toEqual({ customer_id: fica, vehicle_id: velho });
    expect((await um('SELECT arquivado_em IS NOT NULL AS a FROM veiculos WHERE id = $1', [novo])).a).toBe(true);
  });
});
