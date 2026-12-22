// ============================================================
// AURA. — Vinculo Transacao <-> Venda (mercadorias + vendedora)
//
// Quando uma transaction veio do PDV, sua idempotency_key tem
// formato "pdv-sale-{sale_uuid}". Esse arquivo expõe acoes
// extras pra editar a venda relacionada SEM quebrar o snapshot
// da transacao financeira.
//
// Rotas:
//   GET    /transactions/:tx_id/sale-details
//   POST   /transactions/:tx_id/sale-items           (adicionar produto - EXTRA C)
//   DELETE /transactions/:tx_id/sale-items/:item_id  (devolucao parcial)
//   PATCH  /transactions/:tx_id/seller               (mudar vendedora)
//
// 28/08/2026 — CREDIARIO (relato Eryca #1): "editar lancamento de venda nao
//   lista os produtos". A venda 100% fiada NAO gera 'pdv-sale-<id>' (pdv.js so
//   insere a receita quando cashAmount > 0); o unico lancamento dela e o
//   'A Receber' com chave 'pdv-credit-receivable-<saleId>' (ledger.js). O
//   extractSaleId antigo so casava 'pdv-sale-' -> has_sale=false -> a secao de
//   mercadorias sumia. Agora o vinculo cobre os dois formatos (incluindo o
//   saldo parcial 'pdv-credit-receivable-<saleId>-rest-<ts>').
//
//   Como o crediario tem ledger proprio (customer_credit_transactions +
//   credit_installments + credit_used), remover item NAO pode seguir o caminho
//   do dinheiro (deletar sale_item / mexer em transactions.amount na mao) —
//   isso deixaria divida e parcelas de pe. O DELETE delega ao motor oficial de
//   devolucao (services/credit/refund.js), o mesmo do botao "Devolver" do
//   detalhe da venda. Por simetria, adicionar produto fica BLOQUEADO no
//   crediario (nao existe motor de "aumentar a divida" pos-venda).
// ============================================================

const router = require('express').Router({ mergeParams: true });
const pool = require('../config/database');
const asyncHandler = require('../utils/asyncHandler');
const AppError = require('../errors/AppError');
const { refundCreditSale } = require('../services/credit/refund');
const valePresente = require('../services/valePresente');
// p-85 (08/11/2026, migration 427): preco efetivo (De/Por).
const { precoEfetivoDoProduto, precoEfetivoDaVariante, colunasPromo } = require('../services/precoEfetivo');
// 17/12/2026 (Perfumaria fase 0, migration 515): o tester nao entra na venda.
const apresentacoes = require('../services/apresentacoes');
// 18/12/2026 (Perfumaria fase 2, migration 517): kits.
const kits = require('../services/kits');
// 18/12/2026 (Perfumaria fase 1, migration 516): produto vencido (409
// PRODUTO_VENCIDO) so no modo 'trava'.
const lotes = require('../services/lotes');

/**
 * Promocao do produto (e da variante) para o item sem unit_price. Fora da
 * transacao e sem trava: so leitura. Qualquer falha (base sem a 427
 * inclusive) volta vazio = preco normal, como antes.
 */
async function lerPromocaoDoItem(productId, variantId) {
  const vazio = { produto: {}, variante: {} };
  try {
    const r = await pool.query(
      `SELECT ${colunasPromo('p')}, ${colunasPromo('pv', 'v_')}
         FROM products p
         LEFT JOIN product_variants pv ON pv.id = $2 AND pv.product_id = p.id
        WHERE p.id = $1`,
      [productId, variantId]
    );
    const row = r && r.rows && r.rows[0];
    if (!row) return vazio;
    return {
      produto: { promo_price: row.promo_price, promo_starts_at: row.promo_starts_at, promo_ends_at: row.promo_ends_at },
      variante: { promo_price: row.v_promo_price, promo_starts_at: row.v_promo_starts_at, promo_ends_at: row.v_promo_ends_at },
    };
  } catch (_) {
    return vazio;
  }
}
// Quais idempotency_key amarram um lancamento a uma venda — e de que origem
// ('pdv' = recebeu na hora / 'credit' = A Receber do crediario).
const { resolveSaleLink, extractSaleId } = require('../utils/saleLink');
// 06/10/2026: chave "vender sem estoque" — ver cabecalho do util.
const { vendaSemEstoqueLiberada } = require('../utils/vendaSemEstoque');
// INC-2026-11-18-02: servico (unit 'srv') nunca e barrado nem baixado por saldo.
const { ehUnidadeServico } = require('../services/notaDoItem');
// 25/11/2026 (RA-10): Pix pelo Recebe na Aura da venda que ficou sem itens.
const recebeVendaPix = require('../services/recebeVendaPix');
const condicionalVenda = require('../services/condicionalVenda');
// 17/11/2026 (B5a): a venda que concluiu um pedido do balcao nao se cancela.
const { recusaDoCancelamento } = require('../services/pedidoSaleHooks');

