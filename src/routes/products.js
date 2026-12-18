// ============================================================
// AURA. -- S4: Products CRUD
// Plan limits: essencial=2000, negocio=7000, expansao=unlimited
// FIX: DELETE tries first, handles FK with retry
// FEAT: image_url included in GET and PATCH
// FEAT (mai/2026): ncm exposto no CRUD — pré-requisito do form de NCM
//   no aura-app. sanitizeNcm strip não-dígitos e exige 8 chars.
// FEAT (mai/2026): is_group_shared — produtos do billing_owner_company_id
//   ficam visíveis para CNPJs subsidiários do mesmo grupo (migration 100).
// FIX (07/05/2026): GET listagem desacoplada do plan limit. Plan limit
//   ainda gating do CADASTRO (POST), mas o GET agora só aplica HARD_CAP
//   (20k) — clientes com produtos cadastrados acima do plano (import CSV
//   legacy ou downgrade) continuam enxergando todo o catálogo.
//   Bug Davi (07/05): plano negocio (7000) com 10.157 produtos →
//   3.157 produtos invisíveis no Estoque.
// FIX (08/05/2026): visibilidade BIDIRECIONAL no grupo. Antes a migration
//   100 só fazia subsidiária ver produtos shared do billing_owner; matriz
//   NÃO via produtos shared das subsidiárias.
//   Bug Davi: produto criado em Villa Branca (cnpj2) ficava invisível na
//   Matriz. Sintoma "alterar preço dá 404" era a inconsistência GET-vs-
//   PATCH (PATCH não casava produto shared visto pela subsidiária).
//   Solução:
//     - GET/PATCH/DELETE usam visibilityWhere() — bidirecional via group_root.
//     - POST defaulta is_group_shared=true para empresa em billing group.
//     - Migration 102 backfill em produtos existentes.
//     - group_root(empresa) = billing_owner se subsidiária, senão a própria
//       empresa. Empresas com mesmo group_root estão no mesmo grupo.
// FIX (12/05/2026): DELETE retry chain nullifica FKs antes de re-deletar
//   mas explodia em 42P01 quando o deployment nao tinha a migration de
//   barbershop (caso Eryca/Finesse — varejo puro). safeNullProductRef
//   ignora 42P01 e segue o resto da cadeia.
// FIX (24/10/2026): a cadeia de retry virou services/excluirProduto.js —
//   anula tambem as referencias as VARIANTES (sale_items.variant_id segurava
//   a variante vendida e devolvia 409) e, se ainda assim nao der, arquiva.
// FEAT (19/05/2026): suporte a variantes no GET. variants_stock_total
//   agrega SUM(product_variants.stock_qty) e variant_barcodes lista
//   ARRAY_AGG dos barcodes das variants ativas. Search WHERE estendido
//   pra match em pv.barcode (bipando variant encontra o pai).
//   Necessario depois da migration que move estoque do pai pras variants
//   (zera products.stock_qty do pai). Sem isso o KPI "Unidades totais"
//   subnotifica e o lowStock infla.
// FEAT (21/05/2026): merge_suggestion no POST — detecta produtos sem
//   variantes com mesmo nome base (strip de sufixo de tamanho) e retorna
//   { nome_base, count } junto com o produto criado. Não bloqueia a criação.
// FIX (21/05/2026): GET filtra is_active = true — produtos filhos de
//   variante (desativados no merge) não aparecem mais no Estoque/PDV.
//   Sem esse filtro, "Beira Rio Mule Napa Camel - 37" (is_active=false)
//   aparecia na lista com stock=0, causando "estoque baixo" no PDV quando
//   Davi clicava nele ao invés do pai com variantes.
// ============================================================
const router = require('express').Router({ mergeParams: true });
const { sobEncomendaSql } = require('../utils/sobEncomenda');
const { normalizeGallery } = require('../services/productGallery');
const { companyGroupWhere, productVisibilityWhere } = require('../utils/companyGroup');
const db = require('../config/database');
const { avancarSemEsperar } = require('../services/onboardingProgress');
// 14/11/2026 (CP6 da revisao de cores): busca pelo nome da cor.
const { grafiasDaMesmaCor } = require('../services/paletaDeCores');
const { nomesDeCorDasVariantes } = require('../services/nomeDaCor');
// t3-05 (18/10/2026): NCM fora da tabela da Receita so AVISA (ncm_aviso), nunca bloqueia.
const { avisoDeNcm } = require('../services/ncmTable');
// 24/10/2026: exclusao confirmada nunca e negada (anula historico ou arquiva).
const { excluirProdutoComHistorico } = require('../services/excluirProduto');
// 18/12/2026 (Perfumaria fase 2, migration 517): estoque do kit no catalogo.
const ESTOQUE_DO_CATALOGO = require('../services/kits').sqlEstoqueDoCatalogo('products');
const { respostaDeBarcodeDuplicado } = require('../services/barcodeDuplicado');
// p-84 (08/11/2026, migration 427): De/Por. Campos novos em toda resposta de
// produto e variante: promo_price, promo_starts_at, promo_ends_at,
// em_promocao, preco_efetivo. `price` segue sendo o preco normal ("De").
const {
  camposDoProduto, camposDaVariante, colunasPromo, colunasPromoNulas, comColunasPromo,
} = require('../services/precoEfetivo');
// Migration 437 (10/11/2026): campos de NFS-e do servico (cTribNac, NBS,
// cTribMun, aliquota do ISS, descricao da nota, IBS/CBS). Validacao e
// leitura num lugar so; o emissor (services/nfseNacional) le as colunas.
const { lerCamposNfse, camposNfseDaLinha, COLUNAS_SELECT: COLS_NFSE } = require('../services/camposNfseDoItem');
// Migration 442 — em que nota o item sai ('nfce' | 'nfse' | null = segue o tipo).
const { lerNotaFiscal, notaFiscalOut } = require('../services/notaDoItem');
// B2 (p-61b, 17/11/2026): reserva calculada do pedido guardado no Caixa.
// Uma consulta a mais, so com produto de id uuid na pagina; falhou, reserva 0.
// Atras da trava PEDIDO_LIBERADO (a mesma do B1): desligada, nenhuma consulta
// nova e a resposta sai byte a byte igual a de antes.
const { lerReservasSemFalhar, reservadoDoProduto, reservasPorVariante } = require('../services/reservaDoPedido');
const { pedidoLiberado } = require('../services/pedidoBalcao');
// C3 (25/11/2026, migration 467): pecas com clientes (venda condicional),
// separadas do reservado: a peca saiu da loja. Atras da trava
// CONDICIONAL_LIBERADA: desligada, nenhuma consulta nova e os campos nao
// aparecem. Falhou (base sem a 467), 0.
// C9 (26/11/2026, migration 468): pecas "para resolver" (voltaram com
// defeito ou sem etiqueta), na mesma trava: nem livre, nem com clientes.
const {
  lerComClientesSemFalhar, lerParaResolverSemFalhar, comClientesDoProduto, comClientesPorVariante,
} = require('../services/comClientes');
const { condicionalLiberada } = require('../services/condicional');

// ─── Fase 1 fornecedores (16/09/2026) ────────────────────────
//
// products.supplier_id (migration 342) aponta pra suppliers. A mesma
// visibilidade de GRUPO ECONOMICO de suppliers.js (companyGroupWhere) --
// NAO a visibilidade de produto (visibilityWhere/is_group_shared): um
// fornecedor do grupo pode ser vinculado por qualquer empresa do grupo,
// tenha ela is_group_shared ligado ou nao nos PRODUTOS dela. As duas
// visibilidades sao dominios diferentes que so coincidem por acaso
// quando a empresa e standalone.
//
// Retorna { id, name, cnpj } do supplier se `supplierId` for visivel
// pra `cid`, ou null se nao existir/nao for visivel (o caller decide se
// isso e 404).
async function resolveSupplier(supplierId, cid) {
  if (!supplierId) return null;
  const { rows } = await db.query(
    `SELECT id, name, cnpj FROM suppliers WHERE id = $1 AND ${companyGroupWhere('$2')}`,
    [supplierId, cid]
  );
  return rows[0] || null;
}

const HARD_CAP = 20000;

function getPlanLimit(plan) {
  switch ((plan || '').toLowerCase()) {
    case 'expansao':
    case 'personalizado': return 999999;
    case 'negocio':       return 7000;
    default:              return 2000;
  }
}

function sanitizeNcm(raw) {
  if (raw === undefined || raw === null) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 0) return null;
  if (digits.length !== 8) return null;
  return digits;
}

// 22/09/2026 (Matcon M2): CEST tem 7 digitos; guardamos so digitos ou null.
function sanitizeCest(v) {
  if (v === null || v === undefined) return null;
  const d = String(v).replace(/\D/g, '');
  return d.length === 7 ? d : null;
}

