// ============================================================
// AURA — Respostas da Aura: passo 5 da decisao, "codigo de QR na mensagem" (ponto de encaixe da E5)
//
// A E4 chama `reconhecer` em toda mensagem que chega ate o passo 5. A E5 (QR nos papeis, migration 485
// wa_qr_codigos) troca o corpo desta funcao: acha o codigo de 6 letras/numeros no texto, procura em
// wa_qr_codigos DA LOJA e devolve a referencia. Ate la devolve null e a decisao segue para o passo 6.
//
//   reconhecer({ companyId, texto, msg, conversa }) -> null | { tipo, ref }
//     tipo 'comprovante' -> ref = id da venda (papel: cupom). Quem mandou o codigo tem o papel: a imagem sai sem o nome
//                           da cliente e sem crediario/parcelas (a E4 cuida disso).
//     tipo 'pix'         -> ref = id da parcela (papel: carne). A E4 exige o telefone do cadastro da parcela e que a
//                           parcela ainda esteja em aberto; parcela paga ou telefone diferente = nao responde.
//   Codigo inexistente ou de outra loja: devolva null (cai no passo 7).
//
// Nunca lance: erro aqui e tratado como "nao reconheceu".
// ============================================================
'use strict';

// eslint-disable-next-line no-unused-vars
async function reconhecer({ companyId, texto, msg, conversa }) {
  return null;
}

module.exports = { reconhecer };
