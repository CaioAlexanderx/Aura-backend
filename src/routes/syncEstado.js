// ============================================================
// AURA. — Estado da sincronização da empresa (ap-14, migration 499)
//
// GET /companies/:id/sync/estado — qualquer pessoa da loja. O app pergunta
//     antes de sincronizar: sync ligada? qual a versão mínima? Não passa
//     pelo freio (é justamente o que o app consulta para saber do freio).
// PUT /companies/:id/sync/estado — só a equipe Aura: users.is_staff = true ou
//     users.role = 'admin', LIDOS DO BANCO (nunca o JWT). Corpo
//     { ligada: boolean, motivo?: string }. Atenção: o prefixo /companies/:id
//     passa antes pelo requireCompanyAccess, que só deixa entrar quem é da
//     loja ou tem role 'admin' no JWT; na prática, um admin da plataforma.
//     O dono da loja não liga nem desliga: é o freio de emergência da Aura.
//
// Regras em services/sync/freio.js. Contrato: docs/CONTRACT_SYNC_OFFLINE.md,
// seção 1 ("Freio de emergência").
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const asyncHandler = require('../utils/asyncHandler');
const freio = require('../services/sync/freio');

async function ehStaffNoBanco(userId) {
  if (!userId) return false;
  const { rows } = await db.query('SELECT is_staff, role FROM users WHERE id = $1 LIMIT 1', [userId]);
  return !!(rows[0] && (rows[0].is_staff === true || rows[0].role === 'admin'));
}

router.get('/', asyncHandler(async (req, res) => {
  res.json(await freio.estadoParaOApp(req.params.id));
}));

router.put('/', asyncHandler(async (req, res) => {
  if (!(await ehStaffNoBanco(req.user && req.user.id))) {
    return res.status(403).json({ error: 'Só a equipe Aura liga ou desliga a sincronização.', code: 'SOMENTE_EQUIPE_AURA' });
  }
  const b = req.body || {};
  if (typeof b.ligada !== 'boolean') {
    return res.status(400).json({ error: 'Mande ligada: true ou false.', code: 'LIGADA_INVALIDA' });
  }
  const motivo = typeof b.motivo === 'string' && b.motivo.trim() ? b.motivo.trim().slice(0, 300) : null;
  let r;
  try {
    r = await freio.definirEstadoDaEmpresa(req.params.id, { ligada: b.ligada, motivo, userId: req.user.id });
  } catch (e) {
    if (e && e.code === 'MIGRATION_PENDENTE') {
      return res.status(503).json({ error: 'A trava por empresa ainda não está disponível (migration 499).', code: 'MIGRATION_PENDENTE' });
    }
    throw e;
  }
  if (!r) return res.status(404).json({ error: 'Empresa não encontrada' });
  console.log('[sync/estado] empresa', req.params.id, r.ligada ? 'ligada' : 'desligada', 'por', req.user.id);
  res.json(await freio.estadoParaOApp(req.params.id));
}));

module.exports = router;
