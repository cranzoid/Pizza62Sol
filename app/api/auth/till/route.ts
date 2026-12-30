/**
 * Signing in and out at the store till with a PIN.
 *
 * The person taps their name, types their PIN, and gets their own session with
 * their own permissions, so every order and every change is recorded against
 * whoever actually made it. Signing in starts their hours; signing out ends them.
 *
 * Only a device the owner has set up gets an answer (lib/till-device.ts).
 * Anywhere else this says `paired: false` and nothing about who works here.
 */
import {
  AuthError,
  authErrorResponse,
  createStaffSession,
  expiredStaffCookie,
  getStaffIdentity,
  requireStaff,
  revokeStaffSession,
  TILL_SESSION_DURATION_MS,
  verifyPin,
} from "@/lib/auth";
import { ensureDatabase, getD1, safeJson, writeAudit } from "@/db/runtime";
import { logFailure } from "@/lib/log";
import { enforceRateLimit, RateLimitError } from "@/lib/security";
import { OWNER_PIN_MIN_LENGTH } from "@/lib/staff-access";
import { isTillDevice, pairTillDevice, removeTillDevice } from "@/lib/till-device";
import { readShiftNote } from "@/lib/staff-notice";
import { CashCountNeeded, FinishTimeNeeded, finishShift, startShift } from "@/lib/till-shift";
import { PunchError } from "@/lib/timeclock-punch";

type Body = { action?: string; staffUserId?: string; pin?: string; finishTime?: string; name?: string; deviceId?: string; cashCents?: unknown; comment?: unknown };

type Member = {
  id: string;
  email: string;
  name: string;
  role: "owner" | "manager" | "employee";
  permissions_json: string;
  pin_hash: string;
  pin_salt: string;
  pin_iterations: number;
};

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request) {
  await ensureDatabase();
  if (!(await isTillDevice(request))) return Response.json({ paired: false }, { headers: NO_STORE });
  const [staff, waiting] = await Promise.all([
    getD1()
      .prepare(
        `SELECT u.id, u.name, u.role,
                (SELECT MIN(e.occurred_at) FROM time_clock_events e
                  WHERE s.state <> 'clocked_out' AND e.session_id = s.session_id) AS since
         FROM staff_users u JOIN staff_profiles p ON p.staff_user_id = u.id
         LEFT JOIN time_clock_state s ON s.staff_user_id = u.id
         WHERE u.active = 1 AND p.pin_hash IS NOT NULL
         ORDER BY u.role = 'owner', u.name`,
      )
      .all<{ id: string; name: string; role: string; since: number | null }>(),
    // Orders keep arriving while nobody is signed in, so the PIN screen says so.
    getD1()
      .prepare("SELECT COUNT(*) AS count FROM orders WHERE status = 'received' AND acknowledged_at IS NULL")
      .first<{ count: number }>(),
  ]);
  return Response.json(
    {
      paired: true,
      waitingOrders: Number(waiting?.count ?? 0),
      staff: staff.results.map((member) => ({
        id: member.id,
        name: member.name,
        keepsHours: member.role !== "owner",
        since: member.since === null ? null : Number(member.since),
      })),
    },
    { headers: NO_STORE },
  );
}

async function verifiedMember(request: Request, body: Body): Promise<Member> {
  const staffUserId = String(body.staffUserId ?? "");
  const pin = String(body.pin ?? "");
  // Per person as well as per till: a four-digit PIN is only as strong as the
  // number of tries allowed at it, and one person's lockout must not stop
  // anybody else starting work.
  await enforceRateLimit(request, "till-pin", 60, 10 * 60 * 1000);
  await enforceRateLimit(request, `till-pin-staff:${staffUserId}`, 20, 10 * 60 * 1000);
  const member = await getD1()
    .prepare(
      `SELECT u.id, u.email, u.name, u.role, u.permissions_json, p.pin_hash, p.pin_salt, p.pin_iterations
       FROM staff_users u JOIN staff_profiles p ON p.staff_user_id = u.id
       WHERE u.id = ? AND u.active = 1 AND p.pin_hash IS NOT NULL`,
    )
    .bind(staffUserId)
    .first<Member>();
  if (!member || !(await verifyPin(pin, member.pin_hash, member.pin_salt, member.pin_iterations))) {
    throw new AuthError(401, "That PIN is not right. Try again.");
  }
  // A short one set for the old clock-in tablet was never meant to open the admin.
  if (member.role === "owner" && pin.length < OWNER_PIN_MIN_LENGTH) {
    throw new AuthError(403, `Set a PIN of at least ${OWNER_PIN_MIN_LENGTH} digits in Team before using it here.`);
  }
  return member;
}

