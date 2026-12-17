// ============================================================
// AURA. — Agenda das noites na loja on-line (publico, sem login)
// Adegas e Bares, fase 3 (migration 514, 16/12/2026).
//
// GET /storefront/:slug/noites → { noites: [{ data, hora, atracao, couvert }] }
//
// As proximas noites (de hoje, em Brasilia, ate +60 dias) nao canceladas e
// com publicar_na_loja. So data, hora, atracao e couvert: NUNCA o cache nem a
// observacao (sao da loja, nao do cliente).
//
// Mesmo padrao das rotas publicas de storefront.js: a loja e achada pelo slug
// de digital_channel_config publicada (senao 404 "Loja nao encontrada"); o
// CORS aberto de /api/v1/storefront vem do app.js. Loja sem plano Negocio (ou
// superior, lido do banco) responde a lista vazia: a vitrine so nao mostra a
// agenda. Sem a 514, lista vazia tambem.
//
// Montado em routes/index.js ANTES de storefront.js.
// ============================================================
'use strict';

const router = require('express').Router();
const db = require('../config/database');
const noites = require('../services/noites');

router.get('/:slug/noites', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').toLowerCase().trim();
    const { rows } = await db.query(
      `SELECT d.company_id, c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides
         FROM digital_channel_config d
         JOIN companies c ON c.id = d.company_id
        WHERE d.slug = $1 AND d.is_published = true`,
      [slug]
    );
    if (!rows.length) return res.status(404).json({ error: 'Loja nao encontrada' });
    // Cinco minutos de cache: a agenda muda quando a loja cadastra uma noite.
    res.setHeader('Cache-Control', 'public, max-age=300');
    if (!noites.planoTemNoites(rows[0].plan, rows[0].module_overrides)) return res.json({ noites: [] });
    const lista = await noites.listarNoites(db, rows[0].company_id, { soPublicas: true });
    res.json({ noites: lista.map(noites.noitePublicaOut) });
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return res.json({ noites: [] });
    console.error('[storefront] noites:', err && err.message);
    res.status(500).json({ error: 'Erro' });
  }
});

module.exports = router;
