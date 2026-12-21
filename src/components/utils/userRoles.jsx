/**
 * User Role Utilities
 * 
 * IMPORTANT: These utilities check app_roles (plural) from AppUser entity ONLY.
 * The platform User.role (App Owner check) should ONLY be used in isAppOwner() function.
 */

/**
 * Check if user has a specific role in their app_roles array
 * CRITICAL: Only checks app_roles array from AppUser entity
 */
/**
 * WHO MAY SET isNextDelivery (owner rule, Nov 23 2026):
 * "The isNextDelivery flags should only be getting set via the driver's devices
 * or an admin device. Never a dispatcher's device. Unless it's setting it via
 * the creating default pickups when the driver's route is empty."
 *
 * Dispatcher (store) dashboards were restoring the flag over and over, which is
 * what the hourly digests kept reporting as next-stop churn. They may still
 * CLEAR a flag and read it; they may never SET it, except through the default
 * pickup creation when the driver has no route yet.
 */
export const canSetNextDeliveryFlag = (user, { allowDefaultPickup = false } = {}) => {
  if (allowDefaultPickup) return true;
  return userHasRole(user, 'driver') || userHasRole(user, 'admin');
};

export const userHasRole = (user, role) => {
  if (!user || !role) return false;
  // STRICTLY check the app_roles array only - no fallback to User.role
  return Array.isArray(user.app_roles) && user.app_roles.includes(role);
};

/**
 * Stop-card access parity (owner directive Dec 15 2026): "store owners should
 * have the same stop card access as dispatchers not drivers or Admins." A store
 * owner runs the same store-scoped dashboard as a dispatcher, so every stop-card
 * gate that used to test the dispatcher role now tests this: dispatcher OR
 * store_owner. It never grants driver-only or admin-only behaviour, because a
 * store owner holds neither role.
 */
export const isDispatcherLike = (user) => {
  if (!user) return false;
  // An account carrying the app admin role keeps its admin behaviour, so the
  // app owner's own dashboard (admin + driver + store_owner during testing) is
  // untouched. The owner-TEST login (wizardworxx@gmail.com, app_roles
  // ['store_owner'] only) still counts, which is the account being tested here.
  if (userHasRole(user, 'admin')) return false;
  return userHasRole(user, 'dispatcher') || userHasRole(user, 'store_owner');
};


/**
 * Check if user can access imports (Admin Utilities)
 * This checks PLATFORM admin role (App Owner) via User.role
 */

/**
 * Check if user is an App Owner (Base44 platform admin)
 * This checks PLATFORM admin role via User.role
 */
/**
 * The ONE platform account that is the App Owner (owner decision Nov 5 2026).
 * The platform User table lists eight role === 'admin' accounts; the extras are
 * Base44 platform administrators kept from testing and hold ordinary
 * administrative access, never owner access. Mirrors
 * PINNED_OWNER_PLATFORM_USER_ID in base44/functions/resolveAppOwnerIds.
 */
export const APP_OWNER_PLATFORM_USER_ID = '68570f3cd01bfa2d2408a9d7';

/**
 * OWNER-TEST ACCOUNTS (owner directive Dec 14 2026): "I need to be able to test
 * the app owner with the preview path the same way I test the app owners account
 * on the preview path. This means that wizardworxx@gmail.com is considered an
 * appowner account too."
 *
 * So the app-owner designation is no longer one id: it is the pinned platform
 * account PLUS these identities. Keep the list in one place and have the preview
 * gates (ownerPreviewHop, AppLoadingScreen, UserContext, previewEmbedUrl) read it
 * from here, so adding an owner-test login never again needs four separate edits.
 * An entry here only grants OWNER-LEVEL UI and the preview path; it does NOT
 * exempt the account from store scoping (that stays pinned-only, see
 * isPinnedAppOwnerViewer in portalWatchers.js) and it grants no data visibility
 * beyond what the account's own roles and store_ids already give it.
 */
export const APP_OWNER_EMAILS = [
  'tauberr1328@gmail.com',   // Robert, the pinned app owner
  'the.wizard@live.ca',      // second owner login
  'wizardworxx@gmail.com',   // owner-test account (AppUser "Store Owners")
];
/** Platform user ids that carry the app-owner designation besides the pinned id. */
export const APP_OWNER_PLATFORM_USER_IDS = [
  '6858c6e23c5db36f32c5f278', // wizardworxx@gmail.com
];

