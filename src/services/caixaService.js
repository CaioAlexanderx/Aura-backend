// ============================================================
// AURA. — caixaService.js
// Lógica de negócio do módulo de Abertura/Fechamento de Caixa
//
// 07/05/2026:
// - abrir() aceita opcionalmente employeeId (responsavel operacional)
//   gravado em caixa_sessoes.opened_by_employee_id.
// - getStatus() prefere o nome do employee no header da sessao quando
//   houver vinculo; cai pro user.full_name caso contrario.
// - fechar() agora retorna metricas extras (sales_count,
//   new_customers_count, sessao_label, closed_at) usadas pelo PDF de
//   fechamento do aura-app.
//
// 08/05/2026 (hotfix):
// - abrir() agora valida employeeId contra a tabela employees antes do
//   INSERT. Previne FK violation caixa_sessoes_opened_by_employee_id_fkey
//   quando o front envia user.id (UUID auth) no lugar do employees.id.
//
// 09/05/2026 (CRITICAL FIX divergencia Davi 08/05):
// - calcularTotais agora EXCLUI transactions com idempotency_key começando
//   por 'pdv-sale-' ou 'pdv-troca-'. Antes, essas transactions (criadas
//   pelo proprio PDV em paralelo aos sale_payments) eram somadas em
//   total_outros, causando double-counting cada vez que uma venda
//   multi-payment gerava ambos os registros. total_outros agora reflete
//   apenas receitas verdadeiramente extras (income manual no Financeiro).
//
// 09/05/2026 (Opção A crediário):
// - calcularTotais também exclui 'pdv-credit-receivable-%'. Quando o
//   recebimento crediário é processado via /credit/customer/:cid/payment,
//   ele cria sale_payment + confirma a transaction A Receber. Sem o
//   filtro, o caixa contaria o valor 2× (uma via método, uma via outros).
//
// 13/06/2026 (contabilizar venda no crediário):
// - calcularTotais agora soma as VENDAS no crediário no bucket `fiado`.
//   A venda no crediário não gera sale_payments (vira "A Receber"), então
//   nunca aparecia no caixa. Lemos os débitos de venda
//   (customer_credit_transactions type='debit' com sale_id) na janela da
//   sessão. Entra no total_geral mas NÃO no dinheiro_esperado (não houve
//   entrada de caixa). Quando o cliente paga depois, o recebimento gera
//   sale_payments (dinheiro/pix) na sessão daquele dia — contabilizado lá,
//   sem dupla contagem (o débito fica preso à sessão da venda).
//
// 12/08/2026 (CRITICAL FIX fechamento × troca v2 — caso Davi 11/08):
// - calcularTotais agora EXCLUI os sale_payments NEGATIVOS de vendas
//   type='troca'. A trocaV2 grava uma row de -returnedValue (valor dos
//   itens devolvidos) para manter SUM(sale_payments) = faturamento líquido
//   em janelas longas (PR #55) — mas os paymentSplits da troca já são o
//   LÍQUIDO pago pelo cliente. Na visão POR SESSÃO, a row negativa
//   subtraía a devolução em dobro: fechamento da Villa Branca 11/08
//   imprimiu R$40 num dia com R$229,99 de entradas (pix -189,99 + pix
//   +100 + cartão 129,99); troca par-a-par na Matriz imprimiu -R$159,99.
//   O dinheiro do item devolvido entrou no caixa na sessão da VENDA
//   ORIGINAL — não sai do caixa de hoje, a menos que haja reembolso real.
// - Reembolso real ao cliente (troca_payouts) agora É descontado do
//   bucket do método (dinheiro/pix/estorno de cartão) — antes, devolver
//   dinheiro vivo ao cliente não reduzia o dinheiro_esperado.
//   'crediario_credito' não desconta (vira crédito na carteira do
//   cliente, nenhum dinheiro sai da gaveta).
// - calcularTotais e calcularMetricas agora ignoram vendas CANCELADAS
//   (sale_payments de venda cancelada contavam no fechamento).
// - calcularMetricas: sales_count filtrava status='active', mas vendas
//   usam 'completed'/'cancelled' — a contagem de vendas do PDF saía 0
//   desde sempre. Agora conta status <> 'cancelled'. Nova métrica
//   total_vendas (SUM sales.total_amount, fonte única de "vendas" —
//   ver fonte_unica_vendas_09mai2026) para o PDF separar "Vendas do
//   período" de "Entradas no caixa" (total_geral).
//
// 30/10/2026 (sangria e suprimento, migration 422):
// - caixa_movimentos: retirada (sangria) e reforço (suprimento) de dinheiro
//   da gaveta com o caixa aberto. Não são vendas: ficam fora de
//   totais.geral e só mexem no dinheiro esperado. getStatus devolve os dois
//   totais e dinheiro_em_caixa; fechar() desconta sangrias e soma
//   suprimentos no dinheiro_esperado e grava os totais no snapshot
//   (total_sangrias/total_suprimentos). Tudo defensivo à migration ausente
//   (42P01/42703, cache de módulo), como manda o CLAUDE.md.
//
// 17/11/2026 (B4b / p-62b, pedido separado de venda, migration 461):
// - O sinal do pedido do balcão entra no caixa da sessão, na forma em que foi
//   pago, e SAI do total_outros (lá ele contava como "outra entrada"):
//     dinheiro  movimento 'sinal_pedido' da sessão (sinalDoPedido.js grava,
//               com o caixa aberto) → soma em totais.dinheiro e, por isso,
//               no dinheiro esperado;
//     Pix / crédito / débito  a entrada "Sinal de pedido" (chave
//               pedido-sinal-<pedido>) com paid_at na janela da sessão, com
//               a forma lida de studio_payments → totais.pix /
//               cartao_credito / cartao_debito. Nenhum desses exige caixa.
//   A devolução do sinal em dinheiro (movimento 'devolucao_sinal', B6) sai de
//   totais.dinheiro, como o reembolso da troca. Pix e estorno do sinal não
//   passam pela gaveta (B6 só registra).
// - totais.geral continua a soma das formas: o sinal já estava nele (via
//   outros) e continua, agora na forma certa.
// - O detalhamento vai em `sinais_pedido` (status, fechamento, detalhe da
//   sessão) SÓ quando a sessão teve sinal ou devolução: a loja sem pedido
//   recebe exatamente a mesma resposta de antes, chave por chave.
// - removerMovimento só desfaz sangria e suprimento: o movimento do sinal é
//   o espelho de um lançamento do Financeiro e não se apaga pela gaveta.
//
// 19/12/2026 (ap-13b, caixa offline):
// - O INSERT da sessão (inserirSessao), a conferência do funcionário
//   (funcionarioDaLoja) e o INSERT da sangria/suprimento (inserirMovimento)
//   viraram funções, usadas pelo abrir/registrarMovimento online (mesmo SQL
//   de antes) e pelo caixa.abrir / caixa.sangria / caixa.suprimento do
//   /sync/push (services/sync/caixaOffline.js), que passam a hora real do
//   aparelho e a transação deles.
// ============================================================

const pool = require('../config/database');
const AppError = require('../errors/AppError');
const { rotuloDaVariante } = require('./nomeDaCor');
const valePresente = require('./valePresente');

const TIPOS_DE_MOVIMENTO = ['sangria', 'suprimento'];
const MOTIVO_MAX = 200;
const MOVIMENTO_MAXIMO = 1000000;

function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function brl(n) { return 'R$ ' + r2(n).toFixed(2).replace('.', ','); }

// ── Helpers ──────────────────────────────────────────────────────────────

