// ============================================================
// AURA. — Lucro por venda (09/12/2026)
//
// A tela de Vendas mostra, em cada venda, quanto sobrou depois do custo da
// mercadoria; o rodapé soma o filtro inteiro; o detalhe abre item a item; a
// planilha sai com as abas Vendas e Itens. Contrato aprovado pelo Caio em
// 09/12/2026 (mockup no canvas "Lucro por venda").
//
// Onde entra (sempre opt-in, por ?lucro=1; sem ele a resposta não muda):
//   GET /companies/:id/sales            routes/sales.js (listarVendas)
//   GET /me/sales                        routes/meAggregates.js (consolidado)
//   GET /companies/:id/sales/:sale_id    routes/sales.js (detalhe)
// O gate de permissão fica na ROTA (middleware/estoqueSoConsulta.js): quem
// não vê custo recebe `pode_ver_custo: false` e nenhum campo daqui.
//
// REGRAS (as mesmas de services/resultadoDoPeriodo.js; os pedaços do SQL
// vêm de lá: SQL_BRUTO_DA_LINHA, SQL_COM_CUSTO, SQL_RECEITA_RATEADA):
//   Bruto da linha  COALESCE(total_price, unit_price × quantity − discount).
//   Receita do item bruto × total da venda ÷ Σ bruto da venda (0 se Σ ≤ 0):
//                   o desconto da venda inteira cai proporcionalmente em cada
//                   item, e Σ receitas = total da venda.
//   Com custo       unit_cost preenchido e > 0. Custo = unit_cost × quantity.
//   Sem custo       fica fora do custo, do lucro e da margem; conta em
//                   receita_sem_custo e itens_sem_custo.
//   Lucro           receita dos itens com custo − custo desses itens.
//   Margem %        lucro ÷ receita_com_custo × 100, 1 casa; null se a
//                   receita com custo é 0.
//   Situação        cancelada (status cancelled, vale sobre o tipo) |
//                   troca (type troca ou devolucao) | sem_custo (nenhum item
//                   com custo) | parcial (itens com e sem custo) | ok.
//                   Em cancelada, troca e sem_custo: custo, lucro e margem null.
//   Faturamento     total_amount; na troca, o líquido (novos − devolvidos,
//                   o net_amount da lista).
//   Totais          só venda 'sale' não cancelada, com os MESMOS filtros da
//                   lista (data, status, vendedor, cliente, busca, código de
//                   barras). Com status=cancelled: tudo 0, lucro e margem null.
//   Dinheiro        arredondado a centavos; a receita sem custo é
//                   faturamento − receita com custo (como a cobertura do
//                   resultadoDoPeriodo), para as duas fecharem o total.
//
// Desempenho: uma consulta para o lucro das vendas da página (por ids), uma
// para os totais do filtro (agrupada por loja: o consolidado tira dela o
// breakdown) e uma para os itens (só com ?itens=1). Tudo com
// company_id = ANY($n): o consolidado custa o mesmo que uma loja.
// ============================================================
'use strict';

const {
  SQL_BRUTO_DA_LINHA, SQL_COM_CUSTO, SQL_RECEITA_RATEADA,
} = require('./resultadoDoPeriodo');
const { colunasDoRotulo, aplicarRotulo } = require('./nomeDaCor');

const SITUACOES = ['ok', 'parcial', 'sem_custo', 'troca', 'cancelada'];

// ── Números (puros) ─────────────────────────────────────────────

function num(v) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function int(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : 0;
}

function centavos(n) {
  return Math.round((num(n) + Number.EPSILON) * 100) / 100;
}

/** Margem em % com 1 casa; null sem receita com custo. */
function margemPct(lucro, receitaComCusto) {
  const r = num(receitaComCusto);
  if (lucro === null || lucro === undefined || !(r > 0)) return null;
  return Math.round((num(lucro) / r) * 1000) / 10;
}

