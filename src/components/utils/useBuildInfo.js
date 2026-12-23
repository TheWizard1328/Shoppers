import { useState, useEffect } from 'react';
import { apkUpdatesFromSuccessCount, formatAppVersion } from '@/version';
import { isCapacitorNativeApp, getCapacitorPlatform, isPlayStoreBuild } from './locationProviders/capacitorRuntime';

/**
 * Shared hook that fetches the latest APK build info from GitHub.
 * Used by both the sidebar (Layout.jsx) and Settings page so they
 * always show the same build number.
 *
 * Returns:
 *   buildNumber  — GitHub Actions run_number of the latest successful build
 *   dateStr      — Human-readable release date
 *   apkUrl       — Direct download URL for the .apk asset
 *   buildText    — "Built: v1.0.N · Aug 16, 2026, 03:12 a.m."
 *   versionLabel — "v1.0.N"  (for the sidebar badge)
 *   loaded       — true once the fetch completes
 */
// Cache key for persisting the last successful GitHub API fetch.
// CRITICAL: Multiple drivers on the same pharmacy WiFi share an IP address.
// GitHub's unauthenticated API limit is 60 req/hr PER IP. With 2 calls per poll
// and 5-min intervals, 3+ devices easily exceed the limit. When rate-limited,
// buildNumber stays null and the "New" update badge never appears. Caching
// the last successful fetch in localStorage ensures the badge still works
// even when the API is rate-limited or the network is flaky.
// ── OWN-ORIGIN APK RELEASE INFO (owner report Nov 10 2026) ─────────────────
// "the flashlight got built but there was no notification for the APK update".
// The APK poll went straight to api.github.com UNAUTHENTICATED: 60 requests per
// hour per IP, and the pharmacy runs several devices behind one IP at 2 calls
// per 5-minute poll. Once that budget is gone the poll returns null, the badge
// silently disappears and (because the localStorage mirror expires after an
// hour) devices stop learning that a new APK exists at all. Logs from Nov 10
// 01:09Z show exactly that: "[BuildInfo] GitHub API rate limit low (5
// remaining) — skipping this poll".
//
// The build-apk.yml workflow now writes public/apk-release.json into the repo on
// every successful build, so every device reads the release straight from its
// own deployment — same origin, no rate limit, no CORS, works offline from the
// localStorage mirror. GitHub remains only as a fallback for a deploy whose
// bundle predates the JSON file.
const APK_RELEASE_PATH = '/apk-release.json';

