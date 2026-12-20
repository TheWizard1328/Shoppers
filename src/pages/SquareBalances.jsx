import React, { useEffect, useMemo, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isPinnedAppOwnerViewer } from "@/components/utils/portalWatchers";
import SquareBalancesView from "@/components/square/SquareBalancesView";
import DispatcherRefundBanner from "@/components/dashboard/DispatcherRefundBanner";
import { useUser } from "@/components/utils/UserContext";
import { userHasRole, isAppOwner, isSquareBalancesBlocked } from "@/components/utils/userRoles";
import { base44 } from "@/api/base44Client";
import { buildStoreToLocMap } from "@/components/square/useSquareBalancesSummary";
import { edmontonWallString } from "@/components/utils/albertaTime";
import { useDevice } from "@/components/utils/DeviceContext";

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
  const { screenWidth, isMobile } = useDevice();
  const { currentUser } = useUser();
  // null = all cards, array = subset, undefined = still resolving
  const [visibleLocationIds, setVisibleLocationIds] = useState(undefined);
  // OWNER REQUEST (Dec 14 2026): "The Card balances for the Store owners should
  // be the same as the dispatchers but based on the Store selection. The Store
  // Owner should also see an All Stores option if the Store owner has more then
  // 1 store, if only 1 store then disable the Store selection with the single
  // store selected." So a store owner gets a store picker above the cards:
  // All Stores when they hold more than one, a locked single store when they
  // hold exactly one. The pinned app owner is never store-scoped.
  const isStoreOwnerScope = !!currentUser &&
    userHasRole(currentUser, "store_owner") &&
    !isPinnedAppOwnerViewer(currentUser);
  const [ownerStores, setOwnerStores] = useState([]); // [{ id, name, locId }]
  const [selectedStoreId, setSelectedStoreId] = useState("all");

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
      // their name appears on any uncollected COD's on other store cards."
      // The Uncollected sections are the ACTIVE Square catalogue items (owner
      // architecture rule), so that is the only source allowed here: an active
      // item whose linked delivery belongs to this driver adds that store's card.
      // A delivery-side scan is wrong — it treats already-collected cash as
      // uncollected and showed Sharuk a Callingwood card that holds no COD of his.
      if (userHasRole(currentUser, "driver")) {
        const items = await base44.entities.SquareCatalogItems.filter({ status: "active" }, undefined, 500).catch(() => []);
        const delIds = [...new Set((items || []).map((it) => String(it?.delivery_id || "")).filter(Boolean))];
        const delById = new Map();
        for (let i = 0; i < delIds.length; i += 25) {
          const chunk = delIds.slice(i, i + 25);
          const found = await base44.entities.Delivery.filter({ id: { $in: chunk } }).catch(() => []);
          (found || []).forEach((d) => delById.set(String(d.id), d));
        }
        for (const it of items || []) {
          const d = delById.get(String(it?.delivery_id || ""));
          if (!d || String(d?.driver_id || "") !== String(currentUser.id)) continue;
          if (d?.cod_refunded_at) continue;
          const sid = String(d?.store_id || it?.store_id || "");
          if (sid) storeIds.push(sid);
        }
      }
      storeIds = [...new Set(storeIds.map(String).filter(Boolean))];
      const storeToLoc = await buildStoreToLocMap().catch(() => new Map());
      const locIds = [...new Set(
        storeIds.map((sid) => storeToLoc.get(String(sid))).filter(Boolean)
      )];
      if (isStoreOwnerScope) {
        const allStores = await base44.entities.Store.list().catch(() => []);
        const mine = (allStores || []).
        filter((st) => st && storeIds.includes(String(st.id))).
        sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity) ||
          String(a.name || "").localeCompare(String(b.name || "")));
        if (!cancelled) {
          setOwnerStores(mine.map((st) => ({
            id: String(st.id),
            name: st.name || "Store",
            locId: storeToLoc.get(String(st.id)) || null,
          })));
        }
      }
      if (!cancelled) setVisibleLocationIds(locIds);
    })();
    return () => {cancelled = true;};
  }, [currentUser, isStoreOwnerScope]);

  // The picker narrows what the view renders. All Stores = everything this
  // account can already see (their own stores), never another store's card.
  const scopedLocationIds = useMemo(() => {
    if (!isStoreOwnerScope) return visibleLocationIds;
    if (visibleLocationIds === undefined) return undefined;
    if (selectedStoreId === "all") return visibleLocationIds;
    const picked = ownerStores.find((st) => st.id === selectedStoreId);
    if (picked?.locId) return [picked.locId];
    return visibleLocationIds;
  }, [visibleLocationIds, isStoreOwnerScope, selectedStoreId, ownerStores]);

  // OWNER DIRECTIVE (Dec 15 2026): "need to fix it so that Riyaz does not see the
  // Square Card Balances link or page." The sidebar link and the mobile tab are
  // already closed for a blocked account; this refuses the page itself so a
  // bookmark or a typed URL cannot open the stores' card money either. Nothing is
  // fetched and no balance data is rendered.
  if (isSquareBalancesBlocked(currentUser)) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">Card balances aren't available on this account</h1>
          <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
            Square card, loan and folder balances are limited to the App Owner. Ask them if you need a card topped up.
          </p>
        </div>
      </div>);

  }

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto mx-auto w-full px-4 py-4 max-w-7xl">
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">Square Balances</h1>
            {/* OWNER REQUEST (Dec 19 2026): "make these 2 label rows tighter so that
                the buttons fill 2 rows next to these 2 label rows with no space
                between the 2 rows." The 'Card, loan and folder estimates' line moved
                into SquareBalancesView, where it now sits tight above the 'Estimates
                since true-up' line in one label column with the button block beside
                both. Same owner-only rule as before. */}
          </div>
          {/* OWNER RULE (Nov 29 2026): the refund warning lives only in the page
              header — never floating over the phone's status bar / camera cutout.
              OWNER REQUEST (Dec 19 2026): "move the Square Balances pages red refund
              badge to the top row far right aligned." It now sits on the title row,
              pushed to the far right, instead of under the subtitle.
              OWNER REQUEST (Dec 19 2026): "for narrow screened mobile devices we do
              not show the refund requested red badge." The mobile bottom-nav layout
              only keeps it on a wide phone / tablet; the red dollar bill on the
              Balances tab is the cue on a narrow phone instead. */}
          {/* OWNER REQUEST (Dec 19 2026): "on mobile give me the app owner the red
              refund badge on the top right corner for mobile on the balances page but
              just have it say 'n refund requested'". The badge is no longer hidden on
              a phone here — it keeps its top-right spot and swaps to the short pill
              (count only, no '· Click for more info') below 700px so it fits. Who
              sees it is still the banner's own rule: the App Owner and app admins,
              never a plain driver, and store accounts stay inside their own stores. */}
          <div className="ml-auto shrink-0 flex justify-end self-start [&>*]:!mx-0 [&>*]:!my-0">
            <DispatcherRefundBanner
              inline
              /* OWNER CORRECTION (Dec 19 2026): "for the wider screened mobile
                 devices this refund badge is supposed to be to right corner and
                 just show n refund requested." The short pill is for every mobile
                 device, wide ones included - a wide phone was still printing the
                 '· Click for more info' tail in the corner. Desktop keeps the full
                 label because it has the room for it. */
              compact={isMobile || Number(screenWidth) < 700}
              currentUser={currentUser}
              isDispatcher={userHasRole(currentUser, 'dispatcher')}
              isAdmin={userHasRole(currentUser, 'admin')} />
          </div>
        </div>
        {isStoreOwnerScope && ownerStores.length > 0 &&
        <div className="flex items-center gap-2 mb-4">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Store</span>
          <Select
            value={ownerStores.length === 1 ? ownerStores[0].id : selectedStoreId}
            onValueChange={setSelectedStoreId}
            disabled={ownerStores.length === 1}>
            <SelectTrigger className="h-9 w-[220px]" aria-label="Store">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="z-[10003]">
              {ownerStores.length > 1 &&
              <SelectItem value="all">All Stores</SelectItem>
              }
              {ownerStores.map((st) =>
              <SelectItem key={st.id} value={st.id}>{st.name}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>
        }
        {scopedLocationIds === undefined ?
        <div className="text-sm text-slate-500 dark:text-slate-400 p-4">Loading balances…</div> :
        <SquareBalancesView currentUser={currentUser} visibleLocationIds={scopedLocationIds} />}
      </div>
    </div>);

}