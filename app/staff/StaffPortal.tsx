"use client";

import { FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { BrandLogo } from "@/app/BrandLogo";
import { formatMoney } from "@/lib/domain";
import { orderItemCount, snapshotDetails, snapshotFlags, totalRows, type ItemSnapshot } from "@/lib/order-presentation";
import { buildPassPrntDrawerUri, buildPassPrntUri, shouldUsePassPrnt } from "@/lib/passprnt";
import { capturePassPrntResult } from "@/lib/passprnt-result";
import { orderChannelTicketLabel } from "@/lib/order-channels";
import { AdminMenuPanel, AdminSettingsPanel, AdminTeamPanel, AdminWebsitePanel } from "@/app/staff/AdminControls";
import { AdminAnalyticsPanel } from "@/app/staff/AdminAnalytics";
import { AdminCloseoutPanel } from "@/app/staff/AdminCloseout";
import { EmployeeTimeClock } from "@/app/staff/TimeClock";
import { ManagerTimeClock } from "@/app/staff/TimeClockManager";
import { AdminRecordsPanel } from "@/app/staff/AdminRecords";
import { AdminCustomersPanel } from "@/app/staff/AdminCustomers";
import { AdminGiftCardsPanel } from "@/app/staff/AdminGiftCards";
import { NewYearCampaign } from "@/app/staff/NewYearCampaign";
import { AdminGiveawayPanel } from "@/app/staff/AdminGiveaway";
import type { PublicGiveaway } from "@/lib/giveaway";
import { AdminIntegrationsPanel } from "@/app/staff/AdminIntegrations";
import { StaffOrderEntry, type TillApi } from "@/app/staff/StaffOrderEntry";
import { tillStatusOrRemembered, TillBadge, TillSignIn, TillSignOutDialog, type TillStatus } from "@/app/staff/TillSignIn";
import { allowedSection, canOpenSection } from "@/lib/staff-access";
import { TillDesigner } from "@/app/staff/TillDesigner";
import { onlineBalanceCents, orderEditRefusal } from "@/lib/order-edit";
import { tillAmountDueCents, tillPaymentRefusal, tillTenderFromNote } from "@/lib/till-payment";

type User = { id: string; email: string; name: string; role: string; permissions: string[] };
export type Dashboard = {
  user: User;
  orders: Array<Record<string, unknown>>;
  // H-20a: checkouts that were started and never completed. A separate list from
  // `orders` on purpose - they are not confirmed and must not reach the kitchen.
  awaitingPayment: Array<Record<string, unknown>>;
  /** Today's takings. Null for anyone who may not see the analytics. */
  metrics: Record<string, unknown> | null;
  availabilityWarnings: { count?: number };
  clockedIn: Array<Record<string, unknown>>;
  lowRatings: Array<Record<string, unknown>>;
  settings: Record<string, { value: Record<string, unknown>; version: number; updatedAt: number }>;
  products: Array<{ id: string; category_id: string; name: string; description: string; product_type: "pizza" | "simple" | "bundle" | "configurable"; image_url: string | null; base_price_cents: number; active: number; sold_out: number; pickup_eligible: number; delivery_eligible: number; taxable: number; setup_required: number; kitchen_label: string; configuration: Record<string, unknown>; display_order: number }>;
  toppings: Array<{ id: string; name: string; kitchen_label: string; is_meat: number; active: number }>;
  categories: Array<{ id: string; name: string; slug: string; description: string | null; active: number; display_order: number }>;
  variations: Array<{ id: string; product_id: string; name: string; base_price_cents: number; extra_topping_price_cents: number; included_topping_units_bps: number; active: number; display_order: number }>;
  staff: Array<{ id: string; email: string; name: string; role: string; permissions: string[]; active: number; last_login_at: number | null; created_at: number; has_pin: boolean }>;
  tillDevices: Array<{ id: string; name: string; pairedAt: number }>;
  promotions: Array<Record<string, unknown>>;
  closures: Array<{ id: string; startsAt: number; endsAt: number; scope: "both" | "pickup" | "delivery"; reason: string; customerMessage: string | null }>;
  integrations: { cloverCheckout: boolean; cloverWebhook: boolean; emailApiKey: boolean; emailProvider: string | null };
  /** The Thanksgiving Giveaway while it is running, for the till's hint. */
  giveaway?: PublicGiveaway | null;
};

const permissionLabels = [
  ["view_orders", "View orders"], ["acknowledge_orders", "Acknowledge orders"],
  ["change_order_status", "Change order status"], ["view_customer_contact", "Customer contact"],
  ["change_preparation_time", "Preparation time"], ["pause_online_ordering", "Pause ordering"],
  ["mark_products_unavailable", "Product availability"], ["cancel_orders", "Cancel orders"],
  ["issue_refunds", "Issue refunds"], ["manage_menu", "Manage menu"],
  ["manage_promotions", "Manage promotions"], ["manage_gift_cards", "Manage gift cards"],
  ["manage_employees", "Manage employees"],
  ["edit_time_records", "Edit time records"], ["approve_correction_requests", "Approve corrections"],
  ["approve_time_off_requests", "Approve time off"], ["view_analytics", "View analytics"],
  ["export_payroll", "Export payroll"], ["manage_settings", "Manage settings"],
] as const;

const SECTION_TITLES: Record<string, string> = {
  orders: "Live orders",
  till: "Take an order",
  design: "Design the order screen",
  closeout: "Daily closeout",
  analytics: "Analytics",
  records: "History & offers",
  giftcards: "Gift cards",
  giveaway: "Campaigns & giveaway",
  customers: "Customers",
  website: "Website",
  settings: "Settings",
  integrations: "Integrations",
  menu: "Menu setup",
  team: "Team",
  timeclock: "Time clock",
};

/** The menu down the side, in order. Shorter names than the page titles. */
const NAV_LABELS: Record<string, string> = {
  overview: "Overview",
  orders: "Live orders",
  till: "Take an order",
  design: "Design",
  closeout: "Closeout",
  analytics: "Analytics",
  records: "History & offers",
  giveaway: "Campaigns",
  giftcards: "Gift cards",
  customers: "Customers",
  website: "Website",
  settings: "Settings",
  integrations: "Integrations",
  menu: "Menu setup",
  team: "Team",
  timeclock: "Time clock",
};
const SECTION_ORDER = Object.keys(NAV_LABELS);

const SECTION_KEY = "p62.staff.section";

/**
 * Where to open. A return from PassPRNT (its result is on the URL) goes back to
 * the section the print was started from; otherwise this tab's last section.
 */
function initialSection(mode: "admin" | "kitchen"): string {
  const fallback = mode === "kitchen" ? "orders" : "overview";
  if (mode === "kitchen" || typeof window === "undefined") return fallback;
  try {
    const returning = new URL(window.location.href).searchParams.has("passprnt_code");
    const saved = (returning ? window.localStorage : window.sessionStorage).getItem(SECTION_KEY);
    return saved && saved in SECTION_TITLES ? saved : fallback;
  } catch {
    return fallback;
  }
}

function rememberSection(mode: "admin" | "kitchen", section: string) {
  if (mode !== "admin") return;
  try {
    window.sessionStorage.setItem(SECTION_KEY, section);
    window.localStorage.setItem(SECTION_KEY, section);
  } catch {
    // Storage unavailable: the till still works, it just opens on Overview.
  }
}

function StaffBrand({ label = "Operations" }: { label?: string }) {
  return <div className="staff-brand"><BrandLogo name="Pizza 62" chip /><small>{label}</small></div>;
}

export default function StaffPortal({ mode }: { mode: "admin" | "kitchen" | "employee" }) {
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  // Set when this device is the store till, which asks for a PIN instead of an
  // email address. See TillSignIn.
  const [till, setTill] = useState<TillStatus>({ paired: false });
  const [since, setSince] = useState<number | null>(null);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [useEmail, setUseEmail] = useState(false);
  const [leavingAt, setLeavingAt] = useState<number | null>(null);
  const [unfinished, setUnfinished] = useState(false);
  useEffect(() => {
    void Promise.all([
      fetch("/api/auth/me").then(async (response) => response.ok ? response.json() : null).catch(() => null),
      tillStatusOrRemembered(),
    ]).then(([result, status]) => {
      const signedIn = (result?.user ?? null) as User | null;
      setTill(status);
      setSince(status.staff?.find((member) => member.id === signedIn?.id)?.since ?? null);
      setUser(signedIn);
    }).finally(() => setChecking(false));
  }, []);
  const signedOut = useCallback((message = "") => {
    setLeavingAt(null); setUnfinished(false); setUseEmail(false); setSince(null); setProblem(""); setNotice(message); setUser(null);
  }, []);
  // Ends the session and nothing else. On the till that is "switch user": the
  // person's hours keep running.
  const endSession = useCallback(async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    // The PIN screen comes back even if setting up the device is what just changed.
    setTill(await tillStatusOrRemembered());
    signedOut();
  }, [signedOut]);
  const sessionLost = useCallback(() => signedOut(), [signedOut]);

  if (checking) return <div className="login-shell login-shell--checking"><div className="login-panel"><div className="login-card login-card--checking" role="status">Checking secure staff access…</div></div></div>;
  if (!user) {
    return till.paired && !useEmail
      ? <TillSignIn initial={till} notice={notice} onUseEmail={() => setUseEmail(true)} onUser={(next, startedAt, trouble) => { setSince(startedAt); setProblem(trouble ?? ""); setNotice(""); setUser(next); }} />
      : <StaffLogin mode={mode} onUser={setUser} onUsePin={till.paired ? () => setUseEmail(false) : undefined} />;
  }
  const onTill = till.paired;
  const keepsHours = onTill && user.role !== "owner";
  const switchUser = () => {
    if (unfinished && !window.confirm("Switch user and clear the unfinished order or unsaved change?")) return;
    void endSession();
  };
  const signOut = () => {
    if (keepsHours) { setLeavingAt(Date.now()); return; }
    if (unfinished && !window.confirm("Sign out and clear the unfinished order or unsaved change?")) return;
    void endSession();
  };
  const badge = onTill ? <TillBadge user={user} since={since} onSwitch={switchUser} onSignOut={signOut} /> : null;
  return <>
    {problem ? <div className="till-problem" role="alert"><span>{problem}</span><button type="button" onClick={() => setProblem("")}>OK</button></div> : null}
    {mode === "employee"
      ? <EmployeeTimeClock user={user} onLogout={sessionLost} onSignOut={signOut} />
      : <OperationsPortal key={user.id} mode={mode} user={user} onLogout={sessionLost} onSignOut={signOut} onUnfinishedChange={setUnfinished} badge={badge} />}
    {leavingAt !== null ? <TillSignOutDialog user={user} since={since} openedAt={leavingAt} unfinished={unfinished} onSwitch={() => void endSession()} onDone={signedOut} onClose={() => setLeavingAt(null)} /> : null}
  </>;
}

