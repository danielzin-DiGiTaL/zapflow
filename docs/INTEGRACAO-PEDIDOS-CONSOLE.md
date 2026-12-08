# Pedido do site/Console entrando no CRM antes do pagamento

Contrato da integração que faz uma empresa cadastrada no site (BridgeNF e demais
produtos) aparecer no ZapFlow como **contato + pedido com pagamento pendente**,
antes de qualquer cobrança ser confirmada. O CRM nunca envia mensagem ao cliente
por causa desta integração: ela só grava.

```
Site/Console (servidor)                 ZapFlow (CRM)
  │  POST /api/v1/orders                  │
  │  Authorization: Bearer zf_…           │  contato (por telefone) + pedido
  │ ─────────────────────────────────────►│  pagamento: pending
  │  201 { order, contact, fin_entry }    │  Financeiro 3.0: título a receber
  │                                       │  funil: contato em "proposta"
  │  … cliente paga no Console …          │
  │  POST /api/v1/orders/{id}/payment     │
  │ ─────────────────────────────────────►│  pagamento: paid
  │  200 { order, contact }               │  Financeiro: título pago
  │                                       │  funil: contato em "fechado"
```

## 1. Autenticação (servidor para servidor)

1. No ZapFlow: **API e Chaves** → criar chave com nome `Console BridgeNF`.
   A chave `zf_…` aparece **uma única vez**; guardar no cofre de segredos do
   Console (variável de ambiente do servidor), nunca no navegador nem no git.
2. Toda chamada envia `Authorization: Bearer zf_…`.
3. A chave é revogável em **API e Chaves** (revogar invalida na hora).
4. A chave dá acesso de leitura/escrita à API v1 (contatos, pedidos, propostas).
   Criar uma chave dedicada ao Console, não reaproveitar a de outro sistema.
5. Limite de 400 requisições por minuto por IP no servidor do CRM.

> A chave **nunca** vai para o front-end do site. O formulário do site fala com
> o servidor do Console; é o servidor do Console que chama o ZapFlow.

## 2. Criar pedido (antes do pagamento)

`POST /api/v1/orders`

Headers: `Content-Type: application/json`, `Authorization: Bearer zf_…`,
`Idempotency-Key: <id do pedido no Console>` (opcional, recomendado).

```json
{
  "external_id": "bridgenf-2026-000123",
  "customer": {
    "name": "Padaria Pão Quente Ltda",
    "phone": "62999990001",
    "email": "financeiro@paoquente.com.br",
    "doc": "12.345.678/0001-90",
    "company": "Padaria Pão Quente",
    "city": "Goiânia"
  },
  "item_name": "Nota Fiscal 2027 — Plano Fundador",
  "quantity": 1,
  "total_amount": 397.90,
  "notes": "Plano fundador travado por 24 meses",
  "source": "console-bridgenf"
}
```

| Campo | Obrigatório | Regra |
|---|---|---|
| `external_id` | recomendado | id do pedido no Console. É a chave de idempotência. |
| `customer.name` | sim | mínimo 2 caracteres |
| `customer.phone` | sim | DDD + número; 10 a 15 dígitos. Vira a identidade do contato no CRM |
| `customer.email` | não | validado quando enviado; preenche a ficha só se estiver vazia |
| `customer.doc` | não | CNPJ/CPF, só dígitos (até 14) |
| `customer.company` / `customer.city` | não | guardados na ficha do contato |
| `item_name` | sim | o que está sendo pedido |
| `quantity` | não | 1 a 999 (padrão 1) |
| `total_amount` | não | número ≥ 0, duas casas. Padrão 0 |
| `notes` | não | até 1000 caracteres |
| `source` | não | etiqueta de origem, ex.: `console-bridgenf` |

Resposta **201** (pedido novo) ou **200** (`replay: true`, quando o mesmo
`external_id`/`Idempotency-Key` já foi recebido):

```json
{
  "ok": true,
  "replay": false,
  "order": {
    "id": "ord_eff107f22c3b",
    "external_id": "bridgenf-2026-000123",
    "customer_name": "Padaria Pão Quente Ltda",
    "item_name": "Nota Fiscal 2027 — Plano Fundador",
    "quantity": 1,
    "total_amount": 397.9,
    "op_stage": "recebido",
    "payment_status": "pending",
    "paid_at": "",
    "source": "console-bridgenf",
    "created_at": "2026-12-08T13:56:16.165Z"
  },
  "contact": {
    "id": "cnt_16cd760f06dd",
    "name": "Padaria Pão Quente Ltda",
    "phone": "5562999990001",
    "email": "financeiro@paoquente.com.br",
    "stage": "proposta",
    "deal_value": 397.9
  },
  "finance_entry_id": "fent_3da6f46acb33"
}
```

