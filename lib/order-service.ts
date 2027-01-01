import { ensureDatabase, getD1, getSetting, safeJson } from "@/db/runtime";
import {
  BAKE_SAUCE_OPTIONS,
  CHEESE_OPTIONS,
  CRUST_OPTIONS,
  EXTRA_CHEESE_TOPPING_ID,
  EXTRA_CHEESE_TOPPING_NAME,
  explainPromotionMiss,
  formatMoney,
  generateOpaqueToken,
  hashOpaqueToken,
  isRetiredSection,
  isWithinWeeklyAvailability,
  modifierUnitsBps,
  normalizeModifierValues,
  orderModifierSections,
  PIZZA_EXTRA_OPTIONS,
  pizzaExtrasSection,
  pizzaSauceSection,
  priceCart,
  pricePizza,
  priceModifierSelections,
  normalizeToppings,
  SAUCE_OPTIONS,
  hoursForDate,
  storeStatus,
  validateDelivery,
  deliveryDistancePricing,
  deliveryFeeForDistance,
  haversineKm,
  type AppliedPromotion,
  type CartLinePrice,
  type Fulfilment,
  type PromotionRule,
  type RawModifierValue,
  type ToppingPlacement,
  type ToppingSelection,
  type WeeklyAvailability,
} from "@/lib/domain";
import { normalizeAttribution } from "@/lib/attribution";
import {
  evaluateGiftCard,
  normalizeGiftCardCode,
  unknownGiftCardQuote,
  type GiftCardQuote,
} from "@/lib/gift-cards";
import {
  captureGiftCardStatements,
  holdGiftCardStatements,
  lookupGiftCard,
  releaseGiftCardStatements,
  toRedeemable,
} from "@/lib/gift-card-store";
import { resolveDeliveryPoint, type GeoPoint } from "@/lib/delivery-area";
import { correctStreetSpelling } from "@/lib/street-match";
import { closureFor, closureMessage, loadActiveClosures } from "@/lib/closures";
import {
  createCloverCheckout,
  createCloverCharge,
  cloverCheckoutConfigured,
  cloverIframeEnabled,
  CloverDeclinedError,
} from "@/lib/clover";
import { applyPaymentApproved } from "@/lib/payment-completion";
import { ORDER_EDIT_EVENT_PREFIX, orderEditRefusal } from "@/lib/order-edit";
import { recordGiveawayEntrySafely } from "@/lib/giveaway-store";
import { anyProviderConfigured } from "@/lib/notifications/config";
import { dispatchSoon } from "@/lib/notifications/dispatcher";
import { DRINK_OPTIONS, PIZZA_BASE_OPTIONS, TWO_LITRE_DRINK_OPTIONS, WING_FLAVOURS, type ModifierSectionSeed } from "@/lib/menu";
import {
  resolveOrderPolicy,
  websiteOrderContext,
  type ContactPolicy,
  type CreateOrderContext,
  type OrderPolicy,
  type PaymentMethod,
} from "@/lib/order-policy";

export type { CreateOrderContext } from "@/lib/order-policy";

export type OrderRequest = {
  idempotencyKey?: string;
  fulfilment?: Fulfilment;
  customer?: { name?: string; phone?: string; email?: string };
  items?: Array<{
    productId?: string;
    /** An edit only: the `order_items.id` of a line left as it was. Ignored elsewhere. */
    keptItemId?: string;
    variationId?: string;
    quantity?: number;
    toppings?: ToppingSelection[];
    /** H-03: recipe toppings the customer asked to leave off. Must be a subset. */
    omitToppings?: string[];
    extraCheese?: boolean;
    modifiers?: Array<{ id?: string; values?: RawModifierValue[] }>;
    specialInstructions?: string;
    merchandising?: {
      source?: string;
      placement?: string;
      ruleId?: string;
      sourceProductIds?: string[];
    };
  }>;
  schedule?: { type?: "asap" | "scheduled"; scheduledFor?: number };
  couponCode?: string;
  /**
   * What the customer or staff review screen said would be charged.
   *
   * A consent check, not a price: the server still works the total out for
   * itself and simply refuses to exceed this. Both customer checkout and staff
   * entry send their current quote. See `createOrder`.
   */
  expectedAmountDueCents?: number;
  /**
   * A gift card code, which is a completely different thing from a coupon and
   * is deliberately a separate field rather than a second meaning for
   * `couponCode`. A coupon reduces the taxable food subtotal; a gift card pays
   * a tax-inclusive total and is never allowed near `priceCart`. Sharing one
   * input would be one keystroke's convenience bought with the chance of a
   * redemption being processed as a discount, which under-collects HST.
   */
  giftCardCode?: string;
  paymentMethod?: "pay_at_store" | "online";
  /**
   * A single-use card token minted by Clover's iframe in the customer's browser.
   * Present only for inline card entry; its absence selects the hosted-checkout
   * path. It is a token, never card data — the card itself never reaches us.
   */
  paymentToken?: string;
  tip?:
    | { type: "none" }
    | { type: "percentage"; valueBps: number }
    | { type: "custom"; amountCents: number };
  address?: {
    line1?: string;
    unit?: string;
    city?: string;
    province?: string;
    postalCode?: string;
    instructions?: string;
  };
  /**
   * The campaign labels the browser was carrying — which ad, if any, this order
   * came from. Typed as `unknown` on purpose: it arrives from localStorage on a
   * device we do not control, so it is sanitised by `normalizeAttribution`
   * rather than trusted into the database. Absent for a staff-entered order.
   */
  attribution?: unknown;
};

type DbProduct = {
  id: string;
  category_id: string;
  name: string;
  product_type: string;
  base_price_cents: number;
  taxable: number;
  pickup_eligible: number;
  delivery_eligible: number;
  promotion_eligible: number;
  active: number;
  sold_out: number;
  setup_required: number;
  configuration_json: string;
};

type DbVariation = {
  id: string;
  product_id: string;
  name: string;
  base_price_cents: number;
  extra_topping_price_cents: number;
  included_topping_units_bps: number;
  active: number;
};

type ValidatedItem = {
  id: string;
  productId: string;
  productName: string;
  categoryId: string;
  variationName: string | null;
  quantity: number;
  unitPriceCents: number;
  taxable: boolean;
  promotionEligible: boolean;
  freeDelivery: boolean;
  snapshot: Record<string, unknown>;
  instructions: string | null;
};

type OrderingSetting = {
  enabled: boolean;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  payAtStorePickupEnabled: boolean;
  cashOnDeliveryEnabled: boolean;
  pickupEstimateMinutes: number;
  deliveryEstimateMinutes: number | null;
  lastOrderCutoffMinutes?: number;
  paused: boolean;
  pauseMessage: string;
};

type DeliverySetting = {
  radiusKm: number;
  feeCents: number;
  /** See `deliveryFeeForDistance`. Absent on settings saved before the per-km rule. */
  includedKm?: number;
  perKmCents?: number;
  minimumCents: number;
  feeTaxable: boolean;
  outsideAreaMessage?: string;
};

type BusinessSetting = {
  latitude: number | null;
  longitude: number | null;
};

type TaxTipSetting = {
  taxRateBps: number;
  tippingEnabled: boolean;
  tipPresetBps: number[];
  customTipEnabled: boolean;
  customTipMaxCents: number;
  customTipMaxBasisBps: number;
};

type OperationSetting = {
  halfToppingUnitsBps: number;
  feedbackDelayMinutes: number;
};

type ProductConfiguration = {
  sections?: ModifierSectionSeed[];
  pizzaBaseOptions?: string[];
  crustOptions?: string[];
  bakeSauceOptions?: string[];
  /** Ask which sauce the pizza is made on. See SAUCE_OPTIONS. */
  sauceEnabled?: boolean;
  /** The recipe's own sauce: selected to start with, and free. */
  includedSauce?: string;
  /** Ask for oregano, chili flakes, olive oil and seasoning, last. */
  extrasEnabled?: boolean;
  cheeseEnabled?: boolean;
  requireIncludedToppings?: boolean;
  toppingsFirst?: boolean;
  freeDelivery?: boolean;
  availability?: WeeklyAvailability;
  availabilityAppliesToSchedule?: boolean;
  [key: string]: unknown;
};

// Crust and bake/sauce are separate groups so a customer cannot pick both Thin and
// Thick. Pizzas configured before the split still carry pizzaBaseOptions, which is
// honoured as one combined group so existing products keep validating.
//
// Listed in the order the customer is asked, which is also the order the kitchen
// ticket prints them: crust, sauce, bake, and the extras for the box last. The
// sauce and extras groups come from the same functions the customizer uses, so
// a recipe's own sauce is free on both sides of the wire.
function pizzaOptionSections(configuration: ProductConfiguration): ModifierSectionSeed[] {
  const crust: ModifierSectionSeed[] = configuration.crustOptions?.length
    ? [{ id: "pizza-crust", label: "Crust", source: "crust", options: configuration.crustOptions, min: 0, max: 1 }]
    : [];
  const bake: ModifierSectionSeed[] = configuration.bakeSauceOptions?.length
    ? [{ id: "pizza-bake-sauce", label: "Bake & sauce", source: "bake_sauce", options: configuration.bakeSauceOptions, min: 0, max: 2 }]
    : [];
  const legacy: ModifierSectionSeed[] = !crust.length && !bake.length && configuration.pizzaBaseOptions?.length
    ? [{ id: "pizza-base", label: "Crust, bake & sauce", source: "pizza_base", options: configuration.pizzaBaseOptions, min: 0, max: 2 }]
    : [];
  return [
    ...crust,
    ...(configuration.sauceEnabled ? [pizzaSauceSection("pizza-sauce", { includedSauce: configuration.includedSauce })] : []),
    ...bake,
    ...legacy,
    ...(configuration.extrasEnabled ? [pizzaExtrasSection("pizza-extras")] : []),
  ];
}

/**
 * The option sections `validateItems` checks a product's modifiers against,
 * for anything that has to describe or resolve them without placing an order
 * (the voice menu resolver, the voice item description).
 *
 * Exactly the sections `validateItems` builds — retired ones included, because
 * `validateModifiers` discards those itself and relies on seeing them to do so.
 * A caller that presents options to someone filters them with
 * `isRetiredSection` first.
 */
export function orderableSections(productType: string, configuration: Record<string, unknown>): ModifierSectionSeed[] {
  const productConfiguration = configuration as ProductConfiguration;
  return productType === "pizza"
    ? pizzaOptionSections(productConfiguration)
    : orderModifierSections(productConfiguration.sections ?? [], Boolean(productConfiguration.toppingsFirst));
}

/**
 * Contact details, with different rules for a customer and for the counter.
 *
 * Online, all three are required: the email is how the confirmation and the
 * tracking link reach the customer, and without it the order is unreachable.
 *
 * At the counter, a name is enough. Someone ordering two slices has not given an
 * email address, and demanding one produces `x@x.com` typed by a member of staff
 * to get past the form — a worse outcome than an empty field, because it looks
 * like data. An order with no email simply gets no confirmation email.
 *
 * Which rule applies is the caller's `contactPolicy` — see lib/order-policy.ts.
 */
function normalizeCustomer(customer: OrderRequest["customer"], contactPolicy: ContactPolicy = "full") {
  const name = customer?.name?.trim() ?? "";
  const phone = customer?.phone?.replace(/[^0-9+]/g, "") ?? "";
  const email = customer?.email?.trim().toLowerCase() ?? "";
  if (name.length < 2 || name.length > 100) {
    throw new OrderValidationError(
      contactPolicy === "name_only"
        ? "Give the order a name so staff can call it out."
        : contactPolicy === "name_and_phone"
          ? "A name is needed for this order."
          : "Enter your full name.",
    );
  }
  if (contactPolicy === "name_only") {
    if (phone && (phone.length < 10 || phone.length > 16)) {
      throw new OrderValidationError("That phone number does not look right.");
    }
    if (email && (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254)) {
      throw new OrderValidationError("That email address does not look right.");
    }
    return { name, phone, email };
  }
  if (contactPolicy === "name_and_phone") {
    // A phone call the AI took: nobody at the restaurant has seen this
    // customer, so the callback number is required; an email is not asked for.
    if (!phone) throw new OrderValidationError("A callback phone number is needed for this order.");
    if (phone.length < 10 || phone.length > 16) throw new OrderValidationError("That phone number does not look right.");
    if (email && (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254)) {
      throw new OrderValidationError("That email address does not look right.");
    }
    return { name, phone, email };
  }
  if (phone.length < 10 || phone.length > 16) throw new OrderValidationError("Enter a valid phone number.");
  if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254) {
    throw new OrderValidationError("Enter a valid email address.");
  }
  return { name, phone, email };
}

function formatDeliveryMinimum(cents: number): string {
  return `$${(Math.max(0, cents) / 100).toFixed(2)}`;
}

function cleanInstructions(value: string | undefined, max = 500): string | null {
  const clean = value?.trim() ?? "";
  if (clean.length > max) throw new OrderValidationError(`Instructions cannot exceed ${max} characters.`);
  return clean || null;
}

/**
 * A browser may claim any merchandising source it likes, so keep only the
 * narrow attribution shape this storefront emits. It can inform reporting but
 * never pricing, eligibility, promotions, or kitchen instructions.
 */
function normalizeMerchandisingAttribution(
  value: NonNullable<NonNullable<OrderRequest["items"]>[number]>["merchandising"],
): Record<string, unknown> | null {
  if (!value || value.source !== "upsell" || value.placement !== "cart") return null;
  const ruleId = typeof value.ruleId === "string" ? value.ruleId.trim().slice(0, 100) : "";
  if (!ruleId) return null;
  const sourceProductIds = Array.isArray(value.sourceProductIds)
    ? [...new Set(value.sourceProductIds.map(String).map((id) => id.trim()).filter(Boolean))].slice(0, 20)
    : [];
  return { source: "upsell", placement: "cart", ruleId, sourceProductIds };
}

function normalizeDeliveryAddress(address: OrderRequest["address"]): Record<string, string> {
  const line1 = address?.line1?.trim() ?? "";
  const unit = address?.unit?.trim() ?? "";
  const city = address?.city?.trim() ?? "";
  const province = address?.province?.trim().toUpperCase() ?? "";
  const postalCode = address?.postalCode?.trim().toUpperCase().replace(/\s/g, "") ?? "";
  if (line1.length < 5 || line1.length > 160) {
    throw new OrderValidationError("Enter a complete delivery street address.");
  }
  if (city.toLowerCase() !== "hamilton" || province !== "ON") {
    throw new OrderValidationError("Online delivery is currently limited to Hamilton, Ontario.");
  }
  if (!/^[A-Z][0-9][A-Z][0-9][A-Z][0-9]$/.test(postalCode)) {
    throw new OrderValidationError("Enter a valid Canadian postal code for delivery.");
  }
  if (unit.length > 40) throw new OrderValidationError("The unit field is too long.");
  return {
    line1,
    unit,
    city: "Hamilton",
    province: "ON",
    postalCode: `${postalCode.slice(0, 3)} ${postalCode.slice(3)}`,
  };
}

