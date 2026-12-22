'use strict';

// ============================================================
// Crédito da Aura no pé dos impressos da nota de serviço (22/12/2026).
//
// Pedido do Caio: um rodapé, sem campo novo na nota. Pelo portão fiscal
// (Célia), para ficar o mais perto possível da NT 008:
//   * uma linha, FORA da borda do DANFSe, na margem de baixo, centralizada;
//     nada dentro do quadro (item 2.1: no documento só o que está no XML);
//   * 5 a 6 pt, cinza, sem negrito, sem logotipo: crédito do sistema, não
//     parte da nota;
//   * o quadro sobe só o necessário, tirando altura das Informações
//     complementares (item 2.5.3); a margem de baixo passa do teto de
//     0,20 cm do item 2.2.2, desvio formal registrado pelo Financeiro.
//
// Fixo por enquanto, sem botão na tela. A chave nasce ligada; se alguma
// loja pedir para tirar, vira opção da loja passando `rodapeAura: false`
// até o desenho do PDF.
// ============================================================

const RODAPE_AURA_LIGADO = true;
const RODAPE_AURA = {
  texto: 'Nota emitida pela Aura · www.getaura.com.br',
  tamanho: 5.5,
  cor: '#707070', // cinza que não some em impressora com pouca tinta (Nina)
  fonte: 'Helvetica',
};

/** A opção da chamada vence; sem ela, vale a chave do código. */
function rodapeAuraLigado(opcao) {
  return typeof opcao === 'boolean' ? opcao : RODAPE_AURA_LIGADO;
}

/**
 * Escreve a linha centralizada na largura da folha, com o topo em `y`.
 * Zera a margem de baixo durante a escrita para o pdfkit não abrir página.
 */
function desenharRodapeAura(doc, y, larguraFolha, textoPdf) {
  const margem = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.save();
  doc.fillColor(RODAPE_AURA.cor).font(RODAPE_AURA.fonte).fontSize(RODAPE_AURA.tamanho)
    .text(textoPdf(RODAPE_AURA.texto), 0, y, { width: larguraFolha, align: 'center', lineBreak: false });
  doc.restore();
  doc.page.margins.bottom = margem;
}

module.exports = { RODAPE_AURA, RODAPE_AURA_LIGADO, rodapeAuraLigado, desenharRodapeAura };
