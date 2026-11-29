// ============================================================
// AURA — SALDO DO WHATSAPP (tela nova, 26/11/2026)
//
// Tres saldos com limite RIGIDO. Cada mensagem que custa dinheiro sai de
// um deles; sem saldo, nada entra na fila:
//
//   novidades  MARKETING  Aniversario, Venda+ e oferta do Crediario
//   avisos     UTILITY    parcelas do crediario e convites de conversa fechada
//   aurinha               cada conversa que a Aurinha atende
//
// O saldo e a soma do livro-razao wa_saldo_lancamentos (migration 472).
// De onde sai cada mensagem, nesta ordem: franquia do mes (renova e
// vence na virada), presente de boas-vindas (Essencial, uma vez so) e
// pacote comprado (nao vence).
//
// `reservar` roda DENTRO da transacao do INSERT na wa_outbox, sob um
// advisory lock por (empresa, saldo): duas reservas ao mesmo tempo nunca
// gastam a mesma mensagem. Sem saldo, ou na duvida (erro ao ler, campo
// ausente), BLOQUEIA — a mesma regra do waGuards.
//
// Este modulo depende SO do banco (o waOutbox depende dele; ciclo nao).
// Trava: sem WA_SALDO_ATIVO ligado, `reservar` nao barra nada e as
// guardas antigas seguem valendo; a LEITURA do saldo funciona sempre.
// ============================================================
'use strict';

const db = require('../config/database');

const BUCKETS = ['novidades', 'avisos', 'aurinha'];
const FUSO = 'America/Sao_Paulo';

// Franquia que RENOVA todo mes: Negocio e Essencial com o add-on.
const FRANQUIA_MENSAL = { novidades: 10, avisos: 100, aurinha: 80 };
// Saldo do TESTE (trial), uma vez so, sem renovar, so quando a EQUIPE liberou
// a loja (module_overrides.whatsapp === true; 29/11/2026): 20 avisos e 5
// novidades. Teste sem a liberacao fica fechado e sem saldo. Sem Aurinha na v1. Substitui o pacote de boas-vindas 30/10/50 do Essencial.
// Se a loja assina o Negocio, passa na hora para a franquia do Negocio.
const SALDO_TESTE = { novidades: 5, avisos: 20, aurinha: 0 };
// Compat: o nome antigo segue exportado, agora com o saldo do teste.
const BOAS_VINDAS = SALDO_TESTE;
// 15 dias de todo assinante do Essencial: 50 avisos e 5 novidades, uma vez.
const SALDO_BONUS = { novidades: 5, avisos: 50, aurinha: 0 };
// Nome historico do grupo gravado no livro-razao: nao muda.
const GRUPO_BONUS = 'bonus14';
// Pacotes (precos em centavos). Numero fechado no codigo: e PRECO.
const PACOTES = {
  novidades: { qty: 100, preco_centavos: 6900 },
  avisos: { qty: 200, preco_centavos: 1900 },
  aurinha: { qty: 300, preco_centavos: 2900 },
};

// Qual saldo uma origem (wa_outbox.source_type) gasta. O que nao esta aqui
// nao gasta saldo (continua so com as guardas antigas): mensalidade do
// dojo, otica pronta/adaptacao e placar do dia ficam FORA ate decisao.
// O waOutbox tambem aceita `saldoBucket` explicito no enqueue.
const SOURCE_BUCKET = {
  reativacao: 'novidades',
  aniversario: 'novidades',
  campanha: 'novidades',
  otica_revisao: 'novidades',
  venda_mais: 'novidades',
  crediario_oferta: 'novidades',
  crediario: 'avisos',
  crediario_manual: 'avisos',
  convite_conversa: 'avisos',
};

// Templates que, POR DECISAO, ainda nao gastam saldo (so o uso justo de
// 1.500/mes e os tetos do dia valem): mensalidade do dojo, otica pronta e
// adaptacao, placar do dia. Lista FECHADA: template de qualquer outra origem
// que nao esteja no SOURCE_BUCKET gasta saldo mesmo assim (avisos, ou
// novidades se o modelo e MARKETING) — origem nova esquecida nunca sai de
// graca para a loja e paga pela Aura (waOutbox.bucketDoTemplate).
const FORA_DO_SALDO = new Set(['dojo_mensalidade', 'otica_pronta', 'otica_adaptacao', 'placar_dia']);

function foraDoSaldo(sourceType) {
  return FORA_DO_SALDO.has(String(sourceType || ''));
}

const PLANOS_COM_FRANQUIA = new Set(['negocio', 'expansao']);
const VERTICAIS_COM_FRANQUIA = new Set(['karate_dojo', 'karate_federation']);

function ativo() {
  return ['1', 'true', 'sim', 'on'].includes(String(process.env.WA_SALDO_ATIVO || '').trim().toLowerCase());
}

// A propria Aura (suporte da Aura pelo hub) nunca e barrada.
function isento(companyId) {
  const v = String(process.env.AURA_COMPANY_ID || '').trim();
  return !!v && String(companyId) === v;
}

function bucketDaOrigem(sourceType) {
  return SOURCE_BUCKET[String(sourceType || '')] || null;
}

