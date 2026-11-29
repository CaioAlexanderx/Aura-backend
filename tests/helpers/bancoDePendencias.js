// ============================================================
// Banco de mentira da troca de plano pendente (E3, migration 482).
//
// Emula, em memoria, o que services/planoPendente.js e as rotas fazem em
// plano_pendencias e nas colunas de companies que a troca toca. Serve aos
// testes de rota que ja tem o proprio db.query de mentira: cada um chama
// responder() antes do seu `return { rows: [] }` final.
//
//   const pend = criarPendencias();
//   const r = responder(pend, s /* sql normalizado */, params, company);
//   if (r) return r;
// ============================================================
'use strict';

function criarPendencias() {
  return { rows: [], seq: 0, calls: [] };
}

const hoje = () => new Date().toISOString();

function achar(store, id) { return store.rows.find((r) => r.id === id); }

/**
 * Responde ao SQL se for da troca pendente; senao devolve undefined.
 * `company` e o objeto mutavel da empresa (plan, asaas_subscription_id, ...).
 */
function responder(store, s, params, company) {
  const p = params || [];

  if (s.includes('SELECT 1 FROM plano_pendencias LIMIT 0')) return { rows: [] };

  // buscarPendente
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE company_id = $1 AND status = 'pendente'")) {
    return { rows: store.rows.filter((r) => r.company_id === p[0] && r.status === 'pendente').slice(0, 1) };
  }
  // substitui a pendente anterior
  if (s.startsWith("UPDATE plano_pendencias SET status = 'substituida'")) {
    const alvo = store.rows.filter((r) => r.company_id === p[0] && r.status === 'pendente');
    alvo.forEach((r) => { r.status = 'substituida'; r.motivo = 'substituida'; r.encerrada_em = hoje(); });
    return { rows: alvo.map((r) => ({ ...r })), rowCount: alvo.length };
  }
  // INSERT da pendente (criarPendencia)
  if (s.startsWith('INSERT INTO plano_pendencias') && s.includes('proximo_vencimento')) {
    if (store.rows.some((r) => r.company_id === p[0] && r.status === 'pendente')) {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    }
    store.seq += 1;
    const row = {
      id: 'pend-' + store.seq, company_id: p[0], status: 'pendente', plano: p[1], ciclo: p[2], billing_type: p[3],
      valor: p[4], asaas_subscription_id: p[5], asaas_payment_id: p[6], proximo_vencimento: p[7],
      expira_em: p[8], antiga_subscription_id: p[9], coupon_id: p[10], coupon_code: p[11],
      coupon_reservado: p[12], dados: JSON.parse(p[13]), antiga_cancelada_em: null, subscription_ended_at: null,
      tentativas: 0, ultimo_erro: null, motivo: null,
    };
    store.rows.push(row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  // INSERT de linha de repeticao (antiga que nao cancelou / assinatura que nao encerrou)
  if (s.startsWith('INSERT INTO plano_pendencias')) {
    store.seq += 1;
    const aplicada = s.includes("'aplicada'");
    const row = {
      id: 'pend-' + store.seq, company_id: p[0], status: aplicada ? 'aplicada' : 'expirada',
      plano: p[1], ciclo: p[2], billing_type: p[3], valor: p[4], asaas_subscription_id: p[5],
      antiga_subscription_id: aplicada ? p[6] : null, antiga_cancelada_em: null, subscription_ended_at: null,
      tentativas: 1, ultimo_erro: aplicada ? p[7] : p[7], coupon_id: null, coupon_reservado: false, dados: {},
    };
    store.rows.push(row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  // acharDaCobranca
  if (s.startsWith('SELECT * FROM plano_pendencias WHERE company_id = $1 AND status IN')) {
    const pay = p[1]; const sub = p[2];
    const achadas = store.rows
      .filter((r) => r.company_id === p[0] && ['pendente', 'substituida', 'expirada'].includes(r.status)
        && ((r.asaas_payment_id && r.asaas_payment_id === pay) || r.asaas_subscription_id === sub))
      .sort((a, b) => (b.status === 'pendente') - (a.status === 'pendente'));
    return { rows: achadas.slice(0, 1).map((r) => ({ ...r })) };
  }
  // promover: reivindica a linha
  if (s.startsWith("UPDATE plano_pendencias SET status = 'aplicada'")) {
    const r = achar(store, p[0]);
    if (!r || r.status !== p[1]) return { rows: [], rowCount: 0 };
    Object.assign(r, { status: 'aplicada', motivo: p[2], aplicada_em: hoje(), antiga_subscription_id: p[3], coupon_reservado: false });
    return { rows: [{ ...r }], rowCount: 1 };
  }
  // devolve a reivindicacao (empresa nao mudou)
  if (s.startsWith('UPDATE plano_pendencias SET status = $2, motivo = NULL')) {
    const r = achar(store, p[0]);
    if (r && r.status === 'aplicada') Object.assign(r, { status: p[1], coupon_reservado: p[2], antiga_subscription_id: p[3] });
    return { rows: [], rowCount: 1 };
  }
  // vence sem pagar
  if (s.startsWith("UPDATE plano_pendencias SET status = 'expirada'")) {
    const r = achar(store, p[0]);
    if (!r || r.status !== 'pendente') return { rows: [], rowCount: 0 };
    Object.assign(r, { status: 'expirada', motivo: p[1], encerrada_em: hoje() });
    return { rows: [{ ...r }], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET coupon_reservado = FALSE')) {
    const r = achar(store, p[0]);
    if (!r || !r.coupon_reservado) return { rows: [], rowCount: 0 };
    r.coupon_reservado = false;
    return { rows: [{ coupon_id: r.coupon_id }], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET subscription_ended_at = NOW()')) {
    const r = achar(store, p[0]); if (r) { r.subscription_ended_at = hoje(); r.ultimo_erro = null; }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET antiga_cancelada_em = NOW()')) {
    const r = achar(store, p[0]); if (r) { r.antiga_cancelada_em = hoje(); r.ultimo_erro = null; }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET tentativas = tentativas + 1')) {
    const r = achar(store, p[0]); if (r) { r.tentativas += 1; r.ultimo_erro = p[1]; }
    return { rows: [], rowCount: 1 };
  }
  // manutencao
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status = 'pendente' AND expira_em <")) {
    const corte = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => r.status === 'pendente' && new Date(r.expira_em).getTime() < corte).map((r) => ({ ...r })) };
  }
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status IN ('expirada', 'substituida')")) {
    return { rows: store.rows.filter((r) => ['expirada', 'substituida'].includes(r.status) && !r.subscription_ended_at && r.tentativas < p[0]).map((r) => ({ ...r })) };
  }
  if (s.startsWith("SELECT p.*, c.asaas_subscription_id AS atual FROM plano_pendencias p")) {
    return {
      rows: store.rows
        .filter((r) => r.status === 'aplicada' && r.antiga_subscription_id && !r.antiga_cancelada_em && r.tentativas < p[0])
        .map((r) => ({ ...r, atual: company ? company.asaas_subscription_id : null })),
    };
  }

  // empresa: o que a promocao toca
  if (company && s.startsWith('SELECT asaas_subscription_id FROM companies WHERE id = $1')) {
    return { rows: [{ asaas_subscription_id: company.asaas_subscription_id }] };
  }
  if (company && s.startsWith('UPDATE companies SET plan = $1, asaas_subscription_id = $2, billing_cycle = $3')) {
    Object.assign(company, { plan: p[0], asaas_subscription_id: p[1], billing_cycle: p[2] });
    if (p[3]) company.next_billing_date = p[3];
    return { rows: [], rowCount: 1 };
  }
  if (company && s.startsWith('UPDATE companies SET plan = $1, billing_cycle = $2')) {
    Object.assign(company, { plan: p[0], billing_cycle: p[1] });
    return { rows: [], rowCount: 1 };
  }
  if (company && s.startsWith('UPDATE companies SET pending_extra_seats = NULL') && s.includes('AND ((pending_extra_seats_subscription_id')) {
    const casa = company.pending_extra_seats !== null && company.pending_extra_seats !== undefined && (
      (company.pending_extra_seats_subscription_id && company.pending_extra_seats_subscription_id === p[1]) ||
      (company.pending_extra_seats_payment_id && company.pending_extra_seats_payment_id === p[2]));
    if (casa) {
      Object.assign(company, {
        pending_extra_seats: null, pending_extra_seats_subscription_id: null,
        pending_extra_seats_payment_id: null, pending_extra_seats_at: null,
      });
    }
    return { rows: [], rowCount: casa ? 1 : 0 };
  }
  return undefined;
}

module.exports = { criarPendencias, responder };
