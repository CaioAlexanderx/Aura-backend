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
//   GET /recomendar        "Parecido com" / "Pode gostar" e "Combina com a
//                          compra" do Caixa (fase 5; gate de plano proprio)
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
// API responde para qualquer loja. Excecao: GET /recomendar (fase 5) e do
// Negocio e da frente perfumaria, lidos do banco dentro da rota.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const olfativo = require('../services/olfativo');
const { podeMexer } = require('../services/transferenciaDeEstoque');
const recomendador = require('../services/recomendador');
const { getVisibleModules } = require('../services/modules');
const { lerConsulta } = require('../middleware/estoqueSoConsulta');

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

// ─── recomendador (Perfumaria fase 5, sem migration) ─────────
// GET /recomendar?produtos=<id,id>&cliente=<id>
//   { base, parecidos: [{ product_id, nome, pontos, motivo }],
//     junto: [{ product_id, nome, vezes, motivo }] }
// Sem preco e sem custo: o app mostra o preco do cadastro. Regra em
// services/recomendador.js. GET so le.
// GATE (lido do BANCO; o plano do JWT fica velho): modulo
// `recomendador_perfumaria` visivel (Negocio ou override) -> senao 403
// PLANO_SEM_RECOMENDADOR; frente perfumaria ou override true -> senao 403
// RECOMENDADOR_SO_PERFUMARIA. "Estoque so consulta": 403 ESTOQUE_SO_CONSULTA.
const MODULO_RECOMENDADOR = 'recomendador_perfumaria';
const TRANSITORIO = { error: 'Instabilidade momentânea de conexão. Tente novamente.', code: 'DB_CONN_TRANSIENT' };
const consultar = (sql, params) => (typeof db.queryRetry === 'function' ? db.queryRetry(sql, params) : db.query(sql, params));
const transitorio = (err) => !!(err && typeof db.isTransientConnError === 'function' && db.isTransientConnError(err));

function lerObjeto(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
  }
  return {};
}

router.get('/recomendar', async (req, res) => {
  const companyId = req.params.id;
  try {
    const { rows } = await consultar(
      `SELECT c.plan::text AS plan, to_jsonb(c)->'module_overrides' AS module_overrides, c.segment
         FROM companies c WHERE c.id = $1`,
      [companyId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Empresa não encontrada' });
    const overrides = lerObjeto(rows[0].module_overrides);
    if (!getVisibleModules(rows[0].plan || 'essencial', overrides).includes(MODULO_RECOMENDADOR)) {
      return res.status(403).json({
        error: 'O "Pode gostar" do Caixa faz parte do plano Negócio.',
        code: 'PLANO_SEM_RECOMENDADOR',
      });
    }
    const naFrente = overrides[MODULO_RECOMENDADOR] === true || rows[0].segment === 'perfumaria';
    if (!naFrente) {
      return res.status(403).json({
        error: 'O "Pode gostar" do Caixa é da frente Perfumaria.',
        code: 'RECOMENDADOR_SO_PERFUMARIA',
      });
    }

    // "Estoque so consulta" nao usa: "vezes" e volume de venda (como o painel).
    const consulta = await lerConsulta(req);
    if (consulta.ativo) {
      return res.status(403).json({ error: 'Este acesso é só para consultar o estoque.', code: 'ESTOQUE_SO_CONSULTA' });
    }

    const carrinho = recomendador.lerCarrinho(req.query.produtos);
    const clienteId = req.query.cliente ? String(req.query.cliente) : null;
    if (!carrinho.length && !clienteId) {
      res.set('Cache-Control', 'no-store');
      return res.json({ base: null, parecidos: [], junto: [] });
    }
    const cliente = clienteId
      ? await olfativo.abrirPreferencias(db, { companyId, customerId: clienteId })
      : null;
    const out = await recomendador.recomendarDoBanco(consultar, { companyId, carrinho, cliente });
    res.set('Cache-Control', 'no-store');
    return res.json(out);
  } catch (err) {
    if (err instanceof olfativo.ErroOlfativo) return res.status(err.status).json(err.body);
    if (err && err.code === '42P01') {
      return res.status(503).json({ error: 'Esta função ainda está sendo instalada. Tente de novo em alguns minutos.', code: 'OLFATIVO_INDISPONIVEL' });
    }
    if (transitorio(err)) return res.status(503).json(TRANSITORIO);
    console.error('[olfativo/recomendar] erro:', err && err.message);
    return res.status(500).json({ error: 'Não deu para montar as sugestões agora.', code: 'RECOMENDADOR_ERRO' });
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
