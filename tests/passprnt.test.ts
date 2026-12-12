import assert from "node:assert/strict";
import test from "node:test";

import { buildPassPrntDrawerUri, buildPassPrntTicketHtml, buildPassPrntUri, readPassPrntResult, shouldUsePassPrnt } from "@/lib/passprnt";

const order: Record<string, unknown> = {
  order_number: "P62-123",
  fulfilment: "pickup",
  schedule_type: "asap",
  created_at: Date.UTC(2026, 7, 26, 17, 30),
  customer_name: '<script>alert("drawer")</script>',
  customer_phone: "905-555-0177",
  channel: "walk_in",
  payment_method: "pay_at_store",
  payment_status: "pending_at_store",
  subtotal_cents: 3_600,
  discount_cents: 0,
  tax_cents: 468,
  delivery_fee_cents: 0,
  tip_cents: 0,
  total_cents: 4_068,
  instructions: "Keep & label <carefully>",
  items: [
    {
      id: "line-1",
      productName: "Large Pizza",
      variationName: "Three toppings",
      quantity: 1,
      instructions: "Cut into squares",
      snapshot: {
        halal: true,
        extraCheese: true,
        toppings: [
          { toppingId: "pepperoni", placement: "left" },
          { toppingId: "mushrooms", placement: "right" },
        ],
      },
    },
  ],
};

const toppingNames = new Map([
  ["pepperoni", "Pepperoni"],
  ["mushrooms", "Mushrooms"],
]);