/** Situações sem lucro nem itens na lista e no detalhe. */
const FORA_DO_LUCRO = ['cancelada', 'troca', 'vale_presente'];

/**
 * Situação de uma venda. `tipo` e `status` como na lista (type, status);
 * itens com e sem custo vindos do rateio.
 */
function situacaoDaVenda({ tipo, status, itens_com_custo, itens_sem_custo }) {
  if ((status || 'completed') === 'cancelled') return 'cancelada';
  if (tipo === 'vale_presente') return 'vale_presente'; // so vale (532): nao e venda de produto
  if ((tipo || 'sale') !== 'sale') return 'troca';
  const com = int(itens_com_custo);
  if (com === 0) return 'sem_custo';
  return int(itens_sem_custo) > 0 ? 'parcial' : 'ok';
}

/**
 * O objeto `lucro` de uma venda (lista e detalhe).
 * @param r { tipo, status, total, devolvido, receita_com_custo, custo,
 *            itens_com_custo, itens_sem_custo } (somas cruas do SQL)
 */
function lucroDaVenda(r) {
  const tipo = r.tipo || 'sale';
  const total = centavos(r.total);
  const faturamento = tipo === 'troca' ? centavos(total - centavos(r.devolvido)) : total;
  const situacao = situacaoDaVenda({
    tipo, status: r.status, itens_com_custo: r.itens_com_custo, itens_sem_custo: r.itens_sem_custo,
  });
  if (FORA_DO_LUCRO.includes(situacao)) {
    return {
      situacao, faturamento, custo: null, lucro: null, margem_pct: null,
      receita_com_custo: 0, receita_sem_custo: 0, itens_sem_custo: 0,
    };
  }
  const itensSemCusto = int(r.itens_sem_custo);
  if (situacao === 'sem_custo') {
    return {
      situacao, faturamento, custo: null, lucro: null, margem_pct: null,
      receita_com_custo: 0, receita_sem_custo: itensSemCusto > 0 ? Math.max(0, faturamento) : 0,
      itens_sem_custo: itensSemCusto,
    };
  }
  const receitaComCusto = centavos(r.receita_com_custo);
  const custo = centavos(r.custo);
  const lucro = centavos(receitaComCusto - custo);
  return {
    situacao,
    faturamento,
    custo,
    lucro,
    margem_pct: margemPct(lucro, receitaComCusto),
    receita_com_custo: receitaComCusto,
    receita_sem_custo: itensSemCusto > 0 ? centavos(Math.max(0, faturamento - receitaComCusto)) : 0,
    itens_sem_custo: itensSemCusto,
  };
}

/** Somas zeradas de uma loja (ou do filtro) para os totais. */
function totaisZerados() {
  return { n_vendas: 0, faturamento: 0, receita_com_custo: 0, custo: 0, itens_com_custo: 0, itens_sem_custo: 0 };
}

function somarTotais(a, b) {
  const out = {};
  for (const k of Object.keys(totaisZerados())) out[k] = num(a && a[k]) + num(b && b[k]);
  return out;
}

/**
 * `stats.lucro` (e `breakdown[i].lucro`) a partir das somas do filtro.
 * Sem item com custo: custo 0, lucro e margem null.
 */
function lucroDoTotal(s) {
  const t = s || totaisZerados();
  const faturamento = centavos(t.faturamento);
  const receitaComCusto = centavos(t.receita_com_custo);
  const custo = centavos(t.custo);
  const temCusto = int(t.itens_com_custo) > 0;
  const lucro = temCusto ? centavos(receitaComCusto - custo) : null;
  return {
    n_vendas: int(t.n_vendas),
    faturamento,
    custo,
    lucro,
    margem_pct: temCusto ? margemPct(lucro, receitaComCusto) : null,
    receita_com_custo: receitaComCusto,
    receita_sem_custo: centavos(Math.max(0, faturamento - receitaComCusto)),
    itens_sem_custo: int(t.itens_sem_custo),
  };
}

