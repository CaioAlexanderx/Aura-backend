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
//
// SALAO (512, Adegas e Bares fase 1, 16/12/2026):
// PATCH  /comandas/:number               → {comanda} (mesa_id, pessoas, name:
//                                          "transferir de mesa"; mesa_id null
//                                          = vai para o balcao)
// POST   /comandas/:number/juntar        → {comanda} (a de destino)
// PUT    /comandas/:number/couvert       → {comanda}
//   As tres sao do modulo "salao" (plano Negocio ou superior, lido do banco)
//   e exigem comanda_enabled: services/salao.js.
//   - O lancamento aceita `mesa_id` e `pessoas` (na abertura; num lancamento
//     seguinte, atualizam). So vale para quem tem o Salao: no Essencial os
//     dois campos sao ignorados e o lancamento segue igual a hoje.
//   - RODADA: cada envio que insere itens grava rodada = maior rodada da
//     comanda + 1 em todos os itens dele (a linha da comanda esta travada
//     pelo upsert, entao dois envios simultaneos nao pegam a mesma rodada).
//     A repeticao pela Idempotency-Key nao insere nada, logo nao cria rodada.
//   - As leituras trazem `mesa`, `pessoas`, `couvert` e, em cada item,
//     `rodada` (os itens vem por rodada, depois pela ordem de lancamento).
//     `couvert.pago` = uma venda ja cobrou o couvert (couvert_sale_id, ver
//     services/comandaSaleHooks.js); ajustar ou juntar um couvert pago e 409
//     COUVERT_JA_COBRADO. Cancelar a venda libera de novo.
//   - O lancamento aceita `comanda_id` (409 COMANDA_MUDOU) e `abrir` (409
//     COMANDA_JA_ABERTA): ver a rota.
//   Sem a 512 nada disso aparece e tudo segue como antes.
//
// BAR E COZINHA (513, Adegas e Bares fase 2, 17/12/2026):
//   - Cada item do lancamento aceita `obs` ("1 sem acucar", ate 80, nao
//     muda preco). Vale para todo plano (e dado do item); so entra no hash
//     do envio quando veio, para a repeticao de um envio feito antes do
//     deploy continuar batendo.
//   - Com o modulo "bar_cozinha" (Negocio ou superior, lido do banco) e a
//     512, o item cujo produto esta numa categoria 'bar'/'cozinha' ganha a
//     linha de preparo (services/barCozinha.js) na MESMA transacao e com a
//     MESMA rodada. A repeticao pela Idempotency-Key nao insere nada, logo
//     nao cria preparo.
//   - As leituras da comanda trazem em cada item `obs` e `preparo`
//     ({setor, status: 'novo'|'pronto'|'entregue'} ou null). Item cancelado:
//     preparo null (o cartao some da tela).
//   - Juntar leva o preparo dos itens movidos para a destino (comanda e
//     rodada novas; pronto/entregue/impresso e a hora do pedido ficam).
//   Sem a 513 (sonda pdv_comanda_items.obs) tudo segue como na fase 1.
//
// NOITES (514, Adegas e Bares fase 3, passo 2, 17/12/2026):
//   - COUVERT AUTOMATICO: o lancamento que CRIA a comanda, numa loja com o
//     modulo "noites" (Negocio ou superior, lido do banco), dentro da janela
//     de uma noite nao cancelada com couvert > 0 (2 h antes da hora ->
//     data+1 06:00, Brasilia; duas noites: a de inicio efetivo mais recente
//     que ja comecou), faz a comanda nascer
//     com noite_id, couvert_unit = couvert da noite e couvert_pessoas =
//     pessoas (sem pessoas, balcao: 1). Sem motivo e sem couvert_por: e o
//     primeiro lancamento. Mudar depois segue a regra do PUT /couvert
//     (motivo obrigatorio). Os tres campos so vao no INSERT, nunca no DO
//     UPDATE: comanda que ja existe nao muda.
//   - PATCH com `pessoas`: o couvert automatico intacto acompanha.
//   - Cancelar a noite (routes/noites.js) tira o couvert automatico intacto
//     das comandas abertas dela.
//   Sem a 514 (sonda pdv_comandas.noite_id), sem a 512 ou sem o modulo, a
//   criacao e a de antes. services/noites.js.
// ============================================================
'use strict';

