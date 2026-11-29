// ============================================================
// AURA. — hubSocialDocumentos.js (E6)
// GET /hub/conversations/:convId/documentos — o que a gaveta pode mandar da cliente LIGADA à conversa:
// vendas (até 10, 180 dias) com o vale de cada uma, e o carnê. O envio é o POST /send do hubSocialRico
// (type: comprovante | carne | vale_troca). Montado dentro de hubSocial.js (herda requireAuth + company access).
// ============================================================
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const documentos = require('../services/hubDocumentos');

router.get('/conversations/:convId/documentos', async (req, res) => {
  try {
    res.json(await documentos.listar(req.params.id, req.params.convId));
  } catch (e) {
    if (e && e.code && e.status) return res.status(e.status).json({ error: e.message, code: e.code });
    if (documentos.isMissingSchema(e)) return res.status(409).json({ error: 'Hub ainda não disponível (migration pendente)' });
    console.error('[HUB] documentos error:', e && e.message);
    res.status(500).json({ error: 'Erro ao buscar os documentos' });
  }
});

module.exports = router;
