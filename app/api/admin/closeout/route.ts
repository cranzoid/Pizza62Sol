/** One day's closeout on screen, and a button to email it again. */
import { authErrorResponse, requireStaff } from "@/lib/auth";
import { writeAudit } from "@/db/runtime";
import { businessDate } from "@/lib/closeout";
import { loadCloseout, queueCloseout } from "@/lib/closeout-store";
import { ISO_DATE_RE } from "@/lib/report-dates";
import { STAFF_NOTICE_EMAIL } from "@/lib/staff-notice";

/** A real calendar date that has started, or null. */
function readDate(value: unknown): string | null {
  const date = String(value ?? "");
  if (!ISO_DATE_RE.test(date)) return null;
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return date <= businessDate(Date.now()) ? date : null;
}

const BAD_DATE = { error: "Choose today or an earlier date." };

export async function GET(request: Request) {
  try {
    await requireStaff(request, "view_analytics");
    const today = businessDate(Date.now());
    const date = readDate(new URL(request.url).searchParams.get("date") || today);
    if (!date) return Response.json(BAD_DATE, { status: 400 });
    return Response.json(
      { today, emailedTo: STAFF_NOTICE_EMAIL, report: await loadCloseout(date) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireStaff(request, "view_analytics");
    const body = (await request.json()) as { action?: string; date?: string };
    if (body.action !== "send") return Response.json({ error: "Unsupported action." }, { status: 400 });
    const date = readDate(body.date);
    if (!date) return Response.json(BAD_DATE, { status: 400 });
    await queueCloseout(date, false);
    await writeAudit({ actorId: user.id, action: "closeout.send", targetType: "closeout", targetId: date });
    return Response.json({ ok: true, emailedTo: STAFF_NOTICE_EMAIL });
  } catch (error) {
    return authErrorResponse(error);
  }
}
