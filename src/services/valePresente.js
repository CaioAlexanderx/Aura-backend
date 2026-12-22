// ============================================================
// AURA. — Vale-presente do Caixa (migration 532, 22/12/2026)
//
// A loja vende um valor em reais, ao portador, e recebe ele de volta como
// forma de pagamento. O desenho segue o parecer fiscal de 22/12/2026:
//
//   VENDER o vale não é venda. Não tem nota e não é Faturamento.
//     - sales.total_amount e sale_items ficam só com os PRODUTOS. Tudo o que
//       soma vendas (Painel, limite do MEI, fechamento do mês, comissão,
//       ranking, histórico da cliente, itens da nota) fica certo sem saber que
//       o vale existe. O valor do vale vai em sales.vale_presente_vendido.
//     - venda SÓ de vale: sales.type = 'vale_presente', total 0, sem itens.
//     - o dinheiro que pagou o vale vai em vale_presente_pagamentos, não em
//       sale_payments: sale_payments continua somando o total dos produtos,
//       que é o que a nota leva. O vale sai dos pagamentos na ordem dinheiro,
//       Pix, cartão (`separarPagamentos`).
//     - no Financeiro entra um lançamento na categoria "Vale-presente
//       vendido", fora das somas de receita (utils/valePresenteTexto.js).
//
//   USAR o vale é uma compra como outra qualquer, paga de outro jeito.
//     - sales.total_amount cheio e a receita pdv-sale-<venda> cheia, no dia da
//       compra. O vale não entra em sale_payments (nenhum dinheiro entrou
//       hoje), como o crédito da cliente (services/creditoDaCliente.js).
//     - na nota a forma é vale_presente → tPag 12.
//
// SALDO = soma de vale_presente_movimentos. A baixa trava a linha do vale
// (FOR UPDATE) na transação da venda: duas vendas ao mesmo tempo não gastam o
// mesmo saldo. A repetição da venda pela Idempotency-Key devolve a venda já
// feita antes de chegar aqui, então não baixa de novo.
//
// O vale só vale na loja que vendeu (company_id). Bipado em outra loja do
// mesmo dono, a resposta diz o nome da loja; de outro dono, "não achamos".
// ============================================================
'use strict';

const crypto = require('crypto');
const T = require('../utils/valePresenteTexto');
const { sqlNomeDaLoja } = require('../utils/nomeDaLoja');

const VALOR_MAXIMO = 100000;
const VALES_POR_VENDA = 20;
const PARA_QUEM_MAX = 80;

const CHAVE_LIGADO = 'vale_presente_enabled';
const CHAVE_VALIDADE = 'vale_presente_validade_meses';
const VALIDADE_PADRAO = 12;
const VALIDADE_MIN = 1;
const VALIDADE_MAX = 60;

