/**
 * Which placed orders staff may change, and what money an edit leaves owing.
 * Pure, so the screens can grey out the Edit button with exactly the rule the
 * server enforces in `editOrder`.
 *
 * The owner asked (December 2026) for any order to be editable by anyone who
 * can see Live orders or order history: completed ones, card-paid ones and
 * gift-card ones included. Two things stay closed, because there is no order
 * to change yet or any more: an online checkout that has not been paid, and a
 * cancelled order.
 */

/** Statuses an order can be changed in. */
export const EDITABLE_ORDER_STATUSES = ["received", "preparing", "ready_for_pickup", "out_for_delivery", "completed"] as const;

/** The note that marks an edit in `order_events`; the live board reads it back. */
export const ORDER_EDIT_EVENT_PREFIX = "Edited at the till";

/**
 * The note for extra money taken after an edit to an order the customer had
 * already paid online. Till orders do not use it: their whole bill is counted
 * from `Paid at the till` (lib/till-payment.ts).
 */
export const EDIT_COLLECTED_EVENT_PREFIX = "Collected after edit";

/** Why an order cannot be changed, or null when it can. */
export function orderEditRefusal(order: { status?: unknown }): string | null {
  const status = String(order.status ?? "");
  if (status === "cancelled") return "This order was cancelled, so it cannot be edited.";
  if (!(EDITABLE_ORDER_STATUSES as readonly string[]).includes(status)) {
    return "This order is still waiting for its online payment, so it cannot be edited yet.";
  }
  return null;
}

/** Whether the customer paid on the website, by card or entirely by gift card. */
export function paidOnline(order: { payment_status?: unknown; payment_method?: unknown }): boolean {
  const status = String(order.payment_status ?? "");
  if (status === "paid") return true;
  // A till order with money given back reads "refunded" too; it was never paid online.
  return order.payment_method !== "pay_at_store" && (status === "partially_refunded" || status === "refunded");
}

/** The amounts in `Collected after edit · cash · $3.50` notes, added up. */
export function editCollectedCents(notes: unknown): number {
  return String(notes ?? "")
    .split("\n")
    .reduce((sum, note) => {
      const amount = note.startsWith(EDIT_COLLECTED_EVENT_PREFIX) ? /([\d,]+\.\d{2})\s*$/.exec(note)?.[1] : undefined;
      return sum + (amount ? Math.round(Number(amount.replaceAll(",", "")) * 100) : 0);
    }, 0);
}

/**
 * For an order paid online: what is still to collect (positive) or to refund
 * (negative) now that the bill may differ from what was charged. Zero for
 * every order that has not been edited, and for every pay-at-store order,
 * whose money is handled at the till.
 */
export function onlineBalanceCents(order: {
  payment_status?: unknown;
  payment_method?: unknown;
  total_cents?: unknown;
  gift_card_applied_cents?: unknown;
  online_charged_cents?: unknown;
  refunded_cents?: unknown;
  edit_collected_notes?: unknown;
}): number {
  if (!paidOnline(order)) return 0;
  // Absent on a read that did not ask for it, where nothing can be claimed.
  if (order.online_charged_cents === undefined || order.online_charged_cents === null) return 0;
  const owed = Number(order.total_cents ?? 0) - Number(order.gift_card_applied_cents ?? 0);
  const balance = owed - Number(order.online_charged_cents) - editCollectedCents(order.edit_collected_notes);
  if (balance >= 0) return balance;
  // A refund already recorded settles what is owed back. A refund on an order
  // that never got cheaper is goodwill, and leaves nothing to collect.
  return Math.min(0, balance + Number(order.refunded_cents ?? 0));
}
