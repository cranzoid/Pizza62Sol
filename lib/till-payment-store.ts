/**
 * Recording a payment taken at the till. The rule and the wording live in
 * lib/till-payment.ts so the till can apply them without a server round trip.
 */
import { getD1 } from "@/db/runtime";
import { formatMoney } from "@/lib/domain";
import {
  TILL_PAYMENT_COLUMNS,
  TILL_PAYMENT_EVENT_PREFIX,
  tillAmountDueCents,
  tillPaymentNote,
  tillPaymentRefusal,
  type TillTender,
} from "@/lib/till-payment";

export type TillPaymentOutcome =
  | { ok: true; amountCents: number; alreadyRecorded: boolean }
  | { ok: false; status: number; error: string };

/**
 * Marks a pickup order paid at the till. At most once per order: the insert
 * only lands when no payment is recorded yet, so two tills tapping at the same
 * moment record it once and the second is told it was already paid.
 *
 * `allowAlreadyPaid` makes a repeat a quiet success — used when placing an
 * order, where the same submission can arrive twice (idempotency replay).
 */
export async function recordTillPayment(
  orderId: string,
  tender: TillTender,
  staffUserId: string,
  options: { allowAlreadyPaid?: boolean } = {},
): Promise<TillPaymentOutcome> {
  const order = await getD1()
    .prepare(
      `SELECT id, status, fulfilment, payment_method, payment_status, total_cents, gift_card_applied_cents,
              ${TILL_PAYMENT_COLUMNS}
       FROM orders WHERE id = ?`,
    )
    .bind(orderId)
    .first<Record<string, unknown>>();
  if (!order) return { ok: false, status: 404, error: "That order could not be found." };
  const amountCents = tillAmountDueCents(order);
  if (order.till_paid_at) {
    return options.allowAlreadyPaid
      ? { ok: true, amountCents, alreadyRecorded: true }
      : { ok: false, status: 409, error: "This order has already been paid." };
  }
  const refusal = tillPaymentRefusal(order);
  if (refusal) return { ok: false, status: 409, error: refusal };
  const result = await getD1()
    .prepare(
      `INSERT INTO order_events (id, order_id, previous_status, next_status, actor_type, actor_id, note, created_at)
       SELECT ?, ?, ?, ?, 'staff', ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM order_events WHERE order_id = ? AND note LIKE '${TILL_PAYMENT_EVENT_PREFIX}%')`,
    )
    .bind(
      crypto.randomUUID(),
      orderId,
      String(order.status),
      String(order.status),
      staffUserId,
      tillPaymentNote(tender, amountCents, formatMoney),
      Date.now(),
      orderId,
    )
    .run();
  if (!result.meta.changes) {
    return options.allowAlreadyPaid
      ? { ok: true, amountCents, alreadyRecorded: true }
      : { ok: false, status: 409, error: "This order has already been paid." };
  }
  return { ok: true, amountCents, alreadyRecorded: false };
}
