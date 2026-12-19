// ============================================================
// AURA. — Conferencia de estoque (card p-108, 11/11/2026)
//
// Migration 446. Rota: src/routes/estoqueConferencias.js.
//
// POR LOJA (company :id). Entra na conferencia so produto com
// company_id = :id (o estoque mora nele). Produto de grupo compartilhado
// (is_group_shared) de OUTRA loja do grupo tem estoque unico, que mora na
// loja dona: aqui recusa com 409 e o nome da loja dona.
//
// ESTOQUE POR VARIANTE (mesma regra do Caixa e da transferencia): produto
// com variante ativa e contado por variante e o ajuste vai para
// product_variants.stock_qty; o products.stock_qty do pai nao e tocado (o
// app mostra a soma das variantes ativas — variants_stock_total em
// products.js). Produto sem variante usa products.stock_qty.
//
// REGRA DO AJUSTE (nao e "contado + movimentos posteriores": cinco caminhos
// baixam estoque sem gravar stock_movements):
//   - no PRIMEIRO registro do item o servidor grava estoque_no_bipe (o
//     stock_qty daquele instante) e custo_no_bipe; os seguintes so mudam o
//     contado;
//   - aplicar: diferenca = contado - estoque_no_bipe; estoque novo =
//     estoque atual + diferenca (sem piso: o saldo pode ficar negativo, D5
//     de 05/12/2026); diferenca_aplicada = o efetivo.
//     Venda (ou transferencia) feita depois do bipe fica mantida;
//   - nao contados so com "zerar nao contados": diferenca = -estoque atual;
//   - desfazer (ate 7 dias, uma vez): atual - diferenca_aplicada.
//
// LANCAMENTOS: stock_movements type 'adjustment', quantity = |efetivo|
// (positiva, a convencao da tabela), reference_type 'stock_count' (ou
// 'stock_count_undo'), reference_id = conferencia, variant_id, unit_cost =
// custo_no_bipe. O SENTIDO do lancamento sai de
// stock_count_items.diferenca_aplicada (negativo = saiu) — 'adjustment' nao
// diz a direcao sozinho.
//
// CONCORRENCIA: registrar item trava a conferencia FOR SHARE (dois
// aparelhos contam juntos; aplicar espera); aplicar/desfazer/descartar
// travam FOR UPDATE (clique duplo: o segundo encontra 'aplicada' e leva
// 409 JA_APLICADA sem mexer em nada) e as linhas de estoque FOR UPDATE em
// ordem de id, como a transferencia.
//
// COM CLIENTES (C14, condicional): a peca da condicional aberta
// (condicional_itens 'com_cliente'/'ficou' sem venda) continua no stock_qty
// mas nao esta na loja. Com a trava CONDICIONAL_LIBERADA (comCondicional):
//   - o ESPERADO de um item e sistema - com clientes (piso 0 quando ha peca
//     fora); e ele que vai em estoque_no_bipe e nas diferencas. O fisico
//     contado + o que esta com clientes = o estoque gravado, porque o ajuste
//     continua "atual + (contado - estoque_no_bipe)";
//   - "zerar nao contados" leva o estoque a com clientes (nao a 0): a peca
//     fora da loja nao some;
//   - sem piso: se o estoque do sistema ficou MENOR que o que esta com
//     clientes, o esperado aparece negativo e o item sai com `inconsistente`
//     (aviso na tela); aplicar RECUSA o item (409 ITENS_COM_AVISO) em vez de
//     gravar um ajuste calculado sobre um numero sem sentido;
//   - rascunho aberto antes da trava: o snapshot dele nao descontou nada.
//     Migration 475 (com_clientes_no_bipe NULL) marca esses itens; com peca
//     fora hoje, sai `contagem_antiga` e aplicar recusa ate contar o item de
//     novo (o bipe refaz o snapshot) ou desmarca-lo. Nao recalculamos no
//     escuro: a peca pode ter voltado e o contado ja incluir ela;
//   - desfazer nao muda: inverte a diferenca_aplicada gravada;
//   - "para resolver" (voltou_defeito) esta na loja e NAO desconta.
// Sem a trava nenhuma consulta nova roda e tudo fica como antes. A leitura
// falha-mansa (base sem a 467 = ninguem tem peca fora), com SAVEPOINT dentro
// de transacao para um erro de SQL nao envenenar a conferencia.
// ============================================================
'use strict';

const { rotuloDaVariante } = require('./transferenciaDeEstoque');
const { lerComClientes, comClientesDaVariante } = require('./comClientes');

const AVISO_INCONSISTENTE = 'O estoque do sistema está menor que as peças com clientes: confira o cadastro antes de ajustar.';
const AVISO_CONTAGEM_ANTIGA = 'Este item foi contado antes das peças com clientes entrarem na conferência: conte de novo.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QTD_MAX = 1e6;
const DIAS_PARA_DESFAZER = 7;
const MOTIVO_MAX = 200;
const TIPOS_DE_ESCOPO = ['loja_toda', 'categoria', 'com_estoque'];

