// ============================================================
// AURA. — Autenticacao
//
// PR35 (2026-04-28): /auth/login, /register e /me agora expoem
// ai_enabled e ai_consent_at no company. useAiAccess do frontend
// usa pra gating do painel IA (Modo Consulta + brief auto). Sem
// esses campos, IA nunca liberava mesmo com UPDATE no banco.
//
// MULTICNPJ Sessao 1 (2026-05-02): politica consolidated-default.
// Quando user tem 2+ empresas ativas, login/me/refresh emitem JWT
// com `company=null, consolidated_view=true`. Frontend renderiza
// painel consolidado por padrao. Telas que precisam de scope
// especifico (PDV/NF-e/Folha) usam <RequireCompanyScope /> que
// abre picker e dispara switchCompany() pra trocar o JWT.
//
// FIX 2026-05-03: resolveDefaultContext e companyCount agora usam
// query PERMISSIVE (`WHERE c.owner_id = $1 OR cm.user_id = $1`) em
// vez de JOIN strict em company_members. Caso edge: empresa criada
// via Multi-CNPJ podia nao ter entry em company_members, fazendo o
// resolveDefaultContext nao ver e o user cair em modo single-company
// com a primary em vez de consolidated. Agora robusto a essa falha
// estrutural (que tambem foi corrigida em userCompanies.js POST).
//
// feat/terms-acceptance (2026-05-14): /auth/register agora exige
// terms_accepted=true no body e persiste terms_accepted_at + terms_version
// na tabela users (migration 114). Qualquer cadastro sem aceite recebe 400.
//
// Track G (2026-06-09): acesso real karate. resolveKarateContext deriva
// federation_id (federacao=company.id; dojo=company.federation_id) e
// karate_role (owner->federation_admin/dojo_owner; demais role_label crus)
// a partir da company primaria. Exposto no JWT (login/refresh/register) e
// no objeto company de /login, /me e /register. Sem migration: a coluna
// companies.federation_id ja existe. requireCompanyAccess inalterado.
//
// FIX 2026-06-15: /me e /login agora expoem extra_seats_granted no objeto
// company (via getExtraSeatsForCompany, defensivo a 42703 -> 0). Era a
// metade que faltou do fix de 13/05: o gate de Equipe (configuracoes.tsx)
// usa company.extra_seats_granted como fallback pra liberar a gestao de
// acessos no Essencial quando ha acesso extra pago. Sem o campo, o
// fallback ficava sempre 0 e o cliente via "A partir do plano Negocio"
// apesar do acesso pago (caso Encanto). Nao toca os SELECTs criticos.
//
// Fase 0 Dojô (2026-06-17): dojo_id propagado no JWT (login/refresh/register)
// e no objeto company de /login, /me e /register. resolveKarateContext
// agora retorna { federation_id, karate_role, dojo_id }. Usado por
// requireDojoAccess (Canal A) para escopar endpoints /dojo/*.
//
// ── F11 Sign Up de dojo (2026-08-11) ────────────────────────
// /auth/register passa a aceitar { vertical:'karate_dojo', federation_id }.
// Antes disso era IMPOSSIVEL um dojo entrar sozinho: o INSERT INTO companies
// nao gravava vertical/vertical_active/federation_id, e o unico caminho era
// PATCH /admin/clients/:cid/karate (adminOnly). Sem os dois campos, o JWT
// nascia sem dojo_id/federation_id e requireDojoAccess devolvia 403
// NOT_DOJO_TOKEN — o sensei nao conseguia nem PEDIR conexao a federacao
// (POST /federation/:id/dojo/connection), que e o passo seguinte da F6.
//
// TRES REGRAS QUE ESTE ARQUIVO NAO PODE VIOLAR:
//  1. karate_dojo_linked_at continua NULO. Criar a conta NAO e estar
//     filiado — a filiacao vem do ACEITE da federacao (F6,
//     karateAffiliationRequestsAdmin.js). Escolher a federacao aqui e
//     DECLARACAO DE INTENCAO: define o roteamento tecnico (federation_id),
//     nao o vinculo. Se este INSERT algum dia setar linked_at, o dojo
//     aparece como filiado sem a federacao ter aprovado nada.
//  2. fpkt_affiliation_id nunca e gerado. O numero FPKT e SEMPRE digitado
//     pela federacao no aceite — "o backend NUNCA gera numero".
//  3. O caminho de varejo e bit-a-bit o mesmo. Sem `vertical` no body,
//     nenhuma query nova roda e vertical/vertical_active/federation_id vao
//     NULL no INSERT (exatamente o que o DEFAULT ja fazia).
//
// E-mail/CNPJ podem coincidir com um dos registros federativos existentes:
// NAO tentamos casar, vincular nem reivindicar nada. Se o CNPJ ja tem
// company, o cadastro de dojo para em 409 (em vez de "entrar" na empresa
// alheia como o fluxo de varejo faz) — a ligacao com o registro da
// federacao acontece depois, no aceite.
//
// ── Frente no cadastro (2026-10-05) ─────────────────────────
// /auth/register aceita { segment, segment_source, extras, cnae_principal,
// cnae_descricao, segment_suggested } (services/segment.js). So vale em
// empresa NOVA de cadastro self-service (self_serve=true ou codigo COMECAR);
// a frente nasce ligada na mesma transacao. Sem segment: fluxo identico.
// login/me/register expoem company.segment (no corpo, nao no JWT).
//
// ── Origem do cadastro (15/10/2026, card t2-09) ─────────────
// /auth/register aceita `origem` { utm_source, utm_medium, utm_campaign,
// utm_content, utm_term, landing_page, referrer, first_seen_at } — o primeiro
// toque do site (aura-site js/origem.js). Sanitizado em services/signupOrigem
// (whitelist, tamanhos, sem query/hash, referrer so o host) e gravado em
// companies.signup_origin (migration 387) so em empresa NOVA, atras de
// SAVEPOINT. Sem `origem` (ou invalida): nada muda. A cidade do CNPJ tambem
// e gravada no cadastro (em segundo plano, depois do COMMIT).
//
// ── Porta de entrada 1/5 (21/10/2026, tq-66) ────────────────
// WhatsApp da pessoa obrigatorio em conta NOVA de varejo (cria empresa e nao
// e dojo) QUANDO WHATSAPP_OBRIGATORIO_NO_CADASTRO=true (desligado por padrao;
// liga junto com a tela nova, tq-69). Desligado, vazio ou fixo seguem como
// sempre, sem 400; celular valido e normalizado e ganha handshake: `whatsapp` no corpo (ou `phone`, o campo de sempre), validado em
// services/whatsappCadastro (DDD da Anatel + 9 + 8 digitos, +55 opcional,
// fixo recusado) -> 400 com code WHATSAPP_*. Convite (sem company_name),
// quem entra numa empresa existente pelo CNPJ e dojo seguem como antes.
// Gravado normalizado (11 digitos) em users.phone. companies.phone recebe
// `company_phone` (telefone da loja, o da Receita) quando vier; sem ele,
// o mesmo telefone de antes (ninguem que le companies.phone perde dado).
// A conta nova ganha um handshake AURA-XXXX (services/signupHandshake,
// migration 402), devolvido em `whatsapp_handshake` com o link wa.me pronto.
// Estado 'aguardando'; confirmacao so manual pela equipe (nao ha webhook do
// numero da Aura). O handshake nunca bloqueia a conta.
// Ligar a obrigatoriedade: WHATSAPP_OBRIGATORIO_NO_CADASTRO=true.
// `lead_token` (POST /auth/signup-lead, services/signupLead) liga o lead das
// etapas a conta criada e, sem `origem` no corpo, a conta herda a do lead.
// ============================================================
const router  = require('express').Router();
const bcrypt  = require('bcrypt');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const db      = require('../config/database');
const { validateRuntimeEnv } = require('../config/env');
const { requireAuth } = require('../middleware/auth');
const { logAuditAction, contextoDaRequisicao } = require('../middleware/auditLog');
const { sendSelfServeSignupNotification } = require('../services/mailer');
const { issueVerification } = require('./verification');
const { resolveKarateContext } = require('../config/karateRoles');
const { getExtraSeatsForCompany, getExtraSeatsMap } = require('../services/extraSeats');
const { appModeDaRequisicao } = require('../utils/appMode');
const trialRegra = require('../services/trialRegra');
const waSaldo = require('../services/waSaldo');
const { applySegment, isValidSegment, normalizeCnae, ALLOWED_EXTRAS } = require('../services/segment');
const signupOrigem = require('../services/signupOrigem');
const { lookupCNPJ } = require('../services/cnpj');
const regimeLog = require('../services/regimeLog');
const regimeDoCadastroSvc = require('../services/regimeDoCadastro');
const regimeReconferir = require('../services/regimeReconferir');
const documentoEmpresa = require('../services/documentoEmpresa');
const whatsappCadastro = require('../services/whatsappCadastro');
const signupHandshake = require('../services/signupHandshake');
const signupLead = require('../services/signupLead');
const { normalizarTelefoneSemRecusar } = require('../utils/telefone');
const { datasDoAtraso } = require('../services/cobrancaAssinatura');
const refreshDeSessao = require('../services/refreshDeSessao');
const { buscarEmpresaComAcesso } = require('../services/empresaComAcesso');
const equipeAura = require('../utils/equipeAura');
const { nomeDaLoja } = require('../utils/nomeDaLoja');

