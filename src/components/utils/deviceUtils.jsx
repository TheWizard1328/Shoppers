import { getCapacitorPlatform, isCapacitorNativeApp } from './locationProviders/capacitorRuntime';

/**
 * Centralized device detection utility
 * Provides consistent device type and OS detection across the application
 */

/**
 * Detects if device is a tablet based on user agent
 * @returns {boolean} - true if tablet device
 */
export const isTablet = () => {
  const ua = navigator.userAgent;
  return /iPad|Android(?!.*Mobile)/i.test(ua);
};

/**
 * Detects device orientation
 * @returns {string} - 'portrait' or 'landscape'
 */
export const getOrientation = () => {
  return window.innerWidth < window.innerHeight ? 'portrait' : 'landscape';
};

/**
 * Determines if mobile layout should be used
 * Rules:
 * - Phones: always use mobile layout
 * - Tablets in portrait: use mobile layout
 * - Tablets in landscape: use desktop layout
 * - Desktop: use desktop layout
 * @returns {boolean} - true if mobile layout should be used
 */
export const shouldUseMobileLayout = () => {
  const ua = navigator.userAgent;
  const isPhone = /Android.*Mobile|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);

  // Phones always use mobile layout regardless of width/orientation
  if (isPhone) return true;

  // Everything else (tablets, foldables, desktop, editor): use mobile layout below 850px
  return window.innerWidth < 850;
};

/**
 * Which shell is running this app (owner request, Dec 12 2026):
 * "I need to know have the ability to know if the user is using Chrome/PWA, or
 * APK." The user agent cannot answer it — an installed Android PWA and a Chrome
 * tab send the SAME UA string — so it is detected from the runtime instead:
 *   'apk'     → Capacitor native shell (the Android APK)
 *   'pwa'     → installed/standalone (Android display-mode or iOS navigator.standalone)
 *   'browser' → an ordinary browser tab
 * @returns {'apk'|'pwa'|'browser'}
 */
export const getAppShell = () => {
  try {
    if (isCapacitorNativeApp()) return 'apk';
  } catch (_) { /* fall through */ }
  try {
    if (typeof window !== 'undefined') {
      if (window.matchMedia?.('(display-mode: standalone)')?.matches) return 'pwa';
      if (window.matchMedia?.('(display-mode: fullscreen)')?.matches) return 'pwa';
      if (navigator.standalone === true) return 'pwa';
    }
  } catch (_) { /* fall through */ }
  return 'browser';
};

/** Human label for the shell above, for panels and logs. */
export const getAppShellLabel = (shell = getAppShell()) =>
  shell === 'apk' ? 'APK' : shell === 'pwa' ? 'PWA' : 'Browser';

/**
 * Detects device type and operating system from user agent and screen width
 * Wide-screen devices (> 525px = 1.75 × statscard width) are treated as desktop even if mobile user agent
 * @returns {Object} - { deviceType: 'Mobile'|'Desktop'|'Tablet', os: string }
 */
