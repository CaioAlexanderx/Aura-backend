// ============================================================
// AURA. — Kits e presentes (Perfumaria fase 2, migration 517, 18/12/2026)
//
// Kit = um produto da loja (nome, preco digitado pela lojista, codigo e
// foto) feito de componentes (product_kit_items): produto ou apresentacao
// (variante), com a quantidade que vai em UM kit. Serve a qualquer ramo.
//
//   kit_modo 'na_hora' (padrao) — "Montar na hora, no Caixa": o kit nao tem
//     estoque proprio. A venda tira de cada componente quantidade x kits
//     (baixarComponentes), com um stock_movements por componente no
//     reference_type da venda, notes "kit <nome>" e kit_product_id. O
//     cancelamento/devolucao devolve o que esta gravado nesses movimentos
//     (devolverComponentes), mesmo que o kit tenha mudado depois.
//     "Da para montar N" = menor (estoque do componente / quantidade),
//     arredondado para baixo; e o estoque que o catalogo mostra.
//   kit_modo 'pronto' — a loja monta antes (montar/desmontar). Na venda e um
//     produto comum: sai o estoque do proprio kit.
//
// Preco e SEMPRE da lojista: nada aqui sugere preco nem desconto. Sem preco
// o kit nao salva.
//
// Nenhum gatilho (regra da 502): a baixa e um UPDATE de stock_qty comum.
// ============================================================
'use strict';

const { ratearDesconto } = require('./descontoDaVendaNaNfce');

const MODOS = ['na_hora', 'pronto'];
const MODO_PADRAO = 'na_hora';
const MAX_ITENS = 50;
const MAX_QTD = 99999;
const VALOR_MAXIMO = 99999999.99; // NUMERIC(10,2) de products.price
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ehUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const r3 = (n) => Math.round((Number(n) + Number.EPSILON) * 1000) / 1000;
const num = (v) => {
  if (v === null || v === undefined || v === '') return 0;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

// ─── configuracao ────────────────────────────────────────────
// companies.pdv_settings.kits (boolean). Ausente = ligado so na frente
// Perfumaria. Desligado: o menu some, mas os kits criados continuam vendendo.
const CHAVE = 'kits';

function kitsPadraoDaFrente(segment) {
  return segment === 'perfumaria';
}

function kitsLigados(pdvSettings, segment) {
  const v = pdvSettings && typeof pdvSettings === 'object' ? pdvSettings[CHAVE] : undefined;
  if (typeof v === 'boolean') return v;
  return kitsPadraoDaFrente(segment);
}

/** "Kit <nome>", sem repetir quando o nome ja comeca com "kit". */
function rotuloDoKit(nome, palavra = 'Kit') {
  const n = String(nome || '').trim();
  if (/^kit\b/i.test(n)) return n;
  return `${palavra} ${n}`.trim();
}

// ─── erros ───────────────────────────────────────────────────
class ErroDoKit extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = { error: message, code, ...(extra || {}) };
  }
}
const erro = (status, code, message, extra) => new ErroDoKit(status, code, message, extra);

// ─── contas ──────────────────────────────────────────────────
/** Itens [{ estoque, quantidade }] -> quantos kits da para montar (>= 0). */
function daParaMontar(itens) {
  if (!Array.isArray(itens) || !itens.length) return 0;
  let menor = Infinity;
  for (const it of itens) {
    const q = num(it.quantidade);
    if (!(q > 0)) continue;
    // 1e-9: 0,3 / 0,1 = 2,9999999999999996 em ponto flutuante.
    const n = Math.floor(num(it.estoque) / q + 1e-9);
    if (n < menor) menor = n;
  }
  if (menor === Infinity) return 0;
  return Math.max(0, menor);
}

/** Soma de custo x quantidade (custo = COALESCE(v.cost_override, p.cost_price)). */
function custoDoKit(itens) {
  if (!Array.isArray(itens)) return 0;
  return r2(itens.reduce((s, it) => s + num(it.custo) * num(it.quantidade), 0));
}

/** Soma de preco x quantidade (preco = price_override da variante ou o do produto). */
function somaSeparados(itens) {
  if (!Array.isArray(itens)) return 0;
  return r2(itens.reduce((s, it) => s + num(it.preco) * num(it.quantidade), 0));
}

/** (preco - custo) / preco, fracao com 4 casas (0.4615 = 46,15%). Sem preco: null. */
function margem(preco, custo) {
  const p = num(preco);
  if (!(p > 0)) return null;
  return Math.round(((p - num(custo)) / p) * 10000) / 10000;
}

// ─── leitura do corpo ────────────────────────────────────────
function lerNumero(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '') return Number(v.trim().replace(',', '.'));
  return NaN;
}

/**
 * Valida o corpo do POST/PUT /kits. Devolve
 * { nome, preco, kit_modo, barcode, itens: [{ product_id, variant_id, quantidade }] }
 * com as linhas repetidas (mesmo produto e apresentacao) somadas.
 * Lanca ErroDoKit 400.
 */
