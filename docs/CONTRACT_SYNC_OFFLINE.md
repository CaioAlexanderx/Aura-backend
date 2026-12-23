# Contrato da sincronização offline (v1)

Card **ap-06** do plano Apps Aura. Escrito em 05/12/2026, depois das decisões D1 a D8.
Este documento é o acordo entre o aparelho (app instalado: desktop Electron primeiro,
depois celular) e o backend. Os cards ap-07 a ap-22 implementam o que está aqui; mudar o
contrato depois exige subir `contract_version`.

## 0. Regras de produto que o contrato carrega

| Decisão | O que vale no contrato |
| --- | --- |
| D2 | Offline só no app instalado. O navegador não usa estas rotas. |
| D3 | Fase 1 sempre: o aparelho **não** emite NFC-e. O servidor emite depois que a venda chega (ap-38b), uma vez por venda. |
| D4 | Licença offline vale 7 dias; aviso a partir do 3º dia. Todos os planos que têm Caixa. |
| D5 | Venda offline **nunca** é recusada. O saldo pode ficar negativo (ap-11, PR 1201) e a venda vira item de "Para conferir". |
| D6 | Crediário entra (venda a prazo offline, ap-12c). Cupom de desconto **não** entra: a operação de venda offline não aceita `coupon_code`. |
| D7 | Abrir caixa, sangria e suprimento funcionam offline. **Fechar caixa só online** (não existe operação `caixa.fechar` na fila). |

Princípios:

1. **O servidor é a verdade.** O aparelho guarda uma cópia e uma fila de operações.
2. **Operação, não estado.** O aparelho nunca manda "o saldo agora é 7"; manda "vendi 2". Estoque sempre por delta.
3. **Cada operação nasce com id no aparelho** (`op_id`, UUID v7) e é idempotente: reenviar nunca duplica.
4. **Ordem por aparelho.** As operações de um aparelho são aplicadas na ordem de `device_seq`.
5. **Nada sai da fila por erro de autenticação ou de rede.** Só sai quando o servidor responde `aplicada`, `repetida`, `pendente` ou `rejeitada` para aquela operação.

## 1. Identidade do aparelho

Todo pedido destas rotas leva:

| Cabeçalho | Exemplo | Para quê |
| --- | --- | --- |
| `Authorization` | `Bearer <jwt>` | Usuário, como hoje. |
| `X-Aura-Device` | `dev_01J...` | Aparelho cadastrado (ap-07). |
| `X-Aura-App` | `desktop/1.4.0` | Plataforma e versão. Abaixo de `MIN_CLIENT_VERSION` a resposta é 426 (ap-14). |
| `X-Aura-Contract` | `1` | Versão deste contrato. |

### Endereço próprio e sessão de 30 dias (ap-23b)

O app para PC serve o painel pelo endereço `app://aura` (esquema próprio, registrado como
`standard` + `secure`), então o navegador dele manda `Origin: app://aura` em toda chamada.

- **CORS:** o backend aceita sempre a origem exata `app://aura`, além da lista do
  `ALLOWED_ORIGINS` (com credenciais). Nada de curinga: `app://outra`, `null` e `file://` não
  passam. `X-Aura-App`, `X-Aura-Device` e `X-Aura-Contract` estão liberados no preflight.
- **Identificação:** mandar `X-Aura-App: desktop/<versão>` (ex.: `desktop/1.4.0`) em **toda**
  requisição, inclusive `/auth/login`, `/auth/register`, `/auth/2fa/validate` e `/auth/refresh`.
  Sem o cabeçalho, a `Origin: app://aura` sozinha já basta; o cabeçalho é o caminho preferido
  (versão para o 426 do ap-14, e não depende de a Origin chegar). Não depende da detecção de
  `display-mode: standalone` do PWA.
- **Sessão:** com isso o login sai com o refresh token deslizante (`sl: 1`): vale 30 dias **sem
  uso**, contados do último `/auth/refresh`; o navegador comum segue com 7 dias do login. A linha
  em `refresh_tokens` fica com `app_mode = 'desktop'`.
- **Refresh token no corpo:** o cookie `aura_refresh` é `SameSite=Strict` e `app://aura` é outro
  site para a API, então o cookie **não** vai. O app guarda o `refresh_token` da resposta do
  login (e o novo, quando o `/auth/refresh` devolver `refresh_token`) e o manda no corpo de
  `POST /auth/refresh` e `POST /auth/logout`. Uma resposta de refresh perdida não desloga: o
  token antigo continua valendo até o próprio prazo.

### POST /sync/devices (ap-07)

Cadastra o aparelho e devolve a licença offline.

```json
// pedido
{ "nome": "Caixa 1", "plataforma": "windows", "app_version": "1.4.0", "public_key_cliente": null }
// resposta 201
{
  "device_id": "dev_01J...",
  "licenca": "<payload base64url>.<assinatura Ed25519 base64url>",
  "licenca_expira_em": "2026-12-12T16:00:00-03:00",
  "aviso_a_partir_de": "2026-12-08T16:00:00-03:00",
  "chave_publica_servidor": "ed25519:..."
}
```

A licença é assinada no servidor com `OFFLINE_LICENSE_PRIVATE_KEY` (PR15). O app só
tem a chave pública: o aparelho nunca guarda o `JWT_SECRET`. O payload da licença traz
`company_id`, `device_id`, `user_id`, `plano`, `modulos`, `emitida_em`, `expira_em`.
Toda resposta de `/sync/push` e `/sync/pull` renova a licença (`licenca` no corpo).

`DELETE /sync/devices/:id` revoga. Aparelho revogado recebe 403 `DEVICE_REVOKED` e
para de vender quando a licença local vencer.

Implementado no ap-07 (migration 498, `sync_devices`), sob `/companies/:id`:

- `GET /sync/devices` lista os aparelhos da empresa (tela Aparelhos, ap-35). Dono/admin recebem também `saude` (ap-15, seção 6).
- `POST /sync/devices/:id/renovar` renova a licença por mais 7 dias até o push/pull existirem.
- `DELETE /sync/devices/:id` só para dono ou admin; repetir não muda nada.
- Erros com `code`: `PLAN_WITHOUT_CAIXA` (403), `DEVICE_REVOKED` (403), `DEVICE_NOT_FOUND` (404),
  `NOME_INVALIDO` / `PLATAFORMA_INVALIDA` (400), `LICENSE_NOT_CONFIGURED` (503, falta a chave no servidor).
- O payload também traz `v: 1` e `aviso_a_partir_de`. Horários sempre em `-03:00`.
- `OFFLINE_LICENSE_PRIVATE_KEY`: chave Ed25519 PKCS#8, em PEM (aceita `\n` literal) ou DER em base64.
  Sem a variável (ap-07b, migration 501), o servidor gera a própria chave no primeiro uso e guarda em `sync_chave_licenca`, cifrada com `CERT_MASTER_KEY`. A variável, se existir, tem prioridade. Trocar de chave invalida as licenças em uso: o aparelho renova na próxima conexão.

### Freio de emergência: versão mínima e sync desligada (ap-14)

O servidor pode, sem versão nova do app, exigir atualização ou pausar a sincronização.
É a defesa contra versão ruim: o app para PC sai pela Microsoft Store, sem volta de versão.

**Versão mínima (`MIN_CLIENT_VERSION`, Railway).**

- Vale só para o app para PC: `X-Aura-App: desktop` ou `desktop/<versão>`, ou, sem esse
  cabeçalho, `Origin: app://aura`. O navegador (e o PWA, `standalone`) não é afetado.
- Comparação `major.minor.patch` número a número; sufixo (`-beta.2`, `+build`) é ignorado
  (`0.2.0-beta.1` conta como `0.2.0`). Faltando partes, viram 0 (`1.4` = `1.4.0`).
- Com mínimo `0.0.0` ninguém é barrado. Acima disso, versão ausente ou ilegível de quem é
  desktop conta como abaixo do mínimo.
- Variável ausente ou inválida vale `0.0.0` (uma variável errada não tranca os caixas).
- Abaixo do mínimo: **426** `{ "error": "...", "code": "CLIENT_TOO_OLD", "min_version": "0.2.0" }`.
  O app mostra "Atualize o app" e **a fila fica**.

**Sincronização desligada.**

- Global: `SYNC_ENABLED` (Railway). Só um "não" explícito desliga (`false`, `0`, `off`, `no`);
  ausente = ligada.
- Por empresa: `companies.sync_desligado_em` preenchido (migration 499), com motivo e quem
  desligou. Só a equipe Aura liga e desliga (abaixo).
- Desligada: **423** `{ "error": "...", "code": "SYNC_DISABLED", "escopo": "global" | "empresa" }`.
  O aparelho guarda a fila e tenta mais tarde (mesma espera dos 5xx). Como a licença só se
  renova pelo push/pull/renovar, com a sync desligada por mais de 7 dias a licença vence (D4).

**Onde vale.** Ordem: versão primeiro (426), depois sync ligada (423).

| Rota | 426 (versão) | 423 (sync desligada) |
| --- | --- | --- |
| `POST /sync/devices`, `POST /sync/devices/:id/renovar` | sim | sim |
| `GET /sync/devices`, `DELETE /sync/devices/:id` | sim | **não** (listar e bloquear aparelho funcionam sempre) |
| `POST /sync/push`, `GET /sync/pull`, `GET /sync/snapshot` (próximos cards) | sim | sim |
| `GET /sync/estado` | não | não |

Backend: regras em `src/services/sync/freio.js`; nas rotas, `freioDaSync()` (os dois),
`exigirVersaoMinima()` ou `exigirSyncLigada()` de `src/middleware/freioDaSync.js`. Os cards de
push, pull e snapshot montam o router sob `/companies/:id` e põem `freioDaSync()` na frente.

**`GET /companies/:id/sync/estado`** (qualquer pessoa da loja; não passa pelo freio). O app
consulta ao abrir e antes de sincronizar:

```json
{ "sync_ligada": false, "global_ligada": true, "empresa_ligada": false,
  "empresa_desligada_em": "2026-12-12T18:00:00.000Z", "motivo": "...", "min_version": "0.2.0" }
```

**`PUT /companies/:id/sync/estado`** `{ "ligada": false, "motivo": "..." }` — só equipe Aura
(`users.is_staff` ou `users.role = 'admin'`, lidos do banco). Erros: `SOMENTE_EQUIPE_AURA` (403),
`LIGADA_INVALIDA` (400), `MIGRATION_PENDENTE` (503, migration 499 ainda não aplicada).
Desligar de novo mantém o "desde quando"; religar limpa motivo e autor. Enquanto a migration
499 não estiver aplicada, toda empresa conta como ligada (só a trava global vale).

## 2. Subida: POST /sync/push

Lote de operações de **um** aparelho, em ordem de `device_seq`. Até 100 operações ou
1 MB por lote.

```json
{
  "device_id": "dev_01J...",
  "ops": [
    {
      "op_id": "0193a6f0-7c1e-7b2a-9f00-3e1c2d4b5a60",
      "device_seq": 412,
      "tipo": "venda.criar",
      "feito_em": "2026-12-05T14:32:10.512-03:00",
      "fuso": "America/Sao_Paulo",
      "sessao_local_id": "0193a6...",
      "user_id": "usr_...",
      "payload": { }
    }
  ]
}
```

