// ============================================================
// AURA. — Painel da perfumaria (Perfumaria fase 6, 18/12/2026)
//
// Contrato: perfumaria-fase6-contrato.md. Mockup perfumaria.html, tela 6
// ("Como vai a perfumaria"). SEM migration: só leitura do que já existe.
//
// A BASE é o relatório de Produtos do Financeiro (services/relatorioProdutos.js),
// com agrupar=item, todas=1 e só ativos. Ele já traz: faturamento rateado pelo
// desconto da venda, troca e cancelada fora, custo da venda (senão o de hoje),
// custo da apresentação (515), ritmo e dias até acabar (a conta de Estoque ›
// O que vai faltar), dias sem vender e o compartilhado do grupo uma vez só.
// Por cima, consultas pequenas, todas por loja e com índice que já existe:
//   - kit (products.kit_modo, 517), tester (product_variants.nao_vende, 515)
//     e data de cadastro dos produtos do relatório;
//   - baixas com motivo Tester no período (stock_movements, índice
//     (company_id, created_at), reference_type 'baixa_lote');
//   - validades: os lotes com o acerto feito EM MEMÓRIA (lotes.acertarEmMemoria,
//     a mesma regra da fase 1), sem gravar nada: o GET não roda acertarLotes.
//     Só com o controle ligado;
//   - o que saiu por kit na hora (stock_movements com kit_product_id, 517): o
//     componente vendido só dentro de kit não tem sale_items, então entra na
//     última saída ("parado") e no ritmo ("vai faltar").
// O relatório é calculado SEM o teto de 5.000 linhas da exportação (uma
// perfumaria grande, por apresentação, ou o grupo somado passa dele).
// Coluna ou tabela que ainda não existe (42703/42P01) deixa o pedaço vazio.
//
// PREÇO: a Aura nunca sugere preço nem desconto. O painel só aponta fatos.
//
// CUSTO: quem não vê custo (podeVerCusto) recebe margem, lucro e valores a
// custo em null e marcas_margem vazia. O corte é feito aqui (montarPainel),
// não por nome de chave.
// ============================================================
'use strict';

const pool = require('../config/database');
const { relatorioProdutos, normalizarParametros } = require('./relatorioProdutos');
const { hojeBRT, projetar, diasDeVendaFuturos } = require('./ruptura');
const { SQL_DIAS } = require('./relatorioProdutos');
const lotes = require('./lotes');
const { hojeNoBrasil } = require('./modoDaLoja');
const { productVisibilityWhere } = require('../utils/companyGroup');

const TZ = 'America/Sao_Paulo';
const PERIODOS = ['mes', '30', '90', '365'];
const PERIODO_PADRAO = '90';
const PARADO_DIAS = 90;
const VAI_FALTAR_DIAS = 15;
const TOP_MARCAS = 4;
const TOP_VENDIDOS = 4;
const TOP_VAI_FALTAR = 3;
const TOP_KITS = 3;
const LISTA_PARADOS = 30;
const VALIDADE_DIAS = 60;
const HISTORICO_DIAS = 365;
// Baixa de lote com motivo Tester (services/lotes.js#darBaixa grava
// "Baixa de lote: Tester" e, com observação, " · <obs>").
const NOTA_TESTER = 'Baixa de lote: Tester%';

const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);
const r1 = (v) => Math.round(num(v) * 10) / 10;
const r2 = (v) => Math.round(num(v) * 100) / 100;
const r3 = (v) => Math.round(num(v) * 1000) / 1000;

const paraUTC = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d); };
const somaDias = (ymd, n) => new Date(paraUTC(ymd) + n * 86400000).toISOString().slice(0, 10);
const diasEntre = (de, ate) => Math.round((paraUTC(ate) - paraUTC(de)) / 86400000);

class ErroDoPainel extends Error {
  constructor(status, body) {
    super(body && body.error);
    this.status = status;
    this.body = body;
  }
}