function lerPedido(body) {
  const b = body && typeof body === 'object' ? body : {};
  const nome = typeof b.nome === 'string' ? b.nome.trim() : '';
  if (!nome) throw erro(400, 'KIT_SEM_NOME', 'Digite o nome do kit.');
  if (nome.length > 200) throw erro(400, 'KIT_SEM_NOME', 'O nome do kit pode ter até 200 letras.');

  const preco = lerNumero(b.preco);
  if (!Number.isFinite(preco) || preco <= 0 || preco > VALOR_MAXIMO) {
    throw erro(400, 'KIT_SEM_PRECO', 'Digite o preço do kit.');
  }

  const kitModo = b.kit_modo === undefined || b.kit_modo === null || b.kit_modo === '' ? MODO_PADRAO : b.kit_modo;
  if (!MODOS.includes(kitModo)) {
    throw erro(400, 'KIT_MODO_INVALIDO', 'Escolha como o kit é vendido: montado na hora ou pronto.');
  }

  let barcode = null;
  if (b.barcode !== undefined && b.barcode !== null) {
    if (typeof b.barcode !== 'string' && typeof b.barcode !== 'number') {
      throw erro(400, 'KIT_CODIGO_INVALIDO', 'Código do kit inválido.');
    }
    barcode = String(b.barcode).trim() || null;
    if (barcode && barcode.length > 64) throw erro(400, 'KIT_CODIGO_INVALIDO', 'Código do kit inválido.');
  }

  if (!Array.isArray(b.itens) || !b.itens.length) {
    throw erro(400, 'KIT_SEM_ITENS', 'Adicione pelo menos um item ao kit.');
  }
  const porChave = new Map();
  for (const it of b.itens) {
    const pid = it && it.product_id;
    const vid = it && it.variant_id ? it.variant_id : null;
    const q = lerNumero(it && it.quantidade);
    if (!ehUuid(pid) || (vid !== null && !ehUuid(vid))) {
      throw erro(400, 'KIT_ITEM_INVALIDO', 'Um item do kit não foi encontrado.');
    }
    if (!Number.isFinite(q) || q <= 0 || q > MAX_QTD) {
      throw erro(400, 'KIT_ITEM_INVALIDO', 'A quantidade de cada item precisa ser maior que zero.');
    }
    const chave = `${pid.toLowerCase()}:${vid ? vid.toLowerCase() : ''}`;
    const atual = porChave.get(chave);
    if (atual) atual.quantidade = r3(atual.quantidade + q);
    else porChave.set(chave, { product_id: pid.toLowerCase(), variant_id: vid ? vid.toLowerCase() : null, quantidade: r3(q) });
  }
  if (porChave.size > MAX_ITENS) {
    throw erro(400, 'KIT_ITENS_DEMAIS', `O kit pode ter até ${MAX_ITENS} itens.`);
  }
  return { nome, preco: r2(preco), kit_modo: kitModo, barcode, itens: [...porChave.values()] };
}

/** { quantidade } do montar/desmontar: inteiro de 1 a 9999. */
function lerQuantidadeDeKits(body) {
  const q = lerNumero(body && body.quantidade);
  if (!Number.isInteger(q) || q < 1 || q > 9999) {
    throw erro(400, 'KIT_QUANTIDADE_INVALIDA', 'Digite quantos kits, de 1 a 9999.');
  }
  return q;
}

// ─── SQL ─────────────────────────────────────────────────────
/**
 * "Da para montar" de um kit, como expressao SQL sobre a linha `alias` de
 * products (alias.id = o kit). Sem componentes = 0; saldo negativo = 0.
 */
function sqlDaParaMontar(alias) {
  // Funcao da migration 517: sem FROM/WHERE no meio da lista de colunas do
  // catalogo (as consultas do catalogo continuam com a mesma "cabeca").
  return `kit_da_para_montar(${alias}.id)`;
}

/** Estoque que o catalogo mostra: o "da para montar" no kit na_hora, o saldo nos demais. */
function sqlEstoqueDoCatalogo(alias) {
  return `CASE WHEN ${alias}.kit_modo = 'na_hora' THEN ${sqlDaParaMontar(alias)} ELSE ${alias}.stock_qty END`;
}

/**
 * Por que o componente nao pode mais sair num kit: 'arquivado' (produto ou
 * apresentacao com is_active = false), 'tester' (apresentacao nao_vende) ou
 * null.
 */
function foraDeVenda(r) {
  if (!r) return null;
  if (r.produto_ativo === false || (r.variant_id && r.variante_ativa === false)) return 'arquivado';
  if (r.variant_id && r.nao_vende === true) return 'tester';
  return null;
}

/**
 * Componentes de um ou mais kits. Devolve Map kitId -> [componente], na ordem.
 * componente = { product_id, variant_id, quantidade, nome, apresentacao,
 *                estoque, custo, preco, company_id, ordem }
 */
async function lerComponentes(conn, kitIds) {
  const ids = [...new Set((kitIds || []).filter(Boolean).map(String))];
  const mapa = new Map();
  if (!ids.length) return mapa;
  const { rows } = await conn.query(
    `SELECT ki.kit_product_id, ki.product_id, ki.variant_id, ki.quantidade, ki.ordem,
            p.name AS nome, v.sku_suffix AS apresentacao, p.company_id,
            p.is_active AS produto_ativo, v.is_active AS variante_ativa, v.nao_vende,
            CASE WHEN ki.variant_id IS NULL THEN p.stock_qty ELSE v.stock_qty END AS estoque,
            COALESCE(v.cost_override, p.cost_price) AS custo,
            COALESCE(v.price_override, p.price) AS preco
       FROM product_kit_items ki
       JOIN products p ON p.id = ki.product_id
       LEFT JOIN product_variants v ON v.id = ki.variant_id
      WHERE ki.kit_product_id = ANY($1::uuid[])
      ORDER BY ki.kit_product_id, ki.ordem, ki.criado_em, ki.id`,
    [ids]
  );
  for (const id of ids) mapa.set(id, []);
  for (const r of rows) {
    const k = String(r.kit_product_id);
    if (!mapa.has(k)) mapa.set(k, []);
    mapa.get(k).push({
      product_id: r.product_id,
      variant_id: r.variant_id || null,
      quantidade: num(r.quantidade),
      nome: r.nome,
      apresentacao: r.apresentacao || null,
      estoque: num(r.estoque),
      custo: num(r.custo),
      preco: num(r.preco),
      company_id: r.company_id,
      ordem: r.ordem === null || r.ordem === undefined ? 0 : Number(r.ordem),
      // Arquivado ou tester DEPOIS de o kit existir (o editor ja recusa na
      // hora de salvar). null = vende normalmente.
      fora_de_venda: foraDeVenda(r),
    });
  }
  return mapa;
}

