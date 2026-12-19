// ============================================================
// AURA. — Garagem do cliente (Mecanica fase 1, migration 521) — Postgres real
//
//   1. CRUD: cria com montadora e modelo por texto (apelido "vw" acha a da
//      Aura; modelo criado e reaproveitado pela filial); GET /catalogo nao grava
//   2. placa: 409 entre as lojas do dono (inclusive ABC1234 x ABC1C34), com
//      o nome do cliente e sem a placa; outro dono pode; 400 com o texto
//   3. lista, busca e /me/veiculos sem RENAVAM e chassi
//   4. filial do mesmo dono le e edita; outro dono 404
//   5. transferir: so quem edita clientes; historico (quem, quando, de, para)
//   6. arquivar: some da lista, a placa fica livre
//   7. mesclagem de clientes move os veiculos e arquiva a placa repetida
//   8. dado pessoal: 500, 409 e log sem placa, RENAVAM e chassi
//
// Mesmo arranjo de olfativo.banco.test.js: tudo numa transacao revertida no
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
let db;

const donoId = uuid();
const outroDonoId = uuid();
const vendedoraId = uuid();   // so pdv: nao edita clientes
const atendenteId = uuid();   // chave clientes
const livreId = uuid();       // admin da loja (permissions vazias)
const loja = uuid();
const filial = uuid();        // mesmo dono, grupo da loja
const alheia = uuid();        // outro dono
const base = (cid = loja) => `/companies/${cid}/veiculos`;
const C = {};

function renavamValido(dez) {
  const pesos = [2, 3, 4, 5, 6, 7, 8, 9, 2, 3];
  const soma = dez.split('').reverse().reduce((t, d, i) => t + Number(d) * pesos[i], 0);
  const dv = (soma * 10) % 11;
  return dez + String(dv === 10 ? 0 : dv);
}
const RENAVAM = renavamValido('0011223344');
const CHASSI = 'AAAAA11111BBBBB22';
const PII = [RENAVAM, CHASSI];

async function q(sql, params) { return client.query(sql, params); }
async function um(sql, params) { return (await q(sql, params)).rows[0]; }

const QUEM = {
  dono: () => ({ user: { id: donoId, role: 'client' }, companyRole: 'owner' }),
  outroDono: () => ({ user: { id: outroDonoId, role: 'client' }, companyRole: 'owner' }),
  vendedora: () => ({ user: { id: vendedoraId, role: 'client' }, companyRole: 'member' }),
  atendente: () => ({ user: { id: atendenteId, role: 'client' }, companyRole: 'member' }),
  livre: () => ({ user: { id: livreId, role: 'client' }, companyRole: 'member' }),
};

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
  // A mesclagem abre transacao propria: vira um SAVEPOINT dentro da do teste.
  db.connect.mockImplementation(async () => ({
    query: (sql, params) => enfileirar(() => {
      if (sql === 'BEGIN') return client.query('SAVEPOINT merge_tx');
      if (sql === 'COMMIT') return client.query('RELEASE SAVEPOINT merge_tx');
      if (sql === 'ROLLBACK') return client.query('ROLLBACK TO SAVEPOINT merge_tx');
      return client.query(sql, params);
    }),
    release: () => {},
  }));

  for (const [id, nome] of [[donoId, 'Dono'], [outroDonoId, 'Outro'], [vendedoraId, 'Vendedora'],
    [atendenteId, 'Atendente'], [livreId, 'Livre']]) {
    await q(`INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', $3)`,
      [id, `fixture-${id}@example.test`, `Fixture ${nome}`]);
  }
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, segment)
           VALUES ($1, $2, 'Fixture Oficina LTDA', 'Oficina Centro', 'essencial', 'mecanica')`, [loja, donoId]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan, billing_owner_company_id, segment)
           VALUES ($1, $2, 'Fixture Oficina Filial LTDA', 'Oficina Bairro', 'essencial', $3, 'mecanica')`, [filial, donoId, loja]);
  await q(`INSERT INTO companies (id, owner_id, legal_name, trade_name, plan)
           VALUES ($1, $2, 'Fixture Alheia LTDA', 'Alheia', 'essencial')`, [alheia, outroDonoId]);
  await q(`INSERT INTO company_members (company_id, user_id, role_label, permissions) VALUES
           ($1, $2, 'employee', '{"pdv": true}'::jsonb),
           ($1, $3, 'employee', '{"pdv": true, "clientes": true}'::jsonb),
           ($1, $4, 'admin', '{}'::jsonb)`,
  [loja, vendedoraId, atendenteId, livreId]);

  const cliente = async (company, nome) => (await um(
    `INSERT INTO customers (company_id, name) VALUES ($1, $2) RETURNING id`, [company, nome])).id;
  C.um = await cliente(loja, 'Cliente Fixture Um');
  C.dois = await cliente(loja, 'Cliente Fixture Dois');
  C.daFilial = await cliente(filial, 'Cliente Fixture Filial');
  C.alheio = await cliente(alheia, 'Cliente Fixture Alheio');

  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const quem = (QUEM[req.headers['x-quem']] || QUEM.dono)();
    req.user = quem.user;
    req.companyRole = quem.companyRole;
    next();
  });
  app.use('/companies/:id/veiculos', require('../src/routes/veiculos'));
  app.use('/me', require('../src/routes/meAggregates'));
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 200));
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

