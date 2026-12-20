/**
 * Telling the owner who started and finished work.
 *
 * Queued like every other message, so a mail provider having a bad minute
 * delays the email rather than the sign-in. Nothing here may throw: the punch
 * is already recorded by the time this runs.
 */
import { getD1 } from "@/db/runtime";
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
};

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
