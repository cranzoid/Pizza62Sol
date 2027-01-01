/**
 * Counter and phone order entry.
 *
 * The load-bearing test is the one about spoofing. The whole value of tagging
 * orders by channel is that the owner can trust "47 walk-ins" — and the moment a
 * stranger on the internet can label their own order `walk_in`, that number
 * becomes fiction and so does every decision made from it. So `channel` is a
 * trusted context argument rather than a field on the request body, and this
 * file proves the public endpoint cannot reach it.
 *
 * The other property worth pinning: a counter order goes through `createOrder`,
 * so it is priced, taxed and ticketed identically to a website order. A second
 * pricing implementation at the till is how a restaurant ends up with two sets
 * of books.
 *
 * Requires a reachable Postgres; skipped otherwise.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { getPool, closePool } = await import("@/db/pg-driver");
const { createPasswordHash } = await import("@/lib/auth");
const { POST: loginRoute } = await import("@/app/api/auth/login/route");
const { POST: staffOrderRoute, PUT: staffOrderEditRoute } = await import("@/app/api/admin/orders/route");
const { POST: staffActionRoute } = await import("@/app/api/admin/actions/route");
const { POST: publicOrderRoute } = await import("@/app/api/orders/route");
const { getSetting } = await import("@/db/runtime");
const { nextOrderSlots } = await import("@/lib/domain");
const { loadOrderCore } = await import("@/lib/order-detail");
const { onlineBalanceCents } = await import("@/lib/order-edit");

const reachable = await getPool()
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);

after(async () => {
  await closePool();
});

const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

const RUN = crypto.randomUUID().slice(0, 8);
let counter = 0;
const nextClientIp = () => `198.51.100.${(counter += 1) % 250}-${RUN}`;
const nextKey = () => `staff-${RUN}-${crypto.randomUUID()}-${crypto.randomUUID()}`;
const PASSWORD = "Correct Horse Battery Staple 62";

// The store is only open part of the day, so every order here is scheduled into
// the next open slot rather than depending on when the suite happens to run.
const hours = reachable
  ? await getSetting<Array<{ weekday: number; openMinute: number; closeMinute: number }>>("hours")
  : [];
// 45 minutes, not 30: a delivery needs its 30-minute lead at the moment each
// test runs, and a slot only just clearing it when the file loads is refused if
// the suite crosses a 15-minute boundary before the delivery tests reach it.
const SLOT = reachable
  ? nextOrderSlots({ now: Date.now(), hours, timeZone: "America/Toronto", leadMinutes: 45, limit: 1 })[0]
  : 0;
const schedule = { type: "scheduled" as const, scheduledFor: SLOT };

async function signedInAs(role: "owner" | "employee", permissions: string[] = []): Promise<string> {
  const id = crypto.randomUUID();
  const email = `till-${id}@example.test`;
  const hash = await createPasswordHash(PASSWORD);
  const now = Date.now();
  await getPool().query(
    `INSERT INTO staff_users (id,email,name,role,password_hash,password_salt,password_iterations,permissions_json,active,created_at,updated_at)
     VALUES ($1,$2,'Till Tester',$3,$4,$5,$6,$7,1,$8,$8)`,
    [id, email, role, hash.hash, hash.salt, hash.iterations, JSON.stringify(permissions), now],
  );
  const response = await loginRoute(
    new Request("https://order.pizza62.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-azure-clientip": nextClientIp() },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  assert.equal(response.status, 200);
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

const staffOrder = (cookie: string, body: unknown) =>
  staffOrderRoute(
    new Request("https://order.pizza62.test/api/admin/orders", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const staffAction = (cookie: string, body: unknown) =>
  staffActionRoute(
    new Request("https://order.pizza62.test/api/admin/actions", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const cart = { fulfilment: "pickup", items: [{ productId: "poutine", quantity: 2 }], paymentMethod: "pay_at_store", schedule };

const channelOf = async (orderNumber: string) =>
  (
    await getPool().query<{ channel: string }>("SELECT channel FROM orders WHERE order_number = $1", [orderNumber])
  ).rows[0].channel;

// --- the property the whole feature rests on --------------------------------

withDb("a customer cannot label their own order as a walk-in", async () => {
  // If they could, "47 walk-ins this week" is fiction, and so is every decision
  // taken from it.
  const response = await publicOrderRoute(
    new Request("https://order.pizza62.test/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "x-azure-clientip": nextClientIp() },
      body: JSON.stringify({
        ...cart,
        channel: "walk_in",
        idempotencyKey: nextKey(),
        customer: { name: "Sneaky Pete", phone: "905-555-0100", email: "pete@example.test" },
      }),
    }),
  );
  assert.equal(response.status, 201, await response.clone().text());
  const result = (await response.json()) as { orderNumber: string };
  assert.equal(await channelOf(result.orderNumber), "online", "the request body must not be able to set the channel");
});

withDb("refuses an employee without the override permission", async () => {
  const cookie = await signedInAs("employee", ["view_orders"]);
  const response = await staffOrder(cookie, { ...cart, channel: "walk_in", idempotencyKey: nextKey(), customer: { name: "Counter" } });
  assert.equal(response.status, 403);
});

withDb("refuses an unauthenticated caller", async () => {
  const response = await staffOrderRoute(
    new Request("https://order.pizza62.test/api/admin/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...cart, channel: "walk_in", idempotencyKey: nextKey(), customer: { name: "Counter" } }),
    }),
  );
  assert.equal(response.status, 401);
});

withDb("refuses an unrecognised channel rather than defaulting it", async () => {
  // Defaulting would silently file a mistyped channel as a website order, which
  // is the failure mode that is hardest to notice later.
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, { ...cart, channel: "carrier-pigeon", idempotencyKey: nextKey(), customer: { name: "Counter" } });
  assert.equal(response.status, 400);
});

// --- taking an order ---------------------------------------------------------

withDb("records a walk-in with only a name", async () => {
  // A customer buying two slices has not given an email address. Demanding one
  // produces `x@x.com` typed by staff to get past the form, which is worse than
  // an empty field because it looks like data.
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    ...cart,
    channel: "walk_in",
    idempotencyKey: nextKey(),
    customer: { name: "Blue cap" },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const result = (await response.json()) as {
    orderNumber: string;
    orderId: string;
    printOrder: { order_number: string; channel: string; acknowledged_at: number; items: unknown[] };
  };
  assert.equal(await channelOf(result.orderNumber), "walk_in");
  assert.equal(result.printOrder.order_number, result.orderNumber);
  assert.equal(result.printOrder.channel, "walk_in");
  assert.ok(result.printOrder.acknowledged_at);
  assert.equal(result.printOrder.items.length, 1, "the placement response carries the committed print ticket");

  // And no confirmation is queued to nowhere — one permanently failed row per
  // counter order would bury the real delivery failures.
  const outbox = await getPool().query<{ kind: string }>(
    "SELECT kind FROM notification_outbox WHERE payload_json::jsonb->>'orderId' = $1",
    [result.orderId],
  );
  const kinds = outbox.rows.map((row) => row.kind);
  assert.ok(!kinds.includes("customer_order_confirmation"), "nothing addressed to a customer with no address");
  assert.ok(!kinds.includes("feedback_request"));
  // The employee taking the walk-in has already seen it. Ringing the kitchen
  // phone about that same action is a false alert; only outside orders queue it.
  assert.ok(!kinds.includes("restaurant_new_order"));
  const acknowledgement = await getPool().query<{ acknowledged_at: number | null }>(
    "SELECT acknowledged_at FROM orders WHERE id = $1",
    [result.orderId],
  );
  assert.ok(acknowledgement.rows[0].acknowledged_at, "walk-ins are acknowledged at entry");
});

withDb("still emails a phone customer who gives an address", async () => {
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    ...cart,
    channel: "phone",
    idempotencyKey: nextKey(),
    customer: { name: "Ada", phone: "905-555-0142", email: "ada@example.test" },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const result = (await response.json()) as { orderNumber: string; orderId: string };
  assert.equal(await channelOf(result.orderNumber), "phone");
  const outbox = await getPool().query<{ kind: string }>(
    "SELECT kind FROM notification_outbox WHERE payload_json::jsonb->>'orderId' = $1",
    [result.orderId],
  );
  const kinds = outbox.rows.map((row) => row.kind);
  assert.ok(kinds.includes("customer_order_confirmation"));
  assert.ok(kinds.includes("restaurant_new_order"), "phone orders retain the restaurant alert");
});

withDb("prices a counter order exactly like a website order", async () => {
  // Same cart, both routes. If these ever diverge the day's HST stops adding up.
  const cookie = await signedInAs("owner");
  const staffResponse = await staffOrder(cookie, {
    ...cart,
    channel: "walk_in",
    idempotencyKey: nextKey(),
    customer: { name: "Counter" },
  });
  const staffResult = (await staffResponse.json()) as { orderNumber: string };

  const webResponse = await publicOrderRoute(
    new Request("https://order.pizza62.test/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "x-azure-clientip": nextClientIp() },
      body: JSON.stringify({
        ...cart,
        idempotencyKey: nextKey(),
        customer: { name: "Website", phone: "905-555-0143", email: "web@example.test" },
      }),
    }),
  );
  const webResult = (await webResponse.json()) as { orderNumber: string };

  const rows = await getPool().query<{ order_number: string; subtotal_cents: number; tax_cents: number; total_cents: number }>(
    "SELECT order_number, subtotal_cents, tax_cents, total_cents FROM orders WHERE order_number = ANY($1)",
    [[staffResult.orderNumber, webResult.orderNumber]],
  );
  assert.equal(rows.rows.length, 2);
  const [first, second] = rows.rows;
  assert.equal(first.subtotal_cents, second.subtotal_cents);
  assert.equal(first.tax_cents, second.tax_cents);
  assert.equal(first.total_cents, second.total_cents);
});

/**
 * The till can now build a pizza, so it can now build it *wrong*.
 *
 * Ringing in "large, three toppings, extra cheese, no mushrooms, thin crust"
 * exercises every part of an item the counter previously could not send at all:
 * a variation, placed toppings, a per-option surcharge, a recipe omission and an
 * option group. The property that matters is not that it succeeds — it is that
 * the price and the snapshot are indistinguishable from the same pizza ordered
 * on the website, because both sides now run one customizer and one encoder.
 */
