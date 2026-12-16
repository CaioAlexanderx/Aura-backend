// ============================================================
// AURA. — Comandas do Caixa (migration 368)
//
// Montado em private.js sob /comandas (o /companies/:id e o
// requireCompanyAccess vem de la).
//
// GET    /comandas                      → {comandas} (so as abertas, com total)
// GET    /comandas/:number              → {comanda} (a ABERTA com esse numero)
// POST   /comandas/:number/items        → 201 {comanda} (abre se nao existir;
//                                          `name` opcional, migration 389)
// DELETE /comandas/:number/items/:iid   → {comanda} (cancela o item, 511)
// POST   /comandas/:number/items/:iid/cancel → {comanda} (o mesmo, com
//                                          `reason` no corpo — app novo)
// POST   /comandas/:number/cancel       → {ok} (`reason` opcional, 511)
//
// A comanda e identificada pelo NUMERO que a loja usa no cartao — e o que o
// operador digita. Fechar NAO passa por aqui: o Caixa cobra o consumo como
// uma venda (POST /pdv/sale com comanda_id) e o gancho
// services/comandaSaleHooks.js fecha a comanda na transacao da venda.
//
// GATE: comanda_enabled em companies.pdv_settings, lido do BANCO (o JWT nunca
// revalida) e so na ESCRITA — desligar a chave com comandas abertas nao pode
// esconder da loja o que ela ainda tem a cobrar (mesma regra do Matcon e do
// historico de caixa).
//
// Sem baixa de estoque aqui: e na venda. Preco e nome ficam congelados no
// lancamento (o cliente consumiu pelo preco daquela hora).
//
// NOME DA COMANDA (389, card tc-01): opcional ("Joao", "Mesa do fundo"), ate
// 40 caracteres. Vai na abertura; lancar de novo com nome troca o nome;
// lancar sem nome mantem o que ja estava. Sem a coluna (deploy antes da
// migration) tudo segue igual, sem nome: a coluna e sondada e o "nao existe"
// fica 60 s em cache.
//
// FECHAMENTO PARCIAL (392, card tc-04): a venda pode cobrar so alguns itens
// (services/comandaSaleHooks.js). Daqui em diante a comanda mostra so os
// itens PENDENTES (pdv_comanda_items.sale_id NULL): items, items_count e
// subtotal sao o que falta cobrar. `parcial: true` quando algum item ja foi
// cobrado, e `paid_subtotal` e o consumo ja cobrado. Item cobrado nao sai
// pelo DELETE. Sem a coluna (deploy antes da 392) tudo segue igual e os dois
// campos nao vem — e por eles que o app sabe que pode cobrar em partes.
//
// CANCELAR COM MOTIVO E AUTOR (511, Adegas e Bares fase 0, 16/12/2026):
// tirar um item nao apaga mais a linha: grava cancelled_at, cancelled_by e
// cancel_reason, e o item sai de items/items_count/subtotal (e da venda, ver
// services/comandaSaleHooks.js). Os cancelados vem a parte em
// `cancelled_items` (o app novo mostra riscado, com o motivo). Cancelar a
// comanda grava autor e motivo tambem. Motivo e opcional no servidor: o app
// antigo (inclusive o do PC) chama sem motivo e grava motivo nulo.
// "So gerente": com pdv_settings.comanda_cancel_manager_only ligado, so
// dono/gerente cancela (utils/donoOuGerente.js); os demais recebem 403
// COMANDA_CANCEL_SO_GERENTE. Desligado (padrao), igual a hoje.
//
// REENVIO SEM DUPLICAR (511): o lancamento aceita Idempotency-Key (cabecalho,
// ou idempotency_key no corpo), uma por envio, a mesma nas novas tentativas.
// A mesma chave de novo devolve o resultado do primeiro envio (`repeated:
// true`) sem inserir nada. Duas requisicoes simultaneas: trava da chave
// (advisory lock da transacao) e, por fim, a PK de pdv_comanda_envios — a
// segunda cai no conflito e tambem responde a repeticao. Mesma chave com
// outros itens ou outro numero: 409 IDEMPOTENCY_KEY_REUSED. Sem chave (app
// antigo), igual a hoje.
//
// Sem a 511 (deploy antes da migration): DELETE apaga como antes, o motivo e
// ignorado e o envio segue sem idempotencia.
// ============================================================
'use strict';