async function assertCaixaEnabled(companyId) {
  const { rows } = await pool.query(
    `SELECT pdv_settings->>'caixa_enabled' AS caixa_enabled FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) throw new AppError('Empresa não encontrada', 404);
  if (rows[0].caixa_enabled !== 'true') {
    throw new AppError(
      'Módulo de caixa não está habilitado. Ative em Configurações > PDV.',
      403
    );
  }
}

/**
 * Retorna a sessão aberta de uma empresa, ou null se não houver.
 * Faz LEFT JOIN com employees pra resolver o nome do operador
 * preferindo o employee escolhido no fluxo, caindo pro user autenticado.
 */
async function getSessaoAberta(companyId) {
  const { rows } = await pool.query(
    `SELECT cs.*,
            COALESCE(e.name, u.full_name) AS operator_name,
            CASE WHEN cs.opened_by_employee_id IS NOT NULL THEN cs.opened_by_employee_id
                 ELSE cs.opened_by
            END AS operator_id
     FROM caixa_sessoes cs
     JOIN users u ON u.id = cs.opened_by
     LEFT JOIN employees e ON e.id = cs.opened_by_employee_id
     WHERE cs.company_id = $1 AND cs.status = 'aberta'
     LIMIT 1`,
    [companyId]
  );
  return rows[0] || null;
}

// ── Movimentações da sessão (30/10/2026, migration 422) ─────────────────
// null = ainda não sabemos se a migration 422 está no banco; false = não
// está (tabela/colunas ausentes), e as leituras seguem com zeros; true =
// está. O deploy roda a migration antes de subir o app, então o cache não
// precisa expirar.
let movimentosDisponiveis = null;

/** Só para testes. */
function _resetCache() { movimentosDisponiveis = null; chaveAusenteAte = 0; }

async function calcularMovimentos(sessaoId) {
  const zero = { sangrias: 0, suprimentos: 0 };
  if (movimentosDisponiveis === false) return zero;
  try {
    const { rows } = await pool.query(
      `SELECT tipo, COALESCE(SUM(valor), 0)::numeric(12,2) AS total
         FROM caixa_movimentos
        WHERE sessao_id = $1
        GROUP BY tipo`,
      [sessaoId]
    );
    movimentosDisponiveis = true;
    const out = { ...zero };
    for (const row of rows) {
      const v = parseFloat(row.total) || 0;
      if (row.tipo === 'sangria') out.sangrias = r2(v);
      else if (row.tipo === 'suprimento') out.suprimentos = r2(v);
    }
    return out;
  } catch (err) {
    if (err.code === '42P01') { movimentosDisponiveis = false; return zero; }
    throw err;
  }
}

/** Dinheiro que deve estar na gaveta agora: troco + vendas em dinheiro
 *  (já líquidas de reembolso) + suprimentos − sangrias. */
function dinheiroEmCaixa(trocoInicial, totais, mov) {
  return r2(parseFloat(trocoInicial) + totais.dinheiro + mov.suprimentos - mov.sangrias);
}

/** Roda a consulta com as colunas da 422; se o banco ainda não as tem
 *  (42703/42P01), roda de novo sem elas e lembra. */
async function tentarComMovimentos(run) {
  if (movimentosDisponiveis === false) return run(false);
  try {
    const r = await run(true);
    movimentosDisponiveis = true;
    return r;
  } catch (err) {
    if (err.code === '42703' || err.code === '42P01') {
      movimentosDisponiveis = false;
      return run(false);
    }
    throw err;
  }
}

async function listarMovimentosDaSessao(sessaoId) {
  if (movimentosDisponiveis === false) return [];
  try {
    const { rows } = await pool.query(
      `SELECT m.id, m.tipo, m.valor, m.motivo, m.created_at,
              COALESCE(u.full_name, '') AS created_by_name
         FROM caixa_movimentos m
         LEFT JOIN users u ON u.id = m.created_by
        WHERE m.sessao_id = $1
        ORDER BY m.created_at DESC, m.id DESC`,
      [sessaoId]
    );
    movimentosDisponiveis = true;
    return rows.map((m) => ({ ...m, valor: parseFloat(m.valor) }));
  } catch (err) {
    if (err.code === '42P01') { movimentosDisponiveis = false; return []; }
    throw err;
  }
}

async function calcularTotais(companyId, sessaoId, openedAt, closedAt) {
  const until = closedAt || new Date();

  // 12/08/2026: dois filtros novos na fonte principal:
  //   1) COALESCE(s.status,'completed') <> 'cancelled' — pagamento de venda
  //      cancelada não pode contar no caixa.
  //   2) NOT (sp.amount < 0 AND s.type = 'troca') — a row negativa de
  //      -returnedValue que a trocaV2 grava é um artefato contábil de
  //      "faturamento líquido" entre sessões (compensa o payment da venda
  //      ORIGINAL, registrado na sessão do dia da venda original). Na
  //      visão por sessão ela subtraía a devolução em dobro, porque os
  //      splits positivos da troca já são só o líquido pago hoje.
  //      Reembolso real ao cliente sai do caixa via troca_payouts (abaixo).
  const { rows: spRows } = await pool.query(
    `SELECT
       sp.method,
       COALESCE(SUM(sp.amount), 0)::numeric(12,2) AS total
     FROM sale_payments sp
     JOIN sales s ON s.id = sp.sale_id
     WHERE sp.company_id = $1
       AND COALESCE(s.status, 'completed') <> 'cancelled'
       AND NOT (sp.amount < 0 AND COALESCE(s.type, 'sale') = 'troca')
       AND (
         sp.sessao_id = $2
         OR (
           sp.sessao_id IS NULL
           AND s.created_at >= $3
           AND s.created_at < $4
         )
       )
     GROUP BY sp.method`,
    [companyId, sessaoId, openedAt, until]
  );

  // 09/05/2026 FIX: exclui transactions criadas pelo PDV (já contabilizadas
  // em sale_payments). O filtro NOT LIKE 'pdv-sale-%'/'pdv-troca-%'/'pdv-credit-receivable-%'
  // deixa total_outros refletir apenas receitas verdadeiramente extras
  // (income manual lançado no Financeiro fora do fluxo PDV).
  //
  // 09/05/2026 (Opção A crediário): adicionado pdv-credit-receivable-* ao
  // filtro. Quando uma transaction "Crediário - A Receber" é confirmada
  // pelo POST /credit/customer/:cid/payment, paralelamente é criado um
  // sale_payment apontando para a sale original com a sessao_id ativa.
  // Sem este filtro, o caixa fechado contaria o recebimento DUAS vezes
  // (uma via sale_payments por método, outra via total_outros).
  // 532: quanto das compras da sessao foi pago com vale-presente, na mesma ida.
  const temVale = await valePresente.disponivel(pool).catch(() => false);
  const { rows: txRows } = await pool.query(
    `SELECT COALESCE(SUM(amount), 0)::numeric(12,2) AS total,
            ${temVale ? valePresente.SQL_USADO_NO_CAIXA : '0'} AS vale_presente_usado,
            -- B4b: loja sem pedido do balcao nao faz consulta a mais.
            EXISTS (SELECT 1 FROM digital_orders d WHERE d.company_id = $1 AND d.origem = 'balcao') AS tem_pedido_do_balcao,
            -- 532: loja que nao vendeu vale-presente na sessao nao faz consulta a mais.
            EXISTS (SELECT 1 FROM transactions v WHERE v.company_id = $1
                     AND v.idempotency_key LIKE 'pdv-vale-presente-%'
                     AND v.paid_at >= $2 AND v.paid_at < $3) AS tem_vale_presente
     FROM transactions t
     WHERE company_id = $1
       AND type = 'income'
       AND status = 'confirmed'
       AND paid_at >= $2
       AND paid_at < $3
       AND (
         idempotency_key IS NULL
         OR (
           idempotency_key NOT LIKE 'pdv-sale-%'
           AND idempotency_key NOT LIKE 'pdv-troca-%'
           -- 532: o vale vendido entra na forma em que foi pago (abaixo).
           AND idempotency_key NOT LIKE 'pdv-vale-presente-%'
           AND idempotency_key NOT LIKE 'pdv-credit-receivable-%'
           -- B4b: so o sinal do pedido do BALCAO sai daqui (entra na forma,
           -- abaixo). O sinal do orcamento dos Personalizados usa a mesma
           -- chave (p-185) e nao tem movimento de caixa: continua em outras
           -- entradas, senao o sinal em dinheiro sumiria do fechamento.
           AND NOT (
             idempotency_key LIKE 'pedido-sinal-%'
             AND EXISTS (
               SELECT 1 FROM digital_orders o
                WHERE o.company_id = t.company_id
                  AND o.origem = 'balcao'
                  AND t.idempotency_key = 'pedido-sinal-' || o.id::text
             )
           )
         )
       )`,
    [companyId, openedAt, until]
  );

  // 13/06/2026: VENDA no crediário entra no fechamento como linha `fiado`.
  // A venda no crediário não gera sale_payments (vira "A Receber" pendente),
  // então lemos os débitos de venda do ledger de crédito
  // (customer_credit_transactions type='debit' com sale_id) na janela da
  // sessão. NÃO afeta o dinheiro_esperado (fechar() só usa totais.dinheiro).
  // Sem dupla contagem: quando o cliente paga depois, o recebimento gera
  // sale_payments (dinheiro/pix) na sessão daquele dia — o débito permanece
  // na sessão da venda. Defensivo a deploy parcial (42P01/42703).
  let fiadoVendas = 0;
  try {
    const { rows: fiadoRows } = await pool.query(
      `SELECT COALESCE(SUM(cct.amount), 0)::numeric(12,2) AS total
         FROM customer_credit_transactions cct
         JOIN sales s ON s.id = cct.sale_id
        WHERE cct.company_id = $1
          AND cct.type = 'debit'
          AND cct.sale_id IS NOT NULL
          -- INC-2026-11-17-03: credito da cliente usado na venda nao e fiado.
          AND cct.payment_method IS DISTINCT FROM 'credito_cliente'
          AND cct.created_at >= $2
          AND cct.created_at < $3
          AND COALESCE(s.status, 'active') <> 'cancelled'`,
      [companyId, openedAt, until]
    );
    fiadoVendas = parseFloat(fiadoRows[0]?.total || 0);
  } catch (err) {
    if (err.code !== '42P01' && err.code !== '42703') throw err;
    fiadoVendas = 0;
  }

  const totais = {
    pix:            0,
    cartao_debito:  0,
    cartao_credito: 0,
    dinheiro:       0,
    fiado:          fiadoVendas,
    outros:         parseFloat(txRows[0]?.total || 0),
  };

  // 532 (22/12/2026): vale-presente vendido. O dinheiro entrou hoje, entao soma
  // na forma em que foi pago (e no dinheiro esperado na gaveta), mas nao e
  // venda: total_vendas nao muda e o fechamento mostra a linha separada
  // "Vale-presente vendido".
  let valePresenteVendido = 0;
  if (txRows[0] && txRows[0].tem_vale_presente) {
    try {
      const { rows: vpRows } = await pool.query(
        `SELECT method, COALESCE(SUM(amount), 0)::numeric(12,2) AS total
           FROM vale_presente_pagamentos
          WHERE company_id = $1
            AND (sessao_id = $2
                 OR (sessao_id IS NULL AND created_at >= $3 AND created_at < $4))
          GROUP BY method`,
        [companyId, sessaoId, openedAt, until]
      );
      for (const row of vpRows) {
        spRows.push(row);
        valePresenteVendido += parseFloat(row.total) || 0;
      }
    } catch (err) {
      if (err.code !== '42P01' && err.code !== '42703') throw err;
    }
  }

  for (const row of spRows) {
    const val = parseFloat(row.total);
    switch (row.method) {
      case 'pix':                          totais.pix            += val; break;
      case 'dinheiro':                     totais.dinheiro       += val; break;
      case 'cartao_debito':
      case 'debito':                       totais.cartao_debito  += val; break;
      case 'cartao_credito':
      case 'credito':
      case 'cartao':                       totais.cartao_credito += val; break;
      case 'fiado':                        totais.fiado          += val; break;
      default:                             totais.outros         += val; break;
    }
  }

  // 12/08/2026: reembolsos REAIS ao cliente (troca_payouts) saem do caixa
  // da sessão — descontam o bucket do método. 'crediario_credito' fica de
  // fora: vira crédito na carteira (customer_credit_transactions), nenhum
  // dinheiro sai da gaveta. Defensivo a deploy parcial (42P01/42703),
  // mesmo padrão do bloco de fiado acima.
  let devolucoes = 0;
  try {
    const { rows: poRows } = await pool.query(
      `SELECT tp.method,
              COALESCE(SUM(tp.amount), 0)::numeric(12,2) AS total
         FROM troca_payouts tp
        WHERE tp.company_id = $1
          AND (
            tp.sessao_id = $2
            OR (
              tp.sessao_id IS NULL
              AND tp.created_at >= $3
              AND tp.created_at < $4
            )
          )
        GROUP BY tp.method`,
      [companyId, sessaoId, openedAt, until]
    );
    for (const row of poRows) {
      const val = parseFloat(row.total);
      if (!Number.isFinite(val) || val <= 0) continue;
      switch (row.method) {
        case 'dinheiro':        totais.dinheiro       -= val; devolucoes += val; break;
        case 'pix':             totais.pix            -= val; devolucoes += val; break;
        case 'cartao_estorno':
        case 'cartao_credito':
        case 'credito':
        case 'cartao':          totais.cartao_credito -= val; devolucoes += val; break;
        case 'cartao_debito':
        case 'debito':          totais.cartao_debito  -= val; devolucoes += val; break;
        case 'crediario_credito': break; // crédito na carteira — não sai do caixa
        default:                totais.outros         -= val; devolucoes += val; break;
      }
    }
  } catch (err) {
    if (err.code !== '42P01' && err.code !== '42703') throw err;
  }

  // 17/11/2026 (B4b): o sinal do pedido do balcão na forma em que foi pago, e
  // a devolução dele em dinheiro. null = a sessão não teve nenhum (a loja sem
  // pedido do balcão nem consulta).
  const sinais = txRows[0] && txRows[0].tem_pedido_do_balcao
    ? await calcularSinaisDoPedido(companyId, sessaoId, openedAt, until)
    : null;
  if (sinais) {
    totais.dinheiro       += sinais.dinheiro - sinais.devolvido_dinheiro;
    totais.pix            += sinais.pix - sinais.devolvido_pix;
    totais.cartao_credito += sinais.cartao_credito - sinais.devolvido_cartao_credito;
    totais.cartao_debito  += sinais.cartao_debito - sinais.devolvido_cartao_debito;
  }

  totais.geral = Object.values(totais).reduce((acc, v) => acc + v, 0);
  for (const k of Object.keys(totais)) {
    totais[k] = Math.round(totais[k] * 100) / 100;
  }
  // Informativo (NÃO entra em totais.geral nem é persistido em
  // caixa_fechamentos — a tabela é snapshot imutável de colunas fixas).
  totais.devolucoes = Math.round(devolucoes * 100) / 100;
  // B4b: informativo, JÁ SOMADO nas formas acima. Só aparece quando houve.
  if (sinais) totais.sinais_pedido = sinais;
  // 532: idem. So aparece quando houve.
  if (valePresenteVendido > 0) totais.vale_presente_vendido = r2(valePresenteVendido);
  // Informativo: nenhum dinheiro entrou por aqui (entrou quando o vale foi vendido).
  const valePresenteUsado = r2(txRows[0] && txRows[0].vale_presente_usado);
  if (valePresenteUsado > 0) totais.vale_presente_usado = valePresenteUsado;
  return totais;
}

/**
 * 17/11/2026 (B4b): sinais de pedido do balcão da sessão, por forma, e a
 * devolução de sinal em dinheiro. Devolve null quando não houve nenhum.
 *   dinheiro            movimentos 'sinal_pedido' da sessão
 *   devolvido_dinheiro  movimentos 'devolucao_sinal' da sessão (B6)
 *   devolvido_pix / devolvido_cartao_*  (decisão da Célia, 18/11) a devolução
 *                       do sinal em Pix ou por estorno no cartão abate a forma
 *                       usada nela, na sessão em que ela acontece: a saída
 *                       "Devolução de sinal" (pedido-devolucao-<pedido>) com
 *                       paid_at na janela, a forma em digital_orders.refund_kind
 *                       (o estorno vai ao cartão do sinal: débito ou crédito).
 *                       Pode deixar a forma negativa numa sessão posterior; a
 *                       sessão do sinal não muda. Dinheiro: pelo movimento.
 *   pix / cartao_*      entradas "Sinal de pedido" (pedido-sinal-<pedido>)
 *                       com paid_at na janela, forma de studio_payments.
 *                       O dinheiro fica de fora daqui: entra pelo movimento,
 *                       que é o que diz em que gaveta ele está.
 *   total               dinheiro + pix + cartões (o que entrou de sinal)
 * Defensivo a deploy parcial (42P01/42703): sem as tabelas, null.
 */
async function calcularSinaisDoPedido(companyId, sessaoId, openedAt, until) {
  const s = {
    dinheiro: 0, pix: 0, cartao_credito: 0, cartao_debito: 0, total: 0,
    devolvido_dinheiro: 0, devolvido_pix: 0, devolvido_cartao_credito: 0, devolvido_cartao_debito: 0,
  };
  let houve = false;
  try {
    if (movimentosDisponiveis !== false) {
      const { rows } = await pool.query(
        `SELECT tipo, COALESCE(SUM(valor), 0)::numeric(12,2) AS total
           FROM caixa_movimentos
          WHERE sessao_id = $1 AND tipo IN ('sinal_pedido', 'devolucao_sinal')
          GROUP BY tipo`,
        [sessaoId]
      );
      for (const row of rows) {
        const v = parseFloat(row.total) || 0;
        if (row.tipo === 'sinal_pedido') s.dinheiro = r2(v);
        else if (row.tipo === 'devolucao_sinal') s.devolvido_dinheiro = r2(v);
        houve = true;
      }
    }
  } catch (err) {
    if (err.code !== '42P01' && err.code !== '42703') throw err;
  }
  try {
    // O sinal e a devolucao numa ida so (cada linha diz o que e).
    const { rows } = await pool.query(
      `SELECT 'sinal' AS tipo,
              COALESCE(sp.forma, CASE sp.method WHEN 'pix' THEN 'pix' WHEN 'card' THEN 'cartao' WHEN 'cash' THEN 'dinheiro' END) AS forma,
              NULL::text AS forma_sinal,
              COALESCE(SUM(t.amount), 0)::numeric(12,2) AS total
         FROM transactions t
         JOIN digital_orders o
           ON t.idempotency_key = 'pedido-sinal-' || o.id::text
          AND o.company_id = t.company_id AND o.origem = 'balcao'
         JOIN LATERAL (
           SELECT forma, method FROM studio_payments p
            WHERE p.order_id = o.id AND p.company_id = o.company_id
              AND p.kind = 'deposit' AND p.status = 'paid' AND p.forma IS NOT NULL
            ORDER BY p.paid_at NULLS LAST LIMIT 1
         ) sp ON TRUE
        WHERE t.company_id = $1
          AND t.type = 'income'
          AND t.status = 'confirmed'
          AND t.idempotency_key LIKE 'pedido-sinal-%'
          AND t.paid_at >= $2
          AND t.paid_at < $3
        GROUP BY 1, 2, 3
       UNION ALL
       SELECT 'devolucao', to_jsonb(o)->>'refund_kind',
              (SELECT p.forma
                 FROM studio_payments p
                WHERE p.order_id = o.id AND p.kind = 'deposit' AND p.status = 'paid' AND p.forma IS NOT NULL
                ORDER BY p.paid_at NULLS LAST LIMIT 1),
              COALESCE(SUM(t.amount), 0)::numeric(12,2)
         FROM transactions t
         JOIN digital_orders o
           ON t.idempotency_key = 'pedido-devolucao-' || o.id::text
          AND o.company_id = t.company_id AND o.origem = 'balcao'
        WHERE t.company_id = $1
          AND t.type = 'expense'
          AND t.status = 'confirmed'
          AND t.idempotency_key LIKE 'pedido-devolucao-%'
          AND to_jsonb(o)->>'refund_kind' IN ('pix', 'estorno')
          AND t.paid_at >= $2
          AND t.paid_at < $3
        GROUP BY 1, 2, 3`,
      [companyId, openedAt, until]
    );
    for (const row of rows) {
      const v = r2(row.total);
      if (!(v > 0)) continue;
      if (row.tipo === 'sinal') {
        if (row.forma === 'pix') { s.pix = r2(s.pix + v); houve = true; }
        else if (row.forma === 'cartao') { s.cartao_credito = r2(s.cartao_credito + v); houve = true; }
        else if (row.forma === 'debito') { s.cartao_debito = r2(s.cartao_debito + v); houve = true; }
        // dinheiro: pelo movimento da sessão (acima).
        continue;
      }
      houve = true;
      if (row.forma === 'pix') s.devolvido_pix = r2(s.devolvido_pix + v);
      else if (row.forma_sinal === 'debito') s.devolvido_cartao_debito = r2(s.devolvido_cartao_debito + v);
      else s.devolvido_cartao_credito = r2(s.devolvido_cartao_credito + v);
    }
  } catch (err) {
    if (err.code !== '42P01' && err.code !== '42703') throw err;
  }
  if (!houve) return null;
  s.total = r2(s.dinheiro + s.pix + s.cartao_credito + s.cartao_debito);
  return s;
}

/**
 * Calcula metricas adicionais do dia (best-effort).
 * Retorna { sales_count, new_customers_count, total_vendas,
 * total_taxa_servico } com 0 em
 * caso de erro.
 *
 * total_vendas = SUM(sales.total_amount) da janela, status <> 'cancelled'
 * e type <> 'troca' — a fonte única de "vendas" (regime competência), o
 * MESMO número que a tela de Vendas mostra.
 *
 * 16/11/2026 (INC-2026-11-16-01, Look das Patroas): total_vendas e
 * sales_count somavam a venda type='troca' com o valor cheio da peça nova,
 * e a peça devolvida já tinha sido vendida antes. "Vendas do período" saía
 * maior que "Entradas no caixa" exatamente pelo valor devolvido (14/11:
 * 10.724,88 contra 10.584,98). A tela de Vendas, o Painel e o /pdv/summary
 * excluem troca desde 11/05; agora o fechamento também. A diferença que a
 * cliente paga na troca continua nas Entradas (é dinheiro que entrou). É deliberadamente DIFERENTE de totais.geral
 * (entradas no caixa por método): num dia com troca ou crediário os dois
 * divergem por design, e o PDF de fechamento mostra os dois com rótulos
 * distintos pra ninguém achar que "o caixa não bate".
 */
async function calcularMetricas(companyId, sessaoId, openedAt, closedAt) {
  const until = closedAt || new Date();
  const result = { sales_count: 0, new_customers_count: 0, total_vendas: 0, total_taxa_servico: 0 };

  try {
    // 12/08/2026: era COALESCE(s.status,'active') = 'active', mas vendas
    // usam 'completed'/'cancelled' — sales_count saía 0 em TODO fechamento.
    const { rows } = await pool.query(
      `SELECT COUNT(DISTINCT s.id)::int AS c
       FROM sales s
       JOIN sale_payments sp ON sp.sale_id = s.id
       WHERE s.company_id = $1
         AND (sp.sessao_id = $2
              OR (sp.sessao_id IS NULL
                  AND s.created_at >= $3 AND s.created_at < $4))
         AND COALESCE(s.status, 'completed') <> 'cancelled'
         AND COALESCE(s.type, 'sale') NOT IN ('troca', 'vale_presente')`,
      [companyId, sessaoId, openedAt, until]
    );
    result.sales_count = rows[0]?.c || 0;
    // 532: a compra paga inteira com vale-presente nao tem sale_payments.
    result.sales_count += await valePresente.comprasSoNoVale(pool, { companyId, de: openedAt, ate: until });
  } catch (err) {
    // tabela ausente ou schema diferente — segue silenciosamente
  }

  try {
    const { rows } = await pool.query(
      `SELECT COALESCE(SUM(s.total_amount), 0)::numeric(12,2) AS total
       FROM sales s
       WHERE s.company_id = $1
         AND s.created_at >= $2
         AND s.created_at < $3
         AND COALESCE(s.status, 'completed') <> 'cancelled'
         AND COALESCE(s.type, 'sale') NOT IN ('troca', 'vale_presente')`,
      [companyId, openedAt, until]
    );
    result.total_vendas = parseFloat(rows[0]?.total || 0);
  } catch (err) {
    // idem
  }

  // 16/12/2026 (Adegas e Bares, fase 0, item 1): o 10% da comanda já entra
  // na venda como uma linha sem produto, "Taxa de serviço (10%)"
  // (utils/comanda.ts do app). O fechamento só mostra quanto disso entrou no
  // período, na mesma janela e com as mesmas exclusões de total_vendas
  // (cancelada e troca fora). Já está DENTRO de total_vendas: é um detalhe
  // dele, não uma soma a mais. Sem campo novo, sem migration.
  try {
    const { rows } = await pool.query(
      // Apelido `taxa` (e não `si`): a consulta dos itens da troca é a que
      // usa `FROM sale_items si`, e o teste da sessão sem troca confere que
      // ela não roda.
      `SELECT COALESCE(SUM(taxa.total_price), 0)::numeric(12,2) AS total
       FROM sale_items taxa
       JOIN sales s ON s.id = taxa.sale_id
       WHERE s.company_id = $1
         AND s.created_at >= $2
         AND s.created_at < $3
         AND COALESCE(s.status, 'completed') <> 'cancelled'
         AND COALESCE(s.type, 'sale') NOT IN ('troca', 'vale_presente')
         AND taxa.product_id IS NULL
         AND taxa.product_name_snapshot ILIKE 'Taxa de serviço (%'`,
      [companyId, openedAt, until]
    );
    result.total_taxa_servico = parseFloat(rows[0]?.total || 0);
  } catch (err) {
    // idem
  }

  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS c
       FROM customers
       WHERE company_id = $1
         AND created_at >= $2
         AND created_at < $3`,
      [companyId, openedAt, until]
    );
    result.new_customers_count = rows[0]?.c || 0;
  } catch (err) {
    // idem
  }

  return result;
}

