// ============================================================
// AURA. — Mapa olfativo e preferencias (Perfumaria fase 4, migration 518)
//
// Contrato: perfumaria-fase4-contrato.md. Mockup: perfumaria.html, tela 1
// (painel "Acordes").
//
// Duas fichas:
//   - a do PRODUTO (a linha da fragrancia): familia, notas de saida, coracao
//     e fundo, fixacao, projecao, ocasioes e classificacao. Uma por produto;
//     vale para todas as apresentacoes. Quem ve o produto (proprio ou
//     compartilhado do grupo, productVisibilityWhere) ve a ficha.
//   - a do CLIENTE: familias e notas de que gosta e nao gosta, tamanho
//     preferido e observacao. O cliente e do dono (owner-scope): a
//     preferencia vale nas lojas do mesmo dono.
//
// Listas fixas (o app tem as mesmas, utils/olfativo.ts). As notas sao texto
// livre curto: a loja preenche com botoes prontos (decisao 4 do mockup:
// nada copiado de site de perfume).
//
// O PUT troca a ficha inteira (campo ausente = vazio). Precisa de ao menos
// um campo conhecido no corpo: um corpo vazio (sem Content-Type, retry mal
// montado) nunca apaga nada. Apagar tudo so com { limpar: true }. Nenhuma consulta daqui roda na venda, no catalogo ou no
// pdv-settings: so as rotas de /olfativo leem estas tabelas.
// ============================================================
'use strict';

const { productVisibilityWhere } = require('../utils/companyGroup');

const FAMILIAS = ['amadeirado', 'floral', 'oriental', 'citrico', 'frutado', 'aromatico', 'chipre', 'aquatico', 'gourmand', 'verde'];
const FIXACOES = ['curta', 'media', 'longa'];
const PROJECOES = ['leve', 'media', 'forte'];
const OCASIOES = ['dia', 'noite', 'calor', 'frio', 'trabalho', 'festa'];
const CLASSIFICACOES = ['masculino', 'feminino', 'unissex'];

const MAX_NOTA = 30;
const MAX_NOTAS_POR_CAMADA = 10;
const MAX_NOTAS_DO_CLIENTE = 15;
const MAX_OBSERVACAO = 200;

class ErroOlfativo extends Error {
  constructor(status, code, error) {
    super(error);
    this.status = status;
    this.body = { error, code };
  }
}

const invalido = (error) => new ErroOlfativo(400, 'OLFATIVO_INVALIDO', error);

/** Chave de comparacao: sem acento, sem diferenca de maiuscula. */
function chaveDaNota(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/**
 * Texto livre para gravar: tira caractere de controle (NUL derruba o
 * Postgres com 22021) e junta os espacos.
 */
function limparTexto(raw) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "  cedro   do atlas " -> "Cedro do atlas". null se vazia. */
function normalizarNota(raw) {
  const s = limparTexto(raw);
  if (!s) return null;
  return s.charAt(0).toLocaleUpperCase('pt-BR') + s.slice(1);
}

function comoLista(raw, rotulo) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (typeof raw === 'string') return raw.split(',');
  if (!Array.isArray(raw)) throw invalido(`${rotulo}: mande uma lista.`);
  return raw;
}

/** Notas: texto curto, sem repetir (sem acento e maiuscula), com teto. */
function lerNotas(raw, rotulo, max) {
  const out = [];
  const vistas = new Set();
  for (const item of comoLista(raw, rotulo)) {
    if (item !== null && typeof item !== 'string' && typeof item !== 'number') {
      throw invalido(`${rotulo}: cada nota é um texto.`);
    }
    const nota = normalizarNota(item);
    if (!nota) continue;
    if (nota.length > MAX_NOTA) throw invalido(`A nota "${nota.slice(0, 20)}..." passa de ${MAX_NOTA} letras.`);
    const k = chaveDaNota(nota);
    if (vistas.has(k)) continue;
    vistas.add(k);
    out.push(nota);
  }
  if (out.length > max) throw invalido(`${rotulo}: no máximo ${max} notas.`);
  return out;
}

/** Uma escolha de lista fixa. Vazio = null. */
function lerEscolha(raw, lista, rotulo) {
  if (raw === undefined || raw === null || raw === '') return null;
  const v = limparTexto(raw).toLowerCase();
  if (!v) return null;
  if (!lista.includes(v)) throw invalido(`${rotulo}: escolha uma das opções.`);
  return v;
}

/** Varias escolhas de lista fixa, na ordem da lista, sem repetir. */
function lerEscolhas(raw, lista, rotulo) {
  const marcadas = new Set();
  for (const item of comoLista(raw, rotulo)) {
    const v = lerEscolha(item, lista, rotulo);
    if (v) marcadas.add(v);
  }
  return lista.filter((x) => marcadas.has(x));
}

