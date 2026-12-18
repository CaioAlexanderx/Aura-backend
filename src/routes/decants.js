// ============================================================
// AURA. — Decants (Perfumaria fase 3, migration 519, 18/12/2026)
//
// NAO LIBERAR ANTES DE 01/01/2027. Regras em services/decants.js.
// Montado em private.js sob /companies/:id/decants (requireAuth e
// requireCompanyAccess na origem).
//
//   GET  /                     estado (liberado, plano, frente, ligado,
//                              aceite, texto do aceite e rodape)
//   PUT  /aceite               { versao, entendi: true } — so o dono
//   PUT  /ligado               { ligado } — so o dono; ligar pede plano,
//                              frente, data e aceite vigente
//   GET  /lista                decants e frascos abertos
//   GET  /caixa                por decant, quantos da para fazer agora
//   GET  /registro             fracionamentos (com a etiqueta)
//   GET  /:productId           um decant
//   POST /                     cria o decant (produto + origem + ml)
//   PUT  /:productId           edita nome, preco, ml e embalagem
//   POST /frascos              abre um frasco (um lote)
//   POST /frascos/:id/encerrar grava a sobra como perda
//
// E, montado sob /companies/:id/testers:
//   POST /abrir                "Abrir como tester"
//
// GET so le. Escrever: dono, admin ou quem mexe no estoque (a mesma regra
// dos Kits) E o gate completo (services/decants.exigirUso); encerrar frasco
// e abrir tester nao pedem o gate. Preco e sempre da lojista.
// ============================================================
'use strict';

const express = require('express');
const db = require('../config/database');
const decants = require('../services/decants');
const { podeMexer } = require('../services/transferenciaDeEstoque');

const router = express.Router({ mergeParams: true });
const testers = express.Router({ mergeParams: true });

function responderErro(res, err) {
  if (err instanceof decants.ErroDoDecant) return res.status(err.status).json(err.body);
  if (err && err.code === '42P01') {
    return res.status(503).json({ error: 'Decants ainda não estão disponíveis.', code: 'DECANTS_INDISPONIVEL' });
  }
  console.error('[decants] erro:', err && err.message);
  return res.status(500).json({ error: 'Não foi possível concluir agora. Tente de novo.', code: 'DECANT_ERRO' });
}

const NEGADO = { error: 'Seu acesso não permite mexer no estoque.', code: 'DECANT_SEM_PERMISSAO' };

async function podeEscrever(req) {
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

async function naTransacao(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* conexao ja caiu */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Escrita: permissao do Estoque e, com `gate`, o gate completo. */
function escrita(fn, { gate = true } = {}) {
  return async (req, res) => {
    try {
      if (!(await podeEscrever(req))) return res.status(403).json(NEGADO);
      if (gate) await decants.exigirUso(db, req.params.id);
      return await fn(req, res);
    } catch (err) {
      return responderErro(res, err);
    }
  };
}

function leitura(fn) {
  return async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      return await fn(req, res);
    } catch (err) {
      return responderErro(res, err);
    }
  };
}

// sou_dono: só a dona aceita e liga (a tela esconde o interruptor das outras pessoas).
function estadoOut(e, req) {
  const userId = req && req.user && req.user.id;
  return {
    sou_dono: !!(e.loja && userId && String(e.loja.owner_id) === String(userId)),
    liberado: e.liberado,
    liberado_em: e.liberado_em,
    plano: e.plano,
    frente: e.frente,
    ligado: e.ligado,
    aceite: e.aceite,
    aceite_vigente: e.aceite_vigente,
    pode_fracionar: e.pode_fracionar,
    motivo: e.motivo,
    texto_aceite: decants.ACEITE,
    rodape: decants.RODAPE,
  };
}

// ─── estado, aceite e liga/desliga ───────────────────────────
router.get('/', leitura(async (req, res) => {
  const e = await decants.estadoDaLoja(db, req.params.id);
  if (!e) return res.status(404).json({ error: 'Empresa não encontrada', code: 'EMPRESA_NAO_ENCONTRADA' });
  return res.json(estadoOut(e, req));
}));

