// ============================================================
// E3 — troca de plano so muda com o pagamento confirmado (migration 482)
//
// Banco de mentira com estado (companies, plano_pendencias, access_codes,
// webhook_logs) e Asaas de mentira; nada chama a Asaas real. Regras:
//   (a) gerar o Pix (ou cartao em analise) nao muda plano, status nem
//       assinatura; so a confirmacao grava e cancela a antiga;
//   (b) Pix vencido sem pagar: nada muda, a assinatura pendente e encerrada,
//       o cupom volta; gerar outro Pix substitui o anterior;
//   (d) erro da Asaas na troca nunca e ignorado.
// Casos: cartao, cupom, acessos, webhook repetido/fora de ordem, pagamento da
// assinatura antiga, pagamento tardio, filiais, valor combinado.
// ============================================================
'use strict';

jest.mock('../../src/services/asaasClient', () => ({
  ...jest.requireActual('../../src/services/asaasClient'),
  asaas: jest.fn(),
}));

const request = require('supertest');
const jwt     = require('jsonwebtoken');
const { criarPendencias, responder: responderPendencia } = require('../helpers/bancoDePendencias');

const WEBHOOK_SECRET = 'segredo-webhook-e3';
let app, db, asaas, planoPendente;
beforeAll(() => {
  process.env.ASAAS_WEBHOOK_SECRET = WEBHOOK_SECRET;
  ({ app } = require('../../src/index'));
  db = require('../../src/config/database');
  ({ asaas } = require('../../src/services/asaasClient'));
  planoPendente = require('../../src/services/planoPendente');
});
afterAll(() => { delete process.env.ASAAS_WEBHOOK_SECRET; });

const SECRET = 'aura-test-secret-2026';
const cid    = '6b1d2c3e-1111-4a2b-9c3d-0000000000e3';
const auth   = { Authorization: `Bearer ${jwt.sign({ id: 'u1', role: 'client', plan: 'essencial' }, SECRET, { expiresIn: '1h' })}` };

const empresa = (extra = {}) => ({
  id: cid, plan: 'essencial', asaas_customer_id: 'cus_1', asaas_subscription_id: 'sub_ativa',
  billing_status: 'active', billing_cycle: 'monthly', last_payment_date: '2026-11-01', is_primary: false,
  extra_seats_granted: 0, vertical_active: null, cnpj: '11222333000181', next_billing_date: '2026-12-01',
  custom_subscription_value: null, custom_subscription_plan: null,
  custom_subscription_cycle: null, custom_subscription_note: null,
  pending_extra_seats: null, pending_extra_seats_subscription_id: null,
  pending_extra_seats_payment_id: null, pending_extra_seats_at: null,
  ...extra,
});

const cupom = (extra = {}) => ({
  id: 'ac-1', code: 'UNICO50', type: 'promo', plan: null,
  discount_pct: 50, discount_value: 0, discount_months: 1, restrict_to_plan: false,
  trial_days: 0, max_uses: 1, uses: 0, expires_at: null, is_active: true, referrer_id: null,
  ...extra,
});

function mundo({ company = empresa(), codes = {} } = {}) {
  const estado = {
    company: { ...company }, pend: criarPendencias(), codes: JSON.parse(JSON.stringify(codes)),
    logs: [], audit: [], calls: [], filhas: [], descontos: [], resgates: [], perdas: [],
  };
  db.query.mockImplementation(async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    estado.calls.push({ sql: s, params });
    const c = estado.company;
    estado.pend.falharTroca = estado.falharEmpresa;
    const dePend = responderPendencia(estado.pend, s, params, c);
    if (dePend) return dePend;
    if (s.includes('AS role')) return { rows: [{ role: 'owner' }] };
    if (s.includes('SELECT * FROM companies WHERE id')) return { rows: [{ ...c }] };
    if (s.includes('SELECT * FROM users WHERE id')) return { rows: [{ id: 'u1', email: 'dona@loja.com', full_name: 'Dona' }] };
    if (s.includes('FROM seat_passes')) return { rows: [{ total: 0 }] };
    if (s.includes('FROM access_codes WHERE code')) {
      const row = estado.codes[params[0]];
      return { rows: row ? [{ ...row }] : [] };
    }
    if (s.includes('FROM coupon_redemptions WHERE company_id')) return { rows: [] };
    if (s.includes('UPDATE access_codes SET uses = uses + 1')) {
      const row = Object.values(estado.codes).find((x) => x.id === params[0]);
      if (!row || row.uses >= row.max_uses) return { rows: [] };
      row.uses += 1;
      return { rows: [{ uses: row.uses }] };
    }
    if (s.includes('UPDATE access_codes SET uses = GREATEST(uses - 1, 0)')) {
      const row = Object.values(estado.codes).find((x) => x.id === params[0]);
      if (row) row.uses = Math.max(row.uses - 1, 0);
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('SELECT 1 FROM subscription_discounts LIMIT 0')) return { rows: [] };
    if (s.includes('INSERT INTO subscription_discounts')) {
      estado.descontos.push(params);
      return { rows: [{ id: 'd1' }] };
    }
    if (s.includes("SET status = 'lost'")) { estado.perdas.push(params); return { rows: [], rowCount: 1 }; }
    if (s.includes('INSERT INTO coupon_redemptions')) { estado.resgates.push(params); return { rows: [], rowCount: 1 }; }

    // /subscribe: gravacao imediata (cartao aprovado, dias gratis)
    if (s.startsWith('UPDATE companies SET pending_extra_seats = $2')) {
      Object.assign(c, {
        pending_extra_seats: params[1], pending_extra_seats_subscription_id: params[2],
        pending_extra_seats_payment_id: params[3], pending_extra_seats_at: params[1] === null ? null : 'agora',
      });
      return { rows: [], rowCount: 1 };
    }

    // POST /cancel
    if (s.startsWith('SELECT asaas_subscription_id FROM companies WHERE id=$1')) return { rows: [{ asaas_subscription_id: c.asaas_subscription_id }] };
    if (s.startsWith("UPDATE companies SET billing_status='cancelled'")) {
      c.billing_status = 'cancelled'; c.asaas_subscription_id = null;
      return { rows: [], rowCount: 1 };
    }

    // GET /status
    if (s.includes('AS subscription_discount')) {
      const pend = estado.pend.rows.find((r) => r.company_id === c.id && r.status === 'pendente');
      return { rows: [{ ...c, subscription_discount: null, pending_change_row: pend ? { ...pend } : null }] };
    }

    // webhook
    if (s.includes('FROM companies WHERE asaas_customer_id=$1 OR id=$2')) {
      return { rows: [{ id: c.id, plan: c.plan, billing_status: c.billing_status, is_primary: c.is_primary, asaas_subscription_id: c.asaas_subscription_id }] };
    }
    if (s.includes('SELECT last_payment_date::text AS last_payment_text')) {
      return { rows: [{ last_payment_text: c.last_payment_date }] };
    }
    if (s.includes('SELECT 1 FROM webhook_logs')) {
      const achou = estado.logs.some((l) => l.event === params[0] && l.payload.id === params[1]);
      return { rows: achou ? [{ x: 1 }] : [] };
    }
    if (s.includes('INSERT INTO webhook_logs')) {
      estado.logs.push({ company_id: params[0], event: params[1], payload: JSON.parse(params[2]) });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE companies SET billing_status = $1,') && s.includes('last_payment_date')) {
      c.billing_status = params[0];
      if (params[1]) c.last_payment_date = params[2] || c.last_payment_date;
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE companies SET next_billing_date = COALESCE($1::date')) {
      c.next_billing_date = params[0] || c.next_billing_date;
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('billing_owner_company_id = $2')) {
      estado.filhas.push(params);
      return { rows: [], rowCount: 2 };
    }
    if (s.includes("to_jsonb(c) ->> 'pending_extra_seats'")) {
      return { rows: [{ pendente: c.pending_extra_seats === null ? null : String(c.pending_extra_seats),
        pay: c.pending_extra_seats_payment_id, sub: c.pending_extra_seats_subscription_id, tem_temporada: true }] };
    }
    if (s.includes('INSERT INTO audit_log')) {
      estado.audit.push({ action: params[2], detail: params[3], metadata: JSON.parse(params[4]) });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  return estado;
}

// Asaas: assinaturas criadas, DELETEs e falhas injetaveis.
function asaasDeMentira({ cartao = 'CONFIRMED', falhar = {}, pagamentos = {}, vencidas = [], qrVazioVezes = 0, recriadas = [] } = {}) {
  const feito = { deletes: [], subs: {}, n: 0, ordem: [], qr: 0 };
  asaas.mockImplementation(async (method, path, body) => {
    feito.ordem.push(method + ' ' + path);
    const falha = falhar[method + ' ' + path];
    if (falha) throw (falha instanceof Error ? falha : new Error(falha));
    if (method === 'POST' && path === '/payments') return { id: 'pay_cartao', status: cartao };
    if (method === 'POST' && path === '/subscriptions') {
      feito.n += 1;
      const id = 'sub_' + feito.n;
      feito.subs[id] = { id, value: body.value };
      return { id, nextDueDate: body.nextDueDate };
    }
    if (method === 'GET' && /^\/subscriptions\/sub_\d+\/payments\?limit=1$/.test(path)) {
      return { data: [{ id: 'pay_pix_' + path.split('/')[2].slice(4) }] };
    }
    if (method === 'GET' && path.endsWith('/pixQrCode')) {
      feito.qr += 1;
      if (feito.qr <= qrVazioVezes) return {};
      return { encodedImage: 'img', payload: 'pix-copia', expirationDate: '2099-01-01 23:59:59' };
    }
    if (method === 'GET' && /^\/payments\/[^/?]+$/.test(path)) {
      const id = path.split('/')[2];
      return pagamentos[id] || { id, status: 'PENDING' };
    }
    if (method === 'GET' && path.startsWith('/payments?customer=')) return { data: vencidas };
    if (method === 'GET' && path.startsWith('/subscriptions?customer=')) return { data: recriadas };
    if (method === 'GET' && /^\/subscriptions\/[^/?]+\/payments/.test(path)) return { data: [] };
    if (method === 'GET' && /^\/subscriptions\/[^/?]+$/.test(path)) return { id: path.split('/')[2], status: 'ACTIVE', nextDueDate: '2026-12-30', value: 0, billingType: 'PIX' };
    if (method === 'DELETE') { feito.deletes.push(path); return {}; }
    if (method === 'PUT') return {};
    throw new Error('Asaas inesperado: ' + method + ' ' + path);
  });
  return feito;
}

const subscribe = (body) => request(app).post(`/api/v1/companies/${cid}/billing/subscribe`).set(auth).send(body);
const webhook = (event, payment) => request(app).post('/api/v1/webhooks/asaas')
  .set('asaas-access-token', WEBHOOK_SECRET).send({ event, payment });
const pagamento = (extra) => ({
  id: 'pay_pix_1', customer: 'cus_1', subscription: 'sub_1', value: 169, billingType: 'PIX',
  status: 'RECEIVED', paymentDate: '2026-11-29', dueDate: '2026-11-30', externalReference: cid, ...extra,
});
const pendentes = (m) => m.pend.rows.filter((r) => r.status === 'pendente');

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockReset();
  asaas.mockReset();
  planoPendente._resetProntaParaTeste();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('(a) gerar o Pix nao muda a loja', () => {
  test('Essencial em dia gera o Pix do Negocio: plano, status, assinatura e data intactos; antiga nao apagada', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });

    expect(res.status).toBe(201);
    expect(res.body.pending).toBe(true);
    expect(res.body.pending_change).toMatchObject({ plan: 'negocio', cycle: 'monthly', payment_id: 'pay_pix_1', billing_type: 'PIX' });
    expect(res.body.pending_change.expires_at).toMatch(/^2099-01-02T/); // 23:59:59 BRT = 02:59:59Z do dia seguinte
    expect(res.body.pix_copy_paste).toBe('pix-copia');

    expect(m.company).toMatchObject({
      plan: 'essencial', billing_status: 'active', asaas_subscription_id: 'sub_ativa',
      billing_cycle: 'monthly', next_billing_date: '2026-12-01',
    });
    expect(feito.deletes).toEqual([]);
    expect(m.calls.some((c) => /UPDATE companies (c )?SET plan/.test(c.sql))).toBe(false);
    expect(pendentes(m)).toHaveLength(1);
    expect(pendentes(m)[0]).toMatchObject({ plano: 'negocio', ciclo: 'monthly', antiga_subscription_id: 'sub_ativa', asaas_subscription_id: 'sub_1' });
  });

  test('loja em teste (trial) que gera o Pix continua em teste, no plano de antes', async () => {
    const m = mundo({ company: empresa({ billing_status: 'trial', asaas_subscription_id: null, last_payment_date: null, trial_ends_at: '2026-12-05' }) });
    asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.status).toBe(201);
    expect(m.company).toMatchObject({ plan: 'essencial', billing_status: 'trial', asaas_subscription_id: null });
  });

  test('GET /status expoe pending_change; sem pendencia, null', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const st = await request(app).get(`/api/v1/companies/${cid}/billing/status`).set(auth);
    expect(st.status).toBe(200);
    expect(st.body.plan).toBe('essencial');
    expect(st.body.billing_status).toBe('active');
    expect(st.body.pending_change).toMatchObject({ plan: 'negocio', cycle: 'monthly', payment_id: 'pay_pix_1' });
    expect(st.body.pending_change.expires_at).toBeTruthy();

    m.pend.rows.forEach((r) => { r.status = 'expirada'; });
    const st2 = await request(app).get(`/api/v1/companies/${cid}/billing/status`).set(auth);
    expect(st2.body.pending_change).toBeNull();
  });

  test('valor combinado (custom_subscription_value): a pendencia guarda o valor que a Asaas cobra', async () => {
    const m = mundo({ company: empresa({
      custom_subscription_value: '211.20', custom_subscription_plan: 'negocio', custom_subscription_cycle: 'annual',
    }) });
    const feito = asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'annual', end_date: '2027-11-30' });
    expect(res.status).toBe(201);
    expect(feito.subs.sub_1.value).toBe(211.2);
    expect(pendentes(m)[0].valor).toBe(211.2);
    expect(m.company.plan).toBe('essencial');
  });
});