export async function POST(request: Request) {
  try {
    await ensureDatabase();
    const body = (await request.json()) as Body;

    if (body.action === "pair") {
      const user = await requireStaff(request, "manage_employees");
      const device = await pairTillDevice(String(body.name ?? ""), user.id);
      await writeAudit({ actorId: user.id, action: "till.pair", targetType: "till_device", targetId: device.id });
      return Response.json({ ok: true }, { headers: { "set-cookie": device.cookie } });
    }
    if (body.action === "unpair") {
      const user = await requireStaff(request, "manage_employees");
      const deviceId = String(body.deviceId ?? "");
      await removeTillDevice(deviceId, user.id);
      await writeAudit({ actorId: user.id, action: "till.unpair", targetType: "till_device", targetId: deviceId });
      return Response.json({ ok: true });
    }

    if (!(await isTillDevice(request))) throw new AuthError(403, "PIN sign-in is not set up on this device.");

    const typed = readShiftNote(body);
    if ("error" in typed) return Response.json({ error: typed.error }, { status: 400 });

    if (body.action === "sign_in") {
      const member = await verifiedMember(request, body);
      const shift = await startShift(member, body.finishTime, "cashCents" in body ? typed.note.cashCents : undefined);
      // Whoever was signed in on this screen no longer is.
      await revokeStaffSession(request);
      const session = await createStaffSession(member.id, TILL_SESSION_DURATION_MS);
      await getD1().prepare("UPDATE staff_users SET last_login_at = ? WHERE id = ?").bind(Date.now(), member.id).run();
      return Response.json(
        {
          user: {
            id: member.id,
            email: member.email,
            name: member.name,
            role: member.role,
            permissions: safeJson<string[]>(member.permissions_json, []),
          },
          since: shift.since,
          problem: shift.problem,
        },
        { headers: { "set-cookie": session.cookie } },
      );
    }

    if (body.action === "sign_out" || body.action === "end_shift") {
      // From the PIN screen somebody proves who they are; from inside the till
      // the session already says.
      const person = body.action === "sign_out" ? await verifiedMember(request, body) : await getStaffIdentity(request);
      if (!person) throw new AuthError(401, "You were already signed out. Enter your PIN to finish your shift.");
      let problem: string | null = null;
      const shift = await finishShift(person, body.finishTime, typed.note).catch((error) => {
        // A damaged time record is a manager's to repair, not a reason to keep
        // somebody signed in on a shared screen.
        if (!(error instanceof PunchError)) throw error;
        problem = "Your finish time could not be recorded. Ask a manager to check your time record.";
        return null;
      });
      const headers: Record<string, string> = {};
      if (body.action === "end_shift") {
        await revokeStaffSession(request);
        headers["set-cookie"] = expiredStaffCookie();
      }
      return Response.json({ ok: true, name: person.name, shift, problem }, { headers });
    }

    return Response.json({ error: "Unsupported till action." }, { status: 400 });
  } catch (error) {
    if (error instanceof FinishTimeNeeded) {
      return Response.json({ error: error.message, finishTimeNeeded: true, startedAt: error.startedAt }, { status: 409 });
    }
    if (error instanceof CashCountNeeded) {
      return Response.json({ error: error.message, cashNeeded: true }, { status: 409 });
    }
    if (error instanceof RateLimitError) {
      return Response.json({ error: "Too many PIN attempts. Wait a few minutes and try again." }, { status: 429 });
    }
    if (error instanceof AuthError) return authErrorResponse(error);
    const reference = logFailure("auth.till", error);
    return Response.json({ error: "The till could not do that. Try again.", reference }, { status: 500 });
  }
}