const HOJE_SP = `(NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;

// Formas que põem dinheiro na loja hoje, na ordem em que o vale sai delas
// (condição 2 do parecer): dinheiro, depois Pix, depois cartão. O que não está
// aqui (nome novo) fica por último.
const ORDEM_DO_ABATE = ['dinheiro', 'pix', 'debito', 'cartao_debito', 'cartao', 'credito', 'cartao_credito'];
// Estas não pagam um vale-presente: não é dinheiro entrando hoje.
const NAO_E_DINHEIRO_DE_HOJE = ['crediario', 'crediario_credito', 'fiado', 'credito_cliente', T.METODO];

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function brl(n) { return 'R$ ' + round2(n).toFixed(2).replace('.', ','); }
const metodoDe = (p) => String((p && p.method) || '').toLowerCase();
const valorDe = (p) => parseFloat(p.value ?? p.amount ?? 0) || 0;

function erro(statusCode, code, message, extra) {
  const e = new Error(message);
  e.statusCode = statusCode;
  e.code = code;
  if (extra) e.extra = extra;
  return e;
}

// ── Configuração da loja ────────────────────────────────────

/** { ligado, validadeMeses } a partir de companies.pdv_settings. Nasce ligado. */
function configDaLoja(pdvSettings) {
  const s = pdvSettings && typeof pdvSettings === 'object' ? pdvSettings : {};
  const n = Number(s[CHAVE_VALIDADE]);
  const ok = Number.isInteger(n) && n >= VALIDADE_MIN && n <= VALIDADE_MAX;
  return { ligado: s[CHAVE_LIGADO] !== false, validadeMeses: ok ? n : VALIDADE_PADRAO };
}

// ── Migration 532 no banco? ─────────────────────────────────
// "Existe" é permanente no processo; "não existe" é reperguntado a cada 60 s.
let _tabelas = null;
let _checadoEm = 0;
async function disponivel(q) {
  if (_tabelas === true) return true;
  if (_tabelas === false && Date.now() - _checadoEm < 60000) return false;
  const { rows } = await q.query(
    `SELECT to_regclass('public.vale_presente_movimentos') IS NOT NULL
        AND to_regclass('public.vale_presente_pagamentos') IS NOT NULL AS ok`
  );
  _tabelas = !!(rows && rows[0] && rows[0].ok);
  _checadoEm = Date.now();
  return _tabelas;
}
function _resetCache() { _tabelas = null; _checadoEm = 0; _erradas.clear(); }

const INDISPONIVEL = () => erro(503, 'VALE_PRESENTE_INDISPONIVEL', 'O vale-presente ainda não está disponível. Tente de novo em instantes.');

/**
 * Leitura que nunca derruba quem chama num banco sem a 532. A conferência vem
 * ANTES: engolir o 42P01 aqui não basta dentro de uma transação, porque o
 * Postgres já a abortou e a consulta seguinte de quem chamou dá 25P02.
 */
async function lerOuVazio(q, sql, params) {
  if (!(await disponivel(q))) return [];
  try {
    const r = await q.query(sql, params);
    return (r && r.rows) || [];
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return [];
    throw e;
  }
}

// ── Limite de códigos errados ───────────────────────────────
// Por loja e pessoa, em memória: 10 erros em 10 minutos. Com 32^8 códigos
// possíveis, adivinhar um exige bilhões de tentativas; o limite corta o script
// sem travar quem só errou uma letra.
const LIMITE_DE_ERROS = 10;
const JANELA_MS = 10 * 60 * 1000;
const _erradas = new Map();
const chaveDoLimite = (companyId, userId) => `${companyId}:${userId || '-'}`;

function errosRecentes(chave, agora) {
  const lista = (_erradas.get(chave) || []).filter((t) => agora - t < JANELA_MS);
  if (lista.length) _erradas.set(chave, lista); else _erradas.delete(chave);
  return lista;
}
function exigirTentativa(companyId, userId, agora = Date.now()) {
  if (errosRecentes(chaveDoLimite(companyId, userId), agora).length >= LIMITE_DE_ERROS) {
    throw erro(429, 'VALE_MUITAS_TENTATIVAS', 'Muitas tentativas com código errado. Espere alguns minutos e tente de novo.');
  }
}
function registrarErro(companyId, userId, agora = Date.now()) {
  const chave = chaveDoLimite(companyId, userId);
  const lista = errosRecentes(chave, agora);
  lista.push(agora);
  _erradas.set(chave, lista);
  if (_erradas.size > 5000) for (const k of [..._erradas.keys()]) errosRecentes(k, agora);
}

// ── Corpo da venda ──────────────────────────────────────────

/**
 * Os vales vendidos nesta venda: body.vales_presente = [{ valor, para_quem? }].
 * Só valor (condição 9): linha amarrada a um produto é recusada.
 */
function vendidosDoCorpo(body) {
  const raw = body && body.vales_presente;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw erro(400, 'VALE_INVALIDO', 'vales_presente deve ser uma lista.');
  if (raw.length > VALES_POR_VENDA) {
    throw erro(400, 'VALE_INVALIDO', `Até ${VALES_POR_VENDA} vales-presente por venda.`);
  }
  return raw.map((v) => {
    if (!v || typeof v !== 'object') throw erro(400, 'VALE_INVALIDO', 'Vale-presente inválido.');
    if (v.product_id || v.variant_id || v.sale_item_id) {
      throw erro(422, 'VALE_SO_POR_VALOR', 'O vale-presente é sempre um valor em reais, nunca um produto.');
    }
    const n = typeof v.valor === 'boolean' ? NaN : Number(v.valor);
    const valor = round2(n);
    if (!Number.isFinite(n) || valor < 0.01 || valor > VALOR_MAXIMO) {
      throw erro(400, 'VALE_VALOR_INVALIDO', 'Informe o valor do vale-presente.');
    }
    const nome = v.para_quem == null ? '' : String(v.para_quem).replace(/\s+/g, ' ').trim().slice(0, PARA_QUEM_MAX);
    return { valor, paraQuem: nome || null };
  });
}

/**
 * Os vales usados para pagar. Em `payments`, a linha
 *   { method: 'vale_presente', value, codigo, aceitar_vencido? };
 * ou, venda inteira no vale, payment_method 'vale_presente' + body.vale_presente
 * { codigo, aceitar_vencido? } (aí o valor é o que falta pagar: valor null).
 */
function usosDoCorpo(body) {
  const { payments, payment_method } = body || {};
  const lista = Array.isArray(payments) && payments.length > 0 ? payments : null;
  const linhas = lista
    ? lista.filter((p) => metodoDe(p) === T.METODO && valorDe(p) > 0)
      .map((p) => ({ codigo: p.codigo, valor: round2(valorDe(p)), aceitarVencido: p.aceitar_vencido === true }))
    : String(payment_method || '').toLowerCase() === T.METODO
      ? [{ codigo: (body.vale_presente || {}).codigo, valor: null, aceitarVencido: (body.vale_presente || {}).aceitar_vencido === true }]
      : [];
  // O mesmo vale em duas linhas vira uma (uma baixa por vale e venda).
  const porCodigo = new Map();
  for (const u of linhas) {
    const codigo = T.normalizarCodigo(u.codigo);
    const chave = codigo || '';
    const ja = porCodigo.get(chave);
    if (ja) {
      ja.valor = round2((ja.valor || 0) + (u.valor || 0));
      ja.aceitarVencido = ja.aceitarVencido || u.aceitarVencido;
    } else porCodigo.set(chave, { codigo, valor: u.valor, aceitarVencido: u.aceitarVencido });
  }
  return [...porCodigo.values()];
}

/** O que não é vale nem dívida: o dinheiro que entra hoje. */
function dinheiroDeHoje(payments) {
  return (payments || [])
    .filter((p) => !NAO_E_DINHEIRO_DE_HOJE.includes(metodoDe(p)) && valorDe(p) > 0)
    .map((p) => ({ method: p.method, amount: round2(valorDe(p)) }));
}

/**
 * Divide o dinheiro de hoje entre os produtos e o vale vendido (condição 2):
 * o vale sai do dinheiro, depois do Pix, depois do cartão. Em centavos: a soma
 * das duas listas é sempre a soma de entrada.
 */
function separarPagamentos(pagamentos, valorDosVales) {
  const daVenda = pagamentos.map((p) => ({ method: p.method, c: Math.round(p.amount * 100) }));
  const ordem = daVenda
    .map((p, i) => ({ i, peso: ORDEM_DO_ABATE.indexOf(String(p.method || '').toLowerCase()) }))
    .sort((a, b) => ((a.peso < 0 ? 99 : a.peso) - (b.peso < 0 ? 99 : b.peso)) || (a.i - b.i));
  let falta = Math.round(valorDosVales * 100);
  const dosVales = [];
  for (const { i } of ordem) {
    if (falta <= 0) break;
    const tira = Math.min(daVenda[i].c, falta);
    if (tira <= 0) continue;
    daVenda[i].c -= tira;
    falta -= tira;
    dosVales.push({ method: daVenda[i].method, amount: tira / 100 });
  }
  return {
    daVenda: daVenda.filter((p) => p.c > 0).map((p) => ({ method: p.method, amount: p.c / 100 })),
    dosVales,
    faltou: falta / 100,
  };
}

// ── Leitura do vale ─────────────────────────────────────────

const COLUNAS = `v.id, v.company_id, v.codigo, v.valor_inicial, v.para_quem, v.sale_id, v.cancelado_em,
       to_char(v.valido_ate, 'YYYY-MM-DD') AS valido_ate, (v.valido_ate < ${HOJE_SP}) AS vencido`;

async function saldoDoVale(q, valeId) {
  const { rows } = await q.query(
    `SELECT COALESCE(SUM(valor), 0) AS saldo,
            to_char(MAX(created_at) FILTER (WHERE tipo = 'uso') AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS usado_em
       FROM vale_presente_movimentos WHERE vale_id = $1`,
    [valeId]
  );
  return { saldo: round2(rows[0] && rows[0].saldo), usadoEm: (rows[0] && rows[0].usado_em) || null };
}

/** O nome da loja dona do vale, só quando é do mesmo dono de `companyId`. */
async function lojaDoMesmoDono(q, companyId, outraId) {
  const { rows } = await q.query(
    `SELECT ${sqlNomeDaLoja('d')} AS nome
       FROM companies d JOIN companies c ON c.id = $1
      WHERE d.id = $2
        AND COALESCE(NULLIF(d.billing_owner_company_id, d.id), d.id)
          = COALESCE(NULLIF(c.billing_owner_company_id, c.id), c.id)`,
    [companyId, outraId]
  );
  return rows.length ? (rows[0].nome || '') : null;
}

/**
 * Acha o vale pelo código para usar nesta loja. `travar` segura a linha até o
 * fim da transação. Lança VALE_NAO_ENCONTRADO, VALE_DE_OUTRA_LOJA ou
 * VALE_SEM_SALDO. Vencido NÃO é erro aqui: volta com `vencido: true` e quem
 * chama decide (a loja pode aceitar).
 */
async function buscar(q, { companyId, codigo, userId = null, travar = false }) {
  exigirTentativa(companyId, userId);
  const naoAchou = () => {
    registrarErro(companyId, userId);
    return erro(404, 'VALE_NAO_ENCONTRADO', 'Não achamos este vale-presente');
  };
  const limpo = T.normalizarCodigo(codigo);
  if (!limpo) throw naoAchou();
  const { rows } = await q.query(
    `SELECT ${COLUNAS} FROM vales_presente v WHERE v.codigo = $1${travar ? ' FOR UPDATE' : ''}`,
    [limpo]
  );
  const v = rows[0];
  if (!v || v.cancelado_em) throw naoAchou();
  if (String(v.company_id) !== String(companyId)) {
    const loja = await lojaDoMesmoDono(q, companyId, v.company_id);
    if (loja === null) throw naoAchou();
    throw erro(409, 'VALE_DE_OUTRA_LOJA', `Este vale-presente é da loja ${loja}`, { loja });
  }
  // Depois da trava, em outra consulta: em READ COMMITTED a soma feita no
  // mesmo comando do FOR UPDATE veria o saldo de antes da espera.
  const { saldo, usadoEm } = await saldoDoVale(q, v.id);
  if (!(saldo > 0.004)) {
    throw erro(409, 'VALE_SEM_SALDO', 'Este vale-presente já foi usado', { usado_em: usadoEm });
  }
  return {
    id: v.id,
    codigo: v.codigo,
    valorInicial: round2(v.valor_inicial),
    paraQuem: v.para_quem || null,
    validoAte: v.valido_ate,
    vencido: v.vencido === true,
    saldo,
  };
}

/** O vale na resposta da API. */
function paraResposta(v) {
  return {
    codigo: T.codigoVisivel(v.codigo),
    qr: T.conteudoDoQr(v.codigo),
    valor_inicial: v.valorInicial,
    saldo: v.saldo,
    para_quem: v.paraQuem,
    valido_ate: v.validoAte,
    vencido: v.vencido,
  };
}

/**
 * Confere e trava os vales que pagam a compra. `aPagar` é o teto (total dos
 * produtos menos crediário, sinal e crédito). Devolve { total, itens }.
 */
async function conferirUso(client, { companyId, userId, usos, aPagar }) {
  const itens = [];
  let resto = round2(aPagar);
  // Mesma ordem em toda venda: dois vales em duas vendas não se travam.
  for (const u of [...usos].sort((a, b) => String(a.codigo).localeCompare(String(b.codigo)))) {
    const vale = await buscar(client, { companyId, codigo: u.codigo || '', userId, travar: true });
    if (vale.vencido && !u.aceitarVencido) {
      throw erro(422, 'VALE_VENCIDO', `Este vale-presente venceu em ${T.dataBr(vale.validoAte).slice(0, 5)}`, {
        vale_presente: paraResposta(vale),
      });
    }
    const valor = u.valor === null ? resto : u.valor;
    if (u.valor === null && valor > vale.saldo + 0.004) {
      throw erro(422, 'VALE_SALDO_INSUFICIENTE', `Este vale-presente tem ${brl(vale.saldo)} de saldo.`, { saldo: vale.saldo });
    }
    if (!(valor > 0)) throw erro(422, 'VALE_VALOR_INVALIDO', 'Não há valor a pagar com o vale-presente.');
    if (valor > vale.saldo + 0.004) {
      throw erro(422, 'VALE_SALDO_INSUFICIENTE', `Este vale-presente tem ${brl(vale.saldo)} de saldo.`, { saldo: vale.saldo });
    }
    if (valor > resto + 0.004) {
      throw erro(422, 'VALE_MAIOR_QUE_VENDA', `O valor do vale-presente passa do que falta pagar (${brl(resto)}).`, { falta_pagar: resto });
    }
    itens.push({ vale, valor: round2(valor) });
    resto = round2(resto - valor);
  }
  return { total: round2(itens.reduce((s, i) => s + i.valor, 0)), itens };
}

// ── Vender ──────────────────────────────────────────────────

function gerarCodigo() {
  let s = '';
  for (let i = 0; i < T.TAMANHO; i++) s += T.ALFABETO[crypto.randomInt(T.ALFABETO.length)];
  return s;
}

async function inserirVale(client, dados) {
  // Colisão de código (1 em trilhões): sorteia outro, sem erro na transação.
  for (let tentativa = 0; tentativa < 5; tentativa++) {
    const { rows } = await client.query(
      `INSERT INTO vales_presente (company_id, codigo, valor_inicial, para_quem, valido_ate, sale_id, comprador_id, created_by)
       VALUES ($1, $2, $3, $4, (COALESCE($5::date, ${HOJE_SP}) + make_interval(months => $6))::date, $7, $8, $9)
       ON CONFLICT (codigo) DO NOTHING
       RETURNING id, codigo, to_char(valido_ate, 'YYYY-MM-DD') AS valido_ate`,
      [dados.companyId, gerarCodigo(), dados.valor, dados.paraQuem, dados.dataDaVenda || null,
        dados.validadeMeses, dados.saleId, dados.compradorId || null, dados.userId || null]
    );
    if (rows.length) return rows[0];
  }
  throw new Error('vale-presente: não foi possível gerar um código');
}

/**
 * Grava os vales vendidos: os vales com o saldo, em que forma o dinheiro
 * entrou, a marca na venda e a entrada no Financeiro. Na transação da venda.
 */
async function gravarVendidos(client, {
  companyId, userId, sale, vendidos, pagamentos, sessaoId, compradorId, validadeMeses, soVale, dataDaVenda,
}) {
  const total = round2(vendidos.reduce((s, v) => s + v.valor, 0));
  const criados = [];
  for (const v of vendidos) {
    const vale = await inserirVale(client, {
      companyId, userId, valor: v.valor, paraQuem: v.paraQuem, saleId: sale.id, compradorId, validadeMeses, dataDaVenda,
    });
    await client.query(
      `INSERT INTO vale_presente_movimentos (company_id, vale_id, tipo, valor, sale_id, created_by)
       VALUES ($1, $2, 'venda', $3, $4, $5)`,
      [companyId, vale.id, v.valor, sale.id, userId || null]
    );
    criados.push(paraResposta({
      codigo: vale.codigo, valorInicial: v.valor, saldo: v.valor, paraQuem: v.paraQuem, validoAte: vale.valido_ate, vencido: false,
    }));
  }
  for (const p of pagamentos) {
    await client.query(
      `INSERT INTO vale_presente_pagamentos (company_id, sale_id, method, amount, sessao_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [companyId, sale.id, p.method, p.amount, sessaoId || null]
    );
  }
  await client.query(
    `UPDATE sales SET vale_presente_vendido = $1${soVale ? `, type = '${T.TIPO_DA_VENDA}'` : ''}
      WHERE id = $2 AND company_id = $3`,
    [total, sale.id, companyId]
  );
  sale.vale_presente_vendido = total;
  if (soVale) sale.type = T.TIPO_DA_VENDA;
  await client.query(
    `INSERT INTO transactions
       (company_id, type, status, amount, description, category, due_date, paid_at, created_by, idempotency_key)
     VALUES ($1, 'income', 'confirmed', $2, $3, $4, COALESCE($5::date, ${HOJE_SP}), NOW(), $6, $7)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [companyId, total, `${T.CATEGORIA} (${pagamentos.map((p) => p.method).join(', ')})`, T.CATEGORIA,
      dataDaVenda || null, userId || null, T.chaveDoLancamento(sale.id)]
  );
  return criados;
}

/** Baixa dos vales usados, na transação da venda (depois do `conferirUso`). */
async function gravarUso(client, { companyId, userId, saleId, uso }) {
  const usados = [];
  for (const { vale, valor } of uso.itens) {
    await client.query(
      `INSERT INTO vale_presente_movimentos (company_id, vale_id, tipo, valor, sale_id, created_by)
       VALUES ($1, $2, 'uso', $3, $4, $5)`,
      [companyId, vale.id, -valor, saleId, userId || null]
    );
    usados.push({ ...paraResposta({ ...vale, saldo: round2(vale.saldo - valor) }), usado: valor });
  }
  return usados;
}

// ── Devolver ao vale ────────────────────────────────────────

/**
 * De que vales vieram as compras `saleIds` e quanto de cada uma ainda pode
 * voltar. Sobe a cadeia de trocas: quem comprou com o vale, trocou e agora
 * devolve a peça da troca recebe no vale da compra original.
 */
async function usosQueVoltam(q, saleIds, travar = false) {
  const ids = (saleIds || []).filter(Boolean);
  if (!ids.length) return [];
  const rows = await lerOuVazio(q,
    `WITH RECURSIVE origem AS (
       SELECT x.id, 0 AS nivel FROM unnest($1::uuid[]) AS x(id)
       UNION
       SELECT tri.original_sale_id, o.nivel + 1
         FROM origem o
         JOIN troca_returned_items tri ON tri.troca_sale_id = o.id
        WHERE tri.original_sale_id IS NOT NULL AND o.nivel < 20
     ), vendas AS (SELECT id, MIN(nivel) AS nivel FROM origem GROUP BY id)
     SELECT m.vale_id, vendas.id AS venda_id, vendas.nivel, v.codigo, v.company_id, v.valor_inicial, v.para_quem,
            to_char(v.valido_ate, 'YYYY-MM-DD') AS valido_ate, (v.valido_ate < ${HOJE_SP}) AS vencido,
            -SUM(m.valor) - COALESCE((
              SELECT SUM(d.valor) FROM vale_presente_movimentos d
               WHERE d.vale_id = m.vale_id AND d.venda_usada_id = vendas.id
                 AND d.tipo IN ('devolucao', 'devolucao_desfeita')), 0) AS disponivel
       FROM vendas
       JOIN vale_presente_movimentos m ON m.sale_id = vendas.id AND m.tipo IN ('uso', 'uso_desfeito')
       JOIN vales_presente v ON v.id = m.vale_id
      GROUP BY m.vale_id, vendas.id, vendas.nivel, v.codigo, v.company_id, v.valor_inicial, v.para_quem, v.valido_ate
      ORDER BY vendas.nivel, v.codigo`,
    [ids]);
  const uteis = rows.filter((r) => round2(r.disponivel) > 0.004);
  if (travar && uteis.length) {
    await q.query(
      `SELECT id FROM vales_presente WHERE id = ANY($1::uuid[]) ORDER BY codigo FOR UPDATE`,
      [[...new Set(uteis.map((r) => r.vale_id))]]
    );
    // Relê com a trava: outra devolução pode ter acabado de devolver.
    return usosQueVoltam(q, saleIds, false);
  }
  return uteis.map((r) => ({ ...r, disponivel: round2(r.disponivel) }));
}

/** Quanto desta devolução volta para o vale-presente (0 = compra sem vale). */
// `jaPlanejado`: itens de outra venda da mesma troca que ja tiram do mesmo uso.
async function planejarDevolucao(client, { saleIds, valor, jaPlanejado = [] }) {
  if (!(valor > 0.004) || !(await disponivel(client))) return { total: 0, itens: [] };
  let resto = round2(valor);
  const itens = [];
  for (const u of await usosQueVoltam(client, saleIds, true)) {
    if (resto <= 0.004) break;
    const usado = jaPlanejado
      .filter((p) => p.uso.vale_id === u.vale_id && p.uso.venda_id === u.venda_id)
      .reduce((s, p) => s + p.valor, 0);
    const volta = round2(Math.min(resto, u.disponivel - usado));
    if (volta <= 0.004) continue;
    itens.push({ uso: u, valor: volta });
    resto = round2(resto - volta);
  }
  return { total: round2(valor - resto), itens };
}

async function gravarDevolucao(client, { plano, saleId, userId }) {
  const voltaram = [];
  // Um lancamento por vale e compra, mesmo com duas vendas de origem.
  const juntos = new Map();
  for (const i of plano.itens) {
    const k = i.uso.vale_id + ':' + i.uso.venda_id;
    juntos.set(k, { uso: i.uso, valor: round2((juntos.get(k) ? juntos.get(k).valor : 0) + i.valor) });
  }
  for (const { uso, valor } of juntos.values()) {
    await client.query(
      `INSERT INTO vale_presente_movimentos (company_id, vale_id, tipo, valor, sale_id, venda_usada_id, created_by)
       VALUES ($1, $2, 'devolucao', $3, $4, $5, $6)`,
      [uso.company_id, uso.vale_id, valor, saleId, uso.venda_id, userId || null]
    );
    const { saldo } = await saldoDoVale(client, uso.vale_id);
    voltaram.push({
      ...paraResposta({
        codigo: uso.codigo, valorInicial: round2(uso.valor_inicial), saldo, paraQuem: uso.para_quem || null,
        validoAte: uso.valido_ate, vencido: uso.vencido === true,
      }),
      devolvido: valor,
    });
  }
  return voltaram;
}

/**
 * Para a tela da troca: quanto de cada venda volta para um vale-presente se
 * for devolvida agora, e para qual. Map(venda → { valor, codigo }).
 */
async function voltaPorVenda(q, saleIds) {
  const mapa = new Map();
  if (!saleIds || !saleIds.length) return mapa;
  const rows = await lerOuVazio(q,
    `WITH RECURSIVE origem AS (
       SELECT x.id AS raiz, x.id, 0 AS nivel FROM unnest($1::uuid[]) AS x(id)
       UNION
       SELECT o.raiz, tri.original_sale_id, o.nivel + 1
         FROM origem o JOIN troca_returned_items tri ON tri.troca_sale_id = o.id
        WHERE tri.original_sale_id IS NOT NULL AND o.nivel < 20
     ), v AS (SELECT DISTINCT raiz, id FROM origem),
     usos AS (
       SELECT v.raiz, m.vale_id, v.id AS venda_id, -SUM(m.valor) AS usado
         FROM v JOIN vale_presente_movimentos m ON m.sale_id = v.id AND m.tipo IN ('uso', 'uso_desfeito')
        GROUP BY v.raiz, m.vale_id, v.id
     )
     SELECT u.raiz, vp.codigo,
            u.usado - COALESCE((SELECT SUM(d.valor) FROM vale_presente_movimentos d
                                 WHERE d.vale_id = u.vale_id AND d.venda_usada_id = u.venda_id
                                   AND d.tipo IN ('devolucao', 'devolucao_desfeita')), 0) AS disponivel
       FROM usos u JOIN vales_presente vp ON vp.id = u.vale_id`,
    [saleIds]);
  for (const r of rows) {
    const valor = round2(r.disponivel);
    if (!(valor > 0)) continue;
    const ja = mapa.get(String(r.raiz));
    mapa.set(String(r.raiz), { valor: round2((ja ? ja.valor : 0) + valor), codigo: ja ? ja.codigo : T.codigoVisivel(r.codigo) });
  }
  return mapa;
}

// ── Cancelar a venda, a troca ou a devolução ────────────────

/**
 * Desfaz o que a venda fez com vales, na transação do cancelamento e antes de
 * marcar a venda como cancelada:
 *   - vendeu um vale: só com o saldo intacto (critério 9). Usado → 409
 *     VALE_JA_USADO e nada é cancelado. O vale deixa de existir para o Caixa,
 *     e a entrada do Financeiro sai junto (sem nota e sem efeito no
 *     Faturamento, condição 8);
 *   - foi paga com um vale: o saldo volta (menos o que uma devolução já
 *     devolveu);
 *   - devolveu para um vale: o valor sai de novo; se já foi gasto → 409.
 * Venda sem vale: uma consulta, nada gravado.
 */
async function desfazerDaVenda(client, { companyId, saleId, userId }) {
  if (!(await disponivel(client))) return null;
  const { rows: tocados } = await client.query(
    `SELECT v.id, v.codigo, v.valor_inicial, v.cancelado_em, (v.sale_id = $1) AS vendido_aqui
       FROM vales_presente v
      WHERE v.sale_id = $1 OR v.id IN (SELECT m.vale_id FROM vale_presente_movimentos m WHERE m.sale_id = $1)
      ORDER BY v.codigo
        FOR UPDATE`,
    [saleId]
  );
  if (!tocados || !tocados.length) return null;
  const resumo = { vales_cancelados: 0, saldo_devolvido: 0, devolucao_desfeita: 0 };
  const jaUsado = (code) => {
    const e = erro(409, code, 'O vale-presente já foi usado. Por isso a venda não pode ser cancelada.');
    // Formato que o /sales/:id/cancel repassa com code e status.
    e.isRefundError = true;
    e.status = 409;
    e.body = { error: e.message, code };
    return e;
  };
  const lancar = (valeId, tipo, valor, vendaUsadaId = null) => client.query(
    `INSERT INTO vale_presente_movimentos (company_id, vale_id, tipo, valor, sale_id, venda_usada_id, created_by)
     SELECT v.company_id, v.id, $2, $3, $4, $5, $6 FROM vales_presente v WHERE v.id = $1`,
    [valeId, tipo, valor, saleId, vendaUsadaId, userId || null]
  );

  for (const v of tocados) {
    const { saldo } = await saldoDoVale(client, v.id);
    if (v.vendido_aqui && !v.cancelado_em) {
      if (Math.abs(saldo - round2(v.valor_inicial)) > 0.004) throw jaUsado('VALE_JA_USADO');
      await lancar(v.id, 'cancelamento', -round2(v.valor_inicial));
      await client.query(`UPDATE vales_presente SET cancelado_em = NOW() WHERE id = $1`, [v.id]);
      resumo.vales_cancelados += 1;
    }
    const { rows: [m] } = await client.query(
      `SELECT COALESCE(-SUM(valor) FILTER (WHERE sale_id = $2 AND tipo IN ('uso', 'uso_desfeito')), 0)
            - COALESCE(SUM(valor) FILTER (WHERE venda_usada_id = $2 AND tipo IN ('devolucao', 'devolucao_desfeita')), 0) AS usado
         FROM vale_presente_movimentos WHERE vale_id = $1`,
      [v.id, saleId]
    );
    const usado = round2(m.usado);
    if (usado > 0.004) {
      await lancar(v.id, 'uso_desfeito', usado);
      resumo.saldo_devolvido = round2(resumo.saldo_devolvido + usado);
    }
    const { rows: voltou } = await client.query(
      `SELECT venda_usada_id, SUM(valor) AS valor FROM vale_presente_movimentos
        WHERE vale_id = $1 AND sale_id = $2 AND tipo IN ('devolucao', 'devolucao_desfeita')
        GROUP BY venda_usada_id HAVING SUM(valor) > 0`,
      [v.id, saleId]
    );
    const total = round2(voltou.reduce((s, r) => s + Number(r.valor), 0));
    if (total > 0.004) {
      if (saldo < total - 0.004) throw jaUsado('VALE_JA_USADO');
      for (const r of voltou) await lancar(v.id, 'devolucao_desfeita', -round2(r.valor), r.venda_usada_id);
      resumo.devolucao_desfeita = round2(resumo.devolucao_desfeita + total);
    }
  }
  await client.query(`DELETE FROM vale_presente_pagamentos WHERE sale_id = $1`, [saleId]);
  await client.query(
    `DELETE FROM transactions WHERE company_id = $1 AND idempotency_key = ANY($2::text[])`,
    [companyId, [T.chaveDoLancamento(saleId), T.chaveDaDevolucao(saleId)]]
  );
  return resumo;
}

// ── Leituras de uma venda ───────────────────────────────────

/**
 * O vale-presente numa venda, para o detalhe, o cupom, a 2ª via e a nota:
 *   { vendidos, usados, devolvidos, pagamentos } ou null quando não há nada.
 * O saldo é o de agora. Defensivo ao banco sem a 532 (null).
 */
async function daVenda(q, { companyId, saleId }) {
  const rows = await lerOuVazio(q,
    `SELECT v.codigo, v.valor_inicial, v.para_quem, to_char(v.valido_ate, 'YYYY-MM-DD') AS valido_ate,
            (v.valido_ate < ${HOJE_SP}) AS vencido, v.cancelado_em, (v.sale_id = $1) AS vendido_aqui,
            v.comprador_id, comp.name AS comprador,
            COALESCE((SELECT SUM(m.valor) FROM vale_presente_movimentos m WHERE m.vale_id = v.id), 0) AS saldo,
            COALESCE((SELECT -SUM(m.valor) FROM vale_presente_movimentos m
                       WHERE m.vale_id = v.id AND m.sale_id = $1 AND m.tipo = 'uso'), 0) AS usado,
            COALESCE((SELECT SUM(m.valor) FROM vale_presente_movimentos m
                       WHERE m.vale_id = v.id AND m.sale_id = $1 AND m.tipo = 'devolucao'), 0) AS voltou
       FROM vales_presente v
       LEFT JOIN customers comp ON comp.id = v.comprador_id
      WHERE v.id IN (SELECT m.vale_id FROM vale_presente_movimentos m JOIN sales s ON s.id = m.sale_id
                      WHERE m.sale_id = $1 AND (s.company_id = $2 OR m.company_id = $2))
      ORDER BY v.created_at, v.codigo`,
    [saleId, companyId]);
  if (!rows.length) return null;
  const pagamentos = await lerOuVazio(q,
    `SELECT method, amount FROM vale_presente_pagamentos WHERE sale_id = $1 ORDER BY created_at, id`, [saleId]);
  const montar = (r) => ({
    ...paraResposta({
      codigo: r.codigo, valorInicial: round2(r.valor_inicial), saldo: round2(r.saldo), paraQuem: r.para_quem || null,
      validoAte: r.valido_ate, vencido: r.vencido === true,
    }),
    cancelado: !!r.cancelado_em,
  });
  const deQuem = rows.find((r) => r.vendido_aqui && r.comprador);
  return {
    vendidos: rows.filter((r) => r.vendido_aqui).map(montar),
    usados: rows.filter((r) => Number(r.usado) > 0).map((r) => ({ ...montar(r), usado: round2(r.usado) })),
    devolvidos: rows.filter((r) => Number(r.voltou) > 0).map((r) => ({ ...montar(r), devolvido: round2(r.voltou) })),
    pagamentos: pagamentos.map((p) => ({ method: p.method, amount: round2(p.amount) })),
    ...(deQuem ? { comprador: { id: deQuem.comprador_id, name: deQuem.comprador } } : {}),
  };
}

/** Quanto da venda foi pago com vale-presente (0 quando não foi). */
async function usadoNaVenda(q, { saleId }) {
  const rows = await lerOuVazio(q,
    `SELECT COALESCE(-SUM(valor), 0) AS total FROM vale_presente_movimentos WHERE sale_id = $1 AND tipo IN ('uso', 'uso_desfeito')`,
    [saleId]);
  return round2(rows[0] && rows[0].total);
}

/**
 * A parte paga com vale, no formato da nota (vale_presente → tPag 12):
 * [{ method: 'vale_presente', value }], ou [] quando não houve. sale_payments
 * tem só o dinheiro novo, então somando os dois dá o total dos produtos.
 * Uma devolução posterior não muda a forma da venda: não entra na conta.
 */
async function pagamentoDaVendaNoVale(q, { saleId }) {
  const value = await usadoNaVenda(q, { saleId });
  return value > 0 ? [{ method: T.METODO, value }] : [];
}

// ── Fechamento do caixa ─────────────────────────────────────

/** Quanto das compras do período ($1 loja, $2 de, $3 até) foi pago com vale. Troca fica nas trocas. */
const SQL_USADO_NO_CAIXA = `(SELECT COALESCE(-SUM(m.valor), 0) FROM vale_presente_movimentos m JOIN sales vs ON vs.id = m.sale_id
        WHERE m.company_id = $1 AND m.tipo = 'uso' AND m.created_at >= $2 AND m.created_at < $3
          AND COALESCE(vs.type, 'sale') = 'sale' AND COALESCE(vs.status, 'completed') <> 'cancelled')`;

/** Compras do período pagas inteiras com vale: não têm linha em sale_payments. */
async function comprasSoNoVale(q, { companyId, de, ate }) {
  const rows = await lerOuVazio(q,
    `SELECT COUNT(*)::int AS n FROM (
       SELECT s.id FROM vale_presente_movimentos m JOIN sales s ON s.id = m.sale_id
        WHERE m.company_id = $1 AND m.tipo = 'uso' AND m.created_at >= $2 AND m.created_at < $3
          AND COALESCE(s.type, 'sale') = 'sale' AND COALESCE(s.status, 'completed') <> 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = s.id)
        GROUP BY s.id, s.total_amount HAVING -SUM(m.valor) >= s.total_amount - 0.005) x`,
    [companyId, de, ate]);
  return (rows[0] && rows[0].n) || 0;
}

/** Map(troca → { pago_com_vale?, devolvido_ao_vale? }), só com o que houve. */
async function valeNasTrocas(q, ids) {
  const rows = await lerOuVazio(q,
    `SELECT sale_id, COALESCE(-SUM(valor) FILTER (WHERE tipo = 'uso'), 0) AS pago,
            COALESCE(SUM(valor) FILTER (WHERE tipo = 'devolucao'), 0) AS voltou
       FROM vale_presente_movimentos WHERE sale_id = ANY($1::uuid[]) GROUP BY sale_id`, [ids]);
  return new Map(rows.map((r) => [r.sale_id, {
    ...(round2(r.pago) > 0 ? { pago_com_vale: round2(r.pago) } : {}),
    ...(round2(r.voltou) > 0 ? { devolvido_ao_vale: round2(r.voltou) } : {}),
  }]));
}

// ── Venda com vale não se edita ─────────────────────────────

// A frase e o código ficam só aqui: "Editar venda", os produtos e o lançamento
// da venda no Financeiro respondem a mesma coisa.
const CODIGO_VENDA_COM_VALE = 'GIFT_CARD_SALE';
const FRASE_VENDA_COM_VALE = 'Esta venda tem vale-presente, então os produtos, a forma de pagamento e o cliente ficam como estão. Para corrigir, cancele a venda e faça de novo.';
// O vale vendido aqui já foi gasto: a venda também não se cancela (VALE_JA_USADO).
const FRASE_VALE_JA_USADO = 'O vale-presente desta venda já foi usado, então ela fica como está.';
/** Corpo do 409 das rotas; estado = o que vendaComVale respondeu. */
const recusaDaVendaComVale = (estado) => ({
  error: estado && estado.ja_usado ? FRASE_VALE_JA_USADO : FRASE_VENDA_COM_VALE, code: CODIGO_VENDA_COM_VALE,
});

/** O 409 do lançamento da venda DO vale; a chave diz qual venda. */
async function recusaDoLancamentoDoVale(q, { companyId, chave }) {
  const estado = await vendaComVale(q, { companyId, saleId: String(chave).slice(T.chaveDoLancamento('').length) });
  return {
    error: 'Este lançamento vem da venda de um vale-presente no Caixa e não se edita por aqui. ' +
      (estado && estado.ja_usado ? 'O vale-presente já foi usado, então ele fica como está.' : 'Para desfazer, cancele a venda.'),
    code: 'VALE_LANCAMENTO_DERIVADO',
  };
}

const SQL_TEM_VALE = `(COALESCE((to_jsonb(s)->>'vale_presente_vendido')::numeric, 0) > 0
        OR EXISTS (SELECT 1 FROM vale_presente_movimentos m WHERE m.sale_id = s.id AND m.tipo = 'uso'))`;
// A mesma regra do cancelamento: o vale vendido aqui sem o saldo intacto.
const SQL_JA_USADO = `EXISTS (SELECT 1 FROM vales_presente v WHERE v.sale_id = s.id AND v.cancelado_em IS NULL
        AND v.valor_inicial <> (SELECT COALESCE(SUM(m.valor), 0) FROM vale_presente_movimentos m WHERE m.vale_id = v.id))`;

/** A venda vendeu ou usou vale-presente? { ja_usado } ou null. */
async function vendaComVale(q, { companyId, saleId }) {
  const rows = await lerOuVazio(q,
    `SELECT ${SQL_JA_USADO} AS ja_usado FROM sales s WHERE s.id = $1 AND s.company_id = $2 AND ${SQL_TEM_VALE}`, [saleId, companyId]);
  return rows[0] || null;
}

/**
 * O lançamento (receita ou "A Receber") de uma venda que vendeu ou usou vale:
 * os campos que não podem mudar, ou null quando é qualquer outro lançamento.
 */
async function lancamentoDeVendaComVale(q, { companyId, txId }) {
  const rows = await lerOuVazio(q,
    `SELECT t.amount, t.type, t.status, t.payment_method, s.payment_method AS forma_da_venda,
            to_char(t.due_date, 'YYYY-MM-DD') AS due_date,
            to_char(t.paid_at AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS paid_at,
            ${SQL_JA_USADO} AS ja_usado
       FROM transactions t
       JOIN sales s ON s.company_id = t.company_id
        AND s.id = substring(t.idempotency_key from
          '^pdv-(?:sale|credit-receivable)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})')::uuid
      WHERE t.id = $1 AND t.company_id = $2 AND ${SQL_TEM_VALE}`, [txId, companyId]);
  return rows[0] || null;
}

// ── Nota fiscal ─────────────────────────────────────────────

/** Leitura só de `sales`, sem tabela nem coluna da 532: nada a conferir antes. */
async function lerVenda(q, sql, params) {
  const r = await q.query(sql, params);
  return (r && r.rows) || [];
}

/** Linha do carrinho que é um vale-presente, não um produto. */
function linhaDeVale(it) {
  if (!it || typeof it !== 'object') return false;
  return it.vale_presente === true || String(it.unit || '').toLowerCase() === T.METODO;
}

/**
 * Condição 1 do parecer: venda só de vale-presente não tem nota. `items` já
 * sem as linhas de vale; `tirou` = havia linhas de vale no corpo. Só consulta
 * o banco quando não sobrou nenhum item.
 */
async function vendaSoDeVale(q, { companyId, saleId, items, tirou }) {
  if (Array.isArray(items) && items.length > 0) return false;
  if (tirou) return true;
  if (!saleId) return false;
  const rows = await lerVenda(q,
    `SELECT type FROM sales WHERE id::text = $1 AND company_id = $2`, [String(saleId), companyId]);
  return !!(rows[0] && rows[0].type === T.TIPO_DA_VENDA);
}

/**
 * Condição 2: os pagamentos do corpo vieram com o dinheiro do vale-presente
 * junto. Tira o vale (dinheiro, Pix, cartão, nesta ordem) e devolve a lista só
 * dos produtos; null quando a venda não tem vale vendido.
 */
async function pagamentosSemVale(q, { companyId, saleId, payments }) {
  if (!saleId || !Array.isArray(payments) || !payments.length) return null;
  const rows = await lerVenda(q,
    `SELECT to_jsonb(s)->>'vale_presente_vendido' AS vendido FROM sales s WHERE s.id::text = $1 AND s.company_id = $2`,
    [String(saleId), companyId]);
  const vendido = round2(rows[0] && rows[0].vendido);
  if (!(vendido > 0)) return null;
  const dinheiro = payments.filter((p) => !NAO_E_DINHEIRO_DE_HOJE.includes(metodoDe(p)));
  const resto = payments.filter((p) => NAO_E_DINHEIRO_DE_HOJE.includes(metodoDe(p)));
  const partes = separarPagamentos(dinheiro.map((p) => ({ method: p.method, amount: round2(valorDe(p)) })), vendido);
  if (partes.faltou > 0.01) return null;
  // Os outros campos do pagamento (troco) seguem como vieram.
  return [
    ...partes.daVenda.map((p) => ({ ...(dinheiro.find((d) => d.method === p.method) || {}), method: p.method, value: p.amount })),
    ...resto,
  ];
}

/**
 * "Vendas por forma de pagamento" (Vendas, relatórios e assistente) põe a venda
 * inteira na forma do cabeçalho. Numa compra de R$ 100 com R$ 60 de vale e
 * R$ 40 em Pix isso daria R$ 100 em Pix, e só R$ 40 são dinheiro novo. Aqui a
 * compra paga com vale é repartida pelo que cada forma pagou. A soma não muda.
 *
 * @param {Array<{method, total_sales, total_revenue}>} formas linhas prontas
 */
async function repartirPorForma(q, { empresas, de, ate, formas }) {
  const SP = `AT TIME ZONE 'America/Sao_Paulo'`;
  const rows = await lerOuVazio(q,
    `WITH u AS (
       SELECT s.id, COALESCE(s.payment_method, 'nao informado') AS cabecalho, -SUM(m.valor) AS usado
         FROM vale_presente_movimentos m JOIN sales s ON s.id = m.sale_id
        WHERE m.company_id = ANY($1::uuid[]) AND m.tipo = 'uso'
          AND COALESCE(s.type, 'sale') = 'sale' AND COALESCE(s.status, 'completed') <> 'cancelled'
          AND (s.created_at ${SP}) >= $2::timestamp AND (s.created_at ${SP}) < $3::timestamp
        GROUP BY s.id
     ), p AS (SELECT u.cabecalho, sp.method, sp.amount FROM u JOIN sale_payments sp ON sp.sale_id = u.id)
     SELECT method, SUM(v) AS muda FROM (
       SELECT '${T.METODO}' AS method, usado AS v FROM u
       UNION ALL SELECT cabecalho, -usado FROM u
       UNION ALL SELECT method, amount FROM p
       UNION ALL SELECT cabecalho, -amount FROM p
     ) x GROUP BY method HAVING SUM(v) <> 0`,
    [empresas, de, ate]
  );
  if (!rows.length) return formas;
  const saida = formas.map((f) => ({ ...f }));
  for (const r of rows) {
    let f = saida.find((x) => x.method === r.method);
    if (!f) { f = { method: r.method, total_sales: 0, total_revenue: 0 }; saida.push(f); }
    f.total_revenue = round2(f.total_revenue + Number(r.muda));
  }
  return saida
    .filter((f) => f.total_sales > 0 || Math.abs(f.total_revenue) > 0.004)
    .sort((a, b) => b.total_revenue - a.total_revenue);
}

module.exports = {
  ...T,
  repartirPorForma,
  pagamentoDaVendaNoVale,
  recusaDaVendaComVale,
  recusaDoLancamentoDoVale,
  vendaComVale,
  SQL_USADO_NO_CAIXA,
  comprasSoNoVale,
  valeNasTrocas,
  lancamentoDeVendaComVale,
  CHAVE_LIGADO,
  CHAVE_VALIDADE,
  VALIDADE_PADRAO,
  VALIDADE_MIN,
  VALIDADE_MAX,
  LIMITE_DE_ERROS,
  INDISPONIVEL,
  erro,
  configDaLoja,
  disponivel,
  vendidosDoCorpo,
  usosDoCorpo,
  dinheiroDeHoje,
  separarPagamentos,
  gerarCodigo,
  buscar,
  paraResposta,
  conferirUso,
  gravarVendidos,
  gravarUso,
  usosQueVoltam,
  planejarDevolucao,
  voltaPorVenda,
  gravarDevolucao,
  desfazerDaVenda,
  daVenda,
  usadoNaVenda,
  linhaDeVale,
  vendaSoDeVale,
  pagamentosSemVale,
  _resetCache,
};
