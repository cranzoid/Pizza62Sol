/**
 * Reads one working day out of the database for the closeout, and queues the
 * email that carries it. The rules live in lib/closeout.ts.
 */
import { ensureDatabase, getD1, getSetting } from "@/db/runtime";
import {
  businessDayRange,
  cashDrawer,
  closeoutCandidates,
  closeoutIsDue,
  closeoutIsEmpty,
  type CashCount,
  type CashMove,
  type Closeout,
  type Tally,
} from "@/lib/closeout";
import { calculatePaidMilliseconds, roundCashCents, type ClockAction } from "@/lib/domain";
import { anyProviderConfigured } from "@/lib/notifications/config";
import { dispatchSoon } from "@/lib/notifications/dispatcher";
import { orderSalesBreakdown } from "@/lib/reporting";
import { STAFF_NOTICE_EMAIL } from "@/lib/staff-notice";
import { EDIT_COLLECTED_EVENT_PREFIX, editCollectedCents, onlineBalanceCents } from "@/lib/order-edit";
import { TILL_PAYMENT_COLUMNS, TILL_PAYMENT_EVENT_PREFIX, tillAmountDueCents, tillTenderFromNote } from "@/lib/till-payment";

type OrderRow = {
  order_number: string;
  fulfilment: string;
  channel: string;
  status: string;
  payment_method: string;
  payment_status: string;
  subtotal_cents: number;
  discount_cents: number;
  delivery_fee_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
  gift_card_applied_cents: number;
  pricing_json: string;
  till_paid_at: number | null;
  online_charged_cents: number | null;
  refunded_cents: number;
  edit_collected_notes: string | null;
};

/** The same test the analytics use, so the two never disagree about a day. */
const countsAsSale = (order: { status: string; payment_method: string; payment_status: string }) =>
  order.status !== "cancelled" &&
  (order.payment_method === "pay_at_store" || ["paid", "partially_refunded", "refunded"].includes(order.payment_status));

const none = (): Tally => ({ orders: 0, cents: 0 });
const add = (tally: Tally, cents: number) => {
  tally.orders += 1;
  tally.cents += cents;
};

/** Null when the punches are out of order: one damaged record must not lose the report. */
function workedTime(
  shift: Array<{ action: ClockAction; occurred_at: number }>,
  startedAt: number,
  until: number,
): { paidMs: number | null; breakMs: number } {
  try {
    const paidMs = calculatePaidMilliseconds(shift.map((punch) => ({ action: punch.action, occurredAt: Number(punch.occurred_at) })), until);
    return { paidMs, breakMs: Math.max(0, until - startedAt - paidMs) };
  } catch {
    return { paidMs: null, breakMs: 0 };
  }
}