describe('so a confirmacao grava plano e cancela a antiga', () => {
  test('Pix pago: plano, ciclo, assinatura e data entram; antiga cancelada; status active', async () => {
    const m = mundo({ company: empresa({ billing_status: 'trial', last_payment_date: null }) });
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'annual', end_date: '2027-11-30' });
    const antes = feito.deletes.length;

    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.status).toBe(200);
    expect(wh.body.plan_change_applied).toBe('negocio');
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1', billing_cycle: 'annual', billing_status: 'active' });
    expect(feito.deletes.slice(antes)).toEqual(['/subscriptions/sub_ativa']);
    expect(m.pend.rows[0]).toMatchObject({ status: 'aplicada', motivo: 'pago' });
    expect(m.pend.rows[0].antiga_cancelada_em).toBeTruthy();
    expect(m.audit.some((a) => a.action === 'plano_pendente.aplicada')).toBe(true);
  });

  test('o cancelamento da antiga marca a troca como da Aura (sem e-mail de assinatura cancelada)', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_RECEIVED', pagamento());
    const { marcarEncerramentoPedido } = require('../../src/services/assinaturasAsaas'); // jest.fn (jest.setup)
    expect(marcarEncerramentoPedido).toHaveBeenCalledWith(expect.anything(), 'sub_ativa', { companyId: cid, motivo: 'troca_de_plano' });
    expect(m.company.asaas_subscription_id).toBe('sub_1');
  });

  test('reenvio e fora de ordem: CONFIRMED e RECEIVED do mesmo pagamento promovem uma vez so', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });

    await webhook('PAYMENT_CONFIRMED', pagamento({ status: 'CONFIRMED' }));
    await webhook('PAYMENT_RECEIVED', pagamento());
    await webhook('PAYMENT_RECEIVED', pagamento());
    expect(feito.deletes.filter((d) => d === '/subscriptions/sub_ativa')).toHaveLength(1);
    expect(m.pend.rows.filter((r) => r.status === 'aplicada')).toHaveLength(1);
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
    expect(m.audit.filter((a) => a.action === 'plano_pendente.aplicada')).toHaveLength(1);
  });

  test('pagamento da assinatura ANTIGA durante a pendencia nao promove o plano novo', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });

    const wh = await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_antiga_nov', subscription: 'sub_ativa', value: 89 }));
    expect(wh.status).toBe(200);
    expect(wh.body.plan_change_applied).toBeUndefined();
    expect(m.company).toMatchObject({ plan: 'essencial', asaas_subscription_id: 'sub_ativa', billing_status: 'active' });
    expect(pendentes(m)).toHaveLength(1);
  });

  test('filiais: o status propaga como sempre e o plano so muda na primaria', async () => {
    const m = mundo({ company: empresa({ is_primary: true }) });
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(m.filhas).toHaveLength(0);
    await webhook('PAYMENT_RECEIVED', pagamento());
    expect(m.filhas).toHaveLength(1);
    expect(m.filhas[0][0]).toBe('active');
    expect(m.company.plan).toBe('negocio');
  });

  test('next_billing_date: a da assinatura nova entra na confirmacao e a da Asaas vale depois', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(m.company.next_billing_date).toBe('2026-12-01');
    await webhook('PAYMENT_RECEIVED', pagamento());
    // proximoVencimento (Asaas) devolveu 2026-12-30
    expect(m.company.next_billing_date).toBe('2026-12-30');
  });
});

describe('(b) Pix vencido sem pagar e Pix substituido', () => {
  test('PAYMENT_OVERDUE da pendencia: nada muda, nao vira atraso, assinatura pendente encerrada', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });

    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ status: 'OVERDUE', paymentDate: null }));
    expect(wh.status).toBe(200);
    expect(wh.body).toMatchObject({ handled: true, status_changed: false, pending_change_closed: true });
    expect(m.company).toMatchObject({ plan: 'essencial', billing_status: 'active', asaas_subscription_id: 'sub_ativa' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(m.pend.rows[0]).toMatchObject({ status: 'expirada', motivo: 'nao_pago' });
    expect(m.pend.rows[0].subscription_ended_at).toBeTruthy();
    // o espelho de cobrancas (e a regua de atraso) nao ve esse vencimento
    expect(m.calls.some((c) => c.sql.includes('INSERT INTO assinatura_cobrancas'))).toBe(false);
  });

  test('o OVERDUE de uma cobranca que NAO e da pendencia segue o caminho de sempre', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_antiga', subscription: 'sub_ativa', status: 'OVERDUE', paymentDate: null }));
    expect(wh.body.status).toBe('overdue');
    expect(m.company.billing_status).toBe('overdue');
    expect(pendentes(m)).toHaveLength(1);
  });

  test('gerar outro Pix substitui a pendencia anterior: so uma pendente, a velha encerrada na Asaas', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const res = await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.status).toBe(201);
    expect(pendentes(m)).toHaveLength(1);
    expect(pendentes(m)[0]).toMatchObject({ plano: 'expansao', asaas_subscription_id: 'sub_2' });
    expect(m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1')).toMatchObject({ status: 'substituida' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(m.company).toMatchObject({ plan: 'essencial', asaas_subscription_id: 'sub_ativa' });
  });

  test('pagamento tardio de Pix substituido cuja assinatura ja foi apagada: plano pago vale e a recorrencia e recriada', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);

    const wh = await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    expect(wh.status).toBe(200);
    expect(wh.body.plan_change_applied).toBe('negocio');
    // plano pago aplicado e recorrencia nova (sub_3) no lugar da antiga, que e cancelada
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_3', billing_status: 'active' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_1', '/subscriptions/sub_ativa']);
    const corpo = asaas.mock.calls.filter((c) => c[0] === 'POST' && c[1] === '/subscriptions').pop()[2];
    expect(corpo.value).toBe(169);
    expect(corpo.nextDueDate >= '2026-12-29').toBe(true); // um ciclo a frente do pagamento (29/11), nunca no passado
    expect(m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1')).toMatchObject({ status: 'aplicada', motivo: 'pago_tardio' });
    expect(m.audit.some((a) => a.action === 'plano_pendente.pagamento_tardio')).toBe(true);
    // a pendencia mais nova segue valendo
    expect(pendentes(m)[0]).toMatchObject({ plano: 'expansao' });
  });

  test('pagamento tardio com a assinatura da pendencia ainda VIVA: e adotada como a da loja (nada e recriado)', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ falhar: { 'DELETE /subscriptions/sub_1': 'Asaas error 500' } });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' }); // encerrar a sub_1 falha: segue viva
    expect(m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1').subscription_ended_at).toBeNull();

    const wh = await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    expect(wh.body.plan_change_applied).toBe('negocio');
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
    expect(feito.ordem.filter((o) => o === 'POST /subscriptions')).toHaveLength(2); // so as duas dos Pix
  });

  test('Pix substituido que venceu: OVERDUE dele tambem nao vira atraso', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_pix_1', subscription: 'sub_1', status: 'OVERDUE', paymentDate: null }));
    expect(wh.body.pending_change_closed).toBe(true);
    expect(m.company.billing_status).toBe('active');
  });
});

