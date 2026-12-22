// =============================================================
// AURA. -- Credito: motor de DEVOLUCAO de venda no crediario (B4).
//
// Modelo do contrato Onda A/B v2 (§3 B4), MVP 11/06/2026:
//   - Valor da devolucao = preco EFETIVO pago (total_price/quantity, ja
//     liquido de item_discount) x quantidade devolvida.
//   - Abate as ULTIMAS parcelas ABERTAS da venda (cancela as ultimas,
//     reduz amount_due de uma parcial). Nao toca parcelas pagas.
//   - Insere customer_credit_transactions type='refund' (migration 177):
//     a view customer_credit_balances trata refund como -amount, entao a
//     divida cai; excedente => saldo negativo = credito a favor.
//   - Reaproveita a infra de TROCA: cria uma linha sales type='devolucao'
//     (ancora), grava troca_returned_items (guarda anti-dupla-devolucao) e
//     repoe estoque (stock_movements 'in'), mesmo padrao do trocaV2.adjustStock.
//   - Reduz best-effort o "A Receber" pendente da venda (Financeiro).
//   - Ignora bloqueio manual (devolver e direito do cliente).
//
// FORA do MVP (seguem como follow-up):
//   - NF-e de devolucao (CFOP 1.202): crediario raramente emite nota.
//   - Pro-rata de cupom de venda (desconto no nivel da venda).
//   - Idempotency-Key.
//
// Chamar DENTRO de uma transacao (client ja em BEGIN), como applyPayment.
// =============================================================

const creditLedger = require('../creditLedger');
const ledger = require('./ledger');
const { shrinkMergedCarne } = require('./shrinkMergedCarne');
const pool = require('../../config/database');
// 18/12/2026 (Perfumaria fase 2, 517): kit montado na hora volta como componentes.
const kits = require('../kits');
// 22/12/2026 (532): devolucao de compra paga com vale-presente.
const valePresente = require('../valePresente');