// 22/09/2026: products.brand (migration 261) existia so pra extracao
// retroativa (brand-candidates); o front do Matcon (app#941) agora manda
// `brand` direto no corpo do POST/PATCH e o valor se perdia — nem
// fieldMap nem INSERT tinham a coluna. Mesmo tratamento dos outros campos
// de texto curtos e opcionais (material/medidas/cuidados): trim, null
// quando vazio, corte de tamanho pra nao virar coluna gigante.
function sanitizeBrand(v) {
  return v && String(v).trim() ? String(v).trim().slice(0, 120) : null;
}

// ─── card_price (migration 351) ──────────────────────────
//
// Preco no cartao (debito/credito), opcional. Vazio = segue o acrescimo
// padrao da loja (pdv_settings.card_price_pct), por isso null e nao 0:
// preco zero no cartao nao existe, e gravar 0 faria o Caixa cobrar nada.
// Aceita numero ou texto com virgula ("12,50" / "1.234,56"), arredonda a
// 2 casas (a coluna e NUMERIC(10,2)). Negativo ou lixo e erro — virar
// null em silencio esconderia o engano da lojista.
//
// @returns {{value: number|null} | {error: string}}
function sanitizeCardPrice(raw) {
  let bruto = typeof raw === 'string' ? raw.replace(/R\$/g, '').trim() : raw;
  if (bruto === null || bruto === undefined || bruto === '') return { value: null };
  if (typeof bruto === 'boolean') return { error: 'card_price deve ser um valor maior que zero ou vazio' };
  if (typeof bruto === 'string' && bruto.includes(',')) bruto = bruto.replace(/\./g, '').replace(',', '.');
  const n = Number(bruto);
  if (!Number.isFinite(n) || n < 0) return { error: 'card_price deve ser um valor maior que zero ou vazio' };
  const arredondado = Math.round(n * 100) / 100;
  return { value: arredondado > 0 ? arredondado : null };
}