function StaffLogin({ mode, onUser, onUsePin }: { mode: string; onUser: (user: User) => void; onUsePin?: () => void }) {
  const [email, setEmail] = useState(""); const [password, setPassword] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const [bootstrap, setBootstrap] = useState(false); const [name, setName] = useState(""); const [secret, setSecret] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const response = await fetch(bootstrap ? "/api/auth/bootstrap" : "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bootstrap ? { name, email, password, setupSecret: secret } : { email, password }) });
      const result = await response.json(); if (!response.ok) throw new Error(result.error ?? "Sign-in failed."); onUser(result.user);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Sign-in failed."); setBusy(false); }
  };
  return <div className="login-shell"><section className="login-art"><StaffBrand /><div><h1>Hot orders.<br />Cool heads.</h1><p>A focused operations hub for the Pizza 62 team—from the first alert to the final clock-out.</p></div><small>Private staff access · Every sensitive action is permission checked</small></section><section className="login-panel"><form className="login-card" onSubmit={submit}><StaffBrand /><h2>{bootstrap ? "Create owner access" : `${mode === "employee" ? "Team" : "Staff"} sign in`}</h2><p>{bootstrap ? "This one-time setup requires the secure secret configured in the hosting environment." : "Use your individual Pizza 62 email and password."}</p>{bootstrap ? <label>Owner name<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" required /></label> : null}<label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" required /></label><label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete={bootstrap ? "new-password" : "current-password"} required /></label>{bootstrap ? <label>Owner setup secret<input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" required /></label> : null}{error ? <div className="form-error" role="alert">{error}</div> : null}<button className="staff-button" disabled={busy}>{busy ? "Please wait…" : bootstrap ? "Create owner" : "Sign in"}</button>{onUsePin ? <button type="button" className="text-button" onClick={onUsePin}>Back to PIN sign-in</button> : null}<div className="bootstrap-note"><strong>{bootstrap ? "Already set up?" : "First-time owner setup"}</strong><p>{bootstrap ? "Return to normal sign in." : "An environment secret is required and no default password exists."}</p><button type="button" className="text-button" onClick={() => { setBootstrap(!bootstrap); setError(""); }}>{bootstrap ? "Back to sign in" : "Set up the first owner"}</button></div><Link className="login-back-link" href="/">← Back to the customer site</Link></form></section></div>;
}

function OperationsPortal({ mode, user, onLogout, onSignOut, onUnfinishedChange, badge }: {
  mode: "admin" | "kitchen";
  user: User;
  /** The session ran out underneath us. */
  onLogout: () => void;
  onSignOut: () => void;
  onUnfinishedChange: (unfinished: boolean) => void;
  /** Who is on the till, with the sign-out buttons. Null away from the till. */
  badge: ReactNode;
}) {
  const [draftDirty, setDraftDirty] = useState(false);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null); const [error, setError] = useState(""); const [chosenSection, showSection] = useState(() => initialSection(mode));
  // The last section opened on this screen may belong to somebody with more access.
  // Anyone who can see orders may edit one, which borrows the till's screen
  // even for someone who cannot ring new orders in. `returnTo` is where they
  // were, for the way back.
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const section = returnTo && chosenSection === "till" ? "till" : mode === "kitchen" ? "orders" : allowedSection(user, chosenSection);
  // An unsaved arrangement lives in the Design screen, so leaving it asks first.
  const [designDirty, setDesignDirty] = useState(false);
  const setSection = (next: string) => {
    if (designDirty && next !== section && !window.confirm("Leave without saving the new layout?")) return;
    setDesignDirty(false);
    showSection(next);
  };
  // PassPRNT prints (and opens the drawer) by leaving this page and loading it
  // again, so the section has to survive that or staff land on the Overview
  // after every ticket and have to find the till again.
  useEffect(() => { rememberSection(mode, section); }, [mode, section]);
  const tillApi = useRef<TillApi | null>(null);
  const editInTill = (order: Record<string, unknown>) => {
    if (section !== "till") setReturnTo(section);
    setSection("till");
    tillApi.current?.startEdit(order);
  };
  const leaveTill = () => {
    setSection(returnTo ?? "orders");
    setReturnTo(null);
  };
  const payInTill = (order: Record<string, unknown>) => { setSection("till"); tillApi.current?.startPayment(order); }; const [sound, setSound] = useState(false); const audioRef = useRef<AudioContext | null>(null);
  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/dashboard");
      if (response.status === 401) { onLogout(); return; }
      const result = await response.json();
      if (!response.ok) { setError(result.error ?? "Dashboard unavailable."); return; }
      setDashboard(result); setError("");
    } catch { setError("Unable to refresh operations. Your order draft is still here; reconnect to retry."); }
  }, [onLogout]);
  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    const timer = window.setInterval(load, mode === "kitchen" ? 10_000 : 30_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [load, mode]);
  const unacknowledged = dashboard?.orders.filter((order) => !order.acknowledged_at) ?? [];
  useEffect(() => {
    if (!sound || !unacknowledged.length) return;
    const timer = window.setInterval(() => {
      const context = audioRef.current; if (!context) return;
      const oscillator = context.createOscillator(); const gain = context.createGain();
      oscillator.frequency.value = 720; gain.gain.value = .05; oscillator.connect(gain); gain.connect(context.destination); oscillator.start(); oscillator.stop(context.currentTime + .16);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [sound, unacknowledged.length]);
  const enableSound = () => { audioRef.current ??= new AudioContext(); setSound((value) => !value); };
  const action = async (body: Record<string, unknown>) => {
    setError(""); const response = await fetch("/api/admin/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const result = await response.json(); if (!response.ok) setError(result.error ?? "Action failed."); else void load();
  };
  // Leaving is decided one level up, so it has to know what would be lost.
  useEffect(() => { onUnfinishedChange(draftDirty || designDirty); }, [draftDirty, designDirty, onUnfinishedChange]);
  // The same questions the API asks, so nobody is shown a screen that will only
  // refuse them. See lib/staff-access.ts.
  const sections = SECTION_ORDER.filter((name) => canOpenSection(user, name));
  const posMode = section === "till";
  return <div className={`staff-shell${posMode ? " staff-shell--pos" : ""}`}><aside className="staff-sidebar"><StaffBrand /><nav className="staff-nav" aria-label="Operations sections">{mode === "admin" ? <>{sections.map((name) => <button key={name} aria-pressed={section === name} className={section === name ? "active" : ""} onClick={() => setSection(name)}><span>{NAV_LABELS[name]}</span></button>)}<a href="/employee"><span>My clock</span></a></> : <><button aria-pressed="true" className="active"><span>Kitchen board</span></button><a href="/admin"><span>Admin</span></a></>}</nav><div className="staff-sidebar-footer"><strong>{user.name}</strong><small>{user.role}</small><button onClick={onSignOut}>Sign out</button></div></aside><main className="staff-main"><div className="staff-topbar"><div><h1>{mode === "kitchen" ? "Kitchen command" : section === "overview" ? "Good service starts here" : SECTION_TITLES[section] ?? section}</h1><p>{new Date().toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Toronto" })} · Hamilton time</p></div><div className="sound-control"><span className="live-chip"><i /> Live</span>{mode === "kitchen" ? <button onClick={enableSound}>{sound ? "Sound on" : "Enable alerts"}</button> : null}{badge ?? <button className="mobile-signout" onClick={onSignOut}>Sign out</button>}</div></div>{error ? <div className="form-error" role="alert">{error}</div> : null}{unacknowledged.length ? <div className="new-order-alert">{unacknowledged.length} new order{unacknowledged.length === 1 ? "" : "s"} waiting for acknowledgement</div> : null}
    {!dashboard ? <div className="staff-panel" role="status">Loading live operations…</div> : section === "overview" ? <AdminOverview dashboard={dashboard} action={action} /> : section === "orders" ? <>{mode === "kitchen" ? null : <AwaitingPaymentPanel dashboard={dashboard} />}<OrdersPanel dashboard={dashboard} action={action} kitchen={mode === "kitchen"} onEdit={editInTill} onTakePayment={sections.includes("till") && mode === "admin" ? payInTill : undefined} onAcknowledged={load} /></> : section === "till" ? null : section === "design" ? <TillDesigner dashboard={dashboard} onSaved={load} onDirtyChange={setDesignDirty} onOpenTill={() => setSection("till")} /> : section === "records" ? <AdminRecordsPanel dashboard={dashboard} onSaved={load} onEdit={editInTill} /> : section === "giveaway" ? <><NewYearCampaign /><AdminGiveawayPanel /></> : section === "giftcards" ? <AdminGiftCardsPanel isOwner={user.role === "owner"} /> : section === "customers" ? <AdminCustomersPanel onEdit={editInTill} /> : section === "timeclock" ? <ManagerTimeClock /> : section === "closeout" ? <AdminCloseoutPanel /> : section === "analytics" ? <AdminAnalyticsPanel /> : section === "website" ? <AdminWebsitePanel dashboard={dashboard} onSaved={load} /> : section === "settings" ? <AdminSettingsPanel dashboard={dashboard} onSaved={load} /> : section === "integrations" ? <AdminIntegrationsPanel /> : section === "menu" ? <AdminMenuPanel dashboard={dashboard} onSaved={load} /> : <AdminTeamPanel dashboard={dashboard} onSaved={load} />}
    {dashboard && sections.includes("orders") ? <div hidden={section !== "till"}><StaffOrderEntry editOnly={mode === "kitchen" || !sections.includes("till")} dashboard={dashboard} onPlaced={load} active={section === "till"} onDraftChange={setDraftDirty} account={badge} onExit={leaveTill} newOrderCount={unacknowledged.length} apiRef={tillApi} /></div> : null}
  </main></div>;
}

function AdminOverview({ dashboard, action }: { dashboard: Dashboard; action: (body: Record<string, unknown>) => Promise<void> }) {
  const metrics = dashboard.metrics; const ordering = dashboard.settings.ordering?.value ?? {};
  return <><div className={ordering.paused ? "danger-banner" : "danger-banner"}><span><strong>{ordering.paused ? "Online ordering is paused" : "Online ordering is live"}</strong> · Pickup {String(ordering.pickupEstimateMinutes ?? 15)} min · Delivery {String(ordering.deliveryEstimateMinutes ?? 30)} min</span><button onClick={() => action({ action: "ordering.pause", paused: !ordering.paused, reason: "Changed from operations overview" })}>{ordering.paused ? "Resume ordering" : "Pause ordering"}</button></div><section className="stats-grid">{metrics ? <><Stat label="Sales · today" value={formatMoney(Number(metrics.sales_cents ?? 0))} note="Paid orders · Toronto day" /><Stat label="Orders · today" value={String(metrics.order_count ?? 0)} note="Paid · Toronto day" /><Stat label="Average order" value={formatMoney(Math.round(Number(metrics.average_cents ?? 0)))} note="Paid orders today" /></> : null}<Stat label="Team on clock" value={String(dashboard.clockedIn.length)} note="Live clock status" /></section><AwaitingPaymentPanel dashboard={dashboard} /><div className="staff-grid"><OrdersPanel dashboard={dashboard} action={action} compact /><aside className="staff-panel"><div className="staff-panel-head"><h2>Launch status</h2></div><div className="setup-list"><SetupItem title="Actual menu loaded" text={`${dashboard.products.filter((product) => product.active).length} current menu items are available to manage.`} /><SetupItem title="Clover" text={dashboard.integrations.cloverCheckout && dashboard.integrations.cloverWebhook ? "Payment and webhook secrets are configured." : "Add CLOVER_MERCHANT_ID, CLOVER_API_TOKEN and CLOVER_WEBHOOK_SECRET before online payment."} /><SetupItem title="Email" text={dashboard.integrations.emailApiKey ? `${dashboard.integrations.emailProvider ?? "Email"} credentials are configured.` : "Add EMAIL_PROVIDER and EMAIL_API_KEY when you choose a provider."} /><SetupItem title="Owner setup" text={`${dashboard.availabilityWarnings.count ?? 0} active items are sold out or need attention.`} /></div></aside></div></>;
}
function Stat({ label, value, note }: { label: string; value: string; note: string }) { return <article className="stat-card"><span>{label}</span><strong>{value}</strong><small>{note}</small></article>; }
function SetupItem({ title, text }: { title: string; text: string }) { return <div className="setup-item"><b>!</b><div><strong>{title}</strong><p>{text}</p></div></div>; }

// C-05: kitchen ticket — every fulfilment-critical detail so an order can be made
// and handed off from the card alone: items, size/variation, toppings with half
// placement, extra cheese, deal/wing modifier selections, per-item and order
// notes, delivery address, and payment state. Contact fields honour C-03 (the API
// only sends phone/email when the viewer has view_customer_contact).
/**
 * The kitchen ticket as it goes to paper.
 *
 * Desktop browsers use `window.print()` against the receipt stylesheet. The
 * restaurant's actual till is an Android tablet, so its button serializes the
 * same information into Star PassPRNT instead; PassPRNT is the on-LAN bridge to
 * the TSP143IIILAN and its attached cash drawer.
 *
 * It is a separate component from the on-screen `KitchenTicket` rather than the
 * same one restyled, because the two are answering different questions. On
 * screen the ticket sits inside a card that already shows the order number,
 * customer and time, so it only lists items. On paper it is alone: it has to
 * carry its own header, or the person holding it cannot tell which order it is.
 *
 * Rendered through a portal to `document.body` so the print stylesheet can hide
 * every sibling with one rule. Without that it would be buried inside the app's
 * root element and hiding its ancestors would hide it too.
 */
function PrintableTicket({ order, toppingNames, printedAt }: { order: Record<string, unknown>; toppingNames: Map<string, string>; printedAt: number }) {
  const items = (order.items as Array<Record<string, unknown>> | undefined) ?? [];
  const address = order.address as Record<string, string> | null;
  const scheduled = order.schedule_type === "scheduled" && order.scheduled_for ? Number(order.scheduled_for) : null;
  const time = (value: number) =>
    new Date(value).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: "America/Toronto" });
  const paid = String(order.payment_status ?? "") === "paid";
  const giftCardCents = Number(order.gift_card_applied_cents ?? 0);
  const amountDueCents = Math.max(0, Number(order.total_cents ?? 0) - giftCardCents);

  return <div className="print-root">
    {order.edited_at ? <div className="pt-flag">{order.status === "completed" ? "** CORRECTED — ALREADY COMPLETED, DO NOT REMAKE **" : "** UPDATED ORDER — REPLACES EARLIER TICKET **"}</div> : null}
    <div className="pt-head">
      {/* The largest thing on the ticket. Everything else is detail; this is
          what someone matches against a bag at the counter. */}
      <div className="pt-number">{String(order.order_number ?? "").replace("P62-", "#")}</div>
      <div className="pt-type">{String(order.fulfilment ?? "").toUpperCase()}</div>
    </div>
    <div className="pt-when">
      {scheduled ? `SCHEDULED ${time(scheduled)}` : `ASAP — in by ${time(Number(order.created_at))}`}
    </div>
    <div className="pt-rule" />
    <div className="pt-customer">
      <strong>{String(order.customer_name ?? "")}</strong>
      {order.customer_phone ? <div>{String(order.customer_phone)}</div> : null}
      {/* Where it came from, so a counter query about "the phone order" can be
          matched to paper without going back to a screen. */}
      <div className="pt-origin">
        {orderChannelTicketLabel(order.channel)}
        {" · "}
        {String(order.payment_method ?? "").replaceAll("_", " ").toUpperCase()}
      </div>
    </div>
    <div className="pt-rule" />
    {items.map((item, index) => {
      const snapshot = (item.snapshot as ItemSnapshot) ?? {};
      // The same resolver the confirmation email uses, so paper and inbox
      // describe the order in exactly the same words. A ticket that reads
      // differently from what the customer was sent is how a correct order
      // becomes a dispute nobody can settle.
      const flags = snapshotFlags(snapshot);
      const details = snapshotDetails(snapshot, toppingNames);
      return <div className="pt-item" key={String(item.id ?? index)}>
        <div className="pt-item-head">
          <span className="pt-qty">{String(item.quantity)}&times;</span>
          <span>{String(item.productName)}{item.variationName ? ` · ${String(item.variationName)}` : ""}</span>
        </div>
        {/* Extra cheese and anything the customer asked us to leave off.
            Called out rather than left to blend into the option list — H-03: an
            omission the kitchen cannot see will not happen, which would make
            enforcing the recipe server-side pointless. */}
        {flags.map((flag) => <div className="pt-flag" key={flag}>** {flag.toUpperCase()} **</div>)}
        {/* Every choice, labelled. Toppings arrive grouped by placement
            (“LEFT HALF: …”) rather than suffixed per name, because a half-and-half
            read off a list of suffixes at 9pm is a half-and-half made wrong. */}
        {details.map((detail) => <div className="pt-sub" key={detail.label}>
          <b>{detail.label.toUpperCase()}:</b> {detail.value}
        </div>)}
        {item.instructions ? <div className="pt-note">NOTE: {String(item.instructions)}</div> : null}
      </div>;
    })}
    <div className="pt-rule" />
    <div className="pt-count"><span>NUMBER OF ITEMS</span><span>{orderItemCount(items)}</span></div>
    <div className="pt-rule" />
    {address ? <div className="pt-address">
      <strong>DELIVER TO</strong>
      <div>{address.line1}{address.unit ? `, Unit ${address.unit}` : ""}</div>
      <div>{address.city} {address.postalCode}</div>
      {/* `orders.instructions` is where the buzzer note is kept — the address
          JSON is normalised down to what the radius check needs — so it is
          printed here, with the address, rather than adrift at the bottom. */}
      {order.instructions ? <div className="pt-note">{String(order.instructions)}</div> : null}
    </div> : <>{order.instructions ? <div className="pt-note">ORDER NOTE: {String(order.instructions)}</div> : null}</>}
    <div className="pt-rule" />
    {/* The full breakdown, not just the total. Someone reconciling the till at
        close needs the same numbers the customer was charged, and a ticket that
        shows only a grand total cannot answer “was the delivery fee taken?” */}
    <div className="pt-money">
      {totalRows({
        subtotal_cents: Number(order.subtotal_cents ?? 0),
        discount_cents: Number(order.discount_cents ?? 0),
        tax_cents: Number(order.tax_cents ?? 0),
        delivery_fee_cents: Number(order.delivery_fee_cents ?? 0),
        tip_cents: Number(order.tip_cents ?? 0),
        total_cents: Number(order.total_cents ?? 0),
        gift_card_applied_cents: giftCardCents,
      })
        // Same rule as the thermal ticket: the emphasised line below is drawn
        // separately, and with a gift card that line is the amount due rather
        // than the total.
        .filter((row) => (giftCardCents > 0 ? row.kind !== "due" : !row.strong))
        .map((row) => <div className="pt-money-row" key={row.label}>
        <span>{row.label}</span><span>{row.value}</span>
      </div>)}
    </div>
    {/* Whether to take money is the one thing a mistake on is expensive, so it
        is stated in the imperative rather than as a status word — and what is
        stated is what is left to collect, not what the order cost. */}
    <div className="pt-total">
      <span>{giftCardCents > 0 && amountDueCents === 0 ? "PAID BY GIFT CARD" : paid ? "PAID ONLINE" : order.till_paid_at ? `PAID${tillTenderFromNote(order.till_paid_note) === "cash" ? " · CASH" : tillTenderFromNote(order.till_paid_note) === "card" ? " · CARD" : ""}` : "COLLECT"}</span>
      <span>{formatMoney(amountDueCents)}</span>
    </div>
    {onlineBalanceCents(order) ? <div className="pt-total">
      <span>{onlineBalanceCents(order) > 0 ? "COLLECT BALANCE" : "REFUND OWED"}</span>
      <span>{formatMoney(Math.abs(onlineBalanceCents(order)))}</span>
    </div> : null}
    {/* Captured when the button was pressed, not read during render: the clock
        is impure, and "when this was sent to print" is the honest meaning. */}
    <div className="pt-footer">Pizza 62 · printed {time(printedAt)}</div>
  </div>;
}

function KitchenTicket({ order, toppingNames }: { order: Record<string, unknown>; toppingNames: Map<string, string> }) {
  const items = (order.items as Array<Record<string, unknown>> | undefined) ?? [];
  const address = order.address as Record<string, string> | null;
  const phone = order.customer_phone ? String(order.customer_phone) : null;
  return <div className="kitchen-ticket">
    {items.map((item, index) => {
      const snapshot = (item.snapshot as ItemSnapshot) ?? {};
      // Shared with the printed ticket and the emails — see lib/order-presentation.ts.
      const flags = snapshotFlags(snapshot);
      const details = snapshotDetails(snapshot, toppingNames);
      return <div className="ticket-line" key={String(item.id ?? index)}>
        <div className="ticket-line-head"><strong>{String(item.quantity)}× {String(item.productName)}</strong>{item.variationName ? <span> · {String(item.variationName)}</span> : null}{flags.map((flag) => <span className={`ticket-tag${flag.startsWith("No ") ? " ticket-tag--warn" : ""}`} key={flag}>{flag}</span>)}</div>
        {details.map((detail) => <div className="ticket-modifier" key={detail.label}><em>{detail.label}:</em> {detail.value}</div>)}
        {item.instructions ? <div className="ticket-note">Note: {String(item.instructions)}</div> : null}
      </div>;
    })}
    {address ? <div className="ticket-address"><strong>Deliver to:</strong> {address.line1}{address.unit ? `, Unit ${address.unit}` : ""}, {address.city} {address.postalCode}{order.instructions ? ` — ${String(order.instructions)}` : ""}</div> : null}
    <div className="ticket-payment">{String(order.payment_method ?? "").replaceAll("_", " ")} · {String(order.payment_status ?? "").replaceAll("_", " ")}{phone ? ` · ${phone}` : order.contactRedacted ? " · contact hidden" : ""}</div>
    {!address && order.instructions ? <div className="ticket-note">Order note: {String(order.instructions)}</div> : null}
  </div>;
}

/**
 * H-20a: checkouts that started and never finished.
 *
 * These orders exist, hold a real cart, and belong to a real customer, but they
 * were absent from every screen — the live queue filters them out and the
 * history filter had no option for the status. So the one case that most needs a
 * human, a customer whose card was charged but whose confirmation never arrived,
 * was the one case nobody could see.
 *
 * Deliberately read-only and visually quiet: it is a watchlist, not a work
 * queue. Most rows here are abandoned carts that the payment reaper will cancel
 * on its own. What matters is that a row which *stays* becomes visible.
 */
function AwaitingPaymentPanel({ dashboard }: { dashboard: Dashboard }) {
  const waiting = dashboard.awaitingPayment ?? [];
  if (waiting.length === 0) return null;
  return <section className="staff-panel">
    <div className="staff-panel-head">
      <h2>Awaiting payment</h2>
      <span className="live-chip">{waiting.length} unconfirmed</span>
    </div>
    <p className="editor-hint">Checkout was started but never confirmed. Nothing has been cooked and no payment is recorded. Most of these are abandoned carts and expire on their own — one that lingers may mean a payment went through without reaching us.</p>
    {waiting.map((order) => <article className="ops-order" key={String(order.id)}>
      <div className="order-ref">{String(order.order_number).replace("P62-", "#")}</div>
      <div>
        <h3>{String(order.customer_name)} · {String(order.fulfilment)}</h3>
        <p>Started {new Date(Number(order.created_at)).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: "America/Toronto" })} · {formatMoney(Number(order.total_cents))}</p>
        <span className="status-pill">{String(order.payment_status).replaceAll("_", " ")}</span>
      </div>
    </article>)}
  </section>;
}

