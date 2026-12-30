"use client";

import { useCallback, useEffect, useState } from "react";
import { BrandLogo } from "@/app/BrandLogo";
import { useDialogBehavior } from "@/app/useDialogBehavior";
import { MAX_CASH_COUNT_CENTS, MAX_SHIFT_COMMENT } from "@/lib/closeout";
import { parseCashTender } from "@/lib/domain";

/**
 * Signing in and out at the store till.
 *
 * Tap your name, type your PIN. Signing in starts your hours and opens the till
 * as you; signing out ends them. "Switch user" is the one in between: several
 * people share one screen, and handing it over must not end anybody's shift.
 */
export type TillUser = { id: string; email: string; name: string; role: string; permissions: string[] };
type Member = { id: string; name: string; keepsHours: boolean; since: number | null };
export type TillStatus = { paired: boolean; waitingOrders?: number; staff?: Member[] };
type FinishedShift = { startedAt: number; endedAt: number; paidMs: number };
type TillReply = {
  error?: string;
  finishTimeNeeded?: boolean;
  /** A shift is about to start: ask what is in the till. */
  cashNeeded?: boolean;
  startedAt?: number;
  user?: TillUser;
  since?: number | null;
  problem?: string | null;
  name?: string;
  shift?: FinishedShift | null;
};

const TIME_ZONE = "America/Toronto";
const clockTime = (value: number) => new Date(value).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: TIME_ZONE });
const dayName = (value: number) => new Date(value).toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: TIME_ZONE });
export const worked = (milliseconds: number) => {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};

async function tillRequest(body: Record<string, unknown>): Promise<{ status: number; reply: TillReply }> {
  try {
    const response = await fetch("/api/auth/till", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, reply: (await response.json().catch(() => ({ error: "That did not work. Try again." }))) as TillReply };
  } catch {
    return { status: 0, reply: { error: "The till is offline. Check the internet connection and try again." } };
  }
}

export async function loadTillStatus(): Promise<TillStatus> {
  const response = await fetch("/api/auth/till", { cache: "no-store" });
  if (!response.ok) throw new Error("unavailable");
  return (await response.json()) as TillStatus;
}

const REMEMBERED = "p62.till";

/**
 * The same, but never failing. Printing reloads this page, so it will one day
 * reload while the Wi-Fi is down, and the till must not come back asking staff
 * for an email address they do not have.
 */
export async function tillStatusOrRemembered(): Promise<TillStatus> {
  try {
    const status = await loadTillStatus();
    try { window.localStorage.setItem(REMEMBERED, status.paired ? "1" : "0"); } catch { /* storage is optional */ }
    return status;
  } catch {
    let paired = false;
    try { paired = window.localStorage.getItem(REMEMBERED) === "1"; } catch { /* storage is optional */ }
    return { paired };
  }
}

const farewell = (reply: TillReply) =>
  reply.problem ?? (reply.shift
    ? `${reply.name} signed out at ${clockTime(reply.shift.endedAt)} · ${worked(reply.shift.paidMs)} worked`
    : `${reply.name} is signed out.`);

/** Asked when the last shift was never closed. A guess here would be wrong pay. */
function FinishTimeForm({ startedAt, error, busy, onSubmit }: { startedAt: number; error: string; busy: boolean; onSubmit: (time: string) => void }) {
  const [time, setTime] = useState("");
  return <form className="till-finish" onSubmit={(event) => { event.preventDefault(); if (time) onSubmit(time); }}>
    <p>{error}</p>
    <small>You signed in on {dayName(startedAt)} at {clockTime(startedAt)}.</small>
    <label>I finished at<input type="time" value={time} onChange={(event) => setTime(event.target.value)} required autoFocus /></label>
    <button type="submit" className="till-primary" disabled={busy || !time}>{busy ? "Saving…" : "Save finish time"}</button>
  </form>;
}

/** Cents, or null when it is not an amount somebody could count in a till. */
const countedCents = (value: string) => {
  const cents = parseCashTender(value.replace(/[$,\s]/g, ""));
  return cents === null || cents > MAX_CASH_COUNT_CENTS ? null : cents;
};

