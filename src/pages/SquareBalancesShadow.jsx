import React from "react";
import SquareBalancesView from "@/components/square/SquareBalancesView";
import { useUser } from "@/components/utils/UserContext";
import { isAppOwner, userHasRole } from "@/components/utils/userRoles";

/**
 * SHADOW Square Balances page (owner request Dec 30 2026).
 *
 * "The new shadow balances page is just that a shadow page. just displays the
 * same data as the Balances page but direct from the live square site login."
 *
 * It renders the SAME SquareBalancesView the live page renders, so the layout is
 * identical by construction and promoting it later is a swap, not a redesign.
 * The only differences are the banner above it and the shadowMode flag:
 *
 *   - shadowMode stops this page publishing anything into the shared caches the
 *     live page reads (SquareBalancesSnapshot, the summary snapshot, the card
 *     transfer publish). A shadow page that wrote those could poison the working
 *     Balances page through them, which is the exact failure the owner reported
 *     with the duplicate refund row on Dec 29 2026.
 *   - the page is App Owner only while it is being tuned.
 *
 * Nothing links to or feeds the live page from here.
 */
export default function SquareBalancesShadow() {
  const { currentUser } = useUser();
  const allowed = isAppOwner(currentUser) || userHasRole(currentUser, "admin");

  if (!allowed) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Not available on this account</h1>
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
            The shadow Square balances page is being tuned by the App Owner.
          </p>
        </div>
      </div>);
  }

  return (
    <div className="h-full flex flex-col">
      <div className="mx-auto w-full px-4 pt-3 max-w-7xl">
        <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-3 py-2">
          <span className="text-[10px] font-bold uppercase tracking-wider rounded bg-amber-500 text-white px-1.5 py-0.5">Shadow</span>
          <span className="text-xs text-amber-900 dark:text-amber-200">
            Shadow copy of the Square Balances layout. Nothing here publishes to the live page.
          </span>
        </div>
      </div>
      <div className="flex-1 min-h-0">
        <SquareBalancesView currentUser={currentUser} visibleLocationIds={null} shadowMode />
      </div>
    </div>);
}
