// ============================================================
// AURA. — App da Aura no ChatGPT: rotas do app (07/12/2026)
//
// Dentro de /api/v1, com o JWT normal de quem está logado:
//   GET    /oauth/pedidos/:id           o que a tela de autorização mostra
//   POST   /oauth/pedidos/:id/aprovar   { escopo: "<company_id>" | "todas" } -> { redirect }
//   POST   /oauth/pedidos/:id/negar     -> { redirect } (error=access_denied)
//   GET    /conexoes-ia                 { conexoes }: as minhas; a dona vê também as da equipe
//   DELETE /conexoes-ia/:id             revoga (access e refresh morrem na hora)
//
// Quem pode conectar e o que pode ler: services/mcp/acesso.js (conferido do
// banco, nunca do JWT).
// ============================================================
'use strict';

const express = require('express');
const db = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const oauth = require('../services/mcp/oauth');
const acesso = require('../services/mcp/acesso');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function expirado(pedido) {
  return new Date(pedido.expira_em).getTime() <= Date.now();
}

// Pedido vencido (10 min) ou já decidido: 410 { expirado: true }.
function respostaExpirado(res) {
  res.set('Cache-Control', 'no-store');
  return res.status(410).json({
    expirado: true,
    error: 'Este pedido expirou. Volte ao ChatGPT e toque em Conectar de novo.',
    code: 'PEDIDO_EXPIRADO',
  });
}

function falhou(res, err, onde) {
  console.error(`[conexoes-ia/${onde}]`, err && err.message);
  return res.status(500).json({ error: 'Não conseguimos concluir agora. Tente de novo em instantes.' });
}

// ── pedidos de autorização ──────────────────────────────────────
const pedidos = express.Router();
pedidos.use(requireAuth);

async function carregar(req, res) {
  const pedido = await oauth.buscarPedido(req.params.id);
  if (!pedido) {
    res.status(404).json({ error: 'Este pedido de conexão não existe. Volte ao ChatGPT e toque em Conectar de novo.', code: 'PEDIDO_NAO_ENCONTRADO' });
    return null;
  }
  return pedido;
}

pedidos.get('/pedidos/:id', async (req, res) => {
  try {
    const pedido = await carregar(req, res);
    if (!pedido) return undefined;
    if (expirado(pedido) || pedido.situacao !== 'pendente') return respostaExpirado(res);
    const avaliacao = await acesso.avaliarUsuario(req.user.id);
    const resumo = acesso.resumoParaConsentimento(avaliacao);
    res.set('Cache-Control', 'no-store');
    return res.json({
      cliente: pedido.cliente,
      itens: resumo.capacidades.itens,
      lojas: resumo.aptas.map((e) => ({ id: e.id, nome: e.nome })),
      pode_consolidado: resumo.pode_consolidado,
      loja_fixa: resumo.loja_fixa,
      bloqueio: resumo.bloqueio,
      expirado: false,
    });
  } catch (err) {
    return falhou(res, err, 'pedido');
  }
});

pedidos.post('/pedidos/:id/aprovar', async (req, res) => {
  try {
    const pedido = await carregar(req, res);
    if (!pedido) return undefined;
    if (expirado(pedido) || pedido.situacao !== 'pendente') return respostaExpirado(res);
    const avaliacao = await acesso.avaliarUsuario(req.user.id);
    const resumo = acesso.resumoParaConsentimento(avaliacao);
    if (resumo.bloqueio) {
      return res.status(403).json({ error: resumo.bloqueio.mensagem, code: 'CONTA_BLOQUEADA', bloqueio: resumo.bloqueio });
    }
    const escopoPedido = req.body && req.body.escopo;
    let escopo;
    try {
      escopo = acesso.escolherEscopo(resumo, escopoPedido);
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
      throw err;
    }
    const ganhou = await oauth.decidirPedido(pedido, 'aprovado', req.user.id);
    if (!ganhou) return respostaExpirado(res);
    const code = await oauth.emitirCodigo(pedido, { userId: req.user.id, ...escopo });
    res.set('Cache-Control', 'no-store');
    return res.json({ redirect: oauth.urlDeRetorno(pedido, { code }) });
  } catch (err) {
    return falhou(res, err, 'aprovar');
  }
});