describe('cupom', () => {
  test('reserva ao gerar o Pix; se a pendencia vence, o uso volta uma vez so', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    expect(res.status).toBe(201);
    expect(m.codes.UNICO50.uses).toBe(1);
    expect(pendentes(m)[0]).toMatchObject({ coupon_id: 'ac-1', coupon_reservado: true });
    expect(m.resgates).toHaveLength(0); // resgate so com o pagamento

    await webhook('PAYMENT_OVERDUE', pagamento({ status: 'OVERDUE', paymentDate: null }));
    expect(m.codes.UNICO50.uses).toBe(0);
    await webhook('PAYMENT_OVERDUE', pagamento({ status: 'OVERDUE', paymentDate: null }));
    expect(m.codes.UNICO50.uses).toBe(0); // nunca negativo nem duplicado
  });

  test('cupom de uso unico no segundo Pix da mesma loja: libera o da pendencia velha e reserva de novo', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    expect(res.status).toBe(201);
    expect(m.codes.UNICO50.uses).toBe(1);
    expect(pendentes(m)).toHaveLength(1);
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
  });

  test('pago: resgate gravado so agora, um so, uso continua reservado', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    await webhook('PAYMENT_RECEIVED', pagamento({ value: 84.5 }));
    await webhook('PAYMENT_RECEIVED', pagamento({ value: 84.5 }));
    expect(m.resgates).toHaveLength(1);
    expect(m.resgates[0][3]).toBe('UNICO50');
    expect(m.codes.UNICO50.uses).toBe(1);
  });

  test('pagamento tardio com o uso do cupom ja devolvido: reserva de novo, sem duplicar', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    await webhook('PAYMENT_OVERDUE', pagamento({ status: 'OVERDUE', paymentDate: null }));
    expect(m.codes.UNICO50.uses).toBe(0);
    await webhook('PAYMENT_RECEIVED', pagamento({ value: 84.5 }));
    expect(m.codes.UNICO50.uses).toBe(1);
    expect(m.resgates).toHaveLength(1);
  });

  test('desconto de varios meses: so a confirmacao perde o da antiga e comeca o da nova', async () => {
    const m = mundo({ codes: { NEGOCIO50: cupom({
      id: 'ac-3m', code: 'NEGOCIO50', plan: 'negocio', restrict_to_plan: true,
      discount_pct: 0, discount_value: 50, discount_months: 3, max_uses: 10,
    }) } });
    asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'NEGOCIO50' });
    expect(res.status).toBe(201);
    expect(m.descontos).toHaveLength(0);
    expect(m.perdas).toHaveLength(0);

    await webhook('PAYMENT_RECEIVED', pagamento({ value: 119 }));
    expect(m.perdas).toEqual([[cid, 'plan_change']]);
    expect(m.descontos).toHaveLength(1);
    expect(m.descontos[0].slice(0, 6)).toEqual([cid, 'u1', 'ac-3m', 'NEGOCIO50', 'sub_1', 'PIX']);
    // a perda vem ANTES do inicio do desconto novo
    const ordem = m.calls.map((c) => c.sql);
    const iPerda = ordem.findIndex((q) => q.includes("SET status = 'lost'"));
    const iNovo = ordem.findIndex((q) => q.includes('INSERT INTO subscription_discounts'));
    expect(iPerda).toBeGreaterThan(-1);
    expect(iNovo).toBeGreaterThan(iPerda);
  });

  test('dias gratis no Pix: nao ha o que pagar, a troca vale ja e a antiga so sai depois da nova', async () => {
    const m = mundo({ codes: { INDICA30: cupom({ id: 'ac-30', code: 'INDICA30', discount_pct: 0, trial_days: 30, max_uses: 10 }) } });
    const feito = asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'INDICA30' });
    expect(res.status).toBe(201);
    expect(res.body.pix_qr_code).toBeNull();
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'trial', asaas_subscription_id: 'sub_1' });
    expect(pendentes(m)).toHaveLength(0);
    expect(feito.ordem.indexOf('DELETE /subscriptions/sub_ativa')).toBeGreaterThan(feito.ordem.indexOf('POST /subscriptions'));
    expect(m.resgates).toHaveLength(1);
  });
});

describe('cartao', () => {
  test('aprovado: cria a nova, grava, e so depois cancela a antiga', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    expect(res.status).toBe(201);
    expect(res.body.confirmed).toBe(true);
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1', billing_status: 'active' });
    const iNova = feito.ordem.indexOf('POST /subscriptions');
    const iAntiga = feito.ordem.indexOf('DELETE /subscriptions/sub_ativa');
    expect(iNova).toBeGreaterThan(-1);
    expect(iAntiga).toBeGreaterThan(iNova);
    expect(m.pend.rows).toHaveLength(1);
    expect(m.pend.rows[0]).toMatchObject({ status: 'aplicada', motivo: 'troca_imediata', antiga_subscription_id: 'sub_ativa' });
    expect(m.pend.rows[0].antiga_cancelada_em).toBeTruthy();
  });

  test('aprovado e o cancelamento da antiga falha: a troca vale, fica a linha para o job e ele repete', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ falhar: { 'DELETE /subscriptions/sub_ativa': 'Asaas error 500' } });
    const res = await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    expect(res.status).toBe(201);
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
    expect(m.pend.rows).toHaveLength(1);
    expect(m.pend.rows[0]).toMatchObject({ status: 'aplicada', antiga_subscription_id: 'sub_ativa', tentativas: 1 });
    expect(m.pend.rows[0].antiga_cancelada_em).toBeNull();

    // a Asaas volta: o job cancela e marca
    asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 3600000) });
    expect(resumo.antigasCanceladas).toBe(1);
    expect(m.pend.rows[0].antiga_cancelada_em).toBeTruthy();
    expect(feito.deletes).toEqual([]);
  });

  test('em analise: a loja segue como estava; confirmar promove', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ cartao: 'PENDING' });
    const res = await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ confirmed: false, pending: true });
    expect(res.body.pending_change).toMatchObject({ plan: 'negocio', payment_id: 'pay_cartao', billing_type: 'CREDIT_CARD' });
    expect(m.company).toMatchObject({ plan: 'essencial', billing_status: 'active', asaas_subscription_id: 'sub_ativa' });
    expect(feito.deletes).toEqual([]);

    await webhook('PAYMENT_CONFIRMED', pagamento({ id: 'pay_cartao', subscription: null, billingType: 'CREDIT_CARD', status: 'CONFIRMED' }));
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
  });

  test('em analise e a assinatura nova falha: nada muda, a cobranca avulsa e desfeita e o cupom volta', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    const feito = asaasDeMentira({ cartao: 'PENDING', falhar: { 'POST /subscriptions': 'Asaas error 500' } });
    const res = await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok', access_code: 'UNICO50' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Nada mudou/);
    expect(m.company).toMatchObject({ plan: 'essencial', asaas_subscription_id: 'sub_ativa' });
    expect(feito.deletes).toEqual(['/payments/pay_cartao']);
    expect(m.codes.UNICO50.uses).toBe(0);
  });
});

describe('(d) erro da Asaas na troca nunca e ignorado', () => {
  test('criar a nova falha: nada muda, a antiga nao e tocada, a lojista ve a mensagem e o cupom volta', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    const feito = asaasDeMentira({ falhar: { 'POST /subscriptions': 'Cartao recusado pela Asaas' } });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Cartao recusado pela Asaas');
    expect(m.company).toMatchObject({ plan: 'essencial', billing_status: 'active', asaas_subscription_id: 'sub_ativa' });
    expect(feito.deletes).toEqual([]);
    expect(m.pend.rows).toHaveLength(0);
    expect(m.codes.UNICO50.uses).toBe(0);
  });

  test('o QR nao sai: a assinatura nova e encerrada, nada muda e a lojista ve a mensagem', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ falhar: { 'GET /payments/pay_pix_1/pixQrCode': 'timeout' } });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/Nada mudou na sua assinatura/);
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(m.company).toMatchObject({ plan: 'essencial', asaas_subscription_id: 'sub_ativa' });
    expect(pendentes(m)).toHaveLength(0);
  });

  test('o QR nao sai e a Asaas tambem recusa encerrar a nova: fica registrado para o job repetir', async () => {
    const m = mundo();
    asaasDeMentira({ falhar: { 'GET /payments/pay_pix_1/pixQrCode': 'timeout', 'DELETE /subscriptions/sub_1': 'Asaas error 500' } });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.status).toBe(502);
    expect(m.pend.rows).toHaveLength(1);
    expect(m.pend.rows[0]).toMatchObject({ status: 'expirada', asaas_subscription_id: 'sub_1', tentativas: 1 });
    const feito = asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 3600000) });
    expect(resumo.mortasEncerradas).toBe(1);
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
  });

  test('cupom que nao aplica no Pix: aborta, encerra a nova e nao cobra cheio', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    const feito = asaasDeMentira({ falhar: { 'PUT /payments/pay_pix_1': 'Asaas error 500' } });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    expect(res.status).toBe(502);
    expect(res.body.stage).toBe('coupon_apply');
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(m.codes.UNICO50.uses).toBe(0);
    expect(m.company.plan).toBe('essencial');
  });

  test('o cancelamento da antiga falha depois do pagamento: o plano novo vale e a falha fica registrada', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    asaasDeMentira({ falhar: { 'DELETE /subscriptions/sub_ativa': 'Asaas error 500' } });
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.status).toBe(200);
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
    expect(m.pend.rows[0]).toMatchObject({ status: 'aplicada', antiga_subscription_id: 'sub_ativa', tentativas: 1 });
    expect(m.pend.rows[0].ultimo_erro).toMatch(/500/);
    const feito = asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 3600000) });
    expect(resumo.antigasCanceladas).toBe(1);
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
  });

  test('o job nunca cancela a assinatura que a loja usa hoje', async () => {
    const m = mundo({ company: empresa({ asaas_subscription_id: 'sub_x' }) });
    m.pend.rows.push({
      id: 'pend-9', company_id: cid, status: 'aplicada', antiga_subscription_id: 'sub_x', antiga_cancelada_em: null,
      tentativas: 1, plano: 'negocio', ciclo: 'monthly', billing_type: 'PIX', asaas_subscription_id: 'sub_y',
    });
    const feito = asaasDeMentira();
    await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 3600000) });
    expect(feito.deletes).toEqual([]);
    expect(m.pend.rows[0].antiga_subscription_id).toBeNull();
  });
});

describe('job: pendencia que ficou sem evento', () => {
  const velha = (extra = {}) => ({
    id: 'pend-1', company_id: cid, status: 'pendente', plano: 'negocio', ciclo: 'monthly', billing_type: 'PIX',
    asaas_subscription_id: 'sub_1', asaas_payment_id: 'pay_pix_1', antiga_subscription_id: 'sub_ativa',
    expira_em: '2026-11-20T00:00:00.000Z', coupon_id: null, coupon_reservado: false, dados: {},
    subscription_ended_at: null, tentativas: 0, ...extra,
  });

  test('passou do prazo e a Asaas diz que nao foi paga: expira e encerra a assinatura', async () => {
    const m = mundo();
    m.pend.rows.push(velha());
    const feito = asaasDeMentira();
    asaas.mockImplementation(async (method, path) => {
      if (method === 'GET' && path === '/payments/pay_pix_1') return { id: 'pay_pix_1', status: 'OVERDUE' };
      if (method === 'DELETE') { feito.deletes.push(path); return {}; }
      throw new Error('inesperado ' + method + path);
    });
    const resumo = await planoPendente.manutencao({ agora: new Date('2026-11-29T12:00:00Z') });
    expect(resumo.expiradas).toBe(1);
    expect(m.pend.rows[0].status).toBe('expirada');
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(m.company.plan).toBe('essencial');
  });

  test('a Asaas diz que FOI paga e o webhook nao aplicou: o job promove de verdade (plano, assinatura, status)', async () => {
    const m = mundo();
    m.pend.rows.push(velha());
    const feito = asaasDeMentira();
    asaas.mockImplementation(async (method, path) => {
      if (method === 'GET' && path === '/payments/pay_pix_1') return { id: 'pay_pix_1', status: 'RECEIVED', confirmedDate: '2026-11-29', subscription: 'sub_1' };
      if (method === 'GET' && path === '/subscriptions/sub_1') return { id: 'sub_1', status: 'ACTIVE', nextDueDate: '2026-12-30' };
      if (method === 'GET' && path.startsWith('/subscriptions/sub_1/payments')) return { data: [] };
      if (method === 'DELETE') { feito.deletes.push(path); return {}; }
      throw new Error('inesperado ' + method + path);
    });
    const resumo = await planoPendente.manutencao({ agora: new Date('2026-11-29T12:00:00Z') });
    expect(resumo.promovidasPeloJob).toBe(1);
    expect(m.pend.rows[0].status).toBe('aplicada');
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1', billing_status: 'active', last_payment_date: '2026-11-29' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
  });

  test('a Asaas nao responde: tenta de novo na proxima volta, nada expira', async () => {
    const m = mundo();
    m.pend.rows.push(velha());
    asaas.mockRejectedValue(new Error('Asaas error 503'));
    const resumo = await planoPendente.manutencao({ agora: new Date('2026-11-29T12:00:00Z') });
    expect(resumo.falhas).toBe(1);
    expect(m.pend.rows[0].status).toBe('pendente');
  });

  test('dentro do prazo: nao mexe', async () => {
    const m = mundo();
    m.pend.rows.push(velha({ expira_em: '2026-11-30T00:00:00.000Z' }));
    asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date('2026-11-29T12:00:00Z') });
    expect(resumo.expiradas).toBe(0);
    expect(m.pend.rows[0].status).toBe('pendente');
  });
});

