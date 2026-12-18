// ============================================================
// AURA. — Recomendador e venda complementar (Perfumaria fase 5, 18/12/2026)
//
// Contrato: perfumaria-fase5-contrato.md. Mockup: perfumaria.html, tela 5
// ("Parecido com ...", "Combina com a compra").
//
// Regra fixa, explicavel e testavel (sem IA): pontos por familia e notas em
// comum com o perfume do carrinho e com o gosto do cliente (fase 4, 518).
// Cada ponto vira um pedaco do motivo mostrado no Caixa.
//
// PRECO: nada aqui le, devolve ou sugere preco/desconto. O app mostra o preco
// do cadastro, o mesmo da grade.
//
// So leitura: nenhuma consulta grava, e nada daqui roda na venda, no
// catalogo, no bipe ou no pdv-settings (so a rota GET /olfativo/recomendar).
// ============================================================
'use strict';

const { productVisibilityWhere } = require('../utils/companyGroup');
const { chaveDaNota } = require('./olfativo');

const ROTULO_DA_FAMILIA = {
  amadeirado: 'Amadeirado', floral: 'Floral', oriental: 'Oriental', citrico: 'Cítrico',
  frutado: 'Frutado', aromatico: 'Aromático', chipre: 'Chipre', aquatico: 'Aquático',
  gourmand: 'Gourmand', verde: 'Verde',
};

const MAX_CARRINHO = 20;
const MAX_PARECIDOS = 6;
const MAX_JUNTO = 4;
const MIN_VEZES_JUNTO = 2;
const DIAS_JUNTO = 180;
const MAX_CANDIDATOS = 3000;
const MAX_LINHAS_JUNTO = 100;
const MAX_PEDACOS = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const rotulo = (f) => ROTULO_DA_FAMILIA[f] || f;

/** "a,b,,x" -> uuids validos, sem repetir, os 20 ultimos (na ordem). */
function lerCarrinho(raw) {
  const lista = Array.isArray(raw) ? raw.join(',') : String(raw || '');
  const vistos = new Set();
  const out = [];
  for (const parte of lista.split(',')) {
    const id = parte.trim().toLowerCase();
    if (!UUID.test(id) || vistos.has(id)) continue;
    vistos.add(id);
    out.push(id);
  }
  return out.slice(-MAX_CARRINHO);
}

/** Todas as notas da ficha (saida, coracao, fundo): Map chave -> texto. */
function notasDaFicha(f) {
  const m = new Map();
  for (const camada of [f && f.notas_saida, f && f.notas_coracao, f && f.notas_fundo]) {
    for (const n of Array.isArray(camada) ? camada : []) {
      const k = chaveDaNota(n);
      if (k && !m.has(k)) m.set(k, String(n).trim());
    }
  }
  return m;
}

const temFicha = (f) => !!(f && (f.familia || notasDaFicha(f).size > 0));

/** ["cedro"] -> "cedro"; ["cedro","âmbar"] -> "cedro e âmbar"; 3 -> "a, b e c". */
function juntarNomes(nomes) {
  const l = nomes.map((n) => String(n).toLocaleLowerCase('pt-BR'));
  if (l.length <= 1) return l.join('');
  return l.slice(0, -1).join(', ') + ' e ' + l[l.length - 1];
}

/** O tamanho aparece no texto? "Eau de Parfum · 100 ml" casa com 100. */
function temTamanho(textos, ml) {
  if (!ml) return false;
  const re = new RegExp('(^|[^0-9])' + Number(ml) + '\\s*ml\\b', 'i');
  return (textos || []).some((t) => re.test(String(t || '')));
}

function prefsVazias() {
  return { gosta_familias: [], evita_familias: [], gosta_notas: [], evita_notas: [], tamanho_ml: null };
}

/** O cliente evita este produto (familia ou alguma nota)? */
function evitado(ficha, prefs) {
  if (!ficha) return false;
  if (ficha.familia && (prefs.evita_familias || []).includes(ficha.familia)) return true;
  const evita = new Set((prefs.evita_notas || []).map(chaveDaNota));
  if (evita.size === 0) return false;
  for (const k of notasDaFicha(ficha).keys()) if (evita.has(k)) return true;
  return false;
}

