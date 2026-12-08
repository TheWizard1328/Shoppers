import React, { useEffect, useState } from "react";
import SquareBalancesView from "@/components/square/SquareBalancesView";
import DispatcherRefundBanner from "@/components/dashboard/DispatcherRefundBanner";
import { useUser } from "@/components/utils/UserContext";
import { userHasRole, isAppOwner } from "@/components/utils/userRoles";
import { base44 } from "@/api/base44Client";
import { buildStoreToLocMap } from "@/components/square/useSquareBalancesSummary";
import { edmontonWallString } from "@/components/utils/albertaTime";

/**
 * Square Balances page.
 *
 * Access: admins and the App Owner see every card. Drivers see the cards for the
 * stores on their route for the current date (fallback: their assigned stores)
 * PLUS every other store card that still carries an uncollected COD in their own
 * name (owner request Dec 7 2026) — money they still have to answer for must be
 * visible even when that store is not on today's route. Dispatchers never reach
 * this page from the sidebar — their badge is read-only — but a direct URL shows
 * the card(s) for their store(s).
 */
export default function SquareBalances() {
  const { currentUser } = useUser();
  // null = all cards, array = subset, undefined = still resolving
  const [visibleLocationIds, setVisibleLocationIds] = useState(undefined);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!currentUser) return;
      const isAdmin = userHasRole(currentUser, "admin") || isAppOwner(currentUser);
      if (isAdmin) {
        if (!cancelled) setVisibleLocationIds(null);
        return;
      }
      // Driver (or dispatcher via direct URL): cards for their stores.
      const today = edmontonWallString(new Date()).slice(0, 10);
      let storeIds = [];
      if (userHasRole(currentUser, "driver")) {
        const rows = await base44.entities.Delivery.filter({
          driver_id: currentUser.id,
          delivery_date: today
        }).catch(() => []);
        storeIds = [...new Set(
          (rows || []).
          filter((d) => d?.status !== "cancelled" && d?.store_id).
          map((d) => String(d.store_id))
        )];
      }
      if (!storeIds.length) {
        storeIds = (currentUser?.store_ids || []).map(String).filter(Boolean);
      }
      // OWNER REQUEST (Dec 7 2026): "i need all card to be shown for a driver if
      // their name appears on any uncollected COD's on other store cards." A COD
      // is UNCOLLECTED while no Debit/Credit tender and no card stamp proves the
      // money reached a card, and while it is not refunded — exactly the rows the
      // Uncollected sections list (pending, in transit, failed, and cash still
      // awaiting its deposit). Any store holding one in this driver's name gets
      // its card added, whether or not the store is on today's route.
      if (userHasRole(currentUser, "driver")) {
        const floor = edmontonWallString(new Date(Date.now() - 120 * 86400000)).slice(0, 10);
        const mine = await base44.entities.Delivery.filter({
          driver_id: currentUser.id,
          delivery_date: { $gte: floor }
        }).catch(() => []);
        for (const d of mine || []) {
          const cents = Math.round(Number(d?.cod_total_amount_required || 0) * 100);
          if (!(cents > 0) || !d?.store_id) continue;
          const st = String(d?.status || "").toLowerCase();
          if (st === "cancelled" || st === "returned") continue;
          if (d?.cod_refunded_at) continue;
          const pays = Array.isArray(d?.cod_payments) ? d.cod_payments : [];
          const onCard =
            !!d?.cod_card_spend_at ||
            pays.some((pp) => ["debit", "credit"].includes(String(pp?.type || "").toLowerCase()) && Number(pp?.amount) > 0);
          if (onCard) continue;
          storeIds.push(String(d.store_id));
        }
      }
      storeIds = [...new Set(storeIds.map(String).filter(Boolean))];
      const storeToLoc = await buildStoreToLocMap().catch(() => new Map());
      const locIds = [...new Set(
        storeIds.map((sid) => storeToLoc.get(String(sid))).filter(Boolean)
      )];
      if (!cancelled) setVisibleLocationIds(locIds);
    })();
    return () => {cancelled = true;};
  }, [currentUser]);

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto mx-auto w-full px-4 py-4 max-w-7xl">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Square Balances</h1>
            {currentUser && isAppOwner(currentUser) &&
            <p className="text-slate-500 dark:text-slate-400 mt-1">Card, loan and folder estimates — true-up from real Square numbers</p>
            }
            {/* OWNER RULE (Nov 29 2026): the refund warning lives only here, in
                the page header under the title — never floating over the phone's
                status bar / camera cutout. */}
            <DispatcherRefundBanner
              inline
              currentUser={currentUser}
              isDispatcher={userHasRole(currentUser, 'dispatcher')}
              isAdmin={userHasRole(currentUser, 'admin')} />
          </div>
        </div>
        {visibleLocationIds === undefined ?
        <div className="text-sm text-slate-500 dark:text-slate-400 p-4">Loading balances…</div> :
        <SquareBalancesView currentUser={currentUser} visibleLocationIds={visibleLocationIds} />}
      </div>
    </div>);

}