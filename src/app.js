require('dotenv').config();

const express      = require('express');
const helmet       = require('helmet');
const cors         = require('cors');
const cookieParser = require('cookie-parser');
const rateLimit    = require('express-rate-limit');
const { Sentry, initSentry } = require('./config/sentry');
const { sentryContext, sentryError } = require('./middleware/sentryContext');
const { validateRuntimeEnv } = require('./config/env');
const { customDomainMiddleware } = require('./middleware/customDomain');
const { foraDaBusca } = require('./middleware/foraDaBusca');
const { errosPorMinuto } = require('./middleware/errosPorMinuto');
const { montarJsonDeUpload } = require('./middleware/jsonDeUpload');

const env = validateRuntimeEnv();
const app = express();

// Railway/Cloudflare run behind a reverse proxy
app.set('trust proxy', 1);

// ── Sentry ─────────────────────────────────────────
initSentry();
app.use(Sentry.Handlers.requestHandler());

// ── Erro na ponta do lojista, por minuto (14/10/2026, card t1-02) ──────
// Conta respostas e 5xx em memoria e grava 1 linha por minuto em
// erros_por_minuto (migration 381) para o bloco Plataforma do painel. Nada
// de banco por requisicao; dormente sem a tabela. Kill switch: ERROS_POR_MINUTO=off.
app.use(errosPorMinuto());

// ── API fora da busca (06/10/2026) ─────────────────────
// X-Robots-Tag: noindex, nofollow em toda resposta e GET /robots.txt
// liberando o rastreio (o Google precisa rastrear para ler o noindex) —
// so no host da API. A vitrine (loja.getaura.com.br e
// dominio proprio do lojista) continua indexavel. Regra completa em
// middleware/foraDaBusca.js.
app.use(foraDaBusca);

// ── Custom domain → storefront rewrite (antes do CORS e rotas) ─────────
// Mapeia Host headers de domínios customizados (ex: www.davicalcados2.com.br)
// para a rota interna /api/v1/storefront/:slug/page antes do roteamento normal.
app.use(customDomainMiddleware);

// ── BE-REV-14: Security headers (Helmet + CSP) ─────────
const allowedOrigins = env.ALLOWED_ORIGINS === '*'
  ? ['*']
  : env.ALLOWED_ORIGINS.split(',').map(o => o.trim());

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:  ["'self'", "'unsafe-inline'", 'https://static.cloudflareinsights.com'],
      styleSrc:   ["'self'", "'unsafe-inline'"],
      imgSrc:     ["'self'", 'data:', 'blob:', 'https://cdn.jsdelivr.net', 'https://r2.getaura.com.br', 'https://*.r2.dev'],
      connectSrc: ["'self'", 'https://cloudflareinsights.com', ...allowedOrigins.filter(o => o !== '*')],
      fontSrc:    ["'self'"],
      objectSrc:  ["'none'"],
      frameSrc:   ["'none'"],
      baseUri:    ["'self'"],
      formAction: ["'self'"],
      mediaSrc:   ["'self'", 'blob:'],
    },
  },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  noSniff: true,
  frameguard: { action: 'deny' },
  // RA-02 (12/11/2026): NUNCA no-referrer. O playbook da Asaas (Recebe na
  // Aura) proibe: a Asaas confere pelo Referer de onde vem o selo dela. Esta
  // politica manda so a origem para outro site (nunca caminho nem query, que
  // podem ter token) e nada em http. Teste: __tests__/referrerPolicy.test.js.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  xssFilter: false,
  permittedCrossDomainPolicies: { permittedPolicies: 'none' },
  dnsPrefetchControl: { allow: false },
  ieNoOpen: true,
}));

app.disable('x-powered-by');

