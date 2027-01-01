/**
 * Counter and phone order entry.
 *
 * The owner's question is "how many were in store", and it cannot be answered
 * while half the orders live in a different system. This is the other half: a
 * member of staff keying in a walk-in or a phone order, tagged with where it
 * came from, priced by the same code the website uses.
 *
 * **It goes through `createOrder`.** Not a shortcut that writes an order row —
 * the same function, so pricing, HST, promotions, the delivery minimum, closures,
 * the kitchen ticket, the outbox and the audit trail are identical to an online
 * order. A counter order priced by a second implementation is how a restaurant
 * ends up with two sets of books.
 *
 * **The channel is not in the request body.** It is passed as a trusted context
 * argument after authentication, so a customer hitting the public order endpoint
 * cannot label their own order `walk_in` and quietly corrupt the figures the
 * owner runs the business on.
 */
import { AuthError, authErrorResponse, requireStaff } from "@/lib/auth";
import { ensureDatabase, getD1, writeAudit } from "@/db/runtime";
import { formatMoney, hasPermission } from "@/lib/domain";
import { logFailure } from "@/lib/log";
import { createOrder, editOrder, loadKeptOrder, OrderValidationError, quoteOrder, type EditOrderRequest, type OrderRequest } from "@/lib/order-service";
import { staffOrderContext } from "@/lib/order-policy";
import { loadOrderCore, loadOrderDetail, redactOrderContact } from "@/lib/order-detail";
import { saveBirthday } from "@/lib/customer-contacts";
import { recordTillPayment } from "@/lib/till-payment-store";
import { EDIT_COLLECTED_EVENT_PREFIX, onlineBalanceCents } from "@/lib/order-edit";
import { TILL_TENDERS, type TillTender } from "@/lib/till-payment";

/**
 * Money taken for a pickup as it is rung in or saved. Absent when the customer
 * is paying later (or the order is a delivery) — the order is then left owed
 * and "Take payment" on it records the money when it comes.
 */
type TillPaymentField = { tillPayment?: { tender?: string } | null };

function requestedTender(body: TillPaymentField, fulfilment: unknown): TillTender | null {
  const tender = body.tillPayment?.tender;
  if (fulfilment !== "pickup" || !tender || !(TILL_TENDERS as readonly string[]).includes(tender)) return null;
  return tender as TillTender;
}

/**
 * Records the payment once the order itself is safely in. Never fails the
 * request: the order is committed and the money is in the drawer, so a
 * failure here is logged and the order shows as owed, where staff can take the
 * payment again from Live orders rather than ring the order in twice.
 */
async function recordPaymentSafely(orderId: unknown, tender: TillTender | null, staffUserId: string): Promise<boolean> {
  if (!tender || typeof orderId !== "string" || !orderId) return false;
  try {
    const outcome = await recordTillPayment(orderId, tender, staffUserId, { allowAlreadyPaid: true });
    if (!outcome.ok) logFailure("orders.till_payment", new Error(outcome.error));
    return outcome.ok;
  } catch (error) {
    logFailure("orders.till_payment", error);
    return false;
  }
}

type Body = OrderRequest & TillPaymentField & {
  /** Where it was taken. Anything else is refused rather than defaulted. */
  channel?: string;
  /** True to price without creating, so the counter shows a total before ringing it in. */
  quoteOnly?: boolean;
  /** With `quoteOnly`: the order being edited, so its untouched lines keep their price. */
  editOrderId?: string;
  /**
   * An optional birthday, month and day only, given at the counter for a
   * pickup order. Filed against the customer, not the order — see
   * lib/customer-contacts.ts.
   */
  birthday?: { month?: number; day?: number } | null;
};

/**
 * The exact committed order shape consumed by the existing PassPRNT ticket.
 *
 * Loaded here, after creation, instead of trusting the till's cart: the server
 * has applied the real price, tax, promotions and immutable item snapshots by
 * this point. Returning it from this authenticated endpoint also lets Android
 * start printing immediately without waiting for the 30-second dashboard poll.
 */
