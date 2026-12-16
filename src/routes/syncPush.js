// ============================================================
// AURA. — Subida do modo offline (ap-12a, migration 500)
//
// POST /companies/:id/sync/push — lote de operações de UM aparelho.
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seções 2 e 3. Regras em
// services/sync/push.js (lote) e services/sync/vendaOffline.js (venda.criar).
// O acesso à empresa da URL já foi conferido pelo requireCompanyAccess
// (private.js); o aparelho tem de ser desta empresa.
//
// Sem requirePlan: venda feita offline nunca é recusada (D5). O plano entra
// só na renovação da licença, que vem junto da resposta.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const push = require('../services/sync/push');
const saude = require('../services/sync/saudeAparelhos');

const { freioDaSync } = require('../middleware/freioDaSync');

// ── FREIO (ap-14) ─────────────────────────────────────────────
// Antes de ler o lote: 426 CLIENT_TOO_OLD (X-Aura-App abaixo de
// MIN_CLIENT_VERSION) e 423 SYNC_DISABLED (SYNC_ENABLED desligado, global
// ou da empresa). Nada da fila sai do aparelho nesses casos.

// "desktop/1.4.0" → "1.4.0"
function versaoDoApp(req) {
  const v = String(req.get('X-Aura-App') || '');
  const i = v.indexOf('/');
  return i >= 0 ? v.slice(i + 1).slice(0, 40) || null : null;
}

// ── SAÚDE (ap-15, migration 508) ──────────────────────────────
// Depois do lote, guarda o contato do aparelho: hora do push, resumo por
// status, a fila que ele contou (campos opcionais `fila` e `fila_desde`; aparelho
// antigo não manda e nada muda) e a versão. Lote recusado inteiro (SEQ_GAP,
// LOTE_INVALIDO...) guarda o code do erro. Fica aqui, fora do services/sync,
// e nunca muda a resposta: registrarContato não lança.
const DEVICE_ID = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
function deviceDoLote(req) {
  const id = req.body && typeof req.body.device_id === 'string' ? req.body.device_id : '';
  return DEVICE_ID.test(id) ? id : null;
}

router.post('/', freioDaSync(), asyncHandler(async (req, res) => {
  const contato = {
    companyId: req.params.id,
    deviceId: deviceDoLote(req),
    fila: req.body ? req.body.fila : null,
    filaDesde: req.body ? req.body.fila_desde : null,
    appVersion: versaoDoApp(req),
  };
  let r;
  try {
    r = await push.processarLote({
      companyId: req.params.id,
      user: req.user,
      body: req.body,
      cabecalhoDevice: req.get('X-Aura-Device') || null,
      appVersion: versaoDoApp(req),
      bytes: req.rawBody ? req.rawBody.length : null,
    });
  } catch (e) {
    const code = e instanceof AppError && e.details && e.details.code;
    // Só recusa do lote (4xx). Aparelho bloqueado ou de outra empresa, e
    // servidor sem a migration 500 (503), não têm o que registrar.
    const lote = e instanceof AppError && e.statusCode >= 400 && e.statusCode < 500;
    if (lote && code && contato.deviceId && !['DEVICE_REVOKED', 'DEVICE_NOT_FOUND'].includes(code)) {
      await saude.registrarContato({ ...contato, tipo: 'erro', erroCode: code });
    }
    throw e;
  }
  await saude.registrarContato({ ...contato, tipo: 'push', resultados: r.resultados });
  res.json(r);
}));

// Erro do lote inteiro com `code` (DEVICE_REVOKED, SEQ_GAP...): o aparelho
// decide pelo code. Mesmo molde do syncDevices.js.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (!(err instanceof AppError)) return next(err);
  const code = err.details && err.details.code;
  res.status(err.statusCode).json({ error: err.message, ...(code ? { code } : {}), ...(err.details || {}) });
});

module.exports = router;
