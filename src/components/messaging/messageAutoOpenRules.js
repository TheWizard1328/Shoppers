/**
 * Who may auto-open the in-app Messages panel at app load / refresh.
 *
 * OWNER DIRECTIVE (Dec 20 2026): "lets also stop the app from auto opening the in
 * app messaging if a user has unread 'App Issues' or 'System Message' at app
 * load/refresh. Only unread messages from Drivers, Admins, dispatchers, Store
 * Owners or unread group threads should auto load the in app messaging page/panel."
 *
 * Before this, the boot check only skipped System Updates. The App Issues
 * watchdog (sender_id 'app_issues') sends an in-app alert for every error or rate
 * limit, so a dispatcher device with one unread watchdog alert got the Messages
 * panel thrown open over whatever they were doing on every single refresh.
 *
 * Kept as a pure module so the rule can be tested without React or the SDK.
 */
import {
  SYSTEM_UPDATES_SENDER_ID,
  isAppUpdateBroadcast,
  isHiddenSystemBroadcastMessageForThisDevice,
} from './updateBroadcastConfig';

export const APP_ISSUES_SENDER_ID = 'app_issues';

/**
 * The roles whose unread DIRECT messages may auto-open the panel. App Owner is
 * carried by the admin role in practice; app_owner is listed because a few
 * accounts hold it on its own.
 */
export const AUTO_OPEN_SENDER_ROLES = [
  'driver',
  'admin',
  'dispatcher',
  'store_owner',
  'app_owner',
];

/** App-generated senders that must never auto-open the panel. */
export const isSyntheticSender = (msg) => {
  if (!msg) return true;
  if (msg.sender_id === SYSTEM_UPDATES_SENDER_ID) return true;
  if (msg.sender_id === APP_ISSUES_SENDER_ID) return true;
  if (isAppUpdateBroadcast(msg.content)) return true;
  if (isHiddenSystemBroadcastMessageForThisDevice(msg.id)) return true;
  return false;
};

/**
 * Sender ids allowed to auto-open the panel, taken from the loaded AppUser list.
 * Matched against every id shape a user record carries, because a Message
 * sender_id is the platform auth id (AppUser.user_id) while records are also
 * referenced by their own record id.
 */
export const buildAutoOpenSenderIds = (users) => {
  const ids = new Set();
  for (const u of users || []) {
    const roles = Array.isArray(u?.app_roles) ? u.app_roles : [];
    if (!roles.some((r) => AUTO_OPEN_SENDER_ROLES.includes(r))) continue;
    [u.id, u.user_id, u.auth_user_id]
      .filter(Boolean)
      .forEach((id) => ids.add(String(id)));
  }
  return ids;
};

/**
 * May this unread DIRECT message auto-open the panel at boot?
 *
 * `allowedSenderIds` comes from buildAutoOpenSenderIds. When it is empty the
 * AppUser list has not loaded yet, so the caller should wait rather than guess;
 * returning false there keeps the panel closed instead of opening it for an
 * unclassified sender.
 */
export const shouldAutoOpenForMessage = (msg, allowedSenderIds) => {
  if (!msg) return false;
  if (isSyntheticSender(msg)) return false;
  const allowed = allowedSenderIds instanceof Set ? allowedSenderIds : new Set(allowedSenderIds || []);
  if (!allowed.size) return false;
  return allowed.has(String(msg.sender_id));
};
