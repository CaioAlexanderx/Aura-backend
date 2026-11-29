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

// created_at no banco e clock_timestamp(): sempre crescente.
let ultimo = 0;
const agoraCrescente = () => { ultimo = Math.max(Date.now(), ultimo + 1); return new Date(ultimo).toISOString(); };

// Espelho do MAIS_NOVA de services/planoPendente: gerada depois e aplicada.
function maisNova(store, r) {
  const t = (x) => (x.created_at ? new Date(x.created_at).getTime() : 0);
  return store.rows.some((n) => n.company_id === r.company_id && n.status === 'aplicada' && n.id !== r.id
    && t(n) > t(r) && !/^pago_tardio_sobreposto/.test(n.motivo || ''));
}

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
      tentativas: 0, ultimo_erro: null, motivo: null, created_at: agoraCrescente(), recriar_pendente: false,
      promocao_pendente_em: null, promocao_payment_id: null,
    };
    store.rows.push(row);
    return { rows: [clonar(row)], rowCount: 1 };
  }
  // troca imediata: empresa e linha numa instrucao so
  if (s.startsWith('WITH atual AS (')) {
    if (store.falharTroca) throw new Error('falha injetada ao gravar a empresa');
    if (!company) return { rows: [], rowCount: 0 };
    const antes = company.asaas_subscription_id || null;
    Object.assign(company, { plan: p[1], billing_cycle: p[2], billing_status: p[3] });
    if (p[4]) company.asaas_subscription_id = p[4];
    if (p[5]) company.asaas_pending_payment_id = p[6];
    if (p[7]) company.last_payment_date = p[7];
    if (p[8]) company.next_billing_date = p[8];
    if (p[9]) company.trial_ends_at = p[9];
    store.seq += 1;
    const row = {
      id: 'pend-' + store.seq, company_id: p[0], status: 'aplicada', plano: p[1], ciclo: p[10], billing_type: p[11], valor: p[12],
      asaas_subscription_id: p[4] || antes || 'sem_assinatura', asaas_payment_id: p[13], proximo_vencimento: p[8],
      antiga_subscription_id: p[4] && antes !== p[4] ? antes : null, motivo: 'troca_imediata', aplicada_em: hoje(),
      antiga_cancelada_em: null, subscription_ended_at: null, tentativas: 0, ultimo_erro: null, coupon_id: null,
      coupon_reservado: false, dados: JSON.parse(p[14]), created_at: agoraCrescente(), recriar_pendente: false,
      promocao_pendente_em: null,
      proxima_tentativa_em: p[4] && antes ? new Date(Date.now() + 300000).toISOString() : null,
    };
    store.rows.push(row);
    return { rows: [clonar(row)], rowCount: 1 };
  }
  // INSERT de linha de repeticao (assinatura que nao encerrou)
  if (s.startsWith('INSERT INTO plano_pendencias')) {
    store.seq += 1;
    const row = {
      id: 'pend-' + store.seq, company_id: p[0], status: 'expirada',
      plano: p[1], ciclo: p[2], billing_type: p[3], valor: p[4], asaas_subscription_id: p[5],
      antiga_subscription_id: null, antiga_cancelada_em: null, subscription_ended_at: null,
      tentativas: 1, ultimo_erro: p[7], coupon_id: null, coupon_reservado: false, dados: {}, created_at: agoraCrescente(),
      recriar_pendente: false, promocao_pendente_em: null,
    };
    store.rows.push(row);
    return { rows: [clonar(row)], rowCount: 1 };
  }
  // /subscribe: a pendente ja foi paga?
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE company_id = $1 AND status IN ('pendente', 'substituida', 'expirada') AND (status = 'pendente' OR promocao")) {
    return { rows: store.rows.filter((r) => r.company_id === p[0] && ['pendente', 'substituida', 'expirada'].includes(r.status)
      && (r.status === 'pendente' || r.promocao_pendente_em)).map(clonar) };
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
  // ja existe troca mais nova aplicada?
  if (s.startsWith('SELECT 1 FROM plano_pendencias p WHERE p.id = $1 AND EXISTS')) {
    const r = achar(store, p[0]);
    return { rows: r && maisNova(store, r) ? [{ x: 1 }] : [] };
  }
  // a antiga trocada (a que voltou a ser a atual nao conta)
  if (s.startsWith("SELECT 1 FROM plano_pendencias p JOIN companies c ON c.id = p.company_id WHERE p.company_id = $1 AND p.status = 'aplicada' AND p.antiga_subscription_id = $2")) {
    const atual = company ? company.asaas_subscription_id : null;
    const achou = store.rows.some((r) => r.company_id === p[0] && r.status === 'aplicada' && r.antiga_subscription_id === p[1] && p[1] !== atual);
    return { rows: achou ? [{ x: 1 }] : [] };
  }
  // cobrancas que nao contam como atraso
  if (s.startsWith('SELECT p.status, p.asaas_subscription_id AS sub, p.asaas_payment_id AS pay, p.antiga_subscription_id AS antiga')) {
    return {
      rows: store.rows
        .filter((r) => r.company_id === p[0] && (['expirada', 'substituida'].includes(r.status) || (r.status === 'aplicada' && r.antiga_subscription_id)))
        .map((r) => ({ status: r.status, sub: r.asaas_subscription_id, pay: r.asaas_payment_id || null, antiga: r.antiga_subscription_id || null,
          atual: company ? company.asaas_subscription_id : null })),
    };
  }
  // promover: claim + empresa numa instrucao so
  if (s.startsWith('WITH alvo AS (') && s.includes('FROM plano_pendencias')) {
    const r = achar(store, p[0]);
    if (!r || !p[1].includes(r.status) || !company) return { rows: [], rowCount: 0 };
    if (store.falharPromocao) throw new Error('falha injetada na promocao');
    if (store.antesDePromover) { const f = store.antesDePromover; store.antesDePromover = null; f(); }
    if (maisNova(store, r) || (company.asaas_subscription_id || null) !== (p[6] || null)) return { rows: [], rowCount: 0 };
    const antes = r.status;
    const cupomEstava = r.coupon_reservado;
    Object.assign(r, {
      status: 'aplicada', motivo: p[2], aplicada_em: hoje(), encerrada_em: r.encerrada_em || hoje(),
      antiga_subscription_id: p[5], coupon_reservado: false, pago_em: p[4], recriar_pendente: !p[3],
      subscription_ended_at: p[3] ? r.subscription_ended_at : (r.subscription_ended_at || hoje()),
      proxima_tentativa_em: !p[3] || p[5] ? new Date(Date.now() + 300000).toISOString() : null,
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
    Object.assign(r, { status: 'aplicada', motivo: 'pago_tardio_sobreposto', aplicada_em: hoje(), coupon_reservado: false,
      antiga_subscription_id: p[3] || null, promocao_pendente_em: null });
    return { rows: [clonar(r)], rowCount: 1 };
  }
  if (s.startsWith('SELECT status, motivo FROM plano_pendencias WHERE id = $1')) {
    const r = achar(store, p[0]);
    return { rows: r ? [{ status: r.status, motivo: r.motivo }] : [] };
  }
  if (s.startsWith('SELECT * FROM plano_pendencias WHERE id = $1')) {
    const r = achar(store, p[0]);
    return { rows: r ? [clonar(r)] : [] };
  }
  // marca de promocao a repetir
  if (s.startsWith('UPDATE plano_pendencias SET proxima_tentativa_em = CASE WHEN promocao_pendente_em IS NULL')) {
    const r = achar(store, p[0]);
    if (r) {
      if (!r.promocao_pendente_em) { r.proxima_tentativa_em = null; r.promocao_pendente_em = hoje(); }
      if (p[1]) r.promocao_payment_id = p[1];
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('UPDATE plano_pendencias SET promocao_pendente_em = NULL')) {
    const r = achar(store, p[0]); if (r) r.promocao_pendente_em = null;
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('SELECT * FROM plano_pendencias WHERE promocao_pendente_em IS NOT NULL')) {
    const ref = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => r.promocao_pendente_em
      && (!r.proxima_tentativa_em || new Date(r.proxima_tentativa_em).getTime() <= ref)).map(clonar) };
  }
  if (s.startsWith("SELECT dados ->> 'recriada_como' AS sub FROM plano_pendencias")) {
    return { rows: store.rows.filter((r) => r.company_id === p[0] && r.id !== p[1] && r.dados && r.dados.recriada_como).map((r) => ({ sub: r.dados.recriada_como })) };
  }
  // a antiga que voltou a ser a atual
  if (s.startsWith('UPDATE plano_pendencias p SET antiga_subscription_id = NULL')) {
    store.rows.forEach((r) => { if (company && r.status === 'aplicada' && r.antiga_subscription_id && r.antiga_subscription_id === company.asaas_subscription_id) r.antiga_subscription_id = null; });
    return { rows: [], rowCount: 1 };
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
    if (s.includes('WHERE company_id = $1')) { store.rows.forEach((x) => { if (x.company_id === p[0]) x.recriar_pendente = false; }); return { rows: [], rowCount: 1 }; }
    const r = achar(store, p[0]);
    if (r) {
      r.recriar_pendente = false;
      if (s.includes('dados = dados ||')) { r.antiga_subscription_id = p[1]; r.dados = { ...r.dados, ...JSON.parse(p[2]) }; } else r.ultimo_erro = p[1];
    }
    return { rows: [], rowCount: 1 };
  }
  // manutencao
  const pronta = (r) => !r.proxima_tentativa_em || new Date(r.proxima_tentativa_em).getTime() <= (store.agora || Date.now());
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status = 'pendente' AND promocao_pendente_em IS NULL AND created_at <")) {
    const corte = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => r.status === 'pendente' && !r.promocao_pendente_em && (!r.created_at || new Date(r.created_at).getTime() < corte)).map(clonar) };
  }
  if (s.startsWith("SELECT * FROM plano_pendencias WHERE status IN ('expirada', 'substituida')")) {
    const ref = new Date(p[0]).getTime();
    return { rows: store.rows.filter((r) => ['expirada', 'substituida'].includes(r.status) && !r.subscription_ended_at && !r.promocao_pendente_em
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
    return { rows: store.rows.filter((r) => r.status === 'aplicada' && r.recriar_pendente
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
    if ((company.asaas_subscription_id || null) !== (p[3] || null)) return { rows: [], rowCount: 0 };
    company.asaas_subscription_id = p[0]; company.next_billing_date = p[1];
    return { rows: [{ id: company.id }], rowCount: 1 };
  }
  if (company && s.startsWith('UPDATE companies SET last_payment_date = GREATEST(')) {
    company.last_payment_date = p[1];
    return { rows: [], rowCount: 1 };
  }
  if (company && s.startsWith('UPDATE companies SET billing_status = $2, next_billing_date = COALESCE')) {
    company.billing_status = p[1]; if (p[2]) company.next_billing_date = p[2];
    return { rows: [], rowCount: 1 };
  }
  if (company && s.startsWith('UPDATE companies SET next_billing_date = $2::date')) {
    if (company.asaas_subscription_id === p[2] && (!company.next_billing_date || company.next_billing_date < p[1])) company.next_billing_date = p[1];
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("SELECT to_char(MIN(o.due_date), 'YYYY-MM-DD') AS venc FROM assinatura_cobrancas o")) {
    const datas = (store.espelho || []).filter((o) => o.status === 'OVERDUE' && o.asaas_payment_id !== p[1]
      && !(p[2] || []).includes(o.asaas_subscription_id) && !(p[3] || []).includes(o.asaas_payment_id)).map((o) => o.due_date || '2026-01-01').sort();
    return { rows: [{ venc: datas[0] || null }] };
  }
  if (company && s.startsWith('UPDATE companies c SET billing_status = $4')) {
    const sobra = (store.espelho || []).some((o) => o.status === 'OVERDUE'
      && !(p[1] || []).includes(o.asaas_subscription_id) && !(p[2] || []).includes(o.asaas_payment_id));
    if (company.billing_status === 'overdue' && !sobra) {
      company.billing_status = p[3];
      return { rows: [{ id: company.id, is_primary: company.is_primary }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
  if (company && s.startsWith("UPDATE companies f SET billing_status = 'active'")) {
    if (company.is_primary && company.billing_status === 'active') store.filhasRecompostas = (store.filhasRecompostas || 0) + 1;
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
