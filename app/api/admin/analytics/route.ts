import { authErrorResponse, requireStaff } from "@/lib/auth";
import { ensureDatabase, getD1 } from "@/db/runtime";
import { zonedParts } from "@/lib/domain";
import { ISO_DATE_RE, torontoDayStart } from "@/lib/report-dates";
import { orderSalesBreakdown } from "@/lib/reporting";

/** Two years: every order in the range is read to build the charts. */
const MAX_DAYS = 731;
const TIME_ZONE = "America/Toronto";

/** Local calendar day for a timestamp, e.g. "2026-07-27" in the restaurant's zone. */
function localDay(timestamp: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(timestamp));
}

/** A calendar date some days before or after another. */
function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

const isDate = (value: string | null): value is string =>
  value !== null && ISO_DATE_RE.test(value) && !Number.isNaN(Date.parse(value)) && shiftDate(value, 0) === value;

/** Whole days, both ends included: the last N, or any two dates. */
function readRange(url: URL): { from: string; to: string; days: number } | { error: string } {
  const today = localDay(Date.now());
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (from || to) {
    if (!isDate(from) || !isDate(to)) return { error: "Choose a start date and an end date." };
    if (from > to) return { error: "The start date is after the end date." };
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
    if (days > MAX_DAYS) return { error: `Choose ${MAX_DAYS} days or fewer.` };
    return { from, to, days };
  }
  const days = Math.min(MAX_DAYS, Math.max(1, Math.trunc(Number(url.searchParams.get("days") ?? 30)) || 30));
  return { from: shiftDate(today, 1 - days), to: today, days };
}

function emptyDays(from: string, days: number): Map<string, { orders: number; salesCents: number }> {
  const buckets = new Map<string, { orders: number; salesCents: number }>();
  for (let index = 0; index < days; index += 1) buckets.set(shiftDate(from, index), { orders: 0, salesCents: 0 });
  return buckets;
}

