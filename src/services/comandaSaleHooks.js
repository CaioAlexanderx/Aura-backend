// ============================================================
// AURA. — Comandas do Caixa: ganchos da venda (migrations 368 e 392)
//
// O Caixa manda POST /pdv/sale com `comanda_id`; afterSaleInsert roda DENTRO
// da transacao da venda:
//   - comanda de outra loja / inexistente -> 404 COMANDA_NOT_FOUND
//   - comanda que nao esta aberta          -> 409 COMANDA_NOT_OPEN
//   (os dois revertem a venda inteira: cobrar duas vezes a mesma comanda e
//    pior do que pedir para abrir de novo)
//   Sem comanda_id: retorna null SEM tocar o banco (venda comum igual).
//
// FECHAMENTO PARCIAL (392, card tc-04, 17/10/2026): a venda pode levar
// `comanda_item_ids` (os itens cobrados) e, para cobrar so parte de uma
// linha, `comanda_item_qty` ({id: quantidade}).
//   - sem comanda_item_ids: cobra TODOS os itens pendentes e fecha a
//     comanda (o comportamento de antes);
//   - com comanda_item_ids: so esses itens ficam ligados a venda
//     (pdv_comanda_items.sale_id). Linha cobrada em parte e dividida: a
//     original fica com o que sobra (pendente) e nasce uma linha com a parte
//     cobrada, ligada a venda. A comanda fecha quando nao sobra item
//     pendente; senao continua aberta e a resposta leva comanda_open: true.
//   - item que ja foi cobrado (ou tirado da comanda) -> 409, a venda inteira
//     volta. A trava e a da linha da comanda (FOR UPDATE) mais a dos itens
//     pendentes: duas vendas da mesma comanda acontecem uma depois da outra,
//     e a segunda ja enxerga o item cobrado pela primeira.
//
// afterSaleCancel: a venda foi cancelada -> os itens dela voltam a ficar
// pendentes (sale_id NULL) e a comanda que estava fechada volta a ficar
// aberta, para cobrar de novo. Se o mesmo numero ja foi reaberto nesse meio
// tempo, ela vira 'cancelled' (o indice parcial so admite uma aberta por
// numero) — regra da 368, mantida.
//
// Deploy parcial:
//   - sem a 368 (42P01): venda sem comanda_id nunca chega aqui; com
//     comanda_id, 409 COMANDA_UNAVAILABLE.
//   - sem a 392 (coluna sale_id nos itens): sem comanda_item_ids (ou com
//     todos os itens inteiros) fecha a comanda inteira como antes; cobranca
//     parcial responde 409 COMANDA_PARCIAL_UNAVAILABLE.
//   - sem a 511 (cancelled_at nos itens): nenhum item esta cancelado; os
//     SQL sao os de antes, sem o filtro.
//   As sondagens tem cache module-level ("existe" fica; "nao existe" e
//   reperguntado depois de 60 s).
//
// ITEM CANCELADO (511, Adegas e Bares fase 0, 16/12/2026): o item cancelado
// na comanda continua na tabela (cancelled_at preenchido) e NUNCA entra na
// venda: nao conta como pendente, nao recebe sale_id no "cobrar tudo", nao
// segura a comanda aberta e, pedido pelo id, responde 409
// COMANDA_ITEM_CANCELLED (a venda inteira volta).
//
// SALAO (512, Adegas e Bares fase 1, 16/12/2026): a linha cobrada em parte
// nasce com a MESMA rodada da original (a conta da mesa agrupa por rodada).
// Sem a 512 o INSERT e o de antes. temSalao() e a sonda da 512 para as rotas
// da comanda e das mesas (pdv_comanda_items.rodada, a ultima coluna criada).
//
// BAR E COZINHA (513, Adegas e Bares fase 2, 17/12/2026): a linha cobrada em
// parte leva tambem a observacao do item (`obs`), sondada como a rodada (sem
// a 513 o INSERT e o de antes). O preparo (pdv_comanda_preparo, item_id
// unico) fica na linha ORIGINAL, a que continua pendente: a parte cobrada
// nasce sem preparo e o cartao do bar segue com a quantidade do lancamento
// (congelada no preparo). Nada aqui mexe no preparo.
//
// COUVERT COBRADO UMA VEZ SO (512): o Caixa cobra o couvert como uma linha
// sem produto "Couvert artístico (4 × R$ 15,00)". Com essa linha na venda e
// couvert na comanda, a venda grava pdv_comandas.couvert_sale_id. Couvert ja
// cobrado e a linha de novo: 409 COUVERT_JA_COBRADO (a venda inteira volta;
// o garcom pode ter lancado uma rodada no meio e a comanda seguiu aberta).
// Venda que FECHA a comanda com couvert nao cobrado e sem a linha: 409
// COUVERT_FORA_DA_VENDA (so o Caixa antigo, que nao conhece o couvert, cai
// aqui; o novo sempre manda a linha). Cancelar a venda zera o
// couvert_sale_id que aponta para ela.
//
// ISENCAO DE ESTOQUE (512): pendentesPorProduto() diz quanto de cada
// produto/variacao esta pendente na comanda; a venda (routes/pdv.js) so
// deixa passar sem estoque ate essa quantidade.
// ============================================================
'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ITENS_COBRADOS = 500;