// ── CORS aberto pra storefront publico ─────────────────────
app.use('/api/v1/storefront', function(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // Idempotency-Key (27/10/2026): o POST do pedido aceita a chave tambem
  // pelo cabecalho; a vitrine manda no body.
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-ID, Idempotency-Key');
  res.setHeader('Access-Control-Max-Age', '600');
  // Sem Allow-Credentials (incompativel com origin '*' e nao precisamos)
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── CORS aberto pra aprovacao de arte e acompanhamento do pedido ──────────
// Fase 4 da vitrine Studio (25/09/2026): as duas paginas passam a abrir no
// endereco DA LOJA (loja.getaura.com.br/<slug>/... ou o dominio proprio da
// lojista), que nao esta — nem pode estar, o dominio e dela — na lista de
// origens do painel. O token na URL e a credencial; nao ha cookie. Mesmo
// padrao do storefront acima.
for (const prefixo of ['/api/v1/aprovacao', '/api/v1/acompanhar']) {
  app.use(prefixo, function(req, res, next) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    // Authorization so passa no preflight: a lojista que abre o proprio link
    // com sessao da Aura (o app manda o token) nao pode ser barrada. A rota
    // nao le nem exige o token; a credencial e o token da URL.
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-ID');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

// ── CORS aberto pra rotas publicas de relatorios (acessadas via token JWT) ──
// Mesmo padrao do storefront: link no email pode ser aberto em qualquer
// dominio/cliente, e nao precisamos de cookies (autenticacao por token na URL).
app.use('/api/v1/reports', function(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Request-ID');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── CORS aberto pra portal publico de karate (microsites {slug}.getaura.com.br) ──
// O portal publico roda em subdominios de federacao (ex.: fpkt.getaura.com.br) e
// so acessa rotas /public/karate (sem cookies; auth por Bearer quando ha). Mesmo
// padrao aberto do storefront/reports — libera qualquer origem nessas rotas.
app.use('/api/v1/public/karate', function(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  // PUT/PATCH: a MESA pública do mesário salva nota de kata (PUT
  // kata-scores) e a súmula (PATCH scoresheet) — sem eles o preflight
  // matava o save com "Failed to fetch" (achado do QA de 24/08).
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-ID');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── CORS global (rotas autenticadas) ──────────────────────
// 12/12/2026 (ap-23b): o app da Aura para PC (Electron) serve o painel pelo
// endereco proprio app://aura, e toda requisicao dele chega com essa Origin.
// Ela entra SEMPRE, alem da lista do ALLOWED_ORIGINS (mudar a variavel no
// Railway exige o dono). So a string exata: nada de curinga, 'null' ou
// file://. O cors() compara cada item da lista com === (Origin app://evil
// ou app://aura.evil.com nao passam). Fica fora do CSP (connectSrc): ali e
// para onde as paginas servidas POR ESTA API podem conectar, nao quem chama.
const { ORIGEM_DO_APP_DESKTOP } = require('./utils/appMode');
const origensDoCors = allowedOrigins.includes(ORIGEM_DO_APP_DESKTOP)
  ? allowedOrigins
  : [...allowedOrigins, ORIGEM_DO_APP_DESKTOP];
app.use(cors({
  origin: env.ALLOWED_ORIGINS === '*' ? '*' : origensDoCors,
  credentials: true,
  methods:        ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  // X-Aura-App (22/09/2026, PWA Fase 2): o painel instalado se identifica em
  // toda requisicao (standalone no PWA, desktop/<versao> no app para PC).
  // Sem ele aqui o preflight recusa e NADA funciona pelo app.
  // X-Aura-Device e X-Aura-Contract (12/12/2026, ap-23b): os outros dois
  // cabecalhos do contrato de sync (docs/CONTRACT_SYNC_OFFLINE.md secao 1).
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-Idempotency-Key', 'Idempotency-Key', 'X-Aura-App', 'X-Aura-Device', 'X-Aura-Contract'],
  // Content-Disposition (18/12/2026, relatório de notas): sem ele o navegador
  // esconde do app o nome do arquivo baixado (relatorio-notas-...).
  exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Content-Disposition'],
  maxAge:         600,
}));

// Upload do Studio (vitrine e painel) com teto de 25 MB de corpo: o arquivo
// vai em base64 e a rota aceita ate 15 MB. Tem que vir ANTES do parser
// global — ele pula o corpo ja lido. Sem verify: nenhum webhook passa aqui,
// e guardar 25 MB em req.rawBody seria memoria a toa. Ver
// middleware/jsonDeUpload.js.
montarJsonDeUpload(app);

// verify preserva o corpo cru (req.rawBody) — necessário para validar a
// assinatura HMAC de webhooks (ex.: X-Hub-Signature-256 do WhatsApp/Meta),
// que é calculada sobre os BYTES exatos do payload, não sobre o JSON reparseado.
app.use(express.json({
  limit: '5mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(sentryContext);

// ── Rate limiting ───────────────────────────────────
// Task Sign Up 03/08: os limites por IP eram estourados por clientes
// legitimos atras de CGNAT (IP compartilhado por operadora, muito comum
// no Brasil) — verificado empiricamente que o dominio railway.app NAO
// passa pelo Cloudflare (sem cf-ray; server: railway-hikari), entao
// `trust proxy 1` esta correto e o problema era so o tamanho do balde.
// authLimiter 10→20 e globalLimiter 300→600.
// 17/11/2026 (b-tq-71): api.getaura.com.br, loja.getaura.com.br e os
// dominios das lojas JA passam pelo Cloudflare (cf-ray; server: cloudflare).
// La o req.ip e a borda do Cloudflare; a chave dos limites (chaveDoCliente)
// usa o CF-Connecting-IP so quando o req.ip esta nas faixas do Cloudflare.

// tq-71 (26/10/2026): o authLimiter era registrado no apiRouter DEPOIS das
// rotas de /auth e nunca rodava (21 logins errados = 21 x 401). Passou a
// ser montado no app ANTES do apiRouter.
// b-tq-71 (17/11/2026): os limites da porta de entrada (login, 2FA,
// cadastro, esqueci a senha, troca de senha, codigos e reenvios) foram
// para middleware/limitesDeAcesso.js: chave por IP real (Cloudflare e
// IPv6 /64 tratados) e por IP + e-mail no login e no esqueci a senha,
// 429 com Retry-After e texto gentil. Limites e armazenamento: ver la.
const { montarLimitesDeAcesso, chaveDoCliente } = require('./middleware/limitesDeAcesso');

const cnpjLimiter = rateLimit({
  windowMs:  60 * 60 * 1000,
  max:       20,
  message:   { error: 'Limite de consultas CNPJ atingido. Tente novamente em 1 hora.' },
  keyGenerator: chaveDoCliente,
  standardHeaders: true,
  legacyHeaders:   false,
  skip: (req) => env.NODE_ENV === 'test',
});

const globalLimiter = rateLimit({
  windowMs:  60 * 1000,
  max:       600,
  message:   { error: 'Muitas requisicoes. Tente novamente em 1 minuto.' },
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator: chaveDoCliente,
  // b-tq-71: webhook (Asaas, Meta, Resend, Mercado Pago...) nao passa pelo
  // limite: o provedor manda em rajada do mesmo IP, e cada rota ja se
  // autentica pelo proprio token/assinatura. 429 la viraria reenvio e
  // aviso de pagamento atrasado.
  skip: (req) => env.NODE_ENV === 'test' || /^\/webhooks(\/|$)/i.test(req.path),
});

app.use('/api/v1', globalLimiter);

// ── Health checks ───────────────────────────────────
app.get('/health', function(req, res) {
  res.json({
    status:    'ok',
    version:   env.GIT_SHA || '1.0.0',
    env:       env.NODE_ENV,
    timestamp: new Date().toISOString(),
    uptime:    Math.floor(process.uptime()) + 's',
  });
});

app.get('/health/db', async function(req, res) {
  try {
    const db = require('./config/database');
    await db.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    console.error('[health/db]', err.message);
    res.status(503).json({ status: 'error', database: 'unavailable' });
  }
});

app.get('/health/full', async function(req, res) {
  const checks = { database: 'unknown', redis: 'unknown' };
  let healthy = true;

  try {
    const db = require('./config/database');
    const start = Date.now();
    await db.query('SELECT 1');
    checks.database = 'connected';
    checks.db_latency_ms = Date.now() - start;
  } catch (err) {
    checks.database = 'unavailable';
    checks.db_error = err.message;
    healthy = false;
  }

  try {
    const redis = require('./config/redis');
    const client = redis.default || redis;
    if (client && typeof client.ping === 'function') {
      const start = Date.now();
      await client.ping();
      checks.redis = 'connected';
      checks.redis_latency_ms = Date.now() - start;
    } else {
      checks.redis = 'not_configured';
    }
  } catch (err) {
    checks.redis = 'unavailable';
    checks.redis_error = err.message;
  }

  const status = healthy ? 200 : 503;
  res.status(status).json({
    status: healthy ? 'ok' : 'degraded',
    version: env.GIT_SHA || '1.0.0',
    env: env.NODE_ENV,
    uptime: Math.floor(process.uptime()) + 's',
    memory_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    checks,
    timestamp: new Date().toISOString(),
  });
});

app.get('/health/sentry', function(req, res) {
  const secret = env.HEALTH_SECRET;
  if (!secret) {
    if (env.NODE_ENV === 'production') {
      return res.status(403).json({ error: 'Configure HEALTH_SECRET no Railway' });
    }
  } else if (req.query.token !== secret) {
    return res.status(401).json({ error: 'Token invalido' });
  }
  try { Sentry.captureMessage('Aura Sentry health check OK', 'info'); } catch (_) {}
  res.json({
    status:      'ok',
    sentry_dsn:  env.SENTRY_DSN ? 'configurado' : 'ausente',
    environment: env.NODE_ENV,
    release:     env.GIT_SHA || 'local',
  });
});

app.get('/health/r2', async function(req, res) {
  const checks = {
    env_account_id: !!process.env.R2_ACCOUNT_ID,
    env_access_key: !!process.env.R2_ACCESS_KEY_ID,
    env_secret_key: !!process.env.R2_SECRET_ACCESS_KEY,
    env_bucket: process.env.R2_BUCKET_NAME || 'aura-storage (default)',
    env_public_url: process.env.R2_PUBLIC_URL || '(not set — using default)',
  };

  if (process.env.R2_ACCOUNT_ID) {
    const aid = process.env.R2_ACCOUNT_ID;
    checks.account_id_suffix = '...' + aid.slice(-6);
  }
  if (process.env.R2_ACCESS_KEY_ID) {
    const akid = process.env.R2_ACCESS_KEY_ID;
    checks.access_key_suffix = '...' + akid.slice(-4);
  }

  if (!checks.env_account_id || !checks.env_access_key || !checks.env_secret_key) {
    return res.status(503).json({
      status: 'not_configured',
      message: 'Faltam env vars R2_ACCOUNT_ID, R2_ACCESS_KEY_ID ou R2_SECRET_ACCESS_KEY',
      checks,
    });
    }

  const r2 = require('./utils/r2Storage');
  const testKey = '_healthcheck/' + Date.now() + '.txt';
  const testContent = Buffer.from('aura-r2-healthcheck-' + new Date().toISOString());

  try {
    const up = await r2.uploadToR2(testKey, testContent, 'text/plain');
    if (!up.success) {
      return res.status(503).json({
        status: 'upload_failed',
        message: 'S3 client conectou mas upload falhou',
        error: up.error,
        checks,
      });
    }
    checks.test_upload = 'ok';
    checks.test_key = up.key;
    checks.test_public_url = up.url;
  } catch (err) {
    return res.status(503).json({
      status: 'upload_exception',
      message: 'Excecao no upload — verifique credenciais e bucket',
      error: err.message,
      checks,
    });
  }

  try {
    const signed = await r2.getSignedUrl(testKey, 60);
    checks.test_signed_url = signed.startsWith('https://') ? 'ok' : 'fallback_to_public';
  } catch (err) {
    checks.test_signed_url = 'error: ' + err.message;
  }

  try {
    const del = await r2.deleteFromR2(testKey);
    checks.test_delete = del.success ? 'ok' : ('error: ' + del.error);
  } catch (err) {
    checks.test_delete = 'exception: ' + err.message;
  }

  res.json({
    status: 'ok',
    message: 'R2 configurado e funcional (upload + delete testados)',
    bucket: checks.env_bucket,
    checks,
    timestamp: new Date().toISOString(),
  });
});

app.get('/', function(req, res) {
  res.json({ name: 'Aura. API', version: env.GIT_SHA || '1.0.0', status: 'online' });
});

// ── App da Aura no ChatGPT (MCP), 07/12/2026 ────────────
// /.well-known/*, /oauth/* e /mcp na RAIZ do host, fora de /api/v1. Sem CORS
// aberto (o ChatGPT chama servidor a servidor). Ver routes/mcpRaiz.js.
app.use(require('./routes/mcpRaiz'));

// ── Rotas da API ────────────────────────────────────
// Limitadores ANTES do apiRouter (tq-71): o Express roda as camadas na
// ordem em que foram registradas; registrado depois, a rota responde antes.
montarLimitesDeAcesso(app);
// 26/10/2026: "Corrigir meu e-mail" (5 por hora por IP). O teto por usuario
// fica na cadeia da rota, depois do requireAuth (middleware/limiteCorrigirEmail).
app.use('/api/v1/auth/corrigir-email',  require('./middleware/limiteCorrigirEmail').porIp);
// tq-114 (26/10/2026): o cnpjLimiter tambem era registrado no apiRouter
// depois de /onboarding e nunca rodava (medido: 21 consultas seguidas do
// mesmo IP davam 21 x 200). Mesmo limite de sempre: 20 por IP por hora.
app.use('/api/v1/onboarding/cnpj-lookup', cnpjLimiter);
const apiRouter = require('./routes/index');
app.use('/api/v1', apiRouter);

// ── Error handlers ──────────────────────────────────
app.use(sentryError);
app.use(Sentry.Handlers.errorHandler());

app.use(function(req, res) {
  res.status(404).json({ error: 'Rota nao encontrada' });
});

app.use(function(err, req, res, next) {
  const status = err.statusCode || err.status || 500;
  if (status >= 500) console.error('[ERROR]', err.message);
  res.status(status).json({ error: status >= 500 ? 'Erro interno do servidor' : err.message });
});

module.exports = app;
