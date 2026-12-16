// ============================================================
// AURA. — Descida do modo offline (ap-09)
//
//   GET /companies/:id/sync/snapshot?entidade=produtos&pagina=<token>&limite=500
//   GET /companies/:id/sync/pull?cursor=<opaco>&limite=500
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 4. Regras em
// services/sync/descida.js. O acesso à empresa da URL já foi conferido pelo
// requireCompanyAccess (private.js); o aparelho (X-Aura-Device) tem de ser
// desta empresa e não pode estar bloqueado. Freio do ap-14 na frente (426 /
// 423). O pull que chega ao fim (tem_mais: false) renova a licença, no
// máximo uma vez por hora; nos outros, `licenca` vem null.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const db = require('../config/database');
const descida = require('../services/sync/descida');
const aparelhos = require('../services/sync/aparelhos');
const saude = require('../services/sync/saudeAparelhos');
const { freioDaSync } = require('../middleware/freioDaSync');

const RENOVAR_DEPOIS_MS = 60 * 60 * 1000;
const RE_DEVICE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;

function versaoDoApp(req) {
  const v = String(req.get('X-Aura-App') || '');
  const i = v.indexOf('/');
  return i >= 0 ? v.slice(i + 1).slice(0, 40) || null : null;
}

/** O aparelho do cabeçalho, desta empresa e não bloqueado. */
async function aparelhoDaEmpresa(req) {
  const deviceId = String(req.get('X-Aura-Device') || '');
  if (!RE_DEVICE.test(deviceId)) throw new AppError('Cabeçalho X-Aura-Device ausente ou inválido.', 400, { code: 'DEVICE_INVALIDO' });
  let rows;
  try {
    ({ rows } = await db.query(
      'SELECT id, revogado_em, licenca_emitida_em FROM sync_devices WHERE id = $1 AND company_id = $2',
      [deviceId, req.params.id]
    ));
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) {
      throw new AppError('A sincronização ainda não está pronta no servidor.', 503, { code: 'MIGRATION_PENDENTE' });
    }
    throw e;
  }
  if (!rows.length) throw new AppError('Aparelho não encontrado', 404, { code: 'DEVICE_NOT_FOUND' });
  if (rows[0].revogado_em) throw new AppError('Este aparelho foi bloqueado pelo dono da loja.', 403, { code: 'DEVICE_REVOKED' });
  return rows[0];
}

// ap-15 (migration 508): hora da última descida, a fila que o aparelho contou
// (`?fila=N&fila_desde=<ISO>`, opcionais) e a versão. Regrava no máximo 1x por minuto se nada
// mudou; nunca lança.
function registrarDescida(req, aparelho) {
  return saude.registrarContato({
    companyId: req.params.id,
    deviceId: aparelho.id,
    tipo: 'pull',
    fila: req.query.fila,
    filaDesde: req.query.fila_desde,
    appVersion: versaoDoApp(req),
  });
}

router.get('/snapshot', freioDaSync(), asyncHandler(async (req, res) => {
  const aparelho = await aparelhoDaEmpresa(req);
  const r = await descida.snapshot(db, {
    companyId: req.params.id,
    deviceId: aparelho.id, // ap-33: o PIN do vendedor desce com o verificador deste aparelho
    entidade: String(req.query.entidade || ''),
    pagina: req.query.pagina,
    limite: req.query.limite,
  });
  await registrarDescida(req, aparelho);
  res.json(r);
}));

router.get('/pull', freioDaSync(), asyncHandler(async (req, res) => {
  const aparelho = await aparelhoDaEmpresa(req);
  const r = await descida.pull(db, {
    companyId: req.params.id,
    deviceId: aparelho.id,
    cursor: req.query.cursor,
    limite: req.query.limite,
  });
  // Licença renovada só quando o aparelho alcançou o fim da lista: não
  // assina de novo a cada página. Falha aqui não derruba o pull.
  // E só se a última tem mais de 1 hora: o aparelho ocioso puxa a cada
  // poucos segundos e não precisa de licença nova a cada vez.
  let licenca = null;
  const emitida = aparelho.licenca_emitida_em ? new Date(aparelho.licenca_emitida_em).getTime() : 0;
  if (!r.tem_mais && Date.now() - emitida > RENOVAR_DEPOIS_MS) {
    try {
      licenca = (await aparelhos.renovar(req.params.id, aparelho.id, req.user && req.user.id, { app_version: versaoDoApp(req) })).licenca;
    } catch (e) {
      if (e instanceof AppError && e.details && e.details.code === 'DEVICE_REVOKED') throw e;
      console.warn('[sync/pull] licença não renovada:', e.message);
    }
  }
  await registrarDescida(req, aparelho);
  res.json({ ...r, licenca });
}));

// Erro com `code`: o aparelho decide pelo code (mesmo molde do syncPush.js).
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (!(err instanceof AppError)) return next(err);
  const code = err.details && err.details.code;
  res.status(err.statusCode).json({ error: err.message, ...(code ? { code } : {}), ...(err.details || {}) });
});

module.exports = router;