class ErroDeConferencia extends Error {
  constructor(status, code, error, extra = {}) {
    super(error);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
  get body() {
    return { error: this.message, code: this.code, ...this.extra };
  }
}

const arred3 = (n) => Math.round(Number(n) * 1000) / 1000;
const arred2 = (n) => Math.round(Number(n) * 100) / 100;
const txt = (v) => (v === null || v === undefined ? '' : String(v).trim());
const numOuNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const ehUuid = (v) => UUID.test(txt(v));

// ─── regras puras ────────────────────────────────────────────
/**
 * Ajuste de um item contado: diferenca sobre o estoque ATUAL, sem piso (D5).
 * @returns {{ diferenca:number, novo:number, aplicada:number }}
 */
function calcularAjuste({ contado, estoqueNoBipe, estoqueAtual }) {
  const diferenca = arred3(Number(contado) - Number(estoqueNoBipe));
  const atual = arred3(Number(estoqueAtual) || 0);
  const novo = arred3(atual + diferenca);
  return { diferenca, novo, aplicada: arred3(novo - atual) };
}

/** Nao contado com "zerar nao contados": vai a 0 (diferenca = -atual). */
function calcularZerar(estoqueAtual) {
  return calcularAjuste({ contado: 0, estoqueNoBipe: estoqueAtual, estoqueAtual });
}

/** Desfazer: inverso da diferenca aplicada sobre o estoque atual, sem piso (D5). */
function calcularDesfazer({ estoqueAtual, diferencaAplicada }) {
  const atual = arred3(Number(estoqueAtual) || 0);
  const novo = arred3(atual - Number(diferencaAplicada));
  return { novo, efetiva: arred3(novo - atual) };
}

/**
 * Esperado na loja: sistema menos o que esta com clientes. SEM piso: se o
 * sistema esta abaixo do que esta com clientes o resultado e negativo de
 * proposito (inconsistente, ver `inconsistenteDe`), nao escondido em 0.
 * Sem peca fora o numero e o do sistema (como sempre foi).
 */
function esperadoDe(sistema, comClientes) {
  const s = Number(sistema) || 0;
  const c = Number(comClientes) || 0;
  return c > 0 ? arred3(s - c) : s;
}

/** Estoque do sistema menor que as pecas com clientes (esperado < 0). */
function inconsistenteDe(sistema, comClientes) {
  const c = Number(comClientes) || 0;
  return c > 0 && (Number(sistema) || 0) < c - 1e-9;
}

/** Snapshot gravado sem descontar o que estava com clientes (hoje ha peca fora). */
function contagemAntigaDe(l, comClientes) {
  return l.com_clientes_no_bipe === null && !l.nao_contado && (Number(comClientes) || 0) > 0;
}

// A coluna da 475 existe? Cache de 60s. So e consultada com a trava ligada.
let _marcaEm = 0;
let _marca = null;
async function temMarcaDeComClientes(conn) {
  const agora = Date.now();
  if (_marca !== null && agora - _marcaEm < 60000) return _marca;
  try {
    const { rows } = await conn.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'stock_count_items' AND column_name = 'com_clientes_no_bipe'`
    );
    _marca = rows.length > 0;
  } catch (e) {
    _marca = false;
  }
  _marcaEm = agora;
  return _marca;
}
function _resetMarca() { _marcaEm = 0; _marca = null; }

function grupoDaDiferenca(d) {
  if (d < 0) return 'faltam';
  if (d > 0) return 'sobram';
  return 'batem';
}

// ─── leitura do corpo ────────────────────────────────────────
function lerEscopo(raw) {
  const e = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  const tipo = e ? txt(e.tipo) : '';
  if (!TIPOS_DE_ESCOPO.includes(tipo)) {
    throw new ErroDeConferencia(400, 'ESCOPO_INVALIDO', 'Escolha o que conferir: a loja toda, uma categoria ou só o que tem estoque.');
  }
  if (tipo !== 'categoria') return { tipo };
  const ids = Array.isArray(e.category_ids) ? e.category_ids.map(txt) : [];
  if (!ids.length || ids.length > 100 || ids.some((id) => !UUID.test(id))) {
    throw new ErroDeConferencia(400, 'ESCOPO_INVALIDO', 'Escolha pelo menos uma categoria para conferir.');
  }
  return { tipo, category_ids: [...new Set(ids.map((id) => id.toLowerCase()))] };
}

function lerMotivo(raw) {
  if (raw === undefined || raw === null) return null;
  const m = txt(raw).slice(0, MOTIVO_MAX);
  return m || null;
}

function lerCriacao(body) {
  const b = body && typeof body === 'object' ? body : {};
  const escopo = lerEscopo(b.escopo);
  return {
    escopo,
    asCegas: b.as_cegas === undefined || b.as_cegas === null ? true : b.as_cegas !== false,
    motivo: lerMotivo(b.motivo),
  };
}

function lerRegistro(body) {
  const b = body && typeof body === 'object' ? body : {};
  const productId = txt(b.product_id).toLowerCase();
  const vBruto = b.variant_id === undefined || b.variant_id === null || b.variant_id === '' ? null : txt(b.variant_id).toLowerCase();
  if (!UUID.test(productId) || (vBruto !== null && !UUID.test(vBruto))) {
    throw new ErroDeConferencia(404, 'ITEM_NAO_ENCONTRADO', 'Não achamos esse produto no estoque desta loja.');
  }
  const modo = b.modo === undefined || b.modo === null || b.modo === '' ? 'somar' : txt(b.modo);
  if (modo !== 'somar' && modo !== 'definir') {
    throw new ErroDeConferencia(400, 'QUANTIDADE_INVALIDA', 'Use modo "somar" ou "definir".');
  }
  const q = Number(b.quantidade === undefined || b.quantidade === null || b.quantidade === '' ? (modo === 'somar' ? 1 : NaN) : b.quantidade);
  if (!Number.isFinite(q) || Math.abs(q) > QTD_MAX || (modo === 'definir' && q < 0)) {
    throw new ErroDeConferencia(400, 'QUANTIDADE_INVALIDA', 'A quantidade contada precisa ser um número de 0 em diante.');
  }
  return { productId, variantId: vBruto, quantidade: arred3(q), modo };
}

// ─── SQL comum ───────────────────────────────────────────────
const SELECT_CONFERENCIA = `
  SELECT c.id, c.company_id, c.numero, c.status, c.escopo, c.as_cegas, c.motivo,
         c.created_at AS criada_em, c.criada_por, u.full_name AS criada_por_nome,
         c.aplicada_em, c.aplicada_por, c.desfeita_em, c.desfeita_por, c.zerou_nao_contados,
         CASE WHEN c.status = 'aplicada' THEN c.aplicada_em + INTERVAL '${DIAS_PARA_DESFAZER} days' END AS pode_desfazer_ate,
         (c.status = 'aplicada' AND c.aplicada_em > NOW() - INTERVAL '${DIAS_PARA_DESFAZER} days') AS dentro_do_prazo
    FROM stock_counts c
    LEFT JOIN users u ON u.id = c.criada_por`;

function conferenciaOut(r) {
  if (!r) return null;
  let escopo = r.escopo;
  if (typeof escopo === 'string') { try { escopo = JSON.parse(escopo); } catch (_) { /* fica o texto */ } }
  return {
    id: r.id,
    company_id: r.company_id,
    numero: Number(r.numero),
    status: r.status,
    escopo,
    as_cegas: !!r.as_cegas,
    motivo: r.motivo || null,
    criada_em: r.criada_em,
    criada_por: r.criada_por || null,
    criada_por_nome: r.criada_por_nome || null,
    aplicada_em: r.aplicada_em || null,
    aplicada_por: r.aplicada_por || null,
    desfeita_em: r.desfeita_em || null,
    desfeita_por: r.desfeita_por || null,
    zerou_nao_contados: !!r.zerou_nao_contados,
    pode_desfazer_ate: r.pode_desfazer_ate || null,
    pode_desfazer: !!r.dentro_do_prazo,
  };
}

async function buscarConferencia(conn, companyId, countId, trava = '') {
  if (!ehUuid(countId)) return null;
  const { rows } = await conn.query(
    `${SELECT_CONFERENCIA}
     WHERE c.id = $1 AND c.company_id = $2${trava ? ` ${trava} OF c` : ''}`,
    [String(countId).toLowerCase(), companyId]
  );
  return rows[0] || null;
}

function naoAchada() {
  return new ErroDeConferencia(404, 'CONFERENCIA_NAO_ENCONTRADA', 'Não achamos essa conferência nesta loja.');
}

function exigirRascunho(c) {
  if (c.status === 'rascunho') return;
  const msg = {
    aplicada: 'Esta conferência já foi aplicada. Para mudar algo, comece uma nova.',
    desfeita: 'Esta conferência foi desfeita. Para contar de novo, comece uma nova.',
    descartada: 'Esta conferência foi descartada. Para contar de novo, comece uma nova.',
  }[c.status] || 'Esta conferência não está mais em andamento.';
  throw new ErroDeConferencia(409, 'CONFERENCIA_FECHADA', msg, { status: c.status });
}

// Categoria escolhida e as subcategorias dela, da propria loja. Texto
// comum (nao template): e um pedaco do SELECT de baixo, e o
// sqlDosTemplates.test.js julgaria um template sozinho como SQL inteiro.
const CTE_DAS_CATEGORIAS = [
  'WITH RECURSIVE cats AS (',
  '  SELECT id FROM product_categories WHERE company_id = $1 AND id = ANY($2::uuid[])',
  '  UNION',
  '  SELECT c.id FROM product_categories c JOIN cats ON c.parent_id = cats.id',
  ')',
].join(' ');

// Linhas de estoque do escopo (uma por variante ativa; produto sem variante
// e uma linha so). Servico (unit 'srv') nao tem estoque e fica de fora.
function sqlDoEscopo(escopo) {
  const params = ['$1'];
  let comCategorias = '';
  let filtro = '';
  if (escopo && escopo.tipo === 'categoria') {
    comCategorias = CTE_DAS_CATEGORIAS;
    filtro += ` AND EXISTS (SELECT 1 FROM product_category_links l WHERE l.product_id = p.id AND l.category_id IN (SELECT id FROM cats))`;
    params.push('$2');
  }
  const estoque = `COALESCE(CASE WHEN v.id IS NULL THEN p.stock_qty ELSE v.stock_qty END, 0)`;
  if (escopo && escopo.tipo === 'com_estoque') filtro += ` AND ${estoque} > 0`;
  return {
    sql: `${comCategorias}
      SELECT p.id AS product_id, v.id AS variant_id, p.name AS nome,
             p.barcode, p.sku, v.barcode AS v_barcode, v.sku_suffix, v.color_name,
             ${estoque} AS estoque_atual,
             COALESCE(NULLIF(p.weighted_avg_cost, 0), NULLIF(p.cost_price, 0)) AS custo
        FROM products p
        LEFT JOIN product_variants v ON v.product_id = p.id AND v.is_active = true
       WHERE p.company_id = $1 AND p.is_active = true
         AND lower(COALESCE(p.unit, '')) <> 'srv'${filtro}
       ORDER BY p.name ASC, v.sku_suffix ASC NULLS FIRST, v.id`,
    params: (companyId) => (escopo && escopo.tipo === 'categoria' ? [companyId, escopo.category_ids] : [companyId]),
  };
}

async function linhasDoEscopo(conn, companyId, escopo) {
  const q = sqlDoEscopo(escopo);
  const { rows } = await conn.query(q.sql, q.params(companyId));
  return rows;
}

async function contarEscopo(conn, companyId, escopo) {
  const q = sqlDoEscopo(escopo);
  const { rows } = await conn.query(`SELECT COUNT(*) AS n FROM (${q.sql}) escopo`, q.params(companyId));
  return Number((rows[0] && rows[0].n) || 0);
}

/**
 * Funcao (linha) -> pecas com clientes, para as linhas dadas. Sem a trava
 * devolve () => 0 sem consultar nada. `emTransacao`: conn e um client numa
 * transacao (usa SAVEPOINT); false: conn e o pool.
 */
async function foraDasLinhas(conn, companyId, linhas, { comCondicional, emTransacao = false }) {
  const zero = () => 0;
  if (!comCondicional) return zero;
  const pids = [...new Set((linhas || []).map((l) => String(l.product_id)))];
  if (!pids.length) return zero;
  let mapa;
  try {
    if (emTransacao) await conn.query('SAVEPOINT cc_conferencia');
    mapa = await lerComClientes(conn, companyId, pids);
    if (emTransacao) await conn.query('RELEASE SAVEPOINT cc_conferencia');
  } catch (e) {
    console.error('[conferencia] pecas com clientes indisponivel:', e && e.message);
    if (emTransacao) await conn.query('ROLLBACK TO SAVEPOINT cc_conferencia').catch(() => {});
    return zero;
  }
  return (l) => comClientesDaVariante(mapa, l.product_id, l.variant_id || null);
}

const chaveDaLinha = (pid, vid) => `${String(pid).toLowerCase()}|${vid ? String(vid).toLowerCase() : ''}`;

async function rotulos(conn, linhas) {
  const vids = [...new Set(linhas.filter((l) => l.variant_id).map((l) => String(l.variant_id).toLowerCase()))];
  const valores = new Map();
  if (vids.length) {
    const { rows } = await conn.query(
      `SELECT variant_id, attribute_name, value FROM product_variant_values WHERE variant_id = ANY($1::uuid[])`,
      [vids]
    );
    for (const r of rows) {
      const k = String(r.variant_id).toLowerCase();
      if (!valores.has(k)) valores.set(k, []);
      valores.get(k).push(r);
    }
  }
  return (l) => (l.variant_id
    ? rotuloDaVariante({ color_name: l.color_name, sku_suffix: l.sku_suffix }, valores.get(String(l.variant_id).toLowerCase()))
    : null);
}

const codigoDaLinha = (l) => txt(l.v_barcode) || txt(l.barcode) || txt(l.sku) || null;

// Itens gravados com nome, variante e o estoque de agora.
async function itensComProduto(conn, countId, { marca = false } = {}) {
  const { rows } = await conn.query(
    `SELECT i.id, i.product_id, i.variant_id, i.contado, i.estoque_no_bipe, i.custo_no_bipe,
            i.contado_em, i.atualizado_em, i.diferenca_aplicada, i.diferenca_desfeita, i.nao_contado,${marca ? ' i.com_clientes_no_bipe,' : ''}
            p.name AS nome, p.barcode, p.sku, v.barcode AS v_barcode, v.sku_suffix, v.color_name,
            COALESCE(CASE WHEN i.variant_id IS NULL THEN p.stock_qty ELSE v.stock_qty END, 0) AS estoque_atual
       FROM stock_count_items i
       JOIN products p ON p.id = i.product_id
       LEFT JOIN product_variants v ON v.id = i.variant_id
      WHERE i.stock_count_id = $1
      ORDER BY i.atualizado_em DESC, i.id`,
    [countId]
  );
  return rows;
}

// ─── criar ───────────────────────────────────────────────────
async function criar(conn, { companyId, userId, escopo, asCegas, motivo }) {
  if (escopo.tipo === 'categoria') {
    const { rows } = await conn.query(
      `SELECT id FROM product_categories WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, escopo.category_ids]
    );
    if (!rows.length) {
      throw new ErroDeConferencia(400, 'ESCOPO_INVALIDO', 'Essa categoria não é desta loja. Escolha outra.');
    }
    escopo = { tipo: 'categoria', category_ids: rows.map((r) => String(r.id).toLowerCase()) };
  }
  // numero sequencial por loja sem buraco: fila por empresa.
  await conn.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`stock_count:${companyId}`]);
  const { rows: seq } = await conn.query(
    `SELECT COALESCE(MAX(numero), 0) + 1 AS numero FROM stock_counts WHERE company_id = $1`,
    [companyId]
  );
  const { rows } = await conn.query(
    `INSERT INTO stock_counts (company_id, numero, escopo, as_cegas, motivo, criada_por)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)
     RETURNING id`,
    [companyId, Number(seq[0].numero), JSON.stringify(escopo), asCegas, motivo, userId || null]
  );
  return conferenciaOut(await buscarConferencia(conn, companyId, rows[0].id));
}

