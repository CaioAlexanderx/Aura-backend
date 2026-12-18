// ============================================================
// AURA. — Kit ABERTO na nota fiscal (Perfumaria fase 2, migration 517)
//
// Parecer da Celia (18/12/2026), Sefaz-SP RC 32978/2025 e RC 30665/2024: o
// kit "nao constitui mercadoria autonoma". Na NFC-e a linha do kit vira uma
// linha por componente, com o NCM, CFOP, CSOSN, CEST e codigo de barras do
// COMPONENTE (o /emit le o cadastro de cada um pelo product_id, como em
// qualquer item). O codigo de barras do kit nunca vai como codigo de item.
// O nome do kit vai em infAdProd ("Kit <nome>").
//
// A divisao do preco foi gravada na venda (sale_item_kit_components, feita
// por services/kits.dividirPrecoDoKit): reemitir depois de mudar o kit sai
// igual. Componente a R$ 0,00 (embalagem) nao vira linha.
//
// O desconto que a linha do kit traz alem do lapis (a parte do cupom/desconto
// da venda que o rateio deu a ela) e dividido entre os componentes na
// proporcao do valor liquido de cada um; centavos: cada parte arredondada e
// a sobra na maior linha. Assim soma(vProd) - soma(vDesc) continua igual ao
// da linha do kit e os pagamentos fecham.
// ============================================================
'use strict';

const { rotuloDoKit } = require('./kits');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ehUuid = (v) => typeof v === 'string' && UUID.test(v);
const centavos = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

/** Divide `totalC` (centavos) na proporcao de `bases` (centavos): arredonda e poe a sobra na maior. */
function dividir(bases, totalC) {
  const partes = bases.map(() => 0);
  const soma = bases.reduce((s, b) => s + Math.max(0, b), 0);
  if (!(totalC > 0) || soma <= 0) return partes;
  let maior = -1;
  let dado = 0;
  bases.forEach((b, i) => {
    if (b <= 0) return;
    partes[i] = Math.round((b * totalC) / soma);
    dado += partes[i];
    if (maior < 0 || b > bases[maior]) maior = i;
  });
  if (maior >= 0) partes[maior] += totalC - dado;
  return partes;
}

/** Linhas gravadas de um kit vendido -> itens da nota (sem a parte extra de desconto). */
function linhasDoKit(grupo, descontoExtraC) {
  const comps = grupo.componentes.filter((c) => Number(c.preco_sozinho) > 0 && Number(c.quantidade) > 0);
  if (!comps.length) return null;
  const liquidos = comps.map((c) => centavos(c.valor) - centavos(c.desconto));
  const extras = dividir(liquidos, Math.max(0, descontoExtraC));
  return comps.map((c, i) => {
    const q = Number(c.quantidade);
    const valorC = centavos(c.valor);
    const descC = centavos(c.desconto) + extras[i];
    const it = {
      product_id: c.product_id || null,
      product_name: c.nome || 'Item do kit',
      quantity: q,
      unit_price: Math.round((valorC / 100 / q) * 1e10) / 1e10,
      infAdProd: rotuloDoKit(grupo.kit_nome),
    };
    if (c.unit) it.unit = c.unit;
    if (c.barcode) it.barcode = c.barcode;
    if (descC > 0) it.discount = descC / 100;
    return it;
  });
}

/**
 * Itens da nota com os kits abertos, ou null quando a venda nao tem kit
 * (nada muda). Nunca derruba a emissao: falha de leitura = null.
 *
 * `itens` = os itens que o /emit ja tem (do corpo ou da venda gravada, com o
 * desconto da venda no `discount`). Cada item cujo produto e um kit desta
 * venda e trocado pelas linhas dos componentes, na ordem das linhas gravadas.
 */
async function abrirKitsNaNota(db, { companyId, saleId, itens }) {
  if (!ehUuid(String(saleId || '')) || !Array.isArray(itens) || !itens.length) return null;
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT c.sale_item_id, si.product_id AS kit_id, si.quantity AS kit_qtd, si.unit_price AS kit_preco,
              si.total_price AS kit_total, si.product_name_snapshot AS kit_nome,
              c.product_id, c.variant_id, c.nome, c.quantidade, c.preco_sozinho, c.valor, c.desconto,
              COALESCE(v.barcode, p.barcode) AS barcode, p.unit
         FROM sale_item_kit_components c
         JOIN sale_items si ON si.id = c.sale_item_id
         JOIN sales s ON s.id = c.sale_id AND s.company_id = $2
         LEFT JOIN products p ON p.id = c.product_id
         LEFT JOIN product_variants v ON v.id = c.variant_id
        WHERE c.sale_id = $1
        ORDER BY si.id, c.ordem, c.id`,
      [saleId, companyId]
    ));
  } catch (e) {
    console.error('[nfce] leitura do kit aberto falhou (segue sem abrir):', e.message);
    return null;
  }
  if (!rows || !rows.length) return null;

  const porKit = new Map(); // kit_id -> [grupo por sale_item, na ordem]
  const grupos = new Map();
  for (const r of rows) {
    let g = grupos.get(r.sale_item_id);
    if (!g) {
      g = {
        kit_id: String(r.kit_id), kit_nome: r.kit_nome, kit_qtd: Number(r.kit_qtd),
        kit_preco: Number(r.kit_preco), kit_total: Number(r.kit_total), componentes: [],
      };
      grupos.set(r.sale_item_id, g);
      if (!porKit.has(g.kit_id)) porKit.set(g.kit_id, []);
      porKit.get(g.kit_id).push(g);
    }
    g.componentes.push(r);
  }

  let abriu = false;
  const saida = [];
  for (const it of itens) {
    const pid = it && it.product_id != null ? String(it.product_id).split('__')[0].toLowerCase() : '';
    const fila = porKit.get(pid);
    const grupo = fila && fila.shift();
    if (!grupo) { saida.push(it); continue; }
    // O que a linha do kit traz de desconto alem do lapis gravado = a parte
    // do cupom/desconto da venda.
    const lapisC = Math.max(0, centavos(Math.round(grupo.kit_qtd * grupo.kit_preco * 100) / 100) - centavos(grupo.kit_total));
    const extraC = centavos(it.discount) - lapisC;
    const linhas = linhasDoKit(grupo, extraC);
    if (!linhas) { saida.push(it); continue; }
    abriu = true;
    saida.push(...linhas);
  }
  return abriu ? saida : null;
}

module.exports = { abrirKitsNaNota, linhasDoKit, dividir };