withDb("builds a customized pizza at the counter, priced like the website's", async () => {
  const cookie = await signedInAs("owner");
  // A pickup pizza, because Pizza by Size is delivery-only now and a pickup
  // ticket for one is refused by the same rule the storefront hides it under.
  const pizza = {
    productId: "pickup-large-three",
    variationId: "pickup-large-three-size",
    quantity: 1,
    toppings: [
      { toppingId: "pepperoni", placement: "whole" },
      { toppingId: "mushrooms", placement: "whole" },
      { toppingId: "onions", placement: "right" },
      { toppingId: "jalapenos", placement: "left" },
    ],
    extraCheese: true,
    modifiers: [
      { id: "pizza-crust", values: ["Thin Crust"] },
      { id: "pizza-bake-sauce", values: ["Well Done"] },
    ],
    specialInstructions: "Cut into squares",
  };
  const built = { fulfilment: "pickup", items: [pizza], paymentMethod: "pay_at_store", schedule };

  const staffResponse = await staffOrder(cookie, { ...built, channel: "phone", idempotencyKey: nextKey(), customer: { name: "Phone order" } });
  assert.equal(staffResponse.status, 201, await staffResponse.clone().text());
  const staffResult = (await staffResponse.json()) as { orderNumber: string };

  const webResponse = await publicOrderRoute(
    new Request("https://order.pizza62.test/api/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "x-azure-clientip": nextClientIp() },
      body: JSON.stringify({ ...built, idempotencyKey: nextKey(), customer: { name: "Website", phone: "905-555-0144", email: "web2@example.test" } }),
    }),
  );
  assert.equal(webResponse.status, 201);
  const webResult = (await webResponse.json()) as { orderNumber: string };

  const rows = await getPool().query<{ order_number: string; total_cents: number; snapshot_json: string; instructions: string | null }>(
    `SELECT o.order_number, o.total_cents, i.snapshot_json, i.instructions
     FROM orders o JOIN order_items i ON i.order_id = o.id
     WHERE o.order_number = ANY($1)`,
    [[staffResult.orderNumber, webResult.orderNumber]],
  );
  assert.equal(rows.rows.length, 2);
  const [till, web] = rows.rows;
  assert.equal(till.total_cents, web.total_cents, "a phone pizza and a web pizza cost the same");
  assert.equal(till.instructions, "Cut into squares");
  assert.deepEqual(JSON.parse(till.snapshot_json), JSON.parse(web.snapshot_json), "the kitchen ticket must be identical");

  // And the choices really did survive, rather than both sides dropping them.
  const snapshot = JSON.parse(till.snapshot_json) as {
    extraCheese: boolean;
    toppings: Array<{ toppingId: string; placement: string }>;
    modifiers: Array<{ id: string; values: Array<{ value: string }> }>;
  };
  assert.equal(snapshot.extraCheese, true);
  assert.equal(snapshot.toppings.find((entry) => entry.toppingId === "jalapenos")?.placement, "left");
  assert.deepEqual(
    snapshot.modifiers.find((modifier) => modifier.id === "pizza-crust")?.values.map((value) => value.value),
    ["Thin Crust"],
  );
});