/**
 * Whether a pickup has been paid at the counter — printing and paying are
 * separate steps now (lib/till-payment.ts), so the board has to say which
 * orders still owe. Deliveries and online orders say nothing here.
 */
function paymentPill(order: Record<string, unknown>) {
  const balance = onlineBalanceCents(order);
  if (balance) return <span className="status-pill status-pill--owed">{balance > 0 ? "To pay" : "Refund"} {formatMoney(Math.abs(balance))}</span>;
  if (order.fulfilment !== "pickup" || order.payment_method !== "pay_at_store") return null;
  if (order.till_paid_at) {
    const tender = tillTenderFromNote(order.till_paid_note);
    return <span className="status-pill status-pill--paid">Paid{tender === "cash" ? " · cash" : tender === "card" ? " · card" : ""}</span>;
  }
  const due = tillAmountDueCents(order);
  return due > 0 ? <span className="status-pill status-pill--owed">To pay {formatMoney(due)}</span> : null;
}

// Reading the URL and the user agent during an ordinary render is what broke
// the feedback page: the server and the browser disagreed about the first
// screen and React threw the markup away. Same crossing, same instrument.
const NEVER_CHANGES = () => () => {};
const NO_PRINT_RESULT = () => null;
const readViaPassPrnt = () => shouldUsePassPrnt(window.navigator.userAgent);
const NOT_PASSPRNT = () => false;