/** 'mes' | '30' | '90' | '365' → { chave, de, ate, dias }. Inválido: 400. */
function lerPeriodo(raw, hoje = hojeBRT()) {
  const chave = raw === undefined || raw === null || raw === '' ? PERIODO_PADRAO : String(raw);
  if (!PERIODOS.includes(chave)) {
    throw new ErroDoPainel(400, { error: 'Período inválido. Use: mes, 30, 90 ou 365.', code: 'PAINEL_PARAMETRO' });
  }
  const de = chave === 'mes' ? `${hoje.slice(0, 8)}01` : somaDias(hoje, -(Number(chave) - 1));
  return { chave, de, ate: hoje, dias: diasEntre(de, hoje) + 1 };
}

/**
 * O painel vale para a loja? Frente perfumaria, ou a equipe da Aura ligou o
 * módulo por empresa (module_overrides.painel_perfumaria = true).
 */
function painelNaFrente(segment, overrides) {
  const o = overrides && typeof overrides === 'object' ? overrides : {};
  if (o.painel_perfumaria === false) return false;
  return segment === 'perfumaria' || o.painel_perfumaria === true;
}

// ── montagem (pura) ─────────────────────────────────────────────

const chaveDaMarca = (m) => (m ? String(m).trim().toLocaleLowerCase('pt-BR') : '');

const chaveDaLinha = (pid, vid) => (vid ? `v:${String(vid).toLowerCase()}` : `p:${String(pid).toLowerCase()}`);

/**
 * O que saiu por kit na hora entra na última saída e no ritmo da linha
 * (devolve cópias). Pura.
 *
 * @param {object[]} linhas
 * @param {Map<string, {quantidade:number, ultima:string|null}>} saidaPorKit
 *   chave "v:<variant_id>" ou "p:<product_id>"; quantidade = líquida no período
 * @param {{ porLoja: Map<string,string[]>, todos: string[] }} dias  dias com venda no período
 */
function aplicarSaidaPorKit(linhas, saidaPorKit, dias, hoje) {
  if (!saidaPorKit || !saidaPorKit.size) return linhas || [];
  const porLoja = (dias && dias.porLoja) || new Map();
  const todos = (dias && dias.todos) || [];
  return (linhas || []).map((l) => {
    const s = saidaPorKit.get(chaveDaLinha(l.product_id, l.variant_id));
    if (!s) return l;
    const out = { ...l, _saida_kit: num(s.quantidade) };
    if (s.ultima) {
      const d = Math.max(0, diasEntre(s.ultima, hoje));
      out.dias_sem_vender = l.dias_sem_vender === null || l.dias_sem_vender === undefined ? d : Math.min(num(l.dias_sem_vender), d);
    }
    if (out._saida_kit > 0 && num(l.estoque) > 0) {
      const lojaId = l.loja && l.loja.company_id ? String(l.loja.company_id).toLowerCase() : '';
      const abertos = (!l.compartilhado && porLoja.get(lojaId)) || todos;
      // A saída direta no período, como o relatório a mediu (ritmo × dias abertos).
      const direto = Math.max(num(l.vendidos), num(l.media_diaria) * abertos.length);
      const p = projetar({
        estoque: num(l.estoque), unidades: direto + out._saida_kit, diasAbertos: abertos,
        futuros: diasDeVendaFuturos(abertos, hoje), hoje, ate: hoje,
      });
      if (p) {
        out.media_diaria = p.ritmo_diario;
        out.dias_ate_acabar = p.dias_ate_acabar;
      }
    }
    return out;
  });
}

/** Unidades e valor a custo de um balde (validade, testers). Pura. */
function balde(b, podeVerCusto) {
  const unidades = r3(b && b.unidades);
  if (!podeVerCusto) return { unidades, valor_custo: null, sem_custo: null };
  const semCusto = r3(b && b.sem_custo);
  // Tudo sem custo: não é R$ 0, é "sem custo".
  const valor = unidades > 0 && semCusto >= unidades ? null : r2(b && b.valor_custo);
  return { unidades, valor_custo: valor, sem_custo: semCusto };
}