describe('mesma loja clicando duas vezes', () => {
  test('o indice de uma pendente por loja desempata: a perdedora tenta de novo e fica a mais recente', async () => {
    const chamadas = [];
    let inserts = 0;
    const fakeDb = {
      query: jest.fn(async (sql) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        chamadas.push(s);
        if (s.startsWith("UPDATE plano_pendencias SET status = 'substituida'")) {
          return { rows: inserts === 0 ? [] : [{ id: 'da-outra-chamada', status: 'substituida' }] };
        }
        if (s.startsWith('INSERT INTO plano_pendencias')) {
          inserts += 1;
          if (inserts === 1) throw Object.assign(new Error('duplicate key'), { code: '23505' });
          return { rows: [{ id: 'minha', status: 'pendente' }] };
        }
        return { rows: [] };
      }),
    };
    const r = await planoPendente.criarPendencia({
      companyId: cid, plano: 'negocio', ciclo: 'monthly', billingType: 'PIX', subscriptionId: 'sub_9',
      expiraEm: new Date(), dados: {},
    }, { db: fakeDb });
    expect(r.nova.id).toBe('minha');
    expect(r.substituidas.map((x) => x.id)).toEqual(['da-outra-chamada']);
  });

  test('perde sempre o desempate: erro com as substituidas para quem chamou encerrar', async () => {
    const fakeDb = {
      query: jest.fn(async (sql) => {
        if (/INSERT INTO plano_pendencias/.test(sql)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
        return { rows: [] };
      }),
    };
    await expect(planoPendente.criarPendencia({
      companyId: cid, plano: 'negocio', ciclo: 'monthly', billingType: 'PIX', subscriptionId: 'sub_9', expiraEm: new Date(),
    }, { db: fakeDb })).rejects.toMatchObject({ substituidas: [] });
  });
});

describe('migration 482 pendente', () => {
  test('sem a tabela: 503 antes de tocar a Asaas e a loja intacta', async () => {
    const m = mundo();
    asaasDeMentira();
    const base = db.query.getMockImplementation();
    db.query.mockImplementation(async (sql, params) => {
      if (String(sql).includes('SELECT 1 FROM plano_pendencias LIMIT 0')) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      return base(sql, params);
    });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('MIGRATION_PENDING');
    expect(asaas).not.toHaveBeenCalled();
    expect(m.company.plan).toBe('essencial');
  });
});

// ============================================================
// Rodada de correcao da revisao adversaria (itens 1 a 10)
// ============================================================
describe('revisao: item 1 — promocao que falha se recupera', () => {
  test('o job promove a pendencia paga na Asaas que o webhook nao aplicou', async () => {
    const m = mundo({ company: empresa({ billing_status: 'trial', last_payment_date: null }) });
    const feito = asaasDeMentira({ pagamentos: { pay_pix_1: { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' } } });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    m.pend.rows[0].created_at = '2026-11-01T00:00:00.000Z';
    const resumo = await planoPendente.manutencao({ agora: new Date() });
    expect(resumo.promovidasPeloJob).toBe(1);
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'active', asaas_subscription_id: 'sub_1' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
  });
});

describe('revisao: itens 2 e 8 — loja em atraso que paga a troca nao volta a overdue', () => {
  const velha = { id: 'pay_velha', status: 'OVERDUE', subscription: 'sub_ativa', dueDate: '2026-10-20' };

  test('a vencida da assinatura ANTIGA nao conta; next_billing_date nao recebe a data vencida', async () => {
    const m = mundo({ company: empresa({ billing_status: 'overdue', next_billing_date: '2026-10-20' }) });
    asaasDeMentira({ vencidas: [velha] });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.overdue_remaining).toBeUndefined();
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'active', next_billing_date: '2026-12-30' });
  });

  test('vencida de pendencia/assinatura morta tambem nao conta', async () => {
    const m = mundo({ company: empresa({ billing_status: 'overdue', next_billing_date: '2026-10-20' }) });
    asaasDeMentira({ vencidas: [{ id: 'pay_pix_1', status: 'OVERDUE', subscription: 'sub_1', dueDate: '2026-11-25' }] });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' }); // sub_1 morre
    const wh = await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_2', subscription: 'sub_2' }));
    expect(wh.body.overdue_remaining).toBeUndefined();
    expect(m.company.billing_status).toBe('active');
  });

  test('uma vencida que NAO e da antiga nem de pendencia morta continua contando', async () => {
    const m = mundo({ company: empresa({ billing_status: 'overdue', next_billing_date: '2026-10-20' }) });
    asaasDeMentira({ vencidas: [{ id: 'pay_outra', status: 'OVERDUE', subscription: 'sub_de_outra', dueDate: '2026-10-10' }] });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.overdue_remaining).toBe(1);
    expect(m.company.billing_status).toBe('overdue');
  });

  test('o OVERDUE da assinatura antiga (cancelamento ainda na fila) nao atrasa a loja', async () => {
    const m = mundo();
    asaasDeMentira({ falhar: { 'DELETE /subscriptions/sub_ativa': 'Asaas error 500' } });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_RECEIVED', pagamento());
    expect(m.company.asaas_subscription_id).toBe('sub_1');
    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_antiga', subscription: 'sub_ativa', status: 'OVERDUE', paymentDate: null }));
    expect(wh.body.old_subscription_ignored).toBe(true);
    expect(m.company.billing_status).toBe('active');
  });

  test('quando o job cancela a antiga, a loja que estava em atraso por causa dela volta a active', async () => {
    const m = mundo({ company: empresa({ billing_status: 'overdue' }) });
    m.pend.rows.push({
      id: 'pend-9', company_id: cid, status: 'aplicada', antiga_subscription_id: 'sub_ativa', antiga_cancelada_em: null,
      plano: 'negocio', ciclo: 'monthly', billing_type: 'PIX', asaas_subscription_id: 'sub_1', tentativas: 1, dados: {},
    });
    m.company.asaas_subscription_id = 'sub_1';
    m.pend.espelho = [{ status: 'OVERDUE', asaas_subscription_id: 'sub_ativa', asaas_payment_id: 'pay_antiga' }];
    asaasDeMentira();
    await planoPendente.manutencao({ agora: new Date() });
    expect(m.company.billing_status).toBe('active');
  });
});

describe('revisao: item 3 — pagamento tardio', () => {
  test('antes de substituir, confere a cobranca: paga = promove, a assinatura dela nao e apagada', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ pagamentos: { pay_pix_1: { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' } } });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const res = await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.body.already_paid).toBe(true);
    expect(m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1')).toMatchObject({ status: 'aplicada' });
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
    expect(feito.deletes).not.toContain('/subscriptions/sub_1');
  });

  test('tardio nunca sobrescreve uma troca mais nova ja aplicada', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_2', subscription: 'sub_2', value: 269 }));
    expect(m.company.plan).toBe('expansao');
    const recorrencias = feito.ordem.filter((o) => o === 'POST /subscriptions').length;

    const wh = await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    expect(wh.status).toBe(200);
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
    expect(m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1')).toMatchObject({ status: 'aplicada', motivo: 'pago_tardio_sobreposto' });
    expect(feito.ordem.filter((o) => o === 'POST /subscriptions')).toHaveLength(recorrencias); // nada recriado
  });

  test('assinatura apagada e a Asaas recusa recriar: fica em estado que o job repete, com aviso no sino da equipe', async () => {
    const m = mundo();
    const notificar = jest.spyOn(require('../../src/services/appNotifications'), 'notifyCompany').mockResolvedValue(null);
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    // a recriacao falha (a Asaas recusa so o POST seguinte)
    const base = asaas.getMockImplementation();
    let recusar = true;
    asaas.mockImplementation(async (method, path, body) => {
      if (recusar && method === 'POST' && path === '/subscriptions') throw new Error('Asaas error 500');
      return base(method, path, body);
    });
    const wh = await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    expect(wh.status).toBe(200);
    expect(m.company.plan).toBe('negocio');
    const linha = m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1');
    expect(linha).toMatchObject({ status: 'aplicada', recriar_pendente: true });
    expect(notificar).toHaveBeenCalled();

    recusar = false;
    const resumo = await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 3600000) });
    expect(resumo.recorrenciasRecriadas).toBe(1);
    expect(linha.recriar_pendente).toBe(false);
    expect(m.company.asaas_subscription_id).toMatch(/^sub_\d+$/);
    expect(m.company.asaas_subscription_id).not.toBe('sub_ativa');
  });

  test('acessos escolhidos nao se perdem: o tardio devolve a escolha da propria troca', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', extra_seats: 2 });
    expect(m.company.pending_extra_seats).toBe(2);
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' }); // sem escolha: a velha e limpa
    expect(m.company.pending_extra_seats).toBeNull();

    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    expect(m.company.pending_extra_seats).toBe(2);
    expect(m.company.pending_extra_seats_payment_id).toBe('pay_pix_1');
  });
});

