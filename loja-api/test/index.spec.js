import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src";

function createDatabase({
  products = [],
  order = null,
  inventoryAvailable = true,
} = {}) {
  const statements = [];
  const db = {
    statements,
    prepare(sql) {
      return {
        bind(...values) {
          const statement = {
            sql,
            values,
            async all() {
              return { results: products };
            },
            async first() {
              return order;
            },
            async run() {
              statements.push({ sql, values });
              const changes =
                !inventoryAvailable && sql.includes("INSERT OR IGNORE INTO order_inventory")
                  ? 0
                  : 1;
              return {
                success: true,
                meta: sql.startsWith("INSERT INTO orders")
                  ? { last_row_id: 42 }
                  : { changes },
              };
            },
          };
          return statement;
        },
      };
    },
    async batch(batchStatements) {
      return Promise.all(batchStatements.map((statement) => statement.run()));
    },
  };
  return db;
}

function checkoutPayload(overrides = {}) {
  return {
    items: [{ product_id: 3, quantity: 2 }],
    customer_name: "Cliente de Teste",
    customer_email: "cliente@example.com",
    customer_phone: "(48) 99999-9999",
    shipping_address: {
      postal_code: "88000-000",
      state: "SC",
      street: "Rua de Teste",
      number: "10",
      complement: "",
      neighborhood: "Centro",
      city: "Florianópolis",
    },
    age_confirmed: true,
    ...overrides,
  };
}

function request(path, method, body, headers = {}) {
  return new Request(`https://loja-api.example${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function signatureFor(paymentId, requestId, timestamp, secret) {
  const manifest = `id:${paymentId};request-id:${requestId};ts:${timestamp};`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest)),
  );
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("store worker", () => {
  it("uses database prices when creating a Mercado Pago preference", async () => {
    const db = createDatabase({
      products: [
        {
          id: 3,
          name: "Piteira de vidro 7 cm",
          price_cents: 500,
          stock: 20,
        },
      ],
    });
    const fetch = vi.fn(async (_url, options) => {
      const preference = JSON.parse(options.body);
      expect(preference.items[0].unit_price).toBe(5);
      expect(preference.items[0].quantity).toBe(2);
      expect(preference.external_reference).toBe("42");
      return new Response(
        JSON.stringify({
          init_point: "https://www.mercadopago.com.br/checkout/v1/redirect",
        }),
        { status: 201 },
      );
    });
    vi.stubGlobal("fetch", fetch);

    const response = await worker.fetch(
      request("/api/checkout", "POST", checkoutPayload()),
      {
        DB: db,
        MP_ACCESS_TOKEN: "test-token",
        STORE_URL: "https://tormentamc.ss-mauricio-developer.workers.dev",
      },
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      order_id: 42,
      checkout_url: "https://www.mercadopago.com.br/checkout/v1/redirect",
    });
    expect(db.statements[0].sql).toContain("INSERT INTO orders");
    expect(db.statements[0].values[2]).toBe(1000);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects invalid quantities before creating an order", async () => {
    const db = createDatabase();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const response = await worker.fetch(
      request(
        "/api/checkout",
        "POST",
        checkoutPayload({ items: [{ product_id: 3, quantity: 0 }] }),
      ),
      {
        DB: db,
        MP_ACCESS_TOKEN: "test-token",
        STORE_URL: "https://tormentamc.ss-mauricio-developer.workers.dev",
      },
    );

    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(db.statements).toHaveLength(0);
  });

  it("rejects webhook requests with an invalid signature", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const response = await worker.fetch(
      request(
        "/api/webhook",
        "POST",
        { type: "payment", data: { id: "123456" } },
        {
          "x-request-id": "request-123",
          "x-signature": `ts=1234567890,v1=${"0".repeat(64)}`,
        },
      ),
      {
        DB: createDatabase(),
        MP_ACCESS_TOKEN: "test-token",
        MP_WEBHOOK_SECRET: "test-secret",
        STORE_URL: "https://tormentamc.ss-mauricio-developer.workers.dev",
      },
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("verifies the payment with Mercado Pago before marking an order as paid", async () => {
    const secret = "test-webhook-secret";
    const paymentId = "123456";
    const requestId = "request-123";
    const timestamp = "1234567890";
    const signature = await signatureFor(paymentId, requestId, timestamp, secret);
    const db = createDatabase({
      order: { id: 42, total_cents: 1000, status: "pending" },
    });
    const fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          external_reference: "42",
          currency_id: "BRL",
          transaction_amount: 10,
          status: "approved",
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetch);

    const response = await worker.fetch(
      request(
        "/api/webhook",
        "POST",
        { type: "payment", data: { id: paymentId } },
        {
          "x-request-id": requestId,
          "x-signature": `ts=${timestamp},v1=${signature}`,
        },
      ),
      {
        DB: db,
        MP_ACCESS_TOKEN: "test-token",
        MP_WEBHOOK_SECRET: secret,
        STORE_URL: "https://tormentamc.ss-mauricio-developer.workers.dev",
      },
    );

    expect(response.status).toBe(200);
    expect(fetch).toHaveBeenCalledOnce();
    expect(db.statements[0].sql).toContain("UPDATE orders SET status");
    expect(db.statements[0].values[0]).toBe(paymentId);
    expect(db.statements.some((statement) => statement.sql.includes("UPDATE products SET stock"))).toBe(true);
  });

  it("flags an approved payment for inventory review when stock ran out", async () => {
    const secret = "test-webhook-secret";
    const paymentId = "123456";
    const requestId = "request-123";
    const timestamp = "1234567890";
    const signature = await signatureFor(paymentId, requestId, timestamp, secret);
    const db = createDatabase({
      order: { id: 42, total_cents: 1000, status: "pending" },
      inventoryAvailable: false,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            external_reference: "42",
            currency_id: "BRL",
            transaction_amount: 10,
            status: "approved",
          }),
          { status: 200 },
        ),
      ),
    );

    const response = await worker.fetch(
      request(
        "/api/webhook",
        "POST",
        { type: "payment", data: { id: paymentId } },
        {
          "x-request-id": requestId,
          "x-signature": `ts=${timestamp},v1=${signature}`,
        },
      ),
      {
        DB: db,
        MP_ACCESS_TOKEN: "test-token",
        MP_WEBHOOK_SECRET: secret,
        STORE_URL: "https://tormentamc.ss-mauricio-developer.workers.dev",
      },
    );

    expect(response.status).toBe(200);
    expect(
      db.statements.some((statement) =>
        statement.sql.includes("SET status = 'inventory_review'"),
      ),
    ).toBe(true);
  });
});
