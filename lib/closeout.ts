/**
 * The daily closeout: what the shop sold, how it was paid, and how much cash
 * should be in the till. The arithmetic and the dates; lib/closeout-store.ts
 * reads the figures and lib/notifications/messages.ts writes the email.
 */
import { formatMoney, hoursForDate, zonedDateTimeToUtc, zonedParts } from "@/lib/domain";
import { orderChannelLabel } from "@/lib/order-channels";
import { nextCalendarDate } from "@/lib/report-dates";

export const CLOSEOUT_TIME_ZONE = "America/Toronto";

/** The cash left in the till for the start of every day. */
export const DAILY_FLOAT_CENTS = 10_000;

/** More than this in the till is a typing mistake. */
export const MAX_CASH_COUNT_CENTS = 1_000_000;

export const MAX_SHIFT_COMMENT = 500;

/**
 * Friday and Saturday close at midnight, so the last sales and sign-outs land on
 * the next calendar date. The day turns at five, when nobody is working.
 */
const DAY_TURNS_AT_MINUTE = 5 * 60;

const localDate = (timestamp: number) =>
  new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: CLOSEOUT_TIME_ZONE }).format(new Date(timestamp));

const previousCalendarDate = (date: string) => {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
};

/** The working day, as YYYY-MM-DD, that a moment belongs to. */
export function businessDate(timestamp: number): string {
  const date = localDate(timestamp);
  return timestamp < zonedDateTimeToUtc(date, DAY_TURNS_AT_MINUTE, CLOSEOUT_TIME_ZONE) ? previousCalendarDate(date) : date;
}

export function businessDayRange(date: string): { start: number; end: number } {
  return {
    start: zonedDateTimeToUtc(date, DAY_TURNS_AT_MINUTE, CLOSEOUT_TIME_ZONE),
    end: zonedDateTimeToUtc(nextCalendarDate(date), DAY_TURNS_AT_MINUTE, CLOSEOUT_TIME_ZONE),
  };
}

type Hours = Array<{ weekday: number; closeMinute: number }>;

/** Late enough after closing for the last orders to be paid and signed out. */
const AFTER_CLOSE_MS = 15 * 60_000;
/** How long to wait for somebody who has not signed out. */
const WAIT_FOR_SIGN_OUT_MS = 2 * 3_600_000;
const DEFAULT_CLOSE_MINUTE = 22 * 60;

/**
 * Whether a day's report should go now: once the shop has closed and everybody
 * has signed out, or two hours after closing if somebody never does. It stops
 * being sent on its own twelve hours after the day ends, so switching this on
 * (or a long outage) does not send old days.
 */
export function closeoutIsDue(date: string, now: number, hours: Hours, stillOnShift: number): boolean {
  const { start, end } = businessDayRange(date);
  const weekday = zonedParts(start, CLOSEOUT_TIME_ZONE).weekday;
  const closeMinute = hoursForDate(hours, start, CLOSEOUT_TIME_ZONE).find((row) => row.weekday === weekday)?.closeMinute ?? DEFAULT_CLOSE_MINUTE;
  const closedAt = zonedDateTimeToUtc(date, closeMinute, CLOSEOUT_TIME_ZONE);
  if (now < closedAt + AFTER_CLOSE_MS || now >= end + 12 * 3_600_000) return false;
  return stillOnShift === 0 || now >= closedAt + WAIT_FOR_SIGN_OUT_MS;
}

/** The dates that could be due at this moment. */
export const closeoutCandidates = (now: number): string[] => {
  const today = businessDate(now);
  return [previousCalendarDate(today), today];
};

// --- the cash in the till ----------------------------------------------------

/** Cash in (positive) or handed back (negative). */
export type CashMove = { at: number; cents: number };
export type CashCount = { at: number; event: "sign_in" | "sign_out"; cents: number; name: string };
export type CheckedCount = CashCount & { expectedCents: number; differenceCents: number };

export type CashDrawer = {
  openingCents: number;
  /** False when nobody counted before the first cash came in, so the usual float is assumed. */
  openingCounted: boolean;
  inCents: number;
  outCents: number;
  expectedCents: number;
  counts: CheckedCount[];
  /** The last count made while signing out, if there was one. */
  closing: CheckedCount | null;
};

/**
 * What should be in the till, and how each count compares.
 *
 * The first count of the day is measured against the $100 the till is meant to
 * start with. From then on the till is judged from what was really there, so a
 * short start is reported once and not again at every count after it. A first
 * count made after cash has come in is not a start: the usual float stands, so
 * whatever is missing by then shows as missing.
 */