describe('revisao: item 4 — repeticao com espera, alerta e "ja cancelada" so por 404', () => {
  test('so o status 404 vale como assinatura ja cancelada; texto "removida" num erro 500 nao', async () => {
    mundo();
    const e404 = Object.assign(new Error('qualquer texto'), { asaasStatus: 404 });
    const e500 = Object.assign(new Error('Assinatura removida do sistema'), { asaasStatus: 500 });
    expect(planoPendente.jaNaoExiste(e404)).toBe(true);
    expect(planoPendente.jaNaoExiste(e500)).toBe(false);
    expect(planoPendente.jaNaoExiste(new Error('Asaas error 404'))).toBe(false);
    asaas.mockRejectedValue(e500);
    expect(await planoPendente.cancelarNaAsaas('sub_x', { companyId: cid })).toMatchObject({ ok: false });
    asaas.mockRejectedValue(e404);
    expect(await planoPendente.cancelarNaAsaas('sub_x', { companyId: cid })).toMatchObject({ ok: true, jaNaoExistia: true });
  });

  test('sem teto: segue tentando com espera crescente (ate 1 dia) e alerta a partir da 5a falha', async () => {
    const m = mundo({ company: empresa({ asaas_subscription_id: 'sub_1' }) });
    const notificar = jest.spyOn(require('../../src/services/appNotifications'), 'notifyCompany').mockResolvedValue(null);
    m.pend.rows.push({
      id: 'pend-9', company_id: cid, status: 'aplicada', antiga_subscription_id: 'sub_ativa', antiga_cancelada_em: null,
      plano: 'negocio', ciclo: 'monthly', billing_type: 'PIX', asaas_subscription_id: 'sub_1', tentativas: 48, dados: {},
    });
    asaas.mockRejectedValue(Object.assign(new Error('Asaas error 500'), { asaasStatus: 500 }));
    let agora = Date.now();
    for (let i = 0; i < 6; i += 1) {
      const antes = asaas.mock.calls.length;
      await planoPendente.manutencao({ agora: new Date(agora) });
      expect(asaas.mock.calls.length).toBeGreaterThan(antes); // acima de 48 tentativas ainda tenta
      const espera = new Date(m.pend.rows[0].proxima_tentativa_em).getTime() - Date.now();
      expect(espera).toBeLessThanOrEqual(24 * 3600000 + 1000);
      // antes da hora marcada, nao insiste
      const chamadas = asaas.mock.calls.length;
      await planoPendente.manutencao({ agora: new Date(Date.now() + 60000) });
      expect(asaas.mock.calls.length).toBe(chamadas);
      agora = new Date(m.pend.rows[0].proxima_tentativa_em).getTime() + 1000;
    }
    expect(m.pend.rows[0].tentativas).toBe(54);
    expect(notificar).toHaveBeenCalled();
  });
});

describe('revisao: item 5 — cartao em analise', () => {
  test('substituir um cartao pendente (nao em analise de risco) apaga a cobranca avulsa e encerra a assinatura', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ cartao: 'PENDING' });
    await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    expect(feito.deletes).toEqual(expect.arrayContaining(['/payments/pay_cartao', '/subscriptions/sub_1']));
    expect(m.pend.rows.find((r) => r.billing_type === 'CREDIT_CARD')).toMatchObject({ status: 'substituida' });
  });

  test('AWAITING_RISK_ANALYSIS: o job nao expira, a substituicao nao cancela, e aprovado depois vira pagamento tardio (assinatura viva adotada)', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ cartao: 'PENDING', pagamentos: { pay_cartao: { id: 'pay_cartao', status: 'AWAITING_RISK_ANALYSIS' } } });
    await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    const cartao = m.pend.rows[0];
    cartao.created_at = '2026-11-01T00:00:00.000Z';
    cartao.expira_em = '2026-11-02T00:00:00.000Z';
    const r1 = await planoPendente.manutencao({ agora: new Date() });
    expect(r1.expiradas).toBe(0);
    expect(cartao.status).toBe('pendente');

    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    expect(cartao.status).toBe('substituida');
    expect(feito.deletes).not.toContain('/payments/pay_cartao');
    expect(feito.deletes).not.toContain('/subscriptions/sub_1');
    expect(cartao.subscription_ended_at).toBeNull();

    const wh = await webhook('PAYMENT_CONFIRMED', pagamento({ id: 'pay_cartao', subscription: null, billingType: 'CREDIT_CARD', status: 'CONFIRMED' }));
    expect(wh.body.plan_change_applied).toBe('negocio');
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
  });
});

describe('revisao: item 6 — excecao depois de criar a assinatura nova', () => {
  test('Pix com dias gratis: o banco falha ao gravar a empresa e a assinatura nova e encerrada', async () => {
    const m = mundo({ codes: { INDICA30: cupom({ id: 'ac-30', code: 'INDICA30', discount_pct: 0, trial_days: 30, max_uses: 10 }) } });
    m.falharEmpresa = true;
    const feito = asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'INDICA30' });
    expect(res.status).toBe(500);
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(m.codes.INDICA30.uses).toBe(0);
  });

  test('cartao ja capturado e o banco falha: grava a pendencia, nao devolve erro e NAO recaptura', async () => {
    const m = mundo();
    m.falharEmpresa = true;
    const feito = asaasDeMentira();
    const res = await subscribe({ plan: 'negocio', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ confirmed: false, pending: true });
    expect(res.body.pending_change).toMatchObject({ plan: 'negocio', payment_id: 'pay_cartao' });
    expect(feito.ordem.filter((o) => o === 'POST /payments')).toHaveLength(1);
    expect(feito.deletes).toEqual([]);
    expect(pendentes(m)).toHaveLength(1);

    m.falharEmpresa = false;
    await webhook('PAYMENT_CONFIRMED', pagamento({ id: 'pay_cartao', subscription: null, billingType: 'CREDIT_CARD', status: 'CONFIRMED' }));
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
  });
});

describe('revisao: item 7 — cartao aprovado, dias gratis e /cancel encerram o Pix pendente', () => {
  test('cartao aprovado', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' });
    expect(pendentes(m)).toHaveLength(0);
    expect(m.pend.rows.find((r) => r.billing_type === 'PIX')).toMatchObject({ status: 'expirada', motivo: 'trocada' });
    expect(feito.deletes).toContain('/subscriptions/sub_1');
    expect(m.company.plan).toBe('expansao');
  });

  test('dias gratis', async () => {
    const m = mundo({ codes: { INDICA30: cupom({ id: 'ac-30', code: 'INDICA30', discount_pct: 0, trial_days: 30, max_uses: 10 }) } });
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly', access_code: 'INDICA30' });
    expect(pendentes(m)).toHaveLength(0);
    expect(feito.deletes).toContain('/subscriptions/sub_1');
  });

  test('/cancel', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    const res = await request(app).post(`/api/v1/companies/${cid}/billing/cancel`).set(auth);
    expect(res.status).toBe(200);
    expect(pendentes(m)).toHaveLength(0);
    expect(feito.deletes).toEqual(expect.arrayContaining(['/subscriptions/sub_ativa', '/subscriptions/sub_1']));
  });

  test('com a checagem do item 3: se o Pix ja estava pago, promove em vez de encerrar', async () => {
    const m = mundo();
    asaasDeMentira({ pagamentos: { pay_pix_1: { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' } } });
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await request(app).post(`/api/v1/companies/${cid}/billing/cancel`).set(auth);
    expect(m.pend.rows[0]).toMatchObject({ status: 'aplicada', motivo: 'pago' });
  });
});

describe('revisao: item 9 — data do pagamento', () => {
  test('so paymentDate grava last_payment_date (como no main); o fallback da confirmacao nao vale no webhook', async () => {
    const m = mundo({ company: empresa({ billing_status: 'trial', last_payment_date: null }) });
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_CONFIRMED', pagamento({ status: 'CONFIRMED', paymentDate: null, confirmedDate: '2026-11-28' }));
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'active', last_payment_date: null });
  });
});

describe('revisao: QR vazio e cupom da pendente anterior', () => {
  test('QR vazio na 1a leitura: tenta 3 vezes antes do 502', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ qrVazioVezes: 2 });
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(res.status).toBe(201);
    expect(feito.ordem.filter((o) => o.endsWith('/pixQrCode'))).toHaveLength(3);
    expect(pendentes(m)).toHaveLength(1);

    const m2 = mundo();
    const f2 = asaasDeMentira({ qrVazioVezes: 99 });
    const r2 = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' });
    expect(r2.status).toBe(502);
    expect(f2.ordem.filter((o) => o.endsWith('/pixQrCode'))).toHaveLength(3);
    expect(f2.deletes).toEqual(['/subscriptions/sub_1']);
    expect(pendentes(m2)).toHaveLength(0);
  });

  test('o cupom da pendente anterior volta a ficar reservado se a troca nova nao andar', async () => {
    const m = mundo({ codes: { UNICO50: cupom() } });
    asaasDeMentira();
    await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'UNICO50' });
    expect(m.codes.UNICO50.uses).toBe(1);
    const res = await subscribe({ plan: 'negocio', billing_type: 'PIX', cycle: 'monthly', access_code: 'NAO_EXISTE' });
    expect(res.status).toBe(400);
    expect(pendentes(m)[0]).toMatchObject({ coupon_reservado: true });
    expect(m.codes.UNICO50.uses).toBe(1);
  });
});

// ============================================================
// 2a revisao (itens 1 a 7)
// ============================================================
const TROCA_CARTAO = { plan: 'expansao', billing_type: 'CREDIT_CARD', cycle: 'monthly', credit_card_token: 'tok' };
const PIX_NEGOCIO = { plan: 'negocio', billing_type: 'PIX', cycle: 'monthly' };
const INDICA30 = () => ({ INDICA30: cupom({ id: 'ac-30', code: 'INDICA30', discount_pct: 0, trial_days: 30, max_uses: 10 }) });
// Intercepta uma chamada da Asaas: roda `antes` uma vez e segue.
function noMeio(casa, antes) {
  const base = asaas.getMockImplementation();
  let feito = false;
  asaas.mockImplementation(async (method, path, body) => {
    if (!feito && casa(method, path, body)) { feito = true; await antes(); }
    return base(method, path, body);
  });
}
const doCartao = (extra) => pagamento({ id: 'pay_cartao', subscription: null, billingType: 'CREDIT_CARD', status: 'CONFIRMED', paymentDate: null, confirmedDate: '2026-11-29', ...extra });

