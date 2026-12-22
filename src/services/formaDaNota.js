// ============================================================
// AURA. — Forma de pagamento da NFC-e quando a tela não manda a lista
// (22/12/2026)
//
// Com uma forma só, a tela manda `payment_method` e não `payments[]`. O
// emissor próprio só lia a lista e, sem ela, escrevia tPag 01 (Dinheiro): Pix,
// cartão, débito e crediário saíam como dinheiro na nota. Aqui a lista nasce
// da VENDA GRAVADA; o corpo da requisição só vale quando não há venda.
//
// Cuidado com sale_payments: na venda a crediário ela guarda os RECEBIMENTOS
// das parcelas (Pix, dinheiro), não a forma da venda. Por isso a divisão
// gravada só é usada quando a venda não é crediário e a soma fecha com o
// total dela. Fora disso vale sales.payment_method, pelo total da nota.
// ============================================================
'use strict';

const { pagamentosDosProdutos } = require('./nfceSemServico');

const TPAG = {
  dinheiro: '01', cheque: '02',
  credito: '03', cartao: '03', cartao_credito: '03',
  debito: '04', cartao_debito: '04',
  crediario: '05',       // Credito Loja, a prazo (indPag 1)
  credito_troca: '05',   // credito da devolucao, a vista
  crediario_credito: '05', // credito da devolucao de crediario na troca, a vista
  credito_cliente: '05', // credito da cliente usado no Caixa, a vista
  vale_presente: '12',
  boleto: '15', pix: '17', outros: '99',
};

/**
 * Forma da Aura -> tPag da SEFAZ. Forma que não conhecemos é 99 (Outros):
 * dizer "dinheiro" sem ser é o pior erro possível aqui. O 01 fica para
 * dinheiro e para a venda sem forma nenhuma.
 */
function tPagDaForma(forma) {
  const f = String(forma || '').trim().toLowerCase();
  if (!f) return '01';
  return Object.prototype.hasOwnProperty.call(TPAG, f) ? TPAG[f] : '99';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const centavos = (v) => Math.round(Number(v) * 100);

/**
 * Lista de pagamentos da nota para quem não mandou `payments[]`.
 * Falha de leitura não derruba a emissão: vale a forma do corpo.
 * @returns {Promise<{method:string,value:number}[]>} soma = totalNota
 */
async function pagamentosDaNota(db, { companyId, saleId, formaDoCorpo, totalNota }) {
  const forma = (m) => [{ method: String(m || '').trim().toLowerCase() || 'dinheiro', value: totalNota }];
  if (!saleId || !UUID.test(String(saleId))) return forma(formaDoCorpo);
  try {
    const { rows } = await db.query(
      `SELECT s.payment_method, s.total_amount,
              (SELECT json_agg(json_build_object('method', p.method, 'value', p.amount) ORDER BY p.created_at, p.id)
                 FROM sale_payments p WHERE p.sale_id = s.id AND p.amount > 0) AS pagamentos
         FROM sales s WHERE s.id = $1 AND s.company_id = $2`,
      [saleId, companyId]
    );
    const venda = rows && rows[0];
    if (!venda) return forma(formaDoCorpo);
    const daVenda = String(venda.payment_method || '').trim().toLowerCase();
    const lista = Array.isArray(venda.pagamentos) ? venda.pagamentos : [];
    if (daVenda !== 'crediario' && lista.length > 1) {
      const soma = lista.reduce((s, p) => s + centavos(p.value), 0);
      if (Math.abs(soma - centavos(venda.total_amount)) <= 1) {
        const partes = pagamentosDosProdutos(lista, totalNota);
        if (partes.length) return partes;
      }
    }
    return forma(daVenda || formaDoCorpo);
  } catch (e) {
    console.error('[nfce] forma de pagamento da venda nao lida:', e.message);
    return forma(formaDoCorpo);
  }
}

module.exports = { tPagDaForma, pagamentosDaNota };
