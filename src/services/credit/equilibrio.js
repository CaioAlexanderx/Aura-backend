// ============================================================
// AURA. -- Crediario: a REGRA UNICA entre o razao e as parcelas (06/12/2026)
//
// O crediario guarda a divida em dois lugares:
//   - o RAZAO (customer_credit_transactions, saldo pela view
//     customer_credit_balances): QUANTO a cliente deve;
//   - as PARCELAS (credit_installments): COMO ela vai pagar.
//
// Ate aqui cada caminho de escrita mexia nos dois por conta propria, cada um
// com a sua regra (por venda, por carne, por lancamento). Quando o vinculo se
// perdia -- renegociar, juntar, unificar trocam as parcelas por outras sem o
// sale_id/transaction_id de origem --, um lado andava e o outro ficava. O
// caso que disparou este arquivo: a ficha dizia "Falta pagar" um valor e as
// parcelas abertas somavam bem menos.
//
// A REGRA
//   O razao e a verdade de quanto a cliente deve. Por cliente:
//     devido      = max(0, saldo do razao)
//     abertas     = soma do que falta nas parcelas pending/overdue
//     SOBRA       = max(0, abertas - devido)   parcela cobrando mais que a divida
//     SEM PARCELA = max(0, devido - abertas)   divida sem data para pagar
//   Nenhuma escrita pode AUMENTAR a sobra. E nenhuma escrita pode aumentar o
//   "sem parcela", a nao ser as duas que existem para isso: vender fiado sem
//   parcela e desfazer um recebimento que nunca tinha tocado em parcela.
//
// A regra e sobre a VARIACAO, de proposito: a divergencia que ja existe num
// cliente nao e "consertada" de carona na proxima venda ou no proximo
// recebimento (decisao do Caio, 18/10/2026: nada de mexer nas parcelas dos
// clientes sem a lojista pedir). O que ja diverge e medido, mostrado na ficha
// (`conferir`, abaixo) e acertado pela lojista com um toque (`acertar`).
//
// COMO OS CAMINHOS USAM
//   const antes = await medir(client, companyId, customerId);
//   ... o caminho grava razao e parcelas como sempre ...
//   await manter(client, { companyId, customerId, caminho, antes, ... });
// `manter` mede de novo e, se a sobra cresceu, tira a diferenca das parcelas
// (encolher) ou cobre com o credito que entrou (cobrir), conforme o caminho.
// E a ultima linha de defesa: o caminho continua fazendo o trabalho fino
// (qual carne, qual parcela) e o `manter` so pega o que escapou.
//
// Tudo roda DENTRO da transacao de quem chamou.
// ============================================================
'use strict';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.005;
/** Diferenca que conta: a partir de dois centavos. Um centavo e arredondamento de parcela. */
const TOLERANCIA = 0.015;
const ABERTAS = ['pending', 'overdue'];

const MEDIR_SQL = `
  SELECT COALESCE((SELECT balance FROM customer_credit_balances
                    WHERE company_id = $1 AND customer_id = $2), 0) AS saldo,
         COALESCE((SELECT SUM(GREATEST(amount_due - COALESCE(covered_amount, 0), 0))
                     FROM credit_installments
                    WHERE company_id = $1 AND customer_id = $2
                      AND status IN ('pending', 'overdue')), 0) AS abertas`;

// ------------------------------------------------------------
// AS DUAS TRAVAS (decisao do Caio, 06/12/2026: "nao podemos permitir que
// esses valores fiquem soltos, precisamos travar; senao vira bola de neve").
//
//   CREDIARIO_DIVERGENCIA     a escrita que esta rodando deixaria as parcelas
//                             diferentes do que o cliente deve e o `manter`
//                             nao conseguiu corrigir: nada e gravado (quem
//                             chamou faz ROLLBACK da transacao inteira).
//   CREDIARIO_CONFERIR_ANTES  a ficha JA esta divergente: enquanto a lojista
//                             nao acertar a conta, nao entra venda nova no
//                             crediario, lancamento, renegociacao, unificacao
//                             nem juncao de carnes para esse cliente. Receber,
//                             devolver, trocar e o proprio acerto nunca travam.
//
// So divergencia por DEFEITO trava. Fiado (divida sem data, por desenho) nunca.
// ------------------------------------------------------------
const CLASSES_DE_DEFEITO = ['parcelas_a_mais', 'parcelas_a_menos', 'credito'];
const COD_DIVERGENCIA = 'CREDIARIO_DIVERGENCIA';
const COD_CONFERIR_ANTES = 'CREDIARIO_CONFERIR_ANTES';

