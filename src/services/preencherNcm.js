// ============================================================
// AURA. — NCM preenchido na propria tela em que a nota parou (22/12/2026)
//
// A nota de produto sem NCM fica pendente (services/ncmDaNota.js). Aqui o
// lojista resolve sem abrir o cadastro:
//   - produto do cadastro: grava o NCM no produto, SO se faltar pela mesma
//     regra que segura a nota (vazio, zeros ou sem 8 numeros). Nunca troca um
//     NCM que ja vale;
//   - item digitado, sem cadastro: o NCM vale so para aquela nota e chega no
//     corpo da emissao (ncm_avulsos).
// So entra codigo que existe na tabela oficial (services/ncmTable.js). Quem
// preencheu, quando e se veio da sugestao fica em audit_log, na mesma
// instrucao que grava o produto: uma coisa nao acontece sem a outra.
//
// Rota propria, fora do Estoque: quem emite a nota preenche o NCM que falta
// mesmo sem poder editar o cadastro. E a unica coisa que esta rota muda.
// ============================================================
'use strict';

const { consultarNcm } = require('./ncmTable');
const { ncmValido, produtosSemNcm } = require('./ncmDaNota');
const { separarServicos } = require('./nfceSemServico');
const { productVisibilityWhere } = require('../utils/companyGroup');

const ACAO = 'preencher_ncm';
const MAX_ITENS = 200;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ORIGENS = ['sugestao', 'digitado'];
const MSG = {
  inexistente: 'Esse NCM não existe na tabela oficial. Confira na nota do fornecedor.',
  semTabela: 'Não deu para conferir o NCM agora. Tente de novo.',
  nada: 'Informe o NCM.',
};

const recusa = (status, code, error, extra) => ({ recusa: { status, body: { error, code, ...extra } } });

/** null = codigo bom; senao, a recusa pronta para responder. */
function conferir(ncm, quem) {
  const r = consultarNcm(ncm);
  if (r.existe === true && ncmValido(ncm)) return null;
  if (r.formatoOk && r.existe === null) return recusa(503, 'NCM_SEM_CONFERENCIA', MSG.semTabela);
  return recusa(422, 'NCM_FORA_DA_TABELA', MSG.inexistente, quem);
}

/**
 * Grava o NCM dos produtos. Confere TODOS antes de gravar o primeiro.
 * @returns {{ recusa } | { salvos: [], ja_tinham: [], nao_achados: [] }}
 */
async function preencherNcm(db, { companyId, userId, itens, saleId, nfceId, ip, userAgent }) {
  const lista = Array.isArray(itens) ? itens : [];
  if (!lista.length || lista.length > MAX_ITENS || lista.some((i) => !i || !UUID.test(String(i.product_id || '')))) {
    return recusa(400, 'NCM_NADA_A_SALVAR', MSG.nada);
  }
  for (const i of lista) {
    const erro = conferir(i.ncm, { product_id: i.product_id });
    if (erro) return erro;
  }
  const salvos = []; const jaTinham = []; const naoAchados = [];
  for (const i of lista) {
    const ncm = ncmValido(i.ncm);
    const metadata = {
      product_id: i.product_id, ncm,
      origem: ORIGENS.includes(i.origem) ? i.origem : 'digitado',
      ...(UUID.test(saleId || '') ? { sale_id: saleId } : {}),
      ...(UUID.test(nfceId || '') ? { nfce_id: nfceId } : {}),
    };
    const { rows } = await db.query(
      `WITH p AS (
         UPDATE products SET ncm = $1, updated_at = NOW()
          WHERE id = $2 AND ${productVisibilityWhere('$3')}
            AND (regexp_replace(COALESCE(ncm, ''), '\\D', '', 'g') !~ '^[0-9]{8}$'
                 OR regexp_replace(COALESCE(ncm, ''), '\\D', '', 'g') = '00000000')
          RETURNING id, name
       ), registro AS (
         INSERT INTO audit_log (user_id, company_id, action, detail, metadata, ip_address, user_agent)
         SELECT $4::uuid, $3::uuid, '${ACAO}', 'NCM preenchido na tela da nota', $5::jsonb, $6::inet, $7 FROM p
       )
       SELECT id, name FROM p`,
      [ncm, i.product_id, companyId, userId || null, JSON.stringify(metadata), ip || null, userAgent || null]
    );
    if (rows.length) { salvos.push({ product_id: rows[0].id, nome: rows[0].name, ncm }); continue; }
    const { rows: atual } = await db.query(
      `SELECT id, name, ncm FROM products WHERE id = $1 AND ${productVisibilityWhere('$2')}`,
      [i.product_id, companyId]
    );
    if (atual.length) jaTinham.push({ product_id: atual[0].id, nome: atual[0].name, ncm: atual[0].ncm });
    else naoAchados.push({ product_id: i.product_id });
  }
  return { salvos, ja_tinham: jaTinham, nao_achados: naoAchados };
}

