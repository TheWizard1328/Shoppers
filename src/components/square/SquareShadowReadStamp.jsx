import React from "react";
import useSquareLiveSnapshot from "./useSquareLiveSnapshot";

/**
 * WHEN THE SHADOW CARDS WERE LAST TRUED TO SQUARE (owner report Jan 2 2027)
 *
 * "the transfer did not sync till I told you about it. It should have synced to
 * the shadow page upon load of the page or after the first 5 min sync schedule.
 * Which neither is happening right now. Not even the refresh square button is
 * catching it."
 *
 * The page-load sync, the 5-minute schedule and Refresh Square all pull Square's
 * PAYMENTS. Square's API has no card-to-card transfers, no card spends and no
 * card balance, so none of them can move a card. A transfer only lands when the
 * dashboard itself is read, and that read is what this stamp reports. Without it
 * the page looks live when it is not, which is exactly how the transfer looked
 * missing.
 */
const money = null; // kept out deliberately: this block reports TIME, never a balance

const ageMinutes = (iso) => {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round((Date.now() - t) / 60000));
};

const label = (min) => {
  if (min == null) return "unknown";
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${min % 60} min ago`;
  return `${Math.floor(h / 24)} d ago`;
};

export default function SquareShadowReadStamp() {
  const live = useSquareLiveSnapshot(true);
  if (!live) {
    return (
      <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
        The cards below have never been trued to Square. They are the app's own calculation until Square's dashboard is read.
      </div>
    );
  }
  const min = ageMinutes(live.capturedAt);
  const stale = min == null || min > 60;
  return (
    <div className={`mb-3 rounded-lg border px-3 py-2 text-xs ${stale
      ? "border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 text-amber-900 dark:text-amber-200"
      : "border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200"}`}>
      <span className="font-semibold">Cards trued to Square {label(min)}.</span>{" "}
      Card-to-card transfers, card spends and card balances exist only on Square's dashboard, so a transfer appears here only when the dashboard is read. Square's payments, which the page-load sync, the 5-minute schedule and Refresh Square pull, cannot carry a transfer.
    </div>
  );
}
