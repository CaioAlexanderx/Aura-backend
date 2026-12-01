// ============================================================
// AURA — Trava das Respostas da Aura no WhatsApp (E10, 30/11/2026)
//
// Decisao do Caio apos a prova ao vivo: as respostas automaticas da Aura (parcelas, Pix, comprovante, horario) e o QR
// no cupom/carne que as chama saem DESLIGADOS. O codigo fica.
//
// Env WA_RESPOSTAS_AURA_LIBERADA, desligada por padrao ('1' / 'true' / 'sim' / 'on' liga). Vale para todas as lojas,
// equipe e sandbox inclusive. A env e lida a CADA chamada (nao no require). Nao mexe na Aurinha (AURINHA_WA_LIBERADA)
// nem nos documentos mandados por pessoa na gaveta (comprovante, carne, vale).
// Modulo sem dependencias: servicos, rotas e despacho leem a mesma resposta.
// ============================================================
'use strict';

const MOTIVO = 'RESPOSTAS_AURA_DESLIGADAS';
const CODIGO_404 = 'RESPOSTAS_AURA_INDISPONIVEIS';

function ligada() {
  return ['1', 'true', 'sim', 'on'].includes(String(process.env.WA_RESPOSTAS_AURA_LIBERADA || '').trim().toLowerCase());
}

module.exports = { MOTIVO, CODIGO_404, ligada };