/**
 * NCM dos itens digitados, so para esta nota: [{ nome, ncm }].
 * @returns {{ recusa } | { ncmDe: (item) => string|null }}
 */
function ncmsDosAvulsos(lista) {
  const mapa = new Map();
  for (const a of Array.isArray(lista) ? lista.slice(0, MAX_ITENS) : []) {
    const nome = String((a && a.nome) || '').trim();
    if (!nome) continue;
    const erro = conferir(a.ncm, { nome });
    if (erro) return erro;
    mapa.set(nome, ncmValido(a.ncm));
  }
  return {
    // Produto do cadastro grava nele, nunca aqui. O que foi excluido depois da
    // venda nao tem mais onde gravar: vale como digitado.
    ncmDe: (item, temCadastro = () => true) => (UUID.test(String(item.product_id || '')) && temCadastro(item.product_id)
      ? null
      : mapa.get(String(item.product_name || item.product_name_snapshot || item.name || '').trim()) || null),
  };
}

/** Itens da nota pendente: os da linha, ou os devolvidos quando e a nota da troca. */
async function itensDaPendente(db, nota) {
  const daLinha = Array.isArray(nota.items) ? nota.items : [];
  if (nota.tipo !== 'nfe_devolucao') return daLinha;
  const origem = (/origem=([a-f0-9-]{36})/i.exec(nota.notes || '') || [])[1];
  if (!origem) return daLinha;
  const { rows } = await db.query(
    `SELECT product_id, product_name_snapshot FROM troca_returned_items
      WHERE troca_sale_id = $1 AND original_sale_id = $2`,
    [nota.sale_id, origem]
  );
  return rows;
}

/**
 * O que falta AGORA na nota pendente: todos os produtos, sem "e mais N", ja
 * sem os que alguem preencheu no meio do caminho. Categoria e material vao
 * junto porque a sugestao do app usa os dois.
 * @returns {null | { nota, produtos: [{ product_id, nome, categoria, material }] }}
 */
async function oQueFalta(db, { companyId, nfceId }) {
  if (!UUID.test(String(nfceId || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, tipo, status, sale_id, items, notes FROM nfce_emissions WHERE id = $1 AND company_id = $2`,
    [nfceId, companyId]
  );
  const nota = rows[0];
  if (!nota) return null;
  const resumo = { id: nota.id, tipo: nota.tipo, status: nota.status, sale_id: nota.sale_id };
  if (nota.status !== 'pendente') return { nota: resumo, produtos: [] };
  const itens = await itensDaPendente(db, nota);
  const ids = [...new Set(itens.map((i) => i.product_id).filter((id) => UUID.test(String(id || ''))))];
  const cadastro = new Map();
  if (ids.length) {
    const { rows: prods } = await db.query(
      `SELECT id, ncm, unit, nota_fiscal, category, material FROM products WHERE id = ANY($1::uuid[]) AND ${productVisibilityWhere('$2')}`,
      [ids, companyId]
    );
    for (const p of prods) cadastro.set(p.id, p);
  }
  const de = (i) => cadastro.get(i.product_id) || {};
  // Servico nao entra na nota de mercadoria: nao falta NCM nele.
  const { produtos: daNota } = separarServicos(itens, cadastro);
  return {
    nota: resumo,
    produtos: produtosSemNcm(daNota, (i) => ncmValido(i.ncm) || de(i).ncm).map((p) => {
      const c = (p.product_id && cadastro.get(p.product_id)) || {};
      return { ...p, product_id: c.id || null, categoria: c.category || null, material: c.material || null };
    }),
  };
}

module.exports = { preencherNcm, ncmsDosAvulsos, oQueFalta, MSG };
