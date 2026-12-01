// ============================================================
// AURA — Respostas da Aura: passo 5 da decisao, "codigo de QR na mensagem" (E5, 29/11/2026)
//
// A E4 chama `reconhecer` em toda mensagem que chega ate o passo 5. O QR impresso no cupom e no carne abre o WhatsApp
// da loja com a mensagem pronta ("Quero o comprovante da compra de 30/11 · C7K2MP" / "Quero pagar a parcela 3 de 5 ·
// C7K2MP"); o codigo de 6 liga a mensagem a venda ou a parcela (wa_qr_codigos, migration 485, UNIQUE por loja).
//
//   reconhecer({ companyId, texto, msg, conversa }) -> null | { tipo, ref }
//     tipo 'comprovante' -> ref = id da venda (papel: cupom). Quem mandou o codigo tem o papel: a imagem sai sem o nome
//                           da cliente e sem crediario/parcelas (a E4 cuida disso).
//     tipo 'pix'         -> ref = id da parcela (papel: carne). A E4 exige o telefone do cadastro da parcela e que a
//                           parcela ainda esteja em aberto; parcela paga ou telefone diferente = nao responde.
//
// Reconhece maiuscula/minuscula, com ou sem o "·", com texto antes ou depois. So devolve algo se o codigo EXISTE NESTA
// LOJA: codigo de outra loja ou inexistente = null (a E4 segue para as palavras, passo 7).
//
// Limite de tentativas: mais de 10 codigos inexistentes do mesmo telefone em 1 h e a Aura para de consultar esse telefone
// (ninguem adivinha comprovante de outra pessoa por tentativa e erro). Conta como tentativa a mensagem na forma da
// mensagem pronta, ou com um codigo que mistura letras e numeros; uma palavra comum de 6 letras nao conta. A contagem
// fica na memoria do processo (nada de tabela ou job); reiniciar zera.
//
// Nunca lance: erro aqui e tratado como "nao reconheceu".
// ============================================================
'use strict';

const db = require('../config/database');
const R = require('./waFilaRegras');

const CLASSE = 'ABCDEFGHJKMNPQRSTUVWXYZ2-9';
const TOKEN_RE = new RegExp(`(?<![A-Z0-9])[${CLASSE}]{6}(?![A-Z0-9])`, 'g');
const FORMA_PRONTA_RE = new RegExp(
  `QUERO\\s+(?:O\\s+COMPROVANTE\\s+DA\\s+COMPRA\\s+DE\\s+\\d{1,2}\\/\\d{1,2}|PAGAR\\s+A\\s+PARCELA\\s+\\d{1,3}\\s+DE\\s+\\d{1,3})\\W{0,6}([${CLASSE}]{6})(?![A-Z0-9])`
);
const MAX_TEXTO = 300;
const MAX_TOKENS = 5;
const JANELA_MS = 60 * 60 * 1000;
const LIMITE_FALHAS = 10;
const MAX_CHAVES = 5000;

const tentativas = new Map(); // `${loja}:${chaveFone}` -> [instantes das falhas]

function falhasRecentes(chave, agora) {
  const lista = (tentativas.get(chave) || []).filter((t) => agora - t < JANELA_MS);
  if (lista.length) tentativas.set(chave, lista); else tentativas.delete(chave);
  return lista.length;
}
function registrarFalha(chave, agora) {
  if (tentativas.size >= MAX_CHAVES && !tentativas.has(chave)) {
    for (const [k, v] of tentativas) { if (!v.some((t) => agora - t < JANELA_MS)) tentativas.delete(k); }
    if (tentativas.size >= MAX_CHAVES) tentativas.delete(tentativas.keys().next().value);
  }
  const lista = (tentativas.get(chave) || []).filter((t) => agora - t < JANELA_MS);
  lista.push(agora);
  tentativas.set(chave, lista);
}
function zerarTentativas() { tentativas.clear(); }

const normalizar = (t) => String(t == null ? '' : t).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

/** Codigos candidatos no texto, na ordem; `pronta` = a forma da mensagem pronta (o codigo dela vem primeiro). */
function candidatos(texto) {
  const t = normalizar(texto);
  if (!t || t.length > MAX_TEXTO) return { tokens: [], pronta: false };
  const m = FORMA_PRONTA_RE.exec(t);
  const tokens = [];
  if (m) tokens.push(m[1]);
  for (const x of t.match(TOKEN_RE) || []) { if (!tokens.includes(x)) tokens.push(x); }
  return { tokens: tokens.slice(0, MAX_TOKENS), pronta: !!m };
}

const TIPO = { cupom: 'comprovante', parcela: 'pix' };

// eslint-disable-next-line no-unused-vars
async function reconhecer({ companyId, texto, msg, conversa }) {
  try {
    const { tokens, pronta } = candidatos(texto);
    if (!tokens.length || !companyId) return null;
    const agora = Date.now();
    const fone = R.chaveFone(conversa && conversa.external_id) || 'sem-fone';
    const chave = `${companyId}:${fone}`;
    if (falhasRecentes(chave, agora) > LIMITE_FALHAS) return null;
    let rows;
    try {
      ({ rows } = await db.query(
        `-- waqr:reconhece
         SELECT codigo, tipo, ref_id FROM wa_qr_codigos WHERE company_id = $1 AND codigo = ANY($2::text[])`,
        [companyId, tokens]
      ));
    } catch (e) {
      if (e && (e.code === '42P01' || e.code === '42703')) return null;
      throw e;
    }
    for (const c of tokens) {
      const r = rows.find((x) => x.codigo === c);
      if (r && TIPO[r.tipo]) return { tipo: TIPO[r.tipo], ref: String(r.ref_id) };
    }
    if (pronta || tokens.some((c) => /[2-9]/.test(c))) registrarFalha(chave, agora);
    return null;
  } catch (_) {
    return null;
  }
}

module.exports = { reconhecer, candidatos, zerarTentativas, LIMITE_FALHAS };
