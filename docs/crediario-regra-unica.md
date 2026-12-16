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
2. **Nenhuma escrita pode aumentar o SEM PARCELA.** Desde 06/12/2026 não há exceção: toda venda no crediário nasce com parcela e vencimento (ver "Toda venda tem vencimento").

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

Quem mede e grava pega antes a trava por cliente (`equilibrio.travar`, a mesma da renegociação, da junção e da devolução), para duas escritas do mesmo cliente não lerem a mesma foto de "antes". Exceções, por custo: a venda no Caixa só pega a trava quando a cliente tinha crédito (o caminho de sempre não ganha ida ao banco), e o recebimento segue com as travas de linha que já tinha.

Crédito que é apagado depois (troca cancelada) passa por `retirarCredito`: o que ele abateu volta para a parcela; se a parcela foi trocada numa renegociação, o valor ganha parcela nova.

Juros entram no razão junto com as parcelas: na venda desde 18/10, na unificação desde 06/12. Parcela com juros não é "parcela a mais".

Cada correção deixa uma linha de log `[crediario/equilibrio]` com o caminho, o valor e os ids curtos.

## Os caminhos de escrita

| Caminho | Arquivo | O que quebrava | Como ficou |
|---|---|---|---|
| Venda parcelada | `ledger.js` `createCreditSale` | Cliente com crédito: parcelas nasciam pelo valor cheio | O crédito abate as primeiras parcelas. O crédito que a própria venda gasta no Caixa (`creditoAUsar`) não conta: ele é baixado uma vez só |
| Cancelar devolução | `refund.js` `cancelDevolucao` | Restaurava o "coberto de antes" e apagava o recebimento feito depois | Sai da parcela só o valor do crédito da devolução |
| Lançamento manual | `routes/credit.js` `POST /manual-entry` | Idem | Idem |
| Cancelar venda | `ledger.js` `cancelCreditSale` | Venda juntada ao carnê (unificar): o cronograma inteiro levava a marca da venda nova e saía todo, deixando a dívida antiga sem parcela | Sai só o valor da venda cancelada |
| Devolução | `refund.js` `refundCreditSale` | Venda cujo valor estava no cronograma de outra: a dívida saía e a parcela ficava | As parcelas perdem o valor devolvido; crédito que sobra abate as outras parcelas abertas |
| Desfazer / editar recebimento | `undoPayment.js` (e `editPayment.js`, que é desfazer + receber) | A parcela paga já tinha sido trocada numa renegociação: o valor voltava a ser devido sem parcela | Parcela nova "Recebimento desfeito" no mesmo carnê |
| Excluir lançamento | `undoManualEntry.js` | Lançamento com recebimento, ou já renegociado: sobrava parcela cobrando a mais | O recebimento vai para outras parcelas abertas; o que restar sai das parcelas |
| Unificar | `routes/creditUnify.js`, `applyUnify` | Pedido repetido somava a compra duas vezes às parcelas; juros ficavam só nas parcelas | A segunda vez não aumenta as parcelas; os juros entram no razão |
| Renegociar | `reschedule.js` `applyReschedule` | Partia das parcelas do carnê e ignorava a dívida sem parcela | Opção `ajustar_ao_saldo`: as parcelas novas somam o que a cliente deve |
| Crédito de troca | `trocaV2.js` | Crédito entrava no razão e as parcelas continuavam cheias | O crédito abate as parcelas; cancelar a troca devolve (`routes/sales.js`) |
| Sinal de pedido cancelado que vira crédito | `cancelarPedido.js` | Idem | Idem |
| Receber (FIFO ou por parcela), juntar carnês, excluir carnê, mudar vencimento | `applyPayment`, `mergeCarnes.js`, `deleteCarne.js` | Nada: já mexem nos dois lados pelo mesmo valor | Sem mudança |

Fora da regra, por desenho:

- **Fiado antigo**: até 06/12/2026 a venda em 1x sem data não criava parcela. O saldo sem parcela dessas vendas é esperado (`classe: 'fiado'`), fica como está, sem aviso e sem trava. Venda nova não entra mais aqui.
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
| `juros` | Parcelas acima do saldo só pelos juros de venda antiga (antes de 18/10). Não é erro | nenhuma |
| `parcelas_a_menos` | Parte da dívida que tinha parcela ficou sem | `refazer_parcelas`, `baixar_do_saldo` |
| `parcelas_a_mais` | As parcelas cobram mais do que a cliente deve | `tirar_das_parcelas`, `somar_ao_saldo` |
| `credito` | A cliente tem crédito e ainda há parcela aberta | `tirar_das_parcelas` |

Na dúvida entre fiado e defeito, a classificação fica com o fiado: avisar a lojista de um erro que não existe é pior do que deixar de avisar.

O acerto é sempre de **um** cliente, a pedido da lojista:

- `POST /credit/customers/:cid/conferencia/acertar` com `{ "lado": "saldo" }` (o saldo está certo) ou `{ "lado": "parcelas" }` (as parcelas estão certas). Repetir o pedido não repete o acerto.
- `refazer_parcelas` pede em quantas vezes e para quando: é a renegociação com `ajustar_ao_saldo: true` (`POST /credit/customers/:cid/accounts/:accountId/reschedule`). A prévia (`.../reschedule/preview`) devolve `saldo_sem_parcela`, `parcelas_a_mais` e `base_pelo_saldo`.

