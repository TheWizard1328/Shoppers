// ── App version scheme (owner spec, Oct 13 2026) ─────────────────────────
// Format: vMAJOR.APK_UPDATES.WEB_UPDATES   e.g. v1.0.334
//
// MAJOR (first digit) — stays at 1. Bumped to 2 only when the owner
//   explicitly requests it (a deliberate "version 2.0" milestone).
//
// APK_UPDATES (middle digit) — number of APK releases since this scheme
//   started. Counted from SUCCESSFUL build-apk.yml workflow runs only:
//   APK_UPDATES = (successful run count) - APK_SUCCESS_BASELINE. The
//   baseline (316) is the successful-run count when the scheme took effect,
//   so the counter starts at 0 today and the next successful APK build
//   shows 1. Failed/cancelled runs never increment it (there were 7 failed
//   runs 335-341 before this, and a raw run_number baseline would have
//   wrongly jumped straight to 7).
//
// WEB_UPDATES (last digits) — number of web deploys since the LAST APK
//   update (owner rule, Oct 21 2026). There is no server-side deploy counter
//   (Base44 deploys via git webhook), so this constant is the source of
//   truth: bump by 1 on every push that updates the web app. The
//   build-apk.yml workflow RESETS this to 0 after each successful APK build
//   (the new APK is the fresh baseline; it also bakes web digit 0 into its
//   label), so the counter rotates back to 0 on every APK update and counts
//   up from there.
// ── MAJOR = which domain the device is running on (owner spec, Oct 30 2026) ──
// The version's first digit now identifies the DOMAIN RELEASE, not a feature
// milestone:
//   v1.x.x — any device still being served from the OLD domain. Unchanged,
//            keeps counting exactly as before.
//   v2.x.x — the NEW domain (any host on or under wizardworxx.com) from the
//            Nov 1 2026 changeover, INCLUDING the preview/sandbox path.
// Derivation is at runtime from window.location.hostname, so nothing has to be
// re-baked per domain and a device cannot claim a release it is not running:
//   • rxdeliver.wizardworxx.com           → 2 (live new domain)
//   • preview--…base44.app, *preview*/*sandbox* → 2 (owner: "the preview path
//     is included in this version 2")
//   • wizardworxx.com / www.wizardworxx.com → 1 (old domain, unchanged)
//   • anything else (legacy hosts, localhost) → 1
// The native APK loads https://rxdeliver.wizardworxx.com in its WebView
// (capacitor/capacitor.config.json server.url), so installed apps report
// hostname rxdeliver.wizardworxx.com and show v2 automatically.
export const NEW_DOMAIN_SUFFIX = 'wizardworxx.com';
export const APP_VERSION_MAJOR_NEW_DOMAIN = 2;
export const APP_VERSION_MAJOR_LEGACY = 1;

/** Resolve the MAJOR digit for a hostname (pure — exported for tests). */
export const resolveAppMajorVersion = (host) => {
  let h = String(host || '').trim().toLowerCase();
  if (!h && typeof window !== 'undefined') h = String(window.location?.hostname || '').toLowerCase();
  if (!h) return APP_VERSION_MAJOR_LEGACY;
  // Strip a trailing :port if one is present (localhost:5173 style hosts).
  h = h.replace(/:\d+$/, '');
  // Preview / sandbox deployments count as release 2 (owner directive).
  if (h.includes('preview') || h.includes('sandbox')) return APP_VERSION_MAJOR_NEW_DOMAIN;
  // OLD domain hosts: the bare apex and www still serve RxDeliver (see
  // DomainMigrationNotice OLD_HOSTS) — those stay on release 1.
  if (h === NEW_DOMAIN_SUFFIX || h === `www.${NEW_DOMAIN_SUFFIX}`) return APP_VERSION_MAJOR_LEGACY;
  // New domain: any APP SUBDOMAIN under it (rxdeliver.wizardworxx.com, …).
  if (h.endsWith(`.${NEW_DOMAIN_SUFFIX}`)) return APP_VERSION_MAJOR_NEW_DOMAIN;
  return APP_VERSION_MAJOR_LEGACY;
};