const CHAVES_FICHA = ['familia', 'notas_saida', 'notas_coracao', 'notas_fundo', 'fixacao', 'projecao', 'ocasioes', 'classificacao'];
const CHAVES_PREF = ['gosta_familias', 'evita_familias', 'gosta_notas', 'evita_notas', 'tamanho_ml', 'observacao'];

const TEXTO_SEM_CAMPO = 'Nada para gravar: mande ao menos um campo, ou limpar: true para apagar tudo.';
const TEXTO_LIMPAR_SOZINHO = 'Para apagar tudo, mande só limpar: true, sem outros campos.';
const TEXTO_TUDO_EM_BRANCO = 'Tudo em branco apagaria o que está gravado. Para apagar, mande limpar: true.';

function comoCorpo(body) {
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

/**
 * Regra comum dos dois PUTs. true = o corpo pede para apagar tudo
 * ({ limpar: true }, sozinho). Sem nenhuma chave conhecida: 400.
 */
function pedeLimpar(b, chaves) {
  const temCampo = chaves.some((k) => b[k] !== undefined);
  if (b.limpar === true) {
    if (temCampo) throw invalido(TEXTO_LIMPAR_SOZINHO);
    return true;
  }
  if (!temCampo) throw invalido(TEXTO_SEM_CAMPO);
  return false;
}

/** Corpo do PUT da ficha do produto -> ficha normalizada (lanca 400). */
function lerFicha(body) {
  const b = comoCorpo(body);
  if (pedeLimpar(b, CHAVES_FICHA)) return lerFichaDosCampos({});
  const ficha = lerFichaDosCampos(b);
  if (fichaVazia(ficha)) throw invalido(TEXTO_TUDO_EM_BRANCO);
  return ficha;
}

function lerFichaDosCampos(b) {
  return {
    familia: lerEscolha(b.familia, FAMILIAS, 'Família'),
    notas_saida: lerNotas(b.notas_saida, 'Saída', MAX_NOTAS_POR_CAMADA),
    notas_coracao: lerNotas(b.notas_coracao, 'Coração', MAX_NOTAS_POR_CAMADA),
    notas_fundo: lerNotas(b.notas_fundo, 'Fundo', MAX_NOTAS_POR_CAMADA),
    fixacao: lerEscolha(b.fixacao, FIXACOES, 'Fixação'),
    projecao: lerEscolha(b.projecao, PROJECOES, 'Projeção'),
    ocasioes: lerEscolhas(b.ocasioes, OCASIOES, 'Ocasião'),
    classificacao: lerEscolha(b.classificacao, CLASSIFICACOES, 'Classificação'),
  };
}

function fichaVazia(f) {
  return !f.familia && !f.fixacao && !f.projecao && !f.classificacao
    && f.notas_saida.length === 0 && f.notas_coracao.length === 0 && f.notas_fundo.length === 0
    && f.ocasioes.length === 0;
}

const TEXTO_TAMANHO = 'Tamanho preferido: um número de 1 a 1000 ml.';

/** 100, "100", "100 ml". Em branco = null. Nada de "1e2", "0x10" ou [100]. */
function lerTamanho(raw) {
  if (raw === undefined || raw === null) return null;
  let n;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const t = limparTexto(raw);
    if (!t) return null;
    const m = /^(\d{1,4})\s*(ml)?$/i.exec(t);
    if (!m) throw invalido(TEXTO_TAMANHO);
    n = Number(m[1]);
  } else {
    throw invalido(TEXTO_TAMANHO);
  }
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw invalido(TEXTO_TAMANHO);
  return n;
}

/** Corpo do PUT das preferencias do cliente -> preferencias normalizadas (lanca 400). */
function lerPreferencias(body) {
  const b = comoCorpo(body);
  if (pedeLimpar(b, CHAVES_PREF)) return lerPreferenciasDosCampos({});
  const prefs = lerPreferenciasDosCampos(b);
  if (preferenciasVazias(prefs)) throw invalido(TEXTO_TUDO_EM_BRANCO);
  return prefs;
}

