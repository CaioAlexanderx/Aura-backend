// ============================================================
// AURA. — Vale-presente: código, nomes e o filtro de receita (22/12/2026)
//
// Só constantes e funções puras, sem banco: é o que as somas de receita, a
// nota, o cupom e a tela do Caixa precisam saber do vale-presente. A regra
// inteira mora em services/valePresente.js.
// ============================================================
'use strict';

/** A forma de pagamento, quando a compra é paga com o vale. */
const METODO = 'vale_presente';

/** O nome entre parênteses na descrição do lançamento; as outras formas não mudam. */
const nomeNaDescricao = (metodo) => (String(metodo).toLowerCase() === METODO ? 'vale-presente' : metodo);

/** sales.type da venda que só tem vale-presente (não é venda de produto). */
const TIPO_DA_VENDA = 'vale_presente';

/** Categoria da entrada no Financeiro (condição 6 do parecer fiscal). */
const CATEGORIA = 'Vale-presente vendido';

const PREFIXO_DO_LANCAMENTO = 'pdv-vale-presente-';
const chaveDoLancamento = (saleId) => PREFIXO_DO_LANCAMENTO + saleId;

/** Expense que abate o Faturamento quando a devolução do crediário volta ao vale. */
const chaveDaDevolucao = (saleId) => 'pdv-vale-devolucao-' + saleId;

/**
 * O pedaço de WHERE que tira o vale-presente vendido de uma soma de receita.
 *
 * O dinheiro do vale entra em `transactions` como income (a lojista vê a
 * entrada no Financeiro), mas não é receita: a receita nasce quando o vale é
 * usado, pelo valor inteiro da compra (parecer fiscal, seção 2). Sem este
 * filtro os R$ 100 do vale contariam duas vezes: na venda do vale e na compra.
 *
 * TODA soma de `type = 'income'` que diga receita, faturamento ou resultado
 * leva este filtro. __tests__/valePresente.somasDeReceita.test.js procura no
 * código as que não levam.
 *
 * @param {string} [alias] alias da tabela transactions, sem o ponto
 */
function semValePresente(alias) {
  // Pela chave, e não pela categoria: a chave ninguém edita.
  const k = `${alias ? alias + '.' : ''}idempotency_key`;
  return `(${k} IS NULL OR ${k} NOT LIKE '${PREFIXO_DO_LANCAMENTO}%')`;
}
/** O mesmo filtro para linha já lida (precisa de idempotency_key). */
function eValePresenteVendido(tx) {
  return String((tx && tx.idempotency_key) || '').startsWith(PREFIXO_DO_LANCAMENTO);
}
const SEM_VALE = semValePresente();
const SEM_VALE_T = semValePresente('t');

// ── Código ──────────────────────────────────────────────────
// 32 símbolos, sem O, 0, I e 1 (que se confundem no papel). 32^8 ≈ 1,1 trilhão.
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TAMANHO = 8;
const PREFIXO_DO_QR = 'AURA-VALE:';
const CODIGO_RE = /^[A-HJ-NP-Z2-9]{8}$/;

/**
 * O código como está no banco, a partir do que foi digitado ou bipado:
 * "AURA-VALE:7K4M92QX", "VP-7K4M-92QX", "vp7k4m92qx", "7k4m 92qx". O leitor
 * com o layout de teclado trocado troca os sinais (":" vira "Ç" ou ">", "-"
 * vira "/"): todo sinal é descartado, só letra e número contam.
 * null quando não pode ser um código.
 */
function normalizarCodigo(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let s = String(raw).slice(0, 80).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('AURAVALE')) s = s.slice(8);
  if (s.length === TAMANHO + 2 && s.startsWith('VP')) s = s.slice(2);
  return CODIGO_RE.test(s) ? s : null;
}

/** "7K4M92QX" → "VP-7K4M-92QX", como a cliente lê no papel. */
function codigoVisivel(codigo) {
  const c = String(codigo || '');
  return c.length === TAMANHO ? `VP-${c.slice(0, 4)}-${c.slice(4)}` : c;
}

/** O conteúdo do QR do papel. */
function conteudoDoQr(codigo) { return PREFIXO_DO_QR + codigo; }

/** 'AAAA-MM-DD' → 'DD/MM/AAAA'. */
function dataBr(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

module.exports = {
  nomeNaDescricao,
  METODO,
  TIPO_DA_VENDA,
  CATEGORIA,
  PREFIXO_DO_LANCAMENTO,
  chaveDoLancamento,
  chaveDaDevolucao,
  semValePresente,
  eValePresenteVendido,
  SEM_VALE,
  SEM_VALE_T,
  ALFABETO,
  TAMANHO,
  PREFIXO_DO_QR,
  CODIGO_RE,
  normalizarCodigo,
  codigoVisivel,
  conteudoDoQr,
  dataBr,
};