- `feito_em`: hora do aparelho **com fuso**. Substitui o `sale_date` (que grava só a data às 03:00 UTC e liga caixa e estoque da chegada). Vai para `sales.created_at` e para um campo próprio `feito_em`.
- `sessao_local_id`: a sessão de caixa aberta no aparelho (ver `caixa.abrir`).
- O servidor grava `recebido_em`. Se `feito_em` estiver mais de 10 minutos no futuro ou antes da emissão da licença, a operação entra com pendência `RELOGIO`.

### Resposta 200 (sempre por operação)

```json
{
  "resultados": [
    { "op_id": "0193a6f0-...", "status": "aplicada", "server_id": "sale_uuid", "pendencias": [] },
    { "op_id": "0193a6f1-...", "status": "pendente", "server_id": "sale_uuid",
      "pendencias": [{ "tipo": "ESTOQUE_NEGATIVO", "product_id": "...", "variant_id": null, "nome": "Camiseta",
                       "quantidade": 3, "saldo_antes": 1, "saldo_depois": -2 }] },
    { "op_id": "0193a6f2-...", "status": "adiar", "erro": { "code": "TEMPORARIO", "retry_after": 30 } }
  ],
  "licenca": "...",
  "pull_sugerido": true
}
```

| status | Sai da fila? | Significado |
| --- | --- | --- |
| `aplicada` | sim | Gravada agora. |
| `repetida` | sim | Mesmo `op_id` já gravado; devolve o mesmo `server_id`. |
| `pendente` | sim | Gravada, com algo para o lojista conferir (tela Para conferir, ap-34). |
| `rejeitada` | sim, para a lista "Não enviadas" do aparelho | Erro permanente no conteúdo (payload inválido, produto de outra empresa). Nunca por estoque, preço ou limite. Aparece na tela Para conferir com o motivo. |
| `adiar` | não | Erro temporário. O aparelho para o lote nesse ponto e tenta de novo depois de `retry_after`. As seguintes do mesmo aparelho **não** são aplicadas antes dela. |

Mesmo `op_id` com conteúdo diferente: `rejeitada` com `OP_ID_REUSED` (mesma ideia do
`IDEMPOTENCY_KEY_REUSED` do Caixa de hoje).

### Erros do lote inteiro (nada sai da fila)

| HTTP | code | O aparelho faz |
| --- | --- | --- |
| 401 | `TOKEN_EXPIRED` | Renova o token e reenvia o **mesmo** lote. Hoje um 401 perde a venda; aqui não. |
| 403 | `DEVICE_REVOKED` | Para de sincronizar e avisa. |
| 409 | `SEQ_GAP` | Faltou um `device_seq` anterior: reenvia a partir de `esperado_seq` do corpo. |
| 423 | `SYNC_DISABLED` | Sincronização desligada (global por `SYNC_ENABLED` ou da empresa, campo `escopo`; ap-14, seção 1). Guarda e tenta mais tarde. |
| 426 | `CLIENT_TOO_OLD` | Versão abaixo de `MIN_CLIENT_VERSION` (`min_version` no corpo): atualizar o app (a fila fica). |
| 429 / 5xx | | Espera exponencial, com teto de 5 minutos. |

Implementado no ap-12a (migration 500, `sync_ops`), em `POST /companies/:id/sync/push`:

- Idempotência em `sync_ops` (PK `company_id, op_id`) com o hash do conteúdo (sem `device_seq`).
  Reenvio de operação rejeitada devolve a mesma rejeição. A operação crua fica guardada só quando é rejeitada.
- Depois de um `adiar`, as seguintes do lote voltam `adiar` com `AGUARDA_ANTERIOR`.
- Todos os tipos da seção 3 são aplicados: `venda.criar` (ap-12a), `cliente.criar` (ap-13a), `caixa.abrir`,
  `caixa.sangria`, `caixa.suprimento`, `estoque.entrada` e `estoque.ajuste` (ap-13b). Até o ap-13b, `caixa.*` e
  `estoque.*` voltavam `adiar` `TIPO_AINDA_NAO_SUPORTADO` (3600 s) e travavam a fila; app antigo com fila parada assim
  anda sozinho no próximo envio. Tipo fora do contrato (inclusive `caixa.fechar`, D7): `rejeitada` `TIPO_DESCONHECIDO`.
- `SEQ_GAP` também quando o lote pula um número no meio. Primeiro push do aparelho aceita qualquer começo.
- Lote com mais de 100 operações ou 1 MB: 413 `LOTE_GRANDE`. Lote torto: 400 `LOTE_INVALIDO`.
  Sem a migration 500 no banco: 503 `SYNC_NAO_PRONTO` (a fila fica).
- `licenca` é `null` quando a renovação falha (plano sem Caixa, chave ausente); o que foi gravado fica.

## 3. Tipos de operação (fase 1)

### venda.criar (ap-12a)

```json
{
  "sale_id": "0193a6f0-...",
  "itens": [
    { "product_id": "...", "variant_id": null, "quantidade": 2,
      "preco_unit": 19.90, "preco_lista": 24.90, "nome": "Camiseta P",
      "promocao": { "id": "...", "valida_ate": "2026-12-05T23:59:59-03:00" } }
  ],
  "desconto_manual": { "discount_type": "fixed", "discount_value": 5 },
  "pagamentos": [
    { "method": "dinheiro", "value": 20.00, "troco": 0.10 },
    { "method": "crediario", "value": 14.70,
      "crediario": { "parcelas": 3, "primeiro_vencimento": "2027-01-05", "juros_pct": 0 } }
  ],
  "customer_id": null,
  "customer_local_id": "0193a6e9-...",
  "seller_id": "...",
  "seller_name": "Ana",
  "notes": null
}
```

- `sale_id` nasce no aparelho e vira o `sales.id`. É também a chave de idempotência.
- `seller_name` (opcional, até 120 caracteres): o nome de quem vendeu digitado no Caixa, gravado como na venda online.
- **Venda que pode ter entrado online (ap-30):** o app para PC usa como `sale_id` a chave do
  carrinho, a mesma que foi no `Idempotency-Key` da tentativa online. O servidor aplica a venda
  com essa chave: se a tentativa online chegou a gravar (só a resposta se perdeu), devolve
  `repetida` com o `server_id` da venda online e não grava de novo. Se a venda online tem
  **outros** itens (o carrinho mudou depois), a da fila entra como venda nova, com pendência
  `VENDA_ONLINE_PARECIDA` (`sale_id`, `sale_number` da online) para conferir.
- **Preço fixado:** o servidor grava `preco_unit` como veio. Se o preço do cadastro mudou, grava assim mesmo e marca pendência `PRECO_DIVERGENTE`. A promoção vale se `feito_em` estava dentro de `valida_ate`.
- **Estoque (D5, ap-12b):** baixa por delta sem piso. Saldo abaixo de zero depois da baixa: a venda entra igual, com pendência `ESTOQUE_NEGATIVO`. Nunca 409, nunca `rejeitada` nem `adiar` por estoque (nem com "vender sem estoque" desligado na loja).
  ```json
  { "tipo": "ESTOQUE_NEGATIVO", "product_id": "...", "variant_id": null, "nome": "Camiseta",
    "quantidade": 5, "saldo_antes": 2, "saldo_depois": -3 }
  ```
  - Uma pendência por item (produto, ou produto + variante). Várias linhas do mesmo item na venda viram uma: `quantidade` somada, `saldo_antes` antes da primeira baixa, `saldo_depois` depois da última.
  - Com variante, o saldo é o da variante. Saldo que já estava negativo e desceu mais também avisa (`saldo_antes` negativo).
  - Os saldos são os do servidor na hora em que a venda chegou (outras vendas podem ter baixado antes), não os que o aparelho via.
  - Serviço (unidade `srv`) e item sem vínculo (produto/variante apagados) não baixam estoque, logo não geram esta pendência.
- **Apagado no servidor (D5):** produto, variante, cliente ou funcionária que não existem mais no servidor (apagados enquanto o aparelho estava offline) não recusam a venda. Ela entra sem o vínculo, com pendência `PRODUTO_APAGADO` (o item fica com o `nome` que o aparelho mandou, opcional, e sem baixa de estoque), `VARIANTE_APAGADA` (o item entra sem vínculo, como o produto apagado, porque o saldo da variante sumiu junto), `CLIENTE_APAGADO` ou `FUNCIONARIO_APAGADO`. Produto, cliente ou funcionária de outra loja do **mesmo dono** que deixou de ser visível (compartilhamento desligado, loja saiu do grupo ou foi desativada) tem o mesmo tratamento, com `PRODUTO_INDISPONIVEL` / `CLIENTE_INDISPONIVEL` / `FUNCIONARIO_INDISPONIVEL`. Id de empresa de **outro dono** continua `rejeitada` (`PRODUTO_INVALIDO`, `VARIANTE_INVALIDA`, cliente 404): isso é id errado, não mudança. Se o apagado acontecer entre a conferência e a gravação, a operação volta `adiar` (5 s) e entra no reenvio.
- **Pagamento x total:** a soma de `pagamentos[].value` é comparada com o total que o servidor calculou. Diferença acima de 1 centavo: a venda entra igual, com pendência `PAGAMENTO_DIVERGENTE` (`total`, `pago`, `diferenca`), para conferir caixa x Financeiro.
- **Crediário (D6, ap-12c):** exige cliente (`customer_id` ou `customer_local_id`). O limite é conferido no aparelho com o dado local e de novo no servidor; lá nada do crediário recusa a venda: vira pendência. Detalhes no bloco "Crediário offline (ap-12c)" abaixo.
- **Cupom (D6):** `coupon_code` presente → `rejeitada` com `CUPOM_OFFLINE`. O app nem mostra o campo offline (ap-32).
- **NFC-e (D3):** a resposta não traz nota. Depois do COMMIT, o servidor enfileira a emissão (ap-38b) usando `sale_payments`. O cupom impresso offline traz o aviso da fase 1 (ap-38).
- **Caixa:** a venda entra na sessão do servidor ligada ao `sessao_local_id`, não na sessão aberta na hora da chegada.

Implementado no ap-12a: a venda passa pelo mesmo `handleSale` do `POST /pdv/sale`.

- `created_at` = `feito_em`; a data em São Paulo vale para a receita, o carnê e a taxa da maquininha.
  `sale_payments` e `stock_movements` também ficam com a hora da venda. `RELOGIO` (fora da folga): a venda
  entra na hora da chegada, com o `feito_em` original em `sales.feito_em`, e volta `pendente`.
- `sessao_local_id`: se for o id de uma `caixa_sessoes` da empresa (caixa aberto online antes de cair a
  internet), é essa sessão; senão o mapa `sync_sessoes_caixa` (preenchido pelo ap-13b); senão sem sessão.