/**
 * A deal has required choices — pizza sizes, cheese, toppings, the pops. The
 * counter could not offer one at all before, so this is the first time a deal
 * rung in by phone reaches the kitchen with its four flavours attached.
 */
withDb("rings in a deal, with a flavour chosen for every included can", async () => {
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    fulfilment: "pickup",
    items: [
      {
        productId: "deal-two-large-wings",
        quantity: 1,
        modifiers: [
          { id: "pizza-1-cheese", values: ["Regular Cheese"] },
          { id: "pizza-1-toppings", values: ["pepperoni"] },
          { id: "pizza-2-cheese", values: ["Regular Cheese"] },
          { id: "pizza-2-toppings", values: ["mushrooms"] },
          { id: "wing-style", values: ["Classic (non-breaded)"] }, { id: "wing-flavours", values: ["Honey Garlic"] },
          { id: "drink-1", values: ["Root Beer"] },
          { id: "drink-2", values: ["Canada Dry"] },
          { id: "drink-3", values: ["Crush Cream Soda"] },
          { id: "drink-4", values: ["Mountain Dew"] },
        ],
      },
    ],
    paymentMethod: "pay_at_store",
    schedule,
    channel: "phone",
    idempotencyKey: nextKey(),
    customer: { name: "Deal by phone" },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const result = (await response.json()) as { orderNumber: string };

  const row = await getPool().query<{ snapshot_json: string }>(
    `SELECT i.snapshot_json FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.order_number = $1`,
    [result.orderNumber],
  );
  const snapshot = JSON.parse(row.rows[0].snapshot_json) as { modifiers: Array<{ id: string; values: Array<{ value: string }> }> };
  const pops = snapshot.modifiers.filter((modifier) => modifier.id.startsWith("drink-"));
  assert.deepEqual(
    pops.map((pop) => pop.values[0].value),
    ["Root Beer", "Canada Dry", "Crush Cream Soda", "Mountain Dew"],
    "four included pops means four flavours on the ticket",
  );
});

