/**
 * Order history and the feedback inbox — the two things an owner looks back at.
 *
 * The inbox is no longer read-only. A customer who answered the questions used
 * to hear nothing back: the only thing that could be done with their feedback
 * was to tick "handled" and write a note nobody outside the office would read.
 * `feedback.reply` sends them what a member of staff actually wants to say, in
 * the same envelope as every other Pizza 62 mail.
 *
 * H-20: history was a hard-capped 100 rows with a text search and a status
 * filter, and no export. So "how did last month go", "how many were delivery",
 * and "reconcile this against the bank" were all unanswerable, and the answer to
 * "where did that order go" was a scroll.
 *
 * What that turns into here: a date range, a channel filter, pagination with a
 * true total, and a CSV export of the whole filtered set rather than the page.
 *
 * Two rules the export follows, both because a spreadsheet is where this data
 * goes next:
 *
 * - **Money is exported as decimal dollars**, not cents. The alternative is
 *   every column needing a division before it means anything.
 * - **Every field is escaped and formula-guarded.** A customer name beginning
 *   `=` is executed by Excel on open, which turns an order note into code
 *   running on the owner's machine.
 */
import { authErrorResponse, requireStaff } from "@/lib/auth";
import { canViewHistory } from "@/lib/staff-access";
import { ensureDatabase, getD1, safeJson, writeAudit } from "@/db/runtime";
import { hasPermission } from "@/lib/domain";
import { anyProviderConfigured } from "@/lib/notifications/config";
import { dispatchSoon } from "@/lib/notifications/dispatcher";
import { ORDER_CHANNELS } from "@/db/schema";
import { orderSourceLabel, parseAttribution, type OrderAttribution } from "@/lib/attribution";
import { ISO_DATE_RE, nextCalendarDate, torontoDayStart } from "@/lib/report-dates";
import { orderSalesBreakdown } from "@/lib/reporting";

const CHANNELS = new Set<string>(ORDER_CHANNELS);
const PAGE_SIZE = 100;
/** Bounded so one export cannot pull the whole table into memory at once. */
const EXPORT_LIMIT = 10_000;

type Filters = {
  where: string;
  bindings: unknown[];
};

/**
 * Builds the filter once, so the page query, the count and the export can never
 * disagree about what "the current view" means.
 */