async function loadPrintOrder(orderId: unknown): Promise<Record<string, unknown> | null> {
  if (typeof orderId !== "string" || !orderId) return null;
  return loadOrderCore(orderId);
}

/**
 * Order detail — everything staff can look back at once an order has left the
 * live board: items, the status timeline, refunds, feedback and who rang it
 * in. Contact fields follow the same `view_customer_contact` rule as the
 * order history CSV export.
 */
export async function GET(request: Request) {
  try {
    await ensureDatabase();
    const user = await requireStaff(request, "view_orders");
    const id = new URL(request.url).searchParams.get("id") ?? "";
    if (!id) return Response.json({ error: "An order id is required." }, { status: 400 });
    const order = await loadOrderDetail(id);
    if (!order) return Response.json({ error: "That order could not be found." }, { status: 404 });
    const canViewContact = user.role === "owner" || user.permissions.includes("view_customer_contact");
    return Response.json({ order: redactOrderContact(order, canViewContact) });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    await ensureDatabase();
    const user = await requireStaff(request, "view_orders");
    const body = (await request.json()) as Body;
    // Pricing a change to an order needs only what making the change needs.
    const pricingAnEdit = Boolean(body.quoteOnly && body.editOrderId);
    if (!pricingAnEdit && user.role !== "owner" && !hasPermission(user.role, user.permissions, "manual_order_override")) {
      throw new AuthError(403, "You do not have permission to take orders on behalf of a customer.");
    }
    const channel = body.channel === "phone" ? "phone" : body.channel === "walk_in" ? "walk_in" : null;
    if (!channel) {
      return Response.json(
        { error: "Say whether this is a walk-in or a phone order." },
        { status: 400 },
      );
    }

    // The counter needs the total before it takes the money, and it must be the
    // same number the order will be created for — so it comes from the same
    // pricing path rather than being added up on the till screen.
    if (body.quoteOnly) {
      const edit = body.editOrderId ? await loadKeptOrder(body.editOrderId, body.fulfilment) : undefined;
      return Response.json(await quoteOrder(body, staffOrderContext(channel), edit), { status: 200 });
    }

    const result = await createOrder(body, staffOrderContext(channel, user.id));

    // The birthday is a nicety riding on the order, not part of it: the order
    // is committed, so a failure here is logged and reported, never raised.
    let birthdaySaved = false;
    if (!result.duplicate && body.fulfilment === "pickup" && body.birthday?.month && body.birthday?.day) {
      birthdaySaved = await saveBirthday({
        name: String(body.customer?.name ?? ""),
        email: String(body.customer?.email ?? ""),
        phone: String(body.customer?.phone ?? ""),
        month: Number(body.birthday.month),
        day: Number(body.birthday.day),
      }).catch((error) => {
        logFailure("orders.staff_birthday", error);
        return false;
      });
    }

    const paymentRecorded = await recordPaymentSafely(result.orderId, requestedTender(body, body.fulfilment), user.id);

    // Who rang it in. An order that appeared at the counter with no record of
    // who took it is the thing a cash-handling audit asks about first.
    await writeAudit({
      actorId: user.id,
      action: "order.staff_entry",
      targetType: "order",
      targetId: String(result.orderId ?? ""),
      next: { channel, orderNumber: result.orderNumber, totalCents: result.totalCents },
    });

    // The order is already committed. If the convenience read for automatic
    // printing ever fails, report the successful order and leave it printable
    // from Live orders instead of telling staff to submit (and charge) it again.
    const printOrder = await loadPrintOrder(result.orderId).catch((error) => {
      logFailure("orders.staff_ticket", error);
      return null;
    });
    return Response.json({ ...result, printOrder, birthdaySaved, paymentRecorded }, { status: result.duplicate ? 200 : 201 });
  } catch (error) {
    if (error instanceof OrderValidationError) {
      return Response.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof AuthError) return authErrorResponse(error);
    const reference = logFailure("orders.staff_entry", error);
    return Response.json({ error: "That order could not be created.", reference }, { status: 500 });
  }
}

