// ============================================================
// AURA. — Descida do modo offline: carga inicial e novidades (ap-09)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 4.
//
//   GET /sync/snapshot?entidade=<...>&pagina=<token>  carga inicial, por
//       entidade e paginada por id. A primeira página devolve o `cursor`
//       (cursorDoInstante) que o aparelho usa no primeiro pull.
//   GET /sync/pull?cursor=<opaco>&limite=500  o que mudou desde o cursor
//       (cursor.lerMudancas), com o estado ATUAL de cada item.
//
// POR QUE O CURSOR DA PRIMEIRA PÁGINA VALE PARA TODAS
//   cursorDoInstante devolve (horizonte, 0): toda transação com xid abaixo do
//   horizonte já terminou quando ele foi lido. Qualquer página lida DEPOIS
//   enxerga o efeito delas; o que mudou depois cai no pull. O aparelho guarda
//   o cursor da primeira página da primeira entidade e usa esse; ler de novo
//   no pull algo que a carga já trouxe é só um upsert repetido.
//
// O PULL NÃO CONFIA NA AÇÃO DA LISTA
//   A lista diz só "olhe X". Para cada X o servidor lê o estado atual: se o
//   item existe, está ativo e é visível para a empresa → upsert com os dados;
//   senão → remover. Várias linhas do mesmo item no lote viram uma.
//   Produto e variante descem já com o saldo atual (stock_qty): um upsert de
//   cadastro nunca deixa o aparelho com saldo velho.
//
// PRODUTO DA PRÓPRIA EMPRESA (grupo fica para card próprio)
//   A lista é por company_id da linha: a mudança de um produto compartilhado
//   do grupo (is_group_shared) de OUTRA empresa é gravada na lista da dona e
//   não desceria no pull desta. Para o aparelho nunca ficar com dado velho,
//   por enquanto só desce produto (e variante) com company_id = a empresa.
//   Produto compartilhado de outra loja do grupo não vende offline.
//
// PRODUTO ARQUIVADO E REATIVADO
//   Arquivar, reativar ou mudar a empresa do produto não grava linha das
//   variantes dele. Por isso: `remover` de produto remove as variantes no
//   aparelho (contrato), e todo `upsert` de produto no pull desce junto as
//   variantes ativas dele.
//
// PIN DO OPERADOR (ap-33, migration 505)
//   O vendedor desce com `pin`: null (sem PIN) ou { v, algoritmo, iteracoes,
//   sal, verificador }. O verificador é DESTE aparelho (pinOperador.js): o
//   hash do servidor nunca desce. Sem a tabela employee_pins (migration
//   pendente), o vendedor desce com `pin: null`.
//
// CLIENTE CRIADA OFFLINE (ap-13a, migration 509)
//   A cliente desce com `ids_locais`: os customer_local_id (de qualquer
//   aparelho da empresa) que viraram ela no cliente.criar. O aparelho apaga a
//   cópia local com esse id (local = 1) e fica com a do servidor. Sem a
//   tabela, `ids_locais` desce vazio.
//
// CREDIÁRIO DA CLIENTE (ap-30b, migration 530)
//   A cliente desce com `crediario` { limite, saldo_devedor, bloqueado,
//   motivo_bloqueio }, o crédito dela NESTA loja: o Caixa do PC confere o
//   limite sem internet. O gatilho da 530 grava um upsert da cliente a cada
//   mudança no razão ou no perfil de crédito. O fim do pull (tem_mais false)
//   traz `crediario_loja` { max_parcelas, juros_pct }.
// ============================================================
'use strict';

const AppError = require('../../errors/AppError');
const { lerMudancas, cursorDoInstante } = require('./cursor');
const { pinParaOAparelho } = require('./pinOperador');
const { MAX_INSTALLMENTS_CEILING } = require('../credit/terms');

const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGINA_PADRAO = 500;
const PAGINA_MAXIMA = 1000;

// ── o que desce de cada entidade ─────────────────────────────
// Só o que o Caixa usa. `dados` vai inteiro para o banco do aparelho.

