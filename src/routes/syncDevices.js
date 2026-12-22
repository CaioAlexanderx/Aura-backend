// ============================================================
// AURA. — Aparelhos do modo offline (ap-07)
//
// POST   /companies/:id/sync/devices                  — cadastra e devolve a licença
// GET    /companies/:id/sync/devices                  — lista (tela Aparelhos);
//                                                       dono/admin: + saúde (ap-15)
// POST   /companies/:id/sync/devices/:deviceId/renovar — renova a licença (7 dias)
// DELETE /companies/:id/sync/devices/:deviceId        — bloqueia (dono ou admin)
//
// ap-54a (série de NFC-e por computador, migration 526):
// GET    /companies/:id/sync/devices/nfce/guia-rudfto  — guia do termo no RUDFTO
// POST   /companies/:id/sync/devices/:deviceId/nfce-serie   — atribui a série
//                                                       (dono ou admin)
// POST   /companies/:id/sync/devices/:deviceId/nfce-numeros — reserva um bloco
//                                                       de números (o próprio aparelho)
//
// ap-54b (cofre fiscal do computador, migration 531; contrato seção 9):
// GET    /companies/:id/sync/devices/:deviceId/cofre-fiscal           — estado (sem segredo)
// PUT    /companies/:id/sync/devices/:deviceId/cofre-fiscal/chave     — o computador cadastra
//                                                       a chave X25519 dele
// PUT    /companies/:id/sync/devices/:deviceId/cofre-fiscal/permissao — dono/admin liga ou
//                                                       desliga a contingência (auditado)
// POST   /companies/:id/sync/devices/:deviceId/cofre-fiscal/material  — o computador busca
//                                                       o A1 + senha + CSC selados para ele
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
const nfceSerie = require('../services/sync/nfceSerieAparelho');
const cofreFiscal = require('../services/sync/cofreFiscal');
const { exigirVersaoMinima, exigirSyncLigada } = require('../middleware/freioDaSync');
const { clienteDaRequisicao } = require('../services/sync/freio');
const { logAuditAction, contextoDaRequisicao } = require('../middleware/auditLog');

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
  const [lista, emite, certificado] = await Promise.all([
    aparelhos.listar(req.params.id, { comSaude }),
    nfceSerie.emiteNfce(req.params.id).catch(() => false),
    // ap-54b: só a validade do A1, nunca o arquivo nem a senha.
    cofreFiscal.certificadoDaEmpresa(req.params.id).catch(() => null),
  ]);
  res.json({ aparelhos: lista, nfce: { emite_nfce: emite, certificado } });
}));

// ap-54a: guia do termo no livro RUDFTO, já com os dados da loja. Leitura:
// qualquer pessoa da loja (vem antes de /:deviceId).
router.get('/nfce/guia-rudfto', asyncHandler(async (req, res) => {
  res.json(await nfceSerie.guiaRudfto(req.params.id));
}));

// ap-54a: dono ou admin atribui a série do computador. Sem `serie` no corpo,
// a menor livre (101 a 889). Repetir devolve a mesma; a série nunca muda.
router.post('/:deviceId/nfce-serie', asyncHandler(async (req, res) => {
  if (!['owner', 'admin'].includes(req.companyRole)) {
    throw new AppError('Só o dono da loja (ou um admin) define a série de um computador.', 403, { code: 'SOMENTE_DONO' });
  }
  const deviceId = deviceIdDaRota(req);
  const bruta = req.body && req.body.serie;
  let serie = null;
  if (bruta !== undefined && bruta !== null && bruta !== '') {
    serie = Number(bruta);
    if (!Number.isInteger(serie)) throw new AppError('Série inválida.', 400, { code: 'SERIE_INVALIDA' });
  }
  const r = await nfceSerie.atribuir(req.params.id, deviceId, req.user.id, serie);
  res.json({ device_id: deviceId, nfce_serie: r.serie, nfce: r });
}));

// ap-54a: o próprio computador (X-Aura-Device igual ao da rota) reserva o
// próximo bloco de números da série dele, enquanto está online.
router.post('/:deviceId/nfce-numeros', exigirSyncLigada(), asyncHandler(async (req, res) => {
  const deviceId = deviceIdDaRota(req);
  if (String(req.get('X-Aura-Device') || '') !== deviceId) {
    throw new AppError('Só o próprio computador reserva números da série dele.', 403, { code: 'DEVICE_MISMATCH' });
  }
  res.json(await nfceSerie.reservar(req.params.id, deviceId, req.body || {}));
}));

