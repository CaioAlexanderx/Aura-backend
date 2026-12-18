// ============================================================
// AURA. — Lotes e validade (Perfumaria fase 1, migration 516, 18/12/2026)
//
// Vale para qualquer frente: liga em pdv_settings.lote_validade e vem ligado
// sozinho so na frente perfumaria (lerConfig).
//
// O LOTE E UM DETALHE DO ESTOQUE, NUNCA OUTRA FONTE DE SALDO. O saldo
// continua em products.stock_qty (produto sem grade) e
// product_variants.stock_qty (apresentacao). A soma dos lotes nunca passa
// do saldo.
//   "Sem lote" = max(saldo, 0) - soma dos lotes: o estoque que entrou antes
//   do controle, ou sem lote.
//
// ORDEM DE SAIDA (ordemDeSaida):
//   1. primeiro o "sem lote" (entrou antes do controle);
//   2. depois os lotes pela validade mais proxima (sem validade por ultimo)
//      e, no empate, o que entrou primeiro.
//   Os vencidos tem a validade mais antiga: saem logo depois do "sem lote".
//
// ACERTO (acertarLotes): nao ha gatilho de estoque novo (regra da 502). A
// venda, a transferencia, a venda offline e os ajustes baixam o saldo e nao
// mexem no lote; quando a soma dos lotes passa do saldo, o acerto tira o
// excesso dos lotes na ordem de saida. Roda antes de toda leitura ou
// escrita de lote: a entrada com lote, a tela Validades, a lista do Caixa e
// a baixa. A checagem da trava na venda faz a MESMA conta em memoria
// (unidadesAntesDoVencido), sem gravar: a venda nao paga um UPDATE a mais.
// O acerto so diminui lote (LEAST): uma leitura atrasada nunca devolve
// quantidade a um lote.
//
// LIMITE CONHECIDO: o acerto parte do saldo atual. Se o saldo SOBE sem lote
// (entrada sem lote, devolucao, transferencia que chega, conferencia para
// cima) enquanto os lotes ainda nao foram acertados de uma baixa anterior,
// o lote fica com unidades que ja sairam. A entrada sem lote nao acerta de
// proposito (o contrato manda o caminho sem lote ficar igual, snapshot de
// __tests__/entradaDeMercadoria.banco.test.js). A tela e o Caixa acertam
// ao abrir, o que encurta a janela.
//
// VALIDADE: data (AAAA-MM-DD). "Vencido" = validade antes de hoje no
// horario de Brasilia. "Ate 30" = de hoje ate hoje + 30; "ate 60" = de hoje
// ate hoje + 60, cumulativo (inclui os de 30).
//
// Preco e sempre do lojista: nada aqui sugere preco nem desconto.
// ============================================================
'use strict';

const db = require('../config/database');
const { hojeNoBrasil } = require('./modoDaLoja');
const { productVisibilityWhere } = require('../utils/companyGroup');
const { rotuloDaVariante } = require('./nomeDaCor');

const LOTE_MAX = 40;
const DIAS_PADRAO = 60;
const DIAS_MAX = 60;
// 'tester' (parecer da Celia, 18/12): o frasco de venda aberto para provar.
const MOTIVOS = { vencido: 'Vencido', avariado: 'Avariado', tester: 'Tester', outro: 'Outro' };
const OBSERVACAO_MAX = 200;

const VENCIDO_CODE = 'PRODUTO_VENCIDO';

// ─── Contas puras ────────────────────────────────────────────

const r3 = (n) => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
const numero = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Data AAAA-MM-DD valida (de calendario). */
function ehDataValida(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  const dia = Number(m[3]);
  if (ano < 1900 || ano > 2200 || mes < 1 || mes > 12 || dia < 1) return false;
  const ultimo = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return dia <= ultimo;
}

/**
 * Validade do corpo. Aceita AAAA-MM-DD (o app converte MM/AAAA e
 * DD/MM/AAAA antes de mandar).
 *   { valor: 'AAAA-MM-DD' | null }  ou  { erro }
 * Ausente, null ou '' = sem validade.
 */
function parseValidade(v) {
  if (v === undefined || v === null) return { valor: null };
  if (typeof v !== 'string') return { erro: 'Validade inválida. Use o formato AAAA-MM-DD.' };
  const s = v.trim();
  if (!s) return { valor: null };
  if (!ehDataValida(s)) return { erro: `Validade inválida: "${s}". Use uma data que exista, no formato AAAA-MM-DD.` };
  return { valor: s };
}

/** Codigo do lote do corpo: texto sem espacos nas pontas, ate 40. */
function parseLote(v) {
  if (v === undefined || v === null) return { valor: null };
  if (typeof v !== 'string' && typeof v !== 'number') return { erro: 'Lote inválido.' };
  const s = String(v).trim();
  if (!s) return { valor: null };
  if (s.length > LOTE_MAX) return { erro: `O lote tem no máximo ${LOTE_MAX} caracteres.` };
  return { valor: s };
}

/**
 * Lote e validade de um item da entrada.
 *   null                       — nenhum dos dois (a entrada segue como sempre)
 *   { lote, validade }         — pelo menos um
 *   { erro }                   — valor invalido
 */
