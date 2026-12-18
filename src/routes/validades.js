// ============================================================
// AURA. — Validades (Perfumaria fase 1, migration 516, 18/12/2026)
//
// Regras do lote: src/services/lotes.js.
//
// companyRouter, montado em /companies/:id/validades (requireAuth +
// requireCompanyAccess do private.js):
//   GET  /?dias=60             tela Validades da loja
//   GET  /caixa                lista do Caixa (produto com lote vencido)
//   POST /:loteId/baixa        "Tirar do estoque" um lote, com motivo
//
// meRouter, montado em /me (visao "Todas as lojas"):
//   GET  /validades?dias=60    mesmo shape, com `loja` em cada lote
//
// ACESSO (mesmas chaves do Estoque, como a conferencia):
//   - VER a tela: quem mexe no estoque (transferenciaDeEstoque.podeMexer) ou
//     quem e "estoque so consulta" (estoque_consulta);
//   - BAIXA: so quem mexe no estoque (consulta leva 403);
//   - /caixa: qualquer um que entra na loja (e o Caixa que le);
//   - /me/validades: as lojas onde o usuario ve o Estoque
//     (estoquePorLoja.lojasDoUsuario, a regra de /me/estoque/por-loja).
// Nada aqui devolve custo nem preco.
//
// PLANO: sem requirePlan, como as outras rotas de estoque (o controle e uma
// chave de pdv_settings, nao um modulo pago).
// ============================================================
'use strict';

const express = require('express');
const db = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const lotes = require('../services/lotes');
const { podeMexer } = require('../services/transferenciaDeEstoque');
const { ehSoConsulta } = require('../middleware/estoqueSoConsulta');
const { lojasDoUsuario } = require('../services/estoquePorLoja');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NEGADO = { error: 'Você não tem acesso ao Estoque desta loja.', code: 'SEM_ACESSO_AO_ESTOQUE' };
const SO_CONSULTA = { error: 'Este acesso é só para consultar o estoque.', code: 'ESTOQUE_SO_CONSULTA' };
const SCHEMA_PENDENTE = { error: 'Recurso ainda não disponível. Tente de novo em alguns minutos.', code: 'SCHEMA_PENDENTE' };

function falhaDeSchema(err) {
  return err && (err.code === '42P01' || err.code === '42703');
}

