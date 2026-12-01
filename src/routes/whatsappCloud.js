// ============================================================
// AURA — WhatsApp Cloud API por COMPANY (fonte única)
// Montado em /companies/:id. Qualquer vertical: o canal pertence à
// company conectada (no karatê, o dojô).
//
//   POST  /whatsapp/connect           — Embedded Signup (code → token)
//   POST  /whatsapp/disconnect        — solta o número da company
//   GET   /whatsapp/status            — conexão + contadores da fila
//   GET   /whatsapp/templates         — registro local (status da Meta)
//   POST  /whatsapp/templates         — cria na Meta e registra
//   POST  /whatsapp/templates/sync    — puxa da Meta p/ o registro
//   GET   /whatsapp/outbox            — últimos itens da fila
//   GET   /whatsapp/preview           — prévia da régua automática, SEM enfileirar
//   POST  /whatsapp/test-send         — enfileira + despacha na hora
//   POST  /whatsapp/contacts/opt      — opt-in/opt-out manual
//   GET   /whatsapp/marketing-packs   — pacotes extras de marketing
//   POST  /whatsapp/marketing-packs   — compra um pacote de 100 por R$49
//
// CONSOLIDAÇÃO (25/08/2026): estas rotas viviam em DOIS routers — o
// legado (whatsappRoutes.js, atrás de requirePlan('negocio','expansao'))
// sombreava status/templates e devolvia outro shape, deixando o card de
// Templates vazio no app. Aqui NÃO há gate de plano: 104 dos 106 dojôs
// estão em 'essencial' e são justamente o público do addon de lembretes
// (R$39/mês) — o gate certo é o ADDON, não o plano. O legado ficou só
// com /send e /messages (uso antigo de outras verticais).
//
// 42P01 (307 pendente) → SCHEMA_PENDING; credenciais 039 → 42703-safe.
// ============================================================
'use strict';

const crypto = require('crypto');
const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const { requireAuth, requireCompanyAccess } = require('../middleware/auth');
const waOutbox = require('../services/waOutbox');
const customerConsent = require('../services/customerConsent');
const wa = require('../services/whatsapp');
const addons = require('../services/addons');
const quota = require('../services/marketing/marketingQuota');
const placarDoDia = require('../services/placarDoDia');
const { asaasRequest } = require('../services/asaasClient');
const { encrypt } = require('../services/dojoBaasCrypto');
const waConexaoPos = require('../services/waConexao/posConexao');
const waConexaoProgresso = require('../services/waConexao/progresso');
const { causaDoErro } = require('../services/waConexao/causas');

const guard = [requireAuth, requireCompanyAccess({})];

// Template de cobrança efetivo: o nome vive numa env porque a Meta
// aprova POR NOME e um dojô pode ter herdado outro do onboarding.
function billingTemplateName() {
  return process.env.WA_TPL_MENSALIDADE || 'mensalidade_lembrete';
}

// Teto diário de mensagens automáticas por company (Fase 2 aplica; o
// status já mostra para a tela poder avisar antes de alguém ligar).
function dailyCap() {
  const n = Number(process.env.WA_DAILY_CAP);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 300;
}

// Mostra só os 4 últimos dígitos — o preview é sobre CONTAGEM, não sobre
// vazar telefone de aluno pra quem tem acesso à tela.
function maskPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.length <= 4) return `***${d}`;
  return `***${d.slice(-4)}`;
}

function schemaPending(res) {
  return res.status(503).json({ error: 'WhatsApp indisponível (migração 307 pendente)', code: 'SCHEMA_PENDING' });
}

// Coluna da 309 — consultada à parte para que a ausência dela não
// derrube o status inteiro.
let HAS_TOKEN_FLAG = true;
async function loadTokenInvalidAt(companyId) {
  if (!HAS_TOKEN_FLAG) return null;
  try {
    const { rows } = await db.query(
      'SELECT wa_token_invalid_at FROM companies WHERE id = $1 LIMIT 1', [companyId]
    );
    return (rows[0] && rows[0].wa_token_invalid_at) || null;
  } catch (e) {
    if (e.code === '42703') { HAS_TOKEN_FLAG = false; return null; }
    throw e;
  }
}

// ── Colunas da 328 (conexão completa) ───────────────────────
// Mesmo truque da 309: em bloco próprio, com cache module-level, para
// que a migration pendente no deploy não derrube o status inteiro nem
// custe um try/catch por request depois da primeira descoberta.
let HAS_CONN_COLS = true;

async function loadConnExtras(companyId) {
  if (!HAS_CONN_COLS) return null;
  try {
    const { rows } = await db.query(
      `-- wa:conn-extras-get
       SELECT wa_subscribed_at, wa_registered_at, wa_quality_rating, wa_paused_reason, wa_paused_at
         FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    return rows[0] || null;
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_CONN_COLS = false; return null; }
    throw e;
  }
}

// Grava o resultado dos passos extras do connect. PIN só entra quando
// FOMOS NÓS que registramos o número agora — num número já registrado
// o PIN guardado seria uma mentira (o de verdade está com quem
// registrou antes).
async function saveConnExtras(companyId, { encryptedPin, subscribed, registered, quality }) {
  if (!HAS_CONN_COLS) return;
  try {
    await db.query(
      `-- wa:conn-extras-set
       UPDATE companies SET
         wa_register_pin   = COALESCE($2, wa_register_pin),
         wa_subscribed_at  = CASE WHEN $3 THEN NOW() ELSE wa_subscribed_at END,
         wa_registered_at  = CASE WHEN $4 THEN NOW() ELSE wa_registered_at END,
         wa_quality_rating = COALESCE($5, wa_quality_rating),
         wa_paused_reason  = NULL,
         wa_paused_at      = NULL
       WHERE id = $1`,
      [companyId, encryptedPin || null, !!subscribed, !!registered, quality || null]
    );
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_CONN_COLS = false; return; }
    throw e;
  }
}

async function clearConnExtras(companyId) {
  if (!HAS_CONN_COLS) return;
  try {
    await db.query(
      `-- wa:conn-extras-clear
       UPDATE companies SET wa_register_pin = NULL, wa_subscribed_at = NULL,
              wa_registered_at = NULL, wa_quality_rating = NULL
        WHERE id = $1`,
      [companyId]
    );
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_CONN_COLS = false; return; }
    throw e;
  }
}

// ── Coluna da 329 (linha de crédito compartilhada) — item extra da
// Fase 2. Mesmo truque das 309/328: cache module-level para não pagar
// try/catch a cada request quando a migration ainda não subiu.
let HAS_CREDIT_COL = true;

async function saveCreditShared(companyId) {
  if (!HAS_CREDIT_COL) return;
  try {
    await db.query(
      `-- wa:credit-shared-set
       UPDATE companies SET wa_credit_shared_at = NOW() WHERE id = $1`,
      [companyId]
    );
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_CREDIT_COL = false; return; }
    throw e;
  }
}

async function loadCreditShared(companyId) {
  if (!HAS_CREDIT_COL) return null;
  try {
    const { rows } = await db.query(
      `-- wa:credit-shared-get
       SELECT wa_credit_shared_at FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    return (rows[0] && rows[0].wa_credit_shared_at) || null;
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_CREDIT_COL = false; return null; }
    throw e;
  }
}

async function clearCreditShared(companyId) {
  if (!HAS_CREDIT_COL) return;
  try {
    await db.query(
      `-- wa:credit-shared-clear
       UPDATE companies SET wa_credit_shared_at = NULL WHERE id = $1`,
      [companyId]
    );
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_CREDIT_COL = false; return; }
    throw e;
  }
}

// ── Coluna da 331 (Coexistence) — mesmo truque das 309/328/329: cache
// module-level para não pagar try/catch a cada request quando a
// migration ainda não subiu no deploy.
let HAS_COEXISTENCE_COL = true;