function erroDaTrava(code, message, conferencia) {
  const e = new Error(message);
  e.status = 409;
  e.statusCode = 409;
  e.code = code;
  e.isCrediarioTrava = true;
  e.extra = conferencia ? { conferencia } : {};
  e.body = { error: message, code, ...e.extra };
  return e;
}

/**
 * Quem pode acertar a conta de um cliente: dono e gerente (decisao do Caio,
 * 06/12/2026). `req.companyRole` vem do requireCompanyAccess: 'owner' para o
 * dono, 'admin' para a equipe Aura, ou o role_label do membro ('Gerente',
 * 'Caixa', 'Vendedor', 'Colaborador').
 */
//
// "Gerente" no produto nao e so o rotulo: a tela de Equipe deixa a lojista
// escolher o rotulo ("Gerente", "Colaborador"...) e as permissoes em separado,
// e ha gerente de verdade cadastrada como "Colaborador". O modelo Gerente da
// Equipe e "acesso amplo": o que o separa de Caixa e Vendedor e ter o
// Financeiro. O criterio, entao:
//   - dono (inclusive o dono do grupo, que e owner de cada loja) e equipe Aura;
//   - rotulo "Gerente";
//   - membro com as permissoes `financeiro` E `clientes` ligadas (quem ja mexe
//     no dinheiro e na ficha do cliente).
// Permissao ausente (NULL) NAO conta: precisa estar ligada de proposito.
function papelPodeAcertar(papel, permissions) {
  const p = String(papel || '').trim().toLowerCase();
  if (p === 'owner' || p === 'admin' || p === 'gerente') return true;
  const perms = permissions && typeof permissions === 'object' ? permissions : null;
  return !!(perms && perms.financeiro === true && perms.clientes === true);
}

async function podeAcertar(req, q) {
  if (!req) return false;
  if (req.user && req.user.role === 'admin') return true;
  if (papelPodeAcertar(req.companyRole, null)) return true;
  const companyId = req.params && req.params.id;
  const userId = req.user && req.user.id;
  if (!q || !companyId || !userId) return false;
  try {
    const { rows } = await q.query(
      `SELECT permissions FROM company_members
        WHERE company_id = $1 AND user_id = $2 AND status = 'active' AND is_active = true
        LIMIT 1`,
      [companyId, userId]
    );
    return papelPodeAcertar(req.companyRole, rows && rows[0] && rows[0].permissions);
  } catch (_) {
    return false;
  }
}

/** Para o catch das rotas: responde o 409 da trava; false se o erro e outro. */
function responderTrava(res, err) {
  if (!err || !err.isCrediarioTrava) return false;
  res.status(409).json(err.body);
  return true;
}

/**
 * Trava da ficha divergente. `acao` completa a frase para a lojista
 * ("vender no crediario", "renegociar"...). Devolve a conferencia quando passa.
 */
async function exigirConferida(q, companyId, customerId, acao = 'continuar') {
  if (!companyId || !customerId) return null;
  const c = await conferir(q, companyId, customerId);
  if (CLASSES_DE_DEFEITO.includes(c.classe)) {
    throw erroDaTrava(
      COD_CONFERIR_ANTES,
      'As parcelas deste cliente não fecham com o que falta pagar. Acerte a conta na ficha dele antes de ' + acao + '.',
      c
    );
  }
  return c;
}

/** Conta pura: do saldo e das parcelas abertas para a sobra e o sem parcela. */
function situacao(saldo, abertas) {
  const s = round2(saldo);
  const a = round2(abertas);
  const devido = Math.max(0, s);
  return {
    saldo: s,
    abertas: a,
    devido,
    sobra: round2(Math.max(0, a - devido)),
    semParcela: round2(Math.max(0, devido - a)),
  };
}

/**
 * A trava por cliente do crediario (a mesma da renegociacao, da juncao, da
 * unificacao, da devolucao e do cancelamento de venda). Quem mede, grava e
 * chama `manter` pega a trava ANTES de medir: duas escritas do mesmo cliente
 * ao mesmo tempo nao leem a mesma foto de "antes".
 */
async function travar(client, companyId, customerId) {
  if (!companyId || !customerId) return;
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [companyId + ':' + customerId]);
}

/** O carne onde uma parcela nova pode nascer: o proprio, se aberto; o que o absorveu, se juntado. */
async function contaViva(client, companyId, accountId) {
  if (!accountId) return null;
  const { rows } = await client.query(
    `SELECT CASE WHEN a.status = 'open' THEN a.id
                 ELSE (to_jsonb(a) ->> 'merged_into_account_id')::uuid END AS id
       FROM credit_accounts a WHERE a.id = $1 AND a.company_id = $2`,
    [accountId, companyId]
  );
  return (rows && rows[0] && rows[0].id) || null;
}