/**
 * Confere cada componente do pedido na loja `companyId`. Recusa (400):
 * produto/apresentacao que nao existe, de outra loja (inclusive do grupo),
 * que e kit, o proprio kit, produto com apresentacoes sem a apresentacao
 * escolhida e tester. Devolve os componentes com nome, estoque, custo e preco.
 */
async function conferirComponentes(conn, { companyId, kitId = null, itens }) {
  for (const it of itens) {
    if (kitId && String(it.product_id) === String(kitId)) {
      throw erro(400, 'KIT_NELE_MESMO', 'O kit não pode ser item dele mesmo.');
    }
  }
  const { rows } = await conn.query(
    `SELECT i.ord, p.id AS product_id, p.company_id, p.name, p.kit_modo, p.is_active,
            p.price, p.cost_price, p.stock_qty,
            EXISTS (SELECT 1 FROM product_variants x WHERE x.product_id = p.id AND x.is_active = true) AS tem_variantes,
            v.id AS variant_id, v.product_id AS variante_do_produto, v.is_active AS variante_ativa,
            v.nao_vende, v.sku_suffix, v.stock_qty AS variante_estoque,
            v.cost_override, v.price_override
       FROM unnest($1::uuid[], $2::uuid[]) WITH ORDINALITY AS i(product_id, variant_id, ord)
       LEFT JOIN products p ON p.id = i.product_id
       LEFT JOIN product_variants v ON v.id = i.variant_id
      ORDER BY i.ord`,
    [itens.map((i) => i.product_id), itens.map((i) => i.variant_id || null)]
  );
  return itens.map((it, idx) => {
    const r = rows[idx];
    if (!r || !r.product_id) throw erro(400, 'KIT_ITEM_INVALIDO', 'Um item do kit não foi encontrado.');
    if (String(r.company_id) !== String(companyId)) {
      throw erro(400, 'KIT_COMPONENTE_DE_OUTRA_LOJA', `"${r.name}" é de outra loja. O kit só leva produtos desta loja.`);
    }
    if (r.is_active === false) {
      throw erro(400, 'KIT_ITEM_INVALIDO', `"${r.name}" está arquivado e não entra no kit.`);
    }
    if (r.kit_modo) throw erro(400, 'KIT_DENTRO_DE_KIT', `"${r.name}" já é um kit. Um kit não entra em outro kit.`);
    if (it.variant_id) {
      if (!r.variant_id || String(r.variante_do_produto) !== String(r.product_id) || r.variante_ativa === false) {
        throw erro(400, 'KIT_ITEM_INVALIDO', `A apresentação escolhida de "${r.name}" não foi encontrada.`);
      }
      if (r.nao_vende === true) throw erro(400, 'KIT_TESTER', `O tester de "${r.name}" não entra no kit.`);
    } else if (r.tem_variantes) {
      throw erro(400, 'KIT_ESCOLHA_APRESENTACAO', `Escolha a apresentação de "${r.name}".`);
    }
    return {
      product_id: r.product_id,
      variant_id: it.variant_id ? r.variant_id : null,
      quantidade: it.quantidade,
      nome: r.name,
      apresentacao: it.variant_id ? (r.sku_suffix || null) : null,
      estoque: num(it.variant_id ? r.variante_estoque : r.stock_qty),
      custo: num(it.variant_id && r.cost_override !== null && r.cost_override !== undefined ? r.cost_override : r.cost_price),
      preco: num(it.variant_id && r.price_override !== null && r.price_override !== undefined ? r.price_override : r.price),
      company_id: r.company_id,
    };
  });
}

/** Grava os itens do kit (troca todos). */
async function gravarItens(client, { companyId, kitId, componentes }) {
  await client.query('DELETE FROM product_kit_items WHERE kit_product_id = $1', [kitId]);
  await client.query(
    `INSERT INTO product_kit_items (company_id, kit_product_id, product_id, variant_id, quantidade, ordem)
     SELECT $1, $2, i.product_id, i.variant_id, i.quantidade, (i.ord - 1)::int
       FROM unnest($3::uuid[], $4::uuid[], $5::numeric[]) WITH ORDINALITY AS i(product_id, variant_id, quantidade, ord)`,
    [companyId, kitId, componentes.map((c) => c.product_id), componentes.map((c) => c.variant_id || null),
      componentes.map((c) => c.quantidade)]
  );
}

// ─── baixa e devolucao ───────────────────────────────────────
/**
 * Tira do estoque os componentes de uma ou mais linhas de kit, num comando
 * so. Cada linha: { kitProductId, kitNome, quantidade (kits), componentes? }
 * (sem componentes, le do banco). Saldo sem piso (D5): quem decide se a
 * venda passa sem estoque e quem chama, com a regra de sempre.
 *
 * Um stock_movements 'out' por componente de cada linha, com o
 * reference_type/reference_id de quem chama, notes "kit <nome>" (ou
 * `notes`) e kit_product_id. A baixa vai na empresa dona do componente.
 *
 * Devolve [{ product_id, variant_id, nome, quantidade, saldo_depois }]
 * (um por saldo baixado).
 */