/**
 * O lucro de um item já rateado.
 * @param r { receita, custo_unit, qtd, com_custo }
 */
function lucroDoItem(r) {
  const receita = centavos(r.receita);
  const comCusto = r.com_custo === true || (r.com_custo == null && num(r.custo_unit) > 0);
  if (!comCusto) {
    return { receita, custo_unitario: null, custo: null, lucro: null, margem_pct: null, sem_custo: true };
  }
  const custoUnit = num(r.custo_unit);
  const custo = centavos(custoUnit * num(r.qtd));
  const lucro = centavos(receita - custo);
  return {
    receita,
    custo_unitario: centavos(custoUnit),
    custo,
    lucro,
    margem_pct: margemPct(lucro, receita),
    sem_custo: false,
  };
}

/** Item da lista (?itens=1): nome, variação, quantidade e o lucro. */
function itemDaLista(r) {
  return {
    nome: r.nome || 'Item',
    variacao: r.variacao || null,
    quantidade: num(r.qtd),
    ...lucroDoItem(r),
  };
}

// ── Consultas ───────────────────────────────────────────────────

// O rateio sobre um conjunto `v` (id, company_id, total). Mesma conta do
// ITENS_DO_PERIODO (resultadoDoPeriodo.js), com sale_id e variante.
const RATEIO = `
  linha AS (
    SELECT v.id AS sale_id, v.company_id, v.total, si.id AS item_id, si.product_id,
           si.variant_id, si.product_name_snapshot, si.quantity::numeric AS qtd,
           si.unit_cost::numeric AS custo_unit,
           ${SQL_BRUTO_DA_LINHA} AS bruto
      FROM v JOIN sale_items si ON si.sale_id = v.id
     WHERE v.tipo = 'sale' AND v.situacao <> 'cancelled'
  ),
  soma AS (
    SELECT sale_id, SUM(bruto) AS bruto_venda FROM linha GROUP BY sale_id
  ),
  item AS (
    SELECT l.sale_id, l.company_id, l.item_id, l.product_id, l.variant_id,
           l.product_name_snapshot, l.qtd, l.custo_unit,
           ${SQL_COM_CUSTO} AS com_custo,
           ${SQL_RECEITA_RATEADA} AS receita
      FROM linha l JOIN soma s ON s.sale_id = l.sale_id
  )`;

const V_POR_IDS = `
  v AS (
    SELECT s.id, s.company_id, s.total_amount::numeric AS total,
           COALESCE(s.type, 'sale') AS tipo, COALESCE(s.status, 'completed') AS situacao
      FROM sales s
     WHERE s.id = ANY($1::uuid[]) AND s.company_id = ANY($2::uuid[])
  )`;

// $1 ids das vendas, $2 lojas. Uma linha por venda (inclusive troca e
// cancelada, que saem sem somas). `devolvido` só na troca: a mesma conta do
// returned_value da lista (NaN conta 0).
const SQL_LUCRO_POR_VENDA = `
  WITH ${V_POR_IDS},
  ${RATEIO},
  ti AS (
    SELECT sale_id,
           COALESCE(SUM(receita) FILTER (WHERE com_custo), 0)          AS receita_com_custo,
           COALESCE(SUM(custo_unit * qtd) FILTER (WHERE com_custo), 0) AS custo,
           COUNT(*) FILTER (WHERE com_custo)::int                      AS itens_com_custo,
           COUNT(*) FILTER (WHERE NOT com_custo)::int                  AS itens_sem_custo
      FROM item GROUP BY sale_id
  )
  SELECT v.id AS sale_id, v.company_id, v.tipo, v.situacao, v.total,
         CASE WHEN v.tipo = 'troca' THEN
           (SELECT COALESCE(SUM(NULLIF(tri.quantity,'NaN'::numeric) * NULLIF(tri.unit_price,'NaN'::numeric)), 0)
              FROM troca_returned_items tri WHERE tri.troca_sale_id = v.id)
         ELSE 0 END AS devolvido,
         COALESCE(ti.receita_com_custo, 0) AS receita_com_custo,
         COALESCE(ti.custo, 0)             AS custo,
         COALESCE(ti.itens_com_custo, 0)   AS itens_com_custo,
         COALESCE(ti.itens_sem_custo, 0)   AS itens_sem_custo
    FROM v LEFT JOIN ti ON ti.sale_id = v.id`;