const crypto = require('crypto');
const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const { temItemVenda, temCancelamento, soValendo } = require('../services/comandaSaleHooks');
const { ehDonoOuGerente } = require('../utils/donoOuGerente');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ITEMS_PER_CALL = 100;
const MAX_NOME = 40;
const MAX_MOTIVO = 200;
// Mesmo formato da chave da venda (services/vendaIdempotente.js).
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

const round2 = (n) => Math.round(n * 100) / 100;
const round3 = (n) => Math.round(n * 1000) / 1000;

function erro(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

function falhar(res, err, contexto) {
  if (err && err.status) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  // Migration 368 ainda nao aplicada (deploy parcial).
  if (err && (err.code === '42P01' || err.code === '42703')) {
    return res.status(503).json({ error: 'As comandas ainda não estão disponíveis. Tente de novo em instantes.', code: 'COMANDA_UNAVAILABLE' });
  }
  console.error(`[comandas:${contexto}]`, err && err.message);
  return res.status(500).json({ error: 'Não deu para concluir agora. Tente de novo em instantes.' });
}

async function assertComandaEnabled(companyId) {
  const { rows } = await db.query(
    `SELECT pdv_settings->>'comanda_enabled' AS enabled,
            pdv_settings->>'comanda_cancel_manager_only' AS so_gerente
       FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) throw erro(404, 'Empresa não encontrada');
  if (rows[0].enabled !== 'true') {
    throw erro(403, 'Ligue "Comandas" em Configurações › Caixa para usar comandas.', 'COMANDA_DISABLED');
  }
  return { soGerente: rows[0].so_gerente === 'true' };
}

// "So gerente cancela" (pdv_settings.comanda_cancel_manager_only, 511).
function assertPodeCancelar(req, config) {
  if (!config || !config.soGerente) return;
  if (ehDonoOuGerente(req)) return;
  throw erro(403, 'Nesta loja, só o dono ou o gerente cancela itens e comandas. Peça a um deles para cancelar.', 'COMANDA_CANCEL_SO_GERENTE');
}

function quemFez(req) {
  return req.user && UUID_RE.test(String(req.user.id || '')) ? req.user.id : null;
}

// "12", " 012 " → 12. Fora de 1..9999 → null.
function numeroDaComanda(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!/^\d{1,4}$/.test(s)) return null;
  const n = parseInt(s, 10);
  return n >= 1 && n <= 9999 ? n : null;
}

// Nome da comanda: texto aparado, espacos internos colapsados, sem caractere
// de controle, ate 40. Vazio, ausente ou nao-texto → null ("nao veio nome").
function nomeDaComanda(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return Array.from(s).slice(0, MAX_NOME).join('').trim();
}

// A coluna pdv_comandas.name (389) existe? true fica para sempre; false e
// sondado de novo depois de 60 s (a migration chega com o app no ar).
let _temNome = null;
let _nomeCheckedAt = 0;

async function temColunaNome(q) {
  if (_temNome === true) return true;
  const now = Date.now();
  if (_temNome === false && (now - _nomeCheckedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass('public.pdv_comandas')
            AND attname = 'name' AND NOT attisdropped
       ) AS ok`
    );
    _temNome = !!(r && r.rows && r.rows[0] && r.rows[0].ok);
  } catch (e) {
    _temNome = false;
  }
  _nomeCheckedAt = now;
  return _temNome;
}

function _resetCache() { _temNome = null; _nomeCheckedAt = 0; }

// Motivo do cancelamento: mesmo tratamento do nome, ate 200. Vazio → null
// (o app antigo nao manda motivo e o servidor aceita).
function motivoDoCancelamento(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return Array.from(s).slice(0, MAX_MOTIVO).join('').trim();
}