/**
 * Pontos e motivo de UM candidato. Pura.
 * @returns {{ pontos: number, afinidade: number, motivo: string }}
 */
function pontuar(c, { base, prefs, levou }) {
  const pedacos = [];
  let pontos = 0;
  let afinidade = 0;
  const notasC = notasDaFicha(c);

  if (base) {
    if (base.familia && c.familia === base.familia) {
      pontos += 3; afinidade += 3;
      pedacos.push('mesma família: ' + rotulo(c.familia));
    }
    const notasB = notasDaFicha(base);
    const comuns = [...notasC.entries()].filter(([k]) => notasB.has(k)).map(([, n]) => n).slice(0, 3);
    if (comuns.length) {
      pontos += comuns.length; afinidade += comuns.length;
      pedacos.push(juntarNomes(comuns) + ' em comum');
    }
  }

  const gostaF = prefs.gosta_familias || [];
  if (c.familia && gostaF.includes(c.familia)) {
    pontos += 2; afinidade += 2;
    pedacos.push('gosta de ' + rotulo(c.familia));
  }
  const gostaN = new Set((prefs.gosta_notas || []).map(chaveDaNota));
  const gostadas = [...notasC.entries()].filter(([k]) => gostaN.has(k)).map(([, n]) => n).slice(0, 3);
  if (gostadas.length) {
    pontos += gostadas.length; afinidade += gostadas.length;
    pedacos.push('gosta de ' + juntarNomes(gostadas));
  }
  const levouF = new Set((levou || []).map((l) => l && l.familia).filter(Boolean));
  if (c.familia && levouF.has(c.familia) && !gostaF.includes(c.familia)) {
    pontos += 1; afinidade += 1;
    // "mesma familia: X" ja explica; o ponto conta, o texto nao repete.
    if (!(base && base.familia === c.familia)) pedacos.push('já levou ' + rotulo(c.familia));
  }

  if (prefs.tamanho_ml && temTamanho([...(c.rotulos || []), c.nome], prefs.tamanho_ml)) {
    pontos += 1;
    pedacos.push('tem ' + Number(prefs.tamanho_ml) + ' ml');
  }

  return { pontos, afinidade, motivo: pedacos.slice(0, MAX_PEDACOS).join(' · ') };
}

const porNome = (a, b) => (String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR')
  || String(a.product_id).localeCompare(String(b.product_id)));

/**
 * "Parecido com" / "Pode gostar". Pura.
 * @param {object} p
 * @param {string[]} p.carrinho  ids na ordem
 * @param {Map<string,object>} p.fichasDoCarrinho  id -> ficha
 * @param {object[]} p.candidatos  { product_id, nome, familia, notas_*, rotulos, estoque }
 * @param {object|null} p.prefs
 * @param {object[]} p.levou
 */
function recomendar({ carrinho, fichasDoCarrinho, candidatos, prefs, levou }) {
  const pr = { ...prefsVazias(), ...(prefs || {}) };
  const noCarrinho = new Set(carrinho || []);
  let base = null;
  for (let i = (carrinho || []).length - 1; i >= 0; i -= 1) {
    const f = fichasDoCarrinho && fichasDoCarrinho.get(carrinho[i]);
    if (temFicha(f)) { base = { ...f, product_id: carrinho[i] }; break; }
  }

  const lista = [];
  for (const c of candidatos || []) {
    if (noCarrinho.has(c.product_id)) continue;
    if (!(Number(c.estoque) > 0)) continue;
    if (evitado(c, pr)) continue;
    const r = pontuar(c, { base, prefs: pr, levou });
    if (r.afinidade < 1) continue;
    lista.push({ product_id: c.product_id, nome: c.nome, pontos: r.pontos, motivo: r.motivo });
  }
  lista.sort((a, b) => (b.pontos - a.pontos) || porNome(a, b));
  return { base: base ? base.product_id : null, parecidos: lista.slice(0, MAX_PARECIDOS) };
}