const V = {};
const contar = async (tabela) => Number((await um(`SELECT count(*)::int AS n FROM ${tabela}`)).n);
const semPii = (obj) => {
  const s = JSON.stringify(obj);
  for (const p of PII) expect(s).not.toContain(p);
};

describe('1. cadastro, montadora e modelo', () => {
  test('cria com "vw" (apelido da Aura) e modelo novo; a ficha traz RENAVAM e chassi', async () => {
    const r = await request(app).post(base()).send({
      customer_id: C.um, placa: 'tst-1a23', renavam: RENAVAM, chassi: CHASSI,
      montadora_nome: 'vw', modelo_nome: 'Gol', versao: 'Trendline',
      ano_fabricacao: 2019, ano_modelo: 2020, combustivel: 'flex', km_atual: 62480, motor: '1.6',
    });
    expect(r.status).toBe(201);
    V.gol = r.body.veiculo.id;
    expect(r.body.veiculo).toEqual(expect.objectContaining({
      customer_id: C.um, cliente: 'Cliente Fixture Um', company_id: loja, tipo: 'carro',
      placa: 'TST1A23', montadora: 'Volkswagen', modelo: 'Gol', versao: 'Trendline',
      ano_fabricacao: 2019, ano_modelo: 2020, km_atual: 62480, renavam: RENAVAM, chassi: CHASSI,
    }));
    expect(r.body.cliente).toEqual(expect.objectContaining({ id: C.um, nome: 'Cliente Fixture Um' }));
    const vw = await um(`SELECT company_id FROM montadoras WHERE id = $1`, [r.body.veiculo.montadora_id]);
    expect(vw.company_id).toBeNull();
    const linha = await um('SELECT placa_chave, criado_por FROM veiculos WHERE id = $1', [V.gol]);
    expect(linha).toEqual({ placa_chave: 'TST1A23', criado_por: donoId });
  });

  test('a filial reaproveita o modelo do grupo ("gol" = "Gol") e cria a montadora digitada', async () => {
    const antes = await contar('veiculo_modelos');
    const r = await request(app).post(base(filial)).send({
      customer_id: C.daFilial, placa: 'TST2B34', montadora_nome: 'Volkswagen', modelo_nome: ' gol ',
    });
    expect(r.status).toBe(201);
    expect(await contar('veiculo_modelos')).toBe(antes);
    expect(r.body.veiculo.modelo).toBe('Gol');
    V.daFilial = r.body.veiculo.id;

    const nova = await request(app).post(base(filial)).send({
      customer_id: C.daFilial, montadora_nome: 'Montadora Fixture', modelo_nome: 'Modelo X',
    });
    expect(nova.status).toBe(201);
    expect(nova.body.veiculo.montadora).toBe('Montadora Fixture');
    const m = await um('SELECT company_id FROM montadoras WHERE id = $1', [nova.body.veiculo.montadora_id]);
    expect(m.company_id).toBe(filial);
    V.semPlaca = nova.body.veiculo.id;
  });

  test('GET /catalogo traz Aura + grupo e nao grava nada', async () => {
    const [m0, mo0] = [await contar('montadoras'), await contar('veiculo_modelos')];
    const r = await request(app).get(`${base()}/catalogo`);
    expect(r.status).toBe(200);
    const nomes = r.body.montadoras.map((x) => x.nome);
    expect(nomes).toEqual(expect.arrayContaining(['Volkswagen', 'Fiat', 'Montadora Fixture']));
    expect(r.body.montadoras.find((x) => x.nome === 'Volkswagen')).toEqual(
      expect.objectContaining({ apelidos: ['vw'], da_loja: false }));
    expect(r.body.modelos.map((x) => x.nome)).toEqual(expect.arrayContaining(['Gol', 'Modelo X']));
    expect([await contar('montadoras'), await contar('veiculo_modelos')]).toEqual([m0, mo0]);
    const alheio = await request(app).get(`${base(alheia)}/catalogo`);
    expect(alheio.body.montadoras.map((x) => x.nome)).not.toContain('Montadora Fixture');
    expect(alheio.body.modelos).toEqual([]);
  });

  test('modelo sem montadora: 400; nem placa nem modelo: 400; nada criado', async () => {
    const antes = await contar('veiculo_modelos');
    const a = await request(app).post(base()).send({ customer_id: C.um, modelo_nome: 'Solto' });
    expect(a.status).toBe(400);
    expect(a.body.code).toBe('MODELO_SEM_MONTADORA');
    const b = await request(app).post(base()).send({ customer_id: C.um, montadora_nome: 'Fiat' });
    expect(b.status).toBe(400);
    expect(b.body).toEqual({ error: 'Informe a placa ou o modelo do veículo.', code: 'IDENTIFICACAO' });
    expect(await contar('veiculo_modelos')).toBe(antes);
  });

  test('400 com o texto da tela (RENAVAM, ano) e cliente de outro dono 404', async () => {
    const a = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST3C45', renavam: '12345678901' });
    expect(a.body).toEqual({ error: 'Confira o RENAVAM: os números não fecham.', code: 'RENAVAM_INVALIDO', campo: 'renavam' });
    const b = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST3C45', ano_fabricacao: 2019, ano_modelo: 2021 });
    expect(b.body.error).toBe('O ano do modelo é o de fabricação ou o seguinte.');
    const c = await request(app).post(base()).send({ customer_id: C.alheio, placa: 'TST3C45' });
    expect(c.status).toBe(404);
  });
});

