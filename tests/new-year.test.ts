import assert from "node:assert/strict";
import test, { after, mock } from "node:test";
import { isStoreOpenAt, nextOrderSlots, storeStatus } from "@/lib/domain";
import { closeoutIsDue } from "@/lib/closeout";
import { todaysSpecials } from "@/lib/daily-specials";
import { NEW_YEAR_PRODUCT_ID } from "@/lib/seasonal";
import { NEW_YEAR_SIZE_SECTION } from "@/lib/menu";
import { snapshotDetails, snapshotFlags } from "@/lib/order-presentation";
import { planOutreachSchedule } from "@/lib/giveaway";
import { NEW_YEAR_CAMPAIGN, NEW_YEAR_SEND_END, newYearSendOpen } from "@/lib/promo-campaigns";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";
const { getPool, closePool } = await import("@/db/pg-driver");
const { getD1, runDataMigrations } = await import("@/db/runtime");
const { quoteOrder } = await import("@/lib/order-service");
const { loadPublicCatalog } = await import("@/lib/public-catalog");
const { renderNewYearPromo } = await import("@/lib/notifications/messages");
const reachable = await getPool().query("SELECT 1").then(() => true).catch(() => false);
after(closePool);

const zone = "America/Toronto";
const eve = Date.parse("2026-12-31T23:15:00-05:00");
const end = Date.parse("2027-01-04T00:00:00-05:00");
const hours = [{ weekday: 4, openMinute: 660, closeMinute: 1380 }];
const cart = (fulfilment: "pickup" | "delivery", size?: string) => ({
  fulfilment, items: [{ productId: NEW_YEAR_PRODUCT_ID, quantity: 1, modifiers: [
    ...(size ? [{ id: "pizza-size", values: [size] }] : []),
    { id: "pizza-cheese", values: ["Regular Cheese"] },
    { id: "pizza-toppings", values: ["pepperoni", "mushrooms", "onions"] },
    { id: "wing-style", values: ["Breaded"] },
    { id: "wing-flavours", values: ["Hot"] },
  ] }], tip: { type: "none" as const },
});

test("only Dec 31 extends Thursday ordering, slots and closeout to midnight", () => {
  assert.equal(isStoreOpenAt(eve, hours, zone), true);
  assert.equal(storeStatus(eve, hours, zone).changesAt, Date.parse("2027-01-01T05:00:00Z"));
  assert.equal(storeStatus(eve + 7 * 86400000, hours, zone).open, false);
  assert.equal(hours[0].closeMinute, 1380);
  assert.deepEqual(nextOrderSlots({ now: eve, hours, timeZone: zone, leadMinutes: 15, horizonDays: 0 }), [eve + 900000, eve + 1800000]);
  assert.equal(closeoutIsDue("2026-12-31", eve, hours, 0), false);
  assert.equal(closeoutIsDue("2026-12-31", eve + 3600000, hours, 0), true);
});

test("both channels advertise the same offer, with STOP and unsubscribe", () => {
  const message = renderNewYearPromo({ unsubscribeHref: "https://pizza62.ca/unsubscribe?e=preview" });
  assert.ok(message.smsBody.length <= 160);
  assert.match(message.smsBody, /^[\x20-\x7e]+$/);
  assert.match(message.smsBody, /pizza62.ca STOP to opt out/);
  assert.match(message.emailHtml, /unsubscribe\?e=preview/);
  for (const copy of [message.smsBody, message.emailText]) {
    assert.match(copy, /3-topping pizza/i);
    assert.match(copy, /1 lb (of )?wings/i);
    assert.match(copy, /\$22\.99/);
    assert.match(copy, /midnight/i);
  }
});

test("only New Year's Eve outreach can be scheduled after 7, and stops before 9", () => {
  const now = NEW_YEAR_SEND_END - 120000;
  const options = { count: 8, now, endsAt: eve, perDay: 80, intervalMinutes: 1 };
  assert.deepEqual(planOutreachSchedule(options), []);
  assert.deepEqual(planOutreachSchedule({ ...options, campaign: NEW_YEAR_CAMPAIGN }), [now, now + 60000]);
  assert.equal(newYearSendOpen(now), true);
  assert.equal(newYearSendOpen(NEW_YEAR_SEND_END), false);
  assert.equal(newYearSendOpen(now + 86400000), false);
});

test("catalog and popup run Dec 31 through Jan 3 inclusive, Toronto time", { skip: !reachable }, async () => {
  const start = Date.parse("2026-12-31T05:00:00Z");
  for (const now of [start - 1, start, eve, end - 1, end]) {
    mock.timers.enable({ apis: ["Date"], now });
    try {
      const { products } = await loadPublicCatalog();
      const active = now >= start && now < end;
      const specials = todaysSpecials(products, new Date(now), { pickupEnabled: true, deliveryEnabled: true });
      for (const items of [products, specials]) assert.equal(items.some(p => p.id === NEW_YEAR_PRODUCT_ID), active);
      assert.ok(products.some(p => p.id === "pickup-large-wings"));
    } finally { mock.timers.reset(); }
  }
});

