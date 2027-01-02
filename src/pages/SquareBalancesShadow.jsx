import React from "react";
import SquareBalancesView from "@/components/square/SquareBalancesView";
import SquareCardActivitySnapshot from "@/components/square/SquareCardActivitySnapshot";
import { requestSquareLiveVerify, startSquareIdleVerify } from "@/components/square/squareLiveVerify";
import DispatcherRefundBanner from "@/components/dashboard/DispatcherRefundBanner";
import { useUser } from "@/components/utils/UserContext";
import { useDevice } from "@/components/utils/DeviceContext";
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
  const { screenWidth, isMobile } = useDevice();
  const allowed = isAppOwner(currentUser) || userHasRole(currentUser, "admin");

  // OWNER SPEC (Jan 2 2027): opening this page reads Square, and a 5-minute
  // backup read covers anything that landed late. Both are throttled inside the
  // module, so a reload or a second tab cannot stack reads.
  React.useEffect(() => {
    if (!allowed) return;
    requestSquareLiveVerify({ reason: 'shadow-page-load' }).catch(() => null);
    // The five-minute backup belongs to THE-DESKTOP(Editor), with the PWA desktop
    // standing in only while the editor is silent (owner spec Jan 2 2027).
    return startSquareIdleVerify(currentUser?.id || null);
  }, [allowed, currentUser?.id]);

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

  // SAME WRAPPER AS THE LIVE PAGE (owner report Dec 30 2026: "several elements are
  // being stretched full page width"). The live Square Balances page seats the view
  // in a centred, max-w-7xl, padded, scrolling column under a title row. The first
  // shadow build skipped that column and handed the view the whole window, so the
  // transfers bar, the three summary tiles and the uncollected-by-driver block ran
  // edge to edge. This copies the live page's container, title row and refund badge
  // class for class, so the two pages lay out identically and promotion is a swap.
  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto mx-auto w-full px-4 py-4 max-w-7xl">
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-3 py-2">
          <span className="text-[10px] font-bold uppercase tracking-wider rounded bg-amber-500 text-white px-1.5 py-0.5">Shadow</span>
          <span className="text-xs text-amber-900 dark:text-amber-200">
            Shadow copy of the Square Balances layout. Nothing here publishes to the live page.
          </span>
        </div>
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Square Balances</h1>
          </div>
          <div className="ml-auto shrink-0 flex justify-end self-start [&>*]:!mx-0 [&>*]:!my-0">
            <DispatcherRefundBanner
              inline
              compact={isMobile || Number(screenWidth) < 700}
              currentUser={currentUser}
              isDispatcher={userHasRole(currentUser, "dispatcher")}
              isAdmin={userHasRole(currentUser, "admin")} />
          </div>
        </div>
        <SquareBalancesView currentUser={currentUser} visibleLocationIds={null} shadowMode />
        {/* Square's own card lines, saved per card (owner Jan 2 2027). */}
        <SquareCardActivitySnapshot />
      </div>
    </div>);
}