export function cashDrawer(moves: CashMove[], counts: CashCount[], floatCents = DAILY_FLOAT_CENTS): CashDrawer {
  const movedBefore = (at: number) => moves.reduce((sum, move) => (move.at <= at ? sum + move.cents : sum), 0);
  const ordered = [...counts].sort((left, right) => left.at - right.at);
  const first = ordered[0]?.event === "sign_in" && !moves.some((move) => move.at <= ordered[0].at) ? ordered[0] : null;
  const openingCents = first?.cents ?? floatCents;
  const checked = ordered.map((count) => {
    const expectedCents = (count === first ? floatCents : openingCents) + movedBefore(count.at);
    return { ...count, expectedCents, differenceCents: count.cents - expectedCents };
  });
  const inCents = moves.reduce((sum, move) => sum + Math.max(0, move.cents), 0);
  const outCents = moves.reduce((sum, move) => sum + Math.max(0, -move.cents), 0);
  return {
    openingCents,
    openingCounted: first !== null,
    inCents,
    outCents,
    expectedCents: openingCents + inCents - outCents,
    counts: checked,
    closing: checked.filter((count) => count.event === "sign_out").at(-1) ?? null,
  };
}

/** "exact", "$5.00 short" or "$5.00 over". */
export function describeDifference(cents: number): string {
  if (cents === 0) return "exact";
  return `${formatMoney(Math.abs(cents))} ${cents < 0 ? "short" : "over"}`;
}

// --- the report ----------------------------------------------------------------

export type Tally = { orders: number; cents: number };

export type CloseoutShift = {
  name: string;
  startedAt: number;
  endedAt: number | null;
  breakMs: number;
  /** Null when the time record needs a manager to repair it. */
  paidMs: number | null;
};

export type Closeout = {
  date: string;
  start: number;
  end: number;
  sales: {
    orders: number;
    grossFoodCents: number;
    discountCents: number;
    deliveryFeeCents: number;
    taxCents: number;
    tipCents: number;
    totalCents: number;
    averageCents: number;
  };
  fulfilment: Record<"pickup" | "delivery", Tally>;
  channels: Array<{ channel: string } & Tally>;
  payments: {
    /** Rounded to 5¢, as it goes into the drawer. */
    cash: Tally;
    cardAtTill: Tally;
    cardOnline: Tally;
    giftCard: Tally;
    /** Paid to the driver. Nothing records whether that was cash or card. */
    atTheDoor: Tally;
    /** Marked paid, without saying how. */
    unspecified: Tally;
    /** Pickups placed this day that nobody has recorded a payment for. */
    unpaid: Tally & { orderNumbers: string[] };
  };
  refunds: { cash: Tally; card: Tally; unspecified: Tally };
  cancelled: Tally;
  /** Paid at the till and then cancelled. Left out of the cash and card totals. */
  cancelledAfterPaying: Tally;
  giftCardsSold: Tally;
  topItems: Array<{ name: string; quantity: number }>;
  drawer: CashDrawer;
  shifts: CloseoutShift[];
  comments: Array<{ at: number; name: string; event: "sign_in" | "sign_out"; comment: string }>;
};

/** Nothing sold and nobody in: the shop was closed. */
export const closeoutIsEmpty = (report: Closeout): boolean =>
  !report.sales.orders && !report.shifts.length && !report.drawer.inCents && !report.payments.cardAtTill.orders && !report.comments.length;

// --- the report in words -------------------------------------------------------

export type CloseoutRow = { label: string; value: string; strong?: boolean };
/** `prose` rows are sentences somebody wrote, not figures to line up. */
export type CloseoutBlock = { title: string; rows: CloseoutRow[]; note?: string; prose?: boolean };

const clock = (timestamp: number) =>
  new Date(timestamp).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: CLOSEOUT_TIME_ZONE });
const duration = (milliseconds: number) => {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};
const orderCount = (count: number) => `${count} order${count === 1 ? "" : "s"}`;