test("three toppings and wings are $22.99 before tax for both methods, with normal delivery fee", { skip: !reachable }, async () => {
  mock.timers.enable({ apis: ["Date"], now: eve });
  try {
    for (const method of ["pickup", "delivery"] as const) {
      const quote = await quoteOrder(cart(method));
      assert.equal(quote.ok, true, JSON.stringify(quote.issues));
      assert.equal(quote.totals.menuSubtotalCents, 2299);
      assert.ok(quote.totals.taxCents > 0);
      assert.equal(quote.totals.deliveryFeeCents > 0, method === "delivery");
    }
    const scheduled = (scheduledFor: number) => quoteOrder({ ...cart("pickup"), schedule: { type: "scheduled", scheduledFor } });
    assert.equal((await scheduled(end - 6 * 3600000)).ok, true);
    assert.ok((await scheduled(end + 18 * 3600000)).issues.some(issue => issue.code === "PRODUCT_OUTSIDE_OFFER_HOURS"));
  } finally { mock.timers.reset(); }
});

test("X-Large adds $1.99 for both methods; Large, and a cart with no size, stay $22.99", { skip: !reachable }, async () => {
  mock.timers.enable({ apis: ["Date"], now: eve });
  try {
    for (const method of ["pickup", "delivery"] as const) {
      for (const [size, cents] of [[undefined, 2299], ["Large", 2299], ["X-Large", 2498]] as const) {
        const quote = await quoteOrder(cart(method, size));
        assert.equal(quote.ok, true, JSON.stringify(quote.issues));
        assert.equal(quote.totals.menuSubtotalCents, cents);
      }
    }
    assert.equal((await quoteOrder(cart("pickup", "Slab"))).ok, false);
  } finally { mock.timers.reset(); }
});

test("the kitchen ticket shouts X-Large, and leaves a Large alone", () => {
  const productConfiguration = { sections: [NEW_YEAR_SIZE_SECTION] };
  const line = (size: string) => ({ productConfiguration, modifiers: [{ id: "pizza-size", label: "Size", group: "Your pizza", values: [{ value: size, label: size }] }] });
  assert.deepEqual(snapshotFlags(line("X-Large")), ["X-Large pizza"]);
  assert.deepEqual(snapshotDetails(line("X-Large"), new Map()), [{ label: "Your pizza · Size", value: "X-Large" }]);
  assert.deepEqual(snapshotFlags(line("Large")), []);
});

test("the live deal gains the size choice once, keeping the owner's own edits", { skip: !reachable }, async () => {
  const pool = getPool();
  const marker = "dataMigration:2027-01-01-new-year-xl-upgrade";
  const read = async () => (await pool.query("SELECT description, configuration_json FROM products WHERE id = $1", [NEW_YEAR_PRODUCT_ID])).rows[0];
  const original = await read();
  const seeded = JSON.parse(original.configuration_json);
  const before = { ...seeded, ownerNote: "kept", sections: seeded.sections.filter((section: { id: string }) => section.id !== "pizza-size") };
  try {
    await pool.query("DELETE FROM settings WHERE key = $1", [marker]);
    await pool.query("UPDATE products SET description = $1, configuration_json = $2 WHERE id = $3",
      ["Wings with your choice of sauce or dry rub. Through Jan 3.", JSON.stringify(before), NEW_YEAR_PRODUCT_ID]);
    for (let run = 0; run < 2; run += 1) {
      await runDataMigrations(getD1());
      const row = await read();
      assert.equal(row.description, "Wings with your choice of sauce or dry rub. Make it X-Large for $1.99 more. Through Jan 3.");
      const after = JSON.parse(row.configuration_json);
      assert.equal(after.ownerNote, "kept");
      assert.deepEqual(after.sections, [NEW_YEAR_SIZE_SECTION, ...before.sections]);
    }
  } finally {
    await pool.query("UPDATE products SET description = $1, configuration_json = $2 WHERE id = $3", [original.description, original.configuration_json, NEW_YEAR_PRODUCT_ID]);
    await pool.query("INSERT INTO settings (key, value_json, version, updated_at) VALUES ($1, '{}', 1, $2) ON CONFLICT (key) DO NOTHING", [marker, Date.now()]);
  }
});

test("New Year review deduplicates imports, respects separate opt-outs and skips till-only contacts", { skip: !reachable }, async () => {
  const { nudgeAudience } = await import("@/lib/giveaway-nudges");
  const prefix = crypto.randomUUID();
  const phone = "9055550187";
  const pool = getPool();
  const emails = [0, 1, 2].map(i => `nye-${i}-${prefix}@example.test`);
  try {
    for (const [i, email] of emails.entries()) {
      await pool.query(`INSERT INTO customer_contacts
        (id,email,phone,source,marketing_opt_out_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)`,
        [crypto.randomUUID(), email, i === 2 ? "9055550188" : phone, i === 2 ? "till" : "import", i === 1 ? eve : null, eve]);
    }
    const email = await nudgeAudience(NEW_YEAR_CAMPAIGN, "announce", "email");
    assert.deepEqual(email.recipients.filter(r => emails.includes(r.contact)).map(r => r.contact), [emails[0]]);
    const count = async () => (await nudgeAudience(NEW_YEAR_CAMPAIGN, "announce", "sms")).recipients.filter(r => r.contact === "+1" + phone).length;
    assert.equal(await count(), 1);
    await pool.query("UPDATE customer_contacts SET sms_opt_out_at = $1 WHERE email = $2", [eve, emails[0]]);
    assert.equal(await count(), 0);
  } finally {
    await pool.query("DELETE FROM customer_contacts WHERE email = ANY($1)", [emails]);
  }
});
