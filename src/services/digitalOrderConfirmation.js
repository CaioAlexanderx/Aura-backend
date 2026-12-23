// ============================================================
// AURA. — Service: Confirmacao de Pedido do Canal Digital
//
// Centraliza as 4 acoes que rolam quando um pedido digital vira 'confirmed':
//   1. BAIXA DE ESTOQUE: deduz product_variants.stock_qty (se item tem variant)
//      ou products.stock_qty. Idempotente via flag digital_orders.stock_deducted.
//   2. MATCH/CRIA CLIENTE: busca em customers da empresa por phone normalizado
//      (so digitos). Se acha: linka pedido + atualiza counters/last_purchase_at.
//      Se nao: cria novo cliente. Salva customer_id em digital_orders.
//   3. LANCAMENTO FINANCEIRO: cria transaction (income/confirmed/Canal Digital)
//      com idempotency_key = 'digital-order-{order_id}'. Se ja existe, skip.
//      Salva transaction_id em digital_orders.
//   4. NFCe AUTOMATICA (se nfce_requested): emite via nfceEmissionService.
//      Skip silencioso se NFCe nao configurada na empresa. Salva nfce_id.
//
// TUDO DENTRO DE UMA TRANSACAO SQL — atomicidade garantida. Se qualquer
// passo falhar, ROLLBACK e nada parcial fica.
//
// Idempotente: pode ser chamado multiplas vezes pro mesmo pedido sem
// duplicar (cada passo checa o flag/coluna correspondente).
//
// Uso: chamado em 2 pontos:
//   - routes/digitalOrders.js POST /:oid/approve-payment (Pix manual confirmado)
//   - routes/storefront.js   POST /:slug/order (on_delivery — cria ja confirmed)
//
// 01/09/2026 — ESTOQUE BAIXO. A baixa do passo 2 e a unica consequencia da
// venda online que a lojista NAO via em lugar nenhum: o produto atravessava o
// minimo em silencio e ela so descobria no proximo pedido, sem estoque. O
// UPDATE agora devolve o estado pos-baixa e, DEPOIS do COMMIT, emitimos
// 'loja_estoque_baixo' para os que CRUZARAM a linha nesta venda (estavam
// acima do minimo, ficaram no minimo ou abaixo). "Cruzou", e nao "esta
// baixo", porque senao todo pedido seguinte do mesmo produto repetiria o
// aviso ate alguem repor — o sino viraria ruido e ela pararia de olhar.
//
// Fora do COMMIT de proposito: notificar nunca pode derrubar (nem atrasar,
// nem manter transacao aberta durante) o fluxo que baixa estoque e lanca
// financeiro. Vale so para item sem variante — product_variants nao tem
// stock_min, entao para variante nao existe "linha" para cruzar.
// ============================================================
'use strict';

const db = require('../config/database');
const { emitForDigitalOrder } = require('./nfceEmissionService');
const lojaEvents = require('./lojaEvents');
const { FORMA_NO_FINANCEIRO } = require('./pagarNaEntrega');
const tirarDaFila = require('./tirarDaFila');
const kits = require('./kits');

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

/**
 * Historico do estoque: uma linha 'out' em stock_movements por item baixado,
 * no mesmo formato da venda do Caixa (reference_type identifica o pedido).
 * Antes (ate 26/11/2026) a baixa do pedido da loja online e da entrega do
 * orcamento mexia no estoque sem deixar rastro no historico.
 */
async function registrarMovimentoDaBaixa(client, order, item, productId) {
  if (!productId) return;
  await client.query(
    `INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id, reference_type, notes)
     SELECT p.id, p.company_id, 'out', $2, $3, $4, 'digital_order', $5
       FROM products p WHERE p.id = $1`,
    [productId, item.quantity, item.variant_id || null, order.id,
      `Baixa do pedido ${order.order_number || ''}`.trim()]
  );
}

/**
 * 18/12/2026 (Perfumaria fase 2, 517): o produto que a baixa nao achou pode
 * ser um kit montado na hora (o UPDATE pula esses): sai como componentes.
 * So roda quando o UPDATE nao devolveu linha; pedido sem kit nao consulta nada.
 */
async function baixarKitNaHora(client, order, item) {
  const { rows } = await client.query(
    `SELECT id, name FROM products WHERE id = $1 AND kit_modo = 'na_hora'`, [item.product_id]);
  if (!rows || !rows[0]) return;
  await kits.baixarComponentes(client, {
    linhas: [{ kitProductId: rows[0].id, kitNome: rows[0].name, quantidade: Number(item.quantity) }],
    referenceId: order.id, referenceType: 'digital_order',
  });
}