/**
 * "Combina com a compra". Pura.
 * @param {object[]} linhas  { product_id, nome, vezes, estoque, familia?, notas_*? }
 */
function montarJunto({ linhas, carrinho, parecidos, prefs }) {
  const pr = { ...prefsVazias(), ...(prefs || {}) };
  const fora = new Set([...(carrinho || []), ...(parecidos || []).map((p) => p.product_id)]);
  const lista = [];
  for (const l of linhas || []) {
    if (fora.has(l.product_id)) continue;
    const vezes = Number(l.vezes) || 0;
    if (vezes < MIN_VEZES_JUNTO) continue;
    if (!(Number(l.estoque) > 0)) continue;
    if (evitado(l, pr)) continue;
    lista.push({ product_id: l.product_id, nome: l.nome, vezes, motivo: `Saiu junto em ${vezes} vendas` });
  }
  lista.sort((a, b) => (b.vezes - a.vezes) || porNome(a, b));
  return lista.slice(0, MAX_JUNTO);
}

// ─── banco ───────────────────────────────────────────────────

// Estoque que da para vender: com apresentacao ativa, a soma das que nao sao
// tester; kit na hora, o que da para montar; senao o stock_qty (a mesma
// leitura do catalogo, services/kits.sqlEstoqueDoCatalogo).
const ESTOQUE_VENDAVEL = `
  CASE
    WHEN EXISTS (SELECT 1 FROM product_variants pv WHERE pv.product_id = p.id AND pv.is_active = true)
      THEN COALESCE((SELECT SUM(pv.stock_qty) FROM product_variants pv
                      WHERE pv.product_id = p.id AND pv.is_active = true
                        AND pv.nao_vende IS NOT TRUE), 0)
    WHEN p.kit_modo = 'na_hora' THEN kit_da_para_montar(p.id)
    ELSE COALESCE(p.stock_qty, 0)
  END`;

// Textos das apresentacoes vendaveis com estoque (para o tamanho preferido).
const ROTULOS_VENDAVEIS = `
  COALESCE((SELECT array_agg(DISTINCT t.txt) FROM (
     SELECT pvv.value AS txt
       FROM product_variants pv JOIN product_variant_values pvv ON pvv.variant_id = pv.id
      WHERE pv.product_id = p.id AND pv.is_active = true AND pv.nao_vende IS NOT TRUE AND pv.stock_qty > 0
     UNION ALL
     SELECT pv.sku_suffix FROM product_variants pv
      WHERE pv.product_id = p.id AND pv.is_active = true AND pv.nao_vende IS NOT TRUE AND pv.stock_qty > 0
        AND pv.sku_suffix IS NOT NULL) t), '{}')`;

const FICHA = 'o.familia, o.notas_saida, o.notas_coracao, o.notas_fundo';

/** Fichas dos produtos do carrinho que a loja ve: Map id -> ficha. */
async function fichasDoCarrinho(consultar, companyId, ids) {
  if (!ids.length) return new Map();
  const { rows } = await consultar(
    `SELECT o.product_id, ${FICHA}
       FROM product_olfativo o
       JOIN products p ON p.id = o.product_id
      WHERE o.product_id = ANY($2::uuid[])
        AND ${productVisibilityWhere('$1', 'p.')}`,
    [companyId, ids]
  );
  return new Map(rows.map((r) => [String(r.product_id), r]));
}

/** Candidatos: ativos, com ficha, que a loja ve, com o estoque vendavel. */
async function candidatos(consultar, companyId, { comRotulos }) {
  const { rows } = await consultar(
    `SELECT * FROM (
       SELECT p.id AS product_id, p.name AS nome, ${FICHA},
              ${ESTOQUE_VENDAVEL} AS estoque
              ${comRotulos ? `, ${ROTULOS_VENDAVEIS} AS rotulos` : ''}
         FROM product_olfativo o
         JOIN products p ON p.id = o.product_id
        WHERE p.is_active IS NOT FALSE
          AND ${productVisibilityWhere('$1', 'p.')}
     ) c
      WHERE c.estoque > 0
      ORDER BY c.product_id
      LIMIT ${MAX_CANDIDATOS}`,
    [companyId]
  );
  return rows.map((r) => ({ ...r, product_id: String(r.product_id), estoque: Number(r.estoque) || 0 }));
}