function lerPermissoes(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

const TOTAL = { ver: true, editar: true };

// Uma consulta, so para membro (dono, admin e staff nao chegam a ela).
async function lerAcesso(req) {
  if (req.acessoValidades) return req.acessoValidades;
  if (!req.user || req.user.role === 'admin' || req.companyRole === 'owner' || req.companyRole === 'admin') {
    req.acessoValidades = TOTAL;
    return TOTAL;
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
  const quem = r ? { isOwner: r.is_owner, roleLabel: r.role_label, permissions: lerPermissoes(r.permissions) } : null;
  const editar = !!quem && podeMexer(quem);
  req.acessoValidades = { ver: editar || (!!quem && ehSoConsulta(quem)), editar };
  return req.acessoValidades;
}

// ─── /companies/:id/validades ────────────────────────────────
const companyRouter = express.Router({ mergeParams: true });

// Lista do Caixa: antes do GET / e sem a trava de Estoque.
companyRouter.get('/caixa', async (req, res) => {
  const companyId = req.params.id;
  try {
    const cfg = await lotes.configDaLoja(db, companyId);
    if (!cfg) return res.status(404).json({ error: 'Empresa não encontrada' });
    // Controle desligado: nenhuma leitura de lote.
    const itens = cfg.controle ? await lotes.itensDoCaixa(db, { companyId }) : [];
    res.json({ controle: cfg.controle, vencido_no_caixa: cfg.vencido_no_caixa, itens });
  } catch (err) {
    if (falhaDeSchema(err)) return res.status(503).json(SCHEMA_PENDENTE);
    console.error('[validades] caixa:', err.message);
    res.status(500).json({ error: 'Erro ao carregar as validades do Caixa' });
  }
});

companyRouter.get('/', async (req, res) => {
  const companyId = req.params.id;
  try {
    const acesso = await lerAcesso(req);
    if (!acesso.ver) return res.status(403).json(NEGADO);
    const cfg = await lotes.configDaLoja(db, companyId);
    if (!cfg) return res.status(404).json({ error: 'Empresa não encontrada' });
    const { resumo, lotes: lista } = await lotes.listarDaLoja(db, { companyId, dias: lotes.lerDias(req.query.dias) });
    res.json({ controle: cfg.controle, vencido_no_caixa: cfg.vencido_no_caixa, resumo, lotes: lista });
  } catch (err) {
    if (falhaDeSchema(err)) return res.status(503).json(SCHEMA_PENDENTE);
    console.error('[validades] lista:', err.message);
    res.status(500).json({ error: 'Erro ao carregar as validades' });
  }
});

companyRouter.post('/:loteId/baixa', async (req, res) => {
  const companyId = req.params.id;
  const { loteId } = req.params;
  let pedido;
  try {
    pedido = lotes.lerBaixa(req.body);
  } catch (e) {
    if (e instanceof lotes.ErroDeLote) return res.status(e.status).json(e.body);
    throw e;
  }
  let client = null;
  try {
    const acesso = await lerAcesso(req);
    if (!acesso.editar) return res.status(403).json(acesso.ver ? SO_CONSULTA : NEGADO);
    if (!UUID.test(String(loteId))) return res.status(404).json({ error: 'Lote não encontrado.', code: 'LOTE_NAO_ENCONTRADO' });
    client = await db.connect();
    await client.query('BEGIN');
    const lote = await lotes.darBaixa(client, { companyId, loteId, ...pedido });
    await client.query('COMMIT');
    res.json({ lote });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    if (err instanceof lotes.ErroDeLote) return res.status(err.status).json(err.body);
    if (falhaDeSchema(err)) return res.status(503).json(SCHEMA_PENDENTE);
    console.error('[validades] baixa:', err.message);
    res.status(500).json({ error: 'Erro ao tirar o lote do estoque' });
  } finally {
    if (client) client.release();
  }
});

// ─── /me/validades ───────────────────────────────────────────
const meRouter = express.Router();
meRouter.use(requireAuth);

meRouter.get('/validades', async (req, res) => {
  try {
    const lojas = await lojasDoUsuario(req.user.id);
    const ids = lojas.map((l) => l.id);
    const { rows: cfgs } = ids.length
      ? await db.query('SELECT id, pdv_settings, segment FROM companies WHERE id = ANY($1::uuid[])', [ids])
      : { rows: [] };
    const porLoja = new Map(cfgs.map((c) => [String(c.id).toLowerCase(), lotes.lerConfig(c.pdv_settings, c.segment)]));
    const lojasOut = lojas.map((l) => {
      const c = porLoja.get(String(l.id).toLowerCase()) || lotes.lerConfig(null, null);
      return { id: l.id, nome: l.nome, controle: c.controle, vencido_no_caixa: c.vencido_no_caixa };
    });
    const { resumo, lotes: lista } = await lotes.listarDoGrupo(db, { lojas, dias: lotes.lerDias(req.query.dias) });
    const ligadas = lojasOut.filter((l) => l.controle);
    res.json({
      // Ligado em alguma loja; 'trava' se alguma loja ligada trava.
      controle: ligadas.length > 0,
      vencido_no_caixa: ligadas.some((l) => l.vencido_no_caixa === 'trava') ? 'trava' : 'avisa',
      lojas: lojasOut,
      resumo,
      lotes: lista,
    });
  } catch (err) {
    if (falhaDeSchema(err)) return res.status(503).json(SCHEMA_PENDENTE);
    console.error('[validades] todas as lojas:', err.message);
    res.status(500).json({ error: 'Erro ao carregar as validades das lojas' });
  }
});

module.exports = { companyRouter, meRouter };