/**
 * Passo 2: a baixa de estoque do pedido, com o pedido JA travado (FOR UPDATE)
 * na transacao de quem chama. Idempotente: so baixa quando
 * stock_deducted NAO e verdadeiro, e grava o marcador junto. Variante baixa
 * product_variants; sem variante, products (saldo pode ficar negativo, D5).
 * E o caminho unico da baixa: a confirmacao da loja online e a entrega do
 * pedido de orcamento (entregaDoPedidoDeOrcamento.js) passam por aqui.
 *
 * @param {object} client  client do pool dentro de uma transacao
 * @param {object} order   linha de digital_orders lida com FOR UPDATE
 * @param {object[]} [items] linhas de digital_order_items (le se nao vier)
 * @returns {Promise<{crossedMinimum: object[], baixou: boolean}>}
 */
async function baixarEstoqueDoPedido(client, order, items) {
  const crossedMinimum = [];
  if (order.stock_deducted) return { crossedMinimum, baixou: false };
  if (!items) {
    ({ rows: items } = await client.query(
      `SELECT * FROM digital_order_items WHERE order_id = $1`, [order.id]));
  }
  const orderId = order.id;
  for (const item of items) {
    if (item.variant_id) {
      // Variante: deduz product_variants.stock_qty
      const { rows: vr } = await client.query(
        `UPDATE product_variants
            SET stock_qty = stock_qty - $1
          WHERE id = $2
      RETURNING product_id`,
        [item.quantity, item.variant_id]
      );
      await registrarMovimentoDaBaixa(client, order, item, (vr[0] && vr[0].product_id) || item.product_id);
    } else if (item.product_id) {
      // Produto sem variante: deduz products.stock_qty
      const { rows: after } = await client.query(
        `UPDATE products
            SET stock_qty = stock_qty - $1,
                updated_at = NOW()
          WHERE id = $2 AND kit_modo IS DISTINCT FROM 'na_hora'
      RETURNING id, name, stock_qty, stock_min`,
        [item.quantity, item.product_id]
      );
      const p = after[0];
      if (!p) await baixarKitNaHora(client, order, item);
      if (p) await registrarMovimentoDaBaixa(client, order, item, item.product_id);
      if (p && Number(p.stock_min) > 0 &&
          Number(p.stock_qty) <= Number(p.stock_min) &&
          Number(p.stock_qty) + Number(item.quantity) > Number(p.stock_min)) {
        crossedMinimum.push(p);
      }
    }
  }
  await client.query(
    `UPDATE digital_orders SET stock_deducted = TRUE WHERE id = $1`,
    [orderId]
  );

  return { crossedMinimum, baixou: true };
}

/**
 * Os passos 2 a 5 (baixa, cliente, lancamento, NFC-e) com o pedido JA
 * travado (FOR UPDATE) dentro da transacao de quem chama. Nao faz BEGIN
 * nem COMMIT. Idempotente: cada passo confere o seu marcador.
 *
 * @param {object} client  client do pool dentro de uma transacao
 * @param {object} order   linha de digital_orders lida com FOR UPDATE
 * @param {object} [opts]
 * @param {boolean} [opts.aReceber] tq-44 (29/10/2026): pagar na entrega
 *   aceito pela lojista. O lancamento nasce 'pending' (a receber), sem
 *   paid_at, na forma que a cliente escolheu; quem quita e o "entregue".
 * @returns {Promise<object>} o que os avisos pos-COMMIT precisam
 */
