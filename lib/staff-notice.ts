/**
 * Telling the owner who started and finished work.
 *
 * Queued like every other message, so a mail provider having a bad minute
 * delays the email rather than the sign-in. Nothing here may throw: the punch
 * is already recorded by the time this runs.
 */
import { getD1 } from "@/db/runtime";
import { MAX_CASH_COUNT_CENTS, MAX_SHIFT_COMMENT } from "@/lib/closeout";
import { logFailure } from "@/lib/log";
import { anyProviderConfigured } from "@/lib/notifications/config";
import { dispatchSoon } from "@/lib/notifications/dispatcher";

/** Asked for by name, so it does not follow the public address in Settings. */
export const STAFF_NOTICE_EMAIL = "info.pizza62@gmail.com";

export type StaffNotice = {
  staffUserId: string;
  event: "sign_in" | "sign_out" | "sign_in_unrecorded";
  /** The shift; its times are read when the email is written. */
  sessionId?: string;
  /** The finish time was typed in afterwards by the person themselves. */
  selfReported?: boolean;
  /** Their cash count and comment, in `shift_notes`. */
  noteId?: string;
};

/** What somebody typed as they signed in or out. */
export type ShiftNote = { cashCents?: number | null; comment?: string | null };

/**
 * Keeps the cash count and comment, and returns its id for the email. Null when
 * there is nothing to keep. Like the notice, never a reason to fail a punch.
 */
export async function saveShiftNote(
  staffUserId: string,
  event: "sign_in" | "sign_out",
  sessionId: string | null,
  note: ShiftNote,
): Promise<string | undefined> {
  const cashCents = note.cashCents ?? null;
  const comment = note.comment?.trim() || null;
  if (cashCents === null && comment === null) return undefined;
  try {
    const id = crypto.randomUUID();
    await getD1()
      .prepare("INSERT INTO shift_notes (id, staff_user_id, session_id, event, cash_cents, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, staffUserId, sessionId, event, cashCents, comment, Date.now())
      .run();
    return id;
  } catch (error) {
    logFailure("staff.shift_note", error);
    return undefined;
  }
}

/** Checks what was typed. Returns the reason it cannot be used, or the note. */
export function readShiftNote(body: { cashCents?: unknown; comment?: unknown }): { note: ShiftNote } | { error: string } {
  const cash = body.cashCents ?? null;
  if (cash !== null && (!Number.isSafeInteger(cash) || Number(cash) < 0 || Number(cash) > MAX_CASH_COUNT_CENTS)) {
    return { error: "Enter the cash in the till as an amount, such as 100 or 100.00." };
  }
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  if (comment.length > MAX_SHIFT_COMMENT) return { error: `Keep the comment under ${MAX_SHIFT_COMMENT} characters.` };
  return { note: { cashCents: cash as number | null, comment: comment || null } };
}

export async function queueStaffNotice(notice: StaffNotice): Promise<void> {
  try {
    const now = Date.now();
    await getD1()
      .prepare(
        `INSERT INTO notification_outbox
         (id, kind, recipient, payload_json, status, attempt_count, scheduled_for, created_at, updated_at)
         VALUES (?, 'staff_shift', ?, ?, ?, 0, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        STAFF_NOTICE_EMAIL,
        JSON.stringify(notice),
        (await anyProviderConfigured()) ? "pending" : "pending_provider_setup",
        now,
        now,
        now,
      )
      .run();
    void dispatchSoon();
  } catch (error) {
    logFailure("staff.notice", error);
  }
}

/** For the other ways to clock in, so an email is sent whichever one was used. */
export async function noticeForPunch(
  person: { id: string; role: string },
  action: string,
  sessionId: string,
): Promise<void> {
  if (person.role === "owner") return;
  if (action === "clock_in") await queueStaffNotice({ staffUserId: person.id, event: "sign_in", sessionId });
  if (action === "clock_out") await queueStaffNotice({ staffUserId: person.id, event: "sign_out", sessionId });
}
