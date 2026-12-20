# Loja: Mercado Pago Checkout Pro

## Staging online

O staging usa recursos separados da produção:

- Site e API: `https://loja-api-staging.ss-mauricio-developer.workers.dev`
- Banco D1: `sistema-central-staging`

Para recriar o catálogo de teste no banco staging:

```powershell
npx wrangler d1 execute sistema-central-staging --remote --file=migrations/0001_store.sql
npx wrangler d1 execute sistema-central-staging --remote --file=staging-prices.sql
```

`staging-prices.sql` adiciona o produto de teste e define R$ 1,00 para todos
os produtos ativos, somente nesse banco.

## Credenciais de teste

O Worker de staging precisa de credenciais de teste do Mercado Pago:

```powershell
npx wrangler secret put MP_ACCESS_TOKEN --env staging
npx wrangler secret put MP_WEBHOOK_SECRET --env staging
npx wrangler deploy --env staging
```

Publicar o Worker com assets em um terminal não interativo requer
`CLOUDFLARE_API_TOKEN` configurado localmente, com permissão de edição de
Workers no account. Não coloque esse token no repositório nem o envie pelo chat.

No painel do Mercado Pago, configure a notificação de pagamentos para
`https://loja-api-staging.ss-mauricio-developer.workers.dev/api/webhook` e use
o segredo de assinatura correspondente. Sem essas credenciais, o catálogo
online funciona, mas o endpoint de checkout informa que o pagamento não está
configurado.

## Testar localmente

Em um terminal, dentro de `loja-api`, aplique a migração ao D1 local e inicie o
Worker:

```powershell
npx wrangler d1 execute sistema-central --local --file=migrations/0001_store.sql
npx wrangler dev --var STORE_URL:http://localhost:5500
```

Em outro terminal, na raiz do site, sirva os arquivos estáticos e abra a loja:

```powershell
py -m http.server 5500
```

Abra `http://localhost:5500/loja.html`. A página detecta `localhost` e usa a
API local em `http://localhost:8787`; os preços e o estoque vêm do D1 local.
Para testar a criação de uma preferência, crie `loja-api/.dev.vars` com um
token de teste do Mercado Pago (`MP_ACCESS_TOKEN`) e o segredo do webhook
(`MP_WEBHOOK_SECRET`). Esse arquivo é ignorado pelo Git; não compartilhe os
valores.

O retorno e os webhooks reais do Mercado Pago não conseguem acessar o endereço
`localhost`. Para validar essa etapa, use um ambiente de teste publicamente
acessível; os testes automatizados verificam localmente a assinatura e a
atualização de pedidos sem cobrar de verdade.

## Preparar o D1

A migração `migrations/0001_store.sql` cria as tabelas que faltarem, preserva o
produto de teste existente e cadastra os três produtos da loja com estoque
inicial de 20 unidades cada.

Confira o destino antes de executar a migração. Para aplicá-la ao banco remoto:

```powershell
npx wrangler d1 execute sistema-central --remote --file=migrations/0001_store.sql
```

O Worker também pressupõe que `orders` tenha `id`, `customer_name`,
`customer_email`, `status`, `total_cents`, `payment_provider`, `payment_id` e
`updated_at`, e que `order_items` tenha `order_id`, `product_id`, `quantity` e
`unit_price_cents`. A migração cria essas tabelas se ainda não existirem; ela
não altera tabelas já existentes.

## Configurar credenciais

Cadastre os segredos no Cloudflare, sem colocá-los no código ou em
`wrangler.jsonc`:

```powershell
npx wrangler secret put MP_ACCESS_TOKEN
npx wrangler secret put MP_WEBHOOK_SECRET
```

Configure no painel do Mercado Pago a URL de notificação
`https://loja-api.ss-mauricio-developer.workers.dev/api/webhook`, habilite
notificações de pagamentos e use o segredo de assinatura correspondente a
`MP_WEBHOOK_SECRET`. Depois publique o Worker:

```powershell
npx wrangler deploy
```

O navegador nunca recebe o token do Mercado Pago. O Worker valida a assinatura
da notificação e consulta o pagamento diretamente ao Mercado Pago antes de
alterar o pedido.

## Estoque

O estoque é verificado ao iniciar o checkout e descontado uma única vez quando
o webhook assinado confirma o pagamento. Se pedidos simultâneos consumirem o
estoque antes da aprovação, o pedido pago será marcado como
`inventory_review` para conferência manual e possível reembolso; o sistema não
reserva unidades enquanto o comprador está no checkout.
