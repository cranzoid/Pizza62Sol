/**
 * Money taken at the till for a pickup order.
 *
 * Till orders are all `pay_at_store` / `pending_at_store`: the card machine and
 * the cash drawer are not connected to this system, so the order row never
 * learned whether the customer had paid. That was fine while every walk-in paid
 * as the ticket printed. The owner asked (December 2026) for printing and
 * paying to be separate steps — the customer orders, goes away, and pays when
 * they come back for it — and then "has this one paid?" is a question the
 * counter must be able to answer.
 *
 * The answer is kept as an `order_events` note, the way edits are marked
 * (`ORDER_EDIT_EVENT_PREFIX`), so no column or migration is needed and the
 * payment shows up in the order's history with who took it and when.
 * `payment_status` deliberately stays `pending_at_store`: refunds, the
 * giveaway, analytics and the edit rule all read it, and a counter payment
 * does not change what any of them should do.
 */

import { EDIT_COLLECTED_EVENT_PREFIX } from "@/lib/order-edit";

/** The note that marks a till payment in `order_events`. */
export const TILL_PAYMENT_EVENT_PREFIX = "Paid at the till";

/**
 * How it was paid. `earlier` is for an order staff say was already paid
 * before it was recorded here (one placed before this existed, say).
 */
export type TillTender = "cash" | "card" | "earlier";

export const TILL_TENDERS: readonly TillTender[] = ["cash", "card", "earlier"];

export function tillPaymentNote(tender: TillTender, amountCents: number, formatMoney: (cents: number) => string): string {
  const how = tender === "earlier" ? "paid before it was recorded" : tender;
  return `${TILL_PAYMENT_EVENT_PREFIX} · ${how} · ${formatMoney(amountCents)}`;
}

/** The tender a stored note records, or null when the note is not a till payment. */
export function tillTenderFromNote(note: unknown): TillTender | null {
  const text = String(note ?? "");
  if (!text.startsWith(TILL_PAYMENT_EVENT_PREFIX)) return null;
  if (/·\s*card\b/.test(text)) return "card";
  if (/·\s*cash\b/.test(text)) return "cash";
  return "earlier";
}

/** What is left to collect at the counter: the bill less any gift card. */
export function tillAmountDueCents(order: { total_cents?: unknown; gift_card_applied_cents?: unknown }): number {
  return Math.max(0, Number(order.total_cents ?? 0) - Number(order.gift_card_applied_cents ?? 0));
}

/**
 * Why this order cannot take a payment at the till, or null when it can.
 *
 * Pure, so the board hides the button by exactly the rule the server enforces.
 * Deliveries are paid to the driver; online orders were paid by card; a
 * cancelled order owes nothing. A completed one can still be paid — the
 * customer may have been handed the food before anyone took the money.
 */
export function tillPaymentRefusal(order: {
  status?: unknown;
  fulfilment?: unknown;
  payment_method?: unknown;
  payment_status?: unknown;
  total_cents?: unknown;
  gift_card_applied_cents?: unknown;
  till_paid_at?: unknown;
}): string | null {
  if (order.till_paid_at) return "This order has already been paid.";
  const status = String(order.status ?? "");
  if (status === "cancelled") return "This order was cancelled.";
  if (status === "awaiting_payment") return "This order is still waiting for its online payment.";
  if (order.fulfilment === "delivery") return "Delivery orders are paid to the driver at the door.";
  if (order.payment_method !== "pay_at_store" || order.payment_status !== "pending_at_store") {
    return "This order was paid online.";
  }
  if (tillAmountDueCents(order) === 0) return "Nothing is owed on this order.";
  return null;
}

/**
 * SQL for the two columns every order read that shows payment needs, as
 * `orders.id` correlated subqueries: when it was paid at the till, and how.
 */
export const TILL_PAYMENT_COLUMNS = `
  (SELECT MAX(tp.created_at) FROM order_events tp
    WHERE tp.order_id = orders.id AND tp.note LIKE '${TILL_PAYMENT_EVENT_PREFIX}%') AS till_paid_at,
  (SELECT tp.note FROM order_events tp
    WHERE tp.order_id = orders.id AND tp.note LIKE '${TILL_PAYMENT_EVENT_PREFIX}%'
    ORDER BY tp.created_at DESC LIMIT 1) AS till_paid_note,
  (SELECT SUM(pm.amount_cents) FROM payments pm
    WHERE pm.order_id = orders.id AND pm.status IN ('captured', 'partially_refunded', 'refunded')) AS online_charged_cents,
  (SELECT COALESCE(SUM(rf.amount_cents), 0) FROM refunds rf
    WHERE rf.order_id = orders.id AND rf.status = 'recorded') AS refunded_cents,
  (SELECT string_agg(ec.note, chr(10)) FROM order_events ec
    WHERE ec.order_id = orders.id AND ec.note LIKE '${EDIT_COLLECTED_EVENT_PREFIX}%') AS edit_collected_notes`;