const round3 = (n) => Math.round(n * 1000) / 1000;

function erro(statusCode, code, message) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.code = code;
  return e;
}

let _tabelaExiste = null;
let _tabelaCheckedAt = 0;

async function tabelaExiste(q) {
  const now = Date.now();
  if (_tabelaExiste === true) return true;
  if (_tabelaExiste === false && (now - _tabelaCheckedAt) < 60000) return false;
  try {
    const r = await q.query("SELECT to_regclass('public.pdv_comandas') IS NOT NULL AS ok");
    _tabelaExiste = !!(r && r.rows && r.rows[0] && r.rows[0].ok);
  } catch (e) {
    _tabelaExiste = false;
  }
  _tabelaCheckedAt = now;
  return _tabelaExiste;
}

// pdv_comanda_items.sale_id (392) existe?
let _temItemVenda = null;
let _itemVendaCheckedAt = 0;

async function temItemVenda(q) {
  if (_temItemVenda === true) return true;
  const now = Date.now();
  if (_temItemVenda === false && (now - _itemVendaCheckedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'pdv_comanda_items'
            AND column_name = 'sale_id'
       ) AS item_venda`
    );
    _temItemVenda = !!(r && r.rows && r.rows[0] && r.rows[0].item_venda);
  } catch (e) {
    _temItemVenda = false;
  }
  _itemVendaCheckedAt = now;
  return _temItemVenda;
}

// pdv_comanda_items.cancelled_at (511) existe? A 511 traz junto o motivo, o
// autor e a tabela pdv_comanda_envios (reenvio sem duplicar): um "sim" aqui
// vale para tudo isso.
let _temCancelamento = null;
let _cancelamentoCheckedAt = 0;

async function temCancelamento(q) {
  if (_temCancelamento === true) return true;
  const now = Date.now();
  if (_temCancelamento === false && (now - _cancelamentoCheckedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'pdv_comanda_items'
            AND column_name = 'cancelled_at'
       ) AS cancelamento`
    );
    _temCancelamento = !!(r && r.rows && r.rows[0] && r.rows[0].cancelamento === true);
  } catch (e) {
    _temCancelamento = false;
  }
  _cancelamentoCheckedAt = now;
  return _temCancelamento;
}

// pdv_comanda_items.rodada (512) existe? A 512 traz junto as mesas, o
// couvert e o merged_into: um "sim" aqui vale para tudo isso.
let _temSalao = null;
let _salaoCheckedAt = 0;