async function baixarComponentes(client, {
  linhas, referenceId = null, referenceType, notes = null, sinal = -1,
}) {
  const lista = (linhas || []).filter((l) => l && l.kitProductId && num(l.quantidade) > 0);
  if (!lista.length) return [];
  const faltam = lista.filter((l) => !Array.isArray(l.componentes)).map((l) => l.kitProductId);
  const lidos = faltam.length ? await lerComponentes(client, faltam) : new Map();
  const pids = []; const vids = []; const qtds = []; const kits = []; const notas = [];
  for (const l of lista) {
    const comps = Array.isArray(l.componentes) ? l.componentes : (lidos.get(String(l.kitProductId)) || []);
    for (const c of comps) {
      const q = r3(num(c.quantidade) * num(l.quantidade));
      if (!(q > 0)) continue;
      pids.push(c.product_id);
      vids.push(c.variant_id || null);
      qtds.push(q);
      kits.push(l.kitProductId);
      notas.push(notes || rotuloDoKit(l.kitNome, 'kit'));
    }
  }
  if (!pids.length) return [];
  const tipo = sinal < 0 ? 'out' : 'in';
  const { rows } = await client.query(
    `WITH src AS (
       SELECT t.ord, t.product_id, t.variant_id, t.q, t.kit, t.nota, p.company_id, p.name
         FROM unnest($1::uuid[], $2::uuid[], $3::numeric[], $4::uuid[], $5::text[])
              WITH ORDINALITY AS t(product_id, variant_id, q, kit, nota, ord)
         JOIN products p ON p.id = t.product_id
     ),
     baixa_v AS (
       UPDATE product_variants v
          SET stock_qty = COALESCE(v.stock_qty, 0) + $6::int * s.q, updated_at = NOW()
         FROM (SELECT variant_id, product_id, SUM(q) AS q FROM src WHERE variant_id IS NOT NULL
                GROUP BY variant_id, product_id) s
        WHERE v.id = s.variant_id AND v.product_id = s.product_id
       RETURNING v.id AS variant_id, v.product_id, v.stock_qty
     ),
     baixa_p AS (
       UPDATE products p
          SET stock_qty = COALESCE(p.stock_qty, 0) + $6::int * s.q, updated_at = NOW()
         FROM (SELECT product_id, SUM(q) AS q FROM src WHERE variant_id IS NULL GROUP BY product_id) s
        WHERE p.id = s.product_id
       RETURNING NULL::uuid AS variant_id, p.id AS product_id, p.stock_qty
     ),
     movimentos AS (
       INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id,
                                    reference_type, notes, kit_product_id)
       SELECT src.product_id, src.company_id, $7, src.q, src.variant_id, $8::uuid, $9, src.nota, src.kit
         FROM src ORDER BY src.ord
     )
     SELECT b.product_id, b.variant_id, b.stock_qty AS saldo_depois,
            (SELECT SUM(q) FROM src WHERE src.product_id = b.product_id
               AND src.variant_id IS NOT DISTINCT FROM b.variant_id) AS quantidade,
            (SELECT name FROM products WHERE id = b.product_id) AS nome
       FROM (SELECT * FROM baixa_v UNION ALL SELECT * FROM baixa_p) b`,
    [pids, vids, qtds, kits, notas, sinal < 0 ? -1 : 1, tipo, referenceId, referenceType]
  );
  return rows.map((r) => ({
    product_id: String(r.product_id),
    variant_id: r.variant_id ? String(r.variant_id) : null,
    nome: r.nome || null,
    quantidade: num(r.quantidade),
    saldo_depois: num(r.saldo_depois),
  }));
}

/**
 * Devolve ao estoque os componentes que uma venda (ou pedido) tirou de
 * kits 'na_hora', pelo que esta gravado em stock_movements (kit_product_id),
 * descontado o que ja voltou. `fracao` (0..1] e a parte do que ainda falta
 * devolver: 1 = tudo (cancelamento); 1 de 3 kits que ainda estao com a
 * cliente = 1/3. Sem `kitProductId`, todos os kits da venda.
 *
 * Cada volta grava um stock_movements 'in' com reference_id = a venda (a
 * mesma de onde saiu: e assim que a proxima devolucao sabe o que ja voltou),
 * o reference_type de quem chama e notes "<prefixo>kit <nome>".
 *
 * Devolve o Set dos kits (ids) que tinham baixa de componentes nesta venda:
 * quem chama NAO devolve estoque ao proprio kit desses (vendido na hora, o
 * kit nunca teve saldo baixado).
 */
// Tipos de movimento que RETIRAM de novo o que uma devolucao repos
// (cancelar a devolucao do crediario, cancelar a troca). Nao contam como
// "saiu na venda" na conta por kit.
const RETOMADAS = ['devolucao_cancel', 'troca_cancel'];

