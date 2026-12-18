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
// soma as lojas ativas do grupo de :id em que, CADA UMA, a pessoa passaria
// pelas mesmas regras de :id: dona/staff ou membro ativo (sem vínculo fica
// fora), não "só consulta", Painel não desligado, módulo visível no plano e
// overrides DAQUELA loja e frente perfumaria (ou override). Se em alguma
// delas a pessoa não vê custo, o custo some de tudo.
// Nada é gravado (GET só lê; os lotes são acertados em memória).
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const { getVisibleModules } = require('../services/modules');
const { ehSoConsulta, podeVerCusto } = require('../middleware/estoqueSoConsulta');
const painel = require('../services/painelPerfumaria');

const MODULO = 'painel_perfumaria';
const GRUPO = (a) => `COALESCE(NULLIF(${a}.billing_owner_company_id, ${a}.id), ${a}.id)`;
const TRANSITORIO = { error: 'Instabilidade momentânea de conexão. Tente novamente.', code: 'DB_CONN_TRANSIENT' };

const consultar = (sql, params) => (typeof db.queryRetry === 'function' ? db.queryRetry(sql, params) : db.query(sql, params));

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
  const { rows } = await consultar(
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
  const a = acessoDoMembro(quem);
  if (!a) return { ver: false, motivo: 'painel' };
  return { ver: true, veCusto: a.veCusto };
}

// O que a pessoa pode no painel de UMA loja (membro): null = fica fora.
function acessoDoMembro(quem) {
  if (ehSoConsulta(quem)) return null;
  const dono = quem.isOwner === true || quem.roleLabel === 'owner' || quem.roleLabel === 'admin';
  if (!dono && quem.permissions && quem.permissions.painel === false) return null;
  return { veCusto: podeVerCusto(quem) };
}

// Lojas do grupo de :id que entram no painel consolidado (ver o cabeçalho).
async function lojasDoPainel(companyId, user) {
  const staff = user.role === 'admin';
  const { rows } = await consultar(
    `SELECT DISTINCT ON (c.id)
            c.id, c.plan::text AS plan, c.segment,
            to_jsonb(c)->'module_overrides' AS module_overrides,
            (c.owner_id = $2) AS is_owner,
            cm.user_id IS NOT NULL AS membro,
            cm.role_label, cm.permissions
       FROM companies c
       LEFT JOIN company_members cm
         ON cm.company_id = c.id AND cm.user_id = $2
        AND cm.status = 'active' AND cm.is_active = true
      WHERE ${GRUPO('c')} = (SELECT ${GRUPO('r')} FROM companies r WHERE r.id = $1)
        AND c.is_active = true
        AND c.id <> $1
      ORDER BY c.id, (c.owner_id = $2) DESC`,
    [companyId, user.id]
  );
  const lojas = [];
  let semCusto = false;
  for (const r of rows) {
    const overrides = lerObjeto(r.module_overrides);
    if (!getVisibleModules(r.plan || 'essencial', overrides).includes(MODULO)) continue;
    if (!painel.painelNaFrente(r.segment, overrides)) continue;
    if (staff || r.is_owner) { lojas.push(r.id); continue; }
    if (!r.membro) continue;
    const a = acessoDoMembro({ isOwner: r.is_owner, roleLabel: r.role_label, permissions: lerPermissoes(r.permissions) });
    if (!a) continue;
    if (!a.veCusto) semCusto = true;
    lojas.push(r.id);
  }
  return { lojas, semCusto };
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

    let acesso;
    try {
      acesso = await lerAcesso(req);
    } catch (err) {
      console.error('[perfumaria/painel] permissao:', err.message);
      return res.status(503).json(TRANSITORIO);
    }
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
      let grupo;
      try {
        grupo = await lojasDoPainel(companyId, req.user);
      } catch (err) {
        console.error('[perfumaria/painel] lojas do grupo:', err.message);
        return res.status(503).json(TRANSITORIO);
      }
      lojas = [companyId, ...grupo.lojas];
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
