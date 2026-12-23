// ============================================================
// AURA. — NCM e unidade dos itens da nota de mercadoria (22/12/2026)
//
// Regra aprovada: produto sem NCM (vazio ou so zeros) nunca vai para a nota
// como "00000000". A venda fecha normal; a nota fica PENDENTE, sem numero e
// sem transmissao, e o lojista le qual produto falta. A nota espera inteira:
// nunca sai so com os itens que tem NCM.
//
// Usado pelos tres caminhos: NFC-e do Caixa (routes/nfce.js), NF-e de
// devolucao (services/trocaDevolucao55.js) e a nota automatica do pedido
// online (services/nfceEmissionService.js). A NF-e 55 de venda
// (services/nfe55Venda.js) ja barrava, com a tela dela, e usa daqui a
// conferencia do NCM e a unidade.
//
// Nota pendente = linha de nfce_emissions com status 'pendente' e numero
// NULL. Quando o NCM entra, a MESMA linha vira a nota (ocuparPendente): o id
// nao muda, e o pedido online continua apontando para ela.
// ============================================================
'use strict';

const { ehFrete } = require('./descontoDaVendaNaNfce');

const CODIGO_SEM_NCM = 'NFCE_PRODUTO_SEM_NCM';
const MAX_NOMES = 3;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** 8 numeros e nao so zeros. Devolve os 8 numeros, ou null. */
function ncmValido(ncm) {
  const s = String(ncm == null ? '' : ncm).replace(/\D/g, '');
  return s.length === 8 && !/^0+$/.test(s) ? s : null;
}

/** Unidade do cadastro como a nota aceita: 'par' -> PAR, 'pç' -> PC, 'm²' -> M2. */
function unidadeDaNota(...candidatas) {
  for (const c of candidatas) {
    const u = String(c == null ? '' : c).normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (u && /[A-Z]/.test(u) && u !== 'SRV') return u;
  }
  return 'UN';
}

/**
 * Produtos da nota sem NCM, sem repetir. `ncmDe(item)` devolve o NCM achado.
 * O frete e uma linha da nota, nao uma mercadoria do cadastro: nao trava.
 * Item digitado, sem cadastro (peca da OS, linha avulsa): product_id null.
 * @returns {{ product_id: string|null, nome: string }[]}
 */
function produtosSemNcm(itens, ncmDe) {
  const vistos = new Set();
  const faltam = [];
  (itens || []).forEach((it, idx) => {
    if (ehFrete(it) || ncmValido(ncmDe(it))) return;
    const nome = String(it.product_name || it.product_name_snapshot || it.name || '').trim() || `Item ${idx + 1}`;
    const chave = it.product_id || nome;
    if (vistos.has(chave)) return;
    vistos.add(chave);
    faltam.push({ product_id: UUID.test(it.product_id || '') ? it.product_id : null, nome });
  });
  return faltam;
}

function listaDeNomes(produtos) {
  const nomes = produtos.map((p) => `"${p.nome}"`);
  if (nomes.length > MAX_NOMES) {
    return `${nomes.slice(0, MAX_NOMES).join(', ')} e mais ${nomes.length - MAX_NOMES}`;
  }
  if (nomes.length < 2) return nomes.join('');
  return `${nomes.slice(0, -1).join(', ')} e ${nomes[nomes.length - 1]}`;
}

/** Frase que o lojista le no Caixa, na venda e na lista de notas. */
function mensagemSemNcm(produtos) {
  // O item digitado nao tem cadastro para preencher: entra pelo Estoque e troca na venda.
  const digitado = produtos.find((p) => !p.product_id);
  const noEstoque = 'adastre no Estoque com o NCM, troque o item na venda e emita a nota.';
  if (digitado && produtos.length === 1) {
    return `A nota ficou pendente: "${digitado.nome}" foi digitado na venda, sem cadastro, e está sem NCM. C${noEstoque}`;
  }
  return `A nota ficou pendente: falta o NCM de ${listaDeNomes(produtos)}. `
    + (digitado
      ? `"${digitado.nome}" foi digitado na venda, sem cadastro: c${noEstoque}`
      : `Preencha no cadastro ${produtos.length > 1 ? 'de cada produto' : 'do produto'} e emita a nota.`);
}

/** Pendente da venda (ou a linha pedida por id), se houver. */
async function acharPendente(q, { companyId, saleId, tipo, id }) {
  if (!id && !saleId) return null;
  const { rows } = await q(
    `SELECT id FROM nfce_emissions
      WHERE company_id = $1 AND tipo = $2 AND status = 'pendente' AND numero IS NULL
        AND ${id ? 'id' : 'sale_id'} = $3
      ORDER BY created_at DESC LIMIT 1`,
    [companyId, tipo, id || saleId]
  );
  return (rows && rows[0]) || null;
}

/**
 * Grava (ou atualiza) a nota pendente. Nao reserva numero.
 * Uma pendente por venda: tentar de novo sem o NCM reescreve a mesma linha.
 */
async function guardarPendente(q, n) {
  const valores = [
    n.transactionId || null, n.customerCpf || null, n.customerName || null, JSON.stringify(n.itens || []),
    n.totalProdutos || 0, n.totalDesconto || 0, n.totalNota || 0, n.formaDePagamento || null, n.mensagem,
  ];
  const atual = await acharPendente(q, n);
  if (atual) {
    const { rows } = await q(
      `UPDATE nfce_emissions
          SET transaction_id = COALESCE($1, transaction_id), customer_cpf = $2, customer_name = $3, items = $4::jsonb,
              total_products = $5, total_discount = $6, total_nfce = $7, payment_method = $8, error_message = $9
        WHERE id = $10 AND status = 'pendente'
        RETURNING id, status`,
      [...valores, atual.id]
    );
    if (rows && rows[0]) return rows[0];
  }
  const { rows } = await q(
    `INSERT INTO nfce_emissions
       (transaction_id, customer_cpf, customer_name, items, total_products, total_discount, total_nfce,
        payment_method, error_message, company_id, sale_id, tipo, emitted_by, status, numero)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pendente', NULL)
     RETURNING id, status`,
    [...valores, n.companyId, n.saleId || null, n.tipo, n.userId || null]
  );
  return (rows && rows[0]) || null;
}

/**
 * A nota da venda saiu por outro caminho (NF-e 55) ou a venda foi cancelada:
 * a pendente nunca teve numero nem foi a Sefaz, entao sai da lista.
 * Nunca derruba quem chama.
 */
async function descartarPendente(q, saleId) {
  if (!saleId) return;
  try {
    await q(
      `DELETE FROM nfce_emissions WHERE sale_id = $1 AND tipo = 'nfce' AND status = 'pendente' AND numero IS NULL`,
      [saleId]
    );
  } catch (e) {
    console.error('[ncmDaNota] nota pendente nao saiu da lista (segue):', e.message);
  }
}

module.exports = {
  CODIGO_SEM_NCM, ncmValido, unidadeDaNota, produtosSemNcm, listaDeNomes, mensagemSemNcm,
  acharPendente, guardarPendente, descartarPendente,
};
