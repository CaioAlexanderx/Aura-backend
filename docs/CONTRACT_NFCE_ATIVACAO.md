# Contrato — a loja liga a própria NFC-e (F1-8)

Base: `/companies/:id/nfce/ativacao`. Todas com `requireAuth` + acesso à empresa
(`requireCompanyAccess`). Os `GET` valem para qualquer pessoa da empresa; `PUT` e `POST`, só para o dono
(`companies.owner_id`) ou a equipe da Aura, como no certificado: 403 `APENAS_DONO`.
Tabelas: migration 527 (`nfce_ativacao`, `nfce_ativacao_pedidos`). O `POST /nfce/config`
não mudou.

Erros vêm como `{ error, code, campo? }`. `error` já é o texto para a tela.

## Prontidão (o objeto que toda rota devolve)

```jsonc
{
  "empresa": { "id", "nome", "cnpj", "uf", "estado", "mei" }, // cnpj só com números; uf pode ser null
  "situacao": "sem_cnpj" | "em_preparo" | "com_a_equipe" | "ativa",
  "caminho": "propria" | "equipe" | null,                // null = ainda não sabemos o estado
  "caminho_motivo": "estado" | "regime" | "reativacao" | null, // por que é a equipe que liga
  "pode_configurar": true,                               // false = só vê (não é o dono)
  "itens": [                                             // sempre 7, nesta ordem
    { "chave": "cnpj|certificado|ie|endereco|csc|numeracao|teste",
      "pronto": true, "bloqueado": false, "motivo": null }
  ],
  "prontos": 6, "total": 7,
  "dados": { "ie", "cep", "rua", "numero", "complemento", "bairro", "cidade", "uf", "ibge" },
  "certificado": { "valido_ate", "dias", "vencido" } | null,
  "csc": { "id", "final" } | null,                       // final = 4 últimos caracteres, nunca o código
  "producao_liberada": false,                            // só importa em MG
  "numeracao": { "modo", "serie", "proximo_numero" } | null,
  "teste": { "em", "ok", "valido", "motivo", "detalhe" } | null,
  "pede_teste_novo": false,                              // já emite e mudou CSC, IE ou certificado
  "ambiente": "producao" | "homologacao" | null,
  "emissao_automatica": false,
  "ativada_em": null,                                    // null também para quem a equipe ligou
  "pedido": { "em", "status" } | null
}
```

`motivo` por item:

| item | motivos |
|---|---|
| certificado | `sem_certificado`, `vencido`, `outra_empresa` |
| ie | `falta_ie`, `ie_invalida`, `conferir`, `rejeitada` |
| endereco | `falta_endereco`, `conferir` |
| csc | `falta`, `liberar_producao` (MG), `rejeitado` (462, 463, 464), `credenciar` (203) |
| numeracao | `escolher` |
| teste | `testar`, `testar_de_novo`, `pedir`, `com_a_equipe` |

`rejeitada`/`rejeitado`/`credenciar`: a Sefaz recusou a primeira nota por inscrição estadual, CSC/QR Code ou
credenciamento. Sai do histórico de notas (`nfce_emissions`), some quando a loja corrige o item ou
quando uma nota é autorizada. A nota continua ligada e a venda nunca depende disso.

Loja com `is_active = true` é `ativa` e vê tudo pronto, sem precisar confirmar nada. Só ficam pendentes os
motivos que travam a nota de fato: `vencido`, `falta_ie`, `ie_invalida`, `rejeitada`, `rejeitado`, `credenciar` e
`testar_de_novo`. `csc`, `certificado` e `numeracao` podem vir `null` em quem emite pelo emissor parceiro.

## Rotas