// 16/09/2026 (migration 343): sales.refund_abatement guarda o que a
// devolucao abateu, para o cancelamento desfazer sem adivinhar. Conferido
// FORA da transacao (um 42703 dentro dela abortaria a devolucao inteira).
// So o "sim" fica em cache: a coluna nao some depois de criada.
let _abatementColOk = false;
async function hasAbatementCol() {
  if (_abatementColOk) return true;
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'refund_abatement'`
    );
    _abatementColOk = rows.length > 0;
  } catch (_) { /* sem como saber: segue sem registrar */ }
  return _abatementColOk;
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function err(status, body) {
  const e = new Error(body && body.error ? body.error : 'refund error');
  e.status = status;
  e.body = body;
  e.isRefundError = true;
  return e;
}

/**
 * refundCreditSale -- processa a devolucao de itens de uma venda no crediario.
 *
 * @param {pg.PoolClient} client  (ja em BEGIN)
 * @param {{ companyId, saleId, items:[{sale_item_id, quantity}], reason?, createdBy? }} opts
 * @returns {{ devolucao_sale_id, refund_value, abated_installments[],
 *             credit_generated, new_balance, stock_restored[] }}
 */
async function refundCreditSale(client, { companyId, saleId, items, reason = null, createdBy = null }) {
  if (!Array.isArray(items) || items.length === 0) {
    throw err(400, { error: 'items[] obrigatorio (array nao vazio)' });
  }

  // 1. Venda (group-aware: mesma empresa ou mesmo billing owner)
  const { rows: saleRows } = await client.query(
    `SELECT s.id, s.company_id, s.customer_id, s.status, s.total_amount
       FROM sales s
       JOIN companies c ON c.id = $2
      WHERE s.id = $1
        AND (
          s.company_id = $2
          OR EXISTS (
            SELECT 1 FROM companies c2
             WHERE c2.id = s.company_id
               AND COALESCE(NULLIF(c2.billing_owner_company_id, c2.id), c2.id)
                 = COALESCE(NULLIF(c.billing_owner_company_id, c.id), c.id)
          )
        )`,
    [saleId, companyId]
  );
  if (!saleRows.length) throw err(404, { error: 'Venda nao encontrada nesta empresa ou grupo' });
  const sale = saleRows[0];
  if (sale.status === 'cancelled') throw err(409, { error: 'Venda cancelada nao pode ser devolvida' });

  const saleCompanyId = sale.company_id;
  const customerId = sale.customer_id;

  // Mesma trava por cliente da juncao e da renegociacao (ver cancelCreditSale).
  if (customerId) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [saleCompanyId + ':' + customerId]);
  }

  // 2. A venda e do crediario? (precisa do debit no ledger) + resolve account_id
  //    INC-2026-11-17-03: o debito do credito da cliente usado na venda
  //    ('credito_cliente') nao faz da venda uma venda no crediario.
  let accountId = null;
  try {
    const { rows: debitRows } = await client.query(
      `SELECT account_id FROM customer_credit_transactions
        WHERE sale_id = $1 AND company_id = $2 AND type = 'debit'
          AND payment_method IS DISTINCT FROM 'credito_cliente' LIMIT 1`,
      [saleId, saleCompanyId]
    );
    if (!debitRows.length) throw err(422, { error: 'Venda nao e do crediario (sem lancamento de credito)', code: 'NOT_A_CREDIT_SALE' });
    accountId = debitRows[0].account_id || null;
  } catch (e) {
    if (e.isRefundError) throw e;
    if (e.code === '42703') {
      const { rows: debitRows } = await client.query(
        `SELECT id FROM customer_credit_transactions
          WHERE sale_id = $1 AND company_id = $2 AND type = 'debit'
          AND payment_method IS DISTINCT FROM 'credito_cliente' LIMIT 1`,
        [saleId, saleCompanyId]
      );
      if (!debitRows.length) throw err(422, { error: 'Venda nao e do crediario (sem lancamento de credito)', code: 'NOT_A_CREDIT_SALE' });
      accountId = null;
    } else throw e;
  }

  // 3. Itens da venda
  const { rows: saleItems } = await client.query(
    `SELECT id, product_id, variant_id, quantity, unit_price, total_price, product_name_snapshot
       FROM sale_items WHERE sale_id = $1`,
    [saleId]
  );
  const byId = new Map(saleItems.map((i) => [i.id, i]));

  // 3.1. Quanto ja foi devolvido/trocado por item (guarda anti-dupla-devolucao)
  const reqIds = items.map((i) => i.sale_item_id);
  const ph = reqIds.map((_, i) => `$${i + 1}`).join(',');
  let alreadyByItem = new Map();
  if (reqIds.length) {
    try {
      const { rows: prev } = await client.query(
        `SELECT tri.original_sale_item_id, COALESCE(SUM(tri.quantity), 0) AS already
           FROM troca_returned_items tri
           JOIN sales ts ON ts.id = tri.troca_sale_id
          WHERE tri.original_sale_item_id IN (${ph})
            AND COALESCE(ts.status, 'completed') != 'cancelled'
          GROUP BY tri.original_sale_item_id`,
        reqIds
      );
      alreadyByItem = new Map(prev.map((r) => [r.original_sale_item_id, parseFloat(r.already) || 0]));
    } catch (e) {
      if (e.code !== '42P01') throw e; // tabela ausente em deploy parcial -> sem historico
    }
  }

  // 4. Valida itens + calcula valor efetivo
  //
  // 17/11/2026 (INC-2026-11-17-03, aprovado pelo Caio): o desconto da VENDA
  // (cupom, desconto manual no total) entra na devolucao, proporcional ao
  // item. Antes o valor saia do total_price do item (liquido so do desconto
  // do item) e a venda f1048a5a de R$ 139,95 (R$ 279,90 com 50% no total)
  // foi devolvida por R$ 279,90. fator = total da venda / soma das linhas.
  // Venda sem desconto no total: fator 1 e a conta e exatamente a de antes.
  const somaDasLinhas = round2(saleItems.reduce((s, i) => s + (parseFloat(i.total_price) || 0), 0));
  const totalDaVenda = round2(parseFloat(sale.total_amount) || 0);
  const fator = (somaDasLinhas > 0 && totalDaVenda >= 0 && totalDaVenda < somaDasLinhas - 0.005)
    ? totalDaVenda / somaDasLinhas
    : 1;
  let refundValue = 0;
  const normalized = [];
  for (const it of items) {
    const orig = byId.get(it.sale_item_id);
    if (!orig) throw err(400, { error: `sale_item_id ${it.sale_item_id} nao pertence a venda ${saleId}` });
    const qty = parseFloat(it.quantity);
    if (!qty || qty <= 0) throw err(400, { error: 'quantity deve ser > 0 em todos os itens' });
    const origQty = parseFloat(orig.quantity) || 0;
    const already = alreadyByItem.get(it.sale_item_id) || 0;
    const available = round2(origQty - already);
    if (qty > available + 0.0001) {
      throw err(409, {
        error: `Devolvendo ${qty} de "${orig.product_name_snapshot}", mas so restam ${available} (ja devolvidos ${already}).`,
        code: 'DOUBLE_RETURN_BLOCKED',
        sale_item_id: it.sale_item_id,
      });
    }
    // Preco efetivo unitario = total_price / quantity (ja liquido de item_discount).
    const unitDaLinha = origQty > 0 ? round2(parseFloat(orig.total_price) / origQty) : parseFloat(orig.unit_price) || 0;
    const effectiveUnit = fator === 1 ? unitDaLinha : round2(unitDaLinha * fator);
    const lineValue = fator === 1 ? round2(effectiveUnit * qty) : round2(unitDaLinha * qty * fator);
    refundValue = round2(refundValue + lineValue);
    normalized.push({
      sale_item_id: it.sale_item_id,
      product_id: orig.product_id,
      variant_id: orig.variant_id,
      quantity: qty,
      effective_unit: effectiveUnit,
      line_value: lineValue,
      product_name_snapshot: orig.product_name_snapshot,
    });
  }
  let pagoForaDoCrediario = 0;
  // 4.1. Teto (17/11/2026, aprovado pelo Caio): a devolucao nunca credita
  //      mais que o debito da venda na ficha, descontado o que outras
  //      devolucoes da mesma venda ja creditaram. O debito do credito da
  //      cliente usado na venda ('credito_cliente') nao entra: nao e fiado.
  {
    const { rows: [lim] } = await client.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE type = 'debit' AND payment_method IS DISTINCT FROM 'credito_cliente'), 0) AS debito,
              COALESCE(SUM(amount) FILTER (WHERE type = 'refund'), 0) AS devolvido
         FROM customer_credit_transactions
        WHERE sale_id = $1 AND company_id = $2`,
      [saleId, saleCompanyId]
    );
    const debito = parseFloat(lim?.debito) || 0;
    const teto = round2(Math.max(0, debito - (parseFloat(lim?.devolvido) || 0)));
    if (refundValue > teto + 0.005) {
      // 18/11 (conferencia da Celia): o que fica de fora do teto e o que foi
      // pago fora do crediario (dinheiro, Pix, cartao na venda). A devolucao
      // nao devolve esse valor nem vira credito: so avisa, na resposta, para
      // a lojista devolver pela Troca. Teto por outra devolucao anterior nao
      // conta (so a parte da venda que nao foi para o crediario).
      const foraDoCrediario = round2(Math.max(0, totalDaVenda - debito));
      pagoForaDoCrediario = round2(Math.min(refundValue - teto, foraDoCrediario));
      refundValue = teto;
    }
  }
  // 532: a parte paga com vale-presente volta para o mesmo vale (o aviso de
  // "pago fora do crediario" fica so com o resto).
  const voltaAoVale = pagoForaDoCrediario > 0.005
    ? await valePresente.planejarDevolucao(client, { saleIds: [saleId], valor: pagoForaDoCrediario })
    : { total: 0, itens: [] };
  if (voltaAoVale.total > 0) pagoForaDoCrediario = round2(pagoForaDoCrediario - voltaAoVale.total);
  // Tudo pode voltar ao vale: na venda de R$ 60 no vale e R$ 40 no crediario, a
  // segunda peca devolvida ja nao tem crediario a abater. So e zero de verdade
  // quando nada volta por nenhum dos dois caminhos.
  if (refundValue <= 0 && !(voltaAoVale.total > 0)) throw err(400, { error: 'Valor de devolucao resultou em zero' });

  // 5. Ancora: linha sales type='devolucao' (reaproveita infra da troca).
  //    sales.type nao tem CHECK; total negativo representa a saida de valor.
  const { rows: devRows } = await client.query(
    `INSERT INTO sales
       (company_id, customer_id, total_amount, discount_amount, payment_method, notes, status, type, exchange_of_sale_id)
     VALUES ($1, $2, $3, 0, 'crediario', $4, 'completed', 'devolucao', $5)
     RETURNING id`,
    [saleCompanyId, customerId, refundValue > 0 ? -refundValue : 0, reason || 'Devolucao de venda no crediario', saleId]
  );
  const devolucaoSaleId = devRows[0].id;
  let valesDevolvidos = [];
  if (voltaAoVale.total > 0) {
    valesDevolvidos = await valePresente.gravarDevolucao(client, { plano: voltaAoVale, saleId: devolucaoSaleId, userId: createdBy });
    // Condicao 5 do parecer: abate o faturamento como qualquer devolucao,
    // mesmo sem dinheiro saindo da gaveta.
    await client.query(
      `INSERT INTO transactions
         (company_id, type, status, amount, description, category, due_date, paid_at, created_by, idempotency_key)
       VALUES ($1, 'expense', 'confirmed', $2, $3, 'Troca - Devolucao', (NOW() AT TIME ZONE 'America/Sao_Paulo')::date, NOW(), $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [saleCompanyId, voltaAoVale.total, 'Devolucao no vale-presente', createdBy, valePresente.chaveDaDevolucao(devolucaoSaleId)]
    );
  }

  // 6. troca_returned_items (guarda anti-dupla-devolucao) + reposicao de estoque
  //    (mesmo padrao do trocaV2.adjustStock, perna devolvida).
  const stockRestored = [];
  for (const n of normalized) {
    await client.query(
      `INSERT INTO troca_returned_items
         (troca_sale_id, original_sale_id, original_sale_item_id,
          product_id, variant_id, quantity, unit_price, product_name_snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [devolucaoSaleId, saleId, n.sale_item_id, n.product_id || null, n.variant_id || null,
       n.quantity, n.effective_unit, n.product_name_snapshot || null]
    );

    if (n.product_id) {
      let stockCompanyId = saleCompanyId;
      let kitModo = null;
      try {
        const { rows: pInfo } = await client.query('SELECT company_id, kit_modo FROM products WHERE id=$1', [n.product_id]);
        stockCompanyId = pInfo[0]?.company_id || saleCompanyId;
        kitModo = pInfo[0]?.kit_modo || null;
      } catch (_) {}
      // Kit na hora: voltam os componentes que sairam na venda, na parte dos
      // kits devolvidos (o kit nao tem saldo proprio).
      if (kitModo && !n.variant_id) {
        const devolvidos = await kits.devolverComponentes(client, {
          referenceId: saleId, kitProductId: n.product_id, quantidadeDeKits: n.quantity,
          referenceType: 'devolucao', prefixo: 'Devolucao crediario - ',
        });
        if (devolvidos.has(String(n.product_id))) {
          stockRestored.push({ product_id: n.product_id, variant_id: null, quantity: n.quantity });
          continue;
        }
      }
      if (n.variant_id) {
        await client.query(`UPDATE product_variants SET stock_qty=stock_qty+$1, updated_at=NOW() WHERE id=$2`, [n.quantity, n.variant_id]);
      } else {
        await client.query(`UPDATE products SET stock_qty=stock_qty+$1, updated_at=NOW() WHERE id=$2 AND company_id=$3`, [n.quantity, n.product_id, stockCompanyId]);
      }
      try {
        await client.query(
          `INSERT INTO stock_movements (product_id,company_id,type,quantity,reference_id,reference_type,notes)
           VALUES ($1,$2,'in',$3,$4,'devolucao','Devolucao crediario') ON CONFLICT DO NOTHING`,
          [n.product_id, stockCompanyId, n.quantity, devolucaoSaleId]
        );
      } catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
      stockRestored.push({ product_id: n.product_id, variant_id: n.variant_id || null, quantity: n.quantity });
    }
  }

  // 7. Ledger: transacao 'refund' vinculada a VENDA original. A view de saldo
  //    subtrai (type != 'debit' => -amount), reduzindo a divida; excedente vira
  //    saldo negativo = credito a favor. payment_method='crediario_credito'
  //    para o historico (B1) exibir como credito.
  //    Devolucao que voltou inteira ao vale: nada a creditar (e a tabela
  //    recusa valor zero); as etapas 8 e 9 tambem nao tem o que abater.
  if (refundValue > 0) try {
    await client.query(
      `INSERT INTO customer_credit_transactions
         (company_id, customer_id, sale_id, type, amount, payment_method, notes, source, created_by, account_id)
       VALUES ($1, $2, $3, 'refund', $4, 'crediario_credito', $5, 'refund', $6, $7)`,
      [saleCompanyId, customerId, saleId, refundValue,
       `Devolucao de venda (dev ${String(devolucaoSaleId).slice(0, 8)})`, createdBy, accountId]
    );
  } catch (e) {
    if (e.code === '42703') {
      await client.query(
        `INSERT INTO customer_credit_transactions
           (company_id, customer_id, sale_id, type, amount, payment_method, notes, created_by)
         VALUES ($1, $2, $3, 'refund', $4, 'crediario_credito', $5, $6)`,
        [saleCompanyId, customerId, saleId, refundValue,
         `Devolucao de venda (dev ${String(devolucaoSaleId).slice(0, 8)})`, createdBy]
      );
    } else throw e;
  }

  // 8. Abate as ULTIMAS parcelas ABERTAS da venda (numero DESC).
  //    Cancela as ultimas; reduz amount_due de uma parcial. Nao toca pagas
  //    nem o que ja foi coberto (covered_amount).
  let rem = refundValue;
  const abated = [];
  const abatementLog = { installments: [], receivables: [] };
  let installments = [];
  try {
    const { rows } = await client.query(
      `SELECT id, installment_number, amount_due, covered_amount, status
         FROM credit_installments
        WHERE sale_id = $1 AND company_id = $2 AND status IN ('pending','overdue')
        ORDER BY installment_number DESC
        FOR UPDATE`,
      [saleId, saleCompanyId]
    );
    installments = rows;
  } catch (e) {
    if (e.code !== '42P01') throw e;
  }

  for (const inst of installments) {
    if (rem <= 0.005) break;
    const due = parseFloat(inst.amount_due) || 0;
    const cov = parseFloat(inst.covered_amount) || 0;
    const uncovered = round2(due - cov);
    if (uncovered <= 0.005) continue;

    if (rem >= uncovered - 0.005) {
      // M2 (auditoria 12/06): covered_amount = 0 ao cancelar, alinhado com
      // cancelCreditSale -- parcela cancelada nao deve reter cobertura.
      await client.query(
        `UPDATE credit_installments SET status='cancelled', covered_amount=0, updated_at=NOW() WHERE id=$1 AND company_id=$2`,
        [inst.id, saleCompanyId]
      );
      rem = round2(rem - uncovered);
      abated.push({ installment_id: inst.id, number: inst.installment_number, action: 'cancelled', amount: uncovered });
      abatementLog.installments.push({
        id: inst.id, prev_status: inst.status, prev_amount_due: due, prev_covered: cov,
        new_status: 'cancelled', new_amount_due: due,
      });
    } else {
      const newDue = round2(due - rem);
      await client.query(
        `UPDATE credit_installments SET amount_due=$3, updated_at=NOW() WHERE id=$1 AND company_id=$2`,
        [inst.id, saleCompanyId, newDue]
      );
      abated.push({ installment_id: inst.id, number: inst.installment_number, action: 'reduced', amount: rem, new_amount_due: newDue });
      abatementLog.installments.push({
        id: inst.id, prev_status: inst.status, prev_amount_due: due, prev_covered: cov,
        new_status: inst.status, new_amount_due: newDue,
      });
      rem = 0;
    }
  }
  // 8.1. Carne JUNTADO ou RENEGOCIADO: o debito da venda esta num carne cujo
  //      cronograma nao tem o sale_id dela, entao o abatimento acima nao achou
  //      parcela. O que sobrou sai das parcelas abertas desse carne -- e nao
  //      vira "credito gerado" (a divida nao era so razao). Carne normal: nao
  //      ha parcela aberta sem venda na conta e nada muda.
  let carneAjuste = null;
  if (rem > 0.005 && accountId && customerId) {
    carneAjuste = await shrinkMergedCarne(client, {
      companyId: saleCompanyId, customerId, accountId, saleId, amount: rem,
      kind: 'refund', refId: devolucaoSaleId, createdBy,
    });
    if (carneAjuste) {
      for (const c of carneAjuste.installments) {
        abated.push({ installment_id: c.id, number: c.number, action: c.action, amount: c.amount, new_amount_due: c.new_amount_due, carne_juntado: true });
        abatementLog.installments.push({
          id: c.id, prev_status: c.prev_status, prev_amount_due: c.prev_amount_due, prev_covered: c.prev_covered,
          new_status: c.new_status, new_amount_due: c.new_amount_due,
        });
      }
      rem = round2(rem - carneAjuste.shrunk);
    }
  }
  const creditGenerated = round2(Math.max(0, rem));

  // 9. Reduz best-effort o "A Receber" pendente da venda (Financeiro nao
  //    superestimar). Nao-fatal: falha aqui nao desfaz a devolucao.
  //    M3 (auditoria 12/06): alem da key exata, consome tambem os receivables
  //    PARCIAIS ('pdv-credit-receivable-<saleId>-rest-...', criados pelo
  //    applyPayment em pagamento parcial) -- mesma tecnica do cancelCreditSale.
  //    Ordem: principal primeiro, depois os '-rest-' (created_at ASC), sem
  //    nunca deixar valor negativo; consumo total => DELETE (pending).
  try {
    let toReduce = refundValue;
    const mainKey = 'pdv-credit-receivable-' + saleId;
    const { rows: recvRows } = await client.query(
      `SELECT id, amount, idempotency_key FROM transactions
        WHERE company_id = $1
          AND (idempotency_key = $2 OR idempotency_key LIKE $3)
          AND status = 'pending'
        ORDER BY (idempotency_key = $2) DESC, created_at ASC
        FOR UPDATE`,
      [saleCompanyId, mainKey, mainKey + '-%']
    );
    for (const recv of recvRows) {
      if (toReduce <= 0.005) break;
      const recvAmount = parseFloat(recv.amount) || 0;
      if (recvAmount <= 0.005) continue;
      const cut = round2(Math.min(recvAmount, toReduce));
      if (cut >= recvAmount - 0.005) {
        await client.query(
          `DELETE FROM transactions WHERE id = $1 AND company_id = $2 AND status = 'pending'`,
          [recv.id, saleCompanyId]
        );
        abatementLog.receivables.push({ id: recv.id, key: recv.idempotency_key, cut, prev_amount: recvAmount, action: 'deleted' });
      } else {
        await client.query(
          `UPDATE transactions
              SET amount = GREATEST(0, amount - $1), updated_at = NOW()
            WHERE id = $2 AND company_id = $3`,
          [cut, recv.id, saleCompanyId]
        );
        abatementLog.receivables.push({ id: recv.id, key: recv.idempotency_key, cut, prev_amount: recvAmount, action: 'reduced' });
      }
      toReduce = round2(toReduce - cut);
    }
  } catch (e) {
    console.warn('[credit/refund] reduce A Receber (non-fatal):', e.message);
  }

  // 9.1. Registro do abatimento (migration 343) -- base do cancelamento.
  if (await hasAbatementCol()) {
    await client.query(
      `UPDATE sales SET refund_abatement = $1::jsonb WHERE id = $2`,
      [JSON.stringify(abatementLog), devolucaoSaleId]
    );
  }

  // 10. Recalcula credit_used + saldo novo
  try { await creditLedger._updateCreditUsed(client, saleCompanyId, customerId); } catch (_) {}

  let newBalance = 0;
  try {
    const { rows: balRows } = await client.query(
      `SELECT balance FROM customer_credit_balances WHERE customer_id=$1 AND company_id=$2`,
      [customerId, saleCompanyId]
    );
    newBalance = parseFloat(balRows[0]?.balance || 0);
  } catch (_) {}

  return {
    devolucao_sale_id: devolucaoSaleId,
    refund_value: refundValue,
    abated_installments: abated,
    credit_generated: creditGenerated,
    new_balance: newBalance,
    stock_restored: stockRestored,
    // So aparece quando parte da venda foi paga fora do crediario.
    ...(valesDevolvidos.length ? { vale_presente: { devolvidos: valesDevolvidos } } : {}),
    ...(pagoForaDoCrediario > 0.005 ? { pago_fora_do_crediario: pagoForaDoCrediario } : {}),
  };
}

