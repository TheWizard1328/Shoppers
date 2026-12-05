import React, { useState, useEffect, useMemo } from 'react';
import { base44 } from '@/api/base44Client';
import { invalidateDriverDailyActivityCache } from '@/components/utils/driverDailyActivityCache';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RefreshCw, Plus, Edit, Trash2, Loader2, Clock, User, LayoutGrid, List, BarChart2, AlertCircle } from 'lucide-react';
import { edmontonDateTimeInput, edmontonTodayKey, edmontonWallHM, edmontonWallString, wallMinutesBetween } from '@/components/utils/albertaTime';
import {
  LEGEND_ITEMS, sourceMeta, describeSource,
  loadDutyStatusLogsForDate, buildAnnotationMap
} from '@/components/utils/dutySegmentSources';
import { resolveStopNamesByIds, humanizeStopReferences, RECORD_ID_RE } from '@/components/utils/stopReferenceName';

const STATUS_COLORS = {
  on_duty: { bg: 'bg-emerald-500', light: 'bg-emerald-100', text: 'text-emerald-700', border: 'border-emerald-300', label: 'On Duty' },
  on_break: { bg: 'bg-amber-400', light: 'bg-amber-100', text: 'text-amber-700', border: 'border-amber-300', label: 'Break' },
  off_duty: { bg: 'bg-slate-400', light: 'bg-slate-100 dark:bg-slate-800', text: 'text-slate-600 dark:text-slate-400', border: 'border-slate-300 dark:border-slate-600', label: 'Off Duty' }
};

const formatDuration = (minutes) => {
  if (!minutes || minutes <= 0) return '0m';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  // Minutes are padded so every duration in this tab reads the same way
  // ("3h 05m", never "3h 5m") — the segment cards now sit beside the day total.
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
};

// OWNER SPEC (Dec 4 2026): in the Edit Activity Segments panel every segment
// shows its own duration, and every segment after the first also shows the
// running total of the segments above it in brackets, so the last card's
// bracket is the whole day. Running total is the SUM of the segments, not the
// clock elapsed from the first start — the gaps between them are breaks and are
// deliberately not counted (they are unpaid).
const segmentMinutesFromInputs = (seg) => {
  if (!seg?.start_time) return null;
  // A segment with no end time is the live one; show what it has run so far.
  const end = seg.end_time || edmontonWallString(new Date());
  const mins = wallMinutesBetween(seg.start_time, end);
  return Number.isFinite(mins) && mins >= 0 ? mins : null;
};

// Cumulative minutes for cards 1..i (nulls contribute nothing).
const runningTotalsFor = (list) => {
  let acc = 0;
  return list.map((m) => { acc += m || 0; return acc; });
};

// The duration block that sits in the empty space beside "Segment N".
function SegmentDurationBadge({ minutes, running, showRunning }) {
  if (minutes == null) return null;
  return (
    <span className="ml-auto mr-2 flex items-baseline gap-1.5 tabular-nums">
      <span className="text-xs font-semibold text-label">{formatDuration(minutes)}</span>
      {showRunning && (
        <span className="text-[11px] text-slate-500 dark:text-slate-400">({formatDuration(running)})</span>
      )}
    </span>
  );
}

const formatTime = (isoStr) => {
  if (!isoStr) return '—';
  const hm = edmontonWallHM(isoStr);
  if (!hm) return isoStr;
  const h12 = hm.h % 12 === 0 ? 12 : hm.h % 12;
  return `${h12}:${String(hm.m).padStart(2, '0')} ${hm.h >= 12 ? 'PM' : 'AM'}`;
};

// SHARED DUTY MATH (Oct 27 2026): identical module as the dashboard stats card —
// one definition of on-duty time, no drift between the two pages.
import { totalOnDutyMinutes as sharedTotalOnDutyMinutes, calcSegmentMinutes } from '@/components/utils/driverDutyTime';
// OWNER RULE (Oct 28 2026): a finished/off-duty shift never keeps counting.
// An unclosed segment on a PAST date can never be live, so it contributes only
// what it already banked instead of running against "now".
const totalOnDutyMinutes = (record) => sharedTotalOnDutyMinutes(record, Date.now(), {
  liveOpenSegment: record?.activity_date === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Edmonton' }),
});

