/**
 * Order creation, through the real route handler (R1.6).
 *
 * `POST /api/orders` is the most consequential path in the application: it is
 * where money is priced, where a duplicate submission either is or is not a
 * second charge, and where a failed payment either releases the customer's
 * checkout or locks them out of their own order. `tests/domain.test.ts` already
 * covers the pricing arithmetic in isolation; what was untested until now is the
 * route around it — the idempotency reservation, the side effects that must all
 * land or none, and the failure paths that unwind them.
 *
 * These call the exported `POST` with a real `Request` rather than going over
 * HTTP, so the rate limiter, the validation, the database writes and the error
 * mapping are all the ones production runs.
 *
 * Requires a reachable Postgres; skipped otherwise, like the driver suite.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";
// Gives every test its own rate-limit bucket via x-azure-clientip, so a suite
// of order submissions cannot exhaust the shared "direct" budget and start
// returning 429 partway through.
process.env.TRUST_PROXY_HEADERS = "true";

const { getPool, closePool } = await import("@/db/pg-driver");
const { POST: createOrderRoute } = await import("@/app/api/orders/route");
const { nextOrderSlots } = await import("@/lib/domain");
const { normalizeGiveaway, orderQualifies } = await import("@/lib/giveaway");

const reachable = await getPool()
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);

after(async () => {
  await closePool();
});

const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

let addressCounter = 0;
// A distinct caller per test, and per run: rate-limit budgets are stored in the
// database and outlive the process, so a counter that restarts identically each
// run would share buckets across runs and fail on a later `npm test` in the same
// window. The limiter treats the identity as an opaque string.
const RUN = crypto.randomUUID().slice(0, 8);
const nextClientIp = () => `198.51.100.${(addressCounter += 1) % 250}-${RUN}`;

const uniqueKey = () => `test-${crypto.randomUUID()}-${crypto.randomUUID()}`;

/**
 * The next time the restaurant is actually open.
 *
 * Orders are validated against the seeded opening hours, so a test that hard
 * coded a time would pass or fail depending on the hour it ran at. Asking the
 * same helper the checkout UI uses keeps them deterministic.
 */
async function nextOpenSlot(): Promise<number> {
  const { getSetting } = await import("@/db/runtime");
  const hours = await getSetting<Array<{ weekday: number; openMinute: number; closeMinute: number }>>("hours");
  const ordering = await getSetting<{ pickupEstimateMinutes: number; deliveryEstimateMinutes?: number }>("ordering");
  // A delivery needs its full lead time too; a pickup-only slot can fail
  // schedule validation before the payment rule this suite intends to test.
  const leadMinutes = Math.max(ordering.pickupEstimateMinutes, ordering.deliveryEstimateMinutes ?? 30) + 1;
  const slots = nextOrderSlots({ now: Date.now(), hours, timeZone: "America/Toronto", leadMinutes, limit: 4 });
  assert.ok(slots.length, "the seeded hours should offer an upcoming slot");
  return slots[0];
}

type OrderBody = Record<string, unknown>;

async function orderBody(overrides: OrderBody = {}): Promise<OrderBody> {
  return {
    idempotencyKey: uniqueKey(),
    fulfilment: "pickup",
    customer: { name: "Ada Lovelace", phone: "905-555-0142", email: "ada@example.test" },
    items: [{ productId: "poutine", quantity: 2 }],
    schedule: { type: "scheduled", scheduledFor: await nextOpenSlot() },
    paymentMethod: "pay_at_store",
    tip: { type: "none" },
    ...overrides,
  };
}

const post = (body: OrderBody, clientIp = nextClientIp()) =>
  createOrderRoute(
    new Request("https://order.pizza62.test/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "x-azure-clientip": clientIp },
      body: JSON.stringify(body),
    }),
  );

const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

// --- the happy path ---------------------------------------------------------

withDb("accepts a valid pickup order and prices it server-side", async () => {
  const response = await post(await orderBody());
  assert.equal(response.status, 201);
  const result = await json(response);

  assert.match(String(result.orderNumber), /^P62-\d+$/);
  assert.equal(result.status, "received");
  assert.equal(result.paymentStatus, "pending_at_store");
  assert.equal(result.duplicate, false);
  // 2 x Poutine at 899, plus 13% HST. The point is not the arithmetic — that is
  // domain.test.ts's job — but that the route used the catalog price rather than
  // anything the caller could influence.
  const price = result.price as Record<string, number>;
  assert.equal(price.menuSubtotalCents, 1798);
  assert.equal(price.totalCents, 2032);
  // Tracking and feedback tokens are returned once, in the clear, and stored
  // only as hashes — this is the customer's sole copy.
  assert.ok(String(result.trackingToken).length >= 32);
  assert.ok(String(result.feedbackToken).length >= 32);
});

