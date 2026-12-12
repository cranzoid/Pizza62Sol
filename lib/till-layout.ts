/**
 * How the order-taking screen is arranged: the order of the categories down its
 * side, the order of the items inside each one, and which category an item sits
 * under.
 *
 * Owner's request, December 2026: staff wanted the till laid out the way they
 * work, not cheapest first. It is stored on its own (the `tillLayout` setting)
 * rather than in `display_order` or `category_id`, because those also drive the
 * website: moving a button at the counter must not move it for customers.
 *
 * Only ids are stored. Names, prices and availability stay with the menu, so a
 * saved layout never goes stale. Anything it does not mention — an item added
 * to the menu last week — follows on at the end of its own category in the
 * usual price order, so nothing sellable can go missing from the till.
 */
import { compareMenuPrice } from "@/lib/domain";

export const TILL_LAYOUT_KEY = "tillLayout";

export type TillLayout = {
  /** Category ids, top to bottom. */
  categories: string[];
  /** Product ids in order, by the category they are shown under at the till. */
  items: Record<string, string[]>;
};

export const EMPTY_TILL_LAYOUT: TillLayout = { categories: [], items: {} };

type LayoutCategory = { id: string };
type LayoutProduct = { id: string; category_id: string; name: string; base_price_cents: number };

const MAX_CATEGORIES = 200;
const MAX_ITEMS = 3_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 120;

/** A layout from untrusted JSON, or null if it is not one. Repeats are dropped. */
export function parseTillLayout(value: unknown): TillLayout | null {
  if (!isRecord(value) || !Array.isArray(value.categories) || !isRecord(value.items)) return null;
  if (value.categories.length > MAX_CATEGORIES || !value.categories.every(isId)) return null;
  const entries = Object.entries(value.items);
  if (entries.length > MAX_CATEGORIES) return null;

  const placed = new Set<string>();
  const items: Array<[string, string[]]> = [];
  for (const [categoryId, productIds] of entries) {
    if (!isId(categoryId) || !Array.isArray(productIds) || !productIds.every(isId)) return null;
    // An item sits in one place. A second mention would put two tiles with the
    // same identity on the screen.
    const unique = productIds.filter((id) => !placed.has(id) && placed.add(id));
    if (placed.size > MAX_ITEMS) return null;
    items.push([categoryId, unique]);
  }
  return { categories: [...new Set(value.categories)], items: Object.fromEntries(items) };
}

/**
 * The saved layout applied to today's menu, with every category and product
 * accounted for exactly once. `categories` arrive in menu order.
 */
export function resolveTillLayout(
  categories: LayoutCategory[],
  products: LayoutProduct[],
  saved: TillLayout = EMPTY_TILL_LAYOUT,
): TillLayout {
  const known = new Set(categories.map((category) => category.id));
  const order = saved.categories.filter((id) => known.has(id));
  const listed = new Set(order);
  for (const category of categories) if (!listed.has(category.id)) order.push(category.id);

  const productIds = new Set(products.map((product) => product.id));
  const items: Record<string, string[]> = Object.fromEntries(order.map((id) => [id, [] as string[]]));
  const placed = new Set<string>();
  for (const id of order) {
    for (const productId of saved.items[id] ?? []) {
      if (!productIds.has(productId) || placed.has(productId)) continue;
      items[id].push(productId);
      placed.add(productId);
    }
  }
  for (const product of [...products].sort(compareMenuPrice)) {
    if (!placed.has(product.id)) items[product.category_id]?.push(product.id);
  }
  return { categories: order, items };
}

/** Which of the till's six colours each category wears, by its place on the menu. */
export function tillCategoryTones(categories: Array<{ id: string; active: number }>): Map<string, number> {
  return new Map(categories.filter((category) => category.active).map((category, index) => [category.id, index % 6]));
}

export function sameTillLayout(left: TillLayout, right: TillLayout): boolean {
  return left.categories.join("\n") === right.categories.join("\n")
    && left.categories.every((id) => (left.items[id] ?? []).join("\n") === (right.items[id] ?? []).join("\n"));
}

/** `moved` takes `target`'s place and the rest shuffle along. */
function moveId(ids: string[], moved: string, target: string): string[] {
  const from = ids.indexOf(moved);
  const to = ids.indexOf(target);
  if (from < 0 || to < 0 || from === to) return ids;
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function moveCategory(layout: TillLayout, moved: string, target: string): TillLayout {
  return { ...layout, categories: moveId(layout.categories, moved, target) };
}

export function moveItem(layout: TillLayout, categoryId: string, moved: string, target: string): TillLayout {
  return { ...layout, items: { ...layout.items, [categoryId]: moveId(layout.items[categoryId] ?? [], moved, target) } };
}

/** Shows an item under another category, at the end of it. */
export function moveItemToCategory(layout: TillLayout, productId: string, categoryId: string): TillLayout {
  if (!layout.items[categoryId] || layout.items[categoryId].includes(productId)) return layout;
  return {
    ...layout,
    items: Object.fromEntries(
      Object.entries(layout.items).map(([id, ids]) => [
        id,
        id === categoryId ? [...ids, productId] : ids.filter((entry) => entry !== productId),
      ]),
    ),
  };
}