let redis = null;
try { redis = require('../config/redis').default || require('../config/redis'); } catch (_) {}

const env        = validateRuntimeEnv();
const JWT_SECRET = env.JWT_SECRET;
const ACCESS_TTL  = '1h';
const REFRESH_TTL_MS = refreshDeSessao.REFRESH_TTL_MS; // 7 dias (navegador comum)
const IS_PROD = env.NODE_ENV === 'production';

// MULTICNPJ: ranking de planos pra calcular plan efetivo no modo consolidado.
const PLAN_RANK = { essencial: 1, negocio: 2, expansao: 3, personalizado: 4 };

// F11: verticais que o proprio cliente pode declarar no cadastro. Lista
// FECHADA de propósito — a regra de onboarding.js ("vertical NUNCA e ativada
// automaticamente ... so a equipe Aura ativa via Gestao Aura") continua
// valendo para todas as outras. A excecao existe porque o dojo precisa do
// par vertical + federation_id ja no primeiro token para conseguir pedir
// filiacao; nenhuma outra vertical tem essa dependencia.
const SELF_SERVE_VERTICALS = new Set(['karate_dojo']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 05/10/2026 — frente escolhida no cadastro ("Qual e o seu ramo?").
// Entrada publica: tudo whitelist e tamanho curto. 'staff' NUNCA vem do
// cliente (vira 'user'). Plano nao e escolhido aqui. Devolve
// { error } ou { value: null } (sem frente: fluxo de hoje) ou
// { value: { segment, extras, source, meta } }.
const CLIENT_SEGMENT_SOURCES = ['cnae', 'landing', 'user'];
function parseSignupSegment(body) {
  const raw = body.segment;
  if (raw === undefined || raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' || raw.length > 20 || !isValidSegment(raw.trim().toLowerCase())) {
    return { error: 'Ramo de atividade invalido', code: 'SEGMENT_INVALID' };
  }
  const segment = raw.trim().toLowerCase();

  let extras = [];
  if (body.extras !== undefined && body.extras !== null) {
    if (!Array.isArray(body.extras) || body.extras.length > ALLOWED_EXTRAS.length + 2 ||
        body.extras.some((e) => typeof e !== 'string' || !ALLOWED_EXTRAS.includes(e))) {
      return { error: 'Recurso extra invalido', code: 'EXTRAS_INVALID' };
    }
    extras = Array.from(new Set(body.extras));
  }

  const source = (typeof body.segment_source === 'string' && CLIENT_SEGMENT_SOURCES.includes(body.segment_source))
    ? body.segment_source : 'user';

  const sug = typeof body.segment_suggested === 'string' ? body.segment_suggested.trim().toLowerCase() : '';
  const desc = typeof body.cnae_descricao === 'string' ? body.cnae_descricao.trim().slice(0, 200) : '';
  return {
    value: {
      segment,
      extras,
      source,
      meta: {
        segment_suggested: isValidSegment(sug) ? sug : null,
        // aceita "4774-1/00", "4774100" ou o objeto {code, description} da consulta
        cnae_principal: normalizeCnae(body.cnae_principal),
        cnae_descricao: desc || null,
      },
    },
  };
}

function signAccessToken(payload) {
  return jwt.sign({ ...payload, type: 'access' }, JWT_SECRET, { expiresIn: ACCESS_TTL });
}
// 09/11/2026: refresh token do app instalado (X-Aura-App: standalone; desde
// 12/12/2026 tambem o app para PC, X-Aura-App: desktop/<versao>) e
// deslizante -- 30 dias sem uso, nao 7 dias do login. Regras e motivo em
// services/refreshDeSessao.js. O navegador comum segue com os 7 dias.
function signRefreshToken(payload, req) {
  const r = refreshDeSessao.assinarRefresh(payload, JWT_SECRET, { deslizante: refreshDeSessao.ehStandalone(req) });
  return { token: r.token, jti: r.jti, expiresAt: r.expiresAt, deslizante: r.deslizante };
}
function hashToken(token) { return refreshDeSessao.hashToken(token); }
function setRefreshCookie(res, refreshToken, maxAgeMs) {
  res.cookie('aura_refresh', refreshToken, { httpOnly: true, secure: IS_PROD, sameSite: IS_PROD ? 'strict' : 'lax', maxAge: maxAgeMs || REFRESH_TTL_MS, path: '/api/v1/auth' });
}
function clearRefreshCookie(res) { res.clearCookie('aura_refresh', { path: '/api/v1/auth' }); }
async function storeRefreshToken(userId, refreshToken, req, expiresAt) {
  // 22/09/2026 (PWA Fase 2): por onde a pessoa abriu o painel (X-Aura-App),
  // para medir quem usa pelo app instalado. Coluna da migration 349.
  // 12/12/2026 (ap-23b): app para PC = 'desktop' (X-Aura-App: desktop/<versao>
  // ou Origin app://aura). Ver utils/appMode.js.
  const appMode = appModeDaRequisicao(req);
  try {
    await refreshDeSessao.gravarRefresh(db, {
      userId, token: refreshToken, req, appMode,
      expiresAt: expiresAt || new Date(Date.now() + REFRESH_TTL_MS),
    });
  } catch (err) {
    // O login nao cai por falha ao gravar a linha (comportamento de antes).
    // O deslizante se recupera: o /refresh grava a linha que faltou.
    console.warn('storeRefreshToken falhou:', err && err.message);
  }
}

// 24/10/2026 (tq-86): datas do atraso no MESMO objeto em que esta
// billing_status — contrato com o app (muro de assinatura):
//   billing_overdue_since    AAAA-MM-DD, vencimento da cobranca OVERDUE mais
//                            antiga; null fora de atraso
//   billing_pause_screens_on overdue_since + 2 (DIAS_ATE_PAUSA_TELAS)
//   billing_pause_caixa_on   overdue_since + 7 (DIAS_ATE_PAUSA_CAIXA)
// So consulta o banco quando billing_status = 'overdue'; nunca lanca.
async function withBillingDates(shaped, companyId, billingStatus) {
  if (!shaped) return shaped;
  const datas = await datasDoAtraso({ db, companyId, billingStatus });
  return { ...shaped, ...datas };
}

// 15/06/2026: anexa extra_seats_granted ao objeto company ja moldado.
// Helper defensivo (captura 42703 pre-migration -> 0). Nunca lanca.
async function withExtraSeats(shaped, companyId) {
  if (!shaped || !companyId) return shaped;
  let extra = 0;
  try { extra = await getExtraSeatsForCompany(companyId); } catch (_) { extra = 0; }
  return { ...shaped, extra_seats_granted: extra };
}

async function resolveDefaultContext(userId, dbConn) {
  const conn = dbConn || db;
  const { rows } = await conn.query(
    `SELECT DISTINCT ON (c.id)
            c.id, c.legal_name, c.trade_name, c.plan, c.onboarding_step,
            c.trial_ends_at, c.module_overrides, c.billing_status,
            c.access_code_used, c.vertical_active, c.vertical, c.ai_enabled, c.ai_consent_at,
            c.federation_id, c.segment,
            c.is_sandbox,
            c.is_primary, c.created_at,
            CASE
              WHEN c.owner_id = $1 THEN 'owner'
              ELSE COALESCE(cm.role_label, 'member')
            END AS member_role
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id
        AND cm.user_id = $1
        AND cm.status = 'active'
        AND cm.is_active = true
      WHERE (c.owner_id = $1 OR cm.user_id = $1)
        AND c.is_active = true
      ORDER BY c.id, c.is_primary DESC NULLS LAST, c.created_at ASC`,
    [userId]
  );

  rows.sort((a, b) => {
    if (a.is_primary && !b.is_primary) return -1;
    if (!a.is_primary && b.is_primary) return 1;
    return new Date(a.created_at) - new Date(b.created_at);
  });

  if (rows.length === 0) {
    return { count: 0, primary: null, consolidated: false, effectivePlan: 'essencial' };
  }
  if (rows.length === 1) {
    return {
      count: 1,
      primary: rows[0],
      consolidated: false,
      effectivePlan: rows[0].plan || 'essencial',
    };
  }

  const maxPlan = rows.reduce((acc, c) => {
    const r = PLAN_RANK[c.plan] || 1;
    return r > acc.rank ? { plan: c.plan, rank: r } : acc;
  }, { plan: 'essencial', rank: 1 });

  return {
    count: rows.length,
    primary: rows[0],
    consolidated: true,
    effectivePlan: maxPlan.plan,
  };
}

function shapeCompany(company, fallbackMemberRole) {
  if (!company) return null;
  const member_role = company.member_role || fallbackMemberRole || 'owner';
  // Track G (acesso real): federation_id + karate_role derivados da company.
  // null fora de karate; federacao->id proprio, dojo->federation_id (pai).
  const karate = resolveKarateContext({ ...company, member_role });
  return {
    id: company.id,
    // 21/11/2026: `name` e o NOME DA LOJA pela regra unica
    // (utils/nomeDaLoja.js): nome fantasia, senao razao social. Antes vinha
    // a razao social primeiro (24/10) e o app mostrava, em mensagens,
    // fechamento de caixa e telas, o nome da dona (conta CPF/MEI) ou o nome
    // antigo, enquanto a troca de loja ja mostrava o fantasia. A razao
    // social, para o que a lei pede, continua em `legal_name`.
    name: nomeDaLoja(company, company.name || null),
    // 24/10/2026: nome fantasia e razao social separados. null quando vazio
    // (21/11: so espacos tambem e vazio).
    trade_name: typeof company.trade_name === 'string' && company.trade_name.trim() ? company.trade_name : null,
    legal_name: company.legal_name || null,
    plan: company.plan,
    onboarding_step: company.onboarding_step,
    module_overrides: company.module_overrides || {},
    trial_active: !!(company.trial_ends_at && new Date(company.trial_ends_at) > new Date()),
    trial_ends_at: company.trial_ends_at,
    billing_status: company.billing_status || null,
    access_code_used: !!(company.access_code_used),
    vertical_active: company.vertical_active || null,
    vertical: company.vertical || null,
    // 05/10/2026: frente da empresa (migration 366). null = legado.
    segment: company.segment || null,
    ai_enabled: !!(company.ai_enabled),
    ai_consent_at: company.ai_consent_at || null,
    // 18/10/2026 (f4-12): empresa de teste (migration 320). O app libera a
    // pagina Black Friday para conta de teste lendo company.is_sandbox.
    // Sempre booleano: ausente/null no banco vira false.
    is_sandbox: company.is_sandbox === true,
    member_role,
    federation_id: karate.federation_id,
    karate_role: karate.karate_role,
    dojo_id: karate.dojo_id,
  };
}

// POST /api/v1/auth/register
router.post('/register', async (req, res) => {
  const { name, email, password, company_name, phone, cnpj, cpf, access_code, terms_accepted, terms_version, self_serve, vertical, federation_id, tax_regime, whatsapp, company_phone, lead_token } = req.body;
  const isSelfServe = (self_serve === true || self_serve === 'true');
  // 20/10/2026: conta sem CNPJ ("Nao tenho CNPJ" no cadastro). O CPF so vale
  // quando NAO veio cnpj — com cnpj no corpo o fluxo e o de sempre e o cpf e
  // ignorado. Gravado em companies.cpf (migration 400), nunca em cnpj/tax_id.
  const cleanCpf = (!cnpj && cpf) ? documentoEmpresa.onlyDigits(cpf) : null;
  // 12/10/2026: o regime que o cadastro detectou pela Receita vem no corpo e
  // é gravado na empresa nova. Antes ninguém gravava e TODO cadastro ficava
  // com o default da coluna (simples_nacional) — 148 de 149 empresas.
  const REGIMES = regimeDoCadastroSvc.REGIMES;
  // 20/10/2026: conta com CPF nao tem regime (nao ha Receita para consultar).
  // Nada de inventar: o tax_regime do corpo e ignorado e a coluna (NOT NULL)
  // fica no default; o app trata o regime como "a confirmar" enquanto nao
  // houver CNPJ (GET /companies/:id/profile -> regime_a_confirmar).
  // 17/11/2026 (b-tq-regime-cadastro): o regime final e decidido logo antes
  // do INSERT da empresa (services/regimeDoCadastro), com a Receita.
  let regimeDoCadastro = (!cleanCpf && REGIMES.includes(tax_regime)) ? tax_regime : null;
  let decisaoDoRegime = null;
  const isComecarCode = typeof access_code === 'string' && access_code.toUpperCase().trim() === 'COMECAR';

  if (!name || !email || !password) return res.status(400).json({ error: 'Campos obrigatorios: name, email, password' });
  // Aceite dos Termos obrigatorio — registrado para fins de auditoria juridica (migration 114)
  if (!terms_accepted) return res.status(400).json({ error: 'O aceite dos Termos de Uso e obrigatorio para criar uma conta' });
  if (password.length < 8) return res.status(400).json({ error: 'Senha deve ter pelo menos 8 caracteres' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail invalido' });
  if (cleanCpf !== null) {
    if (!documentoEmpresa.validateCPF(cleanCpf)) {
      return res.status(400).json({ error: 'CPF invalido. Confira os numeros.', code: 'CPF_INVALID' });
    }
    if (!company_name || !String(company_name).trim()) {
      return res.status(400).json({ error: 'Informe o nome da sua loja', code: 'COMPANY_NAME_REQUIRED' });
    }
  }

  // ── F11: ramo declarado no cadastro (opcional) ─────────────
  // Sem `vertical` no body nada abaixo roda e o fluxo segue identico ao
  // que sempre foi (varejo). Todas as validacoes de dojo sao feitas ANTES
  // de abrir a transacao — nao ha por que hashear senha e inserir usuario
  // para descobrir que a federacao nao foi escolhida.
  const requestedVertical = (typeof vertical === 'string' && vertical.trim()) ? vertical.trim() : null;
  if (requestedVertical && !SELF_SERVE_VERTICALS.has(requestedVertical)) {
    return res.status(400).json({
      error: 'Ramo de atividade indisponivel para autocadastro. Fale com a equipe Aura.',
      code: 'VERTICAL_NOT_SELF_SERVE',
    });
  }
  const isDojoSignup = requestedVertical === 'karate_dojo';

  // 05/10/2026: frente escolhida no cadastro (opcional). Sem `segment` no
  // body nada roda e o fluxo e identico ao de antes.
  const parsedSegment = parseSignupSegment(req.body || {});
  if (parsedSegment.error) {
    return res.status(400).json({ error: parsedSegment.error, code: parsedSegment.code });
  }
  const signupSegment = parsedSegment.value;
  // Origem do cadastro (opcional, nunca bloqueia): invalida vira null.
  const signupOrigin = signupOrigem.sanitizarOrigem(req.body && req.body.origem);
  // 21/10/2026 (tq-66): WhatsApp da pessoa. `whatsapp` e o campo novo; sem
  // ele vale o `phone` de sempre (app e site atuais mandam o contato ali).
  // A obrigatoriedade so e decidida mais abaixo, quando se sabe se a conta
  // cria empresa nova de varejo.
  const temWhatsapp = whatsapp !== undefined && whatsapp !== null && whatsapp !== '';
  const whatsappBruto = temWhatsapp ? whatsapp : phone;
  const celular = whatsappCadastro.validarCelular(whatsappBruto);
  const exigeWhatsapp = whatsappCadastro.exigidoNoCadastro();
  // users.phone: normalizado quando e celular valido; senao, como sempre foi.
  // 10/11/2026: o "como sempre foi" tambem perde o +55 da frente quando o
  // numero passa de 11 digitos (utils/telefone; nunca corta, nunca recusa).
  const telefoneDaPessoa = celular.ok ? celular.numero : ((typeof whatsappBruto === 'string' && whatsappBruto.trim()) ? normalizarTelefoneSemRecusar(whatsappBruto) : (normalizarTelefoneSemRecusar(phone) || null));
  // companies.phone: telefone da loja (Receita) quando vier; senao o de antes.
  const telefoneDaEmpresa = normalizarTelefoneSemRecusar(whatsappCadastro.telefoneDaLoja(company_phone)) || normalizarTelefoneSemRecusar(phone) || (celular.ok ? celular.numero : null);
  const dojoFederationId = (typeof federation_id === 'string') ? federation_id.trim() : '';
  if (isDojoSignup && !company_name) {
    return res.status(400).json({
      error: 'Informe o nome do dojo para criar a conta',
      code: 'DOJO_COMPANY_REQUIRED',
    });
  }
  if (isDojoSignup && !UUID_RE.test(dojoFederationId)) {
    return res.status(400).json({
      error: 'Escolha a federacao do seu dojo',
      code: 'FEDERATION_REQUIRED',
    });
  }

  // 17/11/2026 (b-tq-regime-cadastro): a consulta a Receita comeca aqui, em
  // paralelo com o resto, e so e esperada antes do INSERT da empresa nova
  // (com prazo; nunca lanca). Conta com CPF ou sem CNPJ de 14 digitos nao
  // consulta. A mesma resposta serve a cidade em segundo plano.
  const cnpjDaReceita = (!cleanCpf && company_name) ? regimeDoCadastroSvc.cnpjConsultavel(cnpj) : null;
  const consultaReceita = cnpjDaReceita
    ? regimeDoCadastroSvc.consultarReceita(regimeLog.lookupComLog(lookupCNPJ, 'register'), cnpjDaReceita, redis)
    : null;

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: existing } = await client.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    if (existing.length > 0) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'E-mail ja cadastrado' }); }

    // 20/10/2026: CPF ja usado por outra conta — mesmo padrao do CNPJ ja
    // cadastrado (409 + code). Diferente do CNPJ, o CPF nunca "entra como
    // vendedor" numa empresa existente: o CPF e da pessoa, nao da loja.
    if (cleanCpf) {
      let cpfEmUso = [];
      try {
        ({ rows: cpfEmUso } = await client.query('SELECT id FROM companies WHERE cpf = $1 LIMIT 1', [cleanCpf]));
      } catch (e) {
        if (e.code !== '42703') throw e;
        // Coluna da migration 400 ausente: sem onde gravar o CPF.
        await client.query('ROLLBACK');
        return res.status(503).json({ error: 'Cadastro com CPF indisponivel no momento. Tente de novo em alguns minutos.', code: 'CPF_SIGNUP_UNAVAILABLE' });
      }
      if (cpfEmUso.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'Ja existe uma conta Aura com este CPF. Entre com ela ou peca acesso ao responsavel.',
          code: 'CPF_ALREADY_REGISTERED',
        });
      }
    }

    // F11: a federacao escolhida precisa existir e estar ativa. `vertical` e
    // o campo CANONICO de identidade (ver src/config/karateRoles.js). Nao
    // olhamos nada alem disso — nao ha "reivindicacao" de registro aqui.
    if (isDojoSignup) {
      const { rows: feds } = await client.query(
        `SELECT id FROM companies
          WHERE id = $1 AND vertical = 'karate_federation' AND is_active = true`,
        [dojoFederationId]
      );
      if (!feds.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Federacao invalida ou indisponivel',
          code: 'FEDERATION_NOT_FOUND',
        });
      }
    }

    let plan = 'essencial', trialDays = 0, discountPct = 0, codeType = null, codeId = null, referrerId = null;
    if (access_code) {
      const { rows: codes } = await client.query('SELECT id, type, plan, discount_pct, trial_days, max_uses, uses, expires_at, is_active, referrer_id FROM access_codes WHERE code = $1', [access_code.toUpperCase().trim()]);
      if (!codes.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Codigo de acesso invalido' }); }
      const ac = codes[0];
      if (!ac.is_active) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Codigo desativado' }); }
      if (ac.uses >= ac.max_uses) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Codigo esgotado' }); }
      if (ac.expires_at && new Date(ac.expires_at) < new Date()) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Codigo expirado' }); }
      plan = ac.plan || 'essencial'; trialDays = ac.trial_days || 0; discountPct = ac.discount_pct || 0; codeType = ac.type; codeId = ac.id; referrerId = ac.referrer_id;
      await client.query('UPDATE access_codes SET uses = uses + 1, updated_at = NOW() WHERE id = $1', [ac.id]);
    }

    // Cadastro self-service (site /comecar e app /cadastro): sem codigo de acesso,
    // trial padrao Negocio 15 dias corridos. Cadastros internos (sem a flag) seguem essencial.
    // 01/12/2026 (b-mk-48): o trial do self-service e de 15 dias corridos do
    // cadastro (services/trialRegra); a venda nao muda o fim. O INSERT ja nasce
    // com 15 dias e ligarPrimeiraVendaNoCadastro so liga trial_mode='primeira_venda'
    // (gancho da venda). Codigo de acesso, convite e dojo seguem 'fixo'.
    if (!access_code && isSelfServe) {
      plan = 'negocio'; trialDays = trialRegra.TETO_DIAS; codeType = 'self_serve';
    }
    // 17/10/2026 (t1-14): o cadastro do site manda COMECAR ou REF- (indicacao).
    // Plano, desconto e dias do codigo ficam como o codigo deu; so o relogio
    // passa a contar da primeira venda (ligado abaixo, na mesma transacao).
    const codigoNaPrimeiraVenda = !!access_code && trialRegra.codigoEntraNaPrimeiraVenda({
      codigo: access_code, tipo: codeType, trialDays,
    });

    // O cadastro nunca marca equipe: toda conta nova nasce is_staff = false e
    // passa pela confirmacao do e-mail. Equipe so por fonte explicita
    // (utils/equipeAura: lista AURA_STAFF_EMAILS + e-mail confirmado).
    const isStaff = false;
    const password_hash = await bcrypt.hash(password, 12);

    // Persiste aceite dos Termos: terms_accepted_at = momento exato do cadastro, terms_version = versao aceita.
    // Coluna adicionada pela migration 114. terms_version padrao 'v1' caso frontend antigo nao envie.
    const acceptedVersion = (typeof terms_version === 'string' && terms_version.trim()) ? terms_version.trim() : 'v1';
    const { rows: [user] } = await client.query(
      `INSERT INTO users (full_name, email, password_hash, role, is_staff, phone, terms_accepted_at, terms_version)
       VALUES ($1, $2, $3, 'client', $4, $5, NOW(), $6)
       RETURNING id, full_name AS name, email, role, is_staff, email_verified, created_at`,
      [name.trim(), email.toLowerCase().trim(), password_hash, isStaff, telefoneDaPessoa || null, acceptedVersion]
    );

    let company = null;
    let isNewCompany = false;
    let memberRole = 'owner';
    let skipCompany = !company_name;
    let segmentState = null;
    let trialInfo = null;
    let handshake = null;
    let leadLigado = null;

    if (!skipCompany && cnpj) {
      const cleanCnpj = cnpj.replace(/\D/g, '');
      if (cleanCnpj.length === 14 || cleanCnpj.length === 11) {
        const { rows: existingCompanies } = await client.query(
          'SELECT id, legal_name, trade_name, plan, onboarding_step, trial_ends_at, module_overrides, billing_status, access_code_used, vertical_active, vertical, ai_enabled, ai_consent_at, federation_id, segment FROM companies WHERE cnpj = $1',
          [cleanCnpj]
        );
        if (existingCompanies.length > 0) {
          company = existingCompanies[0];
          isNewCompany = false;
          memberRole = 'vendedor';
          plan = company.plan;
          console.log('[auth] User ' + email + ' joining existing company ' + company.id + ' via CNPJ ' + cleanCnpj);
        }
      }
    }

    // F11: cadastro de dojo NUNCA entra numa empresa que ja existe. O fluxo
    // de varejo "entra como vendedor" (acima) e aceitavel para uma loja com
    // dois socios; para um dojo seria pior que inutil — a conta nasceria sem
    // ser dona de nada e, se o CNPJ bater com um registro que a federacao ja
    // cadastrou, viraria uma reivindicacao silenciosa de dado alheio.
    if (isDojoSignup && company) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Ja existe uma conta Aura com este CNPJ. Entre com ela ou peca acesso ao responsavel.',
        code: 'CNPJ_ALREADY_REGISTERED',
      });
    }

    // 21/10/2026 (tq-66): conta NOVA de varejo exige o WhatsApp da pessoa
    // (so com o interruptor ligado; desligado, grava como sempre).
    // Aqui (e nao antes) porque so agora se sabe que nao e convite nem
    // entrada numa empresa existente pelo CNPJ. ROLLBACK desfaz o usuario.
    if (!skipCompany && !company && !isDojoSignup && exigeWhatsapp && !celular.ok) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: celular.error, code: celular.code, field: 'whatsapp' });
    }

    if (!skipCompany && !company) {
      isNewCompany = true;
      const trialEndsAt = trialDays > 0 ? new Date(Date.now() + trialDays * 86400000).toISOString() : null;
      // F11: `vertical` e `vertical_active` recebem o MESMO placeholder ($8)
      // — identidade permanente + modulo ativo — e `federation_id` ($9) e a
      // federacao escolhida. No varejo os tres vao NULL, que e exatamente o
      // que o INSERT sem essas colunas ja gravava.
      //
      // ⚠️ karate_dojo_linked_at e fpkt_affiliation_id NAO aparecem aqui e
      // nao podem aparecer: o vinculo (linked_at) e do ACEITE da federacao e
      // o numero FPKT e sempre digitado por ela. Ver o cabecalho do arquivo.
      const newVertical = isDojoSignup ? 'karate_dojo' : null;
      const newFederationId = isDojoSignup ? dojoFederationId : null;
      //
      // 22/10/2026 (INC-2026-10-22-01, tq-103): a empresa do cadastro nasce
      // principal (is_primary = true). O usuário acabou de ser criado nesta
      // mesma transação, então não tem nenhuma outra empresa — esta é a
      // primeira e única. Convite (sem empresa) e entrada numa empresa
      // existente pelo CNPJ não passam por aqui e não mudam.
      //
      // 26/10/2026 (tq-41): a empresa nasce com o e-mail do dono em
      // companies.email ($11, o mesmo users.email gravado acima). Antes o
      // INSERT não gravava e 2 de 3 cadastros desde 28/09 ficavam sem e-mail
      // (o relatório semanal legado e o painel da gestão leem a coluna).
      // Vale para o cadastro com CNPJ, com CPF e o de dojô: todos passam aqui.
      //
      // 17/11/2026 (b-tq-regime-cadastro): o regime ($10) vem da Receita quando
      // ela e confiavel (MEI -> mei); senao, o de antes (corpo ou default).
      decisaoDoRegime = regimeDoCadastroSvc.decidirRegime({
        temCpf: !!cleanCpf,
        regimeDoCorpo: tax_regime,
        receita: consultaReceita ? await consultaReceita.resultado : null,
      });
      regimeDoCadastro = decisaoDoRegime.regime;
      const { rows: [newCompany] } = await client.query(
        `INSERT INTO companies (owner_id, legal_name, trade_name, plan, onboarding_step, trial_ends_at, access_code_used, cnpj, phone, vertical, vertical_active, federation_id, tax_regime, is_primary, email)
         VALUES ($1, $2, $2, $3, 'cnpj', $4, $5, $6, $7, $8, $8, $9, COALESCE($10::tax_regime, 'simples_nacional'::tax_regime), true, $11)
         RETURNING id, legal_name, trade_name, plan, onboarding_step, trial_ends_at, module_overrides, access_code_used, vertical_active, vertical, ai_enabled, ai_consent_at, federation_id, segment, tax_regime, is_primary`,
        [user.id, company_name.trim(), plan, trialEndsAt, access_code || null, cnpj ? cnpj.replace(/\D/g, '') : null, telefoneDaEmpresa || null, newVertical, newFederationId, regimeDoCadastro, user.email]
      );
      company = newCompany;

      // 20/10/2026: conta sem CNPJ — o CPF vai em companies.cpf, na mesma
      // transacao. UPDATE separado para o INSERT acima (o de quem tem CNPJ)
      // ficar identico ao de sempre.
      if (cleanCpf) {
        try {
          await client.query('UPDATE companies SET cpf = $2 WHERE id = $1', [company.id, cleanCpf]);
        } catch (e) {
          if (e.code === '23505') {
            await client.query('ROLLBACK');
            return res.status(409).json({
              error: 'Ja existe uma conta Aura com este CPF. Entre com ela ou peca acesso ao responsavel.',
              code: 'CPF_ALREADY_REGISTERED',
            });
          }
          throw e;
        }
        company = { ...company, cpf: cleanCpf };
      }

      // 21/10/2026 (tq-66): lead do cadastro por etapa (POST /auth/signup-lead).
      // Liga o lead a conta e, sem `origem` no corpo, herda a origem que o
      // lead capturou na etapa 1. Atras de SAVEPOINT: falhou, segue sem lead.
      if (lead_token) {
        leadLigado = await signupLead.ligarAoCadastro(client, { token: lead_token, email: user.email, companyId: company.id, userId: user.id });
      }
      const origemDoCadastro = signupOrigin || (leadLigado ? signupOrigem.sanitizarOrigem(leadLigado.origem) : null);

      // 15/10/2026 (t2-09): primeiro toque do site, na mesma transacao.
      if (origemDoCadastro) await signupOrigem.gravarOrigem(client, company.id, origemDoCadastro);

      // 21/10/2026 (tq-66): handshake pelo WhatsApp (conta nova de varejo com
      // celular valido). Atras de SAVEPOINT: falhou, segue sem handshake.
      if (!isDojoSignup && celular.ok) {
        handshake = await signupHandshake.criarHandshake(client, { companyId: company.id, userId: user.id, whatsapp: celular.numero });
      }

      // 13/10/2026: self-service sem codigo (e que nao e dojo) entra no modo
      // primeira_venda. Sem as colunas da migration 379 volta null e os 15
      // dias do INSERT ficam valendo.
      if ((codeType === 'self_serve' || codigoNaPrimeiraVenda) && !isDojoSignup) {
        const modo = await trialRegra.ligarPrimeiraVendaNoCadastro(client, company.id);
        if (modo) {
          company = { ...company, trial_ends_at: modo.trial_ends_at };
          trialInfo = trialRegra.montarTrial({ ...company, ...modo });
          trialDays = trialRegra.TETO_DIAS;
        }
      }

      // 05/10/2026: a frente escolhida ja nasce ligada — na MESMA transacao.
      // So em empresa NOVA de cadastro self-service (self_serve ou codigo
      // COMECAR); dojo ignora. Quem entra como vendedor de CNPJ existente
      // nao chega aqui (company ja veio do SELECT acima).
      if (signupSegment && !isDojoSignup && (isSelfServe || isComecarCode)) {
        const state = await applySegment(client, company.id, {
          segment: signupSegment.segment,
          extras: signupSegment.extras,
          source: signupSegment.source,
          meta: signupSegment.meta,
        });
        company = { ...company, segment: state.segment, vertical_active: state.vertical_active };
        segmentState = state;
      }
    }

    if (company) {
      await client.query(
        'INSERT INTO company_members (company_id, user_id, role_label, status, is_active) VALUES ($1, $2, $3, \'active\', true)',
        [company.id, user.id, memberRole]
      );
    }

    // Convite ou entrada em empresa existente: o lead tambem e ligado a conta
    // (sem origem: so empresa nova grava signup_origin).
    if (lead_token && !isNewCompany) {
      leadLigado = await signupLead.ligarAoCadastro(client, { token: lead_token, email: user.email, companyId: company ? company.id : null, userId: user.id });
    }

    if (codeType === 'referral' && referrerId) {
      await client.query('INSERT INTO referrals (referrer_id, referred_user_id, referred_email, code, status, completed_at) VALUES ($1, $2, $3, $4, \'completed\', NOW())', [referrerId, user.id, email.toLowerCase().trim(), access_code.toUpperCase().trim()]);
    }
    await client.query('COMMIT');

    // 28/10/2026: [REGIME] o que veio no corpo e o que foi ao INSERT
    // (services/regimeLog). So log: nada gravado, nenhuma regra muda.
    regimeLog.logCadastro({
      cnpj,
      temCpf: !!cleanCpf,
      taxRegimeDoCorpo: tax_regime,
      regimeDoCadastro,
      regimesValidos: REGIMES,
      caminho: isNewCompany ? 'empresa_nova' : (company ? 'empresa_existente' : 'sem_empresa'),
      regimeGravado: isNewCompany ? company.tax_regime : null,
      companyId: company ? company.id : null,
      selfServe: isSelfServe,
      temCodigo: !!access_code,
      decisao: decisaoDoRegime,
    });

    // 21/12/2026 (F1-2 parte C): empresa nova cuja consulta a Receita falhou
    // ou veio sem o dado do Simples/MEI fica com o regime de sempre e marcada
    // para conferir de novo (services/regimeReconferir). Depois do COMMIT e
    // sem esperar: a marca nunca atrasa nem derruba o cadastro.
    if (isNewCompany && regimeReconferir.precisaReconferir(decisaoDoRegime, cnpjDaReceita)) {
      regimeReconferir.marcarParaReconferir(db, company.id).catch(() => {});
    }

    // 15/10/2026 (t2-09): cidade do CNPJ na empresa nova (best-effort, em
    // segundo plano; o cadastro do site ja aqueceu o cache do lookup).
    // 28/10/2026: a mesma consulta (sem chamada nova) loga o regime que a
    // Receita devolve para o CNPJ, ao lado do [REGIME] do cadastro acima.
    // 17/11/2026: quando o register ja consultou a Receita (acima), a cidade
    // reaproveita aquela resposta: o cnpj.ws aceita 3 consultas por minuto.
    if (isNewCompany && !isDojoSignup && cnpj) {
      const lookupDaCidade = consultaReceita
        ? () => consultaReceita.bruta
        : regimeLog.lookupComLog(lookupCNPJ, 'register');
      signupOrigem.completarCidadePeloCnpj({ db, companyId: company.id, cnpj: String(cnpj), lookup: lookupDaCidade, redis })
        .catch(() => {});
    }

    // E-mail de follow-up pra CS quando uma conta self-service e criada (best-effort, nao bloqueia).
    // 13/10/2026: cadastro por codigo de indicacao (REF-) tambem avisa a CS:
    // ele entra com teste de Negocio de 15 dias, como o COMECAR.
    if (isNewCompany && trialDays > 0 && (isSelfServe || codeType === 'trial' || codeType === 'referral')) {
      sendSelfServeSignupNotification({
        name: user.name,
        companyName: nomeDaLoja(company, null),
        email: user.email,
        phone: telefoneDaPessoa || null,
        cnpj: cnpj || null,
        cpf: cleanCpf || null,
        plan: company.plan,
        trialDays,
        trialEndsAt: company.trial_ends_at,
      }).catch((e) => console.error('[register] self-serve notify email falhou:', e.message));
    }

    // Task Sign Up 03/08: dispara o e-mail de verificacao JA no cadastro
    // (best-effort — nao bloqueia a resposta). A tela de espera do app
    // reaproveita este envio pela janela de idempotencia de 60s do
    // issueVerification, entao nao ha e-mail duplicado.
    if (!user.email_verified) {
      issueVerification(user.id, user.email, user.name)
        .catch((e) => console.error('[register] verification email falhou:', e.message));
    }

    // Track G: contexto karate da company recem-resolvida (member_role local).
    // F11: para o dojo, isso ja devolve dojo_id = company.id e federation_id =
    // a federacao escolhida — que e exatamente o par que requireDojoAccess
    // exige no Canal A. E o que destrava POST /federation/:id/dojo/connection
    // logo depois do cadastro (antes: 403 NOT_DOJO_TOKEN).
    const karateCtx = resolveKarateContext(company ? { ...company, member_role: memberRole } : null);
    const tokenPayload = {
      id: user.id,
      role: user.role,
      plan: company ? company.plan : 'essencial',
      company: company ? company.id : null,
      is_staff: user.is_staff === true,
      consolidated_view: false,
      federation_id: karateCtx.federation_id,
      karate_role: karateCtx.karate_role,
      dojo_id: karateCtx.dojo_id,
    };
    const accessToken = signAccessToken(tokenPayload);
    const { token: refreshToken, expiresAt: refreshExpiresAt } = signRefreshToken({ id: user.id }, req);
    await storeRefreshToken(user.id, refreshToken, req, refreshExpiresAt);
    setRefreshCookie(res, refreshToken, refreshExpiresAt.getTime() - Date.now());
    logAuditAction(user.id, company ? company.id : null, 'register', 'New account: ' + email.toLowerCase().trim() + (skipCompany ? ' (invite flow, no company)' : !isNewCompany ? ' (joined existing company)' : '') + (isDojoSignup ? ' [dojo self-signup, federation=' + dojoFederationId + ', NOT linked]' : '') + ' | terms_version=' + acceptedVersion);

    res.status(201).json({
      token: accessToken, refresh_token: refreshToken, token_expires_in: '1h',
      user: { id: user.id, name: user.name, email: user.email, role: user.role, is_staff: user.is_staff === true, email_verified: user.email_verified || false },
      company: company ? {
        ...company,
        // 21/11/2026: o cadastro tambem manda o nome da loja (regra unica).
        name: nomeDaLoja(company, company.name || null),
        module_overrides: company.module_overrides || {},
        trial_active: !!(company.trial_ends_at),
        trial_ends_at: company.trial_ends_at,
        // 13/10/2026: mesmo bloco do /auth/me (services/trialRegra).
        trial: trialInfo || trialRegra.montarTrial(company),
        billing_status: company.billing_status || null,
        access_code_used: !!(company.access_code_used),
        vertical_active: company.vertical_active || null,
        segment: company.segment || null,
        // 05/10/2026: o que a frente ligou (so quando o cadastro aplicou uma).
        segment_flags: segmentState ? segmentState.flags : null,
        ai_enabled: !!(company.ai_enabled),
        ai_consent_at: company.ai_consent_at || null,
        member_role: memberRole,
        // Empresa recem-criada/associada: 0 acessos extras (consistencia de shape).
        extra_seats_granted: 0,
        federation_id: karateCtx.federation_id,
        karate_role: karateCtx.karate_role,
        dojo_id: karateCtx.dojo_id,
        // F11: explicito no contrato pra o front nunca inferir filiacao a
        // partir de federation_id. Conta criada != dojo filiado.
        karate_dojo_linked_at: null,
      } : null,
      consolidated_view: false,
      company_count: company ? 1 : 0,
      code_applied: access_code ? { type: codeType, plan: plan, discount_pct: discountPct, trial_days: trialDays } : null,
      joined_existing: company ? !isNewCompany : false,
      no_company: skipCompany,
      // 21/10/2026 (tq-66): handshake pelo WhatsApp. null em convite, dojo,
      // entrada em empresa existente ou migration 402 pendente. estado nasce
      // 'aguardando' e confirmacao_automatica e sempre false: so a equipe
      // confirma (nao ha webhook do numero da Aura). Nunca bloqueia a conta.
      whatsapp_handshake: handshake ? signupHandshake.moldar(handshake) : null,
      // 21/10/2026 (tq-66): true quando o lead_token do corpo foi ligado a conta.
      lead_ligado: !!leadLigado,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    // 05/10/2026: Studio pedido num codigo de plano que nao o suporta.
    if (err && err.code === 'STUDIO_PLAN_REQUIRED') {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    // Corrida SELECT-then-INSERT (duplo submit / retry de rede): a unique
    // constraint de users.email vira 409 honesto em vez de 500 generico.
    if (err.code === '23505' && /users.*email|email.*users/i.test(err.constraint || err.detail || '')) {
      return res.status(409).json({ error: 'E-mail ja cadastrado' });
    }
    console.error('register error:', err);
    res.status(500).json({ error: 'Erro ao criar conta' });
  }
  finally { client.release(); }
});

