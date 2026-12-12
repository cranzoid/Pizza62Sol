/**
 * Turning an order's stored snapshots into something a person can read.
 *
 * `order_items.snapshot_json` is the immutable record of what was ordered —
 * toppings by id with a placement, modifier sections with their chosen values,
 * recipe omissions, the halal and extra-cheese flags. It is exact, and it is
 * unreadable: `{"toppingId":"pepperoni","placement":"left"}` tells a customer
 * checking their confirmation nothing.
 *
 * Every human-facing rendering of an order — the confirmation email, the
 * restaurant alert, the printed kitchen ticket — needs the same translation, so
 * it lives here once. A confirmation that said "1 x Large Pizza" and stopped is
 * what makes a wrong order an argument instead of a correction, and the kitchen
 * cannot make a half-and-half it cannot see.
 *
 * **Placement is grouped, not suffixed.** `Pepperoni (L), Mushroom (L), Onion
 * (R)` makes a reader assemble the pizza in their head, and a tired one at 9pm
 * misses it. `LEFT HALF: Pepperoni, Mushroom` / `RIGHT HALF: Onion` says the
 * same thing in the shape the kitchen actually works in.
 *
 * **Nothing here touches the database.** The printed ticket is rendered in the
 * browser from the dashboard payload and the emails are rendered on the server
 * from a query; they can only share this code while it stays pure. The loader
 * that reads `order_items` lives in `lib/notifications/order-details.ts`.
 */
import { formatMoney } from "@/lib/domain";
import type { ModifierSection } from "@/lib/domain";
import { drinkSummary } from "@/lib/drink-slots";

export type SnapshotPlacement = "whole" | "left" | "right";

export type ItemSnapshot = {
  halal?: unknown;
  extraCheese?: unknown;
  recipeOmissions?: unknown;
  toppings?: unknown;
  modifiers?: unknown;
  productConfiguration?: { sections?: ModifierSection[] };
};

type SnapshotTopping = { toppingId?: string; placement?: string; double?: unknown };
type SnapshotModifier = {
  id?: string;
  label?: string;
  group?: string;
  values?: Array<{ value?: string; label?: string; placement?: string; double?: unknown }>;
};

/**
 * "Pepperoni x2" for a double portion. Plain ASCII on purpose: the thermal
 * printer's code page has no multiplication sign, and the owner asked for x2.
 */
export function portionLabel(name: string, double: unknown): string {
  return double === true ? `${name} x2` : name;
}

/** One order line, with every choice on it resolved to display text. */
export type OrderItemDetail = {
  quantity: number;
  productName: string;
  variationName: string | null;
  unitPriceCents: number;
  lineTotalCents: number;
  /** Preparation-critical, printed loudly: HALAL, EXTRA CHEESE, NO MUSHROOMS. */
  flags: string[];
  /** Label/value pairs — topping placements first, then modifier groups. */
  details: Array<{ label: string; value: string }>;
  instructions: string | null;
};

function normalizePlacement(raw: string | undefined): SnapshotPlacement {
  return raw === "left" || raw === "right" ? raw : "whole";
}

const PLACEMENT_LABEL: Record<SnapshotPlacement, string> = {
  whole: "Toppings",
  left: "Left half",
  right: "Right half",
};

/**
 * Groups topping selections by where they go.
 *
 * A pizza with nothing on the halves gets one "Toppings" row and reads like a
 * normal list; only a genuine half-and-half grows the extra rows, so the common
 * case is not made noisier to serve the rare one.
 */
export function toppingDetails(
  toppings: Array<{ toppingId?: string; placement?: string; double?: unknown }>,
  toppingNames: Map<string, string>,
): Array<{ label: string; value: string }> {
  const grouped = new Map<SnapshotPlacement, string[]>();
  for (const topping of toppings) {
    const id = String(topping.toppingId ?? "");
    if (!id) continue;
    const placement = normalizePlacement(topping.placement);
    const list = grouped.get(placement) ?? [];
    list.push(portionLabel(toppingNames.get(id) ?? id, topping.double));
    grouped.set(placement, list);
  }
  // Whole first: it is the base the halves are added to.
  return (["whole", "left", "right"] as const)
    .filter((placement) => grouped.get(placement)?.length)
    .map((placement) => ({
      label: PLACEMENT_LABEL[placement],
      value: (grouped.get(placement) ?? []).join(", "),
    }));
}

/**
 * Modifier sections — crust, sauce, wing flavour, the pizzas inside a deal.
 *
 * Values keep their own placement suffix rather than being grouped: a deal's
 * "Pizza 1 toppings" section is already a labelled group, and splitting it again
 * by side would bury which pizza it belongs to.
 */
export function modifierDetails(modifiers: SnapshotModifier[], sections: ModifierSection[] = []): Array<{ label: string; value: string }> {
  const drinks = drinkSummary(modifiers.map((modifier) => ({ id: modifier.id ?? "", values: (modifier.values ?? []).map((value) => ({ value: value.value ?? "", label: value.label ?? value.value ?? "" })) })), sections).filter((entry) => entry.text);
  const drinkIds = new Set(drinks.flatMap((entry) => [...entry.ids]));
  return [...modifiers
    .filter((modifier) => !drinkIds.has(modifier.id ?? ""))
    .filter((modifier) => (modifier.values ?? []).length)
    .map((modifier) => ({
      label: modifier.group ? `${modifier.group} · ${modifier.label ?? ""}` : String(modifier.label ?? "Options"),
      value: (modifier.values ?? [])
        .map((entry) => {
          const label = portionLabel(String(entry.label ?? entry.value ?? ""), entry.double);
          const placement = normalizePlacement(entry.placement);
          return placement === "whole" ? label : `${label} (${placement === "left" ? "left half" : "right half"})`;
        })
        .join(", "),
    })), ...drinks.map((entry) => ({ label: "Included drinks", value: entry.text }))];
}

