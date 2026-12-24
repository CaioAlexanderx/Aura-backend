// ============================================================
// AURA. — Bipe: etiqueta de outra loja do grupo (24/12/2026)
//
// Caso Finesse: duas lojas do mesmo grupo, estoque separado
// (share_products_in_group = false) e cadastro proprio em cada uma. A mesma
// peca tem um codigo de barras em cada loja, e a peca circula com a etiqueta
// da loja que a etiquetou. Bipada na outra, o Caixa dizia "Nao achei produto
// com o codigo", mesmo com o produto e a variante cadastrados ali.
//
// Quando o codigo nao existe na loja, procura-se nas OUTRAS lojas do grupo e
// devolve-se o produto (e a variante) equivalente DA PROPRIA loja: preco,
// estoque e baixa sao sempre os dela. O produto da outra loja nunca sai daqui.
//
// Equivalente = mesmo master_sku ou, sem ele, mesmo nome (sem diferenca de
// caixa e espacos). So vale com UM candidato; na duvida, null (404 de antes).
// Variante = mesmos atributos. Sem variante certa, volta so o produto e o
// Caixa abre o seletor sem nada marcado.
// Produto sem variante entra direto no carrinho: por nome, so com o mesmo
// preco nas duas lojas ("vale presente" de R$ 100 e de R$ 120 nao e o mesmo).
// ============================================================
'use strict';

const NOME = (col) => `regexp_replace(lower(btrim(${col})), '\\s+', ' ', 'g')`;

// "cor=#000000|tamanho=m": a combinacao de atributos da variante.
const ASSINATURA = (idDaVariante) => `(
  SELECT string_agg(lower(btrim(a.attribute_name)) || '=' || lower(btrim(a.value)), '|' ORDER BY lower(btrim(a.attribute_name)))
    FROM product_variant_values a WHERE a.variant_id = ${idDaVariante})`;

const SQL = `
  WITH irmas AS (
    SELECT id FROM companies
     WHERE id <> $1 AND is_active = TRUE
       AND COALESCE(NULLIF(billing_owner_company_id, id), id) = (
         SELECT COALESCE(NULLIF(billing_owner_company_id, id), id) FROM companies WHERE id = $1)
  ), origem AS (
    SELECT p.name, p.master_sku, p.price, NULL::text AS assinatura
      FROM products p
     WHERE p.company_id IN (SELECT id FROM irmas) AND p.is_active = TRUE AND p.barcode = ANY($2::text[])
    UNION
    SELECT p.name, p.master_sku, p.price, ${ASSINATURA('pv.id')}
      FROM product_variants pv JOIN products p ON p.id = pv.product_id
     WHERE p.company_id IN (SELECT id FROM irmas) AND p.is_active = TRUE AND pv.is_active = TRUE
       AND pv.barcode = ANY($2::text[])
  )
  SELECT d.id AS product_id, o.assinatura,
         (o.master_sku IS NOT NULL AND d.master_sku = o.master_sku) AS por_master,
         (d.price = o.price) AS mesmo_preco,
         (SELECT json_agg(json_build_object('id', v.id, 'assinatura', ${ASSINATURA('v.id')}))
            FROM product_variants v WHERE v.product_id = d.id AND v.is_active = TRUE) AS variantes
    FROM origem o
    JOIN products d ON d.company_id = $1 AND d.is_active = TRUE
     AND ((o.master_sku IS NOT NULL AND d.master_sku = o.master_sku)
       OR ${NOME('d.name')} = ${NOME('o.name')})`;

/** Das linhas do SQL, o equivalente da loja ou null. Pura, para testar. */
function escolherEquivalente(linhas) {
  if (!Array.isArray(linhas) || !linhas.length) return null;
  const porMaster = linhas.filter((l) => l.por_master === true);
  const candidatas = porMaster.length ? porMaster : linhas;
  const produtos = new Set(candidatas.map((l) => l.product_id));
  if (produtos.size !== 1) return null;

  const { product_id: productId } = candidatas[0];
  const variantes = candidatas[0].variantes || [];
  if (!variantes.length) {
    const seguro = candidatas.every((l) => l.por_master === true || l.mesmo_preco === true);
    return seguro ? { productId, variantId: null } : null;
  }
  const assinaturas = new Set(candidatas.map((l) => l.assinatura).filter(Boolean));
  const iguais = assinaturas.size === 1 ? variantes.filter((v) => assinaturas.has(v.assinatura)) : [];
  return { productId, variantId: iguais.length === 1 ? iguais[0].id : null };
}

/**
 * O produto DESTA loja para um codigo que so existe em outra loja do grupo.
 * Nunca derruba o bipe: qualquer falha vira null e o Caixa segue como antes.
 * @returns {Promise<{productId: string, variantId: string|null}|null>}
 */
async function acharPelaEtiquetaDeOutraLoja(db, companyId, codigos) {
  try {
    const r = await db.query(SQL, [companyId, codigos]);
    return escolherEquivalente(r && r.rows);
  } catch (err) {
    console.error('[scanner] etiqueta de outra loja:', err.message);
    return null;
  }
}

module.exports = { acharPelaEtiquetaDeOutraLoja, escolherEquivalente };