function OrdersPanel({ dashboard, action, compact = false, kitchen = false, onEdit, onTakePayment, onAcknowledged }: { dashboard: Dashboard; action: (body: Record<string, unknown>) => Promise<void>; compact?: boolean; kitchen?: boolean; onEdit?: (order: Record<string, unknown>) => void; onTakePayment?: (order: Record<string, unknown>) => void; onAcknowledged?: () => void }) {
  const orders = compact ? dashboard.orders.slice(0, 6) : dashboard.orders;
  const toppingNames = new Map(dashboard.toppings.map((topping) => [topping.id, topping.name]));
  // The order currently being sent to paper. Exactly one at a time: the print
  // stylesheet hides everything except the ticket, so a second one on the page
  // would come out on the same receipt.
  const [printJob, setPrintJob] = useState<{ order: Record<string, unknown>; at: number } | null>(null);
  // What the printer app said when it handed control back, if anything, and
  // whether this device prints through PassPRNT at all. Both are browser-only
  // facts on a page the server also renders, so both cross that gap the way
  // FeedbackApp does rather than by branching mid-render.
  const printResult = useSyncExternalStore(NEVER_CHANGES, capturePassPrntResult, NO_PRINT_RESULT);
  const viaPassPrnt = useSyncExternalStore(NEVER_CHANGES, readViaPassPrnt, NOT_PASSPRNT);
  // Cleared by the next print attempt: a warning about the previous ticket
  // sitting over a successful one is its own kind of wrong.
  const [printAlertDismissed, setPrintAlertDismissed] = useState(false);
  const printAlert = !printAlertDismissed && printResult && !printResult.ok ? printResult.message : null;

  useEffect(() => {
    if (!printJob) return;
    const finished = () => setPrintJob(null);
    window.addEventListener("afterprint", finished);
    // Deferred a tick so React has painted the ticket before the print dialog
    // reads the DOM — window.print() is synchronous and would otherwise capture
    // the page as it was before this render.
    const timer = window.setTimeout(() => window.print(), 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("afterprint", finished);
    };
  }, [printJob]);
  const passPrntCallback = () => {
    const callback = new URL(window.location.href);
    callback.searchParams.delete("passprnt_code");
    callback.searchParams.delete("passprnt_message");
    return callback.toString();
  };
  /**
   * `viaBrowser` is the escape hatch. If PassPRNT cannot reach the printer, the
   * tablet previously had no way to get a ticket out at all — this hands the
   * same ticket to the browser's own print dialog, which needs no hardware and
   * is how every device printed before the PassPRNT bridge existed.
   */
  const printOrder = (order: Record<string, unknown>, viaBrowser = false) => {
    const printedAt = Date.now();
    setPrintAlertDismissed(true);
    if (!viaBrowser && shouldUsePassPrnt(window.navigator.userAgent)) {
      // Keep this navigation inside the click handler. Android browsers commonly
      // block a custom URL scheme after an async wait or a React effect because
      // it no longer counts as a direct user gesture.
      window.location.assign(buildPassPrntUri({
        order,
        toppingNames,
        printedAt,
        callbackUrl: passPrntCallback(),
      }));
      return;
    }
    // The desktop fallback stays useful for setup and emergency printing.
    setPrintJob({ order, at: printedAt });
  };
  /**
   * Acknowledging a website or phone order prints its ticket in the same tap
   * (owner's request, December 2026): the kitchen should never be cooking from
   * a screen. The acknowledgement goes first with `keepalive` so it still
   * lands if the page hands over to PassPRNT before the reply comes back, and
   * the print starts inside the click handler itself, because Android only
   * lets the page open the printer app on a direct tap.
   */
  const acknowledgeAndPrint = (order: Record<string, unknown>) => {
    void fetch("/api/admin/actions", {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "order.acknowledge", orderId: order.id }),
    }).then(() => onAcknowledged?.()).catch(() => undefined);
    printOrder(order);
  };
  const openCashDrawer = () => {
    if (!shouldUsePassPrnt(window.navigator.userAgent)) return;
    // Direct click → PassPRNT → printer drawer. No receipt data is included, so
    // the printer neither feeds nor cuts paper.
    window.location.assign(buildPassPrntDrawerUri({ callbackUrl: passPrntCallback() }));
  };
  return <section className="staff-panel"><div className="staff-panel-head"><h2>{kitchen ? "Active kitchen queue" : "Live orders"}</h2><span className="live-chip"><i /> {orders.length} active</span></div>{printAlert ? <p className="form-error" role="alert">{printAlert} Use <b>Browser print</b> on the order to get the ticket out.</p> : null}{orders.length ? orders.map((order) => { const next = order.status === "received" ? "preparing" : order.status === "preparing" ? (order.fulfilment === "pickup" ? "ready_for_pickup" : "out_for_delivery") : order.status === "ready_for_pickup" || order.status === "out_for_delivery" ? "completed" : null; const payAtStore = String(order.payment_method) === "pay_at_store"; return <article className={`ops-order ${!order.acknowledged_at ? "unacknowledged" : ""}`} key={String(order.id)}><div className="order-ref">{String(order.order_number).replace("P62-", "#")}</div><div><h3>{String(order.customer_name)} · {String(order.fulfilment)}{order.edited_at ? <span className="status-pill status-pill--edited">Edited</span> : null}{paymentPill(order)}</h3><p>{order.schedule_type === "scheduled" ? `Scheduled ${new Date(Number(order.scheduled_for)).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: "America/Toronto" })}` : `Received ${new Date(Number(order.created_at)).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit", timeZone: "America/Toronto" })}`} · {formatMoney(Number(order.total_cents))}</p><KitchenTicket order={order} toppingNames={toppingNames} /><span className="status-pill">{String(order.status).replaceAll("_", " ")}</span></div><div className="order-actions"><button onClick={() => printOrder(order)}>Print ticket</button>{viaPassPrnt ? <button onClick={() => printOrder(order, true)}>Browser print</button> : null}{onTakePayment && !tillPaymentRefusal(order) ? <button className="order-pay" onClick={() => onTakePayment(order)}>Take payment</button> : null}{payAtStore ? <button onClick={openCashDrawer}>Cash · open drawer</button> : null}{onEdit && !orderEditRefusal(order) ? <button onClick={() => onEdit(order)}>Edit order</button> : null}{!order.acknowledged_at ? <button className="order-ack" onClick={() => acknowledgeAndPrint(order)}>Acknowledge &amp; print</button> : null}{next ? <button onClick={() => action({ action: "order.status", orderId: order.id, status: next })}>{next === "completed" ? "Complete" : `Move to ${String(next).replaceAll("_", " ")}`}</button> : null}</div></article>; }) : <div className="staff-empty">No active orders. The next confirmed order will appear here.</div>}
    {/* Portalled to document.body so the print stylesheet can hide every sibling
        with one rule; nested inside the app root, hiding its ancestors would
        hide the ticket too. */}
    {printJob && typeof document !== "undefined"
      ? createPortal(
          <PrintableTicket order={printJob.order} toppingNames={toppingNames} printedAt={printJob.at} />,
          document.body,
        )
      : null}
  </section>;
}

