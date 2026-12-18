// ============================================================
// AURA. — Mapa olfativo e preferencias (Perfumaria fase 4, migration 518)
//
// Montado em private.js sob /companies/:id/olfativo (requireAuth e
// requireCompanyAccess na origem). Regras em services/olfativo.js.
//
//   GET /produtos          fichas dos produtos que a loja ve (filtro e busca do Caixa)
//   GET /produtos/:pid     a ficha de um produto ({ ficha: null } sem ficha)
//   PUT /produtos/:pid     grava a ficha inteira (tudo vazio apaga)
//   GET /clientes/:cid     { preferencias, levou }
//   PUT /clientes/:cid     grava as preferencias inteiras (tudo vazio apaga)
//
// Acesso:
//   - ficha do produto: ler = quem ve o Estoque (inclusive "so consulta",
//     barrado na escrita pelo somenteLeituraEmConsulta do mount); escrever =
//     dono, admin ou membro que mexe no estoque (mesma regra dos Kits:
//     services/transferenciaDeEstoque.podeMexer).
//   - preferencias do cliente: quem entra na loja le e grava, como o PATCH de
//     clientes (o Caixa grava no balcao).
//
// Sem requirePlan (Essencial). A frente perfumaria e gate de tela no app; a
// API responde para qualquer loja.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const olfativo = require('../services/olfativo');
const { podeMexer } = require('../services/transferenciaDeEstoque');

function responderErro(res, err) {
  if (err instanceof olfativo.ErroOlfativo) return res.status(err.status).json(err.body);
  console.error('[olfativo] erro:', err && err.message);
  return res.status(500).json({ error: 'Não foi possível salvar agora. Tente de novo.', code: 'OLFATIVO_ERRO' });
}

const NEGADO = { error: 'Seu acesso não permite mexer no estoque.', code: 'OLFATIVO_SEM_PERMISSAO' };

async function podeEscreverNoEstoque(req) {
  if (!req.user) return false;
  if (req.user.role === 'admin' || req.companyRole === 'owner' || req.companyRole === 'admin') return true;
  const { rows } = await db.query(
    `SELECT (c.owner_id = $2) AS is_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE c.id = $1`,
    [req.params.id, req.user.id]
  );
  const r = rows[0];
  if (!r) return false;
  let permissions = r.permissions;
  if (typeof permissions === 'string') {
    try { permissions = JSON.parse(permissions); } catch (_) { permissions = null; }
  }
  return podeMexer({ isOwner: r.is_owner, roleLabel: r.role_label, permissions });
}

const userId = (req) => (req.user && req.user.id) || null;

// ─── ficha do produto ────────────────────────────────────────
router.get('/produtos', async (req, res) => {
  try {
    const produtos = await olfativo.listarFichas(db, req.params.id);
    return res.json({ produtos });
  } catch (err) {
    return responderErro(res, err);
  }
});

router.get('/produtos/:pid', async (req, res) => {
  try {
    const ficha = await olfativo.abrirFicha(db, { companyId: req.params.id, productId: req.params.pid });
    return res.json({ ficha });
  } catch (err) {
    return responderErro(res, err);
  }
});

router.put('/produtos/:pid', async (req, res) => {
  try {
    if (!(await podeEscreverNoEstoque(req))) return res.status(403).json(NEGADO);
    const ficha = olfativo.lerFicha(req.body);
    const gravada = await olfativo.gravarFicha(db, {
      companyId: req.params.id, productId: req.params.pid, ficha, userId: userId(req),
    });
    return res.json({ ficha: gravada });
  } catch (err) {
    return responderErro(res, err);
  }
});

// ─── preferencias do cliente ─────────────────────────────────
router.get('/clientes/:cid', async (req, res) => {
  try {
    const r = await olfativo.abrirPreferencias(db, { companyId: req.params.id, customerId: req.params.cid });
    return res.json(r);
  } catch (err) {
    return responderErro(res, err);
  }
});

router.put('/clientes/:cid', async (req, res) => {
  try {
    const preferencias = olfativo.lerPreferencias(req.body);
    const gravadas = await olfativo.gravarPreferencias(db, {
      companyId: req.params.id, customerId: req.params.cid, preferencias, userId: userId(req),
    });
    return res.json({ preferencias: gravadas });
  } catch (err) {
    return responderErro(res, err);
  }
});

module.exports = router;