// ─── listar (historico) ──────────────────────────────────────
async function listar(conn, companyId, { limit = 20, before = null, incluirDescartadas = false } = {}) {
  const params = [companyId, limit];
  let where = 'c.company_id = $1';
  if (!incluirDescartadas) where += ` AND c.status <> 'descartada'`;
  if (before) { params.push(before); where += ` AND c.created_at < $${params.length}::timestamptz`; }
  const { rows } = await conn.query(
    `${SELECT_CONFERENCIA}
     WHERE ${where}
     ORDER BY c.created_at DESC, c.numero DESC
     LIMIT $2`,
    params
  );
  if (!rows.length) return [];
  const { rows: resumos } = await conn.query(
    `SELECT d.stock_count_id,
            COUNT(*) FILTER (WHERE NOT d.nao_contado) AS itens_contados,
            COUNT(*) FILTER (WHERE d.dif < 0) AS faltam,
            COUNT(*) FILTER (WHERE d.dif > 0) AS sobram,
            COUNT(*) FILTER (WHERE d.dif = 0 AND NOT d.nao_contado) AS batem,
            SUM(-d.dif * d.custo_no_bipe) FILTER (WHERE d.dif < 0 AND d.custo_no_bipe IS NOT NULL) AS valor_faltam,
            SUM(d.dif * d.custo_no_bipe) FILTER (WHERE d.dif > 0 AND d.custo_no_bipe IS NOT NULL) AS valor_sobram
       FROM (SELECT stock_count_id, nao_contado, custo_no_bipe,
                    CASE WHEN nao_contado THEN COALESCE(diferenca_aplicada, 0) ELSE contado - estoque_no_bipe END AS dif
               FROM stock_count_items WHERE stock_count_id = ANY($1::uuid[])) d
      GROUP BY d.stock_count_id`,
    [rows.map((r) => r.id)]
  );
  const porId = new Map(resumos.map((r) => [String(r.stock_count_id).toLowerCase(), r]));
  return rows.map((r) => {
    const c = conferenciaOut(r);
    const s = porId.get(String(r.id).toLowerCase()) || {};
    // Rascunho as cegas: o resumo de faltas e sobras entregaria o estoque.
    const esconder = c.status === 'rascunho' && c.as_cegas;
    const n = (v) => (esconder ? null : Number(v || 0));
    const valor = (v) => (esconder ? null : arred2(Number(v || 0)));
    return {
      ...c,
      itens_contados: Number(s.itens_contados || 0),
      faltam: n(s.faltam),
      sobram: n(s.sobram),
      batem: n(s.batem),
      valor_faltam: valor(s.valor_faltam),
      valor_sobram: valor(s.valor_sobram),
    };
  });
}