Nada disso roda sozinho nem em lote.

## Toda venda tem vencimento (06/12/2026)

Decisão do Caio: "novos lançamentos não podem ficar errados. Não podem ficar valores soltos e sem parcela."

- `createCreditSale` sempre grava parcela. Venda em 1x sem data escolhida vira 1 parcela para daqui a 30 dias (`PRAZO_PADRAO_DIAS` em `terms.js`), sem juros. Se o app mandar a data, vale a data.
- O lançamento manual já nascia com parcelas; agora o `manter` dele roda com `faltaPermitida: 0`.
- A compra que vai ser juntada a um carnê (`POST .../unify` com `sale_id`) chega com a parcela própria; `applyUnify` tira essa parcela antes de pôr o valor no cronograma do carnê (só na primeira unificação da compra).
- O fiado antigo continua podendo ser dividido em parcelas ou juntado a um carnê: é o caminho para ele ganhar vencimento.

## As duas travas (06/12/2026)

Decisão do Caio: "Não podemos permitir que esses valores fiquem soltos, precisamos travar. Porque se não acaba gerando um efeito bola de neve."

### 1. Trava na escrita: `CREDIARIO_DIVERGENCIA` (409)

No fim de toda escrita do crediário, `manter` confere na mesma transação. Se, depois do ajuste, a operação ainda deixou parcela a mais ou dívida nova sem parcela além do permitido **e** a ficha fica numa classe de defeito (`parcelas_a_mais`, `parcelas_a_menos`, `credito` com parcela aberta), `manter` lança o erro e a rota desfaz tudo (ROLLBACK). Nada é gravado.

- A trava olha a VARIAÇÃO: divergência que já existia antes da operação não faz a operação falhar (para isso existe a trava 2).
- Fiado antigo e juros por desenho nunca disparam.
- `createCreditSale` tem ainda uma conferência sem ida ao banco: a soma das parcelas gravadas tem de ser o valor parcelado; senão, mesma trava.
- `manter({ exigir: false })` desliga a trava só em passos intermediários de um caminho que chama `manter` de novo no fim.

### 2. Ficha para conferir: `CREDIARIO_CONFERIR_ANTES` (409)

Enquanto a ficha de um cliente estiver numa classe de defeito, `exigirConferida` recusa o que aumenta ou reorganiza a dívida dele:

| Recusado | Onde |
|---|---|
| Venda nova no crediário (Caixa) | `createCreditSale` (`exigirContaConferida`) |
| Compra lançada pela ficha | `POST /credit/manual-entry` |
| Renegociar (sem `ajustar_ao_saldo`) | `POST .../reschedule` |
| Juntar a compra ao carnê | `POST .../unify` |
| Juntar carnês | `POST .../accounts/merge` |

Nunca recusa: receber pagamento, devolução, troca, cancelamento de venda, desfazer recebimento, o acerto da conta e a renegociação pelo saldo (`ajustar_ao_saldo`), que é um dos acertos. Venda com sinal (encomenda) e a edição de uma venda já feita também passam (`exigirContaConferida: false`): não são venda nova.

O corpo do 409 leva `code`, `error` (texto para a lojista) e `conferencia` (a mesma da ficha), para o app abrir o acerto com um toque. Rotas usam `equilibrio.responderTrava(res, err)` no catch.

Custo: uma leitura a mais por venda no crediário. A conferência inteira (saldo, parcelas abertas, o que nunca teve parcela, juros por desenho) é uma consulta só (`CONFERIR_SQL`). A venda em 1x sem data faz 2 idas a mais que antes: essa e a parcela de 30 dias (teto no teste do Caixa: 20).

### Juros por desenho não travam

Até 18/10/2026 a venda parcelada com juros debitava só o principal; as parcelas somam mais que o saldo e isso não é defeito. A conferência reconhece pelo plano gravado na venda (`sales.credit_plan_snapshot`): por venda com parcela aberta, juros = min(parcelas - débitos, principal x taxa). Quando os juros explicam toda a diferença, a classe é `juros` (`por_desenho: true`, sem ações, sem aviso, sem trava). Quando sobra diferença além dos juros, a classe é `parcelas_a_mais` e `diferenca` traz só o defeito (`juros_nas_parcelas` informa o resto). Unificação antiga com juros não deixou o valor gravado e não é reconhecida; desde 06/12 esses juros entram no razão, ligados à compra juntada (cancelar a compra tira os juros dela do saldo e das parcelas).

## Quem acerta a conta

Só dono e gerente (decisão do Caio, 06/12/2026). "Gerente" no produto não é só o rótulo: na tela de Equipe a lojista escolhe o rótulo e as permissões em separado, e há gerente cadastrada como "Colaborador". `equilibrio.podeAcertar(req, db)` aceita:

- o dono (`owner`, inclusive o dono do grupo, que é dono de cada loja) e a equipe Aura (`admin`);
- o rótulo "Gerente" (sem diferenciar maiúsculas);
- o membro com as permissões `financeiro` **e** `clientes` ligadas (o que separa o modelo Gerente de Caixa e Vendedor).

Permissão ausente não conta. Vale para `POST .../conferencia/acertar` e para a renegociação com `ajustar_ao_saldo`. Os demais recebem 403 `SO_DONO_OU_GERENTE`. A conferência devolve `pode_acertar` para o app esconder os botões.