// =============================================================
// cancelDevolucao -- desfaz uma devolucao do crediario (16/09/2026).
//
// Caso MHT / Karina Quadros: cancelar a devolucao so marcava a linha como
// cancelada. O item devolvido seguia no estoque, o credito 'refund' seguia
// no ledger e a guarda anti-dupla-devolucao (que ignora devolucao
// cancelada) deixava devolver a mesma peca de novo -- duas vezes R$ 120 de
// credito fantasma e 2 tenis a mais no estoque.
//
// Desfaz, na ordem inversa da devolucao:
//   1. retira do estoque o que ela repos (stock_movements 'out')
//   2. apaga o credito 'refund' dela (casado pela nota "dev <id8>")
//   3. restaura parcelas e A Receber pelo registro da migration 343
//
// Devolucao antiga (sem registro) que abateu parcela nao e restaurada por
// palpite: 409 DEVOLUCAO_SEM_REGISTRO. Sem parcela tocada, segue normal.
// Chamar DENTRO de uma transacao, com a devolucao ja travada (FOR UPDATE).
// =============================================================
async function cancelDevolucao(client, { companyId, devolucaoSaleId }) {
  const withLog = await hasAbatementCol();
  const { rows: devRows } = await client.query(
    `SELECT id, customer_id, exchange_of_sale_id
            ${withLog ? ', refund_abatement' : ''}
       FROM sales
      WHERE id = $1 AND company_id = $2 AND type = 'devolucao'`,
    [devolucaoSaleId, companyId]
  );
  if (!devRows.length) throw err(404, { error: 'Devolucao nao encontrada' });
  const dev = devRows[0];
  const originalSaleId = dev.exchange_of_sale_id;
  const log = dev.refund_abatement || null;

  // Sem registro: so segue se a venda original nao tem parcela nenhuma --
  // ai a devolucao nao tinha o que abater. Com parcela nao da pra provar o
  // que ela mexeu (um pagamento depois muda o updated_at), entao recusa.
  if (!log && originalSaleId) {
    const { rows: touched } = await client.query(
      `SELECT 1 FROM credit_installments WHERE sale_id = $1 AND company_id = $2 LIMIT 1`,
      [originalSaleId, companyId]
    );
    if (touched.length) {
      throw err(409, {
        error: 'Esta devolução é anterior ao registro de abatimento e mexeu nas parcelas. Fale com o suporte para desfazê-la.',
        code: 'DEVOLUCAO_SEM_REGISTRO',
      });
    }
  }

  // 1. Estoque: retira o que a devolucao repos.
  const { rows: returned } = await client.query(
    `SELECT tri.product_id, tri.variant_id, tri.quantity, tri.original_sale_id, p.kit_modo
       FROM troca_returned_items tri LEFT JOIN products p ON p.id = tri.product_id
      WHERE tri.troca_sale_id = $1`,
    [devolucaoSaleId]
  );
  const stockRemoved = [];
  for (const r of returned) {
    const qty = parseFloat(r.quantity) || 0;
    if (qty <= 0) continue;
    // Kit na hora: retira de novo os componentes que a devolucao repos.
    if (r.kit_modo && r.product_id && !r.variant_id && (r.original_sale_id || originalSaleId)) {
      const retirados = await kits.devolverComponentes(client, {
        referenceId: r.original_sale_id || originalSaleId, kitProductId: r.product_id, quantidadeDeKits: qty,
        referenceType: 'devolucao_cancel', prefixo: 'Cancelamento de devolucao - ', sinal: -1,
      });
      if (retirados.has(String(r.product_id))) {
        stockRemoved.push({ product_id: r.product_id, variant_id: null, quantity: qty });
        continue;
      }
    }
    if (r.variant_id) {
      await client.query(
        `UPDATE product_variants SET stock_qty = COALESCE(stock_qty, 0) - $1, updated_at = NOW() WHERE id = $2`,
        [qty, r.variant_id]
      );
    } else if (r.product_id) {
      await client.query(
        `UPDATE products SET stock_qty = COALESCE(stock_qty, 0) - $1, updated_at = NOW() WHERE id = $2`,
        [qty, r.product_id]
      );
    }
    if (r.product_id) {
      await client.query(
        `INSERT INTO stock_movements (product_id, company_id, type, quantity, reference_id, reference_type, notes)
         SELECT p.id, p.company_id, 'out', $2, $3, 'devolucao_cancel', 'Cancelamento de devolucao - retira item devolvido'
           FROM products p WHERE p.id = $1`,
        [r.product_id, qty, devolucaoSaleId]
      );
    }
    stockRemoved.push({ product_id: r.product_id, variant_id: r.variant_id || null, quantity: qty });
  }

  // 2. Credito da devolucao (mesma nota que refundCreditSale grava).
  const { rows: refundDel } = await client.query(
    `DELETE FROM customer_credit_transactions
      WHERE company_id = $1 AND sale_id = $2 AND type = 'refund' AND notes = $3
      RETURNING amount`,
    [companyId, originalSaleId, `Devolucao de venda (dev ${String(devolucaoSaleId).slice(0, 8)})`]
  );
  const creditRemoved = round2(refundDel.reduce((acc, r) => acc + (parseFloat(r.amount) || 0), 0));

  // 3a. Parcelas: voltam ao estado anterior -- so se ainda estiverem como a
  //     devolucao deixou (um pagamento posterior nao e atropelado).
  const restored = [];
  const skipped = [];
  for (const it of (log && log.installments) || []) {
    const { rowCount } = await client.query(
      `UPDATE credit_installments
          SET status = $3, amount_due = $4, covered_amount = $5, updated_at = NOW()
        WHERE id = $1 AND company_id = $2
          AND status = $6 AND amount_due = $7`,
      [it.id, companyId, it.prev_status, it.prev_amount_due, it.prev_covered, it.new_status, it.new_amount_due]
    );
    (rowCount ? restored : skipped).push(it.id);
  }

  // 3b. A Receber: devolve o que foi cortado. Linha reduzida ainda pendente
  //     recebe de volta; apagada (ou ja baixada) vira linha nova com a chave
  //     da venda como prefixo -- o casamento por LIKE do ledger a encontra.
  let receivableRestored = 0;
  const receivables = (log && log.receivables) || [];
  const withRef = receivables.length ? await ledger._hasReferenceCols() : false;
  for (let k = 0; k < receivables.length; k++) {
    const rc = receivables[k];
    const cut = round2(rc.cut);
    if (cut <= 0.005) continue;
    let done = false;
    if (rc.action === 'reduced') {
      const { rowCount } = await client.query(
        `UPDATE transactions SET amount = amount + $1, updated_at = NOW()
          WHERE id = $2 AND company_id = $3 AND status = 'pending'`,
        [cut, rc.id, companyId]
      );
      done = rowCount > 0;
    }
    if (!done) {
      const params = [
        companyId, cut,
        `Crediario - venda ${originalSaleId} (devolucao cancelada)`,
        `pdv-credit-receivable-${originalSaleId}-devcancel-${String(devolucaoSaleId).slice(0, 8)}-${k}`,
      ];
      if (withRef) params.push(dev.customer_id);
      await client.query(
        `INSERT INTO transactions
           (company_id, type, status, amount, description, category, due_date, paid_at, idempotency_key
            ${withRef ? ', reference_type, reference_id' : ''})
         VALUES ($1, 'income', 'pending', $2, $3, 'Crediario - A Receber',
                 (NOW() AT TIME ZONE 'America/Sao_Paulo')::date, NULL, $4
                 ${withRef ? ", 'customer', $5::uuid" : ''})
         ON CONFLICT (idempotency_key) DO NOTHING`,
        params
      );
    }
    receivableRestored = round2(receivableRestored + cut);
  }

  if (dev.customer_id) {
    try { await creditLedger._updateCreditUsed(client, companyId, dev.customer_id); } catch (_) {}
  }

  return {
    stock_removed: stockRemoved,
    credit_removed: creditRemoved,
    installments_restored: restored,
    installments_skipped: skipped,
    receivable_restored: receivableRestored,
  };
}

// Devolucoes/trocas ATIVAS de uma venda. Cancelar a venda com uma delas de
// pe repunha o item devolvido de novo e deixava o credito solto.
async function activeReturnsOf(client, { companyId, saleId }) {
  const { rows } = await client.query(
    `SELECT DISTINCT ts.id, ts.sale_number, ts.type
       FROM troca_returned_items tri
       JOIN sales ts ON ts.id = tri.troca_sale_id
      WHERE tri.original_sale_id = $1
        AND ts.company_id = $2
        AND COALESCE(ts.status, 'completed') <> 'cancelled'`,
    [saleId, companyId]
  );
  return rows;
}

module.exports = { refundCreditSale, cancelDevolucao, activeReturnsOf };
