// ============================================================
// AURA. — Venda offline: operação venda.criar do /sync/push (ap-12a, migration 500)
//
// Contrato: docs/CONTRACT_SYNC_OFFLINE.md, seção 3 (venda.criar).
//
// A venda NÃO tem regra própria: o pedido do aparelho é traduzido para o
// corpo do POST /pdv/sale e passa pelo mesmo handleSale (routes/pdv.js), com
// `opts.offline` dizendo o que muda:
//   - id da venda = sale_id do aparelho (chave de idempotência junto do op_id);
//   - created_at = feito_em, a hora real da venda (com fuso). A data dela em
//     São Paulo vai como sale_date, então receita, carnê e taxa da maquininha
//     caem no mesmo dia da venda (armadilha 6). sale_payments e
//     stock_movements também ficam com a hora da venda;
//   - preço do momento: unit_price = preco_unit como veio. Nada é recalculado
//     com o preço de hoje (PRECO_DIVERGENTE é do ap-12b);
//   - sessão do caixa = a ligada ao sessao_local_id, nunca a aberta na chegada;
//   - estoque sem piso e sem 409 (D5): saldo abaixo de zero vira pendência
//     ESTOQUE_NEGATIVO (ap-12b). Produto, variante, cliente ou
//     funcionária apagados no servidor: a venda entra sem o vínculo, com
//     pendência; valor pago diferente do total: pendência (nunca recusa);
//   - nenhuma nota fiscal sai daqui (D3: a NFC-e da venda offline é o ap-38b).
//
//   - crediário (ap-12c, D6): lançado como na venda online, com as parcelas
//     e o 1º vencimento do aparelho; limite, bloqueio e teto de parcelas
//     viram pendência, nunca recusa.
//
//   - cliente criada offline (ap-13a): customer_local_id vira a cliente do
//     servidor pelo mapa do cliente.criar (sync_clientes_locais).
// ============================================================
'use strict';

const db = require('../../config/database');
const { productVisibilityWhere } = require('../../utils/companyGroup');
const vendaNaPromocao = require('../vendaNaPromocao');
const clienteOffline = require('./clienteOffline');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Hora com fuso obrigatório (Z ou ±hh:mm): sem fuso não dá para saber a hora real.
const FEITO_EM_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
// Formas de pagamento que a venda offline aceita. crediario: ap-12c (D6).
// credito_cliente fica fora: o saldo a favor da cliente só o servidor conhece.
const METODOS = ['dinheiro', 'pix', 'cartao', 'debito', 'crediario'];
// Teto geral de parcelas (services/credit/terms.js). O teto da LOJA não recusa
// a venda offline: vira pendência PARCELAS_ACIMA_DO_MAXIMO.
const { MAX_INSTALLMENTS_CEILING } = require('../credit/terms');
const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ITENS = 500;
// Contrato, seção 2: mais de 10 minutos no futuro = relógio errado.
const FOLGA_RELOGIO_MS = 10 * 60 * 1000;
// Operação parada até o card que a trata subir: espera longa, nada se perde.
const ESPERA_CARD_FUTURO_S = 3600;