export async function GET(request: Request) {
  try {
    const user = await requireStaff(request, "view_analytics");
    await ensureDatabase();
    const range = readRange(new URL(request.url));
    if ("error" in range) return Response.json({ error: range.error }, { status: 400 });
    const { from, to, days } = range;
    const start = torontoDayStart(from);
    const end = torontoDayStart(shiftDate(to, 1));
    const previousStart = torontoDayStart(shiftDate(from, -days));
    const paidFilter = "status != 'cancelled' AND (payment_method = 'pay_at_store' OR payment_status IN ('paid', 'partially_refunded', 'refunded'))";
    const database = getD1();
    const [orderRows, totals, previousTotals, fulfilment, payment, schedule, statuses, topProducts, categorySales, events, upsellOrderItems, ratings, customers] =
      await Promise.all([
        database
          .prepare(
            `SELECT created_at, subtotal_cents, discount_cents, tax_cents, total_cents, pricing_json
             FROM orders WHERE created_at >= ? AND created_at < ? AND ${paidFilter} ORDER BY created_at`,
          )
          .bind(start, end)
          .all<{
            created_at: number;
            subtotal_cents: number;
            discount_cents: number;
            tax_cents: number;
            total_cents: number;
            pricing_json: string;
          }>(),
        database
          .prepare(
            `SELECT COUNT(*) AS orders, COALESCE(SUM(total_cents), 0) AS sales_cents,
                    COALESCE(AVG(total_cents), 0) AS average_cents,
                    COALESCE(SUM(tip_cents), 0) AS tip_cents,
                    COALESCE(SUM(discount_cents), 0) AS discount_cents,
                    COALESCE(SUM(delivery_fee_cents), 0) AS delivery_cents,
                    COALESCE(SUM(tax_cents), 0) AS tax_cents
             FROM orders WHERE created_at >= ? AND created_at < ? AND ${paidFilter}`,
          )
          .bind(start, end)
          .first<Record<string, number>>(),
        database
          .prepare(
            `SELECT COUNT(*) AS orders, COALESCE(SUM(total_cents), 0) AS sales_cents
             FROM orders WHERE created_at >= ? AND created_at < ? AND ${paidFilter}`,
          )
          .bind(previousStart, start)
          .first<Record<string, number>>(),
        database
          .prepare(
            `SELECT fulfilment, COUNT(*) AS orders, COALESCE(SUM(total_cents), 0) AS sales_cents
             FROM orders WHERE created_at >= ? AND created_at < ? AND ${paidFilter} GROUP BY fulfilment`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            `SELECT payment_method, COUNT(*) AS orders FROM orders
             WHERE created_at >= ? AND created_at < ? AND ${paidFilter} GROUP BY payment_method`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            `SELECT schedule_type, COUNT(*) AS orders FROM orders
             WHERE created_at >= ? AND created_at < ? AND ${paidFilter} GROUP BY schedule_type`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare("SELECT status, COUNT(*) AS orders FROM orders WHERE created_at >= ? AND created_at < ? GROUP BY status")
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            `SELECT i.product_name AS name, SUM(i.quantity) AS quantity,
                    COALESCE(SUM(i.line_total_cents), 0) AS sales_cents,
                    COALESCE(SUM(CASE WHEN i.taxable = 1 THEN i.line_total_cents ELSE 0 END), 0) AS taxable_sales_cents,
                    COALESCE(SUM(CASE WHEN i.taxable = 0 THEN i.line_total_cents ELSE 0 END), 0) AS non_taxable_sales_cents
             FROM order_items i JOIN orders o ON o.id = i.order_id
             WHERE o.created_at >= ? AND o.created_at < ? AND o.status != 'cancelled'
               AND (o.payment_method = 'pay_at_store' OR o.payment_status IN ('paid', 'partially_refunded', 'refunded'))
             GROUP BY i.product_name ORDER BY quantity DESC LIMIT 12`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            `SELECT c.name AS name, SUM(i.quantity) AS quantity,
                    COALESCE(SUM(i.line_total_cents), 0) AS sales_cents,
                    COALESCE(SUM(CASE WHEN i.taxable = 1 THEN i.line_total_cents ELSE 0 END), 0) AS taxable_sales_cents,
                    COALESCE(SUM(CASE WHEN i.taxable = 0 THEN i.line_total_cents ELSE 0 END), 0) AS non_taxable_sales_cents
             FROM order_items i
             JOIN orders o ON o.id = i.order_id
             JOIN products p ON p.id = i.product_id
             JOIN categories c ON c.id = p.category_id
             WHERE o.created_at >= ? AND o.created_at < ? AND o.status != 'cancelled'
               AND (o.payment_method = 'pay_at_store' OR o.payment_status IN ('paid', 'partially_refunded', 'refunded'))
             GROUP BY c.id, c.name ORDER BY sales_cents DESC`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            `SELECT event_name, COUNT(*) AS events, COUNT(DISTINCT session_id) AS sessions
             FROM analytics_events WHERE occurred_at >= ? AND occurred_at < ? GROUP BY event_name`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            `SELECT i.order_id, i.quantity, i.line_total_cents, i.snapshot_json
             FROM order_items i JOIN orders o ON o.id = i.order_id
             WHERE o.created_at >= ? AND o.created_at < ? AND ${paidFilter}`,
          )
          .bind(start, end)
          .all<{ order_id: string; quantity: number; line_total_cents: number; snapshot_json: string }>(),
        database
          .prepare(
            `SELECT overall_rating AS rating, COUNT(*) AS responses FROM feedback_responses
             WHERE submitted_at >= ? AND submitted_at < ? GROUP BY overall_rating ORDER BY overall_rating`,
          )
          .bind(start, end)
          .all<Record<string, unknown>>(),
        database
          .prepare(
            // The derived table is aliased and its count column renamed: Postgres
            // requires the alias, and `orders` as a column name shadowed the table
            // it was selected from.
            `SELECT COUNT(*) AS customers,
                    COALESCE(SUM(CASE WHEN order_count > 1 THEN 1 ELSE 0 END), 0) AS repeat_customers
             FROM (SELECT customer_email, COUNT(*) AS order_count FROM orders
                   WHERE created_at >= ? AND created_at < ? AND ${paidFilter} GROUP BY customer_email) AS per_customer`,
          )
          .bind(start, end)
          .first<Record<string, number>>(),
      ]);

    // Day, hour and weekday buckets are built here rather than in SQL so daylight
    // saving cannot shift an order into the wrong local day.
    const daily = emptyDays(from, days);
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, orders: 0, salesCents: 0 }));
    const weekday = Array.from({ length: 7 }, (_, index) => ({ weekday: index, orders: 0, salesCents: 0 }));
    for (const order of orderRows.results) {
      const bucket = daily.get(localDay(order.created_at));
      if (bucket) {
        bucket.orders += 1;
        bucket.salesCents += order.total_cents;
      }
      const local = zonedParts(order.created_at, TIME_ZONE);
      const hour = Math.floor(local.minute / 60);
      hourly[hour].orders += 1;
      hourly[hour].salesCents += order.total_cents;
      weekday[local.weekday].orders += 1;
      weekday[local.weekday].salesCents += order.total_cents;
    }

    const eventCounts = new Map(events.results.map((row) => [String(row.event_name), Number(row.sessions ?? 0)]));
    const purchasedUpsells = upsellOrderItems.results.filter((row) => {
      try {
        const snapshot = JSON.parse(row.snapshot_json) as { merchandising?: { source?: string; placement?: string } };
        return snapshot.merchandising?.source === "upsell" && snapshot.merchandising.placement === "cart";
      } catch {
        return false;
      }
    });
    const upsellImpressions = eventCounts.get("upsell_impression") ?? 0;
    const upsellAdds = eventCounts.get("upsell_added") ?? 0;
    const visits = eventCounts.get("website_visit") ?? 0;
    const funnel = [
      { step: "Visited the site", sessions: visits },
      { step: "Opened an item", sessions: eventCounts.get("product_viewed") ?? 0 },
      { step: "Added to the bag", sessions: eventCounts.get("add_to_cart") ?? 0 },
      { step: "Started checkout", sessions: eventCounts.get("checkout_started") ?? 0 },
      { step: "Completed the order", sessions: eventCounts.get("purchase_completed") ?? 0 },
    ];
    const ratingRows = ratings.results.map((row) => ({ rating: Number(row.rating), responses: Number(row.responses) }));
    const ratingCount = ratingRows.reduce((sum, row) => sum + row.responses, 0);
    const accounting = orderRows.results.reduce(
      (sum, order) => {
        const breakdown = orderSalesBreakdown(order);
        sum.grossSalesCents += breakdown.grossSalesCents;
        sum.taxableSalesCents += breakdown.taxableSalesCents;
        sum.nonTaxableSalesCents += breakdown.nonTaxableSalesCents;
        sum.finalTotalCents += breakdown.finalTotalCents;
        return sum;
      },
      { grossSalesCents: 0, taxableSalesCents: 0, nonTaxableSalesCents: 0, finalTotalCents: 0 },
    );

    return Response.json({
      user: { id: user.id, role: user.role },
      range: { days, from, to, start, end, timeZone: TIME_ZONE },
      totals: {
        orders: Number(totals?.orders ?? 0),
        salesCents: Number(totals?.sales_cents ?? 0),
        averageCents: Math.round(Number(totals?.average_cents ?? 0)),
        tipCents: Number(totals?.tip_cents ?? 0),
        discountCents: Number(totals?.discount_cents ?? 0),
        deliveryCents: Number(totals?.delivery_cents ?? 0),
        taxCents: Number(totals?.tax_cents ?? 0),
        grossSalesCents: accounting.grossSalesCents,
        taxableSalesCents: accounting.taxableSalesCents,
        nonTaxableSalesCents: accounting.nonTaxableSalesCents,
        finalTotalCents: accounting.finalTotalCents,
      },
      previous: { orders: Number(previousTotals?.orders ?? 0), salesCents: Number(previousTotals?.sales_cents ?? 0) },
      daily: [...daily.entries()].map(([date, value]) => ({ date, ...value })),
      hourly,
      weekday,
      fulfilment: fulfilment.results.map((row) => ({ fulfilment: String(row.fulfilment), orders: Number(row.orders), salesCents: Number(row.sales_cents) })),
      payment: payment.results.map((row) => ({ method: String(row.payment_method), orders: Number(row.orders) })),
      schedule: schedule.results.map((row) => ({ type: String(row.schedule_type), orders: Number(row.orders) })),
      statuses: statuses.results.map((row) => ({ status: String(row.status), orders: Number(row.orders) })),
      topProducts: topProducts.results.map((row) => ({
        name: String(row.name),
        quantity: Number(row.quantity),
        salesCents: Number(row.sales_cents),
        taxableSalesCents: Number(row.taxable_sales_cents),
        nonTaxableSalesCents: Number(row.non_taxable_sales_cents),
      })),
      categorySales: categorySales.results.map((row) => ({
        name: String(row.name),
        quantity: Number(row.quantity),
        salesCents: Number(row.sales_cents),
        taxableSalesCents: Number(row.taxable_sales_cents),
        nonTaxableSalesCents: Number(row.non_taxable_sales_cents),
      })),
      funnel,
      conversionBps: visits ? Math.round(((eventCounts.get("purchase_completed") ?? 0) / visits) * 10_000) : 0,
      upsells: {
        impressionSessions: upsellImpressions,
        selectedSessions: eventCounts.get("upsell_selected") ?? 0,
        addedSessions: upsellAdds,
        removedSessions: eventCounts.get("upsell_removed") ?? 0,
        addRateBps: upsellImpressions ? Math.round((upsellAdds / upsellImpressions) * 10_000) : 0,
        purchasedItems: purchasedUpsells.reduce((sum, row) => sum + Number(row.quantity), 0),
        purchasedOrders: new Set(purchasedUpsells.map((row) => row.order_id)).size,
        revenueCents: purchasedUpsells.reduce((sum, row) => sum + Number(row.line_total_cents), 0),
      },
      ratings: {
        count: ratingCount,
        average: ratingCount ? ratingRows.reduce((sum, row) => sum + row.rating * row.responses, 0) / ratingCount : 0,
        distribution: [1, 2, 3, 4, 5].map((rating) => ({
          rating,
          responses: ratingRows.find((row) => row.rating === rating)?.responses ?? 0,
        })),
      },
      customers: { total: Number(customers?.customers ?? 0), returning: Number(customers?.repeat_customers ?? 0) },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
