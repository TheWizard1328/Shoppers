// ─── In-app sign-in sheet (iOS) ─────────────────────────────────────────────
// OWNER REPORT (Dec 20 2026, screen recording): on the iPhone app, "Continue
// with Google" left the app for Chrome, signed in fine, and then "Return to
// RxDeliver App" bounced back to Google and ended on the login screen.
//
// WHY: Capacitor only keeps a navigation inside the WebView when the host is
// listed in capacitor.config.json `allowNavigation`. The sign-in starts on a
// same-origin path (Base44's broker, /api/apps/auth/login), so the app loads it
// in the WebView, but the broker 302s to accounts.google.com, which is NOT
// allow-listed — so iOS hands the whole flow to the system browser. From there
// the last hop (rxdeliver://auth) is a custom scheme requested by a web page,
// and Chrome on iPhone refuses to follow it, which is the bounce in the video.
//
// THE FIX is the standard iOS OAuth shape: open the sign-in in an in-app
// browser sheet (SFSafariViewController, via @capacitor/browser). Google
// accepts that context (real Safari engine, real cookies, no embedded-user-
// agent block), the user never leaves the app, and when the callback page
// navigates to rxdeliver://auth the sheet closes and the URL is handed to the
// app — which AuthContext already listens for. Android keeps its proven
// external-Chrome flow untouched: this is iOS only.
import { Capacitor } from '@capacitor/core';
import { appParams } from '@/lib/app-params';

export const shouldUseInAppAuthSheet = () => {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
  } catch {
    return false;
  }
};

/**
 * The exact URL @base44/sdk's auth.loginWithProvider() would navigate to. The
 * SDK builds it from the page origin (appBaseUrl is unset in base44Client), so
 * building it here the same way keeps the sheet and the web flow identical,
 * including on the preview host.
 */
export const buildProviderLoginUrl = (provider, fromUrl) => {
  const redirectUrl = new URL(fromUrl, window.location.origin).toString();
  const providerPath = provider === 'google' ? '' : `/${provider}`;
  const url = new URL(`/api/apps/auth${providerPath}/login`, window.location.origin);
  url.searchParams.set('app_id', appParams.appId);
  url.searchParams.set('from_url', redirectUrl);
  return url.toString();
};

/** Open the sign-in sheet. Rejects so callers can fall back to the web flow. */
export const openAuthSheet = async (provider, fromUrl) => {
  const { Browser } = await import('@capacitor/browser');
  await Browser.open({
    url: buildProviderLoginUrl(provider, fromUrl),
    presentationStyle: 'fullscreen'
  });
};

/** Close the sheet once the app has the token (the deep link also dismisses it). */
export const closeAuthSheet = async () => {
  try {
    const { Browser } = await import('@capacitor/browser');
    await Browser.close();
  } catch { /* no sheet open, or plugin missing */ }
};