// 517 (kits): o kit montado na hora desce com os componentes. O aparelho
// calcula o "da para montar" com os saldos locais (que ja descontam a fila)
// e a venda offline baixa os componentes, nao o kit. A lista so e lida no
// kit na hora (o CASE nao roda a subconsulta para produto comum).
const COLUNAS_PRODUTO = `p.id, p.company_id, p.name, p.sku, p.barcode, p.barcode_format, p.price,
  p.card_price, p.promo_price, p.promo_starts_at, p.promo_ends_at, p.unit, p.unit_type,
  p.fraction_unit, p.category, p.brand, p.color, p.size, p.image_thumb_url, p.is_group_shared,
  p.is_active, p.stock_qty, p.stock_fraction, p.stock_min, p.kit_modo,
  CASE WHEN p.kit_modo = 'na_hora' THEN (
    SELECT json_agg(json_build_object('product_id', ki.product_id, 'variant_id', ki.variant_id,
                                      'quantidade', ki.quantidade) ORDER BY ki.ordem, ki.criado_em, ki.id)
      FROM product_kit_items ki WHERE ki.kit_product_id = p.id) END AS kit_componentes,
  p.updated_at`;

const COLUNAS_VARIANTE = `v.id, v.product_id, v.sku_suffix, v.price_override, v.barcode,
  v.barcode_format, v.color_name, v.promo_price, v.promo_starts_at, v.promo_ends_at,
  v.image_thumb_url, v.is_active, v.stock_qty, v.updated_at`;

const COLUNAS_CATEGORIA = 'c.id, c.company_id, c.name, c.color, c.parent_id, c.sort_order, c.type, c.updated_at';

// ap-30b (crediário no Caixa offline): o crédito da cliente NESTA loja ($1),
// a mesma conta que o servidor faz na venda offline (vendaOffline.js,
// conferirCrediario): perfil (limite, bloqueio) e saldo do razão. Sem perfil
// = limite 0 (sem limite) e não bloqueada. Tabelas antigas (099, 136): sem
// fallback. A migration 530 faz a mudança de crédito descer no pull.
const COLUNAS_CLIENTE = `c.id, c.company_id, c.name, c.cpf_cnpj, c.phone, c.email, c.birth_date,
  c.is_active, c.updated_at,
  (SELECT json_build_object('limite', cp.credit_limit, 'status', cp.status, 'motivo', cp.blocked_reason)
     FROM customer_credit_profiles cp WHERE cp.company_id = $1 AND cp.customer_id = c.id) AS credito_perfil,
  (SELECT cb.balance FROM customer_credit_balances cb
     WHERE cb.company_id = $1 AND cb.customer_id = c.id) AS credito_saldo`;

// ap-13a (migration 509): ids locais do aparelho que viraram esta cliente.
// Só os desta empresa (o mapa é por empresa da operação).
const COLUNA_IDS_LOCAIS = `COALESCE((SELECT array_agg(m.customer_local_id::text ORDER BY m.customer_local_id)
     FROM sync_clientes_locais m WHERE m.company_id = $1 AND m.customer_id = c.id), '{}') AS ids_locais`;

const COLUNAS_VENDEDOR = 'e.id, e.company_id, e.user_id, e.name, e.social_name, e.role_title, e.is_active, e.updated_at';
// ap-33: o PIN vem junto, por LEFT JOIN (sem PIN = colunas nulas).
const COLUNAS_PIN = 'ep.algoritmo AS pin_algoritmo, ep.iteracoes AS pin_iteracoes, ep.sal AS pin_sal, ep.hash AS pin_hash';
const JOIN_PIN = 'LEFT JOIN employee_pins ep ON ep.employee_id = e.id AND ep.company_id = e.company_id';

/**
 * Cada entidade: como paginar a carga e como ler o estado atual por ids.
 * `$1` = company_id sempre. Só o que está ativo e visível desce.
 */
