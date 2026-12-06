# Crediário: a regra única entre o saldo e as parcelas

Desde 06/12/2026. Código: `src/services/credit/equilibrio.js`.
Testes: `__tests__/credito.regraUnica.test.js` e `__tests__/credito.regraUnica.banco.test.js`.

## Os dois lugares onde a dívida mora

| Onde | Tabela | O que responde |
|---|---|---|
| Razão | `customer_credit_transactions` (saldo pela view `customer_credit_balances`) | **Quanto** a cliente deve |
| Parcelas | `credit_installments` (abertas = `pending` e `overdue`) | **Como** ela vai pagar |

O razão é a verdade do quanto. As parcelas são o combinado de como pagar.

## A regra

Por cliente, dentro de uma loja:

```
devido      = max(0, saldo do razão)
abertas     = soma do que falta nas parcelas abertas
SOBRA       = max(0, abertas - devido)    parcelas cobrando mais do que a dívida
SEM PARCELA = max(0, devido - abertas)    dívida sem data para pagar
```

1. **Nenhuma escrita pode aumentar a SOBRA.**
2. **Nenhuma escrita pode aumentar o SEM PARCELA**, a não ser a que existe para isso: vender fiado sem parcela (venda em 1x sem data combinada).

A regra é sobre a **variação** que a escrita causa, de propósito. A divergência que um cliente já tem não é "consertada de carona" na próxima venda ou no próximo recebimento: quem decide o acerto é a lojista, na ficha (ver "Conferência").

## Como um caminho de escrita usa

```js
const antes = await equilibrio.medir(client, companyId, customerId);
// ... o caminho grava razão e parcelas como sempre ...
await equilibrio.manter(client, { companyId, customerId, caminho, antes, seSobrar, seFaltar, ... });
```

`manter` mede de novo e, se a regra foi quebrada, corrige do jeito que o caminho pediu:

| O que aconteceu | Correção | Função |
|---|---|---|
| Uma dívida **saiu** do razão (cancelamento, devolução, exclusão) e as parcelas ficaram | As parcelas perdem o mesmo valor, da última para a primeira | `encolher` |
| Entrou **crédito** no razão (troca, sinal de pedido, crédito que a cliente já tinha) | O crédito abate as parcelas, da mais antiga para a mais nova | `cobrir` (e `descobrir` desfaz) |
| Uma dívida **voltou** ao razão e a parcela dela não existe mais | Nasce uma parcela nova no mesmo carnê, nunca vencida | `agendar` |

Cada correção deixa uma linha de log `[crediario/equilibrio]` com o caminho, o valor e os ids curtos.

## Os caminhos de escrita

| Caminho | Arquivo | O que quebrava | Como ficou |
|---|---|---|---|
| Venda parcelada | `ledger.js` `createCreditSale` | Cliente com crédito: parcelas nasciam pelo valor cheio | O crédito abate as primeiras parcelas |
| Lançamento manual | `routes/credit.js` `POST /manual-entry` | Idem | Idem |
| Cancelar venda | `ledger.js` `cancelCreditSale` | Venda juntada ao carnê (unificar): o cronograma inteiro levava a marca da venda nova e saía todo, deixando a dívida antiga sem parcela | Sai só o valor da venda cancelada |
| Devolução | `refund.js` `refundCreditSale` | Venda cujo valor estava no cronograma de outra: a dívida saía e a parcela ficava | As parcelas perdem o valor devolvido; crédito que sobra abate as outras parcelas abertas |
| Desfazer / editar recebimento | `undoPayment.js` (e `editPayment.js`, que é desfazer + receber) | A parcela paga já tinha sido trocada numa renegociação: o valor voltava a ser devido sem parcela | Parcela nova "Recebimento desfeito" no mesmo carnê |
| Excluir lançamento | `undoManualEntry.js` | Lançamento com recebimento, ou já renegociado: sobrava parcela cobrando a mais | O recebimento vai para outras parcelas abertas; o que restar sai das parcelas |
| Unificar | `routes/creditUnify.js` | Pedido repetido somava a compra duas vezes às parcelas | A segunda vez não aumenta as parcelas |
| Renegociar | `reschedule.js` `applyReschedule` | Partia das parcelas do carnê e ignorava a dívida sem parcela | Opção `ajustar_ao_saldo`: as parcelas novas somam o que a cliente deve |
| Crédito de troca | `trocaV2.js` | Crédito entrava no razão e as parcelas continuavam cheias | O crédito abate as parcelas; cancelar a troca devolve (`routes/sales.js`) |
| Sinal de pedido cancelado que vira crédito | `cancelarPedido.js` | Idem | Idem |
| Receber (FIFO ou por parcela), juntar carnês, excluir carnê, mudar vencimento | `applyPayment`, `mergeCarnes.js`, `deleteCarne.js` | Nada: já mexem nos dois lados pelo mesmo valor | Sem mudança |

Fora da regra, por desenho:

- **Fiado**: venda em 1x sem data não cria parcela. O saldo sem parcela dela é esperado (`classe: 'fiado'`).
- **Encargos por atraso** (multa e mora): entram no recebimento, não nas parcelas. Com encargos ligados, o razão recebe mais do que o principal das parcelas.

## Conferência: quando os números não batem

`GET /credit/customer/:cid` devolve `conferencia` (também em `GET /credit/customers/:cid/conferencia`):

```json
{
  "classe": "parcelas_a_menos",
  "por_desenho": false,
  "saldo": 1000,
  "parcelas_abertas": 500,
  "diferenca": 500,
  "sem_parcela": 500,
  "acoes": ["refazer_parcelas", "baixar_do_saldo"]
}
```

| `classe` | Significa | `acoes` |
|---|---|---|
| `ok` | Batem (um centavo de arredondamento não conta) | nenhuma |
| `fiado` | Dívida sem parcela que nunca teve parcela. Não é erro | `parcelar_saldo` |
| `parcelas_a_menos` | Parte da dívida que tinha parcela ficou sem | `refazer_parcelas`, `baixar_do_saldo` |
| `parcelas_a_mais` | As parcelas cobram mais do que a cliente deve | `tirar_das_parcelas`, `somar_ao_saldo` |
| `credito` | A cliente tem crédito e ainda há parcela aberta | `tirar_das_parcelas` |

Na dúvida entre fiado e defeito, a classificação fica com o fiado: avisar a lojista de um erro que não existe é pior do que deixar de avisar.

O acerto é sempre de **um** cliente, a pedido da lojista:

- `POST /credit/customers/:cid/conferencia/acertar` com `{ "lado": "saldo" }` (o saldo está certo) ou `{ "lado": "parcelas" }` (as parcelas estão certas). Repetir o pedido não repete o acerto.
- `refazer_parcelas` pede em quantas vezes e para quando: é a renegociação com `ajustar_ao_saldo: true` (`POST /credit/customers/:cid/accounts/:accountId/reschedule`). A prévia (`.../reschedule/preview`) devolve `saldo_sem_parcela`, `parcelas_a_mais` e `base_pelo_saldo`.

Nada disso roda sozinho nem em lote.