- `pagamentos[].value` é o que fica no caixa (ou a prazo, no crediário); `troco` não é gravado. Formas aceitas: dinheiro, pix, cartao, debito, crediario.
- `customer_local_id` sem `customer_id` (ap-13a): vira a cliente do servidor pelo mapa do `cliente.criar`
  (detalhes em `cliente.criar`). `customer_id` presente vale mais que o id local. Id local fora do formato UUID:
  `rejeitada` `PAYLOAD_INVALIDO`. Só sem a migration 509 no servidor a venda volta `adiar`
  `CLIENTE_LOCAL_AINDA_NAO` (600 s). O `adiar` `CREDIARIO_OFFLINE_AINDA_NAO` (ap-12a) não existe mais desde o ap-12c:
  app antigo que ficou com venda a prazo parada na fila recebe `aplicada`/`pendente` no próximo envio.
- Produto fora da empresa/grupo → `rejeitada` `PRODUTO_INVALIDO`; variante de outro produto → `VARIANTE_INVALIDA`.
- `seller_id` (ou `user_id` da operação) só vale se o usuário existe; senão fica quem fez o push.
- `ESTOQUE_NEGATIVO` é calculada desde o ap-12b. `PRECO_DIVERGENTE` e `PROMOCAO_VENCIDA` ainda não são calculadas.

#### Crediário offline (ap-12c)

O crediário da venda offline é lançado pelo mesmo caminho da venda online (`createCreditSale`, dentro da
transação da venda): débito na ficha da cliente, "A Receber" no Financeiro, carnê novo "Compra de DD/MM"
e, com mais de 1 parcela ou com vencimento, a agenda de parcelas. Idempotente como o resto da venda
(`sale_id` + `op_id`): reenvio não lança de novo.

```json
{ "method": "crediario", "value": 30.00,
  "crediario": { "parcelas": 3, "primeiro_vencimento": "2027-01-05", "juros_pct": 0 } }
```

- `parcelas`: inteiro de 1 a 500 (teto geral); ausente = 1. `primeiro_vencimento`: `AAAA-MM-DD`, opcional.
  Sem ele, com mais de 1 parcela, o 1º vence um mês depois do **dia da venda** (`feito_em`, em São Paulo),
  não do dia da chegada; com 1 parcela e sem data, como na venda online (sem parcela agendada).
- `juros_pct` (2 = 2%): a taxa que o aparelho mostrou à cliente, sobre o valor a prazo (mesma conta da
  online: total com juros = valor × (1 + taxa), dividido pelas parcelas). Ausente ou `null` = a taxa da loja
  no servidor, como online.
- Mais de uma linha `crediario` na venda: os valores somam; vale a condição da primeira.
- Hora real: débito, "A Receber" e parcelas ficam com `created_at` = hora da venda.
- Caixa e receita: só as outras formas (a entrada). O valor a prazo não entra em `sale_payments` nem na
  receita da venda, como online.
- Formato torto (`parcelas` fora de 1..500 ou não inteiro, data inexistente, `juros_pct` negativo ou acima
  de 1000, `crediario` que não é objeto): `rejeitada` `PAYLOAD_INVALIDO` (erro do aparelho, não do limite).

Conferência no servidor. Nada recusa; tudo vira pendência (a venda entra com o crediário lançado):

| Pendência | Quando | Campos |
| --- | --- | --- |
| `LIMITE_CREDIARIO` | A cliente tem limite (`credit_limit > 0` no perfil de crédito desta loja) e o saldo devedor passou dele com esta venda. Limite 0 = sem limite (como a ficha da cliente). | `customer_id`, `limite`, `valor` (o débito, com juros), `saldo_antes`, `saldo_depois`, `excedente` |
| `CLIENTE_BLOQUEADO` | Crédito da cliente bloqueado à mão. Online isso recusa (422 `CUSTOMER_BLOCKED`); offline, não. | `customer_id`, `motivo` |
| `CREDITO_A_FAVOR_NAO_USADO` | A cliente tinha crédito a favor (troca/devolução) e a venda foi a prazo sem usá-lo. Online recusa (`CREDITO_ANTES_DO_CREDIARIO`). | `customer_id`, `saldo_a_favor`, `valor_crediario` |
| `PARCELAS_ACIMA_DO_MAXIMO` | Mais parcelas que o máximo configurado na loja. As parcelas pedidas são gravadas. Online recusa (`MAX_INSTALLMENTS_EXCEEDED`). | `customer_id`, `parcelas`, `maximo` |
| `CREDIARIO_SEM_CLIENTE` | A cliente não existe mais no servidor (junto de `CLIENTE_APAGADO`/`CLIENTE_INDISPONIVEL`) ou a venda chegou sem cliente. A venda entra **sem** lançamento no crediário; o valor a prazo fica fora do caixa e da receita, para a lojista lançar na cliente certa. | `customer_id` (o que o aparelho mandou, ou `null`), `valor`, `parcelas` |

O score baixo continua só aviso, como online (não vira pendência).

### cliente.criar (ap-13a)

```json
{ "customer_local_id": "0193a6e9-...", "nome": "Maria Souza", "telefone": "11999990000",
  "cpf": "52998224725", "email": "maria@ex.com", "nascimento": "1990-02-01" }
```

- `customer_local_id` (UUID, obrigatório): id que o aparelho deu à cliente. As vendas dela levam
  `customer_local_id` com esse valor. Sem ele (ou fora do formato UUID): `rejeitada` `PAYLOAD_INVALIDO`.
- Os outros campos são opcionais. Aceita também `cpf_cnpj` no lugar de `cpf` e `birth_date` no lugar de
  `nascimento`.
- **Deve vir antes, em `device_seq`, das vendas que a usam.** Se vier depois, nada se perde (abaixo).

**Resposta.**

| Caso | Resultado |
| --- | --- |
| Cliente nova | `aplicada`, `server_id` = o próprio `customer_local_id` (o servidor cria o cadastro com esse id; se o id já estiver em uso no banco, um id novo). |
| Juntada com uma que já existia | `aplicada` (ou `pendente`, abaixo), `server_id` = `merged_into` = id da cliente que já existia, `criterio`: `cpf_cnpj`, `telefone` ou `email`. |
| Reenvio (mesmo `op_id`) | `repetida`, mesmo `server_id` e mesmas pendências. |
| Mesmo `customer_local_id` com outro `op_id` | `aplicada`, mesmo `server_id`, nada criado. |
| Ligou vendas que tinham chegado antes | Campo extra `vendas_ligadas: ["<sale_id>", ...]`. |

O aparelho troca o id local por `server_id` em tudo que guarda (a cópia da cliente). As vendas que ainda
estão na fila **não** precisam ser reescritas: o servidor resolve `customer_local_id` sozinho (abaixo).
Reescrever o payload de uma operação já enviada mudaria o hash e daria `OP_ID_REUSED`.

**Quando junta (regra conservadora: na dúvida, cria e avisa).** A busca é entre as clientes ativas e não
juntadas da empresa e das outras empresas ativas do **mesmo dono** (clientes são do dono, a mesma regra da
venda com `customer_id`: `utils/customerScope.js`).

1. Mesmo CPF/CNPJ (só dígitos, válido): junta, mesmo com nome diferente.
2. Sem documento igual: mesmo telefone (normalizado, `phone_e164`) ou mesmo e-mail (sem caixa), **e** o
   mesmo primeiro nome (sem acento e sem caixa: "Maria" e "maria souza" sim; "Maria" e "Joana", que dividem
   o telefone da casa, não), **e** nenhum documento em conflito (as duas com CPF/CNPJ, diferentes), **e** a
   cliente é da **própria loja** (telefone/e-mail não junta com cliente de loja irmã: o aparelho nunca viu
   essa ficha; vira o item 3). Junta.
3. Telefone ou e-mail igual sem o item 2 (outro primeiro nome, documento diferente, nome vazio no
   aparelho, ou cliente de loja irmã): cria cadastro novo e marca `CLIENTE_PARECIDO`, para a lojista conferir e, se for a mesma
   pessoa, mesclar no CRM (Clientes > duplicados).
4. Vários candidatos com o mesmo documento: primeiro os da própria loja, depois o de mais compras, depois
   o mais antigo.
5. Mais de uma cliente serve no item 2 (duas "Maria" com o mesmo telefone: telefone da loja ou número
   genérico do balcão): só junta se **uma** delas tem o nome inteiro igual; senão cria cadastro novo com
   `CLIENTE_PARECIDO`. O contato não identifica a pessoa, e juntar com a de mais compras poria a venda e o
   crediário na ficha de outra.

Na junção, o cadastro do servidor **não** é sobrescrito. Só campo vazio no servidor (telefone, e-mail,
nascimento) é completado com o do aparelho. Diferença em nome, telefone, e-mail, nascimento, ou CPF que a
do servidor não tem (CPF nunca é completado por junção via telefone/e-mail) → pendência `CLIENTE_JUNTADO`:

```json
{ "tipo": "CLIENTE_JUNTADO", "customer_local_id": "...", "customer_id": "...", "criterio": "cpf_cnpj",
  "diferencas": [ { "campo": "telefone", "aparelho": "11 98888-0002", "servidor": "(11) 99999-0001" } ] }
```

Juntou e nada difere: `aplicada`, sem pendência.