const ENTIDADES = {
  produtos: {
    singular: 'produto',
    pagina: `SELECT ${COLUNAS_PRODUTO} FROM products p
              WHERE p.company_id = $1 AND p.is_active = true AND p.id > $2
              ORDER BY p.id LIMIT $3`,
    porIds: `SELECT ${COLUNAS_PRODUTO} FROM products p
              WHERE p.company_id = $1 AND p.is_active = true AND p.id = ANY($2::uuid[])`,
  },
  variantes: {
    singular: 'variante',
    pagina: `SELECT ${COLUNAS_VARIANTE} FROM product_variants v JOIN products p ON p.id = v.product_id
              WHERE p.company_id = $1 AND p.is_active = true AND v.is_active = true
                AND v.id > $2
              ORDER BY v.id LIMIT $3`,
    porIds: `SELECT ${COLUNAS_VARIANTE} FROM product_variants v JOIN products p ON p.id = v.product_id
              WHERE p.company_id = $1 AND p.is_active = true AND v.is_active = true
                AND v.id = ANY($2::uuid[])`,
    // Todas as variantes que descem de produtos que voltaram a descer (B1:
    // reativar o produto ou ele mudar de empresa não gera linha da variante).
    doProduto: `SELECT ${COLUNAS_VARIANTE} FROM product_variants v JOIN products p ON p.id = v.product_id
              WHERE p.company_id = $1 AND p.is_active = true AND v.is_active = true
                AND v.product_id = ANY($2::uuid[])`,
  },
  categorias: {
    singular: 'categoria',
    pagina: `SELECT ${COLUNAS_CATEGORIA} FROM product_categories c
              WHERE c.company_id = $1 AND c.id > $2 ORDER BY c.id LIMIT $3`,
    porIds: `SELECT ${COLUNAS_CATEGORIA} FROM product_categories c
              WHERE c.company_id = $1 AND c.id = ANY($2::uuid[])`,
  },
  clientes: {
    singular: 'cliente',
    // ap-13a: as mesmas, com os ids locais (cliente criada offline) que
    // apontam para esta cliente. Usadas enquanto a tabela existir.
    paginaComLocais: `SELECT ${COLUNAS_CLIENTE}, ${COLUNA_IDS_LOCAIS} FROM customers c
              WHERE c.company_id = $1 AND COALESCE(c.is_active, true) = true AND c.merged_into_id IS NULL
                AND c.id > $2
              ORDER BY c.id LIMIT $3`,
    porIdsComLocais: `SELECT ${COLUNAS_CLIENTE}, ${COLUNA_IDS_LOCAIS} FROM customers c
              WHERE c.company_id = $1 AND COALESCE(c.is_active, true) = true AND c.merged_into_id IS NULL
                AND c.id = ANY($2::uuid[])`,
    pagina: `SELECT ${COLUNAS_CLIENTE} FROM customers c
              WHERE c.company_id = $1 AND COALESCE(c.is_active, true) = true AND c.merged_into_id IS NULL
                AND c.id > $2
              ORDER BY c.id LIMIT $3`,
    porIds: `SELECT ${COLUNAS_CLIENTE} FROM customers c
              WHERE c.company_id = $1 AND COALESCE(c.is_active, true) = true AND c.merged_into_id IS NULL
                AND c.id = ANY($2::uuid[])`,
  },
  vendedores: {
    singular: 'vendedor',
    pagina: `SELECT ${COLUNAS_VENDEDOR} FROM employees e
              WHERE e.company_id = $1 AND COALESCE(e.is_active, true) = true AND e.id > $2
              ORDER BY e.id LIMIT $3`,
    porIds: `SELECT ${COLUNAS_VENDEDOR} FROM employees e
              WHERE e.company_id = $1 AND COALESCE(e.is_active, true) = true AND e.id = ANY($2::uuid[])`,
    // ap-33: as mesmas, com o PIN. Usadas enquanto a tabela existir.
    paginaComPin: `SELECT ${COLUNAS_VENDEDOR}, ${COLUNAS_PIN} FROM employees e ${JOIN_PIN}
              WHERE e.company_id = $1 AND COALESCE(e.is_active, true) = true AND e.id > $2
              ORDER BY e.id LIMIT $3`,
    porIdsComPin: `SELECT ${COLUNAS_VENDEDOR}, ${COLUNAS_PIN} FROM employees e ${JOIN_PIN}
              WHERE e.company_id = $1 AND COALESCE(e.is_active, true) = true AND e.id = ANY($2::uuid[])`,
  },
};