/**
 * Junta as linhas do relatório de Produtos (agrupar=item) e os extras nos
 * seis painéis. Pura: os testes chamam direto.
 *
 * @param {object[]} linhas  relatorio.linhas (relatorioProdutos, agrupar=item)
 * @param {object} extras
 *   kits: Set<product_id>; testers: Set<variant_id>;
 *   cadastro: Map<product_id, 'YYYY-MM-DD'>;
 *   testersAbertos: { unidades, valor_custo, sem_custo };
 *   validade: { controle, vencidos: { unidades, valor_custo }, ate_60: {…} } | null
 * @param {{ hoje: string, podeVerCusto: boolean, grupo?: boolean }} opts
 */
function montarPainel(linhas, extras = {}, { hoje, podeVerCusto, grupo = false }) {
  const kits = extras.kits || new Set();
  const testers = extras.testers || new Set();
  const cadastro = extras.cadastro || new Map();
  const ehKit = (l) => kits.has(String(l.product_id));
  const ehTester = (l) => !!l.variant_id && testers.has(String(l.variant_id));
  const custoOk = (v) => (podeVerCusto ? v : null);

  const todas = aplicarSaidaPorKit(linhas, extras.saidaPorKit, extras.diasAbertos, hoje);
  const mercadoria = todas.filter((l) => !ehKit(l) && !ehTester(l));
  const doKit = todas.filter(ehKit);

  // 1 e 2 · marcas
  const marcas = new Map();
  let fatTotal = 0;
  for (const l of mercadoria) {
    const fat = num(l.faturamento);
    if (!(fat > 0)) continue;
    fatTotal += fat;
    const k = chaveDaMarca(l.marca);
    if (!marcas.has(k)) marcas.set(k, { marca: l.marca ? String(l.marca).trim() : null, fat: 0, fatComCusto: 0, lucro: 0 });
    const m = marcas.get(k);
    m.fat += fat;
    if (l.tem_custo && l.lucro !== null && l.lucro !== undefined) {
      m.fatComCusto += fat;
      m.lucro += num(l.lucro);
    }
  }
  const comMarca = [...marcas.values()].filter((m) => m.marca).sort((a, b) => b.fat - a.fat || a.marca.localeCompare(b.marca, 'pt-BR'));
  const parte = (v) => (fatTotal > 0 ? r1((v / fatTotal) * 100) : 0);
  const marcasVendas = comMarca.slice(0, TOP_MARCAS).map((m) => ({ marca: m.marca, faturamento: r2(m.fat), parte: parte(m.fat) }));
  const outras = comMarca.slice(TOP_MARCAS).reduce((s, m) => s + m.fat, 0);
  if (outras > 0) marcasVendas.push({ marca: null, outras: true, faturamento: r2(outras), parte: parte(outras) });
  const semMarca = marcas.get('');
  if (semMarca && semMarca.fat > 0) marcasVendas.push({ marca: null, faturamento: r2(semMarca.fat), parte: parte(semMarca.fat) });

  const marcasMargem = !podeVerCusto ? [] : comMarca
    .filter((m) => m.fatComCusto > 0)
    .map((m) => ({ marca: m.marca, margem: r1((m.lucro / m.fatComCusto) * 100), faturamento: r2(m.fat) }))
    .sort((a, b) => b.margem - a.margem || b.faturamento - a.faturamento)
    .slice(0, TOP_MARCAS);

  // 3 · mais vendidos e vai faltar
  const maisVendidos = mercadoria
    .filter((l) => num(l.vendidos) > 0)
    .sort((a, b) => num(b.vendidos) - num(a.vendidos) || num(b.faturamento) - num(a.faturamento)
      || String(a.nome_exibicao).localeCompare(String(b.nome_exibicao), 'pt-BR'))
    .slice(0, TOP_VENDIDOS)
    .map((l) => ({ nome: l.nome_exibicao, vendidos: r3(l.vendidos), faturamento: r2(l.faturamento), ...(grupo && l.loja ? { loja: l.loja.nome } : {}) }));

  const vaiFaltar = mercadoria
    .filter((l) => num(l.estoque) > 0 && num(l.vendidos) + num(l._saida_kit) > 0 && l.dias_ate_acabar !== null && l.dias_ate_acabar !== undefined
      && num(l.dias_ate_acabar) <= VAI_FALTAR_DIAS)
    .sort((a, b) => num(a.dias_ate_acabar) - num(b.dias_ate_acabar) || num(b.media_diaria) - num(a.media_diaria))
    .slice(0, TOP_VAI_FALTAR)
    .map((l) => ({ nome: l.nome_exibicao, dias: Math.max(0, Math.round(num(l.dias_ate_acabar))), estoque: r3(l.estoque), ...(grupo && l.loja ? { loja: l.loja.nome } : {}) }));

  // 4 · parados há mais de 90 dias (a janela não depende do período)
  const parado = (l) => {
    if (!(num(l.estoque) > 0)) return false;
    if (l.dias_sem_vender !== null && l.dias_sem_vender !== undefined) return num(l.dias_sem_vender) >= PARADO_DIAS;
    // Sem venda em 1 ano (ou nunca): parado se foi cadastrado há 90 dias ou mais.
    const cad = cadastro.get(String(l.product_id));
    return !cad || diasEntre(cad, hoje) >= PARADO_DIAS;
  };
  const paradas = mercadoria.filter(parado);
  const produtosParados = new Set(paradas.map((l) => String(l.product_id)));
  const valorParado = paradas.reduce((s, l) => s + (l.tem_custo ? num(l.valor_parado) : 0), 0);
  const parado_ha = (l) => (l.dias_sem_vender === null || l.dias_sem_vender === undefined ? Infinity : num(l.dias_sem_vender));
  // Quem não vê custo não recebe a lista na ordem do valor a custo.
  const listaParados = paradas
    .slice()
    .sort((a, b) => (podeVerCusto ? num(b.valor_parado) - num(a.valor_parado) : 0)
      || (parado_ha(b) === parado_ha(a) ? 0 : (parado_ha(b) > parado_ha(a) ? 1 : -1))
      || String(a.nome_exibicao).localeCompare(String(b.nome_exibicao), 'pt-BR'))
    .slice(0, LISTA_PARADOS)
    .map((l) => ({
      nome: l.nome_exibicao,
      estoque: r3(l.estoque),
      dias_sem_vender: l.dias_sem_vender === null || l.dias_sem_vender === undefined ? null : num(l.dias_sem_vender),
      valor_custo: custoOk(l.tem_custo ? r2(l.valor_parado) : null),
      ...(grupo && l.loja ? { loja: l.loja.nome } : {}),
    }));

  // 6 · kits
  let kitsVendidos = 0;
  let kitsFat = 0;
  let kitsFatComCusto = 0;
  let kitsLucro = 0;
  for (const l of doKit) {
    kitsVendidos += num(l.vendidos);
    kitsFat += num(l.faturamento);
    if (l.tem_custo && l.lucro !== null && l.lucro !== undefined) {
      kitsFatComCusto += num(l.faturamento);
      kitsLucro += num(l.lucro);
    }
  }
  const topKits = doKit
    .filter((l) => num(l.vendidos) > 0)
    .sort((a, b) => num(b.vendidos) - num(a.vendidos) || num(b.faturamento) - num(a.faturamento))
    .slice(0, TOP_KITS)
    .map((l) => ({ nome: l.nome_exibicao, vendidos: r3(l.vendidos), faturamento: r2(l.faturamento) }));

  const ta = extras.testersAbertos || { unidades: 0, valor_custo: 0 };
  const val = extras.validade || null;

  return {
    pode_ver_custo: !!podeVerCusto,
    marcas_vendas: marcasVendas,
    marcas_margem: marcasMargem,
    mais_vendidos: maisVendidos,
    vai_faltar: vaiFaltar,
    parados: {
      dias: PARADO_DIAS,
      produtos: produtosParados.size,
      itens: paradas.length,
      valor_custo: custoOk(r2(valorParado)),
      sem_custo: custoOk(paradas.filter((l) => !l.tem_custo).length),
      lista: listaParados,
    },
    validade: {
      controle: !!(val && val.controle),
      vencidos: balde(val && val.vencidos, podeVerCusto),
      ate_60: balde(val && val.ate_60, podeVerCusto),
    },
    testers: balde(ta, podeVerCusto),
    kits: {
      vendidos: r3(kitsVendidos),
      faturamento: r2(kitsFat),
      margem: podeVerCusto && kitsFatComCusto > 0 ? r1((kitsLucro / kitsFatComCusto) * 100) : null,
      top: topKits,
    },
  };
}

