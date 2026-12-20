const MAX_REQUEST_BYTES = 16_384;
const MAX_ITEM_COUNT = 10;
const MAX_QUANTITY = 10;

function jsonResponse(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validText(value, maxLength) {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= maxLength;
}

function parseCheckout(body) {
  if (!isRecord(body) || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_ITEM_COUNT) {
    return null;
  }

  const items = [];
  const productIds = new Set();
  for (const item of body.items) {
    if (
      !isRecord(item) ||
      !Number.isSafeInteger(item.product_id) ||
      item.product_id <= 0 ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_QUANTITY ||
      productIds.has(item.product_id)
    ) {
      return null;
    }

    productIds.add(item.product_id);
    items.push({ product_id: item.product_id, quantity: item.quantity });
  }

  const shipping = body.shipping_address;
  if (
    !validText(body.customer_name, 120) ||
    !validText(body.customer_email, 254) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.customer_email.trim()) ||
    !validText(body.customer_phone, 30) ||
    !isRecord(shipping) ||
    !validText(shipping.postal_code, 9) ||
    !validText(shipping.state, 2) ||
    !/^[a-z]{2}$/i.test(shipping.state.trim()) ||
    !validText(shipping.street, 160) ||
    !validText(shipping.number, 30) ||
    (shipping.complement !== undefined && shipping.complement !== "" && !validText(shipping.complement, 100)) ||
    !validText(shipping.neighborhood, 100) ||
    !validText(shipping.city, 100) ||
    body.age_confirmed !== true
  ) {
    return null;
  }

  const phoneDigits = body.customer_phone.replace(/\D/g, "");
  const postalCodeDigits = shipping.postal_code.replace(/\D/g, "");
  if (phoneDigits.length < 10 || phoneDigits.length > 13 || postalCodeDigits.length !== 8) {
    return null;
  }

  return {
    items,
    customer_name: body.customer_name.trim(),
    customer_email: body.customer_email.trim().toLowerCase(),
    customer_phone: body.customer_phone.trim(),
    shipping_address: {
      postal_code: postalCodeDigits,
      state: shipping.state.trim().toUpperCase(),
      street: shipping.street.trim(),
      number: shipping.number.trim(),
      complement: typeof shipping.complement === "string" ? shipping.complement.trim() : "",
      neighborhood: shipping.neighborhood.trim(),
      city: shipping.city.trim(),
    },
  };
}

async function readJson(request) {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return { error: "Corpo da requisição muito grande." };
  }

  const text = await request.text();
  if (text.length > MAX_REQUEST_BYTES) {
    return { error: "Corpo da requisição muito grande." };
  }

  try {
    return { data: JSON.parse(text) };
  } catch {
    return { error: "JSON inválido." };
  }
}

function hexFromBytes(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifyWebhookSignature(request, paymentId, secret) {
  const signatureHeader = request.headers.get("x-signature");
  const requestId = request.headers.get("x-request-id");
  if (!signatureHeader || !requestId || !secret) {
    return false;
  }

  const signatureParts = Object.fromEntries(
    signatureHeader.split(",").map((part) => {
      const separator = part.indexOf("=");
      return separator < 0
        ? [part.trim(), ""]
        : [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
    }),
  );
  const timestamp = signatureParts.ts;
  const suppliedSignature = signatureParts.v1;
  if (!/^\d+$/.test(timestamp || "") || !/^[a-f\d]{64}$/i.test(suppliedSignature || "")) {
    return false;
  }

  const manifest = `id:${String(paymentId).toLowerCase()};request-id:${requestId};ts:${timestamp};`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = hexFromBytes(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest))),
  );
  if (expected.length !== suppliedSignature.length) {
    return false;
  }

  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= expected.charCodeAt(index) ^ suppliedSignature.toLowerCase().charCodeAt(index);
  }
  return mismatch === 0;
}