// $1 ids das vendas, $2 lojas. Os itens das vendas 'sale' não canceladas,
// com o nome que a tela mostra e o rótulo da variante (nomeDaCor).
const SQL_ITENS_POR_VENDA = `
  WITH ${V_POR_IDS},
  ${RATEIO}
  SELECT i.sale_id, i.item_id, COALESCE(p.name, i.product_name_snapshot, 'Item') AS nome,
         i.qtd, i.custo_unit, i.com_custo, i.receita,
         ${colunasDoRotulo('i.variant_id')}
    FROM item i
    LEFT JOIN products p ON p.id = i.product_id
   ORDER BY i.sale_id, i.item_id`;

/**
 * Totais do filtro, por loja. `conds` é o WHERE da lista (com os joins c e
 * e que a busca usa); os parâmetros são os mesmos `vals`. DISTINCT: o join
 * de employees por employee_id OU seller_id não pode contar a venda duas vezes.
 */
function sqlTotaisDoFiltro(conds) {
  return `
  WITH v AS (
    SELECT DISTINCT s.id, s.company_id, s.total_amount::numeric AS total,
           'sale'::text AS tipo, 'completed'::text AS situacao
      FROM sales s
      LEFT JOIN customers c ON c.id = s.customer_id
      LEFT JOIN employees e ON e.id = s.employee_id OR e.id = s.seller_id
     WHERE ${conds}
       AND COALESCE(s.type, 'sale') = 'sale'
       AND COALESCE(s.status, 'completed') <> 'cancelled'
  ),
  ${RATEIO},
  tv AS (
    SELECT company_id, COUNT(*)::int AS n_vendas, COALESCE(SUM(total), 0) AS faturamento
      FROM v GROUP BY company_id
  ),
  ti AS (
    SELECT company_id,
           COALESCE(SUM(receita) FILTER (WHERE com_custo), 0)          AS receita_com_custo,
           COALESCE(SUM(custo_unit * qtd) FILTER (WHERE com_custo), 0) AS custo,
           COUNT(*) FILTER (WHERE com_custo)::int                      AS itens_com_custo,
           COUNT(*) FILTER (WHERE NOT com_custo)::int                  AS itens_sem_custo
      FROM item GROUP BY company_id
  )
  SELECT tv.company_id, tv.n_vendas, tv.faturamento,
         COALESCE(ti.receita_com_custo, 0) AS receita_com_custo,
         COALESCE(ti.custo, 0)             AS custo,
         COALESCE(ti.itens_com_custo, 0)   AS itens_com_custo,
         COALESCE(ti.itens_sem_custo, 0)   AS itens_sem_custo
    FROM tv LEFT JOIN ti ON ti.company_id = tv.company_id`;
}

/** Linhas do SQL_LUCRO_POR_VENDA → Map(sale_id → objeto lucro). */
async function lucroPorVenda(client, { saleIds, companyIds }) {
  const out = new Map();
  if (!saleIds || !saleIds.length) return out;
  const { rows } = await client.query(SQL_LUCRO_POR_VENDA, [saleIds, companyIds]);
  for (const r of rows) {
    out.set(String(r.sale_id), lucroDaVenda({
      tipo: r.tipo, status: r.situacao, total: r.total, devolvido: r.devolvido,
      receita_com_custo: r.receita_com_custo, custo: r.custo,
      itens_com_custo: r.itens_com_custo, itens_sem_custo: r.itens_sem_custo,
    }));
  }
  return out;
}