/**
 * Extra cheese and every deliberate omission, in the order they matter.
 *
 * `halal` is still read, deliberately. Halal was withdrawn from the menu and
 * nothing writes the flag any more — but every order placed before the
 * withdrawal has it frozen in its stored snapshot, and this function feeds the
 * kitchen ticket, the thermal print, the confirmation email and the customer's
 * order page. Dropping the line would silently reprint historical orders as
 * something they were not. It costs one branch to keep them truthful.
 */
export function snapshotFlags(snapshot: ItemSnapshot): string[] {
  const flags: string[] = [];
  if (snapshot.halal) flags.push("Halal");
  if (snapshot.extraCheese) flags.push("Extra cheese");
  const omissions = Array.isArray(snapshot.recipeOmissions) ? (snapshot.recipeOmissions as string[]) : [];
  for (const omission of omissions) flags.push(`No ${omission}`);
  return flags;
}

/** Every choice on one item, whichever surface is asking. */
export function snapshotDetails(
  snapshot: ItemSnapshot,
  toppingNames: Map<string, string>,
): Array<{ label: string; value: string }> {
  // A recipe topping left off stays in the stored build (that is how the
  // server checks the recipe) but is not listed as a topping: "Toppings:
  // Mushrooms" above "** NO MUSHROOMS **" is a ticket arguing with itself.
  const omitted = new Set(Array.isArray(snapshot.recipeOmissions) ? (snapshot.recipeOmissions as string[]) : []);
  const toppings = (Array.isArray(snapshot.toppings) ? (snapshot.toppings as SnapshotTopping[]) : [])
    .filter((topping) => !omitted.has(toppingNames.get(String(topping.toppingId ?? "")) ?? String(topping.toppingId ?? "")));
  const modifiers = Array.isArray(snapshot.modifiers) ? (snapshot.modifiers as SnapshotModifier[]) : [];
  return [...toppingDetails(toppings, toppingNames), ...modifierDetails(modifiers, snapshot.productConfiguration?.sections)];
}

/**
 * One line per item, for the places that have no room for the full detail — an
 * SMS, a spoken call, a subject line.
 */
export function summariseItems(details: OrderItemDetail[]): string[] {
  return details.map((item) => {
    const extras = [...item.flags, ...item.details.map((detail) => `${detail.label}: ${detail.value}`)];
    return `${item.quantity} x ${item.productName}${item.variationName ? ` (${item.variationName})` : ""}${
      extras.length ? ` — ${extras.join("; ")}` : ""
    }`;
  });
}

/**
 * One money row on a receipt, a ticket or an email.
 *
 * `kind` exists so the four surfaces that render these can tell the bill apart
 * from the tender without matching on the label text. The printed ticket, in
 * particular, draws its own emphasised bottom line and needs to know which row
 * that is — and the answer changed when gift cards arrived, because the last
 * row is no longer always the total.
 */
export type MoneyRow = {
  label: string;
  value: string;
  strong?: boolean;
  kind?: "line" | "total" | "tender" | "due";
};

/**
 * Money rows for an order, skipping the lines that are zero.
 *
 * **A gift card appears below the total, not above it.** It is a tender, not a
 * discount: it pays the bill rather than reducing it, so `Total` — the figure
 * the HST was calculated on, and the figure on the customer's receipt — is
 * identical whether a card was used or not. What changes is `Amount due`
 * underneath. Putting a redemption up with the discount would be a different
 * claim about tax, and the wrong one.
 */
export function totalRows(order: {
  subtotal_cents: number;
  discount_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  total_cents: number;
  gift_card_applied_cents?: number;
}): MoneyRow[] {
  const rows: MoneyRow[] = [
    { label: "Subtotal", value: formatMoney(Number(order.subtotal_cents ?? 0)) },
  ];
  if (Number(order.discount_cents ?? 0) > 0) {
    rows.push({ label: "Discount", value: `−${formatMoney(Number(order.discount_cents))}` });
  }
  if (Number(order.delivery_fee_cents ?? 0) > 0) {
    rows.push({ label: "Delivery", value: formatMoney(Number(order.delivery_fee_cents)) });
  }
  rows.push({ label: "HST", value: formatMoney(Number(order.tax_cents ?? 0)) });
  if (Number(order.tip_cents ?? 0) > 0) {
    rows.push({ label: "Tip", value: formatMoney(Number(order.tip_cents)) });
  }
  const totalCents = Number(order.total_cents ?? 0);
  const giftCardCents = Number(order.gift_card_applied_cents ?? 0);
  rows.push({ label: "Total", value: formatMoney(totalCents), strong: true, kind: "total" });
  if (giftCardCents > 0) {
    rows.push({ label: "Gift card", value: `−${formatMoney(giftCardCents)}`, kind: "tender" });
    rows.push({
      label: "Amount due",
      value: formatMoney(Math.max(0, totalCents - giftCardCents)),
      strong: true,
      kind: "due",
    });
  }
  return rows;
}

/**
 * How many items are on an order, for whoever checks the bag before it leaves.
 * Two garlic breads are two items; a deal is one, the way the till counts it.
 */
export function orderItemCount(items: Array<{ quantity?: unknown }>): number {
  return items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
}