/**
 * The delivery fee for an address this far from the store, before a free-
 * delivery item or code takes it off. `distanceKm` null (no address yet, or
 * one that could not be placed) is the base fee: the least it can be.
 */
/** The pre-tax, pre-discount menu subtotal, exactly as `priceCart` adds it up. */
function menuSubtotalOf(items: ReadonlyArray<{ unitPriceCents: number; quantity: number }>): number {
  return items.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0);
}

function deliveryFeeFor(delivery: DeliverySetting, distanceKm: number | null): number {
  if (distanceKm === null) return delivery.feeCents;
  return deliveryFeeForDistance(distanceKm, { feeCents: delivery.feeCents, ...deliveryDistancePricing(delivery) });
}

/**
 * Places a delivery address on the map, forgiving a misspelled street.
 *
 * Maps cannot place "43 Isabella Street" — the street is Isabel Avenue — and
 * an address it cannot place is refused. So when the first attempt finds
 * nothing and the street is clearly a misspelling of one real Hamilton street
 * (lib/street-match.ts), the corrected address is tried, and when that is
 * found the corrected street is what the order keeps: the driver and the
 * ticket should read the name on the street sign. A street that is real, or
 * that could be more than one street, is never rewritten.
 */
async function placeDeliveryAddress(address: Record<string, string>): Promise<{ point: GeoPoint | null; line1: string }> {
  const parts = { line1: address.line1, unit: address.unit, city: address.city, province: address.province, postalCode: address.postalCode };
  const point = await resolveDeliveryPoint(parts);
  if (point) return { point, line1: address.line1 };
  const corrected = correctStreetSpelling(address.line1);
  if (!corrected) return { point: null, line1: address.line1 };
  const retried = await resolveDeliveryPoint({ ...parts, line1: corrected.line1 });
  return retried ? { point: retried, line1: corrected.line1 } : { point: null, line1: address.line1 };
}

/**
 * How far a quoted address is from the store, for pricing a quote only.
 *
 * Never refuses: a quote is shown while the address is still being typed, so
 * anything that cannot be measured yet (incomplete, not found, outside the
 * radius) is simply null and the base fee is shown. Placing the order runs the
 * real check, which refuses with the reason.
 */
async function quotedDeliveryDistance(
  address: OrderRequest["address"],
  delivery: DeliverySetting,
  business: BusinessSetting,
): Promise<number | null> {
  if (!address || business.latitude === null || business.longitude === null) return null;
  let normalized: Record<string, string>;
  try {
    normalized = normalizeDeliveryAddress(address);
  } catch {
    return null;
  }
  const { point } = await placeDeliveryAddress(normalized).catch(() => ({ point: null }));
  if (!point) return null;
  const distanceKm = haversineKm(business.latitude, business.longitude, point.latitude, point.longitude);
  return distanceKm <= delivery.radiusKm ? distanceKm : null;
}

export type DeliveryEligibilityReason =
  | "eligible"
  | "delivery_unavailable"
  | "invalid_address"
  | "address_unverified"
  | "outside_radius"
  | "restaurant_origin_unconfigured"
  | "below_minimum";

export type DeliveryEligibilityCheck = {
  /** Whether this order, address and cart together, can be delivered. */
  eligible: boolean;
  /**
   * Whether the address itself is one we deliver to, whatever is in the cart.
   *
   * True for `eligible` and `below_minimum` only. Stated here rather than left
   * for a caller to infer from `reason`, so that "yes, we deliver there — the
   * minimum is $20" is the server's answer and not a reading of one. A check
   * run before there is a cart (subtotal 0) relies on exactly this.
   */
  addressDeliverable: boolean;
  reason: DeliveryEligibilityReason;
  /** What the customer is told when it is not eligible; null when it is. */
  message: string | null;
  /** The address exactly as an order would store it; null when it could not be read. */
  address: Record<string, string> | null;
  distanceKm: number | null;
  /** The delivery fee before any coupon, zero when a free-delivery item is in the cart. */
  feeCents: number;
  minimumCents: number;
  shortfallCents: number;
};

/**
 * Whether an address can be delivered to, without creating anything.
 *
 * The one place the delivery rules are applied: `createOrder` calls this and
 * refuses on the answer, so a caller checking an address before there is an
 * order (a phone agent, say) gets the same decision the order will. Reads
 * settings and resolves the address; writes nothing and takes no payment.
 *
 * Reports rather than throws, like `quoteOrder`. The checks run in the order
 * `createOrder` has always applied them, so the first failing one is the reason.
 *
 * **Trust boundary.** `menuSubtotalCents` and `items` waive or enforce money
 * rules (the minimum, the fee), so they must come from items the server has
 * validated and priced itself — `validateItems` and `priceCart` — never from a
 * request body. Only the address may come from the caller. An external tool
 * (the phone agent) sends its cart or session id and the server derives these;
 * it must never be able to send a subtotal or `freeDelivery: true` directly.
 */
export async function checkDeliveryEligibility(
  input: {
    /** The only caller-supplied field. */
    address: OrderRequest["address"];
    /** Server-derived: the pre-tax, pre-discount menu subtotal from `priceCart`. 0 before there is a cart. */
    menuSubtotalCents: number;
    /** Server-derived: the cart's validated items. Never request input. */
    items?: ReadonlyArray<{ freeDelivery: boolean }>;
  },
  settings?: { ordering: OrderingSetting; delivery: DeliverySetting; business: BusinessSetting },
): Promise<DeliveryEligibilityCheck> {
  const [ordering, delivery, business] = settings
    ? [settings.ordering, settings.delivery, settings.business]
    : await Promise.all([
        getSetting<OrderingSetting>("ordering"),
        getSetting<DeliverySetting>("delivery"),
        getSetting<BusinessSetting>("business"),
      ]);
  const minimumCents = delivery.minimumCents ?? 0;
  const shortfallCents = Math.max(0, minimumCents - input.menuSubtotalCents);
  const refused = (
    reason: DeliveryEligibilityReason,
    message: string,
    address: Record<string, string> | null = null,
    distanceKm: number | null = null,
  ): DeliveryEligibilityCheck => ({
    eligible: false,
    // Every check before the minimum is about the address, so a cart that is
    // only too small is the one refusal where the address itself is fine.
    addressDeliverable: reason === "below_minimum",
    reason,
    message,
    address,
    distanceKm,
    feeCents: 0,
    minimumCents,
    shortfallCents,
  });

  if (!ordering.deliveryEnabled) return refused("delivery_unavailable", "Delivery ordering is currently unavailable.");

  let address: Record<string, string>;
  try {
    address = normalizeDeliveryAddress(input.address);
  } catch (error) {
    if (error instanceof OrderValidationError) return refused("invalid_address", error.message);
    throw error;
  }

  // H-06b: geocodes the full street address through Azure Maps, falling back
  // to the coarse FSA centroid only if Maps cannot answer.
  const placed = await placeDeliveryAddress(address);
  const point = placed.point;
  // The spelling that was found, so the order stores the real street name.
  address = { ...address, line1: placed.line1 };
  // C-01/H-06: geographic eligibility from the immutable store origin. Free-
  // delivery items never widen the radius — they only zero the fee for an
  // already-eligible address.
  const eligibility = validateDelivery(
    {
      validated: point !== null,
      latitude: point?.latitude ?? null,
      longitude: point?.longitude ?? null,
    },
    {
      originLatitude: business.latitude,
      originLongitude: business.longitude,
      radiusKm: delivery.radiusKm,
      feeCents: delivery.feeCents,
      minimumCents: delivery.minimumCents,
      ...deliveryDistancePricing(delivery),
    },
    input.menuSubtotalCents,
    (input.items ?? []).some((item) => item.freeDelivery),
  );
  if (!eligibility.eligible) {
    const message =
      eligibility.reason === "below_minimum"
        ? `Delivery orders must be at least ${formatDeliveryMinimum(delivery.minimumCents)} before tax.`
        : delivery.outsideAreaMessage ??
          "This address is outside our delivery area. Please call Pizza 62 to ask about an exception.";
    return refused(eligibility.reason, message, address, eligibility.distanceKm);
  }
  return {
    eligible: true,
    addressDeliverable: true,
    reason: "eligible",
    message: null,
    address,
    distanceKm: eligibility.distanceKm,
    feeCents: eligibility.feeCents,
    minimumCents,
    shortfallCents,
  };
}

function modifierOptions(
  section: ModifierSectionSeed,
  toppingNames: Map<string, string>,
): Map<string, string> {
  // Extra cheese is offered beside the toppings and counts as one of them.
  if (section.source === "toppings") return new Map([...toppingNames, [EXTRA_CHEESE_TOPPING_ID, EXTRA_CHEESE_TOPPING_NAME]]);
  const options = section.options ?? (
    section.source === "wing_flavours" ? [...WING_FLAVOURS]
      : section.source === "drinks" ? [...DRINK_OPTIONS]
        : section.source === "two_litre_drinks" ? [...TWO_LITRE_DRINK_OPTIONS]
          : section.source === "pizza_base" ? [...PIZZA_BASE_OPTIONS]
            : section.source === "crust" ? [...CRUST_OPTIONS]
              : section.source === "bake_sauce" ? [...BAKE_SAUCE_OPTIONS]
                : section.source === "cheese" ? [...CHEESE_OPTIONS]
                  : section.source === "sauce" ? [...SAUCE_OPTIONS]
                    : section.source === "pizza_extras" ? [...PIZZA_EXTRA_OPTIONS]
                      : []
  );
  return new Map(options.map((value) => [value, value]));
}

type ModifierSnapshot = {
  id: string;
  label: string;
  group?: string;
  values: Array<{ value: string; label: string; placement?: ToppingPlacement; double?: boolean }>;
};

function validateModifiers(
  input: Array<{ id?: string; values?: RawModifierValue[] }> | undefined,
  sections: ModifierSectionSeed[],
  toppingNames: Map<string, string>,
  halfToppingUnitsBps: number,
): { snapshot: ModifierSnapshot[]; extraCents: number } {
  // A retired group (halal) is dropped from both sides before anything is checked,
  // so a deal whose stored configuration still lists one, and a cart saved in a
  // browser before it was withdrawn, both go through as if it had never existed.
  // Rejecting instead would fail an existing cart at checkout with "An unsupported
  // item option was submitted." — see RETIRED_SECTION_SOURCES in lib/domain.
  const retiredIds = new Set(sections.filter(isRetiredSection).map((section) => section.id));
  const liveSections = sections.filter((section) => !retiredIds.has(section.id));
  const provided = new Map(
    (input ?? [])
      .filter((entry) => !retiredIds.has(entry.id ?? ""))
      .map((entry) => [entry.id ?? "", entry.values ?? []]),
  );
  if ([...provided.keys()].some((id) => !liveSections.some((section) => section.id === id))) {
    throw new OrderValidationError("An unsupported item option was submitted.");
  }
  const snapshot: ModifierSnapshot[] = [];
  for (const section of liveSections) {
    const raw = provided.get(section.id) ?? [];
    const allowed = modifierOptions(section, toppingNames);
    if (section.source === "toppings") {
      // Topping groups carry a placement per selection, so a half topping consumes
      // only part of the included allowance and is charged proportionally.
      let normalized;
      try {
        normalized = normalizeModifierValues(raw);
      } catch {
        throw new OrderValidationError(`Choose valid options for ${section.label}.`);
      }
      if (normalized.length < section.min || normalized.length > section.max || normalized.some((entry) => !allowed.has(entry.value))) {
        throw new OrderValidationError(`Choose valid options for ${section.label}.`);
      }
      if (normalized.length) {
        snapshot.push({
          id: section.id,
          label: section.label,
          group: section.group,
          values: normalized.map((entry) => ({
            value: entry.value,
            label: allowed.get(entry.value) ?? entry.value,
            placement: entry.placement,
            ...(entry.double ? { double: true } : {}),
          })),
        });
      }
      continue;
    }
    const values = raw.map((entry) => (typeof entry === "string" ? entry : String(entry?.value ?? "")));
    const unique = [...new Set(values)];
    if (unique.length !== values.length || unique.length < section.min || unique.length > section.max || unique.some((value) => !allowed.has(value))) {
      throw new OrderValidationError(`Choose valid options for ${section.label}.`);
    }
    if (unique.length) {
      snapshot.push({
        id: section.id,
        label: section.label,
        group: section.group,
        values: unique.map((value) => ({ value, label: allowed.get(value) ?? value })),
      });
    }
  }
  return { snapshot, extraCents: priceModifierSelections(liveSections, snapshot, halfToppingUnitsBps).extraCents };
}

function torontoParts(timestamp: number): { weekday: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp));
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const weekday = weekdayMap[parts.find((part) => part.type === "weekday")?.value ?? ""];
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
  return { weekday, minute: hour * 60 + minute };
}

function validateSchedule(
  schedule: OrderRequest["schedule"],
  estimateMinutes: number,
  hours: Array<{ weekday: number; openMinute: number; closeMinute: number }>,
): { type: "asap" | "scheduled"; scheduledFor: number | null; estimatedFor: number } {
  const now = Date.now();
  const type = schedule?.type === "scheduled" ? "scheduled" : "asap";
  const requested = type === "scheduled" ? schedule?.scheduledFor : now;
  if (!requested || !Number.isSafeInteger(requested)) {
    throw new OrderValidationError("Choose a valid order time.");
  }
  if (type === "scheduled" && (requested < now + estimateMinutes * 60_000 || requested > now + 14 * 86_400_000)) {
    throw new OrderValidationError("Scheduled time must respect the current lead time and be within 14 days.");
  }
  const local = torontoParts(requested);
  const day = hoursForDate(hours, requested, "America/Toronto").find((entry) => entry.weekday === local.weekday);
  if (!day || local.minute < day.openMinute || local.minute > day.closeMinute) {
    throw new OrderValidationError("That time is outside the restaurant's configured hours.");
  }
  return {
    type,
    scheduledFor: type === "scheduled" ? requested : null,
    estimatedFor: type === "scheduled" ? requested : now + estimateMinutes * 60_000,
  };
}

/**
 * The last-order cutoff, enforced here as well as in the browser.
 *
 * Judged by the same `storeStatus` the website uses to disable ASAP, so the two
 * cannot disagree about where the boundary is. Only ASAP orders are affected: a
 * scheduled order is judged by `validateSchedule` (the website offers slots up
 * to closing), and the till decides for itself whether the kitchen can take one
 * more (`bypassLastOrderCutoff`). Called after `validateSchedule` has passed, so
 * a store that is simply shut keeps its existing "outside hours" refusal.
 */