// Quanto ja foi devolvido/trocado por item da venda (troca_returned_items).
// Best-effort: em deploy parcial a tabela pode nao existir (42P01) -> tudo 0.
async function returnedQtyBySaleItem(client, saleId) {
  try {
    const { rows } = await client.query(
      `SELECT tri.original_sale_item_id AS item_id,
              COALESCE(SUM(tri.quantity), 0)::numeric AS returned_qty
         FROM troca_returned_items tri
         JOIN sales ts ON ts.id = tri.troca_sale_id
        WHERE tri.original_sale_id = $1
          AND COALESCE(ts.status, 'completed') != 'cancelled'
        GROUP BY tri.original_sale_item_id`,
      [saleId]
    );
    return new Map(rows.map(function(r) {
      return [r.item_id, parseFloat(r.returned_qty) || 0];
    }));
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return new Map();
    throw e;
  }
}

// GET /transactions/:tx_id/sale-details
// Retorna { has_sale, sale, items, customer, seller, available_employees }
// Se transaction nao for de venda, has_sale=false.
router.get('/transactions/:tx_id/sale-details', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const txId = req.params.tx_id;

  const txRes = await pool.query(
    `SELECT id, idempotency_key, employee_id, employee_name, amount, description
     FROM transactions WHERE id = $1 AND company_id = $2`,
    [txId, companyId]
  );
  if (!txRes.rows.length) throw new AppError('Lancamento nao encontrado', 404);
  const tx = txRes.rows[0];
  const link = resolveSaleLink(tx.idempotency_key);
  const saleId = link ? link.saleId : null;

  // Lista de funcionarios pra dropdown (ativos)
  const empRes = await pool.query(
    `SELECT id, name FROM employees WHERE company_id = $1 AND COALESCE(is_active, true) = true
     ORDER BY name`,
    [companyId]
  );
  const availableEmployees = empRes.rows;

  if (!saleId) {
    // Transacao nao vinculada a venda — so retorna info de funcionario
    return res.json({
      has_sale: false,
      transaction: {
        id: tx.id,
        amount: parseFloat(tx.amount),
        description: tx.description,
        employee_id: tx.employee_id,
        employee_name: tx.employee_name,
      },
      available_employees: availableEmployees,
    });
  }

  // Busca venda + itens + customer + seller
  const saleRes = await pool.query(
    `SELECT s.id, s.total_amount, s.discount_amount, s.payment_method, s.status,
            s.cancelled_at, s.created_at,
            s.customer_id, c.name AS customer_name, c.phone AS customer_phone,
            s.seller_id, s.seller_name, s.employee_id
     FROM sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE s.id = $1 AND s.company_id = $2`,
    [saleId, companyId]
  );
  if (!saleRes.rows.length) {
    // Venda foi deletada mas transacao continua — comporta como sem venda
    return res.json({
      has_sale: false,
      transaction: {
        id: tx.id,
        amount: parseFloat(tx.amount),
        description: tx.description,
        employee_id: tx.employee_id,
        employee_name: tx.employee_name,
      },
      available_employees: availableEmployees,
    });
  }
  const sale = saleRes.rows[0];

  const itemsRes = await pool.query(
    `SELECT si.id, si.product_id, si.variant_id, si.quantity,
            si.unit_price, si.discount, si.total_price,
            si.product_name_snapshot,
            p.name AS product_name, p.image_url
     FROM sale_items si
     LEFT JOIN products p ON p.id = si.product_id
     WHERE si.sale_id = $1
     ORDER BY si.id`,
    [saleId]
  );

  // 28/08/2026: no crediario a devolucao NAO apaga o sale_item — ela grava um
  // troca_returned_items e ancora uma venda type='devolucao'. Sem expor isso, a
  // tela mostraria o item como se ainda estivesse na venda e ofereceria
  // "remover" de novo (o motor barra com DOUBLE_RETURN_BLOCKED).
  const returnedMap = await returnedQtyBySaleItem(pool, saleId);
  const isCredit = link.source === 'credit';
  // 532: o mesmo bloco de GET /sales/:saleId; a chave so vem na venda que
  // vendeu ou usou vale. Leitura extra: se falhar, o detalhe abre sem ela (e
  // as rotas de produto recusam do mesmo jeito).
  const valeDaVenda = await valePresente.daVenda(pool, { companyId, saleId })
    .catch((e) => { console.error('[transactionSale] vale-presente do detalhe:', e.message); return null; });

  res.json({
    ...(valeDaVenda ? { vale_presente: valeDaVenda } : {}),
    has_sale: true,
    // Fonte do vinculo: 'pdv' (receita em dinheiro) ou 'credit' (A Receber).
    // O front usa pra trocar o texto da devolucao e esconder "adicionar produto".
    sale_source: link.source,
    transaction: {
      id: tx.id,
      amount: parseFloat(tx.amount),
      description: tx.description,
      employee_id: tx.employee_id,
      employee_name: tx.employee_name,
    },
    sale: {
      id: sale.id,
      total_amount: parseFloat(sale.total_amount),
      discount_amount: parseFloat(sale.discount_amount || 0),
      payment_method: sale.payment_method,
      status: sale.status,
      cancelled_at: sale.cancelled_at,
      created_at: sale.created_at,
      is_credit: isCredit,
      // No crediario a venda continua inteira; quem some e a divida.
      can_add_items: !isCredit,
    },
    customer: sale.customer_id ? {
      id: sale.customer_id,
      name: sale.customer_name,
      phone: sale.customer_phone,
    } : null,
    seller: {
      id: sale.seller_id || sale.employee_id,
      name: sale.seller_name,
    },
    items: itemsRes.rows.map(function(r) {
      const qty = parseFloat(r.quantity);
      const returnedQty = returnedMap.get(r.id) || 0;
      return {
        id: r.id,
        product_id: r.product_id,
        variant_id: r.variant_id,
        quantity: qty,
        unit_price: parseFloat(r.unit_price),
        discount: parseFloat(r.discount || 0),
        total_price: parseFloat(r.total_price),
        product_name: r.product_name || r.product_name_snapshot || 'Item',
        image_url: r.image_url,
        returned_quantity: returnedQty,
        available_quantity: Math.max(0, parseFloat((qty - returnedQty).toFixed(3))),
      };
    }),
    available_employees: availableEmployees,
  });
}));

