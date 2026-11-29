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

const clonar = (r) => ({ ...r });

/**
 * Responde ao SQL se for da troca pendente; senao devolve undefined.
 * `company` e o objeto mutavel da empresa (plan, asaas_subscription_id, ...).
 */
function responder(store, s, params, company) {
  const p = params || [];

  if (s.includes('SELECT 1 FROM plano_pendencias LIMIT 0')) return { rows: [] };

  // buscarPendente
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE company_id = $1 AND status = 'pendente'")) {
    return { rows: store.rows.filter((r) => r.company_id === p[0] && r.status === 'pendente').slice(0, 1).map(clonar) };
  }
  // substitui a pendente anterior
  if (s.startsWith("UPDATE plano_pendencias SET status = 'substituida'")) {
    const alvo = store.rows.filter((r) => r.company_id === p[0] && r.status === 'pendente');
    alvo.forEach((r) => { r.status = 'substituida'; r.motivo = 'substituida'; r.encerrada_em = hoje(); });
    return { rows: alvo.map(clonar), rowCount: alvo.length };
  }
  // a anterior volta a valer (erro depois de substituir)
  if (s.startsWith("UPDATE plano_pendencias SET status = 'pendente', motivo = NULL")) {
    (p[0] || []).forEach((id) => { const r = achar(store, id); if (r && r.status === 'substituida') r.status = 'pendente'; });
    return { rows: [], rowCount: 1 };
  }
  // INSERT da pendente (criarPendencia)
  if (s.startsWith('INSERT INTO plano_pendencias') && s.includes('proximo_vencimento, expira_em')) {
    if (store.falharInsercao) throw new Error('falha injetada na gravacao da pendencia');
    if (store.rows.some((r) => r.company_id === p[0] && r.status === 'pendente')) {
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    }
    store.seq += 1;
    const row = {
      id: 'pend-' + store.seq, company_id: p[0], status: 'pendente', plano: p[1], ciclo: p[2], billing_type: p[3],
      valor: p[4], asaas_subscription_id: p[5], asaas_payment_id: p[6], proximo_vencimento: p[7],
      expira_em: p[8], antiga_subscription_id: p[9], coupon_id: p[10], coupon_code: p[11],
      coupon_reservado: p[12], dados: JSON.parse(p[13]), antiga_cancelada_em: null, subscription_ended_at: null,
      tentativas: 0, ultimo_erro: null, motivo: null, created_at: hoje(), recriar_pendente: false,
    };
    store.rows.push(row);
    return { rows: [clonar(row)], rowCount: 1 };
  }
  // INSERT de linha de repeticao (antiga que nao cancelou / assinatura que nao encerrou)
  if (s.startsWith('INSERT INTO plano_pendencias')) {
    store.seq += 1;
    const aplicada = s.includes("'aplicada'");
    const row = {
      id: 'pend-' + store.seq, company_id: p[0], status: aplicada ? 'aplicada' : 'expirada',
      plano: p[1], ciclo: p[2], billing_type: p[3], valor: p[4], asaas_subscription_id: p[5],
      antiga_subscription_id: aplicada ? p[6] : null, antiga_cancelada_em: null, subscription_ended_at: null,
      tentativas: 1, ultimo_erro: p[7], coupon_id: null, coupon_reservado: false, dados: {}, created_at: hoje(),
      aplicada_em: aplicada ? hoje() : null, recriar_pendente: false,
    };
    store.rows.push(row);
    return { rows: [clonar(row)], rowCount: 1 };
  }
  // acharDaCobranca
  if (s.startsWith('SELECT * FROM plano_pendencias WHERE company_id = $1 AND status IN')) {
    const pay = p[1]; const sub = p[2];
    const achadas = store.rows
      .filter((r) => r.company_id === p[0] && ['pendente', 'substituida', 'expirada'].includes(r.status)
        && ((r.asaas_payment_id && r.asaas_payment_id === pay) || r.asaas_subscription_id === sub))
      .sort((a, b) => (b.status === 'pendente') - (a.status === 'pendente'));
    return { rows: achadas.slice(0, 1).map(clonar) };
  }
  // tardio: ja existe troca mais nova aplicada?
  if (s.startsWith("SELECT 1 FROM plano_pendencias WHERE company_id = $1 AND status = 'aplicada' AND id <> $2")) {
    const ref = new Date(p[2]).getTime();
    const mais = store.rows.some((r) => r.company_id === p[0] && r.status === 'aplicada' && r.id !== p[1]
      && r.aplicada_em && new Date(r.aplicada_em).getTime() > ref && !/^pago_tardio_sobreposto/.test(r.motivo || ''));
    return { rows: mais ? [{ x: 1 }] : [] };
  }
  // a antiga trocada
  if (s.startsWith("SELECT 1 FROM plano_pendencias WHERE company_id = $1 AND status = 'aplicada' AND antiga_subscription_id = $2")) {
    const achou = store.rows.some((r) => r.company_id === p[0] && r.status === 'aplicada' && r.antiga_subscription_id === p[1]);
    return { rows: achou ? [{ x: 1 }] : [] };
  }
  // cobrancas que nao contam como atraso
  if (s.startsWith('SELECT status, asaas_subscription_id AS sub, asaas_payment_id AS pay, antiga_subscription_id AS antiga')) {
    return {
      rows: store.rows
        .filter((r) => r.company_id === p[0] && (['expirada', 'substituida'].includes(r.status) || (r.status === 'aplicada' && r.antiga_subscription_id)))
        .map((r) => ({ status: r.status, sub: r.asaas_subscription_id, pay: r.asaas_payment_id || null, antiga: r.antiga_subscription_id || null })),
    };
  }
  // promover: claim + empresa numa instrucao so
  if (s.startsWith('WITH alvo AS (') && s.includes('FROM plano_pendencias')) {
    const r = achar(store, p[0]);
    if (!r || !p[1].includes(r.status) || !company) return { rows: [], rowCount: 0 };
    if (store.falharPromocao) throw new Error('falha injetada na promocao');
    const antes = r.status;
    const cupomEstava = r.coupon_reservado;
    Object.assign(r, {
      status: 'aplicada', motivo: p[2], aplicada_em: hoje(), encerrada_em: r.encerrada_em || hoje(),
      antiga_subscription_id: p[5], coupon_reservado: false, pago_em: p[4],
    });
    company.plan = r.plano;
    company.billing_cycle = r.ciclo;
    if (p[3]) {
      company.asaas_subscription_id = r.asaas_subscription_id;
      if (r.proximo_vencimento) company.next_billing_date = r.proximo_vencimento;
    }
    return { rows: [{ ...r, status_antes: antes, cupom_estava_reservado: cupomEstava }], rowCount: 1 };
  }
  if (s.startsWith("UPDATE plano_pendencias SET status = 'aplicada', motivo = 'pago_tardio_sobreposto'")) {
    const r = achar(store, p[0]);
    if (!r || !p[1].includes(r.status)) return { rows: [], rowCount: 0 };
    Object.assign(r, { status: 'aplicada', motivo: 'pago_tardio_sobreposto', aplicada_em: hoje(), coupon_reservado: false });
    return { rows: [clonar(r)], rowCount: 1 };
  }
  if (s.startsWith('SELECT status FROM plano_pendencias WHERE id = $1')) {
    const r = achar(store, p[0]);
    return { rows: r ? [{ status: r.status }] : [] };
  }
  // vence sem pagar
  if (s.startsWith("UPDATE plano_pendencias SET status = 'expirada'")) {
    const r = achar(store, p[0]);
    if (!r || r.status !== 'pendente') return { rows: [], rowCount: 0 };
    Object.assign(r, { status: 'expirada', motivo: p[1], encerrada_em: hoje() });
    return { rows: [clonar(r)], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET coupon_reservado = FALSE, updated_at')) {
    const r = achar(store, p[0]);
    if (!r || !r.coupon_reservado) return { rows: [], rowCount: 0 };
    r.coupon_reservado = false;
    return { rows: [{ coupon_id: r.coupon_id }], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET coupon_reservado = TRUE')) {
    const r = achar(store, p[0]);
    if (!r || r.status !== 'pendente' || r.coupon_reservado) return { rows: [], rowCount: 0 };
    r.coupon_reservado = true;
    return { rows: [{ coupon_id: r.coupon_id }], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET coupon_reservado = FALSE WHERE id')) {
    const r = achar(store, p[0]); if (r) r.coupon_reservado = false;
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET subscription_ended_at = NOW()')) {
    const r = achar(store, p[0]); if (r) { r.subscription_ended_at = hoje(); r.ultimo_erro = null; r.proxima_tentativa_em = null; }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET antiga_cancelada_em = NOW()')) {
    const r = achar(store, p[0]); if (r) { r.antiga_cancelada_em = hoje(); r.proxima_tentativa_em = null; }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET tentativas = tentativas + 1')) {
    const r = achar(store, p[0]);
    if (r) {
      r.tentativas += 1; r.ultimo_erro = p[1];
      // espera crescente: 5 min * 2^n, teto de 1 dia
      const min = Math.min(24 * 60, 5 * Math.pow(2, Math.min(r.tentativas - 1, 10)));
      r.proxima_tentativa_em = new Date(Date.now() + min * 60000).toISOString();
    }
    return { rows: r ? [{ tentativas: r.tentativas }] : [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE plano_pendencias SET proxima_tentativa_em = NOW() + INTERVAL '10 minutes'")) {
    const r = achar(store, p[0]); if (r) r.proxima_tentativa_em = new Date(Date.now() + 600000).toISOString();
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET recriar_pendente = TRUE')) {
    const r = achar(store, p[0]); if (r) { r.recriar_pendente = true; if (p[1]) r.ultimo_erro = p[1]; }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET recriar_pendente = FALSE')) {
    const r = achar(store, p[0]);
    if (r) { r.recriar_pendente = false; r.antiga_subscription_id = p[1]; r.dados = { ...r.dados, ...JSON.parse(p[2]) }; }
    return { rows: [], rowCount: 1 };
  }
  // manutencao
  const pronta = (r) => !r.proxima_tentativa_em || new Date(r.proxima_tentativa_em).getTime() <= (store.agora || Date.now());
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status = 'pendente' AND created_at <")) {
    const corte = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => r.status === 'pendente' && (!r.created_at || new Date(r.created_at).getTime() < corte)).map(clonar) };
  }
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status IN ('expirada', 'substituida')")) {
    const ref = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => ['expirada', 'substituida'].includes(r.status) && !r.subscription_ended_at
      && (!r.proxima_tentativa_em || new Date(r.proxima_tentativa_em).getTime() <= ref)).map(clonar) };
  }
  if (s.startsWith('SELECT p.*, c.asaas_subscription_id AS atual FROM plano_pendencias p')) {
    const ref = new Date(p[0]).getTime();
    return {
      rows: store.rows
        .filter((r) => r.status === 'aplicada' && r.antiga_subscription_id && !r.antiga_cancelada_em
          && (!r.proxima_tentativa_em || new Date(r.proxima_tentativa_em).getTime() <= ref))
        .map((r) => ({ ...r, atual: company ? company.asaas_subscription_id : null })),
    };
  }
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status = 'aplicada' AND recriar_pendente = TRUE")) {
    const ref = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => r.status === 'aplicada' && r.recriar_pendente && r.billing_type === 'PIX'
      && (!r.proxima_tentativa_em || new Date(r.proxima_tentativa_em).getTime() <= ref)).map(clonar) };
  }

  // empresa: o que a promocao e a recriacao tocam
  if (company && s.startsWith('SELECT asaas_subscription_id FROM companies WHERE id = $1')) {
    return { rows: [{ asaas_subscription_id: company.asaas_subscription_id }] };
  }
  if (company && s.startsWith('SELECT id, asaas_subscription_id, is_primary FROM companies WHERE id = $1')) {
    return { rows: [{ id: company.id, asaas_subscription_id: company.asaas_subscription_id, is_primary: company.is_primary }] };
  }
  if (company && s.startsWith('SELECT asaas_customer_id, asaas_subscription_id FROM companies WHERE id = $1')) {
    return { rows: [{ asaas_customer_id: company.asaas_customer_id, asaas_subscription_id: company.asaas_subscription_id }] };
  }
  if (company && s.startsWith('UPDATE companies SET asaas_subscription_id = $1, next_billing_date = $2::date')) {
    company.asaas_subscription_id = p[0]; company.next_billing_date = p[1];
    return { rows: [], rowCount: 1 };
  }
  if (company && s.startsWith("UPDATE companies SET billing_status = 'active', last_payment_date = GREATEST(")) {
    company.billing_status = 'active'; company.last_payment_date = p[1];
    return { rows: [], rowCount: 1 };
  }
  if (company && s.startsWith("UPDATE companies c SET billing_status = 'active'")) {
    const sobra = (store.espelho || []).some((o) => o.status === 'OVERDUE'
      && !(p[1] || []).includes(o.asaas_subscription_id) && !(p[2] || []).includes(o.asaas_payment_id));
    if (company.billing_status === 'overdue' && !sobra) {
      company.billing_status = 'active';
      return { rows: [{ id: company.id, is_primary: company.is_primary }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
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
