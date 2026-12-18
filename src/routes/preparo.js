// ============================================================
// AURA. — Bar e cozinha: cartões de preparo (Adegas e Bares, fase 2,
// migration 513, 17/12/2026)
//
// Montado em private.js sob /preparo (o /companies/:id e o
// requireCompanyAccess vem de la).
//
// GET  /preparo?setor=bar|cozinha|todos → { cartoes: [Cartao], atraso_min: { bar, cozinha }, agora }
// POST /preparo/pronto    { comanda_id, rodada, setor } → { cartao }
// POST /preparo/desfazer  { comanda_id, rodada, setor, para? } → { cartao }
// POST /preparo/entregue  { comanda_id, rodada, setor } → { cartao }
// POST /preparo/impresso  { chaves: [chave] } → { chaves: [as que ESTE pedido marcou] }
//
// Cartao = { chave, comanda_id, comanda_number, comanda_name, mesa:
//   {numero, nome}|null, rodada, setor, status ('novo'|'pronto'|'entregue'
//   |'cancelado'), desde, minutos, atrasado, impresso, itens: [{ item_id,
//   nome, quantidade, obs, pronto, cancelado? }] }. Item cancelado nos
//   últimos 10 min vem com cancelado: true (riscado na tela); cartão só com
//   cancelados vem 'cancelado' (18/12/2026). Regras do cartão, da janela (entregue: 10 min;
//   pedido de até 12 h; comanda paga: até entregar; cancelada: fora) e do atraso:
//   services/barCozinha.js.
//
// - pronto: marca todos os itens do cartão prontos (idempotente: o que já
//   estava pronto fica com a hora e o autor de antes).
// - entregue: marca entregue (idempotente); item que não tinha sido marcado
//   pronto fica pronto junto.
// - desfazer: volta UM passo, pelo status do cartão — entregue: zera só
//   entregue_em/entregue_por (volta a pronto); pronto: zera pronto_em/
//   pronto_por (volta a novo); novo: não faz nada. O "Desfazer" da coluna
//   do garçom chama desfazer e depois pronto (fica pronto). `para` opcional
//   ('novo' ou 'pronto') diz o destino em vez do passo: uma nova tentativa
//   do mesmo desfazer não volta outro passo.
// - impresso: com "Imprimir os pedidos" ligado, o aparelho imprime cada
//   cartão novo uma vez e marca aqui. Devolve só as chaves que ESTE pedido
//   marcou: as já impressas ficam fora, para dois aparelhos (ou a mesma
//   tela recarregada) não imprimirem o mesmo cartão. A trava é por cartão
//   (advisory lock da transação, em ordem), então dois pedidos simultâneos
//   nunca marcam o mesmo cartão.
//
// GATE (services/barCozinha.js → services/salao.js): módulo "bar_cozinha"
// (plano Negócio ou superior, lido do banco). Na escrita, também
// comanda_enabled. Tudo pelo company_id da rota: cartão de uma loja nunca
// aparece nem é marcado em outra (multi-CNPJ).
//
// Sem a 513: 503 BAR_COZINHA_UNAVAILABLE.
// ============================================================
'use strict';

const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const bc = require('../services/barCozinha');
const { erro } = require('../services/salao');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function falhar(res, err, contexto) {
  if (err && err.status) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  if (err && (err.code === '42P01' || err.code === '42703')) {
    return res.status(503).json({ error: 'A tela Bar e cozinha ainda não está disponível. Tente de novo em instantes.', code: 'BAR_COZINHA_UNAVAILABLE' });
  }
  console.error(`[preparo:${contexto}]`, err && err.message);
  return res.status(500).json({ error: 'Não deu para concluir agora. Tente de novo em instantes.' });
}

function quemFez(req) {
  return req.user && UUID_RE.test(String(req.user.id || '')) ? req.user.id : null;
}