withDb("records who rang it in", async () => {
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    ...cart,
    channel: "walk_in",
    idempotencyKey: nextKey(),
    customer: { name: "Counter" },
  });
  const result = (await response.json()) as { orderId: string };
  const audit = await getPool().query<{ action: string; actor_id: string }>(
    "SELECT action, actor_id FROM audit_log WHERE target_type = 'order' AND target_id = $1 AND action = 'order.staff_entry'",
    [result.orderId],
  );
  // An order that appeared at the counter with no record of who took it is the
  // first thing a cash-handling audit asks about.
  assert.equal(audit.rows.length, 1);
  assert.ok(audit.rows[0].actor_id);
});

withDb("quotes without creating anything", async () => {
  const cookie = await signedInAs("owner");
  const before = await getPool().query<{ count: number }>("SELECT COUNT(*) AS count FROM orders WHERE channel = 'walk_in'");
  const response = await staffOrder(cookie, { ...cart, channel: "walk_in", quoteOnly: true, customer: { name: "Counter" } });
  assert.equal(response.status, 200);
  const quote = (await response.json()) as { totals: { totalCents: number } };
  assert.ok(quote.totals.totalCents > 0, "the till needs the total before it takes the money");
  const after = await getPool().query<{ count: number }>("SELECT COUNT(*) AS count FROM orders WHERE channel = 'walk_in'");
  assert.equal(before.rows[0].count, after.rows[0].count);
});

withDb("rings in a tax-exempt slice combo through the shared till customizer contract", async () => {
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    fulfilment: "pickup",
    items: [{
      productId: "slice-combo",
      quantity: 1,
      modifiers: [
        { id: "slice-topping", values: ["pepperoni"] },
        { id: "included-dip", values: ["Dipping Sauce"] },
        { id: "drink-1", values: ["Coke"] },
      ],
    }],
    paymentMethod: "pay_at_store",
    schedule,
    channel: "walk_in",
    idempotencyKey: nextKey(),
    customer: { name: "Slice guest" },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const result = (await response.json()) as { orderId: string; printOrder: { tax_cents: number; total_cents: number } };
  assert.equal(result.printOrder.tax_cents, 0);
  assert.equal(result.printOrder.total_cents, 450);

  const item = (
    await getPool().query<{ taxable: number; snapshot_json: string }>(
      "SELECT taxable, snapshot_json FROM order_items WHERE order_id = $1",
      [result.orderId],
    )
  ).rows[0];
  assert.equal(item.taxable, 0);
  const snapshot = JSON.parse(item.snapshot_json) as { modifiers: Array<{ id: string }> };
  assert.deepEqual(snapshot.modifiers.map((modifier) => modifier.id), ["slice-topping", "included-dip", "drink-1"]);
});

// --- phone deliveries -------------------------------------------------------
//
// The till was pickup-only, which meant the one thing the phone is actually used
// for could not be rung in at all: the address, the delivery fee and the HST on
// it stayed on paper and out of the books. These pin the two properties that
// make taking it here safe — the address goes through the same validation a
// website delivery does, and the driver is never sent out without a number.

