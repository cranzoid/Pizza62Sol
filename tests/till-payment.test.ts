/**
 * Paying for a pickup separately from printing it (owner's request, December
 * 2026): the ticket prints when the order is taken, and the money is taken
 * when the customer comes back. The till must then know which orders are paid.
 *
 * Requires a reachable Postgres for the recording half; the rule and the
 * ticket wording are checked without one.
 */
import assert from "node:assert/strict";
import test from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { tillPaymentRefusal, tillTenderFromNote, tillPaymentNote, tillAmountDueCents } = await import("@/lib/till-payment");
const { buildPassPrntTicketHtml } = await import("@/lib/passprnt");
const { formatMoney, nextOrderSlots } = await import("@/lib/domain");
const { getPool, closePool } = await import("@/db/pg-driver");
const { getSetting } = await import("@/db/runtime");
const { createOrder } = await import("@/lib/order-service");
const { staffOrderContext } = await import("@/lib/order-policy");
const { recordTillPayment } = await import("@/lib/till-payment-store");
const { loadOrderCore } = await import("@/lib/order-detail");

const owed = { status: "received", fulfilment: "pickup", payment_method: "pay_at_store", payment_status: "pending_at_store", total_cents: 2260, gift_card_applied_cents: 0 };

test("an unpaid pickup owed at the store can take a payment", () => {
  assert.equal(tillPaymentRefusal(owed), null);
  assert.equal(tillPaymentRefusal({ ...owed, status: "completed" }), null, "food handed over before the money is still payable");
});

test("paid, delivery, online, cancelled and fully gift-carded orders cannot", () => {
  assert.match(tillPaymentRefusal({ ...owed, till_paid_at: 1 })!, /already been paid/);
  assert.match(tillPaymentRefusal({ ...owed, fulfilment: "delivery" })!, /driver/);
  assert.match(tillPaymentRefusal({ ...owed, payment_method: "online", payment_status: "paid" })!, /online/);
  assert.match(tillPaymentRefusal({ ...owed, status: "cancelled" })!, /cancelled/);
  assert.match(tillPaymentRefusal({ ...owed, gift_card_applied_cents: 2260 })!, /Nothing is owed/);
  assert.equal(tillAmountDueCents({ ...owed, gift_card_applied_cents: 1000 }), 1260);
});

test("the stored note says how it was paid", () => {
  assert.equal(tillTenderFromNote(tillPaymentNote("cash", 2260, formatMoney)), "cash");
  assert.equal(tillTenderFromNote(tillPaymentNote("card", 2260, formatMoney)), "card");
  assert.equal(tillTenderFromNote(tillPaymentNote("earlier", 2260, formatMoney)), "earlier");
  assert.equal(tillTenderFromNote("Edited at the till: total C$1 → C$2"), null);
});

test("the ticket says COLLECT until paid, then PAID with the tender, and a receipt says so on top", () => {
  const order = { ...owed, order_number: "P62-1234", items: [], created_at: Date.now() };
  assert.match(buildPassPrntTicketHtml(order, new Map(), Date.now()), />COLLECT</);
  const paid = { ...order, till_paid_at: Date.now(), till_paid_note: tillPaymentNote("card", 2260, formatMoney) };
  const ticket = buildPassPrntTicketHtml(paid, new Map(), Date.now());
  assert.match(ticket, /PAID &middot; CARD/);
  assert.doesNotMatch(ticket, />COLLECT</);
  assert.doesNotMatch(ticket, /CUSTOMER RECEIPT/);
  assert.match(buildPassPrntTicketHtml({ ...paid, print_as_receipt: true }, new Map(), Date.now()), /PAID &mdash; CUSTOMER RECEIPT/);
});

// --- recording it -------------------------------------------------------------

const reachable = await getPool().query("SELECT 1").then(() => true).catch(() => false);
const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);
test.after(async () => closePool());

async function pickupOrder() {
  const hours = await getSetting<Array<{ weekday: number; openMinute: number; closeMinute: number }>>("hours");
  const slot = nextOrderSlots({ now: Date.now(), hours, timeZone: "America/Toronto", leadMinutes: 30, limit: 1 })[0];
  return createOrder(
    {
      fulfilment: "pickup",
      items: [{ productId: "poutine", quantity: 1 }],
      paymentMethod: "pay_at_store",
      tip: { type: "none" },
      schedule: { type: "scheduled", scheduledFor: slot },
      customer: { name: "Pay Later Test", phone: "", email: "" },
      idempotencyKey: `till-pay-${crypto.randomUUID()}-${crypto.randomUUID()}`,
    },
    staffOrderContext("walk_in", "test-staff"),
  );
}

withDb("a payment is recorded once, shows on the order, and a second tap is refused", async () => {
  const order = await pickupOrder();
  const before = await loadOrderCore(order.orderId);
  assert.equal(before?.till_paid_at, null);
  assert.equal(tillPaymentRefusal(before!), null);

  const first = await recordTillPayment(order.orderId, "cash", "test-staff");
  assert.deepEqual(first, { ok: true, amountCents: Number(before!.total_cents), alreadyRecorded: false });

  const after = await loadOrderCore(order.orderId);
  assert.ok(Number(after?.till_paid_at) > 0);
  assert.equal(tillTenderFromNote(after?.till_paid_note), "cash");
  assert.equal(after?.payment_status, "pending_at_store", "the payment status other reports read is unchanged");

  const second = await recordTillPayment(order.orderId, "card", "test-staff");
  assert.deepEqual(second, { ok: false, status: 409, error: "This order has already been paid." });
  // Placing the same submission twice (an idempotent replay) is not an error.
  const replay = await recordTillPayment(order.orderId, "cash", "test-staff", { allowAlreadyPaid: true });
  assert.equal(replay.ok, true);

  const events = await getPool().query("SELECT note FROM order_events WHERE order_id = $1 AND note LIKE 'Paid at the till%'", [order.orderId]);
  assert.equal(events.rows.length, 1);
});

withDb("an order that does not exist is a 404", async () => {
  const outcome = await recordTillPayment("no-such-order", "cash", "test-staff");
  assert.deepEqual(outcome, { ok: false, status: 404, error: "That order could not be found." });
});
