import React from 'react';
import { Button } from '@/components/ui/button';
import { WEB_VERSION, BAKED_APK_DIGIT, formatVersionDigits } from '@/version';

// OWNER REQUEST (Nov 28 2026): the loading screen shows the build it is running,
// right under "Loading RxDeliver....", so a stale bundle is visible before the app
// even opens. Same label format as the rest of the app (v2.[apk].[web]).
const LOADING_BUILD_LABEL = formatVersionDigits(BAKED_APK_DIGIT, WEB_VERSION);

export default function AppLoadingScreen({ showRetryHint, onRetry }) {
  return (
    <div className="h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-800">
      <div className="text-center px-6">
        <div className="animate-spin w-12 h-12 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-4"></div>
        <p className="text-slate-600 dark:text-slate-400 text-lg font-medium">Loading RxDeliver....</p>
        <p className="mt-1 text-xs font-mono text-slate-400 dark:text-slate-500">{LOADING_BUILD_LABEL}</p>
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