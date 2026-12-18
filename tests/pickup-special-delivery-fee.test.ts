/**
 * Pickup specials that can be delivered charge the normal delivery fee.
 *
 * Owner's decision, 2026-12-17. The "Large Pizza, 1 lb Wings, 3 Pops & Dip"
 * combo carried free delivery from the Labor Day promotion, and free delivery
 * on one line waives the fee for the whole order. The data migration takes it
 * off every pickup special that is still delivery-eligible; this checks it does
 * that to the live row shape, leaves everything else alone, and runs once.
 *
 * Requires a reachable Postgres; skipped otherwise.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { getPool, closePool } = await import("@/db/pg-driver");
const { getD1, getSetting, runDataMigrations } = await import("@/db/runtime");

const reachable = await getPool()
  .query("SELECT 1")
  .then(() => true)
  .catch(() => false);
after(closePool);

const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

// Seeds the database (ensureDatabase) before the tests read rows directly.
if (reachable) await getSetting("delivery");

const MARKER = "dataMigration:2026-12-17-pickup-specials-charge-delivery";
const COMBO = "pickup-large-wings";
const LIVE_DESCRIPTION = "Large pizza with 3 toppings, 1 lb wings, 3 canned pops and 1 dipping sauce. Free standard delivery.";

type Row = { description: string; configuration_json: string; delivery_eligible: number };
const read = async (id: string) =>
  (await getPool().query<Row>("SELECT description, configuration_json, delivery_eligible FROM products WHERE id = $1", [id])).rows[0];
const restore = (id: string, row: Row) =>
  getPool().query("UPDATE products SET description = $1, configuration_json = $2, delivery_eligible = $3 WHERE id = $4", [
    row.description, row.configuration_json, row.delivery_eligible, id,
  ]);

withDb("after migrations no delivery-eligible pickup special waives the delivery fee", async () => {
  const rows = await getPool().query<{ id: string; description: string; configuration_json: string }>(
    "SELECT id, description, configuration_json FROM products WHERE category_id = 'pickup-specials' AND delivery_eligible = 1",
  );
  assert.ok(rows.rows.some((row) => row.id === COMBO), "the combo is still offered for delivery");
  for (const row of rows.rows) {
    assert.notEqual(JSON.parse(row.configuration_json).freeDelivery, true, `${row.id} must charge delivery`);
    assert.doesNotMatch(row.description, /free standard delivery/i);
  }
});

withDb("the migration takes free delivery off the live combo, once, and touches nothing else", async () => {
  const originalCombo = await read(COMBO);
  const originalHero = await read("hamilton-hero-deal");
  const originalSlice = await read("pickup-one-slice");
  try {
    // The production row as it stands: delivery on, free delivery, the sentence.
    const liveConfig = { ...JSON.parse(originalCombo.configuration_json), freeDelivery: true };
    await getPool().query("UPDATE products SET description = $1, configuration_json = $2, delivery_eligible = 1 WHERE id = $3", [
      LIVE_DESCRIPTION, JSON.stringify(liveConfig), COMBO,
    ]);
    // A pickup-only special with the flag (no delivery, so nothing to charge) is left as is.
    await getPool().query("UPDATE products SET configuration_json = $1 WHERE id = $2", [
      JSON.stringify({ ...JSON.parse(originalSlice.configuration_json), freeDelivery: true }), "pickup-one-slice",
    ]);
    await getPool().query("DELETE FROM settings WHERE key = $1", [MARKER]);

    await runDataMigrations(getD1());

    const combo = await read(COMBO);
    const config = JSON.parse(combo.configuration_json);
    assert.equal(config.freeDelivery, undefined);
    assert.equal(combo.delivery_eligible, 1, "still deliverable — with a fee");
    assert.equal(combo.description, "Large pizza with 3 toppings, 1 lb wings, 3 canned pops and 1 dipping sauce.");
    assert.deepEqual(config.sections, liveConfig.sections, "the meal itself is unchanged");
    assert.equal(JSON.parse((await read("pickup-one-slice")).configuration_json).freeDelivery, true);
    assert.deepEqual(await read("hamilton-hero-deal"), originalHero, "other categories keep their own offer");

    // Once only: an owner who turns it back on later is not overridden.
    await getPool().query("UPDATE products SET configuration_json = $1 WHERE id = $2", [JSON.stringify(liveConfig), COMBO]);
    await runDataMigrations(getD1());
    assert.equal(JSON.parse((await read(COMBO)).configuration_json).freeDelivery, true);
  } finally {
    await restore(COMBO, originalCombo);
    await restore("pickup-one-slice", originalSlice);
    await getPool().query(
      "INSERT INTO settings (key, value_json, version, updated_at) VALUES ($1, '{}', 1, 0) ON CONFLICT (key) DO NOTHING",
      [MARKER],
    );
  }
});
