// ============================================================
// AURA. — PDV: Lookup de produto por código (BE-15 + PDV-01)
// Suporta: barcode (EAN-13, CODE-128, QR), SKU, nome parcial
// Retorna variantes quando produto tem variantes cadastradas
// ============================================================
const express = require('express');
const router  = require('express').Router({ mergeParams: true });
const db      = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { productVisibilityWhere } = require('../utils/companyGroup');
const { sobEncomendaSql } = require('../utils/sobEncomenda');
// p-85 (08/11/2026, migration 427): De/Por. Toda resposta do bipe traz
// promo_price, promo_starts_at, promo_ends_at, em_promocao e preco_efetivo
// (a regra unica de services/precoEfetivo.js). `price`, `price_override` e
// `effective_price` continuam sendo o preco NORMAL, como antes: o Caixa
// novo (app p-87) vende pelo preco_efetivo.
const {
  camposDoProduto, camposDaVariante, colunasPromo, colunasPromoNulas, comColunasPromo,
} = require('../services/precoEfetivo');

// B2 (p-61b, 17/11/2026): reserva calculada do pedido guardado no Caixa. O
// bipe devolve reserved_qty no produto (todas as variantes) e em cada
// variante, e variant_reserved_qty quando a variante foi bipada. O Caixa
// avisa antes de vender a peca reservada; nunca trava. Falhou, reserva 0.
// Atras da trava PEDIDO_LIBERADO (a mesma do B1): desligada, o bipe nao faz
// consulta nova e a resposta sai byte a byte igual a de antes.
const { lerReservasSemFalhar, reservadoDoProduto, reservadoDaVariante } = require('../services/reservaDoPedido');
const { pedidoLiberado } = require('../services/pedidoBalcao');
// C3 (25/11/2026, migration 467): pecas "com clientes" (venda condicional).
// A peca da condicional saiu da loja; a do pedido so esta separada. Livres =
// estoque - out_qty - reserved_qty (no app). O bipe devolve out_qty no
// produto (todas as variantes) e em cada variante, e variant_out_qty quando a
// variante foi bipada. Nunca trava: o Caixa avisa ("Ver a condicional").
// Atras da trava CONDICIONAL_LIBERADA: desligada, nenhuma consulta nova e
// os campos nao aparecem (resposta igual a de antes). Falhou, 0.
// C9 (26/11/2026, migration 468): pecas "para resolver" (voltaram com defeito
// ou sem etiqueta) na mesma trava: resolver_qty no produto e nas variantes,
// variant_resolver_qty na variante bipada. Nem livre, nem com clientes.
const {
  lerComClientesSemFalhar, lerParaResolverSemFalhar, comClientesDoProduto, comClientesDaVariante,
} = require('../services/comClientes');
const { condicionalLiberada } = require('../services/condicional');
// 24/12/2026 (Finesse): etiqueta impressa em outra loja do grupo, com estoque
// separado. Ver services/etiquetaDeOutraLoja.js.
const { acharPelaEtiquetaDeOutraLoja } = require('../services/etiquetaDeOutraLoja');
// 17/12/2026 (Perfumaria fase 0, migration 515): o tester (nao_vende) vem
// marcado no bipe para o Caixa avisar e nao por no carrinho. Cada variante
// da lista traz nao_vende; o bipe do codigo da propria variante traz
// variant_nao_vende (e, quando e tester, o code e a mensagem do 409 da venda).
const { NAO_VENDE_CODE, NAO_VENDE_MENSAGEM } = require('../services/apresentacoes');

/** Reservas dos produtos do bipe, ou null quando o Pedido nao esta liberado. */
function reservasDoBipe(req, companyId, ids) {
  if (!pedidoLiberado(req)) return Promise.resolve(null);
  return lerReservasSemFalhar(db, companyId, ids, 'scanner');
}