O que o CRM faz nesse momento:

- procura contato pelo telefone (ignora máscara). Se existir, reaproveita e
  completa e-mail/CNPJ/cidade só quando estão vazios; se não, cria;
- grava o pedido com `payment_status = "pending"` e etapa operacional `recebido`;
- lança um **título a receber** no Financeiro 3.0 (`finance_entry_id`, status
  `pending`), sem marcar como pago;
- move o contato para **proposta** no funil comercial (pedido pendente não é
  venda fechada). Contato já em `fechado` não volta atrás;
- **não** envia mensagem, **não** mexe em estoque e **não** dispara IA.

Erros (todos com `{ "ok": false, "error": "...", "code": "..." }`):

| HTTP | `code` | Quando |
|---|---|---|
| 401 | — | sem chave, chave inválida ou revogada |
| 422 | `NAME_REQUIRED` | `customer.name` vazio |
| 422 | `PHONE_REQUIRED` | `customer.phone` vazio (não cria contato órfão) |
| 422 | `PHONE_INVALID` | telefone fora de 10–15 dígitos |
| 422 | `EMAIL_INVALID` | e-mail malformado |
| 422 | `ITEM_REQUIRED` | `item_name` vazio |
| 422 | `AMOUNT_INVALID` | `total_amount` não numérico ou negativo |

## 3. Confirmar pagamento (depois)

`POST /api/v1/orders/{order.id}/payment`

```json
{ "status": "paid", "paid_at": "2026-12-08T14:00:00.000Z", "payment_ref": "MP-998877" }
```

- `paid_at` opcional (ISO 8601; padrão agora), `payment_ref` opcional (id da
  transação no gateway).
- Idempotente: pedido já pago devolve **200** com `replay: true` e não duplica
  nada.
- Efeito: `payment_status = "paid"`, título do Financeiro liquidado, contato em
  **fechado** com o valor do pedido.
- **Não cobra, não estorna, não envia mensagem.** Estorno continua sendo ação
  manual no Financeiro.

`404 ORDER_NOT_FOUND` se o id não existir; `422 PAID_AT_INVALID` para data ruim.

## 4. Como verificar

Leitura, sem segredo no comando:

```bash
# 1. Pedido chegou e está pendente
curl -s "https://crm.bridgelab.com.br/api/v1/orders?external_id=bridgenf-2026-000123" \
  -H "Authorization: Bearer $ZAPFLOW_CONSOLE_KEY"

# 2. Um pedido específico
curl -s "https://crm.bridgelab.com.br/api/v1/orders/ord_eff107f22c3b" \
  -H "Authorization: Bearer $ZAPFLOW_CONSOLE_KEY"
```

Conferência na tela do CRM:

- **Conversas/Clientes**: contato com nome, telefone e e-mail do cadastro;
- **Funil comercial**: contato em *Proposta* com o valor do pedido;
- **Funil operacional**: pedido em *Recebido*;
- **Financeiro → A receber**: título `Pedido: <item> (<cliente>)` com status
  pendente; depois do pagamento, pago;
- **Mensagens**: nenhuma mensagem nova criada pelo pedido.

Teste automatizado do lado CRM (base isolada, não toca em produção):

```bash
cd /caminho/do/zapflow
NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 node scripts/test-checkout-orders.mjs
```

Cobre: criação pendente, idempotência por `external_id` e por `Idempotency-Key`,
reaproveitamento de contato pelo telefone, recusas 422, confirmação de pagamento,
dupla confirmação, 404, ausência de mensagens, ausência de movimento de estoque e
o caminho HTTP com Bearer (401 sem chave, 201 com chave).

## 5. Limites conhecidos

- A API v1 aceita **um item por pedido**. Para vários itens, envie `item_name`
  com a descrição do pacote ou um pedido por item.
- Sem `customer.phone` não há contato: o telefone é a chave única do CRM. Se o
  formulário do site não pede WhatsApp, pedir antes de ativar a integração.
- A integração grava; quem cobra e confirma é o Console/gateway. O CRM não tem
  cobrança automática nesta rota.
- `paid_at` é informativo: o Financeiro usa a data enviada para competência.