// ─── Segment source legend (owner request Dec 3 2026) ─────────────────────────
// The legend lives ONLY in the admin edit dialog (second pass, Dec 3 2026: "we
// don't need to show it on the main driver activity page just on the page or
// dialog where the administrator can edit the segments"). Ten colours, in the
// owner's order; every other log source folds into one of them inside
// utils/dutySegmentSources.
function SegmentLegend() {
  return (
    <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 p-2.5 space-y-1.5">
      <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
        Segment colours — how the duty status was toggled
      </p>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        {LEGEND_ITEMS.map((item) => (
          <span key={item.key} className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
            <span className={`w-2.5 h-2.5 rounded-sm shrink-0 ${item.dot}`} />
            {item.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** One segment's start/end cause, as two coloured lines. */
function SegmentReasonLines({ annotation, segment }) {
  const rows = [
    { key: 'start', label: 'Start', entry: annotation?.open, time: segment?.start_time },
    { key: 'end', label: 'End', entry: annotation?.close, time: segment?.end_time }
  ];
  return (
    <div className="space-y-0.5">
      {rows.map(({ key, label, entry, time }) => {
        if (key === 'end' && !time) {
          return (
            <div key={key} className="flex items-center gap-1.5 text-[10px] text-emerald-600 dark:text-emerald-400">
              <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
              <span className="font-medium">End</span>
              <span>still on duty</span>
            </div>
          );
        }
        const meta = sourceMeta(entry?.source);
        return (
          <div key={key} className="flex items-start gap-1.5 text-[10px]">
            <span className={`w-2 h-2 rounded-full shrink-0 mt-0.5 ${entry ? meta.dot : 'bg-slate-300'}`} />
            <span className={`font-medium shrink-0 ${entry ? meta.text : 'text-slate-500 dark:text-slate-400'}`}>{label}</span>
            <span className="text-slate-600 dark:text-slate-400 break-words">{describeSource(entry) || 'Not recorded'}</span>
          </div>
        );
      })}
    </div>
  );
}

// ─── Timeline Bar View ────────────────────────────────────────────────────────

// Parse any time string to Alberta-local minutes-since-midnight.
// Segment times are naive Edmonton wall clock ("YYYY-MM-DDTHH:mm") and are read
// verbatim; legacy ISO-Z rows resolve to Edmonton wall. All of that lives in the
// one shared helper (utils/albertaTime) — the inline offset/DST block that used
// to sit here hardcoded a false "permanent UTC-6 from Nov 1 2026" rule.
const localMinutes = (timeStr) => {
  const hm = edmontonWallHM(timeStr);
  return hm ? hm.h * 60 + hm.m : null;
};

const formatHourLabel = (totalMinutes) => {
  const h = Math.floor(totalMinutes / 60) % 24;
  const m = totalMinutes % 60;
  if (m === 0) {
    return h === 12 ? '12p' : h === 0 ? '12a' : h < 12 ? `${h}a` : `${h - 12}p`;
  }
  return h < 12 ? `${h}:${String(m).padStart(2, '0')}a` : `${h === 12 ? 12 : h - 12}:${String(m).padStart(2, '0')}p`;
};

function TimelineView({ records, driverNames, deliveries, stores, onEdit, onDelete, annotations }) {
  // Compute dynamic window: nearest 30-min mark before earliest start, after latest end
  const { windowStart, windowEnd } = useMemo(() => {
    let earliest = Infinity;
    let latest = -Infinity;
    records.forEach((r) => {
      (r.activity_segments || []).forEach((s) => {
        const sm = localMinutes(s.start_time);
        const em = s.end_time ? localMinutes(s.end_time) : localMinutes(new Date().toISOString());
        if (sm != null && sm < earliest) earliest = sm;
        if (em != null && em > latest) latest = em;
      });
    });
    if (!isFinite(earliest)) {earliest = 8 * 60;latest = 18 * 60;}
    // Round down/up to nearest 30 min
    const ws = Math.floor(earliest / 30) * 30;
    const we = Math.ceil(latest / 30) * 30;
    return { windowStart: ws, windowEnd: Math.max(we, ws + 60) };
  }, [records]);

  const windowMinutes = windowEnd - windowStart;

  const toPercent = (timeStr) => {
    const m = localMinutes(timeStr);
    if (m == null) return null;
    return Math.max(0, Math.min(100, (m - windowStart) / windowMinutes * 100));
  };

  // Build hour/half-hour markers within window
  const markers = [];
  for (let m = windowStart; m <= windowEnd; m += 30) {
    markers.push(m);
  }

  // Build a store lookup map
  const storeMap = useMemo(() => {
    const map = {};
    stores.forEach((s) => {map[s.id] = s;});
    return map;
  }, [stores]);

  return (
    <div className="space-y-3">
      {/* Hour ruler */}
      <div className="relative ml-0 sm:ml-28 mr-0 sm:mr-14 h-5 border-b border-slate-200 dark:border-slate-700">
        {markers.map((m) =>
        <span
          key={m}
          className="absolute top-0 text-[10px] text-slate-400 dark:text-slate-400 -translate-x-1/2 select-none"
          style={{ left: `${(m - windowStart) / windowMinutes * 100}%` }}>
            {formatHourLabel(m)}
          </span>
        )}
      </div>

      {records.map((record) => {
        const name = driverNames[record.driver_id] || record.driver_name || record.driver_id?.slice(-6) || '?';
        const totalMin = totalOnDutyMinutes(record);

        // Deliveries for this driver on this date
        const driverDeliveries = deliveries.filter((d) => d.driver_id === record.driver_id);

        return (
          <div key={record.id} className="group">
            {/* Mobile: name + time above bar, full-width bar */}
            <div className="flex items-center gap-2 mb-0.5 sm:hidden">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300 truncate">{name}</span>
              <span className="text-[10px] text-slate-400 dark:text-slate-400">{formatDuration(totalMin)}</span>
              <div className="ml-auto flex gap-1">
                <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Edit activity record" onClick={() => onEdit(record)}><Edit className="w-3 h-3" /></Button>
                <Button variant="ghost" size="icon" className="h-6 w-6 text-red-500 hover:text-red-700" aria-label="Delete activity record" onClick={() => onDelete(record)}><Trash2 className="w-3 h-3" /></Button>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {/* Desktop: name on left */}
              <div className="hidden sm:block w-28 flex-shrink-0 text-right pr-2">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300 truncate block">{name}</span>
                <span className="text-[10px] text-slate-400 dark:text-slate-400">{formatDuration(totalMin)}</span>
              </div>
              <div className="flex-1 relative h-8 bg-slate-100 dark:bg-slate-800 rounded overflow-hidden">
                {/* On-duty segments */}
                {(record.activity_segments || []).map((seg, i) => {
                  const left = toPercent(seg.start_time);
                  const right = toPercent(seg.end_time || new Date().toISOString());
                  if (left === null) return null;
                  const width = Math.max(0.3, (right ?? 100) - left);
                  // Coloured by how the segment was OPENED (the duty-status log row
                  // that put the driver on duty). Unrecorded changes stay amber so
                  // older days look exactly as they did before.
                  const ann = annotations?.get(record.id)?.[i] || null;
                  const meta = ann?.open ? sourceMeta(ann.open.source) : null;
                  return (
                    <div
                      key={i}
                      className="absolute top-1 bottom-1 rounded-sm opacity-90"
                      style={{ left: `${left}%`, width: `${width}%`, backgroundColor: meta?.hex || '#ffb700' }}
                      title={`${formatTime(seg.start_time)} → ${seg.end_time ? formatTime(seg.end_time) : 'now'} (${formatDuration(calcSegmentMinutes(seg))})\nStart: ${describeSource(ann?.open) || 'Not recorded'}\nEnd: ${seg.end_time ? (describeSource(ann?.close) || 'Not recorded') : 'still on duty'}`} />);
                })}

                {/* Delivery event markers */}
                {driverDeliveries.map((del, i) => {
                  if (del.is_cycling_marker) return null;
                  const timeStr = del.actual_delivery_time || del.arrival_time;
                  if (!timeStr) return null;
                  const pct = toPercent(timeStr);
                  if (pct == null) return null;
                  const isPickup = !del.patient_id || del.patient_id === '';
                  const isFailed = del.status === 'failed';
                  const isReturn = del.status === 'cancelled' || (del.delivery_notes || '').toLowerCase().includes('return');
                  const store = storeMap[del.store_id];
                  const color = store?.color || '#6366f1';
                  const lineHeight = isPickup ? '100%' : '70%';
                  const lineTop = isPickup ? '0%' : '15%';
                  const lineWidth = isPickup ? 3 : 2;
                  let midIcon = null;
                  const iconSize = 7;
                  if (isFailed) {
                    midIcon = <svg width={iconSize + 2} height={iconSize + 2} viewBox="0 0 9 9" style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 20, overflow: 'visible' }}><line x1="1" y1="1" x2="8" y2="8" stroke="#dc2626" strokeWidth="2" strokeLinecap="round" /><line x1="8" y1="1" x2="1" y2="8" stroke="#dc2626" strokeWidth="2" strokeLinecap="round" /></svg>;
                  } else if (isReturn) {
                    midIcon = <svg width={iconSize} height={iconSize} viewBox="0 0 7 7" style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 20, overflow: 'visible' }}><rect x="0.5" y="0.5" width="6" height="6" rx="1" fill="#dc2626" stroke="#fff" strokeWidth="0.5" /></svg>;
                  } else if (!isPickup && del.status === 'completed') {
                    midIcon = <svg width={iconSize} height={iconSize} viewBox="0 0 7 7" style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: 20, overflow: 'visible' }}><circle cx="3.5" cy="3.5" r="3" fill="#16a34a" stroke="#fff" strokeWidth="0.5" /></svg>;
                  }
                  return (
                    <div
                      key={i}
                      className="absolute"
                      style={{ left: `${pct}%`, top: lineTop, height: lineHeight, width: `${lineWidth}px`, backgroundColor: color, opacity: 0.9, transform: 'translateX(-50%)', zIndex: 10 }}
                      title={`${isPickup ? 'Pickup' : 'Delivery'} @ ${formatTime(timeStr)}${store ? ` — ${store.name}` : ''}${isFailed ? ' (Failed)' : isReturn ? ' (Return)' : ''}`}>
                      {midIcon}
                    </div>);
                })}
              </div>
              {/* Desktop: edit/delete buttons on right */}
              <div className="hidden sm:flex gap-1 flex-shrink-0">
                <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Edit activity record" onClick={() => onEdit(record)}><Edit className="w-3 h-3" /></Button>
                <Button variant="ghost" size="icon" className="h-6 w-6 text-red-500 hover:text-red-700" aria-label="Delete activity record" onClick={() => onDelete(record)}><Trash2 className="w-3 h-3" /></Button>
              </div>
            </div>
          </div>);

      })}
    </div>);

}