/** Roda fn(client) numa transação; devolve o que fn devolver. */
async function emTransacao(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Filtro das linhas de um cartão, alias p. $1..$4 = company_id, comanda_id,
// rodada, setor. O item cancelado já não tem preparo (ou tem só a parte
// cobrada): ver o cancelamento em routes/comandas.js.
const DO_CARTAO = `p.company_id = $1 AND p.comanda_id = $2 AND p.rodada = $3 AND p.setor = $4`;

async function responderCartao(res, companyId, cartao) {
  const { cartoes } = await bc.carregarCartoes(db, companyId, { cartao });
  if (!cartoes.length) {
    throw erro(404, 'Este pedido não está mais na tela. Atualize a tela.', 'CARTAO_NOT_FOUND');
  }
  res.json({ cartao: bc.semInterno(cartoes[0]) });
}

// ─── GET /preparo ────────────────────────────────────────────
router.get('/', async function (req, res) {
  const companyId = req.params.id;
  try {
    await bc.assertBarCozinha(db, companyId);
    const raw = req.query.setor == null || req.query.setor === '' ? 'todos' : String(req.query.setor).trim().toLowerCase();
    if (raw !== 'todos' && !bc.SETORES.includes(raw)) {
      return res.status(400).json({ error: 'Escolha o setor: bar, cozinha ou todos.', code: 'SETOR_INVALIDO' });
    }
    const { cartoes, agora } = await bc.carregarCartoes(db, companyId, { setor: raw === 'todos' ? null : raw });
    res.json({ cartoes: cartoes.map(bc.semInterno), atraso_min: { ...bc.ATRASO_MIN }, agora });
  } catch (err) {
    falhar(res, err, 'GET');
  }
});

// ─── POST /preparo/pronto ────────────────────────────────────
router.post('/pronto', async function (req, res) {
  const companyId = req.params.id;
  try {
    await bc.assertBarCozinha(db, companyId, { escrita: true });
    const c = bc.lerCartao(req.body);
    await db.query(
      `UPDATE pdv_comanda_preparo p SET pronto_em = NOW(), pronto_por = $5
        WHERE ${DO_CARTAO} AND p.pronto_em IS NULL`,
      [companyId, c.comanda_id, c.rodada, c.setor, quemFez(req)]
    );
    await responderCartao(res, companyId, c);
  } catch (err) {
    falhar(res, err, 'POST:pronto');
  }
});

// ─── POST /preparo/entregue ──────────────────────────────────
router.post('/entregue', async function (req, res) {
  const companyId = req.params.id;
  try {
    await bc.assertBarCozinha(db, companyId, { escrita: true });
    const c = bc.lerCartao(req.body);
    await db.query(
      `UPDATE pdv_comanda_preparo p
          SET entregue_em = NOW(), entregue_por = $5,
              pronto_em = COALESCE(p.pronto_em, NOW()),
              pronto_por = CASE WHEN p.pronto_em IS NULL THEN $5 ELSE p.pronto_por END
        WHERE ${DO_CARTAO} AND p.entregue_em IS NULL`,
      [companyId, c.comanda_id, c.rodada, c.setor, quemFez(req)]
    );
    await responderCartao(res, companyId, c);
  } catch (err) {
    falhar(res, err, 'POST:entregue');
  }
});

// ─── POST /preparo/desfazer ──────────────────────────────────
router.post('/desfazer', async function (req, res) {
  const companyId = req.params.id;
  try {
    await bc.assertBarCozinha(db, companyId, { escrita: true });
    const c = bc.lerCartao(req.body);
    const rawPara = (req.body || {}).para;
    let para = rawPara == null || rawPara === '' ? null : String(rawPara).trim().toLowerCase();
    if (para !== null && para !== 'novo' && para !== 'pronto') {
      return res.status(400).json({ error: 'Desfazer para "novo" ou "pronto".', code: 'DESFAZER_INVALIDO' });
    }
    const args = [companyId, c.comanda_id, c.rodada, c.setor];
    if (!para) {
      // Um passo, pelo status do cartão (o mesmo de carregarCartoes).
      const { rows } = await db.query(
        `SELECT bool_and(p.pronto_em IS NOT NULL) AS todos_prontos,
                bool_and(p.entregue_em IS NOT NULL) AS todos_entregues
           FROM pdv_comanda_preparo p WHERE ${DO_CARTAO}`,
        args
      );
      const r = rows[0] || {};
      // Novo (ou cartão sem item): nada a desfazer.
      para = r.todos_entregues ? 'pronto' : (r.todos_prontos ? 'novo' : null);
    }
    if (para) await db.query(
      para === 'pronto'
        ? `UPDATE pdv_comanda_preparo p SET entregue_em = NULL, entregue_por = NULL
            WHERE ${DO_CARTAO} AND p.entregue_em IS NOT NULL`
        // Volta a novo. Entregue sem pronto nao existe: um item entregue
        // (juntada de cartoes) perde o entregue junto.
        : `UPDATE pdv_comanda_preparo p
              SET pronto_em = NULL, pronto_por = NULL, entregue_em = NULL, entregue_por = NULL
            WHERE ${DO_CARTAO} AND (p.pronto_em IS NOT NULL OR p.entregue_em IS NOT NULL)`,
      args
    );
    await responderCartao(res, companyId, c);
  } catch (err) {
    falhar(res, err, 'POST:desfazer');
  }
});

// ─── POST /preparo/impresso ──────────────────────────────────
router.post('/impresso', async function (req, res) {
  const companyId = req.params.id;
  try {
    await bc.assertBarCozinha(db, companyId, { escrita: true });
    const raw = (req.body || {}).chaves;
    if (!Array.isArray(raw)) {
      return res.status(400).json({ error: 'Mande a lista de pedidos impressos.', code: 'CHAVES_INVALIDAS' });
    }
    if (raw.length > bc.MAX_CHAVES) {
      return res.status(400).json({ error: `Marque até ${bc.MAX_CHAVES} pedidos por vez.`, code: 'CHAVES_INVALIDAS' });
    }
    // Chave fora do formato fica de fora (não foi marcada por este pedido).
    const porChave = new Map();
    for (const k of raw) {
      const c = bc.lerChave(k);
      if (c) porChave.set(bc.chaveDoCartao(c.comanda_id, c.rodada, c.setor), c);
    }
    const chaves = [...porChave.keys()].sort();
    if (!chaves.length) return res.json({ chaves: [] });

    const marcadas = await emTransacao(async (client) => {
      const out = [];
      for (const chave of chaves) {
        const c = porChave.get(chave);
        // Um pedido por cartão de cada vez (em ordem: sem trava cruzada).
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`preparo-impresso:${companyId}:${chave}`]);
        const { rowCount } = await client.query(
          `UPDATE pdv_comanda_preparo p SET impresso_em = NOW()
            WHERE ${DO_CARTAO} AND p.impresso_em IS NULL`,
          [companyId, c.comanda_id, c.rodada, c.setor]
        );
        if (rowCount > 0) out.push(chave);
      }
      return out;
    });
    res.json({ chaves: marcadas });
  } catch (err) {
    falhar(res, err, 'POST:impresso');
  }
});

module.exports = router;