test("tells a giveaway entrant what they could win and when the winner is announced", () => {
  const html = buildPassPrntTicketHtml(
    { ...order, giveaway_entry_number: 13, giveaway_prize: "a brand-new 55-inch TV", giveaway_winner_announced_on: "Thanksgiving Monday, October 12" },
    toppingNames,
    Date.UTC(2026, 7, 26, 17, 31),
  );

  assert.match(html, /THANKSGIVING GIVEAWAY/);
  assert.match(html, /#0013/);
  assert.match(html, /Your chance to win a brand-new 55-inch TV just got better/);
  assert.match(html, /announced Thanksgiving Monday, October 12/);
  assert.match(html, /pizza62\.ca\/giveaway/);
  assert.match(html, /proof of entry/);
});

test("falls back to the default prize when the order carries none, and prints no block without an entry", () => {
  const withEntry = buildPassPrntTicketHtml({ ...order, giveaway_entry_number: 7 }, toppingNames, Date.now());
  assert.match(withEntry, /win a brand-new 55-inch TV/);
  assert.match(withEntry, /#0007/);

  const withoutEntry = buildPassPrntTicketHtml(order, toppingNames, Date.now());
  assert.doesNotMatch(withoutEntry, /GIVEAWAY/);
});

test("builds a self-contained, escaped 576-dot PassPRNT ticket", () => {
  const html = buildPassPrntTicketHtml(order, toppingNames, Date.UTC(2026, 7, 26, 17, 31));

  assert.match(html, /<!doctype html>/i);
  assert.match(html, /width:576px/);
  assert.match(html, /#123/);
  assert.match(html, /LARGE PIZZA/i);
  assert.match(html, /LEFT HALF[\s\S]*Pepperoni/i);
  assert.match(html, /RIGHT HALF[\s\S]*Mushrooms/i);
  assert.match(html, /EXTRA CHEESE/);
  assert.match(html, /&lt;script&gt;alert\(&quot;drawer&quot;\)&lt;\/script&gt;/);
  assert.match(html, /Keep &amp; label &lt;carefully&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
});

test("prints how many items are in the bag, counting quantities rather than lines", () => {
  const line = (order.items as Array<Record<string, unknown>>)[0];
  const html = buildPassPrntTicketHtml({ ...order, items: [line, { ...line, id: "line-2", quantity: 3 }] }, toppingNames, Date.now());
  assert.match(html, /NUMBER OF ITEMS<\/span><span>4</);
});

test("keeps the drawer closed for ordinary and card printing", () => {
  const uri = buildPassPrntUri({
    order,
    toppingNames,
    printedAt: Date.UTC(2026, 7, 26, 17, 31),
    callbackUrl: "https://pizza62.ca/kitchen?screen=orders",
  });
  const parsed = new URL(uri);

  assert.equal(parsed.protocol, "starpassprnt:");
  assert.equal(parsed.host, "v1");
  assert.equal(parsed.pathname, "/print/nopreview");
  assert.equal(parsed.searchParams.get("size"), "576");
  assert.equal(parsed.searchParams.get("cut"), "partial");
  assert.equal(parsed.searchParams.get("drawer"), "off");
  assert.equal(parsed.searchParams.get("drawerpulse"), "200");
  assert.equal(parsed.searchParams.get("popup"), "enable");
  assert.equal(parsed.searchParams.get("back"), "https://pizza62.ca/kitchen?screen=orders");
  assert.match(parsed.searchParams.get("html") ?? "", /#123/);
});

test("opens the cash drawer without sending any receipt to the printer", () => {
  const uri = buildPassPrntDrawerUri({
    callbackUrl: "https://pizza62.ca/kitchen",
  });
  const parsed = new URL(uri);

  assert.equal(parsed.searchParams.get("drawer"), "ahead");
  assert.equal(parsed.searchParams.get("drawerpulse"), "200");
  assert.equal(parsed.searchParams.get("html"), null);
  assert.equal(parsed.searchParams.get("pdf"), null);
  assert.equal(parsed.searchParams.get("url"), null);
  assert.equal(parsed.searchParams.get("cut"), "nocut");
});

test("selects PassPRNT for the Samsung Android till and preserves desktop fallback", () => {
  assert.equal(shouldUsePassPrnt("Mozilla/5.0 (Linux; Android 15; SM-X710) AppleWebKit/537.36"), true);
  assert.equal(shouldUsePassPrnt("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"), false);
});

/**
 * The failure that started this: both codes were deleted unread, so a printer
 * that never printed was indistinguishable from one that did. These pin the
 * outcome being readable at all.
 */
test("reads a successful PassPRNT return", () => {
  const result = readPassPrntResult("https://pizza62.ca/kitchen?passprnt_code=0&passprnt_message=SUCCESS");
  assert.equal(result?.ok, true);
  assert.equal(result?.code, 0);
});

test("explains a printer that could not be reached, in words staff can act on", () => {
  const result = readPassPrntResult("https://pizza62.ca/kitchen?passprnt_code=4&passprnt_message=DEVICE_CONNECTION_ERROR");
  assert.equal(result?.ok, false);
  assert.equal(result?.code, 4);
  // Star's own text is a constant name. It must not be what reaches the kitchen.
  assert.doesNotMatch(result?.message ?? "", /DEVICE_CONNECTION_ERROR/);
  assert.match(result?.message ?? "", /printer could not be reached/i);
});

test("still reports an undocumented code rather than swallowing it", () => {
  const result = readPassPrntResult("https://pizza62.ca/kitchen?passprnt_code=77&passprnt_message=SOMETHING_NEW");
  assert.equal(result?.ok, false);
  assert.match(result?.message ?? "", /SOMETHING_NEW/);
});

test("returns nothing for a page that was not returned to by PassPRNT", () => {
  assert.equal(readPassPrntResult("https://pizza62.ca/kitchen"), null);
  assert.equal(readPassPrntResult("not a url"), null);
});

test("opens the drawer with the ticket only when the till's payment tap asks", () => {
  const base = { order, toppingNames, printedAt: Date.UTC(2026, 10, 22, 17, 0), callbackUrl: "https://pizza62.ca/admin" };
  const paying = new URL(buildPassPrntUri({ ...base, openDrawer: true }));
  assert.equal(paying.searchParams.get("drawer"), "ahead");
  assert.equal(paying.searchParams.get("drawerpulse"), "200");
  assert.equal(paying.searchParams.get("cut"), "partial");
  assert.match(paying.searchParams.get("html") ?? "", /#123/);
  const reprint = new URL(buildPassPrntUri({ ...base, openDrawer: false }));
  assert.equal(reprint.searchParams.get("drawer"), "off");
});

test("marks a ticket reprinted after an edit as replacing the earlier one", () => {
  const edited = buildPassPrntTicketHtml({ ...order, edited_at: Date.UTC(2026, 10, 22, 17, 5) }, toppingNames, Date.UTC(2026, 10, 22, 17, 5));
  assert.match(edited, /UPDATED ORDER/);
  assert.doesNotMatch(buildPassPrntTicketHtml(order, toppingNames, Date.UTC(2026, 10, 22, 17, 5)), /UPDATED ORDER/);
});
