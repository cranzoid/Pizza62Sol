export const CAD = new Intl.NumberFormat("en-CA", {
  style: "currency",
  currency: "CAD",
});

export type Fulfilment = "pickup" | "delivery";
export type ToppingPlacement = "whole" | "left" | "right";

export type ToppingSelection = {
  toppingId: string;
  placement: ToppingPlacement;
  /**
   * Twice the usual amount: "double pepperoni". Counts as two toppings against
   * the allowance and prints as "Pepperoni x2". Absent (never `false`) on a
   * single portion, so every snapshot written before doubles existed still
   * reads exactly as it did.
   */
  double?: boolean;
};

export type PizzaPricingInput = {
  basePriceCents: number;
  extraToppingPriceCents: number;
  includedToppingUnitsBps: number;
  halfToppingUnitsBps: number;
  toppings: ToppingSelection[];
  extraCheese: boolean;
  /** Reserve the full recipe even when ingredients are deliberately omitted. */
  recipeToppingIds?: string[];
  recipeExtraCheese?: boolean;
};

export type PizzaPricingResult = {
  normalizedToppings: ToppingSelection[];
  toppingUnitsBps: number;
  includedUnitsBps: number;
  paidUnitsBps: number;
  extraToppingTotalCents: number;
  totalCents: number;
};

export type SharedPizzaInput = PizzaPricingInput & {
  lineId: string;
  includedAllocationUnitsBps?: number;
};

export type CartLinePrice = {
  id: string;
  productId: string;
  categoryId: string;
  quantity: number;
  unitPriceCents: number;
  taxable: boolean;
  promotionEligible: boolean;
};

export type PromotionRule = {
  id: string;
  name: string;
  /**
   * The code the customer types, when there is one. Carried through pricing so a
   * caller can find the rule a customer asked for by name and say what happened
   * to it — `applyPromotions` itself never reads it, because a coded offer that
   * reached this point has already been matched.
   */
  code?: string | null;
  type: "percentage" | "fixed" | "free_delivery";
  amount: number;
  priority: number;
  combinable: boolean;
  exclusive: boolean;
  stackGroup?: string | null;
  productIds?: string[];
  categoryIds?: string[];
  fulfilments?: Fulfilment[];
  minimumCents?: number;
  maximumApplications?: number;
};

export type AppliedPromotion = {
  id: string;
  name: string;
  discountCents: number;
  reason: string;
};

export type CartPricingInput = {
  lines: CartLinePrice[];
  promotions?: PromotionRule[];
  fulfilment: Fulfilment;
  deliveryFeeCents: number;
  taxRateBps: number;
  deliveryFeeTaxable: boolean;
  tip?:
    | { type: "none" }
    | { type: "percentage"; valueBps: number }
    | { type: "custom"; amountCents: number };
  customTipMaxCents?: number;
  customTipMaxBasisBps?: number;
};

export type CartPricingResult = {
  menuSubtotalCents: number;
  discountCents: number;
  discountedMenuSubtotalCents: number;
  taxableSubtotalCents: number;
  nonTaxableSubtotalCents: number;
  taxCents: number;
  deliveryFeeCents: number;
  tipBasisCents: number;
  tipCents: number;
  totalCents: number;
  appliedPromotions: AppliedPromotion[];
};

export type AddressValidation = {
  validated: boolean;
  latitude: number | null;
  longitude: number | null;
};

export type DeliveryConfig = {
  originLatitude: number | null;
  originLongitude: number | null;
  radiusKm: number;
  /** The base fee: everything up to `includedKm` from the store costs this. */
  feeCents: number;
  minimumCents: number;
  /** Kilometres the base fee covers. Missing means the whole radius (a flat fee). */
  includedKm?: number;
  /** Added for every kilometre, or part of one, beyond `includedKm`. */
  perKmCents?: number;
};

export type DeliveryEligibility = {
  eligible: boolean;
  distanceKm: number | null;
  feeCents: number;
  reason:
    | "eligible"
    | "address_unverified"
    | "restaurant_origin_unconfigured"
    | "outside_radius"
    | "below_minimum";
};

export type WeeklyAvailability = {
  weekdays: number[];
  startMinute: number;
  endMinute: number;
  timeZone: string;
  label?: string;
  /**
   * Inclusive calendar bounds, `YYYY-MM-DD`, read in `timeZone`.
   *
   * The weekly fields answer "which days of the week and between what hours";
   * these answer "and only between these two dates". A one-weekend offer is not
   * expressible without them — weekdays alone would bring a game-day special
   * back every Saturday and Sunday for the rest of the year, which is a
   * promotion nobody agreed to run.
   *
   * Both are optional and independent: a start with no end runs from that date
   * onwards, an end with no start runs until it.
   */
  startDate?: string;
  endDate?: string;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isWithinWeeklyAvailability(
  availability: WeeklyAvailability | null | undefined,
  date = new Date(),
): boolean {
  if (!availability) return true;
  if (
    !Array.isArray(availability.weekdays) ||
    !availability.weekdays.length ||
    !availability.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6) ||
    !Number.isInteger(availability.startMinute) ||
    !Number.isInteger(availability.endMinute) ||
    availability.startMinute < 0 ||
    availability.endMinute > 1440 ||
    availability.startMinute >= availability.endMinute
  ) return false;
  // A malformed date bound closes the offer rather than being ignored. An offer
  // that quietly runs forever because someone typed "29/08/2026" is the failure
  // this whole function exists to prevent.
  if (
    (availability.startDate !== undefined && !ISO_DATE.test(availability.startDate)) ||
    (availability.endDate !== undefined && !ISO_DATE.test(availability.endDate))
  ) return false;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: availability.timeZone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const partOf = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(partOf("weekday"));
    // Zero-padded ISO dates compare correctly as strings, so the bounds need no
    // date arithmetic — and no second timezone conversion to get wrong.
    const localDate = `${partOf("year")}-${partOf("month")}-${partOf("day")}`;
    if (availability.startDate && localDate < availability.startDate) return false;
    if (availability.endDate && localDate > availability.endDate) return false;
    const minuteOfDay = Number(partOf("hour")) * 60 + Number(partOf("minute"));
    return availability.weekdays.includes(weekday) && minuteOfDay >= availability.startMinute && minuteOfDay <= availability.endMinute;
  } catch {
    return false;
  }
}

const STATUS_PATHS = {
  pickup: ["received", "preparing", "ready_for_pickup", "completed"],
  delivery: ["received", "preparing", "out_for_delivery", "completed"],
} as const;

