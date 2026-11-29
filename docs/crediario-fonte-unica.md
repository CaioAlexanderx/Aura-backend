# Crediário: a conta do cliente de uma fonte só

28/11/2026. PR `fix/crediario-fonte-unica`.

> "Não precisamos mexer nas parcelas dos clientes, apenas consertar o cálculo dos carnês+conta do cliente. O número 'a bater' é o que foi inserido pelo lojista, se não está batendo é erro de cálculo da engine." (Caio)

## 1. O problema

A dívida do cliente vive em dois lugares, e ninguém concilia os dois:

| Fonte | Onde | O que mostra |
|---|---|---|
| Razão | `customer_credit_transactions`, somado pela view `customer_credit_balances` | O "EM ABERTO" da ficha, o `credit_used` do perfil (limite do Caixa), as listas e os relatórios |
| Parcelas | `credit_installments` (`amount_due - covered_amount`), agrupadas em `credit_accounts` | O carnê, o impresso A4, a régua de cobrança |

Cada caminho de escrita mexe nos dois por conta própria. Quando um caminho esquece um caso, os dois se separam. Os casos já conhecidos:

- **Juros fora do débito.** A venda com juros anterior ao tq-22 (18/10) e o lançamento manual anterior à migration 367 debitavam o principal, enquanto as parcelas levavam os juros.
- **Débito apagado com a parcela viva.** O "Excluir" antigo da linha do tempo (corrigido no Aura-backend#690) e o `POST /credit/installments`, desligado no Aura-backend#859, criavam parcela sem débito.
- **Renegociação sem o acréscimo no razão.** Isso acontecia antes de existir o `installmentExcess`.
- **Junção, cancelamento e devolução de carnê juntado.** É o caso Layali, tratado no Aura-backend#1164.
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

Por que ficam no razão: trocar a condição 5 para a conta faz a régua mandar WhatsApp sobre parcelas que hoje ela ignora. São as parcelas sem débito no razão, como a de R$ 25.000 de um cliente da Valen. É uma linha em `overdue.js`, mas é mensagem ao cliente final, e quem decide é o Caio, olhando a tabela da seção 5.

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
- ⏸ `refund.js:409` e `mergeCarnes.js:465`: são arquivos do Aura-backend#1164, aberto noutro agente. Trocar uma linha em cada um depois do merge dele.

### Alarme
- `src/services/credit/integrity.js:43`: alarme antigo, "parcela aberta acima do razão". Fica.
- `src/services/credit/integrity.js:116`: alarme novo (seção 6).

## 3. Quem escreve

| Caminho | Razão | Parcelas / carnê |
|---|---|---|
| Venda no Caixa/Studio: `ledger.createCreditSale` | INSERT débito (`ledger.js:194`); com juros, UPDATE para o total (`:388`, desde o tq-22) | INSERT das parcelas (`:349`), só com N>1 ou vencimento |
| Recebimento: `ledger.applyPayment` (ficha, Caixa, `PATCH /installments/:iid/pay`, Pix) | INSERT pagamento (`:470-512`) | FIFO de `covered_amount` (`:930`), encargos (`:684`), distribuição em `credit_payment_allocations` (`:1007`) |
| Cancelar venda: `ledger.cancelCreditSale` | DELETE do débito (`:1046`) | Cancela todas as parcelas da venda e devolve a cobertura (`:1078`, `releasedCoverage.js:143`); o carnê vazio sai (`carneAuto.js:153`) |
| Devolução: `refund.refundCreditSale` e `cancelDevolucao` | INSERT de refund (`refund.js:275`); DELETE ao cancelar (`:508`) | Abate as últimas parcelas abertas da venda (`:325`, `:337`); restaura ao cancelar (`:521`) |
| Lançamento manual e importação: `POST /credit/manual-entry` | INSERT débito (`credit.js:1911/1936`) | Cria o carnê (`:1852`) e as parcelas com `transaction_id` (`:1669-1688`) |
| Excluir lançamento: `undoManualEntry` | DELETE do débito (`undoManualEntry.js:218`) | Cancela as parcelas dele e devolve a cobertura (`:153`, `:210`) |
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
| ~~`POST /credit/installments`~~ (desligado, #859) | nada | Criava parcela SEM débito, com juros lineares (bug de 13/08). Origem provável das parcelas sem lançamento de hoje |

## 4. A função única

Ela fica na view `customer_credit_conta` (migration 478) e em `src/services/credit/conta.js` (`contaDoCliente`, `saldo`), por (empresa, cliente). A view tem as mesmas colunas da `customer_credit_balances`, então quem lê troca só o nome.

```
dívida inserida = o MAIOR entre
    o que os carnês cobram   cronograma = soma de amount_due das parcelas vivas
                             (pendentes, atrasadas, pagas; fora as de venda
                             cancelada) + o que uma devolução tirou delas
                             (sales.refund_abatement)
    e o que o razão lançou   débitos + acréscimos e descontos de renegociação

conta = dívida inserida - pagamentos - devoluções + encargos pagos
```

Escrita a partir do razão, que é como a view calcula:

```
conta = saldo do razão + encargos + max(0, cronograma - dívida do razão)
```

Cada peça é o que a lojista inseriu:

- **Carnês e parcelas.** É o que ela parcelou, com os juros que combinou, renegociou ou juntou. A parcela paga continua contando como dívida que existiu, e o pagamento abate. Por isso a conta não depende do `covered_amount`, que é distribuição do FIFO e não algo que a lojista digitou.
- **Fiado sem cronograma.** É o débito do razão que nenhum carnê cobre. Aparece quando o razão lançou mais do que os carnês somam, e então a conta é o razão.
- **Pagamentos.** São todos os recebimentos do razão, como ela digitou. A parte que foi para multa ou mora (`late_fee + late_interest`) não abate dívida.
- **Devoluções.** Valem pelo razão. O que a devolução tirou das parcelas é somado de volta ao cronograma antes da comparação, para não contar duas vezes. Devolução anterior a 16/09, sem registro do abatimento, não entra: a conta fica no razão, nunca acima.

Propriedades:

- A conta nunca fica abaixo do razão; o ajuste de cálculo é ≥ 0.
- Nada é gravado. A view é só leitura.
- Venda cancelada sai inteira: o débito já sai, e as parcelas dela também saem do cronograma. O que a cliente pagou vira crédito, como hoje.
- Em produção, a lista inteira leva 120 ms, uma loja 48 ms e um cliente 5 ms.

**Limites conhecidos (documentados, não resolvidos aqui):**

1. **Cronograma duplicado.** Uma renegociação antiga gravou um cronograma novo sem cancelar o velho. A conta segue o carnê, que cobra a mais. Exemplo: um cliente da Looks da Jenny, parcela de R$ 739 criada em 08/07 ao lado da de R$ 919. O alarme não acusa isso como "parcelas acima da conta", porque a conta já subiu junto; aparece como "razão atrás dos carnês".
2. **Fiado sem carnê e juros fora do débito no mesmo cliente.** O fiado esconde os juros, e a conta fica no razão. Erra para menos, nunca cobra a mais do que hoje.
3. **Venda cancelada dentro de carnê juntado, antes do #1164.** A conta segue o cronograma junto. Em produção há um caso só (Layali, cliente `027ed36d`, carnês `1b37bf9f` e `a6939499`, já reparado em 28/11). O #1164 corrige daqui para a frente.

## 5. O razão

O razão continua sendo gravado por todos os caminhos, do mesmo jeito. Ele vira a trilha de auditoria (linha do tempo, recibos, desfazer) e a base dos caminhos de escrita. Deixa de ser a fonte do "em aberto". Nenhuma linha do razão é alterada por este PR.

## 6. Os clientes divergentes de hoje

Medido em produção em 28/11/2026, às 22h, só com leitura (`BEGIN READ ONLY`). "Hoje" é o saldo do razão; "novo" é a conta. Nenhuma parcela, débito ou pagamento foi tocado: a diferença é só de cálculo.

**Sobre o número 18.** Pela regra antiga do alarme (parcelas abertas acima do razão, loja ativa) são **23 clientes em 8 lojas**. Um deles é da conta interna "Aura" e sobram 22 em 7 lojas de clientes. A tabela traz os 23 e mais os 4 cuja conta muda sem ter parcela aberta.

### A conta muda (17 clientes de 6 lojas, mais 1 da conta interna)

| Loja | Cliente | Hoje | Novo | Diferença | Por quê |
|---|---|---:|---:|---:|---|
| Fernanda Rangel | `16918932` | -90,00 | 110,00 | +200,00 | Cronograma de R$ 200 sem débito, depois renegociado para R$ 110 com desconto |
| Fernanda Rangel | `d13c1492` | -0,01 | 0,00 | +0,01 | Centavo de arredondamento |
| Fernanda Rangel | `f8172415` | -2.129,90 | 0,00 | +2.129,90 | Crédito falso: desconto de renegociação sobre parcela órfã (citado no t3-08) |
| Kaio Cesar | `14873617` | 500,00 | 650,00 | +150,00 | Lançamento manual a 30%: o débito ficou no principal (a 367 não pegou porque havia parcela cancelada) |
| Layali | `e789def7` | 900,00 | 1.279,00 | +379,00 | Venda de R$ 350 sem débito no razão, juntada no carnê com as outras |
| Looks da Jenny | `f5d799c7` | 703,00 | 1.442,00 | +739,00 | **Atenção:** parcela de R$ 739 de 08/07 ao lado da de R$ 919, provável cronograma duplicado (limite 1) |
| MHT | `1d52c9f8` | 0,00 | 80,00 | +80,00 | Parcela de R$ 80 sem débito |
| MHT | `3cee2983` | -120,00 | 0,00 | +120,00 | Parcela de R$ 120 paga, sem débito: o pagamento deixa de virar crédito |
| MHT | `41b13e60` | -120,00 | -110,00 | +10,00 | Idem, com um fiado de R$ 110 (limite 2: o certo seria 0) |
| Valen | `2ad0c50c` | 970,00 | 4.295,00 | +3.325,00 | **Atenção:** carnê de 5×820 sem débito ao lado do carnê de R$ 5.000. Pode ser dívida real ou cronograma duplicado |
| Valen | `2e6dd02c` | 515,00 | 3.560,00 | +3.045,00 | Três carnês de 10× sem débito no razão |
| Valen | `41ff2b0a` | -1.410,00 | 416,25 | +1.826,25 | Descontos de renegociação sobre parcelas órfãs (crédito falso de -1.580) |
| Valen | `511997f7` | 0,00 | 734,00 | +734,00 | Carnê de R$ 734 sem débito |
| Valen | `8e2e5249` | -200,00 | 1.300,00 | +1.500,00 | Parcela de R$ 1.500 sem débito, com um recebimento de R$ 200 |
| Valen | `d41d6520` | 0,00 | 25.000,00 | +25.000,00 | **Atenção:** 36×694,44 sem nenhum lançamento no razão |
| Valen | `df82f8d1` | 4.090,00 | 5.830,00 | +1.740,00 | Cronograma acima do razão em carnês renegociados; a conferir |
| Valen | `ed6c90cd` | 10.080,00 | 12.980,00 | +2.900,00 | **Atenção:** carnê de R$ 3.800 sem débito ao lado da renegociação do débito de R$ 12.680. Pode ser dívida real ou duplicado |
| (interna) Aura | `c75d235b` | 0,00 | 890,04 | +890,04 | Conta de teste |

Total nos clientes de lojistas: R$ 43.878,16 a mais em aberto, em 17 clientes de 6 lojas: Fernanda 3, Kaio 1, Layali 1, Jenny 1, MHT 3 e Valen 8. Somando a conta interna, são 18 clientes.

### A conta não muda, mas as parcelas cobram mais que ela (9 clientes)

A conta fica no razão, porque o razão é o que a lojista inseriu. As parcelas desses clientes seguem cobrando a mais: quem receber "pela parcela" cobra o que o cliente já pagou ou devolveu. O alarme diário passa a listar esses casos.

| Loja | Cliente | Hoje = novo | Parcelas abertas | Por quê |
|---|---|---:|---:|---|
| Essencial Moda | `f70a59f7` | 490,70 | 605,60 | Recebimento de R$ 114,90 que não abateu parcela (o carnê dele foi cancelado) |
| Fernanda Rangel | `2e02c53c` | 1.092,90 | 1.106,90 | Renegociação de R$ 14,90 virou parcela de R$ 28,90 |
| Layali | `2365da3b` | -332,00 | 28,00 | Recebimento de R$ 360 numa venda cancelada: crédito da cliente |
| Layali | `e9d3bf4d` | 1.080,00 | 1.660,00 | Devolução de R$ 580 de venda juntada: o carnê junto ficou (o #1164 trata) |
| Looks da Jenny | `6b7dd684` | 619,00 | 908,00 | Recebimentos que não abateram parcela |
| Looks da Jenny | `a40b4f37` | 183,10 | 294,85 | Idem |
| Looks da Jenny | `cfa40369` | 1.753,00 | 1.898,00 | Idem (achado de 17/11: bug do `-rest-`) |
| Valen | `026d9d5f` | 470,00 | 590,00 | Idem |
| Valen | `d6df2558` | 4.205,00 | 4.254,84 | Idem |

**O que o Caio decide antes do merge:**

1. Se a conta dos 17 clientes sobe como na tabela. Os marcados "Atenção" são cronograma sem lançamento no razão que pode ser duplicado em vez de dívida: o da Jenny, os R$ 25.000 da Valen e dois outros da Valen. Juntos somam R$ 31.964. Pela regra "o que a lojista inseriu", a parcela conta. Se o Caio preferir confirmar antes, o merge espera a Cassie falar com a Valen e a Jenniffer.
2. Se a régua e o WhatsApp passam a cobrar pela conta (condição 5, seção 2). Isso fica fora deste PR.

## 7. O que muda para a lojista

- **"Em aberto" na ficha, na lista, no painel e no relatório.** Passa a ser a conta. Nos 17 clientes acima o número sobe; nos outros, nada muda.
- **Limite do Caixa.** O "em uso" passa a ser a conta e é recalculado na hora em que a ficha ou o Caixa abre.
- **Excluir carnê.** Não trava mais com `CARNE_DIVERGENTE` quando o razão do carnê está abaixo das parcelas por erro de cálculo. A exclusão confere na própria conta que ela cai exatamente o aberto do carnê; se não cair (o "Parcelar saldo" de outras compras), recusa como antes, e nada muda.
- **Junção, renegociação e "Parcelar saldo".** Continuam usando o razão por dentro (`installmentExcess`, `getUnscheduledBalance`). Não travam a lojista por divergência: o desconto que passa do razão só encolhe o cronograma, como já era.

## 8. O alarme diário

Ele fica em `src/jobs/creditIntegrityJob.js` (`triggerCreditContaCheck`) e roda às 08:00 BRT, logo depois do alarme antigo. Mede por loja:

- **razão abaixo dos carnês** (`conta - razão > 0`): a conta já corrige; o alarme diz onde o razão está atrás.
- **parcelas acima da conta** (`parcelas abertas - conta > 0`): os carnês cobram mais do que o cliente deve.

O alarme vai só para o log da equipe (`[creditConta]`) e não grava em `alert_history`, porque a lojista lê essa tabela. Fica em silêncio quando está tudo certo.

## 9. Testes

`__tests__/credito.contaUnica.banco.test.js` roda em Postgres real, com casos reconstruídos de produção:

- **Layali:** junção + devolução, cancelamento com recebimento, venda sem débito juntada no carnê.
- **Valen:** lançamento manual antigo a 30%, parcela sem débito com um pagamento.
- **Jenniffer:** recebimento livre FIFO, parcela empurrada pelo lápis, devolução parcial.
- **Venda com juros:** de hoje e de antes do tq-22.
- **Outros:** fiado sem carnê, encargos, parcelas acima da conta, crédito falso de renegociação, excluir carnê divergente (exclui) e "Parcelar saldo" (continua travado), alarme e `credit_used`.