// ap-33: tabela employee_pins ausente (migration 505 pendente) → lembra no
// processo e segue sem PIN por 10 minutos, sem repetir o erro a cada pull.
// ap-13a: o mesmo para o mapa de clientes locais (migration 509): sem a
// tabela, a cliente desce sem `ids_locais` (lista vazia) por 10 minutos.
const TENTAR_PIN_DE_NOVO_MS = 10 * 60 * 1000;
const semTabelaAte = {}; // singular → até quando seguir sem a coluna extra

async function consultar(db, e, qual, params) {
  const completa = e[qual + 'ComPin'] || e[qual + 'ComLocais'];
  if (completa && Date.now() >= (semTabelaAte[e.singular] || 0)) {
    try {
      return await db.query(completa, params);
    } catch (err) {
      if (!(err && (err.code === '42P01' || err.code === '42703'))) throw err;
      semTabelaAte[e.singular] = Date.now() + TENTAR_PIN_DE_NOVO_MS;
    }
  }
  return db.query(e[qual], params);
}

const DA_LISTA = Object.fromEntries(Object.entries(ENTIDADES).map(([plural, e]) => [e.singular, plural]));

const num = (v) => (v == null ? null : Number(v));

/** Chave do saldo no aparelho (contrato, seção 4): "product:<id>|variant:<id ou null>". */
function idDoSaldo(productId, variantId) {
  return `product:${productId}|variant:${variantId || 'null'}`;
}

/**
 * Linha do banco → item da descida. Produto e variante levam o saldo junto;
 * vendedor leva o PIN deste aparelho (`deviceId`).
 */
function paraItem(singular, r, deviceId = null) {
  const { updated_at: atualizadoEm, ...dados } = r;
  if (singular === 'vendedor') {
    const pin = pinParaOAparelho(r, deviceId);
    delete dados.pin_algoritmo; delete dados.pin_iteracoes; delete dados.pin_sal; delete dados.pin_hash;
    dados.pin = pin;
  }
  if (singular === 'cliente') {
    dados.ids_locais = Array.isArray(r.ids_locais) ? r.ids_locais.map(String) : [];
    dados.crediario = crediarioDaCliente(r.credito_perfil, r.credito_saldo);
    delete dados.credito_perfil;
    delete dados.credito_saldo;
  }
  if (singular === 'produto') {
    dados.price = num(dados.price);
    dados.card_price = num(dados.card_price);
    dados.promo_price = num(dados.promo_price);
    dados.stock_qty = num(dados.stock_qty);
    dados.stock_fraction = num(dados.stock_fraction);
    // ap-36b: o estoque mínimo desce para o alerta de "abaixo do mínimo" offline.
    dados.stock_min = num(dados.stock_min);
    // So o kit leva as chaves (produto comum desce igual a antes).
    if (dados.kit_modo) {
      dados.kit_componentes = Array.isArray(dados.kit_componentes)
        ? dados.kit_componentes.map((c) => ({
          product_id: String(c.product_id), variant_id: c.variant_id ? String(c.variant_id) : null, quantidade: num(c.quantidade),
        }))
        : [];
    } else {
      delete dados.kit_modo;
      delete dados.kit_componentes;
    }
  }
  if (singular === 'variante') {
    dados.price_override = num(dados.price_override);
    dados.promo_price = num(dados.promo_price);
    dados.stock_qty = num(dados.stock_qty);
  }
  return { id: String(r.id), dados, atualizado_em: atualizadoEm || null };
}

const c2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * ap-30b: o crédito da cliente nesta loja, como desce para o PC.
 *   limite: 0 = sem limite (como a ficha e o servidor);
 *   saldo_devedor: saldo do razão (negativo = crédito a favor);
 *   bloqueado / motivo_bloqueio: bloqueio manual (online recusa a venda).
 */
function crediarioDaCliente(perfil, saldo) {
  const p = perfil && typeof perfil === 'object' ? perfil : null;
  return {
    limite: c2(p ? p.limite : 0),
    saldo_devedor: c2(saldo),
    bloqueado: !!(p && p.status === 'blocked'),
    motivo_bloqueio: p && p.status === 'blocked' ? (p.motivo || null) : null,
  };
}

/**
 * ap-30b: condições do crediário da loja (credit_plan_configs), para o PC
 * mostrar o máximo de parcelas e estimar o débito com juros. Sem a linha:
 * o padrão do servidor (teto geral, juros 0). Tabela ausente: null.
 */