// ─── ap-54b: cofre fiscal do computador ───────────────────────────────────

// Só o próprio computador, pelo app para PC: X-Aura-Device igual ao da rota
// e X-Aura-App desktop. (O selo é o que protege de verdade: só a chave
// privada no cofre do computador abre o material.)
function exigirOProprioComputador(req, deviceId) {
  if (!clienteDaRequisicao(req).desktop) {
    throw new AppError('Só o app Aura para PC recebe o certificado.', 403, { code: 'SOMENTE_APP_DESKTOP' });
  }
  if (String(req.get('X-Aura-Device') || '') !== deviceId) {
    throw new AppError('Só o próprio computador cuida do cofre dele.', 403, { code: 'DEVICE_MISMATCH' });
  }
}

function auditorDe(req) {
  const contexto = contextoDaRequisicao(req);
  return (acao, detalhe, metadados) =>
    logAuditAction(req.user.id, req.params.id, acao, detalhe, metadados, contexto);
}

function semCache(res) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
}

// Estado, sem segredo: qualquer pessoa da loja (tela Aparelhos e o próprio
// computador, que compara a `versao` e obedece o `apagar`).
router.get('/:deviceId/cofre-fiscal', asyncHandler(async (req, res) => {
  const deviceId = deviceIdDaRota(req);
  semCache(res);
  res.json(await cofreFiscal.estado(req.params.id, deviceId));
}));

router.put('/:deviceId/cofre-fiscal/chave', asyncHandler(async (req, res) => {
  const deviceId = deviceIdDaRota(req);
  exigirOProprioComputador(req, deviceId);
  res.json(await cofreFiscal.registrarChave(req.params.id, deviceId, req.body && req.body.chave_publica, { auditar: auditorDe(req) }));
}));

// "Permitir que este computador emita em contingência": dono ou admin.
// Não passa pelo freio da sync: desligar tem de dar certo sempre.
router.put('/:deviceId/cofre-fiscal/permissao', asyncHandler(async (req, res) => {
  if (!['owner', 'admin'].includes(req.companyRole)) {
    throw new AppError('Só o dono da loja (ou um admin) permite a emissão em contingência num computador.', 403, { code: 'SOMENTE_DONO' });
  }
  const deviceId = deviceIdDaRota(req);
  const bruto = req.body && req.body.permitir;
  if (typeof bruto !== 'boolean') throw new AppError('Mande permitir: true ou false.', 400, { code: 'PERMITIR_INVALIDO' });
  // Obrigatória para permitir (revisão de segurança, 22/12/2026): a impressão
  // da chave do cofre lida no PRÓPRIO computador. Sem ela, qualquer login da
  // loja poderia cadastrar a chave dele antes e receber o certificado. Tem de
  // ser a da chave cadastrada (409 CHAVE_NAO_CONFERE). Desligar não pede.
  const impressao = req.body.chave_impressao;
  if (bruto && impressao == null) {
    throw new AppError('Para permitir, abra Configurações › Aparelhos no próprio computador.', 400, { code: 'IMPRESSAO_OBRIGATORIA' });
  }
  if (impressao != null && !(typeof impressao === 'string' && /^[0-9a-fA-F]{16}$/.test(impressao))) {
    throw new AppError('chave_impressao inválida.', 400, { code: 'IMPRESSAO_INVALIDA' });
  }
  res.json(await cofreFiscal.permitir(req.params.id, deviceId, req.user.id, bruto, {
    auditar: auditorDe(req), chaveImpressao: bruto && impressao != null ? impressao : null,
  }));
}));

// O material, selado para a chave do computador. POST para nunca ficar em
// cache; resposta com no-store.
router.post('/:deviceId/cofre-fiscal/material', exigirSyncLigada(), asyncHandler(async (req, res) => {
  const deviceId = deviceIdDaRota(req);
  exigirOProprioComputador(req, deviceId);
  semCache(res);
  res.json(await cofreFiscal.entregar(req.params.id, deviceId, req.user.id, { auditar: auditorDe(req) }));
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