/** Uma ida ao banco: saldo do razao e parcelas abertas do cliente. */
async function medir(q, companyId, customerId) {
  const res = await q.query(MEDIR_SQL, [companyId, customerId]);
  const r = (res && res.rows && res.rows[0]) || {};
  return situacao(parseFloat(r.saldo) || 0, parseFloat(r.abertas) || 0);
}

// ------------------------------------------------------------
// encolher: tira `amount` das parcelas ABERTAS, da ultima para a primeira.
//
// E o que acontece quando uma divida sai do razao (venda cancelada, devolucao,
// lancamento excluido): o cronograma perde o mesmo valor. Parcela inteira sai
// ('cancelled'); parcela que ja tinha uma parte paga fecha no que foi pago
// ('paid', amount_due = covered); a ultima atingida so diminui.
//
// Filtro (todos opcionais, combinados com AND):
//   saleId     so parcelas daquela venda
//   accountId  so parcelas daquele carne
//   semOrigem  so parcelas sem venda nem lancamento (renegociadas/juntadas)
//   exceto     ids que nao entram (ja vistos por quem chamou)
// ------------------------------------------------------------
async function encolher(client, {
  companyId, customerId, amount,
  saleId = null, accountId = null, semOrigem = false, exceto = [],
}) {
  let resta = round2(amount);
  const out = { pedido: resta, encolhido: 0, parcelas: [] };
  if (!companyId || !customerId || resta <= EPS) return out;

  const params = [companyId, customerId];
  let filtro = '';
  if (saleId) { params.push(saleId); filtro += ` AND sale_id = $${params.length}`; }
  if (accountId) { params.push(accountId); filtro += ` AND account_id = $${params.length}`; }
  if (semOrigem) filtro += ' AND sale_id IS NULL AND transaction_id IS NULL';
  if (exceto && exceto.length) { params.push(exceto); filtro += ` AND NOT (id = ANY($${params.length}::uuid[]))`; }

  const { rows } = await client.query(
    `SELECT id, installment_number, amount_due, covered_amount, status, account_id, due_date
       FROM credit_installments
      WHERE company_id = $1 AND customer_id = $2
        AND status IN ('pending', 'overdue')${filtro}
      ORDER BY due_date DESC, installment_number DESC
      FOR UPDATE`,
    params
  );

  for (const inst of rows || []) {
    if (resta <= EPS) break;
    const due = round2(inst.amount_due);
    const cov = round2(inst.covered_amount);
    const falta = round2(due - cov);
    if (falta <= EPS) continue;

    if (resta >= falta - EPS) {
      const novoStatus = cov > EPS ? 'paid' : 'cancelled';
      const novoDue = cov > EPS ? cov : due;
      await client.query(
        `UPDATE credit_installments
            SET status = $3, amount_due = $4,
                paid_at = CASE WHEN $5::boolean THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
                updated_at = NOW()
          WHERE id = $1 AND company_id = $2`,
        [inst.id, companyId, novoStatus, novoDue, novoStatus === 'paid']
      );
      out.parcelas.push({
        id: inst.id, number: inst.installment_number, account_id: inst.account_id || null,
        action: novoStatus === 'paid' ? 'closed' : 'cancelled', amount: falta,
        prev_status: inst.status, prev_amount_due: due, prev_covered: cov,
        new_status: novoStatus, new_amount_due: novoDue,
      });
      resta = round2(resta - falta);
    } else {
      const novoDue = round2(due - resta);
      await client.query(
        `UPDATE credit_installments SET amount_due = $3, updated_at = NOW()
          WHERE id = $1 AND company_id = $2`,
        [inst.id, companyId, novoDue]
      );
      out.parcelas.push({
        id: inst.id, number: inst.installment_number, account_id: inst.account_id || null,
        action: 'reduced', amount: resta,
        prev_status: inst.status, prev_amount_due: due, prev_covered: cov,
        new_status: inst.status, new_amount_due: novoDue,
      });
      resta = 0;
    }
  }
  out.encolhido = round2(out.pedido - resta);
  return out;
}

