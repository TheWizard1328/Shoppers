import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LogIn, Mail, Lock, Loader2, CheckCircle, HeartPulse, AlertTriangle, Eye, EyeOff } from "lucide-react";
import AuthLayout from "@/components/AuthLayout";
import { initEncryption } from "@/components/utils/idbCrypto";
import { PatientSessionManager } from '@/components/patient-portal/PatientSessionManager';
import GoogleIcon from "@/components/GoogleIcon";
import { isCapacitorNativeApp } from '@/components/utils/locationProviders/capacitorRuntime';
import { shouldUseInAppAuthSheet, openAuthSheet } from '@/components/utils/nativeOAuth';
import { shouldAutoFocus } from '@/components/utils/touchDevice';

// When running inside the native APK, OAuth must redirect back to the app.
//
// We tried two approaches that both failed at the platform level:
// 1. A verified Android App Link (https://rxdeliver.wizardworxx.com/oauth-callback) —
//    can't work because wizardworxx.com is Base44-hosted and its
//    assetlinks.json lists Base44's own web-app package, not ours.
// 2. Passing the custom scheme (rxdeliver://auth) directly as from_url to
//    base44.auth.loginWithProvider() — Base44's OAuth broker
//    (/api/apps/auth/login, hosted on this same domain) silently rejects
//    non-http(s) from_url values and falls back to "/", which is exactly
//    what we observed: login succeeds but lands on the dashboard inside
//    the external Chrome tab instead of returning to the app.
//
// The fix that works: send a NORMAL http(s) from_url that Base44's
// broker accepts (our own /native-oauth-callback page — no query params,
// since Base44's callback handler strips existing query params when it
// appends ?access_token=...), and have THAT page — running client-side in
// Chrome after the redirect completes — perform the hop to rxdeliver://auth
// itself. Chrome will honor navigation to a custom scheme from an ordinary
// page load; it's only Base44's own server-side redirect that was rejecting
// it. The "native" flag is encoded in the PATH, not as a query param, so it
// survives Base44's callback redirect intact. See OAuthCallback.jsx.
// OWNER FIX Oct 22 2026: Base44's auth broker now REJECTS from_url values
// pointing at backend function paths (/api/functions/* → 400 "Invalid
// from_url", verified by direct API probing; bare page paths still pass).
// The native OAuth bridge from_url moves back to the FRONTEND page
// /native-oauth-callback (App.jsx route, OAuthCallback.jsx): the page
// performs the final hop to rxdeliver://auth and already carries the
// app-params-stripped-token fallback (reads base44_access_token from
// localStorage when the URL was stripped before mount).
const OAUTH_REDIRECT = isCapacitorNativeApp() ? "/native-oauth-callback" : "/";