/** Pecas com clientes dos produtos do bipe, ou null quando a Condicional nao esta liberada. */
function foraDoBipe(req, companyId, ids) {
  if (!condicionalLiberada(req)) return Promise.resolve(null);
  return lerComClientesSemFalhar(db, companyId, ids, 'scanner');
}

/** Pecas para resolver dos produtos do bipe, ou null quando a Condicional nao esta liberada. */
function resolverDoBipe(req, companyId, ids) {
  if (!condicionalLiberada(req)) return Promise.resolve(null);
  return lerParaResolverSemFalhar(db, companyId, ids, 'scanner');
}

/** Reserva, pecas com clientes e para resolver, numa ida so (em paralelo). */
function marcasDoBipe(req, companyId, ids) {
  return Promise.all([
    reservasDoBipe(req, companyId, ids), foraDoBipe(req, companyId, ids), resolverDoBipe(req, companyId, ids),
  ]);
}

/**
 * Poe out_qty (e resolver_qty) no produto e nas variantes dele. Sem o mapa
 * (null), nada muda.
 */
function comFora(produto, fora, resolver = null) {
  if (!produto || !fora) return produto;
  produto.out_qty = comClientesDoProduto(fora, produto.id);
  if (resolver) produto.resolver_qty = comClientesDoProduto(resolver, produto.id);
  if (Array.isArray(produto.variants)) {
    produto.variants = produto.variants.map((v) => ({
      ...v,
      out_qty: comClientesDaVariante(fora, produto.id, v.id),
      ...(resolver ? { resolver_qty: comClientesDaVariante(resolver, produto.id, v.id) } : {}),
    }));
  }
  return produto;
}

/** Poe reserved_qty no produto (e nas variantes dele). Sem reservas (null), nada muda. */
function comReservas(produto, reservas) {
  if (!produto || !reservas) return produto;
  produto.reserved_qty = reservadoDoProduto(reservas, produto.id);
  if (Array.isArray(produto.variants)) {
    produto.variants = produto.variants.map((v) => ({ ...v, reserved_qty: reservadoDaVariante(reservas, produto.id, v.id) }));
  }
  return produto;
}

// Colunas promo_* no SELECT (ou nulas, na base sem a 427).
const promoDe = (com, alias, prefixo = '') => `, ${com ? colunasPromo(alias, prefixo) : colunasPromoNulas(prefixo)}`;
// Informativo: o Caixa vende igual; a Nova condicional usa para barrar.
const SOB_ENCOMENDA = `, ${sobEncomendaSql('p.')}`;
// 18/12/2026 (Perfumaria fase 2, migration 517): o kit montado na hora sai
// com o estoque = "da para montar" (services/kits.js); os demais, o saldo.
const ESTOQUE_DO_CATALOGO = require('../services/kits').sqlEstoqueDoCatalogo('p');
// As mesmas, dentro do json_build_object das variantes.
const promoNoJson = (com) => (com
  ? `,
                  'promo_price', pv.promo_price, 'promo_starts_at', pv.promo_starts_at,
                  'promo_ends_at', pv.promo_ends_at`
  : `,
                  'promo_price', NULL, 'promo_starts_at', NULL, 'promo_ends_at', NULL`);

/** Produto do bipe com os campos De/Por (e as variantes, quando vierem). */
function comPromo(row, agora) {
  const out = { ...row, ...camposDoProduto(row, agora), sob_encomenda: row.sob_encomenda === true };
  if (Array.isArray(row.variants)) {
    out.variants = row.variants.map((v) => ({ ...v, ...camposDaVariante(v, row, agora) }));
  }
  return out;
}

// 22/09/2026 — preco no cartao (migration 351). O Caixa precisa de
// products.card_price junto do preco pra decidir o unit_price quando a
// forma e debito/credito. `rodar(col)` monta o SQL com a coluna; base
// atras da 351 da 42703 e a mesma consulta roda sem ela (o produto volta
// sem card_price e o Caixa usa o % da loja). O backend sobe antes da
// migration (CLAUDE.md, armadilha 1) — bipar nao pode cair por isso.
async function comCardPrice(rodar) {
  try {
    return await rodar(', p.card_price');
  } catch (e) {
    if (e.code !== '42703') throw e;
    return rodar('');
  }
}