withDb("takes a phone delivery with an address, priced like a website delivery", async () => {
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    fulfilment: "delivery",
    items: [{ productId: "poutine", quantity: 3 }],
    paymentMethod: "pay_at_store",
    schedule,
    channel: "phone",
    idempotencyKey: nextKey(),
    customer: { name: "Ada", phone: "905-555-0142", email: "ada@example.test" },
    address: { line1: "55 Parkdale Ave N", unit: "2", city: "Hamilton", province: "ON", postalCode: "L8H 5W7" },
  });
  assert.equal(response.status, 201, await response.clone().text());
  const result = (await response.json()) as { orderNumber: string };

  const order = (
    await getPool().query<{ fulfilment: string; address_json: string; delivery_fee_cents: number; channel: string }>(
      "SELECT fulfilment, address_json, delivery_fee_cents, channel FROM orders WHERE order_number = $1",
      [result.orderNumber],
    )
  ).rows[0];
  assert.equal(order.fulfilment, "delivery");
  assert.equal(order.channel, "phone");
  // The fee is charged, which is the whole reason these could not stay on paper.
  assert.equal(Number(order.delivery_fee_cents), 350);
  const address = JSON.parse(order.address_json) as Record<string, string>;
  assert.equal(address.line1, "55 Parkdale Ave N");
  assert.equal(address.unit, "2");
  // Normalised by the same code the website uses — postal code spaced, city and
  // province fixed to the one delivery area.
  assert.equal(address.postalCode, "L8H 5W7");
  assert.equal(address.city, "Hamilton");
});

withDb("quotes a phone delivery paid at the door as ready to send", async () => {
  // The till greys out "Send & print" whenever the quote is not `ok`. The quote
  // used to refuse pay-at-the-door on every delivery, even from the till, so a
  // phone delivery could be keyed in but never sent — and never printed.
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    fulfilment: "delivery",
    items: [{ productId: "poutine", quantity: 3 }],
    paymentMethod: "pay_at_store",
    schedule,
    channel: "phone",
    quoteOnly: true,
    customer: { name: "Ada", phone: "905-555-0142" },
    address: { line1: "55 Parkdale Ave N", city: "Hamilton", province: "ON", postalCode: "L8H 5W7" },
  });
  assert.equal(response.status, 200);
  const quote = (await response.json()) as { ok: boolean; issues: Array<{ code: string }> };
  assert.deepEqual(quote.issues.map((issue) => issue.code), []);
  assert.equal(quote.ok, true);
});

withDb("the website caps pay-at-the-door delivery at $100; the till does not", async () => {
  // A stranger promising to pay a driver at the door is a risk the restaurant
  // takes only up to the website's limit. The till's exemption has no limit.
  const { quoteOrder } = await import("@/lib/order-service");
  const quote = await quoteOrder({
    fulfilment: "delivery",
    items: [{ productId: "poutine", quantity: 12 }],
    paymentMethod: "pay_at_store",
    schedule,
    customer: { name: "Ada", phone: "905-555-0142", email: "ada@example.test" },
    address: { line1: "55 Parkdale Ave N", city: "Hamilton", province: "ON", postalCode: "L8H 5W7" },
  } as never);
  assert.equal(quote.ok, false);
  assert.ok(quote.issues.some((issue) => issue.code === "PAYMENT_METHOD_UNAVAILABLE"));
});

withDb("refuses a delivery with no phone number for the driver", async () => {
  // Staff entry deliberately does not require contact details — a walk-in has
  // given none. A delivery is the one case that cannot do without one.
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    fulfilment: "delivery",
    items: [{ productId: "poutine", quantity: 3 }],
    paymentMethod: "pay_at_store",
    schedule,
    channel: "phone",
    idempotencyKey: nextKey(),
    customer: { name: "Ada" },
    address: { line1: "55 Parkdale Ave N", city: "Hamilton", province: "ON", postalCode: "L8H 5W7" },
  });
  assert.equal(response.status, 400);
  assert.match(String((await response.json()).error), /phone number/i);
});

withDb("still refuses a delivery address outside the area, even from the till", async () => {
  // The relaxation is about who may take payment at the door, not about where
  // the restaurant delivers. A counter cannot key past the radius check.
  const cookie = await signedInAs("owner");
  const response = await staffOrder(cookie, {
    fulfilment: "delivery",
    items: [{ productId: "poutine", quantity: 3 }],
    paymentMethod: "pay_at_store",
    schedule,
    channel: "phone",
    idempotencyKey: nextKey(),
    customer: { name: "Ada", phone: "905-555-0142" },
    address: { line1: "1 Yonge Street", city: "Toronto", province: "ON", postalCode: "M5E 1E5" },
  });
  assert.equal(response.status, 400);
});

// --- telling the customer the order moved -----------------------------------