/**
 * Produtos que sairam nas mesmas vendas desta loja (180 dias, sem cancelada e
 * sem troca), com o estoque vendavel e a ficha (para tirar o que o cliente
 * evita). So produtos que a loja ve e ativos.
 */
async function saemJunto(consultar, companyId, ids) {
  if (!ids.length) return [];
  // Ativo, visivel e com estoque sao filtrados ANTES do corte: os mais
  // vendidos juntos que sairam de linha ou zeraram nao escondem os validos.
  const { rows } = await consultar(
    `WITH vendas AS (
       SELECT DISTINCT s.id
         FROM sales s
         JOIN sale_items si ON si.sale_id = s.id
        WHERE s.company_id = $1
          AND s.created_at >= now() - interval '${DIAS_JUNTO} days'
          AND s.status IS DISTINCT FROM 'cancelled'
          AND s.type IS DISTINCT FROM 'troca'
          AND si.product_id = ANY($2::uuid[])
     ), juntos AS (
       SELECT si.product_id, COUNT(DISTINCT si.sale_id)::int AS vezes
         FROM sale_items si
         JOIN vendas v ON v.id = si.sale_id
        WHERE si.product_id IS NOT NULL
          AND NOT (si.product_id = ANY($2::uuid[]))
        GROUP BY si.product_id
       HAVING COUNT(DISTINCT si.sale_id) >= ${MIN_VEZES_JUNTO}
     ), validos AS (
       SELECT p.id AS product_id, p.name AS nome, j.vezes, ${FICHA},
              ${ESTOQUE_VENDAVEL} AS estoque
         FROM juntos j
         JOIN products p ON p.id = j.product_id
         LEFT JOIN product_olfativo o ON o.product_id = p.id
        WHERE p.is_active IS NOT FALSE
          AND ${productVisibilityWhere('$1', 'p.')}
     )
     SELECT * FROM validos
      WHERE estoque > 0
      ORDER BY vezes DESC, product_id
      LIMIT ${MAX_LINHAS_JUNTO}`,
    [companyId, ids]
  );
  return rows.map((r) => ({ ...r, product_id: String(r.product_id), estoque: Number(r.estoque) || 0 }));
}

/**
 * Tudo junto. `cliente` = { preferencias, levou } (fase 4) ou null.
 */
async function recomendarDoBanco(consultar, { companyId, carrinho, cliente }) {
  const prefs = (cliente && cliente.preferencias) || null;
  const levou = (cliente && cliente.levou) || [];
  const [fichas, linhas] = await Promise.all([
    fichasDoCarrinho(consultar, companyId, carrinho),
    saemJunto(consultar, companyId, carrinho),
  ]);
  // Sem perfume com ficha no carrinho e sem nada do cliente, nao ha o que
  // pontuar: a lista de candidatos nem e lida.
  const temBase = [...fichas.values()].some(temFicha);
  const temGosto = !!(prefs && ((prefs.gosta_familias || []).length || (prefs.gosta_notas || []).length)) || levou.length > 0;
  const cands = temBase || temGosto
    ? await candidatos(consultar, companyId, { comRotulos: !!(prefs && prefs.tamanho_ml) })
    : [];
  const r = recomendar({ carrinho, fichasDoCarrinho: fichas, candidatos: cands, prefs, levou });
  const junto = montarJunto({ linhas, carrinho, parecidos: r.parecidos, prefs });
  return { base: r.base, parecidos: r.parecidos, junto };
}

module.exports = {
  ROTULO_DA_FAMILIA, MAX_CARRINHO, MAX_PARECIDOS, MAX_JUNTO, MIN_VEZES_JUNTO, DIAS_JUNTO,
  lerCarrinho, notasDaFicha, juntarNomes, temTamanho, evitado, pontuar, recomendar, montarJunto,
  recomendarDoBanco,
};