async function createCheckout(request, env, url, headers) {
  const parsed = await readJson(request);
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, 400, headers);
  }

  const checkout = parseCheckout(parsed.data);
  if (!checkout) {
    return jsonResponse({ error: "Confira os dados do pedido e tente novamente." }, 400, headers);
  }

  if (!env.MP_ACCESS_TOKEN) {
    return jsonResponse({ error: "O pagamento não está configurado no servidor." }, 503, headers);
  }

  let storeUrl;
  try {
    storeUrl = new URL(env.STORE_URL);
    if (storeUrl.protocol !== "https:" && storeUrl.hostname !== "localhost") {
      return jsonResponse({ error: "A URL da loja não está configurada com segurança." }, 503, headers);
    }
  } catch {
    return jsonResponse({ error: "A URL da loja não está configurada." }, 503, headers);
  }

  const placeholders = checkout.items.map(() => "?").join(", ");
  const { results: products } = await env.DB.prepare(
    `SELECT id, name, price_cents, stock FROM products WHERE active = 1 AND id IN (${placeholders})`,
  ).bind(...checkout.items.map((item) => item.product_id)).all();

  if (products.length !== checkout.items.length) {
    return jsonResponse({ error: "Um ou mais produtos não estão disponíveis." }, 409, headers);
  }

  const orderItems = checkout.items.map((item) => {
    const product = products.find((candidate) => candidate.id === item.product_id);
    if (
      !product ||
      !Number.isSafeInteger(product.price_cents) ||
      product.price_cents <= 0 ||
      !Number.isSafeInteger(product.stock) ||
      product.stock < item.quantity
    ) {
      return null;
    }
    return { ...item, product, unit_price_cents: product.price_cents };
  });

  if (orderItems.some((item) => item === null)) {
    return jsonResponse({ error: "Estoque insuficiente ou produto indisponível." }, 409, headers);
  }

  const totalCents = orderItems.reduce(
    (total, item) => total + item.unit_price_cents * item.quantity,
    0,
  );
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    return jsonResponse({ error: "O valor do pedido é inválido." }, 400, headers);
  }

  const orderResult = await env.DB.prepare(
    "INSERT INTO orders (customer_name, customer_email, status, total_cents, payment_provider) VALUES (?, ?, 'pending', ?, 'mercadopago')",
  ).bind(checkout.customer_name, checkout.customer_email, totalCents).run();
  const orderId = orderResult.meta?.last_row_id;
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw new Error("D1 did not return an order ID.");
  }

  await env.DB.batch([
    ...orderItems.map((item) =>
      env.DB.prepare(
        "INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)",
      ).bind(orderId, item.product.id, item.quantity, item.unit_price_cents),
    ),
    env.DB.prepare(
      "INSERT INTO order_shipping (order_id, customer_phone, postal_code, state, street, street_number, complement, neighborhood, city) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      orderId,
      checkout.customer_phone,
      checkout.shipping_address.postal_code,
      checkout.shipping_address.state,
      checkout.shipping_address.street,
      checkout.shipping_address.number,
      checkout.shipping_address.complement,
      checkout.shipping_address.neighborhood,
      checkout.shipping_address.city,
    ),
  ]);

  const siteUrl = storeUrl.origin;
  let preferenceResponse;
  try {
    preferenceResponse = await fetch("https://api.mercadopago.com/checkout/preferences", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        items: orderItems.map((item) => ({
          id: String(item.product.id),
          title: item.product.name,
          quantity: item.quantity,
          currency_id: "BRL",
          unit_price: item.unit_price_cents / 100,
        })),
        payer: {
          name: checkout.customer_name,
          email: checkout.customer_email,
        },
        external_reference: String(orderId),
        notification_url: `${url.origin}/api/webhook`,
        back_urls: {
          success: `${siteUrl}/loja.html?pagamento=retorno`,
          pending: `${siteUrl}/loja.html?pagamento=retorno`,
          failure: `${siteUrl}/loja.html?pagamento=retorno`,
        },
        auto_return: "approved",
      }),
    });
  } catch {
    await env.DB.prepare(
      "UPDATE orders SET status = 'canceled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
    ).bind(orderId).run();
    console.error("Mercado Pago preference request failed");
    return jsonResponse({ error: "Não foi possível conectar ao serviço de pagamento." }, 502, headers);
  }

  let preference;
  try {
    preference = await preferenceResponse.json();
  } catch {
    preference = null;
  }

  if (!preferenceResponse.ok || typeof preference?.init_point !== "string") {
    await env.DB.prepare(
      "UPDATE orders SET status = 'canceled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'pending'",
    ).bind(orderId).run();
    console.error("Mercado Pago preference creation failed", preferenceResponse.status);
    return jsonResponse({ error: "Não foi possível iniciar o pagamento. Tente novamente." }, 502, headers);
  }

  return jsonResponse({
    order_id: orderId,
    checkout_url: preference.sandbox_init_point || preference.init_point,
  }, 201, headers);
}

