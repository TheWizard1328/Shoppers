import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";
import { PackageX } from "lucide-react";
import { resolveFailedPatientName } from '@/components/utils/returnDeliveryBuilder';
import { isTomorrowOnlyWindow } from '@/components/utils/routeCompletionChecker';

// OWNER REQUEST (Dec 23 2026): completing a stop that has the 'DMR Pickup' box
// ticked opens this dialog, in the same family as the Return / Retry / InterStore
// drop-off dialogs: "would you like to create a DMR return for these
// prescriptions?" The collected meds then travel back to the store as a return
// stop against the store's own 'DMR (<Store>)' patient.
//
// Choices match the Return dialog: Cancel (No DMR return), Tomorrow (blue), Today
// (green). After 8pm on a finished route only Tomorrow is offered, same rule as
// Return. Like the InterStore dialog it is ARMED a moment after it opens, so the
// finger that tapped Complete can never answer it.

function isoDay(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function DmrReturnDialog({
  open,
  delivery,
  patient,
  store,
  dmrPatient,
  existingDmrReturn = null,
  allDeliveries = [],
  busy = false,
  onConfirm,
  onSkip,
}) {
  const [armed, setArmed] = React.useState(false);
  React.useEffect(() => {
    if (!open) { setArmed(false); return undefined; }
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), 450);
    return () => clearTimeout(timer);
  }, [open, delivery?.id]);

  if (!open || !delivery) return null;

  const tomorrowOnly = isTomorrowOnlyWindow(delivery, allDeliveries);
  const showToday = !tomorrowOnly;
  const isMerge = Boolean(existingDmrReturn) && !tomorrowOnly;
  const patientName = resolveFailedPatientName({ originalDelivery: delivery, originalPatient: patient });
  const noDmrPatient = !dmrPatient;
  const canAnswer = armed && !busy;

  return ReactDOM.createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center"
      style={{ background: 'rgba(0,0,0,0.6)', zIndex: 999999, pointerEvents: 'auto' }}
      onClick={(e) => { e.stopPropagation(); if (canAnswer) onSkip?.(); }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}>
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="rounded-lg shadow-xl p-6 max-w-md w-full mx-4 bg-surface max-h-[90vh] overflow-y-auto">
        <h3 className="text-lg font-semibold mb-2 flex items-center gap-2">
          <PackageX className="w-5 h-5 text-violet-600" />
          {isMerge ? 'Add To Existing DMR Return' : 'Create DMR Return?'}
        </h3>
        <p className="text-sm text-slate-600 dark:text-slate-400 mb-4">
          {tomorrowOnly
            ? 'This route is finished for today and it is past 8pm, so the DMR return goes out on tomorrow\u2019s route:'
            : isMerge
              ? 'Your route already has an open DMR return for this store. These prescriptions are added to it:'
              : 'This stop was marked DMR Pickup. Create a DMR return so these prescriptions go back to the store?'}
        </p>

        <div className="rounded-lg p-3 space-y-2 text-sm mb-4" style={{ background: 'var(--bg-slate-50)' }}>
          <div><span className="font-semibold text-body-2">Patient: {patientName}</span></div>
          <div><span className="font-semibold text-body-2">Return to: {dmrPatient?.full_name || '\u2014'}</span></div>
          <div><span className="font-semibold text-body-2">Store: {store?.name || '\u2014'}</span></div>
          {!noDmrPatient &&
          <div className="pt-1">
              <span className="font-semibold text-body-2">{isMerge ? 'DMR return notes get:' : 'DMR return stop notes get:'}</span>
              <div className="mt-1 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs text-body whitespace-pre-line break-words">
                {isMerge ? `And: ${patientName}` : `DMR Dropoff for ${patientName}`}
              </div>
            </div>
          }
          {dmrPatient && String(dmrPatient.status || '') === 'inactive' &&
          <p className="text-xs italic text-soft">This store{'\u2019'}s DMR patient is marked inactive from lack of use. It still works for the return.</p>
          }
          {noDmrPatient &&
          <p className="text-xs text-amber-700 dark:text-amber-300">This store has no DMR patient, so a DMR return cannot be created.</p>
          }
        </div>

        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={() => canAnswer && onSkip?.()} disabled={!canAnswer}>
            No
          </Button>
          <Button className="flex-1 bg-blue-600 hover:bg-blue-700 text-white" onClick={() => canAnswer && onConfirm?.(isoDay(1))} disabled={!canAnswer || noDmrPatient}>
            Tomorrow
          </Button>
          {showToday &&
          <Button className="flex-1 bg-green-600 hover:bg-green-700 text-white" onClick={() => canAnswer && onConfirm?.(isoDay(0))} disabled={!canAnswer || noDmrPatient}>
            {isMerge ? 'Add To Return' : 'Today'}
          </Button>
          }
        </div>
      </div>
    </div>,
    document.body
  );
}