// ─── obter ───────────────────────────────────────────────────
async function transferenciasDaConferencia(conn, countId) {
  const { rows } = await conn.query(
    `SELECT t.id, t.numero, t.origem_company_id, t.destino_company_id, t.criada_em, t.criada_por,
            t.observacao, t.itens_count, t.quantidade_total,
            COALESCE(cd.trade_name, cd.legal_name) AS destino_nome, u.full_name AS usuario_nome
       FROM stock_transfers t
       LEFT JOIN companies cd ON cd.id = t.destino_company_id
       LEFT JOIN users u ON u.id = t.criada_por
      WHERE t.stock_count_id = $1
      ORDER BY t.criada_em DESC, t.numero DESC`,
    [countId]
  );
  if (!rows.length) return [];
  const { rows: itens } = await conn.query(
    `SELECT transfer_id, product_id, variant_id, quantidade, nome, variante
       FROM stock_transfer_items WHERE transfer_id = ANY($1::uuid[])
      ORDER BY nome ASC NULLS LAST, variante ASC NULLS LAST, id`,
    [rows.map((r) => r.id)]
  );
  return rows.map((t) => ({
    id: t.id,
    numero: Number(t.numero),
    origem_company_id: t.origem_company_id,
    destino_company_id: t.destino_company_id,
    destino_nome: t.destino_nome || null,
    criada_em: t.criada_em,
    criada_por: t.criada_por,
    usuario_nome: t.usuario_nome || null,
    observacao: t.observacao,
    total_itens: Number(t.itens_count),
    total_pecas: Number(t.quantidade_total),
    itens: itens.filter((i) => String(i.transfer_id) === String(t.id)).map((i) => ({
      product_id: i.product_id, variant_id: i.variant_id, quantidade: Number(i.quantidade), nome: i.nome, rotulo: i.variante,
    })),
  }));
}

/** Campos de aviso do item (so aparecem quando ha aviso). */
function avisoDoItem(l, fora) {
  if (inconsistenteDe(l.estoque_atual, fora)) return { inconsistente: true, aviso: AVISO_INCONSISTENTE };
  if (contagemAntigaDe(l, fora)) return { contagem_antiga: true, aviso: AVISO_CONTAGEM_ANTIGA };
  return {};
}

function itemOut(l, rotulo, mostrarEstoque, fora = 0) {
  const out = {
    id: l.id,
    product_id: l.product_id,
    variant_id: l.variant_id || null,
    nome: l.nome,
    variante: rotulo(l),
    codigo: codigoDaLinha(l),
    contado: Number(l.contado),
    contado_em: l.contado_em,
    atualizado_em: l.atualizado_em,
  };
  if (l.nao_contado) out.nao_contado = true;
  if (l.diferenca_aplicada !== null && l.diferenca_aplicada !== undefined) out.diferenca_aplicada = Number(l.diferenca_aplicada);
  if (mostrarEstoque) {
    out.estoque_no_bipe = Number(l.estoque_no_bipe);
    out.estoque_atual = fora > 0 ? esperadoDe(l.estoque_atual, fora) : Number(l.estoque_atual);
    if (fora > 0) out.com_clientes = fora;
    Object.assign(out, avisoDoItem(l, fora));
  }
  return out;
}

// Produtos compartilhados de OUTRA loja do grupo que a pessoa ve no
// Estoque desta loja mas que nao entram aqui (a tela avisa).
async function compartilhadosDeOutraLoja(conn, companyId) {
  const { rows } = await conn.query(
    `SELECT COUNT(*) AS n FROM products p
      WHERE p.is_active = true AND p.is_group_shared = true AND p.company_id <> $1
        AND p.company_id IN (
          SELECT id FROM companies
           WHERE COALESCE(NULLIF(billing_owner_company_id, id), id) = (
             SELECT COALESCE(NULLIF(billing_owner_company_id, id), id) FROM companies WHERE id = $1))`,
    [companyId]
  );
  return Number((rows[0] && rows[0].n) || 0);
}

