// ============================================================
// AURA. — Fechamento do mês do MEI (F1-5) — Postgres real
//
// "Agora" = 22/02/2027 15h em São Paulo. Loja M (MEI), dados fictícios:
//
// Janeiro de 2027 (mês fechado):
//   V1  100,00  produto, NFC-e autorizada (XML de produção)    com nota · pf · merc
//   V2   50,00  serviço, NFS-e da venda (pdv_sale + source_id)  com nota · pf · serv
//   V3   90,01  mista 70 produto + 30 serviço com desconto,
//               NFC-e autorizada (ambiente da loja = produção)  com nota · 63,01 + 27,00
//   V4   33,33  produto, NFC-e REJEITADA (+ uma nfe_devolucao
//               autorizada, que não é nota de venda)            sem nota · pf · merc
//   V5   20,00  serviço, NFS-e CANCELADA (emissão automática)   sem nota · pf · serv
//   V6   80,00  cliente com CNPJ, sem nota                      sem nota · empresa
//   V7  500,00  NF-e 55 autorizada com CNPJ só na nota          com nota · empresa
//   V8   15,00  NFC-e de homologação (protocolo HOMOLOG-)       sem nota · pf · merc
//   V9   25,00  serviço, tomador CNPJ gravado na venda, NFS-e
//               autorizada pela emissão automática              com nota · empresa · serv
//   V10 999,00  cancelada                                       fora
//   V11  40,00  fiado (crediário)                               sem nota · pf · merc
// Fevereiro de 2027 (mês corrente, até 22/02):
//   F1   39,20  NFC-e autorizada; F2 1.000 em 23/02 (depois de hoje) fora.
// Dezembro de 2026: D1 60,00 às 23h30 de 31/12 em São Paulo (já 2027 em
//   UTC) + Troca - Venda 30 − devolução 10 → 80,00.
// Loja N (Simples): { e_mei: false }.
//
// Tudo numa transação revertida no afterAll (padrão dos *.banco).
// ============================================================
'use strict';

const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const F = require('../src/services/fechamentoMei');
const { faturamentoPorMes } = require('../src/services/resultadoDoPeriodo');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;

const dono = uuid();
const M = uuid();
const N = uuid();
const AGORA = new Date('2027-02-22T15:00:00-03:00');
const CNPJ_FICTICIO = '11.222.333/0001-81';
const XML_PRODUCAO = '<NFe><ide><tpAmb>1</tpAmb></ide></NFe>';

let prodMerc;
let prodServ;
let clientePj;

async function venda(total, quando, { status = 'completed', pagamento = 'pix', cliente = null, tomador = null, itens } = {}) {
  const id = uuid();
  await client.query(
    `INSERT INTO sales (id, company_id, total_amount, payment_method, status, type, created_at, customer_id, nfse_tomador)
     VALUES ($1, $2, $3, $4, $5, 'sale', $6::timestamptz, $7, $8::jsonb)`,
    [id, M, total, pagamento, status, quando, cliente, tomador ? JSON.stringify(tomador) : null]
  );
  for (const it of itens || [{ produto: prodMerc, valor: total }]) {
    await client.query(
      `INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price)
       VALUES ($1, $2, 1, $3, $3)`,
      [id, it.produto, it.valor]
    );
  }
  return id;
}

async function nfce(saleId, { status = 'autorizada', tipo = 'nfce', xml = null, protocolo = '123', doc = null, cancelada = false } = {}) {
  await client.query(
    `INSERT INTO nfce_emissions (company_id, sale_id, numero, serie, status, tipo, xml_signed, protocolo, customer_cpf,
                                 authorized_at, cancelled_at)
     VALUES ($1, $2, 1, 1, $3, $4, $5, $6, $7, NOW(), $8)`,
    [M, saleId, status, tipo, xml, protocolo, doc, cancelada ? new Date() : null]
  );
}

