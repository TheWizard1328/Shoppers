import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

// Read-only diagnostic reader (owner report Dec 1 2026). Returns the
// RemoteLogEntry rows whose message matches a pattern, so a client-side decline
// or churn loop can be read server-side - Robert cannot send logs from his
// phone. Default pattern is the turn auto-zoom pair; pass ?pattern= for others
// (letters, digits, spaces, [ ] | . _ - only). No writes.
const SAFE = /^[A-Za-z0-9 \[\]._|:/-]{1,120}$/;

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const url = new URL(req.url);
    const hours = Math.min(12, Math.max(0.25, Number(url.searchParams.get('hours') || 2)));
    const raw = String(url.searchParams.get('pattern') || 'HeadsUp|TurnAutoZoom');
    if (!SAFE.test(raw)) return Response.json({ error: 'pattern not allowed' }, { status: 400 });
    const re = new RegExp(raw);
    const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();

    const rows = await base44.entities.RemoteLogEntry.list('-created_date', 5000);
    const list = Array.isArray(rows) ? rows : (Array.isArray(rows?.data) ? rows.data : []);
    const hits = list
      .filter((r) => r && String(r.created_date || '') >= since && re.test(String(r.message || '')))
      .slice(0, 250)
      .map((r) => ({
        t: r.created_date,
        dev: (r.metadata && r.metadata.device_name) || String(r.device_identifier || '?').slice(0, 12),
        who: r.user_name || r.user_id || '?',
        level: r.level,
        m: String(r.message || '').split('\n')[0].slice(0, 240),
      }));

    // Group by message shape so a repeating loop is obvious at a glance.
    const shapes = {};
    for (const h of hits) {
      const key = h.m.replace(/[0-9a-f]{20,}/gi, '<id>').replace(/\d+/g, 'N').slice(0, 110);
      shapes[key] = shapes[key] || { n: 0, devs: {}, sample: h.m };
      shapes[key].n += 1;
      shapes[key].devs[h.dev] = (shapes[key].devs[h.dev] || 0) + 1;
    }
    const summary = Object.entries(shapes)
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 12)
      .map(([shape, v]) => ({ n: v.n, devs: v.devs, sample: v.sample }));

    return Response.json({ window_hours: hours, pattern: raw, matches: hits.length, summary, hits: hits.slice(0, 60) });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
