/**
 * PIN sign-in at the store till, and the hours it records.
 *
 * What has to hold: a PIN works only on a device the owner set up; it gives a
 * person their own access and nobody else's; signing in and out starts and ends
 * exactly one shift; handing the screen over ends none; and a forgotten
 * sign-out is asked about, never guessed.
 *
 * Requires a reachable Postgres; skipped otherwise.
 */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";

process.env.PGSSLMODE ??= "disable";
process.env.DATABASE_URL ??= "postgres://localhost:5432/pizza62_test";

const { getPool, closePool } = await import("@/db/pg-driver");
const { createPasswordHash, createPinHash } = await import("@/lib/auth");
const { zonedDateTimeToUtc } = await import("@/lib/domain");
const { allowedSection, canOpenSection, TILL_STAFF_PERMISSIONS } = await import("@/lib/staff-access");
const { finishTimeFor, shiftDayEnd } = await import("@/lib/till-shift");
const { endShift, inspectCurrentClockState, recordPunch } = await import("@/lib/timeclock-punch");
const { renderStaffShift } = await import("@/lib/notifications/messages");
const till = await import("@/app/api/auth/till/route");
const { POST: login } = await import("@/app/api/auth/login/route");
const { POST: logout } = await import("@/app/api/auth/logout/route");
const { GET: me } = await import("@/app/api/auth/me/route");
const { GET: dashboard } = await import("@/app/api/admin/dashboard/route");
const { GET: records } = await import("@/app/api/admin/records/route");
const { POST: config } = await import("@/app/api/admin/config/route");
const { POST: manager } = await import("@/app/api/timeclock/manager/route");

const reachable = await getPool().query("SELECT 1").then(() => true).catch(() => false);
const withDb = (name: string, body: () => Promise<void>) =>
  test(name, { skip: reachable ? false : "Postgres is not reachable" }, body);

const TZ = "America/Toronto";
const ORIGIN = "https://order.pizza62.test";
const PASSWORD = "Correct Horse Battery Staple 62";
const RUN = crypto.randomUUID().slice(0, 8);
const HOUR = 3_600_000;
let ip = 0;
const made: string[] = [];

async function makeStaff(role: "owner" | "manager" | "employee", permissions: readonly string[], pin?: string) {
  const id = crypto.randomUUID();
  const email = `till-${id}@example.test`;
  const password = await createPasswordHash(PASSWORD);
  const now = Date.now();
  await getPool().query(
    `INSERT INTO staff_users (id,email,name,role,password_hash,password_salt,password_iterations,permissions_json,active,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$9)`,
    [id, email, `Till ${role}`, role, password.hash, password.salt, password.iterations, JSON.stringify(permissions), now],
  );
  if (pin) {
    const hash = await createPinHash(pin);
    await getPool().query(
      "INSERT INTO staff_profiles (staff_user_id,pin_hash,pin_salt,pin_iterations,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5)",
      [id, hash.hash, hash.salt, hash.iterations, now],
    );
  }
  made.push(id);
  return { id, email };
}

