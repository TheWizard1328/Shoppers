import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { updates, silent } = await req.json();
    if (!Array.isArray(updates) || updates.length === 0) {
      return Response.json({ error: 'updates must be a non-empty array' }, { status: 400 });
    }
    const useSilent = silent === true;

    // Validate each update has id + data
    const valid = updates.every(u => u && typeof u.id === 'string' && u.data && typeof u.data === 'object');
    if (!valid) {
      return Response.json({ error: 'Each update must have { id: string, data: object }' }, { status: 400 });
    }

    // CRITICAL: Use USER-SCOPED writes (not asServiceRole) so each update triggers
    // a WebSocket broadcast to all connected devices. The previous asServiceRole
    // bulkUpdate silently updated the database WITHOUT triggering WS events,
    // causing remote devices to never receive the optimizer's stop_order, ETA,
    // polyline, and transport_mode updates. This was the root cause of the
    // 3-minute delay for Start Delivery data to appear on other devices.
    //
    // We use individual base44.entities.Delivery.update() calls in parallel
    // (Promise.allSettled) instead of asServiceRole.bulkUpdate() to ensure each
    // record's WS broadcast fires. The performance impact is acceptable
    // (N parallel HTTP calls vs 1 bulk call) — typical routes have 5-20 stops.
    //
    // SILENT MODE (Oct 5 2026, owner request: "Start button should push ONE final
    // WebSocket broadcast like Accept All"): when silent===true, writes go through
    // asServiceRole instead — service-role writes do NOT trigger WS broadcasts.
    // Used for a flow's INTERMEDIATE writes (Start button status + renumber sync)
    // where the caller commits a single user-scoped broadcast at the END
    // (the route-optimization coordinator's final bulkUpdateDeliveries commit),
    // so other devices receive one complete update instead of watching partial
    // states re-render stop orders/polylines several times.
    const client = useSilent ? base44.asServiceRole : base44;

    // ── DEMO MODE (owner request Dec 22 2026) ────────────────────────────────
    // "I need the demo mode to run just like the regular mode when it comes to the
    // Route optimizer and the Manual Route optimizer FAB too."
    // Reads in the app already resolve Delivery -> DemoRoute for a user in demo
    // mode, so the optimizer sequenced DemoRoute rows — but this commit still
    // addressed the real Delivery entity with those ids, so every write failed and
    // the next pull restored the old stop_order (the FAB looked like a no-op).
    // The target is resolved once per call from the caller's own DemoSettings row.
    let target: any = client.entities.Delivery;
    let demoMode = false;
    try {
      const demoRows = await base44.asServiceRole.entities.DemoSettings.filter({ user_id: user.id });
      demoMode = demoRows?.[0]?.is_demo_mode_active === true;
      if (demoMode && client.entities.DemoRoute) target = client.entities.DemoRoute;
    } catch (_) { /* not demo: keep the real entity */ }

    const results = await Promise.allSettled(
      updates.map(u =>
        target.update(u.id, u.data)
      )
    );

    let succeeded = results.filter(r => r.status === 'fulfilled').length;
    let failedIds = updates.filter((_, i) => results[i].status === 'rejected').map(u => u.id);

    // ── SEQUENTIAL RETRY (owner report Nov 5 2026: Accept All of 10 Hamptons
    // stops committed only 1, then 7 on a second try). The parallel writes above
    // race each other under load and some are rejected; the caller only saw
    // HTTP 200 with success:true, so a partial commit looked complete. Failed
    // ids are now retried ONE AT A TIME with a short gap, and whatever still
    // fails is reported in failedIds so the caller can verify and retry.
    if (failedIds.length > 0) {
      const byId = new Map(updates.map(u => [u.id, u]));
      const still = [];
      for (const id of failedIds) {
        const u = byId.get(id);
        if (!u) continue;
        try {
          await target.update(u.id, u.data);
        } catch (_) {
          still.push(id);
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      succeeded = updates.length - still.length;
      failedIds = still;
    }
    const failed = failedIds.length;

    if (demoMode) {
      console.log(`[bulkUpdateDeliveries] demo mode — ${succeeded}/${updates.length} DemoRoute updates committed`);
    }

    if (failed > 0) {
      console.warn(`[bulkUpdateDeliveries] ${failed}/${updates.length} updates failed`);
      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          console.warn(`[bulkUpdateDeliveries] Failed for ${updates[i].id}:`, r.reason?.message || r.reason);
        }
      });
    }

    return Response.json({ success: failed === 0, updatedCount: succeeded, failedCount: failed, failedIds, silent: useSilent });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});
