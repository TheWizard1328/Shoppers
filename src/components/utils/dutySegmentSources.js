/**
 * dutySegmentSources — how each on-duty segment was opened and closed.
 *
 * OWNER REQUESTS (Dec 3 2026): colour code the segments by how the duty status
 * was toggled, show the legend ONLY in the admin Edit Activity Segments dialog
 * (never on the main driver activity page), and "combine as many of them into
 * similar actions so there's less confusion as to where the switch was
 * triggered" — hence five buckets, one per kind of trigger.
 *
 * DriverDailyActivity.activity_segments only carry start_time / end_time / tot.
 * The reason lives in DutyStatusLog (w11): one row per real duty-status change
 * with from_status, to_status, source, reason and an effective time
 * (anchor_time when the change was backdated, else changed_at).
 *
 * A segment is on-duty time, so:
 *   its START is the DutyStatusLog row whose to_status is 'on_duty'
 *   its END   is the row whose from_status is 'on_duty' (leaving on duty)
 * Times are matched in Edmonton wall-clock minutes-of-day, because segments are
 * stored as naive wall-clock strings and the backend rounds segment boundaries
 * to the 5-minute mark, so an exact timestamp match is never available.
 */
import { base44 } from '@/api/base44Client';
import { edmontonWallHM } from '@/components/utils/albertaTime';

const MATCH_TOLERANCE_MIN = 20;

// OWNER (Dec 3 2026, third pass): "let's try to combine as many of them into
// similar actions so there's less confusion as to where the switch was
// triggered." Five buckets, one per KIND of trigger. The exact rule and the
// exact actor stay in the reason line beside each segment, so nothing is lost:
//   Manual toggle   manual_toggle, admin_toggle_for_driver, offline_replay
//                   (same switch: the toggle was tapped; the reason says by whom)
//   Start clicked   stop_start, start_delivery
//   Auto on duty    auto_arrival, auto_idle_resume (the phone noticed)
//   Auto break      auto_idle_break
//   Auto off duty   auto_idle_offduty, auto_idle_departure, route_finished,
//                   cod_save, complete_queue, route_deleted (every automatic
//                   way a shift ends; the reason names the rule)
export const LEGEND_ITEMS = [
  {
    key: 'manual',
    label: 'Manual toggle',
    sources: ['manual_toggle', 'admin_toggle_for_driver', 'offline_replay'],
    hex: '#2563eb',
    dot: 'bg-blue-600',
    text: 'text-blue-700 dark:text-blue-300'
  },
  {
    key: 'start_clicked',
    label: 'Start clicked',
    sources: ['stop_start', 'start_delivery'],
    hex: '#0d9488',
    dot: 'bg-teal-600',
    text: 'text-teal-700 dark:text-teal-300'
  },
  {
    key: 'auto_on_duty',
    label: 'Auto on duty',
    sources: ['auto_arrival', 'auto_idle_resume', 'stop_complete'],
    hex: '#16a34a',
    dot: 'bg-green-600',
    text: 'text-green-700 dark:text-green-300'
  },
  {
    key: 'auto_break',
    label: 'Auto break',
    sources: ['auto_idle_break'],
    hex: '#f59e0b',
    dot: 'bg-amber-500',
    text: 'text-amber-700 dark:text-amber-300'
  },
  {
    key: 'auto_off',
    label: 'Auto off duty',
    sources: ['auto_idle_offduty', 'auto_idle_departure', 'route_finished', 'cod_save', 'complete_queue', 'route_deleted'],
    hex: '#a855f7',
    dot: 'bg-purple-500',
    text: 'text-purple-700 dark:text-purple-300'
  }
];

// Fallback for a segment whose change was never logged (before w11).
export const UNRECORDED = {
  key: 'unknown',
  label: 'Not recorded',
  hex: '#cbd5e1',
  dot: 'bg-slate-300',
  text: 'text-slate-500 dark:text-slate-400'
};