describe('2a revisao, item 1 — troca imediata com a loja em atraso', () => {
  const velha = { id: 'pay_velha', status: 'OVERDUE', subscription: 'sub_ativa', dueDate: '2026-10-20' };
  const emAtraso = () => empresa({ billing_status: 'overdue', next_billing_date: '2026-10-20', is_primary: true });

  test('cartao: PAYMENT_CONFIRMED entre a gravacao e o DELETE da antiga nao volta a overdue nem grava data vencida', async () => {
    const m = mundo({ company: emAtraso() });
    asaasDeMentira({ vencidas: [velha] });
    let noDelete = null;
    noMeio((met, p) => met === 'DELETE' && p === '/subscriptions/sub_ativa', async () => {
      noDelete = { linha: { ...m.pend.rows[0] }, wh: await webhook('PAYMENT_CONFIRMED', doCartao()), loja: null };
      noDelete.loja = { ...m.company };
    });
    const res = await subscribe(TROCA_CARTAO);
    expect(res.status).toBe(201);
    // a linha ja existia ANTES do DELETE, com a antiga, e so depois foi carimbada
    expect(noDelete.linha).toMatchObject({ status: 'aplicada', motivo: 'troca_imediata', antiga_subscription_id: 'sub_ativa', antiga_cancelada_em: null });
    expect(noDelete.wh.body).toMatchObject({ status: 'active' });
    expect(noDelete.wh.body.overdue_remaining).toBeUndefined();
    expect(noDelete.loja).toMatchObject({ billing_status: 'active', next_billing_date: '2026-12-30' });
    expect(m.company).toMatchObject({ plan: 'expansao', billing_status: 'active', asaas_subscription_id: 'sub_1' });
    expect(m.pend.rows[0].antiga_cancelada_em).toBeTruthy();
  });

  test('cartao: PAYMENT_CONFIRMED entre a captura e a gravacao (antes da linha): o estado final e o da troca', async () => {
    const m = mundo({ company: emAtraso() });
    asaasDeMentira({ vencidas: [velha] });
    m.pend.espelho = [{ status: 'OVERDUE', asaas_subscription_id: 'sub_ativa', asaas_payment_id: 'pay_velha' }];
    noMeio((met, p) => met === 'POST' && p === '/subscriptions', async () => {
      await webhook('PAYMENT_CONFIRMED', doCartao());
      expect(m.company.billing_status).toBe('overdue'); // ainda e a assinatura antiga
    });
    await subscribe(TROCA_CARTAO);
    expect(m.company).toMatchObject({ plan: 'expansao', billing_status: 'active' });
    expect(m.company.next_billing_date > '2026-11-29').toBe(true);
    expect(m.pend.filhasRecompostas).toBe(1); // o atraso propagado as filiais sai
  });

  test('cartao: o webhook que escreve atraso por ultimo e recomposto depois do cancelamento', async () => {
    const m = mundo({ company: emAtraso() });
    asaasDeMentira({ vencidas: [velha] });
    m.pend.espelho = [{ status: 'OVERDUE', asaas_subscription_id: 'sub_ativa', asaas_payment_id: 'pay_velha' }];
    // um webhook que leu a loja antes da troca e gravou depois
    noMeio((met, p) => met === 'DELETE' && p === '/subscriptions/sub_ativa', async () => {
      Object.assign(m.company, { billing_status: 'overdue', next_billing_date: '2026-10-20' });
    });
    await subscribe(TROCA_CARTAO);
    expect(m.company.billing_status).toBe('active');
    expect(m.company.next_billing_date > '2026-11-29').toBe(true);
  });

  test('cartao: o OVERDUE da antiga que chega no meio e ignorado; DELETE recusado fica na fila', async () => {
    const m = mundo({ company: emAtraso() });
    asaasDeMentira({ vencidas: [velha], falhar: { 'DELETE /subscriptions/sub_ativa': 'Asaas error 500' } });
    await subscribe(TROCA_CARTAO);
    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_velha2', subscription: 'sub_ativa', status: 'OVERDUE', paymentDate: null }));
    expect(wh.body.old_subscription_ignored).toBe(true);
    expect(m.company.billing_status).toBe('active');
    expect(m.pend.rows[0]).toMatchObject({ antiga_subscription_id: 'sub_ativa', antiga_cancelada_em: null, tentativas: 1 });
  });

  test.each([['PIX', {}], ['CREDIT_CARD', { credit_card_token: 'tok' }]])('dias gratis (%s): a linha nasce antes do DELETE e o status recomposto e trial', async (tipo, extra) => {
    const m = mundo({ company: emAtraso(), codes: INDICA30() });
    asaasDeMentira({ vencidas: [velha] });
    m.pend.espelho = [{ status: 'OVERDUE', asaas_subscription_id: 'sub_ativa', asaas_payment_id: 'pay_velha' }];
    let linha = null;
    noMeio((met, p) => met === 'DELETE' && p === '/subscriptions/sub_ativa', async () => {
      linha = { ...m.pend.rows[0] };
      Object.assign(m.company, { billing_status: 'overdue', next_billing_date: '2026-10-20' });
    });
    const res = await subscribe({ plan: 'negocio', billing_type: tipo, cycle: 'monthly', access_code: 'INDICA30', ...extra });
    expect(res.status).toBe(201);
    expect(linha).toMatchObject({ status: 'aplicada', motivo: 'troca_imediata', antiga_subscription_id: 'sub_ativa', billing_type: tipo });
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'trial', asaas_subscription_id: 'sub_1' });
    expect(m.company.next_billing_date > '2026-11-29').toBe(true);
  });

  test('loja sem assinatura antiga: a linha existe assim mesmo (a guarda precisa dela) e nada e cancelado', async () => {
    const m = mundo({ company: empresa({ asaas_subscription_id: null, billing_status: 'trial' }) });
    const feito = asaasDeMentira();
    await subscribe(TROCA_CARTAO);
    expect(m.pend.rows).toHaveLength(1);
    expect(m.pend.rows[0]).toMatchObject({ status: 'aplicada', motivo: 'troca_imediata', antiga_subscription_id: null, asaas_payment_id: 'pay_cartao' });
    expect(feito.deletes).toEqual([]);
  });

  test('cartao capturado e a assinatura nova falha: plano vale, com linha, sem cancelar a atual; Pix mais velho encerrado', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    noMeio((met, p) => met === 'POST' && p === '/subscriptions', async () => { throw new Error('Asaas error 500'); });
    const res = await subscribe(TROCA_CARTAO);
    expect(res.status).toBe(201);
    expect(m.company).toMatchObject({ plan: 'expansao', billing_status: 'active', asaas_subscription_id: 'sub_ativa' });
    expect(m.pend.rows.find((r) => r.motivo === 'troca_imediata')).toMatchObject({ asaas_subscription_id: 'sub_ativa', antiga_subscription_id: null });
    expect(pendentes(m)).toHaveLength(0);
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
  });

  test('cartao capturado, assinatura nova falha E o banco falha: PAGAMENTO_RECEBIDO, nunca um erro que convide a pagar de novo', async () => {
    const m = mundo();
    m.falharEmpresa = true;
    asaasDeMentira({ falhar: { 'POST /subscriptions': 'Asaas error 500' } });
    const res = await subscribe(TROCA_CARTAO);
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('PAGAMENTO_RECEBIDO');
  });

  test('a antiga cancelada e a que a loja tinha NO INSTANTE da troca, nao a lida no comeco', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    noMeio((met, p) => met === 'POST' && p === '/subscriptions', async () => { m.company.asaas_subscription_id = 'sub_do_webhook'; });
    await subscribe(TROCA_CARTAO);
    expect(feito.deletes).toEqual(['/subscriptions/sub_do_webhook']);
  });
});

describe('2a revisao, item 2 — sobreposto nao deixa segunda recorrencia viva', () => {
  test('cartao em analise aprovado depois de um Pix mais novo pago: a assinatura do cartao e cancelada', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ cartao: 'PENDING', pagamentos: { pay_cartao: { id: 'pay_cartao', status: 'AWAITING_RISK_ANALYSIS' } } });
    await subscribe({ ...TROCA_CARTAO, plan: 'negocio' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_2', subscription: 'sub_2' }));
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
    expect(feito.deletes).not.toContain('/subscriptions/sub_1');

    const wh = await webhook('PAYMENT_CONFIRMED', doCartao());
    expect(wh.status).toBe(200);
    expect(wh.body.plan_change_applied).toBeUndefined();
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
    expect(feito.deletes).toContain('/subscriptions/sub_1');
    expect(feito.deletes).not.toContain('/subscriptions/sub_2');
    expect(m.pend.rows.find((r) => r.billing_type === 'CREDIT_CARD')).toMatchObject({ motivo: 'pago_tardio_sobreposto', antiga_subscription_id: 'sub_1' });
    expect(m.pend.rows.find((r) => r.billing_type === 'CREDIT_CARD').antiga_cancelada_em).toBeTruthy();
  });

  test('Pix morto com DELETE falho, pago depois de um mais novo: cancela com repeticao pela fila do job', async () => {
    const m = mundo();
    asaasDeMentira({ falhar: { 'DELETE /subscriptions/sub_1': 'Asaas error 500' } });
    await subscribe(PIX_NEGOCIO);
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_2', subscription: 'sub_2' }));
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    const linha = m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1');
    expect(linha).toMatchObject({ motivo: 'pago_tardio_sobreposto', antiga_subscription_id: 'sub_1', antiga_cancelada_em: null });
    // a vencida dela nao atrasa a loja enquanto isso
    const od = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_dez', subscription: 'sub_1', status: 'OVERDUE', paymentDate: null }));
    expect(od.body.old_subscription_ignored).toBe(true);

    const feito = asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 86400000) });
    expect(resumo.antigasCanceladas).toBe(1);
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
    expect(linha.antiga_cancelada_em).toBeTruthy();
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
  });
});

describe('2a revisao, item 3 — Pix pago com webhook atrasado x troca imediata', () => {
  const paga = { pay_pix_1: { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' } };

  test.each([
    ['cartao', TROCA_CARTAO, {}],
    ['Pix', { plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' }, {}],
    ['dias gratis no Pix', { plan: 'expansao', billing_type: 'PIX', cycle: 'monthly', access_code: 'INDICA30' }, INDICA30()],
    ['dias gratis no cartao', { ...TROCA_CARTAO, access_code: 'INDICA30' }, INDICA30()],
  ])('%s: confere a pendente antes, promove e responde isso, sem cobrar nem criar nada', async (_n, corpo, codes) => {
    const m = mundo({ codes });
    const feito = asaasDeMentira({ pagamentos: {} });
    await subscribe(PIX_NEGOCIO);
    const base = asaas.getMockImplementation();
    asaas.mockImplementation(async (met, p, b) => (met === 'GET' && p === '/payments/pay_pix_1' ? paga.pay_pix_1 : base(met, p, b)));
    const posts = feito.ordem.filter((o) => o.startsWith('POST')).length;

    const res = await subscribe(corpo);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ already_paid: true, confirmed: true, plan: 'negocio', plan_change_applied: 'negocio', charged_now: 0 });
    expect(feito.ordem.filter((o) => o.startsWith('POST'))).toHaveLength(posts);
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1', billing_status: 'active' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
    if (codes.INDICA30) expect(m.codes.INDICA30.uses).toBe(0);

    // o webhook atrasado chega: nada de novo
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.plan_change_applied).toBeUndefined();
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_1' });
  });

  test('paga mas a promocao nao grava: 202, nada cobrado, e a linha fica marcada para o job', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ pagamentos: paga });
    m.pend.falharPromocao = true;
    // gera o Pix com a cobranca ainda nao paga
    await subscribe(PIX_NEGOCIO);
    const posts = feito.ordem.filter((o) => o.startsWith('POST')).length;
    const res = await subscribe(TROCA_CARTAO);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ already_paid: true, confirmed: false, pending: true, charged_now: 0 });
    expect(res.body.pending_change).toMatchObject({ plan: 'negocio', payment_id: 'pay_pix_1' });
    expect(feito.ordem.filter((o) => o.startsWith('POST'))).toHaveLength(posts);
    expect(m.pend.rows[0].promocao_pendente_em).toBeTruthy();
  });

  test('a Asaas nao responde sobre a pendente: nao cobra (502)', async () => {
    const m = mundo();
    const feito = asaasDeMentira({ falhar: { 'GET /payments/pay_pix_1': 'Asaas error 503' } });
    await subscribe(PIX_NEGOCIO);
    const posts = feito.ordem.filter((o) => o.startsWith('POST')).length;
    const res = await subscribe(TROCA_CARTAO);
    expect(res.status).toBe(502);
    expect(res.body.stage).toBe('pending_check');
    expect(feito.ordem.filter((o) => o.startsWith('POST'))).toHaveLength(posts);
    expect(pendentes(m)).toHaveLength(1);
  });

  test('o Pix e pago DURANTE a captura do cartao: a troca do cartao fica e a assinatura recem-paga nunca e cancelada', async () => {
    const m = mundo();
    const pagamentos = {};
    const feito = asaasDeMentira({ pagamentos });
    await subscribe(PIX_NEGOCIO); // sub_1
    noMeio((met, p) => met === 'POST' && p === '/subscriptions', async () => { pagamentos.pay_pix_1 = paga.pay_pix_1; });
    const res = await subscribe(TROCA_CARTAO); // sub_2
    expect(res.status).toBe(201);
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
    expect(m.pend.rows.find((r) => r.billing_type === 'PIX')).toMatchObject({ status: 'aplicada', motivo: 'pago_tardio_sobreposto' });
    expect(feito.deletes).not.toContain('/subscriptions/sub_2');
    expect([...feito.deletes].sort()).toEqual(['/subscriptions/sub_1', '/subscriptions/sub_ativa']);
  });

  test('webhook do Pix ainda pendente depois de uma troca imediata mais nova: nao sobrescreve', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    await subscribe(TROCA_CARTAO); // sub_2
    const linha = m.pend.rows.find((r) => r.billing_type === 'PIX');
    Object.assign(linha, { status: 'pendente', subscription_ended_at: null }); // o encerramento da pendente nao passou
    const antes = feito.deletes.length;
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.plan_change_applied).toBeUndefined();
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
    expect(feito.deletes.slice(antes)).toEqual(['/subscriptions/sub_1']);
  });

  test('a troca imediata entra entre a leitura e a gravacao da promocao: nada e sobrescrito', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    m.pend.antesDePromover = () => {
      m.company.plan = 'expansao'; m.company.asaas_subscription_id = 'sub_cartao';
      m.pend.rows.push({
        id: 'pend-imediata', company_id: cid, status: 'aplicada', motivo: 'troca_imediata', plano: 'expansao', ciclo: 'monthly',
        billing_type: 'CREDIT_CARD', asaas_subscription_id: 'sub_cartao', antiga_subscription_id: 'sub_ativa', antiga_cancelada_em: 'feito',
        created_at: '2099-01-01T00:00:00.000Z', dados: {}, tentativas: 0,
      });
    };
    await webhook('PAYMENT_RECEIVED', pagamento());
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_cartao' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_1']);
  });

  test('a assinatura da loja muda no meio sem troca nova: rele e cancela a certa', async () => {
    const m = mundo();
    const feito = asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    m.pend.antesDePromover = () => { m.company.asaas_subscription_id = 'sub_outra'; };
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.plan_change_applied).toBe('negocio');
    expect(m.company.asaas_subscription_id).toBe('sub_1');
    expect(feito.deletes).toEqual(['/subscriptions/sub_outra']);
  });

  test('Pix gerado DEPOIS de um tardio aplicado continua podendo ser pago (a ordem e a de geracao)', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' })); // tardio
    expect(m.company.plan).toBe('negocio');
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_2', subscription: 'sub_2' }));
    expect(m.company).toMatchObject({ plan: 'expansao', asaas_subscription_id: 'sub_2' });
  });
});

