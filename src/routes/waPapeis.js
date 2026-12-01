// ============================================================
// AURA — WhatsApp: PAPEIS DA LOJA com QR (E5, 29/11/2026). Montado em /companies/:id. Contrato: contrato-e4-e5.md.
//
//   GET /whatsapp/papeis -> { cupom:{ligado,sai,motivo,texto,texto_padrao,personalizado}, carne:{...},
//                             cartaz:{disponivel,motivo,url,telefone,loja,cor,crediario} }
//   PUT /whatsapp/papeis { cupom?:bool, carne?:bool, texto_cupom?:string|null, texto_carne?:string|null } -> o mesmo corpo
//     do GET. Grava so o que veio; null restaura o texto padrao; texto invalido = 422 TEXTO_INVALIDO com `campo`.
//   Os papeis nascem DESLIGADOS (sem linha = desligado, migration 487).
//
// Mesmos guards da E4: login + acesso a loja; dojo 403 RESPOSTAS_INDISPONIVEL; sem WhatsApp no plano 403; schema 409.
// O QR em si e impresso pelo servidor (routes/print.js, ?wa_qr=1): aqui so os interruptores e o cartaz.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const { requireAuth, requireCompanyAccess } = require('../middleware/auth');
const respostas = require('../services/waRespostasAura');
const papeis = require('../services/waQrPapeis');
const trava = require('../services/waRespostasAuraTrava');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const guard = [requireAuth, requireCompanyAccess({})];

function responderErro(res, e, rotulo) {
  if (e instanceof respostas.ErroRespostas || e instanceof papeis.ErroPapeis) return res.status(e.status).json(e.campo ? { error: e.message, code: e.code, campo: e.campo } : { error: e.message, code: e.code });
  if (e && (e.code === '42P01' || e.code === '42703')) {
    return res.status(409).json({ error: 'Esta função ainda está sendo preparada.', code: 'SCHEMA_PENDENTE' });
  }
  console.error(`[waPapeis] ${rotulo}:`, e && e.message);
  return res.status(500).json({ error: 'Não foi possível concluir agora.', code: 'ERRO_INTERNO' });
}

const porta = async (req, res, next) => {
  if (!UUID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Loja não encontrada.', code: 'EMPRESA_NAO_ENCONTRADA' });
  try { await respostas.exigirRespostas(req.params.id); return next(); } catch (e) { return responderErro(res, e, 'porta'); }
};

router.get('/whatsapp/papeis', ...guard, porta, async (req, res) => {
  try { return res.json(await papeis.estado(req.params.id)); } catch (e) { return responderErro(res, e, 'ler'); }
});

// E10: trava desligada = cupom/carne nao existem (PUT 404, nada gravado); o cartaz segue no GET
const travada = (req, res, next) => (trava.ligada() ? next() : res.status(404).json({ error: 'Esta função não está disponível.', code: trava.CODIGO_404 }));

router.put('/whatsapp/papeis', ...guard, travada, porta, async (req, res) => {
  try { return res.json(await papeis.salvar(req.params.id, req.body)); } catch (e) { return responderErro(res, e, 'salvar'); }
});

module.exports = router;
