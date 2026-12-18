// ============================================================
// AURA. — Ficha da peca (Joias e semijoias fase 0, migration 520)
//
// Montado em private.js sob /companies/:id/joia (requireAuth e
// requireCompanyAccess na origem). Regras em services/joia.js.
//
//   GET /produtos/:pid     a ficha de um produto ({ ficha: null } sem ficha)
//   PUT /produtos/:pid     grava a ficha inteira ({ limpar: true } apaga)
//
// Acesso: ler = quem ve o Estoque (inclusive "so consulta", barrado na
// escrita pelo somenteLeituraEmConsulta do mount); escrever = dono, admin ou
// membro que mexe no estoque (mesma regra do mapa olfativo e dos Kits:
// services/transferenciaDeEstoque.podeMexer).
//
// Sem requirePlan (Essencial). A frente joias e gate de tela no app; a API
// responde para qualquer loja, como /olfativo. GET nunca grava.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const joia = require('../services/joia');
const { podeMexer } = require('../services/transferenciaDeEstoque');

function responderErro(res, err) {
  if (err instanceof joia.ErroJoia) return res.status(err.status).json(err.body);
  console.error('[joia] erro:', err && err.message);
  return res.status(500).json({ error: 'Não foi possível salvar agora. Tente de novo.', code: 'JOIA_ERRO' });
}

const NEGADO = { error: 'Seu acesso não permite mexer no estoque.', code: 'JOIA_SEM_PERMISSAO' };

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

router.get('/produtos/:pid', async (req, res) => {
  try {
    const ficha = await joia.abrirFicha(db, { companyId: req.params.id, productId: req.params.pid });
    return res.json({ ficha });
  } catch (err) {
    return responderErro(res, err);
  }
});

router.put('/produtos/:pid', async (req, res) => {
  try {
    if (!(await podeEscreverNoEstoque(req))) return res.status(403).json(NEGADO);
    const ficha = joia.lerFicha(req.body);
    const gravada = await joia.gravarFicha(db, {
      companyId: req.params.id, productId: req.params.pid, ficha, userId: userId(req),
    });
    return res.json({ ficha: gravada });
  } catch (err) {
    return responderErro(res, err);
  }
});

module.exports = router;