async function aplicarConfirmacao(client, order, { aReceber = false } = {}) {
  const orderId = order.id;
  // C1: pedido pago volta a Fila. Um pedido tirado antes do Pix ficaria
  // escondido depois do pagamento e ninguem produziria. Na mesma transacao
  // (o pedido ja esta travado aqui), na ordem pedido -> marca.
  await tirarDaFila.devolverNaConfirmacao(client, order);
  const { rows: items } = await client.query(
      `SELECT * FROM digital_order_items WHERE order_id = $1`, [orderId]);

    // ── 2. BAIXA DE ESTOQUE (idempotente via stock_deducted flag) ──
    // crossedMinimum: produtos que ATRAVESSARAM o estoque minimo nesta venda.
    // Enviado ao sino depois do COMMIT (ver cabecalho).
    const { crossedMinimum } = await baixarEstoqueDoPedido(client, order, items);

    // ── 3. MATCH/CRIA CLIENTE (por phone normalizado) ──────────
    let clienteNovo = false;
    let customerId = order.customer_id;
    if (!customerId) {
      const phoneNorm = normalizePhone(order.customer_phone);

      if (phoneNorm) {
        // Tenta achar cliente existente: phone igual (apos normalizar) na mesma empresa
        const { rows: existing } = await client.query(
          `SELECT id, name, email
             FROM customers
            WHERE company_id = $1
              AND regexp_replace(COALESCE(phone, ''), '\D', '', 'g') = $2
            LIMIT 1`,
          [order.company_id, phoneNorm]
        );

        if (existing.length) {
          customerId = existing[0].id;
          // Atualiza name/email se vazios + counters + last_purchase_at
          await client.query(
            `UPDATE customers SET
                name             = CASE WHEN COALESCE(name,'') = '' THEN $1 ELSE name END,
                email            = COALESCE(NULLIF(email, ''), $2),
                total_purchases  = COALESCE(total_purchases, 0) + 1,
                total_spent      = COALESCE(total_spent, 0)     + $3,
                last_purchase_at = NOW(),
                first_purchase_at = COALESCE(first_purchase_at, NOW()),
                updated_at       = NOW()
              WHERE id = $4`,
            [order.customer_name, order.customer_email, order.total, customerId]
          );
        } else {
          // Cria novo cliente
          // 01/09/2026: "nao achei pelo telefone" e literalmente o PRIMEIRO
          // pedido deste cliente. Guardamos a flag e avisamos apos o COMMIT
          // (grupo B — 'loja_novo_cliente').
          clienteNovo = true;
          const { rows: created } = await client.query(
            `INSERT INTO customers (
                company_id, name, phone, email,
                total_purchases, total_spent, last_purchase_at, first_purchase_at,
                is_active, lgpd_consent
              ) VALUES (
                $1, $2, $3, $4,
                1, $5, NOW(), NOW(),
                TRUE, FALSE
              ) RETURNING id`,
            [order.company_id, order.customer_name, order.customer_phone,
             order.customer_email, order.total]
          );
          customerId = created[0].id;
        }

        await client.query(
          `UPDATE digital_orders SET customer_id = $1 WHERE id = $2`,
          [customerId, orderId]
        );
      }
    }

    // ── 4. LANCAMENTO FINANCEIRO (idempotente via idempotency_key) ──
    let transactionId = order.transaction_id;
    if (!transactionId) {
      const idempotencyKey = 'digital-order-' + order.id;

      // Checa se ja existe
      const { rows: existing } = await client.query(
        `SELECT id FROM transactions WHERE idempotency_key = $1`,
        [idempotencyKey]
      );

      if (existing.length) {
        transactionId = existing[0].id;
      } else {
        const description = 'Pedido digital #' + (order.order_number || order.id.slice(0, 8));
        const formaNaEntrega = aReceber ? FORMA_NO_FINANCEIRO[order.pay_on_delivery_method] : null;
        const paymentMethod = formaNaEntrega ? formaNaEntrega :
                              order.payment_method === 'pix' ? 'pix' :
                              order.payment_method === 'on_delivery' ? 'cash' :
                              order.payment_method || null;

        // A receber (tq-44): status 'pending' e paid_at NULL. O resto do
        // lancamento e igual ao do pedido pago, para o Financeiro achar os
        // dois do mesmo jeito.
        const { rows: created } = await client.query(
          `INSERT INTO transactions (
              company_id, idempotency_key, type, status,
              amount, description, category,
              due_date, paid_at, payment_method
            ) VALUES (
              $1, $2, 'income', ${aReceber ? "'pending'" : "'confirmed'"},
              $3, $4, 'Canal Digital',
              CURRENT_DATE, ${aReceber ? 'NULL' : 'NOW()'}, $5
            ) RETURNING id`,
          [order.company_id, idempotencyKey, order.total, description, paymentMethod]
        );
        transactionId = created[0].id;
      }

      await client.query(
        `UPDATE digital_orders SET transaction_id = $1 WHERE id = $2`,
        [transactionId, orderId]
      );
    }

    // ── 5. NFCe AUTOMATICA (se solicitada) ─────────────────────
    // Emite se cliente marcou checkbox 'Quero CPF na nota' OU informou CPF/CNPJ.
    // Se NFCe nao configurada na empresa, retorna skipped — nao bloqueia pedido.
    let nfceResult = null;
    let nfceFalhou = null;
    const wantsNfce = order.nfce_requested || (order.customer_cpf_cnpj && String(order.customer_cpf_cnpj).trim());
    if (wantsNfce && !order.nfce_id) {
      try {
        nfceResult = await emitForDigitalOrder({ orderId, dbClient: client });
        if (nfceResult.skipped) {
          console.warn('[orderConfirmation] NFCe skipped:', nfceResult.reason, 'order:', orderId);
        }
        // 22/12/2026: a emissao devolve 'erro'/'rejeitada' sem lancar, e isso
        // passava em silencio. Pendente por falta de NCM tem aviso proprio.
        if (nfceResult.status === 'erro' || nfceResult.status === 'rejeitada') {
          nfceFalhou = nfceResult.error_message || 'a nota não foi autorizada';
        }
      } catch (nfceErr) {
        // Nao falha o COMMIT por erro de NFCe — apenas log
        console.error('[orderConfirmation] NFCe emit error:', nfceErr.message);
        // 01/09/2026 (grupo B): este console.error era o unico lugar onde a
        // falha aparecia. O cliente pediu nota no checkout, a nota nao saiu e
        // ninguem ficava sabendo ate ele cobrar. Avisamos apos o COMMIT.
        // `skipped` NAO conta: e a empresa sem NFC-e configurada, que e o
        // caso da maioria — notificar isso seria ruido diario.
        nfceFalhou = nfceErr.message || 'erro na emissao';
      }
    }

    return { customerId, transactionId, nfceResult, nfceFalhou, clienteNovo, crossedMinimum };
}

