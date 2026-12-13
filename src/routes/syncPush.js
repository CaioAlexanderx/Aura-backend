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

router.post('/', freioDaSync(), asyncHandler(async (req, res) => {
  const r = await push.processarLote({
    companyId: req.params.id,
    user: req.user,
    body: req.body,
    cabecalhoDevice: req.get('X-Aura-Device') || null,
    appVersion: versaoDoApp(req),
    bytes: req.rawBody ? req.rawBody.length : null,
  });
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
