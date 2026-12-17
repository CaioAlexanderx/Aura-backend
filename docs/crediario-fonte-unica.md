# Crediário: a conta do cliente de uma fonte só

28/11/2026, com o desenho da prova viva de 29/11. PR `fix/crediario-fonte-unica`.

> "Não precisamos mexer nas parcelas dos clientes, apenas consertar o cálculo dos carnês+conta do cliente. O número 'a bater' é o que foi inserido pelo lojista, se não está batendo é erro de cálculo da engine." (Caio)

## 1. O problema

A dívida do cliente vive em dois lugares, e ninguém concilia os dois:

| Fonte | Onde | O que mostra |
|---|---|---|
| Razão | `customer_credit_transactions`, somado pela view `customer_credit_balances` | O "EM ABERTO" da ficha, o `credit_used` do perfil (limite do Caixa), as listas e os relatórios |
| Parcelas | `credit_installments` (`amount_due - covered_amount`), agrupadas em `credit_accounts` | O carnê, o impresso A4, a régua de cobrança |

Cada caminho de escrita mexe nos dois por conta própria. Quando um caminho esquece um caso, os dois se separam. Os casos já conhecidos:

- **Juros fora do débito.** A venda com juros anterior ao tq-22 (18/10) e o lançamento manual anterior à migration 367 debitavam o principal, enquanto as parcelas levavam os juros.
- **Lançamento manual excluído com a parcela viva.** O "Excluir" da linha do tempo apagava só o débito (corrigido no Aura-backend#690). Ainda acontece quando o lançamento foi renegociado ou juntado antes de ser excluído: a parcela nova não aponta para ele.
- **Venda cancelada depois de "Parcelar saldo".** O cancelamento tira o débito e as parcelas da venda, mas o cronograma do "Parcelar saldo" não tem `sale_id` e fica.
- **Renegociação com desconto sobre parcela sem débito.** Antes do `installmentExcess`, o desconto virava crédito falso no razão.
- **Junção, cancelamento e devolução de carnê juntado.** Tratado no Aura-backend#1164.
- **Pagamento que não abateu parcela.** Pagamento direcionado a um carnê já quitado (antes do t3-08) ou cobertura zerada ao excluir ou cancelar.

## 2. Quem lê o saldo do razão

Os números de linha são deste PR. ✅ marca o que passa a ler a conta (`customer_credit_conta`). ⏸ marca o que fica no razão de propósito; o motivo está ao lado.

### Ficha do cliente
- ✅ `src/routes/credit.js:310`, `GET /credit/customer/:cid`. Campos:
  - `balance` passa a ser a conta.
  - `ledger_balance` e `calc_adjustment` são novos.
  - `ledger_mismatch` agora diz "parcelas abertas acima da conta".
- ✅ `src/routes/credit.js:543`: `group_open`, o que a cliente deve nas outras lojas do dono.
- ✅ `src/services/credit/carneSummary.js:274`, `loadCarneContext({ conta: true })`: o "saldo sem parcela" repartido entre os carnês da ficha. A junção continua no razão (veja os escritores).
- ✅ `src/services/customerTimeline.js:721`: `credit_balance` do resumo do cliente.
- ✅ `src/routes/customers.js:273`: `credit_balance` da lista de clientes (selo "Em aberto", Receber).
- ⏸ `src/routes/credit.js:395-401` (`accounts[].balance`): razão por `account_id`. O próprio código já diz que esse valor não é "quanto falta". O app somava esse campo no topo da ficha; o PR do app passa a usar `balance`.

### Caixa (limite e saldo)
- ✅ `src/services/credit/ledger.js:128`, `_updateCreditUsed`: o `credit_used` gravado passa a ser `max(0, conta)`.
- ✅ `src/routes/creditInstallments.js:262`, `GET /credit/customers/:cid/profile`: `credit_used` e `available_limit` são calculados da conta na hora. O cache pode estar velho: troca, `creditoDaCliente` e `cancelarPedido` não chamam `_updateCreditUsed`.
- ✅ `src/services/credit/ledger.js:1124`, `getCustomerCreditPreview`: `balance`, `credit_used` e `over_limit`.
- ✅ `src/routes/pdv.js:1094`: `credit.new_balance` da venda no crediário.
- ⏸ `src/services/creditoDaCliente.js:105`, `saldoPorOrigem`: crédito a favor por origem (troca, devolução), usado para pagar no Caixa. É outra conta, por origem, e não muda.

### Listas, painel e relatórios
- ✅ `src/services/credit/balanceList.js:43` e `:73`, `GET /credit/balances`: lista do crediário, `total_open`, `customers_open`. O `ledger_mismatch` da linha (`src/routes/creditBalances.js:109`) passa a comparar parcelas com a conta.
- ✅ `src/routes/creditInstallments.js:1126`, `GET /credit/dashboard`: `portfolio_open_amount`, `customers_with_balance`.
- ✅ `src/services/relatorioCrediario.js:156`: e-mail semanal, saldo e clientes com saldo.
- ✅ `src/routes/creditLeads.js:184`, `:213`, `:288`, `:419`: leads (quem está quitado) e `owes_elsewhere`.
- ✅ `src/routes/print.js:922`: carnê térmico, "SALDO TOTAL EM ABERTO" e o Pix "pagar tudo". O A4 (`buildCarneA4Html`) já lia só parcelas.
- ⏸ `src/routes/credit.js:259`: cópia velha de `GET /credit/balances`. É código morto, sombreado pelo `creditBalances.js`.

### Financeiro e DRE
- Não leem o razão. `src/routes/financialReceivables.js:28`, `financeiroInsights.js` e `quadroFinanceiro.js` somam o "Crediario - A Receber" da tabela `transactions`, que é uma terceira fonte com regra própria (receita e caixa), e ficam como estão.
- `src/services/painelBlocos/crediario.js:15` (painel interno) usa `amount_due - amount_paid`. Nada grava `amount_paid`, então ali "vencido" é o valor cheio. É um defeito anotado, fora deste PR.

### Régua de cobrança e WhatsApp (decisão do Caio, à parte)
Só o que é **automático** fica no razão. A cobrança que a lojista aciona (botão Cobrar e carnê térmico) usa a conta; ver a seção 6.

- ⏸ `src/services/credit/overdue.js:93-105`, `ledgerDebtSql` (condição 5 da regra de atraso: "o cliente deve no razão?"). Usam essa condição:
  - a ficha: `credit.js:412` e `classifyInstallment` (`credit.js:602`, `creditInstallments.js:296`);
  - a lista: `creditBalances.js:66` e `GET /credit/installments` (`creditInstallments.js:719`);
  - o dashboard: `creditInstallments.js:1073/1111/1187`;
  - o resumo de vencimento: `creditResumoVencimento.js:77`;
  - o relatório: `relatorioCrediario.js:162-163`;
  - a régua automática: `collectionAuto.js:149`;
  - o WhatsApp "cobrar": `waAutomaticas/publico.js:318`;
  - o desfazer recebimento: `undoPayment.js:126`.
- ⏸ `src/services/credit/queroPix.js:107`: "Quero Pix" pelo WhatsApp (tem dívida?).
- ⏸ `src/services/waAutomaticas/publico.js:284-296`: "limite livre", calculado do `credit_used` gravado. Esse valor segue a conta a cada escrita, mas não é recalculado na leitura.

Por que ficam no razão: trocar a condição 5 para a conta faz a régua mandar WhatsApp sobre parcelas que hoje ela ignora (as que não têm débito no razão). É uma linha em `overdue.js`, mas é mensagem ao cliente final, e quem decide é o Caio, olhando a tabela (fora do repositório).

### Dentro dos caminhos de escrita (motor)
- ⏸ `src/services/credit/ledger.js:966`, `applyPayment`: o "spill" do pagamento direcionado.
- ⏸ `src/services/credit/releasedCoverage.js:40`: cobertura liberada ao cancelar venda.
- ⏸ `src/services/credit/reschedule.js:135`, `getUnscheduledBalance`: a base do "Parcelar saldo".
- ⏸ `src/services/credit/reschedule.js:176`, `installmentExcess`: o desconto que o razão reconhece, também usado na junção.

Essas quatro decidem para onde vai dinheiro ou parcela numa escrita. Trocar qualquer uma muda parcela de cliente daqui para a frente, e isso fica fora da linha do Caio para este PR.

### Saldo devolvido nas respostas de escrita (`new_balance`)
- ✅ Passam a ler a conta:
  - `ledger.js:531` e `:997` (recebimento);
  - `credit.js:856`, `:1369`, `:1718`, `:1990`;
  - `deleteCarne.js:293`;
  - `editPayment.js:163`;
  - `reschedule.js:325`;
  - `undoManualEntry.js:235`;
  - `undoPayment.js:308`.
- ✅ `refund.js:437` (devolução) e `mergeCarnes.js:586` (junção), trocados depois do merge do Aura-backend#1164 (bd4f99fe).

### Alarme
- `src/services/credit/integrity.js:43`: alarme antigo, "parcela aberta acima do razão". Fica.
- `src/services/credit/integrity.js:116`: alarme novo (seção 8).

## 3. Quem escreve

| Caminho | Razão | Parcelas / carnê |
|---|---|---|
| Venda no Caixa/Studio: `ledger.createCreditSale` | INSERT débito (`ledger.js:194`); com juros, UPDATE para o total (`:388`, desde o tq-22) | INSERT das parcelas (`:349`), só com N>1 ou vencimento |
| Recebimento: `ledger.applyPayment` (ficha, Caixa, `PATCH /installments/:iid/pay`, Pix) | INSERT pagamento (`:470-512`) | FIFO de `covered_amount` (`:930`), encargos (`:684`), distribuição em `credit_payment_allocations` (`:1007`) |
| Cancelar venda: `ledger.cancelCreditSale` | DELETE do débito (`:1046`) | Cancela todas as parcelas da venda e devolve a cobertura (`:1078`, `releasedCoverage.js:143`); o carnê vazio sai (`carneAuto.js:153`) |
| Devolução: `refund.refundCreditSale` e `cancelDevolucao` | INSERT de refund (`refund.js:275`); DELETE ao cancelar (`:508`) | Abate as últimas parcelas abertas da venda (`:325`, `:337`); restaura ao cancelar (`:521`) |
| Lançamento manual e importação: `POST /credit/manual-entry` | INSERT débito (`credit.js:1911/1936`) | Cria o carnê (`:1852`) e as parcelas com `transaction_id` (`:1669-1688`) |
| Excluir lançamento: `undoManualEntry` | DELETE do débito | Cancela as parcelas ligadas a ele e devolve a cobertura |
| Desfazer recebimento: `undoPayment` | DELETE do pagamento (`undoPayment.js:297`) | Reabre a cobertura (`:89`, `:105`, `:123`) |
| Editar recebimento: `editPayment` | `undoPayment` + `applyPayment` | idem |
| Renegociação e "Parcelar saldo": `reschedule.applyReschedule` | INSERT do delta como débito ou refund, `source='reschedule'` (`reschedule.js:344`) | Cancela as parcelas abertas e grava o cronograma novo (`:243`, `:255`) |
| Juntar carnês: `mergeCarnes` | Move o `account_id` (`mergeCarnes.js:388/402`) e lança o delta via `insertLedger` | Cancela ou encurta parcelas, cronograma novo sem `sale_id` (`:346-375`), carnê `merged` (`:443/452`) |
| Unificar (compra nova no carnê): `applyUnify`, `creditUnify.js` | UPDATE (`creditUnify.js:154`) | Cancela as parcelas abertas e grava o cronograma novo (`ledger.js:1290/1304`, `creditUnify.js:161`) |
| Excluir carnê: `deleteCarne` | DELETE dos lançamentos do carnê (`deleteCarne.js:260`) | Cancela as parcelas abertas, carnê `cancelled` |
| Troca com crédito: `trocaV2.js:922`, `creditoDaCliente.js:215` | INSERT de débito ou pagamento `credito_*` | — |
| Cancelar pedido: `cancelarPedido.js:172` | INSERT de pagamento | — |
| Excluir venda: `sales.js:948` | DELETE | — |
| Editar venda: `editarVenda.js:1309` | UPDATE de `created_at` | Termos do carnê (`:1285`) |
| Lápis do vencimento: `PATCH /installments/:iid/due-date` | — | Só `due_date`, em cascata (`creditInstallments.js:957-1010`) |
| Régua: `collectionAuto.js:220`, `collectionNotice.js:264` | — | Só o estágio de cobrança |
| Excluir lançamento e cancelar venda, quando o valor já foi renegociado, juntado ou parcelado pelo "Parcelar saldo" | O débito sai | A parcela solta fica viva. Origem apontada na revisão para a maior parte das parcelas sem débito de hoje |

## 4. A função única

Ela fica na view `customer_credit_conta` (migration 479) e em `src/services/credit/conta.js` (`contaDoCliente`, `saldo`), por (empresa, cliente). A view tem as mesmas colunas da `customer_credit_balances`, então quem lê troca só o nome.

### Regra da prova viva

O razão é o que a lojista lançou, recebeu, **excluiu e cancelou**. Excluir e cancelar também são atos dela. Parcela viva sozinha não prova dívida: pode ser sobra do que ela excluiu ou cancelou. Por isso a conta só passa do razão no que tem prova:

```
conta = saldo do razão + encargos pagos + juros provados fora do débito
```

- **Encargos pagos.** Multa e mora carimbadas nas parcelas (`late_fee + late_interest`), fora as de venda cancelada. Entraram no razão como pagamento, mas não abatem dívida.
- **Juros provados de lançamento manual.** O que as parcelas vivas ligadas a um lançamento que **existe** (`transaction_id`) somam acima do débito dele.
- **Juros provados de venda.** O que as parcelas vivas de uma venda **não cancelada** (`sale_id`) somam acima do débito, até o total que a própria venda gravou (`credit_plan_snapshot`: valor e taxa). Sem snapshot não há prova. Venda com devolução fica no razão.
- **Parcela solta** (renegociação, junção, unificação, "Parcelar saldo") nunca sobe a conta: a dívida dela já está no razão.

Na dúvida, razão.

Propriedades:

- A conta nunca fica abaixo do razão e nunca some com crédito: venda de 300 renegociada, paga e cancelada mostra -300; com outro carnê de 500, mostra 200.
- Nada é gravado. A view é só leitura e fechada para `anon` e `authenticated` (só o backend lê).
- Em produção, em 29/11/2026, nenhum cliente muda: não há hoje juros provados fora do débito nem encargo pago. O que muda é a fonte ser uma só, o alarme e a exclusão de carnê órfão. A lista inteira leva cerca de 200 ms.

**Limites conhecidos (documentados, não resolvidos aqui):**

1. **Parcela sem prova continua cobrando.** Parcela de lançamento excluído, de venda cancelada depois de "Parcelar saldo" ou de cronograma duplicado não sobe a conta, mas continua no carnê. A ficha mostra "Conferir" como hoje (`ledger_mismatch`) e o alarme lista o cliente.
2. **Juros em parcela renegociada, juntada ou unificada.** A parcela nova não aponta para o lançamento: os juros que ficaram fora do débito deixam de ter prova, e a conta volta ao razão.
3. **Venda cancelada dentro de carnê juntado, antes do #1164.** O cronograma junto ficou maior. A conta é o razão; o caso aparece no alarme. O #1164 corrige daqui para a frente.
4. **Venda com juros e devolução.** Os juros fora do débito não sobem a conta.
5. **Excluir lançamento renegociado ou juntado.** Este PR não muda o `undoManualEntry`: o débito sai e a parcela solta fica, como hoje. A conta segue o razão e o alarme lista. A proposta para daqui para a frente está fora deste PR.
6. **Encargo pago dentro do motor.** O desconto da renegociação e da junção já soma o encargo de volta (`installmentExcess`). O "spill" do `applyPayment` e a cobertura liberada (`releasedCoverage.js`) ainda não: com encargo pago, o teto deles fica maior pelo valor do encargo.
7. **Parcela sem prova escondida por fiado.** O alarme compara as parcelas abertas com a conta. Se a cliente também deve fiado sem parcela, a soma pode não passar da conta, e o caso não aparece.

## 5. O razão

O razão continua sendo gravado por todos os caminhos, do mesmo jeito. Ele vira a trilha de auditoria (linha do tempo, recibos, desfazer) e a base dos caminhos de escrita. Deixa de ser a fonte do "em aberto". Nenhuma linha do razão é alterada por este PR.

## 6. Os clientes divergentes

A medição de produção, cliente a cliente (só leitura), não fica neste repositório, que é público. Vai para o Caio por fora. Nenhuma parcela, débito ou pagamento é tocado.

Exemplos fictícios:

| Exemplo | Razão | Conta | Parcelas abertas | O que acontece |
|---|---:|---:|---:|---|
| Loja A, cliente 1 | 1.000,00 | 1.300,00 | 1.300,00 | Lançamento antigo com 30% de juros, parcelas ainda ligadas a ele: a conta sobe os juros |
| Loja A, cliente 2 | 0,00 | 0,00 | 500,00 | Parcela de lançamento que ela excluiu: só alarme |
| Loja B, cliente 3 | 0,00 | 0,00 | 900,00 | Venda cancelada depois de "Parcelar saldo": só alarme |
| Loja B, cliente 4 | 400,00 | 400,00 | 500,00 | Recebimento que não abateu parcela: só alarme |

A régua automática e o WhatsApp continuam no razão. O botão Cobrar do app (`app/(tabs)/crediario.tsx:491`, `:518` e `:530`) e o carnê térmico (`print.js:922`) usam a conta; quando houver juros provados, o número com juros chega ao cliente final por eles.

## 7. O que muda para a lojista

- **"Em aberto" na ficha, na lista, no painel e no relatório.** Passa a ser a conta. Hoje ninguém muda de número; sobe só quem tiver juros provados fora do débito ou encargo pago.
- **Limite do Caixa.** O "em uso" passa a ser a conta e é recalculado na hora em que a ficha ou o Caixa abre.
- **Excluir carnê.** Não trava mais com `CARNE_DIVERGENTE` em dois casos, conferidos na própria conta:
  - **juros provados:** todas as parcelas abertas são de lançamentos do próprio carnê, e a conta cai exatamente o aberto dele;
  - **carnê órfão:** sem lançamento nenhum no razão. As parcelas não contavam na conta, então o saldo não mexe; só saem as parcelas que cobravam o que ela já tinha excluído ou cancelado. Vale só quando nenhuma compra de fora do carnê está descoberta, e a cobertura precisa somar a dívida, carnê a carnê.

  Continua travado, por segurança, o órfão legítimo de cliente que tem fiado sem parcela, mesmo já quitado: o razão não diz o que cada pagamento quitou. Também o carnê com desconto de renegociação ou débito próprio menor que as parcelas.
- **Excluir lançamento, cancelar venda, renegociar e juntar.** Nenhuma parcela muda por este PR. Renegociar ou juntar com desconto, depois de encargo pago, passa a lançar o desconto inteiro no razão.

## 8. O alarme diário

Ele fica em `src/jobs/creditIntegrityJob.js` (`triggerCreditContaCheck`) e roda às 08:00 BRT, logo depois do alarme antigo. Mede por loja:

- **razão abaixo dos carnês** (`conta - razão - encargos pagos > 0`): juros provados fora do débito; a conta já corrige.
- **parcelas acima da conta** (`parcelas abertas - max(conta, 0) > 0`): os carnês cobram mais do que o cliente deve. Cada cliente sai no log, um a um, só com id curto.

O alarme vai só para o log da equipe (`[creditConta]`) e não grava em `alert_history`, porque a lojista lê essa tabela. Fica em silêncio quando está tudo certo.

## 9. Testes

- `__tests__/credito.contaUnicaEscritores.banco.test.js`, pelas rotas e funções de verdade: privilégios da view, cancelar devolução, excluir carnê (órfão, compra descoberta, cobertura que não soma, pagamento no órfão), encargo pago e renegociação, cancelar venda depois de "Parcelar saldo", cancelar venda renegociada e paga, excluir lançamento com parcela paga, renegociado e juntado, dois lançamentos no mesmo carnê, fiado em carnê com parcela solta paga, juros antes do tq-22, unificação e devolução. Cada um confere a conta e o razão.
- `__tests__/credito.contaUnica.banco.test.js`: formas de dado montadas à mão, com valores fictícios.
- O que nenhum escritor de hoje cria é imitado na linha: débito apagado (o "Excluir" antigo), débito com só o principal e, num caso, o cronograma do "Parcelar saldo" ao lado de órfão aberto.
