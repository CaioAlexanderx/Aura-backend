// ============================================================
// AURA. — Pendências do modo offline: tela Para conferir (ap-34, migration 510)
//
// GET  /companies/:id/sync/pendencias                  — lista (situacao=aberta|conferida,
//                                                         device_id, limit, antes)
// GET  /companies/:id/sync/pendencias/resumo           — só o número de abertas (menu)
// POST /companies/:id/sync/pendencias/:opId/conferir   — marca como conferida (idempotente)
//
// Regras em services/sync/pendencias.js. Quem vê: dono, admin e membro com
// Estoque, Caixa, Vendas ou Financeiro. Quem marca: dono, admin e quem tem
// Estoque (403 SEM_PERMISSAO). Sem requirePlan: a venda offline já entrou, a
// conferência nunca é bloqueada por plano (CLAUDE.md, armadilha 3).
// Sem freio de versão: é tela de gestão (navegador e app para PC), não sync.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const pendencias = require('../services/sync/pendencias');

async function exigirAcesso(req) {
  const acesso = await pendencias.acessoDe(req.params.id, req.user, req.companyRole);
  if (!acesso.podeVer) {
    throw new AppError('Sem permissão para ver as pendências do modo offline.', 403, { code: 'SEM_PERMISSAO' });
  }
  return acesso;
}

router.get('/resumo', asyncHandler(async (req, res) => {
  const acesso = await exigirAcesso(req);
  const r = await pendencias.contarAbertas(req.params.id);
  res.json({ ...r, pode_conferir: acesso.podeConferir });
}));

router.get('/', asyncHandler(async (req, res) => {
  const acesso = await exigirAcesso(req);
  const r = await pendencias.listar(req.params.id, {
    situacao: req.query.situacao,
    device_id: req.query.device_id,
    limit: req.query.limit,
    antes: req.query.antes,
  });
  res.json({ ...r, pode_conferir: acesso.podeConferir });
}));

router.post('/:opId/conferir', asyncHandler(async (req, res) => {
  const acesso = await exigirAcesso(req);
  if (!acesso.podeConferir) {
    throw new AppError('Só o dono, um admin ou quem tem a permissão de Estoque marca como conferido.', 403, { code: 'SEM_PERMISSAO' });
  }
  res.json(await pendencias.conferir(req.params.id, req.params.opId, req.user && req.user.id));
}));

// O handler geral do app.js devolve só { error }; a tela precisa do `code`.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (!(err instanceof AppError)) return next(err);
  const code = err.details && err.details.code;
  res.status(err.statusCode).json({ error: err.message, ...(code ? { code } : {}) });
});

module.exports = router;
