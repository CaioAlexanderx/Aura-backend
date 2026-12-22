// ============================================================
// AURA. — App da Aura no ChatGPT: as 9 ferramentas (v1, só leitura)
//
// Toda ferramenta lê pelos MESMOS serviços/consultas que alimentam as telas
// do app, para o número no ChatGPT bater com o número na tela:
//   get_sales_summary          services/salesAnalytics (GET /sales/analytics)
//   get_sales_history          routes/sales.listarVendas (tela Vendas)
//   get_product_performance    services/relatorioProdutos (Financeiro › Relatórios › Produtos)
//   get_customer_insights      Essencial: a lista de Clientes (routes/customers, mesmas
//                              colunas e o mesmo escopo do dono); Negócio+: o ranking
//                              (routes/customerRanking.rankingDeClientes)
//   get_financial_summary      services/resultadoDoPeriodo (Financeiro › Receitas)
//   get_accounts_receivable    "A receber" do Financeiro (routes/financeiroInsights.fetchTimeline,
//                              sem a parte do crediário) + crediário, só onde o
//                              módulo está visível: routes/financialReceivables.
//                              recebiveisDoCrediario + routes/creditResumoVencimento.calcular
//   get_inventory_status       services/relatorioProdutos (modelos estoque_acabando
//                              e estoque_zerado: ritmo e dias até acabar da ruptura)
//   audit_fiscal_documents     routes/nfce.listarEmissoes + services/ncmTable
//   generate_management_report as de cima, juntas
//
// Escopo "todas": cada ferramenta soma as lojas do escopo e diz de quais
// lojas veio (`lojas`; loja bloqueada fica em `fora`). Período: de/ate
// (AAAA-MM-DD, dia de São Paulo), padrão últimos 30 dias, máximo 366.
// Listas: no máximo 50 linhas, com `cortou` quando passou disso.
// Clientes: documento, telefone e e-mail mascarados; endereço nunca.
// ============================================================
'use strict';

const db = require('../../config/database');
const cfg = require('./config');
const { mascararDocumento, mascararTelefone, mascararEmail } = require('./mascara');
const { hojeBrt } = require('../cobrancaAssinatura');
const { getSalesAnalytics } = require('../salesAnalytics');
const { relatorioProdutos, normalizarParametros } = require('../relatorioProdutos');
const { resultadoDoPeriodo } = require('../resultadoDoPeriodo');
const { consultarNcm } = require('../ncmTable');
const { VALID_PROFILES } = require('../sefazSp/taxEngine');
const { getOwnerScopedCompanyIds } = require('../../utils/ownerScope');
const { listarVendas } = require('../../routes/sales');
const { rankingDeClientes, getCustomerStatus } = require('../../routes/customerRanking');
const { recebiveisDoCrediario } = require('../../routes/financialReceivables');
const { calcular: vencimentosDoCrediario } = require('../../routes/creditResumoVencimento');
const { listarEmissoes } = require('../../routes/nfce');
const { fetchTimeline } = require('../../routes/financeiroInsights');
const { crediarioVisivel, clientesAvancado } = require('./acesso');

// ── erros que vão ao usuário ────────────────────────────────────
class ErroAmigavel extends Error {
  constructor(mensagem, codigo = 'parametro') {
    super(mensagem);
    this.amigavel = true;
    this.codigo = codigo;
  }
}

// ── números e datas ─────────────────────────────────────────────
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;
const paraUTC = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const somaDias = (ymd, n) => new Date(paraUTC(ymd) + n * 86400000).toISOString().slice(0, 10);
const dataValida = (s) => typeof s === 'string' && DIA_RE.test(s) && somaDias(s, 0) === s;
const dataBr = (ymd) => (ymd ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : '');

/** 'YYYY-MM-DD' de um date do Postgres (o pg devolve Date na meia-noite local). */
function diaDe(v) {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
}