// ── Trocas e devoluções da sessão (16/11/2026) ────────────────────────────
// O fechamento mostra "Vendas do período" (sem troca, #1039) e "Entradas no
// caixa" (por forma de pagamento). Num dia com troca os dois diferem pela
// diferença paga e pelo que voltou ao cliente, e o papel não dizia por quê.
// Esta lista vai na resposta do fechar() para o relatório e a tela explicarem
// a conta. Não entra no snapshot caixa_fechamentos (sem migration).
//
// Troca da sessão = sale type='troca', não cancelada, com sale_payments OU
// troca_payouts desta sessão, gravados por esta empresa. A sale da troca pode
// estar no CNPJ da venda original (multi-CNPJ: trocaV2 grava a sale na
// empresa da venda de origem e os pagamentos na empresa do caixa), por isso o
// filtro de empresa fica no pagamento, não na sale. A troca par a par só tem
// a row negativa em sale_payments, e ela também leva o sessao_id.

const MOTIVO_TROCA_SEM_DADOS = new Set(['42P01', '42703']);

function trocasVazias() {
  return {
    trocas: [],
    trocas_resumo: {
      quantidade: 0,
      pecas_devolvidas: 0,
      pecas_levadas: 0,
      diferenca_recebida: 0,
      devolvido_cliente: 0,
    },
  };
}