async function nfse(saleId, { status = 'autorizada', automatica = false, ambiente = 'producao' } = {}) {
  const { rows } = await client.query(
    `INSERT INTO nfse (company_id, source_type, source_id, status, ambiente, recipient_type, recipient_name,
                       service_code, service_description, service_amount, iss_rate, iss_value, issued_at)
     VALUES ($1, 'pdv_sale', $2, $3, $4, 'pf', 'Fulana', '010101', 'Serviço', 10, 2, 0.2, NOW())
     RETURNING id`,
    [M, automatica ? null : saleId, status, ambiente]
  );
  if (automatica) {
    await client.query(
      `INSERT INTO nfse_automatica (company_id, origem_tipo, origem_id, ctribnac, gatilho, status, nfse_id)
       VALUES ($1, 'venda', $2, '010101', 'venda', $3, $4)`,
      [M, saleId, status === 'autorizada' ? 'emitida' : 'cancelada', rows[0].id]
    );
  }
}

async function lancamento(type, category, amount, due) {
  await client.query(
    `INSERT INTO transactions (company_id, type, status, amount, description, category, due_date)
     VALUES ($1, $2, 'confirmed', $3, $4, $4, $5::date)`,
    [M, type, amount, category, due]
  );
}

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name) VALUES ($1, $2, 'x', 'Dona Fixture')`,
    [dono, `f15-${dono.slice(0, 8)}@example.test`]
  );
  await client.query(
    `INSERT INTO companies (id, owner_id, legal_name, trade_name, is_primary, tax_regime, cnae_principal, opening_date)
     VALUES ($1, $3, 'M MEI', 'Loja M', true, 'mei', '4781400', '2019-03-01'),
            ($2, $3, 'N Simples', 'Loja N', false, 'simples_nacional', '4781400', '2019-03-01')`,
    [M, N, dono]
  );
  await client.query(`INSERT INTO nfce_config (company_id, ambiente) VALUES ($1, 'producao')`, [M]);

  prodMerc = uuid();
  prodServ = uuid();
  await client.query(
    `INSERT INTO products (id, company_id, name, price, unit) VALUES ($1, $3, 'Blusa', 10, 'un'), ($2, $3, 'Ajuste', 10, 'srv')`,
    [prodMerc, prodServ, M]
  );
  clientePj = uuid();
  await client.query(`INSERT INTO customers (id, company_id, name, cpf_cnpj) VALUES ($1, $2, 'Empresa Fictícia', $3)`,
    [clientePj, M, CNPJ_FICTICIO]);

  const v1 = await venda(100, '2027-01-01T00:10:00-03:00');
  await nfce(v1, { xml: XML_PRODUCAO });
  const v2 = await venda(50, '2027-01-05T10:00:00-03:00', { itens: [{ produto: prodServ, valor: 50 }] });
  await nfse(v2);
  const v3 = await venda(90.01, '2027-01-06T10:00:00-03:00', {
    itens: [{ produto: prodMerc, valor: 70 }, { produto: prodServ, valor: 30 }],
  });
  await nfce(v3);
  const v4 = await venda(33.33, '2027-01-07T10:00:00-03:00');
  await nfce(v4, { status: 'rejeitada' });
  await nfce(v4, { tipo: 'nfe_devolucao', xml: XML_PRODUCAO });
  const v5 = await venda(20, '2027-01-08T10:00:00-03:00', { itens: [{ produto: prodServ, valor: 20 }] });
  await nfse(v5, { status: 'cancelada', automatica: true });
  await venda(80, '2027-01-09T10:00:00-03:00', { cliente: clientePj });
  const v7 = await venda(500, '2027-01-10T10:00:00-03:00');
  await nfce(v7, { tipo: 'nfe', xml: XML_PRODUCAO, doc: '11222333000181' });
  const v8 = await venda(15, '2027-01-11T10:00:00-03:00');
  await nfce(v8, { protocolo: 'HOMOLOG-1' });
  const v9 = await venda(25, '2027-01-12T10:00:00-03:00', {
    tomador: { doc: '11222333000181' }, itens: [{ produto: prodServ, valor: 25 }],
  });
  await nfse(v9, { automatica: true });
  await venda(999, '2027-01-13T10:00:00-03:00', { status: 'cancelled' });
  await venda(40, '2027-01-31T23:30:00-03:00', { pagamento: 'crediario' });

  const f1 = await venda(39.2, '2027-02-10T10:00:00-03:00');
  await nfce(f1, { xml: XML_PRODUCAO });
  await venda(1000, '2027-02-23T10:00:00-03:00');

  await venda(60, '2026-12-31T23:30:00-03:00');
  await lancamento('income', 'Troca - Venda', 30, '2026-12-15');
  await lancamento('expense', 'devolucao', 10, '2026-12-16');
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

describe('fechamentoMei — banco real', () => {
  test('janeiro fechado: com nota, sem nota, pessoa física, empresa, mercadoria e serviço', async () => {
    const r = await F.fechamentoMei(M, { agora: AGORA, client });
    expect(r).toMatchObject({ e_mei: true, ano: 2027, hoje: '2027-02-22', company_id: M });
    expect(r.meses.map((m) => m.mes)).toEqual(['2027-01', '2027-02']);
    const jan = r.meses[0];
    expect(jan).toMatchObject({ fechado: true, ate: '2027-01-31', total: 95334, vendas: 10, trocas: 0 });
    expect(jan.com_nota).toEqual({ total: 76501, vendas: 5, mercadoria: 66301, servico: 10200 });
    expect(jan.sem_nota).toEqual({
      total: 18833, vendas: 5,
      pf: { total: 10833, mercadoria: 8833, servico: 2000 },
      empresa: 8000,
    });
    expect(jan.para_empresa).toEqual({ total: 60500, vendas: 3, com_nota: 2 });
  });

  test('fevereiro em andamento: até hoje, sem a venda de amanhã', async () => {
    const r = await F.fechamentoMei(M, { agora: AGORA, client });
    expect(r.meses[1]).toMatchObject({ mes: '2027-02', fechado: false, ate: '2027-02-22', total: 3920, vendas: 1 });
    expect(r.meses[1].com_nota.total).toBe(3920);
    expect(r.no_ano).toEqual({ total: 95334 + 3920, vendas: 11, com_nota: 76501 + 3920, sem_nota: 18833, trocas: 0 });
  });

  test('o total de cada mês é o ponto do gráfico do Painel (faturamentoPorMes)', async () => {
    for (const ano of [2026, 2027]) {
      const r = await F.fechamentoMei(M, { ano, agora: AGORA, client });
      const ate = ano === 2027 ? '2027-02-22' : '2026-12-31';
      const g = await faturamentoPorMes({ empresa: M, de: `${ano}-01-01`, ate, client });
      r.meses.forEach((m, i) => {
        expect(m.total).toBe(Math.round(g.por_mes[i] * 100));
        expect(m.total).toBe(m.com_nota.total + m.sem_nota.total + m.trocas);
      });
    }
  });

  test('2026 (ano passado): 12 meses fechados; dezembro com a troca bate o gráfico', async () => {
    const r = await F.fechamentoMei(M, { ano: '2026', agora: AGORA, client });
    expect(r.meses).toHaveLength(12);
    expect(r.meses.every((m) => m.fechado)).toBe(true);
    const dez = r.meses[11];
    expect(dez).toMatchObject({ total: 8000, vendas: 1, trocas: 2000 });
    expect(dez.sem_nota.pf.mercadoria).toBe(6000);
    expect(dez.com_nota.total + dez.sem_nota.total + dez.trocas).toBe(8000);
    expect(r.meses[10]).toMatchObject({ total: 0, vendas: 0 });
  });

  test('loja fora do MEI: e_mei false e nenhum número', async () => {
    const r = await F.fechamentoMei(N, { agora: AGORA, client });
    expect(r).toEqual({ e_mei: false, ano: 2027, hoje: '2027-02-22' });
  });

  test('empresa que não existe: null', async () => {
    expect(await F.fechamentoMei(uuid(), { agora: AGORA, client })).toBeNull();
  });
});