async function obter(conn, companyId, countId, { comCondicional = false } = {}) {
  const r = await buscarConferencia(conn, companyId, countId);
  if (!r) throw naoAchada();
  const c = conferenciaOut(r);
  const marca = comCondicional && c.status === 'rascunho' && await temMarcaDeComClientes(conn);
  const linhas = await itensComProduto(conn, c.id, { marca });
  const rotulo = await rotulos(conn, linhas);
  const mostrarEstoque = !(c.as_cegas && c.status === 'rascunho');
  const foraDe = mostrarEstoque ? await foraDasLinhas(conn, companyId, linhas, { comCondicional }) : () => 0;
  const [escopoTotal, transferencias, compartilhados] = await Promise.all([
    contarEscopo(conn, companyId, c.escopo),
    transferenciasDaConferencia(conn, c.id),
    compartilhadosDeOutraLoja(conn, companyId),
  ]);
  return {
    conferencia: c,
    itens: linhas.map((l) => itemOut(l, rotulo, mostrarEstoque, foraDe(l))),
    escopo_total: escopoTotal,
    compartilhados_de_outra_loja: compartilhados,
    transferencias,
  };
}

// ─── registrar item ──────────────────────────────────────────
async function produtoDaLinha(conn, companyId, productId, variantId) {
  const { rows } = await conn.query(
    `SELECT p.id, p.company_id, p.name, p.is_active, p.is_group_shared, p.unit, p.stock_qty,
            p.barcode, p.sku,
            COALESCE(NULLIF(p.weighted_avg_cost, 0), NULLIF(p.cost_price, 0)) AS custo,
            EXISTS (SELECT 1 FROM product_variants x WHERE x.product_id = p.id AND x.is_active = true) AS tem_grade,
            v.id AS v_id, v.is_active AS v_ativa, v.stock_qty AS v_stock, v.barcode AS v_barcode,
            v.sku_suffix, v.color_name,
            COALESCE(c.trade_name, c.legal_name) AS loja_nome,
            (COALESCE(NULLIF(c.billing_owner_company_id, c.id), c.id) = (
               SELECT COALESCE(NULLIF(billing_owner_company_id, id), id) FROM companies WHERE id = $3)) AS mesmo_grupo
       FROM products p
       JOIN companies c ON c.id = p.company_id
       LEFT JOIN product_variants v ON v.id = $2::uuid AND v.product_id = p.id
      WHERE p.id = $1`,
    [productId, variantId, companyId]
  );
  return rows[0] || null;
}

function conferirProduto(p, companyId, variantId) {
  if (!p || p.is_active === false) {
    throw new ErroDeConferencia(404, 'ITEM_NAO_ENCONTRADO', 'Não achamos esse produto no estoque desta loja.');
  }
  if (String(p.company_id).toLowerCase() !== String(companyId).toLowerCase()) {
    if (p.is_group_shared && p.mesmo_grupo) {
      throw new ErroDeConferencia(409, 'PRODUTO_DE_OUTRA_LOJA',
        `Este produto é compartilhado no grupo e o estoque dele fica na loja ${p.loja_nome || 'dona do cadastro'}. Ele entra na conferência de lá.`,
        { loja_dona: { id: p.company_id, nome: p.loja_nome || null } });
    }
    throw new ErroDeConferencia(409, 'PRODUTO_DE_OUTRA_LOJA', 'Este produto não é do estoque desta loja.');
  }
  if (txt(p.unit).toLowerCase() === 'srv') {
    throw new ErroDeConferencia(409, 'SERVICO_SEM_ESTOQUE', 'Serviço não tem estoque e não entra na conferência.');
  }
  if (variantId) {
    if (!p.v_id || p.v_ativa === false) {
      throw new ErroDeConferencia(404, 'ITEM_NAO_ENCONTRADO', 'Não achamos essa cor/tamanho neste produto.');
    }
  } else if (p.tem_grade) {
    throw new ErroDeConferencia(400, 'INFORME_A_VARIANTE', 'Este produto tem cor/tamanho. Escolha qual você está contando.');
  }
}

async function registrarItem(conn, { companyId, countId, productId, variantId, quantidade, modo, comCondicional = false }) {
  const r = await buscarConferencia(conn, companyId, countId, 'FOR SHARE');
  if (!r) throw naoAchada();
  exigirRascunho(r);
  const p = await produtoDaLinha(conn, companyId, productId, variantId);
  conferirProduto(p, companyId, variantId);
  // Esperado no bipe = sistema - com clientes (sem a trava, o sistema).
  const linhaDoBipe = { product_id: productId, variant_id: variantId };
  const foraDe = await foraDasLinhas(conn, companyId, [linhaDoBipe], { comCondicional, emTransacao: true });
  const estoqueNoBipe = esperadoDe(Number(variantId ? p.v_stock : p.stock_qty) || 0, foraDe(linhaDoBipe));
  const primeiro = modo === 'somar' ? Math.max(0, quantidade) : quantidade;
  // Snapshot so no INSERT: no conflito o estoque_no_bipe e o custo ficam.
  // Unica excecao (migration 475): item de snapshot SEM desconto (marca NULL),
  // contado de novo com a trava ligada, ganha o snapshot descontado agora.
  const marca = comCondicional && await temMarcaDeComClientes(conn);
  const { rows } = await conn.query(
    `INSERT INTO stock_count_items
       (stock_count_id, company_id, product_id, variant_id, contado, estoque_no_bipe, custo_no_bipe${marca ? ', com_clientes_no_bipe' : ''})
     VALUES ($1, $2, $3, $4, $5, $6, $7${marca ? ', $10' : ''})
     ON CONFLICT (stock_count_id, product_id, (COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid)))
     DO UPDATE SET
       contado = CASE WHEN $8::text = 'somar'
                      THEN GREATEST(0, stock_count_items.contado + $9::numeric)
                      ELSE $9::numeric END,${marca ? `
       estoque_no_bipe = CASE WHEN stock_count_items.com_clientes_no_bipe IS NULL THEN EXCLUDED.estoque_no_bipe
                              ELSE stock_count_items.estoque_no_bipe END,
       com_clientes_no_bipe = COALESCE(stock_count_items.com_clientes_no_bipe, EXCLUDED.com_clientes_no_bipe),` : ''}
       atualizado_em = NOW()
     RETURNING id, (xmax = 0) AS criado`,
    [r.id, companyId, productId, variantId, primeiro, estoqueNoBipe, numOuNull(p.custo), modo, quantidade, ...(marca ? [foraDe(linhaDoBipe)] : [])]
  );
  await conn.query(`UPDATE stock_counts SET updated_at = NOW() WHERE id = $1`, [r.id]);
  const linhas = (await itensComProduto(conn, r.id, { marca })).filter((l) => String(l.id) === String(rows[0].id));
  const rotulo = await rotulos(conn, linhas);
  const c = conferenciaOut(r);
  return {
    item: itemOut(linhas[0], rotulo, !c.as_cegas, !c.as_cegas ? foraDe(linhaDoBipe) : 0),
    primeiro_registro: !!rows[0].criado,
  };
}