const BUCKET_BY_SOURCE = (() => {
  const map = {};
  LEGEND_ITEMS.forEach((item) => {
    item.sources.forEach((src) => { map[src] = item; });
  });
  return map;
})();

/** Raw DutyStatusLog source -> one of the ten legend buckets (grey when unlogged). */
export const sourceMeta = (source) => BUCKET_BY_SOURCE[source] || UNRECORDED;

const edmDateOf = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' });
};

const wallMinutesOf = (iso) => {
  const hm = edmontonWallHM(iso);
  return hm ? hm.h * 60 + hm.m : null;
};

/** Effective moment of a log row: the backdated anchor when one was supplied. */
const effectiveIso = (row) => row?.anchor_time || row?.changed_at || null;

/**
 * Load every DutyStatusLog row that lands on the given Edmonton date.
 * Wide UTC window, then filtered locally by the Edmonton calendar date so DST
 * never drops the first or last hour of a shift.
 */
export async function loadDutyStatusLogsForDate(dateKey) {
  if (!dateKey) return [];
  const noon = Date.parse(`${dateKey}T12:00:00Z`);
  if (Number.isNaN(noon)) return [];
  const from = new Date(noon - 36 * 3600 * 1000).toISOString();
  const to = new Date(noon + 36 * 3600 * 1000).toISOString();
  let rows = [];
  try {
    rows = await base44.entities.DutyStatusLog.filter({
      changed_at: { $gte: from, $lte: to }
    });
  } catch (_) {
    // Table not deployed yet, or the range query was rejected: no reasons to show.
    return [];
  }
  return (rows || []).filter((r) => edmDateOf(effectiveIso(r)) === dateKey);
}

/**
 * Match segments to the log rows that opened and closed them.
 * Returns one entry per segment: { open, close } where each is
 * { source, reason, minutes, row } or null.
 */
export function annotateSegments(segments, logs) {
  const segs = Array.isArray(segments) ? segments : [];
  const opens = [];
  const closes = [];
  (logs || []).forEach((row) => {
    const minutes = wallMinutesOf(effectiveIso(row));
    if (minutes == null) return;
    if (row.to_status === 'on_duty') {
      opens.push({ minutes, row, source: row.source || 'unknown', reason: row.reason || '' });
    } else if (row.from_status === 'on_duty') {
      closes.push({ minutes, row, source: row.source || 'unknown', reason: row.reason || '' });
    }
  });

  const takeNearest = (pool, target) => {
    if (target == null) return null;
    let bestIdx = -1;
    let bestDelta = Infinity;
    pool.forEach((cand, idx) => {
      if (cand.used) return;
      const delta = Math.abs(cand.minutes - target);
      if (delta < bestDelta) { bestDelta = delta; bestIdx = idx; }
    });
    if (bestIdx === -1 || bestDelta > MATCH_TOLERANCE_MIN) return null;
    pool[bestIdx].used = true;
    return pool[bestIdx];
  };

  return segs.map((seg) => {
    const startMin = wallMinutesOf(seg?.start_time);
    const endMin = wallMinutesOf(seg?.end_time);
    return {
      open: takeNearest(opens, startMin),
      close: takeNearest(closes, endMin)
    };
  });
}

/** Convenience: Map of DriverDailyActivity record id -> annotations. */
export function buildAnnotationMap(records, logs) {
  const byDriver = new Map();
  (logs || []).forEach((row) => {
    if (!row?.driver_id) return;
    if (!byDriver.has(row.driver_id)) byDriver.set(row.driver_id, []);
    byDriver.get(row.driver_id).push(row);
  });
  const map = new Map();
  (records || []).forEach((rec) => {
    if (!rec?.id) return;
    map.set(rec.id, annotateSegments(rec.activity_segments, byDriver.get(rec.driver_id) || []));
  });
  return map;
}

/** "Manual · driver flipped the toggle" */
export function describeSource(entry) {
  if (!entry) return null;
  const meta = sourceMeta(entry.source);
  return entry.reason ? `${meta.label} · ${entry.reason}` : meta.label;
}