/**
 * Check if user is the App Owner.
 * Requires BOTH platform admin role and the pinned owner account id, so a
 * platform administrator who is not the owner no longer gets owner-only UI.
 */
/**
 * STORE-ACCOUNT TOOL RESTRICTION (owner directive Dec 20 2026): "Also the Store
 * owners should not have access to the Manual Route Optimization FAB too. ...
 * Nor should they have access to the Repolyline panel and FAB."
 *
 * A store account gets the store dashboard, its stops, the map and the map-view
 * cycle, but it must not be able to rewrite a driver's route: no manual route
 * optimization FAB, and no completed-route polyline panel with its Refresh
 * polylines button.
 *
 * The pinned App Owner is EXEMPT even though his account carries the store_owner
 * role on every store for testing (owner directive Dec 14 2026): he is the owner,
 * not a store account. The owner-test "Store Owner" login is deliberately NOT
 * exempt - that is the account used to prove a real store login has no route
 * tools - so this exempts the pinned id only, never APP_OWNER_PLATFORM_USER_IDS.
 */
export const isStoreAccountViewer = (user) => {
  if (!user) return false;
  const roles = Array.isArray(user.app_roles) ? user.app_roles : [];
  if (!roles.includes('store_owner')) return false;
  const ids = [user.id, user.user_id].filter(Boolean).map(String);
  return !ids.includes(APP_OWNER_PLATFORM_USER_ID);
};

export const isAppOwner = (user) => {
  if (!user) return false;
  if (user.role !== 'admin') return false;
  const id = user.id || user.user_id || null;
  const email = String(user.email || '').toLowerCase();
  if (email && APP_OWNER_EMAILS.includes(email)) return true;
  if (!id) return false;
  if (id === APP_OWNER_PLATFORM_USER_ID) return true;
  return APP_OWNER_PLATFORM_USER_IDS.includes(id);
};

/**
 * TESTING USERS — accounts that run OWNER-ONLY features while they are being
 * tested in the field (owner request Nov 14 2026: "add Sharuk to the testing
 * list of users").
 *
 * This is the single list to edit when another person joins a test. Entries are
 * matched against BOTH ids a user object can carry — the platform auth id
 * (`user.id`, which equals AppUser.user_id) and the AppUser record id
 * (`user.user_id`, which equals AppUser.id) — because a Delivery/AppUser id and
 * an auth id are two different things in this app. Emails are matched too, in
 * lowercase, for accounts whose id changes on re-invite.
 *
 * The App Owner is ALWAYS a testing user (see isTestingUser) — nothing to add.
 */
export const TESTING_USER_IDS = [
  '696825d8ffeeeb3965f2db70', // Sharuk — auth id (AppUser.user_id), driver, added Nov 14 2026
  '6968265f58e58d9cee41e741', // Sharuk — AppUser record id
];
export const TESTING_USER_EMAILS = [];

/**
 * PATIENT RECORD EDITING (owner directive Dec 15 2026): "only the Dispatchers and
 * App Owner should have access to edit patient records."
 *
 * Exactly that set: the dispatcher role, plus the app owner (who holds the admin
 * role and is the pinned account). A driver never edits a patient file, and an
 * admin or store owner who is not the app owner no longer does either. Creating a
 * patient is NOT covered here — a driver still adds a new patient while building
 * a delivery from a scanned Rx — so this gates only the edit paths: the Patients
 * page Edit button, the stop card's Edit Patient item and the form openers behind
 * them.
 */
export const canEditPatientRecords = (user) => {
  if (!user) return false;
  return isAppOwner(user) || userHasRole(user, 'dispatcher');
};

/**
 * RESTRICTED SIDEBAR — accounts whose sidebar is trimmed by owner directive.
 *
 * Riyaz J, the company owner of RGistics, carries app_roles ['admin', 'driver'],
 * so every admin and driver gate in the app opens for him. The owner has decided
 * what his sidebar may contain (Dec 15 2026):
 *   "need to fix it so that Riyaz does not see the Square Card Balances link or
 *    page", then "Actually Riyaz Should not see any of the Square links or pages",
 *   then "Also remove all of the Admin section for Riyaz ... Then also hide
 *    Driver Activity & Scheduling for Riyaz."
 * So this one list closes: the whole Square area, the Admin section, Driver
 * Activity and Scheduling. The exclusion is by account, never by role.
 *
 * Matched against BOTH ids a user object can carry (the platform auth id and the
 * AppUser record id), like TESTING_USER_IDS, plus email for a re-invited account.
 * Admin Metrics is NOT in the list: the owner moved it out of the Admin section
 * into its own row between Drivers and Driver Activity, so it is no longer part
 * of the section that was closed.
 */