/**
 * Validade em reais, SEM gravar: os lotes de cada produto/apresentação
 * passam pelo acerto em memória (lotes.acertarEmMemoria, a regra da fase 1)
 * e cada um cai em vencido ou até 60 dias (cumulativo com os de 30, como o
 * cartão "Vencem em 60 dias"). Lote de item sem custo conta em `sem_custo`
 * (unidades), nunca como R$ 0. Pura.
 *
 * @param {object[]} rows  { product_id, variant_id, id, lote, validade, quantidade, criado_em, saldo, custo }
 */
function somarValidade(rows, hoje) {
  const out = {
    vencidos: { unidades: 0, valor_custo: 0, sem_custo: 0 },
    ate_60: { unidades: 0, valor_custo: 0, sem_custo: 0 },
  };
  const grupos = new Map();
  for (const r of rows || []) {
    const k = chaveDaLinha(r.product_id, r.variant_id);
    if (!grupos.has(k)) grupos.set(k, { saldo: r.saldo, custo: r.custo, lotes: [] });
    grupos.get(k).lotes.push(r);
  }
  for (const g of grupos.values()) {
    const { lotes: acertados } = lotes.acertarEmMemoria(g.saldo, g.lotes);
    const custo = g.custo === null || g.custo === undefined ? null : num(g.custo);
    for (const l of acertados) {
      const q = num(l.quantidade);
      if (!(q > 0)) continue;
      const sit = lotes.situacao(l.validade, hoje);
      const alvo = sit === 'vencido' ? out.vencidos : (sit === 'ate_30' || sit === 'ate_60') ? out.ate_60 : null;
      if (!alvo) continue;
      alvo.unidades = r3(alvo.unidades + q);
      if (custo !== null && custo > 0) alvo.valor_custo += q * custo;
      else alvo.sem_custo = r3(alvo.sem_custo + q);
    }
  }
  return out;
}

