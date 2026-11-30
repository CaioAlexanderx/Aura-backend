// ============================================================
// AURA. — hubSocialRico.js
// Mensagens ricas da conversa aberta (WhatsApp): catálogo, orçamentos
// do cliente e o envio de produto, orçamento, Pix e link da loja.
// Montado dentro de hubSocial.js (herda requireAuth + company access).
// Tudo grátis: só funciona com a conversa aberta (24 h).
// ============================================================
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const db = require('../config/database');
const envio = require('../services/hubWhatsappEnvio');
const waRespostas = require('../services/waRespostas');
const produtoGrade = require('../services/hubProdutoGrade');
const documentos = require('../services/hubDocumentos');
const orcamentos = require('../services/hubOrcamentos');
const { pedidoLiberado } = require('../services/pedidoBalcao');
const { condicionalLiberada } = require('../services/condicional');
const { camposDoProduto, colunasPromo, colunasPromoNulas, comColunasPromo } = require('../services/precoEfetivo');

function isMissingSchema(e) { return e && (e.code === '42P01' || e.code === '42703'); }

// Erro de regra vira resposta legível; o resto é 500 genérico.
async function responderErro(res, e, rotulo, companyId) {
  if (e && e.limiteRespostas) {
    // Contador de respostas (E1a): 409 com o estado do contador para o app trocar a tela na hora.
    return res.status(409).json({ error: e.message, code: e.code, respostas: await waRespostas.resumo(companyId) });
  }
  if (e && e.code && e.status) return res.status(e.status).json({ error: e.message, code: e.code });
  if (e && e.meta) {
    return res.status(502).json({ error: 'O WhatsApp recusou a mensagem. Tente de novo em instantes.', code: 'META_RECUSOU' });
  }
  if (isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
  console.error('[HUB] %s error:', rotulo, e && e.message);
  return res.status(500).json({ error: 'Erro ao enviar a mensagem' });
}

// ── GET /hub/catalogo?q= ─────────────────────────────────────
// Produtos da loja para o seletor da conversa (nome, preço e foto).
router.get('/catalogo', async (req, res) => {
  const cid = req.params.id;
  const q = String(req.query.q || '').trim().slice(0, 80);
  try {
    const { rows } = await comColunasPromo((comPromo) => db.query(
      `-- hub:catalogo
       SELECT id, name, price, image_url, ${comPromo ? colunasPromo() : colunasPromoNulas()}
         FROM products
        WHERE company_id = $1 AND COALESCE(is_active, true) = true
          AND ($2 = '' OR name ILIKE $3 OR sku ILIKE $3)
        ORDER BY (image_url IS NOT NULL AND image_url <> '') DESC, name ASC
        LIMIT 24`,
      [cid, q, `%${q}%`]
    ));
    res.json({
      products: rows.map((p) => ({
        id: p.id, name: p.name, price: camposDoProduto(p).preco_efetivo, image_url: p.image_url || null,
      })),
    });
  } catch (e) {
    if (isMissingSchema(e)) return res.json({ products: [] });
    console.error('[HUB] catalogo error:', e.message);
    res.status(500).json({ error: 'Erro ao buscar produtos' });
  }
});

// ── GET /hub/conversations/:convId/orcamentos ────────────────
// Orçamentos em aberto da cliente desta conversa (Personalizados, com ou sem
// link, e Materiais de construção), com o texto que ela recebe. Sem ?v=2 (app
// sem prévia): só Personalizados já enviado com link, como antes.
router.get('/conversations/:convId/orcamentos', async (req, res) => {
  try {
    res.json(await orcamentos.listar(req.params.id, req.params.convId, { previa: req.query.v === '2' }));
  } catch (e) {
    if (e && e.code && e.status) return res.status(e.status).json({ error: e.message, code: e.code });
    if (isMissingSchema(e)) return res.json({ cliente: false, quotes: [] });
    console.error('[HUB] orcamentos error:', e.message);
    res.status(500).json({ error: 'Erro ao buscar orçamentos' });
  }
});

// ── POST /hub/conversations/:convId/send ─────────────────────
// { type: 'produto'|'orcamento'|'pix'|'link_loja', product_id|quote_id+conferencia+complemento|amount }
router.post('/conversations/:convId/send', async (req, res) => {
  const { type, ...dados } = req.body || {};
  if (type === 'produto_grade') {
    try {
      const r = await produtoGrade.enviarProdutoGrade({
        companyId: req.params.id, conversationId: req.params.convId, userId: req.user && req.user.id, dados,
      });
      return res.json({ ok: true, wamid: r.wamid, respostas: r.respostas });
    } catch (e) {
      return responderErro(res, e, 'send produto_grade', req.params.id);
    }
  }
  if (documentos.TIPOS.includes(type)) {
    // E6: comprovante, carnê e vale_troca (imagem + legenda; 1 resposta do mês cada).
    try {
      const r = await documentos.enviar({
        companyId: req.params.id, conversationId: req.params.convId, userId: req.user && req.user.id, tipo: type, dados,
      });
      return res.json({ ok: true, wamid: r.wamid, respostas: r.respostas });
    } catch (e) {
      return responderErro(res, e, `send ${type}`, req.params.id);
    }
  }
  if (type === 'orcamento') {
    try {
      const r = await orcamentos.enviar({
        companyId: req.params.id, conversationId: req.params.convId, userId: req.user && req.user.id, dados,
      });
      return res.json({ ok: true, wamid: r.wamid, orcamento: r.orcamento, respostas: r.respostas });
    } catch (e) {
      return responderErro(res, e, 'send orcamento', req.params.id);
    }
  }
  if (!envio.TIPOS.includes(type)) {
    return res.status(400).json({ error: `type inválido (${[...envio.TIPOS, 'orcamento', 'produto_grade', ...documentos.TIPOS].join(', ')})` });
  }
  try {
    const r = await envio.enviarSessao({
      companyId: req.params.id, conversationId: req.params.convId,
      userId: req.user && req.user.id, tipo: type, dados,
    });
    res.json({ ok: true, wamid: r.wamid, respostas: r.respostas });
  } catch (e) {
    responderErro(res, e, 'send', req.params.id);
  }
});

// ── GET /hub/produtos/:productId/grade ───────────────────────
// Fotos, cores e tamanhos livres (sem quantidade) do produto, para o painel
// "mandar produto com fotos e tamanhos". Estoque da loja da conversa.
router.get('/produtos/:productId/grade', async (req, res) => {
  try {
    const grade = await produtoGrade.lerGrade(req.params.id, req.params.productId);
    if (!grade) return res.status(404).json({ error: 'Produto não encontrado', code: 'PRODUTO_NAO_ENCONTRADO' });
    res.json(grade);
  } catch (e) {
    if (isMissingSchema(e)) return res.status(409).json({ error: 'Produto ainda não disponível (migration pendente)' });
    console.error('[HUB] grade error:', e.message);
    res.status(500).json({ error: 'Erro ao ler o produto' });
  }
});

// ── POST /hub/conversations/:convId/reservar-pix ─────────────
// { message_id, quantity } (ou product_id + variant_id): reserva a peça
// (pedido do balcão, sem baixar estoque) e manda o Pix da loja.
router.post('/conversations/:convId/reservar-pix', async (req, res) => {
  try {
    const r = await produtoGrade.reservarEPix({
      companyId: req.params.id, conversationId: req.params.convId, userId: req.user && req.user.id,
      dados: req.body || {}, pedidoLiberado: pedidoLiberado(req), condicionalLiberada: condicionalLiberada(req),
    });
    res.json(r);
  } catch (e) {
    responderErro(res, e, 'reservar-pix', req.params.id);
  }
});

module.exports = router;