// Chave do envio: cabecalho Idempotency-Key ou idempotency_key no corpo.
// Fora do formato: o lancamento NAO cai por isso, so segue sem protecao.
function chaveDoEnvio(req) {
  const h = req && req.headers ? req.headers['idempotency-key'] : undefined;
  const raw = h !== undefined && h !== null ? (Array.isArray(h) ? h[0] : h) : (req && req.body ? req.body.idempotency_key : undefined);
  if (raw === undefined || raw === null) return null;
  const k = String(raw).trim();
  if (!k) return null;
  if (!KEY_RE.test(k)) {
    console.warn('[comandas] Idempotency-Key fora do formato, ignorada');
    return null;
  }
  return k;
}

// O que identifica o envio: o numero e os itens normalizados (nome da
// comanda fora: e so rotulo).
function hashDoEnvio(number, items) {
  return crypto.createHash('sha256').update(JSON.stringify([number, items])).digest('hex');
}

// Valida e normaliza os itens lancados. product_id que nao e uuid vira null
// (o Caixa usa chaves proprias para item sem cadastro).
function normalizarItens(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'Adicione pelo menos um produto antes de mandar para a comanda.' };
  }
  if (raw.length > MAX_ITEMS_PER_CALL) return { error: `Mande até ${MAX_ITEMS_PER_CALL} itens por vez.` };
  const items = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i] || {};
    const name = String(it.name || '').trim().slice(0, 200);
    if (!name) return { error: `O item ${i + 1} está sem nome.` };
    const quantity = round3(Number(it.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return { error: `"${name}": informe uma quantidade maior que zero.` };
    }
    const unitPrice = round2(Number(it.unit_price));
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      return { error: `"${name}": preço inválido.` };
    }
    const pid = it.product_id ? String(it.product_id) : null;
    const vid = it.variant_id ? String(it.variant_id) : null;
    const unit = it.unit == null ? null : String(it.unit).trim().slice(0, 12) || null;
    items.push({
      product_id: pid && UUID_RE.test(pid) ? pid : null,
      variant_id: vid && UUID_RE.test(vid) ? vid : null,
      name, unit, quantity, unit_price: unitPrice,
    });
  }
  return { items };
}

function itemOut(r) {
  const quantity = Number(r.quantity) || 0;
  const unitPrice = Number(r.unit_price) || 0;
  return {
    id: r.id,
    product_id: r.product_id || null,
    variant_id: r.variant_id || null,
    name: r.name || '',
    unit: r.unit || null,
    quantity,
    unit_price: unitPrice,
    total: round2(quantity * unitPrice),
    created_at: r.created_at,
  };
}

function canceladoOut(r) {
  return {
    ...itemOut(r),
    cancelled_at: r.cancelled_at,
    cancel_reason: r.cancel_reason || null,
    cancelled_by_name: r.cancelled_by_name || null,
  };
}

// `pago` so com a 392: {count, subtotal} dos itens ja cobrados.
// `cancelados` so com a 511 (lista; vazia quando nao ha).
function comandaOut(c, itens, pago, cancelados) {
  const items = (itens || []).map(itemOut);
  const out = {
    id: c.id,
    number: Number(c.number),
    name: c.name || null,
    status: c.status,
    opened_at: c.opened_at,
    items,
    items_count: items.length,
    subtotal: round2(items.reduce((s, it) => s + it.total, 0)),
  };
  if (pago) {
    out.parcial = (Number(pago.count) || 0) > 0;
    out.paid_subtotal = round2(Number(pago.subtotal) || 0);
  }
  if (cancelados) out.cancelled_items = cancelados.map(canceladoOut);
  return out;
}

async function carregarAberta(q, companyId, number, comNome, comVenda, comCancel) {
  const { rows } = await q.query(
    `SELECT id, number, status, opened_at${comNome ? ', name' : ''} FROM pdv_comandas
      WHERE company_id = $1 AND number = $2 AND status = 'open'`,
    [companyId, number]
  );
  if (!rows.length) return null;
  return montarComanda(q, rows[0], comVenda, comCancel);
}