async function devolverComponentes(client, {
  referenceId, kitProductId = null, fracao = 1, quantidadeDeKits = null,
  referenceType = 'sale_cancel', prefixo = 'Cancelamento - ', sinal = 1,
}) {
  if (!referenceId) return new Set();
  // sinal -1 (desfazer uma devolucao): exige quantidadeDeKits; retira de
  // novo a parte desses kits, nunca mais do que ja tinha voltado.
  const retomar = sinal < 0;
  if (retomar && (quantidadeDeKits === null || quantidadeDeKits === undefined)) return new Set();
  const f = Math.min(Math.max(num(fracao), 0), 1);
  // Com quantidadeDeKits (troca): o que sai por kit = o que saiu na venda /
  // kits vendidos nela (sale_items), vezes os kits que voltam, nunca mais
  // que o que ainda falta devolver.
  const porKits = quantidadeDeKits === null || quantidadeDeKits === undefined ? null : Math.max(0, num(quantidadeDeKits));
  const { rows } = await client.query(
    `WITH mov AS (
       SELECT m.product_id, m.variant_id, m.company_id, m.kit_product_id,
              SUM(CASE WHEN m.type = 'out' THEN m.quantity ELSE -m.quantity END) AS saldo,
              SUM(CASE WHEN m.type = 'out' AND COALESCE(m.reference_type, '') <> ALL($7::text[]) THEN m.quantity ELSE 0 END) AS saiu,
              SUM(CASE WHEN m.type = 'in' THEN m.quantity
                       WHEN COALESCE(m.reference_type, '') = ANY($7::text[]) THEN -m.quantity ELSE 0 END) AS voltou
         FROM stock_movements m
        WHERE m.reference_id = $1 AND m.kit_product_id IS NOT NULL
          AND m.type IN ('out', 'in')
          AND COALESCE(m.reference_type, '') NOT IN ('kit_montagem', 'kit_desmontagem')
          AND ($2::uuid IS NULL OR m.kit_product_id = $2::uuid)
        GROUP BY m.product_id, m.variant_id, m.company_id, m.kit_product_id
     ),
     conta AS (
       SELECT mov.*,
              CASE WHEN $6::numeric IS NULL THEN ROUND(mov.saldo * $3::numeric, 3)
                   ELSE LEAST(CASE WHEN $8::boolean THEN mov.voltou ELSE mov.saldo END,
                              ROUND(mov.saiu * $6::numeric / NULLIF((
                     SELECT SUM(si.quantity) FROM sale_items si
                      WHERE si.sale_id = $1::uuid AND si.product_id = mov.kit_product_id), 0), 3))
              END AS q
         FROM mov
     ),
     volta AS (
       SELECT * FROM conta WHERE q > 0
     ),
     volta_v AS (
       UPDATE product_variants v
          SET stock_qty = COALESCE(v.stock_qty, 0) + CASE WHEN $8::boolean THEN -s.q ELSE s.q END, updated_at = NOW()
         FROM (SELECT variant_id, product_id, SUM(q) AS q FROM volta WHERE variant_id IS NOT NULL
                GROUP BY variant_id, product_id) s
        WHERE v.id = s.variant_id AND v.product_id = s.product_id
     ),
     volta_p AS (
       UPDATE products p
          SET stock_qty = COALESCE(p.stock_qty, 0) + CASE WHEN $8::boolean THEN -s.q ELSE s.q END, updated_at = NOW()
         FROM (SELECT product_id, SUM(q) AS q FROM volta WHERE variant_id IS NULL GROUP BY product_id) s
        WHERE p.id = s.product_id
     ),
     movimentos AS (
       INSERT INTO stock_movements (product_id, company_id, type, quantity, variant_id, reference_id,
                                    reference_type, notes, kit_product_id)
       SELECT volta.product_id, volta.company_id, CASE WHEN $8::boolean THEN 'out' ELSE 'in' END,
              volta.q, volta.variant_id, $1::uuid, $4,
              $5 || CASE WHEN k.name ~* '^kit\\M' THEN k.name ELSE 'kit ' || COALESCE(k.name, '') END,
              volta.kit_product_id
         FROM volta LEFT JOIN products k ON k.id = volta.kit_product_id
     )
     SELECT DISTINCT kit_product_id FROM mov`,
    [referenceId, kitProductId, f, referenceType, prefixo || '', porKits, RETOMADAS, retomar]
  );
  return new Set(rows.map((r) => String(r.kit_product_id)));
}

// ─── venda ───────────────────────────────────────────────────
const ehNaHora = (linhaDoProduto) => !!linhaDoProduto && linhaDoProduto.kit_modo === 'na_hora';
const ehKit = (linhaDoProduto) => !!linhaDoProduto && MODOS.includes(linhaDoProduto.kit_modo);

/**
 * Para a linha de venda de um kit (os dois modos): os componentes (lidos
 * agora), o custo do kit nesta hora (unit_cost da linha no 'na_hora') e
 * quantos da para montar (o "saldo" que a regra de estoque da venda confere
 * no 'na_hora').
 */
async function prepararLinha(client, { kitId, cache = null }) {
  const chave = String(kitId);
  if (cache && cache.has(chave)) return cache.get(chave);
  const comps = (await lerComponentes(client, [chave])).get(chave) || [];
  const linha = { componentes: comps, custo: custoDoKit(comps), daParaMontar: daParaMontar(comps) };
  if (cache) cache.set(chave, linha);
  return linha;
}

/**
 * Kit mais caro que a soma: `extraC` (centavos) somado ao valor das linhas,
 * na proporcao de `bases`; piso por linha e a sobra, centavo a centavo, na
 * maior (empate: a primeira). Linha de base 0 (embalagem) fica fora.
 */
function repartirAcrescimo(bases, extraC) {
  const partes = bases.map(() => 0);
  const idx = bases.map((_, i) => i).filter((i) => bases[i] > 0);
  const soma = idx.reduce((s, i) => s + bases[i], 0);
  if (!(extraC > 0) || soma <= 0) return partes;
  let dado = 0;
  for (const i of idx) {
    partes[i] = Number((BigInt(bases[i]) * BigInt(extraC)) / BigInt(soma));
    dado += partes[i];
  }
  const maiores = [...idx].sort((a, b) => (bases[b] - bases[a]) || (a - b));
  let sobra = extraC - dado;
  for (let j = 0; sobra > 0; j = (j + 1) % maiores.length) { partes[maiores[j]] += 1; sobra -= 1; }
  return partes;
}

