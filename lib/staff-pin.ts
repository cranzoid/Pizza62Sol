import { getD1, writeAudit } from "@/db/runtime";
import { AuthError, createPinHash, validatePin, verifyPin, type StaffIdentity } from "@/lib/auth";
import { OWNER_PIN_MIN_LENGTH } from "@/lib/staff-access";

export class PinError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Throws unless `pin` may be given to this person.
 *
 * C-09: two employees sharing a PIN would each believe it is theirs, so a
 * collision is rejected outright, without saying who holds it. That check is
 * O(staff) PBKDF2 derivations, which is fine for something a manager does
 * rarely and would not be on the sign-in path.
 */
export async function assertPinAvailable(pin: string, role: string, staffUserId: string): Promise<void> {
  try {
    validatePin(pin);
  } catch (error) {
    throw new PinError(error instanceof Error ? error.message : "That PIN cannot be used.", 400);
  }
  if (role === "owner" && pin.length < OWNER_PIN_MIN_LENGTH) {
    throw new PinError(`An owner's PIN must be at least ${OWNER_PIN_MIN_LENGTH} digits, because it opens everything.`, 400);
  }
  const existing = await getD1()
    .prepare(
      `SELECT pin_hash, pin_salt, pin_iterations FROM staff_profiles
       WHERE pin_hash IS NOT NULL AND staff_user_id <> ?`,
    )
    .bind(staffUserId)
    .all<{ pin_hash: string; pin_salt: string; pin_iterations: number }>();
  for (const profile of existing.results) {
    if (await verifyPin(pin, profile.pin_hash, profile.pin_salt, profile.pin_iterations)) {
      throw new PinError("Another employee already uses that PIN. Choose a different one.", 409);
    }
  }
}

/**
 * Sets a PIN, or clears it when `pin` is empty.
 *
 * A PIN signs its owner in at the till with everything their account may do, so
 * setting somebody's PIN is as good as being them. Only an owner may therefore
 * touch an owner's: `manage_employees` alone would otherwise be a way up.
 */
export async function setStaffPin(actor: StaffIdentity, staffUserId: string, pin: string): Promise<boolean> {
  const member = await getD1().prepare("SELECT role FROM staff_users WHERE id = ?").bind(staffUserId).first<{ role: string }>();
  if (!member) throw new PinError("That team member no longer exists.", 404);
  if (member.role === "owner" && actor.role !== "owner") {
    throw new AuthError(403, "Only an owner can change an owner's PIN.");
  }
  const now = Date.now();
  if (!pin) {
    await getD1()
      .prepare("UPDATE staff_profiles SET pin_hash = NULL, pin_salt = NULL, pin_iterations = NULL, updated_at = ? WHERE staff_user_id = ?")
      .bind(now, staffUserId)
      .run();
    await writeAudit({ actorId: actor.id, action: "timeclock.pin.clear", targetType: "staff_profile", targetId: staffUserId });
    return false;
  }
  await assertPinAvailable(pin, member.role, staffUserId);
  const hashed = await createPinHash(pin);
  await getD1()
    .prepare(
      `INSERT INTO staff_profiles (staff_user_id, pin_hash, pin_salt, pin_iterations, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(staff_user_id) DO UPDATE SET pin_hash = excluded.pin_hash,
         pin_salt = excluded.pin_salt, pin_iterations = excluded.pin_iterations, updated_at = excluded.updated_at`,
    )
    .bind(staffUserId, hashed.hash, hashed.salt, hashed.iterations, now, now)
    .run();
  // The PIN itself is never written to the audit log.
  await writeAudit({ actorId: actor.id, action: "timeclock.pin.set", targetType: "staff_profile", targetId: staffUserId });
  return true;
}
