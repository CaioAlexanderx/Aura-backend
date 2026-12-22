// ============================================================
// AURA. — Limite de 150 notas do Essencial (F1-4) — Postgres real
//
//   1. NFC-e + NF-e 55 + NFS-e autorizadas em produção contam juntas
//   2. cancelada depois de autorizada conta
//   3. rejeitada, denegada, teste, homologação e produção restrita não contam;
//      devolução e contingência ainda não transmitida também não
//   4. virada do mês no horário de São Paulo (31/12 23:30 BRT é dezembro;
//      01/01 00:10 BRT é janeiro); contingência conta no mês da autorização
//   5. estados: 119 dentro, 120 perto, 150 perto, 151 passou, mês anterior
//      acima de 150 = passou_dois_meses
//   6. Negócio, teste grátis e equipe (is_staff ou @getaura.com.br): limite null;
//      filial segue a matriz Essencial
//   7. nota de outra loja não entra na conta
//   8. falha na contagem: 200 com a resposta neutra, nunca 500
//   9. GET /me/notas/limite: só as lojas Essencial do usuário, uma por CNPJ
//
// Tudo numa transação revertida no afterAll; db.query vai para esse client.
// ============================================================
'use strict';

const express = require('express');
const request = require('supertest');
const { Pool } = require('pg');
const { v4: uuid } = require('uuid');
const jwt = require('jsonwebtoken');

const CONN =
  process.env.SUPABASE_DB_URL ||
  'postgresql://aura_test:aura_test@localhost:5432/aura_test';

let pool;
let client;
let app;
let db;
let svc;
let quem = null;

// 15/01/2027 12:00 em Brasília: mês corrente janeiro, anterior dezembro.
const AGORA = new Date('2027-01-15T12:00:00-03:00');
const JAN = '2027-01-10T10:00:00-03:00';
const DEZ = '2026-12-10T10:00:00-03:00';

const dono = uuid();
const donoStaff = uuid();
const donoInterno = uuid();
const outroUsuario = uuid();

const L = {
  ess: uuid(),         // Essencial pago, cenário completo
  limiar: uuid(),      // Essencial pago, limiares
  outra: uuid(),       // Essencial pago, outro dono (notas que não podem vazar)
  negocio: uuid(),     // Negócio pago
  teste: uuid(),       // teste grátis (Negócio, billing trial)
  testeEss: uuid(),    // plano essencial, mas ainda em trial
  staff: uuid(),       // Essencial pago, dono is_staff
  interno: uuid(),     // Essencial pago, dono @getaura.com.br
  filial: uuid(),      // filial da loja ess (segue a matriz)
  atraso: uuid(),      // Essencial com assinatura em atraso (overdue)
  pendente: uuid(),    // Essencial que nunca pagou (pending)
};

const XML_PROD = '<NFe><infNFe><ide><tpAmb>1</tpAmb></ide></infNFe></NFe>';
const XML_HOMOLOG = '<NFe><infNFe><ide><tpAmb>2</tpAmb></ide></infNFe></NFe>';

let numero = 1;
async function nfce(company, o = {}) {
  await client.query(
    `INSERT INTO nfce_emissions
       (company_id, numero, serie, status, tipo, protocolo, xml_signed, authorized_at, created_at, tp_emis, contingency_at)
     VALUES ($1, $2, 1, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, $7::timestamptz, NOW()), $9, $10)`,
    [company, numero++, o.status || 'autorizada', o.tipo || 'nfce', o.protocolo === undefined ? '135000000000001' : o.protocolo,
      o.xml === undefined ? XML_PROD : o.xml, o.authorized_at === undefined ? JAN : o.authorized_at,
      o.created_at || null, o.tp_emis || 1, o.contingency_at || null]
  );
}

async function muitas(company, n, quando) {
  await client.query(
    `INSERT INTO nfce_emissions (company_id, numero, serie, status, tipo, protocolo, xml_signed, authorized_at, created_at)
     SELECT $1, 100000 + g, 7, 'autorizada', 'nfce', '135', $2, $3::timestamptz, $3::timestamptz
       FROM generate_series(1, $4::int) g`,
    [company, XML_PROD, quando, n]
  );
}