withDb("lands every side effect of an accepted order", async () => {
  const result = await json(await post(await orderBody()));
  const orderId = String(result.orderId);
  const pool = getPool();

  // Counts come back as numbers, not strings: db/pg-driver.ts registers an int8
  // type parser precisely so the app's `=== 1` comparisons keep working.
  const counts = await pool.query<{ items: number; payments: number; events: number; outbox: number }>(
    `SELECT
       (SELECT count(*) FROM order_items WHERE order_id = $1) AS items,
       (SELECT count(*) FROM payments WHERE order_id = $1) AS payments,
       (SELECT count(*) FROM order_events WHERE order_id = $1) AS events,
       (SELECT count(*) FROM notification_outbox WHERE payload_json::jsonb->>'orderId' = $1) AS outbox`,
    [orderId],
  );
  // The audit's finding was that nothing drained the outbox; the row still has
  // to be written, or there is nothing for R1.4 to drain.
  // Four outbox rows, not one. R1.4 queues the customer's confirmation, the
  // restaurant's new-order alert (the audit's central finding — nothing
  // previously told the restaurant an order existed at all), and the delayed
  // feedback request (H-09). While the Thanksgiving Giveaway is running, this
  // order — C$17.98 of food, over the C$10 minimum — also earns an entry and
  // the "you're in" email that goes with it. Read from the live setting rather
  // than assumed, so this test is true before, during and after the giveaway.
  const setting = await pool.query<{ value_json: string }>("SELECT value_json FROM settings WHERE key = 'giveaway'");
  const giveaway = normalizeGiveaway(setting.rows[0] ? JSON.parse(setting.rows[0].value_json) : null);
  const entered = orderQualifies(giveaway, { placedAt: Date.now(), subtotalCents: 1798, discountCents: 0 });
  assert.deepEqual(counts.rows[0], { items: 1, payments: 1, events: 1, outbox: entered ? 4 : 3 });
  const kinds = await pool.query<{ kind: string }>(
    "SELECT kind FROM notification_outbox WHERE payload_json::jsonb->>'orderId' = $1 ORDER BY kind",
    [orderId],
  );
  assert.deepEqual(
    kinds.rows.map((row) => row.kind),
    entered
      ? ["customer_order_confirmation", "feedback_request", "giveaway_entry", "restaurant_new_order"]
      : ["customer_order_confirmation", "feedback_request", "restaurant_new_order"],
  );
});

/**
 * The order has to carry the campaign that produced it.
 *
 * The restaurant is buying Meta and Google clicks, and an ad platform's own
 * reporting is the only place that spend can currently be checked against —
 * which is a claim, not evidence. This is the evidence: the campaign labels on
 * the link the customer arrived by, stored on the order they placed.
 *
 * The second half of this test is the part that matters more. The value comes
 * from localStorage on a stranger's device and is written into a row that staff
 * read and export, so it is sanitised rather than trusted: known campaign fields
 * survive, everything else is dropped.
 */
withDb("stores the campaign that produced the order, and only campaign labels", async () => {
  const result = await json(await post(await orderBody({
    attribution: {
      first: { utm_source: "google", utm_medium: "cpc", utm_campaign: "always-on", gclid: "Cj0KCQ" },
      last: {
        utm_source: "facebook",
        utm_medium: "paid_social",
        utm_campaign: "game-day-2026",
        fbclid: "IwAR-test",
        landing_path: "/",
        captured_at: "2026-09-05T18:00:00.000Z",
        // Not campaign labels. None of these may reach the row.
        customer_email: "someone@example.test",
        note: "<script>alert(1)</script>",
      },
    },
  })));
  const stored = await getPool().query<{ attribution_json: string | null }>(
    "SELECT attribution_json FROM orders WHERE id = $1",
    [String(result.orderId)],
  );
  const attribution = JSON.parse(String(stored.rows[0].attribution_json));
  assert.equal(attribution.last.utm_campaign, "game-day-2026");
  assert.equal(attribution.last.fbclid, "IwAR-test");
  assert.equal(attribution.first.utm_source, "google");
  assert.deepEqual(
    Object.keys(attribution.last).sort(),
    ["captured_at", "fbclid", "landing_path", "utm_campaign", "utm_medium", "utm_source"],
  );
});