describe('2. placa repetida', () => {
  test('mesma placa na forma antiga x Mercosul, outro cliente do dono: 409 com o nome, sem a placa', async () => {
    const r = await request(app).post(base()).send({ customer_id: C.dois, placa: 'TST1234' });
    expect(r.status).toBe(201);
    V.antiga = r.body.veiculo.id;

    const dup = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST-1C34', renavam: RENAVAM });
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({
      error: 'Esta placa já está na garagem de Cliente Fixture Dois.',
      code: 'PLACA_JA_CADASTRADA',
      veiculo: { id: V.antiga, cliente: 'Cliente Fixture Dois' },
    });
    expect(JSON.stringify(dup.body)).not.toMatch(/TST1234|TST1C34/);
    semPii(dup.body);

    const naFilial = await request(app).post(base(filial)).send({ customer_id: C.daFilial, placa: 'TST1C34' });
    expect(naFilial.status).toBe(409);
  });

  test('outro dono pode ter a mesma placa', async () => {
    const r = await request(app).post(base(alheia)).set('x-quem', 'outroDono').send({ customer_id: C.alheio, placa: 'TST1234' });
    expect(r.status).toBe(201);
    V.alheio = r.body.veiculo.id;
  });

  test('PATCH para uma placa ja usada: 409', async () => {
    const r = await request(app).patch(`${base()}/${V.gol}`).send({ placa: 'TST1234' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('PLACA_JA_CADASTRADA');
  });
});

describe('3. lista, busca e /me/veiculos', () => {
  test('lista do dono, sem RENAVAM e chassi', async () => {
    const r = await request(app).get(base());
    expect(r.status).toBe(200);
    const ids = r.body.veiculos.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([V.gol, V.daFilial, V.semPlaca, V.antiga]));
    expect(ids).not.toContain(V.alheio);
    for (const linha of r.body.veiculos) {
      expect(linha).not.toHaveProperty('renavam');
      expect(linha).not.toHaveProperty('chassi');
    }
    semPii(r.body);
  });

  test('busca: placa na outra forma, modelo, montadora por apelido nao, cliente', async () => {
    const porPlaca = await request(app).get(base()).query({ q: 'tst1c3' });
    expect(porPlaca.body.veiculos.map((x) => x.id)).toEqual([V.antiga]);
    const porModelo = await request(app).get(base()).query({ q: 'gol' });
    expect(porModelo.body.veiculos.map((x) => x.id).sort()).toEqual([V.gol, V.daFilial].sort());
    const porCliente = await request(app).get(base()).query({ q: 'fixture dois' });
    expect(porCliente.body.veiculos.map((x) => x.id)).toEqual([V.antiga]);
    const porMontadora = await request(app).get(base()).query({ q: 'volks gol' });
    expect(porMontadora.body.veiculos.length).toBe(2);
    const doCliente = await request(app).get(base()).query({ customer_id: C.um });
    expect(doCliente.body.veiculos.map((x) => x.id)).toEqual([V.gol]);
    const curinga = await request(app).get(base()).query({ q: '%' });
    expect(curinga.body.veiculos).toEqual([]);
  });

  test('/me/veiculos: lojas que o usuario acessa, com a loja, sem RENAVAM e chassi', async () => {
    const r = await request(app).get('/me/veiculos');
    expect(r.status).toBe(200);
    expect(r.body.company_count).toBe(2);
    const gol = r.body.veiculos.find((x) => x.id === V.gol);
    expect(gol.loja).toBe('Oficina Centro');
    expect(r.body.veiculos.find((x) => x.id === V.daFilial).loja).toBe('Oficina Bairro');
    expect(r.body.veiculos.map((x) => x.id)).not.toContain(V.alheio);
    for (const linha of r.body.veiculos) {
      expect(linha).not.toHaveProperty('renavam');
      expect(linha).not.toHaveProperty('chassi');
    }
    semPii(r.body);
  });
});

describe('4. lojas do dono', () => {
  test('a filial le e edita o veiculo da loja; outro dono 404', async () => {
    const g = await request(app).get(`${base(filial)}/${V.gol}`);
    expect(g.status).toBe(200);
    expect(g.body.veiculo.renavam).toBe(RENAVAM);
    expect(g.body.garagem).toEqual([]);
    const p = await request(app).patch(`${base(filial)}/${V.gol}`).send({ km_atual: 63000 });
    expect(p.status).toBe(200);
    expect(p.body.veiculo).toEqual(expect.objectContaining({ km_atual: 63000, placa: 'TST1A23', versao: 'Trendline' }));
    const fora = await request(app).get(`${base(alheia)}/${V.gol}`).set('x-quem', 'outroDono');
    expect(fora.status).toBe(404);
    const foraPatch = await request(app).patch(`${base(alheia)}/${V.gol}`).set('x-quem', 'outroDono').send({ km_atual: 1 });
    expect(foraPatch.status).toBe(404);
  });

  test('PATCH: ano incoerente com o gravado 400; trocar montadora sem modelo limpa o modelo', async () => {
    const a = await request(app).patch(`${base()}/${V.gol}`).send({ ano_modelo: 2022 });
    expect(a.status).toBe(400);
    expect(a.body.code).toBe('ANO_INVALIDO');
    const b = await request(app).patch(`${base()}/${V.daFilial}`).send({ montadora_nome: 'Fiat' });
    expect(b.status).toBe(200);
    expect(b.body.veiculo).toEqual(expect.objectContaining({ montadora: 'Fiat', modelo: null }));
  });

  test('a garagem do cliente lista os outros carros dele', async () => {
    const r = await request(app).get(`${base()}/${V.semPlaca}`);
    expect(r.body.garagem.map((x) => x.id)).toEqual([V.daFilial]);
    for (const g of r.body.garagem) expect(g).not.toHaveProperty('renavam');
  });
});

describe('5. transferir', () => {
  test('quem so tem o Caixa nao transfere (403) e nada muda', async () => {
    const r = await request(app).post(`${base()}/${V.gol}/transferir`).set('x-quem', 'vendedora').send({ customer_id: C.dois });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({
      error: 'Seu acesso não permite mudar o dono do veículo. Peça a quem cuida dos clientes.',
      code: 'VEICULO_SEM_PERMISSAO',
    });
    const v = await um('SELECT customer_id FROM veiculos WHERE id = $1', [V.gol]);
    expect(v.customer_id).toBe(C.um);
    expect(await contar('veiculo_transferencias')).toBe(0);
  });

  test('quem edita clientes transfere; fica registrado quem, quando, de quem para quem', async () => {
    const r = await request(app).post(`${base()}/${V.gol}/transferir`).set('x-quem', 'atendente').send({ customer_id: C.dois });
    expect(r.status).toBe(200);
    expect(r.body.veiculo.customer_id).toBe(C.dois);
    expect(r.body.cliente.id).toBe(C.dois);
    expect(r.body.transferencias).toEqual([
      expect.objectContaining({
        de: { id: C.um, nome: 'Cliente Fixture Um' },
        para: { id: C.dois, nome: 'Cliente Fixture Dois' },
        feita_por: 'Fixture Atendente',
      }),
    ]);
    const t = await um('SELECT * FROM veiculo_transferencias WHERE veiculo_id = $1', [V.gol]);
    expect(t).toEqual(expect.objectContaining({
      company_id: loja, de_customer_id: C.um, para_customer_id: C.dois, feita_por: atendenteId,
    }));
    expect(t.criado_em).toBeInstanceOf(Date);
    semPii(r.body.transferencias);
  });

  test('admin da loja transfere; para cliente da filial o carro muda de loja', async () => {
    const r = await request(app).post(`${base()}/${V.gol}/transferir`).set('x-quem', 'livre').send({ customer_id: C.daFilial });
    expect(r.status).toBe(200);
    const v = await um('SELECT customer_id, company_id FROM veiculos WHERE id = $1', [V.gol]);
    expect(v).toEqual({ customer_id: C.daFilial, company_id: filial });
    expect(r.body.transferencias.length).toBe(2);
  });

  test('mesmo cliente 400; cliente de outro dono 404', async () => {
    const a = await request(app).post(`${base()}/${V.gol}/transferir`).send({ customer_id: C.daFilial });
    expect(a.status).toBe(400);
    expect(a.body.code).toBe('MESMO_CLIENTE');
    const b = await request(app).post(`${base()}/${V.gol}/transferir`).send({ customer_id: C.alheio });
    expect(b.status).toBe(404);
  });
});

describe('6. arquivar', () => {
  test('some da lista e da ficha; a placa fica livre', async () => {
    const d = await request(app).delete(`${base()}/${V.antiga}`);
    expect(d.status).toBe(200);
    const lista = await request(app).get(base());
    expect(lista.body.veiculos.map((x) => x.id)).not.toContain(V.antiga);
    expect((await request(app).get(`${base()}/${V.antiga}`)).status).toBe(404);
    expect((await um('SELECT arquivado_em FROM veiculos WHERE id = $1', [V.antiga])).arquivado_em).toBeInstanceOf(Date);
    const de = await request(app).post(base()).send({ customer_id: C.dois, placa: 'TST1C34' });
    expect(de.status).toBe(201);
    V.reuso = de.body.veiculo.id;
  });
});

describe('7. mesclagem de clientes', () => {
  test('os veiculos vao para o cliente que fica; placa repetida e arquivada (fica o mais antigo)', async () => {
    const merge = require('../src/services/customerMerge');
    const fica = (await um(`INSERT INTO customers (company_id, name) VALUES ($1, 'Cliente Fixture Fica') RETURNING id`, [loja])).id;
    const sai = (await um(`INSERT INTO customers (company_id, name) VALUES ($1, 'Cliente Fixture Sai') RETURNING id`, [filial])).id;
    // A mesma placa em lojas diferentes (corrida que a API nao deixa passar).
    const velho = (await um(`INSERT INTO veiculos (company_id, customer_id, placa, placa_chave, criado_em)
      VALUES ($1, $2, 'TST7G89', 'TST7G89', now() - interval '1 day') RETURNING id`, [loja, fica])).id;
    const novo = (await um(`INSERT INTO veiculos (company_id, customer_id, placa, placa_chave)
      VALUES ($1, $2, 'TST7689', 'TST7G89') RETURNING id`, [filial, sai])).id;
    const outro = (await um(`INSERT INTO veiculos (company_id, customer_id, placa, placa_chave)
      VALUES ($1, $2, 'TST8H90', 'TST8H90') RETURNING id`, [filial, sai])).id;

    const r = await merge.executeMerge({
      ownerCompanyIds: [loja, filial], targetId: fica, sourceId: sai, fields: {}, user: { id: donoId },
    });
    expect(r.merged).toBe(true);
    expect(r.veiculos_arquivados).toBe(1);
    expect(r.moved).toEqual(expect.arrayContaining([{ table: 'veiculos', label: 'veiculos', rows: 2 }]));
    const linhas = (await q(`SELECT id, customer_id, arquivado_em IS NOT NULL AS arquivado FROM veiculos
                              WHERE id = ANY($1) ORDER BY id`, [[velho, novo, outro]])).rows;
    const porId = Object.fromEntries(linhas.map((l) => [l.id, l]));
    expect(porId[velho]).toEqual(expect.objectContaining({ customer_id: fica, arquivado: false }));
    expect(porId[novo]).toEqual(expect.objectContaining({ customer_id: fica, arquivado: true }));
    expect(porId[outro]).toEqual(expect.objectContaining({ customer_id: fica, arquivado: false }));
  });
});

describe('8. dado pessoal fora de log, 500 e 409', () => {
  const capturar = () => {
    const saidas = [];
    const spies = ['error', 'warn', 'log', 'info'].map((m) => jest.spyOn(console, m).mockImplementation((...a) => {
      saidas.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    }));
    return { saidas, soltar: () => spies.forEach((s) => s.mockRestore()) };
  };

  test('erro do banco com a placa e o RENAVAM na mensagem: 500 generico, log so com o codigo', async () => {
    const original = db.query.getMockImplementation();
    db.query.mockImplementationOnce(async () => {
      const e = new Error(`duplicate key value (TST1A23, ${RENAVAM}, ${CHASSI})`);
      e.code = 'XX000';
      e.detail = `Key (renavam)=(${RENAVAM}) chassi ${CHASSI}`;
      throw e;
    });
    const { saidas, soltar } = capturar();
    try {
      const r = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST1A23', renavam: RENAVAM, chassi: CHASSI });
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: 'Não foi possível salvar agora. Tente de novo.', code: 'VEICULO_ERRO' });
      expect(saidas.join('\n')).toContain('XX000');
      for (const s of [...PII, 'TST1A23']) expect(saidas.join('\n')).not.toContain(s);
    } finally {
      soltar();
      db.query.mockImplementation(original);
    }
  });

  test('/me/veiculos com erro: 500 generico e log sem dado', async () => {
    const original = db.query.getMockImplementation();
    let n = 0;
    db.query.mockImplementation((sql, params) => {
      n += 1;
      if (n === 2) {
        const e = new Error(`falhou em ${CHASSI}`);
        e.code = 'XX001';
        return Promise.reject(e);
      }
      return original(sql, params);
    });
    const { saidas, soltar } = capturar();
    try {
      const r = await request(app).get('/me/veiculos');
      expect(r.status).toBe(500);
      semPii(r.body);
      for (const s of PII) expect(saidas.join('\n')).not.toContain(s);
    } finally {
      soltar();
      db.query.mockImplementation(original);
    }
  });

  test('409 e 400 nunca ecoam placa, RENAVAM ou chassi', async () => {
    const { saidas, soltar } = capturar();
    try {
      const a = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST1A23', renavam: RENAVAM, chassi: CHASSI });
      expect(a.status).toBe(409);
      const b = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST5E67', chassi: 'AAAAA11111BBBBBO2' });
      expect(b.status).toBe(400);
      for (const body of [a.body, b.body]) {
        semPii(body);
        expect(JSON.stringify(body)).not.toMatch(/TST1A23|TST5E67|AAAAA11111BBBBBO2/);
      }
      expect(saidas).toEqual([]);
    } finally {
      soltar();
    }
  });
});

