import React, { useState, useEffect } from 'react';
import { Bell, Loader2, X, Share } from 'lucide-react';
import { isIosDevice, isStandalonePwa } from './patientPushClient';
import { INAPP_PREF_EVENT } from './patientInAppNotifPref';
import {
  readNotificationSetup,
  turnOnAllPatientNotifications,
  PUSH_STATE_EVENT,
} from './patientNotificationActions';

/**
 * The patient's single notification banner (owner request Dec 8 2026):
 * "instead of two separate banners we have just one Banner pointing to the
 * notification button telling the user to tap the button to turn on
 * notifications".
 *
 * It covers both halves of the setup — phone/app notifications and the in-app
 * preference — and its button does exactly what the header bell's first tap does,
 * because both go through patientNotificationActions.
 *
 * Why it used to go missing (owner report, same day: bell orange, no banner): the
 * old banner stored its dismissal in localStorage for good, so once dismissed it
 * never came back even with notifications still off. Dismissal is now per session.
 */
export default function PatientNotifyPrompt({ patient }) {
  const [pushState, setPushState] = useState(null);
  const [inApp, setInApp] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [snoozed, setSnoozed] = useState(false);

  const snoozeKey = patient?.id ? `rxdeliver_patient_push_snoozed_${patient.id}` : null;

  useEffect(() => {
    if (!snoozeKey) return undefined;
    try { setSnoozed(sessionStorage.getItem(snoozeKey) === '1'); } catch { /* private mode */ }
    return undefined;
  }, [snoozeKey]);

  useEffect(() => {
    let cancelled = false;
    const read = () => {
      readNotificationSetup()
        .then((s) => {
          if (cancelled) return;
          setPushState(s.pushState);
          setInApp(s.inApp);
          // Nothing to ask for: drop any stale failure text.
          if (s.allOn) setFailure('');
        })
        .catch(() => {});
    };
    read();
    window.addEventListener(PUSH_STATE_EVENT, read);
    window.addEventListener(INAPP_PREF_EVENT, read);
    window.addEventListener('storage', read);
    document.addEventListener('visibilitychange', read);
    return () => {
      cancelled = true;
      window.removeEventListener(PUSH_STATE_EVENT, read);
      window.removeEventListener(INAPP_PREF_EVENT, read);
      window.removeEventListener('storage', read);
      document.removeEventListener('visibilitychange', read);
    };
  }, [patient?.id]);

  const iosNeedsInstall = pushState === 'needs-install' || (pushState !== 'on' && isIosDevice() && !isStandalonePwa());

  if (!pushState || snoozed) return null;
  if (pushState === 'on' && inApp) return null;
  if (pushState === 'unsupported') return null;

  const pushOff = pushState !== 'on';
  // Orange while the phone alerts are off (the bigger problem), blue when only the
  // in-app preference is off — the colour distinction the owner asked for, now
  // carried by one banner instead of two.
  const tone = pushOff ? 'amber' : 'sky';
  const wrapClass = pushOff
    ? 'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40'
    : 'border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40';
  const iconClass = pushOff ? 'text-amber-600 dark:text-amber-400' : 'text-sky-600 dark:text-sky-400';
  const textClass = pushOff ? 'text-amber-800 dark:text-amber-200' : 'text-sky-800 dark:text-sky-200';
  const btnClass = pushOff ? 'bg-amber-600' : 'bg-sky-600';
  const xClass = pushOff ? 'text-amber-700 dark:text-amber-300' : 'text-sky-700 dark:text-sky-300';

  const handleEnable = async () => {
    setBusy(true);
    setFailure('');
    const res = await turnOnAllPatientNotifications(patient);
    setBusy(false);
    if (res.ok) {
      setPushState('on');
      setInApp(true);
      return;
    }
    if (res.reason === 'permission' || res.reason === 'needs_install' || res.reason === 'ios_unsupported_browser') {
      const next = await readNotificationSetup().catch(() => null);
      if (next) { setPushState(next.pushState); setInApp(next.inApp); }
      return;
    }
    setFailure(
      res.reason === 'no_token'
        ? 'This device could not get a notification token. Tap the bell at the top right instead, or reopen the app and try again.'
        : `Could not turn notifications on${res.reason ? ` (${res.reason})` : ''}. Tap the bell at the top right, or tap here to try again.`
    );
  };

  const handleDismiss = () => {
    // Session only: a dismissed banner returns on the next launch while anything
    // is still off, which is the bug that made this banner disappear for good.
    if (snoozeKey) { try { sessionStorage.setItem(snoozeKey, '1'); } catch { /* private mode */ } }
    setSnoozed(true);
  };

  return (
    <div className={`mx-4 mt-3 rounded-xl border ${wrapClass} px-3 py-2 flex items-start gap-2`}>
      <Bell className={`w-4 h-4 ${iconClass} mt-0.5 flex-shrink-0`} />
      <div className="min-w-0 flex-1">
        {iosNeedsInstall ? (
          <p className={`text-xs ${textClass} leading-snug`}>
            <span className="font-semibold">Add this page to your Home Screen</span> to get delivery and message
            alerts on iPhone. Tap <Share className="inline w-3 h-3 -mt-0.5" /> Share, then “Add to Home Screen”.
          </p>
        ) : (
          <p className={`text-xs ${textClass} leading-snug`}>
            {pushState === 'blocked'
              ? 'Notifications are blocked for this site. Allow them in your browser settings, then tap the bell at the top right.'
              : pushOff && !inApp
                ? 'Notifications are off. Turn them on to hear about your delivery and get pharmacy replies, or tap the bell at the top right.'
                : pushOff
                  ? 'Phone alerts are off. Turn them on to hear about your delivery, or tap the bell at the top right.'
                  : 'Your phone alerts are on, but the in-app notifications are off. Turn them on to see updates inside the portal, or tap the bell at the top right.'}
          </p>
        )}
        {failure && (
          <p className="mt-1 text-[11px] leading-snug text-red-700 dark:text-red-300">{failure}</p>
        )}
        {!iosNeedsInstall && pushState !== 'blocked' && (
          <button
            onClick={handleEnable}
            disabled={busy}
            className={`mt-1.5 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg ${btnClass} text-white text-xs font-semibold disabled:opacity-60`}
          >
            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Bell className="w-3 h-3" />}
            Turn on notifications
          </button>
        )}
      </div>
      <button onClick={handleDismiss} className="w-6 h-6 flex items-center justify-center flex-shrink-0" aria-label="Dismiss">
        <X className={`w-3.5 h-3.5 ${xClass}`} />
      </button>
    </div>
  );
}
