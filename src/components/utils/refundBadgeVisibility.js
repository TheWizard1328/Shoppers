/**
 * Who may see the red "Refund requested" badge (DispatcherRefundBanner).
 *
 * OWNER RULE (Dec 19 2026): "Riyaz should not be seeing the Refund requested
 * badges." Riyaz holds app_roles ['admin','driver'] with no store assignment, and
 * the badge used to let ANY app admin through (a w369 decision made so the App
 * Owner's own ['admin','driver'] account would stop being hidden by the driver
 * gate). That also handed every store's refund requests to an app admin who is
 * not the owner. The gate is now:
 *
 *   • the App Owner (platform admin AND the pinned owner account) sees every store;
 *   • a store-bound account (dispatcher or store owner) sees only its own stores;
 *   • an app admin who is neither the App Owner nor store-bound sees nothing;
 *   • a driver account never sees it, matching the Nov 29 2026 rule.
 *
 * Pure on purpose: the caller resolves the owner flags and roles, so the decision
 * can be tested without React or the Base44 SDK. The three inputs must come from
 * isAppOwner(), isPinnedAppOwnerViewer() and the AppUser record.
 *
 * @param {{isOwner?: boolean, isPinnedOwner?: boolean, roles?: string[], storeIds?: string[]}} viewer
 * @returns {{allowed: boolean, seesEveryStore: boolean, storeIds: string[]|null}}
 *   storeIds is null when the viewer sees every store, otherwise the list the
 *   banner filters deliveries by (an empty list matches no store).
 */
export function refundBadgeScope({ isOwner, isPinnedOwner, roles, storeIds } = {}) {
  const list = Array.isArray(roles) ? roles : [];
  const driver = list.includes('driver');
  const storeAccount = list.includes('dispatcher') || list.includes('store_owner');

  const allowed = Boolean(isOwner) || (!driver && storeAccount);
  const seesEveryStore = Boolean(isPinnedOwner);
  const scopedStoreIds = seesEveryStore
    ? null
    : (Array.isArray(storeIds) ? storeIds.map(String).filter(Boolean) : []);

  return { allowed, seesEveryStore, storeIds: scopedStoreIds };
}