/** AAAA-MM-DD que existe no calendário. */
function ehData(v) {
  if (typeof v !== 'string' || !DATA_RE.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Mesmo dia, um mês depois (dia 31 cai no último dia do mês seguinte). */
function umMesDepois(data) {
  const [a, m, d] = data.split('-').map(Number);
  const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(a, m, Math.min(d, ultimo))).toISOString().slice(0, 10);
}

const ehUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const numero = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function rejeitar(code, mensagem, extra = {}) {
  return { status: 'rejeitada', erro: { code, mensagem, ...extra } };
}
function adiar(code, mensagem, retry_after = ESPERA_CARD_FUTURO_S) {
  return { status: 'adiar', erro: { code, mensagem, retry_after } };
}

/** Lê o feito_em. null = fora do formato. */
function lerFeitoEm(v) {
  if (typeof v !== 'string' || !FEITO_EM_RE.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Data (AAAA-MM-DD) do instante em São Paulo. */
function dataEmSaoPaulo(d) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

/**
 * Hora que a venda grava em created_at. Relógio incoerente (mais de 10 min no
 * futuro, ou antes do cadastro do aparelho, quando a primeira licença saiu):
 * a venda entra mesmo assim, na hora da chegada, com pendência RELOGIO e o
 * feito_em original guardado em sales.feito_em.
 */
function horaDaVenda(feitoEm, { agora, aparelhoCriadoEm }) {
  const futuro = feitoEm.getTime() > agora.getTime() + FOLGA_RELOGIO_MS;
  const antes = aparelhoCriadoEm
    && feitoEm.getTime() < new Date(aparelhoCriadoEm).getTime() - FOLGA_RELOGIO_MS;
  if (!futuro && !antes) return { criadoEm: feitoEm, pendencias: [] };
  return {
    criadoEm: agora,
    pendencias: [{ tipo: 'RELOGIO', feito_em: feitoEm.toISOString(), recebido_em: agora.toISOString() }],
  };
}

/**
 * Confere o payload do venda.criar sem ir ao banco. Devolve { venda } ou um
 * resultado (rejeitada/adiar) pronto para a resposta.
 */
function lerVenda(payload) {
  const p = payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return rejeitar('PAYLOAD_INVALIDO', 'payload ausente.');
  // D6: cupom não entra offline.
  if (p.coupon_code !== undefined && p.coupon_code !== null && p.coupon_code !== '') {
    return rejeitar('CUPOM_OFFLINE', 'Cupom de desconto não vale na venda offline.');
  }
  if (!ehUuid(p.sale_id)) return rejeitar('PAYLOAD_INVALIDO', 'sale_id deve ser um UUID.', { campo: 'sale_id' });

  if (!Array.isArray(p.itens) || !p.itens.length || p.itens.length > MAX_ITENS) {
    return rejeitar('PAYLOAD_INVALIDO', `A venda precisa de 1 a ${MAX_ITENS} itens.`, { campo: 'itens' });
  }
  const itens = [];
  for (const [i, it] of p.itens.entries()) {
    const campo = `itens[${i}]`;
    if (!it || typeof it !== 'object') return rejeitar('PAYLOAD_INVALIDO', 'Item inválido.', { campo });
    if (!ehUuid(it.product_id)) return rejeitar('PAYLOAD_INVALIDO', 'product_id deve ser um UUID.', { campo: `${campo}.product_id` });
    if (it.variant_id != null && !ehUuid(it.variant_id)) return rejeitar('PAYLOAD_INVALIDO', 'variant_id deve ser um UUID.', { campo: `${campo}.variant_id` });
    const quantidade = numero(it.quantidade);
    if (quantidade === null || quantidade <= 0) return rejeitar('PAYLOAD_INVALIDO', 'quantidade deve ser maior que zero.', { campo: `${campo}.quantidade` });
    const precoUnit = numero(it.preco_unit);
    if (precoUnit === null || precoUnit < 0) return rejeitar('PAYLOAD_INVALIDO', 'preco_unit inválido.', { campo: `${campo}.preco_unit` });
    const precoLista = it.preco_lista == null ? null : numero(it.preco_lista);
    if (it.preco_lista != null && (precoLista === null || precoLista < 0)) return rejeitar('PAYLOAD_INVALIDO', 'preco_lista inválido.', { campo: `${campo}.preco_lista` });
    const promo = it.promocao && typeof it.promocao === 'object' ? it.promocao : null;
    const validaAte = promo && promo.valida_ate != null ? lerFeitoEm(promo.valida_ate) : null;
    if (promo && promo.valida_ate != null && !validaAte) return rejeitar('PAYLOAD_INVALIDO', 'promocao.valida_ate inválida.', { campo: `${campo}.promocao` });
    if (it.nome != null && typeof it.nome !== 'string') return rejeitar('PAYLOAD_INVALIDO', 'nome deve ser texto.', { campo: `${campo}.nome` });
    itens.push({
      product_id: it.product_id.toLowerCase(),
      // Nome como o aparelho mostrou: vira o nome do item se o produto foi
      // apagado no servidor enquanto o aparelho estava offline.
      nome: it.nome ? it.nome.replace(/\u0000/g, '').slice(0, 200).toWellFormed() || null : null,
      variant_id: it.variant_id ? it.variant_id.toLowerCase() : null,
      quantidade, preco_unit: precoUnit, preco_lista: precoLista,
      promocao: promo ? { id: promo.id || null, valida_ate: validaAte } : null,
    });
  }

  if (!Array.isArray(p.pagamentos) || !p.pagamentos.length) {
    return rejeitar('PAYLOAD_INVALIDO', 'Informe ao menos um pagamento.', { campo: 'pagamentos' });
  }
  const pagamentos = [];
  // ap-12c (D6): condições do crediário. Mais de uma linha de crediário soma
  // os valores e vale a condição da primeira (o online também soma).
  let crediario = null;
  for (const [i, pg] of p.pagamentos.entries()) {
    const campo = `pagamentos[${i}]`;
    const metodo = pg && typeof pg.method === 'string' ? pg.method.toLowerCase() : '';
    if (!METODOS.includes(metodo)) return rejeitar('PAYLOAD_INVALIDO', 'Forma de pagamento inválida na venda offline.', { campo: `${campo}.method`, aceitas: METODOS });
    const valor = numero(pg.value);
    if (valor === null || valor < 0) return rejeitar('PAYLOAD_INVALIDO', 'value inválido.', { campo: `${campo}.value` });
    if (metodo === 'crediario') {
      const c = pg.crediario == null ? {} : pg.crediario;
      if (typeof c !== 'object' || Array.isArray(c)) return rejeitar('PAYLOAD_INVALIDO', 'crediario inválido.', { campo: `${campo}.crediario` });
      const parcelas = c.parcelas == null ? 1 : c.parcelas;
      if (!Number.isSafeInteger(parcelas) || parcelas < 1 || parcelas > MAX_INSTALLMENTS_CEILING) {
        return rejeitar('PAYLOAD_INVALIDO', `parcelas deve ser inteiro de 1 a ${MAX_INSTALLMENTS_CEILING}.`, { campo: `${campo}.crediario.parcelas` });
      }
      if (c.primeiro_vencimento != null && !ehData(c.primeiro_vencimento)) {
        return rejeitar('PAYLOAD_INVALIDO', 'primeiro_vencimento deve ser AAAA-MM-DD.', { campo: `${campo}.crediario.primeiro_vencimento` });
      }
      const juros = c.juros_pct == null ? null : numero(c.juros_pct);
      if (c.juros_pct != null && (juros === null || juros < 0 || juros > 1000)) {
        return rejeitar('PAYLOAD_INVALIDO', 'juros_pct inválido.', { campo: `${campo}.crediario.juros_pct` });
      }
      if (crediario) crediario.valor += valor;
      else crediario = { valor, parcelas, primeiro_vencimento: c.primeiro_vencimento || null, juros_pct: juros };
    }
    // `value` é o que fica no caixa (ou a prazo); `troco` é só informação do cupom.
    pagamentos.push({ method: metodo, value: valor });
  }
  if (crediario) crediario.valor = Math.round(crediario.valor * 100) / 100;

  if (p.customer_id != null && !ehUuid(p.customer_id)) return rejeitar('PAYLOAD_INVALIDO', 'customer_id deve ser um UUID.', { campo: 'customer_id' });
  // ap-13a: cliente criada offline. O id local é resolvido no aplicar (mapa
  // do cliente.criar). customer_id, se vier, vale mais que o id local.
  if (!p.customer_id && p.customer_local_id != null && p.customer_local_id !== '' && !ehUuid(p.customer_local_id)) {
    return rejeitar('PAYLOAD_INVALIDO', 'customer_local_id deve ser um UUID.', { campo: 'customer_local_id' });
  }
  for (const campo of ['seller_id', 'employee_id']) {
    if (p[campo] != null && !ehUuid(p[campo])) return rejeitar('PAYLOAD_INVALIDO', `${campo} deve ser um UUID.`, { campo });
  }
  let desconto = null;
  if (p.desconto_manual != null) {
    const d = p.desconto_manual;
    if (typeof d !== 'object' || !['fixed', 'percent'].includes(d.discount_type) || numero(d.discount_value) === null) {
      return rejeitar('PAYLOAD_INVALIDO', 'desconto_manual inválido.', { campo: 'desconto_manual' });
    }
    desconto = { discount_type: d.discount_type, discount_value: d.discount_value };
  }
  if (p.notes != null && typeof p.notes !== 'string') return rejeitar('PAYLOAD_INVALIDO', 'notes deve ser texto.', { campo: 'notes' });
  if (p.seller_name != null && typeof p.seller_name !== 'string') return rejeitar('PAYLOAD_INVALIDO', 'seller_name deve ser texto.', { campo: 'seller_name' });

  return {
    venda: {
      sale_id: p.sale_id.toLowerCase(),
      itens, pagamentos, desconto, crediario,
      customer_id: p.customer_id || null,
      customer_local_id: !p.customer_id && p.customer_local_id ? p.customer_local_id.toLowerCase() : null,
      seller_id: p.seller_id || null,
      employee_id: p.employee_id || null,
      notes: p.notes ? p.notes.slice(0, 1000) : null,
      // Nome digitado no Caixa (o mesmo seller_name da venda online).
      seller_name: p.seller_name && p.seller_name.trim() ? p.seller_name.trim().slice(0, 120) : null,
    },
  };
}

/** "De" e promoção do jeito que o aparelho viu na hora da venda. */
function marcacoesDoAparelho(itens, feitoEm) {
  return itens.map((it) => {
    if (!it.promocao) return { preco_lista: null, em_promocao: false };
    const valida = !it.promocao.valida_ate || feitoEm.getTime() <= it.promocao.valida_ate.getTime();
    return valida ? { preco_lista: it.preco_lista, em_promocao: true } : { preco_lista: null, em_promocao: false };
  });
}

/** Corpo do POST /pdv/sale equivalente à venda do aparelho. */
function corpoDaVenda(venda, { sellerId, saleDate }) {
  // ap-12c: parcelas e 1º vencimento como o aparelho combinou. Parcelado sem
  // data: um mês depois do DIA DA VENDA (não da chegada). 1x sem data segue
  // a venda online (sem parcela agendada).
  const c = venda.crediario;
  const vencimento = c && (c.primeiro_vencimento || (c.parcelas > 1 ? umMesDepois(saleDate) : null));
  return {
    ...(c ? { installments: c.parcelas, ...(vencimento ? { first_due_date: vencimento } : {}) } : {}),
    items: venda.itens.map((it) => ({
      product_id: it.apagado ? null : it.product_id,
      variant_id: it.apagado ? null : it.variant_id,
      quantity: it.quantidade, unit_price: it.preco_unit,
      ...(it.apagado ? { product_name_snapshot: it.nome || 'Produto removido' } : {}),
    })),
    payments: venda.pagamentos,
    payment_method: venda.pagamentos[0].method,
    customer_id: venda.customer_id,
    seller_id: sellerId,
    employee_id: venda.employee_id,
    notes: venda.notes,
    ...(venda.seller_name ? { seller_name: venda.seller_name } : {}),
    sale_date: saleDate,
    ...(venda.desconto || {}),
  };
}

// ── leituras (fora da transação da venda, só conferência) ─────

/**
 * Confere os produtos da venda contra o servidor. D5: a venda offline nunca é
 * recusada por algo que mudou no servidor enquanto o aparelho estava sem
 * internet. Então:
 *   - produto de empresa de OUTRO dono: rejeitada, isso é erro do aparelho ou
 *     tentativa de gravar em empresa alheia;
 *   - produto de outra empresa do MESMO dono que deixou de ser visível (a irmã
 *     desligou o compartilhamento, a loja saiu do grupo): mesmo tratamento do
 *     apagado, com pendência PRODUTO_INDISPONIVEL;
 *   - produto que não existe mais (apagado no servidor): a venda entra, o item
 *     fica sem vínculo e com o nome que o aparelho mostrou, sem baixa de
 *     estoque, e com pendência PRODUTO_APAGADO;
 *   - variante de outro produto: rejeitada; variante que não existe mais: o
 *     item entra sem vínculo, como o produto apagado (o saldo dela sumiu junto:
 *     não baixa o produto pai, e cancelar a venda não devolve nada a ele), com
 *     o nome do aparelho e pendência VARIANTE_APAGADA.
 * Marca `apagado` nos itens e devolve { pendencias }, ou
 * { recusa }.
 */
async function conferirProdutos(companyId, itens) {
  const pendencias = [];
  const pids = [...new Set(itens.map((i) => i.product_id))];
  const { rows } = await db.query(
    `SELECT p.id, p.name FROM products p WHERE p.id = ANY($1::uuid[]) AND ${productVisibilityWhere('$2', 'p.')}`,
    [pids, companyId]
  );
  const visiveis = new Set(rows.map((r) => String(r.id)));
  const nomeNoServidor = new Map(rows.map((r) => [String(r.id), r.name]));
  const faltam = pids.filter((id) => !visiveis.has(id));
  if (faltam.length) {
    const { rows: existem } = await db.query(
      `SELECT p.id, (c.owner_id IS NOT DISTINCT FROM (SELECT owner_id FROM companies WHERE id = $2)) AS mesmo_dono
         FROM products p JOIN companies c ON c.id = p.company_id
        WHERE p.id = ANY($1::uuid[])`,
      [faltam, companyId]
    );
    const alheio = existem.find((r) => !r.mesmo_dono);
    if (alheio) {
      return { recusa: rejeitar('PRODUTO_INVALIDO', 'Produto não encontrado nesta empresa.', { product_id: String(alheio.id) }) };
    }
    const indisponiveis = new Set(existem.map((r) => String(r.id)));
    const fora = new Set(faltam);
    for (const it of itens) {
      if (!fora.has(it.product_id)) continue;
      it.apagado = true;
      const tipo = indisponiveis.has(it.product_id) ? 'PRODUTO_INDISPONIVEL' : 'PRODUTO_APAGADO';
      pendencias.push({ tipo, product_id: it.product_id, variant_id: it.variant_id, nome: it.nome, quantidade: it.quantidade });
    }
  }

  const vids = [...new Set(itens.filter((i) => i.variant_id && !i.apagado).map((i) => i.variant_id))];
  if (vids.length) {
    const { rows: vs } = await db.query(
      'SELECT id, product_id FROM product_variants WHERE id = ANY($1::uuid[])', [vids]
    );
    const dono = new Map(vs.map((v) => [String(v.id), String(v.product_id)]));
    const errada = itens.find((i) => i.variant_id && !i.apagado && dono.has(i.variant_id) && dono.get(i.variant_id) !== i.product_id);
    if (errada) return { recusa: rejeitar('VARIANTE_INVALIDA', 'Variante não pertence ao produto.', { product_id: errada.product_id, variant_id: errada.variant_id }) };
    for (const it of itens) {
      if (!it.variant_id || it.apagado || dono.has(it.variant_id)) continue;
      pendencias.push({ tipo: 'VARIANTE_APAGADA', product_id: it.product_id, variant_id: it.variant_id, nome: it.nome, quantidade: it.quantidade });
      it.apagado = true;
      // Sem o nome do aparelho, o item leva o nome do produto (não "Produto removido").
      if (!it.nome) it.nome = nomeNoServidor.get(it.product_id) || null;
    }
  }
  return { pendencias };
}

/**
 * Cliente e funcionária apagados no servidor enquanto o aparelho estava
 * offline, ou que passaram para outra loja do mesmo dono: a venda entra sem o
 * vínculo, com pendência (D5). Cliente ou funcionária de empresa de OUTRO
 * dono seguem para o handleSale, que recusa como hoje (404 / 400): isso não é
 * coisa que mudou, é id errado.
 */
async function conferirPessoas(companyId, venda) {
  const pendencias = [];
  if (venda.customer_id) {
    // Cliente que não existe mais: apagado. Cliente que existe, não está na
    // carteira desta loja, mas é do mesmo dono (loja irmã desativada, saiu do
    // grupo): indisponível. Cliente de outro dono segue para o handleSale (404).
    const { rows } = await db.query(
      // visivel = a mesma regra do findOwnerScopedCustomer (utils/customerScope.js).
      `SELECT (cu.company_id = $2 OR cu.company_id IN (
                 SELECT o.id FROM companies o
                  WHERE o.owner_id = (SELECT me.owner_id FROM companies me WHERE me.id = $2)
                    AND o.is_active = true)) AS visivel,
              (c.owner_id IS NOT DISTINCT FROM (SELECT owner_id FROM companies WHERE id = $2)) AS mesmo_dono
         FROM customers cu LEFT JOIN companies c ON c.id = cu.company_id
        WHERE cu.id = $1`,
      [venda.customer_id, companyId]
    );
    if (!rows.length) {
      pendencias.push({ tipo: 'CLIENTE_APAGADO', customer_id: venda.customer_id });
      venda.customer_id = null;
    } else if (!rows[0].visivel && rows[0].mesmo_dono) {
      pendencias.push({ tipo: 'CLIENTE_INDISPONIVEL', customer_id: venda.customer_id });
      venda.customer_id = null;
    }
  }
  if (venda.employee_id) {
    const { rows } = await db.query(
      `SELECT (e.company_id = $2) AS daqui,
              (c.owner_id IS NOT DISTINCT FROM (SELECT owner_id FROM companies WHERE id = $2)) AS mesmo_dono
         FROM employees e LEFT JOIN companies c ON c.id = e.company_id
        WHERE e.id = $1`,
      [venda.employee_id, companyId]
    );
    if (!rows.length) {
      pendencias.push({ tipo: 'FUNCIONARIO_APAGADO', employee_id: venda.employee_id });
      venda.employee_id = null;
    } else if (!rows[0].daqui && rows[0].mesmo_dono) {
      // Transferida para outra loja do mesmo dono enquanto o aparelho estava offline.
      pendencias.push({ tipo: 'FUNCIONARIO_INDISPONIVEL', employee_id: venda.employee_id });
      venda.employee_id = null;
    }
  }
  return pendencias;
}

/**
 * O que o aparelho diz que entrou no caixa contra o total que o servidor
 * calculou. Diferença acima de 1 centavo: a venda entra igual (D5), com
 * pendência PAGAMENTO_DIVERGENTE para alguém conferir caixa x Financeiro.
 */
function conferirPagamento(pagamentos, totalVenda) {
  const pago = Math.round(pagamentos.reduce((s, p) => s + p.value, 0) * 100);
  const total = Math.round(Number(totalVenda) * 100);
  if (!Number.isFinite(total) || Math.abs(pago - total) <= 1) return null;
  return { tipo: 'PAGAMENTO_DIVERGENTE', total: total / 100, pago: pago / 100, diferenca: (pago - total) / 100 };
}

/**
 * ap-12c (D6): o crediário da venda offline é conferido de novo no servidor,
 * depois de lançado (mesma transação). Nada aqui recusa: o que passou do
 * combinado vira pendência para a tela Para conferir.
 *   - LIMITE_CREDIARIO: a cliente tem limite (credit_limit > 0) e o saldo
 *     devedor passou dele com esta venda;
 *   - CLIENTE_BLOQUEADO: o crédito da cliente está bloqueado (manual);
 *   - PARCELAS_ACIMA_DO_MAXIMO: mais parcelas que o teto da loja.
 * Também põe a hora real da venda no débito, no A Receber e nas parcelas.
 */
async function conferirCrediario(client, { companyId, sale, crediario, criadoEm }) {
  const pendencias = [];
  if (!crediario || !sale.customer_id) return pendencias;
  const customerId = String(sale.customer_id);
  await client.query(
    `UPDATE customer_credit_transactions SET created_at = $3
      WHERE sale_id = $1 AND company_id = $2 AND type = 'debit'`, [sale.id, companyId, criadoEm]);
  await client.query(
    'UPDATE transactions SET created_at = $3 WHERE company_id = $2 AND idempotency_key = $1',
    ['pdv-credit-receivable-' + sale.id, companyId, criadoEm]);
  await client.query(
    'UPDATE credit_installments SET created_at = $3 WHERE sale_id = $1 AND company_id = $2', [sale.id, companyId, criadoEm]);

  const { rows: [perfil] } = await client.query(
    `SELECT credit_limit, status, blocked_reason FROM customer_credit_profiles
      WHERE company_id = $1 AND customer_id = $2`, [companyId, customerId]);
  const { rows: [saldo] } = await client.query(
    'SELECT balance FROM customer_credit_balances WHERE company_id = $1 AND customer_id = $2', [companyId, customerId]);
  const valor = Number(crediario.debited && crediario.debited.amount) || 0;
  const limite = perfil ? Number(perfil.credit_limit) || 0 : 0;
  const depois = saldo ? Number(saldo.balance) || 0 : valor;
  const c2 = (v) => Math.round(v * 100) / 100;
  if (limite > 0 && depois - limite > 0.005) {
    pendencias.push({
      tipo: 'LIMITE_CREDIARIO', customer_id: customerId, limite: c2(limite), valor: c2(valor),
      saldo_antes: c2(depois - valor), saldo_depois: c2(depois), excedente: c2(depois - limite),
    });
  }
  if (perfil && perfil.status === 'blocked') {
    pendencias.push({ tipo: 'CLIENTE_BLOQUEADO', customer_id: customerId, motivo: perfil.blocked_reason || null });
  }
  for (const w of crediario.warnings || []) {
    if (w && w.code === 'MAX_INSTALLMENTS_EXCEEDED') {
      pendencias.push({ tipo: 'PARCELAS_ACIMA_DO_MAXIMO', customer_id: customerId, parcelas: w.requested, maximo: w.max_installments });
    }
  }
  return pendencias;
}

/**
 * ap-12b (D5): a baixa do estoque da venda offline não tem piso e nunca é
 * recusada. Item (produto ou variante) que ficou com saldo abaixo de zero
 * depois da baixa vira pendência ESTOQUE_NEGATIVO, para a tela Para conferir.
 * `baixas` vem do handleSale (uma por linha da venda, na ordem das baixas,
 * com o saldo que ficou). Linhas do mesmo produto/variante viram uma só
 * pendência: saldo_antes é o de antes da primeira baixa, saldo_depois o da
 * última, quantidade a soma. Pura (testada sem banco).
 */
function pendenciasDeEstoque(baixas) {
  const porItem = new Map();
  for (const b of baixas || []) {
    if (!b || !Number.isFinite(b.saldo_depois) || !Number.isFinite(b.quantidade)) continue;
    const chave = `${b.product_id}|${b.variant_id || ''}`;
    const atual = porItem.get(chave);
    if (atual) {
      atual.quantidade += b.quantidade;
      atual.saldo_depois = b.saldo_depois;
    } else {
      porItem.set(chave, {
        product_id: b.product_id, variant_id: b.variant_id || null, nome: b.nome || null,
        quantidade: b.quantidade, saldo_antes: b.saldo_depois + b.quantidade, saldo_depois: b.saldo_depois,
      });
    }
  }
  const arred = (v) => Math.round(v * 1000) / 1000;
  return [...porItem.values()]
    .filter((i) => i.saldo_depois < 0)
    .map((i) => ({
      tipo: 'ESTOQUE_NEGATIVO', product_id: i.product_id, variant_id: i.variant_id, nome: i.nome,
      quantidade: arred(i.quantidade), saldo_antes: arred(i.saldo_antes), saldo_depois: arred(i.saldo_depois),
    }));
}

/**
 * Quem vendeu: seller_id do payload, senão o user_id da operação (quem estava
 * no aparelho), senão quem fez o push. Só vale id de usuário que existe
 * (sales.seller_id → users): um id torto não pode derrubar a venda.
 */
async function vendedorDaVenda(candidatos, padrao) {
  const ids = candidatos.filter(ehUuid);
  if (!ids.length) return padrao;
  const { rows } = await db.query('SELECT id FROM users WHERE id = ANY($1::uuid[])', [ids]);
  const existe = new Set(rows.map((r) => String(r.id).toLowerCase()));
  return ids.find((id) => existe.has(id.toLowerCase())) || padrao;
}

/**
 * Sessão do caixa no servidor para o sessao_local_id do aparelho:
 *   1. é o próprio id de uma caixa_sessoes da empresa (o caixa foi aberto
 *      online e a internet caiu depois): essa sessão, aberta ou não;
 *   2. senão, o mapa sync_sessoes_caixa (preenchido pelo caixa.abrir, ap-13b);
 *   3. senão, null: a venda entra sem sessão (o fechamento não a conta).
 */
async function sessaoDoCaixa(companyId, sessaoLocalId) {
  if (!sessaoLocalId || typeof sessaoLocalId !== 'string') return null;
  // Texto que o Postgres recusaria (NUL, metade de emoji) não é sessão nenhuma.
  if (sessaoLocalId.includes('\u0000') || !sessaoLocalId.isWellFormed()) return null;
  if (ehUuid(sessaoLocalId)) {
    const { rows } = await db.query(
      'SELECT id FROM caixa_sessoes WHERE id = $1 AND company_id = $2', [sessaoLocalId, companyId]
    );
    if (rows.length) return rows[0].id;
  }
  try {
    const { rows } = await db.query(
      'SELECT sessao_id FROM sync_sessoes_caixa WHERE company_id = $1 AND sessao_local_id = $2',
      [companyId, sessaoLocalId]
    );
    return rows.length ? rows[0].sessao_id : null;
  } catch (e) {
    if (e.code === '42P01') return null;
    throw e;
  }
}

// ── resposta capturada do handleSale ──────────────────────────

function respostaCapturada() {
  return {
    statusCode: 200,
    corpo: undefined,
    headersSent: false,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.corpo = b; this.headersSent = true; return this; },
    setHeader() { return this; },
    set() { return this; },
  };
}

/**
 * Aplica a venda. `ctx`: { companyId, user, aparelho, agora }; `op`: a operação
 * crua; `registrar(client, resultado)`: grava sync_ops dentro da transação.
 * Devolve o resultado da operação para a resposta, ou { conflito: true }
 * quando o sale_id já existe (o chamador procura a operação que o gravou).
 */
async function aplicar(ctx, op, { registrar }) {
  const feitoEm = lerFeitoEm(op.feito_em);
  if (!feitoEm) return rejeitar('FEITO_EM_INVALIDO', 'feito_em precisa de data, hora e fuso (ex.: 2026-12-05T14:32:10-03:00).');
  const lida = lerVenda(op.payload);
  if (!lida.venda) return lida;
  const venda = lida.venda;

  const produtos = await conferirProdutos(ctx.companyId, venda.itens);
  if (produtos.recusa) return produtos.recusa;
  // ap-13a: cliente criada offline (customer_local_id) → a cliente do
  // servidor pelo mapa do cliente.criar. Id local que o servidor ainda não
  // conhece (a venda chegou antes da cliente, ou a cliente não veio): a
  // venda entra sem cliente, com pendência CLIENTE_LOCAL_DESCONHECIDO; se o
  // cliente.criar chegar depois, a venda é ligada a ela (clienteOffline.js).
  // Nunca `adiar` aqui: a cliente pode estar DEPOIS na fila e travaria tudo.
  const semClienteLocal = [];
  if (!venda.customer_id && venda.customer_local_id) {
    const id = await clienteOffline.clienteDoIdLocal(ctx.companyId, venda.customer_local_id);
    if (id === undefined) return adiar('CLIENTE_LOCAL_AINDA_NAO', 'Cliente criada offline ainda não é aceita pelo servidor.', 600);
    if (id) venda.customer_id = id;
    else semClienteLocal.push({ tipo: 'CLIENTE_LOCAL_DESCONHECIDO', customer_local_id: venda.customer_local_id });
  }
  const pessoas = [...semClienteLocal, ...await conferirPessoas(ctx.companyId, venda)];
  // ap-12c: venda a prazo sem cliente no servidor (apagada ou indisponível
  // enquanto o aparelho estava offline, ou o aparelho mandou sem cliente).
  // A venda entra; o valor a prazo fica fora do caixa e da receita, sem
  // lançamento no crediário, para a lojista acertar (nunca recusa, D5/D6).
  const crediarioSemCliente = !!(venda.crediario && !venda.customer_id);
  if (crediarioSemCliente) {
    const original = op.payload && ehUuid(op.payload.customer_id) ? op.payload.customer_id.toLowerCase() : null;
    pessoas.push({
      tipo: 'CREDIARIO_SEM_CLIENTE', customer_id: original,
      ...(venda.customer_local_id ? { customer_local_id: venda.customer_local_id } : {}),
      valor: venda.crediario.valor, parcelas: venda.crediario.parcelas,
    });
  }

  const { criadoEm, pendencias: doRelogio } = horaDaVenda(feitoEm, { agora: ctx.agora, aparelhoCriadoEm: ctx.aparelho.criado_em });
  const pendencias = [...doRelogio, ...produtos.pendencias, ...pessoas];
  const padrao = ctx.user && ctx.user.id ? ctx.user.id : null;
  const sellerId = await vendedorDaVenda([venda.seller_id, op.user_id], padrao);
  const sessaoId = await sessaoDoCaixa(ctx.companyId, op.sessao_local_id);
  const comMarcacao = await vendaNaPromocao.colunasPresentes((sql, params) => db.query(sql, params));

  // ap-30 (14/12/2026): o app para PC usa a chave do carrinho (o
  // Idempotency-Key da tentativa online) como sale_id da venda offline. Se
  // a tentativa online chegou a gravar (a resposta é que se perdeu), o
  // handleSale acha a venda pela chave e devolve ela: "repetida", sem
  // gravar de novo. Com OUTROS itens (carrinho mudou depois da tentativa),
  // a venda offline entra como venda nova, com pendência para conferir.
  const req = {
    params: { id: ctx.companyId },
    body: corpoDaVenda(venda, { sellerId, saleDate: dataEmSaoPaulo(criadoEm) }),
    user: ctx.user,
    headers: { 'idempotency-key': venda.sale_id },
  };
  let res = respostaCapturada();
  const offline = {
    saleId: venda.sale_id,
    feitoEm: feitoEm.toISOString(),
    criadoEm: criadoEm.toISOString(),
    deviceId: ctx.aparelho.id,
    sessaoId,
    marcacoes: comMarcacao ? marcacoesDoAparelho(venda.itens, feitoEm) : null,
    crediarioSemCliente,
    // juros_pct do aparelho (2 = 2%) na taxa do ledger (fração). null = a da loja.
    jurosCrediario: venda.crediario && venda.crediario.juros_pct != null ? venda.crediario.juros_pct / 100 : null,
    antesDoCommit: async (client, sale) => {
      // A hora da venda também no pagamento e na baixa do estoque: caixa e
      // estoque contam a venda quando ela aconteceu, não quando chegou.
      await client.query('UPDATE sale_payments SET created_at = $2 WHERE sale_id = $1', [sale.id, offline.criadoEm]);
      await client.query(
        `UPDATE stock_movements SET created_at = $2, notes = 'Venda offline'
          WHERE reference_id = $1 AND reference_type = 'sale'`,
        [sale.id, offline.criadoEm]
      );
      pendencias.push(...pendenciasDeEstoque(offline.baixas));
      pendencias.push(...(offline.pendencias || []));
      pendencias.push(...await conferirCrediario(client, {
        companyId: ctx.companyId, sale, crediario: offline.crediario, criadoEm: offline.criadoEm,
      }));
      const divergente = conferirPagamento(venda.pagamentos, sale.total_amount);
      if (divergente) pendencias.push(divergente);
      await registrar(client, {
        status: pendencias.length ? 'pendente' : 'aplicada', server_id: sale.id, pendencias,
        feito_em: offline.feitoEm,
      });
    },
  };
  // Carregado aqui: routes/pdv.js puxa muita coisa e o teste unitário do
  // lote não precisa dele.
  const { handleSale } = require('../../routes/pdv');
  await handleSale(req, res, { offline });

  if (res.statusCode === 201 && res.corpo && res.corpo.idempotent_replay && res.corpo.sale) {
    const sale = res.corpo.sale;
    // A venda da chave veio da própria fila (reenvio com outro op_id): o
    // caminho de sempre do sale_id repetido (confere o conteúdo e devolve
    // as pendências guardadas).
    if (sale.sync_device_id) return { conflito: true, sale_id: venda.sale_id };
    // Veio da tentativa online. Pagamento diferente do que o aparelho
    // registrou: avisa para conferir (a venda online é a que vale).
    const divergente = conferirPagamento(venda.pagamentos, sale.total_amount);
    return divergente
      ? { status: 'pendente', server_id: sale.id, pendencias: [divergente], jaOnline: true }
      : { status: 'repetida', server_id: sale.id, pendencias: [], jaOnline: true };
  }
  if (res.statusCode === 409 && res.corpo && res.corpo.code === 'IDEMPOTENCY_KEY_REUSED') {
    pendencias.push({ tipo: 'VENDA_ONLINE_PARECIDA', sale_id: res.corpo.sale_id || null, sale_number: res.corpo.sale_number ?? null });
    req.headers = {};
    res = respostaCapturada();
    offline.erro = undefined;
    offline.baixas = [];
    offline.pendencias = [];
    offline.crediario = undefined;
    await handleSale(req, res, { offline });
  }

  if (res.statusCode === 201 && res.corpo && res.corpo.sale) {
    return { status: pendencias.length ? 'pendente' : 'aplicada', server_id: res.corpo.sale.id, pendencias };
  }
  const e = offline.erro;
  if (e && e.code === '23505') {
    // Só a chave primária de sales quer dizer "este sale_id já existe".
    // Outro índice único (numeração da venda, token, gatilhos) é falha do
    // servidor, não da venda: fica na fila e tenta de novo, nunca rejeitada.
    if (e.constraint === 'sales_pkey') return { conflito: true, sale_id: venda.sale_id };
    console.error('[sync/push] venda.criar: duplicidade fora do sale_id:', e.constraint || e.message);
    return { status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 30 } };
  }
  // Apagado no servidor entre a conferência e a gravação (FK, cliente 404,
  // funcionária 400): não é id errado, é corrida. Fica na fila; no reenvio a
  // conferência já vê o apagado e a venda entra com pendência.
  if (e && e.code === '23503') return { status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 5 } };
  if (res.statusCode === 404 || res.statusCode === 400) {
    // Só os ids que foram de fato para o handleSale (os já tratados como
    // apagados saíram como null): pendência antiga não pode virar adiar
    // eterno e travar a fila do aparelho.
    const sumiu = await conferirPessoas(ctx.companyId, { customer_id: venda.customer_id, employee_id: venda.employee_id });
    if (sumiu.length) return { status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 5 } };
  }
  if (res.statusCode >= 400 && res.statusCode < 500) {
    const c = res.corpo || {};
    return rejeitar(c.code || 'VENDA_RECUSADA', c.error || 'Venda recusada.');
  }
  // Dado que o banco recusa (classe 22 / 23): nunca vai passar, rejeitada.
  if (e && typeof e.code === 'string' && /^2[23]/.test(e.code)) {
    return rejeitar('DADO_INVALIDO', 'O banco recusou um dado da venda.', { pg: e.code });
  }
  // Qualquer outra falha é tratada como temporária: a venda fica na fila.
  if (e) console.error('[sync/push] venda.criar falhou:', e.message);
  return { status: 'adiar', erro: { code: 'TEMPORARIO', retry_after: 30 } };
}

module.exports = {
  aplicar, lerVenda, conferirPagamento, lerFeitoEm, horaDaVenda, dataEmSaoPaulo, marcacoesDoAparelho,
  corpoDaVenda, sessaoDoCaixa, pendenciasDeEstoque, umMesDepois, METODOS,
  // ap-13b: a mesma conferência de produto e de usuário no estoque/caixa offline.
  conferirProdutos, vendedorDaVenda,
};
