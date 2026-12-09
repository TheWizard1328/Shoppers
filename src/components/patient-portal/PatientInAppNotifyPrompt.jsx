import React, { useState, useEffect } from 'react';
import { Bell, X, Sparkles } from 'lucide-react';
import { getPatientPushState } from './patientPushClient';
import { getInAppNotifications, setInAppNotifications, INAPP_PREF_EVENT } from './patientInAppNotifPref';

/**
 * Second banner, for the OTHER half of a patient's notifications (owner request
 * Dec 8 2026): "if the app loads and the app notifications are on but the
 * patient's notification preferences are off we need another notification to pop
 * up ... almost identical to the one we've got, with a different color other than
 * the orange, and this one turns on the notification preferences".
 *
 * Deliberately shown only when phone alerts are already on: if they are not, the
 * orange banner is the one to answer, and its button now turns on both halves, so
 * the patient never sees two "turn on notifications" banners at once.
 */
export default function PatientInAppNotifyPrompt({ patient }) {
  const [pushState, setPushState] = useState(null);
  const [inApp, setInApp] = useState(() => getInAppNotifications());
  const [dismissed, setDismissed] = useState(true);

  const dismissKey = patient?.id ? `rxdeliver_patient_inapp_prompt_dismissed_${patient.id}` : null;

  useEffect(() => {
    if (!dismissKey) return undefined;
    setDismissed(localStorage.getItem(dismissKey) === '1');
    let cancelled = false;
    getPatientPushState().then((s) => { if (!cancelled) setPushState(s); }).catch(() => {});
    return () => { cancelled = true; };
  }, [dismissKey]);

  // The header bell can turn this on at any moment, so follow the stored pref.
  useEffect(() => {
    const sync = () => setInApp(getInAppNotifications());
    window.addEventListener(INAPP_PREF_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(INAPP_PREF_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  if (dismissed || !pushState || pushState !== 'on' || inApp) return null;

  const handleEnable = () => {
    setInAppNotifications(true);
    setInApp(true);
  };

  const handleDismiss = () => {
    if (dismissKey) localStorage.setItem(dismissKey, '1');
    setDismissed(true);
  };

  return (
    <div className="mx-4 mt-3 rounded-xl border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 px-3 py-2 flex items-start gap-2">
      <Sparkles className="w-4 h-4 text-sky-600 dark:text-sky-400 mt-0.5 flex-shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-xs text-sky-800 dark:text-sky-200 leading-snug">
          Your phone alerts are on, but the in-app notification preferences are off. Turn them on to see
          delivery updates and pharmacy replies inside the portal.
        </p>
        <button
          onClick={handleEnable}
          className="mt-1.5 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-sky-600 text-white text-xs font-semibold"
        >
          <Bell className="w-3 h-3" />
          Turn on notifications
        </button>
      </div>
      <button onClick={handleDismiss} className="w-6 h-6 flex items-center justify-center flex-shrink-0" aria-label="Dismiss">
        <X className="w-3.5 h-3.5 text-sky-700 dark:text-sky-300" />
      </button>
    </div>
  );
}