async function handleWebhook(request, env, headers) {
  if (!env.MP_ACCESS_TOKEN || !env.MP_WEBHOOK_SECRET) {
    return jsonResponse({ error: "O webhook de pagamento não está configurado." }, 503, headers);
  }

  const parsed = await readJson(request);
  if (parsed.error || !isRecord(parsed.data)) {
    return jsonResponse({ error: parsed.error || "Notificação inválida." }, 400, headers);
  }

  const paymentId = parsed.data.data?.id;
  if (parsed.data.type !== "payment" || !/^\d+$/.test(String(paymentId || ""))) {
    return jsonResponse({ received: true }, 200, headers);
  }

  if (!(await verifyWebhookSignature(request, paymentId, env.MP_WEBHOOK_SECRET))) {
    return jsonResponse({ error: "Assinatura do webhook inválida." }, 401, headers);
  }

  let paymentResponse;
  try {
    paymentResponse = await fetch(
      `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
      { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } },
    );
  } catch {
    console.error("Mercado Pago payment lookup request failed");
    return jsonResponse({ error: "Não foi possível consultar o pagamento." }, 502, headers);
  }
  if (!paymentResponse.ok) {
    console.error("Mercado Pago payment lookup failed", paymentResponse.status);
    return jsonResponse({ error: "Não foi possível consultar o pagamento." }, 502, headers);
  }

  let payment;
  try {
    payment = await paymentResponse.json();
  } catch {
    return jsonResponse({ error: "A resposta do Mercado Pago é inválida." }, 502, headers);
  }
  const orderId = Number(payment.external_reference);
  if (
    !Number.isSafeInteger(orderId) ||
    orderId <= 0 ||
    payment.currency_id !== "BRL" ||
    !Number.isFinite(payment.transaction_amount)
  ) {
    return jsonResponse({ error: "Dados do pagamento inválidos." }, 400, headers);
  }

  const order = await env.DB.prepare(
    "SELECT id, total_cents, status FROM orders WHERE id = ?",
  ).bind(orderId).first();
  if (!order) {
    console.error("Payment references an unknown order", orderId);
    return jsonResponse({ received: true }, 200, headers);
  }

  if (Math.round(payment.transaction_amount * 100) !== order.total_cents) {
    console.error("Payment amount does not match order", orderId);
    return jsonResponse({ error: "O valor do pagamento não corresponde ao pedido." }, 400, headers);
  }

  if (payment.status === "approved") {
    if (order.status === "paid" || order.status === "inventory_review") {
      return jsonResponse({ received: true }, 200, headers);
    }

    const inventoryResults = await env.DB.batch([
      env.DB.prepare(
        "UPDATE orders SET status = 'paid', payment_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status NOT IN ('paid', 'inventory_review')",
      ).bind(String(paymentId), orderId),
      env.DB.prepare(
        "INSERT OR IGNORE INTO order_inventory (order_id) SELECT ? WHERE changes() > 0 AND NOT EXISTS (SELECT 1 FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ? AND p.stock < oi.quantity)",
      ).bind(orderId, orderId),
      env.DB.prepare(
        "UPDATE products SET stock = stock - (SELECT quantity FROM order_items WHERE order_id = ? AND product_id = products.id) WHERE id IN (SELECT product_id FROM order_items WHERE order_id = ?) AND changes() > 0",
      ).bind(orderId, orderId),
    ]);

    const orderWasUpdated = inventoryResults[0]?.meta?.changes === 1;
    const inventoryWasDeducted = inventoryResults[1]?.meta?.changes === 1;
    if (orderWasUpdated && !inventoryWasDeducted) {
      await env.DB.prepare(
        "UPDATE orders SET status = 'inventory_review', payment_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'paid'",
      ).bind(String(paymentId), orderId).run();
      console.error("Approved payment requires inventory review", orderId);
    }
  } else {
    const newStatus =
      payment.status === "rejected" || payment.status === "cancelled"
        ? "canceled"
        : "pending";
    await env.DB.prepare(
      "UPDATE orders SET status = CASE WHEN status IN ('paid', 'inventory_review') THEN status ELSE ? END, payment_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).bind(newStatus, String(paymentId), orderId).run();
  }

  return jsonResponse({ received: true }, 200, headers);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const allowedOrigin = env.STORE_URL ? new URL(env.STORE_URL).origin : "*";
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, x-signature, x-request-id",
      "Content-Type": "application/json",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === "/api/products" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT id, name, price_cents, stock, image_url FROM products WHERE active = 1 ORDER BY id",
      ).all();
      return jsonResponse(results, 200, corsHeaders);
    }

    if (url.pathname === "/api/checkout" && request.method === "POST") {
      return createCheckout(request, env, url, corsHeaders);
    }

    if (url.pathname === "/api/webhook" && request.method === "POST") {
      return handleWebhook(request, env, corsHeaders);
    }

    return jsonResponse({ error: "Rota não encontrada." }, 404, corsHeaders);
  },
};