// ── banco ───────────────────────────────────────────────────────

const falhaDeSchema = (e) => e && (e.code === '42703' || e.code === '42P01');

async function lerExtrasDosProdutos(db, productIds) {
  const ids = [...new Set((productIds || []).map(String))];
  const kits = new Set();
  const testers = new Set();
  const cadastro = new Map();
  if (!ids.length) return { kits, testers, cadastro };
  try {
    const { rows } = await db.query(
      `SELECT p.id, p.kit_modo, to_char((p.created_at AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS cadastrado
         FROM products p WHERE p.id = ANY($1::uuid[])`,
      [ids]
    );
    for (const r of rows) {
      if (r.kit_modo) kits.add(String(r.id));
      if (r.cadastrado) cadastro.set(String(r.id), r.cadastrado);
    }
  } catch (e) {
    if (!falhaDeSchema(e)) throw e;
    // 517 pendente: sem kit; a data de cadastro vem sem a coluna nova.
    const { rows } = await db.query(
      `SELECT p.id, to_char((p.created_at AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS cadastrado
         FROM products p WHERE p.id = ANY($1::uuid[])`,
      [ids]
    );
    for (const r of rows) if (r.cadastrado) cadastro.set(String(r.id), r.cadastrado);
  }
  try {
    const { rows } = await db.query(
      'SELECT v.id FROM product_variants v WHERE v.product_id = ANY($1::uuid[]) AND v.nao_vende = true',
      [ids]
    );
    for (const r of rows) testers.add(String(r.id));
  } catch (e) {
    if (!falhaDeSchema(e)) throw e;
  }
  return { kits, testers, cadastro };
}