function lerPreferenciasDosCampos(b) {
  const gostaF = lerEscolhas(b.gosta_familias, FAMILIAS, 'Gosta de');
  const evitaF = lerEscolhas(b.evita_familias, FAMILIAS, 'Não gosta de');
  if (gostaF.some((f) => evitaF.includes(f))) {
    throw invalido('Uma família não pode estar em "Gosta de" e em "Não gosta de" ao mesmo tempo.');
  }
  const gostaN = lerNotas(b.gosta_notas, 'Notas que gosta', MAX_NOTAS_DO_CLIENTE);
  const evitaN = lerNotas(b.evita_notas, 'Notas que não gosta', MAX_NOTAS_DO_CLIENTE);
  const chavesGosta = new Set(gostaN.map(chaveDaNota));
  if (evitaN.some((n) => chavesGosta.has(chaveDaNota(n)))) {
    throw invalido('Uma nota não pode estar nas que gosta e nas que não gosta ao mesmo tempo.');
  }
  if (b.observacao != null && typeof b.observacao === 'object') throw invalido('Observação: mande um texto.');
  const observacao = limparTexto(b.observacao);
  if (observacao.length > MAX_OBSERVACAO) throw invalido(`Observação: no máximo ${MAX_OBSERVACAO} letras.`);
  return {
    gosta_familias: gostaF,
    evita_familias: evitaF,
    gosta_notas: gostaN,
    evita_notas: evitaN,
    tamanho_ml: lerTamanho(b.tamanho_ml),
    observacao: observacao || null,
  };
}

function preferenciasVazias(p) {
  return p.gosta_familias.length === 0 && p.evita_familias.length === 0
    && p.gosta_notas.length === 0 && p.evita_notas.length === 0
    && p.tamanho_ml == null && !p.observacao;
}

// ─── banco ───────────────────────────────────────────────────
const COLUNAS_FICHA = `familia, notas_saida, notas_coracao, notas_fundo, fixacao, projecao, ocasioes, classificacao`;
const COLUNAS_PREF = `gosta_familias, evita_familias, gosta_notas, evita_notas, tamanho_ml, observacao`;

/** 42P01 (migration 518 ainda nao aplicada) vira 503 com frase gentil. */
function semTabela(err) {
  if (err && err.code === '42P01') {
    return new ErroOlfativo(503, 'OLFATIVO_INDISPONIVEL', 'Esta função ainda está sendo instalada. Tente de novo em alguns minutos.');
  }
  return err;
}

/** Fichas dos produtos ativos que a loja ve (proprios + compartilhados do grupo). */
async function listarFichas(db, companyId) {
  try {
    const { rows } = await db.query(
      `SELECT o.product_id, o.${COLUNAS_FICHA.split(', ').join(', o.')}
         FROM product_olfativo o
         JOIN products p ON p.id = o.product_id
        WHERE p.is_active IS NOT FALSE
          AND ${productVisibilityWhere('$1', 'p.')}
        ORDER BY o.product_id`,
      [companyId]
    );
    return rows;
  } catch (err) { throw semTabela(err); }
}