const request = (path: string, body: unknown, cookies: string[] = []) =>
  new Request(`${ORIGIN}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", cookie: cookies.join("; "), "x-azure-clientip": `198.51.100.${(ip += 1) % 250}-${RUN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (response: Response) => (response.headers.get("set-cookie") ?? "").split(";")[0];
const tillPost = (body: Record<string, unknown>, cookies: string[]) => till.POST(request("/api/auth/till", body, cookies));
const signInByEmail = async (email: string) => cookieOf(await login(request("/api/auth/login", { email, password: PASSWORD })));
const punches = async (id: string) =>
  (await getPool().query("SELECT action, occurred_at, session_id FROM time_clock_events WHERE staff_user_id = $1 ORDER BY occurred_at, created_at", [id])).rows as Array<{ action: string; occurred_at: number; session_id: string }>;
const notices = async (id: string) =>
  (await getPool().query("SELECT recipient, payload_json FROM notification_outbox WHERE kind = 'staff_shift' AND payload_json::jsonb->>'staffUserId' = $1 ORDER BY created_at", [id])).rows
    .map((row) => ({ recipient: row.recipient as string, ...(JSON.parse(row.payload_json) as { event: string; selfReported?: boolean }) }));

let owner: { id: string; email: string };
let device = "";

before(async () => {
  if (!reachable) return;
  owner = await makeStaff("owner", [], "620062");
  const paired = await tillPost({ action: "pair", name: "Counter" }, [await signInByEmail(owner.email)]);
  assert.equal(paired.status, 200);
  assert.match(paired.headers.get("set-cookie") ?? "", /HttpOnly; Secure; SameSite=Strict/);
  device = cookieOf(paired);
});

after(async () => {
  if (reachable && made.length) {
    await getPool().query("DELETE FROM notification_outbox WHERE kind = 'staff_shift' AND payload_json::jsonb->>'staffUserId' = ANY($1)", [made]);
    for (const table of ["shift_notes", "time_clock_events", "time_clock_state", "staff_profiles", "staff_sessions"]) {
      await getPool().query(`DELETE FROM ${table} WHERE staff_user_id = ANY($1)`, [made]);
    }
    await getPool().query("DELETE FROM settings WHERE key = 'tillDevices'");
    await getPool().query("DELETE FROM staff_users WHERE id = ANY($1)", [made]);
  }
  await closePool();
});

// --- what each person may open ----------------------------------------------

test("counter staff get the live board and the till, and nothing else", () => {
  const staff = { role: "employee", permissions: [...TILL_STAFF_PERMISSIONS] };
  const all = ["overview", "orders", "till", "design", "closeout", "analytics", "records", "giveaway", "giftcards", "customers", "website", "settings", "integrations", "menu", "team", "timeclock"];
  assert.deepEqual(all.filter((section) => canOpenSection(staff, section)), ["orders", "till"]);
  assert.deepEqual(all.filter((section) => canOpenSection({ role: "owner", permissions: [] }, section)), all);
  // The last person to use the screen may have left it on one of theirs.
  assert.equal(allowedSection(staff, "analytics"), "till");
  assert.equal(canOpenSection({ ...staff, permissions: [...staff.permissions, "view_order_history"] }, "records"), true);
});

// --- forgotten sign-outs ------------------------------------------------------

test("a typed finish time lands on the right side of midnight, or nowhere", () => {
  const started = zonedDateTimeToUtc("2026-12-18", 16 * 60, TZ);
  assert.equal(shiftDayEnd(started, TZ), zonedDateTimeToUtc("2026-12-19", 5 * 60, TZ));
  assert.equal(finishTimeFor(started, "23:10", TZ), zonedDateTimeToUtc("2026-12-18", 23 * 60 + 10, TZ));
  assert.equal(finishTimeFor(started, "00:30", TZ), zonedDateTimeToUtc("2026-12-19", 30, TZ));
  assert.equal(finishTimeFor(started, "15:00", TZ), null, "before the shift began");
  assert.equal(finishTimeFor(started, "25:00", TZ), null);
  // Started after midnight: the day turns the same morning.
  assert.equal(shiftDayEnd(zonedDateTimeToUtc("2026-12-19", 30, TZ), TZ), zonedDateTimeToUtc("2026-12-19", 5 * 60, TZ));
});

withDb("yesterday's open shift is asked about, then closed at the time given", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "4181");
  const started = await recordPunch(staff.id, "clock_in", "kiosk");
  const yesterday = started.occurredAt - 30 * HOUR;
  await getPool().query("UPDATE time_clock_events SET occurred_at = $1 WHERE staff_user_id = $2", [yesterday, staff.id]);

  const asked = await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "4181" }, [device]);
  assert.equal(asked.status, 409);
  const question = (await asked.json()) as { finishTimeNeeded: boolean; startedAt: number };
  assert.equal(question.finishTimeNeeded, true);
  assert.equal(question.startedAt, yesterday);
  assert.equal(asked.headers.get("set-cookie"), null, "not signed in until it is answered");
  assert.equal((await punches(staff.id)).length, 1, "nothing is guessed");

  const finishedAt = Math.floor((yesterday + 60_000) / 60_000) * 60_000 + 60_000;
  const finishTime = new Date(finishedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
  // Within two minutes of 5 a.m. the answer would belong to another day.
  if (finishTimeFor(yesterday, finishTime, TZ) === null) return;
  const answered = await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "4181", finishTime }, [device]);
  assert.equal(answered.status, 200);
  const rows = await punches(staff.id);
  assert.deepEqual(rows.map((row) => row.action), ["clock_in", "clock_out", "clock_in"]);
  assert.equal(Number(rows[1].occurred_at), finishedAt);
  assert.notEqual(rows[0].session_id, rows[2].session_id);
  assert.deepEqual((await notices(staff.id)).map((row) => [row.event, Boolean(row.selfReported)]), [["sign_out", true], ["sign_in", false]]);
});