/**
 * An order paid online whose edit made it dearer: notes the difference as
 * taken at the counter, so the ticket stops asking for it and the closeout
 * counts it. Never fails the request, for the reason `recordPaymentSafely`
 * does not.
 */
async function recordExtraCollected(orderId: string, tender: string | undefined, staffUserId: string): Promise<boolean> {
  if (tender !== "cash" && tender !== "card") return false;
  try {
    const order = await loadOrderCore(orderId);
    const cents = order ? onlineBalanceCents(order) : 0;
    if (!order || cents <= 0) return false;
    await getD1()
      .prepare(
        `INSERT INTO order_events (id, order_id, previous_status, next_status, actor_type, actor_id, note, created_at)
         VALUES (?, ?, ?, ?, 'staff', ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(), orderId, String(order.status), String(order.status), staffUserId,
        `${EDIT_COLLECTED_EVENT_PREFIX} · ${tender} · ${formatMoney(cents)}`, Date.now(),
      )
      .run();
    return true;
  } catch (error) {
    logFailure("orders.edit_collected", error);
    return false;
  }
}

/**
 * Changing an order that has already been placed. See `editOrder` for what can
 * be edited and why the order keeps its number.
 *
 * Anyone who can see Live orders and order history may change an order (the
 * owner's choice, December 2026); ringing a new one in is still its own
 * permission.
 *
 * Someone without `view_customer_contact` was shown the order with its phone
 * and email hidden, so whatever their till sends back for those two fields is
 * not an edit — it is the blank they were shown. The stored values are kept.
 */
export async function PUT(request: Request) {
  try {
    await ensureDatabase();
    const user = await requireStaff(request, "view_orders");
    const body = (await request.json()) as EditOrderRequest & TillPaymentField & {
      orderId?: string;
      /** Extra money taken for an order already paid online. The server decides the amount. */
      collected?: { tender?: string } | null;
    };
    const orderId = typeof body.orderId === "string" ? body.orderId : "";
    if (!orderId) return Response.json({ error: "Choose the order to change." }, { status: 400 });
    const canViewContact = user.role === "owner" || user.permissions.includes("view_customer_contact");
    if (!canViewContact) {
      const stored = await getD1()
        .prepare("SELECT customer_phone, customer_email FROM orders WHERE id = ?")
        .bind(orderId)
        .first<{ customer_phone: string | null; customer_email: string | null }>();
      body.customer = {
        ...body.customer,
        phone: stored?.customer_phone ?? "",
        email: stored?.customer_email ?? "",
      };
    }
    const result = await editOrder(orderId, body, { staffUserId: user.id });
    const paymentRecorded =
      (await recordPaymentSafely(orderId, requestedTender(body, body.fulfilment), user.id)) ||
      (await recordExtraCollected(orderId, body.collected?.tender, user.id));
    await writeAudit({
      actorId: user.id,
      action: "order.staff_edit",
      targetType: "order",
      targetId: orderId,
      previous: { totalCents: result.previousTotalCents },
      next: { orderNumber: result.orderNumber, totalCents: result.totalCents },
    });
    const printOrder = await loadPrintOrder(orderId).catch((error) => {
      logFailure("orders.staff_edit_ticket", error);
      return null;
    });
    return Response.json({
      ...result,
      printOrder: printOrder ? { ...printOrder, edited_at: Date.now() } : null,
      paymentRecorded,
    });
  } catch (error) {
    if (error instanceof OrderValidationError) {
      return Response.json({ error: error.message, code: error.code }, { status: error.status });
    }
    if (error instanceof AuthError) return authErrorResponse(error);
    const reference = logFailure("orders.staff_edit", error);
    return Response.json({ error: "That order could not be changed.", reference }, { status: 500 });
  }
}