// ------------------------------------------------------------
// cobrir: abate `amount` das parcelas abertas, da mais antiga para a mais nova.
//
// E o que acontece quando entra CREDITO no razao sem passar pelo recebimento
// (credito de troca, sinal de pedido cancelado, credito que a cliente ja tinha
// quando nasce uma compra nova): o razao ja desconta esse valor da divida; as
// parcelas passam a mostrar a mesma coisa. Com `transactionId` a distribuicao
// fica em credit_payment_allocations, para o desfazer saber de onde tirar.
// ------------------------------------------------------------
async function cobrir(client, { companyId, customerId, amount, transactionId = null }) {
  let resta = round2(amount);
  const out = { pedido: resta, coberto: 0, parcelas: [] };
  if (!companyId || !customerId || resta <= EPS) return out;

  const { rows } = await client.query(
    `SELECT id, amount_due, covered_amount, status
       FROM credit_installments
      WHERE company_id = $1 AND customer_id = $2
        AND status IN ('pending', 'overdue')
      ORDER BY due_date ASC, installment_number ASC
      FOR UPDATE`,
    [companyId, customerId]
  );
  for (const inst of rows || []) {
    if (resta <= EPS) break;
    const due = round2(inst.amount_due);
    const cov = round2(inst.covered_amount);
    const falta = round2(due - cov);
    if (falta <= EPS) continue;
    const agora = round2(Math.min(resta, falta));
    const novoCov = round2(cov + agora);
    const quitou = novoCov >= due - EPS;
    await client.query(
      `UPDATE credit_installments
          SET covered_amount = $3,
              status         = $4,
              paid_at        = CASE WHEN $5 THEN NOW() ELSE paid_at END,
              updated_at     = NOW()
        WHERE id = $1 AND company_id = $2`,
      [inst.id, companyId, novoCov, quitou ? 'paid' : inst.status, quitou]
    );
    out.parcelas.push({
      id: inst.id, covered: agora, status: quitou ? 'paid' : inst.status,
      prev_status: inst.status, prev_covered: cov, amount_due: due,
    });
    resta = round2(resta - agora);
  }
  out.coberto = round2(out.pedido - resta);

  if (transactionId && out.parcelas.length) {
    await client.query(
      `INSERT INTO credit_payment_allocations
         (company_id, transaction_id, installment_id, principal_paid, charges_paid, status_after)
       SELECT $1, $2, x.installment_id, x.principal_paid, 0, x.status_after
         FROM unnest($3::uuid[], $4::numeric[], $5::text[])
              AS x(installment_id, principal_paid, status_after)
       ON CONFLICT (transaction_id, installment_id) DO NOTHING`,
      [companyId, transactionId,
       out.parcelas.map((p) => p.id), out.parcelas.map((p) => p.covered), out.parcelas.map((p) => p.status)]
    );
  }
  return out;
}

// ------------------------------------------------------------
// descobrir: o inverso do `cobrir` com transactionId. Devolve as parcelas ao
// que eram antes do credito (reabre a que ele tinha quitado) e apaga a
// distribuicao. Parcela que nesse meio tempo foi cancelada fica como esta.
// ------------------------------------------------------------
async function descobrir(client, { companyId, transactionId }) {
  const out = { devolvido: 0, distribuido: 0, pulado: 0, conta: null, parcelas: [] };
  if (!companyId || !transactionId) return out;
  const { rows } = await client.query(
    `SELECT a.installment_id, a.principal_paid, i.amount_due, i.covered_amount, i.status,
            to_jsonb(i) ->> 'account_id' AS account_id
       FROM credit_payment_allocations a
       JOIN credit_installments i ON i.id = a.installment_id
      WHERE a.company_id = $1 AND a.transaction_id = $2
      FOR UPDATE OF i`,
    [companyId, transactionId]
  );
  for (const a of rows || []) {
    out.distribuido = round2(out.distribuido + round2(a.principal_paid));
    // Parcela que nao existe mais (renegociada, juntada, cancelada): nao ha o
    // que reabrir. Quem chamou decide o que fazer com esse valor (`pulado`).
    if (a.status === 'cancelled' || a.status === 'replaced') {
      out.pulado = round2(out.pulado + round2(a.principal_paid));
      if (!out.conta) out.conta = a.account_id || null;
      continue;
    }
    const valor = round2(a.principal_paid);
    const novoCov = round2(Math.max(0, round2(a.covered_amount) - valor));
    const reabre = a.status === 'paid' && novoCov < round2(a.amount_due) - EPS;
    await client.query(
      `UPDATE credit_installments
          SET covered_amount = $3,
              status  = CASE WHEN $4 THEN 'pending' ELSE status END,
              paid_at = CASE WHEN $4 THEN NULL ELSE paid_at END,
              updated_at = NOW()
        WHERE id = $1 AND company_id = $2`,
      [a.installment_id, companyId, novoCov, reabre]
    );
    out.parcelas.push({ id: a.installment_id, amount: valor, reopened: reabre });
    out.devolvido = round2(out.devolvido + valor);
  }
  if ((rows || []).length) {
    await client.query(
      `DELETE FROM credit_payment_allocations WHERE company_id = $1 AND transaction_id = $2`,
      [companyId, transactionId]
    );
  }
  return out;
}

