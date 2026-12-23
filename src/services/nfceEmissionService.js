// ============================================================
// AURA. — Service: Emissão automática de NFC-e para pedidos digitais
//
// Chamado internamente pelo service de confirmação de pedido (sem auth).
// Se nfce_config não existe ou está inativa, retorna {skipped: true}
// sem erro — emissão é opcional e nunca bloqueia o pedido.
//
// Hotfix 05/05: SELECT alinhado com routes/nfce.js (alias
// address_district AS address_neighborhood, IE fallback nfce_config,
// passa serie/numero pro service de Nuvem Fiscal).
// ============================================================
'use strict';

const nuvemfiscal = require('./nuvemfiscal');

// 22/12/2026: mesma tabela do /nfce/emit; forma desconhecida e 99, nunca 01.
const { tPagDaForma: paymentCode } = require('./formaDaNota');
const ncmDaNota = require('./ncmDaNota');
const { separarServicos } = require('./nfceSemServico');
const { productVisibilityWhere } = require('../utils/companyGroup');

// NCM e unidade do cadastro, com a regra do grupo (o produto da matriz
// vendido pela filial acha o NCM da matriz), a mesma do /nfce/emit.
async function lerProdutos(dbClient, companyId, itens) {
  const ids = [...new Set(itens.map((i) => i.product_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const { rows } = await dbClient.query(
    `SELECT id, ncm, unit, nota_fiscal FROM products WHERE id = ANY($1::uuid[]) AND ${productVisibilityWhere('$2')}`,
    [ids, companyId]
  );
  return new Map(rows.map((p) => [p.id, p]));
}

async function emitForDigitalOrder({ orderId, dbClient }) {
  const { rows: orders } = await dbClient.query(
    'SELECT * FROM digital_orders WHERE id = $1', [orderId]
  );
  if (!orders.length) return { skipped: true, reason: 'order_not_found' };
  const order = orders[0];

  if (order.nfce_id) {
    return { skipped: true, reason: 'already_emitted', nfce_id: order.nfce_id };
  }

  const { rows: items } = await dbClient.query(
    'SELECT * FROM digital_order_items WHERE order_id = $1', [orderId]
  );
  if (!items.length) return { skipped: true, reason: 'no_items' };

  const { rows: configs } = await dbClient.query(
    'SELECT * FROM nfce_config WHERE company_id = $1', [order.company_id]
  );
  if (!configs.length || !configs[0].is_active) {
    console.warn('[nfce] config nao configurada/inativa pra company', order.company_id);
    return { skipped: true, reason: 'nfce_not_configured' };
  }
  const config = configs[0];

  const productById = await lerProdutos(dbClient, order.company_id, items);
  const { produtos } = separarServicos(items, productById);
  if (!produtos.length) return { skipped: true, reason: 'somente_servicos' };

  const nfceItems = produtos.map(i => ({
    product_id:   i.product_id,
    product_name: i.product_name,
    quantity:     parseFloat(i.quantity),
    unit_price:   parseFloat(i.unit_price),
    discount:     0,
    subtotal:     parseFloat(i.subtotal),
  }));

  let totalProducts = 0;
  for (const it of nfceItems) totalProducts += it.quantity * it.unit_price;
  const totalNfce = Math.round(totalProducts * 100) / 100;

  const customerName  = order.customer_name       || null;
  const customerCpf   = order.customer_cpf_cnpj   || null;
  const paymentMethod = order.payment_method === 'pix'         ? 'pix'
                      : order.payment_method === 'on_delivery' ? 'outros' /* pago na entrega: nao sabemos a forma */
                      : order.payment_method || 'dinheiro';

  // 22/12/2026: produto sem NCM deixa a nota pendente, sem numero, ligada ao
  // pedido. Quem confirma o pedido avisa a loja (digitalOrderConfirmation.js).
  const ncmDoItem = (i) => (productById.get(i.product_id) || {}).ncm;
  const semNcm = ncmDaNota.produtosSemNcm(nfceItems, ncmDoItem);
  if (semNcm.length) {
    const mensagem = ncmDaNota.mensagemSemNcm(semNcm);
    const pendente = await ncmDaNota.guardarPendente((sql, p) => dbClient.query(sql, p), {
      companyId: order.company_id, saleId: null, tipo: 'nfce', transactionId: order.transaction_id,
      customerCpf, customerName, itens: nfceItems,
      totalProdutos: totalProducts, totalDesconto: 0, totalNota: totalNfce,
      formaDePagamento: paymentMethod, userId: null, mensagem,
    });
    await dbClient.query('UPDATE digital_orders SET nfce_id = $1 WHERE id = $2', [pendente.id, orderId]);
    return { skipped: false, nfce_id: pendente.id, numero: null, status: 'pendente', sem_ncm: semNcm, error_message: mensagem };
  }

  const numeroNF = config.next_number;
  const serieNF  = config.serie_nfce;

  const now = new Date();
  const yy  = String(now.getFullYear()).slice(2);
  const mm  = String(now.getMonth() + 1).padStart(2, '0');
  const chaveAcesso = `${config.uf}${yy}${mm}${'0'.repeat(14)}65${String(serieNF).padStart(3, '0')}${String(numeroNF).padStart(9, '0')}1${'0'.repeat(8)}1`;

  const { rows: created } = await dbClient.query(
    `INSERT INTO nfce_emissions
       (company_id, sale_id, transaction_id, numero, serie, chave_acesso, status,
        customer_cpf, customer_name, items, total_products, total_discount, total_nfce,
        payment_method, payment_change, emitted_by, tipo)
     VALUES ($1, NULL, $2, $3, $4, $5, 'processando',
             $6, $7, $8, $9, 0, $10, $11, 0, NULL, 'nfce')
     RETURNING id, numero, chave_acesso, status`,
    [order.company_id, order.transaction_id,
     numeroNF, serieNF, chaveAcesso,
     customerCpf, customerName, JSON.stringify(nfceItems),
     totalProducts, totalNfce, paymentMethod]
  );

  await dbClient.query(
    'UPDATE nfce_config SET next_number = next_number + 1, updated_at = NOW() WHERE company_id = $1',
    [order.company_id]
  );

  let finalStatus = 'processando';

  if (config.ambiente === 'homologacao' && process.env.NUVEM_FISCAL_FORCE !== 'true') {
    await dbClient.query(
      `UPDATE nfce_emissions
          SET status       = 'autorizada',
              protocolo    = 'HOMOLOG-' || LPAD(numero::text, 6, '0'),
              authorized_at = NOW()
        WHERE id = $1`,
      [created[0].id]
    );
    finalStatus = 'autorizada';

  } else {
    try {
      // SELECT com alias address_district AS address_neighborhood (real column).
      const { rows: companies } = await dbClient.query(
        `SELECT cnpj, legal_name, trade_name,
                address_street, address_number,
                address_district AS address_neighborhood,
                address_city, address_state, address_zip,
                inscricao_estadual, inscricao_municipal,
                ibge_code, email, phone, tax_regime
         FROM companies WHERE id = $1`,
        [order.company_id]
      );
      const company = companies[0];

      // IE fallback: companies.inscricao_estadual ?? nfce_config.inscricao_estadual
      if (company && !company.inscricao_estadual && config.inscricao_estadual) {
        company.inscricao_estadual = config.inscricao_estadual;
      }

      if (company && company.cnpj && company.ibge_code && company.inscricao_estadual) {
        const nfItems = nfceItems.map(i => ({
          code:        String(i.product_id || ''),
          name:        i.product_name,
          description: i.product_name,
          cfop:        '5102',
          unit:        ncmDaNota.unidadeDaNota((productById.get(i.product_id) || {}).unit),
          quantity:    i.quantity,
          price:       i.unit_price,
          ncm:         ncmDaNota.ncmValido(ncmDoItem(i)),
        }));

        const provResult = await nuvemfiscal.emitNfce(company, {
          items:          nfItems,
          total_value:    totalNfce,
          payment_method: paymentCode(paymentMethod),
          recipient_cpf:  customerCpf,
          recipient_name: customerName,
          serie:          serieNF,
          numero:         numeroNF,
          reference:      `nfce-auto-${created[0].id}`,
        });

        finalStatus = provResult.status === 'autorizado' ? 'autorizada'
                    : provResult.status === 'rejeitado'  ? 'rejeitada'
                    : 'processando';

        await dbClient.query(
          `UPDATE nfce_emissions
              SET status         = $1::varchar,
                  nuvemfiscal_id = $2,
                  chave_acesso   = COALESCE($3, chave_acesso),
                  protocolo      = $4,
                  xml_url        = COALESCE(xml_url, $5),
                  pdf_url        = COALESCE(pdf_url, $6),
                  authorized_at  = CASE WHEN $1::varchar = 'autorizada' THEN NOW() ELSE NULL END
            WHERE id = $7`,
          [finalStatus, provResult.id || null, provResult.chave_acesso || null,
           provResult.protocolo || null, provResult.link_xml || null,
           provResult.link_pdf || null, created[0].id]
        );
      } else {
        const missing = [];
        if (!company?.cnpj)               missing.push('cnpj');
        if (!company?.ibge_code)          missing.push('ibge_code');
        if (!company?.inscricao_estadual) missing.push('inscricao_estadual');
        await dbClient.query(
          `UPDATE nfce_emissions SET status = 'erro', error_message = $1 WHERE id = $2`,
          [`Empresa sem campos obrigatórios: ${missing.join(', ')}`, created[0].id]
        );
        finalStatus = 'erro';
      }
    } catch (apiErr) {
      console.error('[nfce] Nuvem Fiscal emit error (digital order):', apiErr.message);
      await dbClient.query(
        `UPDATE nfce_emissions SET status = 'erro', error_message = $1 WHERE id = $2`,
        [apiErr.message, created[0].id]
      );
      finalStatus = 'erro';
    }
  }

  await dbClient.query(
    'UPDATE digital_orders SET nfce_id = $1 WHERE id = $2',
    [created[0].id, orderId]
  );

  return {
    skipped: false,
    nfce_id: created[0].id,
    numero:  created[0].numero,
    status:  finalStatus,
  };
}

module.exports = { emitForDigitalOrder };
