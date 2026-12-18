// ============================================================
// AURA. — Bar e cozinha (Adegas e Bares, fase 2, migration 513, 17/12/2026)
//
// O que o lançamento da comanda (routes/comandas.js), a tela Bar e cozinha
// (routes/preparo.js) e o Salão (routes/mesas.js) dividem: a sonda da 513,
// o setor de preparo do produto, a criação do preparo e a montagem dos
// CARTÕES.
//
// SETOR: vem da categoria do produto (product_categories.preparo_setor):
// 'bar', 'cozinha' ou 'direto'. Categoria sem setor herda da categoria-mãe
// mais próxima que tenha (pelo path da árvore); nenhuma = 'direto'. Vale a
// categoria PRIMÁRIA do produto (a "verdade contábil" da 258); sem primária,
// o primeiro vínculo. Produto sem categoria, item sem produto (lançado à mão)
// ou produto que a loja não enxerga = 'direto'. Só bar e cozinha geram
// preparo.
//
// CARTÃO = comanda + rodada + setor. Status vem dos itens: 'novo' (algum sem
// pronto), 'pronto' (todos prontos, algum não entregue), 'entregue' (todos).
// Item cancelado (511) sai do cartão: o cancelamento tira do preparo a
// quantidade cancelada e apaga o preparo que chega a zero (routes/
// comandas.js). Pedir 4, cobrar 2 e cancelar o resto deixa 2 no cartão (o
// que já foi cobrado continua saindo). Cartão sem preparo some.
// Atraso: cartão 'novo' há mais de 10 min no bar ou 20 min na cozinha
// (ATRASO_MIN, devolvido na resposta, sem configuração nesta fase). O
// tempo é o do BANCO (NOW()), para o relógio de um aparelho errado não
// mudar o atraso.
//
// O que entra na tela: cartões não entregues e os entregues nos últimos 10
// min (para desfazer engano), sempre de preparo criado nas últimas 12 h
// (TETO_H). Comanda FECHADA (paga no balcão com o pedido ainda saindo): o
// cartão fica até ser entregue, dentro do mesmo teto; entregue, vale os 10
// min como qualquer outro (regra de 17/12, no lugar dos "10 min depois de
// fechar" do contrato). O corte de 12 h vale também para comanda aberta e é
// o que deixa a leitura de 15 em 15 s barata: o índice (company_id,
// created_at) da 513 entrega só o preparo recente, sem ler o histórico.
// Comanda cancelada (inclusive a origem de uma juntada, cujo preparo vai
// para a destino): fora na hora.
//
// Sem a 513 (deploy antes da migration): o lançamento segue como na fase 1
// e as rotas /preparo respondem 503 BAR_COZINHA_UNAVAILABLE. A sonda é a
// coluna pdv_comanda_items.obs, criada por último na 513 ("existe" fica;
// "não existe" é reperguntado depois de 60 s).
// ============================================================
'use strict';

const salao = require('./salao');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SETORES = ['bar', 'cozinha'];
const SETORES_DA_CATEGORIA = ['bar', 'cozinha', 'direto'];
const ATRASO_MIN = Object.freeze({ bar: 10, cozinha: 20 });
// Entregue há até isto ainda aparece na tela (para desfazer engano).
const JANELA_MIN = 10;
// Preparo mais velho que isto (desde o pedido) não aparece na tela.
const TETO_H = 12;
const MAX_OBS = 80;
const MAX_CHAVES = 200;

const { erro } = salao;

// ─── Sonda da 513 ────────────────────────────────────────────
let _tem = null;
let _checkedAt = 0;