export const getUserAgentInfo = () => {
  if (isCapacitorNativeApp()) {
    const platform = getCapacitorPlatform();
    const ua = navigator.userAgent;
    const isiPhone = /iPhone|iPod/i.test(ua);
    // OWNER REPORT (Dec 23 2026, Matthew's iPhone, native iOS app): the Add to Route
    // form opened as the DESKTOP card (1080px wide, up to 1126px tall) with the app's
    // mobile header above it and the bottom nav below it, map bleeding through, while
    // the Android APK was correct. Cause: EVERY iPhone UA contains "like Mac OS X", so
    // /Mac/i matched, and an iPhone reports navigator.maxTouchPoints = 5 (> 1). The
    // iPadOS-13+ fallback therefore fired on every iPhone inside the native shell:
    // deviceType came back 'Tablet', isMobileDevice() was false, and DeliveryFormView
    // took the tablet/desktop branch - overlay kept in the page at z-[10020] instead of
    // the phone sheet (fixed inset-0, z-[60000], portalled to document.body), and the
    // card sized max-w-[67.5rem] instead of h-full. The browser path never had this
    // bug because it tests isiPhone BEFORE isTabletDevice. The Mac-touch fallback must
    // never claim a device whose UA says iPhone/iPod.
    const isIPad = !isiPhone && (/iPad/i.test(ua) || (/Mac/i.test(ua) && navigator.maxTouchPoints > 1));

    let deviceType;
    if (platform === 'ios') {
      deviceType = isIPad ? 'Tablet' : 'Mobile'; // iPhones always Mobile, iPads always Tablet
    } else {
      deviceType = window.innerWidth > 768 ? 'Tablet' : 'Mobile';
    }

    return {
      deviceType,
      os: platform === 'android' ? 'Android' : platform === 'ios' ? 'iOS' : 'Unknown OS',
      shell: 'apk'
    };
  }

  const ua = navigator.userAgent;

  // Detect OS first (needed for tablet classification)
  const isAndroid = /Android/i.test(ua);
  const isIOS = /iPhone|iPad|iPod/i.test(ua);

  // iPad is always a tablet
  const isIPad = /iPad/i.test(ua) || (/Mac/i.test(ua) && navigator.maxTouchPoints > 1); // iPadOS 13+ reports as Mac
  
  // Android tablet: no "Mobile" in UA AND screen width > 600px (phones can omit "Mobile" too)
  const isAndroidTablet = isAndroid && !/Mobile/i.test(ua) && window.innerWidth > 600;

  const isTabletDevice = isIPad || isAndroidTablet;

  // Mobile: any handheld device that isn't classified as tablet
  const isMobileUserAgent = /Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  
  // CRITICAL: Touch + small screen fallback for devices with ambiguous UAs
  const isTouchSmallScreen = navigator.maxTouchPoints > 0 && window.innerWidth <= 768 && !isTabletDevice;

  // iPhones are ALWAYS Mobile, regardless of screen width or orientation
  const isiPhone = /iPhone|iPod/i.test(ua);

  let deviceType = 'Desktop';
  if (isiPhone) {
    deviceType = 'Mobile';
  } else if (isTabletDevice) {
    deviceType = 'Tablet';
  } else if (isMobileUserAgent || isTouchSmallScreen) {
    deviceType = 'Mobile';
  }

  // Detect OS
  // CRITICAL: Android must be checked BEFORE Linux — every Android user agent
  // also contains the string "Linux" (e.g. "Mozilla/5.0 (Linux; Android 13; ...)"),
  // so checking Linux first misdetects real Android phones (browsing the web/PWA,
  // not the native Capacitor app) as os: 'Linux'. That caused the Native App /
  // APK download section in Settings to incorrectly grey out for Android web/PWA
  // users (isNonAndroidDevice was true because deviceOS came back 'Linux').
  let os = 'Unknown OS';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iOS|iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return { deviceType, os, shell: getAppShell() };
};

/**
 * Simple check if current device is mobile — memoized at module level.
 * getUserAgentInfo() runs UA parsing + matchMedia on every call, which is
 * expensive when invoked per-StopCard-render (20+ calls per render cycle).
 * The device type never changes during a session, so we cache it once.
 */
let _cachedIsMobile = null;
export const isMobileDevice = () => {
  if (_cachedIsMobile !== null) return _cachedIsMobile;
  const { deviceType } = getUserAgentInfo();
  _cachedIsMobile = deviceType === 'Mobile';
  return _cachedIsMobile;
};

export const canAutoFocusFormFields = () => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return true;
  if (!isMobileDevice()) return true;

  const supportsMediaQuery = typeof window.matchMedia === 'function';
  const hasFinePointer = supportsMediaQuery && (
    window.matchMedia('(pointer: fine)').matches ||
    window.matchMedia('(any-pointer: fine)').matches
  );
  const hasHover = supportsMediaQuery && (
    window.matchMedia('(hover: hover)').matches ||
    window.matchMedia('(any-hover: hover)').matches
  );

  return hasFinePointer && hasHover;
};

/**
 * Checks if device is mobile/tablet based ONLY on user agent (ignores screen width)
 * Used for theme decisions - allows dark mode on mobile devices including tablets
 * @returns {boolean} - true if mobile device (phones AND tablets)
 */
export const isMobileDeviceForTheme = () => {
  const ua = navigator.userAgent;
  // CRITICAL: Include both phones AND tablets for theme settings
  // Tablets get dark mode access but use desktop layout in landscape (via CSS media queries)
  const isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  // iPadOS 13+ reports as "Mac" in the UA — detect via maxTouchPoints
  const isIPadOS = /Mac/i.test(ua) && navigator.maxTouchPoints > 1;
  
  return isMobileUA || isIPadOS;
};