/**
 * Kit ABERTO na nota (parecer da Celia, 18/12/2026). Divide o valor da linha
 * do kit (`totalDaLinha`, ja sem o lapis) entre os componentes, na proporcao
 * de preco sozinho x quantidade:
 *   - kit mais barato que a soma: cada componente vai pelo preco sozinho
 *     (valor = vProd) e a diferenca vira desconto (vDesc), na mesma proporcao;
 *   - kit mais caro que a soma: o valor de cada componente sobe na
 *     proporcao, sem desconto;
 *   - centavos: a regra da nota (ratearDesconto de descontoDaVendaNaNfce):
 *     piso por linha e a sobra na maior (empate: a primeira);
 *   - componente a R$ 0,00 e embalagem: fica com valor 0, fora do rateio.
 * Cupom e desconto da venda nao entram aqui (vem depois, sobre a linha).
 *
 * componentes: [{ product_id, variant_id, nome, quantidade (por kit), preco, custo }]
 * Devolve [{ product_id, variant_id, nome, quantidade, preco_sozinho, valor,
 *            desconto, custo }] na ordem dos componentes.
 */
function dividirPrecoDoKit(componentes, { quantidadeDeKits, totalDaLinha }) {
  const k = num(quantidadeDeKits);
  const linhas = (componentes || []).map((c) => {
    const quantidade = r3(num(c.quantidade) * k);
    const preco = r2(num(c.preco));
    return {
      product_id: c.product_id,
      variant_id: c.variant_id || null,
      nome: c.nome || null,
      quantidade,
      preco_sozinho: preco,
      base: preco > 0 ? Math.round(preco * quantidade * 100) : 0,
      custo: r2(num(c.custo)),
    };
  });
  const S = linhas.reduce((s, l) => s + l.base, 0);
  const T = Math.max(0, Math.round(num(totalDaLinha) * 100));
  const bases = linhas.map((l) => l.base);
  // Mesma regra de centavos da nota (descontoDaVendaNaNfce.ratearDesconto):
  // piso por linha e a sobra na maior; nenhuma linha passa da propria base,
  // entao nenhum vDesc fica negativo e a soma fecha no centavo.
  const descontos = S > 0 && T < S ? ratearDesconto(bases, S - T, bases.map(() => true)) : bases.map(() => 0);
  const acrescimos = S > 0 && T > S ? repartirAcrescimo(bases, T - S) : bases.map(() => 0);
  return linhas.map((l, i) => {
    const valorC = l.base + acrescimos[i];
    const descontoC = descontos[i];
    return {
      product_id: l.product_id,
      variant_id: l.variant_id,
      nome: l.nome,
      quantidade: l.quantidade,
      preco_sozinho: l.preco_sozinho,
      valor: valorC / 100,
      desconto: descontoC / 100,
      custo: l.custo,
    };
  });
}

/**
 * Depois de gravar os itens de uma venda, para as linhas marcadas com
 * `_kit` ({ id, nome, modo, componentes }):
 *   1. guarda o kit aberto (sale_item_kit_components) — os dois modos;
 *   2. no 'na_hora', tira os componentes do estoque (um comando para a venda).
 * `itens` sao as linhas na ordem gravada; cada uma com quantity e line_total
 * (ou total_price). Devolve as baixas (para a venda offline montar o
 * ESTOQUE_NEGATIVO).
 */
async function registrarKitsDaVenda(client, { itens, saleId, referenceType = 'sale' }) {
  const comKit = (itens || []).filter((i) => i && i._kit);
  if (!comKit.length) return [];
  // O id de cada linha gravada: o que veio (sale_item_id) ou, sem ele,
  // pareado por produto na ordem em que as linhas foram gravadas.
  const semId = comKit.filter((i) => !i.sale_item_id);
  const { rows: gravadas } = semId.length ? await client.query(
    `SELECT id, product_id FROM sale_items
      WHERE sale_id = $1 AND product_id = ANY($2::uuid[])
      ORDER BY ctid`,
    [saleId, [...new Set(semId.map((i) => String(i._kit.id)))]]
  ) : { rows: [] };
  const livres = new Map();
  for (const g of gravadas) {
    const k = String(g.product_id);
    if (!livres.has(k)) livres.set(k, []);
    livres.get(k).push(g.id);
  }
  const cols = {
    item: [], kit: [], modo: [], pid: [], vid: [], nome: [], q: [], preco: [], valor: [], desc: [], custo: [], ordem: [],
  };
  for (const i of comKit) {
    const fila = livres.get(String(i._kit.id));
    const itemId = i.sale_item_id || (fila && fila.shift());
    if (!itemId) continue;
    const total = i.line_total !== undefined ? i.line_total : i.total_price;
    const partes = dividirPrecoDoKit(i._kit.componentes, { quantidadeDeKits: i.quantity, totalDaLinha: total });
    partes.forEach((p, ordem) => {
      cols.item.push(itemId); cols.kit.push(i._kit.id); cols.modo.push(i._kit.modo || null);
      cols.pid.push(p.product_id); cols.vid.push(p.variant_id); cols.nome.push(p.nome);
      cols.q.push(p.quantidade); cols.preco.push(p.preco_sozinho); cols.valor.push(p.valor);
      cols.desc.push(p.desconto); cols.custo.push(p.custo); cols.ordem.push(ordem);
    });
  }
  if (cols.item.length) {
    await client.query(
      `INSERT INTO sale_item_kit_components (sale_item_id, sale_id, kit_product_id, kit_modo, product_id, variant_id,
                                             nome, quantidade, preco_sozinho, valor, desconto, custo, ordem)
       SELECT t.item, $1::uuid, t.kit, t.modo, t.pid, t.vid, t.nome, t.q, t.preco, t.valor, t.descv, t.custo, t.ordem
         FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::uuid[], $6::uuid[], $7::text[], $8::numeric[],
                     $9::numeric[], $10::numeric[], $11::numeric[], $12::numeric[], $13::int[])
              AS t(item, kit, modo, pid, vid, nome, q, preco, valor, descv, custo, ordem)`,
      [saleId, cols.item, cols.kit, cols.modo, cols.pid, cols.vid, cols.nome, cols.q, cols.preco, cols.valor,
        cols.desc, cols.custo, cols.ordem]
    );
  }
  const linhas = comKit.filter((i) => i._kit.modo === 'na_hora').map((i) => ({
    kitProductId: i._kit.id, kitNome: i._kit.nome, quantidade: i.quantity, componentes: i._kit.componentes,
  }));
  if (!linhas.length) return [];
  return baixarComponentes(client, { linhas, referenceId: saleId, referenceType });
}