withDb("leaves attribution null when the customer arrived without a campaign", async () => {
  const result = await json(await post(await orderBody()));
  const stored = await getPool().query<{ attribution_json: string | null }>(
    "SELECT attribution_json FROM orders WHERE id = $1",
    [String(result.orderId)],
  );
  // Null rather than an empty object: a direct order has no campaign, and a row
  // that reads as "{}" invites a report to count it as one.
  assert.equal(stored.rows[0].attribution_json, null);
});

withDb("persists mixed taxable and tax-exempt lines with the exact payment total", async () => {
  const response = await post(await orderBody({
    items: [
      {
        productId: "slice-combo",
        quantity: 1,
        modifiers: [
          { id: "slice-topping", values: ["pepperoni"] },
          { id: "included-dip", values: ["Dipping Sauce"] },
          { id: "drink-1", values: ["Coke"] },
        ],
      },
      { productId: "poutine", quantity: 1 },
    ],
  }));
  assert.equal(response.status, 201, await response.clone().text());
  const result = await json(response);
  const price = result.price as Record<string, number>;
  assert.equal(price.menuSubtotalCents, 1349);
  assert.equal(price.taxableSubtotalCents, 899);
  assert.equal(price.nonTaxableSubtotalCents, 450);
  assert.equal(price.taxCents, 117);
  assert.equal(price.totalCents, 1466);

  const orderId = String(result.orderId);
  const stored = await getPool().query<{
    pricing_json: string;
    tax_cents: number;
    total_cents: number;
    payment_amount_cents: number;
  }>(
    `SELECT o.pricing_json, o.tax_cents, o.total_cents, p.amount_cents AS payment_amount_cents
     FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.id = $1`,
    [orderId],
  );
  const persistedPrice = JSON.parse(stored.rows[0].pricing_json) as Record<string, number>;
  assert.equal(persistedPrice.taxableSubtotalCents, 899);
  assert.equal(persistedPrice.nonTaxableSubtotalCents, 450);
  assert.equal(stored.rows[0].tax_cents, 117);
  assert.equal(stored.rows[0].total_cents, 1466);
  assert.equal(stored.rows[0].payment_amount_cents, 1466);

  const items = await getPool().query<{ product_id: string; taxable: number }>(
    "SELECT product_id, taxable FROM order_items WHERE order_id = $1 ORDER BY product_id",
    [orderId],
  );
  assert.deepEqual(items.rows, [
    { product_id: "poutine", taxable: 1 },
    { product_id: "slice-combo", taxable: 0 },
  ]);
});

withDb("a pay-at-store order parks no payment with a provider", async () => {
  const result = await json(await post(await orderBody()));
  const payment = await getPool().query<{ provider: string; status: string }>(
    "SELECT provider, status FROM payments WHERE order_id = $1",
    [String(result.orderId)],
  );
  assert.equal(payment.rows[0].provider, "store");
});

// --- idempotency ------------------------------------------------------------

withDb("replaying an idempotency key returns the same order, not a second one", async () => {
  // C-07. The failure this guards is the expensive one: a double-submit — a
  // refresh, a back button, an impatient second click — charging twice.
  const body = await orderBody();
  const first = await json(await post(body));
  const second = await post(body);

  assert.equal(second.status, 200, "a replay is not a creation");
  const replay = await json(second);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.orderId, first.orderId);
  assert.equal(replay.orderNumber, first.orderNumber);

  const rows = await getPool().query("SELECT id FROM orders WHERE id = $1", [String(first.orderId)]);
  assert.equal(rows.rowCount, 1);
});

withDb("a replay does not re-issue the tracking token", async () => {
  // The tokens are stored only as hashes, so they cannot be recovered on a
  // replay. Returning a fresh one would be worse than returning none: it would
  // not match the stored hash and would silently fail at the tracking endpoint.
  const body = await orderBody();
  await post(body);
  const replay = await json(await post(body));
  assert.equal(replay.trackingToken, undefined);
});

withDb("concurrent submissions of one key create exactly one order", async () => {
  // On Container Apps these land on different replicas, so only the database can
  // settle it — the reservation is an INSERT … ON CONFLICT DO NOTHING, and the
  // loser must resolve to the winner's order rather than start its own.
  const body = await orderBody();
  const responses = await Promise.all([post(body), post(body), post(body), post(body)]);
  const results = await Promise.all(responses.map(json));

  const created = results.filter((result) => result.duplicate === false);
  const numbers = new Set(results.map((result) => result.orderNumber).filter(Boolean));
  assert.equal(created.length, 1, "exactly one submission should create the order");
  assert.equal(numbers.size, 1, "every submission should resolve to the same order");
});

