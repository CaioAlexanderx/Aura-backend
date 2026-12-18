// ============================================================
// AURA. — Apresentacoes da perfumaria (fase 0, migration 515, 17/12/2026)
//
// A variante do perfume e a "apresentacao" (por exemplo "Eau de Parfum ·
// 100 ml"). Cada uma pode ter preco proprio (price_override, que ja
// existia), custo proprio (cost_override) e ser tester (nao_vende).
//
// Este modulo guarda as regras que mais de uma rota usa:
//   - o 409 do tester (APRESENTACAO_NAO_VENDE), igual em todo caminho que
//     vende variante (Caixa, venda rapida, item somado a venda, comanda);
//   - o custo da linha vendida: o da apresentacao, senao o do produto;
//   - a leitura dos mapas `prices`, `costs` e `nao_vende` do PUT da grade
//     (routes/productsVariations.js). Mapa ausente = o que esta gravado fica
//     (o app antigo nao manda e nao pode apagar nada).
//
// Preco e sempre do lojista: nada aqui sugere ou preenche preco.
// ============================================================
'use strict';

const NAO_VENDE_CODE = 'APRESENTACAO_NAO_VENDE';
const NAO_VENDE_MENSAGEM = 'Este item é tester e não pode ser vendido.';

/** Corpo do 409 do tester. */
function corpoNaoVende({ product_id = null, variant_id = null } = {}) {
  return {
    error: NAO_VENDE_MENSAGEM,
    code: NAO_VENDE_CODE,
    product_id: product_id || null,
    variant_id: variant_id || null,
  };
}

/** A linha da variante e de um tester? (so `true` conta) */
function ehTester(variante) {
  return !!variante && variante.nao_vende === true;
}

/**
 * Custo da linha vendida: COALESCE(v.cost_override, p.cost_price), como
 * numero. Sem nenhum dos dois, 0 (o que a venda sempre gravou).
 */
function custoDaLinha(custoDoProduto, custoDaVariante) {
  const v = custoDaVariante === null || custoDaVariante === undefined || custoDaVariante === ''
    ? NaN : parseFloat(custoDaVariante);
  if (Number.isFinite(v)) return v;
  const p = parseFloat(custoDoProduto || 0);
  return Number.isFinite(p) ? p : 0;
}

// NUMERIC(10,2) em price_override e em sale_items.unit_cost.
const VALOR_MAXIMO = 99999999.99;

function veioNoCorpo(body, nome) {
  return !!(body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, nome));
}

/**
 * Mapa de valores em dinheiro do PUT (`prices` ou `costs`).
 *   { veio: false }                       — o corpo nao trouxe o mapa;
 *   { veio: true, mapa: { chave: n } }    — valores validos (null = sem valor proprio);
 *   { veio: true, erro: 'mensagem' }      — valor que nao e numero >= 0.
 * Valor vazio ('' ou null) vale null: a apresentacao volta a usar o do produto.
 */
function lerMapaDeValores(body, nome, rotulo) {
  if (!veioNoCorpo(body, nome)) return { veio: false };
  const bruto = body[nome];
  if (bruto === null) return { veio: true, mapa: {} };
  if (typeof bruto !== 'object' || Array.isArray(bruto)) {
    return { veio: true, erro: nome + ' deve ser um objeto { "cor|tamanho": valor }' };
  }
  const mapa = {};
  for (const chave of Object.keys(bruto)) {
    const v = bruto[chave];
    if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) {
      mapa[chave] = null;
      continue;
    }
    const n = typeof v === 'number' ? v : (typeof v === 'string' ? Number(v.trim().replace(',', '.')) : NaN);
    if (!Number.isFinite(n) || n < 0 || n > VALOR_MAXIMO) {
      return { veio: true, erro: rotulo + ' inválido: "' + String(v) + '". Use um valor a partir de zero.' };
    }
    mapa[chave] = Math.round(n * 100) / 100;
  }
  return { veio: true, mapa };
}

/** Mapa `nao_vende` do PUT: { veio, mapa: { chave: true } } (so `true` marca). */
function lerMapaNaoVende(body) {
  if (!veioNoCorpo(body, 'nao_vende')) return { veio: false };
  const bruto = body.nao_vende;
  if (bruto === null) return { veio: true, mapa: {} };
  if (typeof bruto !== 'object' || Array.isArray(bruto)) {
    return { veio: true, erro: 'nao_vende deve ser um objeto { "cor|tamanho": true }' };
  }
  const mapa = {};
  for (const chave of Object.keys(bruto)) {
    if (bruto[chave] === true) mapa[chave] = true;
  }
  return { veio: true, mapa };
}

module.exports = {
  NAO_VENDE_CODE,
  NAO_VENDE_MENSAGEM,
  VALOR_MAXIMO,
  corpoNaoVende,
  ehTester,
  custoDaLinha,
  lerMapaDeValores,
  lerMapaNaoVende,
};
