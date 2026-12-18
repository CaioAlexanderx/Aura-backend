// ============================================================
// AURA. — Ficha da peca (Joias e semijoias fase 0, migration 520)
//
// Contrato: joias-fase0-contrato.md. Mockup: joias.html, tela 1.
//
// Uma ficha por produto (product_joia): tipo, banho, pedra, cor e
// acabamento, peso em gramas, modelo, fecho, colecao, prazo da garantia do
// banho (meses) e o eixo da grade (aro, comprimento; vazio = tamanho).
// Material e dimensoes NAO passam por aqui: sao products.material e
// products.medidas, gravados no PATCH/POST do produto, como sempre.
//
// Quem ve o produto (proprio ou compartilhado do grupo,
// productVisibilityWhere) ve a ficha; company_id = a dona do produto.
//
// O PUT troca a ficha inteira (campo ausente = vazio), com a mesma regra do
// mapa olfativo (services/olfativo.js): precisa de ao menos um campo
// conhecido no corpo (corpo vazio nunca apaga nada) e apagar tudo e so com
// { limpar: true }. Nenhuma consulta daqui roda na venda, no catalogo ou no
// Caixa: so as rotas de /joia leem esta tabela.
// ============================================================
'use strict';

const { productVisibilityWhere } = require('../utils/companyGroup');

const TIPOS = ['bijuteria', 'semijoia', 'joia'];
const EIXOS = ['aro', 'comprimento'];

// campo -> [rotulo na tela, limite de caracteres]
const TEXTOS = {
  banho: ['Banho', 40],
  pedra: ['Pedra', 80],
  acabamento: ['Cor e acabamento', 80],
  modelo: ['Modelo', 60],
  fecho: ['Fecho', 60],
  colecao: ['Coleção', 60],
};

const CHAVES = ['tipo', 'banho', 'pedra', 'acabamento', 'peso_g', 'modelo', 'fecho', 'colecao', 'garantia_banho_meses', 'grade_eixo'];
const COLUNAS = CHAVES.join(', ');

const PESO_MAX = 99999.99;
const GARANTIA_MAX = 120;

class ErroJoia extends Error {
  constructor(status, code, error) {
    super(error);
    this.status = status;
    this.body = { error, code };
  }
}

const TEXTO_SEM_CAMPO = 'Mande ao menos um campo da ficha da peça.';
const TEXTO_LIMPAR_SOZINHO = 'Para apagar a ficha, mande só limpar: true, sem outros campos.';
const TEXTO_TUDO_EM_BRANCO = 'Tudo em branco apagaria o que está gravado. Para apagar, mande limpar: true.';

const invalido = (error) => new ErroJoia(400, 'JOIA_INVALIDO', error);
const campoInvalido = (rotulo) => new ErroJoia(400, 'JOIA_CAMPO_INVALIDO', `Confira o campo ${rotulo}.`);

/** Tira caractere de controle (NUL derruba o Postgres com 22021) e junta os espacos. */
function limparTexto(raw) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function vazio(raw) {
  return raw === undefined || raw === null || (typeof raw === 'string' && limparTexto(raw) === '');
}

function lerTexto(raw, campo) {
  const [rotulo, max] = TEXTOS[campo];
  if (vazio(raw)) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw campoInvalido(rotulo);
  const t = limparTexto(raw);
  if (t.length > max) throw campoInvalido(rotulo);
  return t;
}

function lerEscolha(raw, lista, rotulo) {
  if (vazio(raw)) return null;
  const v = typeof raw === 'string' ? limparTexto(raw).toLowerCase() : raw;
  if (!lista.includes(v)) throw campoInvalido(rotulo);
  return v;
}

/** "3,2", "3.2" ou 3.2 -> 3.2 (ate 2 casas, > 0, <= 99.999,99). */
function lerPeso(raw) {
  if (vazio(raw)) return null;
  let n;
  if (typeof raw === 'number') {
    n = raw;
    if (!Number.isFinite(n) || Math.round(n * 100) / 100 !== n) throw campoInvalido('Peso');
  } else if (typeof raw === 'string') {
    const t = limparTexto(raw);
    if (!/^\d{1,5}([.,]\d{1,2})?$/.test(t)) throw campoInvalido('Peso');
    n = Number(t.replace(',', '.'));
  } else {
    throw campoInvalido('Peso');
  }
  if (!(n > 0) || n > PESO_MAX) throw campoInvalido('Peso');
  return n;
}

/** Inteiro de 0 a 120 (meses). */
function lerGarantia(raw) {
  if (vazio(raw)) return null;
  const t = typeof raw === 'number' ? String(raw) : (typeof raw === 'string' ? limparTexto(raw) : '');
  if (!/^\d{1,3}$/.test(t)) throw campoInvalido('Prazo desta peça');
  const n = Number(t);
  if (n > GARANTIA_MAX) throw campoInvalido('Prazo desta peça');
  return n;
}

