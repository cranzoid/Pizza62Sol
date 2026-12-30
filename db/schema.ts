/**
 * Authoritative schema. `drizzle-kit generate` turns this into the SQL applied by
 * the migration job, so this file — not a hand-written DDL string — is the single
 * source of truth (H-13, which previously required keeping two definitions in
 * manual parity).
 *
 * Two deliberate type choices keep the application code untouched by the port:
 * timestamps are `bigint` epoch-milliseconds rather than `timestamp`, and
 * booleans are `integer` 0/1 rather than `boolean`. Both preserve the contract
 * the 169 raw SQL statements already assume.
 */
import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
};

/**
 * H-14: the closed vocabularies, as database constraints rather than convention.
 *
 * The audit found IDs copied between tables with no foreign keys and no check
 * constraints, so an orphaned order item or an order sitting in a status no code
 * path can move it out of were both storable. Foreign keys are declared below on
 * every ownership edge; these lists are the other half.
 *
 * The delete rules encode who owns what. Rows that only exist as part of an order
 * (`order_items`, `payments`, `order_events`, `feedback_responses`) cascade with
 * it. Catalog rows an order *refers* to (`products`, `categories`) restrict, so a
 * product that has ever been sold cannot be deleted out from under its history —
 * the admin UI deactivates rather than deletes, so this blocks only mistakes.
 * Payroll evidence (`time_clock_events`, `timesheet_approvals`) also restricts,
 * because an employee record disappearing must not take hours worked with it.
 */
export const ORDER_STATUSES = [
  "awaiting_payment",
  "received",
  "preparing",
  "ready_for_pickup",
  "out_for_delivery",
  "completed",
  "cancelled",
] as const;

/**
 * `orders.payment_status`, which is deliberately NOT the same vocabulary as
 * `orders.status` or `payments.status`.
 *
 * The trap: an online order's *order* status is `awaiting_payment` while its
 * *payment* status is `awaiting_checkout`. They look interchangeable and are
 * not. Likewise `declined` belongs to `payments.status` only — a declined
 * Clover event leaves the order payable (the customer may retry on the same
 * session), so nothing writes `declined` here.
 *
 * Every value below has a writer: `awaiting_checkout`/`pending_at_store` at
 * creation, `paid` from the Clover webhook, `failed` when no session could be
 * created, `expired` from the reaper, `cancelled` from a staff cancel, and the
 * two refund states from the recorded-refund path.
 */
export const ORDER_PAYMENT_STATUSES = [
  "awaiting_checkout",
  "pending_at_store",
  "paid",
  "failed",
  "expired",
  "cancelled",
  "refunded",
  "partially_refunded",
] as const;

export const PAYMENT_STATUSES = [
  "pending",
  "captured",
  "declined",
  "failed",
  "expired",
  "refunded",
  "partially_refunded",
] as const;

/**
 * Where the order came from. `online` is the customer web app; `phone` and
 * `walk_in` are staff-entered at the counter; `ai_phone` is a phone call taken
 * by the automated receptionist, kept apart from `phone` so a staff-taken call
 * and an AI-taken one are never counted, alerted or ticketed as the same thing.
 * Every order carries one so the owner can answer "how many were in store"
 * without reconciling two systems. Only a trusted server context can set it —
 * see lib/order-policy.ts.
 */
export const ORDER_CHANNELS = ["online", "phone", "walk_in", "ai_phone"] as const;

/** The outbox vocabulary the dispatcher, the reaper and the webhook all share. */
export const OUTBOX_STATUSES = [
  "waiting_payment",
  "waiting_completion",
  "pending",
  "retrying",
  "pending_provider_setup",
  "sending",
  "sent",
  "failed",
  "cancelled",
] as const;

/** H-11b: matched by `applyPromotions`; anything else would never apply. */
export const PROMOTION_TYPES = ["percentage", "fixed", "free_delivery"] as const;

/**
 * Gift cards. `voided` is the only way a card stops being spendable — there is
 * deliberately no `expired`, because under Ontario's Consumer Protection Act a
 * purchased single-merchant gift card cannot expire at all. See `giftCards`.
 */
export const GIFT_CARD_STATUSES = ["active", "voided"] as const;

/** How a card came to exist. Only `staff_issue` may ever carry an expiry. */
export const GIFT_CARD_ORIGINS = ["purchase", "staff_issue"] as const;

/**
 * The money-movement vocabulary of `gift_card_transactions`.
 *
 * `hold` reserves money against an order that has not been paid for yet;
 * exactly one of `capture` (the payment cleared) or `release` (it did not) must
 * follow it, or the customer has lost the balance permanently.
 */
export const GIFT_CARD_TRANSACTION_TYPES = [
  "issue",
  "hold",
  "capture",
  "release",
  "adjust",
  "void",
] as const;

/** The sale of a gift card, which is not an order and has its own lifecycle. */
export const GIFT_CARD_PURCHASE_STATUSES = [
  "awaiting_payment",
  "paid",
  "cancelled",
  "failed",
] as const;

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`${column} IN (${values.map((value) => `'${value}'`).join(", ")})`);

/** Every 0/1 integer boolean in this schema; never a real `boolean` (see header). */
const isFlag = (column: string) => sql.raw(`${column} IN (0, 1)`);