/** "Wednesday, December 30, 2026" */
export const closeoutDateLabel = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** The report as titled rows. The email and the admin screen both print these. */
export function closeoutBlocks(report: Closeout): CloseoutBlock[] {
  const { sales, payments, refunds, drawer } = report;
  const tally = (value: Tally) => `${formatMoney(value.cents)} · ${orderCount(value.orders)}`;
  const optional = (label: string, value: Tally): CloseoutRow[] => (value.orders ? [{ label, value: tally(value) }] : []);
  const inTill = drawer.closing?.cents ?? drawer.expectedCents;

  const blocks: CloseoutBlock[] = [
    {
      title: "Cash in the till",
      rows: [
        { label: drawer.openingCounted ? "Start of day, as counted" : "Start of day (not counted, so the usual amount)", value: formatMoney(drawer.openingCents) },
        { label: "Cash from customers", value: formatMoney(drawer.inCents) },
        ...(drawer.outCents ? [{ label: "Cash refunds", value: `−${formatMoney(drawer.outCents)}` }] : []),
        { label: "Should be in the till", value: formatMoney(drawer.expectedCents), strong: true },
        ...(drawer.closing
          ? [{ label: `Counted by ${drawer.closing.name}, ${clock(drawer.closing.at)}`, value: `${formatMoney(drawer.closing.cents)} · ${describeDifference(drawer.closing.differenceCents)}` }]
          : []),
        ...(inTill > DAILY_FLOAT_CENTS ? [{ label: `To take out, leaving ${formatMoney(DAILY_FLOAT_CENTS)}`, value: formatMoney(inTill - DAILY_FLOAT_CENTS) }] : []),
      ],
      note: payments.atTheDoor.orders
        ? `Not counted here: ${formatMoney(payments.atTheDoor.cents)} from ${payments.atTheDoor.orders} deliver${payments.atTheDoor.orders === 1 ? "y" : "ies"} paid at the door. The system does not record whether the driver took cash or card.`
        : undefined,
    },
    {
      title: "How people paid",
      rows: [
        { label: "Cash", value: tally(payments.cash) },
        { label: "Card", value: tally({ orders: payments.cardAtTill.orders + payments.cardOnline.orders, cents: payments.cardAtTill.cents + payments.cardOnline.cents }) },
        { label: "Card, at the till", value: tally(payments.cardAtTill) },
        { label: "Card, online", value: tally(payments.cardOnline) },
        ...optional("Paid to the driver at the door", payments.atTheDoor),
        ...optional("Gift cards used", payments.giftCard),
        ...optional("Marked paid, cash or card not said", payments.unspecified),
        ...optional("No payment recorded", payments.unpaid),
      ],
      note: payments.unpaid.orders
        ? `No payment recorded for ${payments.unpaid.orderNumbers.slice(0, 12).join(", ")}${payments.unpaid.orders > 12 ? ` and ${payments.unpaid.orders - 12} more` : ""}.`
        : undefined,
    },
    {
      title: "Sales",
      rows: [
        { label: "Food", value: formatMoney(sales.grossFoodCents) },
        ...(sales.discountCents ? [{ label: "Discounts", value: `−${formatMoney(sales.discountCents)}` }] : []),
        ...(sales.deliveryFeeCents ? [{ label: "Delivery fees", value: formatMoney(sales.deliveryFeeCents) }] : []),
        { label: "HST", value: formatMoney(sales.taxCents) },
        ...(sales.tipCents ? [{ label: "Tips", value: formatMoney(sales.tipCents) }] : []),
        { label: "Total sales", value: formatMoney(sales.totalCents), strong: true },
      ],
    },
    {
      title: "Orders",
      rows: [
        { label: "Orders", value: String(sales.orders) },
        { label: "Average order", value: formatMoney(sales.averageCents) },
        { label: "Pickup", value: tally(report.fulfilment.pickup) },
        { label: "Delivery", value: tally(report.fulfilment.delivery) },
        ...report.channels.map((channel) => ({ label: orderChannelLabel(channel.channel), value: tally(channel) })),
        ...optional("Cancelled", report.cancelled),
        ...optional("Cancelled after paying at the till", report.cancelledAfterPaying),
        ...optional("Refunded in cash", refunds.cash),
        ...optional("Refunded to card", refunds.card),
        ...optional("Refunded, cash or card not said", refunds.unspecified),
        ...(report.giftCardsSold.orders ? [{ label: "Gift cards sold online", value: `${formatMoney(report.giftCardsSold.cents)} · ${report.giftCardsSold.orders}` }] : []),
      ],
      note: report.cancelledAfterPaying.orders
        ? "Orders cancelled after paying are left out of the cash and card totals. Check that the money was given back."
        : undefined,
    },
    {
      title: "Staff",
      rows: report.shifts.length
        ? report.shifts.map((shift) => ({
            label: shift.name,
            value: `${clock(shift.startedAt)} to ${shift.endedAt ? clock(shift.endedAt) : "not signed out"} · ${shift.paidMs === null ? "time record needs fixing" : duration(shift.paidMs)}${shift.breakMs >= 60_000 ? ` (${duration(shift.breakMs)} break)` : ""}`,
          }))
        : [{ label: "Nobody signed in", value: "" }],
    },
  ];
  if (drawer.counts.length) {
    blocks.push({
      title: "Till counts",
      rows: drawer.counts.map((count) => ({
        label: `${count.name}, ${count.event === "sign_in" ? "signing in" : "signing out"} at ${clock(count.at)}`,
        value: `${formatMoney(count.cents)} · ${describeDifference(count.differenceCents)}`,
      })),
    });
  }
  if (report.comments.length) {
    blocks.push({
      title: "Comments from staff",
      prose: true,
      rows: report.comments.map((entry) => ({ label: `${entry.name}, ${clock(entry.at)}`, value: entry.comment })),
    });
  }
  if (report.topItems.length) {
    blocks.push({ title: "Best sellers", rows: report.topItems.map((item) => ({ label: item.name, value: String(item.quantity) })) });
  }
  return blocks;
}