export const SIDEBAR_RESTRICTED_IDS = [
  '696864d0272bdb66d4914833', // Riyaz J — auth id (AppUser.user_id)
  '68dfe4315da920d393ee7cda', // Riyaz J — AppUser record id
];
export const SIDEBAR_RESTRICTED_EMAILS = [];

/** True when this account's sidebar is trimmed by the list above. */
export const isSidebarRestricted = (user) => {
  if (!user) return false;
  const ids = [user.id, user.user_id, user.auth_user_id].filter(Boolean).map(String);
  if (ids.some((id) => SIDEBAR_RESTRICTED_IDS.includes(id))) return true;
  const email = String(user.email || '').toLowerCase();
  return !!email && SIDEBAR_RESTRICTED_EMAILS.includes(email);
};

/** The Square area follows the same account list (kept as its own name because
 *  Square also has page-level gates: SquareAccessGate reads this). */
export const SQUARE_BLOCKED_IDS = SIDEBAR_RESTRICTED_IDS;
export const SQUARE_BLOCKED_EMAILS = SIDEBAR_RESTRICTED_EMAILS;
export const isSquareBlocked = isSidebarRestricted;
/** Older name kept so the existing call sites keep reading correctly. */
export const isSquareBalancesBlocked = isSidebarRestricted;

/**
 * STORES PAGE — driver-level access (owner directive Dec 15 2026): "Riyaz should
 * have the same access to the Stores page as drivers do."
 *
 * Riyaz carries app_roles ['admin', 'driver'], so the Stores page and its store
 * cards opened every admin branch for him: Add Store, edit and delete, store
 * hours and slot editing, and the inactive stores an admin still sees. For that
 * page only his roles are narrowed to driver, which renders exactly the driver
 * view. Same account list as the trimmed sidebar, given its own name so the
 * intent reads at the call site.
 */
export const STORES_PAGE_DRIVER_LEVEL_IDS = SIDEBAR_RESTRICTED_IDS;
export const isDriverLevelStoresViewer = isSidebarRestricted;

/** True for the App Owner and for anyone on the testing list. */
export const isTestingUser = (user) => {
  if (!user) return false;
  if (isAppOwner(user)) return true;
  const ids = [user.id, user.user_id]
    .filter(Boolean)
    .map((v) => String(v));
  if (ids.some((id) => TESTING_USER_IDS.includes(id))) return true;
  const email = String(user.email || '').toLowerCase();
  return !!email && TESTING_USER_EMAILS.includes(email);
};

/**
 * Get all roles assigned to a user
 * Returns app_roles array from AppUser entity
 */
export const getUserRoles = (user) => {
  if (!user) return [];
  if (Array.isArray(user.app_roles)) {
    return user.app_roles;
  }
  return [];
};

/**
 * Get the primary/highest priority role for display
 * Priority: admin > dispatcher > driver
 * Uses app_roles array only
 */
export const getPrimaryRole = (user) => {
  if (!user) return '';
  
  const roles = getUserRoles(user);
  
  if (roles.includes('admin')) return 'admin';
  if (roles.includes('store_owner')) return 'store_owner';
  if (roles.includes('dispatcher')) return 'dispatcher';
  if (roles.includes('driver')) return 'driver';
  
  return '';
};

/**
 * Direct role checks using app_roles array
 */
export const isAdmin = (user) => userHasRole(user, 'admin');
export const isDriver = (user) => userHasRole(user, 'driver');
export const isDispatcher = (user) => userHasRole(user, 'dispatcher');
export const isStoreOwner = (user) => userHasRole(user, 'store_owner');

/**
 * Format roles for display
 * Uses app_roles array only
 */
export const formatRoles = (user) => {
  const roles = getUserRoles(user);
  if (roles.length === 0) return 'no role';
  if (roles.length === 1) return roles[0];
  return roles.join(', ');
};

/**
 * Determines if store badges should be shown for the current user.
 * Hides store badges for dispatchers who manage only one store.
 */
export const shouldShowStoreBadges = (user) => {
  if (!user) return true;
  if (userHasRole(user, 'dispatcher')) {
    const storeIds = user.store_ids || [];
    return storeIds.length !== 1;
  }
  return true;
};