function nomeDoItemLevado(row) {
  const nome = String(row.product_name || row.product_name_snapshot || 'Produto').trim() || 'Produto';
  let rotulo = row.variant_label ? String(row.variant_label).trim() : '';
  if (row.variant_id && Array.isArray(row.variant_attrs) && row.variant_attrs.length) {
    // O mesmo rótulo do cupom (print.js): nome da cor, não o sku_suffix.
    rotulo = rotuloDaVariante({
      color_name: row.variant_color_name,
      sku_suffix: row.variant_label,
      attributes: row.variant_attrs,
    }) || rotulo;
  }
  return rotulo ? `${nome} (${rotulo})` : nome;
}

function porMetodo(rows) {
  const metodos = rows
    .map((r) => ({ method: r.method, amount: r2(r.total) }))
    .filter((m) => m.amount > 0);
  return { total: r2(metodos.reduce((s, m) => s + m.amount, 0)), metodos };
}

async function listarTrocasDaSessao(companyId, sessaoId) {
  try {
    const { rows: trocaRows } = await pool.query(
      `WITH da_sessao AS (
         SELECT pay.sale_id AS id
           FROM sale_payments pay
          WHERE pay.sessao_id = $2 AND pay.company_id = $1
         UNION
         SELECT po.troca_sale_id AS id
           FROM troca_payouts po
          WHERE po.sessao_id = $2 AND po.company_id = $1
       )
       SELECT s.id, s.created_at
         FROM sales s
         JOIN da_sessao ds ON ds.id = s.id
        WHERE COALESCE(s.type, 'sale') = 'troca'
          AND COALESCE(s.status, 'completed') <> 'cancelled'
        ORDER BY s.created_at, s.id`,
      [companyId, sessaoId]
    );
    if (!trocaRows.length) return trocasVazias();

    const ids = trocaRows.map((t) => t.id);

    const { rows: devRows } = await pool.query(
      `SELECT tri.troca_sale_id,
              COALESCE(NULLIF(TRIM(tri.product_name_snapshot), ''), p.name, 'Produto') AS product_name_snapshot,
              tri.quantity, tri.unit_price
         FROM troca_returned_items tri
         LEFT JOIN products p ON p.id = tri.product_id
        WHERE tri.troca_sale_id = ANY($1::uuid[])
        ORDER BY tri.created_at, tri.id`,
      [ids]
    );

    // Mesmo nome do cupom da troca (print.js): products.name, senão o
    // snapshot; variante pelo rótulo com o nome da cor.
    const { rows: levRows } = await pool.query(
      `SELECT si.sale_id, si.variant_id, si.quantity, si.unit_price, si.total_price,
              si.product_name_snapshot,
              COALESCE(p.name, si.product_name_snapshot) AS product_name,
              pv.sku_suffix AS variant_label,
              pv.color_name AS variant_color_name,
              (SELECT json_agg(json_build_object('attribute', pvv.attribute_name, 'value', pvv.value)
                               ORDER BY pvv.attribute_name)
                 FROM product_variant_values pvv WHERE pvv.variant_id = pv.id) AS variant_attrs
         FROM sale_items si
         LEFT JOIN products p ON p.id = si.product_id
         LEFT JOIN product_variants pv ON pv.id = si.variant_id
        WHERE si.sale_id = ANY($1::uuid[])
        ORDER BY si.sale_id, si.id`,
      [ids]
    );

    // Só as rows POSITIVAS: a negativa (-valor devolvido) é o artefato
    // contábil da trocaV2, não dinheiro que entrou.
    const { rows: recRows } = await pool.query(
      `SELECT pay.sale_id, pay.method,
              COALESCE(SUM(pay.amount), 0)::numeric(12,2) AS total
         FROM sale_payments pay
        WHERE pay.sale_id = ANY($1::uuid[])
          AND pay.company_id = $2
          AND pay.amount > 0
        GROUP BY pay.sale_id, pay.method
        ORDER BY pay.sale_id, pay.method`,
      [ids, companyId]
    );

    const { rows: poRows } = await pool.query(
      `SELECT po.troca_sale_id, po.method,
              COALESCE(SUM(po.amount), 0)::numeric(12,2) AS total
         FROM troca_payouts po
        WHERE po.troca_sale_id = ANY($1::uuid[])
          AND po.company_id = $2
        GROUP BY po.troca_sale_id, po.method
        ORDER BY po.troca_sale_id, po.method`,
      [ids, companyId]
    );

    // 532: o que foi pago com vale-presente ou voltou para ele nao esta em
    // recebido nem em devolvido_cliente (nenhum dinheiro mexeu na gaveta).
    const noVale = await valePresente.valeNasTrocas(pool, ids);

    const resumo = trocasVazias().trocas_resumo;
    const trocas = trocaRows.map((t) => {
      const devolvidos = devRows
        .filter((r) => r.troca_sale_id === t.id)
        .map((r) => ({
          product_name_snapshot: r.product_name_snapshot,
          quantity: parseFloat(r.quantity) || 0,
          unit_price: r2(r.unit_price),
        }));
      const levados = levRows
        .filter((r) => r.sale_id === t.id)
        .map((r) => {
          const quantity = parseFloat(r.quantity) || 0;
          const unit_price = r2(r.unit_price);
          const total = r.total_price != null ? r2(r.total_price) : r2(quantity * unit_price);
          return { product_name: nomeDoItemLevado(r), quantity, unit_price, total_price: total };
        });
      const recebido = porMetodo(recRows.filter((r) => r.sale_id === t.id));
      const payouts = poRows.filter((r) => r.troca_sale_id === t.id);
      const devolvido_cliente = porMetodo(payouts.filter((r) => r.method !== 'crediario_credito'));
      const credito_carteira = porMetodo(payouts.filter((r) => r.method === 'crediario_credito')).total;

      resumo.quantidade += 1;
      resumo.pecas_devolvidas += devolvidos.reduce((s, d) => s + d.quantity * d.unit_price, 0);
      resumo.pecas_levadas += levados.reduce((s, l) => s + l.total_price, 0);
      resumo.diferenca_recebida += recebido.total;
      resumo.devolvido_cliente += devolvido_cliente.total;
      const vale = noVale.get(t.id) || {};
      for (const k of Object.keys(vale)) resumo[k] = (resumo[k] || 0) + vale[k];

      return {
        id: t.id,
        created_at: t.created_at,
        tipo: levados.length ? 'troca' : 'devolucao',
        devolvidos,
        levados,
        recebido,
        devolvido_cliente,
        credito_carteira,
        ...vale,
      };
    });

    for (const k of Object.keys(resumo)) if (k !== 'quantidade') resumo[k] = r2(resumo[k]);
    return { trocas, trocas_resumo: resumo };
  } catch (err) {
    // Deploy parcial (tabela/coluna da troca ausente): o fechamento sai como
    // antes, sem a lista. Qualquer outro erro também não derruba: a lista é
    // lida DEPOIS do COMMIT, e o fechamento já está gravado.
    if (!MOTIVO_TROCA_SEM_DADOS.has(err.code)) {
      console.error('[caixa] trocas da sessão:', err.message);
    }
    return trocasVazias();
  }
}

