/**
 * dutySegmentSources — how each on-duty segment was opened and closed.
 *
 * OWNER REQUEST (Dec 3 2026): "Add a legend and a color code system onto the
 * driver activity page or dialogue pop up so that when I go in and edit the
 * driver activity segments I can see each segments reason for how they were
 * toggled from each segment start and end time."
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

// One colour per source. Kept as explicit hex so the timeline bar, the dots and
// the legend can never drift apart.
export const SOURCE_META = {
  manual_toggle: {
    label: 'Manual toggle',
    short: 'Manual',
    hex: '#2563eb',
    dot: 'bg-blue-600',
    text: 'text-blue-700 dark:text-blue-300',
    chip: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950 dark:text-blue-300 dark:border-blue-800'
  },
  auto_idle_break: {
    label: 'Auto break check (parked on duty)',
    short: 'Auto break',
    hex: '#f59e0b',
    dot: 'bg-amber-500',
    text: 'text-amber-700 dark:text-amber-300',
    chip: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800'
  },
  auto_idle_resume: {
    label: 'Auto back on duty (movement)',
    short: 'Auto resume',
    hex: '#10b981',
    dot: 'bg-emerald-500',
    text: 'text-emerald-700 dark:text-emerald-300',
    chip: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800'
  },
  auto_idle_offduty: {
    label: 'Auto off duty (parked, no stops left)',
    short: 'Auto off',
    hex: '#a855f7',
    dot: 'bg-purple-500',
    text: 'text-purple-700 dark:text-purple-300',
    chip: 'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950 dark:text-purple-300 dark:border-purple-800'
  },
  auto_idle_departure: {
    label: 'Auto off duty (left the last stop)',
    short: 'Left last stop',
    hex: '#7c3aed',
    dot: 'bg-violet-600',
    text: 'text-violet-700 dark:text-violet-300',
    chip: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950 dark:text-violet-300 dark:border-violet-800'
  },
  auto_arrival: {
    label: 'Arrival at a stop',
    short: 'Arrival',
    hex: '#06b6d4',
    dot: 'bg-cyan-500',
    text: 'text-cyan-700 dark:text-cyan-300',
    chip: 'bg-cyan-50 text-cyan-700 border-cyan-200 dark:bg-cyan-950 dark:text-cyan-300 dark:border-cyan-800'
  },
  stop_start: {
    label: 'Start / Restart a stop',
    short: 'Stop start',
    hex: '#0d9488',
    dot: 'bg-teal-600',
    text: 'text-teal-700 dark:text-teal-300',
    chip: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950 dark:text-teal-300 dark:border-teal-800'
  },
  start_delivery: {
    label: 'Start delivery',
    short: 'Start',
    hex: '#14b8a6',
    dot: 'bg-teal-400',
    text: 'text-teal-700 dark:text-teal-300',
    chip: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950 dark:text-teal-300 dark:border-teal-800'
  },
  stop_complete: {
    label: 'Stop completed',
    short: 'Complete',
    hex: '#0f766e',
    dot: 'bg-teal-800',
    text: 'text-teal-800 dark:text-teal-200',
    chip: 'bg-teal-50 text-teal-800 border-teal-200 dark:bg-teal-950 dark:text-teal-200 dark:border-teal-800'
  },
  route_finished: {
    label: 'Route finished (off duty)',
    short: 'Route done',
    hex: '#475569',
    dot: 'bg-slate-600',
    text: 'text-slate-700 dark:text-slate-300',
    chip: 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-600'
  },
  cod_save: {
    label: 'COD save finished the route',
    short: 'COD done',
    hex: '#334155',
    dot: 'bg-slate-700',
    text: 'text-slate-700 dark:text-slate-300',
    chip: 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-600'
  },
  route_deleted: {
    label: 'Route deleted (off duty)',
    short: 'Deleted',
    hex: '#64748b',
    dot: 'bg-slate-500',
    text: 'text-slate-600 dark:text-slate-400',
    chip: 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-600'
  },
  complete_queue: {
    label: 'Queued completion',
    short: 'Queued',
    hex: '#94a3b8',
    dot: 'bg-slate-400',
    text: 'text-slate-600 dark:text-slate-400',
    chip: 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-600'
  },
  offline_replay: {
    label: 'Replayed after reconnect',
    short: 'Replay',
    hex: '#7dd3fc',
    dot: 'bg-sky-300',
    text: 'text-sky-700 dark:text-sky-300',
    chip: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950 dark:text-sky-300 dark:border-sky-800'
  },
  admin_toggle_for_driver: {
    label: 'Admin / dispatcher set it',
    short: 'Admin',
    hex: '#1d4ed8',
    dot: 'bg-blue-800',
    text: 'text-blue-800 dark:text-blue-200',
    chip: 'bg-blue-50 text-blue-800 border-blue-300 dark:bg-blue-950 dark:text-blue-200 dark:border-blue-800'
  },
  unknown: {
    label: 'Not recorded',
    short: 'Unknown',
    hex: '#cbd5e1',
    dot: 'bg-slate-300',
    text: 'text-slate-500 dark:text-slate-400',
    chip: 'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'
  }
};

export const sourceMeta = (source) => SOURCE_META[source] || SOURCE_META.unknown;

/** Legend order — the families Robert asked to see, in the order they happen in a shift. */
export const LEGEND_GROUPS = [
  {
    title: 'Manual',
    sources: ['manual_toggle', 'admin_toggle_for_driver']
  },
  {
    title: 'Automatic break / movement checks',
    sources: ['auto_idle_break', 'auto_idle_resume', 'auto_idle_offduty', 'auto_idle_departure']
  },
  {
    title: 'Stops and route events',
    sources: ['auto_arrival', 'stop_start', 'start_delivery', 'stop_complete', 'route_finished', 'cod_save', 'route_deleted', 'complete_queue']
  },
  {
    title: 'Other',
    sources: ['offline_replay', 'unknown']
  }
];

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

/** "Manual toggle · driver flipped the toggle" */
export function describeSource(entry) {
  if (!entry) return null;
  const meta = sourceMeta(entry.source);
  return entry.reason ? `${meta.label} · ${entry.reason}` : meta.label;
}