export default function Login() {
  // OWNER REQUEST (Nov 25 2026): a patient who fully closes and reopens the app
  // landed back here and had to tap "I'm a Patient" again, even though the portal
  // session was remembered. If this device holds a valid patient session and no
  // staff user is signed in, go straight into the portal. Staff devices keep the
  // normal login screen (Robert tests patient flows from his own phone).
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (!PatientSessionManager.isValid()) return;
      try {
        const me = await base44.auth.me();
        if (me) return; // a real account is signed in — not a patient-only device
      } catch { /* unauthenticated: patient device */ }
      if (!cancelled) {
        try { window.location.replace('/patient-portal'); } catch { /* ignore */ }
      }
    };
    run();
    return () => { cancelled = true; };
  }, []);

  const passwordInputRef = useRef(null);

  // ── CAPS-LOCK-SAFE SCANNER INPUT (owner report Oct 26 2026) ─────────────
  // The dispatcher login stickers are Code 128 (full ASCII: true mixed case,
  // e.g. ShopCW2024). Keyboard-wedge scanners type each barcode character as a
  // KEYSTROKE — and when the PC's Caps Lock is ON, the OS inverts every
  // letter (barcode 'h' -> 'H', barcode 'S' -> 's'), so scanned logins fail.
  // The barcode itself is fine: we undo the OS inversion in software by
  // flipping the case of any letter typed into these fields while Caps Lock
  // is active. Digits and symbols are unaffected by Caps Lock, and manual
  // typing with Caps Lock on is already indeterminate case (the password
  // field shows dots), so this is safe for both input paths. No sticker
  // reprints needed.
  const emailCapsPendingRef = useRef(0);
  const passwordCapsPendingRef = useRef(0);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  const invertLetters = (str) =>
    str.replace(/[a-zA-Z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

  const makeCapsSafeKeyHandler = (pendingRef, extra) => (e) => {
    if (e.getModifierState) {
      const caps = e.getModifierState('CapsLock');
      setCapsLockOn((prev) => (prev === caps ? prev : caps));
      // Only single printable characters count as one inserted letter.
      if (caps && e.key && e.key.length === 1) pendingRef.current += 1;
    }
    if (extra) extra(e);
  };

  const makeCapsSafeChangeHandler = (pendingRef, setValue) => (e) => {
    let v = e.target.value;
    if (pendingRef.current > 0 && v.length > 0) {
      const n = Math.min(pendingRef.current, v.length);
      v = v.slice(0, v.length - n) + invertLetters(v.slice(v.length - n));
      pendingRef.current = 0;
    }
    setValue(v);
  };

  // Scanner-friendly login (owner request Oct 23): keyboard-wedge barcode
  // scanners send Enter after each scan. When the email field receives Enter
  // while the password is still empty, jump to the password field instead of
  // submitting — scan username barcode, scan password barcode, logs in.
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      // Emails are case-insensitive / all-lowercase by convention — normalize
      // so a scanner or typist can never fail login on email case.
      const normalizedEmail = (email || '').trim().toLowerCase();
      await base44.auth.loginViaEmailPassword(normalizedEmail, password);
      // Initialize IDB encryption with the new auth token
      const token = localStorage.getItem('base44_access_token');
      if (token) {
        await initEncryption(token);
      }
      setSuccess(true);
      setTimeout(() => { window.location.href = "/"; }, 1500);
    } catch (err) {
      const msg = err.message || "";
      // Google/social OAuth accounts don't have a password — guide the user
      if (msg.toLowerCase().includes("password") || msg.toLowerCase().includes("invalid") || msg.toLowerCase().includes("incorrect")) {
        setError("Incorrect password. If you signed up with Google, please use the \"Continue with Google\" button above.");
      } else {
        setError(msg || "Invalid email or password");
      }
    } finally {
      setLoading(false);
    }
  };

  // iOS: sign in inside an in-app browser sheet so the whole round trip stays in
  // the app (owner report Dec 20 2026 — see nativeOAuth.jsx). Android and the
  // web keep the existing full-page flow, which is proven there.
  const startProviderLogin = (provider) => {
    if (shouldUseInAppAuthSheet()) {
      openAuthSheet(provider, OAUTH_REDIRECT).catch((e) => {
        console.warn('[Auth] In-app sign-in sheet failed, using the web flow:', e?.message || e);
        base44.auth.loginWithProvider(provider, OAUTH_REDIRECT);
      });
      return;
    }
    base44.auth.loginWithProvider(provider, OAUTH_REDIRECT);
  };
  const handleGoogle = () => startProviderLogin("google");
  const handleMicrosoft = () => startProviderLogin("microsoft");
  const handleFacebook = () => startProviderLogin("facebook");
  const handleApple = () => startProviderLogin("apple");

  // OWNER DECISION (Nov 15 2026): the "Don't have an account? Create one"
  // footer is gone. /register only works with an invite token, so that link
  // dead-ended for everyone else, and first-time sign-ins already work through
  // the OAuth buttons or email + password below.
  return (
    <AuthLayout
      icon={LogIn}
      title="Welcome back"
      subtitle="Log in to your RxDeliver account"
    >
      {/* Patient Portal entry — promoted to a full-width button ABOVE the
          OAuth options (owner request, Sep 28 2026). It used to be a small
          text link buried at the very bottom of the page and patients kept
          missing it. Button styling + placement makes it stand out on both
          web and the native APK. */}
      <Link to="/patient-login" className="block mb-5 no-underline">
        <Button
          type="button"
          variant="outline"
          className="w-full h-12 text-sm font-semibold border-primary/50 text-primary hover:bg-primary/10 hover:text-primary gap-2"
        >
          <HeartPulse className="w-5 h-5" />
          I'm a Patient — Open the Patient Portal
        </Button>
      </Link>

      {/* OAuth provider buttons — hidden inside Capacitor APK/IPA builds */}
      <div className="space-y-3 mb-6">
        <Button variant="outline" className="w-full h-12 text-sm font-medium" onClick={handleGoogle}>
          <GoogleIcon className="w-5 h-5 mr-2" />
          Continue with Google
        </Button>
        <Button variant="outline" className="w-full h-12 text-sm font-medium" onClick={handleMicrosoft}>
          <svg className="w-5 h-5 mr-2" viewBox="0 0 21 21" fill="none" xmlns="http://www.w3.org/2000/svg">
            <rect x="1" y="1" width="9" height="9" fill="#F35325"/>
            <rect x="11" y="1" width="9" height="9" fill="#81BC06"/>
            <rect x="1" y="11" width="9" height="9" fill="#05A6F0"/>
            <rect x="11" y="11" width="9" height="9" fill="#FFBA08"/>
          </svg>
          Continue with Microsoft
        </Button>
        <Button variant="outline" className="w-full h-12 text-sm font-medium" onClick={handleFacebook}>
          <svg className="w-5 h-5 mr-2" viewBox="0 0 24 24" fill="#1877F2" xmlns="http://www.w3.org/2000/svg">
            <path d="M24 12.073C24 5.405 18.627 0 12 0S0 5.405 0 12.073C0 18.1 4.388 23.094 10.125 24v-8.437H7.078v-3.49h3.047V9.41c0-3.025 1.792-4.697 4.533-4.697 1.312 0 2.686.236 2.686.236v2.97h-1.513c-1.491 0-1.956.93-1.956 1.886v2.267h3.328l-.532 3.49h-2.796V24C19.612 23.094 24 18.1 24 12.073z"/>
          </svg>
          Continue with Facebook
        </Button>
        <Button variant="outline" className="w-full h-12 text-sm font-medium" onClick={handleApple}>
          <svg className="w-5 h-5 mr-2" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
            <path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.7 9.05 7.4c1.39.07 2.36.74 3.18.8 1.21-.24 2.37-.93 3.67-.84 1.56.12 2.73.72 3.5 1.9-3.23 1.94-2.46 5.9.7 7.04-.44 1.19-.96 2.35-2.05 3.98zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"/>
          </svg>
          Continue with Apple
        </Button>
      </div>

      <div className="relative mb-6">
        <div className="absolute inset-0 flex items-center">
          <div className="w-full border-t border-border" />
        </div>
        <div className="relative flex justify-center text-xs uppercase">
          <span className="bg-card px-3 text-muted-foreground">or</span>
        </div>
      </div>

      {success && (
        <div className="mb-4 p-3 rounded-lg bg-green-50 dark:bg-green-950 border border-green-200 text-green-700 text-sm flex items-center gap-2">
          <CheckCircle className="w-4 h-4 shrink-0" />
          Login successful! Redirecting you to the RxDeliver Dashboard...
        </div>
      )}

      {error && (
        <div className="mb-4 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
          {error}
        </div>
      )}

      {capsLockOn && (
        <div className="mb-4 p-3 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400 text-sm flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>Caps Lock is ON — scanned barcodes are still read correctly.</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <div className="relative">
            <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" aria-hidden="true" />
            <Input
              id="email"
              type="email"
              autoComplete="email"
              autoFocus={shouldAutoFocus()}
              placeholder="you@example.com"
              value={email}
              onKeyDown={makeCapsSafeKeyHandler(emailCapsPendingRef, (e) => {
                if (e.key === "Enter" && !password) {
                  e.preventDefault();
                  passwordInputRef.current?.focus();
                }
              })}
              onChange={makeCapsSafeChangeHandler(emailCapsPendingRef, setEmail)}
              className="pl-10 h-12"
              required
            />
          </div>
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link to="/forgot-password" className="text-xs text-primary hover:underline">
              Forgot password?
            </Link>
          </div>
          <div className="relative">
            <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" aria-hidden="true" />
            <Input
              ref={passwordInputRef}
              id="password"
              type="password"
              autoComplete="current-password"
              placeholder="••••••••"
              value={password}
              type={showPassword ? "text" : "password"}
              onKeyDown={makeCapsSafeKeyHandler(passwordCapsPendingRef)}
              onChange={makeCapsSafeChangeHandler(passwordCapsPendingRef, setPassword)}
              className="pl-10 pr-11 h-12"
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? "Hide password" : "Show password"}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              tabIndex={-1}
            >
              {showPassword ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
            </button>
          </div>
        </div>
        <Button type="submit" className="w-full h-12 font-medium" disabled={loading}>
          {loading ? (
            <>
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              Logging in...
            </>
          ) : (
            "Log in"
          )}
        </Button>
      </form>
    </AuthLayout>
  );
}