// ── Vendas com outra data (01/12/2026) ─────────────────────────────────────
// A venda lançada hoje com data anterior entra no caixa aberto (dinheiro de
// hoje) e, na DRE e em Vendas, no dia da venda. Os dois estão certos; o
// fechamento só passa a dizer quanto é, para a conta com a DRE bater. Nenhum
// total muda. Fora do snapshot, como as trocas.
//
// "Outra data" = due_date da receita da venda (a data que a DRE usa) diferente
// do dia em que ela foi lançada e do dia em que o caixa abriu (caixa aberto
// por mais de um dia). A receita ter nascido dentro da sessão e o
// teto em t.amount deixam de fora o recebimento de crediário de venda antiga,
// que também grava sale_payments na venda original.
async function listarVendasDeOutraData(companyId, sessaoId, openedAt, closedAt) {
  try {
    const { rows } = await pool.query(
      `SELECT v.dia, COUNT(*)::int AS quantidade, SUM(v.valor)::numeric(12,2) AS total
         FROM (
           SELECT to_char(t.due_date, 'YYYY-MM-DD') AS dia,
                  LEAST(SUM(sp.amount), t.amount) AS valor
             FROM sale_payments sp
             JOIN sales s ON s.id = sp.sale_id
             JOIN transactions t
               ON t.company_id = sp.company_id
              AND t.idempotency_key = 'pdv-sale-' || s.id::text
            WHERE sp.company_id = $1
              AND sp.sessao_id = $2
              AND COALESCE(s.status, 'completed') <> 'cancelled'
              AND COALESCE(s.type, 'sale') <> 'troca'
              AND t.type = 'income'
              AND t.status = 'confirmed'
              AND t.created_at >= $3::timestamptz
              AND t.created_at < $4::timestamptz
              AND t.due_date <> (t.created_at AT TIME ZONE 'America/Sao_Paulo')::date
              AND t.due_date <> ($3::timestamptz AT TIME ZONE 'America/Sao_Paulo')::date
            GROUP BY t.id, t.due_date, t.amount
         ) v
        WHERE v.valor > 0
        GROUP BY v.dia
        ORDER BY v.dia`,
      [companyId, sessaoId, openedAt, closedAt || new Date()]
    );
    return rows.map((r) => ({ data: r.dia, quantidade: r.quantidade, total: r2(r.total) }));
  } catch (err) {
    // Informativo: nunca derruba o fechamento já gravado nem o detalhe.
    console.error('[caixa] vendas de outra data:', err.message);
    return [];
  }
}