// A comanda pelo id, aberta ou nao (resposta do reenvio: o primeiro envio
// pode ter sido cobrado nesse meio tempo e o numero reaberto por outra).
async function carregarPorId(q, companyId, comandaId, comNome, comVenda, comCancel) {
  const { rows } = await q.query(
    `SELECT id, number, status, opened_at${comNome ? ', name' : ''} FROM pdv_comandas
      WHERE company_id = $1 AND id = $2`,
    [companyId, comandaId]
  );
  if (!rows.length) return null;
  return montarComanda(q, rows[0], comVenda, comCancel);
}

async function montarComanda(q, c, comVenda, comCancel) {
  const { rows: itens } = await q.query(
    `SELECT id, product_id, variant_id, name, unit, quantity, unit_price, created_at
       FROM pdv_comanda_items
      WHERE comanda_id = $1${comVenda ? ' AND sale_id IS NULL' : ''}${soValendo(comCancel)}
      ORDER BY seq ASC`,
    [c.id]
  );
  let cancelados = null;
  if (comCancel) {
    const { rows: cc } = await q.query(
      `SELECT i.id, i.product_id, i.variant_id, i.name, i.unit, i.quantity, i.unit_price, i.created_at,
              i.cancelled_at, i.cancel_reason, u.full_name AS cancelled_by_name
         FROM pdv_comanda_items i
         LEFT JOIN users u ON u.id = i.cancelled_by
        WHERE i.comanda_id = $1 AND i.cancelled_at IS NOT NULL
        ORDER BY i.cancelled_at ASC, i.seq ASC`,
      [c.id]
    );
    cancelados = cc;
  }
  let pago = null;
  if (comVenda) {
    const { rows: p } = await q.query(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(quantity * unit_price), 0) AS subtotal
         FROM pdv_comanda_items
        WHERE comanda_id = $1 AND sale_id IS NOT NULL`,
      [c.id]
    );
    pago = p[0] || { count: 0, subtotal: 0 };
  }
  return comandaOut(c, itens, pago, cancelados);
}

// ─── GET /comandas ───────────────────────────────────────────
router.get('/', async function (req, res) {
  try {
    const comNome = await temColunaNome(db);
    const comVenda = await temItemVenda(db);
    // 511: item cancelado nao conta (nem no pendente, nem no ja cobrado).
    const valendo = soValendo(await temCancelamento(db), 'i');
    // 392: o total e so o pendente; o ja cobrado vem a parte.
    const agregados = comVenda
      ? `COUNT(i.id) FILTER (WHERE i.sale_id IS NULL${valendo})::int AS items_count,
              COALESCE(SUM(i.quantity * i.unit_price) FILTER (WHERE i.sale_id IS NULL${valendo}), 0) AS subtotal,
              COUNT(i.id) FILTER (WHERE i.sale_id IS NOT NULL)::int AS paid_count,
              COALESCE(SUM(i.quantity * i.unit_price) FILTER (WHERE i.sale_id IS NOT NULL), 0) AS paid_subtotal`
      : valendo
        ? `COUNT(i.id) FILTER (WHERE TRUE${valendo})::int AS items_count,
              COALESCE(SUM(i.quantity * i.unit_price) FILTER (WHERE TRUE${valendo}), 0) AS subtotal`
        : `COUNT(i.id)::int AS items_count,
              COALESCE(SUM(i.quantity * i.unit_price), 0) AS subtotal`;
    const { rows } = await db.query(
      `SELECT c.id, c.number, c.status, c.opened_at,${comNome ? ' c.name,' : ''}
              ${agregados}
         FROM pdv_comandas c
         LEFT JOIN pdv_comanda_items i ON i.comanda_id = c.id
        WHERE c.company_id = $1 AND c.status = 'open'
        GROUP BY c.id
        ORDER BY c.number ASC
        LIMIT 500`,
      [req.params.id]
    );
    res.json({
      comandas: rows.map((r) => ({
        id: r.id,
        number: Number(r.number),
        name: r.name || null,
        status: r.status,
        opened_at: r.opened_at,
        items_count: Number(r.items_count) || 0,
        subtotal: round2(Number(r.subtotal) || 0),
        ...(comVenda ? {
          parcial: (Number(r.paid_count) || 0) > 0,
          paid_subtotal: round2(Number(r.paid_subtotal) || 0),
        } : {}),
      })),
    });
  } catch (err) {
    // Sem a 368 a lista e vazia: a tela de quem nunca usou comanda nao quebra.
    if (err && (err.code === '42P01' || err.code === '42703')) return res.json({ comandas: [] });
    falhar(res, err, 'GET:lista');
  }
});

// ─── GET /comandas/:number ───────────────────────────────────
router.get('/:number', async function (req, res) {
  try {
    const number = numeroDaComanda(req.params.number);
    if (!number) return res.status(400).json({ error: 'Informe o número da comanda (1 a 9999).', code: 'COMANDA_NUMBER_INVALID' });
    const comanda = await carregarAberta(db, req.params.id, number, await temColunaNome(db), await temItemVenda(db), await temCancelamento(db));
    if (!comanda) return res.status(404).json({ error: `Não há comanda ${number} aberta.`, code: 'COMANDA_NOT_FOUND' });
    res.json({ comanda });
  } catch (err) {
    falhar(res, err, 'GET:comanda');
  }
});

// ─── POST /comandas/:number/items ────────────────────────────
// Lanca consumo. Abre a comanda se o numero ainda nao estiver aberto.
// `name` opcional: grava na abertura; com a comanda ja aberta, troca o nome
// (sem nome, o que estava fica). Idempotency-Key opcional (511): ver o
// cabecalho do arquivo.

/**
 * O envio desta chave ja foi gravado: responde o resultado dele (fora da
 * transacao, que ja voltou). false = a chave nao tem envio (nao deveria
 * acontecer depois de um conflito).
 */
async function responderRepeticao(res, { companyId, key, number, hash, comNome, comVenda }) {
  const { rows } = await db.query(
    `SELECT e.comanda_id, e.conteudo_hash, e.opened, COALESCE(array_length(e.item_ids, 1), 0) AS added, c.number
       FROM pdv_comanda_envios e
       JOIN pdv_comandas c ON c.id = e.comanda_id
      WHERE e.company_id = $1 AND e.idempotency_key = $2`,
    [companyId, key]
  );
  if (!rows.length) return false;
  const e = rows[0];
  if (Number(e.number) !== number || e.conteudo_hash !== hash) {
    res.status(409).json({
      error: `Este envio já foi lançado na comanda ${Number(e.number)} com outros itens. Confira a comanda; se for um lançamento novo, mande de novo.`,
      code: 'IDEMPOTENCY_KEY_REUSED',
      comanda_number: Number(e.number),
    });
    return true;
  }
  const comanda = await carregarPorId(db, companyId, e.comanda_id, comNome, comVenda, true);
  res.status(200).json({ comanda, opened: !!e.opened, added: Number(e.added) || 0, repeated: true });
  return true;
}

router.post('/:number/items', async function (req, res) {
  const companyId = req.params.id;
  let client = null;
  try {
    await assertComandaEnabled(companyId);
    const number = numeroDaComanda(req.params.number);
    if (!number) return res.status(400).json({ error: 'Informe o número da comanda (1 a 9999).', code: 'COMANDA_NUMBER_INVALID' });
    const norm = normalizarItens((req.body || {}).items);
    if (norm.error) return res.status(400).json({ error: norm.error });
    const userId = quemFez(req);
    // Sondado ANTES do BEGIN: um 42703 dentro da transacao a abortaria.
    const comNome = await temColunaNome(db);
    const comVenda = await temItemVenda(db);
    const comCancel = await temCancelamento(db);
    const nome = comNome ? nomeDaComanda((req.body || {}).name) : null;
    // Sem a 511 nao ha onde guardar a chave: segue como antes.
    const key = comCancel ? chaveDoEnvio(req) : null;
    const hash = key ? hashDoEnvio(number, norm.items) : null;
    const repeticao = { companyId, key, number, hash, comNome, comVenda };

    client = await db.connect();
    await client.query('BEGIN');
    if (key) {
      // Uma requisicao por chave de cada vez: a segunda espera a primeira
      // terminar e entao enxerga o envio ja gravado.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`comanda-envio:${companyId}:${key}`]);
      const { rows: ja } = await client.query(
        'SELECT 1 FROM pdv_comanda_envios WHERE company_id = $1 AND idempotency_key = $2',
        [companyId, key]
      );
      if (ja.length) {
        await client.query('ROLLBACK');
        client.release();
        client = null;
        if (await responderRepeticao(res, repeticao)) return;
        throw erro(409, 'Este envio já foi lançado. Confira a comanda.', 'IDEMPOTENCY_KEY_REUSED');
      }
    }
    // Abre ou reaproveita a aberta. O DO UPDATE trava a linha: dois caixas
    // lancando na mesma comanda ao mesmo tempo caem na MESMA comanda.
    const { rows } = comNome
      ? await client.query(
          `INSERT INTO pdv_comandas (company_id, number, opened_by, name)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (company_id, number) WHERE status = 'open'
           DO UPDATE SET updated_at = NOW(), name = COALESCE(EXCLUDED.name, pdv_comandas.name)
           RETURNING id, (xmax = 0) AS criada`,
          [companyId, number, userId, nome]
        )
      : await client.query(
          `INSERT INTO pdv_comandas (company_id, number, opened_by)
           VALUES ($1, $2, $3)
           ON CONFLICT (company_id, number) WHERE status = 'open'
           DO UPDATE SET updated_at = NOW()
           RETURNING id, (xmax = 0) AS criada`,
          [companyId, number, userId]
        );
    const comandaId = rows[0].id;
    const itemIds = [];
    for (const it of norm.items) {
      const { rows: ins } = await client.query(
        `INSERT INTO pdv_comanda_items
           (comanda_id, company_id, product_id, variant_id, name, unit, quantity, unit_price, added_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id`,
        [comandaId, companyId, it.product_id, it.variant_id, it.name, it.unit, it.quantity, it.unit_price, userId]
      );
      if (ins && ins[0]) itemIds.push(ins[0].id);
    }
    if (key) {
      // A PK (company_id, idempotency_key) e a garantia final: se outro envio
      // com a mesma chave chegou a gravar, este volta inteiro.
      const ins = await client.query(
        `INSERT INTO pdv_comanda_envios
           (company_id, idempotency_key, comanda_id, conteudo_hash, item_ids, opened, enviado_por)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7)
         ON CONFLICT (company_id, idempotency_key) DO NOTHING`,
        [companyId, key, comandaId, hash, itemIds, !!rows[0].criada, userId]
      );
      if (!ins.rowCount) {
        await client.query('ROLLBACK');
        client.release();
        client = null;
        if (await responderRepeticao(res, repeticao)) return;
        throw erro(409, 'Este envio já foi lançado. Confira a comanda.', 'IDEMPOTENCY_KEY_REUSED');
      }
    }
    const comanda = await carregarAberta(client, companyId, number, comNome, comVenda, comCancel);
    await client.query('COMMIT');
    client.release();
    client = null;
    res.status(201).json({ comanda, opened: !!rows[0].criada, added: norm.items.length });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    falhar(res, err, 'POST:items');
  } finally {
    if (client) client.release();
  }
});

// ─── Cancelar item ───────────────────────────────────────────
// DELETE /:number/items/:iid (app antigo, sem motivo) e
// POST /:number/items/:iid/cancel (app novo, `reason` no corpo). Tira um
// lancamento feito por engano. So da comanda ABERTA, e so item que ainda nao
// foi cobrado (392). Com a 511 o item fica, cancelado, com autor e motivo;
// sem ela, sai da tabela como antes.
async function cancelarItem(req, res) {
  const companyId = req.params.id;
  try {
    const config = await assertComandaEnabled(companyId);
    const number = numeroDaComanda(req.params.number);
    if (!number || !UUID_RE.test(String(req.params.iid))) {
      return res.status(404).json({ error: 'Item não encontrado nesta comanda.' });
    }
    assertPodeCancelar(req, config);
    const comVenda = await temItemVenda(db);
    const comCancel = await temCancelamento(db);
    const naoCobrado = comVenda ? ' AND i.sale_id IS NULL' : '';
    const { rowCount } = comCancel
      ? await db.query(
          `UPDATE pdv_comanda_items i
              SET cancelled_at = NOW(), cancelled_by = $4, cancel_reason = $5
             FROM pdv_comandas c
            WHERE i.id = $1 AND i.comanda_id = c.id
              AND c.company_id = $2 AND c.number = $3 AND c.status = 'open'${naoCobrado}
              AND i.cancelled_at IS NULL`,
          [req.params.iid, companyId, number, quemFez(req), motivoDoCancelamento((req.body || {}).reason)]
        )
      : await db.query(
          `DELETE FROM pdv_comanda_items i
            USING pdv_comandas c
            WHERE i.id = $1 AND i.comanda_id = c.id
              AND c.company_id = $2 AND c.number = $3 AND c.status = 'open'${naoCobrado}`,
          [req.params.iid, companyId, number]
        );
    if (!rowCount) return res.status(404).json({ error: 'Item não encontrado nesta comanda.' });
    const comanda = await carregarAberta(db, companyId, number, await temColunaNome(db), comVenda, comCancel);
    res.json({ comanda });
  } catch (err) {
    falhar(res, err, 'cancelar:item');
  }
}

router.delete('/:number/items/:iid', cancelarItem);
router.post('/:number/items/:iid/cancel', cancelarItem);

// ─── POST /comandas/:number/cancel ───────────────────────────
// Comanda aberta por engano (numero errado). O consumo lancado e descartado;
// nada foi baixado do estoque, entao nao ha o que devolver. Com a 511 grava
// quem cancelou e o motivo (`reason`, opcional).
router.post('/:number/cancel', async function (req, res) {
  const companyId = req.params.id;
  try {
    const config = await assertComandaEnabled(companyId);
    const number = numeroDaComanda(req.params.number);
    if (!number) return res.status(400).json({ error: 'Informe o número da comanda (1 a 9999).', code: 'COMANDA_NUMBER_INVALID' });
    assertPodeCancelar(req, config);
    const comCancel = await temCancelamento(db);
    const { rows } = comCancel
      ? await db.query(
          `UPDATE pdv_comandas
              SET status = 'cancelled', closed_at = NOW(), cancelled_by = $3, cancel_reason = $4
            WHERE company_id = $1 AND number = $2 AND status = 'open'
            RETURNING id`,
          [companyId, number, quemFez(req), motivoDoCancelamento((req.body || {}).reason)]
        )
      : await db.query(
          `UPDATE pdv_comandas SET status = 'cancelled', closed_at = NOW()
            WHERE company_id = $1 AND number = $2 AND status = 'open'
            RETURNING id`,
          [companyId, number]
        );
    if (!rows.length) return res.status(404).json({ error: `Não há comanda ${number} aberta.`, code: 'COMANDA_NOT_FOUND' });
    res.json({ ok: true, number });
  } catch (err) {
    falhar(res, err, 'POST:cancel');
  }
});

module.exports = router;
module.exports.numeroDaComanda = numeroDaComanda;
module.exports.normalizarItens = normalizarItens;
module.exports.nomeDaComanda = nomeDaComanda;
module.exports.motivoDoCancelamento = motivoDoCancelamento;
module.exports.chaveDoEnvio = chaveDoEnvio;
module.exports._resetCache = _resetCache;
