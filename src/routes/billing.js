// ============================================================
// AURA. — F6: Asaas Billing Integration (Hybrid Checkout)
// Pix inline + Credit Card recurring via tokenization
// FIX: Added /billing/tokenize endpoint for card tokenization
// FIX: Desconto unificado 1/6 (2 meses grátis), endDate para anual cartão
// FIX: addressNumber no creditCardHolderInfo (tokenize + subscribe)
// FIX (02/05): address (logradouro) também no creditCardHolderInfo + logs de debug
// FIX (02/05): reutilizar token existente quando cartão já tokenizado
// FIX (03/05): cartão agora cobra primeira mensalidade IMEDIATAMENTE via POST /payments
//              (antes criava subscription com nextDueDate=amanhã, que ficava PENDING
//              e o cliente via "active" sem pagamento real). Subscription só agenda
//              próximas mensalidades a partir do mês seguinte. Status active só
//              quando primeira cobrança CONFIRMED/RECEIVED.
// PRICING 21/04: Negocio 199->169.90, Expansao 299->269.90
// PRICING 18/06: Negocio 169.90->169, Expansao 269.90->269 (alinhado a /planos)
// 15/06/2026: acessos extras (R$19/seat) agora entram no value cobrado
//             (plano + 19*extra_seats_granted), tanto na 1a cobrança quanto
//             na subscription recorrente. Cálculo em services/billingPricing.
//             asaas()/PLANS/getPlanValue movidos pra services compartilhados.
// 18/06/2026: PIX anual agora é subscription MONTHLY com endDate=12 meses
//             (valor mensal descontado). Bloco 'Pix a vista' removido.
//
// 13/07/2026 — CUPOM NO CHECKOUT (access_code no body):
//   Até aqui, access_codes.discount_pct e trial_days só eram lidos no
//   /auth/register — e o discount_pct nem lá tocava a cobrança. Um cupom de 50%
//   cobrava o valor cheio. Agora o código vale aqui, com dois efeitos:
//
//     discount_pct → PRIMEIRA mensalidade com desconto (só sobre o plano; o
//       acesso extra de R$19/seat continua cheio, mesma regra do desconto
//       anual). A subscription recorrente é criada com o valor CHEIO — não há
//       estado pra restaurar depois, nem job de expiração.
//
//     trial_days → NENHUMA cobrança hoje. O cartão é tokenizado e salvo e a
//       subscription já nasce agendada pra D+N (billing_status='trial',
//       trial_ends_at=D+N). É o formato da campanha de indicação: 30 dias
//       grátis com o cartão já cadastrado, então a conversão no fim do trial
//       não depende do cliente voltar e digitar cartão.
//
//   Ordem importa: reserva o uso do cupom ANTES de cobrar e libera se o Asaas
//   recusar — cobrança recusada não pode queimar o cupom do cliente.
//   Resgate auditado em coupon_redemptions (migration 228).
//
// 13/07/2026 — STUDIO NÃO TEM ESSENCIAL:
//   A vertical Studio exige Negócio+ (é o gate do app, em
//   app/studio/(estudio)/_layout.tsx). Mas o /subscribe aceitava qualquer
//   plano: um cliente com vertical_active='studio' podia assinar Essencial pelo
//   checkout — ou por uma chamada direta na API — e passar a pagar R$89 por um
//   produto que a tela dele sequer carrega. Pagou e não recebeu.
//   A regra agora vive AQUI, não só na tela (o mesmo tipo de bug que já nos
//   custou o checkout mostrando 74,17 e cobrando 93,17).
//
// 11/09/2026 — CUPOM COM DESCONTO POR VARIOS MESES (migration 326):
//   "R$ 50 de desconto nas 3 primeiras mensalidades do Negocio". Com
//   discount_months > 1 a assinatura no Asaas nasce JA descontada e o desconto
//   em andamento e registrado em subscription_discounts; a rotina
//   jobs/subscriptionDiscountJob.js devolve o valor cheio e avisa o cliente.
//   So no mensal. Trocar de plano ou cancelar durante o desconto perde o que
//   faltava (regra comercial). Assinar outro plano DEPOIS do fim do desconto
//   (ex.: o anual) segue o caminho normal — o desconto concluido nao interfere.
//   Cupom de 1 mes (inclusive o novo desconto em reais) segue a regra acima:
//   so a 1a cobranca.
//
// 12/10/2026 — CHEGADA AO CHECKOUT NO FUNIL DO TRIAL:
//   O self-service converteu 0 de 21 contas e nao havia como saber quem sequer
//   viu a tela de planos. O GET /status (a tela de checkout chama a cada
//   abertura) agora registra audit_log action='checkout.viewed' quando a
//   empresa esta sem cobranca ativa e sem trial valendo — no maximo um por
//   empresa a cada 24h, fire-and-forget (services/trialFunnel). A resposta do
//   status nao muda. Staff em modo admin nao conta.
//
// 19/10/2026 — CAMPANHA PRIMEIROMES REMOVIDA (decisao do Caio):
//   A campanha de 13/10 ("assine ate 31/10 e nao pague novembro") saiu do
//   produto: nada de cupom aplicado sozinho no /subscribe nem de regra de
//   calendario no /validate-coupon. O codigo esta desativado no banco
//   (access_codes.is_active=false), entao digitado ele volta "Cupom desativado.".
//   Quem ja resgatou fica como esta: a data gravada (trial_ends_at /
//   next_billing_date) e a assinatura na Asaas nao sao reescritas por nada aqui.
//   GET /promocao-ativa ficou so por compatibilidade (sempre elegivel:false).
//
// 14/10/2026 — ASSINATURA COM VALOR CUSTOMIZADO POR EMPRESA (migration 386):
//   A equipe combina um valor mensal total com o cliente (ex.: R$ 211,20 para
//   2 lojas no Negocio anual) e grava na Gestao Aura (PUT /admin/clients/:cid/
//   custom-subscription). O checkout e' o mesmo (PIX/cartao); o valor da
//   assinatura vem de billingPricing.valorDaAssinatura: o combinado quando
//   plano E ciclo batem, senao a tabela de sempre. O cupom segue como hoje,
//   calculado sobre esse valor. GET /billing/quote devolve o valor
//   por empresa para a tela mostrar o numero certo. Detalhes na migration 386.
//
// 11/11/2026 — ACESSOS DE FUNCIONARIO NO CHECKOUT (p-106, migration 445):
//   /quote, /validate-coupon e /subscribe aceitam extra_seats opcional (0 a 10)
//   = acessos PERMANENTES escolhidos. Sem o campo, tudo como antes
//   (extra_seats_granted). Com o campo: plano + R$ 19 x (escolhidos + acessos
//   de temporada ativos), cupom so no plano. O /subscribe NAO mexe em
//   extra_seats_granted: grava a pendencia ligada a assinatura/1a cobranca e o
//   webhook da Asaas libera no pagamento confirmado (services/acessosPendentes).
//   Assinatura ativa e em dia, mesmo plano e ciclo, acessos diferentes: 409
//   ASSINATURA_ATIVA (nao e' troca de plano). Valor combinado ignora o campo.
//
// 17/11/2026 — PERSONALIZADOS SEM ESSENCIAL TAMBEM FORA DA VERTICAL (p-195):
//   A trava de 13/07 valia so para vertical_active='studio'. Com a casa no
//   Negocio (p-189) a empresa sai da vertical e mantem
//   pdv_settings.studio_enabled = true; agora o Essencial e' recusado nos
//   dois casos, com a mesma mensagem e o mesmo stage 'plan_vertical', e o
//   GET /status devolve allowed_plans sem o Essencial tambem para ela.
//   Regra unica em services/planoMinimoDaFrente.js. Loja comum: nada muda.
// ============================================================