const crypto = require('crypto');
const router = require('express').Router({ mergeParams: true });
const db = require('../config/database');
const { temItemVenda, temCancelamento, temSalao, soValendo } = require('../services/comandaSaleHooks');
const salao = require('../services/salao');
const barCozinha = require('../services/barCozinha');
const noitesSvc = require('../services/noites');
const { ehDonoOuGerente } = require('../utils/donoOuGerente');
// 17/12/2026 (Perfumaria fase 0, migration 515): tester nao entra na comanda.
const apresentacoes = require('../services/apresentacoes');
// 18/12/2026 (Perfumaria fase 1, migration 516): produto vencido no modo
// 'trava' nao entra na comanda (409 PRODUTO_VENCIDO).
const lotes = require('../services/lotes');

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
            pdv_settings->>'comanda_cancel_manager_only' AS so_gerente,
            pdv_settings->>'vencido_no_caixa' AS vencido_no_caixa,
            pdv_settings->'lote_validade' AS lote_validade,
            c.segment AS segment,
            ${salao.COLUNAS_DO_PLANO}
       FROM companies c WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) throw erro(404, 'Empresa não encontrada');
  if (rows[0].enabled !== 'true') {
    throw erro(403, 'Ligue "Comandas" em Configurações › Caixa para usar comandas.', 'COMANDA_DISABLED');
  }
  // salao (512): mesa e pessoas no lancamento so para quem tem o modulo.
  return {
    soGerente: rows[0].so_gerente === 'true',
    salao: salao.salaoNoPlano(rows[0].plan, rows[0].module_overrides),
    // bar_cozinha (513): o lancamento so cria preparo para quem tem o modulo.
    barCozinha: salao.salaoNoPlano(rows[0].plan, rows[0].module_overrides, 'bar_cozinha'),
    // noites (514): couvert automatico na criacao so para quem tem o modulo.
    noites: noitesSvc.planoTemNoites(rows[0].plan, rows[0].module_overrides),
    // 516: o que a trava do vencido precisa (lotes.decisaoDaTrava), sem reler.
    lote: {
      pdvSettings: { vencido_no_caixa: rows[0].vencido_no_caixa, lote_validade: rows[0].lote_validade },
      segment: rows[0].segment === undefined ? null : rows[0].segment,
    },
  };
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
    const item = {
      product_id: pid && UUID_RE.test(pid) ? pid : null,
      variant_id: vid && UUID_RE.test(vid) ? vid : null,
      name, unit, quantity, unit_price: unitPrice,
    };
    // 513: so quando veio (o hash do envio sem obs fica o de antes).
    const obs = barCozinha.obsDoItem(it.obs);
    if (obs) item.obs = obs;
    items.push(item);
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
    // 512: so vem quando a coluna existe (a leitura so pede com ela).
    ...('rodada' in r ? { rodada: r.rodada == null ? null : Number(r.rodada) } : {}),
    // 513: idem.
    ...('obs' in r ? { obs: r.obs || null, preparo: barCozinha.preparoDoItem(r) } : {}),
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

// Campos do Salao (512) na comanda: mesa, pessoas e couvert. `c` vem do
// SELECT de colunasDaComanda() ou da lista.
function salaoOut(c) {
  return {
    mesa: c.mesa_id ? { id: c.mesa_id, numero: Number(c.mesa_numero), nome: c.mesa_nome || null } : null,
    pessoas: c.pessoas == null ? null : Number(c.pessoas),
    couvert: salao.couvertOut(c),
  };
}

// SELECT ... FROM da comanda com o Salao (512): alias c, mesa em m. O nome
// (389) quando existe.
function colunasDaComanda(comNome) {
  return `SELECT c.id, c.number, c.status, c.opened_at${comNome ? ', c.name' : ''},
            c.mesa_id, c.pessoas, c.couvert_unit, c.couvert_pessoas, c.couvert_motivo, c.couvert_sale_id,
            m.numero AS mesa_numero, m.nome AS mesa_nome
       FROM pdv_comandas c LEFT JOIN pdv_mesas m ON m.id = c.mesa_id`;
}

// `pago` so com a 392: {count, subtotal} dos itens ja cobrados.
// `cancelados` so com a 511 (lista; vazia quando nao ha).
// `comSalao` (512): mesa, pessoas e couvert.
function comandaOut(c, itens, pago, cancelados, comSalao) {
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
  if (comSalao) Object.assign(out, salaoOut(c));
  return out;
}

async function carregarAberta(q, companyId, number, comNome, comVenda, comCancel, comSalao) {
  // Sem a 512, o SQL de antes.
  const { rows } = await q.query(
    comSalao
      ? `${colunasDaComanda(comNome)}
          WHERE c.company_id = $1 AND c.number = $2 AND c.status = 'open'`
      : `SELECT id, number, status, opened_at${comNome ? ', name' : ''} FROM pdv_comandas
          WHERE company_id = $1 AND number = $2 AND status = 'open'`,
    [companyId, number]
  );
  if (!rows.length) return null;
  return montarComanda(q, rows[0], comVenda, comCancel, comSalao);
}

// A comanda pelo id, aberta ou nao (resposta do reenvio: o primeiro envio
// pode ter sido cobrado nesse meio tempo e o numero reaberto por outra).
async function carregarPorId(q, companyId, comandaId, comNome, comVenda, comCancel, comSalao) {
  const { rows } = await q.query(
    comSalao
      ? `${colunasDaComanda(comNome)}
          WHERE c.company_id = $1 AND c.id = $2`
      : `SELECT id, number, status, opened_at${comNome ? ', name' : ''} FROM pdv_comandas
          WHERE company_id = $1 AND id = $2`,
    [companyId, comandaId]
  );
  if (!rows.length) return null;
  return montarComanda(q, rows[0], comVenda, comCancel, comSalao);
}

