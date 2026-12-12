/**
 * The arrangement of the order-taking screen. The promise worth pinning is that
 * a saved layout can never hide something that is for sale.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { EMPTY_TILL_LAYOUT, moveCategory, moveItem, moveItemToCategory, parseTillLayout, resolveTillLayout, sameTillLayout, tillCategoryTones } = await import("@/lib/till-layout");
const { getPool, closePool } = await import("@/db/pg-driver");
const { createPasswordHash } = await import("@/lib/auth");
const { POST: loginRoute } = await import("@/app/api/auth/login/route");
const { POST: configRoute } = await import("@/app/api/admin/config/route");
const { GET: dashboardRoute } = await import("@/app/api/admin/dashboard/route");

const reachable = await getPool().query("SELECT 1").then(() => true).catch(() => false);
after(async () => { await closePool(); });
const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

const categories = [{ id: "pizza", active: 1 }, { id: "sides", active: 1 }, { id: "drinks", active: 1 }];
const product = (id: string, category_id: string, base_price_cents: number) => ({ id, category_id, name: id, base_price_cents });
const products = [product("fries", "sides", 799), product("bread", "sides", 330), product("large", "pizza", 2000), product("pop", "drinks", 160)];

test("with nothing saved, the till is in menu order and cheapest first", () => {
  assert.deepEqual(resolveTillLayout(categories, products), {
    categories: ["pizza", "sides", "drinks"],
    items: { pizza: ["large"], sides: ["bread", "fries"], drinks: ["pop"] },
  });
});

test("a saved layout wins, and whatever it does not mention follows on", () => {
  const saved = { categories: ["drinks"], items: { sides: ["fries"], drinks: ["bread"] } };
  assert.deepEqual(resolveTillLayout(categories, [...products, product("new-side", "sides", 100)], saved), {
    categories: ["drinks", "pizza", "sides"],
    items: { drinks: ["bread", "pop"], pizza: ["large"], sides: ["fries", "new-side"] },
  });
});

test("a layout naming things that are gone loses them and nothing else", () => {
  const saved = { categories: ["retired", "sides"], items: { retired: ["fries"], sides: ["deleted-item"] } };
  const resolved = resolveTillLayout(categories, products, saved);
  assert.deepEqual(resolved.categories, ["sides", "pizza", "drinks"]);
  assert.deepEqual(resolved.items.sides, ["bread", "fries"], "an item under a category that was deleted goes home");
  assert.deepEqual(Object.values(resolved.items).flat().sort(), products.map((entry) => entry.id).sort());
});

test("dragging moves one thing and keeps the rest in order", () => {
  const start = resolveTillLayout(categories, products);
  assert.deepEqual(moveCategory(start, "drinks", "pizza").categories, ["drinks", "pizza", "sides"]);
  assert.deepEqual(moveItem(start, "sides", "fries", "bread").items.sides, ["fries", "bread"]);
  const moved = moveItemToCategory(start, "fries", "pizza");
  assert.deepEqual(moved.items.pizza, ["large", "fries"]);
  assert.deepEqual(moved.items.sides, ["bread"]);
  assert.ok(sameTillLayout(start, resolveTillLayout(categories, products, start)));
  assert.ok(!sameTillLayout(start, moved));
});

test("a category keeps its colour wherever it is dragged, and hidden ones use none up", () => {
  const tones = tillCategoryTones([{ id: "pizza", active: 1 }, { id: "old", active: 0 }, { id: "sides", active: 1 }]);
  assert.deepEqual([...tones], [["pizza", 0], ["sides", 1]]);
});

test("refuses what is not a layout and never shows an item twice", () => {
  for (const bad of [null, [], {}, { categories: "pizza", items: {} }, { categories: [1], items: {} }, { categories: [], items: { sides: "fries" } }, { categories: [], items: { sides: [null] } }]) {
    assert.equal(parseTillLayout(bad), null);
  }
  assert.deepEqual(parseTillLayout({ categories: ["a", "a"], items: { a: ["x", "x"], b: ["x", "y"] } }), { categories: ["a"], items: { a: ["x"], b: ["y"] } });
});

async function signedIn(permissions: string[]): Promise<string> {
  const id = crypto.randomUUID();
  const email = `layout-${id}@example.test`;
  const password = "Correct Horse Battery Staple 62";
  const hash = await createPasswordHash(password);
  await getPool().query(
    `INSERT INTO staff_users (id,email,name,role,password_hash,password_salt,password_iterations,permissions_json,active,created_at,updated_at)
     VALUES ($1,$2,'Layout Tester','manager',$3,$4,$5,$6,1,$7,$7)`,
    [id, email, hash.hash, hash.salt, hash.iterations, JSON.stringify(permissions), Date.now()],
  );
  const response = await loginRoute(new Request("https://order.pizza62.test/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-azure-clientip": `layout-${id}` },
    body: JSON.stringify({ email, password }),
  }));
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}
const save = (cookie: string, layout: unknown, expectedVersion: number) =>
  configRoute(new Request("https://order.pizza62.test/api/admin/config", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ action: "till_layout.save", layout, expectedVersion }),
  }));

withDb("saves a layout, hands it to the till, and refuses to overwrite someone else's", async () => {
  await getPool().query("DELETE FROM settings WHERE key = 'tillLayout'");
  try {
    const cookie = await signedIn(["manage_menu", "view_orders"]);
    const layout = { categories: ["sides", "deals"], items: { sides: ["poutine", "fries"] } };
    const before = await getPool().query("SELECT id, category_id, display_order FROM products ORDER BY id");

    assert.equal((await save(cookie, layout, 0)).status, 200);
    assert.equal((await save(cookie, EMPTY_TILL_LAYOUT, 0)).status, 409, "a second first save must not win");

    const dashboard = (await (await dashboardRoute(new Request("https://order.pizza62.test/api/admin/dashboard", { headers: { cookie } }))).json()) as { settings: Record<string, { value: unknown; version: number }> };
    assert.deepEqual(dashboard.settings.tillLayout.value, layout);
    assert.equal(dashboard.settings.tillLayout.version, 1);

    assert.equal((await save(cookie, EMPTY_TILL_LAYOUT, 1)).status, 200);
    assert.equal((await save(cookie, layout, 1)).status, 409);
    assert.equal((await save(cookie, { categories: "nope" }, 2)).status, 400);

    const after = await getPool().query("SELECT id, category_id, display_order FROM products ORDER BY id");
    assert.deepEqual(after.rows, before.rows, "the website reads these, so arranging the till must not touch them");
  } finally {
    await getPool().query("DELETE FROM settings WHERE key = 'tillLayout'");
  }
});

withDb("only someone who may manage the menu can rearrange the till", async () => {
  const cookie = await signedIn(["view_orders", "manual_order_override"]);
  assert.equal((await save(cookie, EMPTY_TILL_LAYOUT, 0)).status, 403);
});