/** Data e hora de São Paulo (UTC-3) de um timestamptz: 'YYYY-MM-DD HH:MM'. */
function horaSp(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  if (!Number.isFinite(t)) return null;
  return new Date(t - 3 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
}

/** R$ 1.234,56 sem depender de ICU. */
function reais(v) {
  const n = r2(v);
  const neg = n < 0;
  const [int, dec] = Math.abs(n).toFixed(2).split('.');
  return `${neg ? '-' : ''}R$ ${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`;
}

function lerPeriodo(args, now) {
  const hoje = hojeBrt(now);
  const de = args && args.de;
  const ate = args && args.ate;
  if (de !== undefined && de !== null && de !== '' && !dataValida(String(de))) {
    throw new ErroAmigavel('A data inicial precisa estar no formato AAAA-MM-DD, por exemplo 2026-11-01.');
  }
  if (ate !== undefined && ate !== null && ate !== '' && !dataValida(String(ate))) {
    throw new ErroAmigavel('A data final precisa estar no formato AAAA-MM-DD, por exemplo 2026-11-30.');
  }
  const fim = ate ? String(ate) : hoje;
  const inicio = de ? String(de) : somaDias(fim, -(cfg.PERIODO_PADRAO_DIAS - 1));
  if (fim > hoje) throw new ErroAmigavel('A data final não pode ser depois de hoje.');
  if (inicio > fim) throw new ErroAmigavel('A data inicial vem depois da data final. Pode trocar as duas?');
  const dias = Math.round((paraUTC(fim) - paraUTC(inicio)) / 86400000) + 1;
  if (dias > cfg.PERIODO_MAX_DIAS) {
    throw new ErroAmigavel(`O período pode ter no máximo ${cfg.PERIODO_MAX_DIAS} dias. Que tal dividir em partes?`);
  }
  return { de: inicio, ate: fim, dias, hoje };
}

function lerLimite(args, padrao = cfg.LINHAS_MAX) {
  const v = args && args.limite;
  if (v === undefined || v === null || v === '') return padrao;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ErroAmigavel('O limite precisa ser um número inteiro a partir de 1.');
  return Math.min(n, cfg.LINHAS_MAX);
}

const lojasDe = (ctx) => ctx.empresas.map((e) => ({ id: e.id, nome: e.nome }));
const nomeDaLoja = (ctx, id) => {
  const e = ctx.empresas.find((x) => x.id === id);
  return e ? e.nome : null;
};
const textoLojas = (ctx) => (ctx.empresas.length === 1 ? ctx.empresas[0].nome : `${ctx.empresas.length} lojas somadas`);
const textoPeriodo = (p) => `de ${dataBr(p.de)} a ${dataBr(p.ate)}`;

function base(ctx, periodo) {
  const out = { lojas: lojasDe(ctx) };
  if (periodo) out.periodo = { de: periodo.de, ate: periodo.ate };
  if (ctx.fora && ctx.fora.length) {
    out.fora = ctx.fora.map((f) => ({ id: f.id, nome: f.nome,
      motivo: f.bloqueio === 'pausa' ? 'mensalidade em aberto' : 'loja sem plano pago' }));
  }
  return out;
}

const ESQUEMA_PERIODO = {
  de: { type: 'string', description: 'Data inicial, AAAA-MM-DD (dia de Brasília). Padrão: 30 dias atrás.' },
  ate: { type: 'string', description: 'Data final, AAAA-MM-DD (dia de Brasília). Padrão: hoje.' },
};
const ESQUEMA_LIMITE = { type: 'integer', minimum: 1, maximum: cfg.LINHAS_MAX, description: `Quantas linhas, no máximo ${cfg.LINHAS_MAX}.` };

// ── vendas ──────────────────────────────────────────────────────
function agrupamentoDaSerie(dias) {
  if (dias <= cfg.LINHAS_MAX) return 'day';
  if (dias <= cfg.LINHAS_MAX * 7) return 'week';
  return 'month';
}

async function resumoDeVendas(ctx, periodo) {
  const group_by = agrupamentoDaSerie(periodo.dias);
  const porLoja = await Promise.all(ctx.empresas.map((e) => getSalesAnalytics(e.id, {
    period: 'custom', group_by, start_date: periodo.de, end_date: periodo.ate,
  }).then((r) => ({ loja: e, r }))));

  let resumo;
  if (porLoja.length === 1) {
    const s = porLoja[0].r.summary;
    resumo = {
      vendas: s.total_sales, faturamento: s.total_revenue, ticket_medio: s.avg_ticket,
      descontos: s.total_discounts, clientes_unicos: s.unique_customers,
    };
  } else {
    const t = { vendas: 0, faturamento: 0, base_ticket: 0, descontos: 0, clientes_unicos: 0 };
    for (const { r } of porLoja) {
      t.vendas += r.summary.total_sales;
      t.faturamento += r.summary.total_revenue;
      t.base_ticket += r.summary.avg_ticket * r.summary.total_sales;
      t.descontos += r.summary.total_discounts;
      t.clientes_unicos += r.summary.unique_customers;
    }
    resumo = {
      vendas: t.vendas, faturamento: r2(t.faturamento),
      ticket_medio: t.vendas > 0 ? r2(t.base_ticket / t.vendas) : 0,
      descontos: r2(t.descontos), clientes_unicos: t.clientes_unicos,
    };
  }

  const pagamentos = new Map();
  const serie = new Map();
  const produtos = new Map();
  for (const { r } of porLoja) {
    for (const p of r.by_payment) {
      const a = pagamentos.get(p.method) || { forma: p.method, vendas: 0, faturamento: 0 };
      a.vendas += p.total_sales; a.faturamento = r2(a.faturamento + p.total_revenue);
      pagamentos.set(p.method, a);
    }
    for (const s of r.series) {
      const k = diaDe(s.period);
      const a = serie.get(k) || { inicio: k, vendas: 0, faturamento: 0 };
      a.vendas += s.total_sales; a.faturamento = r2(a.faturamento + s.total_revenue);
      serie.set(k, a);
    }
    for (const p of r.top_products) {
      const a = produtos.get(p.id) || { produto: p.name, categoria: p.category || null, quantidade: 0, faturamento: 0 };
      a.quantidade += p.total_qty; a.faturamento = r2(a.faturamento + p.total_revenue);
      produtos.set(p.id, a);
    }
  }
  const out = {
    resumo,
    por_forma_de_pagamento: [...pagamentos.values()].sort((a, b) => b.faturamento - a.faturamento),
    serie: { agrupada_por: { day: 'dia', week: 'semana', month: 'mes' }[group_by],
      linhas: [...serie.values()].sort((a, b) => (a.inicio < b.inicio ? -1 : 1)).slice(0, cfg.LINHAS_MAX) },
    mais_vendidos: [...produtos.values()].sort((a, b) => b.faturamento - a.faturamento).slice(0, 10),
  };
  if (porLoja.length > 1) {
    out.por_loja = porLoja.map(({ loja, r }) => ({
      loja: loja.nome, vendas: r.summary.total_sales, faturamento: r.summary.total_revenue, ticket_medio: r.summary.avg_ticket,
    }));
  }
  return out;
}

async function getSalesSummary(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const v = await resumoDeVendas(ctx, periodo);
  const dados = { ...base(ctx, periodo), ...v };
  const texto = `Vendas ${textoPeriodo(periodo)} (${textoLojas(ctx)}): ${v.resumo.vendas} vendas, `
    + `${reais(v.resumo.faturamento)} de faturamento, ticket médio de ${reais(v.resumo.ticket_medio)}.`;
  return { dados, texto };
}

const SITUACOES = { concluidas: 'active', canceladas: 'cancelled', todas: undefined };

async function getSalesHistory(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const limite = lerLimite(args);
  const situacao = (args && args.situacao) || 'todas';
  if (!(situacao in SITUACOES)) throw new ErroAmigavel('A situação pode ser concluidas, canceladas ou todas.');
  const porLoja = await Promise.all(ctx.empresas.map((e) => listarVendas(e.id, {
    date_from: `${periodo.de}T00:00:00-03:00`,
    date_to: `${periodo.ate}T23:59:59.999-03:00`,
    status: SITUACOES[situacao],
    limit: limite,
    offset: 0,
  }).then((r) => ({ loja: e, r }))));
  const todas = [];
  let total = 0;
  for (const { loja, r } of porLoja) {
    total += r.total;
    for (const s of r.sales) todas.push({ loja: loja.nome, s });
  }
  todas.sort((a, b) => new Date(b.s.created_at) - new Date(a.s.created_at));
  const linhas = todas.slice(0, limite).map(({ loja, s }) => ({
    loja,
    numero: s.sale_number,
    data: horaSp(s.created_at),
    valor: s.net_amount,
    desconto: s.discount_amount,
    forma_de_pagamento: s.payment_method || null,
    situacao: s.status === 'cancelled' ? 'cancelada' : 'concluida',
    tipo: s.type === 'troca' ? 'troca' : s.type === 'vale_presente' ? 'vale_presente' : 'venda',
    ...(s.vale_presente_vendido > 0 ? { vale_presente_vendido: s.vale_presente_vendido } : {}),
    cliente: s.customer ? s.customer.name || null : null,
    vendedor: s.seller ? s.seller.name || null : null,
    itens: s.items_count,
  }));
  const dados = { ...base(ctx, periodo), total_no_periodo: total, mostrando: linhas.length, cortou: total > linhas.length, vendas: linhas };
  const texto = `${total} venda(s) ${textoPeriodo(periodo)} (${textoLojas(ctx)}).`
    + (dados.cortou ? ` Mostrando as ${linhas.length} mais recentes.` : '');
  return { dados, texto };
}

// ── produtos e estoque ──────────────────────────────────────────
async function relatorio(ctx, query, { veCusto = ctx.veCusto } = {}) {
  let parametros;
  try {
    parametros = normalizarParametros(query, { podeVerCusto: veCusto });
  } catch (err) {
    if (err.statusCode) throw new ErroAmigavel(err.message);
    throw err;
  }
  const ids = ctx.empresas.map((e) => e.id);
  return relatorioProdutos({ companyId: ids[0], companyIds: ids, parametros });
}

async function getProductPerformance(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const limite = lerLimite(args, 20);
  const sentido = (args && args.sentido) || 'mais';
  if (!['mais', 'menos'].includes(sentido)) throw new ErroAmigavel('O sentido pode ser mais (mais vendidos) ou menos (menos vendidos).');
  const query = sentido === 'mais'
    ? { modelo: 'mais_vendidos', de: periodo.de, ate: periodo.ate, limit: limite }
    : { agrupar: 'produto', com_estoque: '1', ordem: 'vendidos', direcao: 'asc', de: periodo.de, ate: periodo.ate, limit: limite };
  const r = await relatorio(ctx, query);
  const linhas = r.linhas.map((l) => ({
    produto: l.nome_exibicao || l.nome,
    loja: l.loja ? l.loja.nome : null,
    categoria: l.categoria || null,
    vendidos: l.vendidos,
    faturamento: l.faturamento,
    lucro: ctx.veCusto ? l.lucro : null,
    margem_pct: ctx.veCusto ? l.margem : null,
    estoque: l.estoque,
    ultima_venda: l.ultima_venda || null,
    dias_sem_vender: l.dias_sem_vender,
  }));
  const dados = {
    ...base(ctx, periodo),
    sentido,
    total_de_produtos: r.total_linhas,
    mostrando: linhas.length,
    cortou: r.total_linhas > linhas.length,
    custo_visivel: !!ctx.veCusto,
    produtos: linhas,
  };
  const top = linhas.slice(0, 3).map((l) => `${l.produto} (${l.vendidos})`).join(', ');
  const texto = `${sentido === 'mais' ? 'Mais vendidos' : 'Menos vendidos'} ${textoPeriodo(periodo)} (${textoLojas(ctx)})`
    + (top ? `: ${top}.` : ': nenhum produto encontrado.');
  return { dados, texto };
}

async function getInventoryStatus(args, ctx) {
  const limite = lerLimite(args);
  // Ritmo de venda dos últimos 30 dias (o padrão do relatório e da ruptura).
  const [acabando, zerados] = await Promise.all([
    relatorio(ctx, { modelo: 'estoque_acabando', limit: limite }, { veCusto: false }),
    relatorio(ctx, { modelo: 'estoque_zerado', limit: limite }, { veCusto: false }),
  ]);
  const dados = {
    ...base(ctx, null),
    ritmo_calculado: { de: acabando.periodo.de, ate: acabando.periodo.ate },
    acabando: {
      criterio: 'com estoque e que acabam em até 30 dias no ritmo de venda atual',
      total: acabando.total_linhas,
      cortou: acabando.total_linhas > acabando.linhas.length,
      produtos: acabando.linhas.map((l) => ({
        produto: l.nome_exibicao || l.nome,
        loja: l.loja ? l.loja.nome : null,
        estoque: l.estoque,
        unidade: l.unidade,
        media_diaria: l.media_diaria,
        dias_ate_acabar: l.dias_ate_acabar,
      })),
    },
    zerados: {
      total: zerados.total_linhas,
      cortou: zerados.total_linhas > zerados.linhas.length,
      produtos: zerados.linhas.map((l) => ({
        produto: l.nome_exibicao || l.nome,
        loja: l.loja ? l.loja.nome : null,
        estoque: l.estoque,
        vendidos_ultimos_30_dias: l.vendidos,
      })),
    },
  };
  const texto = `Estoque (${textoLojas(ctx)}): ${acabando.total_linhas} produto(s) acabando nos próximos 30 dias `
    + `e ${zerados.total_linhas} sem estoque.`;
  return { dados, texto };
}

// ── clientes ──────────────────────────────────────────────────
// Clientes é Essencial: a lista básica (total, novos no período, última compra
// e total gasto por cliente) sai sempre, das mesmas colunas da tela Clientes
// (customers.total_spent / last_purchase_at, ordem "recentes"). Ranking e
// marcadores só onde o plano libera (app/(tabs)/clientes.tsx: isEssencial).
async function idsDosClientes(ctx) {
  // Mesma lista do app: os clientes são do dono (utils/ownerScope).
  const ids = new Set();
  for (const e of ctx.empresas) for (const id of await getOwnerScopedCompanyIds(e.id)) ids.add(id);
  return [...ids];
}

async function clientesBasico(lista, periodo, limite) {
  const ini = `${periodo.de}T00:00:00-03:00`;
  const fim = `${periodo.ate}T23:59:59.999-03:00`;
  const [contagem, linhas] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE c.created_at BETWEEN $2::timestamptz AND $3::timestamptz)::int AS novos
         FROM customers c WHERE c.company_id = ANY($1::uuid[])`,
      [lista, ini, fim]
    ),
    db.query(
      `SELECT c.name, c.cpf_cnpj, c.email, c.phone, c.company_id,
              c.total_purchases, c.total_spent, c.last_purchase_at
         FROM customers c
        WHERE c.company_id = ANY($1::uuid[])
        ORDER BY c.last_purchase_at DESC NULLS LAST, c.name ASC
        LIMIT $2`,
      [lista, limite]
    ),
  ]);
  return { total: contagem.rows[0].total, novos: contagem.rows[0].novos, rows: linhas.rows };
}

async function getCustomerInsights(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const limite = lerLimite(args, 20);
  const por = (args && args.por) || 'valor';
  if (!['valor', 'visitas'].includes(por)) throw new ErroAmigavel('Dá para ordenar por valor (quem mais gastou) ou por visitas (quem mais comprou).');
  const avancado = ctx.empresas.every(clientesAvancado);
  const lista = await idsDosClientes(ctx);
  const nomes = lista.length
    ? await db.query('SELECT id, COALESCE(trade_name, legal_name) AS nome FROM companies WHERE id = ANY($1::uuid[])', [lista])
      .then((r) => Object.fromEntries(r.rows.map((x) => [x.id, x.nome])))
    : {};
  const basico = lista.length ? await clientesBasico(lista, periodo, limite) : { total: 0, novos: 0, rows: [] };
  const mascarados = (r) => ({
    nome: r.name || null,
    documento: mascararDocumento(r.cpf_cnpj),
    telefone: mascararTelefone(r.phone),
    email: mascararEmail(r.email),
    loja_do_cadastro: nomes[r.company_id] || null,
  });

  let clientes;
  let ordem;
  if (avancado) {
    const rows = lista.length ? await rankingDeClientes(lista, por === 'visitas' ? 'visits' : 'ltv', limite) : [];
    ordem = por;
    clientes = rows.map((r, i) => ({
      posicao: i + 1,
      ...mascarados(r),
      total_gasto: parseFloat(r.total_spent) || 0,
      compras: parseInt(r.visit_count, 10) || 0,
      ticket_medio: parseFloat(r.avg_ticket) || 0,
      ultima_compra: r.last_purchase ? horaSp(r.last_purchase).slice(0, 10) : null,
      marcadores: getCustomerStatus(r),
    }));
  } else {
    ordem = 'ultima_compra';
    clientes = basico.rows.map((r) => ({
      ...mascarados(r),
      total_gasto: parseFloat(r.total_spent) || 0,
      compras: parseInt(r.total_purchases, 10) || 0,
      ultima_compra: r.last_purchase_at ? horaSp(r.last_purchase_at).slice(0, 10) : null,
    }));
  }
  const dados = {
    ...base(ctx, periodo),
    lojas_dos_clientes: lista.map((id) => ({ id, nome: nomes[id] || null })),
    total_de_clientes: basico.total,
    novos_no_periodo: basico.novos,
    ranking: avancado,
    ordenado_por: ordem,
    mostrando: clientes.length,
    cortou: basico.total > clientes.length,
    clientes,
    observacao: 'Documento, telefone e e-mail chegam mascarados. Endereço não é compartilhado.'
      + (avancado ? '' : ' Neste plano a lista vem pelas compras mais recentes, sem ranking.'),
  };
  const cabeca = `Clientes (${textoLojas(ctx)}): ${basico.total} no cadastro, ${basico.novos} novo(s) ${textoPeriodo(periodo)}.`;
  const texto = !clientes.length ? `${cabeca} Ainda não há clientes cadastrados.`
    : avancado
      ? `${cabeca} Quem ${por === 'visitas' ? 'mais comprou' : 'mais gastou'}: `
        + clientes.slice(0, 3).map((c) => `${c.nome || 'sem nome'} (${reais(c.total_gasto)})`).join(', ') + '.'
      : `${cabeca} Compras mais recentes: `
        + clientes.slice(0, 3).map((c) => `${c.nome || 'sem nome'} (${reais(c.total_gasto)} no total)`).join(', ') + '.';
  return { dados, texto };
}

// ── financeiro ──────────────────────────────────────────────────
async function resultadoFinanceiro(ctx, periodo) {
  const r = await resultadoDoPeriodo({ empresas: lojasDe(ctx), de: periodo.de, ate: periodo.ate });
  const veCusto = !!ctx.veCusto;
  const resultado = veCusto && r.lucro_bruto !== null ? r2(r.lucro_bruto - r.despesas) : null;
  const out = {
    faturamento: r.faturamento,
    vendas_qtd: r.vendas_qtd,
    trocas: r.trocas,
    custos: veCusto ? r.custos : null,
    lucro_bruto: veCusto ? r.lucro_bruto : null,
    margem_pct: veCusto ? r.margem_pct : null,
    despesas: r.despesas,
    resultado,
    cobertura_de_custo_pct: veCusto ? r.cobertura.pct : null,
    compras_de_mercadoria_pagas: r.compras_pagas,
  };
  if (r.por_empresa) {
    out.por_loja = r.por_empresa.map((e) => ({
      loja: e.nome, faturamento: e.faturamento, despesas: e.despesas,
      lucro_bruto: veCusto ? e.lucro_bruto : null,
    }));
  }
  const avisos = [];
  if (!veCusto) avisos.push('Seu acesso não mostra custos, por isso custo, lucro e resultado ficam de fora.');
  else if (r.cobertura.pct !== null && r.cobertura.pct < 100) {
    avisos.push(`O lucro bruto considera só os produtos com custo cadastrado (${r.cobertura.pct}% do faturamento).`);
  }
  out.avisos = avisos;
  return out;
}

async function getFinancialSummary(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const f = await resultadoFinanceiro(ctx, periodo);
  const dados = { ...base(ctx, periodo), ...f };
  const texto = `Financeiro ${textoPeriodo(periodo)} (${textoLojas(ctx)}): faturamento de ${reais(f.faturamento)}, `
    + `despesas de ${reais(f.despesas)}`
    + (f.lucro_bruto !== null ? `, lucro bruto de ${reais(f.lucro_bruto)}` : '')
    + (f.resultado !== null ? ` e resultado de ${reais(f.resultado)}.` : '.');
  return { dados, texto };
}

const FAIXAS_A_RECEBER = ['atrasadas', 'esta_semana', 'este_mes', 'futuras'];

/**
 * "A receber" do Financeiro: a linha do tempo da Visão Geral
 * (financeiroInsights.fetchTimeline, receitas pendentes por vencimento), sem
 * a parte do crediário, que tem tela própria e só sai onde o módulo aparece.
 */
async function aReceberDoFinanceiro(ctx) {
  const t = await fetchTimeline(ctx.empresas.map((e) => e.id), 'income');
  const out = { total: 0, lancamentos: 0 };
  for (const k of FAIXAS_A_RECEBER) {
    const f = t[k] || { total: 0, count: 0 };
    const cred = f.crediario || { total: 0, count: 0 };
    out[k] = { valor: r2(f.total - cred.total), lancamentos: f.count - cred.count };
    out.total = r2(out.total + out[k].valor);
    out.lancamentos += out[k].lancamentos;
  }
  return out;
}

async function crediarioDoEscopo(ctx, lojas, limite) {
  const ids = lojas.map((e) => e.id);
  const hoje = hojeBrt(ctx.now);
  const [porLoja, vencimentos] = await Promise.all([
    Promise.all(lojas.map((e) => recebiveisDoCrediario(e.id).then((r) => ({ loja: e, r })))),
    vencimentosDoCrediario(ids, { de: hoje, ate: somaDias(hoje, 30) }),
  ]);
  const kpis = { total_em_aberto: 0, total_atrasado: 0, clientes_devendo: 0, recebido_no_mes: 0 };
  const clientes = [];
  for (const { loja, r } of porLoja) {
    kpis.total_em_aberto = r2(kpis.total_em_aberto + r.kpis.total_open);
    kpis.total_atrasado = r2(kpis.total_atrasado + r.kpis.total_overdue);
    kpis.clientes_devendo += r.kpis.customers_open;
    kpis.recebido_no_mes = r2(kpis.recebido_no_mes + r.kpis.received_month);
    for (const c of r.receivables) {
      // customer_name cai no telefone quando o cliente não tem nome: nunca sai.
      const nome = c.customer_name && c.customer_name !== c.phone ? c.customer_name : null;
      clientes.push({
        loja: loja.nome,
        cliente: nome,
        telefone: mascararTelefone(c.phone),
        parcelas_em_aberto: c.pending_count,
        valor_em_aberto: c.total_open,
        vencimento_mais_antigo: diaDe(c.oldest_due_date),
        parcelas_atrasadas: c.overdue_count,
        valor_atrasado: c.overdue_amount,
      });
    }
  }
  clientes.sort((a, b) => b.valor_em_aberto - a.valor_em_aberto);
  return {
    lojas: lojas.map((e) => ({ id: e.id, nome: e.nome })),
    ...kpis,
    vence_nos_proximos_30_dias: { de: hoje, ate: somaDias(hoje, 30), parcelas: vencimentos.parcelas, valor: vencimentos.valor, clientes: vencimentos.clientes },
    clientes_total: clientes.length,
    cortou: clientes.length > limite,
    clientes: clientes.slice(0, limite),
  };
}

async function contasAReceber(ctx, limite) {
  const comCrediario = ctx.empresas.filter(crediarioVisivel);
  const [financeiro, crediario] = await Promise.all([
    aReceberDoFinanceiro(ctx),
    comCrediario.length ? crediarioDoEscopo(ctx, comCrediario, limite) : Promise.resolve(null),
  ]);
  return { a_receber_do_financeiro: financeiro, crediario };
}

async function getAccountsReceivable(args, ctx) {
  const limite = lerLimite(args, 20);
  const c = await contasAReceber(ctx, limite);
  const dados = { ...base(ctx, null), ...c, observacao: 'Telefone chega mascarado.' };
  const f = c.a_receber_do_financeiro;
  let texto = `A receber no Financeiro (${textoLojas(ctx)}): ${reais(f.total)}, `
    + `${reais(f.atrasadas.valor)} em atraso.`;
  if (c.crediario) {
    texto += ` Crediário: ${reais(c.crediario.total_em_aberto)} em aberto de ${c.crediario.clientes_devendo} cliente(s), `
      + `${reais(c.crediario.total_atrasado)} em atraso; nos próximos 30 dias vencem ${reais(c.crediario.vence_nos_proximos_30_dias.valor)}.`;
  }
  return { dados, texto };
}

// ── fiscal ──────────────────────────────────────────────────────
const GRUPOS_FISCAIS = [
  { chave: 'rejeitadas', status: ['rejeitada', 'erro'] },
  { chave: 'pendentes_ou_em_contingencia', status: ['processando', 'contingencia'] },
  { chave: 'canceladas', status: ['cancelada'] },
];

function motivoDaNota(e) {
  if (e.rejeicao_amigavel) {
    const r = e.rejeicao_amigavel;
    return [r.titulo, r.acao].filter(Boolean).join(' ');
  }
  return e.status === 'contingencia' ? 'Emitida em contingência, aguardando envio à SEFAZ.' : null;
}

async function produtosComProblemaFiscal(ids, periodo) {
  const sql = (comNcm) => `
    SELECT p.id, p.company_id, p.name, ${comNcm ? 'p.ncm' : 'NULL::text AS ncm'}, p.tax_profile,
           COALESCE(SUM(si.quantity), 0) AS vendidos
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      JOIN products p ON p.id = si.product_id
     WHERE s.company_id = ANY($1::uuid[])
       AND COALESCE(s.status, 'completed') <> 'cancelled'
       AND (s.created_at AT TIME ZONE 'America/Sao_Paulo') >= $2::date
       AND (s.created_at AT TIME ZONE 'America/Sao_Paulo') <  ($3::date + 1)
       AND COALESCE(p.unit, '') <> 'srv' AND p.duration_minutes IS NULL
     GROUP BY p.id, p.company_id, p.name, ${comNcm ? 'p.ncm, ' : ''}p.tax_profile`;
  let rows;
  let ncmConferido = true;
  try {
    ({ rows } = await db.query(sql(true), [ids, periodo.de, periodo.ate]));
  } catch (err) {
    if (err && err.code === '42703') {
      ncmConferido = false;
      ({ rows } = await db.query(sql(false), [ids, periodo.de, periodo.ate]));
    } else throw err;
  }
  const problemas = [];
  for (const r of rows) {
    const motivos = [];
    if (ncmConferido) {
      const n = consultarNcm(r.ncm);
      if (n.vazio) motivos.push('sem NCM');
      else if (!n.formatoOk) motivos.push('NCM sem os 8 números');
      else if (n.existe === false) motivos.push('NCM que não existe na tabela da Receita');
    }
    if (r.tax_profile && !VALID_PROFILES.includes(r.tax_profile)) motivos.push('perfil fiscal desconhecido (a nota não acha o CFOP)');
    if (motivos.length) {
      problemas.push({ product_id: r.id, company_id: r.company_id, produto: r.name, vendidos: Number(r.vendidos) || 0, problemas: motivos });
    }
  }
  problemas.sort((a, b) => b.vendidos - a.vendidos);
  return { problemas, ncmConferido };
}

async function auditFiscalDocuments(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const filtroData = { start: `${periodo.de}T00:00:00-03:00`, end: `${periodo.ate}T23:59:59.999-03:00` };
  const grupos = Object.fromEntries(GRUPOS_FISCAIS.map((g) => [g.chave, []]));
  const lojasQueEmitem = new Set();
  await Promise.all(ctx.empresas.map(async (e) => {
    for (const g of GRUPOS_FISCAIS) {
      for (const status of g.status) {
        const r = await listarEmissoes(e.id, { ...filtroData, status });
        if (r.stats && Number(r.stats.total) > 0) lojasQueEmitem.add(e.id);
        for (const n of r.emissions) grupos[g.chave].push({ loja: e.nome, n });
      }
    }
  }));
  const lista = (itens) => {
    itens.sort((a, b) => new Date(b.n.created_at) - new Date(a.n.created_at));
    return {
      total: itens.length,
      cortou: itens.length > cfg.LINHAS_MAX,
      notas: itens.slice(0, cfg.LINHAS_MAX).map(({ loja, n }) => ({
        loja,
        tipo: n.tipo === 'nfe' ? 'NF-e' : 'NFC-e',
        numero: n.numero || null,
        serie: n.serie || null,
        situacao: n.status,
        valor: n.total_nfce !== null && n.total_nfce !== undefined ? Number(n.total_nfce) : null,
        data: horaSp(n.created_at),
        motivo: motivoDaNota(n),
      })),
    };
  };
  const notas = Object.fromEntries(Object.entries(grupos).map(([k, v]) => [k, lista(v)]));
  const emitem = ctx.empresas.filter((e) => lojasQueEmitem.has(e.id)).map((e) => e.id);
  let produtos = { total: 0, cortou: false, produtos: [], conferido: emitem.length > 0 };
  if (emitem.length) {
    const p = await produtosComProblemaFiscal(emitem, periodo);
    produtos = {
      total: p.problemas.length,
      cortou: p.problemas.length > cfg.LINHAS_MAX,
      conferido: true,
      ncm_conferido: p.ncmConferido,
      produtos: p.problemas.slice(0, cfg.LINHAS_MAX).map((x) => ({
        produto: x.produto, loja: nomeDaLoja(ctx, x.company_id), vendidos: x.vendidos, problemas: x.problemas,
      })),
    };
  }
  const dados = {
    ...base(ctx, periodo),
    ...notas,
    produtos_vendidos_com_cadastro_fiscal_incompleto: produtos,
  };
  if (!emitem.length) dados.observacao = 'Nenhuma loja do escopo emitiu nota pela Aura ainda.';
  const texto = `Notas ${textoPeriodo(periodo)} (${textoLojas(ctx)}): ${notas.rejeitadas.total} rejeitada(s), `
    + `${notas.pendentes_ou_em_contingencia.total} pendente(s) ou em contingência, ${notas.canceladas.total} cancelada(s); `
    + `${produtos.total} produto(s) vendido(s) com cadastro fiscal incompleto.`;
  return { dados, texto };
}

// ── relatório gerencial ─────────────────────────────────────────
async function generateManagementReport(args, ctx) {
  const periodo = lerPeriodo(args, ctx.now);
  const liberado = (chave) => {
    const it = (ctx.itens || []).find((x) => x.chave === chave);
    return !!(it && it.liberado);
  };
  const avisos = [];
  const [vendas, financeiro, top, receber] = await Promise.all([
    resumoDeVendas(ctx, periodo),
    resultadoFinanceiro(ctx, periodo),
    relatorio(ctx, { modelo: 'mais_vendidos', de: periodo.de, ate: periodo.ate, limit: 10 }),
    liberado('contas_a_receber') ? contasAReceber(ctx, 10) : Promise.resolve(null),
  ]);
  if (!receber) avisos.push('Contas a receber ficaram de fora: seu acesso na equipe não inclui o Financeiro.');
  avisos.push(...financeiro.avisos);
  const dados = {
    ...base(ctx, periodo),
    vendas: { ...vendas.resumo, por_forma_de_pagamento: vendas.por_forma_de_pagamento, ...(vendas.por_loja ? { por_loja: vendas.por_loja } : {}) },
    resultado: {
      faturamento: financeiro.faturamento,
      custos: financeiro.custos,
      lucro_bruto: financeiro.lucro_bruto,
      margem_pct: financeiro.margem_pct,
      despesas: financeiro.despesas,
      resultado: financeiro.resultado,
      ...(financeiro.por_loja ? { por_loja: financeiro.por_loja } : {}),
    },
    top_produtos: top.linhas.map((l) => ({
      produto: l.nome_exibicao || l.nome, loja: l.loja ? l.loja.nome : null,
      vendidos: l.vendidos, faturamento: l.faturamento, lucro: ctx.veCusto ? l.lucro : null,
    })),
    contas_a_receber: receber ? {
      a_receber_do_financeiro: receber.a_receber_do_financeiro,
      crediario: receber.crediario ? {
        total_em_aberto: receber.crediario.total_em_aberto, total_atrasado: receber.crediario.total_atrasado,
        clientes_devendo: receber.crediario.clientes_devendo, vence_nos_proximos_30_dias: receber.crediario.vence_nos_proximos_30_dias,
      } : null,
    } : null,
    avisos,
  };
  const linhas = [
    `Retrato ${textoPeriodo(periodo)} (${textoLojas(ctx)}):`,
    `faturamento ${reais(financeiro.faturamento)} em ${vendas.resumo.vendas} vendas (ticket médio ${reais(vendas.resumo.ticket_medio)})`,
  ];
  if (financeiro.custos !== null) linhas.push(`custos ${reais(financeiro.custos)}, lucro bruto ${financeiro.lucro_bruto === null ? 'sem custo cadastrado' : reais(financeiro.lucro_bruto)}`);
  linhas.push(`despesas ${reais(financeiro.despesas)}${financeiro.resultado !== null ? `, resultado ${reais(financeiro.resultado)}` : ''}`);
  if (receber) {
    const f = receber.a_receber_do_financeiro;
    linhas.push(`a receber no Financeiro ${reais(f.total)} (${reais(f.atrasadas.valor)} em atraso)`);
    if (receber.crediario) linhas.push(`crediário ${reais(receber.crediario.total_em_aberto)} em aberto (${reais(receber.crediario.total_atrasado)} em atraso)`);
  }
  return { dados, texto: linhas.join('; ') + '.' };
}

// ── catálogo ────────────────────────────────────────────────────
const ANOTACOES = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const FERRAMENTAS = [
  {
    name: 'get_sales_summary',
    title: 'Resumo de vendas',
    description: 'Resumo das vendas da loja num período: quantidade de vendas, faturamento, ticket médio, descontos, formas de pagamento, evolução por dia e produtos que mais faturaram. Mesmo número da tela de Vendas da Aura.',
    inputSchema: { type: 'object', properties: { ...ESQUEMA_PERIODO }, additionalProperties: false },
    executar: getSalesSummary,
  },
  {
    name: 'get_sales_history',
    title: 'Histórico de vendas',
    description: 'Lista as vendas de um período, das mais recentes para as mais antigas: número, data, valor, forma de pagamento, cliente e vendedor. No máximo 50 por vez.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ESQUEMA_PERIODO,
        situacao: { type: 'string', enum: ['todas', 'concluidas', 'canceladas'], description: 'Quais vendas. Padrão: todas.' },
        limite: ESQUEMA_LIMITE,
      },
      additionalProperties: false,
    },
    executar: getSalesHistory,
  },
  {
    name: 'get_product_performance',
    title: 'Desempenho dos produtos',
    description: 'Produtos que mais venderam (ou que menos venderam, entre os que têm estoque) num período, com quantidade vendida, faturamento, lucro e margem (quando o acesso mostra custo) e estoque atual.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ESQUEMA_PERIODO,
        sentido: { type: 'string', enum: ['mais', 'menos'], description: 'mais = mais vendidos; menos = menos vendidos. Padrão: mais.' },
        limite: ESQUEMA_LIMITE,
      },
      additionalProperties: false,
    },
    executar: getProductPerformance,
  },
  {
    name: 'get_customer_insights',
    title: 'Clientes',
    description: 'Clientes da loja: total no cadastro, novos no período e, por cliente, total gasto e última compra. Nos planos com ranking, ordena por valor gasto ou por número de compras, com ticket médio e marcadores (VIP, Frequente, Novo, Inativo). Documento, telefone e e-mail chegam mascarados; endereço não é compartilhado.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ESQUEMA_PERIODO,
        por: { type: 'string', enum: ['valor', 'visitas'], description: 'valor = quem mais gastou; visitas = quem mais comprou. Padrão: valor.' },
        limite: ESQUEMA_LIMITE,
      },
      additionalProperties: false,
    },
    executar: getCustomerInsights,
  },
  {
    name: 'get_financial_summary',
    title: 'Resumo financeiro',
    description: 'Faturamento, custo das mercadorias vendidas, lucro bruto, margem, despesas e resultado de um período. Mesmos números da aba Receitas do Financeiro da Aura.',
    inputSchema: { type: 'object', properties: { ...ESQUEMA_PERIODO }, additionalProperties: false },
    executar: getFinancialSummary,
  },
  {
    name: 'get_accounts_receivable',
    title: 'Contas a receber',
    description: 'O que a loja tem a receber no Financeiro (em atraso, nesta semana, neste mês e depois) e, onde o crediário está ligado, quanto os clientes devem no crediário: total em aberto, em atraso, recebido no mês, o que vence nos próximos 30 dias e os clientes que mais devem. Telefone chega mascarado.',
    inputSchema: { type: 'object', properties: { limite: ESQUEMA_LIMITE }, additionalProperties: false },
    executar: getAccountsReceivable,
  },
  {
    name: 'get_inventory_status',
    title: 'Estoque acabando',
    description: 'Produtos com estoque que acabam nos próximos 30 dias no ritmo de venda atual (com a média diária e os dias estimados até acabar) e produtos já sem estoque.',
    inputSchema: { type: 'object', properties: { limite: ESQUEMA_LIMITE }, additionalProperties: false },
    executar: getInventoryStatus,
  },
  {
    name: 'audit_fiscal_documents',
    title: 'Conferência das notas fiscais',
    description: 'Confere as notas fiscais (NFC-e e NF-e) de um período: rejeitadas com o motivo, pendentes ou em contingência, canceladas, e produtos vendidos sem NCM válido ou com perfil fiscal que impede a nota.',
    inputSchema: { type: 'object', properties: { ...ESQUEMA_PERIODO }, additionalProperties: false },
    executar: auditFiscalDocuments,
  },
  {
    name: 'generate_management_report',
    title: 'Relatório gerencial',
    description: 'Retrato do período para a gestão da loja: faturamento, custos, lucro bruto, despesas, resultado, produtos que mais venderam e contas a receber, num só relatório.',
    inputSchema: { type: 'object', properties: { ...ESQUEMA_PERIODO }, additionalProperties: false },
    executar: generateManagementReport,
  },
];

const POR_NOME = Object.fromEntries(FERRAMENTAS.map((f) => [f.name, f]));

function listaParaMcp() {
  return FERRAMENTAS.map((f) => ({
    name: f.name,
    title: f.title,
    description: f.description,
    inputSchema: f.inputSchema,
    annotations: { title: f.title, ...ANOTACOES },
  }));
}

module.exports = {
  FERRAMENTAS,
  POR_NOME,
  listaParaMcp,
  ErroAmigavel,
  lerPeriodo,
  reais,
  ANOTACOES,
};
