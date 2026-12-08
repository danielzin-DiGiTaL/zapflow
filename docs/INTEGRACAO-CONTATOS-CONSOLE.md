# Cadastro de cliente no CRM por API (só a ficha)

Contrato mínimo para o site/Console registrar a empresa que se cadastra **apenas
como contato** no ZapFlow: sem pedido, sem lançamento financeiro, sem mover
etapa do funil e sem enviar mensagem.

```
Site/Console (servidor)                 ZapFlow (CRM)
  │  POST /api/v1/contacts               │
  │  Authorization: Bearer zf_…          │  telefone já existe? completa a ficha
  │ ────────────────────────────────────►│  telefone novo? cria em "novo"
  │  201 criado | 200 já existia         │  nada além disso acontece
```

## 1. Autenticação

1. No ZapFlow: **API e Chaves** → criar chave com nome `Console BridgeNF`.
   A chave `zf_…` aparece **uma única vez**.
2. No servidor do Console, guardar em variável de ambiente/cofre
   (`ZAPFLOW_CONSOLE_KEY`), nunca no navegador, nunca no git, nunca em planilha.
3. Chamadas usam `Authorization: Bearer zf_…`. Revogar em **API e Chaves**
   invalida na hora.
4. Limite de 400 requisições por minuto por IP.

## 2. Criar ou completar contato

`POST /api/v1/contacts`

```json
{
  "name": "Mercado Bom Preço Ltda",
  "phone": "(62) 98888-0002",
  "email": "contato@bompreco.com.br",
  "doc": "12.345.678/0001-90",
  "company": "Mercado Bom Preço",
  "city": "Goiânia",
  "source": "console-bridgenf",
  "external_id": "cad-0001"
}
```

| Campo | Obrigatório | Regra |
|---|---|---|
| `phone` | sim | DDD + número (10 a 15 dígitos). É a identidade: máscara é ignorada |
| `name` | só para contato novo | mínimo 2 caracteres. Em contato existente **não sobrescreve** o nome |
| `email` | não | validado; preenche só se estiver vazio |
| `doc` | não | CNPJ/CPF, só dígitos (até 14); preenche só se estiver vazio |
| `company`, `city` | não | guardados na ficha; preenchem só se estiverem vazios |
| `source` | não | etiqueta de origem (ex.: `console-bridgenf`), guardada nos dados da ficha |
| `external_id` | não | id do cadastro no Console, guardado para rastreio |

Resposta **201** quando o contato foi criado e **200** quando já existia:

```json
{
  "ok": true,
  "created": false,
  "contact": {
    "id": "cnt_16cd760f06dd",
    "name": "Mercado Bom Preço Ltda",
    "phone": "5562988880002",
    "email": "contato@bompreco.com.br",
    "stage": "novo",
    "created_at": "2026-12-08T13:56:16.165Z"
  }
}
```

Regras de comportamento:

- procura pelo telefone, ignorando máscara e aceitando base antiga com número
  local (sem `55`);
- contato existente: completa **apenas campos vazios** e guarda a origem. Não
  muda nome, etapa, valor de negociação, histórico nem data da última mensagem;
- contato novo: entra na etapa inicial (`novo`), sem pedido e sem financeiro;
- **não** envia mensagem ao cliente, **não** dispara IA, **não** mexe em estoque.

Erros (`{ "ok": false, "error": "...", "code": "..." }`):

| HTTP | `code` | Quando |
|---|---|---|
| 401 | — | sem chave, chave inválida ou revogada |
| 422 | `PHONE_REQUIRED` | `phone` ausente |
| 422 | `PHONE_INVALID` | telefone fora de 10–15 dígitos |
| 422 | `EMAIL_INVALID` | e-mail malformado |
| 422 | `NAME_REQUIRED` | contato novo sem nome |
| 429 | — | passou de 400 requisições por minuto |

## 3. Como verificar

```bash
# cadastro do cliente chegou?
curl -s "https://crm.bridgelab.com.br/api/v1/contacts" \
  -H "Authorization: Bearer $ZAPFLOW_CONSOLE_KEY" | grep -o '5562988880002'
```

Na tela do CRM: **Clientes/Conversas** mostra o contato com nome, telefone e
e-mail; **Funil comercial** mantém a etapa em que ele já estava; **Financeiro**
e **Pedidos** não ganham nada novo; **Mensagens** não ganham nada novo.

Teste automatizado (base isolada, não toca em produção):

```bash
NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 node scripts/test-contacts-api.mjs
```

Cobre: criação, reenvio sem duplicar, nome/etapa preservados, máscara e número
local, recusas 422, ausência de mensagens/pedidos/financeiro/histórico e o
caminho HTTP com Bearer (401 sem chave, 201 novo, 200 existente).

## 4. Publicação

O endpoint está pronto em `feat/contatos-api-console`, em commit separado do
módulo de pedidos. Subir em produção **exige aprovação do dono** e backup do
volume `/app/data` antes. Enquanto não estiver no ar, o Console não deve chamar
a rota: hoje ela responde 404.
