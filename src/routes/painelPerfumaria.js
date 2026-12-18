// ============================================================
// AURA. — Painel da perfumaria (Perfumaria fase 6, 18/12/2026)
//
// Montado em /companies/:id/perfumaria (requireAuth + requireCompanyAccess
// do private.js). Contas: src/services/painelPerfumaria.js.
//
// GET /companies/:id/perfumaria/painel?periodo=mes|30|90|365&escopo=loja|grupo
//
// GATE (lido do BANCO; o plano do JWT fica velho):
//   - módulo `painel_perfumaria` visível (plano Negócio ou superior, ou
//     override por empresa — services/modules.js): senão 403
//     PLANO_SEM_PAINEL_PERFUMARIA;
//   - frente perfumaria (companies.segment) ou override true do módulo:
//     senão 403 PAINEL_SO_PERFUMARIA.
// QUEM VÊ:
//   - "estoque só consulta": 403 ESTOQUE_SO_CONSULTA;
//   - membro com a permissão Painel desligada (permissions.painel === false):
//     403 SEM_ACESSO_AO_PAINEL (Painel ausente conta como ligado, igual ao app);
//   - quem não vê custo (podeVerCusto): margem e valores a custo em null.
// GRUPO: ?escopo=grupo, ou consolidated_view no token (?escopo=loja vale mais),
// soma as lojas do grupo de :id que a pessoa alcança (a regra do relatório de
// Produtos, lojasDoConsolidado) e onde o painel vale (perfumaria ou override).
// Se em alguma delas a pessoa não vê custo, o custo some de tudo.
// Nada é gravado, salvo o acerto de lotes que a tela Validades já faz.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const { getVisibleModules } = require('../services/modules');
const { ehSoConsulta, podeVerCusto } = require('../middleware/estoqueSoConsulta');
const { lojasDoConsolidado } = require('./relatorioProdutos');
const painel = require('../services/painelPerfumaria');

const MODULO = 'painel_perfumaria';

function lerPermissoes(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch (_) { return null; }
}
function lerObjeto(raw) {
  const o = lerPermissoes(raw);
  return o && typeof o === 'object' ? o : {};
}

// Dono, admin e staff veem tudo; membro: uma consulta.
async function lerAcesso(req) {
  if (!req.user || req.user.role === 'admin' || req.companyRole === 'owner' || req.companyRole === 'admin') {
    return { ver: true, veCusto: true };
  }
  const { rows } = await db.query(
    `SELECT (c.owner_id = $2) AS is_owner, cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE c.id = $1
      LIMIT 1`,
    [req.params.id, req.user.id]
  );
  const r = rows[0];
  if (!r) return { ver: false, motivo: 'painel' };
  const quem = { isOwner: r.is_owner, roleLabel: r.role_label, permissions: lerPermissoes(r.permissions) };
  if (ehSoConsulta(quem)) return { ver: false, motivo: 'consulta' };
  const dono = quem.isOwner === true || quem.roleLabel === 'owner' || quem.roleLabel === 'admin';
  if (!dono && quem.permissions && quem.permissions.painel === false) return { ver: false, motivo: 'painel' };
  return { ver: true, veCusto: podeVerCusto(quem) };
}

router.get('/painel', async (req, res) => {
  const companyId = req.params.id;
  let periodo;
  try {
    periodo = painel.lerPeriodo(req.query.periodo);
    const escopo = req.query.escopo;
    if (escopo !== undefined && !['loja', 'grupo'].includes(String(escopo))) {
      return res.status(400).json({ error: 'escopo deve ser loja ou grupo', code: 'PAINEL_PARAMETRO' });
    }
  } catch (e) {
    if (e instanceof painel.ErroDoPainel) return res.status(e.status).json(e.body);
    throw e;
  }

  try {
    const { rows } = await db.query(
      `SELECT c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides, c.segment
         FROM companies c WHERE c.id = $1`,
      [companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Empresa não encontrada' });
    const overrides = lerObjeto(rows[0].module_overrides);
    if (!getVisibleModules(rows[0].plan || 'essencial', overrides).includes(MODULO)) {
      return res.status(403).json({
        error: 'O painel da perfumaria faz parte do plano Negócio.',
        code: 'PLANO_SEM_PAINEL_PERFUMARIA',
      });
    }
    if (!painel.painelNaFrente(rows[0].segment, overrides)) {
      return res.status(403).json({
        error: 'O painel da perfumaria é da frente Perfumaria.',
        code: 'PAINEL_SO_PERFUMARIA',
      });
    }

    const acesso = await lerAcesso(req);
    if (!acesso.ver) {
      return acesso.motivo === 'consulta'
        ? res.status(403).json({ error: 'Este acesso é só para consultar o estoque.', code: 'ESTOQUE_SO_CONSULTA' })
        : res.status(403).json({ error: 'Você não tem acesso ao Painel desta loja.', code: 'SEM_ACESSO_AO_PAINEL' });
    }

    const escopo = req.query.escopo;
    const consolidado = escopo === 'grupo' || (escopo !== 'loja' && req.user?.consolidated_view === true);
    let lojas = [companyId];
    let veCusto = acesso.veCusto;
    if (consolidado) {
      const grupo = await lojasDoConsolidado(companyId, req.user);
      const outras = grupo.lojas.filter((id) => String(id) !== String(companyId));
      if (outras.length) {
        const { rows: cs } = await db.query(
          `SELECT c.id, c.segment, to_jsonb(c)->'module_overrides' AS module_overrides
             FROM companies c WHERE c.id = ANY($1::uuid[])`,
          [outras]
        );
        lojas = [companyId, ...cs.filter((c) => painel.painelNaFrente(c.segment, lerObjeto(c.module_overrides))).map((c) => c.id)];
      }
      if (grupo.semCusto) veCusto = false;
    }

    const out = await painel.montarDoBanco({ companyId, lojas, periodo, podeVerCusto: veCusto });
    res.set('Cache-Control', 'no-store');
    return res.json(out);
  } catch (err) {
    if (err instanceof painel.ErroDoPainel) return res.status(err.status).json(err.body);
    console.error('[perfumaria/painel] error:', err.message);
    return res.status(500).json({ error: 'Não conseguimos montar o painel agora. Tente de novo em instantes.' });
  }
});

module.exports = router;