// ── Mes em Sao Paulo (UTC-3, sem horario de verao desde 2019) ─
function periodoDe(agora = new Date()) {
  const d = new Date(agora.getTime() - 3 * 3600000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}
function renovaEmDe(agora = new Date()) {
  const d = new Date(agora.getTime() - 3 * 3600000);
  const y = d.getUTCMonth() === 11 ? d.getUTCFullYear() + 1 : d.getUTCFullYear();
  const m = (d.getUTCMonth() + 1) % 12;
  return `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

// module_overrides.whatsapp, so booleano de verdade. `false` (loja ou matriz)
// vence; `true` (loja ou matriz) vale; o resto e como se nao houvesse.
function overrideWhatsapp(propria, daMatriz) {
  const le = (o) => {
    let v = o;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { return null; } }
    return v && typeof v === 'object' && typeof v.whatsapp === 'boolean' ? v.whatsapp : null;
  };
  const a = le(propria); const b = le(daMatriz);
  if (a === false || b === false) return false;
  if (a === true || b === true) return true;
  return null;
}

function schemaMissing(e) {
  return !!e && (e.code === '42P01' || e.code === '42703');
}

// Em teste (trial): data de fim no futuro, sem assinatura e sem cobranca
// ativa (mesma conta do trialRegra.SQL_INICIAR). Quem assina sai do teste
// na hora e cai na franquia do plano.
// Fim do teste: trial_ends_at; sem data, billing_status 'trial' termina em
// created_at + 14 dias (decisao da Nina, 28/11; o teto do cadastro self-service
// em services/trialRegra e 15). 'active'
// ou 'overdue' sem data sao pagantes (null).
const DIAS_TESTE_SEM_DATA = 14;

function fimDoTeste(r) {
  if (!r) return null;
  if (r.trial_ends_at) return new Date(r.trial_ends_at);
  if (String(r.billing_status || '').toLowerCase() !== 'trial' || !r.created_at) return null;
  const t = new Date(r.created_at).getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t + DIAS_TESTE_SEM_DATA * 86400000);
}

// So sai do teste quem PAGOU: billing_status 'active', ou 'overdue' de quem ja pagou alguma vez
// (last_payment_date). Gerar o Pix (pending) ou usar cupom de dias gratis (trial com assinatura)
// NAO tira a loja do teste: a assinatura sozinha nao prova pagamento (29/11/2026).
function jaPagou(r) {
  const st = String(r.billing_status || '').toLowerCase();
  if (st === 'active') return true;
  // overdue/pending COM pagamento anterior = pagante (atrasado, ou trocando de forma/plano); sem pagamento, nao.
  return (st === 'overdue' || st === 'pending') && !!r.last_payment_date;
}

function emTeste(r, agora = new Date()) {
  const fim = fimDoTeste(r);
  if (!fim) return false;
  if (!(fim > agora)) return false;
  // Sandbox (Aura QA) e equipe nao entram no saldo do teste: seguem pelo plano.
  if (r.is_sandbox === true || r.dono_staff === true) return false;
  return !jaPagou(r);
}

// Teste VENCIDO (28/11/2026, decisao da Nina): so quem tem billing_status
// 'trial', trial_ends_at no passado e nenhuma assinatura perde o WhatsApp.
// Ficam como estao: active, overdue, valor personalizado, equipe e sandbox.
// O Caixa segue vendendo (Caixa vivo apos o trial); so o WhatsApp para.
function testeVencido(r, agora = new Date()) {
  const st = r ? String(r.billing_status || '').toLowerCase() : '';
  // 'pending' (Pix gerado) e 'overdue' (Pix que venceu) SEM nenhum pagamento vencem como o trial;
  // assinatura sozinha nao prova pagamento.
  if (!['trial', 'pending', 'overdue'].includes(st)) return false;
  if (r.last_payment_date) return false;
  const fim = fimDoTeste(r);
  if (!fim || !(fim < agora)) return false;
  if (r.custom_subscription_value !== null && r.custom_subscription_value !== undefined) return false;
  if (r.is_sandbox === true || r.dono_staff === true) return false;
  return true;
}

// Add-on so garante a franquia mensal quando e PAGO (price_cents > 0 e source
// diferente de 'trial'); add-on de teste segue a regra do teste (Nina, 28/11).
async function lerEssencial(runner, companyId) {
  try {
    const { rows } = await runner.query(
      `-- wa:essencial-ler
       SELECT bonus_inicio, bonus_fim, adormecida_em FROM wa_essencial WHERE company_id = $1 LIMIT 1`,
      [companyId]
    );
    return rows[0] || null;
  } catch (e) {
    if (schemaMissing(e)) return null;
    throw e;
  }
}

// Empresa: plano/vertical/add-on (quem tem franquia que renova), cota
// excepcional e qualidade do numero — uma consulta so, pelo runner.
async function lerLinhaDaMatriz(runner, matrizId) {
  const { rows } = await runner.query(
    `-- wa:saldo-matriz
     SELECT c.plan, c.trial_ends_at, c.billing_status, c.asaas_subscription_id,
            c.custom_subscription_value, c.created_at, c.is_sandbox, c.last_payment_date, to_jsonb(c) -> 'module_overrides' AS module_overrides,
            COALESCE((SELECT u.is_staff FROM users u WHERE u.id = c.owner_id), false) AS dono_staff,
            EXISTS (SELECT 1 FROM company_addons a
                     WHERE a.company_id = c.id AND a.addon_key = 'whatsapp_auto'
                       AND a.status = 'active'
                       AND COALESCE(a.price_cents, 0) > 0
                       AND COALESCE(a.source, '') <> 'trial') AS addon
       FROM companies c WHERE c.id = $1 LIMIT 1`,
    [matrizId]
  );
  return rows[0] || null;
}

// Assinatura "em dia" para o bonus dos 15 dias (29/11/2026): billing_status 'active', ou
// 'overdue' ainda ANTES do dia da pausa das telas (cobrancaAssinatura: vencimento da cobranca
// OVERDUE mais antiga + 7 dias). Sem a data (falha de leitura), na duvida vale em dia: nao
// punimos a loja por erro nosso. Qualquer outro status (pending, cancelled, refunded...) = nao.
// A consulta da carencia usa conexao PROPRIA (o pool), nunca o `runner`: um erro de leitura dentro
// da transacao do reservar a abortaria. Por isso o parametro `runner` e ignorado.
async function assinaturaEmDia(_runner, companyId, billingStatus, agora = new Date()) {
  const st = String(billingStatus || '').toLowerCase();
  if (st === 'active') return true;
  if (st !== 'overdue') return false;
  try {
    const C = require('./cobrancaAssinatura');
    const d = await C.datasDoAtraso({ db, companyId, billingStatus: 'overdue', now: agora.getTime() });
    const pausa = d && d.billing_pause_screens_on;
    if (!pausa) return true;
    return C.hojeBrt(agora.getTime()) < pausa;
  } catch (_) {
    return true;
  }
}

// module_overrides vem por to_jsonb(c): a coluna nasce fora de migrations/ (o CI
// nao a tem); sem ela o valor e nulo em vez de erro 42703 dentro da transacao.
async function lerEmpresa(runner, companyId, agora = new Date()) {
  const { rows } = await runner.query(
    `-- wa:saldo-empresa
     SELECT c.billing_owner_company_id, c.created_at, c.plan, c.vertical_active, c.vertical,
            c.wa_marketing_quota, c.wa_quality_rating, c.wa_paused_reason,
            c.trial_ends_at, c.billing_status, c.asaas_subscription_id,
            to_jsonb(c) -> 'module_overrides' AS module_overrides, c.custom_subscription_value, c.is_sandbox, c.wa_coexistence,
            c.last_payment_date,
            COALESCE((SELECT u.is_staff FROM users u WHERE u.id = c.owner_id), false) AS dono_staff,
            EXISTS (SELECT 1 FROM company_addons a
                     WHERE a.company_id = c.id AND a.addon_key = 'whatsapp_auto'
                       AND a.status = 'active'
                       AND COALESCE(a.price_cents, 0) > 0
                       AND COALESCE(a.source, '') <> 'trial') AS addon
       FROM companies c WHERE c.id = $1 LIMIT 1`,
    [companyId]
  );
  let r = rows[0];
  if (!r) throw Object.assign(new Error('empresa nao encontrada'), { code: 'EMPRESA_AUSENTE' });
  // Filial cobrada pela matriz (billing_owner_company_id, ex.: segundo CNPJ
  // com 50%): herda a SITUACAO da matriz (plano, teste, assinatura, add-on);
  // numero, qualidade, cota e vendas continuam os da propria loja.
  if (r.billing_owner_company_id && String(r.billing_owner_company_id) !== String(companyId)) {
    const m = await lerLinhaDaMatriz(runner, r.billing_owner_company_id);
    if (m) {
      r = {
        ...r,
        plan: m.plan, trial_ends_at: m.trial_ends_at, billing_status: m.billing_status,
        asaas_subscription_id: m.asaas_subscription_id, custom_subscription_value: m.custom_subscription_value,
        created_at: m.created_at, last_payment_date: m.last_payment_date,
        is_sandbox: r.is_sandbox === true || m.is_sandbox === true,
        dono_staff: r.dono_staff === true || m.dono_staff === true,
        addon: r.addon || m.addon,
        // Liberacao da equipe: a da matriz vale para a filial (ver overrideWhatsapp).
        module_overrides_matriz: m.module_overrides,
      };
    }
  }
  const plan = r.plan ? String(r.plan).toLowerCase() : null;
  const verticais = [r.vertical_active, r.vertical].map((v) => (v ? String(v).toLowerCase() : null));
  const teste = emTeste(r, agora);
  let origem = 'essencial';
  let testeEncerrado = false;
  // Troca de plano pendente (billing.js grava o plano novo ja na geracao do Pix, billing 'pending'):
  // quem estava no bonus dos 15 dias NAO vira Negocio ate pagar; mantem o que tinha (bonus ou fechado).
  let trocaPendente = false;
  if (String(r.billing_status || '').toLowerCase() === 'pending' && plan && PLANOS_COM_FRANQUIA.has(plan) && !r.addon) {
    const e0 = await lerEssencial(runner, companyId);
    trocaPendente = !!(e0 && e0.bonus_inicio);
  }
  if (r.addon) origem = 'addon';
  // Dojo/federacao (vertical karate): avaliado ANTES do teste e do teste
  // vencido; fica como hoje, inclusive Dojo com plano Negocio e teste vencido.
  else if (verticais.some((v) => v && VERTICAIS_COM_FRANQUIA.has(v))) origem = 'vertical';
  else if (teste) origem = 'teste';
  else if (testeVencido(r, agora)) { origem = 'essencial'; testeEncerrado = true; }
  else if (trocaPendente) origem = 'essencial';
  else if (plan && PLANOS_COM_FRANQUIA.has(plan)) origem = 'plano';
  // Liberacao pela equipe (module_overrides.whatsapp): so vale NO TESTE.
  const waOverride = overrideWhatsapp(r.module_overrides, r.module_overrides_matriz);
  const liberadaPelaEquipe = origem === 'teste' && waOverride === true;
  // Essencial pago: tem os 15 dias? (consulta a parte, so aqui; o
  // schema ausente nao derruba as outras lojas)
  let ess = null;
  let origemFinal = origem;
  if (origem === 'essencial') {
    ess = await lerEssencial(runner, companyId);
    if (ess && ess.bonus_fim) {
      // `false` da equipe fecha tambem os dias de bonus.
      origemFinal = new Date(ess.bonus_fim) > agora && waOverride !== false ? 'bonus' : 'essencial';
      // Conta pausada por falta de pagamento (ou cancelada/estornada): o WhatsApp para junto, sem
      // perder os dias ja concedidos nem adormecer; regularizou dentro do prazo, volta.
      if (origemFinal === 'bonus' && !trocaPendente && !(await assinaturaEmDia(runner, companyId, r.billing_status, agora))) {
        origemFinal = 'essencial';
      }
    }
  }
  const cota = r.wa_marketing_quota === null || r.wa_marketing_quota === undefined
    ? null : Number(r.wa_marketing_quota);
  const rating = r.wa_quality_rating ? String(r.wa_quality_rating).toUpperCase() : null;
  return {
    renova: origemFinal !== 'essencial' && origemFinal !== 'teste' && origemFinal !== 'bonus',
    origem: origemFinal,
    // Numero de hoje (coexistencia, continua no celular) ou numero novo (so API).
    coexistencia: r.wa_coexistence === true,
    bonusFim: origemFinal === 'bonus' && ess ? new Date(ess.bonus_fim).toISOString() : null,
    encerrada: origem === 'essencial' && !!(ess && ess.bonus_fim) && new Date(ess.bonus_fim) <= agora,
    // Teste: so abre quando a equipe liberou (module_overrides.whatsapp === true).
    liberadaPelaEquipe,
    waOverride,
    // Teste vencido sem pagar: o item some (fase 'encerrado') e a conexao adormece (waEssencial).
    testeEncerrado,
    // Conta interna (sandbox ou dono da equipe): nunca barrada na conexao nem nas origens FORA_DO_SALDO.
    interna: r.is_sandbox === true || r.dono_staff === true,
    testeAte: teste && fimDoTeste(r) ? fimDoTeste(r).toISOString() : null,
    cotaNovidades: Number.isInteger(cota) && cota >= 0 ? cota : null,
    emAtencao: rating === 'YELLOW' || rating === 'RED' || !!r.wa_paused_reason,
    motivoAtencao: rating === 'YELLOW' || rating === 'RED' ? 'QUALIDADE'
      : (r.wa_paused_reason ? 'PAUSA' : null),
  };
}

// Liberacao do WhatsApp para a loja (decidida aqui, no servidor):
//   plano/addon/vertical: libera (o app ainda confere o plano);
//   teste: so quando a equipe liberou a loja (fase 'teste'); sem isso,
//   fase 'teste_fechado' e liberado false (o app antigo le so `liberado`);
//   essencial: fechado (os 15 dias entram pela waEssencial).
// `envio_pago`: a loja pode GASTAR saldo / mandar o que sai pago e automatico. No teste sem a
// liberacao da equipe ('teste_conexao') ela conecta e conversa (liberado), mas nada que gasta
// saldo sai (envio_pago false; o servidor recusa com PLANO_NEGOCIO).
function liberacaoDe(empresa) {
  const porPlano = empresa.origem === 'plano' || empresa.origem === 'addon' || empresa.origem === 'vertical';
  let fase = 'fechado';
  let liberado = false;
  let envioPago = false;
  if (porPlano) { fase = 'plano'; liberado = true; envioPago = true; }
  else if (empresa.origem === 'bonus') { fase = 'bonus'; liberado = true; envioPago = true; }
  else if (empresa.origem === 'teste') {
    if (empresa.liberadaPelaEquipe === true) { fase = 'teste'; liberado = true; envioPago = true; }
    else if (empresa.waOverride === false) fase = 'teste_fechado'; // equipe fechou: item some, nao conecta
    else { fase = 'teste_conexao'; liberado = true; }
  } else if (empresa.encerrada || empresa.testeEncerrado) fase = 'encerrado';
  return {
    liberado, fase, envio_pago: envioPago, teste_ate: empresa.testeAte || null, bonus_ate: empresa.bonusFim || null,
    coexistencia: empresa.coexistencia === true,
  };
}

function franquiaTotal(bucket, empresa) {
  if (!empresa.renova) return 0;
  if (bucket === 'novidades' && empresa.cotaNovidades !== null) return empresa.cotaNovidades;
  return FRANQUIA_MENSAL[bucket];
}

// Linhas do livro-razao do mes (franquia) + vida toda (presente, pacote).
async function lerLinhas(runner, companyId, periodo) {
  const { rows } = await runner.query(
    `-- wa:saldo-linhas
     SELECT bucket, fonte, kind, COALESCE(grupo, 'base') AS grupo, COALESCE(SUM(qty), 0)::int AS soma
       FROM wa_saldo_lancamentos
      WHERE company_id = $1
        AND (fonte <> 'franquia' OR periodo = $2::date)
      GROUP BY bucket, fonte, kind, COALESCE(grupo, 'base')`,
    [companyId, periodo]
  );
  return rows;
}

// Monta as tres fontes de UM saldo a partir das linhas.
function montarSaldo(bucket, empresa, linhas, periodo, renovaEm) {
  // Os 15 dias (grupo bonus14) e o saldo do teste (base) usam a fonte
  // boas_vindas, mas nunca se misturam: cada fase le so o seu grupo.
  const grupoAtual = empresa.origem === 'bonus' ? GRUPO_BONUS : 'base';
  const doGrupo = (x) => x.fonte !== 'boas_vindas' || x.grupo === grupoAtual;
  const soma = (fonte, kind) => {
    const l = linhas.find((x) => x.bucket === bucket && x.fonte === fonte && x.kind === kind && doGrupo(x));
    return l ? Number(l.soma) : 0;
  };
  const usado = (fonte) => -(soma(fonte, 'consumo') + soma(fonte, 'estorno'));
  const fontes = [];
  const pushFonte = (fonte, total, renova) => {
    const u = Math.min(Math.max(0, usado(fonte)), total);
    fontes.push({ fonte, total, usado: u, restante: Math.max(0, total - u), renova_em: renova });
  };

  // Sem envio pago (teste_conexao, fechado, encerrado): totais 0; o pacote comprado fica guardado no livro-razao.
  if (!liberacaoDe(empresa).envio_pago) return { fontes, periodo };

  const totalFranquia = franquiaTotal(bucket, empresa);
  if (totalFranquia > 0) pushFonte('franquia', totalFranquia, renovaEm);

  // O saldo do teste so conta enquanto a loja esta em teste E a equipe liberou.
  // Assinou o Negocio: vale a franquia do plano; o que sobrou do teste nao
  // acompanha (e nunca vira saldo de quem so e Essencial). Os 15 dias so
  // existem depois de concedidos (o job grava o credito).
  const noTeste = empresa.origem === 'teste' && empresa.liberadaPelaEquipe === true;
  const concedido = linhas.some((x) => x.bucket === bucket && x.kind === 'boas_vindas' && x.grupo === grupoAtual);
  const creditoBV = (noTeste || empresa.origem === 'bonus') ? soma('boas_vindas', 'boas_vindas') : 0;
  // Ainda nao gravado no livro-razao: aparece como disponivel (o reservar grava).
  const totalBV = creditoBV || (noTeste && !concedido ? SALDO_TESTE[bucket] : 0);
  if (totalBV > 0) pushFonte('boas_vindas', totalBV, null);

  const totalPacote = soma('pacote', 'pacote');
  if (totalPacote > 0) pushFonte('pacote', totalPacote, null);

  return { fontes, periodo };
}

function resumir(bucket, empresa, montado, renovaEm) {
  const total = montado.fontes.reduce((s, f) => s + f.total, 0);
  const usado = montado.fontes.reduce((s, f) => s + f.usado, 0);
  const restante = montado.fontes.reduce((s, f) => s + f.restante, 0);
  const bloqueado = bucket === 'novidades' && empresa.emAtencao ? 'NUMERO_EM_ATENCAO' : null;
  return {
    bucket,
    total,
    usado,
    restante,
    // 20% ou menos (e ainda sobra algo): o app avisa UMA vez por aviso_chave.
    baixo: restante > 0 && restante * 5 <= total,
    esgotado: restante <= 0,
    aviso_chave: `${bucket}:${montado.periodo.slice(0, 7)}`,
    renova_em: empresa.renova ? renovaEm : null,
    bloqueado_por: bloqueado,
    fontes: montado.fontes,
    pacote: { ...PACOTES[bucket] },
  };
}

// ── Leitura para o app (e para quem precisa cortar listas) ──
// Nao grava nada. Lanca em erro de banco; a rota traduz.
async function getSaldos(companyId, { agora = new Date(), runner = db } = {}) {
  const periodo = periodoDe(agora);
  const renovaEm = renovaEmDe(agora);
  const empresa = await lerEmpresa(runner, companyId, agora);
  const linhas = await lerLinhas(runner, companyId, periodo);
  const saldos = {};
  for (const b of BUCKETS) {
    saldos[b] = resumir(b, empresa, montarSaldo(b, empresa, linhas, periodo, renovaEm), renovaEm);
  }
  return {
    ativo: ativo(),
    mes: periodo.slice(0, 7),
    renova_em: renovaEm,
    fuso: FUSO,
    plano: { renova: empresa.renova, origem: empresa.origem },
    liberacao: liberacaoDe(empresa),
    envio_pago: liberacaoDe(empresa).envio_pago,
    numero: { em_atencao: empresa.emAtencao, motivo: empresa.motivoAtencao },
    saldos,
  };
}

// So a liberacao (uma consulta), para o /auth/me. Nunca lanca: erro = null
// e o app cai no comportamento por plano.
async function lerLiberacao(companyId, { agora = new Date(), runner = db } = {}) {
  try {
    return liberacaoDe(await lerEmpresa(runner, companyId, agora));
  } catch (_) {
    return null;
  }
}

// Teste NAO liberado pela equipe (fase 'teste_fechado'): nada pago nem
// automatico sai, nem as origens FORA_DO_SALDO (que nao passam pelo reservar).
// Nunca lanca; na duvida, false (nao muda o que ja funciona). Sem a trava
// WA_SALDO_ATIVO, sempre false.
// estadoTeste (envio pago): 'aberto' (envio_pago, ou conta interna) | 'conexao' (teste sem liberacao:
// conecta, mas nada pago sai) | 'fechado' (sem envio pago: teste fechado, Essencial fechado, encerrado) | 'erro'. Em erro de leitura, quem chama BLOQUEIA (testeFechado)
// ou devolve a linha para a fila (despacho).
async function estadoTeste(companyId, { agora = new Date(), runner = db } = {}) {
  if (!ativo() || isento(companyId)) return 'aberto';
  try {
    const e = await lerEmpresa(runner, companyId, agora);
    if (e.interna) return 'aberto';
    const lib = liberacaoDe(e);
    if (lib.envio_pago) return 'aberto';
    return lib.fase === 'teste_conexao' ? 'conexao' : 'fechado';
  } catch (_) {
    return 'erro';
  }
}

// Codigo da recusa para cada estado que bloqueia.
function codigoDoEstado(estado) {
  if (estado === 'conexao') return CODE_PLANO_NEGOCIO;
  if (estado === 'erro') return 'SALDO_INDISPONIVEL';
  return 'SALDO_ESGOTADO';
}

async function testeFechado(companyId, opts) {
  return (await estadoTeste(companyId, opts)) !== 'aberto';
}

// A loja nao pode mandar nada pago/automatico agora? null = pode. Senao { code, error, status }.
// Para ligar automatica, rodar automatica, envio de teste, convite e pacote. Sem WA_SALDO_ATIVO, null.
// Erro de leitura NAO bloqueia aqui (e so porta de entrada de tela); o reservar bloqueia na duvida.
async function bloqueioDeEnvioPago(companyId, opts) {
  const estado = await estadoTeste(companyId, opts);
  if (estado === 'conexao') return { code: CODE_PLANO_NEGOCIO, error: MSG_PLANO_NEGOCIO, status: 403 };
  if (estado === 'fechado') return { code: CODE_INDISPONIVEL, error: MSG_INDISPONIVEL, status: 403 };
  return null;
}

async function restante(companyId, bucket, opts) {
  const s = await getSaldos(companyId, opts);
  return s.saldos[bucket].restante;
}

function recusa(code, extra = {}) {
  return { ok: false, code, ...extra };
}

// ── RESERVAR ────────────────────────────────────────────────
// Guarda 1 mensagem do saldo `bucket`. `runner` PRECISA ser um client
// dentro de uma transacao (BEGIN ja feito): o advisory lock e de
// transacao e some no COMMIT/ROLLBACK, junto com o INSERT na wa_outbox.
//
//   { companyId, bucket, refKey, outboxId?, conversaId?, agora? }
//
// Nunca lanca. Devolve:
//   { ok:true,  fonte, lancamento_id, restante, baixo }       reservou
//   { ok:true,  modo:'desligado' | isento:true }               trava/Aura
//   { ok:true,  jaReservado:true, fonte }                      refKey repetida
//   { ok:false, code:'SALDO_ESGOTADO', restante:0, renova_em } sem saldo
//   { ok:false, code:'NUMERO_EM_ATENCAO' }                     novidades com numero em atencao
//   { ok:false, code:'SALDO_INDISPONIVEL', motivo }            duvida/erro: bloqueia
// Quem recebe ok:false NAO enfileira e grava `code` como skip_reason.
async function reservar(runner, { companyId, bucket, refKey, outboxId = null, conversaId = null, agora = new Date() } = {}) {
  try {
    if (!companyId || !BUCKETS.includes(bucket) || !refKey) {
      return recusa('SALDO_INDISPONIVEL', { motivo: 'PARAMETROS' });
    }
    if (!ativo()) return { ok: true, modo: 'desligado' };
    if (isento(companyId)) return { ok: true, isento: true };
    if (!runner || runner === db || typeof runner.query !== 'function') {
      return recusa('SALDO_INDISPONIVEL', { motivo: 'SEM_TRANSACAO' });
    }

    // Serializa quem gasta o MESMO saldo da MESMA empresa.
    await runner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`wa_saldo:${companyId}:${bucket}`]);

    const ja = await runner.query(
      'SELECT fonte FROM wa_saldo_lancamentos WHERE company_id = $1 AND ref_key = $2 AND kind = \'consumo\'',
      [companyId, refKey]
    );
    if (ja.rows.length) return { ok: true, jaReservado: true, fonte: ja.rows[0].fonte };

    const periodo = periodoDe(agora);
    const renovaEm = renovaEmDe(agora);
    const empresa = await lerEmpresa(runner, companyId, agora);

    // Numero em atencao pausa as novidades; avisos e aurinha seguem.
    if (bucket === 'novidades' && empresa.emAtencao) {
      return recusa('NUMERO_EM_ATENCAO', { motivo: empresa.motivoAtencao });
    }

    // Saldo do teste: grava uma vez (ref_key unico por saldo), so com a
    // liberacao da equipe. Sem ela, sem fonte nenhuma: SALDO_ESGOTADO.
    if (empresa.origem === 'teste' && empresa.liberadaPelaEquipe === true && SALDO_TESTE[bucket] > 0) {
      await runner.query(
        `INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, ref_key, meta)
         VALUES ($1, $2, 'boas_vindas', 'boas_vindas', $3, $4, $5)
         ON CONFLICT (company_id, ref_key) DO NOTHING`,
        [companyId, bucket, SALDO_TESTE[bucket], `boas_vindas:${bucket}`, JSON.stringify({ origem: 'saldo_teste' })]
      );
    }

    const linhas = await lerLinhas(runner, companyId, periodo);
    // Sem envio pago: nada gasta, nem o pacote comprado (fica guardado). No teste sem a liberacao
    // da equipe o motivo e PLANO_NEGOCIO (o app mostra "disponivel no plano Negocio"); nas demais
    // fases fechadas, SALDO_ESGOTADO como sempre.
    const lib = liberacaoDe(empresa);
    if (!lib.envio_pago) {
      return recusa(lib.fase === 'teste_conexao' ? CODE_PLANO_NEGOCIO : 'SALDO_ESGOTADO', { restante: 0, renova_em: null });
    }

    const montado = montarSaldo(bucket, empresa, linhas, periodo, renovaEm);
    const alvo = montado.fontes.find((f) => f.restante > 0);
    if (!alvo) return recusa('SALDO_ESGOTADO', { restante: 0, renova_em: empresa.renova ? renovaEm : null });

    const ins = await runner.query(
      `INSERT INTO wa_saldo_lancamentos
         (company_id, bucket, kind, fonte, qty, periodo, ref_key, outbox_id, conversa_id, grupo)
       VALUES ($1, $2, 'consumo', $3, -1, $4, $5, $6, $7, $8)
       ON CONFLICT (company_id, ref_key) DO NOTHING
       RETURNING id`,
      [companyId, bucket, alvo.fonte, alvo.fonte === 'franquia' ? periodo : null, refKey, outboxId, conversaId,
        alvo.fonte === 'boas_vindas' && empresa.origem === 'bonus' ? GRUPO_BONUS : null]
    );
    if (!ins.rows.length) return recusa('SALDO_INDISPONIVEL', { motivo: 'REF_DUPLICADA' });

    const total = montado.fontes.reduce((s, f) => s + f.total, 0);
    const resta = montado.fontes.reduce((s, f) => s + f.restante, 0) - 1;
    return {
      ok: true,
      fonte: alvo.fonte,
      lancamento_id: Number(ins.rows[0].id),
      restante: resta,
      baixo: resta > 0 && resta * 5 <= total,
    };
  } catch (e) {
    console.error('[waSaldo] reservar falhou (bloqueia):', e.code || '', e.message);
    return recusa('SALDO_INDISPONIVEL', { motivo: e.code || 'ERRO' });
  }
}

// Reserva avulsa, com transacao propria: para quem NAO enfileira pela
// waOutbox (ex.: a Aurinha). Quem enfileira usa reservar() dentro da
// propria transacao do INSERT.
async function reservarAvulso(opts) {
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    const r = await reservar(client, opts);
    if (r.ok) await client.query('COMMIT'); else await client.query('ROLLBACK');
    return r;
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) { /* ja caiu */ } }
    console.error('[waSaldo] reservarAvulso falhou (bloqueia):', e.code || '', e.message);
    return recusa('SALDO_INDISPONIVEL', { motivo: e.code || 'ERRO' });
  } finally {
    if (client) client.release();
  }
}

// ── DEVOLVER ────────────────────────────────────────────────
// Estorna o debito de uma mensagem que falhou de vez (permanente, 5
// tentativas, pulada no despacho ou recusada pela Meta). Idempotente:
// o estorno tem ref_key proprio. Nunca lanca; falha de estorno vai para
// o log (o cliente nao perde por erro nosso sem a gente saber).
//   devolver({ outboxId })  |  devolver({ companyId, refKey })
async function devolver({ outboxId = null, companyId = null, refKey = null } = {}) {
  // Sem checar a trava: reserva feita com ela ligada volta mesmo depois de desligada.
  if (!outboxId && !(companyId && refKey)) return { devolvido: false };
  if (outboxId) {
    // Barato e sem transacao: a imensa maioria dos pulados nunca reservou.
    try {
      const r = await db.query(
        `-- wa:saldo-devolver-existe
         SELECT 1 FROM wa_saldo_lancamentos WHERE outbox_id = $1 AND kind = 'consumo' LIMIT 1`,
        [outboxId]
      );
      if (!r || !r.rows || !r.rows.length) return { devolvido: false };
    } catch (e) {
      if (schemaMissing(e)) return { devolvido: false };
      console.error('[waSaldo] devolver (checagem) falhou:', e.code || '', e.message);
      return { devolvido: false, erro: e.code || 'ERRO' };
    }
  }
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    const { rows } = await client.query(
      outboxId
        ? `SELECT company_id, bucket, fonte, grupo, periodo::text AS periodo, ref_key FROM wa_saldo_lancamentos
            WHERE outbox_id = $1 AND kind = 'consumo' LIMIT 1`
        : `SELECT company_id, bucket, fonte, grupo, periodo::text AS periodo, ref_key FROM wa_saldo_lancamentos
            WHERE company_id = $1 AND ref_key = $2 AND kind = 'consumo' LIMIT 1`,
      outboxId ? [outboxId] : [companyId, refKey]
    );
    if (!rows.length) { await client.query('ROLLBACK'); return { devolvido: false }; }
    const o = rows[0];
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`wa_saldo:${o.company_id}:${o.bucket}`]);
    const ins = await client.query(
      `INSERT INTO wa_saldo_lancamentos (company_id, bucket, kind, fonte, qty, periodo, ref_key, outbox_id, grupo)
       VALUES ($1, $2, 'estorno', $3, 1, $4, $5, $6, $7)
       ON CONFLICT (company_id, ref_key) DO NOTHING
       RETURNING id`,
      [o.company_id, o.bucket, o.fonte, o.periodo, `estorno:${o.ref_key}`, outboxId, o.grupo || null]
    );
    await client.query('COMMIT');
    return { devolvido: ins.rows.length > 0 };
  } catch (e) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) { /* ja caiu */ } }
    if (!schemaMissing(e)) console.error('[waSaldo] devolver falhou:', e.code || '', e.message);
    return { devolvido: false, erro: e.code || 'ERRO' };
  } finally {
    if (client) client.release();
  }
}

// Texto unico (sem bastidor) para recusar conexao e compra de pacote quando a loja nao tem o WhatsApp.
const CODE_PLANO_NEGOCIO = 'PLANO_NEGOCIO';
const MSG_PLANO_NEGOCIO = 'As mensagens automáticas estão disponíveis no plano Negócio, depois da assinatura.';
const MSG_INDISPONIVEL = 'O WhatsApp da loja não está disponível no seu plano agora. Se quiser testar, fale com a gente pelo Suporte.';
const CODE_INDISPONIVEL = 'WHATSAPP_INDISPONIVEL';

// A loja NAO tem o WhatsApp agora? So com WA_SALDO_ATIVO ligado. Erro de leitura = false (nao bloqueia
// ninguem por erro nosso; o envio continua barrado pelo reservar, que bloqueia na duvida).
async function indisponivel(companyId, { agora = new Date(), runner = db } = {}) {
  if (!ativo() || isento(companyId)) return false;
  try {
    const e = await lerEmpresa(runner, companyId, agora);
    if (e.interna) return false; // sandbox e equipe nunca sao barradas na conexao
    return liberacaoDe(e).liberado === false;
  } catch (_) {
    return false;
  }
}

const CODE_NUMERO_NOVO = 'NUMERO_NOVO_NO_TESTE';
const MSG_NUMERO_NOVO = 'No teste, a Aura liga o número que a loja já usa. Um número novo entra depois da assinatura.';

// A loja esta em TESTE (sem pagar)? So com WA_SALDO_ATIVO; erro de leitura = false.
async function estaEmTeste(companyId, { agora = new Date(), runner = db } = {}) {
  if (!ativo() || isento(companyId)) return false;
  try { return (await lerEmpresa(runner, companyId, agora)).origem === 'teste'; } catch (_) { return false; }
}

module.exports = {
  CODE_NUMERO_NOVO, MSG_NUMERO_NOVO, estaEmTeste,
  MSG_INDISPONIVEL, CODE_INDISPONIVEL, indisponivel, CODE_PLANO_NEGOCIO, MSG_PLANO_NEGOCIO, bloqueioDeEnvioPago, codigoDoEstado,
  BUCKETS, FRANQUIA_MENSAL, BOAS_VINDAS, SALDO_TESTE, SALDO_BONUS, GRUPO_BONUS, lerEssencial, PACOTES, SOURCE_BUCKET, FORA_DO_SALDO, FUSO,
  ativo, isento, assinaturaEmDia, estadoTeste, testeFechado, overrideWhatsapp, emTeste, testeVencido, fimDoTeste, liberacaoDe, lerLiberacao, bucketDaOrigem, foraDoSaldo, periodoDe, renovaEmDe,
  getSaldos, lerEmpresa, restante, reservar, reservarAvulso, devolver,
};