function assertBeforeLastOrderCutoff(
  scheduleType: "asap" | "scheduled",
  hours: Array<{ weekday: number; openMinute: number; closeMinute: number }>,
  ordering: OrderingSetting,
  bypassLastOrderCutoff = false,
): void {
  if (scheduleType !== "asap" || bypassLastOrderCutoff) return;
  const status = storeStatus(Date.now(), hours, "America/Toronto", {
    lastOrderCutoffMinutes: Number(ordering.lastOrderCutoffMinutes ?? 0),
  });
  if (!status.open) {
    throw new OrderValidationError(
      "Last orders have gone in for tonight. Please schedule your order for a later time.",
      409,
      "LAST_ORDERS_CLOSED",
    );
  }
}

/**
 * Why this payment method cannot be used for this order, or null when it can.
 *
 * One function for the quote and the order, so the review screen cannot enable
 * a button the order then refuses. The checks run in the order `createOrder`
 * has always applied them. With the website's policy this is exactly the old
 * rule — pay-at-store only on a pickup, and only while the website allows it —
 * and with the till's, pay-at-store is the counter's own call on either.
 */
function paymentMethodRefusal(
  method: PaymentMethod,
  fulfilment: Fulfilment,
  ordering: OrderingSetting,
  policy: OrderPolicy,
): string | null {
  if (!policy.paymentMethods.includes(method)) return "That payment method is not available for this order.";
  if (method === "pay_at_store") {
    const allowed = fulfilment === "delivery"
      ? policy.allowPayOnDelivery
      : policy.payAtStorePickup === "always" || ordering.payAtStorePickupEnabled;
    if (!allowed) return "Pay at store is available for pickup orders only.";
  }
  return null;
}

/**
 * Why this order is too large to pay at the store, or null when it is not.
 *
 * Separate from `paymentMethodRefusal` because it needs the priced total,
 * which neither caller has when that runs. Like it, one function for the quote
 * and the order. Nothing owed (a gift card covering the bill) is never refused:
 * there is nothing left to promise.
 */
function payAtStoreLimitRefusal(method: PaymentMethod, amountDueCents: number, policy: OrderPolicy): string | null {
  if (method !== "pay_at_store" || policy.payAtStoreLimitCents === null) return null;
  if (amountDueCents <= policy.payAtStoreLimitCents) return null;
  return `Orders over ${formatDeliveryMinimum(policy.payAtStoreLimitCents)} must be paid online. Please choose Pay online by card.`;
}

function hasCode(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

async function validateItems(
  items: OrderRequest["items"],
  fulfilment: Fulfilment,
  operations: OperationSetting,
  allowStaffOnlyItems = false,
  scheduledFor?: number,
  // Lines of an order being edited that the till left as they were, by their
  // `order_items.id`. Never supplied on a public request.
  kept?: ReadonlyMap<string, ValidatedItem>,
): Promise<ValidatedItem[]> {
  if (!items?.length || items.length > 50) throw new OrderValidationError("Your cart is empty or too large.");
  const database = getD1();
  const toppingRows = await database
    .prepare("SELECT id, name FROM toppings WHERE active = 1")
    .all<{ id: string; name: string }>();
  const allowedToppings = new Set(toppingRows.results.map((row) => row.id));
  const toppingNames = new Map(toppingRows.results.map((row) => [row.id, row.name]));
  const validated: ValidatedItem[] = [];
  for (const input of items) {
    // Already sold: it keeps its price and recipe even if the menu has since
    // changed, sold out, or the offer it came from has ended. Only the count moves.
    const original = input.keptItemId ? kept?.get(input.keptItemId) : undefined;
    if (original && original.productId === input.productId) {
      const count = input.quantity ?? original.quantity;
      if (!Number.isSafeInteger(count) || count < 1 || count > 100) {
        throw new OrderValidationError("Item quantity must be between 1 and 100.");
      }
      validated.push({ ...original, id: crypto.randomUUID(), quantity: count });
      continue;
    }
    const product = await database
      .prepare(
        `SELECT id, category_id, name, product_type, base_price_cents, taxable,
                pickup_eligible, delivery_eligible, promotion_eligible,
                active, sold_out, setup_required, configuration_json
         FROM products WHERE id = ?`,
      )
      .bind(input.productId ?? "")
      .first<DbProduct>();
    if (!product || !product.active || product.sold_out) {
      throw new OrderValidationError("An item in your cart is no longer available.");
    }
    if (product.setup_required) {
      throw new OrderValidationError(`${product.name} needs owner setup before it can be ordered.`);
    }
    if ((fulfilment === "pickup" && !product.pickup_eligible) || (fulfilment === "delivery" && !product.delivery_eligible)) {
      throw new OrderValidationError(`${product.name} is not available for ${fulfilment}.`);
    }
    const productConfiguration = safeJson<ProductConfiguration>(product.configuration_json, {});
    if (productConfiguration.staffOnly && !allowStaffOnlyItems) throw new OrderValidationError("This item is only available at the counter.");
    const configuredMaximum = Number(productConfiguration.maxQuantity);
    const maximumQuantity = Number.isSafeInteger(configuredMaximum) && configuredMaximum >= 1 && configuredMaximum <= 100
      ? configuredMaximum
      : 20;
    const quantity = input.quantity ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > maximumQuantity) {
      throw new OrderValidationError(`Item quantity must be between 1 and ${maximumQuantity}.`);
    }
    const instructions = cleanInstructions(input.specialInstructions);
    if (!isWithinWeeklyAvailability(productConfiguration.availability)) {
      throw new OrderValidationError(
        `${product.name} is only available ${productConfiguration.availability?.label ?? "during its advertised offer hours"}.`,
        409,
        "PRODUCT_OUTSIDE_OFFER_HOURS",
      );
    }
    if (productConfiguration.availabilityAppliesToSchedule && Number.isSafeInteger(scheduledFor)
      && !isWithinWeeklyAvailability(productConfiguration.availability, new Date(scheduledFor!))) {
      throw new OrderValidationError(
        `${product.name} cannot be scheduled outside ${productConfiguration.availability?.label ?? "its advertised offer hours"}.`,
        409,
        "PRODUCT_OUTSIDE_OFFER_HOURS",
      );
    }
    let variation: DbVariation | null = null;
    let unitPriceCents = product.base_price_cents;
    const merchandisingAttribution = normalizeMerchandisingAttribution(input.merchandising);
    let snapshot: Record<string, unknown> = {
      productType: product.product_type,
      productConfiguration,
      ...(merchandisingAttribution ? { merchandising: merchandisingAttribution } : {}),
    };
    if (product.product_type === "pizza") {
      variation = await database
        .prepare(
          `SELECT id, product_id, name, base_price_cents, extra_topping_price_cents,
                  included_topping_units_bps, active
           FROM product_variations WHERE id = ? AND product_id = ?`,
        )
        .bind(input.variationId ?? "", product.id)
        .first<DbVariation>();
      if (!variation?.active) throw new OrderValidationError("Choose an available pizza size.");
      const toppings = input.toppings ?? [];
      if (toppings.length > 100 || toppings.some((entry) => !allowedToppings.has(entry.toppingId))) {
        throw new OrderValidationError("One or more selected toppings are unavailable.");
      }

      // H-03: a specialty pizza has to arrive as its recipe. The client could
      // previously drop recipe toppings and the server priced and accepted
      // whatever it was sent, so a "Meat Lovers" could reach the kitchen with no
      // meat on it — at the Meat Lovers price, under the Meat Lovers name.
      //
      // Omissions are still allowed, because "hold the mushrooms" is a normal
      // request. They are just made explicit: named, checked against the recipe,
      // and recorded on the snapshot so the kitchen ticket can print NO
      // MUSHROOMS. What is not allowed is a recipe topping quietly going missing.
      //
      // The price does not move for an omission. Leaving an ingredient off is not
      // a discount, and treating it as one would let a customer pay less for the
      // same named product by removing something and adding it back as an extra.
      const recipeOmissions: string[] = [];
      if (productConfiguration.fixedRecipe) {
        const recipe = Array.isArray(productConfiguration.recipeToppingIds)
          ? productConfiguration.recipeToppingIds.map(String)
          : [];
        const omitted = new Set((input.omitToppings ?? []).map(String));
        for (const toppingId of omitted) {
          if (!recipe.includes(toppingId)) {
            throw new OrderValidationError(
              `${product.name} does not include that topping, so it cannot be left off.`,
            );
          }
          recipeOmissions.push(toppingNames.get(toppingId) ?? toppingId);
        }
        const present = new Set(
          normalizeToppings(toppings).filter((entry) => entry.placement === "whole").map((entry) => entry.toppingId),
        );
        const missing = recipe.filter((toppingId) => !present.has(toppingId) && !omitted.has(toppingId));
        if (missing.length) {
          throw new OrderValidationError(
            `${product.name} is made to a set recipe. ${missing
              .map((toppingId) => toppingNames.get(toppingId) ?? toppingId)
              .join(", ")} cannot be removed without asking us to leave it off.`,
            422,
            "RECIPE_INCOMPLETE",
          );
        }
      }
      const pizza = pricePizza({
        basePriceCents: variation.base_price_cents,
        extraToppingPriceCents: variation.extra_topping_price_cents,
        includedToppingUnitsBps: variation.included_topping_units_bps,
        halfToppingUnitsBps: operations.halfToppingUnitsBps,
        toppings,
        extraCheese: Boolean(input.extraCheese),
        recipeToppingIds: productConfiguration.fixedRecipe && Array.isArray(productConfiguration.recipeToppingIds) ? productConfiguration.recipeToppingIds.map(String) : undefined,
        recipeExtraCheese: Boolean(productConfiguration.fixedRecipe && productConfiguration.presetExtraCheese),
      });
      if (productConfiguration.requireIncludedToppings) {
        // Extra cheese is one of the toppings on a three-topping special, and a
        // double counts twice: "double pepperoni and mushroom" is three.
        const selectedToppingUnitsBps = modifierUnitsBps(
          pizza.normalizedToppings.map((entry) => ({ value: entry.toppingId, placement: entry.placement, ...(entry.double ? { double: true } : {}) })),
          operations.halfToppingUnitsBps,
        ) + (input.extraCheese ? 10_000 : 0);
        if (selectedToppingUnitsBps < variation.included_topping_units_bps) {
          const required = variation.included_topping_units_bps / 10_000;
          throw new OrderValidationError(
            `${product.name} requires at least ${required} topping${required === 1 ? "" : "s"}.`,
            422,
            "TOPPINGS_INCOMPLETE",
          );
        }
      }
      const validatedModifiers = validateModifiers(
        input.modifiers,
        orderableSections(product.product_type, productConfiguration),
        toppingNames,
        operations.halfToppingUnitsBps,
      );
      // A paid sauce or extra rides on the pizza's own price, as it does on a
      // deal's. Nothing a pizza could choose cost anything until sauces did,
      // which is why this was never added before.
      unitPriceCents = pizza.totalCents + validatedModifiers.extraCents;
      snapshot = {
        ...snapshot,
        variationId: variation.id,
        variationName: variation.name,
        toppings: pizza.normalizedToppings,
        toppingUnitsBps: pizza.toppingUnitsBps,
        includedUnitsBps: pizza.includedUnitsBps,
        paidUnitsBps: pizza.paidUnitsBps,
        extraCheese: Boolean(input.extraCheese),
        // Only present when something was deliberately left off, so the kitchen
        // ticket can print it and a reader can tell "no omissions" from "field
        // not written by an older build".
        ...(recipeOmissions.length ? { recipeOmissions } : {}),
        modifiers: validatedModifiers.snapshot,
        modifierExtraCents: validatedModifiers.extraCents,
      };
    } else if (input.toppings?.length || input.extraCheese) {
      throw new OrderValidationError(`Unsupported customization was added to ${product.name}.`);
    } else {
      const validatedModifiers = validateModifiers(
        input.modifiers,
        orderableSections(product.product_type, productConfiguration),
        toppingNames,
        operations.halfToppingUnitsBps,
      );
      unitPriceCents += validatedModifiers.extraCents;
      snapshot = {
        ...snapshot,
        modifiers: validatedModifiers.snapshot,
        modifierExtraCents: validatedModifiers.extraCents,
      };
    }
    validated.push({
      id: crypto.randomUUID(),
      productId: product.id,
      productName: product.name,
      categoryId: product.category_id,
      variationName: variation?.name ?? null,
      quantity,
      unitPriceCents,
      taxable: Boolean(product.taxable),
      promotionEligible: Boolean(product.promotion_eligible),
      freeDelivery: Boolean(productConfiguration.freeDelivery),
      snapshot,
      instructions,
    });
  }
  // A cap applies across differently configured lines, not just each sauce/style build.
  for (const item of validated) {
    const configuration = item.snapshot.productConfiguration as ProductConfiguration;
    if (!configuration?.quantitySelectable || !configuration.maxQuantity) continue;
    const count = validated.filter((line) => line.productId === item.productId).reduce((sum, line) => sum + line.quantity, 0);
    if (count > Number(configuration.maxQuantity)) throw new OrderValidationError(`${item.productName} is limited to ${configuration.maxQuantity} per order.`);
  }
  return validated;
}

function normalizeCouponCode(code: string | undefined): string | null {
  const clean = code?.trim().toUpperCase() ?? "";
  if (!clean) return null;
  if (clean.length > 40 || !/^[A-Z0-9][A-Z0-9-]{0,39}$/.test(clean)) {
    throw new OrderValidationError("That promo code isn't valid.", 400, "PROMO_CODE_INVALID");
  }
  return clean;
}

/**
 * True when a failed order batch failed *because of the gift card*.
 *
 * Two constraints can fire, and they are the two races the hold is designed to
 * lose safely: `gift_cards_balance_nonneg` when someone else spent the balance
 * first, and the NOT NULL on `balance_after_cents` when the card was voided
 * between the quote and the commit. Matched on the constraint names rather than
 * the message text, which is localised by the server's `lc_messages`.
 */
function isGiftCardConflict(error: unknown): boolean {
  const detail = error as { constraint?: string; column?: string; table?: string } | null;
  if (detail?.constraint === "gift_cards_balance_nonneg") return true;
  return detail?.table === "gift_card_transactions" && detail?.column === "balance_after_cents";
}

/**
 * What a gift card code is worth against a priced total.
 *
 * Shared by `quoteOrder` and `createOrder` so the review screen and the commit
 * cannot disagree about how much the card pays — the same reason the two run
 * one `priceCart`. Returns null when no code was supplied at all, which is the
 * ordinary case and is different from a code that was supplied and refused.
 *
 * Read-only. No hold is taken here: this runs on every keystroke of the
 * checkout's debounced quote, and reserving money on each one would strand a
 * balance on every abandoned cart.
 */