pedidos.post('/pedidos/:id/negar', async (req, res) => {
  try {
    const pedido = await carregar(req, res);
    if (!pedido) return undefined;
    // Negar sempre leva de volta ao ChatGPT, mesmo com o pedido vencido.
    if (pedido.situacao === 'pendente') await oauth.decidirPedido(pedido, 'negado', req.user.id);
    res.set('Cache-Control', 'no-store');
    return res.json({ redirect: oauth.urlDeRetorno(pedido, { error: 'access_denied' }) });
  } catch (err) {
    return falhou(res, err, 'negar');
  }
});

// ── conexões com IA ─────────────────────────────────────────────
const conexoes = express.Router();
conexoes.use(requireAuth);

const SQL_CONEXOES = `
  SELECT x.id, x.cliente, x.user_id, x.company_id, x.todas, x.criada_em, x.ultimo_uso_em,
         u.full_name AS quem, COALESCE(c.trade_name, c.legal_name) AS loja
    FROM mcp_conexoes x
    JOIN users u ON u.id = x.user_id
    LEFT JOIN companies c ON c.id = x.company_id
   WHERE x.revogada_em IS NULL
     AND (x.user_id = $1
          OR x.company_id IN (SELECT id FROM companies WHERE owner_id = $1 AND is_active = true))
   ORDER BY x.criada_em DESC`;

// Papel na loja: owner, admin ou o role_label do membro; em "todas", owner
// só quando é dona de todas. Sem acesso hoje: null.
function papelNoEscopo(empresas) {
  if (!empresas.length) return null;
  if (empresas.every((e) => e.is_owner)) return 'owner';
  if (empresas.length > 1) return null;
  return empresas[0].role_label || null;
}

conexoes.get('/', async (req, res) => {
  try {
    const { rows } = await db.query(SQL_CONEXOES, [req.user.id]);
    const avaliacoes = new Map();
    const lista = [];
    for (const r of rows) {
      if (!avaliacoes.has(r.user_id)) avaliacoes.set(r.user_id, await acesso.avaliarUsuario(r.user_id));
      const av = avaliacoes.get(r.user_id);
      const doEscopo = r.todas ? av.empresas : av.empresas.filter((e) => e.id === r.company_id);
      const itensFora = acesso.capacidadesDoEscopo(doEscopo).itens.filter((i) => !i.liberado).map((i) => i.chave);
      const eu = r.user_id === req.user.id;
      lista.push({
        id: r.id,
        cliente: r.cliente,
        quem: { nome: r.quem || null, papel: papelNoEscopo(doEscopo) },
        eu,
        da_equipe: !eu,
        escopo: r.todas ? { id: null, nome: 'Todas as lojas' } : { id: r.company_id, nome: r.loja || 'Loja' },
        criada_em: r.criada_em,
        ultimo_uso_em: r.ultimo_uso_em || null,
        itens_fora: itensFora,
      });
    }
    res.set('Cache-Control', 'no-store');
    return res.json({ conexoes: lista });
  } catch (err) {
    if (err && err.code === '42P01') return res.json({ conexoes: [] });
    return falhou(res, err, 'lista');
  }
});

conexoes.delete('/:id', async (req, res) => {
  try {
    if (!UUID_RE.test(String(req.params.id || ''))) return res.status(404).json({ error: 'Conexão não encontrada.' });
    const { rows } = await db.query(
      `SELECT x.id FROM mcp_conexoes x
        WHERE x.id = $1 AND x.revogada_em IS NULL
          AND (x.user_id = $2
               OR x.company_id IN (SELECT id FROM companies WHERE owner_id = $2 AND is_active = true))`,
      [req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Conexão não encontrada.' });
    await oauth.revogarConexao(rows[0].id, 'revogado_na_aura', req.user.id);
    return res.json({ ok: true });
  } catch (err) {
    return falhou(res, err, 'revogar');
  }
});

module.exports = { pedidosRouter: pedidos, conexoesRouter: conexoes };