/** Asked as a shift starts, so the day's cash has a known starting point. */
function CashCountForm({ busy, onSubmit }: { busy: boolean; onSubmit: (cents: number) => void }) {
  const [cash, setCash] = useState("");
  const cents = countedCents(cash);
  return <form className="till-finish" onSubmit={(event) => { event.preventDefault(); if (cents !== null) onSubmit(cents); }}>
    <p>How much cash is in the till?</p>
    <small>Count it before you start. The owner sees this.</small>
    <label>Cash in the till<input inputMode="decimal" autoComplete="off" placeholder="0.00" value={cash} onChange={(event) => setCash(event.target.value)} autoFocus /></label>
    {cash.trim() && cents === null ? <small role="alert">Enter an amount, such as 100 or 100.00.</small> : null}
    <button type="submit" className="till-primary" disabled={busy || cents === null}>{busy ? "Signing in…" : "Start my shift"}</button>
  </form>;
}

/** What to tell the owner on the way out. Both parts can be left empty. */
type Leaving = { cash: string; comment: string };
const leavingIsValid = (leaving: Leaving) => !leaving.cash.trim() || countedCents(leaving.cash) !== null;
const leavingBody = (leaving: Leaving) => ({ cashCents: leaving.cash.trim() ? countedCents(leaving.cash) : null, comment: leaving.comment });

function LeavingFields({ value, onChange }: { value: Leaving; onChange: (value: Leaving) => void }) {
  return <div className="till-leaving">
    <label>Any comment for the owner? (optional)<textarea rows={3} maxLength={MAX_SHIFT_COMMENT} value={value.comment} onChange={(event) => onChange({ ...value, comment: event.target.value })} /></label>
    <label>Cash in the till now (optional)<input inputMode="decimal" autoComplete="off" value={value.cash} onChange={(event) => onChange({ ...value, cash: event.target.value })} /></label>
    {leavingIsValid(value) ? null : <small role="alert">Enter an amount, such as 100 or 100.00.</small>}
  </div>;
}

