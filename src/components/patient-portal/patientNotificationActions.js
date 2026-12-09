import {
  getPatientPushState,
  enablePatientPush,
} from './patientPushClient';
import { getInAppNotifications, setInAppNotifications } from './patientInAppNotifPref';

/**
 * One place that turns a patient's notifications on, so the banner and the header
 * bell can never disagree (owner request Dec 8 2026: "instead of two separate
 * banners we have just one Banner pointing to the notification button telling the
 * user to tap the button to turn on notifications").
 *
 * Turning on is one decision: phone/app notifications AND the in-app preference.
 */
export const PUSH_STATE_EVENT = 'rx-patient-push-state';

export function notifyPushStateChanged() {
  try {
    window.dispatchEvent(new CustomEvent(PUSH_STATE_EVENT, {}));
  } catch { /* no window */ }
}

/** Current setup, as the banner and the bell both read it. */
export async function readNotificationSetup() {
  let pushState = null;
  try {
    pushState = await getPatientPushState();
  } catch {
    pushState = 'unsupported';
  }
  const inApp = getInAppNotifications();
  return { pushState, inApp, allOn: pushState === 'on' && inApp };
}

/**
 * Turn on everything, retrying the native token once: on the tablet the first
 * attempt reported a failure while the bell's own tap worked, so give the token a
 * second chance instead of sending the patient round the houses.
 */
export async function turnOnAllPatientNotifications(patient) {
  if (!patient?.id) return { ok: false, reason: 'no_patient' };

  let state = null;
  try {
    state = await getPatientPushState();
  } catch { state = null; }

  if (state !== 'on') {
    let res = { ok: false, reason: 'error' };
    try {
      res = await enablePatientPush(patient);
      if (!res.ok && res.reason === 'no_token') {
        res = await enablePatientPush(patient);
      }
    } catch (err) {
      res = { ok: false, reason: err?.message || 'error' };
    }
    if (!res.ok) {
      notifyPushStateChanged();
      return { ok: false, reason: res.reason || 'error' };
    }
    try { state = await getPatientPushState(); } catch { state = 'on'; }
  }

  setInAppNotifications(true);
  notifyPushStateChanged();
  return { ok: state === 'on', reason: state === 'on' ? null : 'unknown' };
}
