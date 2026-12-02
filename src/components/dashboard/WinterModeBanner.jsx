/**
 * WinterModeBanner — dismissible banner shown while Winter Mode is on.
 *
 * Winter Mode (AppSettings → refresh_intervals.setting_value.winter_mode)
 * pads ETAs and widens the arrival / proximity-snap GPS-drift tolerances.
 * The banner makes that visible to drivers & admins so padded ETAs don't look
 * like a bug.
 *
 * OWNER REPORT Dec 1 2026: "it keeps reappearing every single time the app
 * restarts ... when the user clicks the x it should be gone for the rest of the
 * day. Also it should auto dismiss after ... 60 seconds. And let's make it a
 * little bit more visible ... and make sure it's got a decent dark mode layout."
 * Dismissal is now per EDMONTON DAY in localStorage (not per browser session, so
 * a cold app restart no longer resurrects it), an auto-dismiss timer hides it
 * after 60s and counts as the same dismissal, and the styling is a high-contrast
 * slate/blue card that reads clearly on both themes.
 */
import { memo, useEffect, useRef, useState } from 'react';
import { getWinterModeSettings } from '@/components/utils/winterModeSettings';
import { edmontonTodayKey } from '@/components/utils/albertaTime';

const DISMISS_PREFIX = 'rxdeliver_winter_banner_dismissed';
const AUTO_DISMISS_MS = 60000;

const dayKey = () => {
  try { return `${DISMISS_PREFIX}_${edmontonTodayKey()}`; } catch { return DISMISS_PREFIX; }
};

const readDismissedToday = () => {
  try { return localStorage.getItem(dayKey()) === 'true'; } catch { return false; }
};

function WinterModeBanner({ fluid = false }) {
  const [winter, setWinter] = useState(null);
  const [dismissed, setDismissed] = useState(readDismissedToday);
  const timerRef = useRef(null);

  useEffect(() => {
    let alive = true;
    const load = () => getWinterModeSettings({ force: false }).then((w) => { if (alive) setWinter(w); }).catch(() => {});
    load();
    const onSettings = () => getWinterModeSettings({ force: true }).then((w) => { if (alive) setWinter(w); }).catch(() => {});
    window.addEventListener('appSettingsUpdated', onSettings);
    return () => { alive = false; window.removeEventListener('appSettingsUpdated', onSettings); };
  }, []);

  const dismiss = () => {
    try { localStorage.setItem(dayKey(), 'true'); } catch { /* best-effort */ }
    setDismissed(true);
  };

  // Auto-dismiss: 60s after the banner is actually on screen, once per day.
  useEffect(() => {
    if (!winter?.enabled || dismissed) return undefined;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(dismiss, AUTO_DISMISS_MS);
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, [winter?.enabled, dismissed]);

  if (!winter?.enabled || dismissed) return null;

  const padPct = Math.round((winter.eta_factor - 1) * 100);

  return (
    <div
      data-testid="winter-mode-banner"
      className="mx-auto flex items-center gap-2.5 rounded-xl border-2 border-sky-400/80 bg-gradient-to-r from-sky-100 via-blue-100 to-sky-100 px-3.5 py-2 text-[13px] text-slate-900 shadow-md shadow-sky-900/10 ring-1 ring-sky-300/60 dark:border-sky-500/70 dark:from-slate-800 dark:via-slate-800 dark:to-slate-900 dark:text-sky-50 dark:shadow-black/40 dark:ring-sky-500/30"
      style={{ width: fluid ? '100%' : 'min(95vw, 370px)' }}
      role="status"
    >
      <span aria-hidden className="text-base leading-none">❄️</span>
      <span className="flex-1 leading-snug">
        <span className="font-bold uppercase tracking-wide text-sky-900 dark:text-sky-200">Winter mode active</span>
        <span className="block text-[12px] font-medium text-slate-700 dark:text-slate-200">
          Next-stop ETA padded {padPct}% &amp; arrival radius {winter.arrival_radius_m}m for GPS drift
        </span>
      </span>
      <button
        type="button"
        aria-label="Dismiss winter mode banner"
        className="ml-1 shrink-0 rounded-md px-1.5 py-0.5 text-sm font-bold text-sky-700 hover:bg-sky-200/70 hover:text-sky-900 dark:text-sky-300 dark:hover:bg-slate-700 dark:hover:text-white"
        onClick={dismiss}
      >
        ✕
      </button>
    </div>
  );
}

export default memo(WinterModeBanner);