export function assertIntegerCents(value: number, field = "amount"): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer number of cents`);
  }
  return value;
}

/**
 * Menu display order within one category: cheapest first.
 *
 * Seed order is an accident of how the file was written, and it reads as random
 * to a customer comparing four combos or a counter reading down a till screen.
 * Price ascending gives both somewhere to start; equal prices fall back to the
 * name so the order is stable rather than dependent on the query plan.
 *
 * Categories are *not* reordered — those stay in the owner's `display_order`.
 */
export function compareMenuPrice(
  left: { base_price_cents: number; name: string },
  right: { base_price_cents: number; name: string },
): number {
  return left.base_price_cents - right.base_price_cents || left.name.localeCompare(right.name);
}

export function formatMoney(cents: number): string {
  assertIntegerCents(cents);
  return CAD.format(cents / 100);
}

/**
 * Collapses duplicates and merges a left+right pair of the same topping into a
 * whole.
 *
 * A double survives the collapse: the same topping sent twice, once doubled,
 * is a double (the larger portion wins, so a duplicate can never shrink one).
 * A left half and a right half merge into a whole only when they are the same
 * portion; "double pepperoni on the left, single on the right" is a real
 * request and stays as two halves rather than being rounded either way.
 */
export function normalizeToppings(
  selections: ToppingSelection[],
): ToppingSelection[] {
  const placements = new Map<string, Map<ToppingPlacement, boolean>>();
  for (const selection of selections) {
    if (!selection.toppingId) throw new Error("A topping identifier is required");
    if (!["whole", "left", "right"].includes(selection.placement)) {
      throw new Error("Invalid topping placement");
    }
    const current = placements.get(selection.toppingId) ?? new Map<ToppingPlacement, boolean>();
    current.set(selection.placement, Boolean(current.get(selection.placement)) || selection.double === true);
    placements.set(selection.toppingId, current);
  }

  const portion = (toppingId: string, placement: ToppingPlacement, double: boolean): ToppingSelection =>
    double ? { toppingId, placement, double: true } : { toppingId, placement };
  const normalized: ToppingSelection[] = [];
  for (const [toppingId, values] of placements) {
    if (values.has("whole")) {
      normalized.push(portion(toppingId, "whole", [...values.values()].some(Boolean)));
      continue;
    }
    if (values.has("left") && values.has("right") && values.get("left") === values.get("right")) {
      normalized.push(portion(toppingId, "whole", Boolean(values.get("left"))));
      continue;
    }
    if (values.has("left")) normalized.push(portion(toppingId, "left", Boolean(values.get("left"))));
    if (values.has("right")) normalized.push(portion(toppingId, "right", Boolean(values.get("right"))));
  }
  return normalized.sort((a, b) =>
    `${a.toppingId}:${a.placement}`.localeCompare(`${b.toppingId}:${b.placement}`),
  );
}

export function toppingUnitsBps(
  selections: ToppingSelection[],
  halfToppingUnitsBps = 5_000,
): number {
  if (!Number.isSafeInteger(halfToppingUnitsBps) || halfToppingUnitsBps < 0) {
    throw new Error("Half-topping weight must use non-negative basis points");
  }
  return normalizeToppings(selections).reduce(
    (sum, selection) =>
      sum + (selection.placement === "whole" ? 10_000 : halfToppingUnitsBps) * toppingWeight(selection.toppingId) * (selection.double ? 2 : 1),
    0,
  );
}

/** Stable menu identity: sauce names and chicken burgers never enter this rule. */
export const CHICKEN_TOPPING_ID = "real-chicken";
export function toppingWeight(toppingId: string): number {
  return toppingId === CHICKEN_TOPPING_ID ? 2 : 1;
}

export const CHEESE_OPTIONS = ["No Cheese", "Light Cheese", "Regular Cheese", "Extra Cheese"] as const;
export const DEFAULT_CHEESE_OPTION = "Regular Cheese";
export const EXTRA_CHEESE_OPTION = "Extra Cheese";
/**
 * The cheese choice as it is offered now: how much of the base cheese.
 *
 * Extra cheese moved out of this choice and into the toppings (owner,
 * 2026-11-28): on a three-topping pizza a customer will say "pepperoni,
 * mushroom, and extra cheese for the third", and it was being rung in as a
 * fourth, paid topping because it sat up here instead of beside the others.
 * `CHEESE_OPTIONS` keeps "Extra Cheese" so carts, deals and the phone agent
 * that still send it go through; nothing offers it from this list any more.
 */
export const CHEESE_CHOICES = ["No Cheese", "Light Cheese", "Regular Cheese"] as const;
/**
 * Extra cheese as a value in a deal's toppings section, where it counts as one
 * of the pizza's toppings. A standalone pizza records the same thing as its
 * `extraCheese` flag, which already counted as a topping.
 */
export const EXTRA_CHEESE_TOPPING_ID = "extra-cheese";
export const EXTRA_CHEESE_TOPPING_NAME = "Extra Cheese";
export const CRUST_OPTIONS = ["Regular Crust", "Thin Crust", "Thick Crust"] as const;
export const DEFAULT_CRUST_OPTION = "Regular Crust";
export const BAKE_SAUCE_OPTIONS = ["Lightly Done", "Well Done", "Easy on the Sauce", "Extra Sauce"] as const;

/**
 * The sauce a pizza is made on, and what each one costs.
 *
 * Owner's list and prices, 2026-10-06: tomato is the classic and always free;
 * every other sauce is new and C$1.49. A specialty pizza that is *made on* one
 * of them — the Shawarma Pizza on shawarma sauce — names it as `includedSauce`,
 * which starts it selected and takes the charge off it, because charging extra
 * for the sauce in the recipe would be charging twice.
 *
 * Like the pop list, these are what a `source: "sauce"` group *means*, resolved
 * live on both sides, so a deal stores the group and never the list.
 */
export const DEFAULT_SAUCE_OPTION = "Tomato";
export const SAUCE_OPTIONS = ["Tomato", "BBQ", "Butter Chicken", "Creamy Garlic", "Honey Garlic", "Shawarma"] as const;
export const SAUCE_PRICES_CENTS: Readonly<Record<string, number>> = {
  BBQ: 149,
  "Butter Chicken": 149,
  "Creamy Garlic": 149,
  "Honey Garlic": 149,
  Shawarma: 149,
};

/**
 * What goes in the box with a pizza, asked last.
 *
 * Oregano and chili flakes are free; olive oil and the new homemade seasoning
 * are C$1.29 each. Nothing starts ticked — the owner asked for oregano and chili
 * flakes to be there for whoever wants them, not added to every box (2026-10-06).
 */
export const PIZZA_EXTRA_OPTIONS = ["Oregano", "Chili Flakes", "Olive Oil", "Homemade Seasoning"] as const;
export const DEFAULT_PIZZA_EXTRAS: readonly string[] = [];
export const PIZZA_EXTRA_PRICES_CENTS: Readonly<Record<string, number>> = {
  "Olive Oil": 129,
  "Homemade Seasoning": 129,
};

/** Options new to the menu, which the customizer marks so they are noticed. */
export const NEW_OPTIONS: ReadonlySet<string> = new Set(["Homemade Seasoning"]);

/**
 * The per-option charges a section applies.
 *
 * A section's own `optionPrices` win, so the owner can still set a surcharge on
 * one deal in Menu setup. Without them, a sauce or extras group charges the live
 * prices above — the same rule on the server that charges and in the browser
 * that shows the total, so the two cannot disagree.
 */
export function sectionOptionPrices(section: Pick<ModifierSection, "source" | "optionPrices">): Readonly<Record<string, number>> {
  if (section.optionPrices) return section.optionPrices;
  if (section.source === "sauce") return SAUCE_PRICES_CENTS;
  if (section.source === "pizza_extras") return PIZZA_EXTRA_PRICES_CENTS;
  return {};
}

/**
 * The sauce group for one pizza.
 *
 * `min: 0` on purpose. The customizer always sends a sauce, but a cart saved in
 * a browser before this group existed sends none, and refusing it at checkout
 * over a choice the customer was never offered would strand a working order.
 * No sauce named means the classic, which is what the kitchen made before.
 */
export function pizzaSauceSection(id: string, options: { group?: string; includedSauce?: string } = {}): ModifierSection {
  const included = options.includedSauce && SAUCE_OPTIONS.includes(options.includedSauce as (typeof SAUCE_OPTIONS)[number])
    ? options.includedSauce
    : null;
  return {
    id,
    label: "Sauce",
    group: options.group,
    source: "sauce",
    min: 0,
    max: 1,
    // Only spelled out when a recipe sauce has to be made free; otherwise the
    // group reads the live prices through `sectionOptionPrices`.
    ...(included ? { optionPrices: Object.fromEntries(Object.entries(SAUCE_PRICES_CENTS).filter(([sauce]) => sauce !== included)) } : {}),
  };
}

/** The extras group for one pizza: anything from none to all four. */
export function pizzaExtrasSection(id: string, group?: string): ModifierSection {
  return { id, label: "Extras", group, source: "pizza_extras", min: 0, max: PIZZA_EXTRA_OPTIONS.length };
}

/** What a sauce or extras group starts with selected. */
export function defaultSectionValues(section: Pick<ModifierSection, "source">, includedSauce?: string): string[] {
  if (section.source === "sauce") return [includedSauce && SAUCE_OPTIONS.includes(includedSauce as (typeof SAUCE_OPTIONS)[number]) ? includedSauce : DEFAULT_SAUCE_OPTION];
  if (section.source === "pizza_extras") return [...DEFAULT_PIZZA_EXTRAS];
  return [];
}

/**
 * The cans in the fridge, and the wing sauces on the board.
 *
 * These live here rather than in `lib/menu.ts` because they are not seed data —
 * they are what a `source: "drinks"` or `source: "wing_flavours"` option group
 * *means*, resolved fresh every time a section is rendered or an order is
 * validated. Deals store the group, never the list, so changing a flavour here
 * changes every deal at once without touching a single product row.
 *
 * There were four copies of the pop list — the seed, the launch config, the
 * customizer's fallback and the server's validator — and they had already
 * drifted: the storefront offered a flavour the till had never heard of. One
 * list, imported by both sides, is the only arrangement where that cannot
 * happen again.
 *
 * Owner's list, 2026-08-24. Names are the ones on the can, so what the customer
 * taps is what the person at the fridge is looking for.
 */
export const DRINK_OPTIONS = [
  "Pepsi",
  "Diet Pepsi",
  "Coke",
  "Diet Coke",
  "Coke Zero",
  "Brisk",
  "Root Beer",
  "Fanta Orange",
  "Fanta Pineapple",
  "Sprite",
  "Canada Dry",
  "Crush Grape",
  "Crush Cream Soda",
  "Mountain Dew",
  "Dr Pepper",
] as const;

/**
 * What a 2 L bottle comes in, which is not what a can comes in.
 *
 * The fridge holds fifteen canned flavours and exactly two bottles. Pointing a
 * 2 L choice at `DRINK_OPTIONS` would offer a customer thirteen bottles that do
 * not exist and leave the counter to phone them back — so the bottles get their
 * own list and their own `two_litre_drinks` source, resolved live at render and
 * at validation the same way the cans are.
 */
export const TWO_LITRE_DRINK_OPTIONS = ["Coke", "Pepsi"] as const;

export const WING_FLAVOURS = [
  "Mild",
  "Medium",
  "Hot",
  "Suicide",
  "Honey Garlic",
  "BBQ",
  "Cajun",
  "Lemon Pepper",
  "None",
] as const;

export type ModifierSource =
  | "toppings"
  | "wing_flavours"
  | "drinks"
  | "two_litre_drinks"
  | "pizza_base"
  | "crust"
  | "bake_sauce"
  | "cheese"
  | "sauce"
  | "pizza_extras"
  /** A deal's size choice. The first option is the size the deal's price covers. */
  | "pizza_size"
  /**
   * Retired. Halal was withdrawn from the menu, so nothing offers, prices or
   * prints it any more — but deals seeded before the withdrawal still carry a
   * `source: "halal"` section in their stored `configuration_json`, and a cart
   * saved in a browser still names one. The member stays so the code that
   * recognises and discards those sections is type-checked rather than casting.
   * Removing it is safe only once `RETIRED_SECTION_SOURCES` has been applied to
   * every stored product configuration.
   */
  | "halal";

export type ModifierSection = {
  id: string;
  label: string;
  /** Groups sections belonging to the same pizza inside a deal, e.g. "Pizza 1". */
  group?: string;
  source?: ModifierSource;
  options?: string[];
  min: number;
  max: number;
  included?: number;
  extraPriceCents?: number;
  /** Per-option surcharges, e.g. extra cheese. Applied on top of the count allowance. */
  optionPrices?: Record<string, number>;
  sharedGroup?: string;
  sharedIncluded?: number;
};

export type ModifierValue = { value: string; placement: ToppingPlacement; double?: boolean };
/** What a client may send for one chosen option: a bare value, or a topping with its placement. */
export type RawModifierValue = string | { value?: string; placement?: string; double?: boolean };

/**
 * Option groups that are no longer offered but may still sit in a stored product
 * configuration or a browser's saved cart.
 *
 * A retired group is *discarded*, never rejected. `validateModifiers` refuses any
 * modifier id it does not recognise, and carts persist in `localStorage` with no
 * expiry — so deleting these sections outright would fail an existing cart at
 * checkout with "An unsupported item option was submitted." and no way for the
 * customer to understand why. Dropping them on the way through costs nothing and
 * cannot strand anyone.
 */
export const RETIRED_SECTION_SOURCES: ReadonlySet<string> = new Set(["halal"]);

export function isRetiredSection(section: Pick<ModifierSection, "source">): boolean {
  return RETIRED_SECTION_SOURCES.has(section.source ?? "");
}

// The order a customer is asked to build a pizza in: what it is made of first
// (cheese), then how it is baked (crust, sauce, bake), then what goes on it, and
// last what comes in the box with it (extras).
// Deals used to ask for toppings before the crust, which made the same pizza feel
// like two different products depending on where it was ordered from.
const SECTION_RANK: Record<string, number> = {
  pizza_size: 0,
  cheese: 1,
  crust: 3,
  sauce: 3.5,
  bake_sauce: 4,
  pizza_base: 4,
  toppings: 5,
  pizza_extras: 5.5,
  wing_flavours: 6,
  drinks: 7,
  two_litre_drinks: 7,
};
const TOPPINGS_FIRST_RANK: Record<string, number> = { ...SECTION_RANK, toppings: 3, crust: 4, sauce: 4.5, bake_sauce: 5, pizza_base: 5, pizza_extras: 5.5 };

export function orderModifierSections<T extends ModifierSection>(
  sections: T[],
  toppingsFirst = false,
): T[] {
  const ranks = toppingsFirst ? TOPPINGS_FIRST_RANK : SECTION_RANK;
  const groupOrder = new Map<string, number>();
  for (const section of sections) {
    const key = section.group ?? "";
    if (!groupOrder.has(key)) groupOrder.set(key, groupOrder.size);
  }
  return sections
    .map((section, index) => ({ section, index }))
    .sort((a, b) => {
      const group = (groupOrder.get(a.section.group ?? "") ?? 0) - (groupOrder.get(b.section.group ?? "") ?? 0);
      if (group !== 0) return group;
      const rank = (ranks[a.section.source ?? ""] ?? 8) - (ranks[b.section.source ?? ""] ?? 8);
      return rank !== 0 ? rank : a.index - b.index;
    })
    .map((entry) => entry.section);
}

/** Collapses duplicates and merges a left+right pair of the same option into a whole. */
export function normalizeModifierValues(
  values: RawModifierValue[],
): ModifierValue[] {
  const selections = values.map((entry): ToppingSelection =>
    typeof entry === "string"
      ? { toppingId: entry, placement: "whole" }
      : { toppingId: entry.value ?? "", placement: (entry.placement ?? "whole") as ToppingPlacement, ...(entry.double === true ? { double: true } : {}) },
  );
  return normalizeToppings(selections).map((entry) => ({
    value: entry.toppingId,
    placement: entry.placement,
    ...(entry.double ? { double: true } : {}),
  }));
}

export function modifierUnitsBps(values: ModifierValue[], halfToppingUnitsBps = 5_000): number {
  return toppingUnitsBps(
    values.map((entry) => ({ toppingId: entry.value, placement: entry.placement, ...(entry.double ? { double: true } : {}) })),
    halfToppingUnitsBps,
  );
}

/** Cost of the topping units that exceed the allowance the listed price already covers. */
export function priceToppingUnits(
  unitsBps: number,
  includedUnitsBps: number,
  extraPriceCents: number,
): number {
  assertIntegerCents(extraPriceCents, "Extra topping price");
  return Math.round((Math.max(0, unitsBps - Math.max(0, includedUnitsBps)) * extraPriceCents) / 10_000);
}

export function pricePizza(input: PizzaPricingInput): PizzaPricingResult {
  assertIntegerCents(input.basePriceCents, "Base price");
  assertIntegerCents(input.extraToppingPriceCents, "Extra topping price");
  const recipe = [...new Set(input.recipeToppingIds ?? [])];
  const normalizedToppings = normalizeToppings([
    ...input.toppings,
    ...recipe.map((toppingId) => ({ toppingId, placement: "whole" as const })),
  ]);
  const selectedUnitsBps =
    toppingUnitsBps(normalizedToppings, input.halfToppingUnitsBps) +
    (input.extraCheese || input.recipeExtraCheese ? 10_000 : 0);
  const recipeWeightAdjustment = recipe.reduce((sum, id) => sum + (toppingWeight(id) - 1) * 10_000, 0);
  const includedUnitsBps = Math.min(
    selectedUnitsBps,
    Math.max(0, input.includedToppingUnitsBps) + recipeWeightAdjustment,
  );
  const paidUnitsBps = Math.max(0, selectedUnitsBps - includedUnitsBps);
  const extraToppingTotalCents = Math.round(
    (paidUnitsBps * input.extraToppingPriceCents) / 10_000,
  );
  return {
    normalizedToppings,
    toppingUnitsBps: selectedUnitsBps,
    includedUnitsBps,
    paidUnitsBps,
    extraToppingTotalCents,
    totalCents: input.basePriceCents + extraToppingTotalCents,
  };
}

/** One calculator for browser builds and validated server modifier snapshots. */
export function priceModifierSelections(
  sections: ModifierSection[],
  selections: Array<{ id: string; values: RawModifierValue[] }>,
  halfToppingUnitsBps = 5_000,
) {
  const selected = new Map(selections.map((selection) => [selection.id, selection.values]));
  const shared = new Map<string, { unitsBps: number; includedUnitsBps: number; rate: number }>();
  const priced = sections.filter((section) => !isRetiredSection(section)).map((section) => {
    const raw = selected.get(section.id) ?? [];
    const values = section.source === "toppings" ? normalizeModifierValues(raw)
      : [...new Set(raw.map((entry) => typeof entry === "string" ? entry : entry.value ?? ""))].map((value) => ({ value, placement: "whole" as const }));
    const unitsBps = section.source === "toppings" ? modifierUnitsBps(values, halfToppingUnitsBps) : values.length * 10_000;
    const includedUnitsBps = (section.included ?? (section.source === "toppings" ? 0 : section.max)) * 10_000;
    const optionCents = values.reduce((sum, entry) => sum + (sectionOptionPrices(section)[entry.value] ?? 0), 0);
    let extraCents = optionCents;
    if (section.source === "toppings" && section.sharedGroup) {
      const pool = shared.get(section.sharedGroup) ?? { unitsBps: 0, includedUnitsBps: (section.sharedIncluded ?? 0) * 10_000, rate: section.extraPriceCents ?? 0 };
      pool.unitsBps += unitsBps;
      shared.set(section.sharedGroup, pool);
    } else {
      extraCents += priceToppingUnits(unitsBps, includedUnitsBps, section.extraPriceCents ?? 0);
    }
    return { id: section.id, unitsBps, includedUnitsBps, extraCents, sharedGroup: section.sharedGroup };
  });
  const pools = Object.fromEntries([...shared].map(([id, pool]) => [id, { ...pool, extraCents: priceToppingUnits(pool.unitsBps, pool.includedUnitsBps, pool.rate) }]));
  return {
    sections: priced,
    pools,
    extraCents: priced.reduce((sum, section) => sum + section.extraCents, 0) + Object.values(pools).reduce((sum, pool) => sum + pool.extraCents, 0),
  };
}

/** Strict cents parsing: malformed tender must never turn into a different amount. */
export function parseCashTender(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [dollars, fraction = ""] = value.split(".");
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

export function priceSharedToppingPool(
  pizzas: SharedPizzaInput[],
  sharedAllowanceUnitsBps: number,
): { pizzas: Array<PizzaPricingResult & { lineId: string }>; remainingUnitsBps: number } {
  let remaining = Math.max(0, sharedAllowanceUnitsBps);
  const priced = pizzas.map((pizza) => {
    const units =
      toppingUnitsBps(pizza.toppings, pizza.halfToppingUnitsBps) +
      (pizza.extraCheese ? 10_000 : 0);
    const requested = pizza.includedAllocationUnitsBps;
    const allocation = Math.min(
      units,
      remaining,
      requested === undefined ? remaining : Math.max(0, requested),
    );
    remaining -= allocation;
    return {
      lineId: pizza.lineId,
      ...pricePizza({ ...pizza, includedToppingUnitsBps: allocation }),
    };
  });
  return { pizzas: priced, remainingUnitsBps: remaining };
}

function eligibleLineSubtotal(
  lines: CartLinePrice[],
  promotion: PromotionRule,
  taxableOnly = false,
): number {
  return lines.reduce((sum, line) => {
    if (!line.promotionEligible) return sum;
    if (taxableOnly && !line.taxable) return sum;
    if (promotion.productIds?.length && !promotion.productIds.includes(line.productId)) {
      return sum;
    }
    if (
      promotion.categoryIds?.length &&
      !promotion.categoryIds.includes(line.categoryId)
    ) {
      return sum;
    }
    return sum + line.unitPriceCents * line.quantity;
  }, 0);
}

export function applyPromotions(
  lines: CartLinePrice[],
  promotions: PromotionRule[],
  fulfilment: Fulfilment,
): { discountCents: number; taxableDiscountCents: number; freeDelivery: boolean; applied: AppliedPromotion[] } {
  const subtotal = lines.reduce(
    (sum, line) => sum + line.unitPriceCents * line.quantity,
    0,
  );
  const sorted = [...promotions].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  );
  const usedStackGroups = new Set<string>();
  const applied: AppliedPromotion[] = [];
  let discountCents = 0;
  let taxableDiscountCents = 0;
  let freeDelivery = false;
  let exclusiveApplied = false;

  for (const promotion of sorted) {
    if (exclusiveApplied) break;
    if (promotion.fulfilments?.length && !promotion.fulfilments.includes(fulfilment)) {
      continue;
    }
    if (subtotal < (promotion.minimumCents ?? 0)) continue;
    if (promotion.stackGroup && usedStackGroups.has(promotion.stackGroup)) continue;
    if (!promotion.combinable && applied.length > 0) continue;
    if (applied.some((entry) => entry.id !== promotion.id) && promotion.exclusive) {
      continue;
    }

    const eligibleCents = eligibleLineSubtotal(lines, promotion);
    if (promotion.type !== "free_delivery" && eligibleCents <= 0) continue;
    let amount = 0;
    if (promotion.type === "percentage") {
      amount = Math.round((eligibleCents * promotion.amount) / 10_000);
    } else if (promotion.type === "fixed") {
      amount = Math.min(eligibleCents, promotion.amount);
    } else if (promotion.type === "free_delivery") {
      freeDelivery = true;
    } else {
      // H-11b: this used to be a bare `else`, so any value that was not
      // "percentage" or "fixed" granted free delivery. The type is a string
      // column with no database constraint and the admin route checked only that
      // it was truthy, so a typo — or an old row from a renamed type — silently
      // gave away every delivery fee. Unknown types are now inert.
      continue;
    }
    amount = Math.min(amount, subtotal - discountCents);
    if (amount === 0 && promotion.type !== "free_delivery") continue;
    if (amount > 0 && eligibleCents > 0) {
      const taxableEligibleCents = eligibleLineSubtotal(lines, promotion, true);
      taxableDiscountCents += Math.round((amount * taxableEligibleCents) / eligibleCents);
    }
    discountCents += amount;
    if (promotion.stackGroup) usedStackGroups.add(promotion.stackGroup);
    exclusiveApplied = promotion.exclusive || !promotion.combinable;
    applied.push({
      id: promotion.id,
      name: promotion.name,
      discountCents: amount,
      reason:
        promotion.type === "free_delivery"
          ? "Eligible free-delivery rule"
          : `Applied by priority ${promotion.priority}`,
    });
  }
  return { discountCents, taxableDiscountCents, freeDelivery, applied };
}

export function priceCart(input: CartPricingInput): CartPricingResult {
  for (const line of input.lines) {
    assertIntegerCents(line.unitPriceCents, "Line price");
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 99) {
      throw new Error("Line quantity must be between 1 and 99");
    }
  }
  const menuSubtotalCents = input.lines.reduce(
    (sum, line) => sum + line.unitPriceCents * line.quantity,
    0,
  );
  const promotionResult = applyPromotions(
    input.lines,
    input.promotions ?? [],
    input.fulfilment,
  );
  const discountedMenuSubtotalCents = Math.max(
    0,
    menuSubtotalCents - promotionResult.discountCents,
  );
  const taxableBeforeDiscount = input.lines.reduce(
    (sum, line) =>
      sum + (line.taxable ? line.unitPriceCents * line.quantity : 0),
    0,
  );
  const taxableSubtotalCents = Math.min(
    discountedMenuSubtotalCents,
    Math.max(0, taxableBeforeDiscount - promotionResult.taxableDiscountCents),
  );
  const nonTaxableSubtotalCents = Math.max(
    0,
    discountedMenuSubtotalCents - taxableSubtotalCents,
  );
  const deliveryFeeCents =
    input.fulfilment === "delivery" && !promotionResult.freeDelivery
      ? assertIntegerCents(input.deliveryFeeCents, "Delivery fee")
      : 0;
  const taxBasisCents =
    taxableSubtotalCents + (input.deliveryFeeTaxable ? deliveryFeeCents : 0);
  const taxCents = Math.round((taxBasisCents * input.taxRateBps) / 10_000);
  const tipBasisCents = discountedMenuSubtotalCents;
  let tipCents = 0;
  if (input.tip?.type === "percentage") {
    if (input.tip.valueBps < 0 || input.tip.valueBps > 20_000) {
      throw new Error("Tip percentage is outside the configured safe range");
    }
    tipCents = Math.round((tipBasisCents * input.tip.valueBps) / 10_000);
  } else if (input.tip?.type === "custom") {
    tipCents = assertIntegerCents(input.tip.amountCents, "Custom tip");
    const maxByBasis = Math.round(
      (tipBasisCents * (input.customTipMaxBasisBps ?? 20_000)) / 10_000,
    );
    const absoluteMax = input.customTipMaxCents ?? 50_000;
    if (tipCents > Math.min(maxByBasis, absoluteMax)) {
      throw new Error("Custom tip is above the configured maximum");
    }
  }
  return {
    menuSubtotalCents,
    discountCents: promotionResult.discountCents,
    discountedMenuSubtotalCents,
    taxableSubtotalCents,
    nonTaxableSubtotalCents,
    taxCents,
    deliveryFeeCents,
    tipBasisCents,
    tipCents,
    totalCents:
      discountedMenuSubtotalCents + taxCents + deliveryFeeCents + tipCents,
    appliedPromotions: promotionResult.applied,
  };
}

/**
 * Why a promotion the customer asked for did not come off their bill.
 *
 * `applyPromotions` skips an ineligible offer in silence, which is right for the
 * automatic ones — nobody needs telling that a rule they never heard of did not
 * fire. It is wrong for a code somebody typed in. "THANKS62 applied." next to an
 * unchanged total is the checkout telling the customer something that is not
 * true, and the version that says nothing at all is barely better: they find out
 * at the counter.
 *
 * So this answers the question the customer is actually asking — *why not* — in
 * the same order `applyPromotions` makes its decisions, and returns the first
 * test the cart fails. It reports the reason only; the sentence is assembled by
 * the caller, which is the layer that knows what the eligible products are
 * called. Returns null when nothing here explains it, so a caller can fall back
 * to a general apology rather than assert a reason it does not have.
 *
 * Only meaningful for a promotion that did *not* appear in `appliedPromotions`.
 */
export type PromotionMiss =
  | { reason: "fulfilment"; fulfilments: Fulfilment[] }
  | { reason: "minimum"; minimumCents: number; shortfallCents: number }
  | { reason: "items" }
  | { reason: "combination" };

export function explainPromotionMiss(
  lines: CartLinePrice[],
  promotion: PromotionRule,
  fulfilment: Fulfilment,
  applied: AppliedPromotion[] = [],
): PromotionMiss | null {
  if (promotion.fulfilments?.length && !promotion.fulfilments.includes(fulfilment)) {
    return { reason: "fulfilment", fulfilments: [...promotion.fulfilments] };
  }
  const subtotal = lines.reduce((sum, line) => sum + line.unitPriceCents * line.quantity, 0);
  const minimumCents = promotion.minimumCents ?? 0;
  if (subtotal < minimumCents) {
    return { reason: "minimum", minimumCents, shortfallCents: minimumCents - subtotal };
  }
  // Free delivery is the one type that does not need an eligible line, so an
  // item test would name the wrong reason for it.
  if (promotion.type !== "free_delivery" && eligibleLineSubtotal(lines, promotion) <= 0) {
    return { reason: "items" };
  }
  // Everything this offer needs is in the cart, so what stopped it was another
  // offer already on the order — an exclusive one, or one that is not
  // combinable. Worth saying plainly: the customer's code is fine and their
  // cart is fine, and neither is the thing to change.
  if (applied.length) return { reason: "combination" };
  return null;
}

/**
 * Canadian cash rounding, applied to a total about to be paid with notes and
 * coins.
 *
 * The penny stopped being minted in 2012 and there is no 1¢ or 2¢ to hand back,
 * so a cash total settles to the nearest five cents — up or down, ties up, and
 * only ever for cash. **The bill itself does not change.** A C$16.98 order is
 * C$16.98 on the receipt, in the day's takings and on the HST return whatever
 * the customer pays with; the rounding is a property of handing over coins, and
 * treating it as a discount would put the till out against the books by a cent
 * or two on every cash order.
 *
 * Rounding away from zero on a tie is the published convention and the one that
 * matches every other till in the country: .03 rounds up to .05, .02 down to
 * .00, so the restaurant and the customer each give up the same fraction of a
 * cent over a day's orders.
 */
export const CASH_ROUNDING_CENTS = 5;

export function roundCashCents(cents: number): number {
  assertIntegerCents(cents, "Cash total");
  return Math.round(cents / CASH_ROUNDING_CENTS) * CASH_ROUNDING_CENTS;
}

/**
 * The notes and coins in a Canadian till, largest first.
 *
 * The C$100 note is included because it is legal tender and people pay with
 * them; whether the restaurant keeps enough float to break one is a decision for
 * the person at the counter, not arithmetic. There is no penny, which is exactly
 * why `roundCashCents` exists.
 */
export const CASH_DENOMINATIONS: ReadonlyArray<{ valueCents: number; label: string }> = [
  { valueCents: 10_000, label: "$100" },
  { valueCents: 5_000, label: "$50" },
  { valueCents: 2_000, label: "$20" },
  { valueCents: 1_000, label: "$10" },
  { valueCents: 500, label: "$5" },
  { valueCents: 200, label: "toonie" },
  { valueCents: 100, label: "loonie" },
  { valueCents: 25, label: "quarter" },
  { valueCents: 10, label: "dime" },
  { valueCents: 5, label: "nickel" },
];

export type CashChange = {
  /** What the order costs. Unchanged by any of this. */
  totalCents: number;
  /** That total settled to the nearest nickel, which is what cash can pay. */
  roundedTotalCents: number;
  /** Rounded total minus the real total: negative when the customer pays less. */
  roundingCents: number;
  tenderedCents: number;
  /** Change owed. Zero when the customer has not yet handed over enough. */
  changeCents: number;
  /** How much is still owed, when they have not. */
  shortCents: number;
  /** The change counted out into notes and coins. */
  breakdown: Array<{ label: string; count: number; valueCents: number }>;
};

/**
 * What to hand back, and what to count out.
 *
 * The breakdown is the part that earns its keep at a busy counter: "C$3.05" is
 * a number to work out, "a toonie, a loonie and a nickel" is a movement. It is
 * the greedy decomposition, which is provably minimal for Canadian
 * denominations, and it always sums to `changeCents` exactly because the change
 * is a multiple of five cents by construction.
 *
 * A short payment is reported rather than turned into negative change — the
 * counter is mid-transaction while the customer counts out the rest, and a
 * screen showing "−C$4.00 change" during that is a screen that gets misread.
 */
export function cashChange(totalCents: number, tenderedCents: number): CashChange {
  assertIntegerCents(totalCents, "Order total");
  assertIntegerCents(tenderedCents, "Cash received");
  const roundedTotalCents = roundCashCents(totalCents);
  const difference = tenderedCents - roundedTotalCents;
  const changeCents = Math.max(0, difference);
  const breakdown: CashChange["breakdown"] = [];
  let remaining = changeCents;
  for (const denomination of CASH_DENOMINATIONS) {
    const count = Math.floor(remaining / denomination.valueCents);
    if (count > 0) {
      breakdown.push({ label: denomination.label, count, valueCents: denomination.valueCents });
      remaining -= count * denomination.valueCents;
    }
  }
  return {
    totalCents,
    roundedTotalCents,
    roundingCents: roundedTotalCents - totalCents,
    tenderedCents,
    changeCents,
    shortCents: Math.max(0, -difference),
    breakdown,
  };
}

export function haversineKm(
  latitudeA: number,
  longitudeA: number,
  latitudeB: number,
  longitudeB: number,
): number {
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const dLat = toRadians(latitudeB - latitudeA);
  const dLon = toRadians(longitudeB - longitudeA);
  const latA = toRadians(latitudeA);
  const latB = toRadians(latitudeB);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(latA) * Math.cos(latB) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * The delivery fee for an address this far from the store, in a straight line.
 *
 * Owner's rule (December 2026): the base fee covers the first `includedKm`,
 * then `perKmCents` for every kilometre started beyond it — 6.3 km from the
 * store with 5 included is two more kilometres, not 1.3. Distances are rounded
 * to the nearest 10 m first, so an address measured at 5.0004 km is not
 * charged for a sixth kilometre it is a hand's width into.
 *
 * Without a per-km rate the fee is flat, exactly as it was before this rule.
 */
/** The owner's rule when a saved delivery setting predates it. */
export const DELIVERY_DISTANCE_DEFAULTS = { includedKm: 5, perKmCents: 75 } as const;

/**
 * The per-km part of the delivery setting. A setting saved before the rule
 * existed has neither field and gets the owner's rule; once either is saved
 * from Admin → Settings, the saved values are used as they are (a per-km rate
 * of 0 turns it back into a flat fee).
 */
export function deliveryDistancePricing(setting: { includedKm?: unknown; perKmCents?: unknown }): { includedKm: number; perKmCents: number } {
  if (setting.includedKm === undefined && setting.perKmCents === undefined) return { ...DELIVERY_DISTANCE_DEFAULTS };
  const includedKm = Number(setting.includedKm ?? DELIVERY_DISTANCE_DEFAULTS.includedKm);
  const perKmCents = Number(setting.perKmCents ?? DELIVERY_DISTANCE_DEFAULTS.perKmCents);
  return {
    includedKm: Number.isFinite(includedKm) && includedKm >= 0 ? includedKm : DELIVERY_DISTANCE_DEFAULTS.includedKm,
    perKmCents: Number.isInteger(perKmCents) && perKmCents >= 0 ? perKmCents : DELIVERY_DISTANCE_DEFAULTS.perKmCents,
  };
}

export function deliveryFeeForDistance(
  distanceKm: number,
  pricing: { feeCents: number; includedKm?: number; perKmCents?: number },
): number {
  const perKm = Math.max(0, Math.round(Number(pricing.perKmCents ?? 0)));
  const included = Number(pricing.includedKm ?? 0);
  if (!perKm || !Number.isFinite(included) || !Number.isFinite(distanceKm)) return pricing.feeCents;
  const beyond = Math.round(Math.max(0, distanceKm - Math.max(0, included)) * 100) / 100;
  return pricing.feeCents + Math.ceil(beyond) * perKm;
}

export function validateDelivery(
  address: AddressValidation,
  config: DeliveryConfig,
  menuSubtotalCents: number,
  freeDelivery = false,
): DeliveryEligibility {
  if (!address.validated || address.latitude === null || address.longitude === null) {
    return { eligible: false, distanceKm: null, feeCents: 0, reason: "address_unverified" };
  }
  if (config.originLatitude === null || config.originLongitude === null) {
    return {
      eligible: false,
      distanceKm: null,
      feeCents: 0,
      reason: "restaurant_origin_unconfigured",
    };
  }
  const distanceKm = haversineKm(
    config.originLatitude,
    config.originLongitude,
    address.latitude,
    address.longitude,
  );
  if (distanceKm > config.radiusKm) {
    return { eligible: false, distanceKm, feeCents: 0, reason: "outside_radius" };
  }
  if (menuSubtotalCents < config.minimumCents) {
    return { eligible: false, distanceKm, feeCents: 0, reason: "below_minimum" };
  }
  return {
    eligible: true,
    distanceKm,
    feeCents: freeDelivery ? 0 : deliveryFeeForDistance(distanceKm, config),
    reason: "eligible",
  };
}

export function isTimeWithinConfiguredHours(
  weekday: number,
  minuteOfDay: number,
  hours: Array<{ weekday: number; openMinute: number; closeMinute: number }>,
): boolean {
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return false;
  if (!Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay > 1440) {
    return false;
  }
  const schedule = hours.find((entry) => entry.weekday === weekday);
  return Boolean(
    schedule &&
      minuteOfDay >= schedule.openMinute &&
      minuteOfDay <= schedule.closeMinute,
  );
}

export type ClockEventRecord = {
  action: ClockAction;
  occurredAt: number;
  id?: string;
  sessionId?: string | null;
};

export type ClockTimelineIssue = {
  eventId: string | null;
  action: ClockAction;
  occurredAt: number;
  stateBefore: ClockState;
  message: string;
};

/**
 * Validates the event log with the same state machine used by a live punch.
 *
 * Manager-entered events used to bypass this check, allowing duplicate clock-outs
 * and overlapping clock-ins into payroll. Keeping this pure makes it usable before
 * every database write and in the read path, where a damaged legacy record can be
 * shown as "needs attention" instead of turning the whole employee page into a 500.
 */
export function inspectClockTimeline(events: ClockEventRecord[]): {
  state: ClockState;
  sessionId: string | null;
  issues: ClockTimelineIssue[];
} {
  const ordered = events
    .map((event, inputOrder) => ({ event, inputOrder }))
    .sort((left, right) => left.event.occurredAt - right.event.occurredAt || left.inputOrder - right.inputOrder);
  const issues: ClockTimelineIssue[] = [];
  let state: ClockState = "clocked_out";
  let sessionId: string | null = null;

  for (const { event } of ordered) {
    try {
      const next = nextClockState(state, event.action);
      if (
        event.action !== "clock_in" &&
        sessionId !== null &&
        event.sessionId !== undefined &&
        event.sessionId !== sessionId
      ) {
        issues.push({
          eventId: event.id ?? null,
          action: event.action,
          occurredAt: event.occurredAt,
          stateBefore: state,
          message: `The ${event.action.replaceAll("_", " ")} punch belongs to a different shift.`,
        });
      }
      if (event.action === "clock_in") sessionId = event.sessionId ?? null;
      state = next;
      if (state === "clocked_out") sessionId = null;
    } catch {
      issues.push({
        eventId: event.id ?? null,
        action: event.action,
        occurredAt: event.occurredAt,
        stateBefore: state,
        message: `Cannot ${event.action.replaceAll("_", " ")} while ${state.replaceAll("_", " ")}.`,
      });
    }
  }

  return { state, sessionId, issues };
}

export type WorkSession = {
  clockIn: number;
  clockOut: number | null;
  breakMs: number;
  paidMs: number;
  open: boolean;
};

/**
 * Turns the raw clock event log into the shifts a person actually worked. Unpaid
 * breaks are subtracted; a session still open (or one whose clock-out is missing)
 * is returned with `open: true` and paid time measured up to `asOf`, so an
 * in-progress shift shows a running total instead of vanishing from a timesheet.
 */
export function buildWorkSessions(events: ClockEventRecord[], asOf = Date.now()): WorkSession[] {
  const ordered = [...events].sort((left, right) => left.occurredAt - right.occurredAt);
  const sessions: WorkSession[] = [];
  let current: WorkSession | null = null;
  let breakStartedAt: number | null = null;
  for (const event of ordered) {
    if (event.action === "clock_in") {
      if (current) sessions.push(current);
      current = { clockIn: event.occurredAt, clockOut: null, breakMs: 0, paidMs: 0, open: true };
      breakStartedAt = null;
      continue;
    }
    if (!current) continue;
    if (event.action === "break_start") breakStartedAt = event.occurredAt;
    if (event.action === "break_end" && breakStartedAt !== null) {
      current.breakMs += Math.max(0, event.occurredAt - breakStartedAt);
      breakStartedAt = null;
    }
    if (event.action === "clock_out") {
      if (breakStartedAt !== null) {
        current.breakMs += Math.max(0, event.occurredAt - breakStartedAt);
        breakStartedAt = null;
      }
      current.clockOut = event.occurredAt;
      current.open = false;
      sessions.push(current);
      current = null;
    }
  }
  if (current) {
    if (breakStartedAt !== null) current.breakMs += Math.max(0, asOf - breakStartedAt);
    sessions.push(current);
  }
  return sessions.map((session) => {
    const end = session.clockOut ?? asOf;
    return { ...session, paidMs: Math.max(0, end - session.clockIn - session.breakMs) };
  });
}

export type TimesheetDay = {
  date: string;
  paidMs: number;
  breakMs: number;
  firstIn: number | null;
  lastOut: number | null;
  open: boolean;
};

const dayKey = (timestamp: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(timestamp));

/** Converts a restaurant-local calendar time to its UTC timestamp, including DST. */
export function zonedDateTimeToUtc(date: string, minuteOfDay: number, timeZone: string): number {
  const [year, month, day] = date.split("-").map(Number);
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  let guess = targetAsUtc;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let pass = 0; pass < 3; pass += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map((part) => [part.type, part.value]));
    const representedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    guess += targetAsUtc - representedAsUtc;
  }
  return guess;
}

/** A shift is counted on the day it started, so an overnight close stays on one day. */
export function buildTimesheet(
  events: ClockEventRecord[],
  timeZone: string,
  asOf = Date.now(),
): { days: TimesheetDay[]; totalPaidMs: number; totalBreakMs: number; openSession: boolean } {
  const sessions = buildWorkSessions(events, asOf);
  const byDay = new Map<string, TimesheetDay>();
  for (const session of sessions) {
    const key = dayKey(session.clockIn, timeZone);
    const day = byDay.get(key) ?? { date: key, paidMs: 0, breakMs: 0, firstIn: null, lastOut: null, open: false };
    day.paidMs += session.paidMs;
    day.breakMs += session.breakMs;
    day.firstIn = day.firstIn === null ? session.clockIn : Math.min(day.firstIn, session.clockIn);
    day.lastOut = session.clockOut === null ? day.lastOut : Math.max(day.lastOut ?? 0, session.clockOut);
    day.open = day.open || session.open;
    byDay.set(key, day);
  }
  const days = [...byDay.values()].sort((left, right) => left.date.localeCompare(right.date));
  return {
    days,
    totalPaidMs: days.reduce((sum, day) => sum + day.paidMs, 0),
    totalBreakMs: days.reduce((sum, day) => sum + day.breakMs, 0),
    openSession: sessions.some((session) => session.open),
  };
}

export type PayrollPeriod = "weekly" | "biweekly";

/**
 * The pay period containing `now`, counted forward from the employer's anchor
 * date so periods never drift. Returned bounds are inclusive of the start and
 * exclusive of the end.
 */
export function payPeriodFor(
  now: number,
  options: { period?: PayrollPeriod; anchor: number; offsetPeriods?: number; timeZone?: string },
): { start: number; end: number; index: number } {
  const days = options.period === "weekly" ? 7 : 14;
  const length = days * 86_400_000;
  if (options.timeZone) {
    const anchorKey = dayKey(options.anchor, options.timeZone);
    const nowKey = dayKey(now, options.timeZone);
    const dayNumber = (key: string) => {
      const [year, month, day] = key.split("-").map(Number);
      return Date.UTC(year, month - 1, day) / 86_400_000;
    };
    const index = Math.floor((dayNumber(nowKey) - dayNumber(anchorKey)) / days) + (options.offsetPeriods ?? 0);
    const dateAt = (offsetDays: number) => new Date((dayNumber(anchorKey) + offsetDays) * 86_400_000).toISOString().slice(0, 10);
    const start = zonedDateTimeToUtc(dateAt(index * days), 0, options.timeZone);
    const end = zonedDateTimeToUtc(dateAt((index + 1) * days), 0, options.timeZone);
    return { start, end, index };
  }
  const elapsed = now - options.anchor;
  const index = Math.floor(elapsed / length) + (options.offsetPeriods ?? 0);
  const start = options.anchor + index * length;
  return { start, end: start + length, index };
}

export const ONTARIO_WEEKLY_OVERTIME_MINUTES = 44 * 60;

/**
 * Ontario pays overtime after 44 hours in a work week, not after 8 in a day, so
 * hours are banked per week before the threshold is applied. `weekStartsOn` is a
 * weekday index (0 = Sunday) matching the employer's declared work week.
 */
export function splitOvertime(
  days: Array<{ date: string; paidMs: number }>,
  options: { weeklyOvertimeMinutes?: number; weekStartsOn?: number; timeZone?: string } = {},
): { regularMs: number; overtimeMs: number; weeks: Array<{ weekStart: string; paidMs: number; regularMs: number; overtimeMs: number }> } {
  const threshold = Math.max(0, options.weeklyOvertimeMinutes ?? ONTARIO_WEEKLY_OVERTIME_MINUTES) * 60_000;
  const weekStartsOn = options.weekStartsOn ?? 0;
  const weeks = new Map<string, number>();
  for (const day of days) {
    const [year, month, date] = day.date.split("-").map(Number);
    const utc = Date.UTC(year, month - 1, date);
    const offset = (new Date(utc).getUTCDay() - weekStartsOn + 7) % 7;
    const key = new Date(utc - offset * 86_400_000).toISOString().slice(0, 10);
    weeks.set(key, (weeks.get(key) ?? 0) + day.paidMs);
  }
  const rows = [...weeks.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([weekStart, paidMs]) => ({
      weekStart,
      paidMs,
      regularMs: threshold ? Math.min(paidMs, threshold) : paidMs,
      overtimeMs: threshold ? Math.max(0, paidMs - threshold) : 0,
    }));
  return {
    regularMs: rows.reduce((sum, row) => sum + row.regularMs, 0),
    overtimeMs: rows.reduce((sum, row) => sum + row.overtimeMs, 0),
    weeks: rows,
  };
}

/** Gross pay for a period at the standard time-and-a-half overtime rate. */
export function grossPayCents(regularMs: number, overtimeMs: number, wageCents: number, overtimeMultiplierBps = 15_000): number {
  if (!Number.isSafeInteger(wageCents) || wageCents < 0) throw new Error("Wage must be a non-negative whole number of cents");
  const hourly = wageCents / 3_600_000;
  return Math.round(regularMs * hourly + (overtimeMs * hourly * overtimeMultiplierBps) / 10_000);
}

export type WeeklyHours = Array<{ weekday: number; openMinute: number; closeMinute: number; label?: string }>;

// Apply the exception to the requested calendar date, never to subsequent Thursdays.
export const NEW_YEAR_EVE = "2026-12-31";
export function isNewYearEve(timestamp: number, timeZone: string): boolean {
  return timeZone === "America/Toronto" && dayKey(timestamp, timeZone) === NEW_YEAR_EVE;
}

export function hoursForDate<T extends { weekday: number; closeMinute: number }>(
  hours: T[], timestamp: number, timeZone: string,
): T[] {
  if (!isNewYearEve(timestamp, timeZone)) return hours;
  return hours.map((row) => row.weekday === 4 ? { ...row, closeMinute: 1440 } : row);
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The weekday and minute-of-day a timestamp falls on in the restaurant's zone. */
export function zonedParts(timestamp: number, timeZone: string): { weekday: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp));
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    weekday: WEEKDAY_INDEX[value("weekday")] ?? 0,
    minute: Number(value("hour")) * 60 + Number(value("minute")),
  };
}

/**
 * The instant `dayOffset` local days from now at `minuteOfDay` local time. Adding
 * plain milliseconds would drift by an hour across a daylight-saving change, so
 * the result is corrected once against the zone it actually lands in.
 */
function zonedTimestamp(now: number, dayOffset: number, minuteOfDay: number, timeZone: string): number {
  const from = zonedParts(now, timeZone);
  const naive = now + (dayOffset * 1440 + minuteOfDay - from.minute) * 60_000;
  const landed = zonedParts(naive, timeZone);
  const drift = ((minuteOfDay - landed.minute + 720) % 1440 + 1440) % 1440 - 720;
  return naive + drift * 60_000;
}

export function isStoreOpenAt(timestamp: number, hours: WeeklyHours, timeZone: string): boolean {
  const { weekday, minute } = zonedParts(timestamp, timeZone);
  return isTimeWithinConfiguredHours(weekday, minute, hoursForDate(hours, timestamp, timeZone));
}

/**
 * H-08: a holiday, a one-off closure, or "stop taking orders for an hour".
 *
 * A window with an end, which is the property that makes it safe to set and
 * forget. The only control that existed before was an indefinite `paused`
 * toggle, which someone has to remember to turn back off — so the store either
 * stayed shut after the holiday or took orders during it.
 *
 * Scope matters as much as the window: closing delivery while the driver is off
 * and the counter keeps selling is the common case, not the exception.
 */
export type StoreClosure = {
  id: string;
  startsAt: number;
  endsAt: number;
  scope: "both" | "pickup" | "delivery";
  reason: string;
  customerMessage: string | null;
};

/** The closure covering `at` for this fulfilment, or null. Earliest end first. */
export function activeClosure(
  at: number,
  closures: StoreClosure[],
  fulfilment?: Fulfilment,
): StoreClosure | null {
  const matches = closures.filter(
    (closure) =>
      at >= closure.startsAt &&
      at < closure.endsAt &&
      (closure.scope === "both" || !fulfilment || closure.scope === fulfilment),
  );
  if (!matches.length) return null;
  // The one that ends soonest, so "we reopen at" is the earliest truthful answer.
  return matches.reduce((soonest, closure) => (closure.endsAt < soonest.endsAt ? closure : soonest));
}

export type StoreStatus = {
  open: boolean;
  /** When the restaurant next opens, or when it closes if it is open now. */
  changesAt: number | null;
  weekdayLabel: string;
  /**
   * The last moment a new order is accepted today.
   *
   * Distinct from `changesAt`, and the distinction is the point: a kitchen that
   * closes at 22:00 cannot start a pizza at 21:59. Orders stop at the cutoff;
   * the doors close later.
   */
  acceptingUntil: number | null;
  /** Set when a closure — not the weekly schedule — is what is shutting the store. */
  closure: StoreClosure | null;
};

export function storeStatus(
  now: number,
  hours: WeeklyHours,
  timeZone: string,
  options: { closures?: StoreClosure[]; fulfilment?: Fulfilment; lastOrderCutoffMinutes?: number } = {},
): StoreStatus {
  const closure = activeClosure(now, options.closures ?? [], options.fulfilment);
  if (closure) {
    // A closure overrides the weekly schedule outright, and `changesAt` becomes
    // the end of the closure rather than the next scheduled opening — telling a
    // customer the store opens at 11 when it is shut until Tuesday is worse than
    // saying nothing.
    return { open: false, changesAt: closure.endsAt, weekdayLabel: "", acceptingUntil: null, closure };
  }
  if (!hours.length) {
    return { open: true, changesAt: null, weekdayLabel: "", acceptingUntil: null, closure: null };
  }
  const cutoff = Math.max(0, options.lastOrderCutoffMinutes ?? 0);
  const { weekday, minute } = zonedParts(now, timeZone);
  const today = hoursForDate(hours, now, timeZone).find((entry) => entry.weekday === weekday);
  if (today && minute >= today.openMinute && minute <= today.closeMinute) {
    const acceptingUntil = zonedTimestamp(now, 0, Math.max(today.openMinute, today.closeMinute - cutoff), timeZone);
    return {
      // Past the cutoff the store is still open but no longer taking orders, so
      // `open` reports what the customer can actually do rather than whether the
      // lights are on.
      open: cutoff === 0 || now <= acceptingUntil,
      changesAt: zonedTimestamp(now, 0, today.closeMinute, timeZone),
      weekdayLabel: today.label ?? "",
      acceptingUntil,
      closure: null,
    };
  }
  for (let offset = 0; offset < 8; offset += 1) {
    const day = hours.find((entry) => entry.weekday === (weekday + offset) % 7);
    if (!day) continue;
    if (offset === 0 && minute > day.openMinute) continue;
    return {
      open: false,
      changesAt: zonedTimestamp(now, offset, day.openMinute, timeZone),
      weekdayLabel: day.label ?? "",
      acceptingUntil: null,
      closure: null,
    };
  }
  return { open: false, changesAt: null, weekdayLabel: "", acceptingUntil: null, closure: null };
}

/**
 * Order times the restaurant can actually accept: inside opening hours, far enough
 * ahead to cover the current lead time, and on the interval the store schedules by.
 * Offering only these keeps a customer from picking a time the kitchen must reject.
 */
export function nextOrderSlots(options: {
  now: number;
  hours: WeeklyHours;
  timeZone: string;
  leadMinutes: number;
  intervalMinutes?: number;
  limit?: number;
  horizonDays?: number;
}): number[] {
  const { now, hours, timeZone, leadMinutes } = options;
  const interval = Math.max(5, options.intervalMinutes ?? 15);
  const limit = options.limit ?? 48;
  const horizon = options.horizonDays ?? 7;
  if (!hours.length) return [];
  const earliest = now + leadMinutes * 60_000;
  const { weekday, minute } = zonedParts(now, timeZone);
  const slots: number[] = [];
  for (let offset = 0; offset <= horizon && slots.length < limit; offset += 1) {
    const day = hoursForDate(hours, zonedTimestamp(now, offset, 720, timeZone), timeZone)
      .find((entry) => entry.weekday === (weekday + offset) % 7);
    if (!day) continue;
    const first = Math.ceil(day.openMinute / interval) * interval;
    // `1440` expresses "midnight at the end of this day" in the hours model,
    // but as a timestamp it belongs to the next weekday at minute zero. Do not
    // offer that boundary as a slot: the schedule validator would correctly
    // judge it against the next day's hours and reject what the UI just offered.
    const last = Math.min(day.closeMinute, 1439);
    for (let slotMinute = first; slotMinute <= last && slots.length < limit; slotMinute += interval) {
      // A slot on today's row that has already passed is skipped rather than moved.
      if (offset === 0 && slotMinute < minute) continue;
      const timestamp = zonedTimestamp(now, offset, slotMinute, timeZone);
      if (timestamp >= earliest) slots.push(timestamp);
    }
  }
  return slots;
}

export function validateRefundAmount(
  capturedCents: number,
  alreadyRefundedCents: number,
  requestedCents: number,
): number {
  assertIntegerCents(capturedCents, "Captured amount");
  assertIntegerCents(alreadyRefundedCents, "Previously refunded amount");
  assertIntegerCents(requestedCents, "Requested refund");
  const remaining = capturedCents - alreadyRefundedCents;
  if (remaining < 0 || requestedCents < 1 || requestedCents > remaining) {
    throw new Error("Refund amount exceeds the captured, unrefunded balance");
  }
  return remaining - requestedCents;
}

export function canTransitionOrderStatus(
  fulfilment: Fulfilment,
  from: string,
  to: string,
  override = false,
): boolean {
  if (from === to) return false;
  if (to === "cancelled") return from !== "completed" && from !== "cancelled";
  if (from === "cancelled" || from === "completed") return false;
  if (override) return (STATUS_PATHS[fulfilment] as readonly string[]).includes(to);
  const path = STATUS_PATHS[fulfilment] as readonly string[];
  return path.indexOf(to) === path.indexOf(from) + 1;
}

export type ClockAction = "clock_in" | "break_start" | "break_end" | "clock_out";
export type ClockState = "clocked_out" | "working" | "on_break";

export function nextClockState(state: ClockState, action: ClockAction): ClockState {
  const transitions: Record<ClockState, Partial<Record<ClockAction, ClockState>>> = {
    clocked_out: { clock_in: "working" },
    working: { break_start: "on_break", clock_out: "clocked_out" },
    on_break: { break_end: "working" },
  };
  const next = transitions[state][action];
  if (!next) throw new Error(`Invalid time-clock transition: ${state} → ${action}`);
  return next;
}

export function calculatePaidMilliseconds(
  events: Array<{ action: ClockAction; occurredAt: number }>,
  now = Date.now(),
): number {
  const sorted = [...events].sort((a, b) => a.occurredAt - b.occurredAt);
  let state: ClockState = "clocked_out";
  let paidStartedAt: number | null = null;
  let total = 0;
  for (const event of sorted) {
    const next = nextClockState(state, event.action);
    if (event.action === "clock_in" || event.action === "break_end") {
      paidStartedAt = event.occurredAt;
    }
    if ((event.action === "break_start" || event.action === "clock_out") && paidStartedAt !== null) {
      total += event.occurredAt - paidStartedAt;
      paidStartedAt = null;
    }
    state = next;
  }
  if (state === "working" && paidStartedAt !== null) total += now - paidStartedAt;
  return total;
}

export function hasPermission(
  role: "owner" | "manager" | "employee",
  permissions: string[],
  required: string,
): boolean {
  return role === "owner" || permissions.includes(required);
}

export async function hashOpaqueToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function generateOpaqueToken(bytes = 32): string {
  if (bytes < 24) throw new Error("Public tokens must contain at least 192 bits");
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const byte of buffer) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