withDb("queues an email when the kitchen marks an order ready, and not before", async () => {
  // The customer's interest in an order does not end at the confirmation. But
  // only the steps they would otherwise phone the counter about are mailed:
  // `preparing` is the kitchen's business, and mailing it turns a normal order
  // into four emails. The message carries the status it was queued *with*, so a
  // retry cannot deliver "ready for pickup" after the bag has been collected.
  const cookie = await signedInAs("owner");
  const created = await staffOrder(cookie, {
    ...cart,
    channel: "phone",
    idempotencyKey: nextKey(),
    customer: { name: "Ada", phone: "905-555-0142", email: "ada@example.test" },
  });
  assert.equal(created.status, 201);
  const { orderId } = (await created.json()) as { orderId: string };

  for (const status of ["preparing", "ready_for_pickup"]) {
    const moved = await staffAction(cookie, { action: "order.status", orderId, status });
    assert.equal(moved.status, 200, `could not move the order to ${status}`);
  }

  const queued = await getPool().query<{ recipient: string; payload_json: string }>(
    `SELECT recipient, payload_json FROM notification_outbox
     WHERE kind = 'customer_status_update' AND payload_json::jsonb->>'orderId' = $1
     ORDER BY created_at`,
    [orderId],
  );
  assert.deepEqual(
    queued.rows.map((row) => (JSON.parse(row.payload_json) as { status: string }).status),
    ["ready_for_pickup"],
  );
  assert.ok(queued.rows.every((row) => row.recipient === "ada@example.test"));
});

withDb("queues no status email for a counter order with no address to send it to", async () => {
  // A walk-in has given no email. Queuing a message to nowhere produces one
  // permanently failed row per counter order, in the exact place someone has to
  // look to find a real delivery failure.
  const cookie = await signedInAs("owner");
  const created = await staffOrder(cookie, {
    ...cart,
    channel: "walk_in",
    idempotencyKey: nextKey(),
    customer: { name: "Counter" },
  });
  const { orderId } = (await created.json()) as { orderId: string };
  for (const status of ["preparing", "ready_for_pickup"]) {
    assert.equal((await staffAction(cookie, { action: "order.status", orderId, status })).status, 200);
  }

  const queued = await getPool().query(
    `SELECT 1 FROM notification_outbox
     WHERE kind = 'customer_status_update' AND payload_json::jsonb->>'orderId' = $1`,
    [orderId],
  );
  assert.equal(queued.rowCount, 0);
});

withDb("tells a counter customer who left only a phone number that their order is ready", async () => {
  // Reported by the restaurant, December 2026: the update was queued only for
  // orders with an email, which a counter order almost never has.
  const cookie = await signedInAs("owner");
  const placeAndReady = async () => {
    const created = await staffOrder(cookie, {
      ...cart,
      channel: "walk_in",
      idempotencyKey: nextKey(),
      customer: { name: "Ada", phone: "905-555-0142" },
    });
    const { orderId } = (await created.json()) as { orderId: string };
    for (const status of ["preparing", "ready_for_pickup"]) {
      assert.equal((await staffAction(cookie, { action: "order.status", orderId, status })).status, 200);
    }
    const queued = await getPool().query<{ recipient: string | null; payload_json: string }>(
      `SELECT recipient, payload_json FROM notification_outbox
       WHERE kind = 'customer_status_update' AND payload_json::jsonb->>'orderId' = $1`,
      [orderId],
    );
    return queued.rows;
  };

  const previous = process.env.CUSTOMER_SMS_ENABLED;
  try {
    process.env.CUSTOMER_SMS_ENABLED = "true";
    const rows = await placeAndReady();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].recipient, null);
    assert.equal((JSON.parse(rows[0].payload_json) as { status: string }).status, "ready_for_pickup");

    // With customer texts switched off there is nothing to reach them with.
    process.env.CUSTOMER_SMS_ENABLED = "false";
    assert.equal((await placeAndReady()).length, 0);
  } finally {
    if (previous === undefined) delete process.env.CUSTOMER_SMS_ENABLED;
    else process.env.CUSTOMER_SMS_ENABLED = previous;
  }
});

// --- editing a placed order --------------------------------------------------