async function lerTestersAbertos(db, { lojas, de, ate }) {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(m.quantity::numeric), 0) AS unidades,
            COALESCE(SUM(m.quantity::numeric * m.unit_cost::numeric) FILTER (WHERE COALESCE(m.unit_cost, 0) > 0), 0) AS valor,
            COALESCE(SUM(m.quantity::numeric) FILTER (WHERE COALESCE(m.unit_cost, 0) <= 0), 0) AS sem_custo
       FROM stock_movements m
      WHERE m.company_id = ANY($1::uuid[])
        AND m.created_at >= ($2::date::timestamp AT TIME ZONE '${TZ}')
        AND m.created_at <  (($3::date + 1)::timestamp AT TIME ZONE '${TZ}')
        AND m.reference_type = 'baixa_lote'
        AND m.notes LIKE $4`,
    [lojas, de, ate, NOTA_TESTER]
  ).catch((e) => { if (falhaDeSchema(e)) return { rows: [] }; throw e; });
  const r = rows[0] || {};
  return { unidades: num(r.unidades), valor_custo: num(r.valor), sem_custo: num(r.sem_custo) };
}

// Lotes (com saldo e custo) dos produtos/apresentações que têm lote com
// validade até hoje + 60. Só leitura: o acerto é feito em memória.
const SQL_LOTES_DA_VALIDADE = (onde) => `
  SELECT sl.id, sl.product_id, sl.variant_id, sl.lote,
         to_char(sl.validade, 'YYYY-MM-DD') AS validade, sl.quantidade, sl.criado_em,
         CASE WHEN sl.variant_id IS NULL THEN p.stock_qty ELSE v.stock_qty END AS saldo,
         COALESCE(NULLIF(v.cost_override, 0), NULLIF(p.weighted_avg_cost, 0), NULLIF(p.cost_price, 0)) AS custo
    FROM stock_lots sl
    JOIN products p ON p.id = sl.product_id
    LEFT JOIN product_variants v ON v.id = sl.variant_id
   WHERE sl.quantidade > 0
     AND p.is_active = true
     AND (sl.variant_id IS NULL OR v.is_active = true)
     AND ${onde}
     AND EXISTS (
       SELECT 1 FROM stock_lots e
        WHERE e.product_id = sl.product_id
          AND e.variant_id IS NOT DISTINCT FROM sl.variant_id
          AND e.quantidade > 0
          AND e.validade IS NOT NULL
          AND e.validade <= $2::date)`;

async function lerValidade(db, { lojas, companyId, grupo, hoje = hojeNoBrasil() }) {
  // Controle de lote de cada loja (lotes.lerConfig).
  const { rows: cfgs } = await db.query(
    'SELECT id, pdv_settings, segment FROM companies WHERE id = ANY($1::uuid[])',
    [lojas]
  );
  const ligadas = cfgs.filter((c) => lotes.lerConfig(c.pdv_settings, c.segment).controle).map((c) => c.id);
  if (!ligadas.length) return null;
  const limite = lotes.somarDias(hoje, VALIDADE_DIAS);
  let rows;
  try {
    ({ rows } = grupo
      ? await db.query(SQL_LOTES_DA_VALIDADE('sl.company_id = ANY($1::uuid[])'), [ligadas, limite])
      : await db.query(SQL_LOTES_DA_VALIDADE(productVisibilityWhere('$1', 'p.')), [companyId, limite]));
  } catch (e) {
    if (falhaDeSchema(e)) return null;
    throw e;
  }
  return { controle: true, ...somarValidade(rows, hoje) };
}

/**
 * O que saiu dos produtos do relatório por kit na hora (stock_movements com
 * kit_product_id; montar/desmontar kit pronto fora): líquido no período
 * (saída − volta) e a última saída em 1 ano. Chave "v:"/"p:".
 */
async function lerSaidaPorKit(db, { productIds, de, ate, hoje }) {
  const ids = [...new Set((productIds || []).map(String))];
  const mapa = new Map();
  if (!ids.length) return mapa;
  const inicio = [de, somaDias(hoje, -HISTORICO_DIAS)].sort()[0];
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT m.product_id, m.variant_id,
              COALESCE(SUM(CASE WHEN m.type = 'out' THEN m.quantity::numeric ELSE -m.quantity::numeric END)
                FILTER (WHERE m.created_at >= ($2::date::timestamp AT TIME ZONE '${TZ}')), 0) AS quantidade,
              to_char((MAX(m.created_at) FILTER (WHERE m.type = 'out') AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS ultima
         FROM stock_movements m
        WHERE m.product_id = ANY($1::uuid[])
          AND m.kit_product_id IS NOT NULL
          AND m.type IN ('out', 'in')
          AND COALESCE(m.reference_type, '') NOT IN ('kit_montagem', 'kit_desmontagem')
          AND m.created_at >= ($4::date::timestamp AT TIME ZONE '${TZ}')
          AND m.created_at <  (($3::date + 1)::timestamp AT TIME ZONE '${TZ}')
        GROUP BY m.product_id, m.variant_id`,
      [ids, de, ate, inicio]
    ));
  } catch (e) {
    if (falhaDeSchema(e)) return mapa;
    throw e;
  }
  for (const r of rows) {
    mapa.set(chaveDaLinha(r.product_id, r.variant_id), { quantidade: Math.max(0, num(r.quantidade)), ultima: r.ultima || null });
  }
  return mapa;
}