async function resolveGiftCard(
  rawCode: string | undefined,
  totalCents: number,
): Promise<{ quote: GiftCardQuote; giftCardId: string | null } | null> {
  if (typeof rawCode !== "string" || !rawCode.trim()) return null;
  const body = normalizeGiftCardCode(rawCode);
  // A code that is not even the right shape is refused without a database read.
  if (!body) return { quote: unknownGiftCardQuote(""), giftCardId: null };
  const card = await lookupGiftCard(body);
  if (!card) return { quote: unknownGiftCardQuote(body.slice(-4)), giftCardId: null };
  const quote = evaluateGiftCard(toRedeemable(card), totalCents);
  return { quote, giftCardId: quote.accepted ? card.id : null };
}

// C-02: coded promotions must never apply automatically. Promotions with a `code`
// are only eligible when the customer supplies that exact code; promotions without
// a code remain automatic. A supplied code that matches nothing is rejected so the
// customer gets explicit feedback rather than a silently ignored coupon.
async function activePromotions(
  fulfilment: Fulfilment,
  couponCode: string | null,
  // Offers an order being edited already had: they stay with it after they end,
  // without the customer's code being typed in again.
  keepIds: readonly string[] = [],
): Promise<PromotionRule[]> {
  const now = Date.now();
  const result = await getD1()
    .prepare(
      `SELECT id, name, code, type, amount, priority, combinable, exclusive, stack_group, rule_json,
              min_subtotal_cents, fulfilment, usage_limit, per_customer_limit, usage_count
       FROM promotions WHERE (active = 1 AND (starts_at IS NULL OR starts_at <= ?)
       AND (ends_at IS NULL OR ends_at >= ?)
       -- An offer that has been redeemed its full number of times is spent. Read
       -- here as well as enforced at redemption so an exhausted code says so
       -- immediately rather than being accepted and then failing at checkout.
       AND (usage_limit IS NULL OR usage_count < usage_limit))
       ${keepIds.length ? `OR id IN (${keepIds.map(() => "?").join(",")})` : ""}
       ORDER BY priority DESC, id`,
    )
    .bind(now, now, ...keepIds)
    .all<Record<string, unknown>>();
  let couponMatched = false;
  const rules: PromotionRule[] = [];
  for (const row of result.results) {
    const code = row.code ? String(row.code).trim().toUpperCase() : "";
    if (code) {
      if (couponCode && code === couponCode) couponMatched = true;
      else if (!keepIds.includes(String(row.id))) continue;
    }
    const rule = safeJson<Record<string, unknown>>(row.rule_json as string, {});
    // The columns win over `rule_json` where both exist. The JSON blob predates
    // the columns and is still read so older promotions keep working, but what
    // the owner edits on screen is the column, and a stale JSON value silently
    // overriding it would make the admin form appear not to save.
    const columnFulfilment = row.fulfilment === "pickup" || row.fulfilment === "delivery"
      ? [row.fulfilment as Fulfilment]
      : undefined;
    rules.push({
      id: row.id as string,
      name: row.name as string,
      code: code || null,
      type: row.type as PromotionRule["type"],
      amount: row.amount as number,
      priority: row.priority as number,
      combinable: Boolean(row.combinable),
      exclusive: Boolean(row.exclusive),
      stackGroup: row.stack_group as string | null,
      fulfilments: columnFulfilment ?? (rule.fulfilments as Fulfilment[] | undefined) ?? [fulfilment],
      minimumCents: Number(row.min_subtotal_cents ?? 0) || (rule.minimumCents as number | undefined),
      productIds: rule.productIds as string[] | undefined,
      categoryIds: rule.categoryIds as string[] | undefined,
    });
  }
  if (couponCode && !couponMatched) {
    throw new OrderValidationError("That promo code isn't valid right now.", 400, "PROMO_CODE_INVALID");
  }
  return rules;
}

/**
 * The products a targeted promotion can be spent on, named the way the menu
 * names them.
 *
 * Read from the products table rather than kept beside the rule as a sentence,
 * because the two would drift the first time the owner renamed an item or
 * retargeted the offer — and the customer would then be told the code is good
 * for something the checkout refuses. A name that no longer resolves is dropped
 * rather than printed as an id.
 */
async function eligibleProductNames(promotion: PromotionRule): Promise<string[]> {
  const ids = promotion.productIds ?? [];
  if (!ids.length) return [];
  const rows = await getD1()
    .prepare(`SELECT id, name FROM products WHERE active = 1 AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ id: string; name: string }>();
  const names = new Map(rows.results.map((row) => [row.id, row.name]));
  // Ordered by the rule, not by the database, so the list reads the way the
  // offer was written.
  return ids.map((id) => names.get(id)).filter((name): name is string => Boolean(name));
}

/** "A, B or C" — an English list, because this ends up in a sentence. */
function listPhrase(items: string[], conjunction: "or" | "and" = "or"): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items[items.length - 1]}`;
}

/**
 * What to tell a customer whose code did not come off their total.
 *
 * The one thing this must never do is stay quiet. A checkout that says
 * "THANKS62 applied." beside an unchanged total has told the customer something
 * untrue, and they find out at the counter — which is where a C$3.99 thank-you
 * turns into an argument. So every way a coupon can fail to apply produces a
 * sentence naming the reason and, where there is one, the thing to do about it.
 *
 * The item wording is built from the promotion's own targeting (see
 * `eligibleProductNames`), so restricting an offer to different products changes
 * what the customer is told without anyone editing a string.
 */
async function describeCouponMiss(
  promotion: PromotionRule,
  lines: CartLinePrice[],
  fulfilment: Fulfilment,
  applied: AppliedPromotion[],
): Promise<string> {
  const code = promotion.code ?? "That code";
  const miss = explainPromotionMiss(lines, promotion, fulfilment, applied);
  if (miss?.reason === "fulfilment") {
    const only = miss.fulfilments.includes("delivery") ? "delivery" : "pickup";
    return `${code} is a ${only} offer, and this is a ${fulfilment} order.`;
  }
  if (miss?.reason === "minimum") {
    return `${code} needs an order of ${formatDeliveryMinimum(miss.minimumCents)} before tax. Add ${formatDeliveryMinimum(miss.shortfallCents)} more to use it.`;
  }
  if (miss?.reason === "items") {
    const names = await eligibleProductNames(promotion);
    return names.length
      ? `${code} can only be used on ${listPhrase(names)}. Add one to your order to use it.`
      : `${code} does not apply to anything in this order.`;
  }
  if (miss?.reason === "combination") {
    const other = listPhrase(applied.map((entry) => entry.name), "and");
    return `${code} cannot be combined with ${other || "another offer already on this order"}.`;
  }
  return `${code} did not apply to this order.`;
}

export class OrderValidationError extends Error {
  // Explicit fields rather than parameter properties: Node's strip-only type
  // loader cannot compile the latter, and it is what runs scripts/*.ts. The
  // payment reaper (R1.3) has to import this module to cancel stale orders.
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "ORDER_VALIDATION_FAILED") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// --- quoting ----------------------------------------------------------------

export type QuoteIssue = {
  /** Index into the submitted cart, or null for a problem with the order itself. */
  index: number | null;
  productId: string | null;
  code: string;
  message: string;
};

export type OrderQuote = {
  /** False when something would stop this cart being ordered as submitted. */
  ok: boolean;
  fulfilment: Fulfilment;
  currency: string;
  lines: Array<{
    index: number;
    productId: string;
    name: string;
    variationName: string | null;
    quantity: number;
    unitPriceCents: number;
    lineTotalCents: number;
  }>;
  totals: {
    menuSubtotalCents: number;
    discountCents: number;
    discountedMenuSubtotalCents: number;
    taxableSubtotalCents: number;
    nonTaxableSubtotalCents: number;
    taxCents: number;
    deliveryFeeCents: number;
    tipCents: number;
    totalCents: number;
    /**
     * The tender, applied after `totalCents` rather than inside it. HST and the
     * tip are computed on the whole bill and are not reduced by a penny of it —
     * see lib/gift-cards.ts on why that is a tax rule, not a preference.
     */
    giftCardAppliedCents: number;
    /** What the customer's card is actually charged. Zero is a valid answer. */
    amountDueCents: number;
  };
  taxRateBps: number;
  deliveryFeeTaxable: boolean;
  appliedPromotions: Array<{ id: string; name: string; discountCents: number }>;
  coupon: { code: string; accepted: boolean; message: string | null } | null;
  /** Null until a gift card code is entered. Never carries the code itself. */
  giftCard: GiftCardQuote | null;
  delivery: {
    minimumCents: number;
    /** How much more food is needed to reach the minimum. Zero once it is met. */
    shortfallCents: number;
    feeCents: number;
    meetsMinimum: boolean;
    /** Straight-line km from the store, once the address could be measured. */
    distanceKm: number | null;
  } | null;
  estimateMinutes: number;
  issues: QuoteIssue[];
};

/**
 * Prices a cart without creating anything.
 *
 * **The reason this exists as its own export.** The checkout page used to
 * compute its own subtotal, HST and total in the browser and label them
 * "estimated", because nothing on the server would tell it otherwise until the
 * order was submitted. Two implementations of tax arithmetic drift — and when
 * they do, the customer consents to one number and is charged another. This runs
 * the *same* pricing path `createOrder` runs, so the figure on the review screen
 * is the figure that will be charged, and there is no second implementation to
 * keep in step.
 *
 * **It reports rather than throws.** `createOrder` must refuse a bad cart
 * outright; a quote has to describe every problem at once so the cart can show
 * all of them (H-23) instead of surfacing them one refusal at a time. So
 * validation failures come back in `issues` with `ok: false`, and only genuinely
 * unusable input (no cart at all) throws.
 *
 * Read-only: no order, no payment, no idempotency key, nothing persisted.
 */
export async function quoteOrder(
  body: OrderRequest,
  context: Pick<CreateOrderContext, "policy"> = websiteOrderContext(),
  edit?: KeptOrder,
): Promise<OrderQuote> {
  return (await priceQuote(body, context, edit)).quote;
}

/** One quoted line as the server validated it, with the snapshot the order would store. */
export type QuotedItemDetail = {
  /** Index into the submitted cart. */
  index: number;
  productId: string;
  productName: string;
  variationName: string | null;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  /** Exactly what `order_items.snapshot_json` would hold — what the ticket and emails describe. */
  snapshot: Record<string, unknown>;
  instructions: string | null;
};

/**
 * The quote, plus the validated snapshot of every line that passed.
 *
 * For a read-back that must describe the order in the same words as the
 * kitchen ticket and the confirmation email: those are rendered from these
 * snapshots by lib/order-presentation.ts, so describing a quote from anything
 * else would let what the caller hears drift from what the kitchen makes.
 */
export async function quoteOrderDetailed(
  body: OrderRequest,
  context: Pick<CreateOrderContext, "policy"> = websiteOrderContext(),
): Promise<{ quote: OrderQuote; items: QuotedItemDetail[]; itemsValid: boolean }> {
  const { quote, items, itemIndexes, itemsValid } = await priceQuote(body, context);
  return {
    quote,
    // Whether the cart's items validated together. A problem with the order
    // as a whole (the store is closed) is reported with no line index, as a
    // problem with the items as a whole is, and only this tells them apart.
    itemsValid,
    items: items.map((item, position) => ({
      index: itemIndexes[position],
      productId: item.productId,
      productName: item.productName,
      variationName: item.variationName,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      lineTotalCents: item.unitPriceCents * item.quantity,
      snapshot: item.snapshot,
      instructions: item.instructions,
    })),
  };
}

/**
 * Whether an address can be delivered to *with this cart*, deciding the
 * subtotal and free delivery from the cart's lines as the server prices them.
 *
 * The voice tool's `check_delivery_address` uses this so that its only input is
 * an address: the minimum and the fee come from `validateItems`, never from a
 * number the caller (or the model) supplies. Lines that cannot be delivered do
 * not count towards the minimum, exactly as they could not on an order. An
 * empty cart is a subtotal of zero.
 */
export async function checkCartDeliveryEligibility(
  body: Pick<OrderRequest, "items" | "address">,
  context: Pick<CreateOrderContext, "policy"> = websiteOrderContext(),
): Promise<DeliveryEligibilityCheck> {
  const items = body.items?.length
    ? (await priceQuote({ items: body.items, fulfilment: "delivery", tip: { type: "none" } }, context)).items
    : [];
  return checkDeliveryEligibility({
    address: body.address,
    menuSubtotalCents: items.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0),
    items,
  });
}

