/**
 * The daily closeout: what the till should hold, one full day added up from the
 * database, and the email going out once, after closing.
 *
 * The database half requires a reachable Postgres; skipped otherwise.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { getPool, closePool } = await import("@/db/pg-driver");
const { businessDate, businessDayRange, cashDrawer, closeoutBlocks, closeoutIsDue } = await import("@/lib/closeout");
const { loadCloseout, queueCloseout, sweepCloseouts } = await import("@/lib/closeout-store");
const { formatMoney, zonedDateTimeToUtc } = await import("@/lib/domain");
const { renderCloseout, renderStaffShift } = await import("@/lib/notifications/messages");
const { tillPaymentNote } = await import("@/lib/till-payment");
const { createPasswordHash } = await import("@/lib/auth");
const { POST: login } = await import("@/app/api/auth/login/route");
const { GET: closeoutRoute, POST: closeoutPost } = await import("@/app/api/admin/closeout/route");
const { GET: analyticsRoute } = await import("@/app/api/admin/analytics/route");

const reachable = await getPool().query("SELECT 1").then(() => true).catch(() => false);
const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

const TZ = "America/Toronto";
// A Friday (closes at midnight) long before the shop opened, so nothing else is on it.
const DAY = "2019-06-14";
const at = (minute: number, date = DAY) => zonedDateTimeToUtc(date, minute, TZ);
const RUN = crypto.randomUUID().slice(0, 8);
const orderIds: string[] = [];
const staffIds: string[] = [];

after(async () => {
  if (reachable) {
    await getPool().query("DELETE FROM notification_outbox WHERE kind = 'daily_closeout'");
    await getPool().query("DELETE FROM orders WHERE id = ANY($1)", [orderIds]);
    for (const table of ["shift_notes", "time_clock_events", "staff_sessions"]) await getPool().query(`DELETE FROM ${table} WHERE staff_user_id = ANY($1)`, [staffIds]);
    await getPool().query("DELETE FROM staff_users WHERE id = ANY($1)", [staffIds]);
  }
  await closePool();
});

// --- days ---------------------------------------------------------------------

test("the working day runs past midnight and turns at five", () => {
  assert.equal(businessDate(at(23 * 60 + 59)), DAY);
  assert.equal(businessDate(at(30, "2019-06-15")), DAY);
  assert.equal(businessDate(at(5 * 60, "2019-06-15")), "2019-06-15");
  assert.deepEqual(businessDayRange(DAY), { start: at(300), end: at(300, "2019-06-15") });
  // The clocks change on March 8, 2026: that day is an hour short.
  const spring = businessDayRange("2026-03-07");
  assert.equal(spring.end - spring.start, 23 * 3_600_000);
});

test("the report waits for closing and for people to sign out, but not forever", () => {
  const hours = [{ weekday: 5, closeMinute: 1440 }, { weekday: 1, closeMinute: 1320 }];
  const midnight = at(1440);
  assert.equal(closeoutIsDue(DAY, midnight, hours, 0), false, "the last orders are still being paid");
  assert.equal(closeoutIsDue(DAY, midnight + 15 * 60_000, hours, 0), true);
  assert.equal(closeoutIsDue(DAY, midnight + 15 * 60_000, hours, 1), false, "somebody is still working");
  assert.equal(closeoutIsDue(DAY, midnight + 2 * 3_600_000, hours, 1), true, "somebody forgot to sign out");
  assert.equal(closeoutIsDue(DAY, midnight + 48 * 3_600_000, hours, 0), false, "old days are not sent");
  assert.equal(closeoutIsDue("2019-06-17", at(1320 + 15, "2019-06-17"), hours, 0), true, "Monday closes at ten");
});

// --- the drawer ----------------------------------------------------------------

test("the till starts from what was counted and each count is checked", () => {
  const drawer = cashDrawer(
    [{ at: 20, cents: 2_260 }, { at: 40, cents: 5_000 }, { at: 50, cents: -1_000 }],
    [
      { at: 10, event: "sign_in", cents: 9_500, name: "Maria" },
      { at: 30, event: "sign_in", cents: 11_760, name: "Sam" },
      { at: 60, event: "sign_out", cents: 15_260, name: "Sam" },
    ],
  );
  assert.equal(drawer.openingCents, 9_500);
  assert.equal(drawer.expectedCents, 9_500 + 2_260 + 5_000 - 1_000);
  assert.deepEqual(drawer.counts.map((count) => count.differenceCents), [-500, 0, -500], "a short start is not blamed on the next person");
  assert.equal(drawer.closing?.name, "Sam");
});

test("with no count the usual $100 is assumed, and says so", () => {
  const drawer = cashDrawer([{ at: 20, cents: 2_260 }], [{ at: 60, event: "sign_out", cents: 12_260, name: "Sam" }]);
  assert.equal(drawer.openingCents, 10_000);
  assert.equal(drawer.openingCounted, false);
  assert.equal(drawer.closing?.differenceCents, 0);
});

test("a first count made after cash came in is checked, not taken as the start", () => {
  const short = cashDrawer([{ at: 5, cents: 3_000 }], [{ at: 10, event: "sign_in", cents: 9_000, name: "Maria" }]);
  assert.equal(short.openingCounted, false);
  assert.equal(short.counts[0].differenceCents, -4_000);
  const drawer = cashDrawer([{ at: 5, cents: 3_000 }], [{ at: 10, event: "sign_in", cents: 13_000, name: "Maria" }]);
  assert.equal(drawer.openingCents, 10_000);
  assert.equal(drawer.counts[0].differenceCents, 0);
  assert.equal(drawer.expectedCents, 13_000);
});

// --- a day from the database ----------------------------------------------------

async function order(input: {
  number: string; at: number; total: number; tax?: number;
  fulfilment?: "pickup" | "delivery"; status?: string; method?: "online" | "pay_at_store"; paymentStatus?: string;
  paid?: { how: "cash" | "card"; at: number }; refund?: { cents: number; at: number };
}) {
  const id = crypto.randomUUID();
  orderIds.push(id);
  const tax = input.tax ?? 0;
  const method = input.method ?? "pay_at_store";
  await getPool().query(
    `INSERT INTO orders (id,order_number,tracking_token_hash,feedback_token_hash,customer_name,customer_phone,customer_email,
       fulfilment,channel,status,payment_status,payment_method,schedule_type,estimated_for,address_json,pricing_json,
       subtotal_cents,discount_cents,tax_cents,delivery_fee_cents,tip_cents,total_cents,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Closeout Guest','','',$5,$6,$7,$8,$9,'asap',$10,$11,'{}',$12,0,$13,0,0,$14,$10,$10)`,
    [id, `${input.number}-${RUN}`, `t${id}`, `f${id}`, input.fulfilment ?? "pickup", method === "online" ? "online" : "walk_in",
      input.status ?? "completed", input.paymentStatus ?? (method === "online" ? "paid" : "pending_at_store"), method, input.at,
      input.fulfilment === "delivery" ? "{}" : null, input.total - tax, tax, input.total],
  );
  if (input.paid) {
    await getPool().query(
      "INSERT INTO order_events (id,order_id,next_status,actor_type,note,created_at) VALUES ($1,$2,'completed','staff',$3,$4)",
      [crypto.randomUUID(), id, tillPaymentNote(input.paid.how, input.total, formatMoney), input.paid.at],
    );
  }
  if (input.refund) {
    const payment = crypto.randomUUID();
    await getPool().query(
      `INSERT INTO payments (id,order_id,provider,method,status,amount_cents,currency,idempotency_key,created_at,updated_at)
       VALUES ($1,$2,'store','pay_at_store','pending',$3,'CAD',$1,$4,$4)`,
      [payment, id, input.total, input.at],
    );
    await getPool().query(
      `INSERT INTO refunds (id,order_id,payment_id,amount_cents,reason,status,actor_id,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'Wrong pizza','recorded','test',$5,$5)`,
      [crypto.randomUUID(), id, payment, input.refund.cents, input.refund.at],
    );
  }
}

async function staff(name: string, role = "employee"): Promise<{ id: string; email: string }> {
  const id = crypto.randomUUID();
  const email = `closeout-${id}@example.test`;
  const hash = await createPasswordHash("Correct Horse Battery Staple 62");
  await getPool().query(
    `INSERT INTO staff_users (id,email,name,role,password_hash,password_salt,password_iterations,permissions_json,active,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'[]',1,1,1)`,
    [id, email, name, role, hash.hash, hash.salt, hash.iterations],
  );
  staffIds.push(id);
  return { id, email };
}

let cookie = "";
const request = (path: string, body?: unknown) =>
  new Request(`https://order.pizza62.test${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", cookie, "x-azure-clientip": `203.0.113.9-${RUN}` },
    body: body ? JSON.stringify(body) : undefined,
  });

withDb("a full day adds up: cash, card, refunds, staff and comments", async () => {
  await order({ number: "CASH", at: at(720), total: 2_262, tax: 260, paid: { how: "cash", at: at(721) } });
  await order({ number: "CARD", at: at(730), total: 3_000, paid: { how: "card", at: at(731) } });
  await order({ number: "WEB", at: at(740), total: 4_000, method: "online" });
  await order({ number: "DOOR", at: at(750), total: 5_000, fulfilment: "delivery" });
  await order({ number: "OWED", at: at(760), total: 1_500 });
  // Paid after midnight on a day that closes at midnight: still this day's cash.
  await order({ number: "LATE", at: at(1439), total: 1_000, paid: { how: "cash", at: at(1445) } });
  // Rung in the day before and paid today: today's cash, yesterday's sale.
  await order({ number: "BEFORE", at: at(720, "2019-06-13"), total: 2_000, paid: { how: "cash", at: at(765) } });
  await order({ number: "BACK", at: at(770), total: 1_800, paymentStatus: "partially_refunded", paid: { how: "cash", at: at(771) }, refund: { cents: 800, at: at(780) } });
  await order({ number: "VOID", at: at(790), total: 9_900, status: "cancelled", paymentStatus: "cancelled", paid: { how: "cash", at: at(791) } });
  // Never paid for online, so never a sale and not a cancellation either.
  await order({ number: "GONE", at: at(795), total: 7_700, status: "cancelled", method: "online", paymentStatus: "expired" });

  const maria = await staff("Maria");
  const session = crypto.randomUUID();
  for (const [action, time] of [["clock_in", at(660)], ["clock_out", at(1450)]] as const) {
    await getPool().query(
      "INSERT INTO time_clock_events (id,staff_user_id,session_id,action,occurred_at,source,created_at) VALUES ($1,$2,$3,$4,$5,'kiosk',$5)",
      [crypto.randomUUID(), maria.id, session, action, time],
    );
  }
  for (const [event, cash, comment, time] of [["sign_in", 10_000, null, at(660)], ["sign_out", 15_760, "Oven two is slow.\nLow on boxes.", at(1450)]] as const) {
    await getPool().query(
      "INSERT INTO shift_notes (id,staff_user_id,session_id,event,cash_cents,comment,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [crypto.randomUUID(), maria.id, session, event, cash, comment, time],
    );
  }

  const report = await loadCloseout(DAY);
  assert.equal(report.sales.orders, 7);
  assert.equal(report.sales.totalCents, 2_262 + 3_000 + 4_000 + 5_000 + 1_500 + 1_000 + 1_800);
  assert.equal(report.sales.taxCents, 260);
  // $22.62 is paid with $22.60 in coins.
  assert.deepEqual(report.payments.cash, { orders: 4, cents: 2_260 + 1_000 + 2_000 + 1_800 });
  assert.deepEqual(report.payments.cardAtTill, { orders: 1, cents: 3_000 });
  assert.deepEqual(report.payments.cardOnline, { orders: 1, cents: 4_000 });
  assert.deepEqual(report.payments.atTheDoor, { orders: 1, cents: 5_000 });
  assert.deepEqual(report.payments.unpaid, { orders: 1, cents: 1_500, orderNumbers: [`OWED-${RUN}`] });
  assert.deepEqual(report.refunds.cash, { orders: 1, cents: 800 });
  assert.deepEqual(report.cancelled, { orders: 1, cents: 9_900 });
  assert.deepEqual(report.cancelledAfterPaying, { orders: 1, cents: 9_900 });
  assert.equal(report.drawer.expectedCents, 10_000 + 7_060 - 800);
  assert.equal(report.drawer.closing?.differenceCents, 15_760 - 16_260);
  assert.deepEqual(report.shifts.map((shift) => [shift.name, shift.paidMs]), [["Maria", 790 * 60_000]]);

  const cash = closeoutBlocks(report)[0];
  assert.match(cash.note ?? "", /\$50\.00 from 1 delivery paid at the door/);
  const email = await renderCloseout(report);
  assert.match(email.emailSubject, /^Closeout Fri.*\$185\.62 sales, .*\$157\.60 cash in the till$/);
  for (const expected of [/friday, june 14, 2019/i, /Should be in the till: .*\$162\.60/, /\$5\.00 short/, /Oven two is slow\./, /13h 10m/]) assert.match(email.emailText, expected);
});

withDb("the email goes out once, only for a day the shop was open", async () => {
  const automatic = async () => (await getPool().query("SELECT recipient, payload_json FROM notification_outbox WHERE id = $1", [`closeout-${DAY}`])).rows;
  const due = at(1440 + 20);
  assert.deepEqual(await sweepCloseouts(at(1430)), { queued: [] }, "not while the shop is open");
  assert.deepEqual(await sweepCloseouts(due), { queued: [DAY] });
  assert.deepEqual(await sweepCloseouts(due + 60_000), { queued: [] }, "the next minute sends nothing");
  assert.equal(await queueCloseout(DAY, true), false);
  assert.deepEqual((await automatic()).map((row) => row.recipient), ["info.pizza62@gmail.com"]);
  assert.deepEqual(await sweepCloseouts(at(1440 + 20, "2019-07-19")), { queued: [] }, "closed days are not reported");
});

withDb("the owner can open any past day and send it again; staff cannot", async () => {
  const signIn = async (email: string) => {
    cookie = "";
    cookie = ((await login(request("/api/auth/login", { email, password: "Correct Horse Battery Staple 62" }))).headers.get("set-cookie") ?? "").split(";")[0];
  };
  await signIn((await staff("Counter")).email);
  assert.equal((await closeoutRoute(request(`/api/admin/closeout?date=${DAY}`))).status, 403);
  assert.equal((await closeoutPost(request("/api/admin/closeout", { action: "send", date: DAY }))).status, 403);

  await signIn((await staff("Boss", "owner")).email);
  const body = (await (await closeoutRoute(request(`/api/admin/closeout?date=${DAY}`))).json()) as { report: { sales: { orders: number } } };
  assert.equal(body.report.sales.orders, 7);
  for (const bad of ["2019-02-31", "tomorrow", "2999-01-01"]) assert.equal((await closeoutRoute(request(`/api/admin/closeout?date=${bad}`))).status, 400);
  assert.equal((await closeoutPost(request("/api/admin/closeout", { action: "send", date: DAY }))).status, 200);
  const sent = await getPool().query("SELECT COUNT(*)::int AS n FROM notification_outbox WHERE kind = 'daily_closeout' AND payload_json LIKE $1", [`%${DAY}%`]);
  assert.equal(sent.rows[0].n, 2);
});

withDb("analytics answer for any dates the owner picks, both ends included", async () => {
  type Answer = { range: { days: number }; totals: { orders: number; finalTotalCents: number }; daily: Array<{ date: string; orders: number }>; previous: { orders: number } };
  const get = async (search: string) => analyticsRoute(request(`/api/admin/analytics?${search}`));
  const both = (await (await get("from=2019-06-13&to=2019-06-14")).json()) as Answer;
  assert.equal(both.range.days, 2);
  assert.deepEqual(both.daily.map((row) => [row.date, row.orders]), [["2019-06-13", 1], ["2019-06-14", 7]]);
  const one = (await (await get("from=2019-06-14&to=2019-06-14")).json()) as Answer;
  assert.equal(one.totals.orders, 7);
  assert.equal(one.previous.orders, 1, "compared with the day before");
  for (const bad of ["from=2019-06-14&to=2019-06-13", "from=2019-06-14", "from=2019-02-31&to=2019-06-14", "from=2015-01-01&to=2019-01-01"]) assert.equal((await get(bad)).status, 400, bad);
});

test("the shift email carries the cash and the comment", async () => {
  const message = await renderStaffShift({
    name: "Maria", event: "sign_in", selfReported: false, punches: [{ action: "clock_in", occurredAt: at(660) }],
    cash: { cents: 9_500, expectedCents: 10_000, differenceCents: -500 }, comment: null,
  });
  assert.match(message.emailSubject, /\$95\.00 in the till \(\$5\.00 short\)$/);
  const out = await renderStaffShift({ name: "Maria", event: "sign_out", selfReported: false, punches: [], comment: "Need <change>" });
  assert.match(out.emailText, /Need <change>/);
  assert.doesNotMatch(out.emailHtml, /<change>/);
});