async function removerItem(conn, { companyId, countId, itemId }) {
  const r = await buscarConferencia(conn, companyId, countId, 'FOR SHARE');
  if (!r) throw naoAchada();
  exigirRascunho(r);
  if (!ehUuid(itemId)) throw new ErroDeConferencia(404, 'ITEM_NAO_ENCONTRADO', 'Esse item não está nesta conferência.');
  const { rowCount } = await conn.query(
    `DELETE FROM stock_count_items WHERE id = $1 AND stock_count_id = $2`,
    [String(itemId).toLowerCase(), r.id]
  );
  if (!rowCount) throw new ErroDeConferencia(404, 'ITEM_NAO_ENCONTRADO', 'Esse item não está nesta conferência.');
  await conn.query(`UPDATE stock_counts SET updated_at = NOW() WHERE id = $1`, [r.id]);
  return { ok: true };
}

// ─── diferencas ──────────────────────────────────────────────
async function diferencas(conn, companyId, countId, { comCondicional = false } = {}) {
  const r = await buscarConferencia(conn, companyId, countId);
  if (!r) throw naoAchada();
  const c = conferenciaOut(r);
  const marca = comCondicional && c.status === 'rascunho' && await temMarcaDeComClientes(conn);
  const linhas = await itensComProduto(conn, c.id, { marca });
  const contadas = new Set(linhas.map((l) => chaveDaLinha(l.product_id, l.variant_id)));
  const escopo = await linhasDoEscopo(conn, companyId, c.escopo);
  // Nao contado que importa e o que tem estoque (positivo ou negativo):
  // zerado nao muda nada ao "zerar nao contados".
  const foraDe = await foraDasLinhas(conn, companyId, [...linhas, ...escopo], { comCondicional });
  const naoContadas = c.status === 'rascunho'
    ? escopo.filter((l) => !contadas.has(chaveDaLinha(l.product_id, l.variant_id))
      && esperadoDe(l.estoque_atual, foraDe(l)) !== 0)
    : [];
  const rotulo = await rotulos(conn, [...linhas, ...naoContadas]);

  const resumo = { faltam: 0, sobram: 0, batem: 0, nao_contados: naoContadas.length, valor_faltam: 0, valor_sobram: 0, itens_sem_custo: 0 };
  const itens = linhas.map((l) => {
    const diferenca = l.nao_contado
      ? Number(l.diferenca_aplicada || 0)
      : arred3(Number(l.contado) - Number(l.estoque_no_bipe));
    const custo = numOuNull(l.custo_no_bipe);
    const valor = diferenca === 0 ? 0 : (custo === null ? null : arred2(diferenca * custo));
    const grupo = grupoDaDiferenca(diferenca);
    resumo[grupo] += 1;
    if (diferenca !== 0) {
      if (custo === null) resumo.itens_sem_custo += 1;
      else if (diferenca < 0) resumo.valor_faltam += -valor;
      else resumo.valor_sobram += valor;
    }
    const out = {
      item_id: l.id,
      product_id: l.product_id,
      variant_id: l.variant_id || null,
      nome: l.nome,
      variante: rotulo(l),
      codigo: codigoDaLinha(l),
      contado: Number(l.contado),
      estoque_no_bipe: Number(l.estoque_no_bipe),
      estoque_atual: esperadoDe(l.estoque_atual, foraDe(l)),
      ...(foraDe(l) > 0 ? { com_clientes: foraDe(l) } : {}),
      ...avisoDoItem(l, foraDe(l)),
      diferenca,
      // O que fica gravado: o sistema de agora (com as pecas fora) + a diferenca.
      estoque_depois: arred3(Number(l.estoque_atual) + diferenca),
      custo,
      valor,
      grupo,
    };
    if (l.nao_contado) out.nao_contado = true;
    if (l.diferenca_aplicada !== null && l.diferenca_aplicada !== undefined) out.diferenca_aplicada = Number(l.diferenca_aplicada);
    if (out.aviso && c.status === 'rascunho') resumo.com_aviso = (resumo.com_aviso || 0) + 1;
    return out;
  });
  resumo.valor_faltam = arred2(resumo.valor_faltam);
  resumo.valor_sobram = arred2(resumo.valor_sobram);

  return {
    conferencia: c,
    resumo,
    itens,
    nao_contados: naoContadas.map((l) => ({
      product_id: l.product_id,
      variant_id: l.variant_id || null,
      nome: l.nome,
      variante: rotulo(l),
      codigo: codigoDaLinha(l),
      estoque_atual: esperadoDe(l.estoque_atual, foraDe(l)),
      ...(foraDe(l) > 0 ? { com_clientes: foraDe(l) } : {}),
      ...(inconsistenteDe(l.estoque_atual, foraDe(l)) ? { inconsistente: true, aviso: AVISO_INCONSISTENTE } : {}),
      custo: numOuNull(l.custo),
    })),
  };
}

// ─── estoque: trava, le e grava ──────────────────────────────
async function travarLinhas(conn, companyId, pids, vids) {
  const prod = pids.length ? (await conn.query(
    `SELECT id, stock_qty, is_active FROM products
      WHERE id = ANY($1::uuid[]) AND company_id = $2
      ORDER BY id FOR UPDATE`,
    [pids, companyId]
  )).rows : [];
  const vars = vids.length ? (await conn.query(
    `SELECT v.id, v.product_id, v.stock_qty, v.is_active FROM product_variants v
      WHERE v.id = ANY($1::uuid[])
        AND v.product_id IN (SELECT id FROM products WHERE company_id = $2)
      ORDER BY v.id FOR UPDATE`,
    [vids, companyId]
  )).rows : [];
  return {
    prod: new Map(prod.map((r) => [String(r.id).toLowerCase(), r])),
    vars: new Map(vars.map((r) => [String(r.id).toLowerCase(), r])),
  };
}

// Soma a diferenca sobre o estoque de agora (linhas ja travadas: o valor
// lido e o que o UPDATE enxerga), sem piso: o saldo pode ficar negativo (D5).
async function somarNoEstoque(conn, companyId, ajustes) {
  const prod = ajustes.filter((a) => !a.variant_id && a.efetiva !== 0);
  const vars = ajustes.filter((a) => a.variant_id && a.efetiva !== 0);
  if (prod.length) {
    await conn.query(
      `UPDATE products t SET stock_qty = t.stock_qty + u.d, updated_at = NOW()
         FROM unnest($1::uuid[], $2::numeric[]) AS u(id, d)
        WHERE t.id = u.id AND t.company_id = $3`,
      [prod.map((a) => a.product_id), prod.map((a) => a.efetiva), companyId]
    );
  }
  if (vars.length) {
    await conn.query(
      `UPDATE product_variants t SET stock_qty = t.stock_qty + u.d, updated_at = NOW()
         FROM unnest($1::uuid[], $2::numeric[]) AS u(id, d)
        WHERE t.id = u.id`,
      [vars.map((a) => a.variant_id), vars.map((a) => a.efetiva)]
    );
  }
}