/** NUMERIC chega do pg como string; null/ausente (base sem a 351) vira null. */
function cardPriceOut(v) {
  if (v === null || v === undefined) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// ─── duration_minutes (migration 323) ────────────────────
//
// O app escrevia "Duracao: 45 min" no FIM DA DESCRICAO. Descricao e texto
// livre que vai pra vitrine e pro WhatsApp — a duracao ficava presa la,
// impossivel de somar numa agenda ou de ordenar. Agora e coluna.
//
// So INTEIRO de minutos. "1h30" e problema do cliente: quem converte e a
// tela, porque e la que a lojista digita e e la que o erro tem que
// aparecer. Aceitar string aqui seria inventar um segundo parser de
// duracao, e dois parsers de duracao sempre divergem.
//
// null/'' apagam o valor — servico que deixou de ter duracao fixa.
//
// @returns {{value: number|null} | {error: string}}
function sanitizeDurationMinutes(raw) {
  const bruto = typeof raw === 'string' ? raw.trim() : raw;
  if (bruto === null || bruto === undefined || bruto === '') return { value: null };
  if (typeof bruto === 'boolean') return { error: 'duration_minutes deve ser um inteiro de minutos (>= 0) ou null' };
  const n = Number(bruto);
  if (!Number.isInteger(n) || n < 0) {
    return { error: 'duration_minutes deve ser um inteiro de minutos (>= 0) ou null' };
  }
  return { value: n };
}

// ─── Visibilidade de grupo (BIDIRECIONAL) ────────────────
//
// Regra: produto P visível para empresa X se
//   P.company_id = X
//   OU (P.is_group_shared E group_root(P.company_id) = group_root(X))
//
// SQL: COALESCE(NULLIF(billing_owner_company_id, id), id) = group_root.
//
// Pra empresa standalone (sem grupo), a lista de empresas-do-grupo
// contém só ela mesma → visibilidade idêntica ao caso single-company.
function visibilityWhere(idParam, cidParam) {
  return `id = ${idParam} AND ${listVisibilityWhere(cidParam)}`;
}

// Versão sem o `id =` para uso em listagens.
// `prefix` (ex.: 'p.') qualifica as colunas quando a consulta tem JOIN;
// sem prefixo o texto sai idêntico ao de sempre.
// 02/11/2026: a regra mora em utils/companyGroup.js (productVisibilityWhere)
// para o bipe, a venda e a troca do Caixa usarem a MESMA — antes elas só
// enxergavam matriz → filial e a matriz não vendia o compartilhado da filial.
const listVisibilityWhere = productVisibilityWhere;

// ─── GET / ──────────────────────────────────
router.get('/', async (req, res) => {
  const cid = req.params.id;
  const planLimit = getPlanLimit(req.user?.plan);
  const requested = parseInt(req.query.limit);
  const limit = Math.min(
    Number.isFinite(requested) && requested > 0 ? requested : HARD_CAP,
    HARD_CAP
  );
  const offset = parseInt(req.query.offset) || 0;
  const category = req.query.category;
  const search = req.query.search;

  try {
    // FIX (21/05/2026): is_active = true filtra produtos desativados (filhos
    // de variante) — sem isso aparecem na lista com stock=0 causando
    // "estoque baixo" no PDV quando o usuário clica no filho ao invés do pai.
    let where = `WHERE is_active = true AND ${listVisibilityWhere('$1')}`;
    const params = [cid];

    if (category) { where += ` AND category = $${params.length + 1}`; params.push(category); }
    if (search) {
      // 19/05/2026: busca tambem em variant.barcode — usuario bipa o
      // barcode da variante e queremos encontrar o pai. Sem isso, depois
      // da migration que move barcode pras variants, o pai com barcode=NULL
      // some da busca por codigo de barras.
      where += ` AND (
        name ILIKE $${params.length + 1}
        OR sku ILIKE $${params.length + 1}
        OR barcode ILIKE $${params.length + 1}
        OR EXISTS (
          SELECT 1 FROM product_variants pv
          WHERE pv.product_id = products.id
            AND pv.is_active = true
            AND pv.barcode ILIKE $${params.length + 1}
        )
        OR EXISTS (
          -- 14/11/2026 (CP6 da revisao de cores): pelo nome da cor da
          -- variante; "preta" acha "Preto" (grafias da mesma cor na paleta).
          SELECT 1 FROM product_variants pvc
          WHERE pvc.product_id = products.id
            AND pvc.is_active = true
            AND replace(translate(lower(coalesce(pvc.color_name, '')),
                        'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc'), '-', ' ')
                LIKE ANY ($${params.length + 2}::text[])
        )
      )`;
      params.push(`%${search}%`);
      params.push(grafiasDaMesmaCor(search).map((g) => `%${g}%`));
    }

    // 23/09/2026: contagem e lista saem JUNTAS. Antes uma esperava a outra, e
    // cada espera custa ~190 ms (ida e volta Railway us-west -> Supabase Sao
    // Paulo). A ordem das chamadas a db.query nao muda: o COUNT e disparado
    // primeiro e o comFallbackDeFicha dispara a 1a tentativa da lista logo
    // em seguida, sem esperar nada; os degraus de 42703 so saem depois que a
    // tentativa anterior falha, como antes. Erro em qualquer uma continua 500.
    const countP = db.query(`SELECT COUNT(*) AS total FROM products ${where}`, params);
    // Migration 305 — ficha tecnica. Tentar-e-cair em vez de consultar o
    // information_schema: uma query a mais desloca a sequencia de mocks
    // dos testes de integracao, e no caminho feliz ela e pura perda.
    // 427 (De/Por): as colunas promo_* entram por fora da escada da ficha;
    // base sem a 427 cai para NULL e memoriza por 5 min (precoEfetivo.js).
    const dataP = comColunasPromo((comPromo) => comFallbackDeFicha((colsFicha, colDuracao, colsMatcon, colCartao, colsNfse, colNota) => db.query(
      `SELECT id, name, sku, barcode, category, description, price, cost_price,
              ${ESTOQUE_DO_CATALOGO} AS stock_qty, kit_modo,
              stock_min, stock_max, unit, color, size, image_url, ncm,
              -- brand (migration 261) e mais antiga que a 305/342/350 acima,
              -- entao fica direto aqui, sem degrau de fallback 42703.
              brand,
              ${colsMatcon}
              ${colCartao}
              ${colsNfse}
              ${colNota}
              ${colsFicha}
              ${colDuracao}
              ${comPromo ? colunasPromo() : colunasPromoNulas()},
              is_active, is_group_shared, company_id, created_at,
              -- Condicional (QA 28/11): peca personalizavel feita sob encomenda nao sai em
              -- condicional; o app barra no passo 2 em vez de so no Guardar.
              ${sobEncomendaSql()},
              supplier_id,
              -- Fase 1 fornecedores: objeto pronto em vez de 3 colunas soltas --
              -- fica null quando supplier_id e null OU aponta pra um supplier
              -- fora da visibilidade de grupo (nao deveria acontecer, mas o
              -- JOIN sem checar grupo aqui e so leitura, nao escrita).
              (SELECT json_build_object('id', sup.id, 'name', sup.name, 'cnpj', sup.cnpj)
               FROM suppliers sup WHERE sup.id = products.supplier_id) AS supplier_json,
              (SELECT EXISTS(SELECT 1 FROM product_variants pv WHERE pv.product_id = products.id AND pv.is_active = true)) AS has_variants,
              -- 19/05/2026: SUM do estoque das variants ativas pra alimentar UI/KPIs
              -- depois que a migration zera products.stock_qty do pai.
              COALESCE(
                (SELECT SUM(pv.stock_qty) FROM product_variants pv
                 WHERE pv.product_id = products.id AND pv.is_active = true),
                0
              ) AS variants_stock_total,
              -- ARRAY dos barcodes das variants ativas — frontend usa pra
              -- scanner local achar o pai bipando barcode de variant.
              COALESCE(
                (SELECT array_agg(pv.barcode) FROM product_variants pv
                 WHERE pv.product_id = products.id
                   AND pv.is_active = true
                   AND pv.barcode IS NOT NULL),
                ARRAY[]::TEXT[]
              ) AS variant_barcodes,
              -- 14/11/2026 (CP6): a cor de cada variante ativa, para a busca
              -- do Caixa e do Estoque achar pelo nome (variant_color_names).
              (SELECT json_agg(json_build_object(
                        'color_name', pv.color_name, 'sku_suffix', pv.sku_suffix,
                        'attributes', (SELECT json_agg(json_build_object('attribute', x.attribute_name, 'value', x.value))
                                         FROM product_variant_values x WHERE x.variant_id = pv.id)))
                 FROM product_variants pv
                WHERE pv.product_id = products.id AND pv.is_active = true) AS variant_cores
       FROM products ${where} ORDER BY name ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    )));
    const [countRes, dataRes] = await Promise.all([countP, dataP]);
    const agora = new Date();

    const products = dataRes.rows.map(r => ({
      id: r.id, name: r.name || '', sku: r.sku || '', barcode: r.barcode || '',
      category: r.category || 'Produtos', description: r.description || '',
      price: parseFloat(r.price) || 0, cost_price: parseFloat(r.cost_price) || 0,
      // 22/09/2026 (Matcon M0): stock_qty e NUMERIC(10,3) desde a 001, mas o
      // parseInt aqui truncava 12,5 m² para 12 na resposta. parseFloat e
      // neutro para inteiros.
      stock_qty: parseFloat(r.stock_qty) || 0, min_stock: parseFloat(r.stock_min) || 0,
      stock_max: parseFloat(r.stock_max) || 0, unit: r.unit || 'un',
      // Matcon M0/M2 (migration 350): unidade de compra e fiscal do Simples.
      purchase_unit: r.purchase_unit || null,
      purchase_factor: r.purchase_factor === null || r.purchase_factor === undefined ? null : parseFloat(r.purchase_factor),
      weight_kg: r.weight_kg === null || r.weight_kg === undefined ? null : parseFloat(r.weight_kg),
      cest: r.cest || null,
      origem: r.origem === null || r.origem === undefined ? null : parseInt(r.origem, 10),
      icms_st_paid: r.icms_st_paid === null || r.icms_st_paid === undefined ? null : r.icms_st_paid === true,
      // Migration 351 — preco no cartao. null = segue o % da loja (e tambem
      // o valor quando a base ainda nao tem a coluna).
      card_price: cardPriceOut(r.card_price),
      // Migration 437 — campos de NFS-e do servico. null = segue o padrao
      // da empresa (e tambem o valor quando a base ainda nao tem a coluna).
      ...camposNfseDaLinha(r),
      // Migration 442 — em que nota o item sai. null = segue o tipo (produto
      // na NFC-e, servico na NFS-e); null tambem na base sem a coluna.
      nota_fiscal: notaFiscalOut(r.nota_fiscal),
      color: r.color || '', size: r.size || '',
      image_url: r.image_url || '',
      ncm: r.ncm || '',
      // Migration 261 — marca do produto (app#941, perfil Matcon).
      brand: r.brand || '',
      // Migration 305 — ficha tecnica. '' quando a coluna nao existe na
      // base ainda, entao o formulario abre vazio em vez de quebrar.
      material: r.material || '', medidas: r.medidas || '', cuidados: r.cuidados || '',
      // Migration 323 — duracao do servico em minutos. null (e nao 0) quando
      // nao e servico: 0 minutos e uma duracao, "sem duracao" nao e.
      duration_minutes: r.duration_minutes === null || r.duration_minutes === undefined
        ? null : (parseInt(r.duration_minutes, 10) || 0),
      is_active: r.is_active !== false,
      is_group_shared: r.is_group_shared || false,
      sob_encomenda: r.sob_encomenda === true,
      // Fase 1 fornecedores (16/09/2026, migration 342).
      supplier_id: r.supplier_id || null,
      supplier: r.supplier_json || null,
      stock_company_id: r.company_id,
      created_at: r.created_at,
      has_variants: r.has_variants || false,
      // 19/05/2026: novos campos pra UI lidar com variants
      variants_stock_total: parseInt(r.variants_stock_total) || 0,
      variant_barcodes: Array.isArray(r.variant_barcodes) ? r.variant_barcodes : [],
      // 14/11/2026 (CP6): os nomes de cor das variantes, para a busca local.
      variant_color_names: nomesDeCorDasVariantes(r.variant_cores),
      // 427 (De/Por): sem promocao, promo_* nulos e preco_efetivo = price.
      ...camposDoProduto(r, agora),
      // 517 (Perfumaria fase 2): so o kit ganha a chave; stock_qty do kit
      // montado na hora ja e o "da para montar".
      ...(r.kit_modo ? { kit_modo: r.kit_modo } : {}),
    }));

    // B2: pecas separadas em pedidos do balcao abertos. stock_qty continua o
    // da prateleira; "livres para vender" = estoque - reserved_qty (no app).
    // reserved_by_variant: { <variant_id>: qtd } so com as variantes que tem
    // reserva ({} quando nenhuma) — o Caixa avisa no toque da variante sem
    // outra ida ao servidor. Os GET de variantes (um produto e lote, usado
    // pelas etiquetas) nao mudam.
    // As duas leituras (reserva e com clientes) saem juntas, em paralelo.
    const idsDaPagina = products.map((p) => p.id);
    const comCondicional = condicionalLiberada(req);
    const [reservas, fora, resolver] = await Promise.all([
      pedidoLiberado(req) ? lerReservasSemFalhar(db, cid, idsDaPagina, 'products') : null,
      comCondicional ? lerComClientesSemFalhar(db, cid, idsDaPagina, 'products') : null,
      comCondicional ? lerParaResolverSemFalhar(db, cid, idsDaPagina, 'products') : null,
    ]);
    if (reservas) {
      for (const p of products) {
        p.reserved_qty = reservadoDoProduto(reservas, p.id);
        p.reserved_by_variant = reservasPorVariante(reservas, p.id);
      }
    }
    // C3: pecas com clientes (condicional aberta, peca com a cliente ou que
    // "ficou" sem venda). "Livres" = estoque - out_qty - reserved_qty, nunca
    // negativo (no app). out_by_variant: { <variant_id>: qtd } so com as
    // variantes que tem peca fora ({} quando nenhuma). Produto compartilhado:
    // a condicional de qualquer loja do grupo conta no estoque unico.
    if (fora) {
      for (const p of products) {
        p.out_qty = comClientesDoProduto(fora, p.id);
        p.out_by_variant = comClientesPorVariante(fora, p.id);
      }
    }
    // C9: pecas para resolver (voltaram com defeito ou sem etiqueta, ainda
    // sem decisao). Estao na loja, mas nao sao livres: "Livres" = estoque -
    // out_qty - reserved_qty - resolver_qty. Mesma forma de out_*.
    if (resolver) {
      for (const p of products) {
        p.resolver_qty = comClientesDoProduto(resolver, p.id);
        p.resolver_by_variant = comClientesPorVariante(resolver, p.id);
      }
    }

    res.json({ products, total: parseInt(countRes.rows[0]?.total) || 0, limit, offset, plan_limit: planLimit });
  } catch (err) { console.error('[products] list error:', err.message); res.status(500).json({ error: 'Erro ao listar produtos' }); }
});

// ─── Variante: colunas e serialização (um produto e lote) ─────
// As duas rotas abaixo devolvem a variante com os MESMOS campos: o
// GET /:pid/variants (um produto) e o GET /variants?product_ids= (lote,
// p-73). As colunas vivem aqui para as duas nunca divergirem.
// 17/12/2026 (Perfumaria fase 0, migration 515): nao_vende (tester) e
// cost_override (custo da apresentacao) saem nas duas, para o seletor de
// variante do Caixa mostrar o tester desabilitado. cost_override e custo:
// middleware/estoqueSoConsulta.js o tira de quem nao ve custo.
const VARIANT_COLS = `pv.id, pv.sku_suffix, pv.price_override, pv.cost_override, pv.stock_qty, pv.barcode, pv.color_name, pv.nao_vende,
        COALESCE(json_agg(json_build_object('attribute', pvv.attribute_name, 'value', pvv.value) ORDER BY pvv.attribute_name) FILTER (WHERE pvv.id IS NOT NULL), '[]'::json) AS attributes`;
// 427 (De/Por): promocao da variante e, para herdar, preco e promocao do
// produto (prefixo produto_). Saem da resposta por promoDaVarianteDaLinha.
const variantPromoCols = (comPromo) => (comPromo
  ? `${colunasPromo('pv')}, p.price AS produto_price, ${colunasPromo('p', 'produto_')}`
  : `${colunasPromoNulas()}, p.price AS produto_price, ${colunasPromoNulas('produto_')}`);

/** Campos De/Por da variante a partir da linha (com as colunas produto_*). */
function promoDaVarianteDaLinha(row, agora) {
  const produto = {
    price: row.produto_price,
    promo_price: row.produto_promo_price,
    promo_starts_at: row.produto_promo_starts_at,
    promo_ends_at: row.produto_promo_ends_at,
  };
  return camposDaVariante(row, produto, agora);
}

// Mesma leitura de tamanho e cor que a tela de etiquetas faz em cima de
// `attributes` (variantSizeColor, components/PrintLabels.tsx).
const SIZE_ATTRS = new Set(['tamanho', 'size', 'tam', 'tam.', 'variacao', 'medida', 'numero', 'num', 'numeracao', 'n']);
const COLOR_ATTRS = new Set(['cor', 'color', 'colour']);
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
function variantSizeColor(attrs) {
  let size = '';
  let color = '';
  const list = Array.isArray(attrs) ? attrs : [];
  for (const a of list) {
    const val = String((a && a.value) || '').trim();
    if (!val) continue;
    const attr = String((a && a.attribute) || '').toLowerCase().trim();
    if (SIZE_ATTRS.has(attr) && !size) size = val;
    else if ((COLOR_ATTRS.has(attr) || HEX_RE.test(val)) && !color) color = val;
  }
  if (!size) {
    for (const b of list) {
      const bval = String((b && b.value) || '').trim();
      if (!bval) continue;
      const battr = String((b && b.attribute) || '').toLowerCase().trim();
      if (COLOR_ATTRS.has(battr) || HEX_RE.test(bval)) continue;
      size = bval;
      break;
    }
  }
  return { size, color };
}

// Variante do lote: os campos do GET /:pid/variants, mais product_id,
// is_active (sempre true: só sai variante ativa), color e size lidos de
// `attributes` e price (o preço próprio em número, ou null).
function serializeBatchVariant(row, agora = new Date()) {
  const { size, color } = variantSizeColor(row.attributes);
  const own = row.price_override === null || row.price_override === undefined
    ? null : parseFloat(row.price_override);
  return {
    id: row.id,
    product_id: row.product_id,
    sku_suffix: row.sku_suffix,
    price_override: row.price_override,
    cost_override: row.cost_override === undefined ? null : row.cost_override,
    stock_qty: row.stock_qty,
    barcode: row.barcode,
    color_name: row.color_name,
    nao_vende: row.nao_vende === true,
    attributes: row.attributes || [],
    color: color || null,
    size: size || null,
    price: Number.isFinite(own) ? own : null,
    is_active: true,
    ...promoDaVarianteDaLinha(row, agora),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VARIANTS_BATCH_MAX = 200;

// ─── GET /variants?product_ids=a,b,c (p-73, 30/10/2026) ───────
// A tela de etiquetas buscava as variantes de cada produto marcado com uma
// chamada por produto; "Selecionar todos" disparava uma por produto. Aqui
// sai tudo numa consulta só (ANY), sem N+1.
//
// Resposta: { variants_by_product: { "<pid>": [variante, ...] } }
//   - só variante ativa; produto sem variante vem com [];
//   - produto que a empresa não enxerga (outra empresa, ou do grupo sem
//     is_group_shared) é OMITIDO, sem 403 — mesma regra de grupo da
//     listagem (listVisibilityWhere). Id que não é uuid também é omitido.
//   - mais de 200 ids distintos -> 400.
// Estática ('/variants') e registrada antes de '/:pid/variants'.
router.get('/variants', async (req, res) => {
  const companyId = req.params.id;
  const raw = req.query.product_ids;
  const joined = Array.isArray(raw) ? raw.join(',') : String(raw || '');
  const ids = [...new Set(joined.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) {
    return res.status(400).json({ error: 'Informe product_ids (lista de ids separados por vírgula)' });
  }
  if (ids.length > VARIANTS_BATCH_MAX) {
    return res.status(400).json({ error: `No máximo ${VARIANTS_BATCH_MAX} produtos por vez` });
  }
  const validIds = ids.filter((id) => UUID_RE.test(id));
  if (!validIds.length) return res.json({ variants_by_product: {} });
  try {
    const { rows } = await comColunasPromo((comPromo) => db.query(`
      SELECT p.id AS visible_product_id, pv.product_id, ${VARIANT_COLS}, ${variantPromoCols(comPromo)}
      FROM products p
      LEFT JOIN product_variants pv ON pv.product_id = p.id AND pv.is_active = true
      LEFT JOIN product_variant_values pvv ON pvv.variant_id = pv.id
      WHERE p.id = ANY($2::uuid[]) AND ${listVisibilityWhere('$1', 'p.')}
      GROUP BY p.id, pv.id
      ORDER BY pv.created_at ASC`, [companyId, validIds]));
    const agora = new Date();
    const out = {};
    for (const r of rows) {
      const pid = r.visible_product_id;
      if (!out[pid]) out[pid] = [];
      if (r.id) out[pid].push(serializeBatchVariant(r, agora));
    }
    res.json({ variants_by_product: out });
  } catch (err) { console.error('[products] variants batch error:', err.message); res.status(500).json({ error: 'Erro ao buscar variantes' }); }
});

// ─── GET /:pid/variants ────────────────────────────
// 26/10/2026 (tq-55b): color_name (migration 414), o nome da cor como a
// lojista digitou; NULL em variante antiga ou sem cor.
router.get('/:pid/variants', async (req, res) => {
  const { id: companyId, pid: productId } = req.params;
  try {
    const { rows: check } = await db.query(
      `SELECT id FROM products WHERE ${visibilityWhere('$1', '$2')}`,
      [productId, companyId]
    );
    if (!check.length) return res.status(404).json({ error: 'Produto nao encontrado' });
    const { rows } = await comColunasPromo((comPromo) => db.query(`
      SELECT ${VARIANT_COLS}, ${variantPromoCols(comPromo)}
      FROM product_variants pv LEFT JOIN product_variant_values pvv ON pvv.variant_id = pv.id
      JOIN products p ON p.id = pv.product_id
      WHERE pv.product_id = $1 AND pv.is_active = true
      GROUP BY pv.id, pv.sku_suffix, pv.price_override, pv.stock_qty, pv.barcode, pv.color_name, p.id ORDER BY pv.created_at ASC`, [productId]));
    // 427 (De/Por): os campos de sempre, como vinham, mais os da promocao.
    const agora = new Date();
    const variants = rows.map((r) => {
      const { produto_price, produto_promo_price, produto_promo_starts_at, produto_promo_ends_at, ...v } = r;
      return { ...v, ...promoDaVarianteDaLinha(r, agora) };
    });
    res.json({ variants });
  } catch (err) { console.error('[products] variants error:', err.message); res.status(500).json({ error: 'Erro ao buscar variantes' }); }
});

// ─── POST / ──────────────────────────────────
//
// Default de is_group_shared: true se a empresa está em billing group
// (tem billing_owner != self OU tem subsidiárias). Senão false.
//
// Override via body.is_group_shared se cliente quiser explícito (ex:
// produto privado mesmo em grupo, ou shared mesmo standalone).
//
// in_group é pego no MESMO query do count (mantém número de db.query
// calls — compat com testes existentes).
//
// 25/09/2026 (migration 355): grupo com estoque separado (qualquer empresa
// do grupo com share_products_in_group = false) cria produto privado. Base
// sem a 355 cai para a consulta antiga uma vez e memoriza (42703).
let temColunaSeparacao = true;

function statsSql(comSeparacao) {
  return `SELECT
         (SELECT COUNT(*) FROM products WHERE company_id = $1) AS total,
         EXISTS(
           SELECT 1 FROM companies c
           WHERE c.id = $1
             AND (
               (c.billing_owner_company_id IS NOT NULL AND c.billing_owner_company_id != c.id)
               OR EXISTS (SELECT 1 FROM companies sub WHERE sub.billing_owner_company_id = c.id AND sub.id != c.id)
             )
         ) AS in_group${comSeparacao ? `,
         EXISTS(
           SELECT 1 FROM companies g
           WHERE COALESCE(NULLIF(g.billing_owner_company_id, g.id), g.id) = (
             SELECT COALESCE(NULLIF(billing_owner_company_id, id), id) FROM companies WHERE id = $1
           )
             AND g.share_products_in_group = false
         ) AS group_separated` : ''}`;
}

async function queryStats(cid) {
  if (temColunaSeparacao) {
    try {
      return await db.query(statsSql(true), [cid]);
    } catch (err) {
      if (err.code !== '42703') throw err;
      temColunaSeparacao = false;
    }
  }
  return db.query(statsSql(false), [cid]);
}

router.post('/', async (req, res) => {
  const cid = req.params.id;
  const { name, sku, barcode, category, description, price, cost_price, stock_qty, min_stock, stock_max, unit, color, size, ncm, image_url, material, medidas, cuidados, brand } = req.body;
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'name e obrigatorio' });

  let defaultShared = false;
  try {
    const planLimit = getPlanLimit(req.user?.plan);
    const stats = await queryStats(cid);
    const current = parseInt(stats.rows[0]?.total) || 0;
    defaultShared = stats.rows[0]?.in_group === true && stats.rows[0]?.group_separated !== true;
    if (current >= planLimit) return res.status(403).json({ error: `Limite de produtos atingido (${planLimit}).`, limit: planLimit, current });
  } catch (err) { console.error('[products] count/group check error:', err.message); }

  // A foto escolhida na CRIACAO era descartada em silencio: o app mandava
  // image_url no body e o INSERT nao listava a coluna. A lojista subia a foto,
  // via a previa, salvava — e o produto nascia sem foto nenhuma.
  // gallery_urls nasce junto com a capa no indice 0, igual ao backfill da 290.
  let capaNova = null;
  if (image_url !== undefined && image_url !== null && String(image_url).trim() !== '') {
    const g = normalizeGallery([image_url]);
    if (g.error) return res.status(400).json({ error: g.error });
    capaNova = g.cover;
  }

  // Migration 323 — duracao do servico. Validar ANTES do INSERT: um
  // "45 min" que vira NULL em silencio e o bug que a coluna veio resolver.
  const duracao = sanitizeDurationMinutes(req.body.duration_minutes);
  if (duracao.error) return res.status(400).json({ error: duracao.error });

  // Migration 351 — preco no cartao. Mesmo motivo: validar antes de criar.
  const cartao = sanitizeCardPrice(req.body.card_price);
  if (cartao.error) return res.status(400).json({ error: cartao.error });

  // Migration 437 — campos de NFS-e do servico. Validar antes de criar:
  // codigo errado que vira NULL em silencio so aparece como nota rejeitada.
  const nfseItem = lerCamposNfse(req.body);
  if (nfseItem.erros.length) return res.status(400).json({ error: nfseItem.erros.join(' '), detalhes: nfseItem.erros });
  // Migration 442 — "Sai em": 'nfce' | 'nfse' | null. Valor fora disso = 400.
  const notaItem = lerNotaFiscal(req.body);
  if (notaItem.erro) return res.status(400).json({ error: notaItem.erro });

  const isGroupShared = req.body.is_group_shared !== undefined
    ? !!req.body.is_group_shared
    : defaultShared;

  // Fase 1 fornecedores (16/09/2026): supplier_id e a unica entrada
  // escrivel; supplier_name/supplier_cnpj sao DERIVADOS do supplier
  // resolvido, pra compatibilidade de leitura com o front atual (que
  // ainda pode ler essas duas colunas soltas). supplier_id precisa ser
  // visivel pra esta empresa (propria OU grupo economico -- armadilha
  // 4/7 do CLAUDE.md, mesmo raciocinio de visibilityWhere).
  let supplierFields = { supplier_id: null, supplier_name: null, supplier_cnpj: null };
  if (req.body.supplier_id !== undefined && req.body.supplier_id !== null && String(req.body.supplier_id).trim() !== '') {
    const supplier = await resolveSupplier(req.body.supplier_id, cid);
    if (!supplier) return res.status(404).json({ error: 'Fornecedor nao encontrado' });
    supplierFields = { supplier_id: supplier.id, supplier_name: supplier.name, supplier_cnpj: supplier.cnpj };
  }

  try {
    // Migration 305: ficha tecnica. Texto curto e opcional; o corte de
    // tamanho evita que um paste de 40 KB vire coluna.
    const ficha = (v) => (v && String(v).trim() ? String(v).trim().slice(0, 600) : null);

    // brand (migration 261) entra direto em COLS_ANTIGAS, sem degrau: a
    // coluna e bem mais antiga que a 305 (ficha) e a 342 (supplier_id, que
    // ja esta aqui do mesmo jeito), entao nao precisa do fallback 42703.
    const COLS_ANTIGAS = 'company_id, name, sku, barcode, category, description, price, cost_price, stock_qty, stock_min, stock_max, unit, color, size, ncm, is_group_shared, supplier_id, supplier_name, supplier_cnpj, brand';
    const paramsAntigos = [cid, String(name).trim(), sku||null, barcode||null, category||'Produtos', description||null,
       parseFloat(price)||0, parseFloat(cost_price)||0, parseFloat(stock_qty)||0, parseFloat(min_stock)||0,
       parseFloat(stock_max)||0, unit||'un', color && /^#[0-9A-Fa-f]{6}$/.test(color) ? color : null,
       size ? String(size).slice(0,100) : null, sanitizeNcm(ncm), isGroupShared,
       supplierFields.supplier_id, supplierFields.supplier_name, supplierFields.supplier_cnpj, sanitizeBrand(brand)];

    const paramsFicha = [ficha(material), ficha(medidas), ficha(cuidados)];

    /** $1..$n pra n parametros — a contagem era escrita a mao e ficou errada. */
    function marcadores(n, jsonbNoFim) {
      var l = [];
      for (var k = 1; k <= n; k++) l.push('$' + k + (jsonbNoFim && k === n ? '::jsonb' : ''));
      return l.join(',');
    }

    // Tres migrations podem faltar numa base atrasada: a 290
    // (gallery_urls), a 305 (ficha) e a 323 (duracao). O backend nao roda
    // migration no boot, entao cada uma tem seu degrau — cadastrar produto
    // nao pode quebrar pro varejo inteiro por causa de campo novo.
    // gallery_urls e SEMPRE o ultimo parametro: `marcadores(n, jsonb)` so
    // sabe marcar ::jsonb no fim da lista.
    const galeriaJson = JSON.stringify(capaNova ? [capaNova] : []);
    const tentativas = [
      { cols: COLS_ANTIGAS + ', material, medidas, cuidados, duration_minutes, image_url, gallery_urls',
        params: [...paramsAntigos, ...paramsFicha, duracao.value, capaNova, galeriaJson],
        jsonb: true },
      { cols: COLS_ANTIGAS + ', material, medidas, cuidados, image_url, gallery_urls',
        params: [...paramsAntigos, ...paramsFicha, capaNova, galeriaJson],
        jsonb: true },
      { cols: COLS_ANTIGAS + ', duration_minutes, image_url, gallery_urls',
        params: [...paramsAntigos, duracao.value, capaNova, galeriaJson],
        jsonb: true },
      { cols: COLS_ANTIGAS + ', image_url, gallery_urls',
        params: [...paramsAntigos, capaNova, galeriaJson],
        jsonb: true },
      { cols: COLS_ANTIGAS, params: paramsAntigos, jsonb: false },
    ];

    let result = null;
    let ultimoErro = null;
    for (const t of tentativas) {
      try {
        result = await db.query(
          `INSERT INTO products (${t.cols}) VALUES (${marcadores(t.params.length, t.jsonb)}) RETURNING *`,
          t.params
        );
        break;
      } catch (e) {
        if (e.code !== '42703') throw e;
        ultimoErro = e;
      }
    }
    if (!result) throw ultimoErro;

    // Detectar sugestão de merge: verifica se existem outros produtos sem variantes
    // com o mesmo nome base (após strip do sufixo de tamanho) na mesma empresa.
    // Não bloqueia a criação — erro silencioso.
    let merge_suggestion = null;
    try {
      const nomeTrimmed = String(name).trim();
      const nomeBase = nomeTrimmed
        .replace(/\s*-\s*\d{2,3}(\/\d{2,3})?$/, '')
        .replace(/\s\d{2,3}(\/\d{2,3})?$/, '')
        .trim();
      // Só sugere se o nome foi modificado (tinha sufixo de tamanho)
      if (nomeBase.toLowerCase() !== nomeTrimmed.toLowerCase()) {
        const nomeNorm = nomeBase.toLowerCase().replace(/\s+/g, ' ');
        const { rows: similar } = await db.query(
          `SELECT COUNT(*) AS cnt FROM products
           WHERE company_id = $1
             AND is_active = true
             AND id != $2
             AND NOT EXISTS (SELECT 1 FROM product_variants WHERE product_id = products.id)
             AND lower(trim(regexp_replace(
                   regexp_replace(
                     regexp_replace(name, '\\s*-\\s*\\d{2,3}(/\\d{2,3})?$', ''),
                     '\\s\\d{2,3}(/\\d{2,3})?$', ''
                   ), '\\s+', ' ', 'g'
                 ))) = $3`,
          [cid, result.rows[0].id, nomeNorm]
        );
        const cnt = parseInt(similar[0]?.cnt) || 0;
        if (cnt >= 1) {
          merge_suggestion = { nome_base: nomeBase, count: cnt + 1 };
        }
      }
    } catch (_) { /* não bloqueia a criação */ }

    // 22/09/2026 (Matcon M0/M2, migration 350): unidade de compra e fiscal do
    // Simples entram num UPDATE separado, de proposito -- o INSERT acima e
    // posicional (COLS_ANTIGAS + marcadores) e mexer nele desalinha os $n.
    // So roda quando o body traz algum dos campos (loja sem Matcon nunca
    // passa aqui).
    const matcon = req.body || {};
    const temMatcon = ['purchase_unit','purchase_factor','weight_kg','cest','origem','icms_st_paid']
      .some(k => matcon[k] !== undefined && matcon[k] !== null && matcon[k] !== '');
    if (temMatcon) {
      const pf = Number(matcon.purchase_factor);
      if (matcon.purchase_factor !== undefined && matcon.purchase_factor !== null && !(Number.isFinite(pf) && pf > 0)) {
        return res.status(400).json({ error: 'purchase_factor deve ser maior que zero' });
      }
      const origem = Number(matcon.origem);
      const upd = await db.query(
        `UPDATE products SET purchase_unit = $2, purchase_factor = $3, weight_kg = $4, cest = $5, origem = $6, icms_st_paid = $7
         WHERE id = $1 RETURNING *`,
        [result.rows[0].id,
         matcon.purchase_unit ? String(matcon.purchase_unit).trim().slice(0, 10) : null,
         Number.isFinite(pf) && pf > 0 ? pf : null,
         Number.isFinite(Number(matcon.weight_kg)) && matcon.weight_kg !== null && matcon.weight_kg !== '' ? Number(matcon.weight_kg) : null,
         sanitizeCest(matcon.cest),
         Number.isInteger(origem) && origem >= 0 && origem <= 8 ? origem : null,
         matcon.icms_st_paid === true ? true : (matcon.icms_st_paid === false ? false : null)]
      );
      if (upd.rows[0]) result.rows[0] = upd.rows[0];
    }

    // 22/09/2026 (preco no cartao, migration 351): UPDATE separado pelo
    // mesmo motivo do Matcon acima (INSERT posicional), e so quando veio
    // valor — loja sem a opcao nunca passa aqui. Base atras da 351 (42703):
    // o produto JA foi criado, entao devolver 500 levaria a lojista a
    // cadastrar de novo e duplicar. Segue sem o preco no cartao e loga.
    if (cartao.value !== null) {
      try {
        const upd = await db.query(
          `UPDATE products SET card_price = $2 WHERE id = $1 RETURNING *`,
          [result.rows[0].id, cartao.value]
        );
        if (upd.rows[0]) result.rows[0] = upd.rows[0];
      } catch (e) {
        if (e.code !== '42703') throw e;
        console.warn('[products] card_price ignorado: base sem a migration 351');
      }
    }

    // 10/11/2026 (NFS-e do servico, migration 437): UPDATE separado, mesmo
    // motivo do card_price (INSERT posicional), e so com valor de verdade.
    // Os campos sao gravados para QUALQUER unidade, nao so 'srv': a unidade
    // pode mudar depois e o emissor so le estas colunas quando a nota cita o
    // item (product_id). Ignorar perderia o que a lojista digitou.
    // Base atras da 437 (42703): o produto ja existe, entao segue sem eles.
    const nfseComValor = Object.entries(nfseItem.campos).filter(([, v]) => v !== null);
    if (nfseComValor.length) {
      try {
        const sets = nfseComValor.map(([col], i) => `${col} = $${i + 2}`);
        const upd = await db.query(
          `UPDATE products SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
          [result.rows[0].id, ...nfseComValor.map(([, v]) => v)]
        );
        if (upd.rows[0]) result.rows[0] = upd.rows[0];
      } catch (e) {
        if (e.code !== '42703') throw e;
        console.warn('[products] campos de NFS-e ignorados: base sem a migration 437');
      }
    }

    // 10/11/2026 (o item escolhe a nota, migration 442): UPDATE separado,
    // mesmo motivo dos campos de NFS-e (INSERT posicional), e so com valor —
    // null no cadastro e o padrao (segue o tipo), nada a gravar. A baixa de
    // estoque nao depende disto. Base atras da 442 (42703): segue sem ela.
    if (notaItem.presente && notaItem.value) {
      try {
        const upd = await db.query(
          `UPDATE products SET nota_fiscal = $2 WHERE id = $1 RETURNING *`,
          [result.rows[0].id, notaItem.value]
        );
        if (upd.rows[0]) result.rows[0] = upd.rows[0];
      } catch (e) {
        if (e.code !== '42703') throw e;
        console.warn('[products] nota_fiscal ignorada: base sem a migration 442');
      }
    }

    const supplierOut = supplierFields.supplier_id
      ? { id: supplierFields.supplier_id, name: supplierFields.supplier_name, cnpj: supplierFields.supplier_cnpj }
      : null;
    // 17/10/2026 (t2-04): o primeiro produto avança o passo do cadastro.
    avancarSemEsperar(cid, 'produto');
    // t3-05: aviso de NCM (sem bloquear). O campo so aparece quando ha o que avisar.
    const ncmAviso = avisoDeNcm(ncm);
    res.status(201).json({ ...result.rows[0], card_price: cardPriceOut(result.rows[0].card_price), ...camposNfseDaLinha(result.rows[0]), nota_fiscal: notaFiscalOut(result.rows[0].nota_fiscal), supplier: supplierOut, merge_suggestion, ...camposDoProduto(result.rows[0]), ...(ncmAviso ? { ncm_aviso: ncmAviso } : {}) });
  } catch (err) {
    // 14/11/2026: código de barras repetido vira 409 com o nome do produto.
    const dup = await respostaDeBarcodeDuplicado(db, err, { companyId: cid, barcode });
    if (dup) return res.status(dup.status).json(dup.body);
    console.error('[products] create error:', err.message); res.status(500).json({ error: 'Erro ao criar produto' });
  }
});

// ─── PATCH /:pid ────────────────────────────────
/**
 * Roda a query com as colunas novas; se a base estiver atras de alguma
 * migration, roda de novo sem ela.
 *
 * O backend nao aplica migration no boot, entao coluna nova sempre tem um
 * intervalo em que o codigo ja subiu e o banco nao (CLAUDE.md, armadilha
 * 1). Aqui o custo do degrau e uma query extra SO nesse intervalo.
 *
 * Duas migrations podem faltar, independentes: a 305 (ficha tecnica) e a
 * 323 (duracao). Por isso as quatro combinacoes, da mais completa pra
 * mais pobre — uma base sem a 305 mas com a 323 nao pode perder a
 * duracao so porque a ficha faltou.
 */
async function comFallbackDeFicha(rodar) {
  const FICHA = 'material, medidas, cuidados,';
  const DURACAO = 'duration_minutes,';
  // 22/09/2026 (Matcon, migration 350): terceiro degrau. O backend sobe
  // antes da migration ser aplicada (CLAUDE.md, armadilha 1); sem isto a
  // listagem inteira cairia com 42703 ate alguem rodar a 350.
  const MATCON = 'purchase_unit, purchase_factor, weight_kg, cest, origem, icms_st_paid,';
  // 22/09/2026 (preco no cartao, migration 351): quarto degrau, o mais
  // interno — e a migration mais nova, entao e a que mais provavelmente
  // falta: base so sem a 351 custa UMA query extra, nao dezesseis.
  const CARTAO = 'card_price,';
  // 10/11/2026 (NFS-e do servico, migration 437): quinto degrau, agora o
  // mais interno pelo mesmo motivo — base so sem a 437 custa UMA query extra.
  const NFSE = COLS_NFSE;
  // 10/11/2026 (o item escolhe a nota, migration 442): sexto degrau, agora o
  // mais interno — base so sem a 442 custa UMA query extra.
  const NOTA = 'nota_fiscal,';
  const degraus = [];
  for (const matcon of [MATCON, '']) {
    for (const [ficha, duracao] of [[FICHA, DURACAO], [FICHA, ''], ['', DURACAO], ['', '']]) {
      for (const cartao of [CARTAO, '']) {
        for (const nfse of [NFSE, '']) {
          for (const nota of [NOTA, '']) degraus.push([ficha, duracao, matcon, cartao, nfse, nota]);
        }
      }
    }
  }
  // 10/11/2026: o 42703 do Postgres diz QUAL coluna faltou ('column "x"
  // does not exist'). Os degraus que ainda pedem essa coluna falhariam do
  // mesmo jeito, entao sao pulados: base so sem a 351 (ou so sem a 437)
  // continua custando UMA query extra, mesmo com cinco degraus. Sem o nome
  // na mensagem, desce um degrau por vez como antes.
  const faltando = new Set();
  const pedeColunaQueFalta = (d) => [...faltando].some((c) => new RegExp(`(^|[\\s,])${c},`).test(d.join(' ')));
  let ultimo = null;
  for (const degrau of degraus) {
    if (pedeColunaQueFalta(degrau)) continue;
    try {
      return await rodar(...degrau);
    } catch (e) {
      if (e.code !== '42703') throw e;
      ultimo = e;
      const m = /column "(?:[a-z_]+\.)?([a-z_]+)"/i.exec(String(e.message || ''));
      if (m) faltando.add(m[1]);
    }
  }
  throw ultimo;
}

router.patch('/:pid', async (req, res) => {
  const { id: cid, pid } = req.params;

  if (req.body.stock_qty_decrement !== undefined) {
    const decrement = parseInt(req.body.stock_qty_decrement);
    if (!decrement || decrement <= 0) return res.status(400).json({ error: 'stock_qty_decrement deve ser positivo' });
    try {
      const result = await db.query(
        `UPDATE products SET stock_qty = stock_qty - $1, updated_at = NOW()
         WHERE ${visibilityWhere('$2', '$3')} RETURNING *`,
        [decrement, pid, cid]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Produto nao encontrado' });
      return res.json(result.rows[0]);
    } catch (err) { console.error('[products] decrement error:', err.message); return res.status(500).json({ error: 'Erro ao decrementar estoque' }); }
  }

  // S9 (migration 290) — galeria de ate 6 fotos. Fica FORA do fieldMap
  // porque nao e um valor escalar: precisa ser validada e, sobretudo,
  // precisa manter `image_url` espelhando a capa. Todo o resto do sistema
  // (listagem, carrinho, marketplace, notificacao, PDV) le image_url, e
  // nenhum desses lugares foi tocado — mesmo racional do dual-write de
  // products.category na F0.
  let galeria = null;
  if (req.body.gallery_urls !== undefined) {
    const g = normalizeGallery(req.body.gallery_urls);
    if (g.error) return res.status(400).json({ error: g.error });
    galeria = g;
  }

  // Migration 323 — duracao do servico. Fora do fieldMap por dois
  // motivos: tem validacao propria (inteiro >= 0 ou null, nada de
  // parseFloat silencioso) e precisa de degrau quando a base ainda nao
  // recebeu a migration — o UPDATE roda de novo sem ela em vez de dar 500.
  let duracao = null;
  if (req.body.duration_minutes !== undefined) {
    const d = sanitizeDurationMinutes(req.body.duration_minutes);
    if (d.error) return res.status(400).json({ error: d.error });
    duracao = d;
  }

  // Migration 351 — preco no cartao. Fora do fieldMap pelos mesmos motivos
  // da duracao: validacao propria (> 0 ou null, sem parseFloat silencioso)
  // e degrau quando a base ainda nao tem a coluna. null/'' limpa (volta a
  // seguir o % da loja).
  let cartao = null;
  if (req.body.card_price !== undefined) {
    const c = sanitizeCardPrice(req.body.card_price);
    if (c.error) return res.status(400).json({ error: c.error });
    cartao = c;
  }

  // Migration 437 — campos de NFS-e do servico. Fora do fieldMap pelos
  // mesmos motivos do cartao: validacao propria (400 com mensagem, nunca
  // null em silencio) e degrau quando a base ainda nao tem as colunas.
  // null/'' limpa (volta a seguir o padrao da empresa).
  const nfseLido = lerCamposNfse(req.body);
  if (nfseLido.erros.length) return res.status(400).json({ error: nfseLido.erros.join(' '), detalhes: nfseLido.erros });
  const nfse = nfseLido.presentes ? nfseLido.campos : null;

  // Migration 442 — "Sai em" (em que nota o item sai). Fora do fieldMap pelos
  // mesmos motivos: validacao propria (400 gentil) e degrau quando a base
  // ainda nao tem a coluna. null/'' limpa (volta a seguir o tipo).
  const notaLida = lerNotaFiscal(req.body);
  if (notaLida.erro) return res.status(400).json({ error: notaLida.erro });
  const nota = notaLida.presente ? { value: notaLida.value } : null;

  // Fase 1 fornecedores (16/09/2026). Fora do fieldMap porque precisa de
  // uma consulta ao banco pra validar visibilidade (mesma razao de
  // duracao/galeria acima terem saido do fieldMap). undefined = nao
  // mexe; null (ou string vazia) = desvincula (limpa os 3 campos);
  // string = revalida e resincroniza supplier_name/supplier_cnpj a
  // partir do supplier (compatibilidade com o front atual).
  let supplierUpdate = null;
  if (req.body.supplier_id !== undefined) {
    if (req.body.supplier_id === null || String(req.body.supplier_id).trim() === '') {
      supplierUpdate = { supplier_id: null, supplier_name: null, supplier_cnpj: null };
    } else {
      const supplier = await resolveSupplier(req.body.supplier_id, cid);
      if (!supplier) return res.status(404).json({ error: 'Fornecedor nao encontrado' });
      supplierUpdate = { supplier_id: supplier.id, supplier_name: supplier.name, supplier_cnpj: supplier.cnpj };
    }
  }

  const fieldMap = { name:'name', sku:'sku', barcode:'barcode', category:'category', description:'description', price:'price', cost_price:'cost_price', stock_qty:'stock_qty', min_stock:'stock_min', stock_max:'stock_max', unit:'unit', is_active:'is_active', color:'color', size:'size', image_url:'image_url', ncm:'ncm', is_group_shared:'is_group_shared', studio_storefront_visible:'studio_storefront_visible',
    // Migration 305 — ficha tecnica na pagina do produto.
    material:'material', medidas:'medidas', cuidados:'cuidados',
    // Migration 261 — marca do produto. O front do Matcon (app#941) manda
    // brand no PATCH; sanitizeBrand trim/limita/null abaixo.
    brand:'brand',
    // Migration 350 — Matcon: unidade de compra e fiscal do Simples. null limpa.
    purchase_unit:'purchase_unit', purchase_factor:'purchase_factor', weight_kg:'weight_kg',
    cest:'cest', origem:'origem', icms_st_paid:'icms_st_paid' };
  const numFields = ['price','cost_price','stock_qty','stock_min','stock_max'];
  // Numericos que aceitam null (limpar a conversao/peso/origem).
  const nullableNumFields = ['purchase_factor','weight_kg','origem'];

  // 18/12/2026 (Perfumaria fase 2, 517): o estoque do kit nao se edita aqui.
  // O cadastro comum manda stock_qty SEMPRE (useProducts.buildBody), e no kit
  // montado na hora esse numero e o "da para montar" do catalogo: gravar de
  // volta criaria saldo fantasma no kit. Por isso, no kit, o stock_qty e
  // ignorado em silencio (o resto do PATCH vale). So o kit pronto com um
  // numero DIFERENTE do saldo recusa (400): ali a lojista quis mudar o
  // estoque, e isso e Montar/Desmontar. Tudo no proprio UPDATE: nenhuma
  // consulta a mais para produto comum.
  let idxEstoque = null;

  function montarUpdate(comDuracao, comCartao, comNfse, comNota) {
    const updates = [], values = []; let idx = 1;
    idxEstoque = null;
    for (const [bodyKey, dbCol] of Object.entries(fieldMap)) {
      if (req.body[bodyKey] !== undefined) {
        if (dbCol === 'stock_qty') {
          updates.push(`stock_qty = CASE WHEN kit_modo IS NULL THEN $${idx}::numeric ELSE stock_qty END`);
          idxEstoque = idx;
        } else {
          updates.push(`${dbCol} = $${idx}`);
        }
        let val = req.body[bodyKey];
        if (numFields.includes(dbCol)) val = parseFloat(val);
        if (nullableNumFields.includes(dbCol)) val = (val === null || val === '') ? null : (Number.isFinite(Number(val)) ? Number(val) : null);
        if (dbCol === 'purchase_factor' && val !== null && val <= 0) return res.status(400).json({ error: 'purchase_factor deve ser maior que zero' });
        if (dbCol === 'purchase_unit') val = val ? String(val).trim().slice(0, 10) : null;
        if (dbCol === 'cest') val = sanitizeCest(val);
        if (dbCol === 'brand') val = sanitizeBrand(val);
        if (dbCol === 'origem' && val !== null && (val < 0 || val > 8)) val = null;
        if (dbCol === 'icms_st_paid') val = (val === null || val === undefined) ? null : val === true;
        if (dbCol === 'color' && val && !/^#[0-9A-Fa-f]{6}$/.test(val)) val = null;
        if (dbCol === 'ncm') val = sanitizeNcm(val);
        values.push(val); idx++;
      }
    }
    if (comDuracao && duracao) {
      updates.push(`duration_minutes = $${idx}`);
      values.push(duracao.value); idx++;
    }
    if (comCartao && cartao) {
      updates.push(`card_price = $${idx}`);
      values.push(cartao.value); idx++;
    }
    if (comNfse && nfse) {
      for (const [col, v] of Object.entries(nfse)) {
        updates.push(`${col} = $${idx}`);
        values.push(v); idx++;
      }
    }
    if (comNota && nota) {
      updates.push(`nota_fiscal = $${idx}`);
      values.push(nota.value); idx++;
    }
    if (galeria) {
      updates.push(`gallery_urls = $${idx}::jsonb`);
      values.push(JSON.stringify(galeria.gallery)); idx++;
      // A capa segue a galeria, a menos que o proprio request tenha mandado
      // image_url junto — nesse caso a escolha explicita vence.
      if (req.body.image_url === undefined) {
        updates.push(`image_url = $${idx}`);
        values.push(galeria.cover); idx++;
      }
    }
    if (supplierUpdate) {
      updates.push(`supplier_id = $${idx}`); values.push(supplierUpdate.supplier_id); idx++;
      updates.push(`supplier_name = $${idx}`); values.push(supplierUpdate.supplier_name); idx++;
      updates.push(`supplier_cnpj = $${idx}`); values.push(supplierUpdate.supplier_cnpj); idx++;
    }
    return { updates, values, idx };
  }

  function rodarUpdate({ updates, values, idx }) {
    const u = updates.concat(['updated_at = NOW()']);
    const travaDoKit = idxEstoque
      ? ` AND NOT (COALESCE(kit_modo, '') = 'pronto' AND stock_qty IS DISTINCT FROM $${idxEstoque}::numeric)`
      : '';
    return db.query(
      `UPDATE products SET ${u.join(', ')} WHERE ${visibilityWhere(`$${idx}`, `$${idx + 1}`)}${travaDoKit} RETURNING *`,
      [...values, pid, cid]
    );
  }

  const montado = montarUpdate(true, true, true, true);
  if (montado.updates.length === 0) return res.status(400).json({ error: 'Nenhum campo para atualizar' });
  try {
    // 42703 com duration_minutes (323), card_price (351) ou um campo de
    // NFS-e (437) no SET = base atras da migration. Degraus da mais completa
    // pra mais pobre; a mais nova sai primeiro (437, depois 351). So entra o
    // degrau que tira algo que veio no body. Sem nenhuma delas no body, o
    // 42703 e de outra coluna e sobe como antes.
    // 442 (nota_fiscal) entrou como quarta coluna: os degraus sao todas as
    // combinacoes, das com mais colunas para as com menos e, no mesmo
    // tamanho, tirando a mais nova primeiro — sem a nota no body a lista e
    // exatamente a de antes.
    const degraus = [];
    for (let mask = 14; mask >= 0; mask--) degraus.push([8, 4, 2, 1].map((b) => (mask & b) !== 0));
    degraus.sort((a, b) => b.filter(Boolean).length - a.filter(Boolean).length);
    const degrausUteis = degraus.filter(([d, c, n, t]) => (d || duracao) && (c || cartao) && (n || nfse) && (t || nota));
    let result;
    try {
      result = await rodarUpdate(montado);
    } catch (e) {
      if (e.code !== '42703' || (!duracao && !cartao && !nfse && !nota)) throw e;
      let ultimo = e;
      for (const [d, c, n, t] of degrausUteis) {
        const m = montarUpdate(d, c, n, t);
        if (m.updates.length === 0) continue;
        try { result = await rodarUpdate(m); break; } catch (e2) {
          if (e2.code !== '42703') throw e2;
          ultimo = e2;
        }
      }
      if (!result) throw ultimo;
    }
    if (!result.rows.length) {
      // Nenhuma linha: produto que nao existe OU kit pronto com outro estoque
      // (a trava do UPDATE). So aqui, no caminho da falha, uma leitura decide.
      if (idxEstoque) {
        const { rows: k } = await db.query(
          `SELECT kit_modo FROM products WHERE ${visibilityWhere('$1', '$2')}`, [pid, cid]);
        if (k && k[0] && k[0].kit_modo === 'pronto') {
          return res.status(400).json({
            error: 'O estoque do kit pronto muda em Kits, com Montar ou Desmontar.',
            code: 'KIT_ESTOQUE_PELO_KIT',
          });
        }
      }
      return res.status(404).json({ error: 'Produto nao encontrado' });
    }
    const row = result.rows[0];
    const supplierOut = row.supplier_id
      ? { id: row.supplier_id, name: row.supplier_name, cnpj: row.supplier_cnpj }
      : null;
    // t3-05: so quando o PATCH mexeu no NCM; sem o campo no body a resposta e a mesma de antes.
    const ncmAviso = req.body.ncm !== undefined ? avisoDeNcm(req.body.ncm) : null;
    // 427 (De/Por): RETURNING * ja traz promo_* (base com a 427); em_promocao
    // e preco_efetivo saem pela mesma regra da listagem.
    res.json({ ...row, card_price: cardPriceOut(row.card_price), nota_fiscal: notaFiscalOut(row.nota_fiscal), supplier: supplierOut, ...camposDoProduto(row), ...(ncmAviso ? { ncm_aviso: ncmAviso } : {}) });
  } catch (err) {
    const dup = await respostaDeBarcodeDuplicado(db, err, { companyId: cid, barcode: req.body.barcode, exceptId: pid });
    if (dup) return res.status(dup.status).json(dup.body);
    console.error('[products] update error:', err.message); res.status(500).json({ error: 'Erro ao atualizar produto' });
  }
});

// ─── DELETE /:pid ───────────────────────────────
//
// 24/10/2026: exclusao confirmada nunca e negada (regra do Caio). O DELETE
// simples continua sendo a primeira tentativa (produto sem historico sai
// como sempre, numa consulta so). Se uma FK segurar (23503), o
// excluirProdutoComHistorico anula as referencias de historico ao produto e
// as variantes dele numa transacao e apaga; se ainda assim nao der, arquiva
// (is_active = false) e responde sucesso com archived: true. Nunca 409.
router.delete('/:pid', async (req, res) => {
  const { id: cid, pid } = req.params;
  try {
    const result = await db.query(
      `DELETE FROM products WHERE ${visibilityWhere('$1', '$2')} RETURNING id, name`,
      [pid, cid]
    );
    if (!result || !result.rows.length) return res.status(404).json({ error: 'Produto nao encontrado' });
    res.json({ deleted: true, id: pid, name: result.rows[0].name });
  } catch (err) {
    if (err.code === '23503') {
      try {
        const r = await excluirProdutoComHistorico(db, { pid, cid, whereVisivel: visibilityWhere('$1', '$2') });
        if (!r.found) return res.status(404).json({ error: 'Produto nao encontrado' });
        return res.json({ deleted: true, id: pid, name: r.name, ...(r.archived ? { archived: true } : {}) });
      } catch (retryErr) {
        console.error('[products] delete com historico falhou:', retryErr.message, retryErr.code);
        return res.status(500).json({ error: 'Erro ao excluir produto' });
      }
    }
    console.error('[products] delete error:', err.message, err.code);
    res.status(500).json({ error: 'Erro ao deletar produto' });
  }
});

module.exports = router;
