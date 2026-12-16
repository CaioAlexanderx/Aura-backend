// ============================================================
// AURA. — Middleware do freio de emergência da sincronização (ap-14)
//
// Regras em services/sync/freio.js. Dois pedaços, para usar separados:
//
//   exigirVersaoMinima()  → 426 CLIENT_TOO_OLD { min_version } para o app
//                           para PC abaixo de MIN_CLIENT_VERSION. Navegador passa.
//   exigirSyncLigada()    → 423 SYNC_DISABLED { escopo: 'global'|'empresa' }
//                           com SYNC_ENABLED desligada ou a empresa
//                           (req.params.id) desligada pela equipe Aura.
//   freioDaSync()         → os dois, nessa ordem (versão primeiro: atualizar
//                           o app resolve; esperar a sync voltar, não).
//
// PARA OS PRÓXIMOS CARDS (/sync/push, /sync/pull, /sync/snapshot): monte o
// router sob /companies/:id e ponha freioDaSync() na frente de tudo que
// mexe em dado, ex.:
//
//   const { freioDaSync } = require('../middleware/freioDaSync');
//   router.post('/push', freioDaSync(), asyncHandler(...));
//
// Rotas de gestão que o lojista usa pelo navegador (listar e bloquear
// aparelhos, GET /sync/estado) não levam a trava da sync: bloquear um
// aparelho tem de funcionar sempre. O middleware responde direto (JSON com
// error + code), sem depender do handler de erro do router.
// ============================================================
'use strict';

const freio = require('../services/sync/freio');

function responder(res, r) {
  return res.status(r.status).json(r.corpo);
}

function exigirVersaoMinima() {
  return function exigirVersaoMinimaMw(req, res, next) {
    const r = freio.conferirVersao(req);
    if (r) return responder(res, r);
    next();
  };
}

function exigirSyncLigada() {
  return async function exigirSyncLigadaMw(req, res, next) {
    try {
      const r = await freio.conferirSyncLigada(req.params && req.params.id);
      if (r) return responder(res, r);
      next();
    } catch (e) { next(e); }
  };
}

function freioDaSync() {
  const versao = exigirVersaoMinima();
  const ligada = exigirSyncLigada();
  return function freioDaSyncMw(req, res, next) {
    versao(req, res, (err) => (err ? next(err) : ligada(req, res, next)));
  };
}

module.exports = { exigirVersaoMinima, exigirSyncLigada, freioDaSync };