// ------------------------------------------------------------
// retirarCredito: um credito que tinha entrado no razao (troca, sinal) e
// APAGADO -- a troca foi cancelada. O que ele tinha abatido de parcela volta;
// se a parcela nao existe mais (o carne foi renegociado nesse meio tempo), o
// valor ganha uma parcela nova, como no desfazer de recebimento. A parte do
// credito que nunca tocou em parcela (abatia fiado, ou era credito a favor)
// volta a ser o que era, sem parcela.
// ------------------------------------------------------------
async function retirarCredito(client, { companyId, transactionId, caminho = 'retirar_credito', nota = null }) {
  const out = { retirado: 0, equilibrio: null };
  if (!companyId || !transactionId) return out;
  const { rows } = await client.query(
    `SELECT customer_id, amount FROM customer_credit_transactions WHERE id = $1 AND company_id = $2`,
    [transactionId, companyId]
  );
  if (!rows || !rows.length) return out;
  const customerId = rows[0].customer_id;
  const valor = round2(rows[0].amount);
  await travar(client, companyId, customerId);
  const antes = await medir(client, companyId, customerId);
  const d = await descobrir(client, { companyId, transactionId });
  await client.query(
    `DELETE FROM customer_credit_transactions WHERE id = $1 AND company_id = $2`,
    [transactionId, companyId]
  );
  out.retirado = valor;
  out.equilibrio = await manter(client, {
    companyId, customerId, caminho, antes,
    seSobrar: 'avisar', seFaltar: 'agendar',
    faltaPermitida: round2(Math.max(0, valor - d.distribuido)),
    accountId: await contaViva(client, companyId, d.conta),
    nota: nota || 'Credito desfeito: o valor voltou a ser devido',
  });
  return out;
}

// ------------------------------------------------------------
// agendar: divida que VOLTOU ao razao e nao tem mais a parcela de origem
// (o recebimento foi desfeito depois de o carne ser renegociado) ganha uma
// parcela nova, no mesmo carne, para nao ficar sem data.
//
// Vencimento: o da proxima parcela aberta do carne (anda junto com o que a
// lojista ja combinou); sem parcela aberta, 30 dias a contar de hoje. Nunca
// nasce vencida: nao e papel desta correcao por a cliente em atraso.
// ------------------------------------------------------------
async function agendar(client, { companyId, customerId, accountId = null, amount, nota = null }) {
  const valor = round2(amount);
  if (!companyId || !customerId || valor <= EPS) return null;
  const { rows: ref } = await client.query(
    // O numero vem de TODAS as parcelas vivas do carne (abertas e pagas): pelo
    // maior das abertas, a nova repetia o numero de uma parcela ja paga.
    `SELECT MIN(due_date) FILTER (WHERE status IN ('pending', 'overdue')
                                    AND due_date >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date) AS proxima,
            COALESCE(MAX(installment_number), 0) AS ultima,
            COALESCE(MAX(total_installments), 0) AS total
       FROM credit_installments
      WHERE company_id = $1 AND customer_id = $2
        AND account_id IS NOT DISTINCT FROM $3
        AND status IN ('pending', 'overdue', 'paid')`,
    [companyId, customerId, accountId]
  );
  const numero = (parseInt(ref[0] && ref[0].ultima, 10) || 0) + 1;
  // "Parcela 4 de 4": o total e o do carne (nunca menor que o numero dela).
  const totalDoCarne = Math.max(numero, parseInt(ref[0] && ref[0].total, 10) || 0);
  const { rows } = await client.query(
    `INSERT INTO credit_installments
       (company_id, sale_id, customer_id, installment_number, total_installments,
        amount_due, due_date, status, covered_amount, account_id, notes)
     VALUES ($1, NULL, $2, $3, $8, $4,
             COALESCE($5::date, ((NOW() AT TIME ZONE 'America/Sao_Paulo')::date + 30)),
             'pending', 0, $6, $7)
     RETURNING id, installment_number, amount_due, to_char(due_date, 'YYYY-MM-DD') AS due_date, account_id`,
    [companyId, customerId, numero, valor, (ref[0] && ref[0].proxima) || null, accountId, nota, totalDoCarne]
  );
  const r = rows[0];
  return {
    installment_id: r.id, number: r.installment_number, amount: round2(r.amount_due),
    due_date: r.due_date, account_id: r.account_id || null,
  };
}

