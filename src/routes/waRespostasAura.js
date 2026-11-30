// ============================================================
// AURA — WhatsApp: RESPOSTAS DA AURA, configuracao (E4, 29/11/2026)
// Montado em /companies/:id. Contrato: contrato-e4-e5.md.
//
//   GET /whatsapp/respostas-aura  -> { opcoes: { parcelas, pix, comprovante, horario } }  (cada uma { ligada, disponivel, motivo };
//                                    horario ainda traz `detalhe`: o texto exato que a cliente vai ler)
//   PUT /whatsapp/respostas-aura  { parcelas?, pix?, comprovante?, horario? } -> o mesmo corpo do GET
//
// Nascem desligadas. Ligar o que nao esta disponivel (Pix sem chave, horario sem cadastro) = 422.
// Mesmo guard do hub (login + acesso a loja). Dojo/federacao: 403 RESPOSTAS_INDISPONIVEL; sem WhatsApp no plano: 403
// WHATSAPP_INDISPONIVEL; migration pendente: 409 SCHEMA_PENDENTE.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const { requireAuth, requireCompanyAccess } = require('../middleware/auth');
const respostas = require('../services/waRespostasAura');
const trava = require('../services/waRespostasAuraTrava');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const guard = [requireAuth, requireCompanyAccess({})];

function responderErro(res, e, rotulo) {
  if (e instanceof respostas.ErroRespostas) return res.status(e.status).json({ error: e.message, code: e.code });
  if (e && (e.code === '42P01' || e.code === '42703')) {
    return res.status(409).json({ error: 'Esta função ainda está sendo preparada.', code: 'SCHEMA_PENDENTE' });
  }
  console.error(`[waRespostasAura] ${rotulo}:`, e && e.message);
  return res.status(500).json({ error: 'Não foi possível concluir agora.', code: 'ERRO_INTERNO' });
}

// E10: trava desligada = a funcao nao existe (o app esconde a aba no 404)
const travada = (req, res, next) => (trava.ligada() ? next() : res.status(404).json({ error: 'Esta função não está disponível.', code: trava.CODIGO_404 }));

const porta = async (req, res, next) => {
  if (!UUID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Loja não encontrada.', code: 'EMPRESA_NAO_ENCONTRADA' });
  try { await respostas.exigirRespostas(req.params.id); return next(); } catch (e) { return responderErro(res, e, 'porta'); }
};

router.get('/whatsapp/respostas-aura', ...guard, travada, porta, async (req, res) => {
  try { return res.json(await respostas.estado(req.params.id)); } catch (e) { return responderErro(res, e, 'ler'); }
});

router.put('/whatsapp/respostas-aura', ...guard, travada, porta, async (req, res) => {
  try { return res.json(await respostas.salvar(req.params.id, req.body)); } catch (e) { return responderErro(res, e, 'salvar'); }
});

module.exports = router;