// 10/10/2026 — produto compartilhado pelo grupo (is_group_shared). A Villa
// Branca da Davi Calçados vende o catálogo da Matriz: o Estoque lista esses
// produtos (products.js), mas o bipe no Caixa só procurava em
// p.company_id=$1 e respondia "não achei" para TODOS eles.
//
// 02/11/2026 — a regra de 10/10 só olhava a dona do grupo (matriz → filial).
// O Estoque é bidirecional: a matriz também lista o compartilhado da filial,
// e o bipe da matriz dizia "não achei" para ele. Agora é a MESMA função do
// Estoque (utils/companyGroup.js). Empresa de fora do grupo nunca entra.
const DA_LOJA_OU_DO_GRUPO = productVisibilityWhere('$1', 'p.');

// O mesmo código pode existir no produto da loja e num compartilhado de
// outra empresa do grupo: o da própria loja ganha (antes da regra
// bidirecional só havia um candidato possível por grupo).
const DA_LOJA_PRIMEIRO = '(p.company_id=$1) DESC';

// O mesmo código de barras pode estar gravado como UPC-A (12 dígitos) e ser
// lido como EAN-13 (com um zero na frente), ou o contrário. Vinha da cópia
// do /scan/:code em pdv.js, que nunca respondeu (removida em 10/10/2026).
function variacoesDoCodigo(code) {
  const alts = new Set([code]);
  if (/^\d{12}$/.test(code)) alts.add('0' + code);
  if (/^\d{13}$/.test(code) && code.startsWith('0')) alts.add(code.slice(1));
  return [...alts];
}