/** O produto, se a loja o ve (mesma regra do PATCH de produtos). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function produtoVisivel(db, companyId, productId) {
  if (!UUID.test(String(productId || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, company_id FROM products WHERE id = $2 AND ${productVisibilityWhere('$1')}`,
    [companyId, productId]
  );
  return rows[0] || null;
}

async function abrirFicha(db, { companyId, productId }) {
  const produto = await produtoVisivel(db, companyId, productId);
  if (!produto) throw new ErroOlfativo(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado.');
  try {
    const { rows } = await db.query(
      `SELECT ${COLUNAS_FICHA} FROM product_olfativo WHERE product_id = $1`, [productId]
    );
    return rows[0] || null;
  } catch (err) { throw semTabela(err); }
}

async function gravarFicha(db, { companyId, productId, ficha, userId }) {
  const produto = await produtoVisivel(db, companyId, productId);
  if (!produto) throw new ErroOlfativo(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado.');
  try {
    if (fichaVazia(ficha)) {
      await db.query('DELETE FROM product_olfativo WHERE product_id = $1', [productId]);
      return null;
    }
    const { rows } = await db.query(
      `INSERT INTO product_olfativo (product_id, company_id, ${COLUNAS_FICHA}, atualizado_em, atualizado_por)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), $11)
       ON CONFLICT (product_id) DO UPDATE SET
         company_id = EXCLUDED.company_id,
         familia = EXCLUDED.familia, notas_saida = EXCLUDED.notas_saida,
         notas_coracao = EXCLUDED.notas_coracao, notas_fundo = EXCLUDED.notas_fundo,
         fixacao = EXCLUDED.fixacao, projecao = EXCLUDED.projecao,
         ocasioes = EXCLUDED.ocasioes, classificacao = EXCLUDED.classificacao,
         atualizado_em = now(), atualizado_por = EXCLUDED.atualizado_por
       RETURNING ${COLUNAS_FICHA}`,
      [productId, produto.company_id, ficha.familia, ficha.notas_saida, ficha.notas_coracao,
        ficha.notas_fundo, ficha.fixacao, ficha.projecao, ficha.ocasioes, ficha.classificacao, userId || null]
    );
    return rows[0];
  } catch (err) { throw semTabela(err); }
}

// Lojas do mesmo dono (mesma regra de utils/ownerScope), numa subconsulta.
const LOJAS_DO_DONO = `(SELECT id FROM companies
                         WHERE owner_id = (SELECT owner_id FROM companies WHERE id = $1)
                           AND is_active = true
                        UNION SELECT $1::uuid)`;

/** O cliente, se for de uma loja do mesmo dono. */
async function clienteDoDono(db, companyId, customerId) {
  if (!UUID.test(String(customerId || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, company_id FROM customers WHERE id = $2 AND company_id IN ${LOJAS_DO_DONO}`,
    [companyId, customerId]
  );
  return rows[0] || null;
}

/**
 * "Ja levou": unidades compradas pelo cliente nas lojas do dono, de produtos
 * com familia, sem venda cancelada e sem troca (a troca somaria duas vezes a
 * mesma ida a loja). Devolucao nao desconta (fora da fase 4).
 */
async function quantoLevou(db, companyId, customerId) {
  const { rows } = await db.query(
    `SELECT o.familia, SUM(si.quantity)::float AS quantidade
       FROM sales s
       JOIN sale_items si ON si.sale_id = s.id
       JOIN product_olfativo o ON o.product_id = si.product_id
      WHERE s.customer_id = $2
        AND s.company_id IN ${LOJAS_DO_DONO}
        AND s.status IS DISTINCT FROM 'cancelled'
        AND s.type IS DISTINCT FROM 'troca'
        AND o.familia IS NOT NULL
      GROUP BY o.familia
     HAVING SUM(si.quantity) > 0
      ORDER BY SUM(si.quantity) DESC, o.familia`,
    [companyId, customerId]
  );
  return rows.map((r) => ({ familia: r.familia, quantidade: Math.round(Number(r.quantidade) * 1000) / 1000 }));
}

async function abrirPreferencias(db, { companyId, customerId }) {
  const cliente = await clienteDoDono(db, companyId, customerId);
  if (!cliente) throw new ErroOlfativo(404, 'CLIENTE_NAO_ENCONTRADO', 'Cliente não encontrado.');
  try {
    const { rows } = await db.query(
      `SELECT ${COLUNAS_PREF} FROM customer_preferencias_olfativas WHERE customer_id = $1`, [customerId]
    );
    const levou = await quantoLevou(db, companyId, customerId);
    return { preferencias: rows[0] || null, levou };
  } catch (err) { throw semTabela(err); }
}

async function gravarPreferencias(db, { companyId, customerId, preferencias, userId }) {
  const cliente = await clienteDoDono(db, companyId, customerId);
  if (!cliente) throw new ErroOlfativo(404, 'CLIENTE_NAO_ENCONTRADO', 'Cliente não encontrado.');
  try {
    if (preferenciasVazias(preferencias)) {
      await db.query('DELETE FROM customer_preferencias_olfativas WHERE customer_id = $1', [customerId]);
      return null;
    }
    const p = preferencias;
    const { rows } = await db.query(
      `INSERT INTO customer_preferencias_olfativas (customer_id, company_id, ${COLUNAS_PREF}, atualizado_em, atualizado_por)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9)
       ON CONFLICT (customer_id) DO UPDATE SET
         company_id = EXCLUDED.company_id,
         gosta_familias = EXCLUDED.gosta_familias, evita_familias = EXCLUDED.evita_familias,
         gosta_notas = EXCLUDED.gosta_notas, evita_notas = EXCLUDED.evita_notas,
         tamanho_ml = EXCLUDED.tamanho_ml, observacao = EXCLUDED.observacao,
         atualizado_em = now(), atualizado_por = EXCLUDED.atualizado_por
       RETURNING ${COLUNAS_PREF}`,
      [customerId, cliente.company_id, p.gosta_familias, p.evita_familias, p.gosta_notas,
        p.evita_notas, p.tamanho_ml, p.observacao, userId || null]
    );
    return rows[0];
  } catch (err) { throw semTabela(err); }
}

module.exports = {
  FAMILIAS, FIXACOES, PROJECOES, OCASIOES, CLASSIFICACOES,
  MAX_NOTA, MAX_NOTAS_POR_CAMADA, MAX_NOTAS_DO_CLIENTE, MAX_OBSERVACAO,
  ErroOlfativo, TEXTO_SEM_CAMPO, TEXTO_LIMPAR_SOZINHO, TEXTO_TUDO_EM_BRANCO,
  chaveDaNota, limparTexto, normalizarNota, lerFicha, fichaVazia, lerPreferencias, preferenciasVazias,
  listarFichas, abrirFicha, gravarFicha, abrirPreferencias, gravarPreferencias, quantoLevou,
};
