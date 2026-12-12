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

- `GET /sync/devices` lista os aparelhos da empresa (tela Aparelhos, ap-35).
- `POST /sync/devices/:id/renovar` renova a licença por mais 7 dias até o push/pull existirem.
- `DELETE /sync/devices/:id` só para dono ou admin; repetir não muda nada.
- Erros com `code`: `PLAN_WITHOUT_CAIXA` (403), `DEVICE_REVOKED` (403), `DEVICE_NOT_FOUND` (404),
  `NOME_INVALIDO` / `PLATAFORMA_INVALIDA` (400), `LICENSE_NOT_CONFIGURED` (503, falta a chave no servidor).
- O payload também traz `v: 1` e `aviso_a_partir_de`. Horários sempre em `-03:00`.
- `OFFLINE_LICENSE_PRIVATE_KEY`: chave Ed25519 PKCS#8, em PEM (aceita `\n` literal) ou DER em base64.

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
      "pendencias": [{ "tipo": "ESTOQUE_NEGATIVO", "product_id": "...", "saldo_depois": -2 }] },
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
| 423 | `SYNC_DISABLED` | Sincronização desligada para a empresa (`SYNC_ENABLED`, ap-14). Guarda e tenta mais tarde. |
| 426 | `CLIENT_TOO_OLD` | Versão abaixo de `MIN_CLIENT_VERSION`: atualizar o app (a fila fica). |
| 429 / 5xx | | Espera exponencial, com teto de 5 minutos. |

Implementado no ap-12a (migration 500, `sync_ops`), em `POST /companies/:id/sync/push`:

- Idempotência em `sync_ops` (PK `company_id, op_id`) com o hash do conteúdo (sem `device_seq`).
  Reenvio de operação rejeitada devolve a mesma rejeição. A operação crua fica guardada só quando é rejeitada.