// Motivos gravados em audit_log.metadata.motivo quando o login falha (17/10/2026,
// t3-04). Antes so a senha errada era registrada, sem motivo e com ip_address
// nulo; o resto (e-mail que nao existe, conta desativada, erro do servidor) nao
// deixava rastro. Lista fechada: o painel agrupa por estes valores.
const MOTIVOS_LOGIN_FALHO = Object.freeze({
  USUARIO_INEXISTENTE: 'usuario_inexistente',
  SENHA_ERRADA: 'senha_errada',
  CONTA_DESATIVADA: 'conta_desativada',
  ERRO_SERVIDOR: 'erro_servidor',
});

// E-mail mascarado para os motivos que antes nao gravavam nada ("ab***@dominio").
function mascararEmail(email) {
  if (typeof email !== 'string') return '(invalido)';
  const [local, dominio] = email.toLowerCase().trim().split('@');
  if (!dominio) return '(invalido)';
  return local.slice(0, 2) + '***@' + dominio;
}

// Nunca grava a senha. A senha errada mantem o detail de sempre (que ja trazia o
// e-mail); os demais motivos gravam so o e-mail mascarado. IP e user agent vao
// nas colunas ip_address/user_agent; o ip segue tambem no metadata (compat).
function registrarLoginFalho(req, motivo, { email, userId = null } = {}) {
  const ctx = contextoDaRequisicao(req);
  const detail = motivo === MOTIVOS_LOGIN_FALHO.SENHA_ERRADA
    ? 'Failed login for ' + String(email).toLowerCase().trim()
    : 'Failed login (' + motivo + ') for ' + mascararEmail(email);
  logAuditAction(userId, null, 'login_failed', detail, { motivo, ip: ctx.ip }, ctx);
}