describe('2a revisao, item 4 — recriar a recorrencia', () => {
  const aRecriar = (extra = {}) => ({
    id: 'pend-r', company_id: cid, status: 'aplicada', motivo: 'pago_tardio', plano: 'negocio', ciclo: 'monthly', billing_type: 'PIX',
    valor: 169, asaas_subscription_id: 'sub_morta', asaas_payment_id: 'pay_x', antiga_subscription_id: null, antiga_cancelada_em: null,
    subscription_ended_at: '2026-11-29T00:00:00Z', recriar_pendente: true, pago_em: new Date(2099, 10, 29), dados: {}, tentativas: 1,
    created_at: '2026-11-01T00:00:00.000Z', ...extra,
  });
  const corpos = () => asaas.mock.calls.filter((c) => c[0] === 'POST' && c[1] === '/subscriptions').map((c) => c[2]);

  test('pago_em vindo do pg e Date: o vencimento sai um mes a frente', async () => {
    const m = mundo();
    m.pend.rows.push(aRecriar());
    asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date() });
    expect(resumo.recorrenciasRecriadas).toBe(1);
    expect(corpos()[0].nextDueDate).toBe('2099-12-29');
    expect(planoPendente.dataIso(new Date(2026, 10, 29))).toBe('2026-11-29');
    expect(planoPendente.dataIso('2026-11-29T10:00:00Z')).toBe('2026-11-29');
    expect(planoPendente.dataIso('lixo')).toBeNull();
  });

  test('repeticao muito tempo depois: o vencimento nunca vai no passado', async () => {
    const m = mundo();
    m.pend.rows.push(aRecriar({ pago_em: new Date(2025, 0, 10) }));
    asaasDeMentira();
    await planoPendente.manutencao({ agora: new Date() });
    expect(corpos()[0].nextDueDate > new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)).toBe(true);
  });

  test('o POST de uma tentativa anterior passou e a gravacao nao: adota a existente, nao cria outra', async () => {
    const m = mundo();
    m.pend.rows.push(aRecriar());
    const feito = asaasDeMentira({ recriadas: [
      { id: 'sub_de_outra_loja', status: 'ACTIVE', externalReference: 'outra', description: 'Aura — recorrencia retomada (negocio)' },
      { id: 'sub_outro_texto', status: 'ACTIVE', externalReference: cid, description: 'Negocio' },
      { id: 'sub_apagada', status: 'ACTIVE', deleted: true, externalReference: cid, description: 'Aura — recorrencia retomada (negocio)' },
      { id: 'sub_orfa', status: 'ACTIVE', nextDueDate: '2099-12-29', externalReference: cid, description: 'Aura — recorrencia retomada (negocio)' },
    ] });
    const resumo = await planoPendente.manutencao({ agora: new Date() });
    expect(resumo.recorrenciasRecriadas).toBe(1);
    expect(corpos()).toHaveLength(0);
    expect(m.company).toMatchObject({ asaas_subscription_id: 'sub_orfa', next_billing_date: '2099-12-29' });
    expect(feito.deletes).toEqual(['/subscriptions/sub_ativa']);
  });

  test('a recriada de OUTRA troca nao e adotada; e sem a lista da Asaas nada e criado', async () => {
    const m = mundo({ company: empresa({ asaas_subscription_id: 'sub_ja' }) });
    m.pend.rows.push({ ...aRecriar({ id: 'pend-antes', recriar_pendente: false }), dados: { recriada_como: 'sub_ja' }, created_at: '2026-10-01T00:00:00.000Z' }, aRecriar());
    asaasDeMentira({ recriadas: [{ id: 'sub_ja', status: 'ACTIVE', externalReference: cid, description: 'Aura — recorrencia retomada (negocio)' }] });
    await planoPendente.manutencao({ agora: new Date() });
    expect(corpos()).toHaveLength(1);

    const m2 = mundo();
    m2.pend.rows.push(aRecriar());
    const base = (asaasDeMentira(), asaas.getMockImplementation());
    asaas.mockImplementation(async (met, p, b) => { if (p.startsWith('/subscriptions?customer=')) throw new Error('Asaas error 503'); return base(met, p, b); });
    asaas.mockClear();
    const resumo = await planoPendente.manutencao({ agora: new Date() });
    expect(corpos()).toHaveLength(0);
    expect(resumo.falhas).toBe(1);
    expect(m2.pend.rows[0].recriar_pendente).toBe(true);
  });

  test('troca mais nova entrou enquanto a recriacao esperava: nao sobrescreve nem cancela a dela', async () => {
    const m = mundo({ company: empresa({ plan: 'expansao', asaas_subscription_id: 'sub_cartao' }) });
    m.pend.rows.push(aRecriar(), {
      id: 'pend-n', company_id: cid, status: 'aplicada', motivo: 'troca_imediata', plano: 'expansao', ciclo: 'monthly', billing_type: 'CREDIT_CARD',
      asaas_subscription_id: 'sub_cartao', antiga_subscription_id: null, created_at: '2026-11-20T00:00:00.000Z', dados: {}, tentativas: 0,
    });
    const feito = asaasDeMentira();
    await planoPendente.manutencao({ agora: new Date() });
    expect(corpos()).toHaveLength(0);
    expect(feito.deletes).toEqual([]);
    expect(m.company.asaas_subscription_id).toBe('sub_cartao');
    expect(m.pend.rows[0].recriar_pendente).toBe(false);
  });

  test('a loja cancelou: a recorrencia paga tardia nao e recriada depois', async () => {
    const m = mundo();
    m.pend.rows.push(aRecriar());
    asaasDeMentira();
    await request(app).post(`/api/v1/companies/${cid}/billing/cancel`).set(auth);
    await planoPendente.manutencao({ agora: new Date() });
    expect(corpos()).toHaveLength(0);
  });

  test('queda entre a promocao e a recriacao: a linha ja nasce na fila do job', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    let noPost = null;
    noMeio((met, p) => met === 'GET' && p.startsWith('/subscriptions?customer='), async () => {
      noPost = { ...m.pend.rows.find((r) => r.asaas_subscription_id === 'sub_1') };
    });
    await webhook('PAYMENT_RECEIVED', pagamento({ id: 'pay_pix_1', subscription: 'sub_1' }));
    expect(noPost).toMatchObject({ status: 'aplicada', recriar_pendente: true });
  });
});