| Rota | Corpo | Resposta |
|---|---|---|
| `GET /` | | prontidão |
| `GET /dados-do-cnpj` | | `{ dados, origem: { ie, endereco }, consulta: "ok"\|"falhou", ie_inativa, regime_diverge }` |
| `PUT /dados` | `{ ie, cep, rua, numero, complemento, bairro, cidade, uf, confirmado: true }` | prontidão |
| `PUT /csc` | `{ csc_id, csc_token, producao_liberada? }` ou só `{ producao_liberada }` | prontidão |
| `PUT /numeracao` | `{ modo: "nova" }`, `{ modo: "continua", serie, ultimo_numero }` ou `{ modo: "serie_propria", serie }` | prontidão |
| `POST /testar` | | `{ resultado: { ok, motivo, detalhe, cnpj_do_certificado?, latencia_ms, em }, prontidao }` |
| `POST /ligar` | `{ emissao_automatica?: false }` | `{ ligada: true, ja_estava: bool, prontidao }` |
| `POST /pedir` | | `{ pedido: { em, status }, ja_existia: bool, prontidao }` |

- `origem.ie` e `origem.endereco`: `cnpj` (veio da consulta), `cadastro` (já estava na Aura) ou `null`.
- `regime_diverge`: `null` ou `{ cadastro, receita }`, cada um `mei`, `simples_nacional` ou `normal`. Só vem
  quando a Receita afirma o regime; é aviso, não trava e não corrige (a Sefaz recusaria com a 180).
- `GET /dados-do-cnpj` nunca grava e nunca falha por causa da consulta (`consulta: "falhou"`).
- Teste que não deu certo é **200** com `ok: false`. `motivo`: `certificado_outra_empresa`,
  `certificado_vencido`, `certificado`, `sefaz`.
- `POST /ligar` grava `is_active = true`, `ambiente = producao`, `provider = NULL`. Exige todos os itens
  prontos e o último teste certo, de até 15 minutos e da mesma configuração (hash no servidor).

`caminho: "equipe"` (só para quem ainda não emite): `estado` fora da emissão própria; `regime` Lucro
Presumido ou Real, que a emissão própria não cobre; `reativacao`, loja que a equipe desligou
(`PUT /admin/aura-notas/:id/fiscal` marca `desligada_em`, e religar por lá limpa).

Códigos de erro:

| HTTP | code | quando |
|---|---|---|
| 400 | `CNPJ_REQUIRED` | conta sem CNPJ, em qualquer gravação |
| 403 | | usuário sem acesso à empresa |
| 403 | `APENAS_DONO` | quem não é o dono tentou gravar, testar, ligar ou pedir |
| 409 | `ITENS_PENDENTES` (`itens`) | testar, ligar ou pedir antes da hora |
| 409 | `TESTE_NECESSARIO` (`motivo`: `sem_teste`, `nao_passou`, `vencido`, `mudou`) | ligar |
| 409 | `CAMINHO_DA_EQUIPE` / `CAMINHO_PROPRIO` | testar ou ligar quando é a equipe que liga, e o contrário |
| 409 | `SERIE_DE_APARELHO` | série de um computador do modo offline (migration 526) |
| 409 | `NUMERACAO_EM_USO` | trocar série ou número com a nota já ligada |
| 409 | `NUMERO_NAO_VOLTA` (`proximo_numero`) | número que a Aura já usou |
| 422 | `DADOS_INVALIDOS` (`campo`) | validação de campo |
| 429 | `MUITAS_TENTATIVAS` (`espera_s`) | mais de 8 testes em 10 minutos |
| 503 | `ATIVACAO_INDISPONIVEL` | migration 527 pendente |
| 503 | `CEP_INDISPONIVEL`, `GUARDA_INDISPONIVEL` | CEP sem resposta; servidor sem a chave que cifra o CSC |

## Equipe

`GET /admin/aura-notas/pedidos-ativacao` →
`{ pedidos: [{ id, company_id, empresa, cnpj, uf, telefone, status, em }] }`: os abertos, mais antigo
primeiro; some da lista quando a NFC-e da empresa é ligada.

## Várias empresas

Não há rota do grupo: o app chama `GET /` de cada empresa, em paralelo, como já faz na NFS-e.