// POST /api/v1/auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email e password sao obrigatorios' });

  try {
    const { rows } = await db.query(
      'SELECT id, full_name AS name, email, password_hash, role, is_active, is_staff, totp_enabled, email_verified FROM users WHERE email = $1',
      [email.toLowerCase().trim()]
    );
    if (!rows.length) {
      registrarLoginFalho(req, MOTIVOS_LOGIN_FALHO.USUARIO_INEXISTENTE, { email });
      return res.status(401).json({ error: 'Credenciais invalidas' });
    }
    const user = rows[0];
    if (!user.is_active) {
      registrarLoginFalho(req, MOTIVOS_LOGIN_FALHO.CONTA_DESATIVADA, { email, userId: user.id });
      return res.status(403).json({ error: 'Conta desativada. Entre em contato com o suporte.' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      registrarLoginFalho(req, MOTIVOS_LOGIN_FALHO.SENHA_ERRADA, { email });
      return res.status(401).json({ error: 'Credenciais invalidas' });
    }
    if (user.totp_enabled) return res.json({ requires_2fa: true, user_id: user.id, message: 'Autenticacao de dois fatores necessaria.' });

    // Equipe: o is_staff do banco vale como esta; a conta da lista
    // AURA_STAFF_EMAILS com e-mail confirmado e promovida aqui (utils/equipeAura).
    if (user.is_staff !== true && user.email_verified === true
        && await equipeAura.promoverSeDaLista(db, user.id, { email: user.email })) {
      user.is_staff = true;
    }

    const ctx = await resolveDefaultContext(user.id);
    // Track G: contexto karate da primary (null em modo consolidado, alinhado com company=null).
    const karateCtx = ctx.consolidated ? { federation_id: null, karate_role: null, dojo_id: null } : resolveKarateContext(ctx.primary);

    const tokenPayload = {
      id: user.id,
      role: user.role,
      plan: ctx.effectivePlan,
      company: ctx.consolidated ? null : (ctx.primary ? ctx.primary.id : null),
      is_staff: user.is_staff || false,
      consolidated_view: ctx.consolidated,
      federation_id: karateCtx.federation_id,
      karate_role: karateCtx.karate_role,
      dojo_id: karateCtx.dojo_id,
    };
    const accessToken = signAccessToken(tokenPayload);
    const { token: refreshToken, expiresAt: refreshExpiresAt } = signRefreshToken({ id: user.id }, req);
    await storeRefreshToken(user.id, refreshToken, req, refreshExpiresAt);
    setRefreshCookie(res, refreshToken, refreshExpiresAt.getTime() - Date.now());
    logAuditAction(user.id, ctx.consolidated ? null : (ctx.primary ? ctx.primary.id : null), 'login', 'Login: ' + user.email + (ctx.consolidated ? ' [consolidated]' : ''));

    // 15/06/2026: anexa extra_seats_granted ao company (fallback do gate de Equipe).
    const companyOut = ctx.consolidated
      ? null
      : await withBillingDates(
        await withExtraSeats(shapeCompany(ctx.primary, ctx.primary?.member_role), ctx.primary ? ctx.primary.id : null),
        ctx.primary ? ctx.primary.id : null,
        ctx.primary ? ctx.primary.billing_status : null
      );

    res.json({
      token: accessToken, refresh_token: refreshToken, token_expires_in: '1h',
      user: { id: user.id, name: user.name, email: user.email, role: user.role, is_staff: user.is_staff || false, email_verified: user.email_verified || false },
      company: companyOut,
      consolidated_view: ctx.consolidated,
      company_count: ctx.count,
    });
  } catch (err) {
    console.error('login error:', err);
    registrarLoginFalho(req, MOTIVOS_LOGIN_FALHO.ERRO_SERVIDOR, { email });
    res.status(500).json({ error: 'Erro ao autenticar' });
  }
});