async function crediarioDaLoja(db, companyId) {
  let row = null;
  try {
    const { rows } = await db.query(
      'SELECT max_installments, interest_rate FROM credit_plan_configs WHERE company_id = $1', [companyId]);
    row = rows[0] || null;
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) return null;
    throw e;
  }
  const max = row ? parseInt(row.max_installments, 10) : NaN;
  return {
    max_parcelas: Number.isSafeInteger(max) && max > 0 ? Math.min(max, MAX_INSTALLMENTS_CEILING) : MAX_INSTALLMENTS_CEILING,
    // interest_rate é fração (0,02 = 2%); no contrato vai em pontos (juros_pct).
    juros_pct: row ? Math.round((Number(row.interest_rate) || 0) * 10000) / 100 : 0,
  };
}

function erroEntidade() {
  return new AppError('Entidade inválida.', 400, { code: 'ENTIDADE_INVALIDA', aceitas: Object.keys(ENTIDADES) });
}

function lerTamanho(v) {
  if (v == null || v === '') return PAGINA_PADRAO;
  const n = Number(v);
  if (!Number.isFinite(n)) return PAGINA_PADRAO;
  return Math.min(PAGINA_MAXIMA, Math.max(1, Math.floor(n)));
}

// Token da página: base64url de { u: <último id> }. Não precisa de assinatura:
// a consulta sempre filtra pela empresa da URL; um token torto só muda o ponto
// de partida dentro do que a empresa já pode ver.
function lerPagina(token) {
  if (token == null || token === '') return '00000000-0000-0000-0000-000000000000';
  try {
    const { u } = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8'));
    if (RE_UUID.test(String(u))) return String(u).toLowerCase();
  } catch (_) { /* cai no erro abaixo */ }
  throw new AppError('Página inválida. Recomece a carga desta entidade.', 400, { code: 'PAGINA_INVALIDA' });
}
const tokenDaPagina = (ultimoId) => Buffer.from(JSON.stringify({ u: ultimoId })).toString('base64url');

/**
 * Uma página da carga inicial. Sem `pagina` (primeira página) devolve também
 * o `cursor` do primeiro pull, lido ANTES da leitura da página.
 */
async function snapshot(db, { companyId, deviceId = null, entidade, pagina, limite, env = process.env }) {
  const e = Object.prototype.hasOwnProperty.call(ENTIDADES, entidade) ? ENTIDADES[entidade] : null;
  if (!e) throw erroEntidade();
  const depoisDe = lerPagina(pagina);
  const n = lerTamanho(limite);
  const primeira = !pagina;
  const cursor = primeira ? await cursorDoInstante(db, companyId, { env }) : null;
  const { rows } = await consultar(db, e, 'pagina', [companyId, depoisDe, n + 1]);
  const tem = rows.length > n;
  const itens = (tem ? rows.slice(0, n) : rows).map((r) => paraItem(e.singular, r, deviceId));
  return {
    entidade,
    itens,
    proxima_pagina: tem ? tokenDaPagina(itens[itens.length - 1].id) : null,
    ...(primeira ? { cursor } : {}),
  };
}

/**
 * Novidades desde o cursor, com o estado atual de cada item. Devolve
 * { mudancas, cursor, tem_mais } no formato do contrato.
 */