// ── Operações públicas ────────────────────────────────────────────────────

/**
 * Abre uma nova sessão de caixa para a empresa.
 * @param {string|null} employeeId Funcionario operacional responsavel.
 *                                  Quando informado, valida contra a tabela
 *                                  employees antes do INSERT para evitar FK
 *                                  violation quando o front envia user.id
 *                                  (UUID do auth) em vez do employees.id.
 */
async function abrir(companyId, userId, trocoInicial = 0, employeeId = null) {
  await assertCaixaEnabled(companyId);

  const existente = await getSessaoAberta(companyId);
  if (existente) {
    throw new AppError(
      `Já existe um caixa aberto desde ${new Date(existente.opened_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}. Feche-o antes de abrir um novo.`,
      409
    );
  }

  const validEmployeeId = await funcionarioDaLoja(pool, companyId, employeeId);
  return inserirSessao(pool, { companyId, userId, trocoInicial, employeeId: validEmployeeId });
}

/**
 * Guard: verifica se employeeId é realmente um registro em employees.
 * Previne FK violation quando UI manda user.id (UUID do auth) no lugar
 * do employees.id. Se não encontrar, devolve null e a sessão abre só com
 * opened_by (que já registra quem abriu via auth UUID).
 * ap-13b: também usado pelo caixa.abrir offline (conn = transação dele).
 */
async function funcionarioDaLoja(conn, companyId, employeeId) {
  if (!employeeId) return null;
  const { rows: empCheck } = await conn.query(
    'SELECT id FROM employees WHERE id = $1 AND company_id = $2',
    [employeeId, companyId]
  );
  return empCheck.length ? employeeId : null;
}

/**
 * INSERT da sessão. Online (abrir) grava com opened_at = NOW() (o SQL de
 * sempre); o caixa.abrir offline (ap-13b) passa openedAt = hora real em que
 * o aparelho abriu o caixa.
 */
