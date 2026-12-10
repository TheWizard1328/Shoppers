// getPublishedBuildInfo — reports the LIVE deployment's version.json.
//
// OWNER REPORT (Oct 31 2026): the sidebar "(+N)" builds-ahead counter read
// (+42) instead of (+1) because it was computed from a baseline stamped only
// when an owner device happened to be open on the live domain — with nobody on
// live the baseline stayed at 0. The honest source of truth is the live
// deployment's own version.json. A browser fetch is blocked by CORS (the live
// host sends no Access-Control-Allow-Origin), so the read happens server-side.
//
// Returns { buildNumber, webVersion, apkDigit, pushCount, buildId, generatedAt, fetchedAt } or
// { error } — the client falls back to its stamped baseline on any failure.

const LIVE_HOSTS = [
  'https://rxdeliver.wizardworxx.com',
  'https://www.wizardworxx.com',
];

// ALLOWLISTED EXTRA HOSTS (owner report Nov 30 2026): the owner's APK and PWA
// both run the PREVIEW path, but the APK's WebView could not read its own
// /version.json (preview auth gate), so the sidebar (+N) fell back to the
// WEB_VERSION digit difference and read (+10) where the PWA read (+21). The
// client can now ask for the RUNNING deployment's version.json by host, read
// server-side. Only these hosts are ever fetched.
const EXTRA_HOSTS = [
  'https://preview--rx-deliver-2408a9d6.base44.app',
  'https://preview-sandbox--68570f3cd01bfa2d2408a9d6.base44.app',
];

Deno.serve(async (req) => {
  try {
    let requestedHost = null;
    try {
      const body = await req.json();
      const raw = String(body?.host || '').trim();
      if (raw) {
        const norm = raw.replace(/\/+$/, '');
        if (EXTRA_HOSTS.includes(norm)) requestedHost = norm;
        else return Response.json({ error: `host not allowed: ${norm}` }, { status: 400 });
      }
    } catch (_) { /* no body — live lookup */ }

    let lastError = null;
    for (const host of (requestedHost ? [requestedHost] : LIVE_HOSTS)) {
      try {
        const res = await fetch(`${host}/version.json?cb=${Date.now()}`, {
          // A browser User-Agent is required: Cloudflare answers a non-browser
          // UA with 1010 on this zone (learned the hard way on rxAssistChat), and
          // a 502 here makes every client fall back to a cached live number.
          headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'Mozilla/5.0 (compatible; RxDeliver/1.0)' },
        });
        if (!res.ok) { lastError = `${host} -> ${res.status}`; continue; }
        const data = await res.json();
        const buildNumber = Number(data?.buildNumber);
        if (!Number.isFinite(buildNumber) || buildNumber <= 0) {
          lastError = `${host} -> no buildNumber in version.json`;
          continue;
        }
        return Response.json({
          buildNumber,
          webVersion: Number(data?.webVersion) || 0,
          // APK digit baked into the PUBLISHED bundle (src/version.js
          // BAKED_APK_DIGIT). Owner report Nov 6 2026: the live row under the
          // preview version never rendered because this function dropped the
          // field, so every client received no digit and showed nothing.
          apkDigit: Number(data?.apkDigit) || 0,
          pushCount: Number(data?.pushCount) || 0,
          // Web-bundle fingerprint (Dec 10 2026). Lets a device tell a real web
          // change from a backend-only push without trusting the commit count.
          bundleHash: data?.bundleHash || null,
          buildId: data?.buildId || null,
          generatedAt: data?.generatedAt || null,
          host,
          fetchedAt: new Date().toISOString(),
        });
      } catch (err) {
        lastError = `${host} -> ${err?.message || err}`;
      }
    }
    return Response.json({ error: lastError || 'live version.json unavailable' }, { status: 502 });
  } catch (err) {
    return Response.json({ error: String(err?.message || err) }, { status: 500 });
  }
});