/** Itens rateados das vendas → Map(sale_id → [linha crua com `variacao`]). */
async function itensPorVenda(client, { saleIds, companyIds }) {
  const out = new Map();
  if (!saleIds || !saleIds.length) return out;
  const { rows } = await client.query(SQL_ITENS_POR_VENDA, [saleIds, companyIds]);
  for (const r of rows) {
    r.variacao = null;
    aplicarRotulo(r, 'variacao', ' · ');
    const k = String(r.sale_id);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(r);
  }
  return out;
}

/** Totais do filtro: { total, porEmpresa: Map(company_id → objeto lucro) }. */
async function totaisDoFiltro(client, { conds, vals }) {
  const { rows } = await client.query(sqlTotaisDoFiltro(conds), vals);
  let soma = totaisZerados();
  const porEmpresa = new Map();
  for (const r of rows) {
    soma = somarTotais(soma, r);
    porEmpresa.set(String(r.company_id), lucroDoTotal(somarTotais(totaisZerados(), r)));
  }
  return { total: lucroDoTotal(soma), porEmpresa };
}

/**
 * Lista (por loja ou consolidada): põe `lucro` (e `itens`, com comItens) em
 * cada venda da página e devolve os totais do filtro. As três consultas vão
 * juntas. Venda sem linha no resultado (não deveria acontecer) fica com o
 * lucro montado só com o que a lista já tem.
 * @param sales  as vendas já montadas (id, type, status, total_amount, returned_value)
 */
async function anexarLucro(client, { sales, companyIds, conds, vals, comItens = false }) {
  const saleIds = sales.map((s) => s.id);
  const [porVenda, itens, totais] = await Promise.all([
    lucroPorVenda(client, { saleIds, companyIds }),
    comItens ? itensPorVenda(client, { saleIds, companyIds }) : Promise.resolve(null),
    totaisDoFiltro(client, { conds, vals }),
  ]);
  for (const s of sales) {
    const k = String(s.id);
    s.lucro = porVenda.get(k) || lucroDaVenda({
      tipo: s.type, status: s.status, total: s.total_amount, devolvido: s.returned_value,
    });
    if (comItens) {
      const anulada = FORA_DO_LUCRO.includes(s.lucro.situacao);
      s.itens = anulada ? [] : (itens.get(k) || []).map(itemDaLista);
    }
  }
  return totais;
}

/**
 * Detalhe: { lucro da venda, Map(item_id → lucro do item) }. Venda troca,
 * cancelada ou devolução: itens sem linha (a rota põe lucro: null).
 */
async function lucroDoDetalhe(client, { saleId, companyId }) {
  const args = { saleIds: [saleId], companyIds: [companyId] };
  const [porVenda, itens] = await Promise.all([
    lucroPorVenda(client, args),
    itensPorVenda(client, args),
  ]);
  const porItem = new Map();
  for (const r of itens.get(String(saleId)) || []) porItem.set(String(r.item_id), lucroDoItem(r));
  return { lucro: porVenda.get(String(saleId)) || null, porItem };
}

/** ?x=1 (aceita 1, true, sim). */
function ligado(v) {
  if (v === undefined || v === null) return false;
  return ['1', 'true', 'sim', 'yes'].includes(String(v).trim().toLowerCase());
}

module.exports = {
  // puras
  centavos,
  margemPct,
  situacaoDaVenda,
  FORA_DO_LUCRO,
  lucroDaVenda,
  lucroDoTotal,
  lucroDoItem,
  itemDaLista,
  totaisZerados,
  somarTotais,
  ligado,
  // consultas
  lucroPorVenda,
  itensPorVenda,
  totaisDoFiltro,
  anexarLucro,
  lucroDoDetalhe,
  SITUACOES,
  _sql: { SQL_LUCRO_POR_VENDA, SQL_ITENS_POR_VENDA, sqlTotaisDoFiltro },
};
