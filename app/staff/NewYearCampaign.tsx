"use client";

import { useState } from "react";
import { NEW_YEAR_CAMPAIGN } from "@/lib/promo-campaigns";
import { isWithinWeeklyAvailability } from "@/lib/domain";
import { NEW_YEAR_AVAILABILITY } from "@/lib/seasonal";
import type { RenderedMessage } from "@/lib/notifications/messages";
import type { NudgeSendRow } from "@/lib/giveaway-nudges";

type Channel = "sms" | "email";
type Plan = { ready: number; queued: number; optedOut: number; blocker: string | null };
type Preview = Record<Channel, Plan> & { preview: RenderedMessage; sendOpen: boolean; sends: NudgeSendRow[] };

export function NewYearCampaign() {
  const [data, setData] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  if (!isWithinWeeklyAvailability(NEW_YEAR_AVAILABILITY)) return null;

  async function review(action?: { action: "send"; channel: Channel } | { action: "stop"; sendId: string }) {
    setBusy(true);
    setNotice("");
    try {
      if (action) {
        const response = await fetch("/api/admin/promo", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...action, campaign: NEW_YEAR_CAMPAIGN, source: "all", maxRecipients: action.action === "send" ? data?.[action.channel].queued : undefined, requestKey: crypto.randomUUID() }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? "Please refresh the campaign.");
        setNotice(action.action === "send" ? `Queued ${result.queued} messages.` : `Stopped ${result.stopped} pending messages.`);
      }
      const response = await fetch(`/api/admin/promo?campaign=${encodeURIComponent(NEW_YEAR_CAMPAIGN)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.preview) throw new Error(result.error ?? "Could not load the New Year campaign.");
      setData(result);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Refresh to check the campaign status.");
    } finally { setBusy(false); }
  }

  return <section className="staff-panel admin-stack">
    <div className="new-year-campaign-head">
      <h2>New Year · Pizza &amp; wings</h2>
      <button className="staff-button" disabled={busy} onClick={() => void review()}>{data ? "Refresh" : "Review SMS & email"}</button>
    </div>
    <p>Past buyers and imported contacts, excluding opt-outs and duplicates. Sending closes Dec 31 at 9 PM Hamilton time. Each channel needs separate confirmation.</p>
    {notice && <p role="status">{notice}</p>}
    {data && (["sms", "email"] as const).map((channel) => {
      const plan = data[channel];
      const label = channel === "sms" ? "SMS" : "email";
      return <article className="staff-panel new-year-channel" key={channel}>
        <h3>{channel === "sms" ? "SMS" : data.preview.emailSubject}</h3>
        {channel === "sms" ? <p>{data.preview.smsBody}</p> :
          <iframe title="New Year email preview" sandbox="" srcDoc={data.preview.emailHtml} style={{ width: "100%", height: 440, border: 0 }} />}
        <p>{plan.ready} eligible · {plan.optedOut} opted out · {plan.queued} fit before cutoff</p>
        {plan.blocker && <p>{plan.blocker}</p>}
        <button className="staff-button" disabled={busy || Boolean(plan.blocker) || !data.sendOpen || !plan.queued}
          onClick={() => {
            if (window.confirm(`Send the New Year ${label} to up to ${plan.queued} customers now? Sent messages cannot be recalled.`)) {
              void review({ action: "send", channel });
            }
          }}>{data.sendOpen ? `Send ${label}` : "Sending closed"}</button>
        {data.sends.filter((send) => send.channel === channel).map((send) => <p key={send.id}>
          {send.sent} sent · {send.waiting} pending · {send.failed} failed · {send.stopped} stopped
          {send.waiting > 0 && <button disabled={busy} onClick={() => void review({ action: "stop", sendId: send.id })}>Stop pending messages</button>}
        </p>)}
      </article>;
    })}
  </section>;
}
