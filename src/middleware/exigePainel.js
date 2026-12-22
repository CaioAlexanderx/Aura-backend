// ============================================================
// AURA. — O Painel só para quem tem acesso a ele (22/12/2026)
//
// O interruptor "Painel" da Equipe (company_members.permissions.painel) só
// era respeitado pelo app: o servidor entregava os números do Painel a
// qualquer membro. Aqui a mesma regra de GET /auth/my-permissions vale para
// os dados: dono e staff passam; chave ausente ou permissions null = liberado;
// só painel: false fecha.
//
// Se a leitura da permissão falhar, nega (503): a trava protege faturamento.
// ============================================================
'use strict';

const db = require('../config/database');
const { parsePermissions, isOwnerRow, allows } = require('../routes/myPermissions');

const CODIGO = 'SEM_ACESSO_AO_PAINEL';
const MENSAGEM = 'Seu acesso não inclui o Painel.';

// Regra pura. `linha`: { is_company_owner, role_label, permissions }.
function podeVerPainel(linha) {
  if (!linha) return false;
  if (isOwnerRow(linha)) return true;
  return allows(parsePermissions(linha.permissions), 'painel');
}

function negarPainel(res) {
  return res.status(403).json({ error: MENSAGEM, code: CODIGO });
}

// Para /companies/:id/... , depois de requireCompanyAccess.
async function exigePainel(req, res, next) {
  if ((req.user && req.user.role === 'admin') || req.companyRole === 'owner') return next();
  const sql =
    `SELECT (c.owner_id = $2) AS is_company_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE c.id = $1
      LIMIT 1`;
  const params = [req.params.id, req.user.id];
  try {
    const { rows } = await (typeof db.queryRetry === 'function' ? db.queryRetry(sql, params) : db.query(sql, params));
    if (!podeVerPainel(rows[0])) return negarPainel(res);
  } catch (err) {
    console.error('[exigePainel] error:', err.message);
    return res.status(503).json({
      error: 'Instabilidade momentânea de conexão. Tente novamente.',
      code: 'DB_CONN_TRANSIENT',
    });
  }
  return next();
}

module.exports = { exigePainel, podeVerPainel, negarPainel, CODIGO };
