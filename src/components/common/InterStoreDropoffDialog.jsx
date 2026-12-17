import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";
import {
  dropoffDayKey,
  resolveDropoffStartTime,
  buildPickupScheduledNote,
  buildDropoffPickedUpNote,
  stampNoteDate,
} from '../utils/interStoreDropoffScheduling';

// OWNER SPEC (Dec 15 2026): this dialog offers the same three choices as the Retry
// and Return dialogs — Cancel, Tomorrow (blue), Today (green) — instead of a single
// "Yes, create". Today drops the bags back on today's route; Tomorrow dates the
// drop-off tomorrow so it lands on tomorrow's route. The preview block shows the
// date and start time each choice writes, plus the two driver-note lines, so the
// driver sees exactly what the stop and the pickup will say.
export default function InterStoreDropoffDialog({ open, delivery, match, onConfirm, onSkip, pickupPatientName, originatingStoreName, realInterStoreLeg, store, dropoffPatient = null, mergeToday = null, mergeTomorrow = null }) {
  // OWNER REPORT (Dec 16 2026): completing an InterStore pickup from the stop card's
  // popup menu was also CONFIRMING the drop-off. The menu's Complete item fires on
  // pointer-down, and this dialog mounts instantly underneath that same finger, so
  // the finger's lift landed on Today/Tomorrow (or the backdrop, which skips). The
  // dialog is now armed a moment after it opens: until then no choice can be made,
  // so the gesture that opened it can never answer it. Hooks run before the early
  // return so the arming state is always consistent.
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!open) { setArmed(false); return undefined; }
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), 450);
    return () => clearTimeout(timer);
  }, [open, delivery?.id]);

  if (!open) return null;

  const pickupKey = String(delivery?.delivery_date || '').slice(0, 10) || dropoffDayKey('today');
  const todayKey = dropoffDayKey('today');
  const tomorrowKey = dropoffDayKey('tomorrow');
  const startTime = resolveDropoffStartTime({ pickup: delivery, store });
  // OWNER SPEC (Dec 17 2026): the drop-off is written on the destination store's
  // own "(ISD)" patient row, so that row is what enables the choice - an ISP leg
  // only still counts when no "(ISD)" row could be resolved for the store.
  const targetPatient = dropoffPatient || match || null;
  const canCreate = Boolean(targetPatient) || Boolean(realInterStoreLeg);

  return ReactDOM.createPortal(
    <div className="fixed inset-0 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.6)', zIndex: 999999 }} onClick={() => { if (armed) onSkip(); }}>
      <div onClick={(e) => e.stopPropagation()} className="bg-white dark:bg-slate-900 rounded-lg shadow-xl p-6 max-w-md w-full mx-4 space-y-4">
        <div>
          <h3 className="text-lg font-semibold">Create InterStore Drop-off?</h3>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            {(mergeToday || mergeTomorrow)
              ? 'This store already has an open drop-off on the route, so this pickup joins it instead of adding a second stop there.'
              : 'This completed stop looks like an InterStore Pickup.'}
          </p>
        </div>

        <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-sm space-y-1">
          <div><span className="font-semibold">Pickup patient:</span> {pickupPatientName || '—'}</div>
          <div><span className="font-semibold">Originating store:</span> {originatingStoreName || '—'}</div>
        </div>

        {targetPatient ? (
          <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-sm space-y-1">
            <div><span className="font-semibold">Drop-off:</span> {targetPatient.full_name}</div>
            <div><span className="font-semibold">Address:</span> {targetPatient.address}</div>
            <div><span className="font-semibold">Drop-off store:</span> {targetPatient.store_name || delivery?._interstore_dest_name || '—'}</div>
            {(mergeToday || mergeTomorrow) ? (
              <div className="text-xs text-emerald-700 dark:text-emerald-300">Adds {delivery?._interstore_source_name || 'this store'} to the open drop-off, and the extra km keeps the furthest pickup's distance.</div>
            ) : null}
          </div>
        ) : realInterStoreLeg ? (
          <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-200 p-3 text-sm space-y-1">
            <div><span className="font-semibold">Drop-off:</span> real InterStore leg (ISD)</div>
            <div><span className="font-semibold">Stores:</span> {delivery?._interstore_source_name || 'From store'} to {delivery?._interstore_dest_name || 'To store'}</div>
            <div>No &quot;(ISD)&quot; patient row was found for this store, so the leg is kept as it is today.</div>
          </div>
        ) : (
          <div className="rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 p-3 text-sm">
            No matching InterStore Drop-off / ISD patient was found for this pickup yet.
          </div>
        )}

        <div className="rounded-lg bg-slate-50 dark:bg-slate-800 p-3 text-xs space-y-2">
          <div className="font-semibold text-slate-700 dark:text-slate-300">What each choice writes</div>
          <div>
            <span className="inline-block min-w-[70px] font-semibold text-green-700 dark:text-green-400">Today:</span>
            <span>drop-off {stampNoteDate(todayKey)} at {startTime}{mergeToday ? ' (joins the open drop-off)' : ''}</span>
            <div className="mt-1 pl-[70px] text-slate-600 dark:text-slate-400 whitespace-pre-line">{`Pickup notes: ${buildPickupScheduledNote(todayKey, pickupKey)}\nDrop-off notes: ${buildDropoffPickedUpNote(todayKey, pickupKey)}`}</div>
          </div>
          <div>
            <span className="inline-block min-w-[70px] font-semibold text-blue-700 dark:text-blue-400">Tomorrow:</span>
            <span>drop-off {stampNoteDate(tomorrowKey)} at {startTime}{mergeTomorrow ? ' (joins the open drop-off)' : ''}</span>
            <div className="mt-1 pl-[70px] text-slate-600 dark:text-slate-400 whitespace-pre-line">{`Pickup notes: ${buildPickupScheduledNote(tomorrowKey, pickupKey)}\nDrop-off notes: ${buildDropoffPickedUpNote(tomorrowKey, pickupKey)}`}</div>
          </div>
        </div>

        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={() => { if (armed) onSkip(); }}>Cancel</Button>
          <Button
            className="flex-1 bg-blue-600 hover:bg-blue-700 text-white"
            onClick={() => { if (armed) onConfirm('tomorrow'); }}
            disabled={!canCreate || !armed}
          >
            Tomorrow
          </Button>
          <Button
            className="flex-1 bg-green-600 hover:bg-green-700 text-white"
            onClick={() => { if (armed) onConfirm('today'); }}
            disabled={!canCreate || !armed}
          >
            Today
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}