const express = require('express');
const router  = express.Router({ mergeParams: true });
const db      = require('../config/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { isCheckoutDue, recordCheckoutViewed } = require('../services/trialFunnel');
const { marcarTrialFixo } = require('../services/trialRegra');
const { asaas } = require('../services/asaasClient');
const {
  PLANS,
  ANNUAL_DISCOUNT,
  MIN_CHARGE_BRL,
  KARATE_DOJO_MONTHLY_BRL,
  SEAT_PRICE_BRL,
  getPlanValue,
  getTotalValue,
  getCouponDiscountAmount,
  valorDaAssinatura,
} = require('../services/billingPricing');
const {
  validateCoupon,
  checkCouponFits,
  reserveCoupon,
  releaseCoupon,
  recordRedemption,
} = require('../services/checkoutCoupon');
const subscriptionDiscount = require('../services/subscriptionDiscount');
const acessosPendentes = require('../services/acessosPendentes');
const { SEATS_PER_PLAN } = require('../services/memberSeats');
const { marcarEncerramentoPedido } = require('../services/assinaturasAsaas');
const planoPendente = require('../services/planoPendente');
const { planosExigidos, planoPermitido } = require('../services/planoMinimoDaFrente');
// 21/09/2026: o Asaas nao cobra cliente sem CPF/CNPJ e a maioria das empresas
// nao tem CNPJ cadastrado. O documento agora vem do checkout (cpf_cnpj).
const {
  ensureAsaasCustomer,
  companyHasTaxId,
  isTaxIdAsaasError,
  TAX_ID_REQUIRED_MSG,
} = require('../services/asaasCustomer');

function money(v) {
  return Math.round(Number(v) * 100) / 100;
}

function brl(v) {
  return 'R$ ' + Number(v).toFixed(2).replace('.', ',');
}

// Rotulo do cupom nas descricoes que o cliente ve na cobranca do Asaas.
function couponLabel(coupon, discountPct, discountValue) {
  const off = discountPct > 0 ? '-' + discountPct + '%' : '-' + brl(discountValue);
  return ' — cupom ' + coupon.code + ' (' + off + ')';
}

// Quanto o cupom abate da mensalidade. Cupom de dias gratis nao abate nada:
// nao ha cobranca imediata (ver checkoutCoupon.js).
// baseValue: so com valor combinado da empresa — o cupom incide sobre ele em
// vez do valor de tabela do plano (null = comportamento de sempre).
function couponDiscountAmount(coupon, plan, cycle, billingType, baseValue = null) {
  if (!coupon || coupon.trial_days > 0) return 0;
  return getCouponDiscountAmount(plan, cycle, billingType, {
    discountPct: coupon.discount_pct,
    discountValue: coupon.discount_value,
    baseValue,
  }) || 0;
}

// Plano minimo de quem tem a frente Personalizados: vertical Studio OU
// pdv_settings.studio_enabled (p-195). Regra unica em
// services/planoMinimoDaFrente.js; loja comum sem restricao.

// ── F3c: flag do gate do plano Aura Dojô (default OFF). Com OFF, o gate
// NUNCA exige pagamento (required:false), mas ainda devolve os valores pra
// tela exibir o preço. Nada muda para federação/varejo.
function dojoGateEnabled() {
  const v = String(process.env.DOJO_GATE_ENABLED || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

// GET /billing/karate-gate para company vertical karate_dojo. Responde no
// formato do plano dojô (required/plan/amount/seats/seat_amount/total/...).
// required=true SÓ com a flag ligada E billing inativo/atrasado E trial
// expirado E sem bypass de conta interna. is_staff (equipe, do banco) NUNCA é gated
// — mesmo espírito do gate da federação, que também não gateia conta interna.
// amount vem de billingPricing (fonte única) — mudar o preço lá reflete aqui.
function karateDojoGate(c, res) {
  const extraSeats = parseInt(c.extra_seats_granted, 10) || 0;
  const amount = KARATE_DOJO_MONTHLY_BRL;
  const seatAmount = SEAT_PRICE_BRL;
  const total = Math.round((amount + extraSeats * seatAmount) * 100) / 100;

  const now = new Date();
  const trialActive = c.trial_ends_at && new Date(c.trial_ends_at) > now;
  const active = c.billing_status === 'active';
  const overdue = c.billing_status === 'overdue';
  const isStaff = c.is_staff === true; // equipe Aura (users.is_staff) — nunca gated

  let required = false;
  if (dojoGateEnabled() && !isStaff) {
    // billing inativo (não active) E trial expirado — ou overdue explícito.
    required = overdue || (!active && !trialActive);
  }

  return res.json({
    required,
    plan: 'dojo',
    amount,
    seats: extraSeats,
    seat_amount: seatAmount,
    total,
    trial_ends_at: c.trial_ends_at || null,
    billing_status: c.billing_status || null,
  });
}

// ── Acessos de funcionário no checkout (p-106, 11/11/2026) ─────────────────
// Sem extra_seats na requisição: exatamente o de sempre (extra_seats_granted,
// que ja inclui os acessos de temporada). Com extra_seats: a escolha e' de
// acessos PERMANENTES e os de temporada ativos se somam por cima (nunca
// apagados nem cobrados em dobro). Valor combinado (pricing.custom) ignora a
// escolha: o combinado ja inclui os acessos. Ver services/acessosPendentes.
//
// Devolve { pricing, acessos, resposta }:
//   acessos.cobrados  quantos acessos entram no valor (R$ 19 cada)
//   acessos.escolhido true quando a escolha do app vale (e vira pendencia)
//   resposta          campos de acessos para espalhar na resposta
async function precoComAcessos(company, plan, cycle, billingType, escolha) {
  const granted = parseInt(company.extra_seats_granted, 10) || 0;
  if (!escolha || !escolha.presente) {
    return {
      pricing: valorDaAssinatura(company, plan, cycle, billingType, granted),
      acessos: { escolhido: false, cobrados: granted },
      resposta: { extra_seats: granted },
    };
  }
  const legado = valorDaAssinatura(company, plan, cycle, billingType, granted);
  if (legado && legado.custom) {
    return {
      pricing: legado,
      acessos: { escolhido: false, ignorado: true, cobrados: granted },
      resposta: { extra_seats: granted, extra_seats_ignored: true },
    };
  }
  const temporada = await acessosPendentes.acessosDeTemporadaAtivos(company.id);
  const permanentes = escolha.valor;
  const cobrados = permanentes + temporada;
  return {
    pricing: valorDaAssinatura(company, plan, cycle, billingType, cobrados),
    acessos: {
      escolhido: true,
      permanentes,
      temporada,
      cobrados,
      permanentesAtuais: Math.max(granted - temporada, 0),
    },
    resposta: {
      extra_seats: permanentes,
      season_extra_seats: temporada,
      charged_extra_seats: cobrados,
      seat_price: SEAT_PRICE_BRL,
    },
  };
}

function erroExtraSeats(res, escolha) {
  return res.status(400).json({ error: escolha.erro, code: 'EXTRA_SEATS_INVALIDO', stage: 'extra_seats' });
}

const MSG_ASSINATURA_ATIVA =
  'Sua assinatura já está ativa e em dia, então os acessos de funcionário não mudam pelo checkout. ' +
  'Fale com a equipe Aura pelo WhatsApp de ajuda e a gente ajusta para você, sem precisar assinar de novo. ' +
  'Durante a temporada, você também pode contratar o acesso de funcionário para a temporada.';

// Depois que a assinatura nova existe na Asaas: grava a escolha como pendente
// (libera so no webhook do pagamento) ou, sem escolha, limpa pendencia velha
// de uma assinatura que o /subscribe acabou de apagar. Sem pendencia e sem
// escolha: nenhuma escrita (o caminho de sempre nao muda).
async function registrarPendencia(company, acessos, { subscriptionId = null, paymentId = null } = {}) {
  if (acessos.escolhido) {
    await acessosPendentes.gravarPendencia(company.id, { qty: acessos.permanentes, subscriptionId, paymentId });
    console.log('[BILLING] Acessos pendentes ate o pagamento — company=' + company.id + ' permanentes=' +
      acessos.permanentes + ' temporada=' + acessos.temporada + ' sub=' + subscriptionId + ' pay=' + paymentId);
    return;
  }
  if (acessosPendentes.pendenteDe(company) !== null) {
    await acessosPendentes.gravarPendencia(company.id, { qty: null });
  }
}

// E3: trocar de plano durante um desconto de varios meses perde o que faltava
// (regra comercial 11/09). Chamado SO depois de a assinatura nova existir e
// ser gravada, e ANTES de registrar o desconto da nova (senao perderia os dois).
async function perderDescontoNaTroca(company) {
  if (!company.asaas_subscription_id) return;
  const lost = await subscriptionDiscount.loseDiscount(db, company.id, 'plan_change');
  if (lost) console.log('[BILLING] Desconto em andamento perdido na troca de assinatura — company=' + company.id);
}

const MSG_PIX_INDISPONIVEL =
  'Não foi possível gerar o Pix agora. Nada mudou na sua assinatura; tente de novo em instantes.';
const MSG_TROCA_FALHOU =
  'Não foi possível concluir a troca de plano agora. Nada mudou na sua assinatura; tente de novo em instantes.';

const nomeDoPlano = (p) => (PLANS[p] && PLANS[p].name) || p;

function addDaysIso(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

// GET /billing/status
router.get('/status', requireAuth, async (req, res) => {
  try {
    // 11/09: desconto de varios meses ainda valendo, na MESMA ida ao banco (a
    // tela chama esta rota a cada abertura). Serve para mostrar "R$ 119 ate
    // dd/mm" e para avisar que trocar de plano perde o desconto. Mesmo filtro
    // de subscriptionDiscount.findDiscountInEffect. Pre-migration 326: 42P01.
    let rows;
    try {
      ({ rows } = await db.query(
        `SELECT c.*,
                (SELECT json_build_object(
                          'code', d.code,
                          'discount_amount', d.discount_amount,
                          'months', d.months,
                          'first_full_due_date', to_char(d.first_full_due_date, 'YYYY-MM-DD'))
                   FROM subscription_discounts d
                  WHERE d.company_id = c.id
                    AND d.asaas_subscription_id = c.asaas_subscription_id
                    AND d.status IN ('active', 'restored')
                    AND d.first_full_due_date > CURRENT_DATE
                  ORDER BY d.created_at DESC
                  LIMIT 1) AS subscription_discount,
                -- E3: troca de plano aguardando pagamento (migration 482), na
                -- mesma ida ao banco. Antes da 482 cai no fallback abaixo (42P01).
                (SELECT row_to_json(pp)
                   FROM plano_pendencias pp
                  WHERE pp.company_id = c.id AND pp.status = 'pendente'
                  LIMIT 1) AS pending_change_row
           FROM companies c
          WHERE c.id = $1`,
        [req.params.id]
      ));
    } catch (err) {
      if (err.code !== '42P01') throw err;
      ({ rows } = await db.query('SELECT * FROM companies WHERE id=$1', [req.params.id]));
    }
    if (!rows.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const c = rows[0];
    const trialActive = c.trial_ends_at && new Date(c.trial_ends_at) > new Date();
    const daysLeft = trialActive ? Math.ceil((new Date(c.trial_ends_at) - new Date()) / 86400000) : 0;

    // 12/10/2026: funil do trial — chegou ao checkout sem cobranca nem trial.
    // Sem await: o registro nunca atrasa nem derruba o status.
    // 17/10/2026: só o role 'admin' do token é staff; companyRole 'admin' é
    // também o papel de um membro comum e não pode tirar o cliente da conta.
    const isStaffAdmin = !!(req.user && req.user.role === 'admin');
    if (!isStaffAdmin && isCheckoutDue(c)) {
      Promise.resolve()
        .then(() => recordCheckoutViewed({ companyId: c.id || req.params.id, userId: (req.user && req.user.id) || null, company: c }))
        .catch(() => {});
    }

    // E3: troca de plano aguardando o pagamento (Pix gerado ou cartao em
    // analise). companies segue no plano de antes ate a confirmacao; o app
    // conclui "pago" quando esta pendencia some e o plano muda.
    const pendente = c.pending_change_row || null;

    const d = c.subscription_discount;
    const discount = d ? {
      code: d.code,
      discount_amount: money(d.discount_amount),
      months: d.months,
      first_full_due_date: d.first_full_due_date,
    } : null;

    res.json({
      discount,
      plan: c.plan || 'essencial',
      billing_status: c.billing_status || (trialActive ? 'trial' : 'inactive'),
      billing_cycle: c.billing_cycle || 'monthly',
      trial_active: !!trialActive,
      trial_days_left: daysLeft,
      trial_ends_at: c.trial_ends_at || null,
      next_billing_date: c.next_billing_date || null,
      has_payment_method: !!c.asaas_subscription_id,
      // 21/09: empresa sem CNPJ valido — o checkout precisa pedir CPF/CNPJ
      // (o Asaas nao gera cobranca sem documento).
      needs_cpf_cnpj: !companyHasTaxId(c),
      // 13/07: a tela precisa saber que Essencial nao e opcao pra esta empresa.
      vertical_active: c.vertical_active || null,
      // 17/11 (p-195): tambem para quem tem studio_enabled fora da vertical.
      allowed_plans: planosExigidos(c) || Object.keys(PLANS),
      pending_change: planoPendente.descreverPendencia(pendente),
    });
  } catch (err) {
    console.error('[BILLING] Status error:', err.message);
    res.status(500).json({ error: 'Erro ao buscar status' });
  }
});

// POST /billing/checkout-viewed (17/10/2026, t2-04)
// A tela de checkout do app avisa que abriu (uma vez por abertura da tela).
// Até aqui o único registro de `checkout.viewed` vinha do GET /status e só
// para conta COM trial vencido (isCheckoutDue) — quem abria o checkout ainda
// dentro do trial, justamente o degrau "Viram checkout" do painel, nunca
// aparecia (0 eventos para 30 cadastros). Aqui conta toda empresa sem
// cobrança ativa, com ou sem trial valendo. No máximo uma linha por empresa
// a cada 24h (services/trialFunnel); staff em modo admin não conta.
// Resposta: { registrado } — false quando o limite das 24h, a cobrança ativa
// ou o modo admin impediram a linha. Corpo opcional, ignorado.
router.post('/checkout-viewed', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT id, plan, billing_status, trial_ends_at FROM companies WHERE id = $1',
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const c = rows[0];
    // Staff = role 'admin' no token. companyRole === 'admin' também é o papel
    // de um membro comum da empresa (role_label), que é cliente e deve contar.
    const isStaffAdmin = !!(req.user && req.user.role === 'admin');
    if (isStaffAdmin || c.billing_status === 'active') return res.json({ registrado: false });
    const registrado = await recordCheckoutViewed({
      companyId: c.id,
      userId: (req.user && req.user.id) || null,
      company: c,
      origem: 'tela',
    });
    res.json({ registrado });
  } catch (err) {
    console.error('[BILLING] checkout-viewed error:', err.message);
    res.status(500).json({ error: 'Erro ao registrar' });
  }
});

// GET /billing/karate-gate — estado BINÁRIO do gate de cobrança da federação
// karatê (checkout "invisível"): 'ok' quando em dia; 'blocked' no vencimento /
// atraso. Plano Negócio, sem seleção de plano. Read-only — não cria cobrança
// nem toca no Asaas; só interpreta o estado já mantido pelo webhook
// (billing_status) + datas.
//
// 16/07/2026: o valor NÃO é mais uma constante própria (AMOUNT = 169). Isso
// duplicava a fonte de verdade que já existe em billingPricing.js — a mesma
// família de bug que já mordeu este produto (vertical × vertical_active,
// affiliation_model × karate_annuity_plan, remoteRows × rows...). O
// /subscribe cobra getTotalValue(plan, cycle, billing_type, extraSeats) =
// plano + R$19 × extra_seats_granted; o gate agora deriva o MESMO valor, pro
// mesmo plano/ciclo que o botão desta tela vai assinar (negocio, monthly).
// Assim, mudar o preço em PLANS.negocio.monthly já reflete aqui sem precisar
// tocar nesta rota — e se a federação ganhar acesso extra, o número mostrado
// na tela já é o que o Asaas vai cobrar (billing_type não afeta o valor,
// ver applyCycle em billingPricing.js — 'PIX' aqui é só placeholder).
router.get('/karate-gate', requireAuth, async (req, res) => {
  try {
    // SELECT * (não lista de colunas) de propósito: extra_seats_granted pode
    // não existir pré-migration 110. Uma lista explícita de colunas quebraria
    // a query inteira com 42703 nesse caso; SELECT * simplesmente devolve a
    // coluna ausente como undefined, e o parseInt(...) || 0 abaixo (mesmo
    // padrão do /subscribe e do /validate-coupon) cobre isso com segurança.
    const { rows } = await db.query(
      `SELECT * FROM companies WHERE id=$1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const c = rows[0];

    // F3c: company da vertical dojô responde no formato do plano Aura Dojô
    // (R$140 + seats), atrás da flag DOJO_GATE_ENABLED. Federação/varejo
    // seguem exatamente como antes (regressão coberta por teste).
    if (c.vertical === 'karate_dojo' || c.vertical_active === 'karate_dojo') {
      return karateDojoGate(c, res);
    }

    const extraSeats = parseInt(c.extra_seats_granted, 10) || 0;
    const AMOUNT = getTotalValue('negocio', 'monthly', 'PIX', extraSeats);
    const now = new Date();
    const dueRaw = c.next_billing_date || c.trial_ends_at || null;

    // Regra binária, sem avisos prévios: a federação está EM DIA (invisível) só
    // quando a assinatura está paga (billing_status='active') OU ainda dentro do
    // trial. Qualquer outro estado — overdue, pending (PIX aguardando), inactive,
    // trial expirado — BLOQUEIA. (Assim gerar o PIX não desbloqueia antes do
    // pagamento; o webhook confirma → 'active' → gate some.)
    const overdue = c.billing_status === 'overdue';
    const trialActive = c.trial_ends_at && new Date(c.trial_ends_at) > now;
    const active = c.billing_status === 'active';
    // 'overdue' (Asaas marcou cobrança vencida) SEMPRE bloqueia, mesmo se o
    // trial_ends_at ainda for futuro. Fora disso: em dia = active OU trial vigente.
    const blocked = overdue || (!active && !trialActive);

    res.json({
      state: blocked ? 'blocked' : 'ok',
      amount: AMOUNT,
      extra_seats: extraSeats,
      billing_status: c.billing_status || null,
      due_date: dueRaw || null,
      has_subscription: !!c.asaas_subscription_id,
    });
  } catch (err) {
    console.error('[BILLING] karate-gate error:', err.message);
    res.status(500).json({ error: 'Erro ao buscar estado de cobranca' });
  }
});

// POST /billing/tokenize — Tokenize credit card via Asaas
// Card data flows through server but is NEVER stored
// Returns only the token for use in /subscribe
router.post('/tokenize', requireAuth, requireRole('client', 'admin'), async (req, res) => {
  const {
    card_number, card_expiry_month, card_expiry_year, card_ccv,
    holder_name, holder_cpf, holder_postal_code, holder_address_number, holder_address,
    cpf_cnpj,
  } = req.body;

  if (!card_number || !card_expiry_month || !card_expiry_year || !card_ccv || !holder_name) {
    return res.status(400).json({ error: 'Dados do cartao incompletos' });
  }

  // Hoisted so catch block pode acessar para recuperar token existente
  let company = null;
  let customerId = null;

  try {
    const { rows: companies } = await db.query('SELECT * FROM companies WHERE id=$1', [req.params.id]);
    if (!companies.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    company = companies[0];

    const { rows: users } = await db.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    const user = users[0];

    // Sem CNPJ na empresa, o CPF do titular preenche o documento do cliente.
    customerId = await ensureAsaasCustomer(company, user, { taxId: cpf_cnpj, fallbackTaxId: holder_cpf });

    // Log sanitizado — nunca logar dados de cartão
    console.log('[BILLING] Tokenize for company ' + company.id + ' — holderInfo:', JSON.stringify({
      hasName: !!holder_name,
      hasCpf: !!holder_cpf,
      hasPostalCode: !!holder_postal_code,
      addressNumber: holder_address_number || '(empty)',
      address: holder_address || '(empty)',
    }));

    const tokenData = await asaas('POST', '/creditCard/tokenize', {
      customer: customerId,
      creditCard: {
        holderName: holder_name,
        number: card_number.replace(/\D/g, ''),
        expiryMonth: String(card_expiry_month).padStart(2, '0'),
        expiryYear: String(card_expiry_year).length === 2 ? '20' + card_expiry_year : String(card_expiry_year),
        ccv: String(card_ccv),
      },
      creditCardHolderInfo: {
        name: holder_name,
        email: user.email,
        cpfCnpj: (holder_cpf || company.cnpj || company.cpf || '').replace(/\D/g, ''),
        postalCode: holder_postal_code || company.address_zip || undefined,
        addressNumber: holder_address_number || undefined,
        address: holder_address || undefined,
        phone: user.phone || undefined,
      },
    });

    // Return ONLY the token — never the card data
    console.log('[BILLING] Card tokenized for company ' + company.id + ', brand: ' + (tokenData.creditCardBrand || 'unknown'));

    res.json({
      credit_card_token: tokenData.creditCardToken,
      credit_card_brand: tokenData.creditCardBrand || null,
      credit_card_last4: tokenData.creditCardNumber || null,
    });
  } catch (err) {
    // Cartão já tokenizado no Asaas (ocorre quando o cliente foi deletado e recriado
    // mas o token do cartão ainda existe). Busca o token existente e reutiliza.
    const msg = (err.message || '').toLowerCase();
    const isAlreadyTokenized = msg.includes('já tokenizado') || msg.includes('ja tokenizado') || msg.includes('already tokenized');
    if (isAlreadyTokenized && customerId) {
      try {
        console.log('[BILLING] Card already tokenized — fetching existing token for customer ' + customerId);
        const existing = await asaas('GET', '/creditCards?customer=' + customerId);
        const card = existing?.data?.[0];
        if (card?.creditCardToken) {
          console.log('[BILLING] Reusing existing token for company ' + (company?.id || '?') + ', brand: ' + (card.creditCardBrand || 'unknown'));
          return res.json({
            credit_card_token: card.creditCardToken,
            credit_card_brand: card.creditCardBrand || null,
            credit_card_last4: card.creditCardNumber || null,
          });
        }
      } catch (fetchErr) {
        console.error('[BILLING] Failed to fetch existing token:', fetchErr.message);
      }
    }
    console.error('[BILLING] Tokenize error:', err.message);
    res.status(400).json({ error: err.message || 'Erro ao tokenizar cartao', stage: err.stage });
  }
});

// GET /billing/promocao-ativa — SO COMPATIBILIDADE (19/10/2026).
// A campanha PRIMEIROMES foi removida. O app antigo em cache ainda chama esta
// rota e esconde o aviso quando elegivel=false; por isso ela responde sempre o
// mesmo formato com os campos nulos, sem ler o banco. Pode sair quando o app
// sem o hook usePromocaoAtiva estiver no ar.
const PROMOCAO_INATIVA = Object.freeze({
  codigo: null,
  titulo: null,
  descricao: null,
  termina_em: null,
  primeira_cobranca_em: null,
  elegivel: false,
});
router.get('/promocao-ativa', requireAuth, (req, res) => {
  res.json({ ...PROMOCAO_INATIVA });
});

// GET /billing/quote?plan=&cycle=&billing_type= — valor RECORRENTE da assinatura
// DESTA empresa para o plano/ciclo/forma escolhidos (14/10/2026). E' o numero
// que o /subscribe vai cobrar (mesma funcao: valorDaAssinatura), para o
// checkout mostrar o valor certo, inclusive o valor combinado com a equipe.
// custom diz se e' o valor combinado; table_value o que a tabela cobraria
// (plano + acessos extras). Cupom nao entra aqui (vem do /validate-coupon).
// A observacao interna do combinado
// NUNCA vai na resposta (e' da equipe).
router.get('/quote', requireAuth, async (req, res) => {
  const plan = String(req.query.plan || '').toLowerCase();
  const cycle = req.query.cycle === 'annual' ? 'annual' : 'monthly';
  const billingType = String(req.query.billing_type || 'PIX').toUpperCase() === 'CREDIT_CARD' ? 'CREDIT_CARD' : 'PIX';
  if (!PLANS[plan]) {
    return res.status(400).json({ error: 'Plano invalido. Opcoes: ' + Object.keys(PLANS).join(', ') });
  }
  // p-106: extra_seats opcional (0 a 10) = acessos permanentes escolhidos.
  const escolha = acessosPendentes.lerExtraSeats(req.query.extra_seats);
  if (escolha.erro) return erroExtraSeats(res, escolha);
  try {
    const { rows } = await db.query('SELECT * FROM companies WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const company = rows[0];
    const { pricing, resposta } = await precoComAcessos(company, plan, cycle, billingType, escolha);
    // p-106: so com extra_seats, o que o seletor precisa (o app pode abrir
    // com extra_seats=0 para ler current_extra_seats). Sem o campo a resposta
    // e' exatamente a de sempre.
    const seletor = {};
    if (escolha.presente) {
      const granted = parseInt(company.extra_seats_granted, 10) || 0;
      seletor.current_extra_seats = pricing.custom
        ? granted
        : Math.max(granted - (resposta.season_extra_seats || 0), 0);
      seletor.pending_extra_seats = acessosPendentes.pendenteDe(company);
      seletor.max_extra_seats = acessosPendentes.MAX_EXTRA_SEATS;
      seletor.seat_price = SEAT_PRICE_BRL;
      // Acessos que o plano ja inclui, contando o do titular (1 / 3 / 5).
      seletor.plan_included_seats = SEATS_PER_PLAN[plan] || 1;
    }
    res.json({
      plan,
      cycle,
      billing_type: billingType,
      value: pricing.value,
      custom: pricing.custom,
      table_value: pricing.table_value,
      ...resposta,
      ...seletor,
    });
  } catch (err) {
    console.error('[BILLING] quote error:', err.message);
    res.status(500).json({ error: 'Erro ao calcular valor' });
  }
});

// POST /billing/validate-coupon — checagem do cupom ANTES de assinar.
// Autenticada e por empresa (diferente do /auth/validate-code publico, que e do
// cadastro): aqui a gente ja sabe QUEM esta resgatando, entao da pra barrar
// resgate repetido da mesma empresa e devolver o valor exato que sera cobrado.
router.post('/validate-coupon', requireAuth, requireRole('client', 'admin'), async (req, res) => {
  const { code, plan, cycle = 'monthly', billing_type = 'PIX' } = req.body || {};
  // p-106: extra_seats opcional (0 a 10) = acessos permanentes escolhidos.
  const escolha = acessosPendentes.lerExtraSeats((req.body || {}).extra_seats);
  if (escolha.erro) return erroExtraSeats(res, escolha);

  try {
    const { rows: companies } = await db.query('SELECT * FROM companies WHERE id=$1', [req.params.id]);
    if (!companies.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const company = companies[0];

    const coupon = await validateCoupon(code, company.id);
    if (!coupon.valid) {
      return res.json({ valid: false, error: coupon.error });
    }

    const selectedPlan = PLANS[plan] ? plan : (company.plan || 'essencial');

    const fitError = checkCouponFits(coupon, { plan: selectedPlan, cycle });
    if (fitError) return res.json({ valid: false, error: fitError });
    if (coupon.discount_months > 1 && !(await subscriptionDiscount.discountTableReady(db))) {
      return res.json({ valid: false, error: 'Este cupom ainda não pode ser usado. Tente novamente mais tarde.' });
    }

    // 14/10: valor combinado da empresa (quando plano e ciclo batem) substitui
    // plano + acessos extras; o cupom incide sobre ele.
    // p-106: com extra_seats, plano + R$ 19 x (escolhidos + temporada); sem, o de sempre.
    const { pricing, resposta: acessosResposta } = await precoComAcessos(company, selectedPlan, cycle, billing_type, escolha);
    const recurring = pricing.value;
    const discountAmount = couponDiscountAmount(coupon, selectedPlan, cycle, billing_type, pricing.custom ? recurring : null);
    const first = coupon.trial_days > 0 ? 0 : money(recurring - discountAmount);

    // Data prevista da 1a mensalidade cheia (mesma conta do /subscribe).
    const firstDue = billing_type === 'CREDIT_CARD' ? addDaysIso(0) : addDaysIso(1);
    const months = coupon.trial_days > 0 ? 0 : coupon.discount_months;

    res.json({
      valid: true,
      code: coupon.code,
      type: coupon.type,
      discount_pct: coupon.discount_pct,
      discount_value: coupon.discount_value,
      discount_months: coupon.discount_months,
      trial_days: coupon.trial_days,
      // O que o cliente paga HOJE e o que ele passa a pagar depois.
      first_charge_value: first,
      recurring_value: recurring,
      first_charge_date: coupon.trial_days > 0 ? addDaysIso(coupon.trial_days) : addDaysIso(0),
      // O que o cupom abate da 1a mensalidade (dias gratis: ela inteira).
      discount_amount: coupon.trial_days > 0 ? recurring : discountAmount,
      // Desconto de varios meses: valor de cada mensalidade com desconto e
      // quando comeca a cheia. Para cupom de 1 mes, discounted_months = 1.
      discounted_value: coupon.trial_days > 0 ? null : first,
      discounted_months: months,
      first_full_charge_date: months > 0 ? subscriptionDiscount.addMonthsIso(firstDue, months) : null,
      ...acessosResposta,
      // p-106: so com extra_seats (aditivo), para o app esconder o seletor no combinado.
      ...(escolha.presente ? { custom: pricing.custom } : {}),
    });
  } catch (err) {
    console.error('[BILLING] validate-coupon error:', err.message);
    res.status(500).json({ error: 'Erro ao validar cupom' });
  }
});

// POST /billing/subscribe
router.post('/subscribe', requireAuth, requireRole('client', 'admin'), async (req, res) => {
  const {
    plan,
    billing_type = 'PIX',
    cycle = 'monthly',
    end_date,
    access_code,
    cpf_cnpj,
    credit_card_token,
    credit_card_holder_name,
    credit_card_holder_cpf,
    credit_card_holder_postal_code,
    credit_card_holder_address_number,
    credit_card_holder_address,
  } = req.body;

  // F3c: plano Aura Dojô (SaaS R$140 via conta Asaas MÃE) — ramo próprio,
  // FORA de PLANS do varejo. Delega ANTES da validação de PLANS (que
  // rejeitaria 'dojo'). requireAuth/requireRole já rodaram nesta rota.
  if (plan === 'dojo') {
    return require('../services/dojoSaasCheckout').subscribeDojoSaas(req, res);
  }

  if (!plan || !PLANS[plan]) {
    return res.status(400).json({ error: 'Plano invalido. Opcoes: essencial, negocio, expansao' });
  }
  if (billing_type === 'CREDIT_CARD' && !credit_card_token) {
    return res.status(400).json({ error: 'credit_card_token obrigatorio para cartao' });
  }
  // p-106: extra_seats opcional (0 a 10) = acessos permanentes escolhidos.
  const escolha = acessosPendentes.lerExtraSeats(req.body.extra_seats);
  if (escolha.erro) return erroExtraSeats(res, escolha);

  // Validacao de valor do plano (sem seats ainda — seats dependem da empresa).
  const planValue = getPlanValue(plan, cycle, billing_type);
  if (planValue === null) return res.status(400).json({ error: 'Erro ao calcular valor' });

  // Cupom reservado — precisa ser liberado se qualquer coisa falhar depois.
  let reservedCouponId = null;
  // E3: o que existe na Asaas sem estar amarrado a nada ainda. Se uma excecao
  // (banco, por exemplo) estourar nessa janela, o catch encerra a assinatura
  // nova (ou, com cartao ja capturado, grava a pendencia para o webhook/job
  // aplicar) e a tela nunca recebe um erro que convide a tentar de novo e
  // cobrar outra vez.
  let novaNoAr = null;          // { companyId, id, plan, cycle, billingType, valor }
  let recuperarCartaoPago = null; // async () => { nova, substituidas } — cartao ja capturado
  let anteriorLiberada = null;  // pendente cujo cupom foi devolvido para validar o novo
  let trocaAmarrada = false;    // a troca nova ja esta gravada (pendencia ou empresa)

  try {
    const { rows: companies } = await db.query('SELECT * FROM companies WHERE id=$1', [req.params.id]);
    if (!companies.length) return res.status(404).json({ error: 'Empresa nao encontrada' });
    const company = companies[0];

    // ── Studio nao tem Essencial ──────────────────────────────
    // A vertical exige Negocio+. Sem esta trava, o cliente Studio podia assinar
    // Essencial (R$89) e cair num app que nao carrega o Studio: pagou e nao
    // recebeu. Regra no backend, nao so na tela.
    // 17/11 (p-195): vale tambem para quem tem pdv_settings.studio_enabled
    // fora da vertical (casa no Negocio): mesma mensagem, mesmo stage.
    if (!planoPermitido(company, plan)) {
      const allowed = planosExigidos(company);
      return res.status(400).json({
        error: 'O Aura Studio exige o plano Negocio ou superior.',
        stage: 'plan_vertical',
        vertical_active: company.vertical_active,
        allowed_plans: allowed,
      });
    }

    // E3 (migration 482): sem a tabela da pendencia a troca nao teria onde
    // esperar o pagamento. Recusa ANTES de tocar a Asaas.
    if (!(await planoPendente.disponivel())) {
      return res.status(503).json({
        error: 'A troca de plano ainda não está disponível. Tente novamente em instantes.',
        code: 'MIGRATION_PENDING',
        stage: 'plano_pendente',
      });
    }

    // 14/10/2026: valor da assinatura — o combinado da empresa quando plano e
    // ciclo batem, senao plano + acessos extras (tabela). Calculado ANTES de
    // tocar a Asaas: valor combinado abaixo do minimo do provedor e' recusado
    // aqui e nao cria cliente nem cobranca.
    // 15/06/2026: acessos extras pagos (R$19/seat) entram no valor cobrado.
    // Cliente sem seat extra → extraSeats=0 → value identico ao de antes.
    // Coluna pode nao existir pre-migration 110 → undefined → 0 (seguro).
    // 11/11/2026 (p-106): com extra_seats, os acessos cobrados sao os
    // escolhidos + os de temporada ativos; sem, extra_seats_granted como sempre.
    const { pricing, acessos, resposta: acessosResposta } =
      await precoComAcessos(company, plan, cycle, billing_type, escolha);
    const extraSeats = acessos.cobrados;
    if (!pricing) return res.status(400).json({ error: 'Erro ao calcular valor' });
    // Com extra_seats: o app sabe se a escolha valeu (custom) e que ela so
    // libera com o pagamento. Sem extra_seats a resposta e' a de sempre.
    if (escolha.presente) acessosResposta.custom = pricing.custom;
    if (acessos.escolhido) acessosResposta.extra_seats_pending = true;

    if (acessos.escolhido) {
      // Sem a coluna da pendencia (pre-migration 445) a escolha nao teria
      // como liberar depois do pagamento: recusa ANTES de tocar a Asaas.
      if (!acessosPendentes.pendenciaDisponivel(company)) {
        return res.status(503).json({
          error: 'A escolha de acessos de funcionário ainda não está disponível. Tente novamente em instantes.',
          code: 'MIGRATION_PENDING',
          stage: 'extra_seats',
        });
      }
      // Assinatura ativa e em dia, mesmo plano e ciclo: nao e' troca de plano,
      // e' so mudar acessos — isso tem caminho proprio (temporada ou Gestao
      // Aura). Troca de plano/ciclo segue o fluxo de sempre, com a pendencia.
      const emDia = company.billing_status === 'active' && !!company.asaas_subscription_id;
      const mesmoPlano = company.plan === plan && (company.billing_cycle || 'monthly') === cycle;
      if (emDia && mesmoPlano && acessos.permanentes !== acessos.permanentesAtuais) {
        return res.status(409).json({
          error: MSG_ASSINATURA_ATIVA,
          code: 'ASSINATURA_ATIVA',
          stage: 'extra_seats',
          current_extra_seats: acessos.permanentesAtuais,
          season_extra_seats: acessos.temporada,
        });
      }
    }
    if (pricing.custom && pricing.value < MIN_CHARGE_BRL) {
      console.error('[BILLING] Valor combinado abaixo do minimo — company=' + company.id + ' valor=' + pricing.value);
      return res.status(400).json({
        error: 'O valor combinado desta assinatura esta abaixo do minimo de R$ ' + MIN_CHARGE_BRL +
               ' aceito pelo provedor. Fale com o suporte.',
        stage: 'valor_customizado',
      });
    }

    // E3: ANTES de cobrar ou criar qualquer coisa (Pix, cartao ou dias gratis):
    // a troca pendente desta loja ja foi paga e o webhook nao chegou? Promove e
    // responde isso; nunca cobra de novo. Sem resposta da Asaas, nao arrisca.
    const jaPaga = await planoPendente.promoverSePaga(company.id);
    if (jaPaga && jaPaga.indisponivel) {
      return res.status(502).json({ error: MSG_TROCA_FALHOU, stage: 'pending_check' });
    }
    if (jaPaga && jaPaga.erro) {
      return res.status(202).json({
        already_paid: true, confirmed: false, pending: true, charged_now: 0,
        pending_change: planoPendente.descreverPendencia(jaPaga.linha),
        payment_id: jaPaga.linha.asaas_payment_id, subscription_id: jaPaga.linha.asaas_subscription_id,
        message: 'Já recebemos o pagamento da sua troca de plano e estamos confirmando. Não é preciso pagar de novo.',
      });
    }
    if (jaPaga) {
      const paga = jaPaga.aplicada;
      console.log('[BILLING] Troca pendente ' + paga.id + ' ja estava paga — company=' + company.id + ', promovida sem nova cobranca');
      return res.status(200).json({
        already_paid: true, confirmed: true, charged_now: 0,
        plan: paga.plano, cycle: paga.ciclo, billing_type: paga.billing_type, plan_change_applied: paga.plano,
        payment_id: paga.asaas_payment_id, subscription_id: paga.asaas_subscription_id,
        message: 'O pagamento do plano ' + nomeDoPlano(paga.plano) + ' já foi confirmado e ele está ativo. ' +
          'Nada foi cobrado agora; para trocar de plano, é só escolher de novo.',
      });
    }

    const { rows: users } = await db.query('SELECT * FROM users WHERE id=$1', [req.user.id]);
    const user = users[0];

    // 21/09: documento digitado no checkout > CNPJ da empresa > CPF do titular.
    // Sem nenhum: 400 stage='cpf_cnpj' (tratado no catch) e a tela abre o campo.
    const customerId = await ensureAsaasCustomer(company, user, {
      taxId: cpf_cnpj,
      fallbackTaxId: credit_card_holder_cpf,
    });

    // Valor RECORRENTE (o que vai pra assinatura no Asaas). Cupom nao entra aqui.
    const value = pricing.value;
    // 14/10: valor combinado marcado na descricao para a equipe achar na Asaas.
    const seatsSuffix = (extraSeats > 0 ? ' + ' + extraSeats + ' acesso(s) extra' : '') +
                        (pricing.custom ? ' (valor combinado)' : '');

    // ── Cupom (13/07/2026) ────────────────────────────────────
    // 19/10/2026: so o cupom informado. Sem access_code nenhum cupom e
    // aplicado (a promocao automatica PRIMEIROMES foi removida).
    // E3: gerar outro Pix substitui a pendencia anterior. O uso de cupom que ela
    // reservou volta antes de validar o novo (cupom de uso unico nao pode
    // ficar preso na propria loja); se ela for paga mesmo assim, o resgate
    // reserva de novo ao confirmar.
    // So quando ha cupom novo a validar; se a troca nova nao andar, o `finally`
    // religa a reserva (nunca fica a pendente anterior sem o uso do cupom).
    if (access_code) {
      const pendenteAnterior = await planoPendente.buscarPendente(company.id);
      if (pendenteAnterior && await planoPendente.liberarCupomDaPendencia(pendenteAnterior)) anteriorLiberada = pendenteAnterior;
    }

    let coupon = null;
    if (access_code) {
      coupon = await validateCoupon(access_code, company.id);
      if (!coupon.valid) {
        return res.status(400).json({ error: coupon.error, stage: 'coupon' });
      }
    }
    const discountPct = coupon ? coupon.discount_pct : 0;
    const discountValue = coupon ? coupon.discount_value : 0;
    const discountMonths = coupon ? coupon.discount_months : 1;
    const trialDays = coupon ? coupon.trial_days : 0;
    // 11/09: desconto que vale em VARIAS mensalidades (a assinatura nasce descontada).
    const recurringDiscount = !!coupon && trialDays === 0 && discountMonths > 1;

    if (coupon) {
      const fitError = checkCouponFits(coupon, { plan, cycle });
      if (fitError) return res.status(400).json({ error: fitError, stage: 'coupon' });
    }
    // Sem a tabela nada devolveria o valor cheio: a assinatura ficaria
    // descontada para sempre. Recusa o cupom ate a migration 326 subir.
    if (recurringDiscount && !(await subscriptionDiscount.discountTableReady(db))) {
      return res.status(503).json({
        error: 'Este cupom ainda não pode ser usado. Tente novamente mais tarde.',
        stage: 'coupon',
      });
    }

    // Valor da PRIMEIRA cobranca (desconto so no plano). Com trial_days nao ha
    // cobranca imediata nenhuma — o desconto e ignorado de proposito (ver
    // comentario em checkoutCoupon.js).
    // Valor combinado: o cupom incide sobre ele (nao sobre a tabela do plano).
    const discountAmount = couponDiscountAmount(coupon, plan, cycle, billing_type, pricing.custom ? value : null);
    const firstValue = money(value - discountAmount);
    // Valor da ASSINATURA no Asaas: cheio, exceto no desconto de varios meses.
    const subscriptionValue = recurringDiscount ? firstValue : value;
    const couponSuffix = coupon && discountAmount > 0 ? couponLabel(coupon, discountPct, discountValue) : '';
    const recurringSuffix = recurringDiscount
      ? ' — cupom ' + coupon.code + ': ' + brl(discountAmount) + ' de desconto nas ' + discountMonths + ' primeiras mensalidades'
      : '';

    if (trialDays === 0 && discountAmount > 0 && firstValue < MIN_CHARGE_BRL) {
      return res.status(400).json({
        error: 'O desconto deixa a primeira mensalidade abaixo do minimo de R$ ' + MIN_CHARGE_BRL +
               ' aceito pelo provedor. Use um cupom de dias gratis para isentar o periodo.',
        stage: 'coupon',
      });
    }

    // Reserva o uso ANTES de cobrar. Se o Asaas recusar, liberamos (finally/catch).
    if (coupon) {
      const reserved = await reserveCoupon(coupon.id);
      if (!reserved) {
        return res.status(409).json({ error: 'Cupom esgotado.', stage: 'coupon' });
      }
      reservedCouponId = coupon.id;
    }

    // E3 (29/11/2026): a assinatura atual NAO e mais apagada aqui. Antes, o
    // DELETE vinha antes de criar a nova e o erro era ignorado: quem gerava o
    // Pix e desistia ficava sem assinatura. Agora a antiga so e cancelada
    // depois de a nova existir E o pagamento ser aceito (cartao aprovado, dias
    // gratis) ou confirmado pelo webhook (Pix, cartao em analise), em
    // services/planoPendente. Desconto de varios meses (loseDiscount) e marca
    // de encerramento da Aura (tq-73) seguem junto com o cancelamento.

    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowStr = tomorrow.toISOString().split('T')[0];

    // Data da primeira cobranca: hoje (ou amanha no Pix) — ou D+N com cupom de
    // dias gratis.
    const trialEndsStr = trialDays > 0 ? addDaysIso(trialDays) : null;
    // Texto do periodo gratis nas descricoes que o cliente ve no Asaas.
    const freeSuffix = trialDays > 0
      ? ' — ' + trialDays + ' dias gratis (' + coupon.code + ')'
      : '';
    const freeMessage = trialDays > 0
      ? trialDays + ' dias gratis ativados! A primeira cobranca sera em ' + trialEndsStr + '.'
      : undefined;

    const cardHolderInfo = credit_card_holder_name ? {
      name: credit_card_holder_name,
      cpfCnpj: (credit_card_holder_cpf || company.cnpj || company.cpf || '').replace(/\D/g, ''),
      email: user.email,
      phone: user.phone || undefined,
      postalCode: credit_card_holder_postal_code || company.address_zip || undefined,
      addressNumber: credit_card_holder_address_number || undefined,
      address: credit_card_holder_address || undefined,
    } : undefined;

    // ════════════════════════════════════════════════════════════════
    // CARTAO + CUPOM DE DIAS GRATIS: nao cobra nada agora.
    // O cartao ja fica salvo (creditCardToken na subscription) e a primeira
    // cobranca e agendada pra D+N. billing_status='trial' + trial_ends_at
    // mantem o cliente com acesso (o gate do app le trial_ends_at).
    // ════════════════════════════════════════════════════════════════
    if (billing_type === 'CREDIT_CARD' && trialDays > 0) {
      console.log('[BILLING] Cupom ' + coupon.code + ': ' + trialDays + ' dias gratis — company=' +
                  company.id + ' 1a cobranca em ' + trialEndsStr + ' value=' + value);

      let subscriptionEndDate = undefined;
      if (cycle === 'annual' && end_date) subscriptionEndDate = end_date;

      const subscriptionBody = {
        customer: customerId,
        billingType: 'CREDIT_CARD',
        value: value,
        nextDueDate: trialEndsStr,
        cycle: 'MONTHLY',
        endDate: subscriptionEndDate,
        description: PLANS[plan].name + (cycle === 'annual' ? ' (Anual)' : '') + seatsSuffix + freeSuffix,
        externalReference: company.id,
        creditCardToken: credit_card_token,
      };
      if (cardHolderInfo) subscriptionBody.creditCardHolderInfo = cardHolderInfo;

      const subscription = await asaas('POST', '/subscriptions', subscriptionBody);
      novaNoAr = { companyId: company.id, id: subscription.id, plan, cycle, billingType: 'CREDIT_CARD', valor: value };

      // Empresa e linha 'troca_imediata' (com a antiga) juntas, antes do DELETE.
      const troca = await planoPendente.aplicarTrocaImediata({
        companyId: company.id, plano: plan, ciclo: cycle, billingType: 'CREDIT_CARD', valor: value,
        billingStatus: 'trial', subscriptionId: subscription.id, trialAte: trialEndsStr,
        proximoVencimento: subscription.nextDueDate || trialEndsStr,
      });
      novaNoAr = null; trocaAmarrada = true;
      await planoPendente.encerrarPendenteDaEmpresa(company.id, 'trocada');
      // E3: a nova existe e esta gravada; so agora a antiga perde o desconto e e cancelada.
      await perderDescontoNaTroca(company);
      // p-106: acessos liberam na 1a cobranca paga desta assinatura (D+N).
      await registrarPendencia(company, acessos, { subscriptionId: subscription.id });
      // 13/10/2026: a data do cupom de dias gratis vale como esta (a primeira
      // venda nao a encurta — services/trialRegra).
      await marcarTrialFixo(company.id);

      await recordRedemption({
        companyId: company.id,
        userId: user.id,
        codeId: coupon.id,
        code: coupon.code,
        type: coupon.type,
        discountPct: discountPct,
        trialDays: trialDays,
        plan, cycle,
        billingType: 'CREDIT_CARD',
        recurringValue: value,
        chargedValue: null, // nao houve cobranca imediata
        paymentId: null,
        subscriptionId: subscription.id,
      });
      reservedCouponId = null; // resgate concluido — nao liberar

      await planoPendente.concluirTrocaImediata(troca);

      return res.status(201).json({
        subscription_id: subscription.id,
        payment_id: null,
        plan, cycle, value, billing_type: 'CREDIT_CARD',
        ...acessosResposta,
        coupon: {
          code: coupon.code, trial_days: trialDays, discount_pct: discountPct,
          // 13/10: quanto o cupom deixou de cobrar (a 1a mensalidade inteira).
          discount_amount: value,
          first_charge_date: trialEndsStr,
        },
        charged_now: 0,
        trial_ends_at: trialEndsStr,
        next_due_date: subscription.nextDueDate || trialEndsStr,
        confirmed: true,
        message: trialDays + ' dias gratis ativados! Seu cartao ficou salvo e a primeira cobranca de ' +
          'R$ ' + value.toFixed(2).replace('.', ',') + ' sera em ' + trialEndsStr + '.',
      });
    }

    // ════════════════════════════════════════════════════════════════
    // CREDIT_CARD: cobrar PRIMEIRO MÊS imediato + criar subscription
    // pra recorrência a partir do mês seguinte. Só marca billing_status=
    // 'active' se a primeira cobrança vier CONFIRMED/RECEIVED.
    // 13/07: o valor da 1a cobranca vira firstValue (cupom de desconto).
    // ════════════════════════════════════════════════════════════════
    if (billing_type === 'CREDIT_CARD') {
      console.log('[BILLING] Cobranca imediata cartao — company=' + company.id + ' first=' + firstValue +
                  ' recorrente=' + subscriptionValue + ' (cheio ' + value + ') cycle=' + cycle + ' seats=' + extraSeats +
                  (coupon ? ' cupom=' + coupon.code + ' (-' + discountAmount + ' x ' + discountMonths + ' meses)' : ''));

      // 1. Cobrar primeira mensalidade AGORA (captura sincrona via cartao)
      let firstPayment;
      try {
        const firstChargeBody = {
          customer: customerId,
          billingType: 'CREDIT_CARD',
          value: firstValue,
          dueDate: todayStr,
          description: PLANS[plan].name + (cycle === 'annual' ? ' (Anual - 1ª mensalidade)' : '') + seatsSuffix +
                       couponSuffix,
          externalReference: company.id,
          creditCardToken: credit_card_token,
        };
        if (cardHolderInfo) firstChargeBody.creditCardHolderInfo = cardHolderInfo;
        firstPayment = await asaas('POST', '/payments', firstChargeBody);
      } catch (err) {
        console.error('[BILLING] Cobranca imediata FALHOU:', err.message);
        if (reservedCouponId) { await releaseCoupon(reservedCouponId); reservedCouponId = null; }
        return res.status(402).json({
          error: 'Cobrança recusada: ' + (err.message || 'verifique os dados do cartão'),
          stage: 'first_charge',
        });
      }

      const isPaid = firstPayment.status === 'CONFIRMED' || firstPayment.status === 'RECEIVED';
      const isPending = firstPayment.status === 'PENDING' || firstPayment.status === 'AWAITING_RISK_ANALYSIS';

      // Status nao reconhecido como sucesso nem como pendente → falha
      if (!isPaid && !isPending) {
        console.warn('[BILLING] Cobranca imediata nao aprovada — status=' + firstPayment.status);
        if (reservedCouponId) { await releaseCoupon(reservedCouponId); reservedCouponId = null; }
        return res.status(402).json({
          error: 'Cobrança não aprovada (status: ' + firstPayment.status + '). Tente outro cartão.',
          stage: 'first_charge_status',
          payment_status: firstPayment.status,
          payment_id: firstPayment.id,
        });
      }

      // 2. Criar subscription pra cobranças recorrentes a partir do mês seguinte
      const nextMonth = new Date(today);
      nextMonth.setMonth(nextMonth.getMonth() + 1);
      const subStartStr = nextMonth.toISOString().split('T')[0];

      // Pra anual: subscription endDate = end_date - 1 mês (já cobrei 1 imediato,
      // restam 11 mensalidades pra subscription gerar entre subStartStr e endDt).
      let subscriptionEndDate = undefined;
      if (cycle === 'annual' && end_date) {
        const endDt = new Date(end_date);
        endDt.setMonth(endDt.getMonth() - 1);
        subscriptionEndDate = endDt.toISOString().split('T')[0];
      }

      const subscriptionBody = {
        customer: customerId,
        billingType: 'CREDIT_CARD',
        // Recorrencia no valor cheio — o cupom de 1 mes valeu so na 1a. No
        // desconto de varios meses ela nasce descontada e a rotina devolve o cheio.
        value: subscriptionValue,
        nextDueDate: subStartStr,
        cycle: 'MONTHLY',
        endDate: subscriptionEndDate,
        description: PLANS[plan].name + (cycle === 'annual' ? ' (Anual)' : '') + seatsSuffix + recurringSuffix,
        externalReference: company.id,
        creditCardToken: credit_card_token,
      };
      if (cardHolderInfo) subscriptionBody.creditCardHolderInfo = cardHolderInfo;

      let subscription = null;
      try {
        subscription = await asaas('POST', '/subscriptions', subscriptionBody);
      } catch (subErr) {
        // Subscription falhou mas a primeira cobranca ja foi capturada.
        // Persistir payment_id e marcar pra reconciliacao manual.
        console.error('[BILLING] Subscription falhou apos primeira cobranca OK:', subErr.message);
        if (!isPaid) {
          // Em analise e sem assinatura nova: nada a gravar. Desfaz a cobranca
          // avulsa se der e devolve o cupom; a loja segue como estava.
          try { await asaas('DELETE', '/payments/' + firstPayment.id); } catch (delErr) {
            console.error('[BILLING] RECONCILIAR: cobranca ' + firstPayment.id + ' (cartao em analise, sem assinatura nova) nao foi apagada: ' + delErr.message);
          }
          if (reservedCouponId) { await releaseCoupon(reservedCouponId); reservedCouponId = null; }
          return res.status(502).json({ error: MSG_TROCA_FALHOU, stage: 'subscription' });
        }
        // Paga e sem recorrencia nova: o dinheiro entrou, o plano vale (com
        // linha, para um Pix mais velho nao sobrescrever) e a assinatura que a
        // loja tinha segue viva (nao e cancelada: sem ela nao
        // restaria cobranca nenhuma). Reconciliacao manual.
        // Se nem isto gravar: PAGAMENTO_RECEBIDO (catch), nunca um erro que convide a pagar de novo.
        recuperarCartaoPago = async () => { throw new Error('cartao capturado sem assinatura nova: ' + firstPayment.id); };
        await planoPendente.aplicarTrocaImediata({
          companyId: company.id, plano: plan, ciclo: cycle, billingType: 'CREDIT_CARD', valor: value,
          billingStatus: 'active', subscriptionId: null, paymentId: firstPayment.id,
          pendingPaymentId: firstPayment.id, pagoEm: todayStr,
        });
        recuperarCartaoPago = null; trocaAmarrada = true;
        await planoPendente.encerrarPendenteDaEmpresa(company.id, 'trocada');
        // p-106: sem assinatura, a pendencia fica presa a 1a cobranca (avulsa).
        await registrarPendencia(company, acessos, { paymentId: firstPayment.id });
        // O cupom FOI usado (a cobranca com desconto passou) — registra e nao libera.
        // Desconto de varios meses: sem assinatura nao ha o que registrar; a
        // reconciliacao manual precisa criar a assinatura ja descontada.
        if (coupon) {
          if (recurringDiscount) {
            console.error('[BILLING] RECONCILIAR: assinatura com desconto de ' + discountAmount + ' por ' +
              discountMonths + ' meses nao foi criada (1a ja cobrada) — company=' + company.id + ' cupom=' + coupon.code);
          }
          await recordRedemption({
            companyId: company.id, userId: user.id, codeId: coupon.id, code: coupon.code,
            type: coupon.type, discountPct, discountValue, discountMonths, trialDays, plan, cycle,
            billingType: 'CREDIT_CARD',
            recurringValue: value, chargedValue: firstValue,
            paymentId: firstPayment.id, subscriptionId: null,
          });
          reservedCouponId = null;
        }
        return res.status(201).json({
          payment_id: firstPayment.id,
          subscription_id: null,
          payment_status: firstPayment.status,
          plan, cycle, value, billing_type: 'CREDIT_CARD',
          ...acessosResposta,
          charged_now: firstValue,
          coupon: coupon ? {
            code: coupon.code, discount_pct: discountPct, discount_value: discountValue,
            discount_months: discountMonths, trial_days: 0,
            discount_amount: discountAmount,
          } : null,
          confirmed: isPaid,
          warning: 'Primeira mensalidade capturada com sucesso, mas falha ao agendar recorrência. Suporte foi notificado para reconciliação manual.',
        });
      }

      // 3. Cartao aprovado: a troca vale ja. Em analise: a troca espera o
      // webhook (E3) e a loja segue como estava.
      let firstFullDueDate = null;
      if (coupon && recurringDiscount) {
        // A 1a (cobrada agora, avulsa) ja conta como uma das mensalidades.
        firstFullDueDate = subscriptionDiscount.addMonthsIso(todayStr, discountMonths);
      }
      const dadosDoCupom = {
        user_id: user.id, coupon_type: coupon ? coupon.type : null,
        discount_pct: discountPct, discount_value: discountValue, discount_months: discountMonths,
        discount_amount: discountAmount, recurring_discount: recurringDiscount,
        first_full_due_date: firstFullDueDate, charged_upfront: 1,
        recurring_value: value, charged_value: firstValue,
      };
      const respostaDoCupom = coupon ? {
        code: coupon.code, discount_pct: discountPct, discount_value: discountValue,
        discount_months: discountMonths, trial_days: 0,
        discounted_value: firstValue, first_full_due_date: firstFullDueDate,
        discount_amount: discountAmount,
      } : null;

      novaNoAr = { companyId: company.id, id: subscription.id, plan, cycle, billingType: 'CREDIT_CARD', valor: value };
      dadosDoCupom.acessos_permanentes = acessos.escolhido ? acessos.permanentes : null;
      dadosDoCupom.end_date = end_date || null;
      if (isPaid) {
        // Cartao ja capturado: se o banco falhar daqui ate gravar a troca, a
        // pendencia fica gravada (o webhook/job aplicam) e nada e cobrado de novo.
        recuperarCartaoPago = () => planoPendente.criarPendencia({
          companyId: company.id, plano: plan, ciclo: cycle, billingType: 'CREDIT_CARD', valor: value,
          subscriptionId: subscription.id, paymentId: firstPayment.id,
          proximoVencimento: subscription.nextDueDate || null,
          expiraEm: new Date(Date.now() + 2 * 86400000),
          antigaSubscriptionId: company.asaas_subscription_id || null,
          couponId: coupon ? coupon.id : null, couponCode: coupon ? coupon.code : null,
          couponReservado: !!reservedCouponId, dados: dadosDoCupom,
        });
      }

      if (!isPaid) {
        let pend;
        try {
          pend = await planoPendente.criarPendencia({
            companyId: company.id, plano: plan, ciclo: cycle, billingType: 'CREDIT_CARD', valor: value,
            subscriptionId: subscription.id, paymentId: firstPayment.id,
            proximoVencimento: subscription.nextDueDate || null,
            expiraEm: new Date(Date.now() + 2 * 86400000),
            antigaSubscriptionId: company.asaas_subscription_id || null,
            couponId: coupon ? coupon.id : null, couponCode: coupon ? coupon.code : null,
            couponReservado: !!reservedCouponId, dados: dadosDoCupom,
          });
        } catch (pendErr) {
          console.error('[BILLING] Pendencia do cartao em analise nao gravada:', pendErr.message);
          await planoPendente.encerrarMortas(pendErr.substituidas);
          await planoPendente.encerrarAssinaturaNova({
            companyId: company.id, subscriptionId: subscription.id, plano: plan, ciclo: cycle,
            billingType: 'CREDIT_CARD', valor: value, motivo: 'pendencia_nao_gravada',
          });
          try { await asaas('DELETE', '/payments/' + firstPayment.id); } catch (_) {}
          if (reservedCouponId) { await releaseCoupon(reservedCouponId); reservedCouponId = null; }
          return res.status(502).json({ error: MSG_TROCA_FALHOU, stage: 'pending_change' });
        }
        reservedCouponId = null; // o uso do cupom agora e da pendencia
        novaNoAr = null; trocaAmarrada = true;
        await planoPendente.encerrarMortas(pend.substituidas);
        // p-106: so com escolha de acessos; sem escolha nao ha o que limpar (a antiga segue viva).
        if (acessos.escolhido) {
          await registrarPendencia(company, acessos, { subscriptionId: subscription.id, paymentId: firstPayment.id });
        }
        console.log('[BILLING] Cartao em analise — troca pendente ' + pend.nova.id + ' company=' + company.id +
          ' sub=' + subscription.id + ' pay=' + firstPayment.id + ' (plano e assinatura atuais preservados)');
        return res.status(202).json({
          payment_id: firstPayment.id,
          subscription_id: subscription.id,
          plan, cycle, value, billing_type: 'CREDIT_CARD',
          ...acessosResposta,
          charged_now: firstValue,
          coupon: respostaDoCupom,
          payment_status: firstPayment.status,
          next_due_date: subscription.nextDueDate,
          confirmed: false,
          pending: true,
          pending_change: planoPendente.descreverPendencia(pend.nova),
          message: 'Cobrança em análise pelo emissor. Seu plano muda assim que o pagamento for confirmado.',
        });
      }

      // Empresa e linha 'troca_imediata' (com a antiga) juntas, antes do DELETE:
      // a vencida da antiga ja nao conta quando o webhook desta cobranca chegar.
      const troca = await planoPendente.aplicarTrocaImediata({
        companyId: company.id, plano: plan, ciclo: cycle, billingType: 'CREDIT_CARD', valor: value,
        billingStatus: 'active', subscriptionId: subscription.id, paymentId: firstPayment.id,
        pendingPaymentId: null, pagoEm: todayStr, proximoVencimento: subscription.nextDueDate || subStartStr,
      });
      novaNoAr = null; recuperarCartaoPago = null; trocaAmarrada = true;
      await planoPendente.encerrarPendenteDaEmpresa(company.id, 'trocada');
      await perderDescontoNaTroca(company);
      // p-106: mesmo com o cartao ja aprovado, os acessos so entram pelo
      // webhook da 1a cobranca (avulsa) ou de uma cobranca da assinatura.
      await registrarPendencia(company, acessos, { subscriptionId: subscription.id, paymentId: firstPayment.id });

      if (coupon) {
        if (recurringDiscount) {
          await subscriptionDiscount.startDiscount(db, {
            companyId: company.id, userId: user.id, codeId: coupon.id, code: coupon.code,
            subscriptionId: subscription.id, billingType: 'CREDIT_CARD',
            discountAmount, months: discountMonths, chargedUpfront: 1, firstFullDueDate,
          });
        }
        await recordRedemption({
          companyId: company.id, userId: user.id, codeId: coupon.id, code: coupon.code,
          type: coupon.type, discountPct, discountValue, discountMonths, trialDays, plan, cycle,
          billingType: 'CREDIT_CARD',
          recurringValue: value, chargedValue: firstValue,
          paymentId: firstPayment.id, subscriptionId: subscription.id,
        });
        reservedCouponId = null;
      }

      console.log('[BILLING] Subscription ' + subscription.id + ' criada — billing_status=active (payment_status=' + firstPayment.status + ')');

      // E3: aprovada e gravada; so agora a assinatura antiga e cancelada.
      await planoPendente.concluirTrocaImediata(troca);

      return res.status(201).json({
        payment_id: firstPayment.id,
        subscription_id: subscription.id,
        plan, cycle, value, billing_type: 'CREDIT_CARD',
        ...acessosResposta,
        charged_now: firstValue,
        coupon: respostaDoCupom,
        payment_status: firstPayment.status,
        next_due_date: subscription.nextDueDate,
        confirmed: true,
        message: 'Pagamento confirmado! Sua assinatura está ativa.',
      });
    }

    // ════════════════════════════════════════════════════════════════
    // PIX (mensal ou anual): subscription MONTHLY com nextDueDate=amanhã.
    // Para anual: endDate limita a 12 mensalidades; valor ja vem descontado
    // de billingPricing.applyCycle (ex: Negocio = R$140,83/mes).
    // Cliente paga o Pix gerado; webhook ativa quando confirma.
    //
    // 13/07 — cupom no Pix:
    //   dias gratis → nextDueDate = D+N e NENHUM QR agora (nao ha o que pagar).
    //   desconto    → a subscription gera a 1a cobranca no valor cheio, entao
    //                 damos PUT /payments/{id} com o valor descontado ANTES de
    //                 pedir o QR. O cliente ve o QR ja no valor certo.
    //
    // 11/09 — desconto de varios meses no Pix: a assinatura nasce descontada,
    //   entao a 1a cobranca ja vem no valor certo e nao ha PUT a fazer.
    // ════════════════════════════════════════════════════════════════
    const pixFirstDue = trialDays > 0 ? trialEndsStr : tomorrowStr;

    const subscriptionBody = {
      customer: customerId,
      billingType: 'PIX',
      value: subscriptionValue,
      nextDueDate: pixFirstDue,
      cycle: 'MONTHLY',
      endDate: cycle === 'annual' ? end_date : undefined,
      description: PLANS[plan].name + (cycle === 'annual' ? ' (Anual)' : '') + seatsSuffix +
                   freeSuffix + recurringSuffix,
      externalReference: company.id,
    };

    const subscription = await asaas('POST', '/subscriptions', subscriptionBody);
    novaNoAr = { companyId: company.id, id: subscription.id, plan, cycle, billingType: 'PIX', valor: value };

    // A partir daqui a assinatura nova existe na Asaas. Se a troca nao andar,
    // ela e encerrada (senao cobraria e mandaria e-mail de atraso) e o cupom
    // volta; a loja segue exatamente como estava.
    const desfazerNova = async (motivo) => {
      novaNoAr = null;
      await planoPendente.encerrarAssinaturaNova({
        companyId: company.id, subscriptionId: subscription.id, plano: plan, ciclo: cycle,
        billingType: 'PIX', valor: value, motivo,
      });
      if (reservedCouponId) { await releaseCoupon(reservedCouponId); reservedCouponId = null; }
    };

    let pixData = null;
    let firstPaymentId = null;
    try {
      const payments = await asaas('GET', '/subscriptions/' + subscription.id + '/payments?limit=1');
      firstPaymentId = payments.data?.[0]?.id || null;
    } catch (err) {
      console.error('[BILLING] Pix: cobranca da assinatura nao lida:', err.message);
      if (trialDays === 0) {
        await desfazerNova('pix_sem_cobranca');
        return res.status(502).json({ error: MSG_PIX_INDISPONIVEL, stage: 'pix' });
      }
    }

    // ── PIX com cupom de dias gratis: nao ha o que pagar agora, a troca vale
    // ja (como o cartao com dias gratis). A antiga so sai depois de gravar.
    if (trialDays > 0) {
      const troca = await planoPendente.aplicarTrocaImediata({
        companyId: company.id, plano: plan, ciclo: cycle, billingType: 'PIX', valor: value,
        billingStatus: 'trial', subscriptionId: subscription.id, paymentId: firstPaymentId, trialAte: trialEndsStr,
        proximoVencimento: subscription.nextDueDate || pixFirstDue,
      });
      novaNoAr = null; trocaAmarrada = true;
      await planoPendente.encerrarPendenteDaEmpresa(company.id, 'trocada');
      await perderDescontoNaTroca(company);
      // p-106: Pix gerado nao libera nada — os acessos entram quando a Asaas
      // confirmar a 1a cobranca desta assinatura.
      await registrarPendencia(company, acessos, { subscriptionId: subscription.id, paymentId: firstPaymentId });
      // 13/10/2026: so quando o cupom de dias gratis escreveu trial_ends_at.
      await marcarTrialFixo(company.id);
      await recordRedemption({
        companyId: company.id, userId: user.id, codeId: coupon.id, code: coupon.code,
        type: coupon.type, discountPct, discountValue, discountMonths, trialDays, plan, cycle,
        billingType: 'PIX',
        recurringValue: value,
        chargedValue: null,
        paymentId: firstPaymentId, subscriptionId: subscription.id,
      });
      reservedCouponId = null;
      await planoPendente.concluirTrocaImediata(troca);
      return res.status(201).json({
        subscription_id: subscription.id,
        plan, cycle, value, billing_type: 'PIX',
        ...acessosResposta,
        charged_now: 0,
        coupon: {
          code: coupon.code, discount_pct: discountPct, discount_value: discountValue,
          discount_months: discountMonths, trial_days: trialDays,
          discounted_value: null, first_full_due_date: null,
          // 13/10: valor que o cupom deixou de cobrar na 1a mensalidade.
          discount_amount: value,
          first_charge_date: trialEndsStr,
        },
        trial_ends_at: trialEndsStr,
        next_due_date: subscription.nextDueDate || pixFirstDue,
        pix_qr_code: null,
        pix_copy_paste: null,
        pix_expiration: null,
        message: freeMessage,
      });
    }

    // ── PIX a pagar: a troca fica PENDENTE ate a Asaas confirmar o pagamento.
    // Cupom de desconto de 1 mes: reduz a 1a cobranca ANTES de gerar o QR.
    if (!firstPaymentId) {
      await desfazerNova('pix_sem_cobranca');
      return res.status(502).json({ error: MSG_PIX_INDISPONIVEL, stage: 'pix' });
    }
    if (!recurringDiscount && discountAmount > 0 && firstValue !== value) {
      try {
        await asaas('PUT', '/payments/' + firstPaymentId, {
          value: firstValue,
          description: PLANS[plan].name + seatsSuffix + couponSuffix,
        });
        console.log('[BILLING] Pix 1a cobranca ajustada pelo cupom: ' + value + ' → ' + firstValue);
      } catch (putErr) {
        // Nao conseguiu descontar: melhor abortar do que cobrar cheio de quem
        // aplicou cupom valido.
        console.error('[BILLING] PUT payment (cupom) falhou:', putErr.message);
        await desfazerNova('cupom_nao_aplicado');
        return res.status(502).json({
          error: 'Nao foi possivel aplicar o cupom na cobranca. Tente novamente.',
          stage: 'coupon_apply',
        });
      }
    }
    // O QR as vezes vem vazio na 1a leitura: 3 tentativas com espera curta antes de desistir.
    for (let tentativa = 0; tentativa < 3; tentativa += 1) {
      try {
        pixData = await asaas('GET', '/payments/' + firstPaymentId + '/pixQrCode');
      } catch (err) {
        pixData = null;
        console.error('[BILLING] Pix QR falhou (tentativa ' + (tentativa + 1) + '):', err.message);
      }
      if (pixData && (pixData.payload || pixData.encodedImage)) break;
      if (tentativa < 2) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    if (!pixData || !(pixData.payload || pixData.encodedImage)) {
      await desfazerNova('pix_sem_qr');
      return res.status(502).json({ error: MSG_PIX_INDISPONIVEL, stage: 'pix' });
    }

    let pixFirstFullDueDate = null;
    if (coupon && recurringDiscount) {
      pixFirstFullDueDate = subscriptionDiscount.addMonthsIso(pixFirstDue, discountMonths);
    }
    let pend;
    try {
      pend = await planoPendente.criarPendencia({
        companyId: company.id, plano: plan, ciclo: cycle, billingType: 'PIX', valor: value,
        subscriptionId: subscription.id, paymentId: firstPaymentId,
        proximoVencimento: subscription.nextDueDate || pixFirstDue,
        expiraEm: planoPendente.expiracaoDoPix({ expirationDate: pixData.expirationDate, dueDate: pixFirstDue }),
        antigaSubscriptionId: company.asaas_subscription_id || null,
        couponId: coupon ? coupon.id : null, couponCode: coupon ? coupon.code : null,
        couponReservado: !!reservedCouponId,
        dados: {
          user_id: user.id, coupon_type: coupon ? coupon.type : null,
          discount_pct: discountPct, discount_value: discountValue, discount_months: discountMonths,
          discount_amount: discountAmount, recurring_discount: recurringDiscount,
          first_full_due_date: pixFirstFullDueDate, charged_upfront: 0,
          recurring_value: value, charged_value: firstValue,
          acessos_permanentes: acessos.escolhido ? acessos.permanentes : null,
          end_date: end_date || null,
        },
      });
    } catch (pendErr) {
      console.error('[BILLING] Pendencia do Pix nao gravada:', pendErr.message);
      await planoPendente.encerrarMortas(pendErr.substituidas);
      await desfazerNova('pendencia_nao_gravada');
      return res.status(502).json({ error: MSG_PIX_INDISPONIVEL, stage: 'pending_change' });
    }
    reservedCouponId = null; // o uso do cupom agora e da pendencia
    novaNoAr = null; trocaAmarrada = true;
    // Gerar outro Pix substitui o anterior: a assinatura pendente de antes e encerrada.
    await planoPendente.encerrarMortas(pend.substituidas);
    // p-106: Pix gerado nao libera nada — os acessos entram quando a Asaas
    // confirmar a 1a cobranca desta assinatura. Sem escolha nao ha o que
    // limpar aqui: a assinatura atual segue viva.
    if (acessos.escolhido) {
      await registrarPendencia(company, acessos, { subscriptionId: subscription.id, paymentId: firstPaymentId });
    }
    console.log('[BILLING] Pix gerado — troca pendente ' + pend.nova.id + ' company=' + company.id +
      ' sub=' + subscription.id + ' pay=' + firstPaymentId + ' (plano, assinatura e status atuais preservados)');

    const response = {
      subscription_id: subscription.id,
      payment_id: firstPaymentId,
      plan, cycle, value, billing_type: 'PIX',
      ...acessosResposta,
      charged_now: firstValue,
      coupon: coupon ? {
        code: coupon.code, discount_pct: discountPct, discount_value: discountValue,
        discount_months: discountMonths, trial_days: trialDays,
        discounted_value: firstValue, first_full_due_date: pixFirstFullDueDate,
        discount_amount: discountAmount,
        first_charge_date: null,
      } : null,
      trial_ends_at: null,
      next_due_date: subscription.nextDueDate || pixFirstDue,
      pix_qr_code: pixData.encodedImage || null,
      pix_copy_paste: pixData.payload || null,
      pix_expiration: pixData.expirationDate || null,
      pending: true,
      pending_change: planoPendente.descreverPendencia(pend.nova),
    };

    res.status(201).json(response);
  } catch (err) {
    console.error('[BILLING] Subscribe error:', err.message);
    // E3: cartao ja capturado e a troca nao foi gravada: grava a pendencia (o
    // webhook/job aplicam) em vez de devolver um erro que faca a loja pagar de novo.
    if (recuperarCartaoPago) {
      try {
        const pend = await recuperarCartaoPago();
        reservedCouponId = null; novaNoAr = null; trocaAmarrada = true;
        await planoPendente.encerrarMortas(pend.substituidas);
        return res.status(202).json({
          confirmed: false, pending: true, pending_change: planoPendente.descreverPendencia(pend.nova),
          payment_id: pend.nova.asaas_payment_id, subscription_id: pend.nova.asaas_subscription_id,
          message: 'Pagamento recebido. Estamos confirmando seu plano; nao e preciso pagar de novo.',
        });
      } catch (recErr) {
        console.error('[BILLING] RECONCILIAR: cartao capturado e troca nao gravada (' + recErr.message + '); loja ' + req.params.id);
        reservedCouponId = null; novaNoAr = null;
        return res.status(500).json({
          error: 'Recebemos o pagamento, mas nao conseguimos concluir a troca agora. Nao pague de novo: fale com a gente que resolvemos.',
          code: 'PAGAMENTO_RECEBIDO', stage: 'pending_change',
        });
      }
    }
    if (novaNoAr) {
      await planoPendente.encerrarAssinaturaNova({
        companyId: novaNoAr.companyId, subscriptionId: novaNoAr.id, plano: novaNoAr.plan, ciclo: novaNoAr.cycle,
        billingType: novaNoAr.billingType, valor: novaNoAr.valor, motivo: 'excecao_apos_criar',
      });
      novaNoAr = null;
    }
    // Qualquer falha depois da reserva: devolve o uso do cupom.
    if (reservedCouponId) { await releaseCoupon(reservedCouponId); reservedCouponId = null; }
    // Falta/invalidez de CPF/CNPJ: erro que a tela sabe resolver (abre o campo),
    // nao um 500. Cobre tambem a recusa vinda do proprio Asaas.
    if (err.stage === 'cpf_cnpj') {
      return res.status(400).json({ error: err.message, stage: 'cpf_cnpj' });
    }
    if (isTaxIdAsaasError(err)) {
      return res.status(400).json({ error: TAX_ID_REQUIRED_MSG, stage: 'cpf_cnpj', detail: err.message });
    }
    res.status(500).json({ error: err.message || 'Erro ao criar assinatura' });
  } finally {
    // A troca nova nao andou: a pendente anterior volta a ter o uso do cupom reservado.
    if (anteriorLiberada && !trocaAmarrada) await planoPendente.religarCupomDaPendencia(anteriorLiberada);
  }
});

// POST /billing/cancel
router.post('/cancel', requireAuth, requireRole('client', 'admin'), async (req, res) => {
  try {
    const { rows } = await db.query('SELECT asaas_subscription_id FROM companies WHERE id=$1', [req.params.id]);
    if (!rows.length || !rows[0].asaas_subscription_id) {
      return res.status(400).json({ error: 'Nenhuma assinatura ativa' });
    }
    // tq-79 (24/10/2026): cancelamento pedido pelo cliente no app. Marcado
    // antes do DELETE porque a coluna da empresa e zerada logo abaixo.
    await marcarEncerramentoPedido(db, rows[0].asaas_subscription_id, { companyId: req.params.id, motivo: 'cliente_no_app' });
    await asaas('DELETE', '/subscriptions/' + rows[0].asaas_subscription_id);
    await db.query(
      'UPDATE companies SET billing_status=\'cancelled\', asaas_subscription_id=NULL, updated_at=NOW() WHERE id=$1',
      [req.params.id]
    );
    // Cancelou durante o desconto de varios meses: perde o que faltava, e o
    // mesmo cupom nao vale de novo para esta empresa (checkoutCoupon).
    await subscriptionDiscount.loseDiscount(db, req.params.id, 'cancelled');
    // E3: Pix de troca de plano em aberto nao vale depois de cancelar (antes confere se nao foi pago).
    await planoPendente.encerrarPendenteDaEmpresa(req.params.id, 'cancelamento');
    res.json({ message: 'Assinatura cancelada', cancelled_at: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: 'Erro ao cancelar' }); }
});

// GET /billing/invoices
router.get('/invoices', requireAuth, async (req, res) => {
  try {
    const { rows } = await db.query('SELECT asaas_customer_id FROM companies WHERE id=$1', [req.params.id]);
    if (!rows[0]?.asaas_customer_id) return res.json({ invoices: [] });
    const data = await asaas('GET', '/payments?customer=' + rows[0].asaas_customer_id + '&limit=20');
    const invoices = (data.data || []).map(function(p) {
      return {
        id: p.id, value: p.value, status: p.status, due_date: p.dueDate,
        payment_date: p.paymentDate, billing_type: p.billingType,
        invoice_url: p.invoiceUrl, bank_slip_url: p.bankSlipUrl,
      };
    });
    res.json({ total: invoices.length, invoices: invoices });
  } catch (err) { res.status(500).json({ error: 'Erro ao buscar faturas' }); }
});

// POST /billing/generate-pix/:paymentId
router.post('/generate-pix/:paymentId', requireAuth, async (req, res) => {
  try {
    const pix = await asaas('GET', '/payments/' + req.params.paymentId + '/pixQrCode');
    res.json({ qr_code: pix.encodedImage, copy_paste: pix.payload, expiration: pix.expirationDate });
  } catch (err) { res.status(500).json({ error: 'Erro ao gerar Pix' }); }
});

// GET /billing/plans
// Expõe valores mensais e anuais para uso pelo frontend e terceiros.
// annual_total = custo total pago ao longo dos 12 meses (informativo).
router.get('/plans', async (req, res) => {
  const plans = Object.entries(PLANS).map(function(entry) {
    var key = entry[0];
    var cfg = entry[1];
    var annualMonthly = Math.round(cfg.monthly * (1 - ANNUAL_DISCOUNT) * 100) / 100;
    return {
      key: key, name: cfg.name, monthly: cfg.monthly,
      annual_monthly: annualMonthly,
      annual_total: Math.round(annualMonthly * 12 * 100) / 100,
      annual_discount: Math.round(ANNUAL_DISCOUNT * 100) + '%',
    };
  });
  res.json({ plans: plans });
});

module.exports = router;