describe('9. frente no CHECK (521)', () => {
  test("companies aceita 'mecanica' e 'joias' em segment e segment_suggested; valor estranho nao", async () => {
    for (const s of ['mecanica', 'joias']) {
      await q('SAVEPOINT ck');
      await q('UPDATE companies SET segment = $2, segment_suggested = $2 WHERE id = $1', [alheia, s]);
      await q('ROLLBACK TO SAVEPOINT ck');
    }
    await q('SAVEPOINT ck');
    await expect(q("UPDATE companies SET segment = 'nave' WHERE id = $1", [alheia])).rejects.toThrow(/chk_companies_segment/);
    await q('ROLLBACK TO SAVEPOINT ck');
  });
});

describe('10. 400 que nao vira 500', () => {
  test('montadora_nome so com caracteres de controle: 400 com o texto (ErroAplicacao)', async () => {
    const r = await request(app).post(base()).send({ customer_id: C.um, placa: 'TST9Z99', montadora_nome: '\u0001\u0002', modelo_nome: 'Gol' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('APLICACAO_INVALIDA');
    expect(r.body.error).toMatch(/montadora/i);
  });

  test('?customer_id[]= (lista): 400, na loja e em /me/veiculos', async () => {
    let r = await request(app).get(`${base()}?customer_id[]=${C.um}`);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PARAMETRO_INVALIDO');
    r = await request(app).get(`/me/veiculos?customer_id[]=${C.um}`);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('PARAMETRO_INVALIDO');
  });
});