async function fetchOwnApkRelease() {
  try {
    const res = await fetch(`${APK_RELEASE_PATH}?cb=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Number.isFinite(Number(data?.buildNumber)) || Number(data.buildNumber) <= 0) return null;
    return data;
  } catch {
    return null;
  }
}

// v2 (Dec 23 2026): the old key holds build numbers inflated by a SKIPPED workflow run
// (440 while the real APK was 438), which kept the "new APK" badge alive for an hour per
// device after the fix. A new key drops every poisoned entry on the next load.
const BUILD_CACHE_KEY = 'rxdeliver_latest_apk_build_v2';
const POLL_INTERVAL = 5 * 60 * 1000; // 5 minutes

function loadCachedBuildInfo() {
  try {
    const raw = localStorage.getItem(BUILD_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // Cache expires after 1 hour — stale build info is better than none, but
    // we don't want to show an outdated "New" badge forever.
    if (Date.now() - (parsed.cachedAt || 0) > 60 * 60 * 1000) return null;
    return {
      dateStr: parsed.dateStr || '',
      buildNumber: parsed.buildNumber || null,
      successCount: Number.isFinite(Number(parsed.successCount)) ? Number(parsed.successCount) : null,
      apkUrl: parsed.apkUrl || null,
      releaseVersion: parsed.releaseVersion || null,
      publishedAt: parsed.publishedAt || null,
      etagRelease: parsed.etagRelease || null,
      etagRuns: parsed.etagRuns || null,
    };
  } catch { return null; }
}

function saveCachedBuildInfo(info) {
  try {
    localStorage.setItem(BUILD_CACHE_KEY, JSON.stringify({ ...info, cachedAt: Date.now() }));
  } catch {}
}

// Conditional request helper using GitHub's ETag support. 304 responses do
// NOT count against GitHub's rate limit (verified against api.github.com),
// so unchanged polls become free — critical because all devices behind the
// pharmacy's shared WiFi IP were exhausting the 60/hr anonymous limit, so
// driver phones never learned a new build existed and the update arrow
// never appeared.
// OWNER FIX (Dec 1 2026): 11 "GitHub API rate limit low" warnings in one hour
// on 2 devices. Every poll spent 2 unauthenticated calls, and several devices
// share one pharmacy IP, so the 60/hr budget drained and the warning repeated
// on every 5-minute tick. The own-origin apk-release.json already carries the
// release, so GitHub is only a fallback: once it reports a low budget (or
// answers 403) GitHub is left ALONE for 30 minutes and the warning is logged
// once per window instead of every poll.
const GITHUB_COOLDOWN_MS = 30 * 60 * 1000;
let _githubCooldownUntil = 0;

// OWNER RULE (Dec 1 2026): "only mobile devices should be polling for the
// newest APK and only those mobile that are android devices." The APK can only
// be installed on Android, so iOS, desktops and store dashboards have no reason
// to spend the shared GitHub budget. They still read the deployment's own
// apk-release.json (same origin, no rate limit) so the build label and version
// stay correct everywhere.
function shouldPollGithubForApk() {
  try {
    if (isCapacitorNativeApp()) return getCapacitorPlatform() === 'android';
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    if (/Android/i.test(ua)) return true;   // Android phone or tablet browser/PWA
    return false;                            // iOS, Windows, macOS, Linux
  } catch {
    return false;
  }
}

async function fetchGithubCached(url, etag, { minRemaining = 5 } = {}) {
  if (Date.now() < _githubCooldownUntil) return null; // cooling down — stay silent
  try {
    const headers = {};
    if (etag) headers['If-None-Match'] = etag;
    const r = await fetch(url, { headers });
    if (r.status === 304) return { notModified: true };
    if (r.status === 403) {
      _githubCooldownUntil = Date.now() + GITHUB_COOLDOWN_MS;
      console.warn('⚠️ [BuildInfo] GitHub API refused (403) — using the own-origin release file for 30 min');
      return null;
    }
    if (!r.ok) return null;
    const remaining = parseInt(r.headers.get('X-RateLimit-Remaining') || '999', 10);
    if (remaining <= minRemaining) {
      _githubCooldownUntil = Date.now() + GITHUB_COOLDOWN_MS;
      console.warn(`⚠️ [BuildInfo] GitHub API rate limit low (${remaining} remaining) — pausing GitHub polls for 30 min, own-origin release file still read`);
      return null;
    }
    const json = await r.json();
    return { notModified: false, json, etag: r.headers.get('ETag') || null };
  } catch {
    return null;
  }
}

// ── ONE SHARED POLLER (owner approval Dec 1 2026) ──────────────────────────
// "Yes go ahead and merge them." useLatestApkBuildInfo is called by Layout,
// AppSidebar, GlobalOverlays -> DomainMigrationNotice, and Settings. Each call
// used to start its OWN 5-minute interval, so one device made up to 3-4
// identical GitHub round trips per tick (~72 calls/hour) against GitHub's
// 60/hour PER IP budget shared by every pharmacy device. There is now ONE
// module timer, ONE in-flight request and ONE subscriber set: every hook
// instance reads the same value and re-renders when it changes.
const _shared = { buildInfo: null, timer: null, inflight: null, subscribers: new Set() };

function emitSharedBuildInfo(next) {
  if (!next) return;
  const prev = _shared.buildInfo;
  _shared.buildInfo = next;
  // Same values → keep the newest metadata but skip the re-render.
  if (prev && prev.buildNumber === next.buildNumber && prev.releaseVersion === next.releaseVersion && prev.dateStr === next.dateStr) return;
  _shared.subscribers.forEach((fn) => { try { fn(next); } catch {} });
}

async function sharedFetchBuildInfo() {
  // One request per tick no matter how many components asked for it.
  if (_shared.inflight) return _shared.inflight;
  _shared.inflight = (async () => {
    try {
    const cached = loadCachedBuildInfo();

    // OWN ORIGIN + GITHUB, NEWEST WINS (owner report Nov 30 2026 19:34):
    // "even after several refreshes I'm still only seeing 2.33 in the APK
    // download page" while 2.34.0 b396 had already been released twice.
    //
    // ROOT CAUSE: this read the deployment's own apk-release.json and RETURNED
    // on it. That file is only as fresh as the last PUBLISH of the deployment
    // the device is running, and a device stuck on the LIVE domain reads live's
    // frozen copy (b395 / v2.33.0) however many times it refreshes. The repo
    // file and the GitHub release were both newer.
    //
    // Both sources are now read together and the HIGHER build number wins, so
    // the download page and the update badge always name the newest APK that
    // can actually be downloaded, whichever deployment this device runs on.
    const pollGithub = shouldPollGithubForApk();
    const [own, releaseRes] = await Promise.all([
      fetchOwnApkRelease(),
      pollGithub
        ? fetchGithubCached('https://api.github.com/repos/TheWizard1328/Shoppers/releases/tags/apk-latest', cached?.etagRelease)
        : Promise.resolve(null),
    ]);

    const releaseData = releaseRes?.notModified ? null : releaseRes?.json || null;
    let ghInfo = null;
    if (releaseData) {
      const rawDate = releaseData.published_at || releaseData.created_at || null;
      const asset = (releaseData.assets || []).find((a) => a.name && a.name.endsWith('.apk'));
      const m = /v(\d+\.\d+\.\d+)/.exec(asset?.name || '');
      ghInfo = {
        dateStr: rawDate
          ? new Date(rawDate).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
          : (cached?.dateStr || ''),
        buildNumber: Number(releaseData.id ? (/b(\d+)\.apk/.exec(asset?.name || '') || [])[1] : 0) || cached?.buildNumber || null,
        apkUrl: asset?.browser_download_url || null,
        releaseVersion: m ? m[1] : null,
        publishedAt: rawDate,
        etagRelease: releaseRes.etag || cached?.etagRelease || null,
      };
    }

    let ownInfo = null;
    if (own) {
      const rawDate = own.publishedAt || null;
      ownInfo = {
        dateStr: rawDate
          ? new Date(rawDate).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
          : (cached?.dateStr || ''),
        buildNumber: Number(own.buildNumber),
        successCount: Number.isFinite(Number(own.successCount)) ? Number(own.successCount) : (cached?.successCount ?? null),
        apkUrl: own.apkUrl || cached?.apkUrl || null,
        releaseVersion: own.releaseVersion || cached?.releaseVersion || null,
        publishedAt: rawDate || cached?.publishedAt || null,
        etagRelease: cached?.etagRelease || null,
        etagRuns: cached?.etagRuns || null,
      };
    }

    const pickNewest = () => {
      if (ownInfo && ghInfo) {
        const o = Number(ownInfo.buildNumber) || 0;
        const g = Number(ghInfo.buildNumber) || 0;
        if (g > o) return { ...ghInfo, successCount: ownInfo.successCount ?? cached?.successCount ?? null };
        return ownInfo;
      }
      return ownInfo || ghInfo;
    };
    const newest = pickNewest();
    if (newest) {
      saveCachedBuildInfo({ ...newest, successCount: newest.successCount ?? cached?.successCount ?? null });
      emitSharedBuildInfo({ ...newest, successCount: newest.successCount ?? cached?.successCount ?? null });
      // A GitHub-resolved release still needs the successful-run count for the
      // APK digit fallback; the own-origin file already carries it.
      if (pollGithub && (newest === ghInfo || newest.buildNumber === ghInfo?.buildNumber)) {
        const runsRes = await fetchGithubCached('https://api.github.com/repos/TheWizard1328/Shoppers/actions/workflows/build-apk.yml/runs?status=success&per_page=1', cached?.etagRuns);
        const runsData = runsRes?.notModified ? null : runsRes?.json || null;
        if (runsData) {
          // OWNER REPORT (Dec 23 2026): "I keep getting a notification 5 or 6 times today
          // that there's a new APK build but yet the build that keeps downloading is the
          // build I'm currently running, which is build 2.67."
          //
          // ROOT CAUSE: this used to raise the release build number to the newest
          // SUCCESSFUL workflow run_number. Since the APK workflow gained its `decide` job
          // (the guard that skips a build when no Capacitor package moved), a push that
          // changes nothing native still finishes the run as "success" with the build job
          // SKIPPED — runs 439 and 440 both did exactly that, while the newest real APK
          // stayed b438. The run number then outran the APK: 440 > 438 read as "a new APK
          // exists", the download link stayed the b438 asset, the owner installed the build
          // he was already running, and the badge came straight back on the next poll.
          //
          // A run number is not a build. Only a run that actually produced an APK may move
          // the release build number, and both authoritative sources for that are already
          // here: the own-origin apk-release.json (written by the build itself) and the
          // apk-latest release asset name (b<run>). Neither may be overridden by run_number.
          // The own file's successCount is also the real count of built APKs, while the
          // runs API total also counts skipped builds, so it stays a fallback only.
          const successCount = Number.isFinite(Number(runsData.total_count)) ? Number(runsData.total_count) : null;
          const merged = {
            ...newest,
            successCount: newest.successCount ?? successCount ?? null,
            etagRuns: runsRes.etag || null,
          };
          saveCachedBuildInfo(merged);
          emitSharedBuildInfo(merged);
        }
      }
      return;
    }


    // 304 (not modified) → keep the cached value for that endpoint; 200 →
    // take the fresh value. null (rate-limited/error) → also keep cached.
    // Both sources were empty (rate-limited / network error): keep the cached
    // state — the cached build number is still valid for badge comparison.
    } finally {
      _shared.inflight = null;
    }
  })();
  return _shared.inflight;
}

function startSharedPolling() {
  if (_shared.timer) return;
  // Play Store builds still skip it — Google Play manages updates there.
  if (isPlayStoreBuild()) return;
  sharedFetchBuildInfo();
  _shared.timer = setInterval(() => { sharedFetchBuildInfo(); }, POLL_INTERVAL);
}

function stopSharedPolling() {
  if (_shared.timer) {
    clearInterval(_shared.timer);
    _shared.timer = null;
  }
}

export function useLatestApkBuildInfo() {
  // Initialize from cache so the badge shows immediately on mount (before the
  // network fetch completes). This fixes the "badge never appears" issue when
  // GitHub API is rate-limited.
  const [buildInfo, setBuildInfo] = useState(() => _shared.buildInfo || loadCachedBuildInfo());

  useEffect(() => {
    const sub = (next) => setBuildInfo(next || null);
    _shared.subscribers.add(sub);
    // Another mount may have finished a fetch between render and subscribe.
    if (_shared.buildInfo) setBuildInfo(_shared.buildInfo);
    startSharedPolling();
    return () => {
      _shared.subscribers.delete(sub);
      // Keep the shared poller alive only while something is still listening.
      if (_shared.subscribers.size === 0) stopSharedPolling();
    };
  }, []);

  // Display scheme (owner spec Oct 13 2026): vMAJOR.APK_UPDATES.WEB_UPDATES.
  // The RAW buildNumber (workflow run_number) is preserved for the update-arrow
  // comparison logic — only the display label switches to the new scheme.
  const versionLabel = buildInfo?.releaseVersion
    ? `v${buildInfo.releaseVersion}`
    : buildInfo?.buildNumber
      ? formatAppVersion(apkUpdatesFromSuccessCount(buildInfo.successCount))
      : '';

  const buildText = buildInfo
    ? buildInfo.buildNumber
      ? `Built: ${versionLabel} · ${buildInfo.dateStr}`
      : buildInfo.dateStr
        ? `Built: ${buildInfo.dateStr}`
        : ''
    : '';

  // SIDEBAR DISPLAY (owner fix, Oct 21 2026): the OLD versionLabel is baked
  // into the latest APK release asset — it stays frozen at the last APK
  // build's WEB digit (all devices read v1.x.360 while web pushes reached
  // 375). displayVersion keeps the live APK digit but takes the WEB digit
  // from THIS BUNDLE's WEB_VERSION, so every web deploy moves the sidebar
  // on the next reload. (Oct 22: ALL devices use displayVersion — the native
  // APK's WebView loads the live site, so it always runs the current web
  // bundle; the baked installed label is fallback-only.)
  const displayVersion = (() => {
    // APK digit (owner report Oct 22: sidebar jumped to v1.10.x though the
    // latest real APK was v1.9.0): take it from the RELEASE ASSET NAME,
    // the same Oct 19 rule versionLabel uses — the downloadable APK is the
    // truth. The live success count is ALWAYS one ahead of the last baked
    // asset, because a run only appears in the count AFTER it succeeds,
    // while the APK it baked excluded itself. releaseVersion is the primary
    // source; the live count is only the fetch-failure fallback.
    if (buildInfo?.releaseVersion) {
      const mid = Number((buildInfo.releaseVersion.split('.') || [])[1]);
      if (Number.isFinite(mid) && mid > 0) return formatAppVersion(mid);
    }
    return formatAppVersion(apkUpdatesFromSuccessCount(buildInfo?.successCount));
  })();

  return { ...buildInfo, buildText, versionLabel, displayVersion, loaded: !!buildInfo };
}

/**
 * For native Android apps: reads the installed APK version from Capacitor's
 * App.getInfo(). Returns { buildNumber, versionLabel } or null.
 *
 * Web users return null (they don't have an "installed" version).
 */
export function useInstalledAppVersion() {
  const [installed, setInstalled] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      // Dynamically import to avoid bundling Capacitor for web-only users
      try {
        if (!isCapacitorNativeApp() || getCapacitorPlatform() !== 'android') return;
        const { App } = await import('@capacitor/app');
        const info = await App.getInfo();
        const versionStr = info?.version || '';
        // New APKs: "1.<apkUpdates>.<web> (build <run> · date)". Old APKs:
        // "1.0.<run> (date)". Extract the workflow run number from whichever
        // format is installed, then derive the display label under the new
        // scheme (vMAJOR.APK_UPDATES.WEB_UPDATES).
        const buildMatch = /build (\d+)/.exec(versionStr) || /1\.0\.(\d+)/.exec(versionStr);
        const buildNumber = buildMatch ? buildMatch[1] : null;
        if (!cancelled && buildNumber) {
          const versionMatch = /(\d+\.\d+\.\d+)/.exec(versionStr);
          const installedLabel = versionMatch ? `v${versionMatch[1]}` : null;
          setInstalled({ buildNumber, versionLabel: installedLabel || formatAppVersion(0) });
        }
      } catch {
        // Not a native app or Capacitor not available
      }
    };
    run();
    return () => { cancelled = true; };
  }, []);

  return installed;
}