function buildFilters(url: URL): Filters {
  const conditions: string[] = [];
  const bindings: unknown[] = [];

  const query = (url.searchParams.get("query") ?? "").trim().slice(0, 60);
  if (query) {
    // Order number, name, phone or email — whichever the owner has to hand.
    conditions.push("(order_number ILIKE ? OR customer_name ILIKE ? OR customer_phone ILIKE ? OR customer_email ILIKE ?)");
    const like = `%${query}%`;
    bindings.push(like, like, like, like);
  }

  const status = url.searchParams.get("status") ?? "";
  if (status && status !== "all") {
    conditions.push("status = ?");
    bindings.push(status);
  }

  const channel = url.searchParams.get("channel") ?? "";
  if (channel && channel !== "all" && CHANNELS.has(channel)) {
    conditions.push("channel = ?");
    bindings.push(channel);
  }

  const fulfilment = url.searchParams.get("fulfilment") ?? "";
  if (fulfilment === "pickup" || fulfilment === "delivery") {
    conditions.push("fulfilment = ?");
    bindings.push(fulfilment);
  }

  // Dates arrive as YYYY-MM-DD and are interpreted in the restaurant's own time
  // zone, not the viewer's and not UTC. An owner asking for "the 21st" means the
  // day they worked, and a UTC boundary would put the evening's orders on the
  // wrong day — which is exactly when a restaurant is busiest.
  const from = url.searchParams.get("from");
  if (from && ISO_DATE_RE.test(from)) {
    conditions.push("created_at >= ?");
    bindings.push(torontoDayStart(from));
  }
  const to = url.searchParams.get("to");
  if (to && ISO_DATE_RE.test(to)) {
    // Inclusive of the whole end day: "to the 21st" includes the 21st.
    conditions.push("created_at < ?");
    bindings.push(torontoDayStart(nextCalendarDate(to)));
  }

  return { where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", bindings };
}

const ORDER_COLUMNS = `id, order_number, customer_name, customer_phone, customer_email, fulfilment, channel,
   status, payment_status, payment_method, schedule_type, scheduled_for, created_at,
   subtotal_cents, discount_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
   gift_card_applied_cents, pricing_json, attribution_json`;

export async function GET(request: Request) {
  try {
    await ensureDatabase();
    const user = await requireStaff(request, "view_orders");
    if (!canViewHistory(user)) {
      return Response.json({ error: "You do not have permission to look at past orders." }, { status: 403 });
    }
    const url = new URL(request.url);
    const tab = url.searchParams.get("tab") === "feedback" ? "feedback" : "orders";
    const canViewContact = user.role === "owner" || user.permissions.includes("view_customer_contact");

    if (tab === "feedback") {
      const rows = await getD1()
        .prepare(
          `SELECT f.id, f.overall_rating, f.written_feedback, f.answers_json, f.submitted_at,
                  f.reviewed_at, f.internal_note, f.reply_message, f.replied_at,
                  o.order_number, o.fulfilment, o.customer_email
           FROM feedback_responses f LEFT JOIN orders o ON o.id = f.order_id
           ORDER BY f.submitted_at DESC LIMIT 100`,
        )
        .all<Record<string, unknown>>();
      return Response.json({
        feedback: rows.results.map((row) => {
          const email = typeof row.customer_email === "string" ? row.customer_email.trim() : "";
          return {
            ...row,
            answers: safeJson(String(row.answers_json ?? "{}"), {}),
            answers_json: undefined,
            // Whether a reply can be sent is not the same question as whether
            // this member of staff may read the address. Someone without the
            // contact permission can still answer a complaint; they just do not
            // get to see, or copy down, where the answer goes.
            can_reply: Boolean(email),
            customer_email: canViewContact ? email || null : null,
          };
        }),
      });
    }

    const { where, bindings } = buildFilters(url);

    // --- CSV export ---------------------------------------------------------
    if (url.searchParams.get("format") === "csv") {
      if (user.role !== "owner" && !hasPermission(user.role, user.permissions, "view_analytics")) {
        return Response.json({ error: "You do not have permission to export orders." }, { status: 403 });
      }
      const rows = await getD1()
        .prepare(`SELECT ${ORDER_COLUMNS} FROM orders ${where} ORDER BY created_at DESC LIMIT ${EXPORT_LIMIT}`)
        .bind(...bindings)
        .all<Record<string, unknown>>();

      // An export is a copy of customer contact details leaving the building, so
      // it is audited like one — who, when, and how many rows.
      await writeAudit({
        actorId: user.id,
        action: "orders.export",
        targetType: "orders",
        targetId: "csv",
        next: { rows: rows.results.length, filters: Object.fromEntries(url.searchParams) },
      });

      const csv = toCsv(rows.results, canViewContact);
      const stamp = new Date().toISOString().slice(0, 10);
      return new Response(csv, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="pizza62-orders-${stamp}.csv"`,
          // Never let a proxy or the browser keep a file full of customer data.
          "cache-control": "no-store",
        },
      });
    }

    // --- page ---------------------------------------------------------------
    const page = Math.max(0, Number(url.searchParams.get("page") ?? 0) || 0);
    const offset = page * PAGE_SIZE;

    const [rows, totals, breakdown] = await Promise.all([
      getD1()
        .prepare(`SELECT ${ORDER_COLUMNS} FROM orders ${where} ORDER BY created_at DESC LIMIT ${PAGE_SIZE} OFFSET ${offset}`)
        .bind(...bindings)
        .all<Record<string, unknown>>(),
      // A real total, so the owner knows whether they are looking at everything.
      // Also the money for the whole filtered range, which is the actual question
      // behind "how did last month go" — a page sum would answer a different one.
      getD1()
        .prepare(
          `SELECT COUNT(*) AS count,
                  COALESCE(SUM(total_cents), 0) AS total_cents,
                  COALESCE(SUM(CASE WHEN status <> 'cancelled' AND (payment_method = 'pay_at_store' OR payment_status IN ('paid', 'partially_refunded', 'refunded'))
                                    THEN total_cents ELSE 0 END), 0) AS paid_cents
           FROM orders ${where}`,
        )
        .bind(...bindings)
        .first<{ count: number; total_cents: number; paid_cents: number }>(),
      // "How many were in store" — the owner's question, answered directly.
      getD1()
        .prepare(
          `SELECT channel, fulfilment, COUNT(*) AS count, COALESCE(SUM(total_cents), 0) AS total_cents
           FROM orders ${where} GROUP BY channel, fulfilment`,
        )
        .bind(...bindings)
        .all<{ channel: string; fulfilment: string; count: number; total_cents: number }>(),
    ]);

    return Response.json({
      orders: rows.results.map((order) => {
        // The history table shows the campaign, not the raw JSON — but the
        // parsed record travels too, so the drawer opens without a second read.
        const attribution = parseAttribution(order.attribution_json);
        return {
          ...order,
          ...orderSalesBreakdown(order),
          attribution,
          source: orderSourceLabel(attribution, String(order.channel ?? "")),
          attribution_json: undefined,
          pricing_json: undefined,
          customer_phone: canViewContact ? order.customer_phone : undefined,
          customer_email: canViewContact ? order.customer_email : undefined,
          contactRedacted: !canViewContact,
        };
      }),
      page,
      pageSize: PAGE_SIZE,
      total: Number(totals?.count ?? 0),
      totalCents: Number(totals?.total_cents ?? 0),
      paidCents: Number(totals?.paid_cents ?? 0),
      breakdown: breakdown.results.map((row) => ({
        channel: row.channel,
        fulfilment: row.fulfilment,
        count: Number(row.count),
        totalCents: Number(row.total_cents),
      })),
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}

const CSV_HEADERS = [
  "Order",
  "Placed",
  "Scheduled for",
  "Channel",
  "Fulfilment",
  "Status",
  "Payment method",
  "Payment status",
  "Customer",
  "Phone",
  "Email",
  // Marketing attribution. Split into columns rather than exported as JSON:
  // this file is opened in a spreadsheet and pivoted by campaign, and a JSON
  // blob in a cell cannot be pivoted at all.
  "Source",
  "Campaign source",
  "Campaign medium",
  "Campaign name",
  "Campaign content",
  "Campaign keyword",
  "Click id",
  "First seen source",
  "Landing page",
  "Referrer",
  "Gross food sales",
  "Discount",
  "Taxable food sales",
  "Tax-exempt food sales",
  "Delivery fee",
  "HST collected",
  "Tip",
  "Final order total",
  // The tender split. "Final order total" stays the bill — the figure HST was
  // charged on — and these two say how it was settled. A bookkeeper needs both:
  // the first is revenue, the second is the money that came in today, and a
  // gift card redemption is the difference between them because that money
  // arrived on the day the card was sold.
  "Paid by gift card",
  "Charged to card or cash",
];

/**
 * Escapes one CSV field.
 *
 * The leading-apostrophe guard is not decoration. Excel and Sheets evaluate a
 * cell beginning `=`, `+`, `-` or `@` as a formula on open, so a customer who
 * types `=HYPERLINK(...)` into a delivery note gets it executed on the owner's
 * machine when they open the export. Quoting alone does not prevent that.
 */
function csvField(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${guarded.replaceAll('"', '""')}"`;
}

/**
 * The ten attribution cells, in the header order above.
 *
 * The click id is collapsed to one column because an order has at most one:
 * they come from different platforms and a row never carries two.
 */
function attributionColumns(attribution: OrderAttribution | null, channel: string): string[] {
  const last = attribution?.last ?? attribution?.first ?? null;
  const clickId = last?.gclid ?? last?.gbraid ?? last?.wbraid ?? last?.fbclid ?? last?.msclkid ?? last?.ttclid ?? "";
  return [
    orderSourceLabel(attribution, channel),
    last?.utm_source ?? "",
    last?.utm_medium ?? "",
    last?.utm_campaign ?? "",
    last?.utm_content ?? "",
    last?.utm_term ?? "",
    clickId,
    // Where this customer first arrived from, which is often a different
    // campaign to the one they ordered on — see lib/attribution.ts.
    attribution?.first ? orderSourceLabel({ last: attribution.first }, channel) : "",
    last?.landing_path ?? "",
    last?.referrer_origin ?? "",
  ];
}

/** Cents to plain decimal dollars — the export lands in a spreadsheet. */
const money = (cents: unknown) => (Number(cents ?? 0) / 100).toFixed(2);

const stamp = (value: unknown) =>
  value ? new Date(Number(value)).toLocaleString("en-CA", { timeZone: "America/Toronto", hour12: false }) : "";

function toCsv(rows: Array<Record<string, unknown>>, canViewContact: boolean): string {
  const lines = [CSV_HEADERS.map(csvField).join(",")];
  for (const row of rows) {
    const sales = orderSalesBreakdown(row);
    lines.push(
      [
        row.order_number,
        stamp(row.created_at),
        stamp(row.scheduled_for),
        row.channel,
        row.fulfilment,
        row.status,
        row.payment_method,
        row.payment_status,
        row.customer_name,
        // The redaction that applies on screen applies to the file too —
        // otherwise the export is the way around the permission.
        canViewContact ? row.customer_phone : "redacted",
        canViewContact ? row.customer_email : "redacted",
        ...attributionColumns(parseAttribution(row.attribution_json), String(row.channel ?? "")),
        money(row.subtotal_cents),
        money(row.discount_cents),
        money(sales.taxableSalesCents),
        money(sales.nonTaxableSalesCents),
        money(row.delivery_fee_cents),
        money(row.tax_cents),
        money(row.tip_cents),
        money(row.total_cents),
        money(row.gift_card_applied_cents),
        money(Math.max(0, Number(row.total_cents ?? 0) - Number(row.gift_card_applied_cents ?? 0))),
      ]
        .map(csvField)
        .join(","),
    );
  }
  // CRLF and a UTF-8 BOM: Excel opens a plain LF UTF-8 file with the accents
  // mangled, and this data has French item names in it.
  return `﻿${lines.join("\r\n")}\r\n`;
}

export async function POST(request: Request) {
  try {
    await ensureDatabase();
    const user = await requireStaff(request, "view_orders");
    const body = (await request.json()) as { action?: string; id?: string; note?: string; message?: string };
    const mayHandleFeedback =
      user.role === "owner" || hasPermission(user.role, user.permissions, "view_analytics");

    /**
     * Writing back to the customer who left the feedback.
     *
     * Three things this does beyond queueing a mail, each of which would be a
     * bug if it were left out:
     *
     * - **The reply is stored on the response, not only in the queue.** The
     *   dispatcher scrubs a payload once it is delivered, so the outbox is not a
     *   record of what anyone was told. "What did we say to this person" has to
     *   be answerable next month, when they mention it on the phone.
     * - **Replying marks the feedback handled.** Answering the customer *is*
     *   handling it, and leaving the row in the unhandled count afterwards
     *   trains everyone to ignore the count.
     * - **It is queued, never sent inline.** A provider timing out must not lose
     *   the reply or leave the button spinning; the outbox already retries,
     *   backs off, and parks when there are no credentials yet.
     */
    if (body.action === "feedback.reply") {
      if (!mayHandleFeedback) {
        return Response.json({ error: "You do not have permission to reply to feedback." }, { status: 403 });
      }
      const message = String(body.message ?? "").trim();
      if (!message) {
        return Response.json({ error: "Write a reply before sending it." }, { status: 400 });
      }
      if (message.length > 2000) {
        return Response.json({ error: "A reply must be 2,000 characters or fewer." }, { status: 400 });
      }
      const feedback = await getD1()
        .prepare(
          `SELECT f.id, f.overall_rating, f.written_feedback,
                  o.id AS order_id, o.order_number, o.customer_email
           FROM feedback_responses f LEFT JOIN orders o ON o.id = f.order_id
           WHERE f.id = ?`,
        )
        .bind(body.id ?? "")
        .first<Record<string, unknown>>();
      if (!feedback) {
        return Response.json({ error: "That feedback no longer exists." }, { status: 404 });
      }
      const recipient = typeof feedback.customer_email === "string" ? feedback.customer_email.trim() : "";
      if (!recipient) {
        // Counter and phone orders are often taken with a name and nothing else.
        // Saying so plainly beats queueing a mail with nowhere to go.
        return Response.json(
          { error: "This order has no email address, so there is nowhere to send a reply." },
          { status: 400 },
        );
      }
      const now = Date.now();
      await getD1()
        .prepare(
          `UPDATE feedback_responses
             SET reply_message = ?, replied_at = ?, replied_by = ?,
                 reviewed_at = COALESCE(reviewed_at, ?)
           WHERE id = ?`,
        )
        .bind(message, now, user.id, now, String(feedback.id))
        .run();
      await getD1()
        .prepare(
          `INSERT INTO notification_outbox
           (id, kind, recipient, payload_json, status, attempt_count, scheduled_for, created_at, updated_at)
           VALUES (?, 'feedback_reply', ?, ?, ?, 0, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          recipient,
          JSON.stringify({
            orderId: feedback.order_id,
            orderNumber: feedback.order_number,
            feedbackId: feedback.id,
            overall: feedback.overall_rating,
            writtenFeedback: feedback.written_feedback,
            reply: message,
          }),
          (await anyProviderConfigured()) ? "pending" : "pending_provider_setup",
          now,
          now,
          now,
        )
        .run();
      // In-process, so a reply written while the customer is still on the phone
      // reaches them within seconds rather than at the next cron tick. Failures
      // are swallowed: the row is durable and the sweeper is the safety net.
      dispatchSoon();
      await writeAudit({
        actorId: user.id,
        action: "feedback.reply",
        targetType: "feedback",
        targetId: String(feedback.id),
        next: { message },
      });
      return Response.json({ ok: true, repliedAt: now });
    }

    if (body.action === "feedback.review") {
      if (!mayHandleFeedback) {
        return Response.json({ error: "You do not have permission to handle feedback." }, { status: 403 });
      }
      const now = Date.now();
      const result = await getD1()
        .prepare("UPDATE feedback_responses SET reviewed_at = ?, internal_note = ? WHERE id = ?")
        .bind(now, body.note ? String(body.note).slice(0, 500) : null, body.id ?? "")
        .run();
      if (!result.meta.changes) return Response.json({ error: "That feedback no longer exists." }, { status: 404 });
      await writeAudit({ actorId: user.id, action: "feedback.review", targetType: "feedback", targetId: String(body.id) });
      return Response.json({ ok: true });
    }
    return Response.json({ error: "Unsupported action." }, { status: 400 });
  } catch (error) {
    return authErrorResponse(error);
  }
}