// ─── Card Grid View ───────────────────────────────────────────────────────────
function CardGridView({ records, driverNames, onEdit, onDelete, annotations }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
      {records.map((record) => {
        const name = driverNames[record.driver_id] || record.driver_name || record.driver_id?.slice(-6) || '?';
        const totalMin = totalOnDutyMinutes(record);
        const segments = record.activity_segments || [];
        return (
          <Card key={record.id} className="border border-slate-200 dark:border-slate-700">
            <CardHeader className="pb-2 pt-3 px-4">
              <div className="flex items-start justify-between">
                <div>
                  <p className="font-semibold text-sm text-slate-900 dark:text-slate-100">{name}</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">{totalMin > 0 ? `Total: ${formatDuration(totalMin)}` : 'No segments'}</p>
                </div>
                <div className="flex gap-1">
                  <Button variant="ghost" size="icon" className="h-6 w-6" aria-label="Edit activity record" onClick={() => onEdit(record)}><Edit className="w-3 h-3" /></Button>
                  <Button variant="ghost" size="icon" className="h-6 w-6 text-red-500" aria-label="Delete activity record" onClick={() => onDelete(record)}><Trash2 className="w-3 h-3" /></Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="px-4 pb-3 space-y-1">
              {segments.length === 0 && <p className="text-xs text-slate-400 dark:text-slate-400 italic">No activity recorded</p>}
              {segments.map((seg, i) => {
                const ann = annotations?.get(record.id)?.[i] || null;
                const openMeta = ann?.open ? sourceMeta(ann.open.source) : null;
                return (
                  <div key={i} className="space-y-0.5">
                    <div className="flex items-center gap-2 text-xs">
                      <div className={`w-2 h-2 rounded-full flex-shrink-0 ${openMeta ? openMeta.dot : 'bg-emerald-500'}`} />
                      <span className="text-slate-600 dark:text-slate-400">{formatTime(seg.start_time)}</span>
                      <span className="text-slate-400 dark:text-slate-400">→</span>
                      <span className="text-slate-600 dark:text-slate-400">{seg.end_time ? formatTime(seg.end_time) : <span className="text-emerald-600 font-medium">Active</span>}</span>
                      {seg.tot != null && <span className="ml-auto text-slate-400 dark:text-slate-400">{formatDuration(seg.tot)}</span>}
                    </div>
                    <div className="pl-4">
                      <SegmentReasonLines annotation={ann} segment={seg} />
                    </div>
                  </div>
                );
              })}
            </CardContent>
          </Card>);

      })}
    </div>);

}