describe('2a revisao, item 5 — renovacao normal (sem pendencia) igual ao main', () => {
  const cenarios = [];
  for (const tipo of ['PIX', 'CREDIT_CARD']) {
    for (const outra of [false, true]) {
      for (const evento of ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED']) cenarios.push([tipo, outra, evento]);
    }
  }
  test.each(cenarios)('%s, outra vencida=%s, %s: mesmos UPDATEs, mesma data (so paymentDate) e mesma resposta', async (tipo, outra, evento) => {
    const m = mundo({ company: empresa({ billing_status: 'overdue', is_primary: true, last_payment_date: '2026-10-29' }) });
    asaasDeMentira({ vencidas: outra ? [{ id: 'pay_outra', status: 'OVERDUE', subscription: 'sub_ativa', dueDate: '2026-11-10' }] : [] });
    const comData = evento === 'PAYMENT_RECEIVED';
    const wh = await webhook(evento, pagamento({
      id: 'pay_mensal', subscription: 'sub_ativa', billingType: tipo, status: comData ? 'RECEIVED' : 'CONFIRMED',
      paymentDate: comData ? '2026-11-29' : null, confirmedDate: '2026-11-28', clientPaymentDate: '2026-11-28',
    }));
    const status = outra ? 'overdue' : 'active';
    const prox = outra ? '2026-11-10' : '2026-12-30';
    expect(wh.status).toBe(200);
    expect(wh.body).toEqual({
      received: true, handled: true, status, next_billing_date: prox, propagated_to_children: 2,
      ...(outra ? { overdue_remaining: 1, overdue_source: 'asaas' } : {}),
    });
    const updates = m.calls.filter((c) => c.sql.startsWith('UPDATE companies')).map((c) => c.params);
    expect(updates).toEqual([
      [status, true, comData ? '2026-11-29' : null, prox, cid],
      [prox, cid],
      [status, cid],
    ]);
    expect(m.company.last_payment_date).toBe(comData ? '2026-11-29' : '2026-10-29');
    expect(m.logs).toHaveLength(1);
    expect(m.audit).toHaveLength(0);
    expect(asaas.mock.calls.every((c) => c[0] === 'GET')).toBe(true);
  });

  test('vencimento normal (sem pendencia) segue atrasando a loja', async () => {
    const m = mundo();
    asaasDeMentira();
    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_mensal', subscription: 'sub_ativa', status: 'OVERDUE', paymentDate: null }));
    expect(wh.body).toEqual({ received: true, handled: true, status: 'overdue', next_billing_date: null, propagated_to_children: 0 });
    expect(m.company.billing_status).toBe('overdue');
  });
});

describe('2a revisao, item 6 — promocao que nao grava', () => {
  const waEssencial = () => require('../../src/services/waEssencial');

  test.each([['pendente', false], ['substituida', true]])('linha %s: 200, sem log, sem active; o job promove e libera acessos e WhatsApp', async (_n, substituir) => {
    const m = mundo({ company: empresa({ billing_status: 'trial', last_payment_date: null, is_primary: true }) });
    const gancho = jest.spyOn(waEssencial(), 'aoConfirmarPagamento').mockResolvedValue({});
    const acessos = jest.spyOn(require('../../src/services/acessosPendentes'), 'aplicarPendenciaDoPagamento').mockResolvedValue({ aplicado: false });
    const pagamentos = {};
    asaasDeMentira({ pagamentos });
    await subscribe(PIX_NEGOCIO);
    if (substituir) await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' });
    const linha = m.pend.rows[0];
    m.pend.falharPromocao = true;
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.status).toBe(200);
    expect(wh.body).toEqual({ received: true, handled: false, plan_change_pending: true });
    expect(m.company).toMatchObject({ plan: 'essencial', billing_status: 'trial' });
    expect(m.logs).toHaveLength(0);
    expect(linha).toMatchObject({ status: substituir ? 'substituida' : 'pendente', promocao_payment_id: 'pay_pix_1' });
    expect(linha.promocao_pendente_em).toBeTruthy();
    await new Promise((r) => setImmediate(r));
    expect(gancho).not.toHaveBeenCalled();
    expect(acessos).not.toHaveBeenCalled();

    // o job ainda nao consegue: segue marcada
    pagamentos.pay_pix_1 = { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' };
    await planoPendente.manutencao({ agora: new Date() });
    expect(linha.promocao_pendente_em).toBeTruthy();
    expect(m.company.plan).toBe('essencial');

    m.pend.falharPromocao = false;
    const resumo = await planoPendente.manutencao({ agora: new Date(Date.now() + 2 * 86400000) });
    expect(resumo.promovidasPeloJob).toBe(1);
    expect(linha).toMatchObject({ status: 'aplicada', promocao_pendente_em: null });
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'active', last_payment_date: '2026-11-29' });
    expect(m.calls.some((c) => c.sql.startsWith('UPDATE companies SET billing_status = $2') && c.sql.includes('billing_owner_company_id = $1') && c.params[1] === 'active')).toBe(true);
    expect(acessos).toHaveBeenCalledWith(expect.objectContaining({ companyId: cid, payment: expect.objectContaining({ id: 'pay_pix_1' }) }), expect.anything());
    expect(gancho).toHaveBeenCalledWith(expect.anything(), cid);

    // nada mais a fazer na volta seguinte
    gancho.mockClear();
    await planoPendente.manutencao({ agora: new Date(Date.now() + 3 * 86400000) });
    expect(gancho).not.toHaveBeenCalled();
  });

  test('o reenvio da Asaas, se vier antes do job, promove e libera (o evento nao ficou marcado como tratado)', async () => {
    const m = mundo({ company: empresa({ billing_status: 'trial', last_payment_date: null }) });
    asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    m.pend.falharPromocao = true;
    await webhook('PAYMENT_RECEIVED', pagamento());
    m.pend.falharPromocao = false;
    const de = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(de.body.duplicate).toBeUndefined();
    expect(de.body.plan_change_applied).toBe('negocio');
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'active', asaas_subscription_id: 'sub_1' });
  });

  test('aplicada e a liberacao caiu no meio: a marca fica e o job so libera (nao promove de novo)', async () => {
    const m = mundo({ company: empresa({ billing_status: 'trial', last_payment_date: null }) });
    const feito = asaasDeMentira({ pagamentos: { pay_pix_1: { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' } } });
    const acessos = jest.spyOn(require('../../src/services/acessosPendentes'), 'aplicarPendenciaDoPagamento').mockRejectedValueOnce(new Error('caiu')).mockResolvedValue({ aplicado: false });
    await subscribe(PIX_NEGOCIO);
    m.pend.rows[0].created_at = '2026-11-01T00:00:00.000Z';
    await planoPendente.manutencao({ agora: new Date() });
    expect(m.pend.rows[0].status).toBe('aplicada');
    expect(m.pend.rows[0].promocao_pendente_em).toBeTruthy();
    await planoPendente.manutencao({ agora: new Date(Date.now() + 2 * 86400000) });
    expect(m.pend.rows[0].promocao_pendente_em).toBeNull();
    expect(acessos).toHaveBeenCalledTimes(2);
    expect(m.audit.filter((a) => a.action === 'plano_pendente.aplicada')).toHaveLength(1);
    expect(feito.deletes.filter((d) => d === '/subscriptions/sub_ativa')).toHaveLength(1);
  });

  test('pagamento estornado antes de o job promover: a marca sai, nada e promovido', async () => {
    const m = mundo();
    const pagamentos = {};
    asaasDeMentira({ pagamentos });
    await subscribe(PIX_NEGOCIO);
    m.pend.falharPromocao = true;
    await webhook('PAYMENT_RECEIVED', pagamento());
    m.pend.falharPromocao = false;
    pagamentos.pay_pix_1 = { id: 'pay_pix_1', status: 'REFUNDED' };
    await planoPendente.manutencao({ agora: new Date() });
    expect(m.pend.rows[0].promocao_pendente_em).toBeNull();
    expect(m.company.plan).toBe('essencial');
  });

  test('promovida pelo job com outra vencida de verdade no espelho: plano entra, o atraso fica (como no webhook)', async () => {
    const m = mundo({ company: empresa({ billing_status: 'overdue' }) });
    asaasDeMentira({ pagamentos: { pay_pix_1: { id: 'pay_pix_1', status: 'RECEIVED', paymentDate: '2026-11-29', subscription: 'sub_1' } } });
    m.pend.espelho = [{ status: 'OVERDUE', asaas_subscription_id: 'sub_terceira', asaas_payment_id: 'pay_t', due_date: '2026-11-05' }];
    await subscribe(PIX_NEGOCIO);
    m.pend.rows[0].created_at = '2026-11-01T00:00:00.000Z';
    await planoPendente.manutencao({ agora: new Date() });
    expect(m.company).toMatchObject({ plan: 'negocio', billing_status: 'overdue', next_billing_date: '2026-11-05' });
  });
});

describe('2a revisao, item 7 — menores', () => {
  test('assinatura da pendencia inativa na Asaas: nao e adotada; a recorrencia e recriada', async () => {
    const m = mundo();
    asaasDeMentira();
    await subscribe(PIX_NEGOCIO);
    const base = asaas.getMockImplementation();
    asaas.mockImplementation(async (met, p, b) => (met === 'GET' && p === '/subscriptions/sub_1' ? { id: 'sub_1', status: 'INACTIVE', deleted: true } : base(met, p, b)));
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.plan_change_applied).toBe('negocio');
    expect(m.company).toMatchObject({ plan: 'negocio', asaas_subscription_id: 'sub_2' });
  });

  test('a Asaas nao diz se a assinatura esta ativa: nada e gravado, o job repete', async () => {
    const m = mundo();
    asaasDeMentira({ falhar: { 'GET /subscriptions/sub_1': 'Asaas error 503' } });
    await subscribe(PIX_NEGOCIO);
    const wh = await webhook('PAYMENT_RECEIVED', pagamento());
    expect(wh.body.plan_change_pending).toBe(true);
    expect(m.company).toMatchObject({ plan: 'essencial', asaas_subscription_id: 'sub_ativa' });
    expect(pendentes(m)[0].promocao_pendente_em).toBeTruthy();
  });

  test('a antiga voltou a ser a assinatura da loja: a vencida dela conta de novo e o job limpa a linha', async () => {
    const m = mundo({ company: empresa({ asaas_subscription_id: 'sub_x' }) });
    m.pend.rows.push({
      id: 'pend-9', company_id: cid, status: 'aplicada', motivo: 'troca_imediata', antiga_subscription_id: 'sub_x', antiga_cancelada_em: '2026-11-20T00:00:00Z',
      tentativas: 0, plano: 'negocio', ciclo: 'monthly', billing_type: 'PIX', asaas_subscription_id: 'sub_y', dados: {}, created_at: '2026-11-01T00:00:00Z',
    });
    const feito = asaasDeMentira();
    const ign = await planoPendente.ignoradasDaEmpresa(cid);
    expect(ign.subs).not.toContain('sub_x');
    const wh = await webhook('PAYMENT_OVERDUE', pagamento({ id: 'pay_x', subscription: 'sub_x', status: 'OVERDUE', paymentDate: null }));
    expect(wh.body.status).toBe('overdue');
    await planoPendente.manutencao({ agora: new Date() });
    expect(m.pend.rows[0].antiga_subscription_id).toBeNull();
    expect(feito.deletes).toEqual([]);
  });

  test('cartao tardio com a assinatura apagada: plano vale, a equipe e avisada UMA vez e o job nao tenta', async () => {
    const m = mundo();
    const notificar = jest.spyOn(require('../../src/services/appNotifications'), 'notifyCompany').mockResolvedValue(null);
    asaasDeMentira({ cartao: 'PENDING' });
    await subscribe({ ...TROCA_CARTAO, plan: 'negocio' });
    await subscribe({ plan: 'expansao', billing_type: 'PIX', cycle: 'monthly' }); // sub_1 apagada
    await webhook('PAYMENT_CONFIRMED', doCartao());
    expect(m.company.plan).toBe('negocio');
    const linha = m.pend.rows.find((r) => r.billing_type === 'CREDIT_CARD');
    expect(linha).toMatchObject({ status: 'aplicada', recriar_pendente: false });
    expect(notificar).toHaveBeenCalledTimes(1);
    const posts = asaas.mock.calls.filter((c) => c[0] === 'POST').length;
    await planoPendente.manutencao({ agora: new Date() });
    await planoPendente.manutencao({ agora: new Date(Date.now() + 2 * 86400000) });
    expect(notificar).toHaveBeenCalledTimes(1);
    expect(asaas.mock.calls.filter((c) => c[0] === 'POST')).toHaveLength(posts);
    expect(m.company.asaas_subscription_id).toBe('sub_ativa'); // a atual segue viva
  });

  test('queda antes do aviso do cartao: o job avisa uma vez e tira da fila', async () => {
    const m = mundo();
    const notificar = jest.spyOn(require('../../src/services/appNotifications'), 'notifyCompany').mockResolvedValue(null);
    m.pend.rows.push({
      id: 'pend-c', company_id: cid, status: 'aplicada', motivo: 'pago_tardio', plano: 'negocio', ciclo: 'monthly', billing_type: 'CREDIT_CARD',
      asaas_subscription_id: 'sub_1', antiga_subscription_id: null, recriar_pendente: true, pago_em: new Date(2026, 10, 29), dados: {}, tentativas: 0,
      created_at: '2026-11-01T00:00:00Z',
    });
    asaasDeMentira();
    const resumo = await planoPendente.manutencao({ agora: new Date() });
    await planoPendente.manutencao({ agora: new Date(Date.now() + 2 * 86400000) });
    expect(resumo.semRecorrencia).toBe(1);
    expect(notificar).toHaveBeenCalledTimes(1);
    expect(m.pend.rows[0].recriar_pendente).toBe(false);
  });
});