let dps = 1;
async function nfse(company, o = {}) {
  await client.query(
    `INSERT INTO nfse
       (company_id, source_type, status, ambiente, dps_serie, dps_number, issued_at, created_at,
        recipient_name, service_code, service_description, service_amount, iss_rate, iss_value, iss_retained, provider)
     VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($7::timestamptz, NOW()),
             'Tomador de teste', '010101', 'Servico de teste', 100, 0, 0, false, 'nacional')`,
    [company, o.source_type || 'manual', o.status || 'autorizada', o.ambiente === undefined ? 'producao' : o.ambiente,
      o.serie || '1', dps++, o.issued_at === undefined ? JAN : o.issued_at]
  );
}

const token = (id) => jwt.sign({ id, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const limite = (id, agora = AGORA) => svc.limiteDeNotas(db, id, { agora });

beforeAll(async () => {
  pool = new Pool({ connectionString: CONN.replace('?family=4', '') });
  client = await pool.connect();
  await client.query('BEGIN');

  db = require('../src/config/database');
  db.query.mockImplementation((sql, params) => client.query(sql, params));
  svc = require('../src/services/limiteDeNotas');

  await client.query(
    `INSERT INTO users (id, email, password_hash, full_name, is_staff) VALUES
       ($1, $2, 'x', 'Fixture Dona', false),
       ($3, $4, 'x', 'Fixture Equipe', true),
       ($5, $6, 'x', 'Fixture Interna', false),
       ($7, $8, 'x', 'Fixture Outra Dona', false)`,
    [dono, `fixture-${dono}@example.test`,
      donoStaff, `fixture-${donoStaff}@example.test`,
      donoInterno, `fixture-${donoInterno}@getaura.com.br`,
      outroUsuario, `fixture-${outroUsuario}@example.test`]
  );
  const loja = (id, owner, nome, plan, billing, matriz = null) => client.query(
    `INSERT INTO companies (id, owner_id, legal_name, plan, billing_status, billing_owner_company_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, owner, nome, plan, billing, matriz]
  );
  await loja(L.ess, dono, 'Fixture Loja Essencial', 'essencial', 'active');
  await loja(L.limiar, dono, 'Fixture Loja Limiar', 'essencial', 'active');
  await loja(L.outra, outroUsuario, 'Fixture Loja de Outra Dona', 'essencial', 'active');
  await loja(L.negocio, dono, 'Fixture Loja Negocio', 'negocio', 'active');
  await loja(L.teste, dono, 'Fixture Loja em Teste', 'negocio', 'trial');
  await loja(L.testeEss, dono, 'Fixture Loja Teste Essencial', 'essencial', 'trial');
  await loja(L.staff, donoStaff, 'Fixture Loja Equipe', 'essencial', 'active');
  await loja(L.interno, donoInterno, 'Fixture Loja Interna', 'essencial', 'active');
  // Filial: plano e assinatura próprios ficam de lado; vale a matriz.
  await loja(L.filial, dono, 'Fixture Filial', 'negocio', 'trial', L.ess);
  await loja(L.atraso, outroUsuario, 'Fixture Loja em Atraso', 'essencial', 'overdue');
  await loja(L.pendente, outroUsuario, 'Fixture Loja Pendente', 'essencial', 'pending');

  for (const id of Object.values(L)) {
    await client.query(`INSERT INTO nfce_config (company_id, ambiente) VALUES ($1, 'producao')`, [id]);
    await client.query(`INSERT INTO nfse_config (company_id, provider, ambiente) VALUES ($1, 'nacional', 'producao')`, [id]);
  }

  // ── Loja ess, janeiro ─────────────────────────────────────
  await nfce(L.ess);                                         // 1 NFC-e (XML tpAmb 1)
  await nfce(L.ess, { tipo: 'nfe', xml: null });             // 2 NF-e 55 do gateway (ambiente da loja)
  await nfse(L.ess);                                         // 3 NFS-e produção
  await nfce(L.ess, { status: 'cancelada' });                // 4 cancelada depois
  await nfse(L.ess, { status: 'cancelada' });                // 5 NFS-e cancelada depois
  await nfce(L.ess, { authorized_at: '2027-01-01T00:10:00-03:00' }); // 6 primeira hora de janeiro
  // 7 contingência: emitida em 31/12, autorizada em 02/01 -> janeiro
  await nfce(L.ess, { tp_emis: 9, contingency_at: '2026-12-31T22:00:00-03:00',
    created_at: '2026-12-31T22:00:00-03:00', authorized_at: '2027-01-02T09:00:00-03:00' });
  // Não contam
  await nfce(L.ess, { status: 'rejeitada', authorized_at: null, created_at: JAN });
  await nfce(L.ess, { status: 'denegada', authorized_at: null, created_at: JAN });
  await nfce(L.ess, { status: 'erro', authorized_at: null, created_at: JAN });
  await nfce(L.ess, { status: 'contingencia', authorized_at: null, created_at: JAN, tp_emis: 9 });
  await nfce(L.ess, { protocolo: 'HOMOLOG-000123', xml: null });        // stub de homologação
  await nfce(L.ess, { xml: XML_HOMOLOG });                              // homologação na SEFAZ
  await nfce(L.ess, { tipo: 'nfe_devolucao' });                         // devolução, não é venda
  await nfse(L.ess, { ambiente: 'producao_restrita' });
  await nfse(L.ess, { ambiente: 'homologacao' });
  await nfse(L.ess, { source_type: 'teste', ambiente: 'producao_restrita', serie: '49999' });
  await nfse(L.ess, { source_type: 'teste' });                          // teste marcado, mesmo em produção
  await nfse(L.ess, { serie: '49999' });                                // série de teste
  await nfse(L.ess, { status: 'rejeitada', issued_at: null });
  // Dezembro: 31/12 23:30 BRT (já é 01/01 em UTC) é dezembro
  await nfce(L.ess, { authorized_at: '2026-12-31T23:30:00-03:00' });
  // Fora dos dois meses (novembro e fevereiro): não entram em nenhuma conta
  await nfce(L.ess, { authorized_at: '2026-11-30T23:59:00-03:00' });
  await nfse(L.ess, { issued_at: '2027-02-01T00:00:00-03:00' });

  // Outra loja, mesmo mês: não pode entrar na conta da ess
  await muitas(L.outra, 40, JAN);
  // Filial: as próprias notas
  await nfce(L.filial);
  await nfce(L.filial);
  // Em atraso: continua com limite e contando
  await muitas(L.atraso, 155, JAN);

  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: quem }; req.companyRole = 'owner'; next(); });
  const rotas = require('../src/routes/limiteDeNotas');
  app.use('/companies/:id/notas/limite', rotas.companyRouter);
  app.use('/me', rotas.meRouter);
});

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
  if (pool) await pool.end();
});

afterEach(() => {
  db.query.mockImplementation((sql, params) => client.query(sql, params));
});

describe('o que conta', () => {
  test('NFC-e, NF-e 55 e NFS-e autorizadas em produção somam; cancelada conta; o resto não', async () => {
    const r = await limite(L.ess);
    expect(r).toEqual({ limite: 150, usadas: 7, estado: 'dentro', mes: '2027-01', mes_anterior: 1 });
  });

  test('virada do mês em São Paulo: 31/12 23:30 é dezembro, 01/01 00:10 é janeiro', async () => {
    const dez = await limite(L.ess, new Date('2026-12-20T12:00:00-03:00'));
    expect(dez.mes).toBe('2026-12');
    expect(dez.usadas).toBe(1); // só a de 31/12 23:30 (a contingência foi autorizada em janeiro)
    // 01/01 00:30 BRT (03:30 UTC): já é janeiro
    const jan = await limite(L.ess, new Date('2027-01-01T03:30:00Z'));
    expect(jan.mes).toBe('2027-01');
    // 31/12 23:50 BRT (02:50 UTC de 01/01): ainda dezembro
    const ultimaHora = await limite(L.ess, new Date('2027-01-01T02:50:00Z'));
    expect(ultimaHora.mes).toBe('2026-12');
    expect(ultimaHora.usadas).toBe(1);
  });

  test('nota de outra loja não entra', async () => {
    const outra = await limite(L.outra);
    expect(outra.usadas).toBe(40);
    expect((await limite(L.ess)).usadas).toBe(7);
  });

  test('filial segue o plano da matriz Essencial e conta só as próprias notas', async () => {
    const r = await limite(L.filial);
    expect(r.limite).toBe(150);
    expect(r.usadas).toBe(2);
  });
});

describe('assinatura em atraso', () => {
  test('Essencial overdue tem limite e conta como qualquer assinante', async () => {
    expect(await limite(L.atraso)).toEqual({ limite: 150, usadas: 155, estado: 'passou', mes: '2027-01', mes_anterior: 0 });
  });
});

describe('estados', () => {
  test('119 dentro, 120 perto, 150 perto, 151 passou, mês anterior acima = passou_dois_meses', async () => {
    await muitas(L.limiar, 119, JAN);
    expect(await limite(L.limiar)).toMatchObject({ usadas: 119, estado: 'dentro' });
    await muitas(L.limiar, 1, JAN);
    expect(await limite(L.limiar)).toMatchObject({ usadas: 120, estado: 'perto' });
    await muitas(L.limiar, 30, JAN);
    expect(await limite(L.limiar)).toMatchObject({ usadas: 150, estado: 'perto' });

    // dezembro fechou com 151, janeiro ainda em 150: só "perto"
    await muitas(L.limiar, 151, DEZ);
    expect(await limite(L.limiar)).toMatchObject({ usadas: 150, estado: 'perto', mes_anterior: 151 });

    await muitas(L.limiar, 1, JAN);
    expect(await limite(L.limiar)).toMatchObject({ usadas: 151, estado: 'passou_dois_meses', mes_anterior: 151 });
  });

  test('151 com o mês anterior em 150 ou menos = passou', () => {
    expect(svc.estadoDoLimite({ limite: 150, usadas: 151, mesAnterior: 150 })).toBe('passou');
    expect(svc.estadoDoLimite({ limite: 150, usadas: 0, mesAnterior: 0 })).toBe('dentro');
    expect(svc.estadoDoLimite({ limite: null, usadas: 999, mesAnterior: 999 })).toBeNull();
  });
});

describe('quem não tem limite', () => {
  test.each([
    ['Negócio pago', 'negocio'],
    ['teste grátis (Negócio)', 'teste'],
    ['plano essencial ainda em teste', 'testeEss'],
    ['dono da equipe (is_staff)', 'staff'],
    ['dono @getaura.com.br', 'interno'],
    ['Essencial que nunca pagou (pending)', 'pendente'],
  ])('%s: limite null', async (_rotulo, chave) => {
    const r = await limite(L[chave]);
    expect(r).toEqual({ limite: null, usadas: 0, estado: null, mes: '2027-01', mes_anterior: null });
  });

  test('empresa inexistente: neutra', async () => {
    expect((await limite(uuid())).limite).toBeNull();
  });
});

describe('rotas', () => {
  test('GET /companies/:id/notas/limite devolve a contagem', async () => {
    quem = dono;
    const res = await request(app).get(`/companies/${L.ess}/notas/limite`);
    expect(res.status).toBe(200);
    expect(res.body.limite).toBe(150);
    expect(typeof res.body.usadas).toBe('number');
    expect(res.body.mes).toMatch(/^\d{4}-\d{2}$/);
  });

  test('falha na contagem: 200 com a resposta neutra', async () => {
    quem = dono;
    db.query.mockImplementation((sql, params) => {
      if (/WITH m AS/.test(String(sql))) return Promise.reject(new Error('falha simulada'));
      return client.query(sql, params);
    });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get(`/companies/${L.ess}/notas/limite`);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ limite: null, usadas: 0, estado: null, mes_anterior: null });
  });

  test('GET /me/notas/limite: uma linha por loja Essencial do usuário, nada somado', async () => {
    quem = dono;
    const res = await request(app).get('/me/notas/limite').set('Authorization', `Bearer ${token(dono)}`);
    expect(res.status).toBe(200);
    const ids = res.body.lojas.map((l) => l.company_id).sort();
    expect(ids).toEqual([L.ess, L.limiar, L.filial].sort());
    for (const l of res.body.lojas) {
      expect(l.limite).toBe(150);
      expect(typeof l.usadas).toBe('number');
      expect(typeof l.nome).toBe('string');
    }
    expect(res.body).not.toHaveProperty('total');
  });

  test('GET /me/notas/limite: falha na lista de lojas = lista vazia, 200', async () => {
    quem = dono;
    db.query.mockImplementation(() => Promise.reject(new Error('falha simulada')));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(app).get('/me/notas/limite').set('Authorization', `Bearer ${token(dono)}`);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.lojas).toEqual([]);
  });
});
