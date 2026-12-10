import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

// ─────────────────────────────────────────────────────────────────────────────
// repairRouteNumbering — enforce 1..N stop_order per driver per day, server-side.
//
// WHY THIS EXISTS (Dec 10 2026)
// The client re-stamp in routeOptimizationCoordinator (Step 1a) numbers only the
// rows the DEVICE can see: resolvedDeliveries plus the engine's writeBatch. Any
// row outside that view — added by another device, a transfer, or a retry landing
// after the read — keeps its stale number, and the next run's block collides with
// it. That is exactly how 7-8 December ended up with two rows each holding 1, 2, 3
// and 4 while 12, 15, 23 and 29 sat empty. A client cannot fix this: it does not
// hold the complete route. This function reads the whole route from the database.
//
// OWNER RULES ENCODED HERE
//   1. Order by actual delivery time. Rows with no actual time keep their current
//      relative order and sort AFTER the timed ones.
//   2. The route is numbered 1..N with no gaps and no repeats.
//   3. Write ONLY the rows whose number actually changed. Untouched rows are
//      never rewritten.
//   4. Rows pinned at stop_order -1 are left alone (master-trail convention).
//
// SAFETY
//   dry_run DEFAULTS TO TRUE. Nothing is written unless the caller passes
//   { dry_run: false }. The nightly workflow passes it explicitly.
//   Only stop_order is ever written: never status, isNextDelivery, tracking_number
//   or transport_mode.
//
// Params: { date?: 'YYYY-MM-DD', days?: number, dry_run?: boolean }
//   date  anchor day, default Edmonton today
//   days  how many days back from the anchor to sweep, default 3, max 31
// ─────────────────────────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(status: number, message: string) { super(message); this.status = status; }
}

// Scheduled workflow calls arrive unauthenticated (service context) and must be
// allowed; a signed-in human must be an admin.
const requireAdminIfAuthenticated = async (b44: any) => {
  const ok = await b44.auth.isAuthenticated().catch(() => false);
  if (!ok) return null;
  const u = await b44.auth.me().catch(() => null);
  if (u?.role !== 'admin') throw new HttpError(403, 'Forbidden: Admin access required');
  return u;
};

function edmontonTodayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function shiftDay(key: string, delta: number) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

const PAGE = 2000;
const WRITE_CHUNK = 200;

Deno.serve(async (req) => {
  try {
    const b44 = createClientFromRequest(req);
    await requireAdminIfAuthenticated(b44);

    const body = await req.json().catch(() => ({}));
    const dryRun = body?.dry_run !== false; // SAFE DEFAULT: report only
    const anchor = /^\d{4}-\d{2}-\d{2}$/.test(String(body?.date || ''))
      ? String(body.date)
      : edmontonTodayKey();
    const days = Math.max(1, Math.min(31, Number(body?.days) || 3));

    const db = b44.asServiceRole.entities;
    const report: any[] = [];
    let totalChanged = 0;

    for (let i = 0; i < days; i++) {
      const date = shiftDay(anchor, -i);
      let rows: any[] = [];
      try {
        rows = await db.Delivery.filter({ delivery_date: date }, '-created_date', PAGE);
      } catch (err: any) {
        report.push({ date, error: String(err?.message || err) });
        continue;
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        report.push({ date, rows: 0 });
        continue;
      }

      const byDriver = new Map<string, any[]>();
      for (const r of rows) {
        if (!r?.id) continue;
        const key = String(r.driver_id || 'unassigned');
        if (!byDriver.has(key)) byDriver.set(key, []);
        byDriver.get(key)!.push(r);
      }

      const updates: any[] = [];
      const groups: any[] = [];

      for (const [driverId, list] of byDriver) {
        // Rule 4: leave -1 pinned rows alone.
        const numbered = list.filter((r) => Number(r.stop_order) !== -1);
        const pinnedSkipped = list.length - numbered.length;

        // Rule 1: actual time first, then current order, then creation, then id.
        const order = numbered.slice().sort((a, b) => {
          const at = String(a.actual_delivery_time || '');
          const bt = String(b.actual_delivery_time || '');
          const aTimed = at.length >= 10;
          const bTimed = bt.length >= 10;
          if (aTimed && bTimed && at !== bt) return at < bt ? -1 : 1;
          if (aTimed && !bTimed) return -1;
          if (!aTimed && bTimed) return 1;
          const ao = Number.isFinite(Number(a.stop_order)) ? Number(a.stop_order) : 9999;
          const bo = Number.isFinite(Number(b.stop_order)) ? Number(b.stop_order) : 9999;
          if (ao !== bo) return ao - bo;
          const ac = String(a.created_date || '');
          const bc = String(b.created_date || '');
          if (ac !== bc) return ac < bc ? -1 : 1;
          return String(a.id) < String(b.id) ? -1 : 1;
        });

        const before = numbered.map((r) => Number(r.stop_order));
        const duplicates = before.length - new Set(before).size;
        let changed = 0;

        // Rule 2 + 3: number 1..N, collect only the rows that actually move.
        order.forEach((r, idx) => {
          const target = idx + 1;
          if (Number(r.stop_order) !== target) {
            changed++;
            updates.push({ id: r.id, stop_order: target });
          }
        });

        if (changed > 0 || duplicates > 0) {
          groups.push({
            driver_id: driverId,
            driver_name: list.find((r) => r.driver_name)?.driver_name || undefined,
            rows: list.length,
            duplicates,
            changed,
            pinned_skipped: pinnedSkipped,
          });
        }
      }

      if (updates.length > 0 && !dryRun) {
        for (let j = 0; j < updates.length; j += WRITE_CHUNK) {
          await db.Delivery.bulkUpdate(updates.slice(j, j + WRITE_CHUNK));
        }
      }

      totalChanged += updates.length;
      report.push({
        date,
        rows: rows.length,
        would_change: updates.length,
        applied: dryRun ? 0 : updates.length,
        groups,
      });
    }

    const clean = totalChanged === 0;
    if (!clean && !dryRun) {
      console.warn(`[repairRouteNumbering] repaired ${totalChanged} stop_order row(s) from ${anchor} back ${days} day(s)`);
    }

    return Response.json({
      ok: true,
      dry_run: dryRun,
      anchor,
      days,
      total_changed: totalChanged,
      clean,
      report,
    });
  } catch (err: any) {
    const status = err instanceof HttpError ? err.status : 500;
    return Response.json({ error: String(err?.message || err) }, { status });
  }
});