withDb("rejects an idempotency key too short to be unguessable", async () => {
  const response = await post(await orderBody({ idempotencyKey: "short" }));
  assert.equal(response.status, 400);
});

withDb("a rejected order leaves its key free to retry", async () => {
  // The key is reserved before validation runs, so a validation failure has to
  // unwind it. Otherwise a customer who mistypes an address once can never
  // complete that checkout — the retry resolves to a duplicate of nothing.
  const key = uniqueKey();
  const rejected = await post(await orderBody({ idempotencyKey: key, items: [] }));
  assert.equal(rejected.status, 400);

  const retried = await post(await orderBody({ idempotencyKey: key }));
  assert.equal(retried.status, 201, "the same key must be usable after a rejection");
  assert.equal((await json(retried)).duplicate, false);
});

// --- validation the route must not delegate to the client -------------------

withDb("ignores a client-supplied price", async () => {
  // The regression this guards is the obvious attack: pricing is recomputed from
  // the catalog, so anything the caller sends about money is inert.
  const result = await json(
    await post(await orderBody({ items: [{ productId: "poutine", quantity: 2, unitPriceCents: 1 }] })),
  );
  assert.equal((result.price as Record<string, number>).totalCents, 2032);
});

withDb("refuses an unknown product", async () => {
  const response = await post(await orderBody({ items: [{ productId: "not-a-real-product", quantity: 1 }] }));
  assert.equal(response.status, 400);
});

withDb("refuses a non-positive quantity", async () => {
  const response = await post(await orderBody({ items: [{ productId: "poutine", quantity: 0 }] }));
  assert.equal(response.status, 400);
});

withDb("refuses pay at the door for a delivery over $100", async () => {
  const response = await post(
    await orderBody({
      fulfilment: "delivery",
      paymentMethod: "pay_at_store",
      items: [{ productId: "poutine", quantity: 12 }],
      address: { line1: "55 Parkdale Ave N", city: "Hamilton", province: "ON", postalCode: "L8H 5W7" },
    }),
  );
  assert.equal(response.status, 400);
  assert.equal((await json(response)).code, "PAY_ONLINE_REQUIRED");
});

withDb("refuses a time outside opening hours", async () => {
  // 04:00 Toronto tomorrow: inside the 14-day horizon, outside every open day.
  const closed = new Date();
  closed.setUTCDate(closed.getUTCDate() + 1);
  closed.setUTCHours(8, 0, 0, 0);
  const response = await post(await orderBody({ schedule: { type: "scheduled", scheduledFor: closed.getTime() } }));
  assert.equal(response.status, 400);
  assert.match(String((await json(response)).error), /hours/i);
});

withDb("refuses an online order while Clover is unconfigured", async () => {
  // The customer must be stopped before an order row exists, not handed a 502
  // after one has been created and cancelled.
  const previous = { id: process.env.CLOVER_MERCHANT_ID, token: process.env.CLOVER_API_TOKEN };
  delete process.env.CLOVER_MERCHANT_ID;
  delete process.env.CLOVER_API_TOKEN;
  try {
    const response = await post(await orderBody({ paymentMethod: "online" }));
    assert.equal(response.status, 503);
    assert.equal((await json(response)).code, "PAYMENT_SETUP_REQUIRED");
  } finally {
    if (previous.id !== undefined) process.env.CLOVER_MERCHANT_ID = previous.id;
    if (previous.token !== undefined) process.env.CLOVER_API_TOKEN = previous.token;
  }
});

// --- rate limiting ----------------------------------------------------------

withDb("throttles one caller without affecting another", async () => {
  const noisy = nextClientIp();
  const quiet = nextClientIp();
  // The budget is 12 per 15 minutes; the 13th must be refused.
  const responses: Response[] = [];
  for (let attempt = 0; attempt < 13; attempt += 1) {
    responses.push(await post(await orderBody(), noisy));
  }
  assert.equal(responses.at(-1)?.status, 429);
  assert.equal((await post(await orderBody(), quiet)).status, 201, "another caller keeps its own budget");
});

// --- inline card declines and safe retries ----------------------------------