async function temBarCozinha(q) {
  if (_tem === true) return true;
  const now = Date.now();
  if (_tem === false && (now - _checkedAt) < 60000) return false;
  try {
    const r = await q.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'pdv_comanda_items'
            AND column_name = 'obs'
       ) AS ok`
    );
    _tem = !!(r && r.rows && r.rows[0] && r.rows[0].ok === true);
  } catch (e) {
    _tem = false;
  }
  _checkedAt = now;
  return _tem;
}

function _resetCache() { _tem = null; _checkedAt = 0; }

/**
 * Libera as rotas da tela Bar e cozinha: a 513 no banco e o módulo
 * "bar_cozinha" (plano Negócio ou superior, lido do banco — o mesmo
 * assertSalao da fase 1). Na escrita, também comanda_enabled.
 */
async function assertBarCozinha(q, companyId, opts = {}) {
  if (!(await temBarCozinha(q))) {
    throw erro(503, 'A tela Bar e cozinha ainda não está disponível. Tente de novo em instantes.', 'BAR_COZINHA_UNAVAILABLE');
  }
  await salao.assertSalao(q, companyId, { escrita: !!opts.escrita, modulo: 'bar_cozinha' });
}

// ─── Campos ──────────────────────────────────────────────────

// Observação do item: aparada, espaços colapsados, sem caractere de
// controle, até 80. Vazio, ausente ou não-texto → null.
function obsDoItem(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return Array.from(s).slice(0, MAX_OBS).join('').trim();
}

/** 'bar' | 'cozinha' | 'direto' | null (veio vazio = herda) | undefined (inválido). */
function setorDaCategoria(raw) {
  if (raw === null || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  return SETORES_DA_CATEGORIA.includes(s) ? s : undefined;
}

function chaveDoCartao(comandaId, rodada, setor) {
  return `${comandaId}:${Number(rodada)}:${setor}`;
}

/** "uuid:3:bar" → { comanda_id, rodada, setor } ou null. */
function lerChave(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^([0-9a-f-]{36}):(\d{1,6}):(bar|cozinha)$/i.exec(raw.trim());
  if (!m || !UUID_RE.test(m[1])) return null;
  const rodada = parseInt(m[2], 10);
  if (!(rodada >= 1)) return null;
  return { comanda_id: m[1].toLowerCase(), rodada, setor: m[3].toLowerCase() };
}

/** Corpo { comanda_id, rodada, setor } das rotas de pronto/entregue. */
function lerCartao(body) {
  const b = body || {};
  const comandaId = String(b.comanda_id || '').trim().toLowerCase();
  const rodada = salao.inteiroEntre(b.rodada, 1, 999999);
  const setor = String(b.setor || '').trim().toLowerCase();
  if (!UUID_RE.test(comandaId) || !rodada || Number.isNaN(rodada) || !SETORES.includes(setor)) {
    throw erro(400, 'Cartão inválido. Atualize a tela e tente de novo.', 'CARTAO_INVALIDO');
  }
  return { comanda_id: comandaId, rodada, setor };
}

// ─── Setor do produto ────────────────────────────────────────

// Produto da loja OU compartilhado por outra loja do mesmo grupo (mesma
// regra de listVisibilityWhere de products.js; cópia, como nas outras rotas).
function produtoVisivel(cidParam, alias) {
  return `(${alias}.company_id = ${cidParam} OR (
    ${alias}.is_group_shared = true
    AND ${alias}.company_id IN (
      SELECT id FROM companies
      WHERE COALESCE(NULLIF(billing_owner_company_id, id), id) = (
        SELECT COALESCE(NULLIF(billing_owner_company_id, id), id)
        FROM companies WHERE id = ${cidParam}
      )
    )
  ))`;
}

/**
 * Setor de preparo de cada produto. Só volta quem é bar ou cozinha (o resto
 * é 'direto').
 * @returns {Promise<Map<string, 'bar'|'cozinha'>>}
 */
async function setoresDosProdutos(q, companyId, productIds) {
  const ids = [...new Set((productIds || []).filter((id) => id && UUID_RE.test(String(id))).map((id) => String(id).toLowerCase()))];
  const out = new Map();
  if (!ids.length) return out;
  const { rows } = await q.query(
    `WITH cat AS (
       SELECT DISTINCT ON (l.product_id)
              l.product_id, c.company_id, c.type, c.path, c.preparo_setor
         FROM product_category_links l
         JOIN product_categories c ON c.id = l.category_id
         JOIN products p ON p.id = l.product_id
        WHERE l.product_id = ANY($1::uuid[])
          AND ${produtoVisivel('$2', 'p')}
        ORDER BY l.product_id, l.is_primary DESC, l.created_at ASC, l.category_id ASC
     )
     SELECT cat.product_id,
            COALESCE(cat.preparo_setor, (
              SELECT a.preparo_setor FROM product_categories a
               WHERE a.company_id = cat.company_id AND a.type = cat.type
                 AND a.preparo_setor IS NOT NULL
                 AND cat.path IS NOT NULL AND a.path IS NOT NULL
                 AND left(cat.path, length(a.path) + 1) = a.path || '/'
               ORDER BY length(a.path) DESC
               LIMIT 1
            )) AS setor
       FROM cat`,
    [ids, companyId]
  );
  for (const r of rows) {
    if (SETORES.includes(r.setor)) out.set(String(r.product_id).toLowerCase(), r.setor);
  }
  return out;
}

/**
 * Cria o preparo dos itens recém-lançados que vão para bar ou cozinha (na
 * transação do lançamento, com a rodada dele).
 * @param {Array<{id: string, product_id: string|null, quantity: number}>} itens
 * @returns {Promise<number>} quantos itens foram para bar/cozinha
 */
async function criarPreparo(client, { companyId, comandaId, rodada, itens }) {
  const setores = await setoresDosProdutos(client, companyId, itens.map((it) => it.product_id));
  if (!setores.size) return 0;
  const ids = [];
  const sets = [];
  const qtds = [];
  for (const it of itens) {
    const setor = it.product_id ? setores.get(String(it.product_id).toLowerCase()) : null;
    if (!setor || !it.id) continue;
    ids.push(it.id);
    sets.push(setor);
    qtds.push(it.quantity);
  }
  if (!ids.length) return 0;
  await client.query(
    `INSERT INTO pdv_comanda_preparo (company_id, comanda_id, item_id, rodada, setor, quantidade)
     SELECT $1, $2, x.item_id, $3, x.setor, x.quantidade
       FROM unnest($4::uuid[], $5::text[], $6::numeric[]) AS x(item_id, setor, quantidade)
     ON CONFLICT (item_id) DO NOTHING`,
    [companyId, comandaId, rodada, ids, sets, qtds]
  );
  return ids.length;
}

/**
 * Juntar comandas: o preparo dos itens que foram para a destino vai junto,
 * com a comanda e a rodada novas dos itens (senão o cartão sumiria com a
 * origem cancelada). Pronto, entregue, impresso e a hora do pedido ficam.
 */
async function moverPreparoDaJuntada(client, { origemId, destinoId }) {
  await client.query(
    `UPDATE pdv_comanda_preparo p
        SET comanda_id = i.comanda_id, rodada = i.rodada
       FROM pdv_comanda_items i
      WHERE p.item_id = i.id AND p.comanda_id = $1 AND i.comanda_id = $2
        AND i.rodada IS NOT NULL`,
    [origemId, destinoId]
  );
}

// ─── Estado ──────────────────────────────────────────────────

function statusDoItem(r) {
  if (r.entregue_em) return 'entregue';
  if (r.pronto_em) return 'pronto';
  return 'novo';
}

/** `preparo` do item na comanda: { setor, status } ou null. */
function preparoDoItem(r) {
  if (!r || !r.preparo_setor) return null;
  return {
    setor: r.preparo_setor,
    status: statusDoItem({ entregue_em: r.preparo_entregue_em, pronto_em: r.preparo_pronto_em }),
  };
}

function cartaoOut(r, agora) {
  const status = r.todos_entregues ? 'entregue' : (r.todos_prontos ? 'pronto' : 'novo');
  const desde = r.desde instanceof Date ? r.desde : new Date(r.desde);
  const decorrido = Math.max(0, agora.getTime() - desde.getTime());
  const limite = ATRASO_MIN[r.setor];
  return {
    chave: chaveDoCartao(r.comanda_id, r.rodada, r.setor),
    comanda_id: r.comanda_id,
    comanda_number: Number(r.comanda_number),
    comanda_name: r.comanda_name || null,
    mesa: r.mesa_numero == null ? null : { numero: Number(r.mesa_numero), nome: r.mesa_nome || null },
    rodada: Number(r.rodada),
    setor: r.setor,
    status,
    desde,
    minutos: Math.floor(decorrido / 60000),
    atrasado: status === 'novo' && decorrido > limite * 60000,
    impresso: !!r.impresso,
    itens: (r.itens || []).map((it) => ({
      item_id: it.item_id,
      nome: it.nome || '',
      quantidade: Number(it.quantidade) || 0,
      obs: it.obs || null,
      pronto: !!it.pronto,
    })),
    // Uso interno (resumo das mesas); sai antes de responder.
    _mesa_id: r.mesa_id || null,
  };
}

function semInterno(c) {
  const { _mesa_id, ...resto } = c; // eslint-disable-line no-unused-vars
  return resto;
}

/**
 * Os cartões da loja.
 * @param {object} q
 * @param {string} companyId
 * @param {{setor?: 'bar'|'cozinha'|null, cartao?: {comanda_id, rodada, setor}}} [opts]
 *   setor: só os desse setor; cartao: só esse (sem a janela de tempo: é a
 *   resposta de pronto/entregue/desfazer).
 * @returns {Promise<{cartoes: object[], agora: Date}>}
 */
async function carregarCartoes(q, companyId, opts = {}) {
  const params = [companyId];
  const filtros = [];
  let janela = true;
  if (opts.cartao) {
    janela = false;
    params.push(opts.cartao.comanda_id, opts.cartao.rodada, opts.cartao.setor);
    filtros.push(`p.comanda_id = $2 AND p.rodada = $3 AND p.setor = $4`);
  } else if (opts.setor) {
    params.push(opts.setor);
    filtros.push(`p.setor = $${params.length}`);
  }
  const { rows } = await q.query(
    `SELECT NOW() AS agora,
            p.comanda_id, p.rodada, p.setor,
            c.number AS comanda_number, c.name AS comanda_name, c.mesa_id,
            m.numero AS mesa_numero, m.nome AS mesa_nome,
            MIN(p.created_at) AS desde,
            bool_and(p.pronto_em IS NOT NULL) AS todos_prontos,
            bool_and(p.entregue_em IS NOT NULL) AS todos_entregues,
            bool_and(p.impresso_em IS NOT NULL) AS impresso,
            json_agg(json_build_object(
              'item_id', i.id, 'nome', i.name, 'quantidade', p.quantidade,
              'obs', i.obs, 'pronto', p.pronto_em IS NOT NULL
            ) ORDER BY i.seq) AS itens
       FROM pdv_comanda_preparo p
       JOIN pdv_comanda_items i ON i.id = p.item_id
       JOIN pdv_comandas c ON c.id = p.comanda_id AND c.company_id = p.company_id
       LEFT JOIN pdv_mesas m ON m.id = c.mesa_id
      WHERE p.company_id = $1${filtros.length ? ` AND ${filtros.join(' AND ')}` : ''}${janela ? `
        AND p.created_at >= NOW() - INTERVAL '${TETO_H} hours'
        AND (c.status = 'open'
             OR (c.status = 'closed' AND c.closed_at >= NOW() - INTERVAL '${TETO_H} hours'))` : ''}
      GROUP BY p.comanda_id, p.rodada, p.setor, c.id, m.id${janela ? `
     HAVING NOT bool_and(p.entregue_em IS NOT NULL)
         OR MAX(p.entregue_em) >= NOW() - INTERVAL '${JANELA_MIN} minutes'` : ''}
      ORDER BY MIN(p.created_at) ASC, c.number ASC, p.rodada ASC, p.setor ASC
      LIMIT 500`,
    params
  );
  let agora = rows.length ? rows[0].agora : null;
  if (!agora) {
    const r = await q.query('SELECT NOW() AS agora');
    agora = r.rows[0].agora;
  }
  agora = agora instanceof Date ? agora : new Date(agora);
  const cartoes = rows.map((r) => cartaoOut(r, agora));
  if (!opts.cartao) await juntarCancelados(q, companyId, opts.setor || null, cartoes, agora);
  return { cartoes, agora };
}

// ─── Itens cancelados (18/12/2026, pedido do Caio) ───────────
// Cancelar um item tira a quantidade dele do preparo (comandas.js,
// cancelarItem): sem isto o item sumia do cartão e, se era o único, o
// cartão sumia junto, e a cozinha seguia fazendo sem saber. Agora o item
// cancelado nos últimos JANELA_MIN minutos aparece riscado no cartão da
// rodada dele (`cancelado: true`, quantidade cancelada, depois dos ativos).
// Cartão em que só sobraram cancelados sai com status 'cancelado': fora do
// atraso, do resumo do Salão e de pronto/entregue, e some sozinho com a
// janela. Sem migration: o setor vem do produto (setoresDosProdutos), então
// item lançado à mão (sem produto) fica fora. Comanda aberta ou fechada
// dentro do teto, como os cartões.
async function juntarCancelados(q, companyId, setor, cartoes, agora) {
  let rows;
  try {
    ({ rows } = await q.query(
      `SELECT i.id AS item_id, i.name AS nome, i.quantity AS quantidade, i.product_id,
              i.comanda_id, i.rodada, i.cancelled_at,
              c.number AS comanda_number, c.name AS comanda_name, c.mesa_id,
              m.numero AS mesa_numero, m.nome AS mesa_nome
         FROM pdv_comanda_items i
         JOIN pdv_comandas c ON c.id = i.comanda_id AND c.company_id = $1
         LEFT JOIN pdv_mesas m ON m.id = c.mesa_id
        WHERE i.cancelled_at >= NOW() - INTERVAL '${JANELA_MIN} minutes'
          AND i.rodada IS NOT NULL AND i.product_id IS NOT NULL
          AND (c.status = 'open'
               OR (c.status = 'closed' AND c.closed_at >= NOW() - INTERVAL '${TETO_H} hours'))
        ORDER BY i.cancelled_at ASC, i.seq ASC
        LIMIT 200`,
      [companyId]
    ));
  } catch (err) {
    if (err && (err.code === '42703' || err.code === '42P01')) return; // sem a 511/512
    throw err;
  }
  if (!rows.length) return;
  const setores = await setoresDosProdutos(q, companyId, rows.map((r) => r.product_id));
  const porChave = new Map(cartoes.map((c) => [c.chave, c]));
  let novos = false;
  for (const r of rows) {
    const s = setores.get(String(r.product_id).toLowerCase());
    if (!s || (setor && s !== setor)) continue;
    const chave = chaveDoCartao(r.comanda_id, r.rodada, s);
    let c = porChave.get(chave);
    if (!c) {
      const desde = r.cancelled_at instanceof Date ? r.cancelled_at : new Date(r.cancelled_at);
      c = {
        chave,
        comanda_id: r.comanda_id,
        comanda_number: Number(r.comanda_number),
        comanda_name: r.comanda_name || null,
        mesa: r.mesa_numero == null ? null : { numero: Number(r.mesa_numero), nome: r.mesa_nome || null },
        rodada: Number(r.rodada),
        setor: s,
        status: 'cancelado',
        desde,
        minutos: Math.floor(Math.max(0, agora.getTime() - desde.getTime()) / 60000),
        atrasado: false,
        impresso: true,
        itens: [],
        _mesa_id: r.mesa_id || null,
      };
      porChave.set(chave, c);
      cartoes.push(c);
      novos = true;
    }
    c.itens.push({
      item_id: r.item_id,
      nome: r.nome || '',
      quantidade: Number(r.quantidade) || 0,
      obs: null,
      pronto: false,
      cancelado: true,
    });
  }
  if (novos) {
    cartoes.sort((a, b) => (a.desde - b.desde) || (a.comanda_number - b.comanda_number)
      || (a.rodada - b.rodada) || (a.setor < b.setor ? -1 : a.setor > b.setor ? 1 : 0));
  }
}

/**
 * Resumo para o Salão, por comanda: { pronto_para_levar, atrasado } e o
 * total de cartões não entregues (pedidos_saindo).
 * atrasado: o setor do cartão atrasado há mais tempo além do limite.
 */
function resumoDoSalao(cartoes) {
  const porComanda = new Map();
  let saindo = 0;
  for (const c of cartoes) {
    if (c.status === 'entregue' || c.status === 'cancelado') continue;
    saindo += 1;
    const r = porComanda.get(c.comanda_id) || { pronto_para_levar: false, atrasado: null, _excesso: -1 };
    if (c.status === 'pronto') r.pronto_para_levar = true;
    if (c.atrasado) {
      const excesso = c.minutos - ATRASO_MIN[c.setor];
      if (excesso > r._excesso) { r._excesso = excesso; r.atrasado = c.setor; }
    }
    porComanda.set(c.comanda_id, r);
  }
  return { porComanda, pedidos_saindo: saindo };
}

module.exports = {
  ATRASO_MIN, JANELA_MIN, TETO_H, MAX_OBS, MAX_CHAVES, SETORES,
  temBarCozinha, assertBarCozinha, obsDoItem, setorDaCategoria, chaveDoCartao, lerChave, lerCartao,
  setoresDosProdutos, criarPreparo, moverPreparoDaJuntada, preparoDoItem, carregarCartoes, semInterno,
  resumoDoSalao, _resetCache,
};
