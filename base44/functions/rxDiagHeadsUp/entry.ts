import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

// Read-only diagnostic (owner report Dec 1 2026: the turn auto-zoom never
// rotates or zooms into a corner although the map is in Phase 2). Pulls the
// throttled warn-only beacons the client emits ('[HeadsUp] held ...' from
// DeliveryMap and '[TurnAutoZoom] idle ...' from Dashboard) so the exact gate
// that declined the preview can be read server-side. No writes.
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const url = new URL(req.url);
    const hours = Math.min(12, Math.max(0.25, Number(url.searchParams.get('hours') || 2)));
    const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    const rows = await base44.entities.RemoteLogEntry.list('-created_date', 4000);
    const list = Array.isArray(rows) ? rows : (Array.isArray(rows?.data) ? rows.data : []);
    const hits = list
      .filter((r) => r && String(r.created_date || '') >= since)
      .filter((r) => /HeadsUp|TurnAutoZoom/.test(String(r.message || '')))
      .slice(0, 200)
      .map((r) => ({
        t: r.created_date,
        dev: (r.metadata && r.metadata.device_name) || String(r.device_identifier || '?').slice(0, 12),
        level: r.level,
        m: String(r.message || '').split('\n')[0].slice(0, 220),
      }));
    return Response.json({ window_hours: hours, matches: hits.length, hits });
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 });
  }
});