async function lancarMovimentos(conn, { companyId, countId, referenceType, notas, ajustes }) {
  const lista = ajustes.filter((a) => a.efetiva !== 0);
  if (!lista.length) return 0;
  await conn.query(
    `INSERT INTO stock_movements
       (product_id, company_id, type, quantity, variant_id, unit_cost, notes, reference_id, reference_type)
     SELECT m.p, $1, 'adjustment', m.q, m.v, m.c, $2, $3, $4
       FROM unnest($5::uuid[], $6::numeric[], $7::uuid[], $8::numeric[]) AS m(p, q, v, c)`,
    [companyId, notas, countId, referenceType,
      lista.map((a) => a.product_id), lista.map((a) => Math.abs(a.efetiva)),
      lista.map((a) => a.variant_id || null), lista.map((a) => (a.custo === undefined ? null : a.custo))]
  );
  return lista.length;
}

const notaDaConferencia = (c) => `Conferência nº ${c.numero}${c.motivo ? ` · ${c.motivo}` : ''}`;

// ─── aplicar ─────────────────────────────────────────────────
/**
 * Roda DENTRO de uma transacao aberta pelo chamador.
 * `ignorarItemIds`: itens que a pessoa desmarcou na tela de diferencas
 * (ficam como estao, diferenca_aplicada nula).
 */
async function aplicar(conn, { companyId, countId, userId, zerarNaoContados = false, ignorarItemIds = [], motivo, comCondicional = false }) {
  const r = await buscarConferencia(conn, companyId, countId, 'FOR UPDATE');
  if (!r) throw naoAchada();
  if (r.status === 'aplicada') {
    throw new ErroDeConferencia(409, 'JA_APLICADA', 'Esta conferência já foi aplicada.', { conferencia: conferenciaOut(r) });
  }
  exigirRascunho(r);
  const c = conferenciaOut(r);
  if (motivo !== undefined) c.motivo = lerMotivo(motivo);

  const ignorar = new Set((ignorarItemIds || []).map((x) => String(x).toLowerCase()));
  const marca = comCondicional && await temMarcaDeComClientes(conn);
  const { rows: itens } = await conn.query(
    `SELECT id, product_id, variant_id, contado, estoque_no_bipe, custo_no_bipe${marca ? ', com_clientes_no_bipe' : ''}
       FROM stock_count_items WHERE stock_count_id = $1 AND NOT nao_contado
      ORDER BY id`,
    [c.id]
  );
  const contadas = new Set(itens.map((i) => chaveDaLinha(i.product_id, i.variant_id)));
  const naoContadas = zerarNaoContados
    ? (await linhasDoEscopo(conn, companyId, c.escopo))
      .filter((l) => !contadas.has(chaveDaLinha(l.product_id, l.variant_id)))
    : [];

  const pids = [...new Set([...itens, ...naoContadas].map((l) => String(l.product_id).toLowerCase()))];
  const vids = [...new Set([...itens, ...naoContadas].filter((l) => l.variant_id).map((l) => String(l.variant_id).toLowerCase()))];
  const travadas = await travarLinhas(conn, companyId, pids, vids);
  const atualDe = (pid, vid) => {
    const p = travadas.prod.get(String(pid).toLowerCase());
    if (!p || p.is_active === false) return null;
    if (!vid) return Number(p.stock_qty) || 0;
    const v = travadas.vars.get(String(vid).toLowerCase());
    if (!v || v.is_active === false || String(v.product_id).toLowerCase() !== String(pid).toLowerCase()) return null;
    return Number(v.stock_qty) || 0;
  };

  const foraDe = await foraDasLinhas(conn, companyId, [...itens, ...naoContadas], { comCondicional, emTransacao: true });
  const ajustes = [];
  const ignorados = [];
  const comAviso = [];
  for (const it of itens) {
    const atual = atualDe(it.product_id, it.variant_id);
    if (ignorar.has(String(it.id).toLowerCase())) { ignorados.push({ item_id: it.id, motivo: 'desmarcado' }); continue; }
    if (atual === null) { ignorados.push({ item_id: it.id, motivo: 'produto_indisponivel' }); continue; }
    // Nao grava ajuste sobre numero sem sentido: estoque menor que o que esta
    // com clientes, ou snapshot de antes das pecas com clientes.
    const fora = foraDe(it);
    if (inconsistenteDe(atual, fora)) { comAviso.push({ item_id: it.id, product_id: it.product_id, variant_id: it.variant_id, motivo: 'estoque_menor_que_com_clientes', estoque: atual, com_clientes: fora }); continue; }
    if (contagemAntigaDe(it, fora)) { comAviso.push({ item_id: it.id, product_id: it.product_id, variant_id: it.variant_id, motivo: 'contagem_antiga', com_clientes: fora }); continue; }
    const a = calcularAjuste({ contado: it.contado, estoqueNoBipe: it.estoque_no_bipe, estoqueAtual: atual });
    ajustes.push({ item_id: it.id, product_id: it.product_id, variant_id: it.variant_id, efetiva: a.aplicada, custo: numOuNull(it.custo_no_bipe) });
  }
  if (comAviso.length) {
    throw new ErroDeConferencia(409, 'ITENS_COM_AVISO',
      'Alguns itens não podem ser ajustados: o estoque do sistema está menor que as peças com clientes, ou a contagem é de antes da condicional. Confira o cadastro, conte de novo ou desmarque esses itens.',
      { itens: comAviso });
  }
  const zerados = [];
  const foraZerar = foraDe;
  for (const l of naoContadas) {
    const atual = atualDe(l.product_id, l.variant_id);
    if (atual !== null && inconsistenteDe(atual, foraZerar(l))) {
      ignorados.push({ product_id: l.product_id, variant_id: l.variant_id || null, motivo: 'estoque_menor_que_com_clientes' });
      continue;
    }
    // Zerar leva ao que esta com clientes (o esperado na loja vai a 0).
    const esperado = atual === null ? null : esperadoDe(atual, foraZerar(l));
    if (atual === null || esperado === 0) continue;
    const z = calcularAjuste({ contado: 0, estoqueNoBipe: esperado, estoqueAtual: atual });
    zerados.push({ product_id: l.product_id, variant_id: l.variant_id, atual: esperado, efetiva: z.aplicada, custo: numOuNull(l.custo) });
  }

  await somarNoEstoque(conn, companyId, [...ajustes, ...zerados]);
  const movimentos = await lancarMovimentos(conn, {
    companyId, countId: c.id, referenceType: 'stock_count', notas: notaDaConferencia(c), ajustes: [...ajustes, ...zerados],
  });

  if (ajustes.length) {
    await conn.query(
      `UPDATE stock_count_items i SET diferenca_aplicada = u.d
         FROM unnest($1::uuid[], $2::numeric[]) AS u(id, d)
        WHERE i.id = u.id AND i.stock_count_id = $3`,
      [ajustes.map((a) => a.item_id), ajustes.map((a) => a.efetiva), c.id]
    );
  }
  if (zerados.length) {
    await conn.query(
      `INSERT INTO stock_count_items
         (stock_count_id, company_id, product_id, variant_id, contado, estoque_no_bipe, custo_no_bipe, diferenca_aplicada, nao_contado)
       SELECT $1, $2, z.p, z.v, 0, z.e, z.c, z.d, true
         FROM unnest($3::uuid[], $4::uuid[], $5::numeric[], $6::numeric[], $7::numeric[]) AS z(p, v, e, c, d)`,
      [c.id, companyId, zerados.map((z) => z.product_id), zerados.map((z) => z.variant_id || null),
        zerados.map((z) => z.atual), zerados.map((z) => z.custo), zerados.map((z) => z.efetiva)]
    );
  }
  await conn.query(
    `UPDATE stock_counts
        SET status = 'aplicada', aplicada_por = $2, aplicada_em = NOW(), zerou_nao_contados = $3,
            motivo = $4, updated_at = NOW()
      WHERE id = $1`,
    [c.id, userId || null, !!zerarNaoContados, c.motivo]
  );
  return {
    conferencia: conferenciaOut(await buscarConferencia(conn, companyId, c.id)),
    ajustados: ajustes.filter((a) => a.efetiva !== 0).length + zerados.length,
    sem_mudanca: ajustes.filter((a) => a.efetiva === 0).length,
    zerados: zerados.length,
    ignorados,
    movimentos,
  };
}

