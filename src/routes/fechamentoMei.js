// ============================================================
// AURA. — GET /companies/:id/mei/fechamento?ano=AAAA (F1-5, 22/12/2026)
//
// Fechamento do mês do MEI: mês a mês do ano, com nota fiscal e sem nota
// (services/fechamentoMei.js). Uma empresa por vez (multi-CNPJ: o app chama
// pela loja selecionada; "Todas as lojas" não chama). Acesso: o mesmo das
// outras rotas da empresa (requireAuth + requireCompanyAccess no
// private.js), como GET /obligations/mei. Só leitura.
// Fora do MEI: 200 com { e_mei: false } e nenhum número.
// ============================================================
'use strict';

const express = require('express');
const router = express.Router({ mergeParams: true });
const { fechamentoMei } = require('../services/fechamentoMei');

router.get('/', async (req, res) => {
  try {
    const data = await fechamentoMei(req.params.id, { ano: req.query.ano });
    if (!data) return res.status(404).json({ error: 'Empresa não encontrada' });
    res.json(data);
  } catch (err) {
    if (err && err.statusCode === 400) return res.status(400).json({ error: err.message });
    console.error('Erro em GET /mei/fechamento:', err && err.message);
    res.status(500).json({ error: 'Erro ao calcular o fechamento do mês' });
  }
});

module.exports = router;
