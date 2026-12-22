import { useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { base44 } from '@/api/base44Client';
import { getDeviceIdentifier } from '@/components/utils/userSettingsManager';

/**
 * AppIssueSupport — client side of the App Issue Monitor (Oct 11 2026).
 *
 * Two responsibilities, both headless (renders nothing):
 *
 * 1. Restart detection beacon: one RemoteLogEntry (event_type 'app_start')
 *    per authenticated page load. The scheduled appIssueMonitor backend
 *    function counts these per user to detect "frequent app restarts".
 *    Written directly (not via remoteLogger) so it is NOT gated by the
 *    RemoteLoggingSettings capture config — restart detection must work
 *    for every user, even when console capture is disabled. One tiny entity
 *    write per app open.
 *
 * 2. Push deep link: owner push notifications from "App Issues" carry
 *    ?app_issue_message=<id>. Handled on mount (killed-app taps open the
 *    PWA fresh at the URL) and on popstate (native push tap navigates via
 *    pushState + popstate while the app is warm). Validates the message
 *    belongs to the current user, then opens the App Issues conversation
 *    in the messaging panel (same UX as the driver-availability deep link).
 */

// Module-level: log at most once per page load, even if this component
// remounts (React StrictMode double-mount, layout re-renders, etc).
let startBeaconSent = false;

// Native bridge diagnostic — one RemoteLogEntry per launch, written only from
// a native app WebView. Capacitor reports a plugin that failed to register
// ("Unable to load plugin") to logcat only, so nothing reaches us; the JS side
// can still name the APK build that is actually installed, whether the bridge
// injected at all, and which plugins the native side registered. That is the
// difference between "wrong build installed" and "this build failed to load a
// plugin on this device", which have completely different fixes.
let nativeDiagSent = false;

async function writeNativeBridgeDiagnostic(userId, userName) {
  try {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    const isNative = typeof Capacitor?.isNativePlatform === 'function' && Capacitor.isNativePlatform();
    const inWebView = /;\s*wv\)/.test(ua);
    // A browser tab or PWA has no native plugin registry — nothing to report.
    if (!isNative && !inWebView) return;

    let info = {};
    try {
      const { App } = await import('@capacitor/app');
      info = (await App.getInfo()) || {};
    } catch (_) { /* @capacitor/app unavailable */ }

    const registry = (typeof window !== 'undefined' && window.Capacitor?.Plugins) || {};
    const plugins = Object.keys(registry);
    let geoRegistered = plugins.includes('BackgroundGeolocation');
    if (!geoRegistered) {
      try { geoRegistered = Capacitor.isPluginAvailable?.('BackgroundGeolocation') === true; } catch (_) { /* no-op */ }
    }
    const bridgeInjected = typeof window !== 'undefined' && typeof window.Capacitor !== 'undefined';
    const hasAndroidNative = typeof window !== 'undefined' && typeof window.AndroidNative !== 'undefined';

    const message = `[NATIVE_BRIDGE] pkg=${info.id || '?'} version=${info.version || '?'} build=${info.build || '?'} `
      + `platform=${Capacitor?.getPlatform?.() || '?'} native=${isNative ? 'yes' : 'no'} `
      + `bridge=${bridgeInjected ? 'injected' : 'MISSING'} plugins=${plugins.length ? plugins.join(',') : 'none'} `
      + `geolocation=${geoRegistered ? 'registered' : 'MISSING'} androidNative=${hasAndroidNative ? 'present' : 'absent'}`;

    base44.entities.RemoteLogEntry.create({
      level: (isNative && geoRegistered && bridgeInjected) ? 'info' : 'warn',
      message,
      timestamp: new Date().toISOString(),
      user_id: userId,
      user_name: userName,
      device_identifier: getDeviceIdentifier(),
      metadata: {
        source: 'native_bridge_diagnostic',
        host: (typeof window !== 'undefined' && window.location?.hostname) ? window.location.hostname : null,
        app_id: info.id || null,
        app_version: info.version || null,
        app_build: info.build || null,
        platform: Capacitor?.getPlatform?.() || null,
        is_native: isNative,
        bridge_injected: bridgeInjected,
        plugins,
        geolocation_registered: geoRegistered,
        user_agent: ua.slice(0, 180),
      },
    }).catch(() => {});
  } catch (_) { /* diagnostics must never break boot */ }
}

function cleanAppIssueParam() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('app_issue_message')) return;
    params.delete('app_issue_message');
    const qs = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash);
  } catch (_) { /* non-critical */ }
}

export default function AppIssueSupport({ currentUser }) {
  const userId = currentUser?.id;
  const userName = currentUser?.full_name || currentUser?.user_name || currentUser?.email || null;

  // (1) Restart-detection beacon — once per page load, fire-and-forget.
  useEffect(() => {
    if (startBeaconSent || !userId) return;
    startBeaconSent = true;
    base44.entities.RemoteLogEntry.create({
      level: 'info',
      message: '[DEVICE_HEALTH] app_start | App started',
      event_type: 'app_start',
      timestamp: new Date().toISOString(),
      user_id: userId,
      user_name: userName,
      device_identifier: getDeviceIdentifier(),
      metadata: { source: 'app_issue_monitor', host: (typeof window !== 'undefined' && window.location?.hostname) ? window.location.hostname : null },
    }).catch(() => {});

    if (!nativeDiagSent) {
      nativeDiagSent = true;
      writeNativeBridgeDiagnostic(userId, userName);
    }

    // ── MEMORY LINE (owner report Dec 22 2026) ────────────────────────────────
    // "have a look into the logs for my tablet on the pwa and the APK I tend to have
    // them running simultaneously they keep crashing all day today and I'm not sure
    // why." The crashes are Android killing the WebView RENDERER (58 lifetime
    // occurrences, "[NativeCrash] WebView renderer process gone", didCrash:false), so
    // there is no JS stack to read — memory pressure is the only candidate that fits a
    // tablet running two shells at once. Nothing logged heap use, so every report
    // ended in a guess. One line per launch records what the WebView had in use right
    // after boot, next to the device name and shell, so the next crash can be read
    // against real numbers instead of a hunch.
    try {
      const mem = typeof performance !== 'undefined' ? performance.memory : null;
      if (mem && mem.jsHeapSizeLimit) {
        const mb = (bytes) => Math.round((Number(bytes) || 0) / 1048576);
        console.warn(`[MEMORY] heap used=${mb(mem.usedJSHeapSize)}MB total=${mb(mem.totalJSHeapSize)}MB limit=${mb(mem.jsHeapSizeLimit)}MB (${Math.round((mem.usedJSHeapSize / mem.jsHeapSizeLimit) * 100)}% of limit) at boot`);
      }
    } catch (_) { /* diagnostics must never break boot */ }
  }, [userId, userName]);

  // (2) Push deep link → open the App Issues conversation.
  useEffect(() => {
    const handleDeepLink = () => {
      const params = new URLSearchParams(window.location.search);
      const msgId = params.get('app_issue_message');
      if (!msgId) return;
      cleanAppIssueParam();
      if (!userId) return;
      (async () => {
        try {
          const msg = await base44.entities.Message.get(msgId);
          if (msg && msg.receiver_id === userId) {
            window.dispatchEvent(new CustomEvent('openAppIssueConversation'));
          }
        } catch (_) { /* message may be gone — nothing to open */ }
      })();
    };
    handleDeepLink();
    // popstate: native push taps navigate via pushState + popstate while warm.
    window.addEventListener('popstate', handleDeepLink);
    return () => window.removeEventListener('popstate', handleDeepLink);
  }, [userId]);

  return null;
}
