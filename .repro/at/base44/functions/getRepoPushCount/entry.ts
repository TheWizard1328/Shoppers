// getRepoPushCount — the repo's current HEAD commit count, straight from GitHub.
//
// OWNER REPORT (Nov 30 2026): after the APK build reset WEB_VERSION to 0, the
// owner's APK showed no (+N) at all while the PWA showed one. The APK cannot
// read its own /version.json (Base44's preview auth gate 401s a WebView) and
// its baked push count is stamped at build time, so it lagged the deployment
// by the workflow's own commit. GitHub knows the real number and needs no
// preview auth, so both the APK and the PWA can read the same value here.
//
// The commit list's Link header carries rel="last" = total commit pages, and
// with per_page=1 that page number IS the commit count. Cached 5 minutes in
// module scope so a handful of devices never burn the unauthenticated quota.

import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

const OWNER = 'TheWizard1328';
const REPO = 'Shoppers';
// OWNER REPORT (Nov 30 2026 19:38): the phone showed "fn getRepoPushCount ·
// POST github 403" in the issue balloon. The unauthenticated GitHub API allows
// 60 requests/hour PER IP and the app's serverless egress shares one, so bursts
// of device polls exhausted it and every later call answered 502 — an error on
// the owner's screen and no (+N) badge.
//
// Three changes: a token is used when the workspace has one (5000/hr), the TTL
// is 15 minutes instead of 5, and the last good count is PERSISTED in AppSettings
// so a cold instance or a rate-limited window still answers 200 with the last
// known number instead of an error.
const TTL_MS = 15 * 60 * 1000;
const CACHE_KEY = 'repo_push_count_cache';

let cache = { at: 0, payload: null };

async function fetchCount() {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/commits?per_page=1&sha=main`;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'rxdeliver-push-count',
  };
  // Optional: a workspace secret lifts the 60/hr anonymous limit to 5000/hr.
  const token = Deno.env.get('GITHUB_TOKEN') || Deno.env.get('GH_PAT') || Deno.env.get('GITHUB_PAT');
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) return { error: `github ${res.status}` };
  const link = res.headers.get('link') || '';
  const m = /[?&]page=(\d+)>;\s*rel="last"/.exec(link);
  const count = m ? Number(m[1]) : 0;
  const rows = await res.json().catch(() => []);
  const sha = Array.isArray(rows) && rows[0]?.sha ? String(rows[0].sha).slice(0, 9) : null;
  if (!Number.isFinite(count) || count <= 0) return { error: 'no link header' };
  return { pushCount: count, sha, fetchedAt: new Date().toISOString() };
}

Deno.serve(async (req) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  };
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  const now = Date.now();
  const base44 = createClientFromRequest(req);

  const readPersisted = async () => {
    try {
      const rows = await base44.asServiceRole.entities.AppSettings.filter({ setting_key: CACHE_KEY });
      const row = Array.isArray(rows) ? rows[0] : rows;
      const parsed = row?.setting_value ? JSON.parse(row.setting_value) : null;
      if (parsed && Number(parsed.pushCount) > 0) return { row, payload: parsed };
    } catch (_) { /* fall through */ }
    return null;
  };
  const writePersisted = async (row, payload) => {
    try {
      const value = JSON.stringify(payload);
      if (row?.id) await base44.asServiceRole.entities.AppSettings.update(row.id, { setting_value: value });
      else await base44.asServiceRole.entities.AppSettings.create({ setting_key: CACHE_KEY, setting_value: value });
    } catch (_) { /* cache only */ }
  };

  if (cache.payload && now - cache.at < TTL_MS) {
    return Response.json({ ...cache.payload, cached: true }, { headers: cors });
  }

  // PERSISTED CACHE (survives cold starts and multi-instance scaling, which is
  // what let the anonymous GitHub quota run out).
  const persisted = await readPersisted();
  if (persisted) {
    const at = Date.parse(persisted.payload.fetchedAt || '') || 0;
    if (at && now - at < TTL_MS) {
      cache = { at, payload: persisted.payload };
      return Response.json({ ...persisted.payload, cached: true }, { headers: cors });
    }
  }

  try {
    const data = await fetchCount();
    if (data?.pushCount) {
      cache = { at: now, payload: data };
      await writePersisted(persisted?.row, data);
      return Response.json({ ...data, cached: false }, { headers: cors });
    }
    if (cache.payload) return Response.json({ ...cache.payload, cached: true, stale: true }, { headers: cors });
    // Rate limited or GitHub down: answer with the last good number as a normal
    // 200 so no device shows an error balloon and the (+N) badge keeps working.
    if (persisted) return Response.json({ ...persisted.payload, cached: true, stale: true }, { headers: cors });
    return Response.json({ error: data?.error || 'unavailable' }, { status: 502, headers: cors });
  } catch (err) {
    if (cache.payload) return Response.json({ ...cache.payload, cached: true, stale: true }, { headers: cors });
    if (persisted) return Response.json({ ...persisted.payload, cached: true, stale: true }, { headers: cors });
    return Response.json({ error: String(err?.message || err) }, { status: 502, headers: cors });
  }
});