async function priceQuote(
  body: OrderRequest,
  context: Pick<CreateOrderContext, "policy">,
  edit?: KeptOrder,
): Promise<{ quote: OrderQuote; items: ValidatedItem[]; itemIndexes: number[]; itemsValid: boolean }> {
  await ensureDatabase();
  const policy = resolveOrderPolicy(context);
  const fulfilment: Fulfilment = body.fulfilment === "delivery" ? "delivery" : "pickup";
  const [ordering, delivery, taxTips, operations, business] = await Promise.all([
    getSetting<OrderingSetting>("ordering"),
    getSetting<DeliverySetting>("delivery"),
    getSetting<TaxTipSetting>("taxAndTips"),
    getSetting<OperationSetting>("operations"),
    getSetting<BusinessSetting>("business"),
  ]);
  // The fee depends on how far the address is, so a quote with a complete
  // address measures it the way the order will. Without one it shows the base
  // fee, and the order is priced again from the real distance when placed.
  const deliveryDistanceKm = fulfilment === "delivery"
    ? await quotedDeliveryDistance(body.address, delivery, business)
    : null;
  const quotedDeliveryFeeCents = deliveryFeeFor(delivery, deliveryDistanceKm);

  const issues: QuoteIssue[] = [];
  const submitted = body.items ?? [];
  if (!submitted.length) throw new OrderValidationError("Your cart is empty.");
  if (submitted.length > 50) throw new OrderValidationError("Your cart is too large.");

  // The happy path is one call. Only when it refuses do we pay for per-line
  // validation to find out *which* lines are the problem — that is the rare
  // case, and it keeps `validateItems` (the most safety-critical function here)
  // completely unchanged rather than reworked to collect errors.
  let items: ValidatedItem[] = [];
  let itemIndexes: number[] = [];
  let itemsValid = true;
  try {
    items = await validateItems(submitted, fulfilment, operations, policy.allowStaffOnlyItems, body.schedule?.type === "scheduled" ? body.schedule.scheduledFor : undefined, edit?.items);
    itemIndexes = submitted.map((_, index) => index);
  } catch (cartError) {
    itemsValid = false;
    for (const [index, line] of submitted.entries()) {
      try {
        const [validated] = await validateItems([line], fulfilment, operations, policy.allowStaffOnlyItems, body.schedule?.type === "scheduled" ? body.schedule.scheduledFor : undefined, edit?.items);
        items.push(validated);
        itemIndexes.push(index);
      } catch (error) {
        issues.push({
          index,
          productId: line.productId ?? null,
          code: error instanceof OrderValidationError ? error.code : "ITEM_UNAVAILABLE",
          message: error instanceof Error ? error.message : "This item cannot be ordered.",
        });
      }
    }
    if (!issues.length) issues.push({ index: null, productId: null, code: "ORDER_VALIDATION_FAILED", message: cartError instanceof Error ? cartError.message : "This cart cannot be ordered." });
  }

  const couponCode = normalizeCouponCode(body.couponCode);
  let promotions: PromotionRule[] = [];
  let coupon: OrderQuote["coupon"] = null;
  try {
    promotions = await activePromotions(fulfilment, couponCode, edit?.promotionIds);
    if (couponCode) coupon = { code: couponCode, accepted: true, message: null };
  } catch (error) {
    // A bad code must not stop the rest of the cart being priced — the customer
    // needs to see their total *and* that the code did not apply.
    promotions = await activePromotions(fulfilment, null, edit?.promotionIds);
    coupon = {
      code: couponCode ?? "",
      accepted: false,
      message: error instanceof Error ? error.message : "That promo code isn't valid right now.",
    };
  }
  if (fulfilment === "delivery" && items.some((item) => item.freeDelivery)) {
    promotions.push({
      id: "included-free-delivery",
      name: "Included free delivery",
      type: "free_delivery",
      amount: 0,
      priority: 10_000,
      combinable: true,
      exclusive: false,
    });
  }

  const cartLines: CartLinePrice[] = items.map((item) => ({
    id: item.id,
    productId: item.productId,
    categoryId: item.categoryId,
    quantity: item.quantity,
    unitPriceCents: item.unitPriceCents,
    taxable: item.taxable,
    promotionEligible: item.promotionEligible,
  }));

  let price;
  try {
    price = priceCart({
      lines: cartLines,
      promotions,
      fulfilment,
      deliveryFeeCents: quotedDeliveryFeeCents,
      taxRateBps: taxTips.taxRateBps,
      deliveryFeeTaxable: delivery.feeTaxable,
      tip: taxTips.tippingEnabled ? body.tip ?? { type: "none" } : { type: "none" },
      customTipMaxCents: taxTips.customTipMaxCents,
      customTipMaxBasisBps: taxTips.customTipMaxBasisBps,
    });
  } catch (error) {
    // Almost always the tip: a custom amount above the configured ceiling. Report
    // it and price the cart without one rather than returning no total at all.
    issues.push({
      index: null,
      productId: null,
      code: "TIP_INVALID",
      message: error instanceof Error ? error.message : "That tip could not be applied.",
    });
    price = priceCart({
      lines: cartLines,
      promotions,
      fulfilment,
      deliveryFeeCents: quotedDeliveryFeeCents,
      taxRateBps: taxTips.taxRateBps,
      deliveryFeeTaxable: delivery.feeTaxable,
      tip: { type: "none" },
    });
  }

  // A code that matched a live promotion but came off nothing.
  //
  // `activePromotions` answers "is this a real code", which is not the question
  // the customer is asking — they are asking whether it took anything off. A
  // targeted offer (THANKS62 is only good on garlic bread or a drink) matches
  // the cart at neither step and is dropped in silence by `applyPromotions`, so
  // without this the review screen reads "THANKS62 applied." above an unchanged
  // total. The order is still placeable: the coupon is reported as not applied,
  // the discount is genuinely zero, and nobody is stopped from buying dinner
  // over a C$3.99 thank-you they can use next time.
  const acceptedCoupon = coupon?.accepted ? coupon : null;
  if (acceptedCoupon) {
    const couponRule = promotions.find((rule) => rule.code === acceptedCoupon.code);
    const missed = couponRule && !price.appliedPromotions.some((entry) => entry.id === couponRule.id);
    if (missed) {
      coupon = {
        code: acceptedCoupon.code,
        accepted: false,
        message: await describeCouponMiss(couponRule, cartLines, fulfilment, price.appliedPromotions),
      };
    }
  }

  // The gift card, priced against the finished total — after HST, after the
  // delivery fee, after the tip. Reported rather than thrown, so a customer
  // whose card turns out to be empty finds out on this screen rather than at the
  // counter, and sees the rest of their total while they deal with it.
  const giftCardResult = await resolveGiftCard(body.giftCardCode, price.totalCents);
  const giftCardAppliedCents = giftCardResult?.quote.appliedCents ?? 0;
  /**
   * A refused card blocks the order, unlike a refused coupon.
   *
   * The two differ because `createOrder` treats them differently, and `ok` has
   * to mean "this will be accepted". A coupon that comes off nothing still
   * leaves a placeable order at full price; a gift card that cannot be used is
   * refused outright there, rather than quietly charging the customer the whole
   * bill. Without this the checkout would enable a button guaranteed to fail —
   * the same class of problem as quoting a time the store is shut.
   *
   * The message is the card's own, and the box it appears beside has a Remove
   * button, so clearing it is one tap rather than a puzzle.
   */
  if (giftCardResult && !giftCardResult.quote.accepted) {
    issues.push({
      index: null,
      productId: null,
      code: "GIFT_CARD_UNAVAILABLE",
      message: giftCardResult.quote.message ?? "That gift card could not be used on this order.",
    });
  }

  // The delivery minimum is checked against the pre-tax menu subtotal, so a
  // customer cannot reach it with the fee or a tip. Reported as a shortfall
  // rather than a refusal: "add $4.01 more" is actionable, "not eligible" is not.
  let deliveryQuote: OrderQuote["delivery"] = null;
  if (fulfilment === "delivery") {
    const shortfall = Math.max(0, (delivery.minimumCents ?? 0) - price.menuSubtotalCents);
    deliveryQuote = {
      minimumCents: delivery.minimumCents ?? 0,
      shortfallCents: shortfall,
      feeCents: price.deliveryFeeCents,
      meetsMinimum: shortfall === 0,
      distanceKm: deliveryDistanceKm === null ? null : Math.round(deliveryDistanceKm * 10) / 10,
    };
    if (shortfall > 0) {
      issues.push({
        index: null,
        productId: null,
        code: "DELIVERY_BELOW_MINIMUM",
        message: `Delivery orders must be at least ${formatDeliveryMinimum(delivery.minimumCents)} before tax. Add ${formatDeliveryMinimum(shortfall)} more to your order.`,
      });
    }
  }

  if (!ordering.enabled || ordering.paused) {
    issues.push({ index: null, productId: null, code: "ORDERING_PAUSED", message: ordering.pauseMessage });
  }
  if (
    (fulfilment === "pickup" && !ordering.pickupEnabled) ||
    (fulfilment === "delivery" && !ordering.deliveryEnabled)
  ) {
    issues.push({
      index: null,
      productId: null,
      code: "FULFILMENT_UNAVAILABLE",
      message: `${fulfilment === "delivery" ? "Delivery" : "Pickup"} ordering is currently unavailable.`,
    });
  }

  // The payment method, checked against the same rules `createOrder` applies.
  //
  // These were missed on the first pass and the quote said `ok: true` for a
  // delivery order paying at the store, which the API refuses outright. Same
  // class of bug as the schedule check: `ok` has to mean "this will be
  // accepted", and every rule `createOrder` enforces has to be mirrored here or
  // the review screen enables a button that cannot work.
  //
  // Only checked when a payment method was actually named — the cart is quoted
  // long before the customer has chosen one.
  //
  // The caller's policy applies here exactly as it does in `createOrder`.
  // Mirroring the rule without the till's exemption is how every phone delivery
  // at the till was quoted `ok: false`, which greyed out "Send & print" — so a
  // delivery could not be sent, and its ticket never printed for the driver.
  const paymentRefusal = body.paymentMethod === "pay_at_store" || body.paymentMethod === "online"
    ? paymentMethodRefusal(body.paymentMethod, fulfilment, ordering, policy) ??
      payAtStoreLimitRefusal(body.paymentMethod, Math.max(0, price.totalCents - giftCardAppliedCents), policy)
    : null;
  if (paymentRefusal) {
    issues.push({
      index: null,
      productId: null,
      code: "PAYMENT_METHOD_UNAVAILABLE",
      message: paymentRefusal,
    });
  }
  if (!policy.allowCodes && (hasCode(body.couponCode) || hasCode(body.giftCardCode))) {
    issues.push({
      index: null,
      productId: null,
      code: "CODES_NOT_ACCEPTED",
      message: "Promo codes and gift cards cannot be used on this order.",
    });
  }
  if (body.paymentMethod === "online" && !paymentRefusal && !(await cloverCheckoutConfigured())) {
    issues.push({
      index: null,
      productId: null,
      code: "PAYMENT_SETUP_REQUIRED",
      message: "Online payment is ready for the restaurant's Clover credentials. No payment was taken.",
    });
  }

  const estimateMinutes =
    fulfilment === "delivery" ? ordering.deliveryEstimateMinutes ?? 30 : ordering.pickupEstimateMinutes;

  // `ok` has to mean "this will be accepted", not "the arithmetic worked". A
  // quote that says yes to a time the store is shut leaves the review screen
  // enabling a button guaranteed to fail — the same class of problem as quoting
  // the wrong total, just further down the funnel.
  //
  // Checked unconditionally, and defaulting to ASAP exactly as `createOrder`
  // does when no schedule is supplied. An earlier version only checked when a
  // schedule was present, which meant a quote with none omitted the check that
  // `createOrder` would then apply anyway — and at 4am, with the store shut, the
  // quote said yes to an order the API refused.
  // The time this order is *for*. For a scheduled order that is the chosen slot;
  // for ASAP it is now plus the current lead time.
  const wantedAt =
    body.schedule?.type === "scheduled" && Number.isSafeInteger(body.schedule.scheduledFor)
      ? Number(body.schedule.scheduledFor)
      : Date.now() + estimateMinutes * 60_000;

  // H-08, checked first and independently of the schedule.
  //
  // Order matters here. Both checks can fail at once — during a holiday the
  // store is also outside its weekly hours — and "we are closed for Christmas"
  // is a far more useful thing to be told than "that time is outside the
  // restaurant's configured hours". Running the closure check inside the same
  // try as `validateSchedule` meant the schedule error was thrown first and the
  // closure was never looked at, so the customer got the unhelpful message.
  const closure = closureFor(wantedAt, await loadActiveClosures(), fulfilment);
  if (closure) {
    issues.push({ index: null, productId: null, code: "STORE_CLOSED", message: closureMessage(closure) });
  }

  try {
    const hours = await getSetting<Array<{ weekday: number; openMinute: number; closeMinute: number }>>("hours");
    const schedule = validateSchedule(body.schedule ?? { type: "asap" }, estimateMinutes, hours);
    assertBeforeLastOrderCutoff(schedule.type, hours, ordering, policy.bypassLastOrderCutoff);
  } catch (error) {
    // Suppressed when a closure already explained it: two refusals for one cause
    // reads as two separate problems to fix.
    if (!closure) {
      issues.push({
        index: null,
        productId: null,
        code: error instanceof OrderValidationError ? error.code : "SCHEDULE_INVALID",
        message: error instanceof Error ? error.message : "That order time cannot be accepted.",
      });
    }
  }

  const quote: OrderQuote = {
    ok: issues.length === 0,
    fulfilment,
    currency: "CAD",
    lines: items.map((item, index) => ({
      index: itemIndexes[index],
      productId: item.productId,
      name: item.productName,
      variationName: item.variationName,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      lineTotalCents: item.unitPriceCents * item.quantity,
    })),
    totals: {
      menuSubtotalCents: price.menuSubtotalCents,
      discountCents: price.discountCents,
      discountedMenuSubtotalCents: price.discountedMenuSubtotalCents,
      taxableSubtotalCents: price.taxableSubtotalCents,
      nonTaxableSubtotalCents: price.nonTaxableSubtotalCents,
      taxCents: price.taxCents,
      deliveryFeeCents: price.deliveryFeeCents,
      tipCents: price.tipCents,
      totalCents: price.totalCents,
      giftCardAppliedCents,
      amountDueCents: Math.max(0, price.totalCents - giftCardAppliedCents),
    },
    taxRateBps: taxTips.taxRateBps,
    deliveryFeeTaxable: Boolean(delivery.feeTaxable),
    appliedPromotions: price.appliedPromotions.map((entry) => ({
      id: entry.id,
      name: entry.name,
      discountCents: entry.discountCents,
    })),
    coupon,
    giftCard: giftCardResult?.quote ?? null,
    delivery: deliveryQuote,
    estimateMinutes,
    issues,
  };
  return { quote, items, itemIndexes, itemsValid };
}

// `origin` used to be a parameter here: Stripe's success_url was built per
// session and needed the caller's host. Clover's return URL is configured once
// in its merchant dashboard and is the same for every order, so there is nothing
// left for a request origin to influence — the browser stashes the tracking
// credentials before redirecting instead (see /order/return).
/**
 * Creates an order.
 *
 * `context` carries what only a trusted caller may decide — the channel and
 * every privilege beyond the website's (lib/order-policy.ts). It is
 * deliberately a second argument rather than fields on `OrderRequest`: the
 * public route hands the parsed request body straight to `createOrder`, so
 * anything reachable from `body` is settable by whoever is on the internet.
 * `channel: "walk_in"` from a stranger would make the owner's in-store figures a
 * fiction, and a staff contact policy would let them skip giving an email
 * address. The public route passes no context and gets the website's policy.
 */