/**
 * Kit montado na hora com componente arquivado ou que virou tester DEPOIS de
 * o kit existir: nao vende (a baixa sairia de um item fora de venda). O kit
 * pronto ja tirou os componentes na montagem e vende normalmente. Usa os
 * componentes ja lidos (prepararLinha): nenhuma consulta a mais.
 * Devolve o corpo do 409 KIT_COMPONENTE_FORA_DE_VENDA ou null.
 */
function recusaDoKitNaHora(kitId, kitNome, linha) {
  const c = ((linha && linha.componentes) || []).find((x) => x && x.fora_de_venda);
  if (!c) return null;
  const nome = c.apresentacao ? `${c.nome} (${c.apresentacao})` : c.nome;
  const motivo = c.fora_de_venda === 'tester' ? 'virou tester' : 'está arquivado';
  return {
    error: `O ${rotuloDoKit(kitNome, 'kit')} leva "${nome}", que ${motivo}. Troque esse item em Kits para vender o kit.`,
    code: 'KIT_COMPONENTE_FORA_DE_VENDA',
    product_id: String(kitId),
    componente: { product_id: c.product_id, variant_id: c.variant_id || null, nome, motivo: c.fora_de_venda },
  };
}

/**
 * Marca da linha de venda de um kit (o `_kit` que registrarKitsDaVenda le).
 * Componentes sem nada (kit sem itens): a linha vende como produto comum.
 */
function marcaDoKit(kitId, nome, modo, linha) {
  if (!linha || !linha.componentes || !linha.componentes.length) return null;
  return { id: String(kitId), nome, modo, componentes: linha.componentes };
}

// ─── leitura para as telas ───────────────────────────────────
function resumoDoKit(kit, comps) {
  const preco = num(kit.price);
  const custo = custoDoKit(comps);
  return {
    id: kit.id,
    nome: kit.name,
    kit_modo: kit.kit_modo,
    preco,
    custo,
    soma_separados: somaSeparados(comps),
    margem: margem(preco, custo),
    da_para_montar: daParaMontar(comps),
    estoque: num(kit.stock_qty),
    barcode: kit.barcode || null,
    image_url: kit.image_url || null,
  };
}

function itensDoKit(comps) {
  return comps.map((c) => ({
    product_id: c.product_id,
    variant_id: c.variant_id,
    nome: c.nome,
    apresentacao: c.apresentacao,
    quantidade: c.quantidade,
    estoque: c.estoque,
    custo: c.custo,
    preco_sozinho: c.preco,
    // So quando o item foi arquivado ou virou tester depois de entrar no kit.
    ...(c.fora_de_venda ? { fora_de_venda: c.fora_de_venda } : {}),
  }));
}

async function listarKits(conn, companyId) {
  const { rows } = await conn.query(
    `SELECT id, name, kit_modo, price, stock_qty, barcode, image_url
       FROM products
      WHERE company_id = $1 AND kit_modo IS NOT NULL AND is_active IS NOT FALSE
      ORDER BY name ASC`,
    [companyId]
  );
  const comps = await lerComponentes(conn, rows.map((r) => r.id));
  return rows.map((k) => resumoDoKit(k, comps.get(String(k.id)) || []));
}

async function lerKit(conn, { companyId, kitId, travar = false }) {
  if (!ehUuid(String(kitId || ''))) return null;
  const { rows } = await conn.query(
    `SELECT id, name, kit_modo, price, stock_qty, barcode, image_url, cost_price
       FROM products
      WHERE id = $1 AND company_id = $2 AND kit_modo IS NOT NULL AND is_active IS NOT FALSE
      ${travar ? 'FOR UPDATE' : ''}`,
    [kitId, companyId]
  );
  return rows[0] || null;
}

async function abrirKit(conn, { companyId, kitId }) {
  const kit = await lerKit(conn, { companyId, kitId });
  if (!kit) return null;
  const comps = (await lerComponentes(conn, [kit.id])).get(String(kit.id)) || [];
  return { ...resumoDoKit(kit, comps), itens: itensDoKit(comps) };
}