export const APP_VERSION_MAJOR = resolveAppMajorVersion();

export const APK_SUCCESS_BASELINE = 316;


// OWNER REPORT (Dec 7 2026): "the version numbers for the preview path not
// updating to reflect the current preview version numbers". The counter below is
// hand-maintained and the three web deploys since the build-411 reset (c134d388
// error logging, 9f60fd21 turn-jitter hold, 204c86d3 Route Dates drawer) went out
// WITHOUT a bump, so preview kept reading v2.48.000 - identical to live - while it
// was three builds ahead. Now counted up to date: 4 deploys since that reset,
// including this one. RULE, unchanged and to be followed on every web push: this
// digit increments in the SAME commit as the change; only a successful APK build
// resets it to 0.
// APK build 412 reset this to 0 (owner rule Oct 21 2026); this is the first web
// push since that reset, so it counts up from zero to 1.
// w82 (Dec 12 2026): the staff Login, Forgot password and Reset password
// screens no longer autofocus on a phone or tablet either (w81 only covered the
// patient portal page, but the owner's video showed the staff Login email field).
// w420 (Dec 19 2026): I shipped the push-click and refund-pill work WITHOUT
// bumping this digit, so the owner kept reading v2.55.419 and could not tell the
// new bundle from the old one. Bumped here, in the same commit as the corrected
// refund-pill geometry. The rule stands: this digit increments in the SAME commit
// as the web change; only a successful APK build resets it to 0.
// w421 (Dec 19 2026): the (+N) builds-ahead badge is now the difference between
// the two version rows it sits between (owner: "make sure that the (+2) allignes
// with the actual difference between live and preview versions").
// w422 (Dec 20 2026): the map fit now treats the stats panel as an obstacle on
// desktop instead of assuming it never covers markers.
// w423 (Dec 20 2026): temporary MapFitDiag measurement so the markers-behind-the-
// stats-card report is diagnosed from real device geometry instead of assumptions.
// w424 (Dec 20 2026): the stats-panel ref was never forwarded to DeliveryMap, so
// every panel-aware fit did nothing; the fit now also verifies real marker
// positions afterwards and refits once if anything is still covered.
// w425 (Dec 20 2026): the fit no longer reserves the panel's height up front; only
// the post-fit pass moves markers, and only when one is really covered.
// w426 (Dec 20 2026): a settled screen-ratio change re-runs the current map phase.
// w427 (Dec 20 2026): the occlusion correction re-zooms so every marker stays in view.
// w428 (Dec 20 2026): marker occlusion now adjusts any of the four paddings and
// refits so the map re-zooms; the old centre-only nudge is gone.
// w429 (Dec 20 2026): the post-fit occlusion check actually runs now (settle was
// cancelling it), and the legend is watched as its own overlay box.
// w430 (Dec 20 2026): an occlusion correction changes exactly ONE padding side.
// w431 (Dec 20 2026): the correction refits the SAME bounds the fit used, and the
// paddings plus marker counts are logged at warn so they are readable on device.
// w432 (Dec 20 2026): occlusion correction is a minimal single-direction pan plus a
// zoom-out only when needed, instead of re-centring the whole fit with padding.
// w433 (Dec 20 2026): one padding rule for every device - desktop reserves the stats
// card + driver legend container height like mobile does; the detection machinery is gone.
// w447 (Dec 20 2026): Sharuk's phone crashed twice with "Maximum call stack size
// exceeded" at e._limitZoom <- e.stop <- e.zoomstart. A completed route lowers the
// map's maxZoom to the 20 km overview, but the live zoom stayed above it, and
// Map.stop() (called from our own zoomstart handler) sets setZoom(_limitZoom(_zoom)),
// which fires zoomstart again - re-entering forever while _zoom != maxZoom. The
// stop() call is now re-entrancy guarded and the completed-route lock clamps the
// view down to the overview zoom, so the zoom-above-max state cannot exist.
// w449 (Dec 20 2026): the payroll Forward button now only carries the variance to
// the NEXT cycle. Owner: "When I click the button, it suddenly sets the paid field
// to the Net amount, which it should not do. Then it inserts 'Unpaid/Over paid from
// last pay: $[Unpaid Amount]' on the current pay notes. It should not do this on the
// current cycles notes. But on the next cycles notes it should show, 'Unpaid
// from last pay: $[Amount]' or 'Over paid from last pay: $[Amount]'." This cycle is
// no longer written at all (no Paid change, no note); the next cycle's record gets
// the signed bonus plus the new "Unpaid from last pay" / "Over paid from last
// pay" line. Because the variance now stays on the card, the pill disables itself
// after one tap so the same money cannot be forwarded twice. The notes "Saving..."
// line also moved above its box, on the label row, right aligned.
// w452 (Dec 20 2026): one net per payroll card. Owner: "On the Dec 1-15 cycle it
// shows $1392.20 Underpaid but once it takes it and sets it to the next pay cycle
// it enters $1392.19." The Underpaid row used getPeriodNetAmount (every component
// rounded to cents before summing) while Forward and the green check used the raw
// float sum of the same components, so one half-cent component split them by a
// cent. Reproduced exactly: a raw net of 1990.195 prints as 1990.20 but rounds the
// variance to 1392.19. The variance row, Forward, the green check, the + dialog and
// the Paid box fill now all read one cardNet, so the number on screen is the number
// that moves. A durable duplicate guard also reads the next cycle's own "from last
// pay" line, because Forward no longer settles the cycle.
// w454 (Dec 20 2026): the Forward pill is hidden by the NEXT cycle's record, and a
// changed Paid amount keeps that cycle in step. Owner: "once the under/over paid
// amount has bee forwarded to the next cycle, the Forward button should be hidden.
// if the next pay cycle has the forwarded notes and bonus amounts cleared the
// Forward button should be visible again. Also changing the Paid amount should also
// update the next pay cycles bonus and notes." The page now loads the next cycle's
// records (pay_period_start = day after this period ends, for every cycle type) and
// hasRolloverLine on that record is what hides the pill - so it hides on a reload or
// another device, and clearing the line brings it back. Changing Paid on a cycle
// whose variance was already forwarded replaces the carry-over: the amount already
// on the next cycle is read back off its own note, swapped for the new one, and the
// bonus/net move by the difference only, so a bonus carrying other money is never
// overwritten; a variance that reaches zero removes the line and takes the money
// back off. Legacy "Rolled over from last pay" lines have no reliable sign and are
// left alone.
// w455 (Dec 20 2026): iPhone sign-in stays inside the app, and the iPhone icon is
// the dark one. Owner: "when I try to use the app on the iPhone ... the app is on
// is the white icon and not the gray icon like on the Android APK." (1) His screen
// recording shows Continue with Google leaving for Chrome, signing in, and "Return
// to RxDeliver App" bouncing back to Google and the login screen. Capacitor only
// keeps a navigation inside the WebView for allowNavigation hosts, so Base44's
// same-origin broker loaded in-app, its 302 to accounts.google.com did not, and iOS
// handed the flow to the system browser - where the last hop (rxdeliver://auth) is
// a custom scheme from a web page, which Chrome on iPhone will not follow. iOS now
// opens the sign-in in an in-app browser sheet (@capacitor/browser, SFSafariVC):
// Google accepts that context, the user never leaves the app, and the callback's
// custom-scheme hop closes the sheet and hands the URL to the app, which AuthContext
// already consumes. Android keeps its proven external-Chrome flow untouched; if the
// plugin is ever missing the sheet call rejects and falls back to the web flow.
// (2) APP ICON, UNIVERSALIZED (Dec 22 2026). Owner: "finally we need to universalize the
// app icon. I am seeing 3 different icons for the app and the one I want is the one you see
// for the Beverly and Londonderry icons with the transparent backgrounds." Three marks were
// shipping at once: the transparent globe + green cross + wordmark on the web/PWA icons and
// notifications, a near-black #0A0A0B white cross on the Android release launcher, and a grey
// #D2D2D6 globe on the debug launcher (the GitHub APK) plus the iOS 1024 asset. Every target
// now comes from assets/app-icon-master.png through scripts/generate-app-icons.py: web icons
// keep the transparent background, and the launchers that cannot show alpha (iOS, Android
// adaptive background) composite the same mark on white, which is exactly how the owner's
// Beverly / Londonderry shortcut looks. Change the master and re-run the script to reissue
// every icon.
// w456 (Dec 20 2026): the iPhone app's bottom nav no longer sits under the home-indicator
// gesture bar. Owner: "add a slight buffer to the bottom of the iOS app to account for the
// navigation gesture bar. It is preventing the user from using the in app bottom nav
// buttons." ROOT CAUSE: .app-container reserved its bottom with env(safe-area-inset-bottom)
// directly, and the Capacitor WKWebView (ios.contentInset "never") reports that as 0, so the
// reserve was zero and the nav landed on the last pixel of the screen. Android never hit this
// because MainActivity injects --native-safe-* into the page; iOS had no equivalent. The
// container now reads the shared --app-inset-* variables (index.css: max of --native-safe-*,
// env() and any injected floor), and the iOS SceneDelegate measures view.safeAreaInsets.bottom,
// adds a 6pt buffer and writes it to --native-safe-bottom (34 fallback when layout reports 0 on
// a home-indicator-sized screen), plus a direct .app-container rule so bundles published before
// this change are fixed too. Re-applied on become-active/foreground and over the first 20s of a
// load, idempotently, because the page is a remote SPA that reloads on updates.
// w457 (Dec 20 2026, second pass): the iPhone bottom nav is lifted by a MEASURED reserve.
// Owner: "The bottom Nav bar is still partially blocked by the iPhones bottom gesture bar."
// Build 10's native injection did not hold because this page is a remote SPA that navigates
// (live -> preview hop) and reloads, and each navigation discarded the injected style; it also
// trusted a CSS variable instead of measuring. Now Layout's existing nav measurement reads the
// REAL gap between the nav's bottom edge and window.innerHeight and, on native iOS only, raises
// --native-safe-bottom by exactly the shortfall (34px home-indicator band, or the value the
// native layer injected when there is one), once per distinct target so it cannot creep. Every
// bottom-anchored surface already folds that variable into --app-inset-bottom via max(), so a
// device where env() genuinely resolves is untouched. The iOS SceneDelegate also installs a
// WKUserScript at document start so its rule survives every navigation, and logs
// [IOSSafeArea] native/reserve/env/innerH/navGap/host so the next report is measured, not guessed.
// web update after APK 424 (Dec 20 2026, third pass): the iPhone bottom gap is sized to the home-indicator pill,
// not the whole OS band. Owner after build 11: "better but now too much dead space." Measured
// from his photo (2.74 photo px per CSS px, scale taken from the nav's own 46px height) and from
// the device's [IOSSafeArea] log (env=34 native=34 reserve=40 navGap=40): the nav sat ~44px above
// the screen edge, but the pill is ~5px tall with its top ~14px above the edge. Two causes of the
// surplus: the native layer added a 6pt buffer to the full 34pt inset, and its CSS used
// max(env(), reserve), so env()'s 34px always beat any smaller reserve and the nav could never
// come down. Now the native reserve is min(inset, 20pt) with no buffer, and it REPLACES env()
// (container padding, its ::after strip and --app-inset-bottom) so there is exactly one value;
// the web-side measured guard floors at 20px instead of 34px. Net: ~20px less dead space with
// ~6px of air over the pill. [IOSSafeArea] logging is kept so the next report is measured.
// w460 (Dec 20 2026): the native top and bottom buffer bars paint the app surface instead of
// showing the container's slate background. Owner: "now on both the Android and iOS native apps
// the top and bottom buffer bars are a grayish color instead of using the same black background
// as the apps dark mode same goes for the lite mode these buffer bars are a light gray instead of
// the apps white background color." The bands (.app-container::before/::after) were deliberately
// transparent since Nov 5 2026, so they showed .app-container's own --bg-slate-50 through them:
// #f8fafc in light (light grey beside the white header) and #1e293b in dark (blue-grey beside the
// navy header and nav). --safe-area-bg is now var(--bg-white) in all three theme blocks - the
// exact colour the mobile header and the bottom nav already paint (bg-surface) - so the top band
// joins the header and the bottom band joins the nav in light and dark with nothing per-platform.
// The Nov 5 fear that an opaque band hides the Android clock/battery does not apply: those icons
// are drawn by the system above the app window and the activity runs setDecorFitsSystemWindows(true).
// The APK publish (build 435) reset the web counter to 0 in the commit this one
// rebased onto, so the next web build starts from 1.
// w641 (Dec 23 2026): banded exact AI sequencing. I shipped the backend change
// WITHOUT bumping this digit, so preview kept reading v2.170.640 and the owner
// reported "I'm still not seeing 641 yet" - the deployed bundle did contain the
// new optimizer, the number on screen just never moved. The rule in this file is
// explicit and I broke it: the digit increments in the SAME commit as the change.
// w642 (Dec 23 2026): never drive past a stop you will serve later.
// w643 tried to also force the last cluster to end nearest the far delivery and
// broke the owner's habitual order; reverted in w644.
// w645 (Dec 23 2026): sweep a tight cluster in one direction instead.
// w646 (Dec 23 2026): a finished stop stamps the patient's delivery history.
// w647 (Dec 23 2026): a failed stop stamps the last delivery date too.
// w648 (Dec 23 2026): Update GPS moves the marker, not just the record.
// w649 (Dec 23 2026): Update GPS saves the crosshair, not half a stats card above it.
// w650 (Dec 23 2026): demo data carries its own company, never RGistics.
// w651 (Dec 23 2026): Companies Refresh reconciles the server and the device cache;
//                     regular mode stops counting cached demo rows as real ones.
// w652 (Dec 23 2026): the Routes page follows the sidebar company pick.
// w653 (Dec 23 2026): the driver card numbers follow that same pick, not just the cards.
// w654 (Dec 23 2026): no store pickup is ever created for a store with zero patients.
// w655 (Dec 23 2026): former drivers with no account keep a card; refresh spinner moved right of the title.
// w656 (Dec 23 2026): Driver Overview cards and stats come from the year-scoped backend list, retired drivers are selectable in the Routes filter, and picking one backfills their year.
// w657 (Dec 23 2026): that wider driver filter is admin/dispatcher only, never a driver account.
// w658 (Dec 23 2026): the stats payload carries driverName so a stale duplicate id cannot draw a phantom card.
// w659 (Dec 24 2026): RxAssist answers data questions through a scoped, read-only [QUERY] tool.
// w660 (Dec 24 2026): a data question is never answered with a how-to tutorial; both agent calls share one deadline.
// w661 (Dec 24 2026): the query protocol reads scopeNames after it is declared (TDZ 500 fix), and the proxy now runs end to end in the guard.
// w662 (Dec 24 2026): COD answers read both the stop's COD fields and the Square ledger; route answers follow the route's real state with the local clock.
// w663 (Dec 24 2026): the sidebar payroll badge reads gross_pay alone (bonus and app fee were counted twice, $1,765.90 vs $1,325.65), and the assistant can see bonus, app fee and tax.
// w664 (Dec 24 2026): Payroll gains payable_amount and base_pay (values copied from gross_pay/net_pay, never changed), one helper reads them, every writer dual-writes, and the assistant can see the app fee and tax.
// w665 (Dec 24 2026): App Fees paint from the payroll snapshot instead of waiting 10-30s on the fee pool call.
// w666 (Dec 24 2026): the app fee pool is never hours stale, the metrics page refreshes itself, and the fee row shows how many deliveries it billed.
// w667 (Dec 24 2026): opening Admin Metrics or Payroll rebuilds the current month instead of serving a summary written days ago.
// w668 (Dec 24 2026, before the APK 451 reset): a cold start on a weak network renders from the cached session instead of waiting on two round trips, and the flashlight works on the iPhone shell without the primary-device flag.
// w670 (Dec 24 2026): a Square card badge sits beside COD Required on the Add to Route and Edit Delivery forms, green for Card Spend and red for Not Swiped. The APK 451 publish reset the counter to 0 in the same window; generate-version's monotonic guard kept the published digit counting up from 669 so no device is served a number it already has.
// w796 (Dec 28 2026): a stop's breadcrumb slice can no longer be cut from a LATER visit to the same address (the Londonderry pickup anchored on that store's 16:36 return instead of its own 15:29 pickup, swallowing five stops). Backend-only change, so the counter had to be bumped by hand - the auto-bump only fires when a WEB source changes.
// w908 (Jan 1 2027): the month an app fee is day-scaled across comes from the pay period, not the clock (Jan 1 turned Robert's Dec 16-31 fee of 543.15 into a ~16,837.65 estimate), and a finished cycle shows no bracketed estimate anywhere on the payroll screens.
// w909 (Jan 1 2027): the Payroll Summary PDF prints one row per real pay cycle (the shifted Nov 15-29 and Nov 30-Dec 14 drafts no longer appear or count), and a payroll sync or confirm can no longer overwrite a record's delivery totals with a smaller set (Robert's Dec 16-31 went 306 -> 228 deliveries).
// w910 (Jan 1 2027): the Payroll Summary PDF's Net is the same Net the payroll card shows - a Bonus row prints when the period has one and the printed lines add up - and Robert's Dec 16-31 record was restored from 228 back to its real 306 deliveries (gross 2,232.15, net 2,999.57).
// w911 (Jan 2 2027): the shadow Square page prints what Square's own Money > Overview page says (Square Card, loans and folders per location) from a SquareLiveSnapshot, with the time it was read and a stale warning past an hour.
// w912 (Jan 2 2027): the shadow page trues its own cards up to Square's live Money > Overview figures (card, loan and folder, shadow only, nothing written to the shared config) and keeps a per-card snapshot of that card's items for the last 7 days, floored at Jan 1 2027.
// w913 (Jan 2 2027): the shadow true-up matches Square's full store name ("Bonnie Doon Shoppers") to the card config's short one ("Bonnie Doon"), so every card actually picks up Square's figure.
// w914 (Jan 2 2027): a card's saved snapshot can hold Square's own Activity lines - card spends, sales and transfers, each with the balance after it and the items inside a Sales line - and the shadow page prints them per card.
// w915 (Jan 2 2027): the app reads Square when a COD is entered as pending/in transit, 3 minutes after a COD finishes, on shadow page load and Refresh Square, and as a 5-minute backup after the last read - single-flight with a 45s floor so a COD burst cannot flood the read budget.
// w916 (Jan 2 2027): a refunding row stays on the card that processes the refund even before the store-to-card map resolves (remembered per delivery), and the logged pending swipe list seeds from the device cache so a $3.55 swipe cannot blink off the card while its read lands.
// w917 (Jan 2 2027): the shadow page says when the cards were last trued to Square and states plainly that a card-to-card transfer only appears after a dashboard read, because Square's payments cannot carry one.
// w918 (Jan 2 2027): the redundant "cards trued to Square" dialogue is gone (the estimates line below already carries the time), and a card-to-card transfer proven by two Square reads now shows in the Card Transfers list and on both cards it touched.
// w919 (Jan 2 2027): a transfer the owner logs in the Card Transfers panel and the same transfer Square proves are the same money - the logged row wins, so the $25 never shows twice - and a detected transfer is listed once even when two devices recorded it.
// w920 (Jan 2 2027): a detected transfer renders exactly like the classic page's transfer row (same Transfer pill, same in/out on each card, same badge in Card Transfers), and the five-minute Square backup read runs only on THE-DESKTOP(Editor), with THE-DESKTOP(PWA) standing in while the editor is silent.
// w921 (Jan 2 2027): the shadow page's stamp is the last Square read (and re-checks it every minute while open), and the version rolls past 999 as 2.114.000 with no native iOS or APK update.
// w923 (Jan 2 2027): on the shadow page every card item's time stamp comes from Square's own ledger row for that money, not from when the app recorded the collection.
export const WEB_VERSION = 923;