async function temSalao(q) {
  if (_temSalao === true) return true;
  const now = Date.now();
  if (_temSalao === false && (now - _salaoCheckedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'pdv_comanda_items'
            AND column_name = 'rodada'
       ) AS salao`
    );
    _temSalao = !!(r && r.rows && r.rows[0] && r.rows[0].salao === true);
  } catch (e) {
    _temSalao = false;
  }
  _salaoCheckedAt = now;
  return _temSalao;
}

/** Filtro SQL do item valendo (nao cancelado). '' sem a 511: SQL de antes. */
function soValendo(comCancelamento, alias) {
  return comCancelamento ? ` AND ${alias ? alias + '.' : ''}cancelled_at IS NULL` : '';
}

// A linha do couvert que o Caixa poe no carrinho: sem produto, nome
// comecando por "Couvert artístico" (com ou sem acento, qualquer caixa).
function ehLinhaDeCouvert(item) {
  if (!item || item.product_id) return false;
  const nome = String(item.product_name_snapshot || item.name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  return nome.startsWith('couvert artistico');
}

function vendaTemLinhaDeCouvert(body) {
  return !!(body && Array.isArray(body.items) && body.items.some(ehLinhaDeCouvert));
}

const MSG_COUVERT_JA_COBRADO = 'O couvert desta comanda já foi cobrado.';
const MSG_COUVERT_FORA_DA_VENDA = 'Esta comanda tem um couvert que não está nesta venda. Cancele a cobrança e cobre a comanda de novo. Se repetir, atualize o Caixa.';

/**
 * Quanto de cada produto/variacao esta pendente (nao cobrado, nao cancelado)
 * na comanda ABERTA `body.comanda_id` desta loja. Com comanda_item_ids, so
 * esses itens (e a quantidade de comanda_item_qty, quando vier).
 * @returns {Promise<Map<string, number>>} chave "product_id:variant_id" ('' sem
 *   variacao). Vazio quando nao ha comanda, ela nao e desta loja ou nao esta
 *   aberta (o gancho da venda recusa esses casos depois).
 */
async function pendentesPorProduto(client, { companyId, body }) {
  const out = new Map();
  const comandaId = body && body.comanda_id ? String(body.comanda_id) : null;
  if (!comandaId || !UUID_RE.test(comandaId)) return out;
  if (!(await tabelaExiste(client))) return out;
  let pedidos = null;
  try { pedidos = itensCobrados(body); } catch (_) { return out; }
  const comItemVenda = await temItemVenda(client);
  const valendo = soValendo(await temCancelamento(client), 'i');
  const { rows } = await client.query(
    `SELECT i.id, i.product_id, i.variant_id, i.quantity
       FROM pdv_comanda_items i
       JOIN pdv_comandas c ON c.id = i.comanda_id
      WHERE c.id = $1 AND c.company_id = $2 AND c.status = 'open'
        AND i.product_id IS NOT NULL${comItemVenda ? ' AND i.sale_id IS NULL' : ''}${valendo}`,
    [comandaId, companyId]
  );
  const pedidoPorId = pedidos ? new Map(pedidos.map((p) => [p.id, p])) : null;
  for (const r of rows) {
    let qtd = Number(r.quantity) || 0;
    if (pedidoPorId) {
      const p = pedidoPorId.get(String(r.id).toLowerCase());
      if (!p) continue;
      if (p.quantity != null) qtd = Math.min(qtd, p.quantity);
    }
    const chave = `${r.product_id}:${r.variant_id || ''}`;
    out.set(chave, round3((out.get(chave) || 0) + qtd));
  }
  return out;
}

function _resetCache() {
  _tabelaExiste = null; _tabelaCheckedAt = 0;
  _temItemVenda = null; _itemVendaCheckedAt = 0;
  _temCancelamento = null; _cancelamentoCheckedAt = 0;
  _temSalao = null; _salaoCheckedAt = 0;
}

/**
 * Le `comanda_item_ids` / `comanda_item_qty` do corpo da venda.
 * @returns {null | Array<{id: string, quantity: number|null}>} null = todos
 *   os pendentes (campo ausente). quantity null = a linha inteira.
 */
function itensCobrados(body) {
  const raw = body ? body.comanda_item_ids : undefined;
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw erro(400, 'COMANDA_ITEMS_INVALID', 'Marque pelo menos um item da comanda para cobrar.');
  }
  if (raw.length > MAX_ITENS_COBRADOS) {
    throw erro(400, 'COMANDA_ITEMS_INVALID', `Cobre até ${MAX_ITENS_COBRADOS} itens por vez.`);
  }
  const qtds = body.comanda_item_qty && typeof body.comanda_item_qty === 'object' && !Array.isArray(body.comanda_item_qty)
    ? body.comanda_item_qty
    : {};
  const vistos = new Set();
  const out = [];
  for (const v of raw) {
    const id = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (!UUID_RE.test(id)) {
      throw erro(400, 'COMANDA_ITEMS_INVALID', 'Item da comanda inválido. Abra a comanda de novo pelo Caixa.');
    }
    if (vistos.has(id)) {
      throw erro(400, 'COMANDA_ITEMS_INVALID', 'O mesmo item da comanda veio duas vezes na venda.');
    }
    vistos.add(id);
    let quantity = null;
    const q = qtds[id] !== undefined ? qtds[id] : qtds[v];
    if (q !== undefined && q !== null) {
      quantity = round3(Number(q));
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw erro(400, 'COMANDA_ITEMS_INVALID', 'Quantidade inválida para um item da comanda.');
      }
    }
    out.push({ id, quantity });
  }
  return out;
}

async function fecharComanda(client, { comandaId, saleId, pct }) {
  await client.query(
    `UPDATE pdv_comandas
        SET status = 'closed', closed_at = NOW(), sale_id = $1, service_fee_pct = $2
      WHERE id = $3`,
    [saleId, pct, comandaId]
  );
}

async function ligarVenda(client, { comandaId, saleId, companyId }) {
  await client.query(
    'UPDATE sales SET comanda_id = $1 WHERE id = $2 AND company_id = $3',
    [comandaId, saleId, companyId]
  );
}

/**
 * @returns {Promise<null | {comanda_id: string, comanda_number: number, comanda_open?: true}>}
 */
async function afterSaleInsert(client, { companyId, sale, body }) {
  const comandaId = body && body.comanda_id ? String(body.comanda_id) : null;
  if (!comandaId) return null;
  if (!UUID_RE.test(comandaId)) {
    throw erro(400, 'COMANDA_INVALID', 'Comanda inválida. Abra a comanda de novo pelo Caixa.');
  }
  const pedidos = itensCobrados(body);
  if (!(await tabelaExiste(client))) {
    throw erro(409, 'COMANDA_UNAVAILABLE', 'As comandas ainda não estão disponíveis. Tente de novo em instantes.');
  }
  const comItemVenda = await temItemVenda(client);
  const valendo = soValendo(await temCancelamento(client));
  // 512: a linha partida leva a rodada junto; 513: e a observacao. Sondadas
  // antes de qualquer escrita (um 42703 abortaria a transacao da venda).
  // barCozinha e carregado aqui dentro: salao.js (que ele usa) importa este
  // arquivo, e no topo seria um require circular.
  const { temBarCozinha } = require('./barCozinha');
  const comSalao = await temSalao(client);
  const copiadas = `${comSalao ? ', rodada' : ''}${(await temBarCozinha(client)) ? ', obs' : ''}`;

  const { rows } = await client.query(
    `SELECT id, number, status FROM pdv_comandas
      WHERE id = $1 AND company_id = $2
      FOR UPDATE`,
    [comandaId, companyId]
  );
  if (!rows.length) throw erro(404, 'COMANDA_NOT_FOUND', 'Comanda não encontrada nesta loja.');
  const comanda = rows[0];
  if (comanda.status !== 'open') {
    throw erro(409, 'COMANDA_NOT_OPEN', `A comanda ${comanda.number} já foi fechada. Confira em Vendas antes de cobrar de novo.`);
  }

  let pct = Number(body.comanda_service_fee_pct);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) pct = 0;
  const resposta = { comanda_id: comanda.id, comanda_number: Number(comanda.number) };

  // ── Couvert (512) ─────────────────────────────────────────────
  // A linha da comanda ja esta travada (FOR UPDATE acima).
  const comLinhaDeCouvert = vendaTemLinhaDeCouvert(body);
  let couvertPendente = false;
  if (comSalao) {
    const { rows: cv } = await client.query(
      'SELECT couvert_unit, couvert_sale_id FROM pdv_comandas WHERE id = $1',
      [comanda.id]
    );
    const temCouvert = (Number(cv[0] && cv[0].couvert_unit) || 0) > 0;
    const pago = !!(cv[0] && cv[0].couvert_sale_id);
    if (temCouvert && comLinhaDeCouvert) {
      if (pago) throw erro(409, 'COUVERT_JA_COBRADO', MSG_COUVERT_JA_COBRADO);
      await client.query('UPDATE pdv_comandas SET couvert_sale_id = $1 WHERE id = $2', [sale.id, comanda.id]);
    }
    couvertPendente = temCouvert && !pago && !comLinhaDeCouvert;
  }
  // Antes de FECHAR a comanda: o couvert nao pode ficar para tras.
  const exigirCouvert = () => {
    if (!couvertPendente) return;
    console.warn(`[comandaSaleHooks] venda fecharia a comanda ${comanda.id} sem cobrar o couvert (Caixa desatualizado?)`);
    throw erro(409, 'COUVERT_FORA_DA_VENDA', MSG_COUVERT_FORA_DA_VENDA);
  };

  // ── Sem a 392: so a comanda inteira ───────────────────────────
  if (!comItemVenda) {
    if (pedidos) {
      const { rows: todos } = await client.query(
        'SELECT id, quantity FROM pdv_comanda_items WHERE comanda_id = $1' + valendo,
        [comanda.id]
      );
      const qtdPorId = new Map(todos.map((r) => [String(r.id).toLowerCase(), round3(Number(r.quantity))]));
      const inteira = pedidos.length === todos.length && pedidos.every(
        (p) => qtdPorId.has(p.id) && (p.quantity == null || p.quantity >= qtdPorId.get(p.id))
      );
      if (!inteira) {
        throw erro(409, 'COMANDA_PARCIAL_UNAVAILABLE', 'Cobrar só parte da comanda ainda não está disponível. Cobre a comanda inteira ou tente de novo em instantes.');
      }
    }
    exigirCouvert();
    await fecharComanda(client, { comandaId: comanda.id, saleId: sale.id, pct });
    await ligarVenda(client, { comandaId: comanda.id, saleId: sale.id, companyId });
    return resposta;
  }

  // ── Com a 392 ─────────────────────────────────────────────────
  // Os pendentes, travados. A linha da comanda ja serializa as vendas; esta
  // trava cobre quem mexe no item sem passar pela comanda (tirar item).
  const { rows: pendentes } = await client.query(
    `SELECT id, quantity FROM pdv_comanda_items
      WHERE comanda_id = $1 AND sale_id IS NULL${valendo}
      ORDER BY seq ASC
      FOR UPDATE`,
    [comanda.id]
  );

  if (!pedidos) {
    // Tudo o que esta pendente vai nesta venda (comportamento de antes). O
    // cancelado (511) fica de fora.
    exigirCouvert();
    await client.query(
      'UPDATE pdv_comanda_items SET sale_id = $1 WHERE comanda_id = $2 AND sale_id IS NULL' + valendo,
      [sale.id, comanda.id]
    );
    await fecharComanda(client, { comandaId: comanda.id, saleId: sale.id, pct });
    await ligarVenda(client, { comandaId: comanda.id, saleId: sale.id, companyId });
    return resposta;
  }

  const porId = new Map(pendentes.map((r) => [String(r.id).toLowerCase(), r]));
  const faltando = pedidos.filter((p) => !porId.has(p.id));
  if (faltando.length) {
    const { rows: cobrados } = await client.query(
      `SELECT id FROM pdv_comanda_items
        WHERE comanda_id = $1 AND id = ANY($2::uuid[]) AND sale_id IS NOT NULL`,
      [comanda.id, faltando.map((p) => p.id)]
    );
    if (cobrados.length) {
      throw erro(409, 'COMANDA_ITEM_ALREADY_CHARGED', `Um dos itens da comanda ${comanda.number} já foi cobrado. Abra a comanda de novo para ver o que falta.`);
    }
    if (valendo) {
      const { rows: cancelados } = await client.query(
        `SELECT id FROM pdv_comanda_items
          WHERE comanda_id = $1 AND id = ANY($2::uuid[]) AND cancelled_at IS NOT NULL`,
        [comanda.id, faltando.map((p) => p.id)]
      );
      if (cancelados.length) {
        throw erro(409, 'COMANDA_ITEM_CANCELLED', `Um dos itens foi cancelado na comanda ${comanda.number}. Abra a comanda de novo para ver o que falta.`);
      }
    }
    throw erro(409, 'COMANDA_ITEM_NOT_FOUND', `Um dos itens não está mais na comanda ${comanda.number}. Abra a comanda de novo para ver o que falta.`);
  }

  let restam = pendentes.length;
  for (const p of pedidos) {
    const linha = porId.get(p.id);
    const tem = round3(Number(linha.quantity));
    if (p.quantity == null || p.quantity === tem) {
      await client.query('UPDATE pdv_comanda_items SET sale_id = $1 WHERE id = $2', [sale.id, linha.id]);
      restam -= 1;
      continue;
    }
    if (p.quantity > tem) {
      throw erro(409, 'COMANDA_ITEM_QTY_INVALID', `Quantidade maior do que a lançada na comanda ${comanda.number}. Abra a comanda de novo.`);
    }
    // Parte da linha: a original fica com o que sobra (pendente) e a parte
    // cobrada nasce numa linha propria, ligada a venda.
    await client.query(
      'UPDATE pdv_comanda_items SET quantity = $1 WHERE id = $2',
      [round3(tem - p.quantity), linha.id]
    );
    await client.query(
      `INSERT INTO pdv_comanda_items
         (comanda_id, company_id, product_id, variant_id, name, unit, quantity, unit_price, added_by, created_at, sale_id${copiadas})
       SELECT comanda_id, company_id, product_id, variant_id, name, unit, $1, unit_price, added_by, created_at, $2${copiadas}
         FROM pdv_comanda_items WHERE id = $3`,
      [p.quantity, sale.id, linha.id]
    );
  }

  if (restam <= 0) {
    exigirCouvert();
    await fecharComanda(client, { comandaId: comanda.id, saleId: sale.id, pct });
  }
  await ligarVenda(client, { comandaId: comanda.id, saleId: sale.id, companyId });
  return restam > 0 ? { ...resposta, comanda_open: true } : resposta;
}

/**
 * @returns {Promise<{comandas_reopened: number}>}
 */
async function afterSaleCancel(client, { companyId, saleId }) {
  const vazio = { comandas_reopened: 0 };
  if (!saleId) return vazio;
  if (!(await tabelaExiste(client))) return vazio;
  const comItemVenda = await temItemVenda(client);

  // 512: o couvert que esta venda cobrou volta a ficar por cobrar.
  if (await temSalao(client)) {
    await client.query(
      'UPDATE pdv_comandas SET couvert_sale_id = NULL WHERE couvert_sale_id = $1 AND company_id = $2',
      [saleId, companyId]
    );
  }

  // A comanda que esta venda fechou (368) e as que tem itens cobrados por
  // ela (392, cobranca parcial — a comanda pode estar aberta ainda).
  const { rows } = comItemVenda
    ? await client.query(
        `SELECT id, number, status FROM pdv_comandas
          WHERE company_id = $2
            AND (sale_id = $1 OR id IN (SELECT comanda_id FROM pdv_comanda_items WHERE sale_id = $1))
          FOR UPDATE`,
        [saleId, companyId]
      )
    : await client.query(
        `SELECT id, number, status FROM pdv_comandas
          WHERE sale_id = $1 AND company_id = $2 AND status = 'closed'
          FOR UPDATE`,
        [saleId, companyId]
      );
  if (!rows.length) return vazio;

  if (comItemVenda) {
    // Os itens desta venda voltam a ficar pendentes na comanda.
    await client.query(
      'UPDATE pdv_comanda_items SET sale_id = NULL WHERE sale_id = $1 AND company_id = $2',
      [saleId, companyId]
    );
  }

  let reopened = 0;
  for (const c of rows) {
    if (c.status !== 'closed') continue;
    const { rows: outra } = await client.query(
      `SELECT 1 FROM pdv_comandas
        WHERE company_id = $1 AND number = $2 AND status = 'open' AND id <> $3
        LIMIT 1`,
      [companyId, c.number, c.id]
    );
    if (outra.length) {
      // O numero ja esta em uso de novo: esta nao pode voltar a ficar aberta.
      await client.query(
        `UPDATE pdv_comandas SET status = 'cancelled', sale_id = NULL WHERE id = $1`, [c.id]
      );
    } else {
      await client.query(
        `UPDATE pdv_comandas SET status = 'open', closed_at = NULL, sale_id = NULL, service_fee_pct = 0 WHERE id = $1`,
        [c.id]
      );
      reopened += 1;
    }
  }
  return { comandas_reopened: reopened };
}

module.exports = {
  afterSaleInsert, afterSaleCancel, tabelaExiste, temItemVenda, temCancelamento, temSalao, soValendo, itensCobrados,
  pendentesPorProduto, ehLinhaDeCouvert, vendaTemLinhaDeCouvert, _resetCache,
};