// ------------------------------------------------------------
// manter: a regra aplicada no fim de um caminho de escrita.
//
//   antes           o `medir` feito ANTES de o caminho gravar
//   caminho         nome curto para o log ('cancelar_venda', 'devolucao'...)
//   seSobrar        'encolher' (a divida saiu do razao)  |
//                   'cobrir'   (entrou credito no razao) |
//                   'avisar'   (so registra)
//   limite          teto do que este passo corrige (ex.: a cobertura liberada)
//   accountId       carne preferido para encolher/agendar
//   transactionId   credito que esta cobrindo (grava a distribuicao)
//   seFaltar        'agendar' (cria a parcela do que voltou a ser devido) |
//                   'avisar'  (padrao: so registra)
//   faltaPermitida  quanto o "sem parcela" PODE crescer neste caminho
//                   (Infinity = caminho que existe para isso, como o fiado)
//
// Devolve { antes, depois, sobrou, faltou, ajuste } -- `ajuste` e null quando
// o caminho ja tinha deixado tudo em ordem (o caso de sempre).
// ------------------------------------------------------------
async function manter(client, {
  companyId, customerId, caminho, antes,
  seSobrar = 'encolher', limite = null, accountId = null, transactionId = null,
  seFaltar = 'avisar', faltaPermitida = 0, nota = null,
  // false so no passo que NAO e o ultimo do caminho (quem chama corrige em
  // duas etapas e a segunda fecha a conta).
  exigir = true,
}) {
  if (!antes || !companyId || !customerId) return null;
  let depois = await medir(client, companyId, customerId);
  const out = { antes, depois, sobrou: 0, faltou: 0, ajuste: null };

  let sobrou = round2(depois.sobra - antes.sobra);
  if (limite != null) sobrou = Math.min(sobrou, round2(limite));
  if (sobrou > TOLERANCIA) {
    out.sobrou = sobrou;
    if (seSobrar === 'cobrir') {
      const r = await cobrir(client, { companyId, customerId, amount: sobrou, transactionId });
      if (r.coberto > EPS) out.ajuste = { tipo: 'cobrir', valor: r.coberto, parcelas: r.parcelas };
    } else if (seSobrar === 'encolher') {
      // O carne da divida que saiu primeiro; o resto do cliente depois.
      let r = { encolhido: 0, parcelas: [] };
      if (accountId) r = await encolher(client, { companyId, customerId, amount: sobrou, accountId });
      if (sobrou - r.encolhido > EPS) {
        const r2 = await encolher(client, {
          companyId, customerId, amount: round2(sobrou - r.encolhido),
          exceto: r.parcelas.map((p) => p.id),
        });
        r = { encolhido: round2(r.encolhido + r2.encolhido), parcelas: [...r.parcelas, ...r2.parcelas] };
      }
      if (r.encolhido > EPS) out.ajuste = { tipo: 'encolher', valor: r.encolhido, parcelas: r.parcelas };
    }
    registrar('sobra', { caminho, companyId, customerId, valor: sobrou, feito: out.ajuste ? out.ajuste.tipo : 'nada' });
  }

  const teto = Number.isFinite(faltaPermitida) ? round2(faltaPermitida) : Infinity;
  const faltou = round2(depois.semParcela - antes.semParcela - (Number.isFinite(teto) ? teto : 0));
  if (Number.isFinite(teto) && faltou > TOLERANCIA) {
    out.faltou = faltou;
    if (seFaltar === 'agendar') {
      const nova = await agendar(client, { companyId, customerId, accountId, amount: faltou, nota });
      if (nova) out.ajuste = { ...(out.ajuste || {}), tipo: out.ajuste ? out.ajuste.tipo : 'agendar', agendado: nova };
    }
    registrar('sem_parcela', { caminho, companyId, customerId, valor: faltou, feito: seFaltar });
  }

  if (out.ajuste) {
    depois = await medir(client, companyId, customerId);
    out.depois = depois;
  }

  // TRAVA NA ESCRITA: depois de tentar corrigir, a operacao ainda piorou a
  // conta? Entao ela nao acontece. So por defeito: se o que cresceu e fiado
  // (classe 'fiado'), segue.
  if (exigir) {
    const sobraNova = round2(depois.sobra - antes.sobra);
    const faltaNova = Number.isFinite(teto) ? round2(depois.semParcela - antes.semParcela - teto) : 0;
    if (sobraNova > TOLERANCIA || faltaNova > TOLERANCIA) {
      const c = await conferir(client, companyId, customerId);
      if (CLASSES_DE_DEFEITO.includes(c.classe)) {
        registrar('travou', { caminho, companyId, customerId, valor: Math.max(sobraNova, faltaNova), feito: 'rollback' });
        throw erroDaTrava(
          COD_DIVERGENCIA,
          'Não gravamos esta operação: ela deixaria as parcelas diferentes do que o cliente deve. Nada mudou na ficha. Tente de novo e, se o aviso voltar, fale com o suporte da Aura.',
          c
        );
      }
    }
  }
  return out;
}