export async function createOrder(body: OrderRequest, context: CreateOrderContext = websiteOrderContext()) {
  await ensureDatabase();
  const policy = resolveOrderPolicy(context);
  const idempotencyKey = body.idempotencyKey?.trim() ?? "";
  if (idempotencyKey.length < 20 || idempotencyKey.length > 200) {
    throw new OrderValidationError("A valid checkout idempotency key is required.");
  }
  const keyHash = await hashOpaqueToken(`order:${idempotencyKey}`);
  const now = Date.now();
  const reservation = await getD1()
    .prepare(
      `INSERT INTO idempotency_keys (key_hash, scope, status, expires_at, created_at)
       VALUES (?, 'order.create', 'pending', ?, ?) ON CONFLICT(key_hash) DO NOTHING`,
    )
    .bind(keyHash, now + 24 * 60 * 60 * 1000, now)
    .run();
  if (!reservation.meta.changes) {
    const existing = await getD1()
      .prepare("SELECT resource_id, status FROM idempotency_keys WHERE key_hash = ?")
      .bind(keyHash)
      .first<{ resource_id: string | null; status: string }>();
    // C-07: a reserved-but-unresolved key means a concurrent submission of the same
    // checkout attempt is still running. That is transient, not terminal — the caller
    // must keep its key and retry, so we throw before the try block (which would
    // otherwise release the key the in-flight request still owns).
    if (!existing?.resource_id) {
      throw new OrderValidationError(
        "This checkout is still being processed. Wait a moment and try again.",
        409,
        "CHECKOUT_IN_PROGRESS",
      );
    }
    // Terminal duplicate: the order exists. Return enough of it for the customer to
    // recognise their order and stop retrying. Tracking/feedback tokens are stored
    // only as hashes and are deliberately not recoverable here.
    const order = await getD1()
      .prepare(
        `SELECT order_number, status, payment_status, estimated_for, total_cents
         FROM orders WHERE id = ?`,
      )
      .bind(existing.resource_id)
      .first<Record<string, unknown>>();
    return {
      duplicate: true,
      orderId: existing.resource_id,
      orderNumber: order?.order_number ?? null,
      status: order?.status ?? null,
      paymentStatus: order?.payment_status ?? null,
      estimateAt: order?.estimated_for ?? null,
      totalCents: order?.total_cents ?? null,
      message: "This checkout was already submitted, so we did not place a second order.",
    };
  }
  try {
    // A declined inline payment remains in the audit trail and still owns its
    // payment key. Old browser tabs can keep that key after a decline. Return a
    // definitive decline before inserting another payment, so the browser can
    // renew the attempt instead of hitting payments_idempotency_uq.
    const declinedAttempt = await getD1()
      .prepare(`SELECT p.id FROM payments p JOIN orders o ON o.id = p.order_id
                WHERE p.idempotency_key = ? AND p.provider = 'clover'
                  AND p.status = 'declined' AND p.provider_reference IS NULL
                  AND o.status = 'cancelled' AND o.payment_status = 'failed'`)
      .bind(idempotencyKey)
      .first<{ id: string }>();
    if (declinedAttempt) {
      throw new OrderValidationError(
        "The previous card attempt was declined. Please try again with another card, or pay at the store.",
        402,
        "PAYMENT_DECLINED",
      );
    }
    const customer = normalizeCustomer(body.customer, policy.contactPolicy);
    const fulfilment = body.fulfilment;
    if (fulfilment !== "pickup" && fulfilment !== "delivery") {
      throw new OrderValidationError("Choose pickup or delivery.");
    }
    const [ordering, delivery, taxTips, operations, hours, business] = await Promise.all([
      getSetting<OrderingSetting>("ordering"),
      getSetting<DeliverySetting>("delivery"),
      getSetting<TaxTipSetting>("taxAndTips"),
      getSetting<OperationSetting>("operations"),
      getSetting<Array<{ weekday: number; openMinute: number; closeMinute: number }>>("hours"),
      getSetting<BusinessSetting>("business"),
    ]);
    if (!ordering.enabled || ordering.paused) {
      throw new OrderValidationError(ordering.pauseMessage, 409, "ORDERING_PAUSED");
    }
    if ((fulfilment === "pickup" && !ordering.pickupEnabled) || (fulfilment === "delivery" && !ordering.deliveryEnabled)) {
      throw new OrderValidationError(`${fulfilment} ordering is currently unavailable.`, 409);
    }
    const paymentMethod = body.paymentMethod;
    // Trimmed to a bounded string: it is forwarded to Clover, so an oversized or
    // whitespace-only value should be rejected here rather than becoming a
    // confusing failure at the charge call.
    const paymentToken = typeof body.paymentToken === "string" ? body.paymentToken.trim() : "";
    if (paymentToken.length > 500) {
      throw new OrderValidationError("That payment could not be read.", 400, "INVALID_PAYMENT_TOKEN");
    }
    if (paymentMethod !== "pay_at_store" && paymentMethod !== "online") {
      throw new OrderValidationError("Choose an available payment method.");
    }
    // Paying on collection is decided by the caller's policy, never the request
    // body. The website allows it on pickup (when the website setting does) and
    // to the driver at the door, both up to `payAtStoreLimitCents`, so what a
    // stranger can leave unpaid is capped. The till's policy
    // (`allowPayOnDelivery`, `payAtStorePickup: "always"`, no limit) is the
    // counter's own call with the customer on the line. Both are trusted context
    // arguments set after authentication — see lib/order-policy.ts.
    const paymentRefusal = paymentMethodRefusal(paymentMethod, fulfilment, ordering, policy);
    if (paymentRefusal) throw new OrderValidationError(paymentRefusal);
    if (!policy.allowCodes && (hasCode(body.couponCode) || hasCode(body.giftCardCode))) {
      throw new OrderValidationError("Promo codes and gift cards cannot be used on this order.", 400, "CODES_NOT_ACCEPTED");
    }
    if (paymentMethod === "online" && !(await cloverCheckoutConfigured())) {
      throw new OrderValidationError(
        "Online payment is ready for the restaurant's Clover credentials. No payment was taken.",
        503,
        "PAYMENT_SETUP_REQUIRED",
      );
    }
    const deliveryAddress = fulfilment === "delivery" ? normalizeDeliveryAddress(body.address) : null;
    // A driver with no number to call is a delivery that fails at the door. The
    // website asks every customer for a phone number, but the counter does not
    // (see normalizeCustomer on why demanding one at a counter produces junk), so
    // the requirement is reinstated for the one case that cannot do without it.
    if (fulfilment === "delivery" && !customer.phone) {
      throw new OrderValidationError("A delivery needs a phone number the driver can call.");
    }
    const items = await validateItems(body.items, fulfilment, operations, policy.allowStaffOnlyItems, body.schedule?.type === "scheduled" ? body.schedule.scheduledFor : undefined);
    const cartLines: CartLinePrice[] = items.map((item) => ({
      id: item.id,
      productId: item.productId,
      categoryId: item.categoryId,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      taxable: item.taxable,
      promotionEligible: item.promotionEligible,
    }));
    const couponCode = normalizeCouponCode(body.couponCode);
    const promotions = await activePromotions(fulfilment, couponCode);
    if (fulfilment === "delivery" && items.some((item) => item.freeDelivery)) {
      promotions.push({
        id: "included-free-delivery",
        name: "Included free delivery",
        type: "free_delivery",
        amount: 0,
        priority: 10_000,
        combinable: true,
        exclusive: false,
      });
    }
    // Enforced before any order or payment is created, by the same check a
    // caller can run before there is an order. The address was normalized
    // above and delivery is known to be enabled, so the refusal here is always
    // about where the address is or the cart's size. Run before pricing because
    // the fee is set by how far away the address is.
    let deliveryDistanceKm: number | null = null;
    if (fulfilment === "delivery" && deliveryAddress) {
      const eligibility = await checkDeliveryEligibility(
        { address: deliveryAddress, menuSubtotalCents: menuSubtotalOf(items), items },
        { ordering, delivery, business },
      );
      if (!eligibility.eligible) {
        throw new OrderValidationError(eligibility.message ?? "", 422, "DELIVERY_ADDRESS_INELIGIBLE");
      }
      deliveryDistanceKm = eligibility.distanceKm;
      if (eligibility.address?.line1) deliveryAddress.line1 = eligibility.address.line1;
    }
    const price = priceCart({
      lines: cartLines,
      promotions,
      fulfilment,
      deliveryFeeCents: deliveryFeeFor(delivery, deliveryDistanceKm),
      taxRateBps: taxTips.taxRateBps,
      deliveryFeeTaxable: delivery.feeTaxable,
      tip: taxTips.tippingEnabled ? body.tip ?? { type: "none" } : { type: "none" },
      customTipMaxCents: taxTips.customTipMaxCents,
      customTipMaxBasisBps: taxTips.customTipMaxBasisBps,
    });
    const estimateMinutes = fulfilment === "delivery"
      ? ordering.deliveryEstimateMinutes ?? 30
      : ordering.pickupEstimateMinutes;
    // H-08, before the schedule check rather than after it. During a holiday both
    // fail, and "we are closed for Christmas" is far more useful than "that time
    // is outside the restaurant's configured hours". Judged against the time the
    // order is *for*, so a Christmas Day pickup ordered on the Monday is caught
    // on the Monday.
    const wantedAt =
      body.schedule?.type === "scheduled" && Number.isSafeInteger(body.schedule.scheduledFor)
        ? Number(body.schedule.scheduledFor)
        : Date.now() + estimateMinutes * 60_000;
    const closure = closureFor(wantedAt, await loadActiveClosures(), fulfilment);
    if (closure) {
      throw new OrderValidationError(closureMessage(closure), 409, "STORE_CLOSED");
    }
    const schedule = validateSchedule(body.schedule, estimateMinutes, hours);
    assertBeforeLastOrderCutoff(schedule.type, hours, ordering, policy.bypassLastOrderCutoff);

    /**
     * The gift card, resolved last — immediately before anything is written.
     *
     * Deliberately after every other check, so the window between reading the
     * balance and reserving it is as short as it can be. The reservation itself
     * is what actually makes this safe; this only keeps the common case from
     * needing it.
     */
    const giftCardResult = await resolveGiftCard(body.giftCardCode, price.totalCents);
    if (giftCardResult && !giftCardResult.quote.accepted) {
      // Refused rather than quietly ignored. The review screen said the card
      // would pay part of this bill; charging the full amount because the card
      // turned out to be empty is charging someone more than they agreed to.
      throw new OrderValidationError(
        giftCardResult.quote.message ?? "That gift card could not be used on this order.",
        422,
        "GIFT_CARD_UNAVAILABLE",
      );
    }
    const giftCardId = giftCardResult?.giftCardId ?? null;
    const giftCardAppliedCents = giftCardResult?.quote.appliedCents ?? 0;
    const amountDueCents = Math.max(0, price.totalCents - giftCardAppliedCents);

    /**
     * The customer consented to a number. This is the check that they are not
     * charged a different one.
     *
     * A checkout left open while a promotion expires, or a gift card drained by
     * whoever else holds the code, both end with a total higher than the one on
     * the review screen. Without this the order would simply be created at the
     * new price and the card charged for it. Customer checkout and the till
     * send their reviewed amount; an increase is refused so they can review
     * a fresh quote before collecting payment.
     */
    const expectedAmountDueCents = Number(body.expectedAmountDueCents);
    if (Number.isSafeInteger(expectedAmountDueCents) && amountDueCents > expectedAmountDueCents) {
      throw new OrderValidationError(
        "The total for this order changed while you were checking out. Please review it and try again.",
        409,
        "TOTAL_CHANGED",
      );
    }
    // Checked here, once the bill is priced, and before an order number is
    // taken. See `payAtStoreLimitCents` in lib/order-policy.ts.
    const payAtStoreLimit = payAtStoreLimitRefusal(paymentMethod, amountDueCents, policy);
    if (payAtStoreLimit) throw new OrderValidationError(payAtStoreLimit, 400, "PAY_ONLINE_REQUIRED");

    const sequence = await getD1()
      .prepare(
        "UPDATE order_sequences SET current_number = current_number + 1 WHERE key = 'public_order' RETURNING current_number",
      )
      .first<{ current_number: number }>();
    if (!sequence) throw new Error("Order number sequence is unavailable");
    const orderId = crypto.randomUUID();
    const orderNumber = `P62-${sequence.current_number}`;
    const trackingToken = generateOpaqueToken();
    const feedbackToken = generateOpaqueToken();
    const trackingTokenHash = await hashOpaqueToken(trackingToken);
    const feedbackTokenHash = await hashOpaqueToken(feedbackToken);
    // Only a trusted caller can say this is anything but a website order — see
    // lib/order-policy.ts on why it is not reachable from the request body.
    const channel = policy.channel;
    // Where the order came from, as opposed to where it was taken. A phone or
    // counter order has nothing to attribute and the till sends nothing; a
    // website order carries whatever campaign brought the customer here.
    const attribution = policy.recordAttribution ? normalizeAttribution(body.attribution) : null;
    /**
     * A gift card that covers the whole bill leaves nothing for Clover to do.
     *
     * There is no card to charge, no session to create, no webhook to wait for
     * and nothing for the reaper to cancel through — so the order is live the
     * moment it commits, exactly like the pay-at-store path. Sending a zero to
     * Clover instead would be a call that can only fail, and an order stuck in
     * `awaiting_payment` waiting for a confirmation that can never arrive.
     */
    const fullyCoveredByGiftCard = giftCardAppliedCents > 0 && amountDueCents === 0;
    const settledOnCreation = paymentMethod !== "online" || fullyCoveredByGiftCard;
    const orderStatus = settledOnCreation ? "received" : "awaiting_payment";
    const paymentStatus = fullyCoveredByGiftCard
      ? "paid"
      : paymentMethod === "online"
        ? "awaiting_checkout"
        : "pending_at_store";
    const paymentProvider = fullyCoveredByGiftCard
      ? "gift_card"
      : paymentMethod === "online"
        ? "clover"
        : "store";
    // An online order's notifications are parked until Clover confirms payment:
    // confirming an order nobody paid for, and calling the kitchen about it, are
    // both worse than saying nothing. The webhook releases them.
    //
    // `pending_provider_setup` is the no-credentials state. It exists so that a
    // deployment without a provider does not burn every row's retry budget and
    // bury real notifications in `failed` — the dispatcher leaves these alone
    // until something can actually deliver.
    const outboxStatus = !settledOnCreation
      ? "waiting_payment"
      : (await anyProviderConfigured())
        ? "pending"
        : "pending_provider_setup";
    const operationsBatch: D1PreparedStatement[] = [
      getD1()
        .prepare(
          `INSERT INTO orders
           (id, order_number, tracking_token_hash, feedback_token_hash, customer_name, customer_phone,
            customer_email, fulfilment, channel, status, payment_status, payment_method, schedule_type,
            scheduled_for, estimated_for, address_json, instructions, attribution_json, pricing_json,
            subtotal_cents, discount_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
            gift_card_applied_cents, gift_card_id, acknowledged_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          orderId,
          orderNumber,
          trackingTokenHash,
          feedbackTokenHash,
          customer.name,
          customer.phone,
          customer.email,
          fulfilment,
          channel,
          orderStatus,
          paymentStatus,
          paymentMethod,
          schedule.type,
          schedule.scheduledFor,
          schedule.estimatedFor,
          deliveryAddress ? JSON.stringify(deliveryAddress) : null,
          cleanInstructions(body.address?.instructions),
          attribution ? JSON.stringify(attribution) : null,
          JSON.stringify(price),
          price.menuSubtotalCents,
          price.discountCents,
          price.taxCents,
          price.deliveryFeeCents,
          price.tipCents,
          // Unchanged by the gift card: the bill is the bill, and the HST on it
          // is charged in full. What the card pays sits in its own column.
          price.totalCents,
          giftCardAppliedCents,
          giftCardId,
          // The employee who entered a walk-in is already standing in front of
          // that order. Treating it as unseen creates a false acknowledgement
          // alarm for an order the restaurant itself just accepted.
          policy.alertRestaurant ? null : now,
          now,
          now,
        ),
      getD1()
        .prepare(
          `INSERT INTO payments
           (id, order_id, provider, method, status, amount_cents, currency, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'CAD', ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          orderId,
          paymentProvider,
          paymentMethod,
          // A bill a gift card has already settled has nothing left to capture.
          fullyCoveredByGiftCard ? "captured" : "pending",
          // **What is actually charged**, not what the order costs. This is the
          // number the existing refund ceiling is measured against
          // (`validateRefundAmount`), and it must be, or a partly gift-carded
          // order could be refunded to a card for more than that card ever paid.
          // `payments_amount_nonneg` permits the zero a fully covered order
          // writes; the row exists so the reconciliation trail is unbroken.
          amountDueCents,
          idempotencyKey,
          now,
          now,
        ),
      getD1()
        .prepare(
          `INSERT INTO order_events
           (id, order_id, previous_status, next_status, actor_type, actor_id, note, created_at)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          orderId,
          orderStatus,
          // The server validated it either way; an AI-taken order also names
          // the voice session that placed it, so it can be traced to its call.
          // Every other order keeps the 'system' creation event it always had.
          policy.actorType === "ai_receptionist" ? "ai_receptionist" : "system",
          policy.actorType === "ai_receptionist" ? context.actorId ?? null : null,
          fullyCoveredByGiftCard
            ? `Order paid in full by gift card ending ${giftCardResult?.quote.suffix ?? "????"}`
            : settledOnCreation
              ? "Order accepted after server validation"
              : "Order validated; waiting for Clover payment",
          now,
        ),
      // H-09: the post-order feedback request. Queued here rather than when the
      // order completes, for the same reason the tracking token is — the
      // feedback token cannot be recovered later, `orders` keeps only its hash,
      // and the link in the customer's confirmation has to keep working, so
      // minting a fresh one at completion is not an option.
      //
      // It sits in `waiting_completion` until staff actually complete the order,
      // at which point it is released with the configured delay. An order that
      // never completes leaves an inert row that no dispatcher will ever claim.
      getD1()
        .prepare(
          "UPDATE idempotency_keys SET resource_id = ?, status = 'completed' WHERE key_hash = ?",
        )
        .bind(orderId, keyHash),
    ];
    /**
     * Reserving the gift card balance, inside the transaction that creates the
     * order.
     *
     * It has to be this batch and no other. A hold taken before it would strand
     * money if the order failed to commit; one taken after would leave a window
     * in which the order exists against a balance somebody else could spend
     * first. `holdGiftCardStatements` deliberately has no `WHERE balance >= ?`
     * guard — the `gift_cards_balance_nonneg` constraint aborts this whole batch
     * instead, which is the only outcome that keeps the order and the money in
     * agreement. See lib/gift-card-store.ts.
     */
    if (giftCardId && giftCardAppliedCents > 0) {
      operationsBatch.push(
        ...holdGiftCardStatements({
          giftCardId,
          orderId,
          amountCents: giftCardAppliedCents,
          actorType: policy.actorType === "staff" ? "staff" : "customer",
          actorId: context.staffUserId ?? null,
          note: `Held against order ${orderNumber}`,
          now,
        }),
      );
      // An order that is live the instant it commits — pay at store, or a bill
      // the card covered outright — never passes through `applyPaymentApproved`,
      // so its hold has to be resolved here or it is never resolved at all.
      //
      // A millisecond after the hold, not the same instant. The ledger is read
      // by timestamp, and two rows sharing one fall back to sorting by their
      // random UUIDs — which puts "spent" above "reserved" about half the time,
      // on the one screen whose entire job is explaining where a balance went.
      if (settledOnCreation) {
        operationsBatch.push(...captureGiftCardStatements(orderId, now + 1));
      }
    }

    // A customer order needs to get the restaurant's attention. A walk-in order
    // was entered by the restaurant itself and is printed from that same tap, so
    // ringing the kitchen phone to tell staff about their own action is both
    // redundant and disruptive. Phone orders retain the alert: only the trusted
    // walk-in policy is exempt, and the public route cannot choose a policy.
    if (policy.alertRestaurant) {
      operationsBatch.push(
        getD1()
          .prepare(
            `INSERT INTO notification_outbox
             (id, kind, recipient, payload_json, status, attempt_count, scheduled_for, created_at, updated_at)
             VALUES (?, 'restaurant_new_order', NULL, ?, ?, 0, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            JSON.stringify({ orderId, orderNumber }),
            outboxStatus,
            now,
            now,
            now,
          ),
      );
    }
    // A usage limit is only meaningful if redemptions are counted. Incremented
    // in the same batch that creates the order, so a promotion cannot be
    // recorded as used by an order that then fails to commit.
    //
    // The guard is on the UPDATE rather than only in the earlier SELECT, so two
    // orders racing for the last redemption cannot both take it. The counter can
    // still be read as available and then found spent between the two — an
    // over-issue is bounded by concurrency and is the right way round to fail:
    // honouring one offer too many costs the discount, refusing a customer who
    // was told it applied costs the customer.
    //
    // `included-free-delivery` is synthesised from a product flag rather than
    // stored, so it has no row to count.
    for (const promotion of price.appliedPromotions) {
      if (promotion.id === "included-free-delivery") continue;
      operationsBatch.push(
        getD1()
          .prepare(
            `UPDATE promotions SET usage_count = usage_count + 1, updated_at = ?
             WHERE id = ? AND (usage_limit IS NULL OR usage_count < usage_limit)`,
          )
          .bind(now, promotion.id),
      );
    }

    // Both of these are addressed to the customer, so neither is queued when
    // there is no address to send them to. A walk-in ordering two slices has not
    // given an email, and queuing a message to nowhere produces one permanently
    // failed row per counter order — noise in the exact place someone has to look
    // to find a real delivery failure.
    if (customer.email) {
      operationsBatch.push(
        getD1()
          .prepare(
            `INSERT INTO notification_outbox
             (id, kind, recipient, payload_json, status, attempt_count, scheduled_for, created_at, updated_at)
             VALUES (?, 'customer_order_confirmation', ?, ?, ?, 0, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            customer.email,
            // The tracking token is handed over here because it cannot be
            // recovered later: `orders` keeps only its hash. The dispatcher
            // scrubs it from the payload once the message is sent — see
            // lib/notifications/messages.ts for the trade this makes.
            JSON.stringify({ orderId, orderNumber, trackingToken }),
            outboxStatus,
            now,
            now,
            now,
          ),
        // H-09: the post-order feedback request. Queued here rather than when
        // the order completes, for the same reason the tracking token is — the
        // feedback token cannot be recovered later, `orders` keeps only its
        // hash, and the link in the customer's confirmation has to keep working,
        // so minting a fresh one at completion is not an option.
        //
        // It sits in `waiting_completion` until staff actually complete the
        // order, at which point it is released with the configured delay. An
        // order that never completes leaves an inert row nothing will claim.
        getD1()
          .prepare(
            `INSERT INTO notification_outbox
             (id, kind, recipient, payload_json, status, attempt_count, scheduled_for, created_at, updated_at)
             VALUES (?, 'feedback_request', ?, ?, 'waiting_completion', 0, ?, ?, ?)`,
          )
          .bind(
            crypto.randomUUID(),
            customer.email,
            JSON.stringify({ orderId, orderNumber, feedbackToken }),
            now,
            now,
            now,
          ),
      );
    }

    for (const item of items) {
      operationsBatch.push(
        getD1()
          .prepare(
            `INSERT INTO order_items
             (id, order_id, product_id, product_name, variation_name, quantity, unit_price_cents,
              line_total_cents, taxable, snapshot_json, instructions, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            item.id,
            orderId,
            item.productId,
            item.productName,
            item.variationName,
            item.quantity,
            item.unitPriceCents,
            item.unitPriceCents * item.quantity,
            item.taxable ? 1 : 0,
            JSON.stringify(item.snapshot),
            item.instructions,
            now,
          ),
      );
    }
    try {
      await getD1().batch(operationsBatch);
    } catch (error) {
      /**
       * The gift card was spent out from under this order between the balance
       * being read a few lines above and this transaction committing — someone
       * else holding the same code got there first, or staff voided the card.
       *
       * The constraint did its job: nothing committed, so there is no order, no
       * payment and no hold. All that is left is to say so in a sentence the
       * customer can act on, rather than letting a database error surface as
       * "we could not safely create the order".
       */
      if (giftCardId && isGiftCardConflict(error)) {
        throw new OrderValidationError(
          "That gift card's balance was spent while you were checking out. Check the balance and try again.",
          409,
          "GIFT_CARD_CONFLICT",
        );
      }
      throw error;
    }
    if (paymentMethod === "online" && !fullyCoveredByGiftCard && paymentToken && (await cloverIframeEnabled())) {
      // The inline path. Unlike the hosted one, the outcome is known inside this
      // request: the order is paid before the customer is answered, so there is
      // no `awaiting_payment` window for the reaper to cancel through and no
      // dependence on a webhook arriving for anyone to be told what happened.
      try {
        const charge = await createCloverCharge({
          // The amount due, not the order total: a gift card has already paid
          // part of this bill and Clover must charge only the remainder.
          amountCents: amountDueCents,
          sourceToken: paymentToken,
          // The browser's durable checkout key, not a fresh one. It survives a
          // refresh, a double tap and a retry after an ambiguous failure, so a
          // second attempt presents the same key to Clover and resolves to the
          // original charge instead of taking the money twice. That is the whole
          // reason this is threaded through rather than generated here.
          idempotencyKey: idempotencyKey,
          orderNumber,
          customerEmail: customer.email,
        });
        await applyPaymentApproved({
          orderId,
          note: `Clover charge approved (${charge.chargeId})`,
          providerReference: charge.chargeId,
        });
        return {
          duplicate: false,
          orderId,
          orderNumber,
          trackingToken,
          feedbackToken,
          status: "received",
          paymentStatus: "paid",
          estimateAt: schedule.estimatedFor,
          price,
          giftCardAppliedCents,
          amountDueCents,
          // `applyPaymentApproved` has just recorded it; this only reads it back
          // (idempotently) so the confirmation screen can show the number.
          giveawayEntryNumber: await recordGiveawayEntrySafely(orderId),
        };
      } catch (error) {
        const declined = error instanceof CloverDeclinedError;
        await getD1().batch([
          getD1()
            .prepare(
              "UPDATE payments SET status = ?, failure_reason = ?, updated_at = ? WHERE order_id = ? AND provider = 'clover'",
            )
            .bind(
              declined ? "declined" : "failed",
              error instanceof Error ? error.message.slice(0, 500) : "Clover charge failed",
              Date.now(),
              orderId,
            ),
          getD1()
            .prepare("UPDATE orders SET status = 'cancelled', payment_status = 'failed', updated_at = ? WHERE id = ?")
            .bind(Date.now(), orderId),
          getD1()
            .prepare(
              `INSERT INTO order_events
               (id, order_id, previous_status, next_status, actor_type, actor_id, note, created_at)
               VALUES (?, ?, 'awaiting_payment', 'cancelled', 'clover', NULL, ?, ?)`,
            )
            .bind(
              crypto.randomUUID(),
              orderId,
              declined ? "Clover declined the card" : "Clover charge failed",
              Date.now(),
            ),
          // Nobody paid, so the confirmation and the kitchen alert parked on this
          // order must never be sent.
          getD1()
            .prepare(
              `UPDATE notification_outbox SET status = 'cancelled', updated_at = ?
               WHERE status IN ('waiting_payment', 'waiting_completion')
                 AND payload_json::jsonb->>'orderId' = ?`,
            )
            .bind(Date.now(), orderId),
          // Releases the key so the customer's next attempt is a fresh order
          // rather than resolving to this cancelled one. Safe against
          // double-charging on ambiguous failures because the browser retains
          // the Clover key. Only a confirmed decline renews the browser's key;
          // the declined payment stays in the audit trail under the old key.
          getD1().prepare("DELETE FROM idempotency_keys WHERE key_hash = ?").bind(keyHash),
          // Nobody paid, so the money reserved on the gift card goes back. One
          // of the three places a hold must be resolved: miss it and a customer
          // whose card was declined silently loses their gift card balance too.
          ...releaseGiftCardStatements({
            orderId,
            actorType: "system",
            note: declined ? "Card declined; gift card hold released" : "Payment failed; gift card hold released",
            now: Date.now(),
          }),
        ]);
        throw new OrderValidationError(
          declined
            ? `That card was declined. No payment was taken — try another card${
                // Only offered where the order could actually be placed that way.
                paymentMethodRefusal("pay_at_store", fulfilment, ordering, policy) ??
                payAtStoreLimitRefusal("pay_at_store", amountDueCents, policy)
                  ? ""
                  : ", or pay at the store"
              }.`
            : "We could not confirm the payment. Please retry this checkout so we can check the same payment attempt.",
          declined ? 402 : 502,
          declined ? "PAYMENT_DECLINED" : "PAYMENT_PROVIDER_ERROR",
        );
      }
    }

    if (paymentMethod === "online" && !fullyCoveredByGiftCard) {
      try {
        const checkout = await createCloverCheckout({
          orderNumber,
          customerName: customer.name,
          customerEmail: customer.email,
          customerPhone: customer.phone,
          totalCents: amountDueCents,
          summary: items
            .map((item) => `${item.quantity}x ${item.productName}`)
            .join(", "),
        });
        // Clover has no metadata passthrough, so this row is the *only* link from
        // the checkout session back to the order. It is written before the URL is
        // handed to the customer: if the write fails, the catch below cancels the
        // order rather than leaving a payable session no webhook could ever
        // reconcile.
        await getD1()
          .prepare("UPDATE payments SET provider_reference = ?, updated_at = ? WHERE order_id = ? AND provider = 'clover'")
          .bind(checkout.checkoutSessionId, Date.now(), orderId)
          .run();
        return {
          duplicate: false,
          orderId,
          orderNumber,
          trackingToken,
          feedbackToken,
          status: orderStatus,
          paymentStatus,
          estimateAt: schedule.estimatedFor,
          price,
          giftCardAppliedCents,
          amountDueCents,
          checkoutUrl: checkout.href,
        };
      } catch (error) {
        await getD1().batch([
          getD1()
            .prepare("UPDATE payments SET status = 'failed', failure_reason = ?, updated_at = ? WHERE order_id = ?")
            .bind(error instanceof Error ? error.message.slice(0, 500) : "Clover checkout failed", Date.now(), orderId),
          getD1()
            .prepare("UPDATE orders SET status = 'cancelled', payment_status = 'failed', updated_at = ? WHERE id = ?")
            .bind(Date.now(), orderId),
          // H-17: releasing the idempotency key lets the customer retry the same
          // checkout attempt and get a fresh order instead of resolving to this
          // cancelled one. The failed order/payment rows remain for reconciliation.
          //
          // H-17b: that retry only works because payments_idempotency_uq is a
          // partial index excluding status = 'failed' (drizzle/0001). The row
          // left behind above still holds this key; under an unconditional
          // unique index it would collide with the retry's insert and the
          // customer would be locked out of their own order forever. The
          // status = 'failed' update is therefore load-bearing, not just
          // bookkeeping — it is what releases the key.
          getD1()
            .prepare("DELETE FROM idempotency_keys WHERE key_hash = ?")
            .bind(keyHash),
          // As above: this order will never be paid for, so the gift card
          // balance it reserved has to go back to the customer.
          ...releaseGiftCardStatements({
            orderId,
            actorType: "system",
            note: "Checkout could not start; gift card hold released",
            now: Date.now(),
          }),
        ]);
        throw new OrderValidationError(
          "Clover checkout could not start. No payment was taken; please try again.",
          502,
          "PAYMENT_PROVIDER_ERROR",
        );
      }
    }
    // Settled the instant it committed, so a qualifying order has earned its
    // giveaway entry now. In its own transaction after the order's, never
    // inside it: see lib/giveaway-store.ts on why a promotion must not be able
    // to fail an order. It never throws, and the cron sweep catches a miss.
    const giveawayEntryNumber = await recordGiveawayEntrySafely(orderId);
    // An order that is already settled — pay at store, or a bill a gift card
    // covered outright — is real the instant it commits, so it is dispatched now
    // rather than waiting up to a minute for the cron floor. Deliberately not
    // awaited: the outbox row is already durable, so a crash here loses nothing
    // and the sweeper will pick it up. An order still owing money is dispatched
    // by the webhook instead, once payment is confirmed.
    dispatchSoon();
    return {
      duplicate: false,
      orderId,
      orderNumber,
      trackingToken,
      feedbackToken,
      status: orderStatus,
      paymentStatus,
      estimateAt: schedule.estimatedFor,
      price,
      giftCardAppliedCents,
      amountDueCents,
      giveawayEntryNumber,
    };
  } catch (error) {
    await getD1().prepare("DELETE FROM idempotency_keys WHERE key_hash = ? AND status = 'pending'").bind(keyHash).run();
    throw error;
  }
}

export { EDITABLE_ORDER_STATUSES, ORDER_EDIT_EVENT_PREFIX, orderEditRefusal } from "@/lib/order-edit";

export type EditOrderRequest = OrderRequest & {
  /** `orders.updated_at` as the till loaded it, so two people cannot edit over each other. */
  expectedUpdatedAt?: number;
};

export type EditOrderResult = {
  orderId: string;
  orderNumber: string;
  previousTotalCents: number;
  totalCents: number;
  /** What is now owed in total. Nothing has been taken against a pay-at-store order. */
  amountDueCents: number;
  price: ReturnType<typeof priceCart>;
  giveawayEntryNumber: number | null;
};

/**
 * Changing an order that has already been placed — the customer came back, or
 * rang again, and wants something added, taken off or changed.
 *
 * The order keeps its number, its channel and its place in the queue, which is
 * what the kitchen and the customer both know it by. Everything that depends on
 * what is in it is worked out again by the same code that created it: the
 * items are validated by `validateItems`, the bill by `priceCart` with the
 * promotions running now, and a delivery address by the same radius check. So
 * an edited order is priced exactly as a fresh one with the same contents.
 *
 * Opening hours, the last-order cutoff and a paused website do not apply: the
 * order has already been accepted, and refusing to change it would only mean
 * cancelling it and ringing it in again.
 *
 * Written in one transaction that is guarded on the order being exactly as the
 * till loaded it. If someone else changed it first, or it moved to completed,
 * nothing is written and the till is told to reload it.
 */
/** What an edit carries over from the order as it was placed. */
export type KeptOrder = { items: Map<string, ValidatedItem>; promotionIds: string[] };

/**
 * The lines and offers an edited order keeps. Lines are only kept while the
 * order stays pickup or stays delivery: switching has to check that each item
 * can be sold that way.
 */
export async function loadKeptOrder(orderId: string, fulfilment: unknown): Promise<KeptOrder> {
  await ensureDatabase();
  const order = await getD1()
    .prepare("SELECT fulfilment, pricing_json FROM orders WHERE id = ?")
    .bind(orderId)
    .first<{ fulfilment: string; pricing_json: string | null }>();
  const promotionIds = (safeJson<{ appliedPromotions?: Array<{ id?: string }> }>(order?.pricing_json ?? "{}", {}).appliedPromotions ?? [])
    .map((promotion) => String(promotion.id ?? ""))
    .filter((id) => id && id !== "included-free-delivery");
  const items = new Map<string, ValidatedItem>();
  if (!order || order.fulfilment !== fulfilment) return { items, promotionIds };
  const rows = await getD1()
    .prepare(
      `SELECT i.id, i.product_id, i.product_name, i.variation_name, i.quantity, i.unit_price_cents, i.taxable,
              i.snapshot_json, i.instructions, p.category_id, p.promotion_eligible
       FROM order_items i LEFT JOIN products p ON p.id = i.product_id WHERE i.order_id = ?`,
    )
    .bind(orderId)
    .all<Record<string, unknown>>();
  for (const row of rows.results) {
    const snapshot = safeJson<Record<string, unknown>>(String(row.snapshot_json ?? "{}"), {});
    items.set(String(row.id), {
      id: String(row.id),
      productId: String(row.product_id),
      productName: String(row.product_name),
      categoryId: String(row.category_id ?? ""),
      variationName: row.variation_name ? String(row.variation_name) : null,
      quantity: Number(row.quantity),
      unitPriceCents: Number(row.unit_price_cents),
      taxable: Boolean(row.taxable),
      promotionEligible: Boolean(row.promotion_eligible),
      freeDelivery: Boolean((snapshot.productConfiguration as ProductConfiguration | undefined)?.freeDelivery),
      snapshot,
      instructions: row.instructions ? String(row.instructions) : null,
    });
  }
  return { items, promotionIds };
}

export async function editOrder(
  orderId: string,
  body: EditOrderRequest,
  context: { staffUserId: string },
): Promise<EditOrderResult> {
  await ensureDatabase();
  const existing = await getD1()
    .prepare(
      `SELECT id, order_number, status, payment_status, gift_card_applied_cents,
              schedule_type, scheduled_for, tip_cents, total_cents, updated_at
       FROM orders WHERE id = ?`,
    )
    .bind(orderId)
    .first<{
      id: string;
      order_number: string;
      status: string;
      payment_status: string;
      gift_card_applied_cents: number;
      schedule_type: string;
      scheduled_for: number | null;
      tip_cents: number;
      total_cents: number;
      updated_at: number;
    }>();
  if (!existing) throw new OrderValidationError("That order could not be found.", 404, "ORDER_NOT_FOUND");
  const refusal = orderEditRefusal(existing);
  if (refusal) throw new OrderValidationError(refusal, 409, "ORDER_NOT_EDITABLE");
  const expectedUpdatedAt = Number(body.expectedUpdatedAt);
  if (Number.isSafeInteger(expectedUpdatedAt) && Number(existing.updated_at) !== expectedUpdatedAt) {
    throw new OrderValidationError(
      "This order was changed somewhere else since you opened it. Open it again to see the latest version.",
      409,
      "ORDER_CHANGED",
    );
  }
  if (hasCode(body.giftCardCode)) {
    throw new OrderValidationError("A gift card cannot be added while editing an order.", 400, "CODES_NOT_ACCEPTED");
  }

  const fulfilment = body.fulfilment;
  if (fulfilment !== "pickup" && fulfilment !== "delivery") throw new OrderValidationError("Choose pickup or delivery.");
  const customer = normalizeCustomer(body.customer, "name_only");
  const [delivery, taxTips, operations, ordering, business] = await Promise.all([
    getSetting<DeliverySetting>("delivery"),
    getSetting<TaxTipSetting>("taxAndTips"),
    getSetting<OperationSetting>("operations"),
    getSetting<OrderingSetting>("ordering"),
    getSetting<BusinessSetting>("business"),
  ]);
  const deliveryAddress = fulfilment === "delivery" ? normalizeDeliveryAddress(body.address) : null;
  if (fulfilment === "delivery" && !customer.phone) {
    throw new OrderValidationError("A delivery needs a phone number the driver can call.");
  }
  const original = await loadKeptOrder(orderId, fulfilment);
  const items = await validateItems(
    body.items,
    fulfilment,
    operations,
    true,
    existing.schedule_type === "scheduled" && existing.scheduled_for ? Number(existing.scheduled_for) : undefined,
    original.items,
  );
  const couponCode = normalizeCouponCode(body.couponCode);
  const promotions = await activePromotions(fulfilment, couponCode, original.promotionIds);
  if (fulfilment === "delivery" && items.some((item) => item.freeDelivery)) {
    promotions.push({
      id: "included-free-delivery",
      name: "Included free delivery",
      type: "free_delivery",
      amount: 0,
      priority: 10_000,
      combinable: true,
      exclusive: false,
    });
  }
  // A tip the customer chose online is theirs and stays as it was.
  const tipCents = Number(existing.tip_cents ?? 0);
  // The address is checked first because it sets the fee (see createOrder).
  let deliveryDistanceKm: number | null = null;
  if (fulfilment === "delivery" && deliveryAddress) {
    const eligibility = await checkDeliveryEligibility(
      { address: deliveryAddress, menuSubtotalCents: menuSubtotalOf(items), items },
      { ordering, delivery, business },
    );
    if (!eligibility.eligible) {
      throw new OrderValidationError(eligibility.message ?? "", 422, "DELIVERY_ADDRESS_INELIGIBLE");
    }
    deliveryDistanceKm = eligibility.distanceKm;
    if (eligibility.address?.line1) deliveryAddress.line1 = eligibility.address.line1;
  }
  const price = priceCart({
    lines: items.map((item) => ({
      id: item.id,
      productId: item.productId,
      categoryId: item.categoryId,
      quantity: item.quantity,
      unitPriceCents: item.unitPriceCents,
      taxable: item.taxable,
      promotionEligible: item.promotionEligible,
    })),
    promotions,
    fulfilment,
    deliveryFeeCents: deliveryFeeFor(delivery, deliveryDistanceKm),
    taxRateBps: taxTips.taxRateBps,
    deliveryFeeTaxable: delivery.feeTaxable,
    tip: tipCents > 0 ? { type: "custom", amountCents: tipCents } : { type: "none" },
    customTipMaxCents: Math.max(taxTips.customTipMaxCents, tipCents),
    customTipMaxBasisBps: taxTips.customTipMaxBasisBps,
  });

  const previousPromotionIds = new Set(original.promotionIds);
  const giftCardCents = Number(existing.gift_card_applied_cents ?? 0);
  if (price.totalCents < giftCardCents) {
    throw new OrderValidationError(
      `A gift card paid ${formatMoney(giftCardCents)} of this order, so the total cannot go below that. Cancel it and ring in a new order instead.`,
      409,
      "BELOW_GIFT_CARD",
    );
  }
  // Strictly later than what the till saw, so the guard below can recognise the
  // row this transaction wrote even if two edits land in the same millisecond.
  const now = Math.max(Date.now(), Number(existing.updated_at) + 1);
  // Every statement after the first only acts if the first one did: the order
  // carries this transaction's timestamp only when its guarded update matched.
  const ours = "EXISTS (SELECT 1 FROM orders WHERE id = ? AND updated_at = ?)";
  const statements: D1PreparedStatement[] = [
    getD1()
      .prepare(
        `UPDATE orders SET customer_name = ?, customer_phone = ?, customer_email = ?, fulfilment = ?,
           address_json = ?, instructions = ?, pricing_json = ?, subtotal_cents = ?, discount_cents = ?,
           tax_cents = ?, delivery_fee_cents = ?, tip_cents = ?, total_cents = ?, updated_at = ?
         WHERE id = ? AND updated_at = ?
           AND status = ? AND payment_status = ?`,
      )
      .bind(
        customer.name,
        customer.phone,
        customer.email,
        fulfilment,
        deliveryAddress ? JSON.stringify(deliveryAddress) : null,
        cleanInstructions(body.address?.instructions),
        JSON.stringify(price),
        price.menuSubtotalCents,
        price.discountCents,
        price.taxCents,
        price.deliveryFeeCents,
        price.tipCents,
        price.totalCents,
        now,
        orderId,
        existing.updated_at,
        existing.status,
        existing.payment_status,
      ),
    getD1()
      .prepare(`UPDATE payments SET amount_cents = ?, updated_at = ? WHERE order_id = ? AND status = 'pending' AND ${ours}`)
      .bind(price.totalCents - giftCardCents, now, orderId, orderId, now),
    getD1().prepare(`DELETE FROM order_items WHERE order_id = ? AND ${ours}`).bind(orderId, orderId, now),
    ...items.map((item) =>
      getD1()
        .prepare(
          `INSERT INTO order_items
           (id, order_id, product_id, product_name, variation_name, quantity, unit_price_cents,
            line_total_cents, taxable, snapshot_json, instructions, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${ours}`,
        )
        .bind(
          item.id,
          orderId,
          item.productId,
          item.productName,
          item.variationName,
          item.quantity,
          item.unitPriceCents,
          item.unitPriceCents * item.quantity,
          item.taxable ? 1 : 0,
          JSON.stringify(item.snapshot),
          item.instructions,
          now,
          orderId,
          now,
        ),
    ),
    getD1()
      .prepare(
        `INSERT INTO order_events
         (id, order_id, previous_status, next_status, actor_type, actor_id, note, created_at)
         SELECT ?, ?, ?, ?, 'staff', ?, ?, ? WHERE ${ours}`,
      )
      .bind(
        crypto.randomUUID(),
        orderId,
        existing.status,
        existing.status,
        context.staffUserId,
        `${ORDER_EDIT_EVENT_PREFIX}: total ${formatMoney(Number(existing.total_cents))} → ${formatMoney(price.totalCents)}`,
        now,
        orderId,
        now,
      ),
    // A promotion the edit newly brought in counts as used, as it would on a
    // fresh order. One the order already had was counted when it was placed.
    ...price.appliedPromotions
      .filter((promotion) => promotion.id !== "included-free-delivery" && !previousPromotionIds.has(promotion.id))
      .map((promotion) =>
        getD1()
          .prepare(
            `UPDATE promotions SET usage_count = usage_count + 1, updated_at = ?
             WHERE id = ? AND (usage_limit IS NULL OR usage_count < usage_limit) AND ${ours}`,
          )
          .bind(now, promotion.id, orderId, now),
      ),
  ];
  const results = await getD1().batch(statements);
  if (!results[0]?.meta.changes) {
    throw new OrderValidationError(
      "This order was changed somewhere else, or can no longer be edited. Open it again to see the latest version.",
      409,
      "ORDER_CHANGED",
    );
  }
  // An edit that takes the order over the line earns its entry, as a new order
  // would. One that drops below keeps the entry it was already told about.
  const giveawayEntryNumber = await recordGiveawayEntrySafely(orderId);
  return {
    orderId,
    orderNumber: existing.order_number,
    previousTotalCents: Number(existing.total_cents),
    totalCents: price.totalCents,
    amountDueCents: price.totalCents - giftCardCents,
    price,
    giveawayEntryNumber,
  };
}