/** Dias com venda no período, por loja e de todas (a base do ritmo, como no relatório). */
async function lerDiasAbertos(db, { empresas, de, ate }) {
  const { rows } = await db.query(SQL_DIAS, [empresas, de, ate]);
  const porLoja = new Map();
  const todos = new Set();
  for (const r of rows) {
    const k = String(r.company_id).toLowerCase();
    if (!porLoja.has(k)) porLoja.set(k, new Set());
    porLoja.get(k).add(r.dia);
    todos.add(r.dia);
  }
  return {
    porLoja: new Map([...porLoja].map(([k, v]) => [k, [...v].sort()])),
    todos: [...todos].sort(),
  };
}

/**
 * O painel da loja (ou do grupo, com mais de uma loja em `lojas`).
 * @param {object} p
 * @param {string} p.companyId     loja de :id
 * @param {string[]} p.lojas       lojas do escopo (inclui companyId)
 * @param {object} p.periodo       saída de lerPeriodo
 * @param {boolean} p.podeVerCusto
 */
async function montarDoBanco({ companyId, lojas, periodo, podeVerCusto, db = pool, hoje = hojeBRT() }) {
  const empresas = [...new Set([companyId, ...(lojas || [])].map(String))];
  const grupo = empresas.length > 1;
  const normalizados = normalizarParametros(
    { agrupar: 'item', todas: '1', so_ativos: '1', de: periodo.de, ate: periodo.ate },
    { hoje, podeVerCusto: true }
  );
  // Sem o teto de 5.000 linhas da exportação: o painel soma tudo.
  const parametros = { ...normalizados, todas: false, offset: 0, limit: Number.MAX_SAFE_INTEGER };
  // O custo é cortado em montarPainel (o relatório vem completo).
  const [relatorio, testersAbertos, validade] = await Promise.all([
    relatorioProdutos({ companyId, companyIds: empresas, parametros, db }),
    lerTestersAbertos(db, { lojas: empresas, de: periodo.de, ate: periodo.ate }),
    lerValidade(db, { lojas: empresas, companyId, grupo }),
  ]);
  const pids = relatorio.linhas.map((l) => l.product_id);
  const [extras, saidaPorKit] = await Promise.all([
    lerExtrasDosProdutos(db, pids),
    lerSaidaPorKit(db, { productIds: pids, de: periodo.de, ate: periodo.ate, hoje }),
  ]);
  const diasAbertos = saidaPorKit.size ? await lerDiasAbertos(db, { empresas, de: periodo.de, ate: periodo.ate }) : null;
  const painel = montarPainel(relatorio.linhas, { ...extras, testersAbertos, validade, saidaPorKit, diasAbertos }, { hoje, podeVerCusto, grupo });
  return {
    periodo: { chave: periodo.chave, de: periodo.de, ate: periodo.ate, dias: periodo.dias },
    escopo: grupo ? 'grupo' : 'loja',
    ...painel,
  };
}

module.exports = {
  PERIODOS,
  PARADO_DIAS,
  VAI_FALTAR_DIAS,
  ErroDoPainel,
  lerPeriodo,
  painelNaFrente,
  montarPainel,
  aplicarSaidaPorKit,
  somarValidade,
  montarDoBanco,
};