function lerLoteEValidade(obj) {
  const o = obj || {};
  const l = parseLote(o.lote);
  if (l.erro) return { erro: l.erro };
  const v = parseValidade(o.validade);
  if (v.erro) return { erro: v.erro };
  if (l.valor === null && v.valor === null) return null;
  return { lote: l.valor, validade: v.valor };
}

/** AAAA-MM-DD + n dias. */
function somarDias(data, n) {
  const d = new Date(`${data}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 'AAAA-MM-DD' -> 'DD/MM/AAAA'. */
function dataBr(data) {
  if (!data) return '';
  const [a, m, d] = String(data).slice(0, 10).split('-');
  return `${d}/${m}/${a}`;
}

const comoTexto = (v) => {
  if (v instanceof Date) return v.toISOString();
  return v === null || v === undefined ? '' : String(v);
};

/**
 * Lotes na ordem de saida: validade mais proxima primeiro (sem validade por
 * ultimo); no empate, o que entrou primeiro; depois o id (ordem estavel).
 * Nao muda a lista de entrada.
 */
function ordemDeSaida(lotes) {
  return (lotes || []).slice().sort((a, b) => {
    const va = a.validade || null;
    const vb = b.validade || null;
    if (va !== vb) {
      if (va === null) return 1;
      if (vb === null) return -1;
      return va < vb ? -1 : 1;
    }
    const ca = comoTexto(a.criado_em);
    const cb = comoTexto(b.criado_em);
    if (ca !== cb) return ca < cb ? -1 : 1;
    const ia = comoTexto(a.id);
    const ib = comoTexto(b.id);
    if (ia === ib) return 0;
    return ia < ib ? -1 : 1;
  });
}

/**
 * O acerto, em memoria. Devolve os lotes na ordem de saida com
 * `quantidade` ja acertada (e `antes`, a quantidade gravada) e o "sem lote".
 */
function acertarEmMemoria(saldo, lotes) {
  const base = Math.max(numero(saldo), 0);
  const ordem = ordemDeSaida(lotes).map((l) => ({ ...l, antes: numero(l.quantidade), quantidade: numero(l.quantidade) }));
  const soma = r3(ordem.reduce((s, l) => s + l.quantidade, 0));
  let excesso = r3(soma - base);
  for (const l of ordem) {
    if (excesso <= 0) break;
    const tira = Math.min(l.quantidade, excesso);
    l.quantidade = r3(l.quantidade - tira);
    excesso = r3(excesso - tira);
  }
  const somaDepois = r3(ordem.reduce((s, l) => s + l.quantidade, 0));
  return { lotes: ordem, semLote: r3(Math.max(base - somaDepois, 0)) };
}

/**
 * Para o Caixa e a trava: quantas unidades saem antes de chegar a um lote
 * vencido (o "sem lote" e o que vier antes do primeiro vencido na ordem de
 * saida), quantas estao vencidas e o primeiro lote vencido.
 *   { antes_do_vencido, vencidas, lote, validade }
 * Sem lote vencido com quantidade: vencidas 0, lote/validade null.
 */
function unidadesAntesDoVencido(saldo, lotes, hoje) {
  const { lotes: ordem, semLote } = acertarEmMemoria(saldo, lotes);
  let antes = semLote;
  let primeiro = null;
  let vencidas = 0;
  for (const l of ordem) {
    if (l.quantidade <= 0) continue;
    const vencido = !!l.validade && l.validade < hoje;
    if (vencido) {
      if (!primeiro) primeiro = l;
      vencidas = r3(vencidas + l.quantidade);
    } else if (!primeiro) {
      antes = r3(antes + l.quantidade);
    }
  }
  return {
    antes_do_vencido: antes,
    vencidas,
    lote: primeiro ? (primeiro.lote || null) : null,
    validade: primeiro ? primeiro.validade : null,
  };
}

/** 'vencido' | 'ate_30' | 'ate_60' | null (fora dos 60 dias ou sem validade). */
function situacao(validade, hoje) {
  if (!validade) return null;
  if (validade < hoje) return 'vencido';
  if (validade <= somarDias(hoje, 30)) return 'ate_30';
  if (validade <= somarDias(hoje, 60)) return 'ate_60';
  return null;
}

/**
 * Configuracao efetiva a partir de pdv_settings e da frente (segment).
 *   lote_validade ausente (ou nao boolean) = ligado so na perfumaria.
 *   vencido_no_caixa: 'trava' so quando gravado assim; senao 'avisa'.
 */
function lerConfig(pdvSettings, segment) {
  const s = pdvSettings && typeof pdvSettings === 'object' ? pdvSettings : {};
  const controle = typeof s.lote_validade === 'boolean' ? s.lote_validade : segment === 'perfumaria';
  const vencido = s.vencido_no_caixa === 'trava' ? 'trava' : 'avisa';
  return { controle, vencido_no_caixa: vencido };
}

/** Mensagem do 409 PRODUTO_VENCIDO. Sem codigo de lote, sem "lote X, ". */
function mensagemVencido({ lote, validade }) {
  const parte = lote ? `lote ${lote}, ` : '';
  return `Pelo controle de lotes, este produto está vencido (${parte}venceu em ${dataBr(validade)}). Tire do estoque em Validades.`;
}

function corpoVencido({ product_id, variant_id, lote, validade, antes_do_vencido, doKit = null }) {
  return {
    error: doKit ? mensagemVencidoDoKit({ lote, validade }, doKit) : mensagemVencido({ lote, validade }),
    code: VENCIDO_CODE,
    product_id: product_id || null,
    variant_id: variant_id || null,
    lote: lote || null,
    validade: validade || null,
    antes_do_vencido,
    ...(doKit ? { kit_product_id: doKit.id || null } : {}),
  };
}

/**
 * Kit montado na hora (517): o vencido e um componente. A frase diz qual
 * item do kit e qual kit, sem codigo de lote.
 */
function mensagemVencidoDoKit({ lote, validade }, doKit) {
  const parte = lote ? `lote ${lote}, ` : '';
  const kit = String(doKit.nome || '').trim();
  const rotulo = /^kit\b/i.test(kit) ? kit : `kit ${kit}`.trim();
  const item = doKit.componente ? `"${doKit.componente}"` : 'um item';
  return `Pelo controle de lotes, ${item} do ${rotulo} está vencido (${parte}venceu em ${dataBr(validade)}). Tire do estoque em Validades.`;
}

/** dias da query: inteiro de 1 a 60; fora disso, 60. */
function lerDias(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return DIAS_PADRAO;
  return Math.min(n, DIAS_MAX);
}

const chaveDe = (pid, vid) => `${String(pid).toLowerCase()}:${vid ? String(vid).toLowerCase() : ''}`;

// ─── Banco ───────────────────────────────────────────────────

/**
 * Acerta os lotes (ver o cabecalho). Filtros (pelo menos um):
 *   companyId   — lotes dos produtos que a loja enxerga (o proprio e o
 *                 compartilhado do grupo, productVisibilityWhere);
 *   donos       — lotes cuja dona (stock_lots.company_id) esta na lista;
 *   productIds  — lotes destes produtos.
 * Um comando so. Devolve quantos lotes mudaram.
 */
/**
 * Dos produtos dados, os que tem lote com quantidade (EXISTS pelo indice
 * parcial da 516). Vai pelo pool, fora da transacao de quem chama: a loja
 * que nao usa lote ganha uma leitura barata e nenhuma linha a mais no rastro
 * da transacao; sem a tabela (516 pendente) devolve [] sem abortar nada.
 * A linha do produto ja esta travada (FOR UPDATE) por quem chama, e lote
 * novo so nasce de entrada, que trava a mesma linha.
 */
async function produtosComLote(productIds) {
  const ids = [...new Set((productIds || []).filter(Boolean).map(String))];
  if (!ids.length) return [];
  try {
    const { rows } = await db.query(
      `SELECT p.id FROM unnest($1::uuid[]) AS p(id)
        WHERE EXISTS (SELECT 1 FROM stock_lots sl WHERE sl.product_id = p.id AND sl.quantidade > 0)`,
      [ids]
    );
    return rows.map((r) => String(r.id));
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) return [];
    throw e;
  }
}

async function acertarLotes(client, { companyId = null, donos = null, productIds = null } = {}) {
  const params = [];
  const filtros = [];
  if (companyId) {
    params.push(companyId);
    filtros.push(`sl.product_id IN (SELECT p2.id FROM products p2 WHERE ${productVisibilityWhere(`$${params.length}`, 'p2.')})`);
  }
  if (donos) {
    params.push(donos);
    filtros.push(`sl.company_id = ANY($${params.length}::uuid[])`);
  }
  if (productIds) {
    params.push(productIds);
    filtros.push(`sl.product_id = ANY($${params.length}::uuid[])`);
  }
  if (!filtros.length) throw new Error('acertarLotes precisa de um filtro');
  const { rowCount } = await client.query(
    `WITH l AS (
       SELECT sl.id, sl.quantidade,
              SUM(sl.quantidade) OVER (PARTITION BY sl.product_id, sl.variant_id) AS soma,
              COALESCE(SUM(sl.quantidade) OVER (
                PARTITION BY sl.product_id, sl.variant_id
                ORDER BY sl.validade ASC NULLS LAST, sl.criado_em, sl.id
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS antes,
              GREATEST(COALESCE(CASE WHEN sl.variant_id IS NULL THEN p.stock_qty ELSE v.stock_qty END, 0), 0) AS saldo
         FROM stock_lots sl
         JOIN products p ON p.id = sl.product_id
         LEFT JOIN product_variants v ON v.id = sl.variant_id
        WHERE sl.quantidade > 0 AND ${filtros.join(' AND ')}
     ), n AS (
       SELECT id, GREATEST(0, LEAST(quantidade, quantidade + antes - (soma - saldo))) AS nova
         FROM l
        WHERE soma > saldo
     )
     UPDATE stock_lots t
        SET quantidade = LEAST(t.quantidade, n.nova),
            zerado_em = CASE WHEN LEAST(t.quantidade, n.nova) = 0 THEN COALESCE(t.zerado_em, NOW()) ELSE t.zerado_em END
       FROM n
      WHERE t.id = n.id AND n.nova < t.quantidade`,
    params
  );
  return rowCount || 0;
}

/** pdv_settings e segment da loja, e a configuracao efetiva. */
async function configDaLoja(conn, companyId) {
  const { rows } = await conn.query(
    'SELECT pdv_settings, segment FROM companies WHERE id = $1',
    [companyId]
  );
  if (!rows.length) return null;
  return lerConfig(rows[0].pdv_settings, rows[0].segment);
}

/**
 * Cria os lotes de uma entrada (linhas ja validadas), dentro da transacao
 * de quem chama, DEPOIS do acerto dos produtos e da baixa no saldo.
 * @param lotes [{ company_id, product_id, variant_id, lote, validade, quantidade, stock_movement_id }]
 */
async function criarLotes(client, lotes) {
  if (!lotes || !lotes.length) return;
  const col = (k) => lotes.map((l) => (l[k] === undefined ? null : l[k]));
  await client.query(
    `INSERT INTO stock_lots
       (company_id, product_id, variant_id, lote, validade, quantidade, quantidade_entrada, stock_movement_id)
     SELECT u.company_id, u.product_id, u.variant_id, u.lote, u.validade, u.q, u.q, u.mov
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::date[], $6::numeric[], $7::uuid[])
            AS u(company_id, product_id, variant_id, lote, validade, q, mov)`,
    [col('company_id'), col('product_id'), col('variant_id'), col('lote'), col('validade'),
      col('quantidade'), col('stock_movement_id')]
  );
}

// Lotes com validade ate hoje + 60 (e os vencidos), de produto e
// apresentacao ativos. `onde` filtra pela loja ou pela lista de donas.
const SQL_LISTA = (onde) => `
  SELECT sl.id, sl.company_id, sl.product_id, sl.variant_id, sl.lote,
         to_char(sl.validade, 'YYYY-MM-DD') AS validade, sl.quantidade,
         p.name AS produto,
         v.color_name, v.sku_suffix,
         CASE WHEN sl.variant_id IS NULL THEN NULL ELSE (
           SELECT json_agg(json_build_object('attribute', pvv.attribute_name, 'value', pvv.value))
             FROM product_variant_values pvv WHERE pvv.variant_id = sl.variant_id
         ) END AS atributos
    FROM stock_lots sl
    JOIN products p ON p.id = sl.product_id
    LEFT JOIN product_variants v ON v.id = sl.variant_id
   WHERE sl.quantidade > 0
     AND sl.validade IS NOT NULL
     AND sl.validade <= $2::date
     AND p.is_active = true
     AND (sl.variant_id IS NULL OR v.is_active = true)
     AND ${onde}
   ORDER BY sl.validade ASC, p.name ASC, sl.criado_em ASC, sl.id ASC`;

// Testers: apresentacoes "Nao vende" com estoque, de produto ativo.
const SQL_TESTERS = (onde) => `
  SELECT COUNT(*)::int AS n
    FROM product_variants v
    JOIN products p ON p.id = v.product_id
   WHERE v.nao_vende = true AND v.is_active = true AND v.stock_qty > 0
     AND p.is_active = true
     AND ${onde}`;

function apresentacaoDe(r) {
  if (!r.variant_id) return null;
  return rotuloDaVariante({ color_name: r.color_name, sku_suffix: r.sku_suffix, attributes: r.atributos || [] }) || null;
}

function resumoVazio() {
  return {
    vencidos: { unidades: 0, lotes: 0 },
    ate_30: { unidades: 0, lotes: 0 },
    ate_60: { unidades: 0, lotes: 0 },
    testers: 0,
  };
}

function somarNoResumo(resumo, sit, q) {
  const add = (k) => {
    resumo[k].unidades = r3(resumo[k].unidades + q);
    resumo[k].lotes += 1;
  };
  if (sit === 'vencido') add('vencidos');
  if (sit === 'ate_30') { add('ate_30'); add('ate_60'); }
  if (sit === 'ate_60') add('ate_60');
}

function montarLista(rows, { hoje, dias, lojas = null }) {
  const limite = somarDias(hoje, dias);
  const resumo = resumoVazio();
  const lotes = [];
  for (const r of rows) {
    const q = numero(r.quantidade);
    const sit = situacao(r.validade, hoje);
    if (!sit) continue;
    somarNoResumo(resumo, sit, q);
    if (sit !== 'vencido' && r.validade > limite) continue;
    const item = {
      id: r.id,
      product_id: r.product_id,
      variant_id: r.variant_id || null,
      produto: r.produto,
      apresentacao: apresentacaoDe(r),
      lote: r.lote || null,
      validade: r.validade,
      quantidade: q,
      situacao: sit,
    };
    if (lojas) {
      const loja = lojas.get(String(r.company_id).toLowerCase());
      item.loja = { id: r.company_id, nome: loja ? loja.nome : null };
    }
    lotes.push(item);
  }
  return { resumo, lotes };
}

/**
 * Tela Validades de uma loja. Acerta os lotes que ela enxerga e devolve
 * { resumo, lotes } (sem controle/vencido_no_caixa: a rota poe).
 */
async function listarDaLoja(client, { companyId, dias = DIAS_PADRAO, hoje = hojeNoBrasil() }) {
  await acertarLotes(client, { companyId });
  const ate60 = somarDias(hoje, DIAS_MAX);
  const visivel = productVisibilityWhere('$1', 'p.');
  const [{ rows }, { rows: t }] = await Promise.all([
    client.query(SQL_LISTA(visivel), [companyId, ate60]),
    client.query(SQL_TESTERS(visivel), [companyId]),
  ]);
  const out = montarLista(rows, { hoje, dias });
  out.resumo.testers = t[0] ? Number(t[0].n) || 0 : 0;
  return out;
}

/**
 * Visao "Todas as lojas": lotes cuja dona esta em `lojas` ([{ id, nome }]),
 * cada um com a loja. O compartilhado do grupo e uma linha so: entra uma
 * vez, na loja dona.
 */
async function listarDoGrupo(client, { lojas, dias = DIAS_PADRAO, hoje = hojeNoBrasil() }) {
  const ids = lojas.map((l) => l.id);
  if (!ids.length) return { resumo: resumoVazio(), lotes: [] };
  await acertarLotes(client, { donos: ids });
  const ate60 = somarDias(hoje, DIAS_MAX);
  const [{ rows }, { rows: t }] = await Promise.all([
    client.query(SQL_LISTA('sl.company_id = ANY($1::uuid[])'), [ids, ate60]),
    client.query(SQL_TESTERS('p.company_id = ANY($1::uuid[])'), [ids]),
  ]);
  const mapa = new Map(lojas.map((l) => [String(l.id).toLowerCase(), l]));
  const out = montarLista(rows, { hoje, dias, lojas: mapa });
  out.resumo.testers = t[0] ? Number(t[0].n) || 0 : 0;
  return out;
}

// Lotes (com o saldo) dos produtos/apresentacoes que tem lote vencido com
// quantidade. Sem gravar: o acerto entra pela conta em memoria.
const SQL_COM_VENCIDO = (onde) => `
  SELECT sl.id, sl.product_id, sl.variant_id, sl.lote,
         to_char(sl.validade, 'YYYY-MM-DD') AS validade, sl.quantidade, sl.criado_em,
         CASE WHEN sl.variant_id IS NULL THEN p.stock_qty ELSE v.stock_qty END AS saldo
    FROM stock_lots sl
    JOIN products p ON p.id = sl.product_id
    LEFT JOIN product_variants v ON v.id = sl.variant_id
   WHERE sl.quantidade > 0
     AND ${onde}
     AND EXISTS (
       SELECT 1 FROM stock_lots e
        WHERE e.product_id = sl.product_id
          AND e.variant_id IS NOT DISTINCT FROM sl.variant_id
          AND e.quantidade > 0
          AND e.validade < $2::date)`;

function agruparPorChave(rows) {
  const grupos = new Map();
  for (const r of rows) {
    const k = chaveDe(r.product_id, r.variant_id);
    if (!grupos.has(k)) grupos.set(k, { product_id: r.product_id, variant_id: r.variant_id || null, saldo: r.saldo, lotes: [] });
    grupos.get(k).lotes.push(r);
  }
  return grupos;
}

/**
 * Lista do Caixa: produto/apresentacao com lote vencido com quantidade,
 * depois do acerto. [{ product_id, variant_id, antes_do_vencido, lote,
 * validade, vencidas }]
 */
async function itensDoCaixa(client, { companyId, hoje = hojeNoBrasil() }) {
  await acertarLotes(client, { companyId });
  const { rows } = await client.query(
    SQL_COM_VENCIDO(`p.is_active = true AND (sl.variant_id IS NULL OR v.is_active = true)
       AND sl.product_id IN (SELECT p2.id FROM products p2 WHERE ${productVisibilityWhere('$1', 'p2.')})`),
    [companyId, hoje]
  );
  const itens = [];
  for (const g of agruparPorChave(rows).values()) {
    const u = unidadesAntesDoVencido(g.saldo, g.lotes, hoje);
    if (u.vencidas <= 0) continue;
    itens.push({
      product_id: g.product_id,
      variant_id: g.variant_id,
      antes_do_vencido: u.antes_do_vencido,
      lote: u.lote,
      validade: u.validade,
      vencidas: u.vencidas,
    });
  }
  if (itens.length) itens.push(...(await kitsDoCaixa(client, itens)));
  return itens;
}

/**
 * 517: kit montado na hora com componente vencido. O Caixa avisa pelo
 * proprio kit (mesma chave do carrinho): `antes_do_vencido` = quantos kits
 * saem antes de algum componente chegar no lote vencido (o menor entre os
 * componentes vencidos). So consulta quando ja ha item vencido; sem a
 * tabela da 517, nada muda.
 */
async function kitsDoCaixa(client, vencidos) {
  const porChave = new Map(vencidos.map((i) => [chaveDe(i.product_id, i.variant_id), i]));
  let rows;
  try {
    ({ rows } = await client.query(
      `SELECT ki.kit_product_id, ki.product_id, ki.variant_id, ki.quantidade
         FROM product_kit_items ki
         JOIN products k ON k.id = ki.kit_product_id
        WHERE ki.product_id = ANY($1::uuid[])
          AND k.kit_modo = 'na_hora' AND k.is_active IS NOT FALSE`,
      [[...new Set(vencidos.map((i) => String(i.product_id)))]]
    ));
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return [];
    throw err;
  }
  const porKit = new Map();
  for (const r of rows || []) {
    const v = porChave.get(chaveDe(r.product_id, r.variant_id));
    const q = numero(r.quantidade);
    if (!v || !(q > 0)) continue;
    const kits = Math.max(0, Math.floor(numero(v.antes_do_vencido) / q + 1e-9));
    const atual = porKit.get(String(r.kit_product_id));
    if (!atual || kits < atual.antes_do_vencido) {
      porKit.set(String(r.kit_product_id), {
        product_id: String(r.kit_product_id),
        variant_id: null,
        antes_do_vencido: kits,
        lote: v.lote,
        validade: v.validade,
        vencidas: 1,
        kit: true,
      });
    }
  }
  return [...porKit.values()];
}

/**
 * O que a trava precisa saber, sem ir ao banco:
 *   'nao'      — nao trava (controle desligado ou modo 'avisa'): nenhuma consulta;
 *   'sim'      — trava ligada: consulta os lotes;
 *   'conferir' — falta saber (pdv_settings ou frente nao lidos): le
 *                companies antes de qualquer leitura de lote.
 * O modo 'trava' so existe gravado em pdv_settings; a loja que nunca
 * escolheu (o padrao, 'avisa') nunca paga consulta quando o pdv_settings ja
 * foi lido.
 */
function decisaoDaTrava(pdvSettings, segment) {
  if (!pdvSettings || typeof pdvSettings !== 'object') return 'conferir';
  if (pdvSettings.vencido_no_caixa !== 'trava') return 'nao';
  if (typeof pdvSettings.lote_validade === 'boolean') return pdvSettings.lote_validade ? 'sim' : 'nao';
  if (segment === undefined) return 'conferir';
  return segment === 'perfumaria' ? 'sim' : 'nao';
}

/**
 * Poe a marca `kit` (como a de services/kits.js) nas linhas sem variante que
 * sao kit montado na hora. Sem a tabela da 517, devolve as linhas como vieram.
 */
async function marcarKitsNaHora(client, itens) {
  const lista = (itens || []).filter((it) => it && it.product_id && !it.variant_id && !it.kit);
  if (!lista.length) return itens;
  let rows;
  try {
    ({ rows } = await client.query(
      `SELECT ki.kit_product_id, k.name AS kit_nome, ki.product_id, ki.variant_id, ki.quantidade,
              p.name AS nome, v.sku_suffix AS apresentacao
         FROM product_kit_items ki
         JOIN products k ON k.id = ki.kit_product_id AND k.kit_modo = 'na_hora'
         JOIN products p ON p.id = ki.product_id
         LEFT JOIN product_variants v ON v.id = ki.variant_id
        WHERE ki.kit_product_id = ANY($1::uuid[])
        ORDER BY ki.kit_product_id, ki.ordem`,
      [[...new Set(lista.map((it) => String(it.product_id)))]]
    ));
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return itens;
    throw err;
  }
  if (!rows || !rows.length) return itens;
  const marcas = new Map();
  for (const r of rows) {
    const k = String(r.kit_product_id);
    if (!marcas.has(k)) marcas.set(k, { id: k, nome: r.kit_nome, modo: 'na_hora', componentes: [] });
    marcas.get(k).componentes.push({
      product_id: r.product_id, variant_id: r.variant_id || null, quantidade: numero(r.quantidade),
      nome: r.nome, apresentacao: r.apresentacao || null,
    });
  }
  return itens.map((it) => (it && !it.variant_id && !it.kit && marcas.has(String(it.product_id))
    ? { ...it, kit: marcas.get(String(it.product_id)) } : it));
}

/** Componentes do kit na hora da linha (marca `_kit` de services/kits.js) ou null. */
function kitNaHoraDaLinha(kit) {
  if (!kit || kit.modo !== 'na_hora' || !Array.isArray(kit.componentes) || !kit.componentes.length) return null;
  return kit.componentes;
}

/**
 * Trava da venda (vencido_no_caixa = 'trava'). Nunca chamar na venda que
 * chega da sincronizacao offline.
 *
 * @param itens        [{ product_id, variant_id, quantidade, kit? }] (somados
 *                     por produto/apresentacao aqui dentro). `kit` = a marca
 *                     da linha de kit (services/kits.js marcaDoKit): o kit
 *                     montado na hora confere os componentes, nao o kit.
 * @param pdvSettings  o pdv_settings da loja, quando quem chama ja leu;
 *                     undefined = nao leu
 * @param segment      a frente, quando quem chama ja leu; undefined = nao leu
 * @param lerPendentes (opcional) async (productIds) => [{ product_id,
 *                     variant_id, quantidade }]: o que ja saiu do estoque no
 *                     papel e ainda nao baixou (itens abertos de comanda). E
 *                     somado a cada item antes da comparacao; so e chamado
 *                     com a trava ligada.
 * @returns null (pode vender) ou o corpo do 409 PRODUTO_VENCIDO.
 * Custo: nenhuma consulta quando decisaoDaTrava = 'nao'. Quando falta
 * saber, uma leitura de companies (nunca de stock_lots: a loja que nao
 * trava nao depende da tabela da 516); so com a trava ligada, a leitura
 * dos lotes.
 */
async function checarVencidoNaVenda(client, { companyId, itens, pdvSettings, segment, lerPendentes, procurarKits = false, hoje = hojeNoBrasil() }) {
  let decisao = decisaoDaTrava(pdvSettings, segment);
  if (decisao === 'nao') return null;
  if (!(itens || []).some((it) => it && it.product_id && numero(it.quantidade) > 0)) return null;
  if (decisao === 'conferir') {
    const { rows: c } = await client.query('SELECT pdv_settings, segment FROM companies WHERE id = $1', [companyId]);
    if (!c.length) return null;
    decisao = decisaoDaTrava(c[0].pdv_settings || {}, c[0].segment || null);
    if (decisao !== 'sim') return null;
  }
  // Quem nao tem a marca do kit na linha (lancar na comanda) pede para
  // procurar: uma leitura de product_kit_items, so com a trava ligada.
  if (procurarKits) itens = await marcarKitsNaHora(client, itens);
  const porChave = new Map();
  const somar = (pid, vid, q, doKit) => {
    if (!pid || !(q > 0)) return;
    const k = chaveDe(pid, vid);
    const atual = porChave.get(k) || { product_id: pid, variant_id: vid || null, quantidade: 0, doKit: null };
    atual.quantidade = r3(atual.quantidade + q);
    if (doKit && !atual.doKit) atual.doKit = doKit;
    porChave.set(k, atual);
  };
  for (const it of itens || []) {
    if (!it || !it.product_id) continue;
    const q = numero(it.quantidade);
    if (q <= 0) continue;
    // 517: kit montado na hora sai do estoque dos componentes; e neles que
    // o lote vencido esta. `kit` = a marca da linha (services/kits.js), com
    // os componentes ja lidos: nenhuma consulta a mais aqui.
    const comps = kitNaHoraDaLinha(it.kit);
    if (comps) {
      for (const c of comps) {
        const nome = c.apresentacao ? `${c.nome} (${c.apresentacao})` : c.nome;
        somar(c.product_id, c.variant_id, r3(numero(c.quantidade) * q), { id: it.kit.id, nome: it.kit.nome, componente: nome || null });
      }
      continue;
    }
    somar(it.product_id, it.variant_id, q, null);
  }
  if (!porChave.size) return null;
  const pids = [...new Set([...porChave.values()].map((i) => String(i.product_id)))];
  if (typeof lerPendentes === 'function') {
    for (const p of (await lerPendentes(pids)) || []) {
      const atual = porChave.get(chaveDe(p.product_id, p.variant_id));
      if (atual) atual.quantidade = r3(atual.quantidade + numero(p.quantidade));
    }
  }
  const { rows } = await client.query(SQL_COM_VENCIDO('sl.product_id = ANY($1::uuid[])'), [pids, hoje]);
  if (!rows.length) return null;
  const grupos = agruparPorChave(rows);
  for (const [k, it] of porChave) {
    const g = grupos.get(k);
    if (!g) continue;
    const u = unidadesAntesDoVencido(g.saldo, g.lotes, hoje);
    if (u.vencidas > 0 && it.quantidade > u.antes_do_vencido) {
      return corpoVencido({ product_id: it.product_id, variant_id: it.variant_id, lote: u.lote, validade: u.validade, antes_do_vencido: u.antes_do_vencido, doKit: it.doKit });
    }
  }
  return null;
}

class ErroDeLote extends Error {
  constructor(status, body) {
    super(body && body.error ? body.error : 'Erro no lote');
    this.status = status;
    this.body = body;
  }
}

/** Corpo da baixa: { quantidade, motivo, observacao } ou lanca ErroDeLote 400. */
function lerBaixa(body) {
  const b = body || {};
  const q = typeof b.quantidade === 'number' ? b.quantidade
    : (typeof b.quantidade === 'string' ? Number(b.quantidade.trim().replace(',', '.')) : NaN);
  // Abaixo de 0,0005 a quantidade arredonda para 0 (3 casas): nunca grava
  // movimento de quantidade 0.
  if (!Number.isFinite(q) || q < 0.0005 || !(r3(q) > 0)) {
    throw new ErroDeLote(400, { error: 'Informe a quantidade que sai do estoque.', code: 'QUANTIDADE_INVALIDA' });
  }
  const motivo = typeof b.motivo === 'string' ? b.motivo.trim().toLowerCase() : '';
  if (!MOTIVOS[motivo]) {
    throw new ErroDeLote(400, { error: 'Escolha o motivo: Vencido, Avariado, Tester ou Outro.', code: 'MOTIVO_INVALIDO' });
  }
  let observacao = null;
  if (b.observacao !== undefined && b.observacao !== null) {
    if (typeof b.observacao !== 'string') throw new ErroDeLote(400, { error: 'Observação inválida.', code: 'OBSERVACAO_INVALIDA' });
    observacao = b.observacao.trim() || null;
    if (observacao && observacao.length > OBSERVACAO_MAX) {
      throw new ErroDeLote(400, { error: `A observação tem no máximo ${OBSERVACAO_MAX} caracteres.`, code: 'OBSERVACAO_INVALIDA' });
    }
  }
  return { quantidade: r3(q), motivo, observacao };
}

function loteOut(r) {
  return {
    id: r.id,
    product_id: r.product_id,
    variant_id: r.variant_id || null,
    lote: r.lote || null,
    validade: r.validade || null,
    quantidade: numero(r.quantidade),
    quantidade_entrada: numero(r.quantidade_entrada),
    zerado_em: r.zerado_em || null,
  };
}

const SQL_LOTE = `SELECT id, company_id, product_id, variant_id, lote,
                         to_char(validade, 'YYYY-MM-DD') AS validade,
                         quantidade, quantidade_entrada, zerado_em
                    FROM stock_lots WHERE id = $1`;

/**
 * "Tirar do estoque" um lote, dentro da transacao aberta por quem chama.
 * Trava o produto e a apresentacao, acerta os lotes do produto, recusa (409)
 * quantidade maior que o que resta, tira do lote e do saldo (o da
 * apresentacao quando o lote e de uma; senao o do produto, como as outras
 * baixas) e grava o movimento 'out' / 'baixa_lote'.
 * @returns o lote depois da baixa
 */
async function darBaixa(client, { companyId, loteId, quantidade, motivo, observacao }) {
  const { rows: achados } = await client.query(
    `SELECT sl.id, sl.product_id, sl.variant_id
       FROM stock_lots sl JOIN products p ON p.id = sl.product_id
      WHERE sl.id = $1 AND ${productVisibilityWhere('$2', 'p.')}`,
    [loteId, companyId]
  );
  if (!achados.length) throw new ErroDeLote(404, { error: 'Lote não encontrado.', code: 'LOTE_NAO_ENCONTRADO' });
  const { product_id: pid, variant_id: vid } = achados[0];
  // Custo unitario do dia (o da apresentacao, senao o do produto): vai no
  // movimento para a futura nota de baixa.
  const { rows: [prod] } = await client.query('SELECT id, cost_price FROM products WHERE id = $1 FOR UPDATE', [pid]);
  let custoDaVariante = null;
  if (vid) {
    const { rows: [vr] } = await client.query('SELECT id, cost_override FROM product_variants WHERE id = $1 FOR UPDATE', [vid]);
    custoDaVariante = vr ? vr.cost_override : null;
  }
  const custoUnitario = custoDaVariante !== null && custoDaVariante !== undefined ? Number(custoDaVariante)
    : (prod && prod.cost_price !== null && prod.cost_price !== undefined ? Number(prod.cost_price) : null);
  await acertarLotes(client, { productIds: [pid] });
  const { rows: [lote] } = await client.query(`${SQL_LOTE} FOR UPDATE`, [loteId]);
  const resta = numero(lote.quantidade);
  if (quantidade > resta) {
    throw new ErroDeLote(409, {
      error: resta > 0
        ? `Este lote tem só ${String(resta).replace('.', ',')} no estoque. Confira a quantidade.`
        : 'Este lote já saiu todo do estoque.',
      code: 'LOTE_SEM_QUANTIDADE',
      disponivel: resta,
    });
  }
  const { rows: [depois] } = await client.query(
    `UPDATE stock_lots
        SET quantidade = quantidade - $2,
            zerado_em = CASE WHEN quantidade - $2 = 0 THEN NOW() ELSE zerado_em END
      WHERE id = $1
      RETURNING id`,
    [loteId, quantidade]
  );
  if (vid) {
    await client.query(
      'UPDATE product_variants SET stock_qty = stock_qty - $1, updated_at = NOW() WHERE id = $2',
      [quantidade, vid]
    );
  } else {
    await client.query(
      'UPDATE products SET stock_qty = stock_qty - $1, updated_at = NOW() WHERE id = $2',
      [quantidade, pid]
    );
  }
  const notas = `Baixa de lote: ${MOTIVOS[motivo]}${observacao ? ` · ${observacao}` : ''}`;
  await client.query(
    `INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id, reference_type, notes, unit_cost)
     VALUES ($1, $2, 'out', $3, $4, $5, 'baixa_lote', $6, $7)`,
    [pid, companyId, quantidade, vid || null, depois.id, notas, custoUnitario]
  );
  const { rows: [final] } = await client.query(SQL_LOTE, [loteId]);
  return loteOut(final);
}

module.exports = {
  produtosComLote,
  LOTE_MAX,
  DIAS_PADRAO,
  DIAS_MAX,
  MOTIVOS,
  VENCIDO_CODE,
  ErroDeLote,
  // puras
  ehDataValida,
  parseValidade,
  parseLote,
  lerLoteEValidade,
  somarDias,
  dataBr,
  ordemDeSaida,
  acertarEmMemoria,
  unidadesAntesDoVencido,
  situacao,
  lerConfig,
  mensagemVencido,
  corpoVencido,
  lerDias,
  lerBaixa,
  montarLista,
  // banco
  acertarLotes,
  configDaLoja,
  criarLotes,
  listarDaLoja,
  listarDoGrupo,
  itensDoCaixa,
  decisaoDaTrava,
  checarVencidoNaVenda,
  darBaixa,
};