/**
 * Avisos no sino depois do COMMIT (cliente novo, NFC-e que falhou, estoque
 * que cruzou o minimo). Nunca dentro da transacao: ver cabecalho.
 */
function avisarDepoisDaConfirmacao(order, r) {
    const orderId = order.id;
    const { clienteNovo, nfceFalhou, crossedMinimum } = r;
    // Fire-and-forget, ja fora da transacao. Um aviso por PEDIDO listando o
    // que cruzou o minimo (dedupe_key 'loja:estoque_baixo:<order_id>'), e nao
    // um por produto: a lojista quer uma linha "reponha isto", nao tres sinos.
    if (clienteNovo) {
      lojaEvents.emit('loja_novo_cliente', {
        id: orderId, company_id: order.company_id,
        order_number: order.order_number, customer_name: order.customer_name,
        total: order.total, vertical: order.vertical,
      });
    }

    if (r.nfceResult && r.nfceResult.status === 'pendente') {
      lojaEvents.emit('loja_nfce_falhou',
        { id: orderId, company_id: order.company_id },
        { body: `O cliente pediu nota fiscal, e ela está pendente: ${String(r.nfceResult.error_message || '').replace(/^A nota ficou pendente: /, '')}` });
    } else if (nfceFalhou) {
      lojaEvents.emit('loja_nfce_falhou',
        { id: orderId, company_id: order.company_id },
        { body: `O cliente pediu nota fiscal e a emissão falhou (${nfceFalhou}). Emita manualmente antes de entregar.` });
    }

    if (crossedMinimum.length) {
      const lista = crossedMinimum
        .map((p) => `${p.name} (${p.stock_qty} de mínimo ${p.stock_min})`)
        .join('; ');
      lojaEvents.emit('loja_estoque_baixo',
        { id: orderId, company_id: order.company_id },
        { body: `A venda online derrubou ${crossedMinimum.length === 1 ? 'um produto' : crossedMinimum.length + ' produtos'} até o estoque mínimo: ${lista}. Reponha antes de vender de novo.` });
    }
}

async function onOrderConfirmed(orderId) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // ── 1. Carrega pedido + items ──────────────────────────────
    const { rows: orders } = await client.query(
      `SELECT * FROM digital_orders WHERE id = $1 FOR UPDATE`, [orderId]);
    if (!orders.length) {
      await client.query('ROLLBACK');
      console.warn('[orderConfirmation] pedido nao encontrado:', orderId);
      return null;
    }
    const order = orders[0];

    if (order.status !== 'confirmed') {
      // Defensive: so processa se de fato confirmado
      await client.query('ROLLBACK');
      console.warn('[orderConfirmation] pedido nao esta confirmed (status=' + order.status + '):', orderId);
      return null;
    }

    const r = await aplicarConfirmacao(client, order);

    await client.query('COMMIT');

    avisarDepoisDaConfirmacao(order, r);

    return {
      customerId: r.customerId, transactionId: r.transactionId, stockDeducted: true,
      nfce: r.nfceResult, crossedMinimum: r.crossedMinimum,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[orderConfirmation] erro:', err.message);
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { onOrderConfirmed, aplicarConfirmacao, avisarDepoisDaConfirmacao, baixarEstoqueDoPedido };