async function pull(db, { companyId, deviceId = null, cursor, limite, env = process.env }) {
  const lida = await lerMudancas(db, companyId, cursor, limite, { env });

  // Uma entrada por item (cadastro) e por saldo; a ordem final vem do sort.
  const cadastro = new Map(); // "produto:<id>" → { singular, id }
  const saldos = new Map(); // "<produto>|<variante>" → { produto, variante }
  for (const m of lida.mudancas) {
    if (!DA_LISTA[m.entidade]) continue;
    if (m.tipo === 'saldo') {
      const produto = m.entidade === 'variante' ? m.pai_id : m.id;
      const variante = m.entidade === 'variante' ? m.id : null;
      if (!produto) continue;
      const chave = `saldo:${idDoSaldo(produto, variante)}`;
      saldos.set(chave, { produto: String(produto), variante: variante ? String(variante) : null });
    } else {
      const chave = `${m.entidade}:${m.id}`;
      cadastro.set(chave, { singular: m.entidade, id: String(m.id) });
    }
  }

  // Estado atual: uma consulta por entidade.
  const atuais = new Map();
  const porEntidade = {};
  for (const { singular, id } of cadastro.values()) (porEntidade[singular] = porEntidade[singular] || []).push(id);
  for (const [singular, ids] of Object.entries(porEntidade)) {
    const { rows } = await consultar(db, ENTIDADES[DA_LISTA[singular]], 'porIds', [companyId, ids]);
    for (const r of rows) atuais.set(`${singular}:${r.id}`, paraItem(singular, r, deviceId));
  }

  // Saldo atual de quem só mudou de saldo (só de item visível e ativo).
  const saldoAtual = new Map();
  const prodIds = [...new Set([...saldos.values()].filter((s) => !s.variante).map((s) => s.produto))];
  const varIds = [...new Set([...saldos.values()].filter((s) => s.variante).map((s) => s.variante))];
  if (prodIds.length) {
    const { rows } = await db.query(ENTIDADES.produtos.porIds, [companyId, prodIds]);
    for (const r of rows) saldoAtual.set(idDoSaldo(r.id, null), { stock_qty: num(r.stock_qty), stock_fraction: num(r.stock_fraction) });
  }
  if (varIds.length) {
    const { rows } = await db.query(ENTIDADES.variantes.porIds, [companyId, varIds]);
    for (const r of rows) saldoAtual.set(idDoSaldo(r.product_id, r.id), { stock_qty: num(r.stock_qty) });
  }

  // B1: variantes ativas de cada produto que desce como upsert.
  const produtosQueDescem = [...cadastro.values()]
    .filter(({ singular, id }) => singular === 'produto' && atuais.has(`produto:${id}`))
    .map(({ id }) => id);
  if (produtosQueDescem.length) {
    const { rows } = await db.query(ENTIDADES.variantes.doProduto, [companyId, produtosQueDescem]);
    for (const r of rows) {
      const chave = `variante:${r.id}`;
      atuais.set(chave, paraItem('variante', r));
      if (!cadastro.has(chave)) { cadastro.set(chave, { singular: 'variante', id: String(r.id) }); }
    }
  }

  const mudancas = [];
  for (const chave of saldos.keys()) {
    const id = chave.slice('saldo:'.length);
    const dados = saldoAtual.get(id);
    // Saldo de item que não desce (apagado, arquivado, de outra empresa): o
    // cadastro dele já desce como remover; o aparelho ignora o saldo.
    if (dados) mudancas.push({ entidade: 'saldo', acao: 'upsert', id, dados });
  }
  for (const [chave, { singular, id }] of cadastro) {
    const item = atuais.get(chave);
    if (item) mudancas.push({ entidade: singular, acao: 'upsert', id, dados: item.dados });
    else mudancas.push({ entidade: singular, acao: 'remover', id });
  }

  // Ordem fixa (I1): pai antes do filho nos upserts, filho antes do pai nos
  // removers. Cada entrada é o estado atual, a ordem do lote não importa.
  const RANK_UPSERT = { categoria: 0, produto: 1, variante: 2, saldo: 3, cliente: 4, vendedor: 5 };
  const RANK_REMOVER = { variante: 10, produto: 11, categoria: 12, cliente: 13, vendedor: 14 };
  const rank = (m) => (m.acao === 'remover' ? RANK_REMOVER[m.entidade] : RANK_UPSERT[m.entidade]);
  mudancas.sort((a, b) => rank(a) - rank(b));

  // ap-30b: condições do crediário da loja, no fim da descida (tem_mais
  // false). O PC guarda a última que recebeu.
  const crediarioLoja = lida.tem_mais ? undefined : await crediarioDaLoja(db, companyId);

  return {
    mudancas, cursor: lida.proximo_cursor, tem_mais: lida.tem_mais,
    ...(crediarioLoja ? { crediario_loja: crediarioLoja } : {}),
  };
}

function _esquecerTabelaDePin() { for (const k of Object.keys(semTabelaAte)) delete semTabelaAte[k]; }

module.exports = { ENTIDADES, snapshot, pull, idDoSaldo, paraItem, crediarioDaCliente, crediarioDaLoja, lerPagina, tokenDaPagina, _esquecerTabelaDePin };