function lerFichaDosCampos(b) {
  return {
    tipo: lerEscolha(b.tipo, TIPOS, 'Tipo'),
    banho: lerTexto(b.banho, 'banho'),
    pedra: lerTexto(b.pedra, 'pedra'),
    acabamento: lerTexto(b.acabamento, 'acabamento'),
    peso_g: lerPeso(b.peso_g),
    modelo: lerTexto(b.modelo, 'modelo'),
    fecho: lerTexto(b.fecho, 'fecho'),
    colecao: lerTexto(b.colecao, 'colecao'),
    garantia_banho_meses: lerGarantia(b.garantia_banho_meses),
    grade_eixo: lerEscolha(b.grade_eixo, EIXOS, 'Grade'),
  };
}

function fichaVazia(f) {
  return CHAVES.every((k) => f[k] === null || f[k] === undefined);
}

function comoCorpo(body) {
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

/**
 * Corpo do PUT -> { limpar: true } ou a ficha normalizada (lanca 400).
 * Sem nenhuma chave conhecida: 400. Tudo em branco sem limpar: 400.
 */
function lerFicha(body) {
  const b = comoCorpo(body);
  const temCampo = CHAVES.some((k) => b[k] !== undefined);
  if (b.limpar === true) {
    if (temCampo) throw invalido(TEXTO_LIMPAR_SOZINHO);
    return lerFichaDosCampos({});
  }
  if (!temCampo) throw invalido(TEXTO_SEM_CAMPO);
  const ficha = lerFichaDosCampos(b);
  if (fichaVazia(ficha)) throw invalido(TEXTO_TUDO_EM_BRANCO);
  return ficha;
}

// ─── banco ───────────────────────────────────────────────────

/** 42P01 (migration 520 ainda nao aplicada) vira 503 com frase gentil. */
function semTabela(err) {
  if (err && err.code === '42P01') {
    return new ErroJoia(503, 'JOIA_INDISPONIVEL', 'A ficha da peça ainda não está disponível. Tente de novo em alguns minutos.');
  }
  return err;
}

/** NUMERIC chega do pg como texto: o peso sai como numero. */
function daLinha(row) {
  if (!row) return null;
  return { ...row, peso_g: row.peso_g === null || row.peso_g === undefined ? null : Number(row.peso_g) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** O produto, se a loja o ve (mesma regra do PATCH de produtos). */
async function produtoVisivel(db, companyId, productId) {
  if (!UUID.test(String(productId || ''))) return null;
  const { rows } = await db.query(
    `SELECT id, company_id FROM products WHERE id = $2 AND ${productVisibilityWhere('$1')}`,
    [companyId, productId]
  );
  return rows[0] || null;
}

const naoEncontrado = () => new ErroJoia(404, 'PRODUTO_NAO_ENCONTRADO', 'Produto não encontrado.');

async function abrirFicha(db, { companyId, productId }) {
  const produto = await produtoVisivel(db, companyId, productId);
  if (!produto) throw naoEncontrado();
  try {
    const { rows } = await db.query(`SELECT ${COLUNAS} FROM product_joia WHERE product_id = $1`, [productId]);
    return daLinha(rows[0]);
  } catch (err) { throw semTabela(err); }
}

async function gravarFicha(db, { companyId, productId, ficha, userId }) {
  const produto = await produtoVisivel(db, companyId, productId);
  if (!produto) throw naoEncontrado();
  try {
    if (fichaVazia(ficha)) {
      await db.query('DELETE FROM product_joia WHERE product_id = $1', [productId]);
      return null;
    }
    const { rows } = await db.query(
      `INSERT INTO product_joia (product_id, company_id, ${COLUNAS}, atualizado_em, atualizado_por)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13)
       ON CONFLICT (product_id) DO UPDATE SET
         company_id = EXCLUDED.company_id,
         tipo = EXCLUDED.tipo, banho = EXCLUDED.banho, pedra = EXCLUDED.pedra,
         acabamento = EXCLUDED.acabamento, peso_g = EXCLUDED.peso_g, modelo = EXCLUDED.modelo,
         fecho = EXCLUDED.fecho, colecao = EXCLUDED.colecao,
         garantia_banho_meses = EXCLUDED.garantia_banho_meses, grade_eixo = EXCLUDED.grade_eixo,
         atualizado_em = now(), atualizado_por = EXCLUDED.atualizado_por
       RETURNING ${COLUNAS}`,
      [productId, produto.company_id, ficha.tipo, ficha.banho, ficha.pedra, ficha.acabamento,
        ficha.peso_g, ficha.modelo, ficha.fecho, ficha.colecao, ficha.garantia_banho_meses,
        ficha.grade_eixo, userId || null]
    );
    return daLinha(rows[0]);
  } catch (err) { throw semTabela(err); }
}

module.exports = {
  TIPOS, EIXOS, TEXTOS, CHAVES, PESO_MAX, GARANTIA_MAX,
  ErroJoia, TEXTO_SEM_CAMPO, TEXTO_LIMPAR_SOZINHO, TEXTO_TUDO_EM_BRANCO,
  limparTexto, lerFicha, fichaVazia, lerPeso, lerGarantia,
  abrirFicha, gravarFicha,
};