export function LegacySettingsPanel({ dashboard, onSaved }: { dashboard: Dashboard; onSaved: () => Promise<void> }) {
  const deliveryRecord = dashboard.settings.delivery; const orderingRecord = dashboard.settings.ordering; const taxRecord = dashboard.settings.taxAndTips; const businessRecord = dashboard.settings.business;
  const [radius, setRadius] = useState(String(deliveryRecord.value.radiusKm ?? 10)); const [fee, setFee] = useState(String(Number(deliveryRecord.value.feeCents ?? 350) / 100)); const [minimum, setMinimum] = useState(String(Number(deliveryRecord.value.minimumCents ?? 0) / 100)); const [pickupEstimate, setPickupEstimate] = useState(String(orderingRecord.value.pickupEstimateMinutes ?? 15)); const [deliveryEstimate, setDeliveryEstimate] = useState(String(orderingRecord.value.deliveryEstimateMinutes ?? 30)); const [tax, setTax] = useState(String(Number(taxRecord.value.taxRateBps ?? 1300) / 100)); const [address, setAddress] = useState(String(businessRecord.value.address ?? "")); const [latitude, setLatitude] = useState(String(businessRecord.value.latitude ?? "")); const [longitude, setLongitude] = useState(String(businessRecord.value.longitude ?? "")); const [reviewUrl, setReviewUrl] = useState(String(businessRecord.value.googleReviewUrl ?? "")); const [status, setStatus] = useState("");
  const save = async (key: string, value: Record<string, unknown>, expectedVersion: number) => { setStatus(""); const response = await fetch("/api/admin/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "settings.update", key, value, expectedVersion, reason: "Updated in admin settings" }) }); const result = await response.json(); setStatus(response.ok ? "Settings saved and audited." : result.error); if (response.ok) await onSaved(); };
  return <div className="admin-stack"><div className="staff-grid"><section className="staff-panel"><div className="staff-panel-head"><h2>Delivery & ordering</h2></div><div className="settings-form"><label>Radius · km<input type="number" min="0.1" max="100" step="0.1" value={radius} onChange={(event) => setRadius(event.target.value)} /></label><label>Delivery fee · C$<input type="number" min="0" step="0.01" value={fee} onChange={(event) => setFee(event.target.value)} /></label><label>Minimum · C$<input type="number" min="0" step="0.01" value={minimum} onChange={(event) => setMinimum(event.target.value)} /></label><label>Pickup estimate · min<input type="number" min="5" max="240" value={pickupEstimate} onChange={(event) => setPickupEstimate(event.target.value)} /></label><label>Delivery estimate · min<input type="number" min="5" max="360" value={deliveryEstimate} onChange={(event) => setDeliveryEstimate(event.target.value)} /></label></div><button className="staff-button" onClick={() => save("delivery", { ...deliveryRecord.value, radiusKm: Number(radius), feeCents: Math.round(Number(fee) * 100), minimumCents: Math.round(Number(minimum) * 100) }, deliveryRecord.version)}>Save delivery</button> <button className="staff-button" onClick={() => save("ordering", { ...orderingRecord.value, pickupEstimateMinutes: Number(pickupEstimate), deliveryEstimateMinutes: Number(deliveryEstimate) }, orderingRecord.version)}>Save estimates</button></section><section className="staff-panel"><div className="staff-panel-head"><h2>Restaurant details</h2></div><div className="settings-form"><label>Address<input value={address} onChange={(event) => setAddress(event.target.value)} /></label><label>Google review URL<input value={reviewUrl} onChange={(event) => setReviewUrl(event.target.value)} /></label><label>Latitude<input type="number" step="any" value={latitude} onChange={(event) => setLatitude(event.target.value)} /></label><label>Longitude<input type="number" step="any" value={longitude} onChange={(event) => setLongitude(event.target.value)} /></label></div><button className="staff-button" onClick={() => save("business", { ...businessRecord.value, address, latitude: Number(latitude), longitude: Number(longitude), googleReviewUrl: reviewUrl }, businessRecord.version)}>Save restaurant details</button></section></div><div className="staff-grid"><section className="staff-panel"><div className="staff-panel-head"><h2>Tax & tip</h2></div><div className="settings-form"><label>Menu HST · %<input type="number" min="0" max="30" step="0.01" value={tax} onChange={(event) => setTax(event.target.value)} /></label><label>Delivery fee taxable<input type="text" value={taxRecord.value.deliveryFeeTaxable ? "Yes" : "No"} readOnly /></label></div><button className="staff-button" onClick={() => save("taxAndTips", { ...taxRecord.value, taxRateBps: Math.round(Number(tax) * 100) }, taxRecord.version)}>Save tax settings</button></section><section className="staff-panel"><div className="staff-panel-head"><h2>Provider keys</h2></div><div className="setup-list"><SetupItem title="Clover checkout" text={dashboard.integrations.cloverCheckout ? "Configured" : "Add CLOVER_MERCHANT_ID and CLOVER_API_TOKEN in Azure."} /><SetupItem title="Clover webhook" text={dashboard.integrations.cloverWebhook ? "Configured" : "Add CLOVER_WEBHOOK_SECRET and point Clover to /api/payments/clover/webhook."} /><SetupItem title="Email provider" text={dashboard.integrations.emailApiKey ? `${dashboard.integrations.emailProvider ?? "Provider"} API key configured.` : "When selected, add EMAIL_PROVIDER, EMAIL_API_KEY and EMAIL_FROM as secrets."} /></div></section></div>{status ? <p className="staff-empty" role="status">{status}</p> : null}</div>;
}

export function LegacyMenuPanel({ dashboard, onSaved }: { dashboard: Dashboard; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(""); const [label, setLabel] = useState(""); const [meat, setMeat] = useState(false); const [message, setMessage] = useState("");
  const submit = async (event: FormEvent) => { event.preventDefault(); const response = await fetch("/api/admin/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "topping.upsert", name, kitchenLabel: label, isMeat: meat, active: true }) }); const result = await response.json(); setMessage(response.ok ? "Topping added to the live menu." : result.error); if (response.ok) { setName(""); setLabel(""); await onSaved(); } };
  const updateProduct = async (product: Dashboard["products"][number], changes: Record<string, unknown>) => { const response = await fetch("/api/admin/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "product.update", productId: product.id, ...changes }) }); const result = await response.json(); setMessage(response.ok ? `${product.name} updated.` : result.error); if (response.ok) await onSaved(); };
  return <div className="admin-stack"><section className="staff-panel"><div className="staff-panel-head"><h2>Current menu · {dashboard.products.length} items</h2><span className="live-chip"><i /> Official menu loaded</span></div><div className="admin-product-list">{dashboard.products.map((product) => <ProductAdminRow key={product.id} product={product} onSave={(changes) => updateProduct(product, changes)} />)}</div></section><div className="staff-grid"><form className="staff-panel employee-form" onSubmit={submit}><div className="staff-panel-head"><h2>Add a topping</h2></div><label>Customer name<input value={name} onChange={(event) => setName(event.target.value)} required /></label><label>Kitchen label<input value={label} onChange={(event) => setLabel(event.target.value)} required /></label><label><span><input type="checkbox" checked={meat} onChange={(event) => setMeat(event.target.checked)} /> Meat topping</span></label><button className="staff-button">Add topping</button></form><aside className="staff-panel"><div className="staff-panel-head"><h2>Menu rules</h2></div><div className="setup-list"><SetupItem title="Normal toppings" text="Customer ordering uses one straightforward topping list; half requests go in instructions." /><SetupItem title="Drinks" text="Pop is offered only inside items that include pop. Water remains a standalone C$1.60 item." /></div></aside></div>{message ? <p className="staff-empty" role="status">{message}</p> : null}</div>;
}

function ProductAdminRow({ product, onSave }: { product: Dashboard["products"][number]; onSave: (changes: Record<string, unknown>) => Promise<void> }) {
  const [price, setPrice] = useState(String(product.base_price_cents / 100));
  const [soldOut, setSoldOut] = useState(Boolean(product.sold_out));
  return <div className="admin-product-row"><div><strong>{product.name}</strong><small>{product.description}</small></div><label>Price<input type="number" min="0" step="0.01" value={price} onChange={(event) => setPrice(event.target.value)} /></label><label className="inline-check"><input type="checkbox" checked={soldOut} onChange={(event) => setSoldOut(event.target.checked)} /> Sold out</label><button className="staff-button" onClick={() => onSave({ basePriceCents: Math.round(Number(price) * 100), soldOut })}>Save</button></div>;
}

export function LegacyTeamPanel({ onSaved }: { onSaved: () => Promise<void> }) {
  const [name, setName] = useState(""); const [email, setEmail] = useState(""); const [password, setPassword] = useState(""); const [permissions, setPermissions] = useState<string[]>(["view_orders", "acknowledge_orders", "change_order_status"]); const [message, setMessage] = useState("");
  const submit = async (event: FormEvent) => { event.preventDefault(); const response = await fetch("/api/admin/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "staff.create", name, email, password, role: "employee", permissions }) }); const result = await response.json(); setMessage(response.ok ? "Employee access created." : result.error); if (response.ok) { setName(""); setEmail(""); setPassword(""); await onSaved(); } };
  return <div className="staff-grid"><form className="staff-panel employee-form" onSubmit={submit}><div className="staff-panel-head"><h2>Create employee access</h2></div><label>Name<input value={name} onChange={(event) => setName(event.target.value)} required /></label><label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required /></label><label>Temporary password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={12} required /></label><div className="settings-form">{permissionLabels.map(([key, label]) => <label key={key}><span><input type="checkbox" checked={permissions.includes(key)} onChange={(event) => setPermissions((current) => event.target.checked ? [...current, key] : current.filter((entry) => entry !== key))} /> {label}</span></label>)}</div><button className="staff-button">Create employee</button>{message ? <p className="staff-empty" role="status">{message}</p> : null}</form><aside className="staff-panel"><div className="staff-panel-head"><h2>Permission boundaries</h2></div><div className="setup-list"><SetupItem title="Refunds are separate" text="Refund, cancellation, payroll and employee-management access are independently grantable." /><SetupItem title="No shared passwords" text="Every employee signs in with an individual email and password." /><SetupItem title="Revocation-ready" text="Disabled users no longer pass server-side session checks." /></div></aside></div>;
}