export async function loadCloseout(date: string): Promise<Closeout> {
  await ensureDatabase();
  const { start, end } = businessDayRange(date);
  const database = getD1();
  const [orders, tillPayments, refunds, punches, notes, topItems, giftCards] = await Promise.all([
    database
      .prepare(
        `SELECT order_number, fulfilment, channel, status, payment_method, payment_status, subtotal_cents, discount_cents,
                delivery_fee_cents, tax_cents, tip_cents, total_cents, gift_card_applied_cents, pricing_json,
                ${TILL_PAYMENT_COLUMNS}
         FROM orders WHERE created_at >= ? AND created_at < ? ORDER BY created_at`,
      )
      .bind(start, end)
      .all<OrderRow>(),
    // By when the money was taken, not when the order was placed: yesterday's
    // order paid today is in today's till. The amount is the bill as it stands,
    // because an edit after paying settles its difference at the counter.
    database
      .prepare(
        `SELECT e.created_at AS paid_at, e.note, o.status, o.total_cents, o.gift_card_applied_cents
         FROM order_events e JOIN orders o ON o.id = e.order_id
         WHERE e.created_at >= ? AND e.created_at < ?
           AND (e.note LIKE '${TILL_PAYMENT_EVENT_PREFIX}%' OR e.note LIKE '${EDIT_COLLECTED_EVENT_PREFIX}%')`,
      )
      .bind(start, end)
      .all<{ paid_at: number; note: string; status: string; total_cents: number; gift_card_applied_cents: number }>(),
    database
      .prepare(
        `SELECT r.amount_cents, r.created_at AS refunded_at, orders.status, orders.payment_method, ${TILL_PAYMENT_COLUMNS}
         FROM refunds r JOIN orders ON orders.id = r.order_id
         WHERE r.created_at >= ? AND r.created_at < ? AND r.status = 'recorded'`,
      )
      .bind(start, end)
      .all<{ amount_cents: number; refunded_at: number; status: string; payment_method: string; till_paid_at: number | null; till_paid_note: string | null }>(),
    // Whole shifts that began this day, including a sign-out after midnight.
    database
      .prepare(
        `SELECT e.session_id, e.action, e.occurred_at, u.name
         FROM time_clock_events e JOIN staff_users u ON u.id = e.staff_user_id
         WHERE e.session_id IN (SELECT session_id FROM time_clock_events
                                WHERE action = 'clock_in' AND occurred_at >= ? AND occurred_at < ?)
         ORDER BY e.occurred_at, e.created_at`,
      )
      .bind(start, end)
      .all<{ session_id: string; action: ClockAction; occurred_at: number; name: string }>(),
    database
      .prepare(
        `SELECT n.event, n.cash_cents, n.comment, n.created_at, u.name
         FROM shift_notes n JOIN staff_users u ON u.id = n.staff_user_id
         WHERE n.created_at >= ? AND n.created_at < ? ORDER BY n.created_at`,
      )
      .bind(start, end)
      .all<{ event: "sign_in" | "sign_out"; cash_cents: number | null; comment: string | null; created_at: number; name: string }>(),
    database
      .prepare(
        `SELECT i.product_name AS name, SUM(i.quantity) AS quantity
         FROM order_items i JOIN orders o ON o.id = i.order_id
         WHERE o.created_at >= ? AND o.created_at < ? AND o.status <> 'cancelled'
           AND (o.payment_method = 'pay_at_store' OR o.payment_status IN ('paid', 'partially_refunded', 'refunded'))
         GROUP BY i.product_name ORDER BY quantity DESC, i.product_name LIMIT 5`,
      )
      .bind(start, end)
      .all<{ name: string; quantity: number }>(),
    database
      .prepare(
        `SELECT COUNT(*) AS orders, COALESCE(SUM(amount_cents), 0) AS cents FROM gift_card_purchases
         WHERE status = 'paid' AND created_at >= ? AND created_at < ?`,
      )
      .bind(start, end)
      .first<{ orders: number; cents: number }>(),
  ]);

  const sales = { orders: 0, grossFoodCents: 0, discountCents: 0, deliveryFeeCents: 0, taxCents: 0, tipCents: 0, totalCents: 0, averageCents: 0 };
  const fulfilment = { pickup: none(), delivery: none() };
  const channels = new Map<string, Tally>();
  const payments: Closeout["payments"] = {
    cash: none(), cardAtTill: none(), cardOnline: none(), giftCard: none(), atTheDoor: none(), unspecified: none(),
    unpaid: { ...none(), orderNumbers: [] },
  };
  const cancelled = none();
  for (const order of orders.results) {
    if (order.status === "cancelled") {
      // An online checkout nobody paid for was never a sale to lose.
      if (countsAsSale({ ...order, status: "" })) add(cancelled, Number(order.total_cents));
      continue;
    }
    if (!countsAsSale(order)) continue;
    const total = Number(order.total_cents);
    sales.orders += 1;
    sales.grossFoodCents += orderSalesBreakdown(order).grossSalesCents;
    sales.discountCents += Number(order.discount_cents);
    sales.deliveryFeeCents += Number(order.delivery_fee_cents);
    sales.taxCents += Number(order.tax_cents);
    sales.tipCents += Number(order.tip_cents);
    sales.totalCents += total;
    add(order.fulfilment === "delivery" ? fulfilment.delivery : fulfilment.pickup, total);
    const channel = channels.get(order.channel) ?? none();
    add(channel, total);
    channels.set(order.channel, channel);

    if (Number(order.gift_card_applied_cents) > 0) add(payments.giftCard, Number(order.gift_card_applied_cents));
    const due = tillAmountDueCents(order);
    if (!due) continue;
    if (order.payment_method === "online") {
      // What the website charged, which an edit does not change. Anything still
      // owed since is collected at the counter or the door.
      const balance = onlineBalanceCents(order);
      add(payments.cardOnline, Number(order.online_charged_cents ?? due));
      if (balance > 0 && order.fulfilment === "delivery") add(payments.atTheDoor, balance);
      else if (balance > 0) {
        add(payments.unpaid, balance);
        payments.unpaid.orderNumbers.push(order.order_number);
      }
    }
    else if (order.till_paid_at) continue; // Counted below, on the day it was paid.
    else if (order.fulfilment === "delivery") add(payments.atTheDoor, due);
    else {
      add(payments.unpaid, due);
      payments.unpaid.orderNumbers.push(order.order_number);
    }
  }
  sales.averageCents = sales.orders ? Math.round(sales.totalCents / sales.orders) : 0;

  const moves: CashMove[] = [];
  const cancelledAfterPaying = none();
  for (const payment of tillPayments.results) {
    // Money taken after an edit is only the difference, which the note carries;
    // a till payment is the whole bill as it now stands.
    const extra = payment.note.startsWith(EDIT_COLLECTED_EVENT_PREFIX);
    const due = extra ? editCollectedCents(payment.note) : tillAmountDueCents(payment);
    const tender = extra ? (/·\s*card\b/.test(payment.note) ? "card" : "cash") : tillTenderFromNote(payment.note);
    if (payment.status === "cancelled") {
      add(cancelledAfterPaying, due);
      continue;
    }
    if (tender === "cash") {
      const cents = roundCashCents(due);
      add(payments.cash, cents);
      moves.push({ at: Number(payment.paid_at), cents });
    } else add(tender === "card" ? payments.cardAtTill : payments.unspecified, due);
  }

  const refunded = { cash: none(), card: none(), unspecified: none() };
  for (const refund of refunds.results) {
    // Already left out above, payment and all.
    if (refund.status === "cancelled" && Number(refund.till_paid_at ?? 0) >= start) continue;
    const cents = Number(refund.amount_cents);
    const tender = refund.payment_method === "online" ? "card" : tillTenderFromNote(refund.till_paid_note);
    if (tender === "cash") {
      add(refunded.cash, cents);
      moves.push({ at: Number(refund.refunded_at), cents: -roundCashCents(cents) });
    } else add(tender === "card" ? refunded.card : refunded.unspecified, cents);
  }

  const sessions = new Map<string, typeof punches.results>();
  for (const punch of punches.results) sessions.set(punch.session_id, [...(sessions.get(punch.session_id) ?? []), punch]);
  const now = Date.now();
  const shifts = [...sessions.values()].map((shift) => {
    const startedAt = Number(shift[0].occurred_at);
    const clockOut = shift.find((punch) => punch.action === "clock_out");
    const endedAt = clockOut ? Number(clockOut.occurred_at) : null;
    const until = endedAt ?? Math.min(now, end);
    return { name: shift[0].name, startedAt, endedAt, ...workedTime(shift, startedAt, until) };
  });

  const counts: CashCount[] = notes.results.flatMap((note) =>
    note.cash_cents === null ? [] : [{ at: Number(note.created_at), event: note.event, cents: Number(note.cash_cents), name: note.name }]);

  return {
    date,
    start,
    end,
    sales,
    fulfilment,
    channels: [...channels.entries()].map(([channel, tally]) => ({ channel, ...tally })).sort((left, right) => right.cents - left.cents),
    payments,
    refunds: refunded,
    cancelled,
    cancelledAfterPaying,
    giftCardsSold: { orders: Number(giftCards?.orders ?? 0), cents: Number(giftCards?.cents ?? 0) },
    topItems: topItems.results.map((row) => ({ name: row.name, quantity: Number(row.quantity) })),
    drawer: cashDrawer(moves, counts),
    shifts,
    comments: notes.results.flatMap((note) =>
      note.comment ? [{ at: Number(note.created_at), name: note.name, event: note.event, comment: note.comment }] : []),
  };
}