// POST /api/v1/auth/refresh
// 09/11/2026: logica em services/refreshDeSessao.js. 401 so para token
// invalido/expirado/revogado ou usuario desativado; falha do servidor = 503
// (antes, qualquer excecao aqui virava 401 e o app deslogava).
router.post('/refresh', async (req, res) => {
  const refreshTokenInput = req.body.refresh_token || req.cookies?.aura_refresh;
  if (!refreshTokenInput) return res.status(400).json({ error: 'refresh_token e obrigatorio' });
  const r = await refreshDeSessao.processarRefresh({
    token: refreshTokenInput,
    req,
    db,
    secret: JWT_SECRET,
    resolveDefaultContext,
    resolveKarateContext,
    signAccessToken,
    // 09/11/2026: mantém a empresa escolhida (validada; ver refreshDeSessao).
    empresaPedida: req.body ? req.body.company_id : undefined,
    buscarEmpresaComAcesso: (userId, companyId) => buscarEmpresaComAcesso(db, userId, companyId),
  });
  if (r.limparCookie) clearRefreshCookie(res);
  if (r.novoRefresh) setRefreshCookie(res, r.novoRefresh, refreshDeSessao.INATIVIDADE_STANDALONE_MS);
  return res.status(r.status).json(r.body);
});

// POST /api/v1/auth/logout
router.post('/logout', async (req, res) => {
  const refreshTokenInput = req.body.refresh_token || req.cookies?.aura_refresh;
  if (!refreshTokenInput) return res.json({ message: 'Logout realizado' });
  try { const decoded = jwt.verify(refreshTokenInput, JWT_SECRET, { ignoreExpiration: true }); const tokenHash = hashToken(refreshTokenInput); try { await db.query('UPDATE refresh_tokens SET revoked = true, revoked_at = NOW() WHERE token_hash = $1 AND user_id = $2', [tokenHash, decoded.id]); } catch (_) {} logAuditAction(decoded.id, null, 'logout', 'User logged out'); } catch (_) {}
  clearRefreshCookie(res);
  res.json({ message: 'Logout realizado com sucesso' });
});

