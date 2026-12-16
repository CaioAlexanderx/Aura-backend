// ============================================================
// AURA. — Aparelhos do modo offline (ap-07)
//
// POST   /companies/:id/sync/devices                  — cadastra e devolve a licença
// GET    /companies/:id/sync/devices                  — lista (tela Aparelhos);
//                                                       dono/admin: + saúde (ap-15)
// POST   /companies/:id/sync/devices/:deviceId/renovar — renova a licença (7 dias)
// DELETE /companies/:id/sync/devices/:deviceId        — bloqueia (dono ou admin)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 1. Regras em
// services/sync/aparelhos.js.
//
// ap-14 (freio de emergência, middleware/freioDaSync.js):
//   - versão mínima (426 CLIENT_TOO_OLD) em todas as rotas daqui, só para o
//     app para PC; o navegador não é afetado;
//   - sync desligada (423 SYNC_DISABLED, global ou da empresa) só no
//     cadastro e na renovação da licença. Listar e bloquear seguem
//     funcionando: bloquear um aparelho tem de dar certo sempre.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const aparelhos = require('../services/sync/aparelhos');
const { exigirVersaoMinima, exigirSyncLigada } = require('../middleware/freioDaSync');

const DEVICE_ID = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;

function deviceIdDaRota(req) {
  const id = String(req.params.deviceId || '');
  if (!DEVICE_ID.test(id)) throw new AppError('Aparelho não encontrado', 404, { code: 'DEVICE_NOT_FOUND' });
  return id;
}

router.use(exigirVersaoMinima());

router.post('/', exigirSyncLigada(), asyncHandler(async (req, res) => {
  const r = await aparelhos.cadastrar(req.params.id, req.user.id, req.body || {});
  res.status(201).json(r);
}));

// ap-15: dono ou admin recebem também a `saude` de cada aparelho (fila,
// última sincronização, pendências e rejeições). Os outros, a lista de antes.
router.get('/', asyncHandler(async (req, res) => {
  const comSaude = ['owner', 'admin'].includes(req.companyRole);
  res.json({ aparelhos: await aparelhos.listar(req.params.id, { comSaude }) });
}));

router.post('/:deviceId/renovar', exigirSyncLigada(), asyncHandler(async (req, res) => {
  const deviceId = deviceIdDaRota(req);
  const r = await aparelhos.renovar(req.params.id, deviceId, req.user.id, {
    app_version: req.body && req.body.app_version,
  });
  res.json(r);
}));

router.delete('/:deviceId', asyncHandler(async (req, res) => {
  if (!['owner', 'admin'].includes(req.companyRole)) {
    throw new AppError('Só o dono da loja pode bloquear um aparelho.', 403, { code: 'SOMENTE_DONO' });
  }
  const deviceId = deviceIdDaRota(req);
  res.json(await aparelhos.revogar(req.params.id, deviceId, req.user.id));
}));

// O handler geral do app.js devolve só { error } e troca a mensagem dos 5xx.
// O aparelho precisa do `code` (DEVICE_REVOKED, LICENSE_NOT_CONFIGURED...).
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (!(err instanceof AppError)) return next(err);
  const code = err.details && err.details.code;
  res.status(err.statusCode).json({ error: err.message, ...(code ? { code } : {}), ...(err.details || {}) });
});

module.exports = router;