// GET /companies/:id/pdv/scan/:code
// Lookup chamado pelo PDV ao receber código escaneado (jsQR / leitor USB)
router.get('/scan/:code', requireAuth, async (req, res) => {
  const { id: company_id, code } = req.params;
  const cleanCode = (code || '').trim();
  if (!cleanCode) return res.status(400).json({ error: 'Código não informado' });
  const alts = variacoesDoCodigo(cleanCode);
  const agora = new Date();

  // O filtro e o codigo bipado ou, na etiqueta de outra loja do grupo, o id do
  // produto (ou da variante) equivalente desta loja. Devolve a resposta, ou null.
  async function produtoDoBipe(filtro, valor) {
    const { rows } = await comColunasPromo((com) => comCardPrice((cp) => db.query(
      `SELECT p.id, p.name, p.description, p.price, p.cost_price,
              ${ESTOQUE_DO_CATALOGO} AS stock_qty, p.barcode, p.barcode_format, p.category,
              p.sku, p.is_active, p.unit, p.company_id AS stock_company_id${cp}${promoDe(com, 'p')}${SOB_ENCOMENDA},
              COALESCE(json_agg(
                json_build_object(
                  'id', pv.id, 'sku_suffix', pv.sku_suffix,
                  'price_override', pv.price_override,
                  'stock_qty', pv.stock_qty, 'barcode', pv.barcode,
                  'nao_vende', pv.nao_vende,
                  'attributes', (
                    SELECT json_agg(json_build_object('attr', pvval.attribute_name, 'val', pvval.value))
                    FROM product_variant_values pvval WHERE pvval.variant_id=pv.id
                  )${promoNoJson(com)}
                )
              ) FILTER (WHERE pv.id IS NOT NULL), '[]') AS variants
       FROM products p
       LEFT JOIN product_variants pv ON pv.product_id=p.id AND pv.is_active=TRUE
       WHERE ${DA_LOJA_OU_DO_GRUPO} AND ${filtro} AND p.is_active=TRUE
       GROUP BY p.id
       ORDER BY ${DA_LOJA_PRIMEIRO}
       LIMIT 1`,
      [company_id, valor]
    )));
    if (!rows.length) return null;
    const [reservas, fora, resolver] = await marcasDoBipe(req, company_id, [rows[0].id]);
    return { match: 'exact', source: 'barcode', product: comFora(comReservas(comPromo(rows[0], agora), reservas), fora, resolver) };
  }

  async function varianteDoBipe(filtro, valor) {
    const { rows: varRows } = await comColunasPromo((com) => comCardPrice((cp) => db.query(
      `SELECT p.id, p.name, p.price, p.cost_price, ${ESTOQUE_DO_CATALOGO} AS stock_qty,
              p.barcode, p.category, p.sku, p.is_active, p.unit, p.company_id AS stock_company_id${cp}${promoDe(com, 'p')}${SOB_ENCOMENDA},
              pv.id AS variant_id, pv.sku_suffix, pv.price_override,
              pv.stock_qty AS variant_stock, pv.nao_vende AS variant_nao_vende${promoDe(com, 'pv', 'variant_')}
       FROM product_variants pv
       JOIN products p ON p.id=pv.product_id
       WHERE ${DA_LOJA_OU_DO_GRUPO} AND ${filtro} AND pv.is_active=TRUE AND p.is_active=TRUE
       ORDER BY ${DA_LOJA_PRIMEIRO}
       LIMIT 1`,
      [company_id, valor]
    )));
    if (!varRows.length) return null;
    const {
      variant_promo_price, variant_promo_starts_at, variant_promo_ends_at, variant_nao_vende, ...linha
    } = varRows[0];
    const tester = variant_nao_vende === true;
    const daVariante = camposDaVariante({
      price_override: linha.price_override,
      promo_price: variant_promo_price, promo_starts_at: variant_promo_starts_at, promo_ends_at: variant_promo_ends_at,
    }, linha, agora);
    const [reservas, fora, resolver] = await marcasDoBipe(req, company_id, [linha.id]);
    return {
      match: 'exact', source: 'variant_barcode',
      product: comFora(comReservas(comPromo(linha, agora), reservas), fora, resolver),
      variant_id: linha.variant_id,
      ...(reservas ? { variant_reserved_qty: reservadoDaVariante(reservas, linha.id, linha.variant_id) } : {}),
      ...(fora ? { variant_out_qty: comClientesDaVariante(fora, linha.id, linha.variant_id) } : {}),
      ...(resolver ? { variant_resolver_qty: comClientesDaVariante(resolver, linha.id, linha.variant_id) } : {}),
      effective_price: linha.price_override || linha.price,
      // 427: o preco que vale agora PARA A VARIANTE bipada (o do produto
      // esta em product.preco_efetivo).
      ...daVariante,
      // 515: tester. O Caixa avisa e nao poe no carrinho; a venda daria 409.
      variant_nao_vende: tester,
      ...(tester ? { code: NAO_VENDE_CODE, aviso: NAO_VENDE_MENSAGEM } : {}),
    };
  }

  try {
    // 1. Match exato por barcode; 2. por barcode de variante
    const exato = await produtoDoBipe('p.barcode=ANY($2::text[])', alts)
      || await varianteDoBipe('pv.barcode=ANY($2::text[])', alts);
    if (exato) return res.json(exato);

    // 3. Match por SKU
    let { rows } = await comColunasPromo((com) => comCardPrice((cp) => db.query(
      `SELECT p.id, p.name, p.price, p.cost_price, ${ESTOQUE_DO_CATALOGO} AS stock_qty,
              p.barcode, p.category, p.sku, p.is_active, p.unit, p.company_id AS stock_company_id${cp}${promoDe(com, 'p')}${SOB_ENCOMENDA}
       FROM products p
       WHERE ${DA_LOJA_OU_DO_GRUPO} AND p.sku=$2 AND p.is_active=TRUE
       ORDER BY ${DA_LOJA_PRIMEIRO} LIMIT 1`,
      [company_id, cleanCode]
    )));
    if (rows.length) {
      const [reservas, fora, resolver] = await marcasDoBipe(req, company_id, [rows[0].id]);
      return res.json({ match: 'exact', source: 'sku', product: comFora(comReservas(comPromo(rows[0], agora), reservas), fora, resolver) });
    }

    // 4. Busca textual por nome/SKU (retorna até 8 sugestões)
    ({ rows } = await comColunasPromo((com) => comCardPrice((cp) => db.query(
      `SELECT p.id, p.name, p.price, ${ESTOQUE_DO_CATALOGO} AS stock_qty, p.barcode, p.sku, p.category, p.unit, p.company_id AS stock_company_id${cp}${promoDe(com, 'p')}${SOB_ENCOMENDA}
       FROM products p
       WHERE ${DA_LOJA_OU_DO_GRUPO} AND p.is_active=TRUE
         AND (p.name ILIKE $2 OR p.sku ILIKE $2)
       ORDER BY p.name LIMIT 8`,
      [company_id, `%${cleanCode}%`]
    ))));
    if (rows.length) {
      const [reservas, fora, resolver] = await marcasDoBipe(req, company_id, rows.map((r) => r.id));
      return res.status(207).json({
        match: 'partial',
        message: 'Nenhum código exato encontrado. Sugestões:',
        suggestions: rows.map((r) => comFora(comReservas(comPromo(r, agora), reservas), fora, resolver)),
      });
    }

    // 5. Etiqueta de outra loja do grupo: responde com o produto DESTA loja.
    const daqui = await acharPelaEtiquetaDeOutraLoja(db, company_id, alts);
    if (daqui) {
      const resposta = (daqui.variantId && await varianteDoBipe('pv.id=$2::uuid', daqui.variantId))
        || await produtoDoBipe('p.id=$2::uuid', daqui.productId);
      if (resposta) return res.json({ ...resposta, etiqueta_de_outra_loja: true });
    }

    res.status(404).json({ match: 'none', error: 'Produto não encontrado', code: cleanCode });
  } catch (err) {
    console.error('scanner lookup error:', err);
    res.status(500).json({ error: 'Erro na busca do código' });
  }
});