async function inserirSessao(conn, { companyId, userId, trocoInicial, employeeId, openedAt = null }) {
  const { rows } = await conn.query(
    openedAt
      ? `INSERT INTO caixa_sessoes (company_id, opened_by, opened_by_employee_id, troco_inicial, opened_at)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`
      : `INSERT INTO caixa_sessoes (company_id, opened_by, opened_by_employee_id, troco_inicial)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    openedAt ? [companyId, userId, employeeId, trocoInicial, openedAt] : [companyId, userId, employeeId, trocoInicial]
  );

  return rows[0];
}

async function getStatus(companyId) {
  await assertCaixaEnabled(companyId);

  const sessao = await getSessaoAberta(companyId);
  if (!sessao) return { sessao_ativa: null };

  const totais = await calcularTotais(
    companyId,
    sessao.id,
    sessao.opened_at,
    null
  );
  const mov = await calcularMovimentos(sessao.id);

  return {
    sessao_ativa: {
      id:            sessao.id,
      opened_at:     sessao.opened_at,
      troco_inicial: parseFloat(sessao.troco_inicial),
      opened_by: {
        id:   sessao.operator_id,
        name: sessao.operator_name,
      },
      totais_ao_vivo: totais,
      // 30/10/2026 (422): o que saiu e entrou na gaveta fora das vendas, e
      // quanto deve estar nela agora.
      sangrias:         mov.sangrias,
      suprimentos:      mov.suprimentos,
      dinheiro_em_caixa: dinheiroEmCaixa(sessao.troco_inicial, totais, mov),
    },
  };
}

/**
 * Fecha a sessão aberta atual.
 * Retorna o snapshot enriquecido com:
 *   - sales_count, new_customers_count, total_vendas (metricas do dia)
 *   - total_devolucoes (reembolsos de troca que saíram do caixa)
 *   - sessao_label (#XXXXX baseado no UUID, util pra exibir/PDF)
 *   - closed_at (timestamp de fechamento)
 *   - trocas / trocas_resumo (16/11/2026): trocas e devoluções da sessão,
 *     vazio quando não houve. Fora do snapshot.
 *   - vendas_outras_datas (01/12/2026): o que entrou nesta sessão de vendas
 *     com outra data, por dia. Só informa, fora do snapshot.
 */
async function fechar(companyId, userId, dinheiroContado, observacao = null) {
  await assertCaixaEnabled(companyId);

  const sessao = await getSessaoAberta(companyId);
  if (!sessao) {
    throw new AppError('Nenhum caixa aberto para esta empresa.', 404);
  }

  const closedAt = new Date();
  const totais = await calcularTotais(
    companyId,
    sessao.id,
    sessao.opened_at,
    closedAt
  );

  // 30/10/2026 (422): sangrias saem e suprimentos entram no esperado.
  const mov = await calcularMovimentos(sessao.id);
  const dinheiroEsperado = dinheiroEmCaixa(sessao.troco_inicial, totais, mov);

  const client = await pool.connect();
  let snapshot;
  try {
    await client.query('BEGIN');

    await client.query(
      `UPDATE caixa_sessoes
       SET status = 'fechada', closed_at = $1, closed_by = $2
       WHERE id = $3`,
      [closedAt, userId, sessao.id]
    );

    // As colunas da 422 só entram quando a migration está no banco (a
    // tabela e as colunas chegam juntas). Dentro da transação não dá para
    // tentar e cair no fallback: um erro aborta a transação inteira.
    const comMovimentos = movimentosDisponiveis === true;
    const colunas = comMovimentos ? ', total_sangrias, total_suprimentos' : '';
    const valores = comMovimentos ? ', $12, $13' : '';
    const params = [
      sessao.id,
      dinheiroEsperado,
      dinheiroContado,
      totais.pix,
      totais.cartao_debito,
      totais.cartao_credito,
      totais.fiado,
      totais.dinheiro,
      totais.outros,
      totais.geral,
      observacao,
    ];
    if (comMovimentos) params.push(mov.sangrias, mov.suprimentos);

    const { rows } = await client.query(
      `INSERT INTO caixa_fechamentos (
         sessao_id,
         dinheiro_esperado, dinheiro_contado,
         total_pix, total_cartao_debito, total_cartao_credito,
         total_fiado, total_dinheiro, total_outros, total_geral,
         observacao${colunas}
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11${valores})
       RETURNING *, (dinheiro_contado - dinheiro_esperado) AS diferenca`,
      params
    );

    await client.query('COMMIT');
    snapshot = rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Metricas best-effort apos commit (nao impacta o snapshot)
  const metricas = await calcularMetricas(
    companyId,
    sessao.id,
    sessao.opened_at,
    closedAt
  );

  // 16/11/2026: as trocas e devoluções da sessão, para o relatório e a tela
  // explicarem a diferença entre Vendas e Entradas. Best-effort, como as
  // métricas: nunca derruba o fechamento já gravado.
  const { trocas, trocas_resumo } = await listarTrocasDaSessao(companyId, sessao.id);
  const vendas_outras_datas = await listarVendasDeOutraData(
    companyId, sessao.id, sessao.opened_at, closedAt
  );

  // Placar do dia no WhatsApp do dono (13/10/2026). Fire-and-forget: o
  // fechamento ja esta gravado e a resposta nao espera a fila. Desligado por
  // padrao; sem WhatsApp vira audit 'placar.sem_canal' e segue.
  try {
    require('./placarDoDia').dispararNoFechamento(companyId, { closedAt })
      .catch(() => {});
  } catch (_) { /* placar nunca derruba o fechamento */ }

  // sessao_label: '#' + 5 primeiros chars do UUID (estavel + curto)
  const sessao_label = '#' + String(sessao.id).replace(/-/g, '').slice(0, 5).toUpperCase();

  return {
    ...snapshot,
    closed_at: closedAt,
    sessao_label,
    sales_count: metricas.sales_count,
    new_customers_count: metricas.new_customers_count,
    total_vendas: metricas.total_vendas,
    total_taxa_servico: metricas.total_taxa_servico,
    total_devolucoes: totais.devolucoes,
    total_sangrias: mov.sangrias,
    total_suprimentos: mov.suprimentos,
    trocas,
    trocas_resumo,
    vendas_outras_datas,
    // B4b: só quando a sessão teve sinal de pedido (já somado nas formas).
    ...(totais.sinais_pedido ? { sinais_pedido: totais.sinais_pedido } : {}),
    ...(totais.vale_presente_vendido ? { vale_presente_vendido: totais.vale_presente_vendido } : {}),
    ...(totais.vale_presente_usado ? { vale_presente_usado: totais.vale_presente_usado } : {}),
  };
}

// ── Sangria e suprimento (30/10/2026, migration 422) ─────────────────────

/**
 * Registra uma retirada (sangria) ou um reforço (suprimento) na sessão
 * aberta. A sangria não pode passar do dinheiro que o sistema diz estar na
 * gaveta: acima disso é dedo errado ou venda que não foi lançada — e o
 * esperado do fechamento ficaria negativo.
 */
async function registrarMovimento(companyId, userId, { tipo, valor, motivo = null, chave = null }) {
  if (!TIPOS_DE_MOVIMENTO.includes(tipo)) {
    throw new AppError('tipo deve ser sangria ou suprimento', 400);
  }
  const v = r2(valor);
  if (typeof valor !== 'number' || !Number.isFinite(valor) || v <= 0 || v > MOVIMENTO_MAXIMO) {
    throw new AppError('valor deve ser um número maior que zero', 400);
  }
  if (motivo !== null && motivo !== undefined && typeof motivo !== 'string') {
    throw new AppError('motivo deve ser texto', 400);
  }
  const motivoLimpo = limparMotivo(motivo);

  await assertCaixaEnabled(companyId);
  // ap-36b: a mesma tentativa de novo (resposta perdida) devolve o que já
  // foi gravado, em qualquer sessão, sem conferir o caixa outra vez.
  if (chave) {
    const repetido = await movimentoDaChave(pool, companyId, chave);
    if (repetido) return respostaDoRepetido(companyId, repetido, { tipo, valor: v });
  }
  const sessao = await getSessaoAberta(companyId);
  if (!sessao) throw new AppError('Nenhum caixa aberto para esta empresa.', 404);

  const totais = await calcularTotais(companyId, sessao.id, sessao.opened_at, null);
  const antes = await calcularMovimentos(sessao.id);
  if (movimentosDisponiveis === false) {
    throw new AppError('Retiradas do caixa ainda não estão disponíveis neste ambiente.', 422);
  }
  const emCaixa = dinheiroEmCaixa(sessao.troco_inicial, totais, antes);
  if (tipo === 'sangria' && v > emCaixa + 0.004) {
    throw new AppError(
      `O caixa tem ${brl(emCaixa)} em dinheiro; não dá para retirar ${brl(v)}.`,
      422
    );
  }

  let movimento;
  try {
    movimento = await inserirMovimento(pool, {
      companyId, sessaoId: sessao.id, tipo, valor: v, motivo: motivoLimpo || null, userId, chave,
    });
  } catch (e) {
    // A mesma chave entrou ao mesmo tempo (fila e online): vale a primeira.
    if (e.code !== '23505' || !chave) throw e;
    const repetido = await movimentoDaChave(pool, companyId, chave);
    if (!repetido) throw e;
    return respostaDoRepetido(companyId, repetido, { tipo, valor: v });
  }

  const depois = {
    sangrias:    r2(antes.sangrias + (tipo === 'sangria' ? v : 0)),
    suprimentos: r2(antes.suprimentos + (tipo === 'suprimento' ? v : 0)),
  };
  return {
    movimento,
    sangrias:          depois.sangrias,
    suprimentos:       depois.suprimentos,
    dinheiro_em_caixa: dinheiroEmCaixa(sessao.troco_inicial, totais, depois),
  };
}

/** Motivo da movimentação: espaços juntados, até MOTIVO_MAX caracteres. */
function limparMotivo(motivo) {
  return motivo ? String(motivo).replace(/\s+/g, ' ').trim().slice(0, MOTIVO_MAX) : null;
}

/**
 * INSERT da sangria/suprimento. Online grava com created_at = NOW() (o SQL
 * de sempre); a sangria/suprimento offline (ap-13b) passa createdAt = hora
 * real no aparelho.
 */
async function inserirMovimento(conn, { companyId, sessaoId, tipo, valor, motivo, userId, createdAt = null, chave = null }) {
  // ap-36b: com chave (e a 533 no banco), a coluna chave vai junto.
  const comChave = !!chave && !semColunaChave();
  const cols = ['company_id', 'sessao_id', 'tipo', 'valor', 'motivo', 'created_by'];
  const params = [companyId, sessaoId, tipo, valor, motivo, userId];
  if (createdAt) { cols.push('created_at'); params.push(createdAt); }
  if (comChave) { cols.push('chave'); params.push(chave); }
  const sql = `INSERT INTO caixa_movimentos (${cols.join(', ')})
     VALUES (${params.map((_, i) => '$' + (i + 1)).join(', ')})
     RETURNING id, tipo, valor, motivo, created_at`;
  if (comChave && conn.query === pool.query) {
    // Fora de transação dá para tentar de novo sem a coluna.
    try {
      const { rows } = await conn.query(sql, params);
      chaveAusenteAte = 0;
      return { ...rows[0], valor: parseFloat(rows[0].valor) };
    } catch (e) {
      if (e.code !== '42703') throw e;
      chaveAusenteAte = Date.now() + 60000;
      return inserirMovimento(conn, { companyId, sessaoId, tipo, valor, motivo, userId, createdAt, chave: null });
    }
  }
  const { rows } = await conn.query(sql, params);
  return { ...rows[0], valor: parseFloat(rows[0].valor) };
}

// ── Chave de repetição (ap-36b, migration 533) ──────────────────────────
// Coluna chave ausente (42703, a 533 ainda não rodou): por 1 minuto as
// buscas devolvem nada e o INSERT vai sem ela; depois confere de novo.
let chaveAusenteAte = 0;
function semColunaChave() { return Date.now() < chaveAusenteAte; }

/** Chave aceita: UUID (a do app). Outra coisa vira null (sem proteção, como antes). */
function lerChave(v) {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())
    ? v.trim().toLowerCase() : null;
}

/** Movimento já gravado com esta chave nesta empresa, ou null. */
async function movimentoDaChave(conn, companyId, chave) {
  if (!chave || semColunaChave()) return null;
  try {
    const { rows } = await conn.query(
      `SELECT id, sessao_id, tipo, valor, motivo, created_at
         FROM caixa_movimentos WHERE company_id = $1 AND chave = $2 LIMIT 1`,
      [companyId, chave]
    );
    chaveAusenteAte = 0;
    return rows[0] ? { ...rows[0], valor: parseFloat(rows[0].valor) } : null;
  } catch (e) {
    if (e.code === '42703' || e.code === '42P01') {
      // Dentro de transação o erro aborta tudo: só lembra fora dela.
      if (conn.query === pool.query) { chaveAusenteAte = Date.now() + 60000; return null; }
    }
    throw e;
  }
}

/** A resposta do POST para a tentativa repetida: o movimento de antes e os totais de agora. */
async function respostaDoRepetido(companyId, repetido, pedido = null) {
  // A chave já registrou OUTRA movimentação (tipo ou valor diferente): não
  // é a mesma tentativa, e devolver a antiga esconderia esta.
  if (pedido && (repetido.tipo !== pedido.tipo || Math.abs(r2(repetido.valor) - r2(pedido.valor)) > 0.004)) {
    throw new AppError('Esta chave já registrou outra movimentação. Tente de novo.', 409, { code: 'IDEMPOTENCY_KEY_REUSED' });
  }
  const { sessao_id: _s, ...movimento } = repetido;
  const sessao = await getSessaoAberta(companyId);
  if (!sessao) return { movimento, idempotent_replay: true, sangrias: 0, suprimentos: 0, dinheiro_em_caixa: 0 };
  const totais = await calcularTotais(companyId, sessao.id, sessao.opened_at, null);
  const mov = await calcularMovimentos(sessao.id);
  return {
    movimento, idempotent_replay: true,
    sangrias: mov.sangrias, suprimentos: mov.suprimentos,
    dinheiro_em_caixa: dinheiroEmCaixa(sessao.troco_inicial, totais, mov),
  };
}

/** As movimentações da sessão aberta (vazio sem caixa aberto). */
async function listarMovimentos(companyId) {
  await assertCaixaEnabled(companyId);
  const sessao = await getSessaoAberta(companyId);
  if (!sessao) return { sessao_id: null, movimentos: [], sangrias: 0, suprimentos: 0, dinheiro_em_caixa: 0 };
  const totais = await calcularTotais(companyId, sessao.id, sessao.opened_at, null);
  const mov = await calcularMovimentos(sessao.id);
  const movimentos = await listarMovimentosDaSessao(sessao.id);
  return {
    sessao_id:         sessao.id,
    movimentos,
    sangrias:          mov.sangrias,
    suprimentos:       mov.suprimentos,
    dinheiro_em_caixa: dinheiroEmCaixa(sessao.troco_inicial, totais, mov),
  };
}

/** Desfaz uma movimentação lançada errada — só enquanto a sessão dela
 *  está aberta (o fechamento congela o snapshot). */
async function removerMovimento(companyId, movimentoId) {
  await assertCaixaEnabled(companyId);
  const sessao = await getSessaoAberta(companyId);
  if (!sessao) throw new AppError('Nenhum caixa aberto para esta empresa.', 404);
  let rowCount = 0;
  try {
    const r = await pool.query(
      // B4b: só sangria e suprimento. O sinal do pedido e a devolução dele
      // espelham um lançamento do Financeiro: desfazer é pelo pedido.
      `DELETE FROM caixa_movimentos WHERE id = $1 AND company_id = $2 AND sessao_id = $3
          AND tipo IN ('sangria', 'suprimento')`,
      [movimentoId, companyId, sessao.id]
    );
    rowCount = r.rowCount;
  } catch (err) {
    if (err.code === '42P01' || err.code === '22P02') rowCount = 0;
    else throw err;
  }
  if (!rowCount) throw new AppError('Movimentação não encontrada nesta sessão.', 404);
  return listarMovimentos(companyId);
}

// LEITURA SEM GATE (07/10/2026): historico e detalhe mostram o que ja foi
// fechado mesmo com caixa_enabled desligado. A loja que desligou a chave
// depois de fechar caixas levava 403 aqui, e a aba "Fechamentos de caixa"
// — que consulta cada empresa do grupo — virava erro por inteiro. O gate
// continua em abrir, status e fechar.
async function getHistorico(companyId, { limit = 20, offset = 0, de, ate } = {}) {

  const params = [companyId, limit, offset];
  const dateFilter = [];

  if (de) {
    params.push(de);
    dateFilter.push(`cs.opened_at >= $${params.length}`);
  }
  if (ate) {
    params.push(ate);
    dateFilter.push(`cs.opened_at < $${params.length}`);
  }

  const where = dateFilter.length
    ? `AND ${dateFilter.join(' AND ')}`
    : '';

  // 30/10/2026 (422): os totais de sangria/suprimento do snapshot, quando
  // o banco já os tem.
  const { rows } = await tentarComMovimentos((com) => pool.query(
    `SELECT
       cs.id,
       cs.opened_at,
       cs.closed_at,
       cs.troco_inicial,
       cs.status,
       cs.observacao AS obs_sessao,
       COALESCE(e.name, u_open.full_name) AS opened_by_name,
       u_close.full_name AS closed_by_name,
       cf.dinheiro_esperado,
       cf.dinheiro_contado,
       cf.diferenca,
       cf.total_pix,
       cf.total_cartao_debito,
       cf.total_cartao_credito,
       cf.total_fiado,
       cf.total_dinheiro,
       cf.total_outros,
       cf.total_geral,
       cf.observacao AS obs_fechamento${com ? ',\n       cf.total_sangrias,\n       cf.total_suprimentos' : ''}
     FROM caixa_sessoes cs
     JOIN users u_open  ON u_open.id  = cs.opened_by
     LEFT JOIN users u_close ON u_close.id = cs.closed_by
     LEFT JOIN employees e ON e.id = cs.opened_by_employee_id
     LEFT JOIN caixa_fechamentos cf ON cf.sessao_id = cs.id
     WHERE cs.company_id = $1
       AND cs.status = 'fechada'
       ${where}
     ORDER BY cs.opened_at DESC
     LIMIT $2 OFFSET $3`,
    params
  ));

  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*)::int AS total
     FROM caixa_sessoes
     WHERE company_id = $1 AND status = 'fechada'`,
    [companyId]
  );

  return { sessoes: rows, total: countRows[0].total };
}