/** Uma linha por correcao, com id curto (repositorio e log sem dado de cliente). */
function registrar(tipo, { caminho, companyId, customerId, valor, feito }) {
  console.warn('[crediario/equilibrio]', JSON.stringify({
    tipo, caminho, loja: String(companyId).slice(0, 8), cliente: String(customerId).slice(0, 8),
    valor: round2(valor), feito,
  }));
}

// ------------------------------------------------------------
// conferir: o que a ficha mostra quando os dois numeros nao batem.
//
// Classes:
//   'ok'               parcelas e saldo batem
//   'fiado'            divida sem parcela POR DESENHO: compra fiada (1x sem
//                      data) que nunca teve parcela. Nao e erro; a ficha ja
//                      oferece "Parcelar saldo".
//   'parcelas_a_menos' parte da divida que TINHA parcela ficou sem
//   'parcelas_a_mais'  as parcelas cobram mais do que a cliente deve
//   'credito'          a cliente tem credito e ainda ha parcela aberta
//
// `nunca_parcelado` separa o desenho do defeito: soma dos debitos que nunca
// tiveram parcela (venda sem parcela ligada; lancamento antigo sem vinculo).
// Na duvida conta como desenho -- avisar a lojista de um erro que nao existe e
// pior do que deixar de avisar.
// ------------------------------------------------------------
const NUNCA_PARCELADO_SQL = `
  SELECT COALESCE(SUM(t.amount), 0) AS nunca,
         (SELECT COUNT(*) FROM credit_installments i
           WHERE i.company_id = $1 AND i.customer_id = $2) AS parcelas_de_sempre
    FROM customer_credit_transactions t
   WHERE t.company_id = $1 AND t.customer_id = $2 AND t.type = 'debit'
     AND COALESCE(t.source, '') <> 'reschedule'
     AND COALESCE(t.payment_method, '') <> 'credito_cliente'
     AND NOT EXISTS (
       SELECT 1 FROM credit_installments i
        WHERE i.company_id = t.company_id
          AND ((t.sale_id IS NOT NULL AND i.sale_id = t.sale_id) OR i.transaction_id = t.id))`;

// JUROS FORA DO RAZAO (por desenho). Ate 18/10/2026 a venda parcelada com
// juros debitava so o principal e as parcelas levavam os juros: as parcelas
// dessas vendas somam mais que o saldo, e isso NAO e defeito. A fonte e o
// plano gravado na venda (sales.credit_plan_snapshot): por venda com parcela
// aberta, juros = min(parcelas - debitos, principal x taxa). O valor inteiro,
// e nao a proporcao do que esta aberto: cada recebimento baixa o saldo pelo
// valor da parcela (com juros), entao a distancia entre parcelas e saldo fica
// a mesma ate a ultima parcela. Venda nova (debito ja com juros) da zero.
// (Unificacao antiga com juros nao deixou registro do valor dos juros; desde
// 06/12 eles entram no razao. Em producao nao ha nenhuma: nenhuma loja tem
// taxa configurada.)
const JUROS_FORA_SQL = `
  SELECT COALESCE(SUM(LEAST(GREATEST(v.p - v.d, 0), v.teto)), 0) AS juros
    FROM (
      SELECT i.sale_id,
             COALESCE(SUM(i.amount_due) FILTER (WHERE i.status <> 'cancelled'), 0) AS p,
             COALESCE(SUM(GREATEST(i.amount_due - COALESCE(i.covered_amount, 0), 0))
                        FILTER (WHERE i.status IN ('pending', 'overdue')), 0) AS aberto,
             (SELECT COALESCE(SUM(t.amount), 0) FROM customer_credit_transactions t
               WHERE t.company_id = $1 AND t.sale_id = i.sale_id AND t.type = 'debit'
                 AND COALESCE(t.payment_method, '') <> 'credito_cliente') AS d,
             MAX((s.credit_plan_snapshot ->> 'total_amount')::numeric
                 * (s.credit_plan_snapshot ->> 'interest_rate')::numeric) + 0.01 AS teto
        FROM credit_installments i
        JOIN sales s ON s.id = i.sale_id AND s.company_id = i.company_id
       WHERE i.company_id = $1 AND i.customer_id = $2
         AND COALESCE((s.credit_plan_snapshot ->> 'interest_rate')::numeric, 0) > 0
       GROUP BY i.sale_id
    ) v
   WHERE v.aberto > 0`;

