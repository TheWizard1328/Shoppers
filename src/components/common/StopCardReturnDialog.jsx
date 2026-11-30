import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";
import { Undo2, Loader2 } from "lucide-react";
import { formatPhoneNumber } from '../utils/phoneFormatter';
import { getDriverDisplayName } from '../utils/driverUtils';

// Parse the returned-patient names listed in an existing return stop's notes
// ("For: A" + "And: B" lines) for display in merge mode.
function parseReturnNames(notes) {
  const lines = String(notes || '').split('\n');
  const names = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:For|And):\s*(.+)$/i);
    if (m && m[1].trim()) names.push(m[1].trim());
  }
  return names;
}

// Local Edmonton-style date keys for the Return confirm choices.
function isoDay(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const todayDate = () => isoDay(0);
const tomorrowDate = () => isoDay(1);

export default function StopCardReturnDialog({
  showReturnConfirm,
  returnPatient,
  existingReturn,
  handleCancelReturn,
  handleConfirmReturn,
  isCreatingReturn,
  store,
  delivery,
  driver,
  patient
}) {
  if (!showReturnConfirm || !returnPatient) return null;

  const isMerge = Boolean(existingReturn);
  const existingNames = isMerge ? parseReturnNames(existingReturn.delivery_notes) : [];
  const addingName = patient?.full_name || delivery.patient_name || 'Unknown';
  const alreadyListed = isMerge && existingNames.some((n) => n.toLowerCase() === String(addingName).toLowerCase());

  // OWNER FIX (Nov 30 2026): React portals bubble events through the REACT
  // tree, so a click on the backdrop reached the stop card behind it and
  // toggled its expansion. The backdrop swallows its own presses.
  return ReactDOM.createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center"
      style={{ background: 'rgba(0, 0, 0, 0.6)', zIndex: 999999, pointerEvents: 'auto' }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="rounded-lg shadow-xl p-6 max-w-md w-full mx-4 bg-surface"
      >
        <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <Undo2 className="w-5 h-5 text-orange-600" />
          {isMerge ? 'Add To Existing Return' : 'Confirm Return Delivery'}
        </h3>

        <div className="space-y-3 mb-6 text-sm">
          <p className="text-slate-600 dark:text-slate-400">
            {isMerge
              ? 'Your route already has an incomplete return stop for this store. This patient will be added to it:'
              : 'A new return delivery will be created with the following details:'}
          </p>
          <div className="rounded-lg p-3 space-y-2" style={{ background: 'var(--bg-slate-50)' }}>
            <div><span className="font-semibold text-body-2">Return To: {returnPatient.full_name}</span></div>
            <div><span className="font-semibold text-body-2">Address: {returnPatient.address || store?.address || 'N/A'}</span></div>
            <div><span className="font-semibold text-body-2">Phone: {formatPhoneNumber(returnPatient.phone || store?.phone || 'N/A')}</span></div>
            {isMerge ? (
              <>
                <div><span className="font-semibold text-body-2">Existing Return Stop: Stop {existingReturn.stop_order ?? '—'}</span></div>
                <div>
                  <span className="font-semibold text-body-2">Patients On This Return:</span>
                  {existingNames.length > 0
                    ? existingNames.map((name) => <p key={name} className="text-xs text-body">{name}</p>)
                    : <p className="text-xs italic text-soft">None listed</p>}
                </div>
                <div>
                  <span className="font-semibold text-body-2">Adding:</span>
                  <p className="text-xs text-body">And: {addingName}{alreadyListed ? ' (already on this return)' : ''}</p>
                </div>
                <p className="text-xs italic text-soft">No new stop is created — the route is not re-optimized.</p>
              </>
            ) : (
              <>
                <div><span className="font-semibold text-body-2">Delivery Date: {delivery.delivery_date}</span></div>
                <div><span className="font-semibold text-body-2">Assigned Driver: {getDriverDisplayName(driver) || 'N/A'}</span></div>
                <div>
                  <span className="font-semibold text-body-2">Notes:</span>
                  <p className="text-xs text-body">PATIENT RETURN</p>
                  <p className="text-xs text-body">For: {patient?.full_name || delivery.patient_name || 'Unknown'}</p>
                </div>
                <div>
                  <span className="font-semibold text-body-2">Tracking Number:</span>
                  <p className="italic text-soft">Will be assigned when saved</p>
                </div>
              </>
            )}
          </div>
        </div>

        {/* OWNER RULE (Nov 29 2026): the driver confirms the day — Return for
            Tomorrow, Confirm for Today, or Cancel. */}
        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={handleCancelReturn} disabled={isCreatingReturn}>
            Cancel
          </Button>
          <Button className="flex-1 bg-slate-600 hover:bg-slate-700" onClick={() => handleConfirmReturn(null, tomorrowDate())} disabled={isCreatingReturn}>
            {isCreatingReturn ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Undo2 className="w-4 h-4 mr-2" />}
            Return Tomorrow
          </Button>
          <Button className="flex-1 bg-orange-600 hover:bg-orange-700" onClick={() => handleConfirmReturn(null, todayDate())} disabled={isCreatingReturn}>
            {isMerge ? 'Add To Return' : 'Confirm Today'}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}