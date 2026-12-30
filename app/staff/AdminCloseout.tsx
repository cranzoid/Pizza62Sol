"use client";

import { useCallback, useEffect, useState } from "react";
import { closeoutBlocks, closeoutDateLabel, type Closeout } from "@/lib/closeout";
import { formatMoney } from "@/lib/domain";

type Reply = { today?: string; emailedTo?: string; report?: Closeout; error?: string };

/** The day's closeout: the same figures as the nightly email, for any date. */
export function AdminCloseoutPanel() {
  const [date, setDate] = useState("");
  const [data, setData] = useState<{ today: string; emailedTo: string; report: Closeout } | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (isCurrent: () => boolean) => {
    const result: Reply = await fetch(`/api/admin/closeout${date ? `?date=${date}` : ""}`)
      .then((response) => response.json())
      .catch(() => ({ error: "The closeout could not be loaded. Check the connection and try again." }));
    if (!isCurrent()) return;
    if (!result.report || !result.today) { setError(result.error ?? "The closeout could not be loaded."); return; }
    setError("");
    setData({ today: result.today, emailedTo: result.emailedTo ?? "", report: result.report });
  }, [date]);
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => void load(() => current), 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [load]);

  const send = async () => {
    if (!data) return;
    setBusy(true);
    setMessage("");
    const result: Reply = await fetch("/api/admin/closeout", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "send", date: data.report.date }) })
      .then((response) => response.json())
      .catch(() => ({ error: "The email could not be sent. Check the connection and try again." }));
    setBusy(false);
    setMessage(result.error ?? `The closeout for ${closeoutDateLabel(data.report.date)} is on its way to ${result.emailedTo}.`);
  };

  if (!data) return <div className="staff-panel" role={error ? "alert" : "status"}>{error || "Adding up the day…"}</div>;
  const { report } = data;
  const { drawer } = report;
  return <div className="admin-stack">
    <div className="viz-toolbar">
      <label className="closeout-date">Day<input type="date" value={date || data.today} max={data.today} onChange={(event) => { setMessage(""); setDate(event.target.value); }} /></label>
      <button type="button" className="staff-button" disabled={busy} onClick={() => void send()}>{busy ? "Sending…" : "Email this report"}</button>
    </div>
    <p className="editor-hint">Emailed to {data.emailedTo} every night after closing, once everybody has signed out.{report.date === data.today ? " Today is still being added up." : ""}</p>
    {error ? <div className="form-error" role="alert">{error}</div> : null}
    {message ? <p className="admin-message" role="status">{message}</p> : null}
    <h2 className="closeout-title">{closeoutDateLabel(report.date)}</h2>
    <section className="stats-grid">
      <article className="stat-card"><span>Total sales</span><strong>{formatMoney(report.sales.totalCents)}</strong><small>{report.sales.orders} order{report.sales.orders === 1 ? "" : "s"}</small></article>
      <article className="stat-card"><span>Cash</span><strong>{formatMoney(report.payments.cash.cents)}</strong><small>Paid at the till</small></article>
      <article className="stat-card"><span>Card</span><strong>{formatMoney(report.payments.cardAtTill.cents + report.payments.cardOnline.cents)}</strong><small>Till and online</small></article>
      <article className="stat-card"><span>Should be in the till</span><strong>{formatMoney(drawer.expectedCents)}</strong><small>Started with {formatMoney(drawer.openingCents)}</small></article>
    </section>
    <div className="closeout-blocks">
      {closeoutBlocks(report).map((block) => <section className="staff-panel" key={block.title}>
        <div className="staff-panel-head"><h2>{block.title}</h2></div>
        <dl className={block.prose ? "closeout-rows closeout-rows--prose" : "closeout-rows"}>
          {block.rows.map((row, index) => <div key={index} className={row.strong ? "strong" : ""}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
        </dl>
        {block.note ? <p className="editor-hint">{block.note}</p> : null}
      </section>)}
    </div>
  </div>;
}
