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
//   - validades: lotes.listarDaLoja / listarDoGrupo (acertam os lotes, como a
//     tela Validades) e o custo de cada item. Só com o controle ligado.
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
const { hojeBRT } = require('./ruptura');
const lotes = require('./lotes');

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

  const mercadoria = (linhas || []).filter((l) => !ehKit(l) && !ehTester(l));
  const doKit = (linhas || []).filter(ehKit);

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
    .filter((l) => num(l.estoque) > 0 && num(l.vendidos) > 0 && l.dias_ate_acabar !== null && l.dias_ate_acabar !== undefined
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
  const listaParados = paradas
    .slice()
    .sort((a, b) => num(b.valor_parado) - num(a.valor_parado)
      || (b.dias_sem_vender === null ? Infinity : num(b.dias_sem_vender)) - (a.dias_sem_vender === null ? Infinity : num(a.dias_sem_vender))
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
      sem_custo: paradas.filter((l) => !l.tem_custo).length,
      lista: listaParados,
    },
    validade: val
      ? {
        controle: !!val.controle,
        vencidos: { unidades: r3(val.vencidos && val.vencidos.unidades), valor_custo: custoOk(r2(val.vencidos && val.vencidos.valor_custo)) },
        ate_60: { unidades: r3(val.ate_60 && val.ate_60.unidades), valor_custo: custoOk(r2(val.ate_60 && val.ate_60.valor_custo)) },
      }
      : { controle: false, vencidos: { unidades: 0, valor_custo: custoOk(0) }, ate_60: { unidades: 0, valor_custo: custoOk(0) } },
    testers: { unidades: r3(ta.unidades), valor_custo: custoOk(r2(ta.valor_custo)) },
    kits: {
      vendidos: r3(kitsVendidos),
      faturamento: r2(kitsFat),
      margem: podeVerCusto && kitsFatComCusto > 0 ? r1((kitsLucro / kitsFatComCusto) * 100) : null,
      top: topKits,
    },
  };
}

/**
 * Lotes da lista de Validades → unidades e valor a custo, vencidos e até 60
 * dias (cumulativo, como o cartão "Vencem em 60 dias"). `custos`: Map de
 * "product_id:variant_id" → custo unitário (null sem custo). Pura.
 */
function somarValidade(lotesDaLista, custos) {
  const out = { vencidos: { unidades: 0, valor_custo: 0 }, ate_60: { unidades: 0, valor_custo: 0 } };
  for (const l of lotesDaLista || []) {
    const q = num(l.quantidade);
    const c = custos.get(`${String(l.product_id).toLowerCase()}:${l.variant_id ? String(l.variant_id).toLowerCase() : ''}`);
    const alvo = l.situacao === 'vencido' ? out.vencidos : (l.situacao === 'ate_30' || l.situacao === 'ate_60') ? out.ate_60 : null;
    if (!alvo) continue;
    alvo.unidades += q;
    if (c !== null && c !== undefined) alvo.valor_custo += q * num(c);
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
            COALESCE(SUM(m.quantity::numeric * m.unit_cost::numeric) FILTER (WHERE m.unit_cost IS NOT NULL), 0) AS valor
       FROM stock_movements m
      WHERE m.company_id = ANY($1::uuid[])
        AND m.created_at >= ($2::date::timestamp AT TIME ZONE '${TZ}')
        AND m.created_at <  (($3::date + 1)::timestamp AT TIME ZONE '${TZ}')
        AND m.reference_type = 'baixa_lote'
        AND m.notes LIKE $4`,
    [lojas, de, ate, NOTA_TESTER]
  ).catch((e) => { if (falhaDeSchema(e)) return { rows: [] }; throw e; });
  const r = rows[0] || {};
  return { unidades: num(r.unidades), valor_custo: num(r.valor) };
}

async function lerValidade(db, { lojas, companyId, grupo }) {
  // Controle de lote de cada loja (lotes.lerConfig).
  const { rows: cfgs } = await db.query(
    'SELECT id, pdv_settings, segment, COALESCE(trade_name, legal_name) AS nome FROM companies WHERE id = ANY($1::uuid[])',
    [lojas]
  );
  const ligadas = cfgs.filter((c) => lotes.lerConfig(c.pdv_settings, c.segment).controle);
  if (!ligadas.length) return null;
  let lista;
  try {
    const res = grupo
      ? await lotes.listarDoGrupo(db, { lojas: ligadas.map((c) => ({ id: c.id, nome: c.nome })), dias: VALIDADE_DIAS })
      : await lotes.listarDaLoja(db, { companyId, dias: VALIDADE_DIAS });
    lista = res.lotes;
  } catch (e) {
    if (falhaDeSchema(e)) return null;
    throw e;
  }
  const pids = [...new Set(lista.map((l) => String(l.product_id)))];
  const custos = new Map();
  if (pids.length) {
    const { rows } = await db.query(
      `SELECT p.id AS product_id, v.id AS variant_id,
              COALESCE(NULLIF(v.cost_override, 0), NULLIF(p.weighted_avg_cost, 0), NULLIF(p.cost_price, 0)) AS custo
         FROM products p
         LEFT JOIN product_variants v ON v.product_id = p.id
        WHERE p.id = ANY($1::uuid[])
        UNION ALL
       SELECT p.id, NULL, COALESCE(NULLIF(p.weighted_avg_cost, 0), NULLIF(p.cost_price, 0))
         FROM products p WHERE p.id = ANY($1::uuid[])`,
      [pids]
    );
    for (const r of rows) {
      custos.set(`${String(r.product_id).toLowerCase()}:${r.variant_id ? String(r.variant_id).toLowerCase() : ''}`,
        r.custo === null || r.custo === undefined ? null : Number(r.custo));
    }
  }
  return { controle: true, ...somarValidade(lista, custos) };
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
  const parametros = normalizarParametros(
    { agrupar: 'item', todas: '1', so_ativos: '1', de: periodo.de, ate: periodo.ate },
    { hoje, podeVerCusto: true }
  );
  // O custo é cortado em montarPainel (o relatório vem completo).
  const [relatorio, testersAbertos, validade] = await Promise.all([
    relatorioProdutos({ companyId, companyIds: empresas, parametros, db }),
    lerTestersAbertos(db, { lojas: empresas, de: periodo.de, ate: periodo.ate }),
    lerValidade(db, { lojas: empresas, companyId, grupo }),
  ]);
  const extras = await lerExtrasDosProdutos(db, relatorio.linhas.map((l) => l.product_id));
  const painel = montarPainel(relatorio.linhas, { ...extras, testersAbertos, validade }, { hoje, podeVerCusto, grupo });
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
  somarValidade,
  montarDoBanco,
};