// POST /transactions/:tx_id/sale-items
// Body: { product_id, variant_id?, quantity, unit_price?, product_name_snapshot? }
//
// Adiciona um produto a uma venda existente (EXTRA C):
//   1. Valida produto + variant pertencem a empresa
//   2. Valida estoque disponivel
//   3. Decrementa estoque (variant tem prioridade sobre product)
//   4. INSERT em sale_items
//   5. Soma sales.total_amount
//   6. Soma transactions.amount
// Tudo atomico.
//
// Se venda esta cancelada (status='cancelled'), bloqueia.
router.post('/transactions/:tx_id/sale-items', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const txId = req.params.tx_id;
  const { product_id, variant_id, quantity, unit_price, product_name_snapshot } = req.body || {};

  // Validacoes basicas
  if (!product_id) throw new AppError('product_id e obrigatorio', 400);
  const qty = parseFloat(quantity);
  if (!qty || qty <= 0) throw new AppError('quantity deve ser maior que zero', 400);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Carrega transaction + valida vinculo com venda
    const txRes = await client.query(
      `SELECT id, idempotency_key, amount FROM transactions
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [txId, companyId]
    );
    if (!txRes.rows.length) throw new AppError('Lancamento nao encontrado', 404);
    const tx = txRes.rows[0];
    const link = resolveSaleLink(tx.idempotency_key);
    if (!link) throw new AppError('Lancamento nao esta vinculado a uma venda', 400);
    const saleId = link.saleId;

    // 28/08/2026: somar item na mao aqui aumentaria a receita/recebivel SEM
    // aumentar o debit do ledger nem as parcelas — a divida do cliente ficaria
    // menor que a venda. Nao existe motor de "acrescimo pos-venda" no crediario;
    // o caminho e lancar uma venda nova.
    if (link.source === 'credit') {
      throw new AppError(
        'Venda no crediario nao aceita produto novo depois de fechada — ' +
        'a divida e as parcelas ja foram geradas. Lance uma venda nova pro cliente.',
        400
      );
    }

    // 2. Carrega venda + valida nao cancelada
    const saleRes = await client.query(
      `SELECT id, total_amount, status FROM sales
       WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [saleId, companyId]
    );
    if (!saleRes.rows.length) throw new AppError('Venda nao encontrada', 404);
    if (saleRes.rows[0].status === 'cancelled') {
      throw new AppError('Nao eh possivel adicionar items a uma venda cancelada', 400);
    }
    // 532: o total mudaria sem mexer no saldo do vale.
    const comVale = await valePresente.vendaComVale(client, { companyId, saleId });
    if (comVale) {
      await client.query('ROLLBACK');
      return res.status(409).json(valePresente.recusaDaVendaComVale(comVale));
    }

    // 3. Carrega produto + valida pertence a empresa
    const prodRes = await client.query(
      'SELECT id, name, price, stock_qty, unit, kit_modo FROM products WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [product_id, companyId]
    );
    if (!prodRes.rows.length) throw new AppError('Produto nao encontrado', 404);
    const product = prodRes.rows[0];
    const servico = ehUnidadeServico(product.unit);

    // 4. Se variant_id, valida pertence ao produto + tem estoque
    let variant = null;
    let effectivePrice = parseFloat(unit_price || product.price);
    // p-85 (427): sem unit_price do cliente, vale o preco efetivo (De/Por).
    // Lido fora da transacao (so leitura, sem trava): um 42703 da base sem
    // a 427 nao pode abortar a transacao da venda.
    let promo = null;
    if (unit_price == null) {
      promo = await lerPromocaoDoItem(product_id, variant_id || null);
      effectivePrice = precoEfetivoDoProduto({ ...product, ...promo.produto });
    }
    let displayName = product_name_snapshot || product.name;
    let kitDaLinha = null;
    let kitDisponivel = null;

    if (variant_id) {
      const varRes = await client.query(
        `SELECT id, sku_suffix, price_override, stock_qty, is_active, nao_vende
         FROM product_variants WHERE id = $1 AND product_id = $2 FOR UPDATE`,
        [variant_id, product_id]
      );
      if (!varRes.rows.length) throw new AppError('Variante nao encontrada', 404);
      if (varRes.rows[0].is_active === false) throw new AppError('Variante inativa', 400);
      // 409 com o code (o tratador global so devolveria a mensagem).
      if (apresentacoes.ehTester(varRes.rows[0])) {
        await client.query('ROLLBACK');
        return res.status(409).json(apresentacoes.corpoNaoVende({ product_id, variant_id }));
      }
      variant = varRes.rows[0];
      const varStock = parseFloat(variant.stock_qty || 0);
      // 06/10/2026: a chave so e consultada quando o saldo falta.
      if (!servico && varStock < qty && !(await vendaSemEstoqueLiberada(client, companyId))) {
        throw new AppError('Estoque insuficiente. Disponivel: ' + varStock + ' un', 400);
      }
      // Sobrescreve preco se cliente nao mandou: preco proprio da variante,
      // a promocao dela ou o efetivo do produto (427).
      if (unit_price == null) {
        effectivePrice = precoEfetivoDaVariante({ ...variant, ...(promo && promo.variante) }, { ...product, ...(promo && promo.produto) });
      }
    } else {
      // 18/12/2026 (Perfumaria fase 2): kit. 'na_hora' confere o "da para
      // montar" e baixa os componentes (la embaixo), nunca o kit.
      if (kits.ehKit(product)) {
        const lk = await kits.prepararLinha(client, { kitId: product_id });
        kitDaLinha = kits.marcaDoKit(product_id, product.name, product.kit_modo, lk);
        if (kitDaLinha && kitDaLinha.modo === 'na_hora') {
          const recusa = kits.recusaDoKitNaHora(product_id, product.name, lk);
          if (recusa) {
            await client.query('ROLLBACK');
            return res.status(409).json(recusa);
          }
          kitDisponivel = lk.daParaMontar;
        }
      }
      // Validacao de estoque do produto (so se nao for variante, ja que produto pai pode ser ignorado)
      const prodStock = kitDisponivel !== null ? kitDisponivel : parseFloat(product.stock_qty || 0);
      if (!servico && prodStock < qty && !(await vendaSemEstoqueLiberada(client, companyId))) {
        throw new AppError('Estoque insuficiente. Disponivel: ' + prodStock + ' un', 400);
      }
    }

    if (!effectivePrice || effectivePrice < 0) {
      throw new AppError('unit_price invalido', 400);
    }

    // 516: produto vencido no modo 'trava'. Esta rota nao le pdv_settings:
    // uma leitura de companies decide; stock_lots so e lido com a trava
    // ligada (servico nao tem estoque nem lote: nao consulta).
    if (!servico) {
      const vencido = await lotes.checarVencidoNaVenda(client, {
        companyId, itens: [{ product_id, variant_id: variant_id || null, quantidade: qty, ...(kitDaLinha ? { kit: kitDaLinha } : {}) }],
      });
      if (vencido) {
        await client.query('ROLLBACK');
        return res.status(409).json(vencido);
      }
    }

    const itemTotal = parseFloat((qty * effectivePrice).toFixed(2));

    // 5. Decrementa estoque (variant tem prioridade)
    // 05/12/2026 (D5): sem piso, como no Caixa (pdv.js). Com a trava de saldo
    // valendo o saldo nao passa de zero; com "vender sem estoque" ligado (ou
    // venda offline sincronizada) ele pode ficar negativo.
    if (servico || kitDisponivel !== null) {
      // INC-2026-11-18-02: servico nao tem saldo: sem baixa.
      // Kit 'na_hora': a baixa e dos componentes, depois do INSERT.
    } else if (variant) {
      await client.query(
        `UPDATE product_variants SET stock_qty = COALESCE(stock_qty, 0) - $1, updated_at = NOW()
         WHERE id = $2`,
        [qty, variant_id]
      );
    } else {
      await client.query(
        `UPDATE products SET stock_qty = COALESCE(stock_qty, 0) - $1, updated_at = NOW()
         WHERE id = $2 AND company_id = $3`,
        [qty, product_id, companyId]
      );
    }

    // 6. INSERT no sale_items
    const newItemRes = await client.query(
      `INSERT INTO sale_items (
         sale_id, product_id, variant_id, quantity, unit_price,
         discount, total_price, product_name_snapshot, item_discount
       ) VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 0)
       RETURNING id, product_id, variant_id, quantity, unit_price, discount, total_price, product_name_snapshot`,
      [saleId, product_id, variant_id || null, qty, effectivePrice, itemTotal, displayName]
    );
    const newItem = newItemRes.rows[0];
    if (kitDaLinha) {
      await kits.registrarKitsDaVenda(client, {
        saleId, itens: [{ _kit: kitDaLinha, sale_item_id: newItem.id, quantity: qty, total_price: itemTotal }],
      });
    }

    // 7. Soma no sales.total_amount
    const newSaleTotal = parseFloat(saleRes.rows[0].total_amount) + itemTotal;
    await client.query(
      'UPDATE sales SET total_amount = $1, updated_at = NOW() WHERE id = $2',
      [newSaleTotal, saleId]
    );

    // 8. Soma na transactions.amount
    const newTxAmount = parseFloat(tx.amount) + itemTotal;
    await client.query(
      'UPDATE transactions SET amount = $1, updated_at = NOW() WHERE id = $2',
      [newTxAmount, txId]
    );

    await client.query('COMMIT');
    res.status(201).json({
      ok: true,
      item: {
        id: newItem.id,
        product_id: newItem.product_id,
        variant_id: newItem.variant_id,
        quantity: parseFloat(newItem.quantity),
        unit_price: parseFloat(newItem.unit_price),
        discount: parseFloat(newItem.discount || 0),
        total_price: parseFloat(newItem.total_price),
        product_name: displayName,
      },
      new_sale_total: newSaleTotal,
      new_tx_amount: newTxAmount,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// DELETE /transactions/:tx_id/sale-items/:item_id
// Devolucao parcial:
//   0. Desconta o que uma TROCA anterior ja devolveu desse item
//      (troca_returned_items) — tudo abaixo trabalha com o que AINDA estava
//      com o cliente, nunca com a quantidade vendida
//   1. Devolve quantidade ao stock (product ou variant)
//   2. Reduz sales.total_amount
//   3. Reduz transactions.amount (ou DELETE se for o último item)
//   4. NAO cria transaction 'expense'/'devolucao' (28/11/2026): a receita
//      reduzida ja e a devolucao. Se foi o último item, a venda inteira é
//      cancelada e a tx de receita é removida (mesmo fluxo de
//      POST /sales/:sale_id/cancel).
// Tudo numa unica transacao SQL pra atomicidade.
router.delete('/transactions/:tx_id/sale-items/:item_id', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const txId = req.params.tx_id;
  const itemId = req.params.item_id;
  let resposta = null;
  let vendaCancelada = null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Carrega transaction + valida vinculo com venda
    const txRes = await client.query(
      `SELECT id, idempotency_key, amount, description
       FROM transactions WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [txId, companyId]
    );
    if (!txRes.rows.length) throw new AppError('Lancamento nao encontrado', 404);
    const tx = txRes.rows[0];
    const link = resolveSaleLink(tx.idempotency_key);
    if (!link) throw new AppError('Lancamento nao esta vinculado a uma venda', 400);
    const saleId = link.saleId;

    // 2. Carrega item da venda + valida pertence a essa venda + empresa
    //
    // 28/08/2026: era `FOR UPDATE` puro num LEFT JOIN products — Postgres
    // recusa com 0A000 ("FOR UPDATE cannot be applied to the nullable side of
    // an outer join"), entao TODA remocao de item explodia em 500, crediario ou
    // nao. Trava so as tabelas do lado interno (si, s), que sao as que mudam.
    const itemRes = await client.query(
      `SELECT si.id, si.sale_id, si.product_id, si.variant_id,
              si.quantity, si.total_price, si.product_name_snapshot,
              p.name AS product_name, p.kit_modo, to_jsonb(s)->>'order_id' AS order_id
       FROM sale_items si
       LEFT JOIN products p ON p.id = si.product_id
       JOIN sales s ON s.id = si.sale_id
       WHERE si.id = $1 AND s.id = $2 AND s.company_id = $3 FOR UPDATE OF si, s`,
      [itemId, saleId, companyId]
    );
    if (!itemRes.rows.length) throw new AppError('Item nao encontrado nessa venda', 404);
    const item = itemRes.rows[0];
    // B5a (revisao da Celia): tirar item da venda que concluiu um pedido (e o
    // ultimo item cancela a venda) e recusado, como o cancelamento.
    const recusaDoPedido = recusaDoCancelamento(item.order_id);
    if (recusaDoPedido) {
      await client.query('ROLLBACK');
      return res.status(409).json(recusaDoPedido);
    }
    // 532: tirar o produto devolveria o estoque e a receita sem devolver o
    // saldo, e o ultimo item cancelaria a venda com o vale vendido ainda vivo.
    const comVale = await valePresente.vendaComVale(client, { companyId, saleId });
    if (comVale) {
      await client.query('ROLLBACK');
      return res.status(409).json(valePresente.recusaDaVendaComVale(comVale));
    }
    const itemTotal = parseFloat(item.total_price);
    const itemQty = parseFloat(item.quantity);
    const itemName = item.product_name || item.product_name_snapshot || 'Item';
    // C11: condicional -> itens ANTES de devolver estoque (a ordem da venda; evita deadlock).
    const condCtx = await condicionalVenda.travarAoCancelar(client, { companyId, saleId });

    // 2b. CREDIARIO: delega ao motor oficial de devolucao.
    //
    // Apagar o sale_item aqui deixaria o debit do ledger, as parcelas e o
    // credit_used intactos — o cliente continuaria devendo por um produto que
    // voltou pra prateleira. refundCreditSale faz o certo: repoe estoque, grava
    // troca_returned_items (guarda anti-dupla-devolucao), lanca 'refund' no
    // ledger, abate as ultimas parcelas abertas e reduz o 'A Receber'.
    if (link.source === 'credit') {
      const returnedMap = await returnedQtyBySaleItem(client, saleId);
      const already = returnedMap.get(item.id) || 0;
      const remaining = parseFloat((itemQty - already).toFixed(3));
      if (remaining <= 0) {
        throw new AppError('Esse produto ja foi devolvido por inteiro.', 409);
      }

      let refund;
      try {
        refund = await refundCreditSale(client, {
          companyId: companyId,
          saleId: saleId,
          items: [{ sale_item_id: item.id, quantity: remaining }],
          reason: 'Devolucao pela edicao do lancamento',
          createdBy: req.user?.id || null,
        });
      } catch (e) {
        // O motor usa err(status, body); traduz pro AppError do resto da rota.
        if (e.isRefundError) throw new AppError(e.body?.error || 'Erro na devolucao', e.status || 400);
        throw e;
      }

      // Recebivel depois do abatimento (o motor pode ter zerado/apagado a linha).
      const afterTx = await client.query(
        'SELECT amount FROM transactions WHERE id = $1 AND company_id = $2',
        [txId, companyId]
      );
      const newTxAmount = afterTx.rows.length ? parseFloat(afterTx.rows[0].amount) : 0;

      const saleAfter = await client.query(
        'SELECT total_amount FROM sales WHERE id = $1', [saleId]
      );

      await client.query('COMMIT');
      return res.json({
        ok: true,
        mode: 'credit_refund',
        removed_item: { id: itemId, name: itemName, quantity: remaining, refund_amount: refund.refund_value },
        // A venda no crediario nao encolhe: o valor devolvido vira devolucao
        // ancorada (sales type='devolucao') + abatimento das parcelas.
        new_sale_total: parseFloat(saleAfter.rows[0]?.total_amount || 0),
        new_tx_amount: newTxAmount,
        tx_removed: afterTx.rows.length === 0,
        sale_cancelled: false,
        credit_refund: {
          devolucao_sale_id: refund.devolucao_sale_id,
          refund_value: refund.refund_value,
          abated_installments: refund.abated_installments,
          credit_generated: refund.credit_generated,
          new_balance: refund.new_balance,
        },
      });
    }

    // 2c. Quanto desse item AINDA esta com o cliente.
    //
    // 28/08/2026: uma TROCA anterior pode ter levado parte do item de volta pra
    // prateleira — troca_returned_items com original_sale_item_id = si.id — sem
    // encostar em sale_items. A troca nao encolhe a venda original: ela ancora
    // uma venda type='troca' e o abatimento vive no returned_value DELA. Entao
    // sale_items.quantity continua sendo a quantidade VENDIDA, nao a que sobrou
    // com o cliente. Creditar item.quantity aqui somava de novo a parte ja
    // devolvida: item de 3 com 1 trocado devolvia 3 ao estoque em vez de 2 —
    // estoque inflando em silencio, uma unidade por troca.
    //
    // Sem devolucao anterior (o caso comum) nada muda: remaining == itemQty e o
    // fluxo segue identico ao de antes.
    const returnedMap = await returnedQtyBySaleItem(client, saleId);
    const alreadyReturned = returnedMap.get(item.id) || 0;
    const hasPartialReturn = alreadyReturned > 0;
    const remainingQty = hasPartialReturn
      ? parseFloat((itemQty - alreadyReturned).toFixed(3))
      : itemQty;
    if (hasPartialReturn && remainingQty <= 0) {
      // O GET ja manda available_quantity = 0 e a tela desabilita o botao, mas
      // a rota nao pode depender disso (chamada direta / tela desatualizada).
      throw new AppError('Esse produto ja foi devolvido por inteiro.', 409);
    }

    // Valor da devolucao proporcional ao que ainda estava com o cliente. Mesma
    // conta do motor de crediario: preco efetivo = total_price / quantity, ja
    // liquido do item_discount. keptTotal fecha por subtracao pra nao sobrar
    // centavo de arredondamento entre a venda e o espelho de devolucao.
    const refundValue = hasPartialReturn && itemQty > 0
      ? parseFloat(((itemTotal / itemQty) * remainingQty).toFixed(2))
      : itemTotal;
    const keptTotal = parseFloat((itemTotal - refundValue).toFixed(2));

    // 18/12/2026 (Perfumaria fase 2): kit vendido na hora devolve os
    // componentes que sairam, na parte que volta agora (services/kits.js).
    let kitDevolvido = false;
    if (item.kit_modo && item.product_id && !item.variant_id) {
      const { rows: doKit } = await client.query(
        'SELECT id, quantity FROM sale_items WHERE sale_id = $1 AND product_id = $2',
        [saleId, item.product_id]
      );
      const comACliente = doKit.reduce((s, r) => s + parseFloat(r.quantity) - (returnedMap.get(r.id) || 0), 0);
      const devolvidos = await kits.devolverComponentes(client, {
        referenceId: saleId, kitProductId: item.product_id,
        fracao: comACliente > 0 ? remainingQty / comACliente : 1,
        referenceType: 'sale_item_removed', prefixo: 'Devolucao - ',
      });
      kitDevolvido = devolvidos.has(String(item.product_id));
    }

    // 3. Devolve estoque (variant tem prioridade) — so o que voltou AGORA.
    if (kitDevolvido) {
      // Kit vendido na hora: o kit nunca teve saldo baixado.
    } else if (item.variant_id) {
      await client.query(
        `UPDATE product_variants SET stock_qty = COALESCE(stock_qty, 0) + $1, updated_at = NOW()
         WHERE id = $2`,
        [remainingQty, item.variant_id]
      );
    } else if (item.product_id) {
      await client.query(
        `UPDATE products SET stock_qty = COALESCE(stock_qty, 0) + $1, updated_at = NOW()
         WHERE id = $2 AND company_id = $3`,
        [remainingQty, item.product_id, companyId]
      );
    }

    // 4. Tira da venda o que voltou agora.
    //
    // Sem devolucao anterior a linha some, como sempre foi. COM devolucao
    // anterior ela NAO pode sumir, por dois motivos:
    //
    //   (a) sales.total_amount e a soma dos sale_items (o passo 5 recalcula por
    //       SUM). Apagar a linha inteira tiraria da receita tambem a parte que o
    //       cliente trocou — e essa parte JA e abatida no returned_value da
    //       venda de troca. A loja perderia o mesmo valor duas vezes.
    //   (b) troca_returned_items.original_sale_item_id e ON DELETE SET NULL:
    //       apagar levaria junto a guarda anti-dupla-devolucao daquela troca.
    //
    // A linha encolhe pra parte trocada. Com quantity == returned_quantity o GET
    // passa a devolver available_quantity = 0 e a tela para de oferecer remover.
    if (hasPartialReturn) {
      await client.query(
        `UPDATE sale_items
            SET quantity = $1,
                total_price = $2,
                discount = ROUND(COALESCE(discount, 0) * $3::numeric, 2)
          WHERE id = $4`,
        [alreadyReturned, keptTotal, itemQty > 0 ? alreadyReturned / itemQty : 0, itemId]
      );
    } else {
      await client.query('DELETE FROM sale_items WHERE id = $1', [itemId]);
    }

    // 5. Verifica quantos items restaram
    const remainingRes = await client.query(
      'SELECT COUNT(*)::int AS n, COALESCE(SUM(total_price), 0) AS new_total FROM sale_items WHERE sale_id = $1',
      [saleId]
    );
    const remaining = remainingRes.rows[0];
    const newTotal = parseFloat(remaining.new_total);
    const isLastItem = remaining.n === 0;

    if (isLastItem) {
      // Sem itens restantes: cancela a venda inteira (mesmo fluxo do
      // POST /sales/:sale_id/cancel — receita sai do financeiro).
      await client.query(
        `UPDATE sales SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [saleId]
      );
      // C11: peça de condicional da venda cancelada volta a 'ficou' sem venda.
      await condicionalVenda.voltarAoCancelar(client, { companyId, saleId, userId: req.user && req.user.id ? req.user.id : null, ctx: condCtx });
    } else {
      // Atualiza total da venda
      await client.query(
        'UPDATE sales SET total_amount = $1, updated_at = NOW() WHERE id = $2',
        [newTotal, saleId]
      );
      // C11: a peca da condicional deste item volta a 'ficou' sem venda na hora.
      await condicionalVenda.soltarPorItemRemovido(client, {
        companyId, saleId, productId: item.product_id, variantId: item.variant_id,
        userId: req.user && req.user.id ? req.user.id : null, ctx: condCtx,
      });
    }

    // 6. Ajusta transaction de receita.
    //    - Último item: DELETE (UPDATE amount=0 violaria CHECK amount > 0).
    //      Receita some do financeiro junto com o cancelamento da venda.
    //    - Ainda há itens: UPDATE pra novo total. Mantém a tx de receita ativa.
    //    Desce so o refundValue: o que saiu do caixa agora. A parte trocada ja
    //    foi abatida no returned_value da venda de troca — descontar o
    //    itemTotal cheio tiraria a mesma receita duas vezes.
    const newTxAmount = parseFloat(tx.amount) - refundValue;
    let txRemoved = false;

    if (isLastItem || newTxAmount <= 0) {
      await client.query('DELETE FROM transactions WHERE id = $1', [txId]);
      txRemoved = true;
    } else {
      await client.query(
        'UPDATE transactions SET amount = $1, updated_at = NOW() WHERE id = $2',
        [newTxAmount, txId]
      );
    }

    // 7. (28/11/2026) NAO cria mais o espelho expense/'devolucao'. A receita
    //    reduzida no passo 6 ja registra a devolucao no DRE e no resultado do
    //    periodo; o espelho tirava o mesmo valor uma segunda vez.

    await client.query('COMMIT');
    resposta = {
      ok: true,
      removed_item: {
        id: itemId,
        name: itemName,
        // Quantidade que voltou pra prateleira AGORA (nao a vendida).
        quantity: remainingQty,
        refund_amount: refundValue,
        // Quanto desse item ja tinha voltado numa troca anterior. > 0 significa
        // que a linha encolheu em vez de sumir (ver passo 4).
        returned_before: alreadyReturned,
      },
      new_sale_total: newTotal,
      new_tx_amount: txRemoved ? 0 : Math.max(0, newTxAmount),
      tx_removed: txRemoved,
      sale_cancelled: isLastItem,
    };
    vendaCancelada = isLastItem ? saleId : null;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  // 25/11/2026 (RA-10): o último item saiu e a venda foi cancelada → o Pix
  // pelo Recebe dela segue a regra do cancelamento (depois de devolver a
  // conexão). Flag desligada: null sem banco e a resposta é a de sempre.
  const recebePix = vendaCancelada
    ? await recebeVendaPix.depoisDeCancelarVendaSemFalhar(companyId, vendaCancelada, req.user && req.user.id)
    : null;
  res.json({ ...resposta, ...(recebePix ? { recebe_pix: recebePix } : {}) });
}));