**Nunca recusa por dado (D5).** CPF/CNPJ inválido, telefone com dígitos a mais, e-mail torto, data
inexistente (ou com ano antes de 1900) ou nome vazio: a cliente é criada (ou juntada) sem aquele campo (nome vazio vira "Cliente sem
nome"), com pendência `CLIENTE_DADO_INVALIDO` (`customer_local_id`, `campo`, `valor` que veio, `motivo`).
O limite de clientes do plano também não recusa a cliente criada offline.

**Dois aparelhos ao mesmo tempo.** O `cliente.criar` das lojas do mesmo dono é feito um por vez (trava por
dono no banco): o segundo já enxerga a cliente do primeiro e junta.

**Venda com `customer_local_id`.**

- O servidor guarda o mapa id local → cliente (`sync_clientes_locais`, migration 509, por empresa; vale
  para id local de qualquer aparelho). A venda usa a cliente do mapa; se ela foi juntada a outra pelo CRM
  depois (`merged_into_id`), usa a que ficou. Cliente do mapa apagada no servidor: `CLIENTE_APAGADO`, como
  qualquer cliente apagada.
- Id local que o servidor ainda não conhece (a venda chegou antes do `cliente.criar`, por ordem errada na
  fila ou versão antiga do app): a venda **entra sem cliente**, com pendência
  `CLIENTE_LOCAL_DESCONHECIDO` (`customer_local_id`). Não fica `adiar`: o `cliente.criar` poderia estar
  depois dela na fila e travaria tudo. Quando o `cliente.criar` chegar, a venda é ligada à cliente
  (`vendas_ligadas` na resposta; as compras da cliente são recontadas) e a pendência guardada ganha
  `customer_id` e `resolvida_em` (o reenvio da venda devolve assim).
- Venda a prazo nesse caso: entra também com `CREDIARIO_SEM_CLIENTE` (com `customer_local_id`) e o
  crediário **não** é lançado depois, nem quando a venda é ligada: a lojista lança na ficha da cliente.

**App antigo.** Até o ap-13a o servidor respondia `adiar` (`TIPO_AINDA_NAO_SUPORTADO`, 3600 s) para
`cliente.criar` e `CLIENTE_LOCAL_AINDA_NAO` para a venda com id local. Fila parada assim anda sozinha no
próximo envio, sem mudança no app.

### caixa.abrir, caixa.sangria, caixa.suprimento (ap-13b, ap-37)

```json
{ "sessao_local_id": "0193a6...", "valor_inicial": 150.00, "operador_id": "..." }
{ "sessao_local_id": "0193a6...", "valor": 50.00, "motivo": "troco" }
```

- `sessao_local_id` pode vir no payload ou no envelope da operação (se vier nos dois, têm de ser iguais; até 80
  caracteres). É o mesmo id que as vendas daquela sessão levam no envelope.
- Hora real: a sessão abre com `opened_at` = `feito_em`; sangria/suprimento ficam com `created_at` = `feito_em`.
  `RELOGIO` como na venda.
- **Não existe `caixa.fechar` na fila (D7):** fechar é a rota online de hoje. O app manda a fila inteira antes de
  fechar (senão a sangria offline chega depois e vira `SESSAO_FECHADA`).

**caixa.abrir (ap-13b).** Uma sessão aberta por empresa no servidor (índice único). As aberturas da empresa
são aplicadas uma por vez (trava por empresa), nesta ordem:

1. `sessao_local_id` já conhecido (o mesmo aparelho reenfileirou com outro `op_id`): a mesma sessão, nada criado.
2. `sessao_local_id` é o id de uma `caixa_sessoes` da empresa (caixa aberto online antes de cair a internet):
   liga a ela.
3. Já existe sessão **aberta** (online ou por outro aparelho que chegou antes): o aparelho **junta** nela, mesmo
   que tenha sido aberta depois do `feito_em` ou em outro dia. Resposta com `"juntada": true`. Se a sessão não era
   deste aparelho, pendência `CAIXA_JUNTADO` (`sessao_id`, `aberta_em`, `troco_aparelho`, `troco_sessao`): o
   servidor **não** soma o troco do segundo aparelho (duas gavetas: a lojista lança um suprimento; mesma gaveta:
   somar duplicaria).
4. Nenhuma aberta: cria a sessão (troco = `valor_inicial`, `opened_by` = `user_id` da operação ou quem fez o push,
   responsável = `operador_id` se for funcionária da loja, ou usuária ligada a uma). Se uma sessão fechada
   terminou depois do `feito_em` (outro PC abriu e fechou online enquanto este estava offline), a nova abre na hora
   desse fechamento, com pendência `CAIXA_SOBREPOSTO` (`feito_em`, `aberta_em`): janelas sobrepostas contariam a
   mesma venda sem sessão nos dois fechamentos. Caixa desligado na loja: abre igual, com `CAIXA_DESLIGADO`.

`server_id` = id da sessão no servidor. O mapa `sessao_local_id` → sessão (`sync_sessoes_caixa`, migration 500) é o
que a venda offline usa: venda com o `sessao_local_id` de um aparelho que juntou cai na sessão única. Troco torto
(negativo, texto): abre com 0 e pendência `CAIXA_DADO_INVALIDO`. Sem `sessao_local_id`: `rejeitada` `PAYLOAD_INVALIDO`.

**caixa.sangria / caixa.suprimento (ap-13b).** Sessão = a do `sessao_local_id` (mesma regra da venda).
Nunca recusada por regra de caixa:

- sessão **fechada** no meio do caminho: o movimento entra nela (é onde o dinheiro saiu), com pendência
  `SESSAO_FECHADA` (`sessao_id`, `fechada_em`, `valor`). O snapshot do fechamento não muda; o detalhe da sessão
  passa a listar o movimento;
- sangria maior que o dinheiro que o sistema vê na gaveta (online seria 422): entra, com `SANGRIA_ACIMA_DO_CAIXA`
  (`valor`, `em_caixa`);
- `sessao_local_id` desconhecido: entra na sessão aberta da empresa com `SESSAO_LOCAL_DESCONHECIDA`; sem sessão
  aberta, nada é gravado no caixa e a operação fica `pendente`, sem `server_id`, com `MOVIMENTO_SEM_SESSAO`
  (`movimento`, `valor`, `motivo`, `feito_em`) para a lojista lançar.

`server_id` = id do `caixa_movimentos`. `valor` zero, negativo, não número ou acima de 1 milhão: `rejeitada`
`PAYLOAD_INVALIDO`.

**Chave de repetição (ap-36b, migration 533).** `chave_online` (UUID, opcional) = o `Idempotency-Key` da
tentativa online (`POST /caixa/movimentos`) que estourou o prazo antes de ir para a fila. Se um movimento com essa
chave já existe na empresa, a operação é `aplicada` com o `server_id` dele e nada é gravado de novo; senão grava,
com a chave (e o online que chegar depois com ela devolve 200 `idempotent_replay`). `chave_online` que não é UUID:
`rejeitada` `PAYLOAD_INVALIDO` (`campo: chave_online`).

### estoque.entrada e estoque.ajuste (ap-13b; antes ap-36)

```json
{ "product_id": "...", "variant_id": null, "delta": 12, "custo_unit": 8.50, "nota": "123", "supplier_id": null }
{ "product_id": "...", "variant_id": null, "delta": -2, "motivo": "quebra" }
{ "product_id": "...", "variant_id": null, "contado": 8, "saldo_visto": 5, "motivo": "conferência" }
```

Sempre delta. `nome` (opcional) é o nome que o aparelho mostrou, para a pendência.

- **estoque.entrada:** a mesma entrada de mercadoria do online (`POST /products/:pid/stock-entries`): soma no
  produto ou na variante, custo médio ponderado (com `custo_unit`; `atualizar_custo: false` não mexe no
  `cost_price`), fornecedor por `supplier_id` (só existente; apagado: entra sem fornecedor, `FORNECEDOR_APAGADO`),
  `lote`/`validade` opcionais. `delta` (ou `quantidade`) maior que zero. Movimento `in`/`entrada` com
  `created_at` = `feito_em`, `reference_id` = `op_id` e nota "Entrada offline". `server_id` = id do movimento.
  `chave_online` (UUID, opcional, ap-36b): o `Idempotency-Key` da tentativa online que estourou o prazo. Se a
  online gravou (movimentos `entrada` com `reference_id` = a chave), a operação é `aplicada` com o id de um deles e o
  estoque não muda; numa grade, todas as operações da mesma entrada levam a mesma chave. A da fila grava a chave em
  `stock_movements.chave` (533): a online com essa chave que chegar depois devolve 200 `idempotent_replay`.
  Chave já usada em outro produto (online) ou sangria com outro tipo/valor: 409 `IDEMPOTENCY_KEY_REUSED`.
- **estoque.ajuste:** o mesmo ajuste da conferência de estoque, sem piso (PR 1201). `delta` com sinal, ou
  `contado` + `saldo_visto` (o saldo que o aparelho via ao contar): o servidor aplica `contado - saldo_visto` sobre
  o saldo **atual** (venda que chegou no meio fica mantida). Movimento `adjustment` (quantidade positiva),
  `reference_type` `ajuste_offline`, `reference_id` = `op_id`, nota "Ajuste offline: -2 · motivo". Só produto
  desta loja: produto compartilhado de outra loja do grupo não é ajustado aqui (`PRODUTO_DE_OUTRA_LOJA`,
  `loja_dona`), nem serviço (`SERVICO_SEM_ESTOQUE`).
- **D5:** saldo abaixo de zero depois da operação: aplicada igual, `pendente` com `ESTOQUE_NEGATIVO` (mesmo formato
  da venda; `quantidade` = o delta, com sinal).
- **O que mudou no servidor** não recusa: a operação fica `pendente`, **sem mexer no estoque** e sem `server_id`,
  com uma pendência que diz o que não foi aplicado (`operacao`, `delta`): `PRODUTO_APAGADO`, `PRODUTO_INDISPONIVEL`,
  `VARIANTE_APAGADA` (mesma conferência da venda), `VARIANTE_INATIVA`, `GRADE_DIVERGENTE` (o produto ganhou ou
  perdeu cor/tamanho), `PRODUTO_DE_OUTRA_LOJA`, `SERVICO_SEM_ESTOQUE`.
- **Acesso:** o push não dá ao login mais do que ele tem online. Vale **quem fez o push** (o token; `user_id` da
  operação é só atribuição e o PIN não é login), com as regras das rotas online: "estoque só consulta" não dá
  entrada; ajuste só de quem mexe no estoque (dono, admin, ou membro sem `estoque_consulta` e sem `estoque: false`).
  Sem acesso a operação não é recusada: fica `pendente`, **sem mexer no estoque** e sem `server_id`, com
  `SEM_PERMISSAO_ESTOQUE` (`operacao`, `delta`). Quem não vê custo não grava custo (como online): a entrada entra
  sem o `custo_unit`, com `CUSTO_NAO_APLICADO` (sem o valor). O app não deve oferecer entrada/ajuste offline a
  quem não tem o acesso.
- `rejeitada`: payload torto (`PAYLOAD_INVALIDO`), produto de outro dono (`PRODUTO_INVALIDO`), variante de outro
  produto (`VARIANTE_INVALIDA`).

Idempotência (as cinco): a operação e a linha em `sync_ops` entram na mesma transação; reenvio devolve `repetida`
com o mesmo `server_id`, sem gravar de novo. Migration pendente ou falha temporária: `adiar` (nada se perde).

### O que não vai pela fila

Fechar caixa, cancelar venda, troca e devolução, cupom, NFC-e e qualquer cadastro que não
seja cliente. O app mostra essas funções desligadas enquanto offline (ap-03 e ap-32).

## 4. Descida

### GET /sync/snapshot (ap-09)

Primeira carga e recarga depois de cursor inválido (400 `CURSOR_INVALIDO` ou 410
`CURSOR_EXPIRED`). Paginado por entidade e por id:
`GET /companies/:id/sync/snapshot?entidade=produtos&pagina=<token>&limite=500` (limite 1 a 1000),
com `X-Aura-Device` e `X-Aura-App`.

Entidades: `produtos`, `variantes`, `categorias`, `clientes`, `vendedores` (com `pin`, ap-33). Só desce o que está
ativo e é da própria empresa (produto e variante: `company_id` da empresa, por enquanto sem o
compartilhado de outra loja do grupo, que não vende offline; cliente: ativo e não juntado a outro;
vendedor = `employees` ativo).

**Cliente criada offline (ap-13a).** Toda `cliente` (carga e pull) desce com `dados.ids_locais`: os
`customer_local_id` (de qualquer aparelho da empresa) que viraram ela no `cliente.criar`, ou `[]`. O
aparelho, ao gravar a cliente, apaga a cópia local (`local = 1`) com qualquer desses ids e troca o id
local pelo do servidor no que guarda. É a rede de segurança para a resposta do push que se perdeu: o
`cliente.criar` grava `cliente`/`upsert` na lista de mudanças (também quando juntou com uma que já existia),
então a cliente desce de novo no próximo pull. Cliente juntada com a de **outra loja do mesmo dono** não
desce (a descida é só da própria empresa): o aparelho fica com a cópia local, já com o `server_id`.

**Crediário da cliente (ap-30b, migration 530).** Toda `cliente` (carga e pull) desce com
`dados.crediario`, o crédito dela **nesta loja** (o mesmo `company_id` que o servidor usa na venda
offline, `conferirCrediario`):

```json
"crediario": { "limite": 500.00, "saldo_devedor": 100.00, "bloqueado": false, "motivo_bloqueio": null }
```

- `limite`: `credit_limit` do perfil desta loja. **0 = sem limite** (como a ficha). Sem perfil: 0.
- `saldo_devedor`: saldo do razão (`customer_credit_balances`) desta loja. Negativo = crédito a favor.
- `bloqueado` / `motivo_bloqueio`: bloqueio manual (`status = 'blocked'`). Online recusa a venda.
- Mudou o crédito (venda a prazo, pagamento, estorno, troca, unificação, limite, bloqueio): o gatilho
  `sync_registrar_crediario()` (migration 530, em `customer_credit_transactions` e
  `customer_credit_profiles`) grava `cliente`/`upsert`, e a cliente desce de novo no pull. Perfil que só
  mudou `credit_used`, score ou contadores não grava. Lançamento desta loja numa cliente de **outra**
  loja do mesmo dono não grava (essa cliente não desce aqui).
- Cliente que desceu antes do ap-30b fica sem `crediario` até descer de novo: o aparelho trata como
  "não sei" (não bloqueia; o servidor confere na chegada).
- O fim do pull (`tem_mais: false`) traz também `"crediario_loja": { "max_parcelas": 12, "juros_pct": 2.5 }`
  (`credit_plan_configs`; sem linha: o teto geral 500 e juros 0; tabela ausente: campo omitido). O
  aparelho guarda a última recebida.
- **Saldo no aparelho** = `saldo_devedor` + o crediário das vendas da fila ainda não confirmadas para a
  cliente (com juros quando a venda tem mais de 1 parcela ou vencimento, como `createCreditSale`):
  duas vendas offline não usam o mesmo limite.

```json
{ "entidade": "produtos",
  "itens": [ { "id": "...", "dados": { "name": "Camiseta", "price": 50, "barcode": "789...", "stock_qty": 3, "...": "..." }, "atualizado_em": "..." } ],
  "proxima_pagina": "<token ou null>",
  "cursor": "<opaco, só na 1ª página>" }
```

- **O cursor do primeiro pull é o da primeira página da primeira entidade.** Ele é lido antes
  da página; tudo que mudar depois vem no pull (um upsert repetido é inofensivo).
- O produto desce com `stock_min` (estoque mínimo, ap-36b) para o alerta offline.
- Produto e variante já descem com o saldo (`stock_qty`, e `stock_fraction` no produto): não há
  entidade de saldo separada na carga.
- Página torta → 400 `PAGINA_INVALIDA` (recomeçar a entidade). Entidade desconhecida → 400
  `ENTIDADE_INVALIDA`.
- **Recarga** (depois de 400 `CURSOR_INVALIDO` ou 410 `CURSOR_EXPIRED`): a carga só traz o que
  existe, nunca `remover`. O aparelho apaga a cópia do cadastro (produtos, variantes, categorias,
  clientes, vendedores, saldos) antes de aplicar a carga nova. A fila de saída nunca é apagada.

### GET /sync/pull?cursor=<opaco>&limite=500 (ap-08b, ap-09)

```json
{
  "mudancas": [
    { "entidade": "produto", "acao": "upsert", "id": "...", "dados": { } },
    { "entidade": "produto", "acao": "remover", "id": "..." },
    { "entidade": "saldo", "acao": "upsert", "id": "product:...|variant:null", "dados": { "stock_qty": -2 } }
  ],
  "cursor": "<opaco>",
  "tem_mais": false,
  "licenca": "..."
}
```

- Entidades da fase 1: `produto`, `variante`, `categoria`, `cliente`, `vendedor`, `promocao`, `forma_pagamento`, `config_caixa`, `saldo`. O limite do crediário desce dentro da `cliente` (`dados.crediario`, ap-30b), não como entidade própria.
- **Cadastro e saldo separados** (ap-08a, ap-10): saldo muda a cada venda e não pode arrastar o cadastro inteiro. Saldo tem gatilho próprio (abaixo).
- `remover` vale também para arquivado (`is_active = false`) e para o que mudou de empresa.
  **`remover` de produto remove as variantes dele e os saldos delas no aparelho.** E todo `upsert` de produto desce
  junto as variantes ativas dele (reativar o produto não gera linha das variantes).
- Ordem fixa no lote: upserts de categoria, produto, variante, saldo, cliente, vendedor; depois os
  removers, variante antes de produto. Por causa das variantes que descem junto, um lote pode
  passar de `limite`.
- **Cursor seguro** (ap-08b): o servidor só entrega até a menor transação ainda aberta (`pg_snapshot_xmin`). Uma transação atrasada nunca é pulada. Regra exata abaixo.
- `410 CURSOR_EXPIRED`: o aparelho refaz o snapshot.
- **O servidor não confia na ação da lista** (ap-09): para cada item que apareceu, lê o estado
  atual. Existe, ativo e visível → `upsert` com `dados` (os mesmos campos da carga, produto e
  variante com o saldo); senão → `remover`. Várias linhas do mesmo item no lote viram uma.
  `saldo` traz só `stock_qty` (e `stock_fraction` no produto) de item que ainda desce.
- `licenca` (renovada) vem quando `tem_mais` é `false` e a última tem mais de 1 hora; senão
  `null` (o aparelho fica com a que tem).
- **Saldo no aparelho** = saldo do servidor + operações locais ainda não confirmadas. O aparelho reaplica a fila sobre o valor que desceu.

#### Cursor seguro: a regra (ap-08b)

`seq` sai do BIGSERIAL no INSERT, não no COMMIT: a transação A grava `seq` 10 e demora, B grava
`seq` 11 e commita. Quem guardou "li até 11" perde o 10. Filtrar por `xid < xmin` e seguir em
ordem de `seq` também perde: se B ganhou o `xid` antes de A, a linha de B passa no filtro com A
ainda aberta. Por isso a ordem da descida é a da **transação**, não a do `seq`:

1. **Horizonte** = `pg_snapshot_xmin(pg_current_snapshot())`. Só saem linhas com `xid < horizonte`
   (transações já terminadas; esse conjunto não muda mais).
2. **Ordem e cursor** = par `(xid, seq)`. O cursor guarda o par da última linha entregue; o
   próximo pull pega `(xid, seq) > cursor`, em ordem `(xid, seq)`, até `limite`.
3. Linha que ainda vai aparecer é de transação aberta ou futura, logo tem `xid >= horizonte >`
   `xid` do cursor: cai depois do cursor e não é pulada; o que já passou não se repete.

Consequências:

- Dentro de uma transação as linhas saem em ordem de `seq`; entre transações, em ordem de `xid`.
  O `seq` da resposta pode vir menor que um já recebido: o aparelho **não** usa `seq` como cursor,
  só o `cursor` opaco.
- Uma transação que gravou e ficou aberta segura a descida de todos até terminar: o pull volta
  vazio (`tem_mais: false`), sem erro, e anda quando ela acabar. Leitura sem gravação não segura.
- `tem_mais: true` = há mais linhas prontas agora (pedir de novo já). `false` não garante que
  nada está a caminho.
- Pull vazio devolve o mesmo posicionamento; o aparelho guarda sempre o `cursor` recebido.
- Ler sempre no primário (réplica tem outro horizonte).

**Formato do cursor** (opaco para o aparelho): `<payload base64url>.<HMAC-SHA256 base64url>`, com
payload `{ "v": 1, "x": "<xid>", "s": "<seq>" }`. O HMAC usa `JWT_SECRET` e cobre a `company_id`
da URL. Sem cursor = desde o começo. Cursor malformado, adulterado, de outra versão ou de outra
empresa → **400** `{ "code": "CURSOR_INVALIDO", "motivo": "formato" | "assinatura" | "versao" }`:
o aparelho refaz o snapshot. (A consulta sempre filtra `company_id`, então nem um cursor válido
de outra empresa vazaria dados.)

**Limpeza e `410 CURSOR_EXPIRED`:** um job diário (04h BRT, `src/jobs/syncChangesLimpezaJob.js`)
apaga da `sync_changes` as linhas com mais de `SYNC_CHANGES_RETENCAO_DIAS` (padrão 30, nunca menos
de 8, acima dos 7 dias offline da licença) e grava por empresa, em `sync_changes_poda` (migration
504), a maior posição `(xid, seq)` apagada. Cursor antes dessa posição (inclusive "sem cursor")
→ **410** `{ "code": "CURSOR_EXPIRED" }`: o aparelho, ou o leitor do Marketplaces, refaz o
snapshot. Ao restaurar o banco a partir de dump lógico (o xid recomeça), apagar `sync_changes` e
`sync_changes_poda` junto: uma marca com xid antigo daria 410 para todo cursor novo.

**O snapshot (ap-09)** pega o cursor inicial com `cursorDoInstante` **antes** de ler a primeira
página: posição `(horizonte, 0)`. Toda transação com `xid < horizonte` já terminou, então qualquer
página lida depois (de qualquer entidade) enxerga o efeito dela; o resto vem no pull (repetir um
upsert é inofensivo).

Backend: `src/services/sync/cursor.js` (`lerMudancas(db, companyId, cursor, limite)` →
`{ mudancas, proximo_cursor, tem_mais }`; `limite` 1 a 1000, padrão 500; tabela ausente → 503
`MIGRATION_PENDENTE`). Índice `(company_id, xid, seq)` na migration 503. A rota `GET /sync/pull`
(com `dados`, licença e `freioDaSync()`) é do ap-09.

### Gatilho único de saldo (ap-10, migration 502)

Toda mudança de saldo, venha de onde vier (PDV, venda offline, entrada de nota,
conferência, transferência, cancelamento, edição manual, script), passa por **um**
ponto no banco: a função `sync_registrar_saldo()`, ligada a um gatilho por tabela.

| Tabela | Gatilho | Colunas |
| --- | --- | --- |
| `products` | `trg_sync_saldo_produto` (AFTER INSERT OR UPDATE OF) | `stock_qty`, `stock_fraction` |
| `product_variants` | `trg_sync_saldo_variante` (AFTER INSERT OR UPDATE OF) | `stock_qty` |

- Grava em `sync_changes` uma linha `tipo='saldo'`, `acao='upsert'`, `entidade` `produto` ou
  `variante`, `entidade_id` = a linha que mudou, `pai_id` = produto da variante.
- **Só quando muda de fato** (`IS DISTINCT FROM`). INSERT só grava se nasce com saldo ≠ 0
  (sem linha de saldo = 0). DELETE e arquivar não são saldo: o `remover` de cadastro cobre.
- Variante sem `company_id`: a empresa vem do produto (como no 496).
- **A linha não carrega o valor.** Quem lê busca o saldo atual (estado, não delta). Por isso
  linhas repetidas são inofensivas e o gatilho não coalesce: o leitor colapsa por
  `(entidade, entidade_id)`. A venda rápida já agrupa os itens do mesmo produto num UPDATE só.
- Saldo pode ser negativo (D5): sem piso, sem CHECK.
- Barato: só comparação de colunas, 1 SELECT por PK (variante) e 1 INSERT. Sem `to_jsonb`.
- No pull, a linha vira `{ "entidade": "saldo", "id": "product:<pai ou id>|variant:<id ou null>",
  "dados": { "stock_qty": ... } }` (ap-09). Saldo de item que o aparelho não tem (arquivado,
  fora da visibilidade) é ignorado pelo pull.

**Marketplaces.** O projeto Marketplaces **não cria gatilho próprio** em `products` ou
`product_variants`. Ele lê `sync_changes WHERE tipo = 'saldo'` com o próprio cursor
(par `(xid, seq)`, a mesma regra do cursor seguro do ap-08b; pode usar `lerMudancas` filtrando `tipo = 'saldo'`), busca o saldo atual de cada item e
chama `updateStock` do adaptador (Mercado Livre, Shopee) para os anúncios vinculados com
`sync_stock` ligado. Nada de HTTP dentro da transação da venda. Precisa de mais um consumidor?
Lê a mesma lista. Precisa mudar o que conta como saldo? Muda `sync_registrar_saldo()`, nunca
um segundo gatilho. Atenção à limpeza de `sync_changes` (job diário, retenção de 30 dias): o
leitor do Marketplaces precisa de um caminho de recarga (reler o saldo de todos os anúncios)
quando receber `410 CURSOR_EXPIRED`, ou quando o cursor dele ficar antes da marca da empresa em
`sync_changes_poda`.

### PIN do operador (ap-33, migration 505)

No app para PC a loja já está logada (sessão de 30 dias, banco local cifrado). Quem opera o
Caixa é uma vendedora (`employees`; a venda leva `employee_id`). Trocar de operador é tocar no
nome dela e digitar um **PIN de 4 dígitos**, inclusive sem internet.

**Modelo de ameaça.** O PIN é um interruptor de operador, não uma fechadura: impede uma
vendedora de vender no nome da outra no balcão. Não protege contra quem tem o computador e o
banco local (10.000 combinações; achar o PIN a partir do verificador leva minutos, seja qual for
o hash). O PIN **nunca** vale como login: nenhuma rota aceita PIN no lugar da senha.

**Guardado no servidor** (`employee_pins`, uma linha por vendedora): só
`PBKDF2-SHA256(pin, sal de 16 bytes, 600.000 iterações)`, 32 bytes. Nunca o PIN, e o hash não
desce. PBKDF2 porque o aparelho confere no WebCrypto do Electron, que não tem scrypt.

**Rotas** (`/companies/:id/sync/pins`, sem `X-Aura-Device`: o painel web também usa):

| Rota | Quem | Resposta |
| --- | --- | --- |
| `GET /` | qualquer membro | `{ pronto, pode_gerir, vendedoras: [{ employee_id, nome, eu, pode_mexer, tem_pin, pin_definido_em }] }` |
| `PUT /:employeeId` `{ "pin": "2580" }` | a própria (`employees.user_id`) ou dono/admin | `{ employee_id, tem_pin: true }` |
| `DELETE /:employeeId` | a própria ou dono/admin | `{ employee_id, tem_pin: false }` |

Erros: 400 `PIN_INVALIDO` (não são 4 números), 400 `PIN_FRACO` (todos iguais ou em sequência:
`1111`, `1234`, `9876`), 403 `SOMENTE_PROPRIA_OU_DONO`, 404 `VENDEDORA_NAO_ENCONTRADA` (de outra
empresa ou inativa), 503 `MIGRATION_PENDENTE` (sem a tabela; o GET responde `pronto: false`).

**Na descida** o `vendedor` (snapshot `vendedores` e pull) ganha `dados.pin`:

```json
{ "v": 1, "algoritmo": "pbkdf2-sha256", "iteracoes": 600000, "sal": "<base64url>",
  "verificador": "<base64url>" }
```

ou `null` sem PIN. `verificador = HMAC-SHA256(chave = hash, "aura-pin-v1|<device_id>|<employee_id>")`:
é **deste aparelho** (o `X-Aura-Device` do pedido). O aparelho confere refazendo o PBKDF2 com o
PIN digitado, o HMAC com o próprio `device_id` e o `employee_id`, e comparando. Um banco local
copiado não confere em outro aparelho nem revela o hash do servidor.

- Definir, trocar ou apagar o PIN grava `vendedor`/`upsert` na `sync_changes` (gatilho
  `trg_sync_pin`): o vendedor desce de novo no próximo pull, com o `pin` atual.
- Sem a tabela (migration 505 pendente), o vendedor desce com `pin: null` (o servidor tenta de
  novo a cada 10 minutos).
- No aparelho, errar o PIN 5 vezes seguidas trava a vendedora por 30 s (só para o balcão; não é
  barreira contra quem tem o banco).

## 5. Pendências (tela Para conferir)

| tipo | Quando |
| --- | --- |
| `ESTOQUE_NEGATIVO` | A venda deixou o saldo abaixo de zero (D5). |
| `PRECO_DIVERGENTE` | Preço da venda diferente do cadastro na hora em que chegou. |
| `PROMOCAO_VENCIDA` | Promoção usada fora da validade pelo relógio do servidor. |
| `LIMITE_CREDIARIO` | Venda a prazo acima do limite do cliente (D6). |
| `CLIENTE_JUNTADO` | Cliente criada offline foi juntada com uma que já existia e algum dado difere (ap-13a). |
| `CLIENTE_PARECIDO` | Cliente criada offline com o telefone/e-mail de outra, mas outro nome ou documento: criada à parte (ap-13a). |
| `CLIENTE_DADO_INVALIDO` | Campo da cliente criada offline que não pôde ser gravado (CPF inválido etc.), com o valor que veio (ap-13a). |
| `CLIENTE_LOCAL_DESCONHECIDO` | Venda com `customer_local_id` que o servidor ainda não conhecia; entra sem cliente e é ligada quando a cliente chegar (ap-13a). |
| `CAIXA_JUNTADO` | Caixa aberto offline juntado com a sessão já aberta na empresa; confira o troco (ap-13b). |
| `CAIXA_SOBREPOSTO` | Caixa aberto offline antes do último fechamento: abriu na hora do fechamento (ap-13b). |
| `CAIXA_DESLIGADO` / `CAIXA_DADO_INVALIDO` | Caixa aberto offline com o módulo desligado / troco inválido (ap-13b). |
| `SESSAO_FECHADA` | Sangria/suprimento offline que chegou depois do fechamento da sessão (ap-13b). |
| `SANGRIA_ACIMA_DO_CAIXA` | Sangria offline maior que o dinheiro que o sistema via na gaveta (ap-13b). |
| `SESSAO_LOCAL_DESCONHECIDA` / `MOVIMENTO_SEM_SESSAO` | Sangria/suprimento de sessão que o servidor não conhece: na sessão aberta / não gravada (ap-13b). |
| `GRADE_DIVERGENTE`, `VARIANTE_INATIVA`, `PRODUTO_DE_OUTRA_LOJA`, `SERVICO_SEM_ESTOQUE`, `FORNECEDOR_APAGADO` | Entrada/ajuste de estoque offline não aplicado (ou sem fornecedor) porque o cadastro mudou (ap-13b). |
| `SEM_PERMISSAO_ESTOQUE` / `CUSTO_NAO_APLICADO` | Entrada/ajuste offline enviado por login que não grava estoque online: não aplicado / entrada aplicada sem o custo (ap-13b). |
| `RELOGIO` | `feito_em` incoerente com a hora do servidor. |
| `REJEITADA` | Operação que o servidor não pôde gravar, com o motivo. |

Pendências ficam em `sync_ops.pendencias` (operação `pendente`); a operação `rejeitada` também
aparece na tela, como `REJEITADA` ("Não enviadas"). O "Conferido" é por operação (ap-34,
migration 510: `sync_ops.conferido_em` / `conferido_por`). Rotas, sempre em `/companies/:id`
(multi-CNPJ: o consolidado chama uma vez por loja):

| Rota | O quê |
| --- | --- |
| `GET /sync/pendencias` | `situacao=aberta` (padrão) ou `conferida`, `device_id`, `limit` (até 200), `antes` (o `proximo` da página anterior). Devolve `itens[]` (`op_id`, `status`, `recebido_em`, `feito_em`, `aparelho`, `enviado_por_nome`, `venda {id, numero, total, status, cliente_nome}`, `pendencias[]` com `cliente_nome`/`nome` atuais, `resumo` da rejeitada, `conferido_em`, `conferido_por_nome`), `abertas`, `contagem` por tipo e `aparelhos` (só na 1ª página das abertas), `proximo`, `pode_conferir`, `pronto`. |
| `GET /sync/pendencias/resumo` | `{ abertas, pode_conferir, pronto }` para o contador do menu. |
| `POST /sync/pendencias/:opId/conferir` | Marca a operação. Idempotente (`ja_estava: true` na 2ª vez, mantém quem marcou primeiro). 404 `PENDENCIA_NAO_ENCONTRADA` para op aplicada, de outra empresa ou inexistente. |

Quem vê: dono, admin e membro com Estoque, Vendas ou Financeiro (senão 403 `SEM_PERMISSAO`;
"Estoque só consulta" sozinho não vê, a lista tem valores). Quem marca: dono, admin e quem tem Estoque. Sem a 510 a lista
sai com tudo aberto (`pronto: "sem_conferencia"`) e o POST responde 503 `MIGRATION_PENDENTE`.

## 6. Telemetria (ap-15)

Cada push e pull grava, por aparelho: tamanho da fila, idade da operação mais velha,
idade do último pull e pendências abertas. É o painel de suporte do piloto (ap-40).

**Implementado no ap-15 (migration 508, `services/sync/saudeAparelhos.js`):**

- O aparelho pode contar a própria fila (tudo **opcional**; aparelho antigo não manda e nada muda):
  - `POST /sync/push`: campos `fila` (inteiro >= 0, operações esperando para subir, contadas
    antes do lote) e `fila_desde` (ISO com fuso, a operação mais velha ainda na fila) no corpo,
    ao lado de `device_id` e `ops`. Não entram no hash das operações.
  - `GET /sync/pull` e `GET /sync/snapshot`: `?fila=N&fila_desde=<ISO>`.
  - Nada de cabeçalho novo (sem mudar o preflight de CORS). A versão vem do `X-Aura-App`.
- O servidor guarda em `sync_devices`: `ultimo_push_em` (push que deu certo), `ultimo_pull_em`
  (pull/snapshot que deu certo; pull ocioso regrava no máximo 1x por minuto),
  `fila_reportada` / `fila_reportada_em` / `fila_mais_antiga_em`, `ultimo_push_resumo`
  (contagem por status do último lote, inclui `adiar`), `ultimo_erro_code` / `ultimo_erro_em`
  (lote recusado inteiro com 4xx, ex.: `SEQ_GAP`) e a `app_version` do `X-Aura-App` em todo contato.
  Registrar nunca muda a resposta nem derruba a sync. Sem a 508, não registra nada.
- `GET /sync/devices` para **dono ou admin** traz, em cada aparelho, `saude`:

```json
"saude": {
  "ultimo_push_em": "...", "ultimo_pull_em": "...", "ultima_sincronizacao_em": "...",
  "fila_reportada": 3, "fila_reportada_em": "...", "fila_mais_antiga_em": "...",
  "ultimo_lote": { "aplicada": 2, "repetida": 0, "pendente": 1, "rejeitada": 0, "adiar": 0 },
  "ultimo_erro": { "code": "SEQ_GAP", "em": "..." },
  "operacoes": { "aplicadas": 120, "pendentes": 4, "rejeitadas": 1,
                 "pendentes_7d": 2, "rejeitadas_7d": 0, "ultima_em": "..." }
}
```

  `ultimo_erro` só vem quando é mais novo que o último push bom (senão `null`). `operacoes`
  conta `sync_ops` (500) por status. Outros papéis recebem a lista sem `saude`.

## 7. Perguntas em aberto para o Teo

1. Lote de 100 operações e 1 MB: cabe no limite do Railway e do body-parser de hoje?
2. `rejeitada` vai para uma lista "Não enviadas" no aparelho. Basta, ou o servidor também guarda a operação crua para o suporte?
3. Crediário offline com parcelas geradas no aparelho ou no servidor? Proposta: o aparelho manda só `parcelas`, `primeiro_vencimento` e `juros_pct`; o servidor gera as parcelas com `createCreditSale` como hoje.
4. Promoção: o aparelho manda o id e a validade que viu. O servidor confia no `feito_em` ou no `recebido_em` para decidir `PROMOCAO_VENCIDA`?

## 8. Série de NFC-e por computador (ap-54a, migrations 526 e 528)

Fase 5, primeiro passo. Parecer do contador (Caio, 09/12): loja que emite NFC-e, sem internet,
emite em **contingência offline** (`tpEmis=9`) assinada no próprio computador, imprime o DANFE na
hora e transmite até o próximo dia útil (SP: Portaria SRE 40/2024). Em SP, a Resposta à Consulta
Tributária 32727/2025 (item 7) orienta registrar no livro RUDFTO o **início de cada série nova**, uma
vez por série (parecer da Célia, 20/12/2026; a citação "Resolução Conjunta" da 1ª versão estava
errada). A contingência em si não pede termo: motivo e hora vão dentro da nota (Ajuste SINIEF
19/16, cláusula 11ª). Este card
só prepara a numeração: cada computador ganha uma série só dele, com contador próprio, para dois
computadores offline nunca gerarem a mesma série+número. Certificado no cofre (ap-54b), assinatura
do XML no aparelho (ap-55a), emissão em contingência (ap-55b) e transmissão (ap-55c) vêm depois.

**A emissão online não muda:** segue com `nfce_config.serie_nfce`/`next_number` e
`serie_sefaz_sp`/`next_number_sefaz_sp`, por empresa.

### Regras (no banco, funções da migration 526)

| Regra | Como |
| --- | --- |
| Uma série por computador, para sempre | `nfce_series_aparelho` (PK `device_id`, `UNIQUE (company_id, serie)`). A série de um computador não muda. |
| Faixa | **101 a 889** (migration 528; a 526 usava 3–889, e nenhuma série tinha sido dada em produção). As séries baixas ficam para a emissão online e longe do que outro emissor costuma ter usado antes de a loja chegar à Aura, que a Aura não enxerga. |
| Nunca colide com a online | A automática pula a série atual da online (`serie_nfce`, `serie_sefaz_sp`) e toda série que já apareceu numa NFC-e da empresa (`nfce_emissions`, tipos que não são NF-e 55; NF-e 55 tem numeração própria por modelo). |
| Nunca reaproveita | Computador bloqueado mantém a linha e a série. Reinstalar o app = computador novo = série nova. |
| Caminho inverso travado | Gatilho em `nfce_config` (só em INSERT ou UPDATE das colunas de série): mudar `serie_nfce`/`serie_sefaz_sp` para a série de um computador dá erro `SERIE_DE_APARELHO` (as rotas `POST /nfce/config` e `PUT /admin/aura-notas/:id/fiscal` respondem 409). O incremento do contador online não passa pelo gatilho. |
| Sem corrida | Atribuir e mudar a série online tomam o mesmo advisory lock da empresa; reservar números trava a linha da série (`FOR UPDATE`). |

**Quando a série é dada:** no cadastro (`POST /sync/devices`) se a empresa emite NFC-e
(`nfce_config.is_active`); se a empresa passa a emitir depois, na próxima renovação da licença
(`/renovar`, push e pull). O dono/admin também pode atribuir à mão. Nada disso derruba o cadastro
ou a renovação: sem a 526 ou com erro, `nfce_serie: null`.

### Números: blocos reservados no servidor

O design mais simples que é seguro: a série é **exclusiva** do computador, então só ele numera
nela. O servidor guarda a marca d'água (`proximo_numero`) e entrega **blocos** `[inicio, fim]`;
o computador usa os números do bloco em ordem e pede o próximo bloco enquanto está online, antes
de acabar (proposta: pedir quando sobrarem menos de 50). Um número nunca é entregue duas vezes.
Blocos ficam em `nfce_series_aparelho_reservas` (auditoria e, no futuro, inutilização da sobra).

### Rotas (sob `/companies/:id/sync/devices`)

| Rota | Quem | Resposta |
| --- | --- | --- |
| `GET /` | qualquer membro | Cada aparelho ganha `nfce_serie` (número ou `null`) e `nfce: { serie, proximo_numero_livre, ultimo_informado, atribuida_em }` ou `null`. A lista ganha `nfce: { emite_nfce }`. |
| `POST /` e `POST /:deviceId/renovar` | como antes | + `nfce_serie` (número ou `null`). A série **não** vai no payload assinado da licença (v1 não muda). |
| `POST /:deviceId/nfce-serie` `{ "serie": 7 }` (ou `{}` = a menor livre) | dono ou admin | `{ device_id, nfce_serie, nfce }`. Repetir devolve a mesma. |
| `POST /:deviceId/nfce-numeros` `{ "pedido_id": "<uuid>", "quantidade": 200, "ultimo_usado": 120 }` | o próprio computador (`X-Aura-Device` = `:deviceId`); passa pelo freio (426/423) | `{ device_id, serie, inicio, fim, repetido }`. `quantidade` 1–1000 (padrão 200). **Mesmo `pedido_id` = mesmo bloco** (`repetido: true`): resposta perdida não queima números. `ultimo_usado` (opcional) guarda o maior número que o computador já usou (informativo; a verdade fiscal são as notas transmitidas, ap-55c). |
| `GET /nfce/guia-rudfto` | qualquer membro | Guia do termo no livro RUDFTO, já com os dados da loja (abaixo). |

Erros (`code`): `SOMENTE_DONO` (403), `DEVICE_MISMATCH` (403), `DEVICE_REVOKED` (403),
`DEVICE_NOT_FOUND` (404), `SERIE_INVALIDA` (400, fora de 101–889), `SERIE_EM_USO` (409),
`SERIE_JA_ATRIBUIDA` (409, com `serie` atual), `SEM_SERIE_LIVRE` (409), `SEM_SERIE` (409, reservar
sem série), `QUANTIDADE_INVALIDA` / `PEDIDO_ID_INVALIDO` / `ULTIMO_USADO_INVALIDO` (400),
`SERIE_ESGOTADA` (409, passaria de 999.999.999), `MIGRATION_PENDENTE` (503, sem a 526).

### Guia do termo no RUDFTO

`GET /nfce/guia-rudfto` devolve `{ titulo, uf, confirmado_para_uf, introducao[], passos[], termo,
avisos[], aparelhos[] }`. `termo` traz **um termo de série nova por computador ativo** (texto da
Célia, 20/12/2026): data, razão social, CNPJ, inscrição estadual, "registra o início de uso de nova
série", série, número inicial, nome do computador, "no sistema Aura para PC, em vendas a consumidor,
inclusive na emissão em contingência offline", e as séries que seguem com a emissão online.
Computador bloqueado não ganha termo novo. Sempre avisa: **confirmar a redação com o contador**, e,
em SP, que a Resposta à Consulta se apoia numa portaria revogada (CAT 12/2015). Fora de SP,
`confirmado_para_uf` é `false` e o aviso leva a nota do estado (abaixo). Nunca leva CSC nem
certificado.

### Regras para a emissão em contingência (ap-55b/ap-55d)

- **Primeira nota de cada série nova sai com internet.** Se a série já foi usada em outro sistema,
  a Sefaz recusa na hora, e não depois de um dia de vendas offline. O computador só emite offline
  numa série depois que uma nota dela foi autorizada.
- Motivo fixo da contingência (`xJust`): "Sem conexão com a internet no estabelecimento".
- Regra nacional, todos os estados: transmitir até o 1º dia útil depois da emissão; guardar uma via
  do cupom até a nota ser autorizada; número emitido em contingência não pode ser inutilizado nem
  reaproveitado. Nenhum estado lido exige termo ou comunicação ao entrar em contingência.
- Diferenças por estado (só SP lido na fonte oficial; os demais por pesquisa, a confirmar):

| UF | Diferença |
| --- | --- |
| SP | Termo de série nova no RUDFTO (acima). |
| AP | Prazo de 24 h, tolerado até 168 h; cupom em duas vias. |
| BA | Cupom em duas vias e nunca na versão resumida. |
| RO | Tratar como 24 h, por cautela. |
| RJ, RS, MG | Regra nacional. |
| AL, PI | Não confirmados: **não ligar a emissão offline** sem ler a regra antes. |
| Demais | Não lidos: ler a regra antes de ligar. |

### Em aberto (para o Caio e o contador)

1. Base frágil: a Resposta à Consulta 32727/2025 se apoia na Portaria CAT 12/2015, já revogada.
   Confirmar com o contador (respondidos em 20/12: texto do termo, faixa a partir da 101, regra
   por estado).
2. Sobra de bloco de computador bloqueado/aposentado: inutilizar a faixa (card futuro) ou basta o
   termo de encerramento no RUDFTO?
3. Homologação e produção usam o mesmo contador da série (conservador: um número nunca se repete
   em nenhum dos dois ambientes).
4. Estados além de SP: confirmar na fonte oficial as notas de AP, BA, RO, RJ, RS e MG; ler AL e PI.

## 9. Cofre fiscal do computador (ap-54b, migration 531)

Para assinar a NFC-e sem internet (contingência `tpEmis=9`, ap-55a/55b), o computador precisa de
três coisas da loja: o **certificado A1** (`.pfx`), a **senha** dele e o **CSC** (id + token do QR
Code). O servidor já guarda os três cifrados com `CERT_MASTER_KEY` (`company_certificates`,
`nfce_config.csc_token_enc`) para a emissão online. Esta seção diz como eles chegam ao cofre do
sistema do computador (DPAPI no Windows, Keychain no Mac, pelo `safeStorage` do Electron) sem
nunca passar em claro fora dele.

### Como fica seguro

1. **Chave do computador.** O processo principal do app gera um par **X25519** na primeira vez e
   guarda a privada no cofre do sistema (mesmo jeito da chave do banco local, ap-28). Só a pública
   sai: `x25519:<32 bytes em base64url>`.
2. **O dono permite.** Nada sai antes de o dono (ou admin) ligar, em Configurações › Aparelhos,
   "permitir que este computador emita em contingência". Ligar aprova **a chave que o computador
   cadastrou**; desligar apaga a chave no servidor. Ligar, desligar e cada entrega vão para o
   `audit_log` (`cofre_fiscal_permitido`, `cofre_fiscal_desligado`, `cofre_fiscal_entregue`).
3. **Selado para o computador.** O servidor decifra o material em memória e o cifra para a chave
   do computador: X25519 com chave efêmera nova a cada entrega, HKDF-SHA256 e AES-256-GCM, com
   empresa, computador, versão e data autenticados no cabeçalho (`X25519-HKDF-SHA256-A256GCM`,
   `src/services/sync/cofreFiscalSelo.js`). O painel (renderer) faz o pedido com a sessão dele e
   entrega o selo ao processo principal pela ponte; **só texto cifrado passa pelo painel**, pela
   rede e por qualquer log. Só o processo principal abre, e grava no cofre do sistema.
4. **O painel só vê o estado.** A ponte devolve ao painel `{ temCertificado, validoAte, cscPresente,
   ... }`; nunca o `.pfx`, a senha ou o token.
5. **Nada em log nem no Sentry.** Nenhuma rota loga o material; o `beforeSend` e o
   `beforeBreadcrumb` do Sentry passam por `src/utils/limparSegredosFiscais.js` (corpo das rotas de
   certificado e do cofre removido; campos `pfx`, `senha`, `password`, `csc_token`, `selo`... viram
   `[removido]`).

**Risco que sobra (registrado):** quem tem login na loja e o `device_id` pode, antes do computador
de verdade, cadastrar uma chave própria (com o cabeçalho `X-Aura-App: desktop`, que dá para
forjar). Defesas: a chave só pode ser cadastrada sem a permissão ligada; ligar é ato do dono,
auditado; o computador de verdade compara a `chave_impressao` do estado com a dele e, se não bater,
o app avisa "a chave deste computador não confere" (o dono desliga e permite de novo). O app
cadastra a chave logo depois de cadastrar o computador, então a janela é curta.

**Revisão de segurança (22/12/2026).** A janela não é só "antes do computador de verdade": sem a
permissão ligada a chave pode ser trocada a qualquer hora, então quem tem login na loja pode pôr a
dele por cima logo antes de o dono permitir. Três defesas no servidor:

- `PUT .../permissao` com `permitir: true` **exige** `chave_impressao` (16 hexa): a impressão lida
  **no próprio computador** (sem ela: 400 `IMPRESSAO_OBRIGATORIA`). Se a chave cadastrada for outra:
  409 `CHAVE_NAO_CONFERE`, nada é permitido. O app manda sozinho quando o dono permite no próprio
  computador; em outro aparelho a tela não oferece "Permitir" (só "Desligar", que não pede o campo).
- A permissão só é gravada se a chave ainda for a que foi lida (`CHAVE_MUDOU`, 409, se trocaram no
  meio).
- Cada cadastro de chave vai para o `audit_log` (`cofre_fiscal_chave_cadastrada`, com quem, IP, a
  impressão nova e a anterior); `cofre_fiscal_permitido` e `cofre_fiscal_entregue` levam a
  impressão da chave (`chave_conferida: true` quando a impressão veio no pedido).

### Regras

| Regra | Como |
| --- | --- |
| Quem recebe | Computador da empresa da URL (um computador, uma empresa), não bloqueado, com a permissão ligada e a chave cadastrada. Pedido do próprio computador: `X-Aura-Device` = `:deviceId` e `X-Aura-App: desktop/...`. Qualquer papel da loja (é o caixa que usa o PC): quem protege é o selo. |
| O que precisa estar pronto | NFC-e ligada (`nfce_config.is_active`), UF com regra lida (SP, AP, BA, RO, RJ, RS, MG; seção 8), A1 enviado e dentro da validade, CSC (id e token). |
| Multi-CNPJ | O material é da empresa do computador. Num grupo, cada loja tem o seu computador e o seu A1. |
| Chave travada | Com a permissão ligada, trocar a chave dá 409 `CHAVE_TRAVADA`. Para trocar (cofre do Windows perdido, reinstalação), o dono desliga e permite de novo. |
| Bloquear o computador | `DELETE /sync/devices/:id` também desliga a permissão. |
| Buscar de novo | `versao` (HMAC com subchave da `CERT_MASTER_KEY`; não revela nada) muda quando o A1, a senha, o CSC, o ambiente, a UF ou a chave do computador mudam. O computador compara com a que tem e busca de novo. |
| Apagar no computador | `apagar: true` no estado (ou no erro da entrega) quando há qualquer pendência: bloqueado, sem permissão, sem chave, NFC-e desligada, UF não conferida, sem A1, A1 vencido, sem CSC. Problema do servidor (`COFRE_INDISPONIVEL`, `MIGRATION_PENDENTE`, rede) **nunca** manda apagar. O app também apaga ao receber 403 `DEVICE_REVOKED` em qualquer rota da sync. |
| Sem a 531 | As rotas novas respondem 503 `MIGRATION_PENDENTE`; a lista sai com `cofre_fiscal: null`. |

### Rotas (sob `/companies/:id/sync/devices`)

| Rota | Quem | Resposta |
| --- | --- | --- |
| `GET /` | como antes | Cada aparelho ganha `cofre_fiscal: { permitido, permitido_em, chave_registrada, ultima_entrega_em }` (ou `null` sem a 531). `nfce` ganha `certificado: { presente, not_before, not_after, vencido }`. |
| `GET /:deviceId/cofre-fiscal` | qualquer pessoa da loja | Estado, sem segredo (abaixo). `Cache-Control: no-store`. |
| `PUT /:deviceId/cofre-fiscal/chave` `{ "chave_publica": "x25519:..." }` | o próprio computador | `{ device_id, chave_registrada: true, chave_impressao, repetido }`. Mesma chave de novo: `repetido: true`. |
| `PUT /:deviceId/cofre-fiscal/permissao` `{ "permitir": true, "chave_impressao": "<16 hexa>" }` (obrigatório ao permitir) | dono ou admin | O estado. Não passa pelo freio 423 (desligar dá certo sempre). Ligar com pendência: 409 com o `code` da primeira e a lista em `pendencias`. |
| `POST /:deviceId/cofre-fiscal/material` | o próprio computador; freio 426/423 | `{ device_id, versao, certificado: { not_before, not_after }, selo }`. `Cache-Control: no-store`. |

Estado:

```json
{
  "device_id": "dev_01J...", "permitido": true, "permitido_em": "...",
  "chave_registrada": true, "chave_impressao": "3f9a0c1d2e4b5a69",
  "emite_nfce": true, "uf": "SP",
  "certificado": { "presente": true, "not_before": "...", "not_after": "2027-08-01T...", "subject_cn": "LOJA LTDA:11222333000181", "vencido": false },
  "csc_presente": true,
  "pendencias": [{ "code": "SEM_CSC", "mensagem": "Falta o CSC..." }],
  "pronto": false, "apagar": true, "versao": null, "ultima_entrega_em": null
}
```

Selo (`selo` na entrega):

```json
{ "v": 1, "alg": "X25519-HKDF-SHA256-A256GCM", "company_id": "...", "device_id": "dev_...",
  "versao": "<32 hexa>", "emitido_em": "2026-12-22T12:00:00.000Z",
  "epk": "<X25519 efêmera, base64url>", "iv": "<12 bytes>", "ct": "<cifrado>", "tag": "<16 bytes>" }
```

- Segredo = X25519(privada do computador, `epk`). Chave AES = HKDF-SHA256(segredo, sal = `epk` ‖
  pública do computador, info = `aura-cofre-fiscal v1`, 32 bytes).
- AAD = `aura-cofre-fiscal|v1|<alg>|<company_id>|<device_id>|<versao>|<emitido_em>|<epk>`.
- Aberto: `{ tipo: "aura-cofre-fiscal", v: 1, company_id, device_id, versao, emitido_em, ambiente,
  uf, certificado: { pfx (base64), senha, not_before, not_after, subject_cn }, csc: { id, token } }`.
  O app confere que `company_id`/`device_id` de dentro batem com os do cabeçalho e os do banco local.
- Vetor de teste fixo nos dois lados (`__tests__/sync.cofreFiscal.test.js` no backend,
  `__tests__/desktop/cofreFiscal.test.ts` no app).

Erros (`code`): `SOMENTE_APP_DESKTOP` (403), `DEVICE_MISMATCH` (403), `SOMENTE_DONO` (403),
`DEVICE_REVOKED` (403), `CONTINGENCIA_NAO_PERMITIDA` (403), `DEVICE_NOT_FOUND` (404),
`CHAVE_INVALIDA` / `PERMITIR_INVALIDO` / `IMPRESSAO_INVALIDA` / `IMPRESSAO_OBRIGATORIA` (400), `CHAVE_NAO_CONFERE` / `CHAVE_MUDOU` / `CHAVE_TRAVADA` / `SEM_CHAVE_DO_APARELHO` /
`NFCE_INATIVA` / `UF_NAO_CONFIRMADA` / `SEM_CERTIFICADO` / `CERTIFICADO_VENCIDO` / `SEM_CSC` (409),
`COFRE_INDISPONIVEL` / `MIGRATION_PENDENTE` (503). Erros da entrega por pendência levam
`apagar: true`.

### No app para PC

- Processo principal (`desktop/src/cofreFiscal.js` e `cofreFiscalNoApp.js`): par X25519 em
  `cofre-fiscal.chave` e material em `cofre-fiscal.dados`, os dois cifrados pelo `safeStorage`.
  **Sem cofre do sistema, não guarda** (nem em modo de desenvolvimento). Nada em `localStorage`.
- Ponte (`window.auraDesktop.cofreFiscal`): `chavePublica()`, `guardar(selo, esperado)` (o selo vai
  cifrado; volta só o estado), `estado()`, `apagar()`.
- Motor (`lib/offline/cofreFiscal.ts`), a cada rodada com internet: cadastra a chave se faltar,
  lê o estado, apaga se `apagar`, busca de novo se a `versao` mudou.

### Em aberto (para o Caio)

1. A janela do risco que sobra (acima) é aceitável, ou o dono deve ver e confirmar a
   `chave_impressao` na tela do próprio computador ao permitir?
2. A1 vencido: hoje o computador apaga. Melhor manter até o dono enviar o novo (o app recusaria
   assinar de qualquer jeito)?