async function getSessao(companyId, sessaoId) {
  const { rows } = await tentarComMovimentos((com) => pool.query(
    `SELECT
       cs.*,
       COALESCE(e.name, u_open.full_name) AS opened_by_name,
       u_close.full_name AS closed_by_name,
       cf.dinheiro_esperado,
       cf.dinheiro_contado,
       cf.diferenca,
       cf.total_pix,
       cf.total_cartao_debito,
       cf.total_cartao_credito,
       cf.total_fiado,
       cf.total_dinheiro,
       cf.total_outros,
       cf.total_geral,
       cf.observacao AS obs_fechamento${com ? ',\n       cf.total_sangrias,\n       cf.total_suprimentos' : ''}
     FROM caixa_sessoes cs
     JOIN users u_open  ON u_open.id  = cs.opened_by
     LEFT JOIN users u_close ON u_close.id = cs.closed_by
     LEFT JOIN employees e ON e.id = cs.opened_by_employee_id
     LEFT JOIN caixa_fechamentos cf ON cf.sessao_id = cs.id
     WHERE cs.id = $1 AND cs.company_id = $2`,
    [sessaoId, companyId]
  ));

  if (!rows.length) throw new AppError('Sessão não encontrada', 404);
  // 30/10/2026 (422): as movimentações da sessão, para o detalhe e o PDF.
  const movimentos = await listarMovimentosDaSessao(rows[0].id);
  const relatorio = await relatorioDaSessaoFechada(companyId, rows[0]);
  return { ...rows[0], movimentos, ...relatorio };
}

/**
 * 23/11/2026 (reimpressão do fechamento, pedido do Caio): os campos do
 * relatório que o /fechar devolve e que não ficam no snapshot
 * caixa_fechamentos (métricas, devoluções, trocas). Recalculados com as
 * MESMAS funções e a MESMA janela (abertura → fechamento), para o
 * relatório reimpresso sair igual ao do dia. Só para sessão fechada;
 * best-effort como no fechar(): nunca derruba o detalhe. Se uma venda da
 * janela foi cancelada depois, o número acompanha (é a mesma conta de hoje).
 */
async function relatorioDaSessaoFechada(companyId, sessao) {
  if (!sessao || sessao.status !== 'fechada' || !sessao.closed_at) return {};
  const sessao_label = '#' + String(sessao.id).replace(/-/g, '').slice(0, 5).toUpperCase();
  const [metricas, trocas, totais, vendasOutrasDatas] = await Promise.all([
    calcularMetricas(companyId, sessao.id, sessao.opened_at, sessao.closed_at),
    listarTrocasDaSessao(companyId, sessao.id),
    calcularTotais(companyId, sessao.id, sessao.opened_at, sessao.closed_at)
      .catch(() => null),
    listarVendasDeOutraData(companyId, sessao.id, sessao.opened_at, sessao.closed_at),
  ]);
  const out = {
    sessao_label,
    sales_count: metricas.sales_count,
    new_customers_count: metricas.new_customers_count,
    total_vendas: metricas.total_vendas,
    total_taxa_servico: metricas.total_taxa_servico,
    trocas: trocas.trocas,
    trocas_resumo: trocas.trocas_resumo,
    vendas_outras_datas: vendasOutrasDatas,
  };
  if (totais && totais.devolucoes != null) out.total_devolucoes = totais.devolucoes;
  // B4b: os sinais de pedido da sessão (já somados nas formas do snapshot).
  // Só aparece quando houve: a sessão sem pedido responde como antes.
  if (totais && totais.sinais_pedido) out.sinais_pedido = totais.sinais_pedido;
  if (totais && totais.vale_presente_vendido) out.vale_presente_vendido = totais.vale_presente_vendido;
  if (totais && totais.vale_presente_usado) out.vale_presente_usado = totais.vale_presente_usado;
  return out;
}

module.exports = {
  abrir, getStatus, fechar, getHistorico, getSessao,
  registrarMovimento, listarMovimentos, removerMovimento,
  // ap-13b (caixa offline): as mesmas peças do abrir e da movimentação online.
  funcionarioDaLoja, inserirSessao, inserirMovimento, limparMotivo, lerChave, movimentoDaChave,
  calcularMovimentos, dinheiroEmCaixa, TIPOS_DE_MOVIMENTO, MOVIMENTO_MAXIMO,
  _resetCache,
  // Só para testes: os totais de uma sessão sem a trava da chave do caixa.
  _calcularTotais: calcularTotais,
};