// ── BAKED APK DIGIT (owner spec Nov 6 2026) ─────────────────────────────────
// The APK digit a WEB BUNDLE was published with. The APK build workflow rewrites
// this line in the same commit that resets WEB_VERSION to 0, so the number in a
// published bundle is the APK version that existed when it went live. The live
// site therefore keeps reading v2.[BAKED_APK_DIGIT].[its WEB digit] even after a
// new APK run bumps the live success count, until the next web publish.
export const BAKED_APK_DIGIT = 113;


/** Successful build-apk.yml run count → APK release count under this scheme. */
export const apkUpdatesFromSuccessCount = (successCount) => {
  const n = Number(successCount);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, n - APK_SUCCESS_BASELINE);
};

/** Format the display version, e.g. formatAppVersion(0) → "v1.0.335" (old domain)
 *  or "v2.0.17" on the new domain / preview. */
export const formatAppVersion = (apkUpdates = 0) => {
  const { apk, web } = rollVersionDigits(Math.max(0, Number(apkUpdates) || 0), WEB_VERSION);
  return `v${APP_VERSION_MAJOR}.${apk}.${formatWebDigit(web)}`;
};

/**
 * ROLLING PAST 999 (owner spec, Jan 2 2027): "since the web version number is
 * getting so close to 999 let's make this update roll to 2.114.000 without a
 * native iOS or APK update."
 *
 * The web counter keeps counting as before; when it passes 999 the MIDDLE digit
 * advances and the web tail starts again at 000. 999 -> 2.[APK].999, 1000 ->
 * 2.[APK+1].000, 1001 -> 2.[APK+1].001. Nothing is baked into a native build by
 * this: it is pure display arithmetic over the two counters the app already
 * carries, so an iOS or APK release is never required for the roll. A real APK
 * build still resets the web counter to 0 and bakes its own middle digit, and
 * the two schemes agree.
 */
export const WEB_DIGIT_MAX = 999;

/** Roll (apkDigit, webDigit) so the web tail never exceeds three digits. */
export function rollVersionDigits(apkDigit = 0, webDigit = 0) {
  const apk = Math.max(0, Math.floor(Number(apkDigit) || 0));
  const web = Math.max(0, Math.floor(Number(webDigit) || 0));
  const rolls = Math.floor(web / (WEB_DIGIT_MAX + 1));
  return { apk: apk + rolls, web: web % (WEB_DIGIT_MAX + 1) };
}

/**
 * WEB digit is ALWAYS three digits (owner spec Nov 6 2026: "keep the web version
 * always 3 digits") so 0 reads 000 and 212 reads 212 — the version stops
 * looking like a different number after every APK reset.
 */
export function formatWebDigit(web = 0) {
  const n = Math.max(0, Math.floor(Number(web) || 0));
  return String(n).padStart(3, '0');
}

/** v2.[APK].[WEB] with the 3-digit web tail, for any digit pair. */
export function formatVersionDigits(apkDigit = 0, webDigit = 0) {
  const { apk, web } = rollVersionDigits(apkDigit, webDigit);
  return `v${APP_VERSION_MAJOR}.${apk}.${formatWebDigit(web)}`;
}