// ─── desfazer ────────────────────────────────────────────────
async function desfazer(conn, { companyId, countId, userId }) {
  const r = await buscarConferencia(conn, companyId, countId, 'FOR UPDATE');
  if (!r) throw naoAchada();
  if (r.status === 'desfeita') {
    throw new ErroDeConferencia(409, 'JA_DESFEITA', 'Esta conferência já foi desfeita.', { conferencia: conferenciaOut(r) });
  }
  if (r.status !== 'aplicada') {
    throw new ErroDeConferencia(409, 'NAO_APLICADA', 'Só dá para desfazer uma conferência que já foi aplicada.', { status: r.status });
  }
  if (!r.dentro_do_prazo) {
    throw new ErroDeConferencia(409, 'PRAZO_ENCERRADO',
      `O prazo para desfazer esta conferência terminou (${DIAS_PARA_DESFAZER} dias depois de aplicar). Se algo ficou errado, faça uma nova conferência desses itens.`);
  }
  const c = conferenciaOut(r);
  const { rows: itens } = await conn.query(
    `SELECT id, product_id, variant_id, diferenca_aplicada, custo_no_bipe
       FROM stock_count_items
      WHERE stock_count_id = $1 AND diferenca_aplicada IS NOT NULL AND diferenca_aplicada <> 0
      ORDER BY id`,
    [c.id]
  );
  const pids = [...new Set(itens.map((i) => String(i.product_id).toLowerCase()))];
  const vids = [...new Set(itens.filter((i) => i.variant_id).map((i) => String(i.variant_id).toLowerCase()))];
  const travadas = await travarLinhas(conn, companyId, pids, vids);
  const voltas = [];
  for (const it of itens) {
    const p = travadas.prod.get(String(it.product_id).toLowerCase());
    if (!p) continue;
    let atual = Number(p.stock_qty) || 0;
    if (it.variant_id) {
      const v = travadas.vars.get(String(it.variant_id).toLowerCase());
      if (!v) continue;
      atual = Number(v.stock_qty) || 0;
    }
    const d = calcularDesfazer({ estoqueAtual: atual, diferencaAplicada: it.diferenca_aplicada });
    voltas.push({ item_id: it.id, product_id: it.product_id, variant_id: it.variant_id, efetiva: d.efetiva, custo: numOuNull(it.custo_no_bipe) });
  }
  await somarNoEstoque(conn, companyId, voltas);
  const movimentos = await lancarMovimentos(conn, {
    companyId, countId: c.id, referenceType: 'stock_count_undo', notas: `Desfeito: conferência nº ${c.numero}`, ajustes: voltas,
  });
  if (voltas.length) {
    await conn.query(
      `UPDATE stock_count_items i SET diferenca_desfeita = u.d
         FROM unnest($1::uuid[], $2::numeric[]) AS u(id, d)
        WHERE i.id = u.id AND i.stock_count_id = $3`,
      [voltas.map((v) => v.item_id), voltas.map((v) => v.efetiva), c.id]
    );
  }
  await conn.query(
    `UPDATE stock_counts SET status = 'desfeita', desfeita_por = $2, desfeita_em = NOW(), updated_at = NOW() WHERE id = $1`,
    [c.id, userId || null]
  );
  return {
    conferencia: conferenciaOut(await buscarConferencia(conn, companyId, c.id)),
    revertidos: voltas.filter((v) => v.efetiva !== 0).length,
    movimentos,
  };
}

// ─── descartar ───────────────────────────────────────────────
async function descartar(conn, { companyId, countId, userId, podeEditar }) {
  const r = await buscarConferencia(conn, companyId, countId, 'FOR UPDATE');
  if (!r) throw naoAchada();
  exigirRascunho(r);
  if (!podeEditar && String(r.criada_por || '') !== String(userId || '')) {
    throw new ErroDeConferencia(403, 'SEM_PERMISSAO_DE_EDITAR',
      'Só quem começou esta conferência ou quem pode editar o estoque consegue descartá-la.');
  }
  await conn.query(`UPDATE stock_counts SET status = 'descartada', updated_at = NOW() WHERE id = $1`, [r.id]);
  return { conferencia: conferenciaOut(await buscarConferencia(conn, companyId, r.id)) };
}

// ─── transferencia a partir da conferencia ───────────────────
// A conferencia precisa ser da loja de ORIGEM (e nao descartada).
async function conferirConferenciaDaTransferencia(conn, origemId, stockCountId) {
  if (!ehUuid(stockCountId)) {
    throw new ErroDeConferencia(400, 'CONFERENCIA_INVALIDA', 'Essa conferência não é da loja de origem.');
  }
  const { rows } = await conn.query(
    `SELECT id, status FROM stock_counts WHERE id = $1 AND company_id = $2`,
    [String(stockCountId).toLowerCase(), origemId]
  );
  if (!rows[0] || rows[0].status === 'descartada') {
    throw new ErroDeConferencia(400, 'CONFERENCIA_INVALIDA', 'Essa conferência não é da loja de origem.');
  }
  return rows[0].id;
}

module.exports = {
  DIAS_PARA_DESFAZER,
  ErroDeConferencia,
  calcularAjuste,
  calcularZerar,
  esperadoDe,
  inconsistenteDe,
  _resetMarca,
  calcularDesfazer,
  grupoDaDiferenca,
  lerEscopo,
  lerCriacao,
  lerRegistro,
  lerMotivo,
  criar,
  listar,
  obter,
  registrarItem,
  removerItem,
  diferencas,
  aplicar,
  desfazer,
  descartar,
  conferirConferenciaDaTransferencia,
  // ap-13b (estoque.ajuste offline): o mesmo ajuste sem piso da conferência.
  travarLinhas,
  somarNoEstoque,
  lancarMovimentos,
};