const editOrderRequest = (cookie: string, body: unknown) =>
  staffOrderEditRoute(
    new Request("https://order.pizza62.test/api/admin/orders", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

async function placeCounterOrder(cookie: string, extra: Record<string, unknown> = {}) {
  const response = await staffOrder(cookie, { ...cart, channel: "walk_in", idempotencyKey: nextKey(), customer: { name: "Edit me" }, ...extra });
  assert.equal(response.status, 201, await response.clone().text());
  const placed = (await response.json()) as { orderId: string; orderNumber: string };
  const row = await getPool().query<{ updated_at: string; total_cents: string }>("SELECT updated_at, total_cents FROM orders WHERE id = $1", [placed.orderId]);
  return { ...placed, totalCents: Number(row.rows[0].total_cents), updatedAt: Number(row.rows[0].updated_at) };
}

withDb("edits a placed counter order in place, keeping its number", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  const response = await editOrderRequest(cookie, {
    ...cart,
    orderId: placed.orderId,
    expectedUpdatedAt: placed.updatedAt,
    channel: "walk_in",
    items: [{ productId: "poutine", quantity: 3 }],
    customer: { name: "Edited name" },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const result = (await response.json()) as { orderNumber: string; totalCents: number; previousTotalCents: number; printOrder: { edited_at: number; items: Array<{ quantity: number }> } };
  assert.equal(result.orderNumber, placed.orderNumber, "the kitchen and the customer know the order by its number");
  assert.equal(result.previousTotalCents, placed.totalCents);
  assert.ok(result.totalCents > placed.totalCents);
  assert.ok(result.printOrder.edited_at, "the reprinted ticket says it replaces the earlier one");
  assert.equal(result.printOrder.items[0].quantity, 3);

  const order = await getPool().query("SELECT customer_name, total_cents, channel, status FROM orders WHERE id = $1", [placed.orderId]);
  assert.equal(order.rows[0].customer_name, "Edited name");
  assert.equal(Number(order.rows[0].total_cents), result.totalCents);
  assert.equal(order.rows[0].channel, "walk_in");
  const items = await getPool().query("SELECT quantity FROM order_items WHERE order_id = $1", [placed.orderId]);
  assert.deepEqual(items.rows.map((row) => Number(row.quantity)), [3], "the old items are replaced, not added to");
  const payment = await getPool().query("SELECT amount_cents FROM payments WHERE order_id = $1", [placed.orderId]);
  assert.equal(Number(payment.rows[0].amount_cents), result.totalCents);
  const events = await getPool().query("SELECT note, actor_type FROM order_events WHERE order_id = $1 AND note LIKE 'Edited at the till%'", [placed.orderId]);
  assert.equal(events.rows.length, 1);
  assert.equal(events.rows[0].actor_type, "staff");
});

withDb("refuses an edit made against an out-of-date copy of the order", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  const first = await editOrderRequest(cookie, { ...cart, orderId: placed.orderId, expectedUpdatedAt: placed.updatedAt, channel: "walk_in", customer: { name: "First" } });
  assert.equal(first.status, 200, await first.clone().text());
  // A second till still holding the version from before the first edit.
  const second = await editOrderRequest(cookie, {
    ...cart,
    orderId: placed.orderId,
    expectedUpdatedAt: placed.updatedAt,
    channel: "walk_in",
    items: [{ productId: "poutine", quantity: 5 }],
    customer: { name: "Second" },
  });
  assert.equal(second.status, 409);
  const order = await getPool().query("SELECT customer_name FROM orders WHERE id = $1", [placed.orderId]);
  assert.equal(order.rows[0].customer_name, "First");
  const items = await getPool().query("SELECT quantity FROM order_items WHERE order_id = $1", [placed.orderId]);
  assert.deepEqual(items.rows.map((row) => Number(row.quantity)), [2], "a refused edit writes nothing");
});

const edit = (cookie: string, orderId: string, extra: Record<string, unknown> = {}) =>
  editOrderRequest(cookie, { ...cart, orderId, channel: "walk_in", customer: { name: "Edited" }, ...extra });

const markPaidOnline = async (orderId: string) => {
  await getPool().query("UPDATE orders SET payment_method = 'online', payment_status = 'paid' WHERE id = $1", [orderId]);
  await getPool().query("UPDATE payments SET status = 'captured', provider = 'clover' WHERE order_id = $1", [orderId]);
};

const balanceOf = async (orderId: string) => onlineBalanceCents((await loadOrderCore(orderId))!);

withDb("edits a completed order and leaves it completed", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  await getPool().query("UPDATE orders SET status = 'completed' WHERE id = $1", [placed.orderId]);
  const response = await edit(cookie, placed.orderId, { items: [{ productId: "poutine", quantity: 1 }] });
  assert.equal(response.status, 200, await response.clone().text());
  const order = await getPool().query("SELECT status, total_cents FROM orders WHERE id = $1", [placed.orderId]);
  assert.equal(order.rows[0].status, "completed");
  assert.ok(Number(order.rows[0].total_cents) < placed.totalCents);
});

withDb("refuses to edit a cancelled order", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  await getPool().query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [placed.orderId]);
  assert.equal((await edit(cookie, placed.orderId)).status, 409);
});

