import React, { useEffect, useMemo, useState } from "react";
import { base44 } from "@/api/base44Client";
import { Card, CardContent } from "@/components/ui/card";

/**
 * LIVE SQUARE STRIP (owner request Jan 2 2027).
 *
 * "the best page to look at where all the ballances will be is the Money link on
 * the side bar and the overview tab"
 *
 * Square has no API for Square Debit Card balances (card loads, card spends and
 * the balance never appear in the API), so the only true card and loan balances
 * live on https://app.squareup.com/dashboard/balances behind the account's own
 * sign-in. This strip prints what Square itself said the last time that page was
 * read, per location, straight from a SquareLiveSnapshot row - never a number the
 * app calculated.
 *
 * The captured time is always printed. A snapshot older than an hour says so,
 * because a stale card balance is worse than no card balance: the whole point of
 * this page is to be the shadow that agrees with Square.
 *
 * SHADOW ONLY: nothing here writes, and the live Square Balances page does not
 * render this strip.
 */

const money = (value) =>
  `$${(Number(value) || 0).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const ageMinutes = (capturedAt) => {
  const t = new Date(capturedAt).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round((Date.now() - t) / 60000));
};

const ageLabel = (minutes) => {
  if (minutes == null) return "unknown time";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min ago`;
  return `${Math.floor(hours / 24)} d ago`;
};

const BalanceRows = ({ title, total, rows, accent }) => (
  <div className="flex-1 min-w-[240px]">
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{title}</span>
      <span className={`text-base font-bold tabular-nums ${accent}`}>{money(total)}</span>
    </div>
    <div className="mt-1.5 space-y-0.5">
      {(rows || []).map((row) => (
        <div key={row.location_name} className="flex items-baseline justify-between gap-2 text-xs">
          <span className="truncate text-slate-600 dark:text-slate-300">{row.location_name}</span>
          <span className="tabular-nums font-medium text-slate-900 dark:text-slate-100">{money(row.balance)}</span>
        </div>
      ))}
      {(!rows || rows.length === 0) &&
        <div className="text-xs text-slate-400">No per-location figures in this snapshot.</div>}
    </div>
  </div>
);

export default function SquareLiveSnapshotStrip() {
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const rows = await base44.entities.SquareLiveSnapshot.list("-captured_at", 1);
        if (!cancelled) setSnapshot(Array.isArray(rows) && rows.length ? rows[0] : null);
      } catch (error) {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const minutes = useMemo(() => (snapshot ? ageMinutes(snapshot.captured_at) : null), [snapshot]);
  const stale = minutes != null && minutes > 60;

  if (loading) return null;

  if (failed || !snapshot) {
    return (
      <Card className="mb-3 border-dashed border-slate-300 dark:border-slate-700">
        <CardContent className="py-3 text-xs text-slate-500 dark:text-slate-400">
          No live Square read yet. The balances below are the app's own calculation. Ask for a Square refresh to
          capture what Square is showing.
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className={`mb-3 ${stale ? "border-amber-300 dark:border-amber-800" : "border-emerald-300 dark:border-emerald-800"}`}>
      <CardContent className="py-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider rounded bg-emerald-600 text-white px-1.5 py-0.5">
              Live Square
            </span>
            <span className="text-xs text-slate-600 dark:text-slate-300">
              Money &gt; Overview, read {ageLabel(minutes)}
            </span>
          </div>
          <span className={`text-[11px] ${stale ? "text-amber-700 dark:text-amber-300" : "text-slate-500 dark:text-slate-400"}`}>
            {stale ? "Stale: Square may have moved since this read" : "Square's own figures"}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-8 gap-y-3">
          <BalanceRows
            title="Square Card"
            total={snapshot.card_total}
            rows={snapshot.cards}
            accent="text-slate-900 dark:text-slate-100" />
          <BalanceRows
            title="Loans"
            total={snapshot.loan_total}
            rows={snapshot.loans}
            accent="text-rose-600 dark:text-rose-400" />
          <div className="min-w-[150px]">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Folders</span>
              <span className="text-base font-bold tabular-nums text-slate-900 dark:text-slate-100">{money(snapshot.folders_total)}</span>
            </div>
            <div className="mt-1.5 text-xs text-slate-600 dark:text-slate-300">
              {snapshot.folder_count ? `${snapshot.folder_count} folder${Number(snapshot.folder_count) === 1 ? "" : "s"}` : "No folders"}
            </div>
            {snapshot.loan_paid_percent != null &&
              <div className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{snapshot.loan_paid_percent}% of loans paid</div>}
          </div>
        </div>
        {snapshot.note &&
          <div className="mt-2 text-[11px] text-amber-700 dark:text-amber-300">{snapshot.note}</div>}
      </CardContent>
    </Card>
  );
}