async function montarComanda(q, c, comVenda, comCancel, comSalao) {
  // 512: os itens vem por rodada (a juntada chega como a rodada mais nova),
  // depois pela ordem de lancamento. Item de antes da 512 (rodada NULL) vem
  // primeiro.
  const ordem = comSalao ? 'COALESCE(rodada, 0) ASC, seq ASC' : 'seq ASC';
  // 513: obs e o estado do preparo de cada item. Sem a 513, o SQL de antes.
  const comPreparo = await barCozinha.temBarCozinha(q);
  const { rows: itens } = comPreparo
    ? await q.query(
        `SELECT i.id, i.product_id, i.variant_id, i.name, i.unit, i.quantity, i.unit_price, i.created_at${comSalao ? ', i.rodada' : ''},
                i.obs, p.setor AS preparo_setor, p.pronto_em AS preparo_pronto_em, p.entregue_em AS preparo_entregue_em
           FROM pdv_comanda_items i
           LEFT JOIN pdv_comanda_preparo p ON p.item_id = i.id
          WHERE i.comanda_id = $1${comVenda ? ' AND i.sale_id IS NULL' : ''}${soValendo(comCancel, 'i')}
          ORDER BY ${comSalao ? 'COALESCE(i.rodada, 0) ASC, i.seq ASC' : 'i.seq ASC'}`,
        [c.id]
      )
    : await q.query(
        `SELECT id, product_id, variant_id, name, unit, quantity, unit_price, created_at${comSalao ? ', rodada' : ''}
           FROM pdv_comanda_items
          WHERE comanda_id = $1${comVenda ? ' AND sale_id IS NULL' : ''}${soValendo(comCancel)}
          ORDER BY ${ordem}`,
        [c.id]
      );
  let cancelados = null;
  if (comCancel) {
    // Cancelado: sem preparo (o cartao saiu da tela).
    const { rows: cc } = await q.query(
      `SELECT i.id, i.product_id, i.variant_id, i.name, i.unit, i.quantity, i.unit_price, i.created_at${comSalao ? ', i.rodada' : ''}${comPreparo ? ', i.obs' : ''},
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
  return comandaOut(c, itens, pago, cancelados, comSalao);
}

// ─── GET /comandas ───────────────────────────────────────────
router.get('/', async function (req, res) {
  try {
    const comNome = await temColunaNome(db);
    const comVenda = await temItemVenda(db);
    // 511: item cancelado nao conta (nem no pendente, nem no ja cobrado).
    const valendo = soValendo(await temCancelamento(db), 'i');
    // 512: mesa, pessoas e couvert de cada comanda.
    const comSalao = await temSalao(db);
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
      `SELECT c.id, c.number, c.status, c.opened_at,${comNome ? ' c.name,' : ''}${comSalao
        ? ` c.mesa_id, c.pessoas, c.couvert_unit, c.couvert_pessoas, c.couvert_motivo, c.couvert_sale_id,
              m.numero AS mesa_numero, m.nome AS mesa_nome,`
        : ''}
              ${agregados}
         FROM pdv_comandas c
         LEFT JOIN pdv_comanda_items i ON i.comanda_id = c.id${comSalao ? `
         LEFT JOIN pdv_mesas m ON m.id = c.mesa_id` : ''}
        WHERE c.company_id = $1 AND c.status = 'open'
        GROUP BY c.id${comSalao ? ', m.id' : ''}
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
        ...(comSalao ? salaoOut(r) : {}),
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
    const comanda = await carregarAberta(db, req.params.id, number, await temColunaNome(db), await temItemVenda(db), await temCancelamento(db), await temSalao(db));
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
//
// 512 (Salao), opcionais, para todo plano:
//   - `comanda_id`: a comanda que o app tem na tela. Se a aberta com este
//     numero nao for ela (foi cobrada, ou o numero foi aberto de novo), 409
//     COMANDA_MUDOU e nada e gravado: a rodada nao cai na comanda de outra
//     pessoa. O app manda em toda rodada de comanda que ja existe.
//   - `abrir: true`: e para abrir uma comanda NOVA; ja existindo aberta com
//     o numero, 409 COMANDA_JA_ABERTA.
//   - `mesa_id` so vale na abertura: em comanda que ja existe e ignorado (a
//     mesa so muda pelo PATCH, para nao mudar calada).
// A repeticao pela Idempotency-Key e conferida antes: o reenvio de um envio
// ja gravado responde a repeticao, mesmo que a comanda tenha fechado depois.

/**
 * O envio desta chave ja foi gravado: responde o resultado dele (fora da
 * transacao, que ja voltou). false = a chave nao tem envio (nao deveria
 * acontecer depois de um conflito).
 */
async function responderRepeticao(res, { companyId, key, number, hash, comNome, comVenda, comSalao }) {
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
  const comanda = await carregarPorId(db, companyId, e.comanda_id, comNome, comVenda, true, comSalao);
  res.status(200).json({ comanda, opened: !!e.opened, added: Number(e.added) || 0, repeated: true });
  return true;
}

// 516: itens abertos (nao cobrados, nao cancelados) das comandas abertas da
// loja, somados por produto e variacao. So roda com a trava ligada.
async function pendentesNasComandas(companyId, productIds) {
  const comVenda = await temItemVenda(db);
  const comCancel = await temCancelamento(db);
  const { rows } = await db.query(
    `SELECT i.product_id, i.variant_id, SUM(i.quantity) AS quantidade
       FROM pdv_comanda_items i
       JOIN pdv_comandas c ON c.id = i.comanda_id
      WHERE c.company_id = $1 AND c.status = 'open'
        AND i.product_id = ANY($2::uuid[])${comVenda ? ' AND i.sale_id IS NULL' : ''}${comCancel ? ' AND i.cancelled_at IS NULL' : ''}
      GROUP BY i.product_id, i.variant_id`,
    [companyId, productIds]
  );
  return rows;
}

router.post('/:number/items', async function (req, res) {
  const companyId = req.params.id;
  let client = null;
  try {
    const config = await assertComandaEnabled(companyId);
    const number = numeroDaComanda(req.params.number);
    if (!number) return res.status(400).json({ error: 'Informe o número da comanda (1 a 9999).', code: 'COMANDA_NUMBER_INVALID' });
    const norm = normalizarItens((req.body || {}).items);
    if (norm.error) return res.status(400).json({ error: norm.error });
    // 17/12/2026 (515): a apresentacao marcada "Nao vende" (tester) nao e
    // lancada: o que entra na comanda e cobrado depois. Leitura antes do
    // BEGIN; so quando algum item traz variacao.
    const variacoes = norm.items.map((it) => it.variant_id).filter(Boolean);
    if (variacoes.length) {
      const { rows: testers } = await db.query(
        'SELECT id, product_id FROM product_variants WHERE id = ANY($1::uuid[]) AND nao_vende = true LIMIT 1',
        [variacoes]
      );
      if (testers.length) {
        return res.status(409).json(apresentacoes.corpoNaoVende({
          product_id: testers[0].product_id, variant_id: testers[0].id,
        }));
      }
    }
    // 18/12/2026 (516): produto vencido no modo 'trava' (o que entra na
    // comanda e cobrado depois). A loja que nao escolheu 'trava' nao vai ao
    // banco. Leitura antes do BEGIN. Conta junto o que ja esta pendente nas
    // comandas abertas da loja (esta e as outras): lancar 1 de cada vez nao
    // passa do que sai antes do vencido.
    const vencido = await lotes.checarVencidoNaVenda(db, {
      companyId,
      itens: norm.items.map((it) => ({ product_id: it.product_id, variant_id: it.variant_id, quantidade: it.quantity })),
      pdvSettings: config.lote.pdvSettings,
      segment: config.lote.segment,
      lerPendentes: (pids) => pendentesNasComandas(companyId, pids),
      // 517: kit montado na hora confere os componentes (so com a trava ligada).
      procurarKits: true,
    });
    if (vencido) return res.status(409).json(vencido);
    const userId = quemFez(req);
    // Sondado ANTES do BEGIN: um 42703 dentro da transacao a abortaria.
    const comNome = await temColunaNome(db);
    const comVenda = await temItemVenda(db);
    const comCancel = await temCancelamento(db);
    const comSalao = await temSalao(db);
    // 513: obs no item e preparo para bar/cozinha.
    const comObs = await barCozinha.temBarCozinha(db);
    const criaPreparo = comObs && comSalao && config.barCozinha;
    // 514: couvert automatico da noite (precisa das colunas da 512 tambem).
    const comNoites = comSalao && config.noites && await noitesSvc.temNoites(db);
    const nome = comNome ? nomeDaComanda((req.body || {}).name) : null;
    // 512: mesa e pessoas, so com o modulo Salao (no Essencial, ignorados).
    // null/ausente = nao veio (fica o que estava; para ir ao balcao, PATCH).
    // A mesa so vale na abertura (ver abaixo).
    let mesaId = null;
    let pessoas = null;
    if (comSalao && config.salao) {
      const body = req.body || {};
      if (body.mesa_id !== undefined && body.mesa_id !== null && body.mesa_id !== '') {
        if (!salao.UUID_RE.test(String(body.mesa_id))) {
          return res.status(404).json({ error: 'Mesa não encontrada nesta loja.', code: 'MESA_NOT_FOUND' });
        }
        mesaId = String(body.mesa_id);
      }
      const p = salao.inteiroEntre(body.pessoas, 1, 99);
      if (Number.isNaN(p)) return res.status(400).json({ error: 'Informe de 1 a 99 pessoas.', code: 'PESSOAS_INVALIDAS' });
      if (p) pessoas = p;
    }
    // Sem a 511 nao ha onde guardar a chave: segue como antes.
    const key = comCancel ? chaveDoEnvio(req) : null;
    const hash = key ? hashDoEnvio(number, norm.items) : null;
    const repeticao = { companyId, key, number, hash, comNome, comVenda, comSalao };
    // 512: a comanda que o app tem na tela, e o "abrir nova".
    const corpo = req.body || {};
    let comandaEsperada = null;
    if (corpo.comanda_id !== undefined && corpo.comanda_id !== null && corpo.comanda_id !== '') {
      if (!UUID_RE.test(String(corpo.comanda_id))) {
        return res.status(400).json({ error: 'Comanda inválida. Abra a comanda de novo.', code: 'COMANDA_INVALID' });
      }
      comandaEsperada = String(corpo.comanda_id).toLowerCase();
    }
    const abrir = corpo.abrir === true;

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
    if (comandaEsperada || abrir || mesaId) {
      // A aberta com este numero, travada ate o fim do envio (a venda que a
      // cobraria espera este lancamento).
      const { rows: ab } = await client.query(
        `SELECT id FROM pdv_comandas
          WHERE company_id = $1 AND number = $2 AND status = 'open'
          FOR UPDATE`,
        [companyId, number]
      );
      const aberta = ab.length ? String(ab[0].id).toLowerCase() : null;
      if (comandaEsperada && aberta !== comandaEsperada) {
        throw erro(409, `A comanda ${number} mudou: ela foi cobrada ou o número foi aberto de novo. Abra a comanda outra vez e confira antes de lançar.`, 'COMANDA_MUDOU');
      }
      if (abrir && aberta) {
        throw erro(409, `Já existe a comanda ${number} aberta. Escolha outro número ou lance nela.`, 'COMANDA_JA_ABERTA');
      }
      // Comanda que ja existe: a mesa nao muda pelo lancamento.
      if (aberta) mesaId = null;
    }
    if (mesaId) {
      // Mesa desta loja e ativa. FOR SHARE: tirar a mesa (DELETE /mesas)
      // espera este lancamento e entao enxerga a comanda nela.
      const { rows: m } = await client.query(
        'SELECT id FROM pdv_mesas WHERE id = $1 AND company_id = $2 AND ativa FOR SHARE',
        [mesaId, companyId]
      );
      if (!m.length) throw erro(404, 'Mesa não encontrada nesta loja.', 'MESA_NOT_FOUND');
    }
    // 514: a noite com couvert que cobre agora. So entra no INSERT (comanda
    // criada aqui); a que ja existe nao muda.
    const noiteDoCouvert = comNoites ? await noitesSvc.noiteDoCouvert(client, companyId) : null;
    // Abre ou reaproveita a aberta. O DO UPDATE trava a linha: dois caixas
    // lancando na mesma comanda ao mesmo tempo caem na MESMA comanda.
    const cols = ['company_id', 'number', 'opened_by'];
    const vals = [companyId, number, userId];
    const sets = ['updated_at = NOW()'];
    if (comNome) {
      cols.push('name');
      vals.push(nome);
      sets.push('name = COALESCE(EXCLUDED.name, pdv_comandas.name)');
    }
    if (comSalao) {
      cols.push('mesa_id', 'pessoas');
      vals.push(mesaId, pessoas);
      // A mesa so entra na abertura (nao ha mesa_id no DO UPDATE).
      sets.push('pessoas = COALESCE(EXCLUDED.pessoas, pdv_comandas.pessoas)');
    }
    if (noiteDoCouvert) {
      cols.push('noite_id', 'couvert_unit', 'couvert_pessoas');
      vals.push(noiteDoCouvert.id, noiteDoCouvert.couvert, pessoas || 1);
    }
    const { rows } = await client.query(
      `INSERT INTO pdv_comandas (${cols.join(', ')})
       VALUES (${vals.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (company_id, number) WHERE status = 'open'
       DO UPDATE SET ${sets.join(', ')}
       RETURNING id, (xmax = 0) AS criada`,
      vals
    );
    const comandaId = rows[0].id;
    // "Abrir nova" que perdeu a corrida para outro caixa: a comanda ja existia.
    if (abrir && !rows[0].criada) {
      throw erro(409, `Já existe a comanda ${number} aberta. Escolha outro número ou lance nela.`, 'COMANDA_JA_ABERTA');
    }
    // 512: o envio inteiro e uma rodada nova. A linha da comanda ja esta
    // travada pelo upsert acima: o proximo envio espera e pega a seguinte.
    let rodada = null;
    if (comSalao) {
      const { rows: r } = await client.query(
        'SELECT COALESCE(MAX(rodada), 0) + 1 AS proxima FROM pdv_comanda_items WHERE comanda_id = $1',
        [comandaId]
      );
      rodada = Number(r[0].proxima) || 1;
    }
    const itemIds = [];
    const inseridos = [];
    for (const it of norm.items) {
      const { rows: ins } = comSalao && comObs
        ? await client.query(
            `INSERT INTO pdv_comanda_items
               (comanda_id, company_id, product_id, variant_id, name, unit, quantity, unit_price, added_by, rodada, obs)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING id`,
            [comandaId, companyId, it.product_id, it.variant_id, it.name, it.unit, it.quantity, it.unit_price, userId, rodada, it.obs || null]
          )
        : comSalao
        ? await client.query(
            `INSERT INTO pdv_comanda_items
               (comanda_id, company_id, product_id, variant_id, name, unit, quantity, unit_price, added_by, rodada)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id`,
            [comandaId, companyId, it.product_id, it.variant_id, it.name, it.unit, it.quantity, it.unit_price, userId, rodada]
          )
        : await client.query(
            `INSERT INTO pdv_comanda_items
               (comanda_id, company_id, product_id, variant_id, name, unit, quantity, unit_price, added_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING id`,
            [comandaId, companyId, it.product_id, it.variant_id, it.name, it.unit, it.quantity, it.unit_price, userId]
          );
      if (ins && ins[0]) {
        itemIds.push(ins[0].id);
        inseridos.push({ id: ins[0].id, product_id: it.product_id, quantity: it.quantity });
      }
    }
    // 513: o que vai para bar/cozinha ganha o preparo, nesta transacao e
    // nesta rodada.
    if (criaPreparo && rodada) {
      await barCozinha.criarPreparo(client, { companyId, comandaId, rodada, itens: inseridos });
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
    const comanda = await carregarAberta(client, companyId, number, comNome, comVenda, comCancel, comSalao);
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
    // 513: o preparo do item cancelado perde a quantidade cancelada (pedir
    // 4, cobrar 2 e cancelar o resto deixa o cartao com 2: o que ja foi
    // cobrado continua saindo). Chegou a zero: o preparo sai e, com ele, o
    // item do cartao. Tudo num comando so (CTE), sem transacao a parte.
    const comPreparo = comCancel && await barCozinha.temBarCozinha(db);
    const { rowCount } = comPreparo
      ? await db.query(
          `WITH cancelado AS (
             UPDATE pdv_comanda_items i
                SET cancelled_at = NOW(), cancelled_by = $4, cancel_reason = $5
               FROM pdv_comandas c
              WHERE i.id = $1 AND i.comanda_id = c.id
                AND c.company_id = $2 AND c.number = $3 AND c.status = 'open'${naoCobrado}
                AND i.cancelled_at IS NULL
             RETURNING i.id, i.quantity
           ), sobra AS (
             UPDATE pdv_comanda_preparo p SET quantidade = p.quantidade - x.quantity
               FROM cancelado x
              WHERE p.item_id = x.id AND p.quantidade - x.quantity > 0
           ), zerado AS (
             DELETE FROM pdv_comanda_preparo p USING cancelado x
              WHERE p.item_id = x.id AND p.quantidade - x.quantity <= 0
           )
           SELECT id FROM cancelado`,
          [req.params.iid, companyId, number, quemFez(req), motivoDoCancelamento((req.body || {}).reason)]
        )
      : comCancel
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
    const comanda = await carregarAberta(db, companyId, number, await temColunaNome(db), comVenda, comCancel, await temSalao(db));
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

// ═══ SALAO (512) ═════════════════════════════════════════════
// As tres rotas abaixo sao do modulo "salao" (services/salao.js): plano
// Negocio ou superior lido do banco + comanda_enabled. Sem a 512: 503.

const MSG_NUMERO = 'Informe o número da comanda (1 a 9999).';

/** Roda fn(client) numa transacao; devolve o que fn devolver. */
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

async function assertMesaDaLoja(client, companyId, mesaId) {
  const { rows } = await client.query(
    'SELECT id FROM pdv_mesas WHERE id = $1 AND company_id = $2 AND ativa FOR SHARE',
    [mesaId, companyId]
  );
  if (!rows.length) throw erro(404, 'Mesa não encontrada nesta loja.', 'MESA_NOT_FOUND');
}

// ─── PATCH /comandas/:number ─────────────────────────────────
// "Transferir de mesa": { mesa_id?: uuid|null, pessoas?: int, name?: string }.
// So muda o que veio. mesa_id null = a comanda vai para o balcao.
// 514: com o couvert automatico da noite intacto (noite_id, sem
// couvert_motivo, sem couvert_por e sem couvert_sale_id), mudar `pessoas` muda tambem
// couvert_pessoas. Fora disso o couvert nao muda (PUT /couvert, com motivo).
router.patch('/:number', async function (req, res) {
  const companyId = req.params.id;
  try {
    await salao.assertSalao(db, companyId, { escrita: true });
    const number = numeroDaComanda(req.params.number);
    if (!number) return res.status(400).json({ error: MSG_NUMERO, code: 'COMANDA_NUMBER_INVALID' });
    const body = req.body || {};
    const mudar = {};
    if (Object.prototype.hasOwnProperty.call(body, 'mesa_id')) {
      if (body.mesa_id === null || body.mesa_id === '') mudar.mesa_id = null;
      else if (!UUID_RE.test(String(body.mesa_id))) {
        return res.status(404).json({ error: 'Mesa não encontrada nesta loja.', code: 'MESA_NOT_FOUND' });
      } else mudar.mesa_id = String(body.mesa_id);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'pessoas')) {
      const p = salao.inteiroEntre(body.pessoas, 1, 99);
      if (Number.isNaN(p)) return res.status(400).json({ error: 'Informe de 1 a 99 pessoas.', code: 'PESSOAS_INVALIDAS' });
      mudar.pessoas = p;
    }
    const comNome = await temColunaNome(db);
    if (comNome && Object.prototype.hasOwnProperty.call(body, 'name')) mudar.name = nomeDaComanda(body.name);
    const comVenda = await temItemVenda(db);
    const comCancel = await temCancelamento(db);
    // 514: o couvert automatico da noite (noite_id, sem motivo, sem autor e
    // nao pago) acompanha as pessoas. Ajustado a mao ou ja cobrado: nao muda.
    const couvertAcompanha = Number.isInteger(mudar.pessoas) && await noitesSvc.temNoites(db);

    const comanda = await emTransacao(async (client) => {
      if (mudar.mesa_id) await assertMesaDaLoja(client, companyId, mudar.mesa_id);
      const chaves = Object.keys(mudar);
      const sets = chaves.map((k, i) => `${k} = $${i + 3}`);
      if (couvertAcompanha) {
        sets.push(`couvert_pessoas = CASE
            WHEN noite_id IS NOT NULL AND couvert_motivo IS NULL AND couvert_por IS NULL
                 AND couvert_sale_id IS NULL
                 AND COALESCE(couvert_unit, 0) > 0
            THEN $${chaves.indexOf('pessoas') + 3}::int ELSE couvert_pessoas END`);
      }
      const { rows } = await client.query(
        chaves.length
          ? `UPDATE pdv_comandas SET ${sets.join(', ')}, updated_at = NOW()
              WHERE company_id = $1 AND number = $2 AND status = 'open'
              RETURNING id`
          : `SELECT id FROM pdv_comandas WHERE company_id = $1 AND number = $2 AND status = 'open'`,
        [companyId, number, ...chaves.map((k) => mudar[k])]
      );
      if (!rows.length) throw erro(404, `Não há comanda ${number} aberta.`, 'COMANDA_NOT_FOUND');
      return carregarAberta(client, companyId, number, comNome, comVenda, comCancel, true);
    });
    res.json({ comanda });
  } catch (err) {
    falhar(res, err, 'PATCH:comanda');
  }
});

// ─── POST /comandas/:number/juntar ───────────────────────────
// { destino: number }. Os itens PENDENTES da origem (:number) vao para a
// destino como uma rodada nova; as pessoas somam; o couvert da destino fica
// e, quando as duas tem couvert com o mesmo valor, as pessoas do couvert
// somam (valores diferentes: 409 COUVERT_DIFERENTE; so a origem com couvert:
// a destino passa a ter o da origem, para o couvert nao sumir da conta). A
// origem fica cancelada com merged_into = destino, motivo "Juntada a comanda
// N" e o autor. Origem com item ja cobrado: 409 COMANDA_PARCIAL (cobrar em
// partes e depois juntar confundiria a venda). Itens cancelados ficam na
// origem, como historico.
router.post('/:number/juntar', async function (req, res) {
  const companyId = req.params.id;
  try {
    await salao.assertSalao(db, companyId, { escrita: true });
    const origemN = numeroDaComanda(req.params.number);
    const destinoN = numeroDaComanda((req.body || {}).destino);
    if (!origemN || !destinoN) return res.status(400).json({ error: MSG_NUMERO, code: 'COMANDA_NUMBER_INVALID' });
    if (origemN === destinoN) {
      return res.status(400).json({ error: 'Escolha outra comanda para juntar.', code: 'JUNTAR_MESMA_COMANDA' });
    }
    const userId = quemFez(req);
    const comNome = await temColunaNome(db);
    const comVenda = await temItemVenda(db);
    const comCancel = await temCancelamento(db);
    const comPreparo = await barCozinha.temBarCozinha(db);

    const comanda = await emTransacao(async (client) => {
      // As duas travadas, sempre na mesma ordem (pelo id): duas juntadas
      // cruzadas nao se travam uma na outra.
      const { rows } = await client.query(
        `SELECT id, number, pessoas, couvert_unit, couvert_pessoas, couvert_motivo, couvert_por, couvert_sale_id
           FROM pdv_comandas
          WHERE company_id = $1 AND number = ANY($2::int[]) AND status = 'open'
          ORDER BY id
          FOR UPDATE`,
        [companyId, [origemN, destinoN]]
      );
      const origem = rows.find((r) => Number(r.number) === origemN);
      const destino = rows.find((r) => Number(r.number) === destinoN);
      if (!origem) throw erro(404, `Não há comanda ${origemN} aberta.`, 'COMANDA_NOT_FOUND');
      if (!destino) throw erro(404, `Não há comanda ${destinoN} aberta.`, 'COMANDA_NOT_FOUND');

      if (comVenda) {
        const { rows: cobrado } = await client.query(
          'SELECT 1 FROM pdv_comanda_items WHERE comanda_id = $1 AND sale_id IS NOT NULL LIMIT 1',
          [origem.id]
        );
        if (cobrado.length) {
          throw erro(409, `A comanda ${origemN} já foi cobrada em parte. Cobre o que falta nela antes de juntar.`, 'COMANDA_PARCIAL');
        }
      }

      // Couvert.
      const unitO = Number(origem.couvert_unit) || 0;
      const unitD = Number(destino.couvert_unit) || 0;
      // Couvert ja cobrado nao muda (somar pessoas mudaria o que foi pago).
      if (unitO > 0 && (origem.couvert_sale_id || (unitD > 0 && destino.couvert_sale_id))) {
        throw erro(409, 'O couvert desta comanda já foi cobrado.', 'COUVERT_JA_COBRADO');
      }
      let couvert = null; // null = o da destino fica como esta
      if (unitO > 0 && unitD > 0) {
        if (round2(unitO) !== round2(unitD)) {
          throw erro(409, `As comandas ${origemN} e ${destinoN} têm couvert com valores diferentes. Ajuste o couvert de uma delas antes de juntar.`, 'COUVERT_DIFERENTE');
        }
        couvert = {
          unit: unitD,
          pessoas: Math.min(999, (Number(destino.couvert_pessoas) || 0) + (Number(origem.couvert_pessoas) || 0)) || null,
          motivo: destino.couvert_motivo || null,
          por: destino.couvert_por || null,
        };
      } else if (unitO > 0) {
        couvert = {
          unit: unitO,
          pessoas: Number(origem.couvert_pessoas) || null,
          motivo: origem.couvert_motivo || null,
          por: origem.couvert_por || null,
        };
      }

      // Pessoas: soma (nenhuma das duas informou = continua sem).
      const pO = origem.pessoas == null ? null : Number(origem.pessoas);
      const pD = destino.pessoas == null ? null : Number(destino.pessoas);
      const pessoas = pO == null && pD == null ? null : Math.min(99, (pO || 0) + (pD || 0));

      // Itens pendentes da origem: CADA rodada da origem vira uma rodada
      // propria na destino (maior da destino + 1, + 2, ..., na ordem
      // original; rodada NULL, de antes da 512, vem primeiro). Revisao da
      // fase 2 (17/12): juntar tudo numa rodada so misturava, no bar, o que
      // ja tinha sido entregue com o que estava saindo.
      const pendente = `${comVenda ? ' AND sale_id IS NULL' : ''}${soValendo(comCancel)}`;
      await client.query(
        `WITH base AS (
           SELECT COALESCE(MAX(rodada), 0) AS maior FROM pdv_comanda_items WHERE comanda_id = $1
         ), mapa AS (
           SELECT d.rodada, base.maior + DENSE_RANK() OVER (ORDER BY COALESCE(d.rodada, 0)) AS nova
             FROM (SELECT DISTINCT rodada FROM pdv_comanda_items WHERE comanda_id = $2${pendente}) d, base
         )
         UPDATE pdv_comanda_items i SET comanda_id = $1, rodada = mapa.nova
           FROM mapa
          WHERE i.comanda_id = $2 AND i.rodada IS NOT DISTINCT FROM mapa.rodada${comVenda ? ' AND i.sale_id IS NULL' : ''}${soValendo(comCancel, 'i')}`,
        [destino.id, origem.id]
      );
      // 513: o preparo dos itens movidos vai junto, com a rodada nova do item
      // (a origem fica cancelada e o cartao sumiria da tela do bar).
      if (comPreparo) await barCozinha.moverPreparoDaJuntada(client, { origemId: origem.id, destinoId: destino.id });

      await client.query(
        couvert
          ? `UPDATE pdv_comandas
                SET pessoas = $2, couvert_unit = $3, couvert_pessoas = $4, couvert_motivo = $5, couvert_por = $6, updated_at = NOW()
              WHERE id = $1`
          : 'UPDATE pdv_comandas SET pessoas = $2, updated_at = NOW() WHERE id = $1',
        couvert
          ? [destino.id, pessoas, couvert.unit, couvert.pessoas, couvert.motivo, couvert.por]
          : [destino.id, pessoas]
      );
      const motivo = `Juntada à comanda ${destinoN}`;
      await client.query(
        comCancel
          ? `UPDATE pdv_comandas
                SET status = 'cancelled', closed_at = NOW(), merged_into = $2, cancel_reason = $3, cancelled_by = $4
              WHERE id = $1`
          : `UPDATE pdv_comandas SET status = 'cancelled', closed_at = NOW(), merged_into = $2 WHERE id = $1`,
        comCancel ? [origem.id, destino.id, motivo, userId] : [origem.id, destino.id]
      );
      return carregarAberta(client, companyId, destinoN, comNome, comVenda, comCancel, true);
    });
    res.json({ comanda });
  } catch (err) {
    falhar(res, err, 'POST:juntar');
  }
});

// ─── PUT /comandas/:number/couvert ───────────────────────────
// { unit, pessoas, motivo? }. unit 0 ou null tira o couvert. O primeiro
// lancamento nao pede motivo; mudar (ou tirar) um couvert que ja existia
// pede (400 COUVERT_SEM_MOTIVO). Mandar o mesmo couvert de novo nao e
// mudanca. Grava quem lancou/mudou (couvert_por). Sem `pessoas`, vale o
// numero de pessoas da comanda.
router.put('/:number/couvert', async function (req, res) {
  const companyId = req.params.id;
  try {
    await salao.assertSalao(db, companyId, { escrita: true });
    const number = numeroDaComanda(req.params.number);
    if (!number) return res.status(400).json({ error: MSG_NUMERO, code: 'COMANDA_NUMBER_INVALID' });
    const body = req.body || {};
    let unit = 0;
    if (body.unit !== undefined && body.unit !== null && body.unit !== '') {
      unit = round2(Number(body.unit));
      if (!Number.isFinite(unit) || unit < 0 || unit > 99999) {
        return res.status(400).json({ error: 'Valor do couvert inválido.', code: 'COUVERT_INVALIDO' });
      }
    }
    let pessoas = salao.inteiroEntre(body.pessoas, 1, 999);
    if (Number.isNaN(pessoas)) {
      return res.status(400).json({ error: 'Informe quantas pessoas pagam o couvert.', code: 'COUVERT_PESSOAS_INVALIDAS' });
    }
    const motivo = motivoDoCancelamento(body.motivo);
    const userId = quemFez(req);
    const comNome = await temColunaNome(db);
    const comVenda = await temItemVenda(db);
    const comCancel = await temCancelamento(db);

    const comanda = await emTransacao(async (client) => {
      const { rows } = await client.query(
        `SELECT id, pessoas, couvert_unit, couvert_pessoas, couvert_sale_id FROM pdv_comandas
          WHERE company_id = $1 AND number = $2 AND status = 'open'
          FOR UPDATE`,
        [companyId, number]
      );
      if (!rows.length) throw erro(404, `Não há comanda ${number} aberta.`, 'COMANDA_NOT_FOUND');
      const c = rows[0];
      // Ja cobrado numa venda em partes: nao se ajusta (cancelar a venda
      // libera de novo).
      if (c.couvert_sale_id && (Number(c.couvert_unit) || 0) > 0) {
        throw erro(409, 'O couvert desta comanda já foi cobrado.', 'COUVERT_JA_COBRADO');
      }
      if (unit > 0 && !pessoas) pessoas = c.pessoas == null ? null : Number(c.pessoas);
      if (unit > 0 && !pessoas) {
        throw erro(400, 'Informe quantas pessoas pagam o couvert.', 'COUVERT_PESSOAS_INVALIDAS');
      }
      const antes = Number(c.couvert_unit) || 0;
      const existia = antes > 0;
      const igual = existia
        ? unit > 0 && round2(antes) === unit && Number(c.couvert_pessoas) === pessoas
        : !(unit > 0);
      if (!igual) {
        if (existia && !motivo) {
          throw erro(400, 'Conte o motivo para mudar o couvert.', 'COUVERT_SEM_MOTIVO');
        }
        await client.query(
          unit > 0
            ? `UPDATE pdv_comandas
                  SET couvert_unit = $2, couvert_pessoas = $3, couvert_motivo = $4, couvert_por = $5, updated_at = NOW()
                WHERE id = $1`
            // Tirar: valor e pessoas saem; motivo e autor ficam (por que tirou).
            : `UPDATE pdv_comandas
                  SET couvert_unit = NULL, couvert_pessoas = NULL, couvert_motivo = $2, couvert_por = $3, updated_at = NOW()
                WHERE id = $1`,
          unit > 0 ? [c.id, unit, pessoas, motivo, userId] : [c.id, motivo, userId]
        );
      }
      return carregarAberta(client, companyId, number, comNome, comVenda, comCancel, true);
    });
    res.json({ comanda });
  } catch (err) {
    falhar(res, err, 'PUT:couvert');
  }
});

module.exports = router;
module.exports.numeroDaComanda = numeroDaComanda;
module.exports.normalizarItens = normalizarItens;
module.exports.nomeDaComanda = nomeDaComanda;
module.exports.motivoDoCancelamento = motivoDoCancelamento;
module.exports.chaveDoEnvio = chaveDoEnvio;
module.exports._resetCache = _resetCache;
