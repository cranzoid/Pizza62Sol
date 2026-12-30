/**
 * The background work, driven by a timer that lives outside the app.
 *
 * On Container Apps these were three scheduled Jobs. App Service has no
 * equivalent — Linux App Service does not support WebJobs — so the same work is
 * an authenticated endpoint that a Logic App calls on a recurrence. That is the
 * pattern already running in this Azure subscription for the CRM
 * (`logic-ptcd-hourly` → `POST /api/cron/tick`), so it is one operational shape
 * to understand rather than two.
 *
 * These run every tick:
 *
 * - **Drain the notification outbox.** The audit's central finding. Inline
 *   dispatch fires on every order, so this is the sweeper that catches whatever
 *   the inline attempt missed — a replica that died mid-send, a provider that was
 *   briefly down, a row parked before credentials existed.
 * - **Reap abandoned checkouts**, both food orders and gift card sales. Clover
 *   sends no expiry event and its sessions last 15 minutes, so an abandoned
 *   order would otherwise sit in the staff queue looking live forever, and an
 *   abandoned gift card purchase would hold its idempotency key against the
 *   buyer's next attempt. A cancelled order also releases any gift card balance
 *   it had reserved — one of the three places a hold must be resolved.
 * - **Re-call the restaurant** about an order nobody has acknowledged.
 * - **Give any qualifying order its giveaway entry** if it has none yet.
 * - **Email the day's closeout**, once, after the shop has closed.
 *
 * ## Why this is safe to expose
 *
 * A shared secret in the `Authorization` header, compared in constant time. The
 * work is idempotent and individually guarded — every mutation is conditional on
 * the state it expects — so the worst an attacker who guessed the secret could
 * do is make the sweeps run more often than scheduled, which is what they are
 * designed to tolerate.
 *
 * Without a secret configured it fails closed. An open endpoint that dispatches
 * notifications is a way to make the restaurant's phone ring from the internet.
 */
import { dispatchOutbox, requeueUnacknowledgedOrders } from "@/lib/notifications/dispatcher";
import { reapStaleGiftCardPurchases, reapStalePayments } from "@/scripts/reap-payments";
import { PostgresDatabase, getPool } from "@/db/pg-driver";
import { readIntegrationSecret } from "@/lib/integration-secrets";
import { env } from "@/lib/runtime-env";
import { logFailure } from "@/lib/log";
import { sweepGiveawayEntries } from "@/lib/giveaway-store";
import { sweepCloseouts } from "@/lib/closeout-store";

/** Length-independent, so a wrong secret cannot be narrowed by timing. */
function secretMatches(presented: string, expected: string): boolean {
  if (presented.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < presented.length; index += 1) {
    difference |= presented.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

async function authorize(request: Request): Promise<boolean> {
  const configured =
    (env as unknown as Record<string, string | undefined>).CRON_SECRET?.trim() ||
    (await readIntegrationSecret("CRON_SECRET"));
  // Fail closed. An unauthenticated endpoint that sends notifications and places
  // calls is a way to make the restaurant's phone ring from the internet.
  if (!configured) return false;

  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : header.trim();
  return Boolean(presented) && secretMatches(presented, configured);
}

export async function POST(request: Request) {
  if (!(await authorize(request))) {
    return Response.json({ error: "Unauthorized." }, { status: 401 });
  }

  const startedAt = Date.now();
  const results: Record<string, unknown> = {};
  const failures: string[] = [];

  /**
   * Each sweep is isolated.
   *
   * One failing must not stop the others: a Postgres hiccup in the reaper would
   * otherwise silence every notification for as long as it lasted, and the
   * notifications are the part customers can see.
   */
  const run = async (name: string, work: () => Promise<unknown>) => {
    try {
      results[name] = await work();
    } catch (error) {
      failures.push(name);
      results[name] = { error: error instanceof Error ? error.message : String(error) };
      logFailure(`cron.${name}`, error);
    }
  };

  await run("outbox", () => dispatchOutbox({ limit: 50 }));
  await run("payments", async () => {
    const database = new PostgresDatabase(getPool());
    const cancelled = await reapStalePayments(database);
    // Gift card sales are not orders and live in their own table, so the sweep
    // above does not see them. An abandoned one strands no money — no card is
    // minted until capture — but it does keep hold of its idempotency key, and
    // the buyer coming back would collide with their own abandoned attempt.
    const giftCardCheckouts = await reapStaleGiftCardPurchases(database);
    return { cancelled, giftCardCheckouts };
  });
  await run("unacknowledged", async () => ({ requeued: await requeueUnacknowledgedOrders() }));
  // The giveaway's safety net: a qualifying order that somehow has no entry —
  // taken by the previous release during a deploy, or dropped by a crash
  // between the order committing and its entry — gets one within a minute.
  await run("giveaway", () => sweepGiveawayEntries());
  await run("closeout", () => sweepCloseouts());

  // 207 when something failed: the caller is a Logic App, and a plain 200 would
  // make a persistently broken sweep invisible until a customer noticed. A 5xx
  // would be wrong too — the tick itself ran.
  return Response.json(
    { ok: failures.length === 0, failures, durationMs: Date.now() - startedAt, ...results },
    { status: failures.length ? 207 : 200 },
  );
}
