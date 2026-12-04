import { createClientFromRequest } from 'npm:@base44/sdk@0.8.43';

// Normalizes Delivery.driver_name so it always comes from AppUser.user_name
// (the Data → AppUser name), never from the platform Users.name/full_name.
//
// OWNER RULE (Dec 4 2026): "Robert T" becomes "Robert", "Sandy W" becomes
// "Sandy". The AppUser record is the source of truth; the platform user name is
// only a fallback when no AppUser can be resolved for that driver_id.
//
// Resolution order for a delivery:
//   1. AppUser.user_name where AppUser.user_id === delivery.driver_id
//   2. AppUser.user_name where AppUser.id === delivery.driver_id (legacy rows
//      that stored the record id instead of the auth id)
//   3. platform User.full_name for driver_id (fallback only)
//   4. the existing driver_name with a trailing single-letter initial removed
//      ("Sandy W" → "Sandy"), which is the class of value this cleans up
//   5. the existing driver_name unchanged
//
// Admin only. Paged and paced. Re-run until has_more is false.

const stripTrailingInitial = (name: string): string => {
  const s = String(name || '').trim();
  const m = /^(.*\S)\s+[A-Za-z]\.?$/.exec(s);
  return m && m[1].trim().length >= 2 ? m[1].trim() : s;
};

export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Forbidden — admin only' }, { status: 403 });

    const serviceRole = base44.asServiceRole;

    let payload: any = {};
    try { payload = await req.json(); } catch (_) {}
    const dryRun = payload?.dryRun === true;

    // AppUser lookup tables (both id shapes are in use across the app)
    const appUsers = await serviceRole.entities.AppUser.list(undefined, 2000);
    const byUserId = new Map<string, any>();
    const byRecordId = new Map<string, any>();
    for (const au of appUsers as any[]) {
      if (!au?.user_name) continue;
      if (au.user_id) byUserId.set(String(au.user_id), au);
      if (au.id) byRecordId.set(String(au.id), au);
    }

    // Platform users, used only when no AppUser resolves
    let users: any[] = [];
    try {
      users = await serviceRole.entities.User.list(undefined, 2000);
    } catch (_) {
      users = [];
    }
    const platformNameById = new Map<string, string>();
    for (const u of users as any[]) {
      const name = u?.full_name || u?.name || '';
      if (u?.id && name) platformNameById.set(String(u.id), name);
    }

    const stats = {
      processed: 0,
      updated: 0,
      alreadyCorrect: 0,
      resolvedFromAppUser: 0,
      resolvedFromPlatform: 0,
      resolvedFromInitialStrip: 0,
      unresolved: 0,
      samples: [] as Array<{ from: string; to: string }>,
      batches: 0,
    };

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const MAX_PAGES = 25;   // bounded per run so one invocation cannot stampede
    const PAGE_SIZE = 200;
    let skip = 0;
    let pages = 0;
    let hasMore = true;

    while (hasMore && pages < MAX_PAGES) {
      const records = await serviceRole.entities.Delivery.list('-delivery_date', PAGE_SIZE, skip);
      if (!records || records.length === 0) { hasMore = false; break; }
      skip += records.length;

      const updates: Array<{ id: string; driver_name: string }> = [];

      for (const d of records as any[]) {
        stats.processed++;
        const current = String(d?.driver_name || '').trim();
        const driverId = d?.driver_id ? String(d.driver_id) : '';

        let desired = '';
        let source = '';
        if (driverId) {
          const au = byUserId.get(driverId) || byRecordId.get(driverId);
          if (au?.user_name) { desired = String(au.user_name).trim(); source = 'app_user'; }
          else if (platformNameById.has(driverId)) {
            desired = stripTrailingInitial(platformNameById.get(driverId)!);
            source = 'platform';
          }
        }
        if (!desired && current) {
          const stripped = stripTrailingInitial(current);
          if (stripped && stripped !== current) { desired = stripped; source = 'strip'; }
        }
        if (!desired) { stats.unresolved++; continue; }
        if (desired === current) { stats.alreadyCorrect++; continue; }

        if (source === 'app_user') stats.resolvedFromAppUser++;
        else if (source === 'platform') stats.resolvedFromPlatform++;
        else stats.resolvedFromInitialStrip++;

        if (stats.samples.length < 12) stats.samples.push({ from: current || '(blank)', to: desired });
        updates.push({ id: d.id, driver_name: desired });
      }

      if (updates.length > 0 && !dryRun) {
        await serviceRole.entities.Delivery.bulkUpdate(updates);
        stats.updated += updates.length;
      } else if (dryRun) {
        stats.updated += updates.length;
      }

      stats.batches++;
      pages++;
      await sleep(150);
      hasMore = records.length === PAGE_SIZE;
    }

    return Response.json({
      success: true,
      dry_run: dryRun,
      ...stats,
      app_users_indexed: byUserId.size,
      platform_users_indexed: platformNameById.size,
      has_more: hasMore,
    });
  } catch (error) {
    return Response.json({ error: (error as Error).message }, { status: 500 });
  }
}