// GET /companies/:id/pdv/scan/batch
// Body: { codes: ['123','456'] }
// Lookup em lote para carregar múltiplos itens de uma vez
router.post('/scan/batch', requireAuth, async (req, res) => {
  const { codes } = req.body;
  if (!codes?.length) return res.status(400).json({ error: 'codes obrigatório' });
  try {
    const { rows: linhas } = await comColunasPromo((com) => comCardPrice((cp) => db.query(
      `SELECT p.id, p.name, p.price, p.cost_price, ${ESTOQUE_DO_CATALOGO} AS stock_qty, p.barcode, p.sku, p.category, p.unit, p.company_id AS stock_company_id${cp}${promoDe(com, 'p')}${SOB_ENCOMENDA}
       FROM products p
       WHERE ${DA_LOJA_OU_DO_GRUPO} AND p.is_active=TRUE
         AND (p.barcode=ANY($2) OR p.sku=ANY($2))`,
      [req.params.id, codes]
    )));
    const agora = new Date();
    const [reservas, fora, resolver] = await marcasDoBipe(req, req.params.id, linhas.map((r) => r.id));
    const rows = linhas.map((r) => comFora(comReservas(comPromo(r, agora), reservas), fora, resolver));
    // Mesmo código na loja e num compartilhado do grupo: o da loja ganha.
    const byCode = {};
    const guardar = (code, p) => {
      const atual = byCode[code];
      if (!atual || (atual.stock_company_id !== req.params.id && p.stock_company_id === req.params.id)) byCode[code] = p;
    };
    rows.forEach(p => {
      if (p.barcode) guardar(p.barcode, p);
      if (p.sku)     guardar(p.sku, p);
    });
    res.json({ found: rows.length, products: byCode });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