export function TillSignIn({ initial, notice, onUser, onUseEmail }: {
  initial: TillStatus;
  notice: string;
  onUser: (user: TillUser, since: number | null, problem: string | null) => void;
  onUseEmail: () => void;
}) {
  const [status, setStatus] = useState(initial);
  const [offline, setOffline] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "bad"; text: string } | null>(notice ? { tone: "ok", text: notice } : null);
  const [finish, setFinish] = useState<{ action: "sign_in" | "sign_out"; startedAt: number; error: string } | null>(null);
  const [askCash, setAskCash] = useState(false);
  const [leaving, setLeaving] = useState<Leaving>({ cash: "", comment: "" });
  const [askLeaving, setAskLeaving] = useState(false);
  const selected = status.staff?.find((member) => member.id === selectedId) ?? null;

  const refresh = useCallback(async () => {
    try { setStatus(await loadTillStatus()); setOffline(false); } catch { setOffline(true); }
  }, []);
  useEffect(() => {
    const first = window.setTimeout(() => void refresh(), 0);
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [refresh]);

  const back = () => { setSelectedId(null); setPin(""); setFinish(null); setAskCash(false); setAskLeaving(false); setLeaving({ cash: "", comment: "" }); };
  const press = useCallback((digit: string) => { setMessage(null); setPin((value) => (value + digit).slice(0, 8)); }, []);

  const submit = async (action: "sign_in" | "sign_out", finishTime?: string, cashCents: number | null = null) => {
    if (!selected || busy || pin.length < 4) return;
    setBusy(true);
    setMessage(null);
    const { reply, status: code } = await tillRequest({ action, staffUserId: selected.id, pin, finishTime, cashCents, ...(action === "sign_out" ? leavingBody(leaving) : {}) });
    setBusy(false);
    if (reply.finishTimeNeeded && reply.startedAt) {
      setFinish({ action, startedAt: reply.startedAt, error: reply.error ?? "" });
      return;
    }
    if (reply.cashNeeded) { setFinish(null); setAskCash(true); return; }
    if (code !== 200) {
      setPin("");
      setFinish(null);
      setAskCash(false);
      // What they typed stays, so a mistyped PIN does not cost them the comment.
      setAskLeaving(false);
      setMessage({ tone: "bad", text: reply.error ?? "That did not work. Try again." });
      return;
    }
    if (action === "sign_in" && reply.user) { onUser(reply.user, reply.since ?? null, reply.problem ?? null); return; }
    back();
    setMessage({ tone: reply.problem ? "bad" : "ok", text: farewell(reply) });
    void refresh();
  };

  // A tablet with a keyboard, or a computer at the counter.
  useEffect(() => {
    if (!selected || finish || askCash || askLeaving) return;
    const onKey = (event: KeyboardEvent) => {
      if (/^[0-9]$/.test(event.key)) press(event.key);
      else if (event.key === "Backspace") setPin((value) => value.slice(0, -1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, finish, askCash, askLeaving, press]);

  const waiting = status.waitingOrders ?? 0;
  return <main className="till-signin">
    {waiting ? <div className="till-waiting" role="status">{waiting} new order{waiting === 1 ? "" : "s"} waiting. Sign in to see {waiting === 1 ? "it" : "them"}.</div> : null}
    <div className="till-signin-card">
      <BrandLogo name="Pizza 62" />
      {!selected ? <>
        <h1>Who is working?</h1>
        <div className="till-people">
          {status.staff?.map((member) => <button type="button" key={member.id} className={member.since ? "on" : ""} onClick={() => { setSelectedId(member.id); setPin(""); setMessage(null); }}>
            <strong>{member.name}</strong>
            <small>{member.since ? `On shift since ${clockTime(member.since)}` : member.keepsHours ? "Not signed in" : "Admin"}</small>
          </button>)}
        </div>
        {status.staff && !status.staff.length ? <p className="till-hint">Nobody has a PIN yet. Sign in with your email, then open Team to add them.</p> : null}
      </> : finish ? <>
        <h1>{selected.name}</h1>
        <FinishTimeForm startedAt={finish.startedAt} error={finish.error} busy={busy} onSubmit={(time) => void submit(finish.action, time)} />
        <button type="button" className="till-link" onClick={back}>Back</button>
      </> : askCash ? <>
        <h1>{selected.name}</h1>
        <CashCountForm busy={busy} onSubmit={(cents) => void submit("sign_in", undefined, cents)} />
        <button type="button" className="till-link" onClick={back}>Back</button>
      </> : askLeaving ? <>
        <h1>Finished for the day, {selected.name}?</h1>
        <LeavingFields value={leaving} onChange={setLeaving} />
        <button type="button" className="till-out" disabled={busy || !leavingIsValid(leaving)} onClick={() => void submit("sign_out")}>{busy ? "Signing out…" : "Sign out · end my shift"}</button>
        <button type="button" className="till-link" onClick={back}>Back</button>
      </> : <>
        <h1>{selected.name}</h1>
        <p className="till-hint">{selected.since ? `On shift since ${clockTime(selected.since)}` : selected.keepsHours ? "Signing in starts your hours." : "Enter your PIN."}</p>
        <div className="till-dots" role="status" aria-label={`${pin.length} digits entered`}>{Array.from({ length: Math.max(4, pin.length) }, (_, slot) => <i key={slot} className={slot < pin.length ? "filled" : ""} aria-hidden="true" />)}</div>
        <div className="till-keys">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((key) => <button type="button" key={key} onClick={() => press(key)}>{key}</button>)}
          <button type="button" onClick={() => setPin("")}>Clear</button>
          <button type="button" onClick={() => press("0")}>0</button>
          <button type="button" aria-label="Delete last digit" onClick={() => setPin((value) => value.slice(0, -1))}>←</button>
        </div>
        <button type="button" className="till-primary" disabled={busy || pin.length < 4} onClick={() => void submit("sign_in")}>{busy ? "Checking…" : selected.since ? "Open the till" : "Sign in"}</button>
        {selected.since ? <button type="button" className="till-out" disabled={busy || pin.length < 4} onClick={() => { setMessage(null); setAskLeaving(true); }}>Sign out · end my shift</button> : null}
        <button type="button" className="till-link" onClick={back}>Not {selected.name}?</button>
      </>}
      {message ? <p className={`till-message till-message--${message.tone}`} role={message.tone === "bad" ? "alert" : "status"}>{message.text}</p> : null}
      {offline ? <p className="till-message till-message--bad" role="alert">No connection. Trying again…</p> : null}
      {!selected ? <button type="button" className="till-link" onClick={onUseEmail}>Owner: use email and password</button> : null}
    </div>
  </main>;
}

/** Who is signed in, and the two ways to leave, where they cannot be missed. */
export function TillBadge({ user, since, onSwitch, onSignOut }: { user: TillUser; since: number | null; onSwitch: () => void; onSignOut: () => void }) {
  return <div className="till-badge">
    <span><strong>{user.name}</strong><small>{since ? `Since ${clockTime(since)}` : "Signed in"}</small></span>
    {user.role !== "owner" ? <button type="button" className="till-badge-switch" onClick={onSwitch}>Switch user</button> : null}
    <button type="button" className="till-badge-out" onClick={onSignOut}>Sign out</button>
  </div>;
}

export function TillSignOutDialog({ user, since, openedAt, unfinished, onSwitch, onDone, onClose }: {
  user: TillUser;
  since: number | null;
  /** When the dialog opened: what "so far" is measured to. */
  openedAt: number;
  /** An order or layout that has not been saved yet. */
  unfinished: boolean;
  onSwitch: () => void;
  onDone: (notice: string) => void;
  onClose: () => void;
}) {
  const ref = useDialogBehavior<HTMLElement>(true, onClose);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [finish, setFinish] = useState<{ startedAt: number; error: string } | null>(null);
  const [leaving, setLeaving] = useState<Leaving>({ cash: "", comment: "" });
  const end = async (finishTime?: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    const { status, reply } = await tillRequest({ action: "end_shift", finishTime, ...leavingBody(leaving) });
    setBusy(false);
    if (reply.finishTimeNeeded && reply.startedAt) { setFinish({ startedAt: reply.startedAt, error: reply.error ?? "" }); return; }
    // 401: the session had already run out. The PIN screen finishes the job.
    if (status === 401) { onDone(reply.error ?? ""); return; }
    if (status !== 200) { setError(reply.error ?? "That did not work. Try again."); return; }
    onDone(farewell(reply));
  };
  return <div className="pos-sheet-backdrop" role="presentation" onMouseDown={onClose}>
    <section className="pos-sheet till-leave" ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="till-leave-title" onMouseDown={(event) => event.stopPropagation()}>
      <div className="pos-sheet-head">
        <h2 id="till-leave-title">Finished for the day, {user.name}?</h2>
        <button type="button" className="pos-sheet-close" onClick={onClose} aria-label="Close">×</button>
      </div>
      {finish ? <FinishTimeForm startedAt={finish.startedAt} error={finish.error} busy={busy} onSubmit={(time) => void end(time)} /> : <>
        {since ? <p>Signed in at {clockTime(since)}, {worked(openedAt - since)} ago.</p> : null}
        {unfinished ? <p className="till-message till-message--bad" role="alert">There is an unfinished order or an unsaved change on this screen. Leaving will clear it.</p> : null}
        {error ? <p className="till-message till-message--bad" role="alert">{error}</p> : null}
        <LeavingFields value={leaving} onChange={setLeaving} />
        <button type="button" className="till-out" disabled={busy || !leavingIsValid(leaving)} onClick={() => void end()}>{busy ? "Signing out…" : "Sign out · end my shift"}</button>
        <button type="button" className="till-secondary" disabled={busy} onClick={onSwitch}>Switch user · I am still working</button>
      </>}
    </section>
  </div>;
}

/** Team screen: which devices ask for a PIN. */
export function TillDevicePanel({ devices, viewerHasPin, onMessage, onSaved }: { devices: Array<{ id: string; name: string; pairedAt: number }>; viewerHasPin: boolean; onMessage: (message: string) => void; onSaved: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const act = async (body: Record<string, unknown>, success: string) => {
    setBusy(true);
    const { status, reply } = await tillRequest(body);
    setBusy(false);
    onMessage(status === 200 ? success : reply.error ?? "That did not work.");
    if (status === 200) await onSaved();
  };
  return <section className="staff-panel">
    <div className="staff-panel-head"><h2>PIN sign-in at the till</h2></div>
    <p className="editor-hint">
      Turn this on from the store tablet itself. From then on it asks who is working and for their PIN. Signing in
      starts their hours, signing out ends them, and both are emailed to the shop. Other phones and computers keep
      using email and password.
    </p>
    {!viewerHasPin ? <p className="editor-hint"><strong>Set your own PIN first</strong>, in Current team above, so you can sign in here too.</p> : null}
    <button type="button" className="staff-button" disabled={busy} onClick={() => void act({ action: "pair" }, "This device now asks for a PIN. Sign out to see it.")}>Use PIN sign-in on this device</button>
    {devices.map((device) => <div className="manual-punch" key={device.id}>
      <span>{device.name} · set up {new Date(device.pairedAt).toLocaleString("en-CA", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: TIME_ZONE })}</span>
      <button type="button" className="text-button" disabled={busy} onClick={() => void act({ action: "unpair", deviceId: device.id }, "That device asks for an email and password again.")}>Turn off</button>
    </div>)}
  </section>;
}