// ─── Summary Table View ───────────────────────────────────────────────────────
function TableView({ records, driverNames, onEdit, onDelete }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700">
      <table className="w-full text-sm">
        <thead>
          <tr className="bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700">
            <th className="text-left px-3 py-2 font-medium text-slate-600 dark:text-slate-400 text-xs">Driver</th>
            <th className="text-left px-3 py-2 font-medium text-slate-600 dark:text-slate-400 text-xs">Segments</th>
            <th className="text-left px-3 py-2 font-medium text-slate-600 dark:text-slate-400 text-xs">First On</th>
            <th className="text-left px-3 py-2 font-medium text-slate-600 dark:text-slate-400 text-xs">Last Off</th>
            <th className="text-right px-3 py-2 font-medium text-slate-600 dark:text-slate-400 text-xs">Total On-Duty</th>
            <th className="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          {records.map((record) => {
            const name = driverNames[record.driver_id] || record.driver_name || record.driver_id?.slice(-6) || '?';
            const segs = record.activity_segments || [];
            const totalMin = totalOnDutyMinutes(record);
            const firstSeg = segs[0];
            const lastSeg = segs[segs.length - 1];
            return (
              <tr key={record.id} className="border-b border-slate-100 hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800 transition-colors">
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className={`w-2 h-2 rounded-full ${segs.length > 0 && !lastSeg?.end_time ? 'bg-emerald-500' : 'bg-slate-300'}`} />
                    <span className="font-medium text-slate-800 dark:text-slate-200">{name}</span>
                  </div>
                </td>
                <td className="px-3 py-2">
                  <Badge variant="secondary" className="text-xs">{segs.length}</Badge>
                </td>
                <td className="px-3 py-2 text-slate-600 dark:text-slate-400 text-xs">{formatTime(firstSeg?.start_time)}</td>
                <td className="px-3 py-2 text-slate-600 dark:text-slate-400 text-xs">
                  {lastSeg?.end_time ? formatTime(lastSeg.end_time) : <span className="text-emerald-600 font-medium text-xs">Still active</span>}
                </td>
                <td className="px-3 py-2 text-right font-medium text-slate-800 dark:text-slate-200">{formatDuration(totalMin)}</td>
                <td className="px-3 py-2">
                  <div className="flex gap-1 justify-end">
                    <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Edit activity record" onClick={() => onEdit(record)}><Edit className="w-3 h-3" /></Button>
                    <Button variant="ghost" size="icon" className="h-7 w-7 text-red-500" aria-label="Delete activity record" onClick={() => onDelete(record)}><Trash2 className="w-3 h-3" /></Button>
                  </div>
                </td>
              </tr>);

          })}
        </tbody>
      </table>
    </div>);

}