withDb("a paid online order that gets dearer shows a balance until the difference is collected", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  await markPaidOnline(placed.orderId);
  assert.equal(await balanceOf(placed.orderId), 0);

  const dearer = await edit(cookie, placed.orderId, { items: [{ productId: "poutine", quantity: 3 }] });
  assert.equal(dearer.status, 200, await dearer.clone().text());
  const { totalCents } = (await dearer.json()) as { totalCents: number };
  assert.equal(await balanceOf(placed.orderId), totalCents - placed.totalCents);
  const charged = await getPool().query("SELECT amount_cents FROM payments WHERE order_id = $1", [placed.orderId]);
  assert.equal(Number(charged.rows[0].amount_cents), placed.totalCents, "what the card was charged does not change");

  const collected = await edit(cookie, placed.orderId, { items: [{ productId: "poutine", quantity: 3 }], collected: { tender: "cash" } });
  assert.equal(collected.status, 200, await collected.clone().text());
  assert.equal(await balanceOf(placed.orderId), 0);
});

withDb("a paid online order that gets cheaper owes a refund", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  await markPaidOnline(placed.orderId);
  const response = await edit(cookie, placed.orderId, { items: [{ productId: "poutine", quantity: 1 }] });
  assert.equal(response.status, 200, await response.clone().text());
  const { totalCents } = (await response.json()) as { totalCents: number };
  assert.equal(await balanceOf(placed.orderId), totalCents - placed.totalCents);
});

withDb("a line left alone keeps its price after the menu changes", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  const item = await getPool().query("SELECT id, unit_price_cents FROM order_items WHERE order_id = $1", [placed.orderId]);
  const before = await getPool().query("SELECT base_price_cents, sold_out FROM products WHERE id = 'poutine'");
  await getPool().query("UPDATE products SET base_price_cents = base_price_cents + 500, sold_out = 1 WHERE id = 'poutine'");
  try {
    const items = [{ productId: "poutine", quantity: 2, keptItemId: item.rows[0].id }];
    const quoted = await staffOrder(cookie, { ...cart, items, channel: "walk_in", quoteOnly: true, editOrderId: placed.orderId, customer: { name: "Kept" } });
    assert.equal(((await quoted.json()) as { totals: { totalCents: number } }).totals.totalCents, placed.totalCents);
    const response = await edit(cookie, placed.orderId, { items });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(((await response.json()) as { totalCents: number }).totalCents, placed.totalCents);
  } finally {
    await getPool().query("UPDATE products SET base_price_cents = $1, sold_out = $2 WHERE id = 'poutine'", [before.rows[0].base_price_cents, before.rows[0].sold_out]);
  }
});

withDb("an edit cannot take the total below what a gift card paid", async () => {
  const cookie = await signedInAs("owner");
  const placed = await placeCounterOrder(cookie);
  const card = crypto.randomUUID();
  await getPool().query(
    `INSERT INTO gift_cards (id,code_hash,code_suffix,initial_cents,balance_cents,origin,recipient_name,recipient_email,sender_name,issued_at,created_at,updated_at)
     VALUES ($1,$1,'TEST',$2,0,'staff_issue','Test','card@example.test','Test',$3,$3,$3)`,
    [card, placed.totalCents, Date.now()],
  );
  await getPool().query("UPDATE orders SET gift_card_id = $1, gift_card_applied_cents = total_cents WHERE id = $2", [card, placed.orderId]);
  assert.equal((await edit(cookie, placed.orderId, { items: [{ productId: "poutine", quantity: 1 }] })).status, 409);
});

withDb("anyone who can see orders can change one, but not ring one in", async () => {
  const owner = await signedInAs("owner");
  const placed = await placeCounterOrder(owner);
  const cookie = await signedInAs("employee", ["view_orders"]);
  const response = await edit(cookie, placed.orderId);
  assert.equal(response.status, 200, await response.clone().text());
  const fresh = await staffOrder(cookie, { ...cart, channel: "walk_in", quoteOnly: true, customer: { name: "New" } });
  assert.equal(fresh.status, 403);
  const nobody = await signedInAs("employee", []);
  assert.equal((await edit(nobody, placed.orderId)).status, 403);
});

withDb("keeps hidden contact details when someone who cannot see them edits", async () => {
  const owner = await signedInAs("owner");
  const placed = await placeCounterOrder(owner, { customer: { name: "Private", phone: "905-555-0142", email: "private@example.test" } });
  const cookie = await signedInAs("employee", ["view_orders", "manual_order_override"]);
  const response = await editOrderRequest(cookie, {
    ...cart,
    orderId: placed.orderId,
    channel: "walk_in",
    items: [{ productId: "poutine", quantity: 1 }],
    customer: { name: "Private" },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const order = await getPool().query("SELECT customer_phone, customer_email FROM orders WHERE id = $1", [placed.orderId]);
  assert.ok(order.rows[0].customer_phone, "the blank they were shown is not an edit");
  assert.equal(order.rows[0].customer_email, "private@example.test");
});