// --- the till itself ----------------------------------------------------------

withDb("an unknown device learns nothing and cannot use a PIN", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "5291");
  const answer = await (await till.GET(request("/api/auth/till", undefined))).json();
  assert.deepEqual(answer, { paired: false });
  assert.equal((await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "5291" }, [])).status, 403);
  assert.equal((await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "5291" }, ["p62_till_device=made-up"])).status, 403);
  assert.deepEqual(await punches(staff.id), []);
  // Nor can counter staff set one up.
  assert.equal((await tillPost({ action: "pair" }, [await signInByEmail(staff.email)])).status, 403);
});

withDb("a shift: sign in, hand the screen over, come back, sign out", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "6301");
  assert.equal((await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "0000" }, [device])).status, 401);
  assert.deepEqual(await punches(staff.id), [], "a wrong PIN starts nothing");

  const signedIn = await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "6301" }, [device]);
  assert.equal(signedIn.status, 200);
  const session = cookieOf(signedIn);
  const body = (await signedIn.json()) as { user: { id: string }; since: number };
  assert.equal(body.user.id, staff.id);
  assert.equal(((await (await me(request("/api/auth/me", undefined, [session]))).json()) as { user: { id: string } }).user.id, staff.id);

  // Switch user ends the session, not the shift.
  await logout(request("/api/auth/logout", {}, [session]));
  assert.equal((await me(request("/api/auth/me", undefined, [session]))).status, 401);
  const roster = (await (await till.GET(request("/api/auth/till", undefined, [device]))).json()) as { staff: Array<{ id: string; since: number | null; keepsHours: boolean }> };
  assert.equal(roster.staff.find((member) => member.id === staff.id)?.since, body.since);
  assert.equal(roster.staff.find((member) => member.id === owner.id)?.keepsHours, false);

  const back = await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "6301" }, [device]);
  assert.equal(((await back.json()) as { since: number }).since, body.since, "the same shift carries on");
  assert.deepEqual((await punches(staff.id)).map((row) => row.action), ["clock_in"]);

  const ended = await tillPost({ action: "end_shift" }, [device, cookieOf(back)]);
  assert.equal(ended.status, 200);
  assert.match(ended.headers.get("set-cookie") ?? "", /p62_staff_session=;.*Max-Age=0/);
  assert.equal((await me(request("/api/auth/me", undefined, [cookieOf(back)]))).status, 401);
  assert.deepEqual((await punches(staff.id)).map((row) => row.action), ["clock_in", "clock_out"]);

  const sent = await notices(staff.id);
  assert.deepEqual(sent.map((row) => row.event), ["sign_in", "sign_out"], "one email each, none for the hand-over");
  assert.ok(sent.every((row) => row.recipient === "info.pizza62@gmail.com"));
});

withDb("starting a shift asks for the cash; leaving passes on a comment", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "6412");
  const signIn = (cashCents: unknown) => tillPost({ action: "sign_in", staffUserId: staff.id, pin: "6412", cashCents }, [device]);
  const notes = async () => (await getPool().query("SELECT event, cash_cents, comment, session_id FROM shift_notes WHERE staff_user_id = $1 ORDER BY created_at", [staff.id])).rows;

  const asked = await signIn(null);
  assert.equal(asked.status, 409);
  assert.equal(((await asked.json()) as { cashNeeded: boolean }).cashNeeded, true);
  assert.deepEqual(await punches(staff.id), [], "nothing starts until it is answered");
  for (const bad of [-1, 10.5, "100", 1_000_001]) assert.equal((await signIn(bad)).status, 400);

  assert.equal((await signIn(9_500)).status, 200);
  const [started] = await punches(staff.id);
  assert.equal((await signIn(null)).status, 200, "coming back to the same shift does not ask again");

  assert.equal((await tillPost({ action: "sign_out", staffUserId: staff.id, pin: "6412", cashCents: null, comment: "x".repeat(501) }, [device])).status, 400);
  assert.equal((await tillPost({ action: "sign_out", staffUserId: staff.id, pin: "6412", cashCents: null, comment: "  Out of large boxes " }, [device])).status, 200);
  assert.deepEqual(await notes(), [
    { event: "sign_in", cash_cents: 9_500, comment: null, session_id: started.session_id },
    { event: "sign_out", cash_cents: null, comment: "Out of large boxes", session_id: started.session_id },
  ]);
  assert.ok((await notices(staff.id)).every((notice) => "noteId" in notice));

  // Already off shift: the comment still reaches the owner.
  assert.equal((await tillPost({ action: "sign_out", staffUserId: staff.id, pin: "6412", comment: "Back door is open" }, [device])).status, 200);
  assert.equal((await notes()).at(-1).comment, "Back door is open");
  assert.equal((await notices(staff.id)).length, 3);
});