// ─── Edit / Add Dialog ────────────────────────────────────────────────────────
function SegmentDialog({ record, onSave, onClose, annotations }) {
  const [segments, setSegments] = useState(
    (record?.activity_segments || []).map((s) => ({
      start_time: s.start_time ? edmontonDateTimeInput(s.start_time) : '',
      end_time: s.end_time ? edmontonDateTimeInput(s.end_time) : '',
      tot: s.tot ?? ''
    }))
  );
  const [saving, setSaving] = useState(false);

  const segmentMinutes = segments.map(segmentMinutesFromInputs);
  const runningTotals = runningTotalsFor(segmentMinutes);

  const addSegment = () => setSegments((prev) => [...prev, { start_time: '', end_time: '', tot: '' }]);
  const removeSegment = (i) => setSegments((prev) => prev.filter((_, idx) => idx !== i));
  const updateSegment = (i, field, val) => setSegments((prev) => prev.map((s, idx) => idx === i ? { ...s, [field]: val } : s));

  const handleSave = async () => {
    setSaving(true);
    try {
      const built = segments.
      filter((s) => s.start_time).
      map((s) => {
        // OWNER DIRECTIVE (Nov 1 2026): store exactly what was selected. The
        // datetime-local value is written VERBATIM as a naive wall-clock string
        // and never converted, so repeated open + save can never shift it.
        const end = s.end_time || null;
        const tot = end ? wallMinutesBetween(s.start_time, end) : null;
        return { start_time: s.start_time, end_time: end, tot };
      });
      await onSave({ activity_segments: built });
      onClose();
    } catch (e) {
      alert('Save failed: ' + e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={onClose}>
      {/* OWNER SPEC (Nov 17 2026): the panel must hug its content — the stock
          dialog padding plus the grid gap left a dead band the height of the
          bottom nav under the buttons. Tight padding, tight gap. */}
      {/* OWNER (Nov 17 2026): centred is correct — the bottom-sheet variant sat
          under the nav and stole its taps. Keep the stock centred dialog and
          simply give the panel no bottom padding, so Add Segment / Cancel / Save
          finish exactly at the panel's bottom edge. */}
      {/* OWNER (Nov 20 2026): data-compact-dialog opts this panel out of the
          global "reserve the bottom nav height" dialog rule in layoutStyles —
          that reservation was the dead band under Add Segment / Cancel / Save.
          The dialog already floats above the nav, so it reserves nothing. */}
      {/* OWNER (Dec 4 2026): only the segment cards scroll. The title, the colour
          legend and the Add Segment / Cancel / Save row are pinned, so the legend
          stays readable and the buttons stay reachable however many segments the
          day has. The panel is a flex column capped at 80vh: the header, legend and
          footer are shrink-0, and the card list is the single flex-1 min-h-0 child
          with overflow-y-auto, which is what lets it shrink below its content and
          scroll. overflow-hidden on the panel stops the old whole-panel scroll, and
          overscroll-contain keeps a scroll that reaches the end of the list from
          dragging the page behind the dialog. */}
      <DialogContent data-compact-dialog="true" className="max-w-lg max-h-[80vh] overflow-hidden gap-2 p-4 pb-0 flex flex-col">
        <DialogHeader className="shrink-0">
          <DialogTitle>{record?.id ? 'Edit Activity Segments' : 'Add Activity Record'}</DialogTitle>
        </DialogHeader>
        {/* Owner request Dec 3 2026: the legend lives in the edit dialog too, so
            the colour on each segment can be read without leaving the panel. */}
        <div className="shrink-0"><SegmentLegend /></div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain space-y-3 pt-1 pb-2">
          {segments.map((seg, i) => {
            // The stored segment (naive wall clock) is what the log is matched
            // against — the editable inputs below can be changed before saving.
            const storedSeg = record?.activity_segments?.[i] || null;
            const ann = annotations?.[i] || null;
            const openMeta = ann?.open ? sourceMeta(ann.open.source) : null;
            return (
          <div key={i} className={`border rounded-lg p-3 space-y-2 bg-surface-2 ${openMeta ? '' : 'border-surface'}`}
            style={openMeta ? { borderLeftWidth: 4, borderLeftColor: openMeta.hex } : undefined}>
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-label">Segment {i + 1}</span>
                <SegmentDurationBadge
                  minutes={segmentMinutes[i]}
                  running={runningTotals[i]}
                  showRunning={i > 0} />
                <Button variant="ghost" size="icon" className="h-6 w-6 text-red-500" aria-label={`Remove segment ${i + 1}`} onClick={() => removeSegment(i)}><Trash2 className="w-3 h-3" /></Button>
              </div>
              <div className="grid grid-cols-2 gap-2 items-end">
                <div>
                  <Label className="text-xs block h-4 leading-4">Start Time</Label>
                  <Input type="datetime-local" value={seg.start_time} onChange={(e) => updateSegment(i, 'start_time', e.target.value)} className="text-xs h-8" />
                </div>
                <div>
                  <Label className="text-xs block h-4 leading-4">End Time</Label>
                  <Input type="datetime-local" value={seg.end_time} onChange={(e) => updateSegment(i, 'end_time', e.target.value)} className="text-xs h-8" />
                </div>
              </div>
              {/* Why this segment opened and closed, from the duty-status log. */}
              <div className="pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
                <SegmentReasonLines annotation={ann} segment={storedSeg || seg} />
              </div>
            </div>
            );
          })}
        </div>
        {/* OWNER SPEC (Nov 17 2026): Add Segment, Cancel and Save share ONE row,
            all the same size, with no empty footer space below them. */}
        <div className="shrink-0 flex items-center gap-2 pt-1 pb-0">
          <Button variant="outline" onClick={addSegment} className="flex-1 min-w-0">
            <Plus className="w-3 h-3 mr-1 shrink-0" /> Add Segment
          </Button>
          <Button variant="outline" onClick={onClose} className="flex-1 min-w-0">Cancel</Button>
          {/* OWNER (Nov 5 2026): this rendered as a solid WHITE button in dark
              mode — the default variant inherits --primary, which inverts to
              white in the dark theme. Explicit brand colours both ways. */}
          <Button onClick={handleSave} disabled={saving} className="flex-1 min-w-0 bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:text-white dark:hover:bg-emerald-500 shadow-sm">
            {saving ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
            Save
          </Button>
        </div>
      </DialogContent>
    </Dialog>);

}

// ─── Main Component ───────────────────────────────────────────────────────────
export default function DriverActivityTab({ appUsers = [], cities = [], stores = [] }) {
  const today = edmontonTodayKey();

  const [selectedDate, setSelectedDate] = useState(today);
  const [selectedCityId, setSelectedCityId] = useState('all');
  const [viewMode, setViewMode] = useState('timeline'); // 'timeline' | 'cards' | 'table'
  const [records, setRecords] = useState([]);
  const [deliveries, setDeliveries] = useState([]);
  const [loading, setLoading] = useState(false);
  const [editingRecord, setEditingRecord] = useState(null); // null | record | 'new'
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  // Duty-status log rows for the selected date: the source of every segment's
  // colour and reason (owner request Dec 3 2026).
  const [dutyLogs, setDutyLogs] = useState([]);

  // Build driver name lookup from appUsers
  const driverNames = useMemo(() => {
    const map = {};
    appUsers.forEach((u) => {if (u?.user_id) map[u.user_id] = u.user_name || u.user_id;});
    return map;
  }, [appUsers]);

  // Drivers for "Add" dropdown
  const drivers = useMemo(() => appUsers.filter((u) => (u.app_roles || []).includes('driver') && u.status !== 'inactive'), [appUsers]);

  const loadRecords = async () => {
    setLoading(true);
    // IDB-FIRST (owner directive Oct 25 2026): this admin view read BOTH
    // entities straight from the server on every open — part of the boot
    // 429 storm during the domain migration. Render the IDB mirrors
    // instantly, then ONE background server refresh updates state and
    // writes through to IDB.
    let data = null, dels = null;
    try {
      const { offlineDB } = await import('../utils/offlineDatabase');
      const [idbActivity, idbDeliveries] = await Promise.all([
        offlineDB.getAll(offlineDB.STORES.DRIVER_DAILY_ACTIVITY).catch(() => []),
        offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDate).catch(() => []),
      ]);
      data = (idbActivity || []).filter((r) => r?.activity_date === selectedDate);
      dels = (idbDeliveries || []).filter((r) => r?.delivery_date === selectedDate);
      if (data.length || dels.length) {
        setDeliveries(dels);
        applyFilteredRecords(data, dels);
      }
    } catch (_) { /* IDB degraded — fall straight to the server path */ }
    try {
      const filter = { activity_date: selectedDate };
      const [sData, sDels] = await Promise.all([
      base44.entities.DriverDailyActivity.filter(filter),
      base44.entities.Delivery.filter({ delivery_date: selectedDate })]
      );
      data = sData; dels = sDels;
      // Write-through so the next open renders offline
      try {
        const { offlineDB } = await import('../utils/offlineDatabase');
        if (data?.length) offlineDB.bulkSave(offlineDB.STORES.DRIVER_DAILY_ACTIVITY, data).catch(() => {});
        if (dels?.length) offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, dels).catch(() => {});
      } catch (_) {}
      setDeliveries(dels || []);
      applyFilteredRecords(data, dels);
    } catch (e) {
      console.error('[DriverActivityTab] load failed:', e);
    } finally {
      setLoading(false);
    }
  };

  // Shared city-filter + sort + state application for the IDB and server paths
  const applyFilteredRecords = (data, dels) => {
    try {
      setDeliveries(dels || []);
      // Filter by city if selected — driver's city_ids in appUsers
      let filtered = data || [];
      if (selectedCityId && selectedCityId !== 'all') {
        const driverIdsInCity = new Set(
          appUsers.
          filter((u) => (u.city_ids || [u.city_id]).filter(Boolean).includes(selectedCityId)).
          map((u) => u.user_id)
        );
        filtered = filtered.filter((r) => driverIdsInCity.has(r.driver_id));
      }

      // Sort by city sort_order, then driver sort_order, then name
      const cityOrderMap = new Map(cities.map((c, i) => [c.id, c.sort_order ?? i]));
      const appUserMap = new Map(appUsers.map((u) => [u.user_id, u]));

      filtered.sort((a, b) => {
        const auA = appUserMap.get(a.driver_id);
        const auB = appUserMap.get(b.driver_id);

        // Primary: city sort_order (use the first city_id if multiple)
        const cityIdA = (auA?.city_ids?.[0] || auA?.city_id) ?? '';
        const cityIdB = (auB?.city_ids?.[0] || auB?.city_id) ?? '';
        const cityOrderA = cityIdA ? cityOrderMap.get(cityIdA) ?? 9999 : 9999;
        const cityOrderB = cityIdB ? cityOrderMap.get(cityIdB) ?? 9999 : 9999;
        if (cityOrderA !== cityOrderB) return cityOrderA - cityOrderB;

        // Secondary: driver sort_order
        const sortA = auA?.sort_order ?? 9999;
        const sortB = auB?.sort_order ?? 9999;
        if (sortA !== sortB) return sortA - sortB;

        // Tertiary: name
        const na = driverNames[a.driver_id] || '';
        const nb = driverNames[b.driver_id] || '';
        return na.localeCompare(nb);
      });

      setRecords(filtered);
    } catch (e) {
      console.error('[DriverActivityTab] apply failed:', e);
    }
  };

  useEffect(() => {loadRecords();}, [selectedDate, selectedCityId]);

  // Duty-status log for the selected date. Read-only and failure-tolerant: an
  // undeployed table or a slow read just means every segment shows "Not recorded".
  useEffect(() => {
    let alive = true;
    loadDutyStatusLogsForDate(selectedDate)
      .then((rows) => { if (alive) setDutyLogs(rows || []); })
      .catch(() => { if (alive) setDutyLogs([]); });
    return () => { alive = false; };
  }, [selectedDate, records.length]);

  // record id -> [{ open, close }] per segment
  const rawAnnotations = useMemo(() => buildAnnotationMap(records, dutyLogs), [records, dutyLogs]);

  // OWNER REQUEST (Dec 4 2026): a duty reason must name the stop it happened at,
  // never print its id. Reasons written before the writer fix still carry a raw
  // delivery id, so the ids found in today's log are resolved to the same names
  // the stop cards use (store pickup, patient, cycling marker, inter-store).
  const [stopNameById, setStopNameById] = useState(() => new Map());
  useEffect(() => {
    const ids = new Set();
    for (const row of dutyLogs || []) {
      const found = String(row?.reason || '').match(RECORD_ID_RE);
      if (found) found.forEach((id) => ids.add(String(id).toLowerCase()));
    }
    if (!ids.size) { setStopNameById(new Map()); return; }
    let alive = true;
    resolveStopNamesByIds([...ids])
      .then((map) => { if (alive) setStopNameById(map); })
      .catch(() => { if (alive) setStopNameById(new Map()); });
    return () => { alive = false; };
  }, [dutyLogs]);

  const annotations = useMemo(() => {
    if (!stopNameById.size) return rawAnnotations;
    const rewrite = (entry) => (entry ? { ...entry, reason: humanizeStopReferences(entry.reason, stopNameById) } : entry);
    const out = new Map();
    rawAnnotations.forEach((segs, key) => {
      out.set(key, (segs || []).map((seg) => ({ open: rewrite(seg?.open), close: rewrite(seg?.close) })));
    });
    return out;
  }, [rawAnnotations, stopNameById]);

  // Live WebSocket subscription — reload when any DriverDailyActivity record changes
  useEffect(() => {
    const unsubscribe = base44.entities.DriverDailyActivity.subscribe((event) => {
      // Only reload if the changed record matches the currently viewed date
      const rec = event?.data;
      const changedDate = rec?.activity_date;
      if (!changedDate || changedDate === selectedDate) {
        // Mirror the WS event record into IDB (best effort) so the offline
        // first path stays current on every device
        if (event?.type !== 'delete' && rec?.id) {
          import('../utils/offlineDatabase').then(({ offlineDB }) =>
            offlineDB.save(offlineDB.STORES.DRIVER_DAILY_ACTIVITY, rec).catch(() => {})
          ).catch(() => {});
        }
        loadRecords();
      }
    });
    return unsubscribe;
  }, [selectedDate, selectedCityId]);

  // OWNER DIRECTIVE (Oct 30 2026): "when the Save button is clicked on the Edit
  // Activity Segments page, these to be saved and updated the same way as when
  // the status toggle is changed" — IDB first, then the server, then the
  // broadcast, with every other device updating its IDB and the UI reading from
  // IDB. The old handler wrote the SERVER first and only mirrored to IDB on
  // success, so an offline or rate-limited save silently left the local copy
  // stale (and the duty clock with it).
  const applyActivityLocally = async (record) => {
    if (!record?.id) return null;
    let merged = record;
    try {
      const { offlineDB } = await import('../utils/offlineDatabase');
      const existing = await offlineDB.getById(offlineDB.STORES.DRIVER_DAILY_ACTIVITY, record.id).catch(() => null);
      merged = { ...(existing || { id: record.id }), ...record };
      await offlineDB.save(offlineDB.STORES.DRIVER_DAILY_ACTIVITY, merged);
    } catch (_) { /* IDB degraded — the server call below still runs */ }
    invalidateDriverDailyActivityCache(merged.driver_id, merged.activity_date);
    // New event the stats cards and the 15s duty ticker listen for.
    window.dispatchEvent(new CustomEvent('driverActivityUpdated', {
      detail: { record: merged, fromEditor: true },
    }));
    return merged;
  };

  const handleSave = async (updates) => {
    if (editingRecord?.id) {
      const recordId = editingRecord.id;
      // 1) Local mirror + UI first (works offline).
      const optimistic = await applyActivityLocally({ ...editingRecord, ...updates, id: recordId });
      // 2) Server write — a user-scoped update, so the platform broadcasts it and
      //    every other device banks the same segments.
      try {
        const updated = await base44.entities.DriverDailyActivity.update(recordId, updates);
        if (updated?.id) await applyActivityLocally({ ...optimistic, ...updates, ...updated });
      } catch (err) {
        // 3) Offline / rate limited: queue it exactly like the duty toggle does,
        //    so the save replays on reconnect instead of being lost.
        try {
          const { offlineDB } = await import('../utils/offlineDatabase');
          await offlineDB.addPendingMutation({
            operation: 'update',
            entity: 'DriverDailyActivity',
            recordId,
            payload: updates,
            _userInitiated: true,
          });
          console.warn('[ActivitySegments] server save queued for reconnect:', err?.message || err);
        } catch (_) {
          console.warn('[ActivitySegments] server save failed and could not be queued:', err?.message || err);
        }
      }
    }
    await loadRecords();
  };

  const handleDelete = async () => {
    if (!deleteTarget?.id) return;
    setDeleting(true);
    try {
      await base44.entities.DriverDailyActivity.delete(deleteTarget.id);
      setDeleteTarget(null);
      await loadRecords();
    } catch (e) {
      alert('Delete failed: ' + e.message);
    } finally {
      setDeleting(false);
    }
  };

  // For "new" record creation
  const [newDriverId, setNewDriverId] = useState('');
  const [showNewForm, setShowNewForm] = useState(false);
  const [newSegments, setNewSegments] = useState([{ start_time: '', end_time: '', tot: '' }]);
  const [savingNew, setSavingNew] = useState(false);
  // Same duration + running-total readout as the edit panel, so a record being
  // typed in shows the day's total before it is saved (owner spec Dec 4 2026).
  const newSegmentMinutes = newSegments.map(segmentMinutesFromInputs);
  const newRunningTotals = runningTotalsFor(newSegmentMinutes);

  const handleCreateNew = async () => {
    if (!newDriverId) {alert('Please select a driver.');return;}
    setSavingNew(true);
    try {
      const driver = appUsers.find((u) => u.user_id === newDriverId);
      const built = newSegments.
      filter((s) => s.start_time).
      map((s) => {
        // OWNER DIRECTIVE (Nov 1 2026): store exactly what was selected. The
        // datetime-local value is written VERBATIM as a naive wall-clock string
        // and never converted, so repeated open + save can never shift it.
        const end = s.end_time || null;
        const tot = end ? wallMinutesBetween(s.start_time, end) : null;
        return { start_time: s.start_time, end_time: end, tot };
      });
      const created = await base44.entities.DriverDailyActivity.create({
        driver_id: newDriverId,
        driver_name: driver?.user_name || '',
        activity_date: selectedDate,
        activity_segments: built
      });
      // Same offline-first path as the duty toggle: IDB, then the event the duty
      // cards listen for (the create itself already broadcast to other devices).
      await applyActivityLocally(created);
      setShowNewForm(false);
      setNewDriverId('');
      setNewSegments([{ start_time: '', end_time: '', tot: '' }]);
      await loadRecords();
    } catch (e) {
      alert('Create failed: ' + e.message);
    } finally {
      setSavingNew(false);
    }
  };

  const VIEW_TABS = [
  { key: 'timeline', icon: BarChart2, label: 'Timeline' },
  { key: 'cards', icon: LayoutGrid, label: 'Cards' },
  { key: 'table', icon: List, label: 'Table' }];


  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-lg p-1">
          {VIEW_TABS.map(({ key, icon: Icon, label }) =>
          <button
            key={key}
            onClick={() => setViewMode(key)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all ${viewMode === key ? 'bg-white dark:bg-slate-900 shadow text-slate-900 dark:text-slate-100' : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:text-slate-300 dark:hover:text-slate-300'}`}>
              <Icon className="w-3.5 h-3.5" />
              {label}
            </button>
          )}
        </div>

        <Input
          type="date"
          value={selectedDate}
          onChange={(e) => setSelectedDate(e.target.value)}
          className="w-36 h-9 text-sm" />

        {cities.length > 0 &&
        <Select value={selectedCityId} onValueChange={setSelectedCityId}>
            <SelectTrigger className="w-36 h-9 text-sm"><SelectValue placeholder="All Cities" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Cities</SelectItem>
              {cities.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
            </SelectContent>
          </Select>
        }

        <div className="ml-auto flex gap-2">
          <Button variant="outline" size="sm" onClick={loadRecords} disabled={loading}>
            <RefreshCw className={`w-3.5 h-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
          {/* OWNER (Nov 5 2026): solid white in dark mode — same inverted
              --primary token. Explicit brand colours both ways. */}
          <Button size="sm" onClick={() => setShowNewForm(true)} className="bg-emerald-600 text-white hover:bg-emerald-700 dark:bg-emerald-600 dark:text-white dark:hover:bg-emerald-500 shadow-sm">
            <Plus className="w-3.5 h-3.5 mr-1" />
            Add Record
          </Button>
        </div>
      </div>

      {/* Stats bar */}
      <div className="flex gap-3 flex-wrap">
        <Badge variant="secondary" className="text-xs">{records.length} drivers</Badge>
        <Badge variant="secondary" className="text-xs">
          {records.filter((r) => (r.activity_segments || []).some((s) => !s.end_time)).length} currently active
        </Badge>
        <Badge variant="secondary" className="text-xs">
          Total: {formatDuration(records.reduce((s, r) => s + totalOnDutyMinutes(r), 0))}
        </Badge>
      </div>

      {/* Content */}
      {loading ?
      <div className="flex justify-center py-16">
          <Loader2 className="w-8 h-8 animate-spin text-emerald-500" />
        </div> :
      records.length === 0 ?
      <div className="text-center py-16 text-slate-400 dark:text-slate-400">
          <User className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <p className="font-medium">No activity records for {selectedDate}</p>
          <p className="text-sm mt-1">Add a record or change the date.</p>
        </div> :
      viewMode === 'timeline' ?
      <TimelineView records={records} driverNames={driverNames} deliveries={deliveries} stores={stores} onEdit={setEditingRecord} onDelete={setDeleteTarget} annotations={annotations} /> :
      viewMode === 'cards' ?
      <CardGridView records={records} driverNames={driverNames} onEdit={setEditingRecord} onDelete={setDeleteTarget} annotations={annotations} /> :

      <TableView records={records} driverNames={driverNames} onEdit={setEditingRecord} onDelete={setDeleteTarget} />
      }

      {/* Edit existing record dialog */}
      {editingRecord && editingRecord !== 'new' &&
      <SegmentDialog
        record={editingRecord}
        annotations={annotations.get(editingRecord?.id) || []}
        onSave={handleSave}
        onClose={() => setEditingRecord(null)} />

      }

      {/* Add new record dialog */}
      {showNewForm &&
      <Dialog open onOpenChange={(open) => {if (!open) setShowNewForm(false);}}>
          <DialogContent className="max-w-lg max-h-[80vh] overflow-y-auto">
            <DialogHeader><DialogTitle>Add Activity Record</DialogTitle></DialogHeader>
            <div className="space-y-4 py-2">
              <div>
                <Label className="text-xs">Driver</Label>
                <Select value={newDriverId} onValueChange={setNewDriverId}>
                  <SelectTrigger className="h-9 text-sm"><SelectValue placeholder="Select driver…" /></SelectTrigger>
                  <SelectContent>
                    {drivers.map((d) => <SelectItem key={d.user_id} value={d.user_id}>{d.user_name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                {newSegments.map((seg, i) =>
              <div key={i} className="border border-slate-200 dark:border-slate-700 rounded-lg p-3 space-y-2 bg-slate-50 dark:bg-slate-800">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">Segment {i + 1}</span>
                      <SegmentDurationBadge
                        minutes={newSegmentMinutes[i]}
                        running={newRunningTotals[i]}
                        showRunning={i > 0} />
                      {newSegments.length > 1 &&
                  <Button variant="ghost" size="icon" className="h-6 w-6 text-red-500"
                  aria-label={`Remove segment ${i + 1}`}
                  onClick={() => setNewSegments((prev) => prev.filter((_, idx) => idx !== i))}>
                          <Trash2 className="w-3 h-3" />
                        </Button>
                  }
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <Label className="text-xs block h-4 leading-4">Start Time</Label>
                        <Input type="datetime-local" value={seg.start_time}
                    onChange={(e) => setNewSegments((prev) => prev.map((s, idx) => idx === i ? { ...s, start_time: e.target.value } : s))}
                    className="text-xs h-8" />
                      </div>
                      <div>
                        <Label className="text-xs block h-4 leading-4">End Time</Label>
                        <Input type="datetime-local" value={seg.end_time}
                    onChange={(e) => setNewSegments((prev) => prev.map((s, idx) => idx === i ? { ...s, end_time: e.target.value } : s))}
                    className="text-xs h-8" />
                      </div>
                    </div>
                  </div>
              )}
                <Button variant="outline" size="sm" className="w-full"
              onClick={() => setNewSegments((prev) => [...prev, { start_time: '', end_time: '', tot: '' }])}>
                  <Plus className="w-3 h-3 mr-1" /> Add Segment
                </Button>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowNewForm(false)}>Cancel</Button>
              <Button onClick={handleCreateNew} disabled={savingNew}>
                {savingNew ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null} Create
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      }

      {/* Delete confirm */}
      {deleteTarget &&
      <Dialog open onOpenChange={(open) => {if (!open) setDeleteTarget(null);}}>
          <DialogContent className="max-w-sm">
            <DialogHeader><DialogTitle className="flex items-center gap-2"><AlertCircle className="w-5 h-5 text-red-500" />Delete Activity Record?</DialogTitle></DialogHeader>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              This will permanently delete the activity record for <strong>{driverNames[deleteTarget.driver_id] || deleteTarget.driver_id}</strong> on {deleteTarget.activity_date}.
            </p>
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={() => setDeleteTarget(null)}>Cancel</Button>
              <Button variant="destructive" onClick={handleDelete} disabled={deleting}>
                {deleting ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null} Delete
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      }
    </div>);

}