- Depois de um `adiar`, as seguintes do lote voltam `adiar` com `AGUARDA_ANTERIOR`.
- Tipos do contrato ainda sem card no ar (`cliente.criar`, `caixa.*`, `estoque.*`): `adiar` com
  `TIPO_AINDA_NAO_SUPORTADO` e `retry_after: 3600`. Tipo fora do contrato: `rejeitada` `TIPO_DESCONHECIDO`.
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
      "preco_unit": 19.90, "preco_lista": 24.90,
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
  "notes": null
}
```

- `sale_id` nasce no aparelho e vira o `sales.id`. É também a chave de idempotência.
- **Preço fixado:** o servidor grava `preco_unit` como veio. Se o preço do cadastro mudou, grava assim mesmo e marca pendência `PRECO_DIVERGENTE`. A promoção vale se `feito_em` estava dentro de `valida_ate`.
- **Estoque (D5):** baixa por delta sem piso. Saldo abaixo de zero depois da baixa: pendência `ESTOQUE_NEGATIVO`. Nunca 409.
- **Crediário (D6, ap-12c):** exige cliente (`customer_id` ou `customer_local_id`). O limite é conferido no aparelho com o dado local; no servidor, estourar o limite vira pendência `LIMITE_CREDIARIO`, não recusa.
- **Cupom (D6):** `coupon_code` presente → `rejeitada` com `CUPOM_OFFLINE`. O app nem mostra o campo offline (ap-32).
- **NFC-e (D3):** a resposta não traz nota. Depois do COMMIT, o servidor enfileira a emissão (ap-38b) usando `sale_payments`. O cupom impresso offline traz o aviso da fase 1 (ap-38).
- **Caixa:** a venda entra na sessão do servidor ligada ao `sessao_local_id`, não na sessão aberta na hora da chegada.

Implementado no ap-12a: a venda passa pelo mesmo `handleSale` do `POST /pdv/sale`.

- `created_at` = `feito_em`; a data em São Paulo vale para a receita, o carnê e a taxa da maquininha.
  `sale_payments` e `stock_movements` também ficam com a hora da venda. `RELOGIO` (fora da folga): a venda
  entra na hora da chegada, com o `feito_em` original em `sales.feito_em`, e volta `pendente`.
- `sessao_local_id`: se for o id de uma `caixa_sessoes` da empresa (caixa aberto online antes de cair a
  internet), é essa sessão; senão o mapa `sync_sessoes_caixa` (preenchido pelo ap-13b); senão sem sessão.
- `pagamentos[].value` é o que fica no caixa; `troco` não é gravado. Formas aceitas: dinheiro, pix, cartao, debito.
- Enquanto o ap-12c e o ap-13a não sobem: `crediario` → `adiar` `CREDIARIO_OFFLINE_AINDA_NAO`;
  `customer_local_id` sem `customer_id` → `adiar` `CLIENTE_LOCAL_AINDA_NAO`.
- Produto fora da empresa/grupo → `rejeitada` `PRODUTO_INVALIDO`; variante de outro produto → `VARIANTE_INVALIDA`.
- `seller_id` (ou `user_id` da operação) só vale se o usuário existe; senão fica quem fez o push.
- Pendências `ESTOQUE_NEGATIVO`, `PRECO_DIVERGENTE` e `PROMOCAO_VENCIDA` ainda não são calculadas (ap-12b).

### cliente.criar (ap-13a)

```json
{ "customer_local_id": "0193a6e9-...", "nome": "Maria", "telefone": "11999990000", "cpf": null }
```

Se já existe cliente com o mesmo telefone ou CPF na empresa (ou no grupo do dono), o
servidor junta: `status: "repetida"`, `server_id` do cliente existente e
`merged_into` no resultado. O aparelho troca o id local em tudo que o usa.
Deve vir antes, em `device_seq`, das vendas que o usam.

### caixa.abrir, caixa.sangria, caixa.suprimento (ap-13b, ap-37)

```json
{ "sessao_local_id": "0193a6...", "valor_inicial": 150.00, "operador_id": "..." }
{ "sessao_local_id": "0193a6...", "valor": 50.00, "motivo": "troco" }
```

Há uma sessão aberta por empresa no servidor. `caixa.abrir` que chega com sessão já
aberta **anexa** o aparelho a ela (mapeia `sessao_local_id` → sessão aberta) em vez de
criar outra; dois PCs abrindo offline não batem no índice único.
**Não existe `caixa.fechar` na fila (D7):** fechar é a rota online de hoje.

### estoque.entrada e estoque.ajuste (ap-36)

```json
{ "product_id": "...", "variant_id": null, "delta": 12, "motivo": "entrada", "custo_unit": 8.50 }
```

Sempre delta. Conferência de estoque offline grava o delta contado contra o saldo que o
aparelho via; o servidor aplica sobre o saldo atual, sem piso (mesma regra do PR 1201).

### O que não vai pela fila

Fechar caixa, cancelar venda, troca e devolução, cupom, NFC-e e qualquer cadastro que não
seja cliente. O app mostra essas funções desligadas enquanto offline (ap-03 e ap-32).

## 4. Descida

### GET /sync/snapshot (ap-09)

Primeira carga e recarga depois de cursor inválido. Paginado por entidade:
`?entidade=produtos&pagina=<token>`. Devolve também o `cursor` a usar no primeiro pull.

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

- Entidades da fase 1: `produto`, `variante`, `categoria`, `cliente`, `vendedor`, `promocao`, `forma_pagamento`, `config_caixa`, `saldo`, `crediario_limite`.
- **Cadastro e saldo separados** (ap-08a): saldo muda a cada venda e não pode arrastar o cadastro inteiro.
- `remover` vale também para arquivado (`is_active = false`) e para o que saiu da visibilidade do grupo (`productVisibilityWhere`).
- **Cursor seguro** (ap-08b): o servidor só entrega até a menor transação ainda aberta (`pg_snapshot_xmin`). Uma transação atrasada nunca é pulada.
- `410 CURSOR_EXPIRED`: o aparelho refaz o snapshot.
- **Saldo no aparelho** = saldo do servidor + operações locais ainda não confirmadas. O aparelho reaplica a fila sobre o valor que desceu.

## 5. Pendências (tela Para conferir)

| tipo | Quando |
| --- | --- |
| `ESTOQUE_NEGATIVO` | A venda deixou o saldo abaixo de zero (D5). |
| `PRECO_DIVERGENTE` | Preço da venda diferente do cadastro na hora em que chegou. |
| `PROMOCAO_VENCIDA` | Promoção usada fora da validade pelo relógio do servidor. |
| `LIMITE_CREDIARIO` | Venda a prazo acima do limite do cliente (D6). |
| `CLIENTE_JUNTADO` | Cliente criado offline foi juntado com um que já existia. |
| `RELOGIO` | `feito_em` incoerente com a hora do servidor. |
| `REJEITADA` | Operação que o servidor não pôde gravar, com o motivo. |

Pendências ficam numa tabela própria (`sync_pendencias`, migration no ap-12b) e o
lojista marca como conferidas.

## 6. Telemetria (ap-15)

Cada push e pull grava, por aparelho: tamanho da fila, idade da operação mais velha,
idade do último pull e pendências abertas. É o painel de suporte do piloto (ap-40).

## 7. Perguntas em aberto para o Teo

1. Lote de 100 operações e 1 MB: cabe no limite do Railway e do body-parser de hoje?
2. `rejeitada` vai para uma lista "Não enviadas" no aparelho. Basta, ou o servidor também guarda a operação crua para o suporte?
3. Crediário offline com parcelas geradas no aparelho ou no servidor? Proposta: o aparelho manda só `parcelas`, `primeiro_vencimento` e `juros_pct`; o servidor gera as parcelas com `createCreditSale` como hoje.
4. Promoção: o aparelho manda o id e a validade que viu. O servidor confia no `feito_em` ou no `recebido_em` para decidir `PROMOCAO_VENCIDA`?