const nonNegative = (...columns: string[]) =>
  sql.raw(columns.map((column) => `${column} >= 0`).join(" AND "));

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
  version: integer("version").notNull().default(1),
  updatedBy: text("updated_by"),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const categories = pgTable(
  "categories",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description"),
    active: integer("active").notNull().default(1),
    displayOrder: integer("display_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [uniqueIndex("categories_slug_uq").on(table.slug)],
);

export const products = pgTable(
  "products",
  {
    id: text("id").primaryKey(),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id, { onDelete: "restrict", onUpdate: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    productType: text("product_type").notNull(),
    imageUrl: text("image_url"),
    basePriceCents: integer("base_price_cents").notNull().default(0),
    taxable: integer("taxable").notNull().default(1),
    pickupEligible: integer("pickup_eligible").notNull().default(1),
    deliveryEligible: integer("delivery_eligible").notNull().default(1),
    halalCapable: integer("halal_capable").notNull().default(0),
    promotionEligible: integer("promotion_eligible").notNull().default(1),
    active: integer("active").notNull().default(1),
    soldOut: integer("sold_out").notNull().default(0),
    setupRequired: integer("setup_required").notNull().default(0),
    kitchenLabel: text("kitchen_label"),
    configurationJson: text("configuration_json").notNull().default("{}"),
    displayOrder: integer("display_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("products_slug_uq").on(table.slug),
    index("products_category_idx").on(table.categoryId),
    index("products_active_idx").on(table.active, table.soldOut),
    check("products_price_nonneg", nonNegative("base_price_cents")),
    check(
      "products_flags",
      sql`${isFlag("taxable")} AND ${isFlag("pickup_eligible")} AND ${isFlag("delivery_eligible")}
          AND ${isFlag("halal_capable")} AND ${isFlag("promotion_eligible")} AND ${isFlag("active")}
          AND ${isFlag("sold_out")} AND ${isFlag("setup_required")}`,
    ),
  ],
);

export const productVariations = pgTable(
  "product_variations",
  {
    id: text("id").primaryKey(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade", onUpdate: "cascade" }),
    name: text("name").notNull(),
    basePriceCents: integer("base_price_cents").notNull(),
    extraToppingPriceCents: integer("extra_topping_price_cents").notNull().default(0),
    includedToppingUnitsBps: integer("included_topping_units_bps").notNull().default(0),
    active: integer("active").notNull().default(1),
    displayOrder: integer("display_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    index("product_variations_product_idx").on(table.productId),
    check(
      "product_variations_price_nonneg",
      nonNegative("base_price_cents", "extra_topping_price_cents", "included_topping_units_bps"),
    ),
    check("product_variations_flags", isFlag("active")),
  ],
);

export const toppings = pgTable(
  "toppings",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    kitchenLabel: text("kitchen_label").notNull(),
    isMeat: integer("is_meat").notNull().default(0),
    hasHalalVersion: integer("has_halal_version").notNull().default(0),
    halalDisplayName: text("halal_display_name"),
    halalAvailable: integer("halal_available").notNull().default(0),
    halalCostCents: integer("halal_cost_cents").notNull().default(0),
    active: integer("active").notNull().default(1),
    displayOrder: integer("display_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    index("toppings_active_idx").on(table.active),
    check("toppings_cost_nonneg", nonNegative("halal_cost_cents")),
    check(
      "toppings_flags",
      sql`${isFlag("is_meat")} AND ${isFlag("has_halal_version")} AND ${isFlag("halal_available")} AND ${isFlag("active")}`,
    ),
  ],
);

export const promotions = pgTable(
  "promotions",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    code: text("code"),
    type: text("type").notNull(),
    amount: integer("amount").notNull().default(0),
    priority: integer("priority").notNull().default(0),
    combinable: integer("combinable").notNull().default(1),
    exclusive: integer("exclusive").notNull().default(0),
    stackGroup: text("stack_group"),
    active: integer("active").notNull().default(0),
    startsAt: bigint("starts_at", { mode: "number" }),
    endsAt: bigint("ends_at", { mode: "number" }),
    // Eligibility the owner can set without a developer. `minSubtotalCents` is
    // measured against the pre-discount menu subtotal; `fulfilment` restricts an
    // offer to pickup or delivery ("any" means both).
    minSubtotalCents: integer("min_subtotal_cents").notNull().default(0),
    fulfilment: text("fulfilment").notNull().default("any"),
    // Null means unlimited. `usageCount` is incremented in the same transaction
    // that creates the order, so the limit cannot be raced past.
    usageLimit: integer("usage_limit"),
    perCustomerLimit: integer("per_customer_limit"),
    usageCount: integer("usage_count").notNull().default(0),
    ruleJson: text("rule_json").notNull().default("{}"),
    displayOrder: integer("display_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("promotions_code_uq").on(table.code),
    check("promotions_type", inList("type", PROMOTION_TYPES)),
    check("promotions_fulfilment", inList("fulfilment", ["any", "pickup", "delivery"])),
    check("promotions_amount_nonneg", nonNegative("amount", "min_subtotal_cents", "usage_count")),
    check("promotions_limits", sql`(usage_limit IS NULL OR usage_limit > 0) AND (per_customer_limit IS NULL OR per_customer_limit > 0)`),
    check("promotions_window", sql`starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at`),
    check("promotions_flags", sql`${isFlag("combinable")} AND ${isFlag("exclusive")} AND ${isFlag("active")}`),
  ],
);

export const staffUsers = pgTable(
  "staff_users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    role: text("role").notNull(),
    passwordHash: text("password_hash").notNull(),
    passwordSalt: text("password_salt").notNull(),
    passwordIterations: integer("password_iterations").notNull(),
    permissionsJson: text("permissions_json").notNull().default("[]"),
    active: integer("active").notNull().default(1),
    lastLoginAt: bigint("last_login_at", { mode: "number" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("staff_users_email_uq").on(table.email),
    check("staff_users_role", inList("role", ["owner", "manager", "employee"])),
    check("staff_users_flags", isFlag("active")),
    check("staff_users_iterations", sql`password_iterations > 0`),
  ],
);

export const staffSessions = pgTable(
  "staff_sessions",
  {
    id: text("id").primaryKey(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "cascade", onUpdate: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    revokedAt: bigint("revoked_at", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("staff_sessions_token_hash_uq").on(table.tokenHash),
    index("staff_sessions_user_idx").on(table.staffUserId),
  ],
);

export const customers = pgTable(
  "customers",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    phone: text("phone").notNull(),
    passwordHash: text("password_hash"),
    active: integer("active").notNull().default(1),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("customers_email_uq").on(table.email),
    check("customers_flags", isFlag("active")),
  ],
);

export const orderSequences = pgTable("order_sequences", {
  key: text("key").primaryKey(),
  currentNumber: integer("current_number").notNull(),
});

/**
 * The sale of a gift card — deliberately not an order.
 *
 * `orders` carries a NOT NULL `fulfilment` constrained to pickup or delivery, a
 * check that a delivery has an address, a `P62-` number, a place on the kitchen
 * board, a PassPRNT ticket, a phone call to the restaurant and an automatic
 * feedback request. Every one of those is wrong for a gift card, and suppressing
 * them all is more code and more risk than this small parallel table.
 *
 * What it does share is the payment contract: a Clover session id in
 * `provider_reference` (Clover has no metadata passthrough, so that column is
 * the only link back from a webhook) and an idempotency key scoped the same way
 * payments are.
 */
export const giftCardPurchases = pgTable(
  "gift_card_purchases",
  {
    id: text("id").primaryKey(),
    /** `GC-1001`, from the `gift_card` key in `order_sequences`. */
    reference: text("reference").notNull(),
    amountCents: integer("amount_cents").notNull(),
    buyerName: text("buyer_name").notNull(),
    buyerEmail: text("buyer_email").notNull(),
    recipientName: text("recipient_name").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    message: text("message"),
    status: text("status").notNull(),
    provider: text("provider").notNull(),
    providerReference: text("provider_reference"),
    idempotencyKey: text("idempotency_key").notNull(),
    failureReason: text("failure_reason"),
    /** Which ad, if any, sold this card. Same shape as `orders`. */
    attributionJson: text("attribution_json"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("gift_card_purchases_reference_uq").on(table.reference),
    // The same reasoning as `payments_idempotency_uq`, and for the same reason:
    // when a checkout session cannot be created the purchase is marked failed
    // and the key has to be released so the buyer can retry, while the row
    // stays behind for reconciliation. Under an unconditional unique index that
    // leftover row makes every retry collide and locks the buyer out for good.
    uniqueIndex("gift_card_purchases_idempotency_uq")
      .on(table.idempotencyKey)
      .where(sql`${table.status} <> 'failed'`),
    index("gift_card_purchases_provider_ref_idx").on(table.providerReference),
    index("gift_card_purchases_created_idx").on(table.createdAt),
    check("gift_card_purchases_status", inList("status", GIFT_CARD_PURCHASE_STATUSES)),
    check("gift_card_purchases_amount_positive", sql`amount_cents > 0`),
  ],
);

/**
 * One row per card.
 *
 * **The code is stored only as a SHA-256 hash**, exactly like the tracking and
 * feedback tokens above, and for a stronger reason: a gift card code *is* money,
 * so a database dump must not contain a single spendable one. `code_suffix`
 * holds the last four characters in clear so staff can find a card the customer
 * is reading out and so an email can say "the card ending 7Q4K" — the same
 * trade `integration_secrets.hint` makes.
 *
 * The consequence is that a lost code cannot be re-sent, because nothing here
 * can reconstruct it. Staff void the card and reissue the remaining balance as a
 * new one, which is better practice anyway: the lost code dies with it.
 *
 * **`expires_at` is NULL for anything anyone paid for**, enforced by
 * `gift_cards_purchase_never_expires` rather than left to application code.
 * Ontario's Consumer Protection Act forbids an expiry date and dormancy fees on
 * a single-merchant gift card; a promotional card given away free may expire,
 * which is the only reason the column exists at all. There is no fee logic
 * anywhere in this schema, deliberately.
 */
export const giftCards = pgTable(
  "gift_cards",
  {
    id: text("id").primaryKey(),
    codeHash: text("code_hash").notNull(),
    /** Last four characters, in clear, for staff lookup. Never enough to spend. */
    codeSuffix: text("code_suffix").notNull(),
    initialCents: integer("initial_cents").notNull(),
    /**
     * What is left to spend, with any in-flight hold already deducted.
     *
     * A hold subtracts here and a release adds back, so "available" needs no
     * second column and no join: the one number is the truth, and the
     * `gift_cards_balance_nonneg` check below is what makes two simultaneous
     * orders against the last dollar impossible rather than merely unlikely.
     */
    balanceCents: integer("balance_cents").notNull(),
    currency: text("currency").notNull().default("CAD"),
    status: text("status").notNull().default("active"),
    origin: text("origin").notNull(),
    purchaseId: text("purchase_id").references(() => giftCardPurchases.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    recipientName: text("recipient_name").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    senderName: text("sender_name").notNull(),
    message: text("message"),
    expiresAt: bigint("expires_at", { mode: "number" }),
    issuedAt: bigint("issued_at", { mode: "number" }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("gift_cards_code_hash_uq").on(table.codeHash),
    // Staff search by what the customer can read off their phone.
    index("gift_cards_suffix_idx").on(table.codeSuffix),
    index("gift_cards_recipient_idx").on(table.recipientEmail),
    // The outstanding-liability total scans this.
    index("gift_cards_status_idx").on(table.status),
    check("gift_cards_status", inList("status", GIFT_CARD_STATUSES)),
    check("gift_cards_origin", inList("origin", GIFT_CARD_ORIGINS)),
    check("gift_cards_initial_positive", sql`initial_cents > 0`),
    // Load-bearing, not bookkeeping. `holdGiftCard` decrements unconditionally
    // and lets this constraint abort the transaction when two orders race for
    // the same last dollar — which is why the hold, the order and every row
    // beside them either all commit or none do.
    check("gift_cards_balance_nonneg", nonNegative("balance_cents")),
    check("gift_cards_purchase_never_expires", sql`origin <> 'purchase' OR expires_at IS NULL`),
  ],
);

export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(),
    orderNumber: text("order_number").notNull(),
    trackingTokenHash: text("tracking_token_hash").notNull(),
    feedbackTokenHash: text("feedback_token_hash").notNull(),
    customerId: text("customer_id").references(() => customers.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    customerName: text("customer_name").notNull(),
    customerPhone: text("customer_phone").notNull(),
    customerEmail: text("customer_email").notNull(),
    fulfilment: text("fulfilment").notNull(),
    // Where the order was taken. Defaulted rather than required so every existing
    // row — all of which came through the website — backfills correctly.
    channel: text("channel").notNull().default("online"),
    status: text("status").notNull(),
    paymentStatus: text("payment_status").notNull(),
    paymentMethod: text("payment_method").notNull(),
    scheduleType: text("schedule_type").notNull(),
    scheduledFor: bigint("scheduled_for", { mode: "number" }),
    estimatedFor: bigint("estimated_for", { mode: "number" }).notNull(),
    addressJson: text("address_json"),
    instructions: text("instructions"),
    // Which ad, campaign or referrer this order came from. JSON rather than
    // columns because the shape is a marketing vocabulary, not a business rule:
    // it grows a `ttclid` when a new platform is tried and the database should
    // not need a migration for that. Nullable, because a walk-in order taken at
    // the counter has no campaign and never will. See lib/attribution.ts.
    attributionJson: text("attribution_json"),
    pricingJson: text("pricing_json").notNull(),
    subtotalCents: integer("subtotal_cents").notNull(),
    discountCents: integer("discount_cents").notNull(),
    taxCents: integer("tax_cents").notNull(),
    deliveryFeeCents: integer("delivery_fee_cents").notNull(),
    tipCents: integer("tip_cents").notNull(),
    totalCents: integer("total_cents").notNull(),
    /**
     * A gift card is a tender, not a discount: it pays a bill rather than
     * reducing one.
     *
     * That distinction is the whole reason these two columns exist here instead
     * of the redemption being folded into `discount_cents`. HST is charged in
     * full on the food — a gift card sale is not a taxable supply, the tax is
     * collected when the card is *spent* — so `total_cents` is untouched by a
     * redemption and `subtotal_cents`, `tax_cents` and `tip_cents` keep meaning
     * exactly what they meant before gift cards existed.
     *
     * What the customer's card is actually charged is
     * `total_cents - gift_card_applied_cents`, and that is what the `payments`
     * row records — which is what keeps the existing refund ceiling honest:
     * you can only refund to a card what went onto it.
     */
    giftCardAppliedCents: integer("gift_card_applied_cents").notNull().default(0),
    /**
     * Which card paid. Null on every order that used none, which is almost all
     * of them, and on every order placed before gift cards existed.
     */
    giftCardId: text("gift_card_id").references(() => giftCards.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    acknowledgedAt: bigint("acknowledged_at", { mode: "number" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("orders_number_uq").on(table.orderNumber),
    uniqueIndex("orders_tracking_token_hash_uq").on(table.trackingTokenHash),
    index("orders_status_idx").on(table.status, table.createdAt),
    index("orders_customer_idx").on(table.customerId),
    // History is read by created_at almost every time it is read at all — the
    // owner's date-range filter and the CSV export both scan on it.
    index("orders_created_idx").on(table.createdAt),
    index("orders_channel_idx").on(table.channel, table.createdAt),
    check("orders_status", inList("status", ORDER_STATUSES)),
    check("orders_payment_status", inList("payment_status", ORDER_PAYMENT_STATUSES)),
    check("orders_payment_method", inList("payment_method", ["online", "pay_at_store"])),
    check("orders_fulfilment", inList("fulfilment", ["pickup", "delivery"])),
    check("orders_channel", inList("channel", ORDER_CHANNELS)),
    check("orders_schedule_type", inList("schedule_type", ["asap", "scheduled"])),
    check(
      "orders_money_nonneg",
      nonNegative(
        "subtotal_cents",
        "discount_cents",
        "tax_cents",
        "delivery_fee_cents",
        "tip_cents",
        "total_cents",
        "gift_card_applied_cents",
      ),
    ),
    // A card cannot pay more than the bill, and money taken off a bill has to
    // name the card it came from — otherwise the ledger and the order disagree
    // about who is owed what, with no way to tell which is right.
    check(
      "orders_gift_card_consistent",
      sql`gift_card_applied_cents <= total_cents
          AND (gift_card_applied_cents = 0 OR gift_card_id IS NOT NULL)`,
    ),
    // A scheduled order with no time is unfulfillable and an ASAP order with one
    // is a contradiction the kitchen board would render wrong.
    check(
      "orders_schedule_consistent",
      sql`(schedule_type = 'scheduled' AND scheduled_for IS NOT NULL) OR (schedule_type = 'asap' AND scheduled_for IS NULL)`,
    ),
    // A delivery with no address cannot be delivered.
    check("orders_delivery_has_address", sql`fulfilment <> 'delivery' OR address_json IS NOT NULL`),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade", onUpdate: "cascade" }),
    // Restrict, not cascade: deleting a product must not silently rewrite what a
    // customer was billed for. The admin UI deactivates instead of deleting.
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "restrict", onUpdate: "cascade" }),
    productName: text("product_name").notNull(),
    variationName: text("variation_name"),
    quantity: integer("quantity").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    lineTotalCents: integer("line_total_cents").notNull(),
    taxable: integer("taxable").notNull(),
    snapshotJson: text("snapshot_json").notNull(),
    instructions: text("instructions"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("order_items_order_idx").on(table.orderId),
    check("order_items_quantity", sql`quantity > 0`),
    check("order_items_money_nonneg", nonNegative("unit_price_cents", "line_total_cents")),
    check("order_items_flags", isFlag("taxable")),
  ],
);

export const payments = pgTable(
  "payments",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade", onUpdate: "cascade" }),
    provider: text("provider").notNull(),
    providerReference: text("provider_reference"),
    method: text("method").notNull(),
    status: text("status").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    failureReason: text("failure_reason"),
    ...timestamps,
  },
  (table) => [
    // H-17b: scoped to live payments rather than all of them. When a checkout
    // session cannot be created the order is cancelled and the idempotency key
    // released so the customer can retry — but the payments row stays behind for
    // reconciliation, still holding that key. Under an unconditional unique
    // index that leftover row makes every retry collide, so the customer is
    // locked out of their own order permanently. Excluding failed payments frees
    // the key without discarding the audit trail.
    uniqueIndex("payments_idempotency_uq")
      .on(table.idempotencyKey)
      .where(sql`${table.status} <> 'failed'`),
    index("payments_order_idx").on(table.orderId),
    check("payments_status", inList("status", PAYMENT_STATUSES)),
    check("payments_method", inList("method", ["online", "pay_at_store"])),
    check("payments_amount_nonneg", nonNegative("amount_cents")),
  ],
);

/**
 * Every movement of gift card money, in order.
 *
 * The ledger is the audit trail, not the reporting source — "what did gift
 * cards pay for this month" is answered from `orders.gift_card_applied_cents`,
 * which is the committed fact. What this answers is the question a customer
 * standing at the counter asks: *where did my balance go*.
 *
 * `amount_cents` is the signed change to `gift_cards.balance_cents`, which is
 * why a `capture` row is zero: the hold already took the money, and capture only
 * records that the hold became permanent. A card with a hold and no matching
 * capture or release is money the customer has lost, so that pairing is the
 * thing to look for when something has gone wrong.
 */
export const giftCardTransactions = pgTable(
  "gift_card_transactions",
  {
    id: text("id").primaryKey(),
    giftCardId: text("gift_card_id")
      .notNull()
      .references(() => giftCards.id, { onDelete: "cascade", onUpdate: "cascade" }),
    type: text("type").notNull(),
    /** Signed delta to the card's balance. Zero for `capture` — see above. */
    amountCents: integer("amount_cents").notNull(),
    balanceAfterCents: integer("balance_after_cents").notNull(),
    // Restrict, like `refunds.payment_id`: money that moved against an order
    // must not be able to lose the order it moved against.
    orderId: text("order_id").references(() => orders.id, {
      onDelete: "restrict",
      onUpdate: "cascade",
    }),
    actorType: text("actor_type").notNull(),
    /** A staff id only when `actor_type` is 'staff'; null otherwise. */
    actorId: text("actor_id"),
    note: text("note"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("gift_card_tx_card_idx").on(table.giftCardId, table.createdAt),
    // How `applyPaymentApproved` and the reaper find the hold to resolve.
    index("gift_card_tx_order_idx").on(table.orderId),
    check("gift_card_tx_type", inList("type", GIFT_CARD_TRANSACTION_TYPES)),
    check("gift_card_tx_actor", inList("actor_type", ["customer", "staff", "system"])),
    check("gift_card_tx_balance_nonneg", nonNegative("balance_after_cents")),
  ],
);

export const refunds = pgTable(
  "refunds",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade", onUpdate: "cascade" }),
    // Restrict: a refund with no payment behind it is unreconcilable.
    paymentId: text("payment_id")
      .notNull()
      .references(() => payments.id, { onDelete: "restrict", onUpdate: "cascade" }),
    amountCents: integer("amount_cents").notNull(),
    reason: text("reason").notNull(),
    internalNote: text("internal_note"),
    customerNote: text("customer_note"),
    providerReference: text("provider_reference"),
    status: text("status").notNull(),
    actorId: text("actor_id").notNull(),
    ...timestamps,
  },
  (table) => [
    index("refunds_order_idx").on(table.orderId),
    check("refunds_amount_positive", sql`amount_cents > 0`),
    // `recorded` is the only status this system can reach on its own: the money
    // moves in the Clover dashboard and is entered here afterwards. `voided`
    // exists so a mis-keyed entry can be retracted without deleting the trail.
    check("refunds_status", inList("status", ["recorded", "voided"])),
  ],
);

export const orderEvents = pgTable(
  "order_events",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade", onUpdate: "cascade" }),
    previousStatus: text("previous_status"),
    nextStatus: text("next_status").notNull(),
    actorType: text("actor_type").notNull(),
    // No foreign key: `actor_id` is a staff id only when `actor_type` is 'staff'.
    // For 'system', 'clover' and 'restaurant' it is null, and for a customer
    // cancellation it identifies the token holder, not a row in staff_users.
    actorId: text("actor_id"),
    note: text("note"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("order_events_order_idx").on(table.orderId),
    check("order_events_next_status", inList("next_status", ORDER_STATUSES)),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    previousJson: text("previous_json"),
    nextJson: text("next_json"),
    reason: text("reason"),
    requestId: text("request_id"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [index("audit_created_idx").on(table.createdAt)],
);

export const timeClockEvents = pgTable(
  "time_clock_events",
  {
    id: text("id").primaryKey(),
    // Restrict: hours worked are payroll evidence. Removing an employee must not
    // remove the record of what they are owed.
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "restrict", onUpdate: "cascade" }),
    sessionId: text("session_id").notNull(),
    action: text("action").notNull(),
    occurredAt: bigint("occurred_at", { mode: "number" }).notNull(),
    source: text("source").notNull(),
    correctionOf: text("correction_of"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("clock_user_time_idx").on(table.staffUserId, table.occurredAt),
    uniqueIndex("clock_event_exact_uq").on(table.staffUserId, table.action, table.occurredAt),
    check("clock_events_action", inList("action", ["clock_in", "clock_out", "break_start", "break_end"])),
    check("clock_events_source", inList("source", ["self_service", "kiosk", "manager"])),
  ],
);

/**
 * What somebody said about the till as they started or finished work: the cash
 * they counted, and a comment for the owner. Kept beside the punches rather than
 * on them because hours are payroll evidence and this is not. `session_id` is
 * null when no shift could be recorded, which must not lose what was typed.
 */
export const shiftNotes = pgTable(
  "shift_notes",
  {
    id: text("id").primaryKey(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "restrict", onUpdate: "cascade" }),
    sessionId: text("session_id"),
    event: text("event").notNull(),
    cashCents: integer("cash_cents"),
    comment: text("comment"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("shift_notes_created_idx").on(table.createdAt),
    check("shift_notes_event", inList("event", ["sign_in", "sign_out"])),
    check("shift_notes_cash_nonneg", sql`cash_cents IS NULL OR cash_cents >= 0`),
    check("shift_notes_not_empty", sql`cash_cents IS NOT NULL OR comment IS NOT NULL`),
  ],
);

export const correctionRequests = pgTable(
  "correction_requests",
  {
    id: text("id").primaryKey(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "cascade", onUpdate: "cascade" }),
    eventId: text("event_id")
      .notNull()
      .references(() => timeClockEvents.id, { onDelete: "cascade", onUpdate: "cascade" }),
    requestedTime: bigint("requested_time", { mode: "number" }).notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull(),
    reviewerId: text("reviewer_id").references(() => staffUsers.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    reviewerNote: text("reviewer_note"),
    ...timestamps,
  },
  (table) => [
    index("correction_status_idx").on(table.status, table.createdAt),
    // 'declined', not 'rejected' — the value the manager route actually writes.
    check("correction_status", inList("status", ["pending", "approved", "declined"])),
  ],
);

export const timeOffRequests = pgTable(
  "time_off_requests",
  {
    id: text("id").primaryKey(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "cascade", onUpdate: "cascade" }),
    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
    partialDay: integer("partial_day").notNull().default(0),
    note: text("note"),
    status: text("status").notNull(),
    reviewerId: text("reviewer_id").references(() => staffUsers.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    reviewerNote: text("reviewer_note"),
    ...timestamps,
  },
  (table) => [
    index("time_off_status_idx").on(table.status, table.createdAt),
    check("time_off_status", inList("status", ["pending", "approved", "declined"])),
    check("time_off_window", sql`ends_at >= starts_at`),
    check("time_off_flags", isFlag("partial_day")),
  ],
);

export const feedbackQuestions = pgTable("feedback_questions", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  type: text("type").notNull(),
  ratingScale: integer("rating_scale"),
  required: integer("required").notNull().default(0),
  conditionJson: text("condition_json").notNull().default("{}"),
  active: integer("active").notNull().default(1),
  displayOrder: integer("display_order").notNull().default(0),
  ...timestamps,
});

export const feedbackResponses = pgTable(
  "feedback_responses",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade", onUpdate: "cascade" }),
    overallRating: integer("overall_rating").notNull(),
    answersJson: text("answers_json").notNull(),
    writtenFeedback: text("written_feedback"),
    reviewedAt: bigint("reviewed_at", { mode: "number" }),
    internalNote: text("internal_note"),
    /**
     * What the restaurant wrote back, and when it left.
     *
     * The mail itself lives in the outbox only until it is delivered — the
     * dispatcher scrubs a sent payload — so this column is the durable record of
     * what the customer was told. Kept here rather than in a replies table
     * because there is no inbound channel: a reply goes out, and anything the
     * customer says back arrives in the restaurant's own inbox, not here.
     *
     * `replied_by` is the staff id as text, with no foreign key. A member of
     * staff who leaves must not take the record of what they promised a customer
     * with them.
     */
    replyMessage: text("reply_message"),
    repliedAt: bigint("replied_at", { mode: "number" }),
    repliedBy: text("replied_by"),
    submittedAt: bigint("submitted_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("feedback_order_uq").on(table.orderId),
    check("feedback_rating_range", sql`overall_rating BETWEEN 1 AND 5`),
  ],
);

export const notificationOutbox = pgTable(
  "notification_outbox",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    recipient: text("recipient"),
    payloadJson: text("payload_json").notNull(),
    status: text("status").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    scheduledFor: bigint("scheduled_for", { mode: "number" }).notNull(),
    sentAt: bigint("sent_at", { mode: "number" }),
    lastError: text("last_error"),
    providerReference: text("provider_reference"),
    deliveryStatus: text("delivery_status"),
    deliveryError: text("delivery_error"),
    ...timestamps,
  },
  (table) => [
    index("outbox_status_idx").on(table.status, table.scheduledFor),
    index("outbox_giveaway_history_idx").on(table.kind, sql`(payload_json::jsonb->>'campaign')`, sql`(payload_json::jsonb->>'nudge')`),
    check("outbox_status", inList("status", OUTBOX_STATUSES)),
    check("outbox_attempts_nonneg", nonNegative("attempt_count")),
  ],
);

export const idempotencyKeys = pgTable("idempotency_keys", {
  keyHash: text("key_hash").primaryKey(),
  scope: text("scope").notNull(),
  resourceId: text("resource_id"),
  status: text("status").notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

export const rateLimits = pgTable("rate_limits", {
  keyHash: text("key_hash").primaryKey(),
  windowStartedAt: bigint("window_started_at", { mode: "number" }).notNull(),
  attempts: integer("attempts").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const analyticsEvents = pgTable(
  "analytics_events",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id"),
    customerId: text("customer_id").references(() => customers.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    orderId: text("order_id").references(() => orders.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    eventName: text("event_name").notNull(),
    contextJson: text("context_json").notNull().default("{}"),
    occurredAt: bigint("occurred_at", { mode: "number" }).notNull(),
  },
  (table) => [index("analytics_event_time_idx").on(table.eventName, table.occurredAt)],
);

// C-06: single-row-per-employee clock state used as a compare-and-swap guard so
// concurrent transitions (e.g. two simultaneous clock-ins) cannot both succeed.
export const timeClockState = pgTable(
  "time_clock_state",
  {
    staffUserId: text("staff_user_id")
      .primaryKey()
      .references(() => staffUsers.id, { onDelete: "cascade", onUpdate: "cascade" }),
    state: text("state").notNull(),
    sessionId: text("session_id"),
    transitionId: text("transition_id"),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  () => [
    check("clock_state_value", inList("state", ["clocked_out", "working", "on_break"])),
    check("clock_state_session", sql`state = 'clocked_out' OR session_id IS NOT NULL`),
  ],
);

// Time clock: pay, kiosk PIN and the work-week rules that drive overtime. Kept
// separate from staff_users so payroll data is not loaded on every auth check.
export const staffProfiles = pgTable("staff_profiles", {
  staffUserId: text("staff_user_id")
    .primaryKey()
    .references(() => staffUsers.id, { onDelete: "cascade", onUpdate: "cascade" }),
  jobTitle: text("job_title"),
  employmentType: text("employment_type").notNull().default("hourly"),
  wageCents: integer("wage_cents").notNull().default(0),
  weeklyOvertimeMinutes: integer("weekly_overtime_minutes").notNull().default(2640),
  overtimeMultiplierBps: integer("overtime_multiplier_bps").notNull().default(15000),
  weekStartsOn: integer("week_starts_on").notNull().default(0),
  pinHash: text("pin_hash"),
  pinSalt: text("pin_salt"),
  pinIterations: integer("pin_iterations"),
  availabilityJson: text("availability_json").notNull().default("[]"),
  hiredAt: bigint("hired_at", { mode: "number" }),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

// A scheduled shift. `staff_user_id` is null for an open shift nobody is assigned
// to yet; `published` keeps a draft schedule invisible to the team until released.
export const shifts = pgTable(
  "shifts",
  {
    id: text("id").primaryKey(),
    // Null is an unassigned open shift, so `set null` is the natural delete rule:
    // an employee leaving turns their future shifts back into open ones.
    staffUserId: text("staff_user_id").references(() => staffUsers.id, {
      onDelete: "set null",
      onUpdate: "cascade",
    }),
    role: text("role"),
    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
    unpaidBreakMinutes: integer("unpaid_break_minutes").notNull().default(0),
    notes: text("notes"),
    published: integer("published").notNull().default(0),
    publishedAt: bigint("published_at", { mode: "number" }),
    createdBy: text("created_by").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("shifts_starts_at_idx").on(table.startsAt),
    index("shifts_staff_idx").on(table.staffUserId, table.startsAt),
    check("shifts_window", sql`ends_at > starts_at`),
    check("shifts_break_nonneg", nonNegative("unpaid_break_minutes")),
    check("shifts_flags", isFlag("published")),
  ],
);

// One row per employee per pay period once a manager signs the timesheet off.
export const timesheetApprovals = pgTable(
  "timesheet_approvals",
  {
    id: text("id").primaryKey(),
    // Restrict, like the clock events it summarises: a signed-off timesheet is
    // the record that someone was paid a specific amount for a specific period.
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id, { onDelete: "restrict", onUpdate: "cascade" }),
    periodStart: bigint("period_start", { mode: "number" }).notNull(),
    periodEnd: bigint("period_end", { mode: "number" }).notNull(),
    status: text("status").notNull().default("approved"),
    paidMs: integer("paid_ms").notNull().default(0),
    regularMs: integer("regular_ms").notNull().default(0),
    overtimeMs: integer("overtime_ms").notNull().default(0),
    grossPayCents: integer("gross_pay_cents").notNull().default(0),
    note: text("note"),
    approvedBy: text("approved_by").notNull(),
    approvedAt: bigint("approved_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("timesheet_approvals_period_idx").on(table.staffUserId, table.periodStart),
    check("timesheet_period", sql`period_end > period_start`),
    check("timesheet_amounts_nonneg", nonNegative("paid_ms", "regular_ms", "overtime_ms", "gross_pay_cents")),
  ],
);

/**
 * H-08: holidays, one-off closures, and "stop taking orders for the next hour".
 *
 * The only control that existed was an indefinite `ordering.paused` toggle,
 * which someone has to remember to turn back on — so the store either stayed
 * shut after the holiday or took orders during it. A closure is a window with an
 * end, which is the property that makes it safe to set and forget.
 *
 * Scope matters as much as the window: closing delivery when the driver is off
 * while the counter keeps selling is the common case, not the exception.
 * Enforcement lives in `createOrder` and in scheduled-time validation, so an
 * order can never be *promised* for a day the store is closed either.
 */
export const storeClosures = pgTable(
  "store_closures",
  {
    id: text("id").primaryKey(),
    // Epoch-ms window, resolved in the business time zone by the caller. A
    // whole-day holiday is midnight to midnight; a "back in an hour" pause is
    // now to now+1h. One shape covers both, so there is one code path.
    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
    scope: text("scope").notNull().default("both"),
    reason: text("reason").notNull(),
    // Shown to customers in place of the ordering form. Null falls back to a
    // generic message, so a closure is never blocked on wording.
    customerMessage: text("customer_message"),
    createdBy: text("created_by").notNull(),
    ...timestamps,
  },
  (table) => [
    index("store_closures_window_idx").on(table.startsAt, table.endsAt),
    check("store_closures_scope", inList("scope", ["both", "pickup", "delivery"])),
    check("store_closures_window", sql`ends_at > starts_at`),
  ],
);

/**
 * One row per order that earned a giveaway entry.
 *
 * **An entry is a fact about an order, not about a person.** Every qualifying
 * order gets its own number, so a customer who orders three times holds three
 * entries — which is what the receipts they are holding say, one number each.
 *
 * `entry_number` is allocated from `order_sequences` (key `giveaway:<id>`) in
 * the same transaction that inserts the row, which is what keeps the numbers
 * gapless and unique under concurrent orders: the sequence row's lock
 * serialises them. The unique index on `(giveaway_id, entry_number)` is the
 * backstop, not the mechanism.
 *
 * Whether an entry still counts is *not* stored here. It is read live from the
 * order — a cancelled or refunded order's entry drops out of the pool the
 * moment the order does — so there is no second status to fall out of step
 * with the first.
 *
 * The contact columns are a snapshot at entry time: the winner is reached on
 * the details they gave when they entered, even if a later order changes them.
 */
export const giveawayEntries = pgTable(
  "giveaway_entries",
  {
    id: text("id").primaryKey(),
    giveawayId: text("giveaway_id").notNull(),
    entryNumber: integer("entry_number").notNull(),
    // Cascade: an entry exists only as part of its order.
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade", onUpdate: "cascade" }),
    customerName: text("customer_name").notNull(),
    customerEmail: text("customer_email").notNull().default(""),
    customerPhone: text("customer_phone").notNull().default(""),
    /** Food before tax, after discounts — the figure the minimum is measured on. */
    qualifyingCents: integer("qualifying_cents").notNull(),
    /** Set when this entry was picked as a winner, and by whom. */
    pickedAt: bigint("picked_at", { mode: "number" }),
    pickedBy: text("picked_by"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("giveaway_entries_number_uq").on(table.giveawayId, table.entryNumber),
    uniqueIndex("giveaway_entries_order_uq").on(table.orderId),
    index("giveaway_entries_email_idx").on(table.customerEmail),
    check("giveaway_entries_number_positive", sql`entry_number > 0`),
    check("giveaway_entries_cents_nonneg", nonNegative("qualifying_cents")),
  ],
);

/**
 * People the restaurant knows about who are not (only) rows in `orders`.
 *
 * The customer directory is derived from order history, which is right for
 * "who has ordered" and cannot answer three things this table does:
 *
 * - **Customers from the old POS**, imported from its CSV export, who have
 *   never ordered through this system.
 * - **Birthdays**, month and day only, given at the counter. No year is ever
 *   stored: it is not needed for a birthday treat, and it is the part that
 *   makes a birthday personal data worth protecting.
 * - **Who has unsubscribed** from marketing email. Canada's anti-spam law
 *   (CASL) requires every promotional email to carry a working unsubscribe and
 *   the request to be honoured, so the opt-out has to outlive any one send.
 *
 * Keyed by email where there is one (unique, lower-cased) and otherwise by a
 * digits-only phone, the same identity rule the directory groups orders by.
 */
export const CUSTOMER_CONTACT_SOURCES = ["import", "till", "unsubscribe"] as const;

export const customerContacts = pgTable(
  "customer_contacts",
  {
    id: text("id").primaryKey(),
    email: text("email"),
    phone: text("phone"),
    name: text("name").notNull().default(""),
    birthMonth: integer("birth_month"),
    birthDay: integer("birth_day"),
    source: text("source").notNull(),
    notes: text("notes"),
    /** Last visit as the old POS reported it, for imported customers. */
    lastVisitAt: bigint("last_visit_at", { mode: "number" }),
    legacyJson: text("legacy_json"),
    marketingOptOutAt: bigint("marketing_opt_out_at", { mode: "number" }),
    /**
     * A reply of STOP to a marketing text, tracked separately from
     * `marketingOptOutAt`. The two channels have different unsubscribe
     * mechanisms (a link vs. a reply keyword) and a customer may reasonably
     * want texts but not email, or the other way round, so one opting out
     * does not silence the other. See `lib/marketing-consent.ts`.
     */
    smsOptOutAt: bigint("sms_opt_out_at", { mode: "number" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("customer_contacts_email_uq").on(table.email).where(sql`${table.email} IS NOT NULL`),
    index("customer_contacts_phone_idx").on(table.phone),
    check("customer_contacts_source", inList("source", CUSTOMER_CONTACT_SOURCES)),
    check("customer_contacts_identity", sql`email IS NOT NULL OR phone IS NOT NULL`),
    check(
      "customer_contacts_birthday",
      sql`(birth_month IS NULL AND birth_day IS NULL)
          OR (birth_month BETWEEN 1 AND 12 AND birth_day BETWEEN 1 AND 31)`,
    ),
  ],
);

/**
 * The record that a nudge went out: who pressed the button, when, and to how
 * many people. The individual emails are `giveaway_nudge` rows in
 * `notification_outbox`, which carry this row's id so progress can be counted.
 */
export const MARKETING_SEND_CHANNELS = ["email", "sms"] as const;

export const marketingSends = pgTable(
  "marketing_sends",
  {
    id: text("id").primaryKey(),
    campaign: text("campaign").notNull(),
    nudge: text("nudge").notNull(),
    /** Which outbox kind this send's rows live under — `giveaway_nudge` or `giveaway_nudge_sms`. */
    channel: text("channel").notNull().default("email"),
    recipientCount: integer("recipient_count").notNull(),
    skippedCount: integer("skipped_count").notNull().default(0),
    perDay: integer("per_day").notNull(),
    intervalMinutes: integer("interval_minutes"),
    audienceSource: text("audience_source").notNull().default("all"),
    sendMode: text("send_mode").notNull().default("new"),
    requestKey: text("request_key"),
    firstSendAt: bigint("first_send_at", { mode: "number" }),
    lastSendAt: bigint("last_send_at", { mode: "number" }),
    createdBy: text("created_by").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("marketing_sends_campaign_idx").on(table.campaign, table.createdAt),
    uniqueIndex("marketing_sends_request_uq").on(table.requestKey).where(sql`${table.requestKey} IS NOT NULL`),
    check("marketing_sends_channel", inList("channel", MARKETING_SEND_CHANNELS)),
    check("marketing_sends_counts_nonneg", nonNegative("recipient_count", "skipped_count")),
    check("marketing_sends_per_day_positive", sql`per_day > 0`),
  ],
);

/**
 * Third-party credentials the owner can set without a developer or an Azure login.
 *
 * The value is AES-256-GCM ciphertext under `SETTINGS_ENCRYPTION_KEY`, which
 * lives in Key Vault and is never in the database — so a database dump alone
 * does not yield a Clover token. Reads go through `lib/integration-secrets.ts`,
 * which checks here first and falls back to the environment, so a deployment
 * that sets everything in Key Vault keeps working untouched.
 *
 * `hint` is the last four characters in clear, stored deliberately: the admin
 * screen has to be able to show *which* key is configured without being able to
 * show the key, and recomputing that would mean decrypting on every page load.
 */
export const integrationSecrets = pgTable("integration_secrets", {
  key: text("key").primaryKey(),
  cipherText: text("cipher_text").notNull(),
  iv: text("iv").notNull(),
  authTag: text("auth_tag").notNull(),
  hint: text("hint").notNull().default(""),
  updatedBy: text("updated_by").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/**
 * AI receptionist (Phase 2B): one row per voice session — a phone call, or a
 * test session minted by server code.
 *
 * It is also the session's working order: the cart, the fulfilment, the
 * customer and the delivery address live here, in Postgres, so the language
 * model never holds transactional state and a slot swap mid-call loses nothing.
 * Nothing here is an order; `createOrder` makes the order and `order_id` points
 * at it.
 *
 * **One version for the whole draft.** Every change to anything an order is
 * built from — a line, the fulfilment, the customer, the address — increments
 * `cart_version` and clears the review and the confirmation. A confirmation
 * belongs to exactly one version; `place_order` requires
 * `reviewed_version = confirmed_version = cart_version`. The checks below make
 * the half-states impossible to store, not merely unlikely.
 *
 * **The session secret is stored only as a hash**, like order tracking tokens.
 * `call_sid` and `provider_conversation_id` are nullable because a test session
 * has neither, and unique when present.
 */
export const VOICE_CALL_PROVIDERS = ["elevenlabs", "simulator", "test"] as const;
export const VOICE_CALL_MODES = ["test", "internal", "pilot", "live"] as const;
export const VOICE_CALLER_ID_STATUSES = ["presented", "forwarded_as_store", "withheld", "unknown"] as const;
export const VOICE_CALL_STAGES = [
  "new",
  "fulfilment",
  "building",
  "address",
  "review",
  "confirmed",
  "placing",
  "placed",
  "closed",
] as const;

export const voiceCalls = pgTable(
  "voice_calls",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    mode: text("mode").notNull(),
    callSid: text("call_sid"),
    providerConversationId: text("provider_conversation_id"),
    sessionSecretHash: text("session_secret_hash").notNull(),
    calledNumber: text("called_number"),
    forwardedFrom: text("forwarded_from"),
    registrationState: text("registration_state"),
    twilioStatus: text("twilio_status"),
    twilioStatusSequence: integer("twilio_status_sequence"),
    callDurationSeconds: integer("call_duration_seconds"),
    postCallReceivedAt: bigint("post_call_received_at", { mode: "number" }),
    callerPhone: text("caller_phone"),
    callerIdStatus: text("caller_id_status").notNull().default("unknown"),
    stage: text("stage").notNull().default("new"),
    fulfilment: text("fulfilment"),
    customerName: text("customer_name"),
    customerPhone: text("customer_phone"),
    /** Where the callback number came from: `caller_id` (read back to the caller) or `spoken`. */
    customerPhoneSource: text("customer_phone_source"),
    deliveryAddressJson: text("delivery_address_json"),
    /** The last delivery decision for the stored address, with the version it was made at. */
    deliveryCheckJson: text("delivery_check_json"),
    cartJson: text("cart_json").notNull().default("[]"),
    cartVersion: integer("cart_version").notNull().default(0),
    nextLineNumber: integer("next_line_number").notNull().default(1),
    reviewedVersion: integer("reviewed_version"),
    reviewedAmountCents: integer("reviewed_amount_cents"),
    reviewedAt: bigint("reviewed_at", { mode: "number" }),
    confirmedVersion: integer("confirmed_version"),
    confirmedAt: bigint("confirmed_at", { mode: "number" }),
    confirmedAmountCents: integer("confirmed_amount_cents"),
    confirmationUtterance: text("confirmation_utterance"),
    placementStartedAt: bigint("placement_started_at", { mode: "number" }),
    orderId: text("order_id").references(() => orders.id, { onDelete: "set null", onUpdate: "cascade" }),
    placedAt: bigint("placed_at", { mode: "number" }),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    validationErrorCount: integer("validation_error_count").notNull().default(0),
    consecutiveFailureCount: integer("consecutive_failure_count").notNull().default(0),
    escalationReason: text("escalation_reason"),
    failureReason: text("failure_reason"),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("voice_calls_secret_hash_uq").on(table.sessionSecretHash),
    uniqueIndex("voice_calls_call_sid_uq").on(table.callSid).where(sql`${table.callSid} IS NOT NULL`),
    uniqueIndex("voice_calls_conversation_uq")
      .on(table.providerConversationId)
      .where(sql`${table.providerConversationId} IS NOT NULL`),
    // At most one session ever places a given order.
    uniqueIndex("voice_calls_order_uq").on(table.orderId).where(sql`${table.orderId} IS NOT NULL`),
    index("voice_calls_created_idx").on(table.createdAt),
    index("voice_calls_caller_idx").on(table.callerPhone, table.createdAt),
    check("voice_calls_provider", inList("provider", VOICE_CALL_PROVIDERS)),
    check("voice_calls_mode", inList("mode", VOICE_CALL_MODES)),
    check("voice_calls_caller_id_status", inList("caller_id_status", VOICE_CALLER_ID_STATUSES)),
    check("voice_calls_stage", inList("stage", VOICE_CALL_STAGES)),
    check("voice_calls_fulfilment", sql`fulfilment IS NULL OR fulfilment IN ('pickup', 'delivery')`),
    check("voice_calls_phone_source", sql`customer_phone_source IS NULL OR customer_phone_source IN ('caller_id', 'spoken')`),
    check(
      "voice_calls_counts_nonneg",
      nonNegative("cart_version", "tool_call_count", "validation_error_count", "consecutive_failure_count"),
    ),
    check("voice_calls_line_number_positive", sql`next_line_number >= 1`),
    // A review is of a version that has existed, with its amount and time.
    //
    // Every column is tested IS NOT NULL before it is compared. A CHECK passes
    // when its expression is NULL, so a bare `confirmed_version = reviewed_version`
    // would let a confirmation with no review through.
    check(
      "voice_calls_review_consistent",
      sql`(reviewed_version IS NULL AND reviewed_amount_cents IS NULL AND reviewed_at IS NULL)
          OR (reviewed_version IS NOT NULL AND reviewed_amount_cents IS NOT NULL AND reviewed_at IS NOT NULL
              AND reviewed_version <= cart_version AND reviewed_amount_cents >= 0)`,
    ),
    // A confirmation is of exactly the reviewed version, at exactly the reviewed amount.
    check(
      "voice_calls_confirmation_consistent",
      sql`(confirmed_version IS NULL AND confirmed_at IS NULL AND confirmed_amount_cents IS NULL)
          OR (confirmed_version IS NOT NULL AND confirmed_at IS NOT NULL AND confirmed_amount_cents IS NOT NULL
              AND reviewed_version IS NOT NULL AND reviewed_amount_cents IS NOT NULL
              AND confirmed_version = reviewed_version AND confirmed_amount_cents = reviewed_amount_cents)`,
    ),
    check("voice_calls_placed_has_order", sql`stage <> 'placed' OR order_id IS NOT NULL`),
    check("voice_calls_expiry_after_start", sql`expires_at > started_at`),
  ],
);

/**
 * What happened during a voice session, append-only.
 *
 * One row per tool call (and per session event): what was asked, with card-like
 * numbers and phone digits redacted before it is written, what was answered,
 * whether it worked, the issue codes, how long it took, and the cart version
 * before and after — enough to replay why an order came out the way it did.
 * Rows are never updated; the migration adds a trigger that refuses an UPDATE.
 * They go when their session goes (a retention sweep deletes sessions).
 */
export const VOICE_CALL_EVENT_TYPES = ["tool", "session"] as const;

export const voiceCallEvents = pgTable(
  "voice_call_events",
  {
    id: text("id").primaryKey(),
    voiceCallId: text("voice_call_id")
      .notNull()
      .references(() => voiceCalls.id, { onDelete: "cascade", onUpdate: "cascade" }),
    eventType: text("event_type").notNull(),
    tool: text("tool"),
    requestJson: text("request_json"),
    responseJson: text("response_json"),
    ok: integer("ok").notNull(),
    issueCodesJson: text("issue_codes_json"),
    latencyMs: integer("latency_ms"),
    cartVersionBefore: integer("cart_version_before"),
    cartVersionAfter: integer("cart_version_after"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("voice_call_events_call_idx").on(table.voiceCallId, table.createdAt),
    check("voice_call_events_type", inList("event_type", VOICE_CALL_EVENT_TYPES)),
    check("voice_call_events_flags", isFlag("ok")),
    check("voice_call_events_latency_nonneg", sql`latency_ms IS NULL OR latency_ms >= 0`),
  ],
);