// tq-115 (26/10/2026): handshake mais recente da empresa, no formato do
// register (signupHandshake.moldar). Nunca lanca: qualquer falha vira null
// e o /me segue igual.
async function handshakeDoDono(companyId) {
  try {
    return signupHandshake.moldar(await signupHandshake.doCliente(db, companyId));
  } catch (_) {
    return null;
  }
}

// POST /api/v1/auth/me
//
// 23/09/2026: as quatro consultas saem JUNTAS. O backend (Railway, us-west)
// e o banco (Supabase, Sao Paulo) ficam a ~190 ms de ida e volta, e esta
// rota fazia usuario -> empresa -> contagem -> extra_seats em fila (~760 ms
// so de rede). Nenhuma depende do resultado da outra: todas usam so o que
// ja vem no JWT (req.user.id e req.user.company). O extra_seats e pedido de
// antemao e so entra na resposta se a empresa voltar, como antes.
//
// A resposta nao muda:
//   - usuario inexistente continua 404 mesmo que outra consulta falhe (a do
//     usuario e conferida primeiro);
//   - erro na empresa ou na contagem continua 500;
//   - erro no extra_seats continua virando 0 (withExtraSeats nunca lancava).
// A ordem das chamadas a db.query tambem e a mesma (usuario, empresa,
// contagem, extra_seats), entao mock em sequencia recebe o mesmo roteiro.
router.post('/me', requireAuth, async (req, res) => {
  try {
    const jwtConsolidated = !!req.user.consolidated_view;
    const jwtCompanyId = req.user.company || null;
    const buscaEmpresa = !jwtConsolidated && !!jwtCompanyId;

    const userP = db.query(
      'SELECT id, full_name AS name, email, role, is_staff, totp_enabled, email_verified FROM users WHERE id = $1',
      [req.user.id]
    );
    const companyP = buscaEmpresa
      ? db.query(
        `SELECT c.id, c.legal_name, c.trade_name, c.plan, c.onboarding_step,
                c.trial_ends_at, c.module_overrides, c.billing_status,
                c.access_code_used, c.vertical_active, c.vertical, c.ai_enabled, c.ai_consent_at,
                c.federation_id, c.segment,
                c.is_sandbox,
                (COALESCE(c.studio_settings->>'casa_negocio', '') = 'true') AS casa_negocio,
                (COALESCE(c.studio_settings->>'personalizados_teste', '') = 'true') AS personalizados_teste,
                CASE
                  WHEN c.owner_id = $1 THEN 'owner'
                  ELSE COALESCE(cm.role_label, 'member')
                END AS member_role
           FROM companies c
           LEFT JOIN company_members cm
             ON cm.company_id = c.id
            AND cm.user_id = $1
            AND cm.status = 'active'
            AND cm.is_active = true
          WHERE c.id = $2 AND c.is_active = true
            AND (c.owner_id = $1 OR cm.user_id = $1)`,
        [req.user.id, jwtCompanyId]
      )
      : null;
    const countP = db.query(
      `SELECT COUNT(DISTINCT c.id)::int AS cnt
         FROM companies c
         LEFT JOIN company_members cm
           ON cm.company_id = c.id
          AND cm.user_id = $1
          AND cm.status = 'active'
          AND cm.is_active = true
        WHERE (c.owner_id = $1 OR cm.user_id = $1)
          AND c.is_active = true`,
      [req.user.id]
    );
    // 15/06/2026: extra_seats_granted vai no company (fallback do gate de
    // Equipe). Nunca lanca, igual ao withExtraSeats.
    const extraSeatsP = buscaEmpresa
      ? getExtraSeatsMap([jwtCompanyId]).catch(() => new Map())
      : null;
    // 13/10/2026: modo do trial (migration 379). Consulta a parte e por
    // ultimo: coluna ausente ou qualquer falha vira 'fixo' sem derrubar o
    // /me, e a ordem das quatro consultas acima nao muda.
    const trialP = buscaEmpresa
      ? Promise.resolve()
        .then(() => db.query(
          'SELECT trial_mode, trial_started_by_sale_at, created_at FROM companies WHERE id = $1',
          [jwtCompanyId]
        ))
        .then((r) => (r && r.rows && r.rows[0]) || {})
        .catch(() => ({}))
      : null;
    // Se a resposta sair antes (404, ou erro no usuario), as outras ainda
    // podem rejeitar depois: sem isto viravam unhandledRejection.
    for (const p of [companyP, countP]) if (p) p.catch(() => {});

    const { rows: uRows } = await userP;
    if (!uRows.length) return res.status(404).json({ error: 'Usuario nao encontrado' });
    const u = uRows[0];

    let company = null;
    let memberRole = 'owner';
    if (companyP) {
      const { rows: cRows } = await companyP;
      if (cRows.length) {
        company = cRows[0];
        memberRole = cRows[0].member_role || 'owner';
      }
    }

    const { rows: countRows } = await countP;
    const companyCount = countRows[0]?.cnt || 0;

    let companyOut = null;
    let whatsappHandshake = null;
    if (company) {
      const extraMap = await extraSeatsP;
      const trialCols = await trialP;
      companyOut = {
        ...shapeCompany(company, memberRole),
        // 17/11/2026 (p-189): casa no Negocio (services/casaNegocio.js). So
        // aparece quando ligada: para todas as outras empresas o /me e o de
        // sempre. O app so le com a trava PERSONALIZADOS_LIBERADO.
        ...(company.casa_negocio === true ? { casa_negocio: true } : {}),
        // 18/11/2026 (p-188): trava da frente Personalizados ligada so para a
        // conta de teste (studio_settings.personalizados_teste, gravada pela
        // equipe por SQL com audit_log; o lojista nao grava nem apaga: fica
        // fora de ALLOWED_STUDIO_SETTINGS). Mesma regra da casa: so aparece
        // quando true, e o /me das outras empresas nao muda.
        ...(company.personalizados_teste === true ? { personalizados_teste: true } : {}),
        extra_seats_granted: extraMap.get(company.id) || 0,
        // { mode, ends_at, started_by_sale_at, dias_restantes, teto_em, ... }
        trial: trialRegra.montarTrial({ ...company, ...trialCols }),
      };
      // tq-86: por ultimo (e so em atraso), para nao mudar a ordem das
      // consultas acima.
      const billingP = withBillingDates(companyOut, company.id, company.billing_status);
      // tq-115 (26/10/2026): estado do WhatsApp do cadastro (handshake,
      // tq-66), so para o dono. Sai junto com as datas do atraso (sem mais
      // uma ida e volta em fila) e depois dela na ordem das consultas.
      const handshakeP = memberRole === 'owner' ? handshakeDoDono(company.id) : null;
      companyOut = await billingP;
      whatsappHandshake = handshakeP ? await handshakeP : null;
      // 28/11/2026 (WhatsApp no teste e no Essencial): quem decide se o item
      // WhatsApp existe para ESTA loja e o servidor (services/waSaldo). Por
      // ultimo e sem lancar: erro = campo ausente = o app segue so pelo plano.
      try {
        const wl = await waSaldo.lerLiberacao(company.id);
        if (wl) companyOut = { ...companyOut, whatsapp_loja: wl };
      } catch (_) { /* campo ausente */ }
    }

    // 18/11/2026 (e-mail que volta): so para quem ainda nao confirmou, por
    // ultimo (nao muda a ordem das consultas acima). O ultimo e-mail de
    // confirmacao voltou? user.email_devolvido = { tipo: 'permanente'|
    // 'temporaria', em }; sem devolucao, o campo nao vem.
    // Nunca derruba o /me (services/emailDevolvido).
    const emailDevolvido = u.email_verified === true
      ? null
      : await require('../services/emailDevolvido').devolucaoDaVerificacao(db, u.email);

    res.json({
      user: {
        id: u.id, name: u.name, email: u.email, role: u.role, is_staff: u.is_staff || false, totp_enabled: u.totp_enabled || false, email_verified: u.email_verified || false,
        ...(emailDevolvido ? { email_devolvido: emailDevolvido } : {}),
      },
      company: companyOut,
      consolidated_view: jwtConsolidated,
      company_count: companyCount,
      // { codigo, estado: 'aguardando'|'confirmado', link, ... } ou null
      // (membro, visao consolidada, conta sem handshake, tabela ausente).
      whatsapp_handshake: whatsappHandshake,
    });
  } catch (err) { console.error('me error:', err); res.status(500).json({ error: 'Erro ao buscar perfil' }); }
});

// SEC-07: 2FA sub-routes
router.use('/', require('./twoFactor'));

module.exports = router;