async function saveCoexistence(companyId, isCoexistence) {
  if (!HAS_COEXISTENCE_COL) return;
  try {
    await db.query(
      `-- wa:coexistence-set
       UPDATE companies SET wa_coexistence = $2 WHERE id = $1`,
      [companyId, !!isCoexistence]
    );
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_COEXISTENCE_COL = false; return; }
    throw e;
  }
}

async function loadCoexistence(companyId) {
  if (!HAS_COEXISTENCE_COL) return false;
  try {
    const { rows } = await db.query(
      `-- wa:coexistence-get
       SELECT wa_coexistence FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    return !!(rows[0] && rows[0].wa_coexistence);
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') { HAS_COEXISTENCE_COL = false; return false; }
    throw e;
  }
}

async function loadCompanyWa(companyId) {
  try {
    const { rows } = await db.query(
      `SELECT wa_waba_id, wa_phone_number_id, wa_phone_display, wa_connected_at,
              wa_access_token IS NOT NULL AS has_token
         FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    const row = rows[0] || null;
    if (row) row.wa_token_invalid_at = await loadTokenInvalidAt(companyId);
    return row;
  } catch (e) {
    if (e.code === '42703') return null;
    throw e;
  }
}

// ── Token recusado pela Meta (migration 309) ────────────────
// A Meta recusa credencial com o código 190 ("Error validating access
// token: Session has expired..."). Sem tratar isso, o dojô via o selo
// verde "Conectado" com o token morto havia dias e, ao tentar usar,
// recebia o erro cru em inglês. Achado no QA de 26/08.
//
// Não checamos o token a cada tela (seria uma chamada à Graph por
// request): quem carimba é a chamada que a Meta recusou, e o /status
// passa a dizer a verdade até alguém reconectar.
// isTokenError/markTokenInvalid/clearTokenInvalid vivem no waOutbox: a
// FILA descobre a recusa antes da tela na maioria das vezes, e uma
// definição só evita as duas superfícies divergirem.
const { isTokenError, markTokenInvalid, clearTokenInvalid } = waOutbox;

// Resposta única para credencial recusada: 409 + mensagem em PORTUGUÊS
// dizendo o que fazer. O texto da Meta vai em `detail` (suporte), não na
// mensagem que o dono do dojô lê.
function tokenExpiredResponse(res, err) {
  return res.status(409).json({
    error: 'A conexão com o WhatsApp expirou. Reconecte o número do dojô para voltar a enviar.',
    code: 'TOKEN_EXPIRADO',
    detail: String((err && err.message) || '').slice(0, 300),
  });
}

// A Meta responde "already registered" de formas diferentes conforme o
// caminho (código 133005/133006 ou só a frase). Número já registrado é
// EXATAMENTE o estado que queremos — tratar como erro faria o dojô
// reconectar em looping tentando consertar o que já estava certo.
function alreadyRegistered(err) {
  const code = err && err.meta ? Number(err.meta.code) : NaN;
  if (code === 133005 || code === 133006) return true;
  return /already/i.test(String((err && err.message) || ''));
}

// ── POST /whatsapp/connect — Embedded Signup ────────────────
// Body: { code, waba_id, phone_number_id }. O token permanente é
// gravado CIFRADO em repouso (A9) — quem envia decifra (waOutbox).
//
// Trocar o code por um token NÃO deixa o número pronto: faltam os dois
// passos que ninguém vê e que, sem eles, o dojô fica com um selo verde
// que não envia nem recebe nada —
//   subscribed_apps → é o que liga o webhook deste número ao nosso app;
//   /register       → é o que autoriza o número a enviar (senão: 133010).
// Os dois são best-effort: falhar neles vira WARNING e não desfaz a
// conexão (o token já é válido e o dojô pode terminar pelo suporte),
// mas o carimbo (wa_subscribed_at/wa_registered_at) só existe em caso
// de sucesso — o status precisa contar a verdade.
// Loja sem o WhatsApp (teste fechado, Essencial fechado/encerrado): nao conecta. So com WA_SALDO_ATIVO
// ligado; Negocio, dojo, add-on, equipe e sandbox seguem como antes (liberacao 'plano'). Desconectar
// nunca passa por aqui. Erro de leitura da liberacao nao bloqueia ninguem.
async function recusarSeIndisponivel(req, res) {
  if (await require('../services/waSaldo').indisponivel(req.params.id)) {
    const w = require('../services/waSaldo');
    res.status(403).json({ error: w.MSG_INDISPONIVEL, code: w.CODE_INDISPONIVEL });
    return true;
  }
  return false;
}

router.post('/whatsapp/connect', ...guard, async (req, res) => {
  if (await recusarSeIndisponivel(req, res)) return;
  const { code, waba_id, mode: modeRaw } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Authorization code obrigatorio', code: 'VALIDATION_ERROR' });

  const wabaId = waba_id || null;
  let phoneNumberId = (req.body && req.body.phone_number_id) || null;
  // Coexistence (Onboard WhatsApp Business app users): o frontend já sabe
  // que é este caminho porque mandou featureType: 'whatsapp_business_app_onboarding'
  // no Embedded Signup. Qualquer valor diferente de 'coexistence' vira 'padrao'.
  const mode = modeRaw === 'coexistence' ? 'coexistence' : 'padrao';
  const warnings = [];
  const warn = (txt, e) => warnings.push(`${txt}${e ? ': ' + String(e.message || e).slice(0, 160) : ''}`);

  try {
    const accessToken = await wa.exchangeCodeForToken(code);
    let phoneDisplay = '';

    // O Embedded Signup nem sempre devolve o phone_number_id (depende
    // do passo em que a pessoa terminou) — buscar na WABA evita uma
    // conexão pela metade.
    if (!phoneNumberId && wabaId) {
      try {
        const list = await wa.listPhoneNumbers(wabaId, accessToken);
        const first = Array.isArray(list) ? list[0] : null;
        if (first && first.id) {
          phoneNumberId = String(first.id);
          phoneDisplay = first.display_phone_number || '';
        } else {
          warn('Nenhum número de telefone encontrado nesta conta do WhatsApp Business');
        }
      } catch (e) {
        warn('Não foi possível listar os números da conta', e);
      }
    }

    // Todas as lojas (fora dojo/federacao e conta da equipe) so conectam o numero que ja usam
    // (coexistencia). Recusa ANTES de assinar o webhook, compartilhar a linha de credito, registrar o
    // numero ou gravar a credencial: nada fica pela metade do nosso lado. O dado da Meta
    // (is_on_biz_app) vence o `mode` mandado pelo app; sem resposta da Meta, vale o `mode`.
    const waSaldoMod = require('../services/waSaldo');
    if (!(await waSaldoMod.foraDaRegraDoNumero(req.params.id))) {
      let coexistenciaNoTeste = mode === 'coexistence';
      if (phoneNumberId) {
        try {
          const ob = await wa.getPhoneOnboarding(phoneNumberId, accessToken);
          if (ob && typeof ob.is_on_biz_app === 'boolean') coexistenciaNoTeste = ob.is_on_biz_app;
        } catch (e) {
          console.warn('[whatsappCloud] getPhoneOnboarding (teste) falhou:', e.message);
        }
      }
      if (!coexistenciaNoTeste) {
        return res.status(403).json({ error: waSaldoMod.MSG_NUMERO_NOVO, code: waSaldoMod.CODE_NUMERO_NOVO });
      }
    }

    // Assinatura do webhook — sem isto nenhum evento deste número chega.
    let subscribed = false;
    if (wabaId) {
      try {
        await wa.subscribeApp(wabaId, accessToken);
        subscribed = true;
      } catch (e) {
        warn('Não foi possível assinar os eventos do WhatsApp (webhook)', e);
      }
    } else {
      warn('waba_id ausente: os eventos do WhatsApp (entrega, aprovação de template) não serão recebidos');
    }

    // ── Coexistence: o número já está no app do celular? ────────────
    // GET /{phone_number_id}?fields=is_on_biz_app,platform_type diz se
    // este número já roda no WhatsApp Business do celular. Se sim, ele
    // JÁ ESTÁ registrado na Cloud API — chamar /register de novo
    // QUEBRARIA o app do celular (doc da Meta "Onboard WhatsApp Business
    // app users"). `mode: 'coexistence'` vindo do frontend força o mesmo
    // caminho mesmo que esta checagem falhe (rede, permissão) — o
    // frontend só manda esse mode quando o signup foi feito com
    // featureType: 'whatsapp_business_app_onboarding'.
    let isOnBizApp = false;
    if (phoneNumberId) {
      try {
        const onboarding = await wa.getPhoneOnboarding(phoneNumberId, accessToken);
        isOnBizApp = !!(onboarding && onboarding.is_on_biz_app === true);
        if (onboarding && onboarding.display_phone_number) phoneDisplay = onboarding.display_phone_number;
      } catch (e) {
        // Best-effort: sem resposta da Meta, segue como se não estivesse no
        // app (mode='coexistence' explícito ainda pula o /register abaixo).
        console.warn('[whatsappCloud] getPhoneOnboarding falhou:', e.message);
      }
    }
    const coexistence = isOnBizApp || mode === 'coexistence';

    // ── Linha de crédito compartilhada (item extra da Fase 2) ───────
    // A Meta exige que a Aura (Tech Provider) compartilhe a PRÓPRIA
    // linha de crédito com cada WABA — sem isso o número conecta mas
    // não envia template PAGO. Só roda com as duas envs setadas
    // (WA_SYSTEM_TOKEN é o token do SISTEMA da Aura, nunca o do
    // cliente); sem elas, pula em silêncio — não é erro, é feature
    // ainda não configurada no Railway (Fase 4).
    let creditShared = false;
    if (wabaId && process.env.WA_EXTENDED_CREDIT_ID && process.env.WA_SYSTEM_TOKEN) {
      try {
        await wa.shareCreditLine(process.env.WA_EXTENDED_CREDIT_ID, wabaId, process.env.WA_SYSTEM_TOKEN);
        creditShared = true;
      } catch (e) {
        warn('Não foi possível compartilhar a linha de crédito da Aura com esta conta', e);
      }
    }

    // Registro do número. PIN de 6 dígitos por crypto (randomInt é
    // uniforme — Math.random aqui seria previsível) e guardado cifrado.
    // Coexistence: o número já está registrado na Cloud API pelo próprio
    // app do celular — NUNCA chamar /register aqui (quebraria o app).
    // Só carimbamos o que já é verdade, sem gerar PIN nenhum.
    let registered = false;
    let encryptedPin = null;
    if (coexistence) {
      registered = true;
    } else if (phoneNumberId) {
      const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      try {
        await wa.registerPhone(phoneNumberId, accessToken, pin);
        registered = true;
        encryptedPin = encrypt(pin);
      } catch (e) {
        if (alreadyRegistered(e)) {
          registered = true; // já estava pronto; o PIN é de quem registrou antes
        } else {
          warn('Não foi possível registrar o número na Cloud API', e);
        }
      }
    }

    // Display + qualidade: conforto na tela, não requisito da conexão.
    let quality = null;
    if (phoneNumberId) {
      try {
        const info = await wa.getPhoneInfo(phoneNumberId, accessToken);
        phoneDisplay = (info && info.display_phone_number) || phoneDisplay;
        quality = (info && info.quality_rating) || null;
      } catch { /* display é conforto, não requisito */ }
    }

    await db.query(
      `UPDATE companies SET
         wa_waba_id=$1, wa_phone_number_id=$2, wa_phone_display=$3,
         wa_access_token=$4, wa_connected_at=NOW(), updated_at=NOW()
       WHERE id=$5`,
      [wabaId, phoneNumberId || null, phoneDisplay, encrypt(accessToken), req.params.id]
    );
    // Reconectou: a recusa anterior (309) não vale mais.
    await clearTokenInvalid(req.params.id);
    // Que token a Meta deu (debug_token): grava wa_token_expires_at e avisa
    // se ele expira (configuração do Embedded Signup pedindo token de usuário).
    const validade = await require('../services/waTokenSaude').registrarNaConexao(req.params.id, accessToken);
    if (validade.aviso) warnings.push(validade.aviso);
    // Colunas da 328 — em UPDATE separado, 42703-safe: migration pendente
    // não pode impedir a conexão de acontecer.
    await saveConnExtras(req.params.id, { encryptedPin, subscribed, registered, quality });
    // Coluna da 329 — mesma lógica: só grava em caso de sucesso real.
    if (creditShared) await saveCreditShared(req.params.id);
    // Coluna da 331 — grava sempre (inclusive false): reconectar em modo
    // padrão depois de já ter sido coexistence precisa desligar a flag.
    await saveCoexistence(req.params.id, coexistence);

    res.json({
      connected: true,
      phone_display: phoneDisplay,
      waba_id: wabaId,
      phone_number_id: phoneNumberId || null,
      subscribed,
      registered,
      credit_shared: creditShared,
      coexistence,
      is_on_biz_app: isOnBizApp,
      warnings,
    });
    // Depois da resposta o servidor termina sozinho (a lojista não aperta
    // nada): perfil do WhatsApp pelo cadastro e modelos-base das
    // automáticas. Cada item vira ✓ em GET /whatsapp/connect/progresso;
    // um que falha não derruba os outros nem a conexão. Se o preparo dos
    // modelos falhar, a rede de segurança (jobs/waModelosPreparoJob) tenta
    // de novo.
    waConexaoPos.dispararSeguro(req.params.id, {
      registered, subscribed, coexistence, wabaId, phoneNumberId, accessToken,
    });
    return undefined;
  } catch (err) {
    console.error('[whatsappCloud] connect error:', err.message);
    // A causa (para o quadro certo na tela) e o código curto (para o
    // "Chamar a Aura") vão junto; o texto da Meta segue em `error`.
    const { causa, codigo } = causaDoErro(err);
    waConexaoProgresso.registrarPasso(req.params.id, req.user && req.user.id, 'erro', { causa, origem: 'servidor' }).catch(() => {});
    return res.status(502).json({ error: String(err.message).slice(0, 200), causa, codigo });
  }
});

// ── Conexão nova: progresso, funil e link por e-mail ───────────
// GET /whatsapp/connect/progresso: cada item do "Quase lá" (número,
// eventos, perfil, modelos) com estado pendente|rodando|ok|erro. A tela
// consulta de poucos em poucos segundos; nada aqui chama a Meta.
router.get('/whatsapp/connect/progresso', ...guard, async (req, res) => {
  try {
    return res.json(await waConexaoProgresso.lerProgresso(req.params.id));
  } catch (err) {
    console.error('[whatsappCloud] progresso error:', err.message);
    return res.status(500).json({ error: 'Erro ao ler o progresso' });
  }
});

// POST /whatsapp/connect/funil { passo, causa? }: os passos que só o app vê
// (abriu, entrou na janela, terminou a janela, erro, chamou a Aura).
router.post('/whatsapp/connect/funil', ...guard, async (req, res) => {
  const { passo, causa } = req.body || {};
  if (!waConexaoProgresso.PASSOS_DO_APP.includes(passo)) {
    return res.status(400).json({ error: 'Passo inválido', code: 'VALIDATION_ERROR' });
  }
  await waConexaoProgresso.registrarPasso(req.params.id, req.user && req.user.id, passo, {
    causa: typeof causa === 'string' ? causa : null, origem: 'app',
  });
  return res.json({ ok: true });
});

// POST /whatsapp/connect/link-por-email: no celular a janela do Facebook
// não abre; manda o link da tela para o e-mail de quem está logado.
router.post('/whatsapp/connect/link-por-email', ...guard, async (req, res) => {
  if (await recusarSeIndisponivel(req, res)) return;
  try {
    const r = await require('../services/waConexao/linkPorEmail').enviar(req.params.id, req.user && req.user.id);
    await waConexaoProgresso.registrarPasso(req.params.id, req.user && req.user.id, 'celular_link_pedido', { origem: 'app' });
    return res.json({ ok: true, enviado: r.enviado });
  } catch (err) {
    console.error('[whatsappCloud] link-por-email error:', err.message);
    return res.status(500).json({ error: 'Não foi possível mandar o e-mail agora' });
  }
});

// ── POST /whatsapp/disconnect ───────────────────────────────
// Antes de esquecer a credencial, soltar a assinatura do webhook: o
// token some daqui, mas a WABA continuaria mandando evento para um app
// que não sabe mais de quem é o número.
router.post('/whatsapp/disconnect', ...guard, async (req, res) => {
  try {
    try {
      const conn = await loadCompanyWa(req.params.id);
      if (conn && conn.wa_waba_id && conn.has_token) {
        const { rows: tok } = await db.query(
          'SELECT wa_access_token FROM companies WHERE id = $1 LIMIT 1', [req.params.id]
        );
        const stored = tok[0] && tok[0].wa_access_token;
        if (stored) await wa.unsubscribeApp(conn.wa_waba_id, waOutbox.decryptToken(stored));
      }
    } catch (e) {
      // Best-effort de verdade: desconectar do lado da Aura nunca pode
      // depender da Meta responder.
      console.warn('[whatsappCloud] unsubscribe best-effort falhou:', e.message);
    }
    await db.query(
      `UPDATE companies SET wa_waba_id=NULL, wa_phone_number_id=NULL, wa_phone_display=NULL,
              wa_access_token=NULL, wa_connected_at=NULL, updated_at=NOW()
        WHERE id=$1`,
      [req.params.id]
    );
    await clearConnExtras(req.params.id);
    await clearCreditShared(req.params.id);
    await saveCoexistence(req.params.id, false);
    return res.json({ disconnected: true });
  } catch (err) {
    console.error('[whatsappCloud] disconnect error:', err.message);
    return res.status(500).json({ error: 'Erro ao desconectar' });
  }
});

// Status do template de COBRANÇA no registro local (o status verdadeiro
// vem do webhook da Meta — nunca "achamos" que está aprovado).
async function loadBillingTemplate(companyId) {
  try {
    const { rows } = await db.query(
      `-- wa:status-template
       SELECT status FROM wa_templates
        WHERE company_id = $1 AND name = $2 AND language = 'pt_BR' LIMIT 1`,
      [companyId, billingTemplateName()]
    );
    return (rows[0] && rows[0].status) || null;
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return null;
    throw e;
  }
}

// Quais templates estão APROVADOS — o do dojô, os dois do crediário e
// (Fases 7/8) os dois de marketing. Mesma definição de "aprovado" que a
// fila usa (waOutbox.isTemplateApproved): uma só, para a tela não
// liberar o toggle de algo que o enqueue vai pular. 42P01 → tudo false.
async function loadTemplatesReady(companyId) {
  const nomes = [
    billingTemplateName(), 'parcela_lembrete', 'parcela_atraso',
    'reativacao_cupom', 'aniversario_cupom', placarDoDia.TEMPLATE_NAME,
  ];
  const out = {};
  for (const nome of nomes) {
    out[nome] = await waOutbox.isTemplateApproved(companyId, nome, 'pt_BR');
  }
  return out;
}

// Consumo: só o que a Meta COBROU (sent/delivered/read). Fuso de São
// Paulo porque "hoje" para o dono do dojô é o dia dele, não o do UTC —
// um envio das 22h viraria "amanhã" e o teto diário perderia o sentido.
async function loadUsage(companyId) {
  try {
    const { rows } = await db.query(
      `-- wa:status-usage
       SELECT
         COUNT(*) FILTER (
           WHERE (created_at AT TIME ZONE 'America/Sao_Paulo')::date
               = (NOW() AT TIME ZONE 'America/Sao_Paulo')::date)::int AS today_sent,
         COUNT(*) FILTER (
           WHERE date_trunc('month', created_at AT TIME ZONE 'America/Sao_Paulo')
               = date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo'))::int AS month_sent
         FROM wa_outbox
        WHERE company_id = $1 AND status IN ('sent','delivered','read')`,
      [companyId]
    );
    return {
      today_sent: Number((rows[0] && rows[0].today_sent) || 0),
      month_sent: Number((rows[0] && rows[0].month_sent) || 0),
    };
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return { today_sent: 0, month_sent: 0 };
    throw e;
  }
}

// ── GET /whatsapp/status ────────────────────────────────────
// Este endpoint é o que a tela usa para DESABILITAR o toggle de envio
// automático. Cada campo aqui é um motivo possível de "não pode ligar":
// sem adicional, sem número, template não aprovado, fila pausada.
router.get('/whatsapp/status', ...guard, async (req, res) => {
  try {
    const conn = await loadCompanyWa(req.params.id);
    let queue = null;
    try {
      const { rows } = await db.query(
        `SELECT status, COUNT(*)::int AS n FROM wa_outbox WHERE company_id = $1 GROUP BY status`,
        [req.params.id]
      );
      queue = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    } catch (e) {
      if (e.code !== '42P01') throw e;
    }
    const extras = await loadConnExtras(req.params.id);
    // Gate único (Fase 6): `addon_active` responde "esta empresa PODE
    // mandar mensagem automática?" — adicional contratado ou plano que
    // já inclui o WhatsApp. A tela confia neste campo e não precisa
    // saber a diferença entre as duas formas de estar autorizado.
    const addonActive = await addons.canAutoWhatsapp(req.params.id);
    const templateStatus = await loadBillingTemplate(req.params.id);
    const templatesReady = await loadTemplatesReady(req.params.id);
    const usage = await loadUsage(req.params.id);
    // Fase 8b: a tela precisa separar o que é ILIMITADO (cobrança, uso
    // justo silencioso) do que tem COTA VISÍVEL (marketing, 100/mês +
    // pacotes). Os campos antigos de `usage` continuam onde estavam — a
    // versão do app que ainda não conhece estes dois blocos não pode
    // perder o contador que já mostra.
    const marketingUsage = await quota.marketingStatus(req.params.id);
    const utilityUsage = await quota.utilityStatus(req.params.id);
    const creditSharedAt = await loadCreditShared(req.params.id);
    const coexistence = await loadCoexistence(req.params.id);
    // Fases 7/8: a tela de marketing precisa de UM campo para travar o
    // interruptor e de UMA data para explicar o porquê. `marketing_ready`
    // junta as três condições que não são do template: consentimento
    // declarado, qualidade que a Meta ainda aceita para marketing
    // (YELLOW já barra) e fila não pausada. 42703 (331 pendente) → null e
    // false, que é a verdade: sem a coluna, nenhum marketing sai.
    const marketingConsentAt = await waOutbox.loadMarketingConsentAt(req.params.id);
    const qualityRating = (extras && extras.wa_quality_rating) || null;
    const pausedReason = (extras && extras.wa_paused_reason) || null;
    const marketingReady = !!marketingConsentAt
      && qualityRating !== 'YELLOW' && qualityRating !== 'RED'
      && !pausedReason;
    // Token recusado pela Meta derruba o "conectado": o selo verde com
    // credencial morta era pior do que não ter selo (QA 26/08).
    const tokenExpired = !!(conn && conn.wa_token_invalid_at);
    return res.json({
      connected: !!(conn && conn.wa_phone_number_id && conn.has_token && !tokenExpired),
      token_expired: tokenExpired,
      token_expired_at: (conn && conn.wa_token_invalid_at) || null,
      // Mesmo fato, no nome que a tela nova lê (28/11): a loja tem de refazer
      // a conexão. Sai sozinho quando reconecta (clearTokenInvalid no connect).
      precisa_reconectar: tokenExpired,
      // Quando o token atual expira; null = não expira (token de sistema) ou não sabemos.
      token_expira_em: await require('../services/waTokenSaude').validadeDoToken(req.params.id),
      phone_display: (conn && conn.wa_phone_display) || null,
      waba_id: (conn && conn.wa_waba_id) || null,
      phone_number_id: (conn && conn.wa_phone_number_id) || null,
      connected_at: (conn && conn.wa_connected_at) || null, // compat legado
      queue: queue || {},
      schema_pending: queue === null,

      addon_active: addonActive,
      template_name: billingTemplateName(),
      template_status: templateStatus,
      template_ready: templateStatus === 'APPROVED',
      // Fase 6: o varejo depende de OUTROS dois templates. `template_ready`
      // continua sendo o da mensalidade (contrato da tela do dojô).
      templates_ready: templatesReady,
      // Marketing (Fases 7/8) — reativação e aniversário.
      marketing_consent_at: marketingConsentAt,
      marketing_ready: marketingReady,
      quality_rating: qualityRating,
      paused_reason: pausedReason,
      paused_at: (extras && extras.wa_paused_at) || null,
      subscribed: !!(extras && extras.wa_subscribed_at),
      registered: !!(extras && extras.wa_registered_at),
      credit_shared: !!creditSharedAt,
      coexistence,
      usage: {
        ...usage,
        daily_cap: dailyCap(),
        marketing: marketingUsage,
        utility: utilityUsage,
      },
      // A tela do dojô monta o Embedded Signup com isto; sem config_id
      // não há botão (e não adianta pedir para "conectar").
      embedded_signup: {
        app_id: process.env.WA_APP_ID || null,
        config_id: process.env.WA_ES_CONFIG_ID || null,
        graph_version: 'v21.0',
      },
    });
  } catch (e) {
    console.error('[whatsappCloud] status error:', e.message);
    return res.status(500).json({ error: 'Erro ao carregar o status do WhatsApp' });
  }
});

// ── GET /whatsapp/templates ─────────────────────────────────
router.get('/whatsapp/templates', ...guard, async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT name, language, category, status, body_preview, last_status_at
         FROM wa_templates WHERE company_id = $1 ORDER BY name ASC, language ASC`,
      [req.params.id]
    );
    // `data` é o shape do app; `templates`/`total` mantêm o contrato do
    // router legado que esta rota substituiu.
    return res.json({ data: rows, templates: rows, total: rows.length });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    console.error('[whatsappCloud] templates error:', e.message);
    return res.status(500).json({ error: 'Erro ao listar templates' });
  }
});

// ── POST /whatsapp/templates/sync — puxa da Meta ────────────
router.post('/whatsapp/templates/sync', ...guard, async (req, res) => {
  try {
    const conn = await loadCompanyWa(req.params.id);
    if (!conn || !conn.wa_waba_id || !conn.has_token) {
      return res.status(409).json({ error: 'WhatsApp não conectado (WABA/token ausentes)', code: 'NAO_CONECTADO' });
    }
    const { rows: tok } = await db.query(
      'SELECT wa_access_token FROM companies WHERE id = $1 LIMIT 1', [req.params.id]
    );
    // Token cifrado em repouso (A9) — decifrar antes de falar com a Meta.
    const list = await wa.listTemplates(conn.wa_waba_id, waOutbox.decryptToken(tok[0].wa_access_token));
    // listTemplates JÁ devolve o array (data.data). Aceitar as duas formas
    // evita o bug de "0 sincronizados" com templates existentes.
    const items = Array.isArray(list) ? list : ((list && list.data) || []);
    let synced = 0;
    for (const t of items) {
      await waOutbox.applyTemplateStatus(req.params.id, {
        name: t.name, language: t.language, status: t.status,
        metaTemplateId: t.id != null ? String(t.id) : null,
      });
      synced++;
    }
    return res.json({ synced });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    if (isTokenError(e)) {
      await markTokenInvalid(req.params.id, e.message);
      return tokenExpiredResponse(res, e);
    }
    console.error('[whatsappCloud] sync error:', e.message);
    return res.status(502).json({ error: 'Falha ao consultar a Meta: ' + String(e.message).slice(0, 200) });
  }
});

// ── POST /whatsapp/templates — cria na Meta e registra ──────
// Body: { name?, language?, category?, body?, footer? }. Sem body,
// usa o TEMPLATE PADRÃO DE COBRANÇA (4 variáveis, categoria UTILITY —
// cobrança é utilitário, não marketing: aprova mais rápido e não cai
// nas regras de opt-in de marketing).
const DEFAULT_BILLING_TEMPLATE = {
  name: 'mensalidade_lembrete',
  language: 'pt_BR',
  category: 'UTILITY',
  body: 'Olá, {{1}}! Lembrete da mensalidade de {{2}}: {{3}}, com vencimento em {{4}}. Qualquer dúvida, é só responder esta mensagem.',
  footer: 'Para não receber mais, responda SAIR.',
  example: ['Ana Souza', 'agosto/2026', 'R$ 150,00', '10/08/2026'],
};

// ── Presets (Fase 6) ────────────────────────────────────────
// O varejo cobra PARCELA de crediário, não mensalidade: outro texto,
// outro número de variáveis. Em vez de pedir para a lojista redigir um
// template e descobrir só na recusa da Meta que faltava exemplo ou que
// o texto virou marketing, a tela manda só `{ preset }` e o texto certo
// (UTILITY, pt_BR, com exemplos) sai daqui.
//
// Os dois presets do crediário têm 6 variáveis e o Pix copia-e-cola em
// {{6}}, sozinho na última linha — é o que torna o "copiar" da mensagem
// utilizável no celular.
const TEMPLATE_PRESETS = {
  mensalidade_lembrete: DEFAULT_BILLING_TEMPLATE,
  parcela_lembrete: {
    name: 'parcela_lembrete',
    language: 'pt_BR',
    category: 'UTILITY',
    body: 'Olá, {{1}}! Lembrete da sua compra em {{2}}: parcela {{3}} de {{4}}, com vencimento em {{5}}. Pague pelo Pix copia e cola abaixo. Se já pagou, desconsidere.\n\n{{6}}',
    footer: 'Para não receber mais, responda SAIR.',
    example: ['Ana Souza', 'Loja Exemplo', '2/6', 'R$ 150,00', '10/10/2026', '00020126...'],
  },
  parcela_atraso: {
    name: 'parcela_atraso',
    language: 'pt_BR',
    category: 'UTILITY',
    body: 'Olá, {{1}}! A parcela {{3}} da sua compra em {{2}}, de {{4}}, venceu há {{5}} dias. Regularize pelo Pix copia e cola abaixo ou fale com a loja.\n\n{{6}}',
    footer: 'Para não receber mais, responda SAIR.',
    example: ['Ana Souza', 'Loja Exemplo', '2/6', 'R$ 150,00', '3', '00020126...'],
  },

  // ── Presets de MARKETING (Fases 7/8) ──────────────────────
  // Categoria MARKETING, não UTILITY: a Meta reprova (ou recategoriza
  // sozinha, cobrando como marketing) template que oferece desconto
  // dizendo ser utilitário. Declarar a categoria certa é o que evita o
  // número ser punido por "categorização enganosa".
  //
  // O footer com "responda SAIR" não é decoração: marketing sem saída
  // visível é o caminho mais curto para a pessoa marcar como spam e
  // derrubar a qualidade do número da loja.
  // Placar do dia (13/10/2026): resumo de fim de dia para o DONO. UTILITY —
  // e informacao da propria conta do destinatario, nao promocao. O texto
  // vive em services/placarDoDia (quem tambem monta os parametros).
  placar_dia: { ...placarDoDia.TEMPLATE },

  reativacao_cupom: {
    name: 'reativacao_cupom',
    language: 'pt_BR',
    category: 'MARKETING',
    body: 'Olá, {{1}}! Sentimos sua falta na {{2}}. Preparamos um cupom de {{3}} para a sua próxima compra, válido até {{4}}. Código: {{5}}. Esperamos você!',
    footer: 'Para não receber mais, responda SAIR.',
    example: ['Ana', 'Loja Exemplo', '10% de desconto', '30/09/2026', 'VOLTA10'],
  },
  aniversario_cupom: {
    name: 'aniversario_cupom',
    language: 'pt_BR',
    category: 'MARKETING',
    body: 'Feliz aniversário, {{1}}! A {{2}} preparou um presente: {{3}} na sua próxima compra, válido até {{4}}. Código: {{5}}. Aproveite o seu dia!',
    footer: 'Para não receber mais, responda SAIR.',
    example: ['Ana', 'Loja Exemplo', '15% de desconto', '14/10/2026', 'NIVER15'],
  },
};

router.post('/whatsapp/templates', ...guard, async (req, res) => {
  const b = req.body || {};
  const preset = b.preset && TEMPLATE_PRESETS[b.preset] ? TEMPLATE_PRESETS[b.preset] : DEFAULT_BILLING_TEMPLATE;
  if (b.preset && !TEMPLATE_PRESETS[b.preset]) {
    return res.status(422).json({
      error: 'Modelo de template desconhecido: ' + String(b.preset).slice(0, 40),
      code: 'VALIDATION_ERROR',
    });
  }
  const tpl = {
    name: (b.name || preset.name).trim(),
    language: b.language || preset.language,
    category: b.category || preset.category,
    body: b.body || preset.body,
    footer: b.footer !== undefined ? b.footer : preset.footer,
    example: b.body ? null : (preset.example || DEFAULT_BILLING_TEMPLATE.example),
  };
  try {
    const conn = await loadCompanyWa(req.params.id);
    if (!conn || !conn.wa_waba_id || !conn.has_token) {
      return res.status(409).json({ error: 'WhatsApp não conectado (WABA/token ausentes)', code: 'NAO_CONECTADO' });
    }
    const { rows: tok } = await db.query(
      'SELECT wa_access_token FROM companies WHERE id = $1 LIMIT 1', [req.params.id]
    );
    // Exemplos são exigidos pela Meta quando o corpo tem variáveis. Cada
    // preset traz o seu; corpo escrito à mão cai no exemplo genérico,
    // preenchido até o número de variáveis que o texto realmente tem.
    const nVars = (tpl.body.match(/\{\{\d+\}\}/g) || []).length;
    const amostra = tpl.example || DEFAULT_BILLING_TEMPLATE.example;
    const example = nVars
      ? { body_text: [Array.from({ length: nVars }, (_, i) => amostra[i] || 'exemplo')] }
      : undefined;
    const components = [{ type: 'BODY', text: tpl.body, ...(example ? { example } : {}) }];
    if (tpl.footer) components.push({ type: 'FOOTER', text: tpl.footer });

    const created = await wa.createTemplate(conn.wa_waba_id, waOutbox.decryptToken(tok[0].wa_access_token), {
      name: tpl.name, language: tpl.language, category: tpl.category, components,
    });
    await waOutbox.applyTemplateStatus(req.params.id, {
      name: tpl.name, language: tpl.language,
      status: created && created.status ? created.status : 'PENDING',
      metaTemplateId: created && created.id != null ? String(created.id) : null,
    });
    // Guarda a prévia para a UI mostrar o texto sem ir à Meta.
    await db.query(
      `UPDATE wa_templates SET body_preview = $1, category = $2, updated_at = NOW()
        WHERE company_id = $3 AND name = $4 AND language = $5`,
      [tpl.body, tpl.category, req.params.id, tpl.name, tpl.language]
    ).catch(() => {});
    return res.status(201).json({ name: tpl.name, language: tpl.language, meta: created });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    if (isTokenError(e)) {
      await markTokenInvalid(req.params.id, e.message);
      return tokenExpiredResponse(res, e);
    }
    console.error('[whatsappCloud] create template error:', e.message);
    return res.status(502).json({ error: 'Falha ao criar o template na Meta: ' + String(e.message).slice(0, 200) });
  }
});

// ── GET /whatsapp/outbox ────────────────────────────────────
router.get('/whatsapp/outbox', ...guard, async (req, res) => {
  try {
    const { rows } = await db.query(
      // customer_name: a wa_outbox nao guarda customer_id, entao o nome vem
      // do cadastro pelo telefone normalizado, SEMPRE da mesma empresa
      // (c.company_id = o.company_id). LATERAL + LIMIT 1 evita duplicar a
      // linha se houver dois cadastros com o mesmo telefone. Sem cliente: NULL.
      `SELECT o.id, o.to_phone, o.kind, o.template_name, o.status, o.skip_reason,
              o.attempts, o.last_error, o.source_type, o.created_at, o.updated_at,
              cu.name AS customer_name
         FROM wa_outbox o
         LEFT JOIN LATERAL (
           SELECT c.name FROM customers c
            WHERE c.company_id = o.company_id
              AND NULLIF(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g'), '') IS NOT NULL
              AND (regexp_replace(c.phone, '[^0-9]', '', 'g') = o.to_phone
                   OR '55' || regexp_replace(c.phone, '[^0-9]', '', 'g') = o.to_phone)
            ORDER BY c.created_at DESC
            LIMIT 1
         ) cu ON true
        WHERE o.company_id = $1
        ORDER BY o.created_at DESC LIMIT 50`,
      [req.params.id]
    );
    return res.json({ data: rows });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    console.error('[whatsappCloud] outbox error:', e.message);
    return res.status(500).json({ error: 'Erro ao listar a fila' });
  }
});

// ── GET /whatsapp/preview — prévia da régua automática, SEM enfileirar ──
// A tela usa isto ANTES de alguém ligar o toggle: "hoje X alunos
// receberiam". Reusa a MESMA seleção do runner automático
// (karateDojoReminderEngine.whatsappQueue) e repete as guardas de custo
// (2a) em modo leitura (waOutbox.simulate) — nenhuma chamada à Meta,
// nenhuma linha nova na wa_outbox.
//
// Os tetos diário/por-contato (4/5) são sobre ACÚMULO ao longo de
// vários itens: simulate() não tem estado entre chamadas, então aqui a
// gente mantém um contador local que começa no que JÁ foi enviado hoje
// (America/Sao_Paulo) e cresce na MESMA ordem em que o runner
// automático processaria a fila — a mesma ordem de whatsappQueue.
// `?source=crediario` (Fase 6) troca a origem dos candidatos: em vez da
// régua do dojô, a régua do crediário do varejo. O SHAPE da resposta é o
// mesmo de propósito — a tela de prévia é uma só, e a pergunta que ela
// responde ("quantos recebem hoje e quantos são pulados, por quê") é a
// mesma nas duas verticais.
router.get('/whatsapp/preview', ...guard, async (req, res) => {
  const companyId = req.params.id;
  const templateName = billingTemplateName();

  if (String(req.query.source || '').trim() === 'crediario') {
    try {
      const collectionAuto = require('../services/credit/collectionAuto');
      const dateParam = req.query.date != null && String(req.query.date).trim() !== ''
        ? String(req.query.date).trim() : null;
      // dryRun: a mesma seleção e as mesmas guardas do runner, sem uma
      // única escrita — nem na wa_outbox, nem no histórico de cobrança.
      const r = await collectionAuto.runForCompany(companyId, { today: dateParam, dryRun: true });
      const skippedCrediario = {
        OPT_OUT: 0, JA_ENVIADO: 0, SEM_TELEFONE: 0, TELEFONE_INVALIDO: 0,
        TEMPLATE_NAO_APROVADO: 0, LIMITE_DIARIO: 0, LIMITE_POR_CONTATO: 0,
        PAUSADO: 0, ADDON_INATIVO: 0,
        ...(r.skipped || {}),
      };
      // Company barrada inteira (sem régua, sem plano, sem conexão): a
      // prévia devolve zero e o motivo, nunca um erro — a tela precisa
      // mostrar o motivo por baixo do interruptor travado.
      return res.json({
        source: 'crediario',
        date: dateParam,
        template_name: 'parcela_lembrete',
        would_send: r.enqueued || 0,
        skipped: skippedCrediario,
        skipped_reason: r.skipped_reason || null,
        rules: r.rules || 0,
        items: (r.items || []).map((it) => ({
          student_name: it.student_name,
          phone_masked: maskPhone(it.phone),
          amount: it.amount,
          due_date: it.due_date,
          reason: it.reason,
        })),
      });
    } catch (e) {
      if (e.code === '42P01') return schemaPending(res);
      console.error('[whatsappCloud] preview crediário error:', e.message);
      return res.status(500).json({ error: 'Erro ao montar a prévia do crediário' });
    }
  }
  const skipped = {
    OPT_OUT: 0, JA_ENVIADO: 0, SEM_TELEFONE: 0, TELEFONE_INVALIDO: 0,
    TEMPLATE_NAO_APROVADO: 0, LIMITE_DIARIO: 0, LIMITE_POR_CONTATO: 0,
    PAUSADO: 0, ADDON_INATIVO: 0,
  };
  const items = [];
  const bumpSkip = (reason) => { skipped[reason] = (skipped[reason] || 0) + 1; };
  const pushItem = (it, reason) => {
    if (items.length < 200) {
      items.push({
        student_name: it.student_name || null,
        phone_masked: maskPhone(it.phone),
        amount: it.amount != null ? Number(it.amount) : null,
        due_date: it.due_date,
        reason,
      });
    }
  };

  try {
    const reminders = require('../services/karateDojoReminderEngine');
    const dateParam = req.query.date != null && String(req.query.date).trim() !== ''
      ? String(req.query.date).trim() : null;

    let q;
    try {
      q = await reminders.whatsappQueue(companyId, { date: dateParam });
    } catch (e) {
      if (e && e.status) return res.status(e.status).json({ error: e.message, code: e.code || 'ERROR' });
      throw e;
    }
    // Company sem karate_dojo_reminder_config (não é dojô) → nada a prever.
    if (q.schema_pending) {
      return res.json({ date: dateParam || q.date, template_name: templateName, would_send: 0, skipped, items: [] });
    }
    skipped.SEM_TELEFONE = q.no_phone_count || 0;

    // Mesmo gate único do /status: quem tem o adicional OU o plano.
    const addonActive = await addons.canAutoWhatsapp(companyId);
    let dailyCount = await waOutbox.countToday(companyId, {});
    const dailyLimit = waOutbox.dailyCap();
    const perPhoneLimit = waOutbox.perPhoneDailyCap();
    const phoneCounts = new Map();

    let wouldSend = 0;
    for (const it of q.data || []) {
      if (it.already_sent) { bumpSkip('JA_ENVIADO'); pushItem(it, 'JA_ENVIADO'); continue; }
      if (!addonActive) { bumpSkip('ADDON_INATIVO'); pushItem(it, 'ADDON_INATIVO'); continue; }

      const sim = await waOutbox.simulate({
        companyId, toPhone: it.phone, templateName, templateLanguage: 'pt_BR',
      });
      if (!sim.ok) { bumpSkip(sim.reason); pushItem(it, sim.reason); continue; }

      if (dailyCount >= dailyLimit) { bumpSkip('LIMITE_DIARIO'); pushItem(it, 'LIMITE_DIARIO'); continue; }
      if (!phoneCounts.has(it.phone)) {
        phoneCounts.set(it.phone, await waOutbox.countToday(companyId, { phone: it.phone }));
      }
      const usedPhone = phoneCounts.get(it.phone);
      if (usedPhone >= perPhoneLimit) { bumpSkip('LIMITE_POR_CONTATO'); pushItem(it, 'LIMITE_POR_CONTATO'); continue; }

      wouldSend++;
      dailyCount++;
      phoneCounts.set(it.phone, usedPhone + 1);
    }

    return res.json({ date: q.date, template_name: templateName, would_send: wouldSend, skipped, items });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    console.error('[whatsappCloud] preview error:', e.message);
    return res.status(500).json({ error: 'Erro ao montar a prévia do WhatsApp' });
  }
});

// ── POST /whatsapp/test-send — sandbox: enfileira e despacha ─
// Body: { to, template_name?, language?, components?, text? }
router.post('/whatsapp/test-send', ...guard, async (req, res) => {
  const b = req.body || {};
  try {
    const r = await waOutbox.enqueue({
      companyId: req.params.id,
      toPhone: b.to,
      kind: b.text ? 'text' : 'template',
      templateName: b.template_name || null,
      templateLanguage: b.language || 'pt_BR',
      components: b.components || null,
      textBody: b.text || null,
      sourceType: 'teste',
    });
    if (!r.queued && r.reason === 'ENVIO_PAGO_INDISPONIVEL') {
      const w = require('../services/waSaldo');
      return res.status(409).json({ error: w.MSG_ENVIO_PAGO, code: w.CODE_ENVIO_PAGO });
    }
    if (!r.queued && r.reason !== 'DUPLICADO') {
      return res.status(422).json({ error: `Não enfileirado: ${r.reason}`, code: r.reason });
    }
    const batch = await waOutbox.processBatch(5);
    const { rows } = await db.query(
      `SELECT status, skip_reason, last_error, wa_message_id FROM wa_outbox WHERE id = $1`, [r.id]
    );
    return res.json({ outbox_id: r.id, result: rows[0] || null, batch });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    console.error('[whatsappCloud] test-send error:', e.message);
    return res.status(500).json({ error: 'Erro no envio de teste' });
  }
});

// ── POST /whatsapp/contacts/opt — opt manual ────────────────
// Body: { phone, action: 'in' | 'out' }
router.post('/whatsapp/contacts/opt', ...guard, async (req, res) => {
  const b = req.body || {};
  const phone = waOutbox.normalizePhone(b.phone);
  if (!phone || !['in', 'out'].includes(b.action)) {
    return res.status(422).json({ error: 'phone válido e action in|out são obrigatórios', code: 'VALIDATION_ERROR' });
  }
  try {
    await db.query(
      `INSERT INTO wa_contacts (company_id, phone, opted_in_at, opted_out_at, opt_source)
       VALUES ($1,$2, CASE WHEN $3 = 'in' THEN NOW() END, CASE WHEN $3 = 'out' THEN NOW() END, 'manual')
       ON CONFLICT (company_id, phone) DO UPDATE SET
         opted_in_at  = CASE WHEN $3 = 'in' THEN NOW() ELSE NULL END,
         opted_out_at = CASE WHEN $3 = 'out' THEN NOW() ELSE NULL END,
         opt_source = 'manual', updated_at = NOW()`,
      [req.params.id, phone, b.action]
    );
    // CRM Fase 1 (340): o opt manual também vira EVENTO de consentimento
    // (e o opt-out se espalha pelas outras lojas do mesmo dono). Falha
    // aqui não desfaz o opt acima — ele é o que a fila lê.
    let consentEvent = false;
    try {
      const r = await customerConsent.recordConsent({
        companyId: req.params.id, phone,
        action: b.action === 'in' ? 'opt_in' : 'opt_out',
        channel: 'manual',
        userId: req.user && req.user.id,
      });
      consentEvent = !!r.ok;
    } catch (e) {
      console.error('[whatsappCloud] opt consent event error:', e.message);
    }
    return res.json({ phone, action: b.action, consent_event: consentEvent });
  } catch (e) {
    if (e.code === '42P01') return schemaPending(res);
    console.error('[whatsappCloud] opt error:', e.message);
    return res.status(500).json({ error: 'Erro ao registrar o opt' });
  }
});

// ============================================================
// FASE 8b — PACOTES EXTRAS DE MARKETING (100 por R$49)
//
//   GET  /whatsapp/marketing-packs   — histórico (últimos 12)
//   POST /whatsapp/marketing-packs   — compra um pacote
//
// Por que a cobrança é AVULSA e não um item na assinatura: o pacote é
// eventual (a loja compra no mês da Black Friday e não compra em
// fevereiro) e precisa valer na hora em que o dinheiro cai, não no
// próximo ciclo. Mexer na subscription do Asaas para somar R$49 mudaria
// o valor recorrente do cliente — o tipo de coisa que ninguém desfaz
// sozinho e que vira estorno no mês seguinte.
//
// O pacote nasce 'pending' e SÓ o webhook do Asaas (PAYMENT_RECEIVED/
// CONFIRMED, externalReference wa-pack-<id>) o ativa. Sem cliente Asaas
// ou com o Asaas fora do ar, ele fica 'pending' com needs_manual e a
// Aura ativa pela Gestão — nunca liberamos a cota antes do pagamento.
// ============================================================

// Dias até o vencimento da cobrança avulsa. Curto de propósito: quem
// compra pacote está com a cota estourada HOJE.
const PACK_DUE_DAYS = 3;

function packDueDate() {
  const d = new Date(Date.now() - 3 * 3600000 + PACK_DUE_DAYS * 86400000);
  return d.toISOString().slice(0, 10);
}

async function loadAsaasCustomerId(companyId) {
  try {
    const { rows } = await db.query(
      `-- wa:pack-asaas-customer
       SELECT asaas_customer_id FROM companies WHERE id = $1 LIMIT 1`,
      [companyId]
    );
    return (rows[0] && rows[0].asaas_customer_id) || null;
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') return null;
    throw e;
  }
}

// Registra em alert_history que existe um pacote esperando ativação
// manual. É o que impede o pedido de morrer em silêncio quando a loja
// não tem cliente no Asaas (cortesia, cobrança fora da plataforma).
async function avisarSuportePacoteManual(companyId, pack, motivo) {
  console.warn(
    `[whatsappCloud] pacote de marketing ${pack.id} da company ${companyId} precisa de ativação MANUAL — ${motivo}`
  );
  try {
    await db.query(
      `-- wa:pack-alerta-manual
       INSERT INTO alert_history (company_id, alert_type, severity, title, message, data)
       VALUES ($1, 'wa_marketing_pack_manual', 'warning', $2, $3, $4)`,
      [companyId, 'Pacote de mensagens aguardando ativação',
       `A loja pediu um pacote de ${pack.qty} mensagens promocionais (R$ ${(pack.price_cents / 100).toFixed(2).replace('.', ',')}) e a cobrança automática não pôde ser criada: ${motivo}. Ativar pela Gestão Aura.`,
       JSON.stringify({ pack_id: pack.id, qty: pack.qty, price_cents: pack.price_cents, motivo })]
    );
  } catch (e) {
    // Mesma regra do appNotifications: avisar nunca derruba o fluxo. Só
    // a tabela ausente é silenciosa; o resto grita no log.
    if (e.code !== '42P01' && e.code !== '42703') {
      console.error('[whatsappCloud] alerta de pacote manual falhou:', e.code || '', e.message);
    }
  }
}

router.get('/whatsapp/marketing-packs', ...guard, async (req, res) => {
  try {
    const data = await quota.listPacks(req.params.id, 12);
    return res.json({ data });
  } catch (e) {
    console.error('[whatsappCloud] marketing-packs list error:', e.message);
    return res.status(500).json({ error: 'Erro ao listar os pacotes' });
  }
});

router.post('/whatsapp/marketing-packs', ...guard, async (req, res) => {
  const b = req.body || {};
  // Rota antiga de pacote: mesma recusa da nova (nada pago sai: 409 ENVIO_PAGO_INDISPONIVEL).
  try {
    const w = require('../services/waSaldo');
    const bloq = await w.bloqueioDeEnvioPago(req.params.id);
    if (bloq) return res.status(bloq.status).json({ error: bloq.error, code: bloq.code });
  } catch (_) { return res.status(503).json({ error: 'Não consegui conferir agora. Nada foi enviado.', code: 'SALDO_INDISPONIVEL' }); }
  // Só o pacote da vitrine por ora. Aceitar qty livre aqui seria deixar
  // o cliente escolher o preço — o valor da cobrança sai do nosso lado,
  // nunca do corpo da requisição.
  const qty = b.qty === undefined || b.qty === null || b.qty === '' ? quota.PACK_QTY : Number(b.qty);
  if (qty !== quota.PACK_QTY) {
    return res.status(422).json({
      error: `Por ora só há o pacote de ${quota.PACK_QTY} mensagens.`,
      code: 'VALIDATION_ERROR',
    });
  }

  try {
    const pack = await quota.createPack(req.params.id, {
      qty: quota.PACK_QTY,
      priceCents: quota.PACK_PRICE_CENTS,
      status: 'pending',
      source: 'app',
      createdBy: (req.user && req.user.id) || null,
    });
    if (!pack) {
      return res.status(503).json({
        error: 'Pacotes de mensagens ainda não disponíveis (migration 332 pendente)',
        code: 'SCHEMA_PENDING',
      });
    }

    const customerId = await loadAsaasCustomerId(req.params.id);
    if (!customerId) {
      await avisarSuportePacoteManual(req.params.id, pack, 'a empresa não tem cliente no Asaas');
      return res.json({ pack, payment_url: null, needs_manual: true });
    }

    try {
      const cobranca = await asaasRequest('POST', '/payments', {
        customer: customerId,
        // UNDEFINED deixa o Asaas oferecer Pix, boleto e cartão na mesma
        // fatura — o lojista escolhe, e o Pix é o que ativa na hora.
        billingType: 'UNDEFINED',
        value: quota.PACK_PRICE_CENTS / 100,
        dueDate: packDueDate(),
        description: `Aura — pacote de ${pack.qty} mensagens promocionais no WhatsApp`,
        externalReference: `wa-pack-${pack.id}`,
      });
      const paymentUrl = cobranca.invoiceUrl || cobranca.bankSlipUrl || null;
      const atualizado = await quota.setPackPayment(pack.id, {
        asaasPaymentId: cobranca.id || null,
        paymentUrl,
      });
      return res.json({ pack: atualizado || pack, payment_url: paymentUrl, needs_manual: false });
    } catch (e) {
      // Asaas fora do ar, chave ausente, cliente recusado: o pedido do
      // lojista NÃO se perde — fica pendente e o suporte ativa.
      await avisarSuportePacoteManual(req.params.id, pack, `o Asaas recusou a cobrança (${e.message})`);
      return res.json({ pack, payment_url: null, needs_manual: true });
    }
  } catch (e) {
    console.error('[whatsappCloud] marketing-pack error:', e.message);
    return res.status(500).json({ error: 'Erro ao pedir o pacote de mensagens' });
  }
});

module.exports = router;
