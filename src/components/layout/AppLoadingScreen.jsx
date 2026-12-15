import React from 'react';
import { Button } from '@/components/ui/button';
import { WEB_VERSION, BAKED_APK_DIGIT, formatVersionDigits } from '@/version';


// OWNER REQUEST (Nov 28 2026): the loading screen shows the build it is running,
// right under "Loading RxDeliver....", so a stale bundle is visible before the app
// even opens. Same label format as the rest of the app (v2.[apk].[web]).
const LOADING_BUILD_LABEL = formatVersionDigits(BAKED_APK_DIGIT, WEB_VERSION);

const PREVIEW_HOST = 'preview--rx-deliver-2408a9d6.base44.app';
// Kept local on purpose: importing ownerPreviewHop here would pull the Base44 SDK
// into the boot-critical loading screen, and a module cycle there can leave the
// spinner up forever. This screen must stay dependency-free.
// OWNER DIRECTIVE (Dec 14 2026): "I also need to make sure that my store owners
// test user has the same preview path privileges as the app owner." The store
// owner test account is AppUser 'Store Owners' (user_id 6858c6e23c5db36f32c5f278)
// whose login is wizardworxx@gmail.com, so it is treated exactly like the owner
// emails here: live-first boot, then the preview hop.
// Mirrors APP_OWNER_EMAILS in src/components/utils/userRoles.jsx (same three
// addresses, same order). It stays a literal here on purpose: importing that
// module pulls code this boot-critical screen must not depend on. If the
// owner-test list changes, change both; ownerPreviewHop's copy is the one that
// decides whether the hop actually runs.
const OWNER_EMAILS = new Set(['tauberr1328@gmail.com', 'the.wizard@live.ca', 'wizardworxx@gmail.com']);

// OWNER REQUEST (Dec 8 2026): the loading screen must say which path is loading,
// Live or Preview, so the live-first boot is visible while it happens (the shell
// opens the published address first, then the App Owner hops to preview). The
// host is the only truth here: the stored rxdeliver_env preference is not a boot
// input any more, so reading it would label a live load as preview.
function readCachedEmail() {
  try {
    for (const store of [window.sessionStorage, window.localStorage]) {
      for (const key of ['effectiveUserCache', 'rxdeliver_auth_boot_cache']) {
        const raw = store.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        const email = parsed?.user?.email || parsed?.email || parsed?.data?.email || parsed?.currentUser?.email;
        if (email) return String(email).toLowerCase();
      }
    }
  } catch { /* ignore */ }
  return '';
}

function resolveEnvBadge() {
  try {
    const host = window.location.hostname;
    const isPreview = host === PREVIEW_HOST;
    // Drivers never need this label; the owner always does, and anyone who is on
    // the preview host by mistake (the old saved-preference trap) should see it.
    if (!isPreview && !OWNER_EMAILS.has(readCachedEmail())) return null;
    return { isPreview, label: isPreview ? 'Preview' : 'Live' };
  } catch { return null; }
}

export default function AppLoadingScreen({ showRetryHint, onRetry }) {
  const envBadge = resolveEnvBadge();
  return (
    <div className="h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-800">
      <div className="text-center px-6">
        <div className="animate-spin w-12 h-12 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
        <p className="text-slate-600 dark:text-slate-400 text-lg font-medium">Loading RxDeliver....</p>
        <p className="mt-1 text-xs font-mono text-slate-400 dark:text-slate-500">{LOADING_BUILD_LABEL}</p>
        {envBadge && (
          <p className={`mt-2 inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide px-2.5 py-1 rounded-full ${
            envBadge.isPreview
              ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
              : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
          }`}>
            <span className={`w-1.5 h-1.5 rounded-full ${envBadge.isPreview ? 'bg-amber-500' : 'bg-emerald-500'}`} />
            {envBadge.label}
          </p>
        )}
        {showRetryHint && (
          <div className="mt-4 space-y-3">
            <p className="text-sm text-slate-500 dark:text-slate-400">If loading stays stuck, press F5 to retry.</p>
            <Button variant="outline" onClick={onRetry}>Retry now</Button>
          </div>
        )}
      </div>
    </div>
  );
}