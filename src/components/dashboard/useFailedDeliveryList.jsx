import { useEffect, useMemo, useState } from "react";
import { edmontonTodayKey } from "@/components/utils/albertaTime";
import { isAppOwner } from "@/components/utils/userRoles";
import { getRefundInputs } from "@/components/utils/refundBannerReads";
import { buildFailedDeliveryList } from "@/components/utils/failedDeliveryList";

// ── THE FAILED-DELIVERIES LIST, READY FOR THE DASHBOARD ─────────────────────
// OWNER SPEC (Dec 29 2026): the list is the last 7 days of failures with no
// matching retry and no matching return. ACCESS: "Just for drivers in me" - a
// driver sees only their own, the App Owner sees every driver; store accounts
// and dispatchers get nothing, so `allowed` is false for them and the badge
// never renders.
//
// The data comes from the shared refund reader (one cached read pair for the
// whole app, five-minute TTL, already used by the refund banner) instead of a
// new query per mounted copy: it already holds the 200 most recent failed
// deliveries, which comfortably covers a 7-day window.

export function failedListScope(currentUser) {
  const owner = isAppOwner(currentUser);
  const roles = Array.isArray(currentUser?.app_roles) ? currentUser.app_roles : [];
  const isDriver = roles.includes('driver') && !owner;
  return { allowed: owner || isDriver, seesAll: owner, driverId: isDriver ? String(currentUser?.id || '') : null };
}

export function useFailedDeliveryList(currentUser, { enabled = true } = {}) {
  const scope = useMemo(() => failedListScope(currentUser), [currentUser]);
  const [items, setItems] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled || !scope.allowed) { setItems([]); setLoaded(false); return; }
    let cancelled = false;
    (async () => {
      try {
        const { failed } = await getRefundInputs();
        if (cancelled) return;
        const list = buildFailedDeliveryList({
          deliveries: failed || [],
          todayKey: edmontonTodayKey(),
          driverId: scope.driverId
        });
        setItems(list);
        setLoaded(true);
      } catch {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [enabled, scope.allowed, scope.driverId, nonce]);

  // A retry or return created from the panel changes the list immediately: the
  // caller bumps this after its write instead of waiting out the reader's TTL.
  const refresh = () => setNonce((n) => n + 1);

  return { items, count: items.length, loaded, scope, refresh };
}