// PATCH /transactions/:tx_id/seller
// Body: { employee_id: string | null, employee_name?: string }
// Atualiza vendedora na transaction E na sale vinculada (se houver).
//
// NOTA (24/04): sales tem duas colunas pra vendedor com semantica diferente:
//   - sales.employee_id  -> FK employees.id  (funcionaria atribuida, p/ comissao)
//   - sales.seller_id    -> FK users.id      (usuario com login que CRIOU a venda)
// Aqui so mexemos em employee_id + seller_name. O seller_id original (quem
// processou no caixa) fica intacto. Setar seller_id = employee.id viola FK
// quando a funcionaria nao e um usuario do sistema — que e o caso normal.
router.patch('/transactions/:tx_id/seller', asyncHandler(async (req, res) => {
  const companyId = req.params.id;
  const txId = req.params.tx_id;
  const { employee_id, employee_name } = req.body || {};

  // Valida funcionario (se nao for null)
  let resolvedName = employee_name || null;
  if (employee_id) {
    const empRes = await pool.query(
      'SELECT id, name FROM employees WHERE id = $1 AND company_id = $2',
      [employee_id, companyId]
    );
    if (!empRes.rows.length) throw new AppError('Funcionario nao encontrado', 404);
    resolvedName = empRes.rows[0].name;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const txRes = await client.query(
      `UPDATE transactions
       SET employee_id = $1, employee_name = $2, updated_at = NOW()
       WHERE id = $3 AND company_id = $4
       RETURNING id, idempotency_key, employee_id, employee_name`,
      [employee_id || null, resolvedName, txId, companyId]
    );
    if (!txRes.rows.length) throw new AppError('Lancamento nao encontrado', 404);

    // Sincroniza com a venda se vinculada.
    // NAO mexer em seller_id — FK aponta pra users, nao employees.
    const saleId = extractSaleId(txRes.rows[0].idempotency_key);
    if (saleId) {
      await client.query(
        `UPDATE sales
         SET employee_id = $1, seller_name = $2, updated_at = NOW()
         WHERE id = $3 AND company_id = $4`,
        [employee_id || null, resolvedName, saleId, companyId]
      );
    }

    await client.query('COMMIT');
    res.json({
      ok: true,
      transaction: txRes.rows[0],
      synced_to_sale: !!saleId,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
