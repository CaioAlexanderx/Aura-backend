// ============================================================
// AURA — WhatsApp: FILA DO DIA (E2a, 29/11/2026)
// Montado em /companies/:id. Contrato: contrato-e2.md (secoes 1 a 5).
//
//   GET  /whatsapp/fila                        — a fila de hoje (monta na primeira leitura depois das 8h)
//   POST /whatsapp/fila/itens                  — "Por na fila do dia" (item avulso de uma conversa)
//   POST /whatsapp/fila/itens/:itemId/abrir    — carimba o toque e prepara o presente
//   POST /whatsapp/fila/itens/:itemId/enviada  — "Ja enviei"
//   GET  /whatsapp/fila/textos                 — os textos da loja, quando do aniversario e presente
//   PUT  /whatsapp/fila/textos                 — salva (null restaura o padrao)
//
// Mesmo guard do hub (login + acesso a loja). Dojo/federacao: 403 FILA_INDISPONIVEL; sem WhatsApp: 403
// WHATSAPP_INDISPONIVEL; migration pendente: 409 SCHEMA_PENDENTE. Nada sai pela API da Meta.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const { requireAuth, requireCompanyAccess } = require('../middleware/auth');
const fila = require('../services/waFilaDoDia');

const guard = [requireAuth, requireCompanyAccess({})];

function responderErro(res, e, rotulo) {
  if (e instanceof fila.ErroFila) {
    return res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
  }
  if (e && (e.code === '42P01' || e.code === '42703')) {
    return res.status(409).json({ error: 'Esta função ainda está sendo preparada.', code: 'SCHEMA_PENDENTE' });
  }
  console.error(`[waFilaDoDia] ${rotulo}:`, e && e.message);
  return res.status(500).json({ error: 'Não foi possível concluir agora.', code: 'ERRO_INTERNO' });
}

const porta = async (req, res, next) => {
  if (!fila.UUID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Loja não encontrada.', code: 'EMPRESA_NAO_ENCONTRADA' });
  try { await fila.exigirFila(req.params.id); return next(); } catch (e) { return responderErro(res, e, 'porta'); }
};

const rota = (rotulo, fn) => async (req, res) => {
  try { return res.json(await fn(req)); } catch (e) { return responderErro(res, e, rotulo); }
};

router.get('/whatsapp/fila', ...guard, porta, rota('ler', (req) => fila.ler(req.params.id)));

router.post('/whatsapp/fila/itens', ...guard, porta, rota('avulso', (req) => fila.porNaFila(req.params.id, req.body || {})));

router.post('/whatsapp/fila/itens/:itemId/abrir', ...guard, porta, rota('abrir', (req) => fila.abrir(req.params.id, req.params.itemId)));

router.post('/whatsapp/fila/itens/:itemId/enviada', ...guard, porta, rota('enviada', (req) => fila.marcarEnviada(req.params.id, req.params.itemId)));

router.get('/whatsapp/fila/textos', ...guard, porta, rota('textos', (req) => fila.lerTextos(req.params.id)));

router.put('/whatsapp/fila/textos', ...guard, porta, rota('salvar-textos', (req) => fila.salvarTextos(req.params.id, req.body)));

module.exports = router;