router.put('/aceite', async (req, res) => {
  try {
    const b = req.body || {};
    await decants.aceitar(db, { companyId: req.params.id, userId: req.user && req.user.id, versao: b.versao, entendi: b.entendi });
    return res.json(estadoOut(await decants.estadoDaLoja(db, req.params.id), req));
  } catch (err) {
    return responderErro(res, err);
  }
});

router.put('/ligado', async (req, res) => {
  try {
    const e = await decants.ligar(db, { companyId: req.params.id, userId: req.user && req.user.id, ligado: (req.body || {}).ligado });
    return res.json(estadoOut(e, req));
  } catch (err) {
    return responderErro(res, err);
  }
});

// ─── leitura ─────────────────────────────────────────────────
router.get('/lista', leitura(async (req, res) => res.json(await decants.listar(db, req.params.id))));

router.get('/caixa', leitura(async (req, res) => res.json({ itens: await decants.doCaixa(db, req.params.id) })));

router.get('/registro', leitura(async (req, res) => res.json({
  fracionamentos: await decants.registro(db, { companyId: req.params.id, limite: req.query.limite }),
})));

// Os lotes de um frasco para abrir (?product_id=&variant_id=). Só lê.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.get('/lotes', leitura(async (req, res) => {
  const productId = String(req.query.product_id || '');
  const variantId = req.query.variant_id ? String(req.query.variant_id) : null;
  if (!UUID.test(productId) || (variantId && !UUID.test(variantId))) {
    return res.status(400).json({ error: 'Escolha o frasco de origem.', code: 'DECANT_SEM_ORIGEM' });
  }
  return res.json(await decants.lotesDoFrasco(db, { companyId: req.params.id, productId, variantId }));
}));

router.get('/:productId', leitura(async (req, res) => {
  const d = await decants.abrirDecant(db, { companyId: req.params.id, productId: req.params.productId });
  if (!d) return res.status(404).json({ error: 'Decant não encontrado.', code: 'DECANT_NAO_ENCONTRADO' });
  return res.json({ decant: d });
}));

// ─── escrita ─────────────────────────────────────────────────
router.post('/frascos', escrita(async (req, res) => {
  const pedido = decants.lerAbertura(req.body);
  const frasco = await naTransacao((client) => decants.abrirFrasco(client, {
    companyId: req.params.id, userId: req.user && req.user.id, pedido,
  }));
  return res.status(201).json({ frasco });
}));

router.post('/frascos/:frascoId/encerrar', escrita(async (req, res) => {
  const { motivo, observacao } = decants.lerEncerramento(req.body);
  const frasco = await naTransacao((client) => decants.encerrarFrasco(client, {
    companyId: req.params.id, userId: req.user && req.user.id, frascoId: req.params.frascoId, motivo, observacao,
  }));
  return res.json({ frasco });
}, { gate: false }));

router.post('/', escrita(async (req, res) => {
  const pedido = decants.lerPedidoDoDecant(req.body);
  const productId = await naTransacao((client) => decants.criar(client, {
    companyId: req.params.id, userId: req.user && req.user.id, pedido,
  }));
  return res.status(201).json({ decant: await decants.abrirDecant(db, { companyId: req.params.id, productId }) });
}));

router.put('/:productId', escrita(async (req, res) => {
  const pedido = decants.lerPedidoDoDecant(req.body, { editar: true });
  await naTransacao((client) => decants.editar(client, {
    companyId: req.params.id, productId: req.params.productId, pedido,
  }));
  return res.json({ decant: await decants.abrirDecant(db, { companyId: req.params.id, productId: req.params.productId }) });
}));

// ─── tester ──────────────────────────────────────────────────
testers.post('/abrir', escrita(async (req, res) => {
  const r = await naTransacao((client) => decants.abrirComoTester(client, { companyId: req.params.id, body: req.body }));
  return res.json(r);
}, { gate: false }));

module.exports = router;
module.exports.testers = testers;