/**
 * Queues a day's report. The automatic one has a fixed id, so however many times
 * the timer asks it is sent once; one asked for by hand is always sent.
 */
export async function queueCloseout(date: string, automatic: boolean): Promise<boolean> {
  const now = Date.now();
  const result = await getD1()
    .prepare(
      `INSERT INTO notification_outbox
       (id, kind, recipient, payload_json, status, attempt_count, scheduled_for, created_at, updated_at)
       VALUES (?, 'daily_closeout', ?, ?, ?, 0, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      automatic ? `closeout-${date}` : crypto.randomUUID(),
      STAFF_NOTICE_EMAIL,
      JSON.stringify({ date }),
      (await anyProviderConfigured()) ? "pending" : "pending_provider_setup",
      now,
      now,
      now,
    )
    .run();
  if (result.meta.changes) void dispatchSoon();
  return Boolean(result.meta.changes);
}

/** Run every minute by the timer. Sends each day's report once, after closing. */
export async function sweepCloseouts(now = Date.now()): Promise<{ queued: string[] }> {
  await ensureDatabase();
  const queued: string[] = [];
  const hours = await getSetting<Array<{ weekday: number; closeMinute: number }>>("hours");
  for (const date of closeoutCandidates(now)) {
    // The cheap test first: most minutes of the day nothing is due.
    if (!closeoutIsDue(date, now, hours, 0)) continue;
    const sent = await getD1().prepare("SELECT 1 AS sent FROM notification_outbox WHERE id = ?").bind(`closeout-${date}`).first();
    if (sent) continue;
    const report = await loadCloseout(date);
    if (closeoutIsEmpty(report)) continue;
    if (!closeoutIsDue(date, now, hours, report.shifts.filter((shift) => shift.endedAt === null).length)) continue;
    if (await queueCloseout(date, true)) queued.push(date);
  }
  return { queued };
}
