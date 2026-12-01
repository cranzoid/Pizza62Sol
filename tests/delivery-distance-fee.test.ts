/**
 * The delivery fee by distance (owner's rule, December 2026): C$3.50 covers
 * the first 5 km from the store in a straight line, then 75¢ for every
 * kilometre started beyond that.
 *
 * The pure rule is checked on its own; then a quote and the order placed from
 * it are checked to charge the same distance fee — the till and the website
 * both refuse an order whose total is higher than the one they showed, so the
 * two disagreeing would turn every far delivery into a refusal.
 *
 * Azure Maps is stubbed. Requires a reachable Postgres for the second half.
 */
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { deliveryDistancePricing, deliveryFeeForDistance, validateDelivery, DELIVERY_DISTANCE_DEFAULTS } = await import("@/lib/domain");
const { getPool, closePool } = await import("@/db/pg-driver");
const { getSetting } = await import("@/db/runtime");
const { nextOrderSlots } = await import("@/lib/domain");
const { clearDeliveryAreaCaches } = await import("@/lib/delivery-area");
const { createOrder, quoteOrder } = await import("@/lib/order-service");
const { staffOrderContext } = await import("@/lib/order-policy");

const RULE = { feeCents: 350, includedKm: 5, perKmCents: 75 };

test("the first 5 km cost the base fee", () => {
  assert.equal(deliveryFeeForDistance(0, RULE), 350);
  assert.equal(deliveryFeeForDistance(3.2, RULE), 350);
  assert.equal(deliveryFeeForDistance(5, RULE), 350);
});

test("every kilometre started past 5 km adds 75¢", () => {
  assert.equal(deliveryFeeForDistance(5.1, RULE), 425);
  assert.equal(deliveryFeeForDistance(6, RULE), 425);
  assert.equal(deliveryFeeForDistance(6.3, RULE), 500);
  assert.equal(deliveryFeeForDistance(9.99, RULE), 725);
  assert.equal(deliveryFeeForDistance(10, RULE), 725);
});

test("a few metres of measuring noise at the boundary is not a kilometre", () => {
  assert.equal(deliveryFeeForDistance(5.004, RULE), 350);
  assert.equal(deliveryFeeForDistance(6.004, RULE), 425);
});

test("without a per-km rate the fee is flat, as before", () => {
  assert.equal(deliveryFeeForDistance(9, { feeCents: 350 }), 350);
  assert.equal(deliveryFeeForDistance(9, { feeCents: 350, includedKm: 5, perKmCents: 0 }), 350);
});

test("a delivery setting saved before the rule gets the owner's rule", () => {
  assert.deepEqual(deliveryDistancePricing({}), DELIVERY_DISTANCE_DEFAULTS);
  assert.deepEqual(deliveryDistancePricing({ includedKm: 4, perKmCents: 50 }), { includedKm: 4, perKmCents: 50 });
  assert.deepEqual(deliveryDistancePricing({ perKmCents: 0 }), { includedKm: 5, perKmCents: 0 });
});

test("the eligibility check charges by distance and still zeroes it for free delivery", () => {
  const config = { originLatitude: 43.23779, originLongitude: -79.79189, radiusKm: 10, feeCents: 350, minimumCents: 0, includedKm: 5, perKmCents: 75 };
  // About 6.3 km due south of the store.
  const far = { validated: true, latitude: 43.23779 - 6.3 / 111.2, longitude: -79.79189 };
  assert.equal(validateDelivery(far, config, 2000).feeCents, 500);
  assert.equal(validateDelivery(far, config, 2000, true).feeCents, 0);
});

// --- quote and order agree ----------------------------------------------------

const reachable = await getPool().query("SELECT 1").then(() => true).catch(() => false);
const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

const realFetch = globalThis.fetch;
afterEach(() => {
  clearDeliveryAreaCaches();
  globalThis.fetch = realFetch;
  delete process.env.AZURE_MAPS_SUBSCRIPTION_KEY;
});
test.after(async () => closePool());

/** Azure Maps places every address at this point. */
function mapsAt(latitude: number, longitude: number) {
  process.env.AZURE_MAPS_SUBSCRIPTION_KEY = "test-key";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("atlas.microsoft.com")
      ? new Response(JSON.stringify({ results: [{ position: { lat: latitude, lon: longitude }, matchConfidence: { confidence: "High" } }] }), { status: 200 })
      : realFetch(input, init)) as typeof fetch;
}

withDb("a quote with the address and the order placed from it charge the same distance fee", async () => {
  const business = await getSetting<{ latitude: number; longitude: number }>("business");
  const delivery = await getSetting<{ feeCents: number; includedKm?: number; perKmCents?: number }>("delivery");
  const hours = await getSetting<Array<{ weekday: number; openMinute: number; closeMinute: number }>>("hours");
  const slot = nextOrderSlots({ now: Date.now(), hours, timeZone: "America/Toronto", leadMinutes: 45, limit: 1 })[0];
  // 7.4 km south of the store: three kilometres started past the first five.
  mapsAt(business.latitude - 7.4 / 111.2, business.longitude);
  const expected = deliveryFeeForDistance(7.4, { feeCents: delivery.feeCents, ...deliveryDistancePricing(delivery) });
  assert.ok(expected > delivery.feeCents, "the far address costs more than the base fee");

  const address = { line1: "800 Upper Gage Ave", city: "Hamilton", province: "ON", postalCode: "L8V 4K5" };
  const cart = {
    fulfilment: "delivery" as const,
    items: [{ productId: "poutine", quantity: 3 }],
    paymentMethod: "pay_at_store" as const,
    tip: { type: "none" as const },
    schedule: { type: "scheduled" as const, scheduledFor: slot },
    customer: { name: "Distance Test", phone: "905-555-0177", email: "distance@example.test" },
  };
  const withoutAddress = await quoteOrder(cart, staffOrderContext("phone"));
  assert.equal(withoutAddress.totals.deliveryFeeCents, delivery.feeCents, "no address yet: the base fee");
  assert.equal(withoutAddress.delivery?.distanceKm, null);

  const quote = await quoteOrder({ ...cart, address }, staffOrderContext("phone"));
  assert.equal(quote.totals.deliveryFeeCents, expected);
  assert.equal(quote.delivery?.distanceKm, 7.4);

  const order = await createOrder(
    { ...cart, address, idempotencyKey: `distance-${crypto.randomUUID()}-${crypto.randomUUID()}`, expectedAmountDueCents: quote.totals.amountDueCents },
    staffOrderContext("phone"),
  );
  const stored = await getPool().query<{ delivery_fee_cents: number; total_cents: number }>(
    "SELECT delivery_fee_cents, total_cents FROM orders WHERE id = $1",
    [order.orderId],
  );
  assert.equal(stored.rows[0].delivery_fee_cents, expected);
  assert.equal(stored.rows[0].total_cents, quote.totals.totalCents);
});