// A conferencia inteira em UMA ida ao banco (o Caixa passa por aqui em toda
// venda no crediario): saldo, parcelas abertas, o que nunca teve parcela e os
// juros por desenho. Comeca igual ao MEDIR_SQL de proposito.
const CONFERIR_SQL = `${MEDIR_SQL.trimEnd()},
         COALESCE((${NUNCA_SO_SQL()}), 0) AS nunca,
         (SELECT COUNT(*) FROM credit_installments i
           WHERE i.company_id = $1 AND i.customer_id = $2) AS parcelas_de_sempre,
         COALESCE((${JUROS_FORA_SQL}), 0) AS juros`;

function NUNCA_SO_SQL() {
  return `SELECT SUM(t.amount)
    FROM customer_credit_transactions t
   WHERE t.company_id = $1 AND t.customer_id = $2 AND t.type = 'debit'
     AND COALESCE(t.source, '') <> 'reschedule'
     AND COALESCE(t.payment_method, '') <> 'credito_cliente'
     AND NOT EXISTS (
       SELECT 1 FROM credit_installments i
        WHERE i.company_id = t.company_id
          AND ((t.sale_id IS NOT NULL AND i.sale_id = t.sale_id) OR i.transaction_id = t.id))`;
}

function classificar({ saldo, abertas, nuncaParcelado = 0, parcelasDeSempre = 0, jurosForaDoRazao = 0 }) {
  const s = situacao(saldo, abertas);
  const base = {
    classe: 'ok',
    por_desenho: false,
    saldo: s.saldo,
    parcelas_abertas: s.abertas,
    diferenca: 0,
    sem_parcela: s.semParcela,
    acoes: [],
  };
  if (s.sobra > TOLERANCIA) {
    // Juros por desenho so explicam parcela a mais de quem DEVE (com credito
    // na loja nao ha o que cobrar, com ou sem juros).
    const juros = s.saldo < -TOLERANCIA ? 0 : round2(Math.min(s.sobra, Math.max(0, round2(jurosForaDoRazao))));
    const defeito = round2(s.sobra - juros);
    if (juros > TOLERANCIA && defeito <= TOLERANCIA) {
      return { ...base, classe: 'juros', por_desenho: true, juros_nas_parcelas: juros };
    }
    return {
      ...base,
      classe: s.saldo < -TOLERANCIA ? 'credito' : 'parcelas_a_mais',
      diferenca: defeito,
      ...(juros > TOLERANCIA ? { juros_nas_parcelas: juros } : {}),
      // Com credito na loja nao ha "somar ao saldo": a saida e tirar as parcelas.
      acoes: s.saldo < -TOLERANCIA ? ['tirar_das_parcelas'] : ['tirar_das_parcelas', 'somar_ao_saldo'],
    };
  }
  if (s.semParcela > TOLERANCIA) {
    const esperado = round2(Math.min(s.semParcela, Math.max(0, round2(nuncaParcelado))));
    const defeito = round2(s.semParcela - esperado);
    if (parcelasDeSempre === 0 || defeito <= TOLERANCIA) {
      return { ...base, classe: 'fiado', por_desenho: true, acoes: ['parcelar_saldo'] };
    }
    return {
      ...base,
      classe: 'parcelas_a_menos',
      diferenca: defeito,
      acoes: ['refazer_parcelas', 'baixar_do_saldo'],
    };
  }
  return base;
}

/** Leitura (fora de transacao tambem): a conferencia de um cliente. */
async function conferir(q, companyId, customerId) {
  const { rows } = await q.query(CONFERIR_SQL, [companyId, customerId]);
  const r = (rows && rows[0]) || {};
  return classificar({
    saldo: parseFloat(r.saldo) || 0,
    abertas: parseFloat(r.abertas) || 0,
    nuncaParcelado: parseFloat(r.nunca) || 0,
    parcelasDeSempre: parseInt(r.parcelas_de_sempre, 10) || 0,
    jurosForaDoRazao: parseFloat(r.juros) || 0,
  });
}

module.exports = {
  CLASSES_DE_DEFEITO,
  COD_DIVERGENCIA,
  COD_CONFERIR_ANTES,
  erroDaTrava,
  podeAcertar,
  papelPodeAcertar,
  CONFERIR_SQL,
  responderTrava,
  exigirConferida,
  TOLERANCIA,
  ABERTAS,
  MEDIR_SQL,
  NUNCA_PARCELADO_SQL,
  situacao,
  travar,
  contaViva,
  retirarCredito,
  medir,
  encolher,
  cobrir,
  descobrir,
  agendar,
  manter,
  classificar,
  conferir,
};