withDb("somebody can sign out from the PIN screen without taking the screen over", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "7412");
  const other = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "7413");
  await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "7412" }, [device]);
  const onScreen = cookieOf(await tillPost({ action: "sign_in", staffUserId: other.id, pin: "7413" }, [device]));
  const out = await tillPost({ action: "sign_out", staffUserId: staff.id, pin: "7412" }, [device, onScreen]);
  assert.equal(out.status, 200);
  assert.equal(out.headers.get("set-cookie"), null);
  assert.equal((await inspectCurrentClockState(staff.id)).state, "clocked_out");
  assert.equal((await inspectCurrentClockState(other.id)).state, "working");
  assert.equal((await me(request("/api/auth/me", undefined, [onScreen]))).status, 200);
});

withDb("two taps on Sign in start one shift", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "8523");
  const taps = await Promise.all([1, 2].map(() => tillPost({ action: "sign_in", staffUserId: staff.id, pin: "8523" }, [device])));
  assert.deepEqual(taps.map((response) => response.status), [200, 200]);
  assert.deepEqual((await punches(staff.id)).map((row) => row.action), ["clock_in"]);
  assert.equal((await notices(staff.id)).length, 1);
});

withDb("signing out during a break closes the break first", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "8634");
  await recordPunch(staff.id, "clock_in", "kiosk");
  await recordPunch(staff.id, "break_start", "kiosk");
  const shift = await endShift(staff.id, "kiosk");
  assert.ok(shift.paidMs <= shift.endedAt - shift.startedAt);
  assert.deepEqual((await punches(staff.id)).map((row) => row.action), ["clock_in", "break_start", "break_end", "clock_out"]);
  const state = await inspectCurrentClockState(staff.id);
  assert.equal(state.state, "clocked_out");
  assert.deepEqual(state.issues, []);
});

withDb("a damaged time record does not keep somebody off the till", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "8745");
  const now = Date.now() - HOUR;
  await getPool().query(
    "INSERT INTO time_clock_events (id,staff_user_id,session_id,action,occurred_at,source,created_at) VALUES ($1,$2,'x','clock_out',$3,'kiosk',$3)",
    [crypto.randomUUID(), staff.id, now],
  );
  const response = await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "8745" }, [device]);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { since: number | null; problem: string };
  assert.equal(body.since, null);
  assert.match(body.problem, /hours are not being recorded/);
  assert.deepEqual((await notices(staff.id)).map((row) => row.event), ["sign_in_unrecorded"]);
});

withDb("the owner signs in without hours or emails, and needs a longer PIN", async () => {
  const response = await tillPost({ action: "sign_in", staffUserId: owner.id, pin: "620062" }, [device]);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { since: number | null }).since, null);
  assert.deepEqual(await punches(owner.id), []);
  assert.deepEqual(await notices(owner.id), []);
  const short = await makeStaff("owner", [], "9090");
  assert.equal((await tillPost({ action: "sign_in", staffUserId: short.id, pin: "9090" }, [device])).status, 403);
});

withDb("a disabled person cannot sign in", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "8856");
  await getPool().query("UPDATE staff_users SET active = 0 WHERE id = $1", [staff.id]);
  assert.equal((await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "8856" }, [device])).status, 401);
});

withDb("on the till, the password is not a way around the hours", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "8967");
  const byEmail = (email: string, cookies: string[]) => login(request("/api/auth/login", { email, password: PASSWORD }, cookies));
  assert.equal((await byEmail(staff.email, [device])).status, 403);
  assert.equal((await byEmail(staff.email, [])).status, 200, "their own phone is unaffected");
  assert.equal((await byEmail(owner.email, [device])).status, 200, "the owner always has a way back in");
});