async function withInlineClover(run: () => Promise<void>) {
  const { clearIntegrationSecretCache } = await import("@/lib/integration-secrets");
  const names = ["CLOVER_MERCHANT_ID", "CLOVER_API_TOKEN", "CLOVER_PUBLIC_TOKEN", "CLOVER_IFRAME_ENABLED"];
  const previous = names.map((name) => process.env[name]);
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    CLOVER_MERCHANT_ID: "retry-test-merchant",
    CLOVER_API_TOKEN: "retry-test-private",
    CLOVER_PUBLIC_TOKEN: "retry-test-public",
    CLOVER_IFRAME_ENABLED: "true",
  });
  clearIntegrationSecretCache();
  try { await run(); } finally {
    globalThis.fetch = originalFetch;
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
    clearIntegrationSecretCache();
  }
}

withDb("a declined card can use a fresh attempt; stale tabs avoid a database collision and paid replays never charge again", async () => {
  await withInlineClover(async () => {
    const calls: Array<{ key: string | null; source: string }> = [];
    globalThis.fetch = (async (_url, init) => {
      const charge = JSON.parse(String(init?.body));
      calls.push({ key: new Headers(init?.headers).get("idempotency-key"), source: charge.source });
      return calls.length === 1
        ? Response.json({ error: { message: "DECLINED-XXX" } }, { status: 402 })
        : Response.json({ id: "paid-retry-test", status: "paid", amount: charge.amount });
    }) as typeof fetch;
    const first = await orderBody({ paymentMethod: "online", paymentToken: "clv_declined" });
    const declined = await post(first);
    assert.equal(declined.status, 402);
    assert.equal((await json(declined)).code, "PAYMENT_DECLINED");

    // Reproduces existing production tabs that still hold the declined key.
    const staleRetry = await post({ ...first, paymentToken: "clv_new_card" });
    assert.equal(staleRetry.status, 402);
    assert.equal((await json(staleRetry)).code, "PAYMENT_DECLINED");
    assert.equal(calls.length, 1, "a stale key must not make another Clover request");

    const retry = { ...first, idempotencyKey: uniqueKey(), paymentToken: "clv_new_card" };
    const accepted = await post(retry);
    assert.equal(accepted.status, 201);
    assert.equal((await json(accepted)).paymentStatus, "paid");
    const replay = await post(retry);
    assert.equal(replay.status, 200);
    assert.equal((await json(replay)).duplicate, true);
    assert.equal(calls.length, 2, "only the new attempt may charge again");
    assert.notEqual(calls[0].key, calls[1].key);
    assert.equal(calls[1].source, "clv_new_card");
    const payments = await getPool().query(
      "SELECT status, failure_reason FROM payments WHERE idempotency_key = ANY($1::text[]) ORDER BY created_at",
      [[first.idempotencyKey, retry.idempotencyKey]],
    );
    assert.deepEqual(payments.rows.map((row) => row.status), ["declined", "captured"]);
    assert.equal(payments.rows[0].failure_reason, "DECLINED-XXX");
  });
});

withDb("a confirmed card decline can be followed by pay-at-store with a new attempt", async () => {
  await withInlineClover(async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json({ error: { message: "Declined" } }, { status: 402 });
    }) as typeof fetch;
    const body = await orderBody({ paymentMethod: "online", paymentToken: "clv_declined" });
    assert.equal((await post(body)).status, 402);
    const response = await post({ ...body, idempotencyKey: uniqueKey(), paymentMethod: "pay_at_store", paymentToken: undefined });
    assert.equal(response.status, 201);
    assert.equal((await json(response)).paymentStatus, "pending_at_store");
    assert.equal(calls, 1);
  });
});

for (const outcome of ["network error", "pending charge"]) {
  withDb(`${outcome} retains the Clover key on retry instead of declaring a fresh card attempt`, async () => {
    await withInlineClover(async () => {
      const keys: Array<string | null> = [];
      globalThis.fetch = (async (_url, init) => {
        keys.push(new Headers(init?.headers).get("idempotency-key"));
        if (keys.length === 1) {
          if (outcome === "network error") throw new TypeError("fetch failed");
          return Response.json({ id: "pending-test", status: "pending" });
        }
        return Response.json({ id: "recovered-test", status: "paid", amount: JSON.parse(String(init?.body)).amount });
      }) as typeof fetch;
      const body = await orderBody({ paymentMethod: "online", paymentToken: "clv_test" });
      const response = await post(body);
      assert.equal(response.status, 502);
      assert.equal((await json(response)).code, "PAYMENT_PROVIDER_ERROR");
      const retry = await post(body);
      assert.equal(retry.status, 201);
      assert.equal((await json(retry)).paymentStatus, "paid");
      assert.equal(keys.length, 2);
      assert.equal(keys[0], keys[1], "uncertain outcomes must reuse Clover's deduplication key");
    });
  });
}

