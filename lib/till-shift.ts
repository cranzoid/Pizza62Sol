/**
 * Signing in and out at the till, as hours worked.
 *
 * Signing in starts a shift; signing out ends it. Everything lands in the same
 * time-clock tables the timesheets and the payroll export already read, so
 * there is one record of hours however somebody clocked in.
 */
import { getD1 } from "@/db/runtime";
import { zonedDateTimeToUtc } from "@/lib/domain";
import { timeClockSettings } from "@/lib/timeclock";
import { PunchError, currentClockState, endShift, recordPunch } from "@/lib/timeclock-punch";
import { queueStaffNotice, saveShiftNote, type ShiftNote } from "@/lib/staff-notice";

/** Nobody is still on yesterday's shift at five in the morning. */
const DAY_TURNS_AT_MINUTE = 5 * 60;
const DAY_MS = 86_400_000;

const localDate = (timestamp: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).format(new Date(timestamp));

const nextDate = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/** The first 5 a.m. after a shift started. An open shift older than this was forgotten. */
export function shiftDayEnd(startedAt: number, timeZone: string): number {
  const date = localDate(startedAt, timeZone);
  const sameDay = zonedDateTimeToUtc(date, DAY_TURNS_AT_MINUTE, timeZone);
  return sameDay > startedAt ? sameDay : zonedDateTimeToUtc(nextDate(date), DAY_TURNS_AT_MINUTE, timeZone);
}

/**
 * Turns "23:10", as typed by somebody who forgot to sign out, into a moment.
 *
 * A finish time is always after the start, so one that reads as earlier in the
 * day means after midnight. Null when it cannot belong to that shift.
 */
export function finishTimeFor(startedAt: number, time: string, timeZone: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  const minute = Number(match[1]) * 60 + Number(match[2]);
  const date = localDate(startedAt, timeZone);
  const sameDay = zonedDateTimeToUtc(date, minute, timeZone);
  const finishedAt = sameDay > startedAt ? sameDay : zonedDateTimeToUtc(nextDate(date), minute, timeZone);
  return finishedAt < shiftDayEnd(startedAt, timeZone) ? finishedAt : null;
}

type Person = { id: string; role: string };

/** The owner signs in to run the place, not to be paid by the hour. */
export const keepsHours = (person: { role: string }) => person.role !== "owner";

/** Thrown when yesterday's shift is still open and needs its real finish time. */
export class FinishTimeNeeded extends Error {
  readonly startedAt: number;
  constructor(startedAt: number, message: string) {
    super(message);
    this.startedAt = startedAt;
  }
}

/** Thrown when a shift is about to start and nobody has said what is in the till. */
export class CashCountNeeded extends Error {}

/** When a shift's first and latest punches were. */
async function shiftSpan(sessionId: string): Promise<{ startedAt: number; lastAt: number }> {
  const row = await getD1()
    .prepare("SELECT MIN(occurred_at) AS started_at, MAX(occurred_at) AS last_at FROM time_clock_events WHERE session_id = ?")
    .bind(sessionId)
    .first<{ started_at: number | null; last_at: number | null }>();
  if (!row?.started_at || !row.last_at) throw new PunchError("The open shift has no clock-in.");
  return { startedAt: Number(row.started_at), lastAt: Number(row.last_at) };
}

/** The finish time to record, or null to use the present moment. */
async function forgottenFinish(sessionId: string, finishTime: string | undefined): Promise<number | null> {
  const { timeZone } = await timeClockSettings();
  const { startedAt, lastAt } = await shiftSpan(sessionId);
  if (Date.now() < shiftDayEnd(startedAt, timeZone)) return null;
  if (!finishTime) throw new FinishTimeNeeded(startedAt, "You did not sign out of your last shift. What time did you finish?");
  const finishedAt = finishTimeFor(startedAt, finishTime, timeZone);
  // Later than the start, and later than a break taken during the shift.
  if (!finishedAt || finishedAt <= lastAt + 1) {
    throw new FinishTimeNeeded(startedAt, "That time does not fit your last shift. Check it and try again.");
  }
  return finishedAt;
}

export type FinishedShift = { startedAt: number; endedAt: number; paidMs: number };

/** Ends this person's shift. Null when they were not on one. */
export async function finishShift(person: Person, finishTime?: string, note: ShiftNote = {}): Promise<FinishedShift | null> {
  if (!keepsHours(person)) return null;
  // With no shift to close, what they typed still has to reach the owner.
  const passOn = async () => {
    const noteId = await saveShiftNote(person.id, "sign_out", null, note);
    if (noteId) await queueStaffNotice({ staffUserId: person.id, event: "sign_out", noteId });
  };
  try {
    const { state, sessionId } = await currentClockState(person.id);
    if (state === "clocked_out" || !sessionId) {
      await passOn();
      return null;
    }
    const finishedAt = await forgottenFinish(sessionId, finishTime);
    const shift = await endShift(person.id, "kiosk", finishedAt ?? undefined);
    const noteId = await saveShiftNote(person.id, "sign_out", sessionId, note);
    await queueStaffNotice({ staffUserId: person.id, event: "sign_out", sessionId, selfReported: finishedAt !== null, noteId });
    return shift;
  } catch (error) {
    if (error instanceof PunchError) await passOn();
    throw error;
  }
}

/**
 * Starts this person's shift, or picks up the one they are already on.
 *
 * Returns when the shift started, or null when no hours are being kept: the
 * owner, or a time record a manager has to repair first. The second case signs
 * them in anyway and says so by email. A damaged punch from last week must not
 * stop somebody taking orders during a rush.
 *
 * `cashCents` is what they counted in the till. Null asks for it, by throwing
 * `CashCountNeeded` before anything is recorded; undefined is a till page loaded
 * before the question existed, which has no way to answer it.
 */
export async function startShift(
  person: Person,
  finishTime?: string,
  cashCents?: number | null,
): Promise<{ since: number | null; problem: string | null }> {
  if (!keepsHours(person)) return { since: null, problem: null };
  try {
    let current = await currentClockState(person.id);
    if (current.state !== "clocked_out" && current.sessionId) {
      const finishedAt = await forgottenFinish(current.sessionId, finishTime);
      if (finishedAt === null) {
        // Back at the till means back from break.
        if (current.state === "on_break") await recordPunch(person.id, "break_end", "kiosk");
        return { since: (await shiftSpan(current.sessionId)).startedAt, problem: null };
      }
      await finishShift(person, finishTime);
    }
    if (cashCents === null) throw new CashCountNeeded("How much cash is in the till?");
    try {
      const punch = await recordPunch(person.id, "clock_in", "kiosk");
      const noteId = await saveShiftNote(person.id, "sign_in", punch.sessionId, { cashCents });
      await queueStaffNotice({ staffUserId: person.id, event: "sign_in", sessionId: punch.sessionId, noteId });
      return { since: punch.occurredAt, problem: null };
    } catch (error) {
      // A double tap: the first one already started the shift.
      current = await currentClockState(person.id);
      if (current.state === "clocked_out" || !current.sessionId) throw error;
      return { since: (await shiftSpan(current.sessionId)).startedAt, problem: null };
    }
  } catch (error) {
    if (!(error instanceof PunchError)) throw error;
    await queueStaffNotice({ staffUserId: person.id, event: "sign_in_unrecorded" });
    return { since: null, problem: "You are signed in, but your hours are not being recorded. Ask a manager to check your time record." };
  }
}