withDb("turning a device off sends it back to email and password", async () => {
  const session = await signInByEmail(owner.email);
  const extra = cookieOf(await tillPost({ action: "pair", name: "Spare" }, [session]));
  assert.equal(((await (await till.GET(request("/api/auth/till", undefined, [extra]))).json()) as { paired: boolean }).paired, true);
  const listed = ((await (await dashboard(request("/api/admin/dashboard", undefined, [session]))).json()) as { tillDevices: Array<{ id: string; name: string; tokenHash?: string }>; settings: Record<string, unknown> });
  const spare = listed.tillDevices.find((entry) => entry.name === "Spare");
  assert.ok(spare && !("tokenHash" in spare));
  assert.equal("tillDevices" in listed.settings, false, "the stored hashes stay on the server");
  await tillPost({ action: "unpair", deviceId: spare.id }, [session]);
  assert.deepEqual(await (await till.GET(request("/api/auth/till", undefined, [extra]))).json(), { paired: false });
  assert.equal(((await (await till.GET(request("/api/auth/till", undefined, [device]))).json()) as { paired: boolean }).paired, true);
});

// --- what the API gives staff -------------------------------------------------

withDb("counter staff are not sent the takings or past orders", async () => {
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS, "9078");
  const session = cookieOf(await tillPost({ action: "sign_in", staffUserId: staff.id, pin: "9078" }, [device]));
  const body = (await (await dashboard(request("/api/admin/dashboard", undefined, [session]))).json()) as { metrics: unknown; staff: unknown[]; tillDevices: unknown[] };
  assert.equal(body.metrics, null);
  assert.deepEqual(body.staff, []);
  assert.deepEqual(body.tillDevices, []);
  assert.equal((await records(request("/api/admin/records", undefined, [session]))).status, 403);
});

// --- handing out PINs -----------------------------------------------------------

withDb("the owner adds somebody with just a name and a PIN", async () => {
  const session = await signInByEmail(owner.email);
  const create = (body: Record<string, unknown>) => config(request("/api/admin/config", { action: "staff.create", role: "employee", permissions: [...TILL_STAFF_PERMISSIONS], ...body }, [session]));
  const created = await create({ name: "Pin Only", pin: "3141" });
  assert.equal(created.status, 201);
  const { id } = (await created.json()) as { id: string };
  made.push(id);
  assert.equal((await tillPost({ action: "sign_in", staffUserId: id, pin: "3141" }, [device])).status, 200);
  assert.equal((await create({ name: "Same Pin", pin: "3141" })).status, 400, "a PIN belongs to one person");
  assert.equal((await create({ name: "No Way In" })).status, 400);
  const left = await getPool().query("SELECT 1 FROM staff_users WHERE name IN ('Same Pin', 'No Way In')");
  assert.equal(left.rowCount, 0, "a refused PIN leaves no half-made account");
});

withDb("a manager cannot set the owner's PIN and become them", async () => {
  const boss = await makeStaff("manager", ["view_orders", "manage_employees"]);
  const staff = await makeStaff("employee", TILL_STAFF_PERMISSIONS);
  const session = await signInByEmail(boss.email);
  const setPin = (staffUserId: string, pin: string) => manager(request("/api/timeclock/manager", { action: "pin.set", staffUserId, pin }, [session]));
  assert.equal((await setPin(owner.id, "123456")).status, 403);
  assert.equal((await setPin(owner.id, "")).status, 403);
  assert.equal((await tillPost({ action: "sign_in", staffUserId: owner.id, pin: "620062" }, [device])).status, 200);
  assert.equal((await setPin(staff.id, "2718")).status, 200);
});

// --- the email -------------------------------------------------------------------

test("the email says who, when and how long, in the subject", async () => {
  const at = (minute: number) => zonedDateTimeToUtc("2026-12-18", minute, TZ);
  const signedIn = await renderStaffShift({ name: "Maria", event: "sign_in", selfReported: false, punches: [{ action: "clock_in", occurredAt: at(16 * 60 + 2) }] });
  assert.match(signedIn.emailSubject, /^Maria signed in at 4:02\sp\.m\.$/);
  const signedOut = await renderStaffShift({
    name: "Maria", event: "sign_out", selfReported: true,
    punches: [
      { action: "clock_in", occurredAt: at(16 * 60) }, { action: "break_start", occurredAt: at(18 * 60) },
      { action: "break_end", occurredAt: at(18 * 60 + 30) }, { action: "clock_out", occurredAt: at(23 * 60 + 15) },
    ],
  });
  assert.match(signedOut.emailSubject, /6h 45m worked$/);
  assert.match(signedOut.emailText, /0h 30m/);
  assert.match(signedOut.emailText, /forgot to sign out/);
});