// ─── montar e desmontar (kit pronto) ─────────────────────────
/**
 * Montar N: tira os componentes (N x quantidade de cada) e poe N no estoque
 * do kit. Falta componente = 409 KIT_SEM_COMPONENTES, salvo se a loja vende
 * sem estoque. Movimentos com reference_type 'kit_montagem'.
 */
async function montar(client, { companyId, kitId, quantidade, vendaSemEstoque }) {
  const kit = await lerKit(client, { companyId, kitId, travar: true });
  if (!kit) throw erro(404, 'KIT_NAO_ENCONTRADO', 'Kit não encontrado.');
  if (kit.kit_modo !== 'pronto') {
    throw erro(409, 'KIT_NAO_E_PRONTO', 'Este kit é montado na hora, no Caixa. Só o kit pronto é montado antes.');
  }
  const comps = (await lerComponentes(client, [kit.id])).get(String(kit.id)) || [];
  if (!comps.length) throw erro(409, 'KIT_SEM_ITENS', 'Adicione pelo menos um item ao kit.');
  const faltam = comps
    .filter((c) => c.estoque + 1e-9 < c.quantidade * quantidade)
    .map((c) => ({
      product_id: c.product_id, variant_id: c.variant_id, nome: c.nome, apresentacao: c.apresentacao,
      precisa: r3(c.quantidade * quantidade), tem: c.estoque,
    }));
  if (faltam.length && !(await vendaSemEstoque())) {
    throw erro(409, 'KIT_SEM_COMPONENTES',
      `Faltam itens para montar ${quantidade} ${quantidade === 1 ? 'kit' : 'kits'}. Dá para montar ${daParaMontar(comps)}.`,
      { faltam, da_para_montar: daParaMontar(comps) });
  }
  await baixarComponentes(client, {
    linhas: [{ kitProductId: kit.id, kitNome: kit.name, quantidade, componentes: comps }],
    referenceId: kit.id, referenceType: 'kit_montagem', notes: `Montagem - ${rotuloDoKit(kit.name, 'kit')}`,
  });
  const custo = custoDoKit(comps);
  const { rows } = await client.query(
    `UPDATE products SET stock_qty = COALESCE(stock_qty, 0) + $1, cost_price = $2, updated_at = NOW()
      WHERE id = $3 RETURNING stock_qty`,
    [quantidade, custo, kit.id]
  );
  await client.query(
    `INSERT INTO stock_movements (product_id, company_id, type, quantity, reference_id, reference_type, notes, unit_cost)
     VALUES ($1, $2, 'in', $3, $1, 'kit_montagem', $4, $5)`,
    [kit.id, companyId, quantidade, `Montagem - ${rotuloDoKit(kit.name, 'kit')}`, custo]
  );
  return { estoque: num(rows[0] && rows[0].stock_qty) };
}

/** Desmontar N: tira N do kit e devolve os componentes. Sem N kits prontos = 409. */
async function desmontar(client, { companyId, kitId, quantidade }) {
  const kit = await lerKit(client, { companyId, kitId, travar: true });
  if (!kit) throw erro(404, 'KIT_NAO_ENCONTRADO', 'Kit não encontrado.');
  if (kit.kit_modo !== 'pronto') {
    throw erro(409, 'KIT_NAO_E_PRONTO', 'Este kit é montado na hora, no Caixa. Só o kit pronto é desmontado.');
  }
  const estoque = num(kit.stock_qty);
  if (estoque + 1e-9 < quantidade) {
    throw erro(409, 'KIT_SEM_ESTOQUE',
      `Só há ${Math.max(0, estoque)} ${estoque === 1 ? 'kit pronto' : 'kits prontos'} para desmontar.`,
      { estoque });
  }
  const comps = (await lerComponentes(client, [kit.id])).get(String(kit.id)) || [];
  await baixarComponentes(client, {
    linhas: [{ kitProductId: kit.id, kitNome: kit.name, quantidade, componentes: comps }],
    referenceId: kit.id, referenceType: 'kit_desmontagem', notes: `Desmontagem - ${rotuloDoKit(kit.name, 'kit')}`, sinal: 1,
  });
  const { rows } = await client.query(
    `UPDATE products SET stock_qty = COALESCE(stock_qty, 0) - $1, updated_at = NOW()
      WHERE id = $2 RETURNING stock_qty`,
    [quantidade, kit.id]
  );
  await client.query(
    `INSERT INTO stock_movements (product_id, company_id, type, quantity, reference_id, reference_type, notes)
     VALUES ($1, $2, 'out', $3, $1, 'kit_desmontagem', $4)`,
    [kit.id, companyId, quantidade, `Desmontagem - ${rotuloDoKit(kit.name, 'kit')}`]
  );
  return { estoque: num(rows[0] && rows[0].stock_qty) };
}

module.exports = {
  CHAVE,
  MODOS,
  rotuloDoKit,
  MODO_PADRAO,
  MAX_ITENS,
  ErroDoKit,
  kitsPadraoDaFrente,
  kitsLigados,
  daParaMontar,
  custoDoKit,
  somaSeparados,
  margem,
  lerPedido,
  lerQuantidadeDeKits,
  sqlDaParaMontar,
  sqlEstoqueDoCatalogo,
  lerComponentes,
  conferirComponentes,
  gravarItens,
  baixarComponentes,
  devolverComponentes,
  ehNaHora,
  ehKit,
  prepararLinha,
  dividirPrecoDoKit,
  registrarKitsDaVenda,
  marcaDoKit,
  recusaDoKitNaHora,
  resumoDoKit,
  itensDoKit,
  listarKits,
  lerKit,
  abrirKit,
  montar,
  desmontar,
};
