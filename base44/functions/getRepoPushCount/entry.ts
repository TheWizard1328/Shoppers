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

const OWNER = 'TheWizard1328';
const REPO = 'Shoppers';
const TTL_MS = 5 * 60 * 1000;

let cache = { at: 0, payload: null };

async function fetchCount() {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/commits?per_page=1&sha=main`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'rxdeliver-push-count',
    },
  });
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
  if (cache.payload && now - cache.at < TTL_MS) {
    return Response.json({ ...cache.payload, cached: true }, { headers: cors });
  }
  try {
    const data = await fetchCount();
    if (data?.pushCount) {
      cache = { at: now, payload: data };
      return Response.json({ ...data, cached: false }, { headers: cors });
    }
    if (cache.payload) return Response.json({ ...cache.payload, cached: true, stale: true }, { headers: cors });
    return Response.json({ error: data?.error || 'unavailable' }, { status: 502, headers: cors });
  } catch (err) {
    if (cache.payload) return Response.json({ ...cache.payload, cached: true, stale: true }, { headers: cors });
    return Response.json({ error: String(err?.message || err) }, { status: 502, headers: cors });
  }
});
