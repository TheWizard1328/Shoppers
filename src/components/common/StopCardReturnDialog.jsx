import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";
import { Undo2 } from "lucide-react";
import { formatPhoneNumber } from '../utils/phoneFormatter';
import { getDriverDisplayName } from '../utils/driverUtils';
import { returnedStampText } from './stopCardActionHelpers';
import { returnDateTag } from '@/components/utils/returnDeliveryBuilder';

// OWNER RULE (Nov 30 2026): the Return confirm dialog mirrors the Retry one —
// same info block, same exact-notes preview, same button style (Tomorrow blue,
// Today green, no icons), and only Confirm/Cancel once the failed date is past.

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

// Local date keys for the Return confirm choices.
function isoDay(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const todayDate = () => isoDay(0);
const tomorrowDate = () => isoDay(1);

// Exactly what handleCreateReturn appends to the FAILED stop's notes.
function returnedStamp(failedDateKey, targetDateKey = null) {
  return returnedStampText(failedDateKey, targetDateKey);
}

function isPastDeliveryDate(delivery) {
  const key = String(delivery?.delivery_date || '').slice(0, 10);
  if (!key) return false;
  return key < isoDay(0);
}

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
  const failedName = patient?.full_name || delivery?.patient_name || 'Unknown';
  const alreadyListed = isMerge && existingNames.some((n) => n.toLowerCase() === String(failedName).toLowerCase());
  const pastDate = isPastDeliveryDate(delivery);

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
      onTouchStart={(e) => e.stopPropagation()}>
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="rounded-lg shadow-xl p-6 max-w-md w-full mx-4 bg-surface max-h-[90vh] overflow-y-auto">
        <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <Undo2 className="w-5 h-5 text-orange-600" />
          {isMerge ? 'Add To Existing Return' : 'Confirm Return'}
        </h3>

        <div className="space-y-3 mb-6 text-sm">
          <p className="text-slate-600 dark:text-slate-400">
            {isMerge
              ? 'Your route already has an incomplete return stop for this store. This patient is added to it:'
              : pastDate
                ? 'This stop failed on an earlier day. Confirm puts the return on today\u2019s route:'
                : 'A new return stop is created for this failed delivery. Choose the day it goes out:'}
          </p>
          <div className="rounded-lg p-3 space-y-2" style={{ background: 'var(--bg-slate-50)' }}>
            <div><span className="font-semibold text-body-2">Patient: {failedName}</span></div>
            <div><span className="font-semibold text-body-2">Address: {patient?.address || store?.address || 'N/A'}</span></div>
            <div><span className="font-semibold text-body-2">Phone: {formatPhoneNumber(patient?.phone || store?.phone || 'N/A')}</span></div>
            <div><span className="font-semibold text-body-2">Failed On: {delivery?.delivery_date || 'N/A'}</span></div>
            <div><span className="font-semibold text-body-2">Assigned Driver: {getDriverDisplayName(driver) || 'N/A'}</span></div>
            <div><span className="font-semibold text-body-2">Return To: {returnPatient.full_name}</span></div>
            {isMerge &&
            <div><span className="font-semibold text-body-2">Existing Return Stop: Stop {existingReturn.stop_order ?? '—'}</span></div>
            }

            <div className="space-y-2 pt-1">
              {isMerge ? (
                <div>
                  <span className="font-semibold text-body-2">Return notes get:</span>
                  <div className="mt-1 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs text-body whitespace-pre-line break-words">
                    {`And: ${failedName}`}
                  </div>
                  {alreadyListed &&
                  <p className="mt-1 text-xs italic text-soft">Already on this return — nothing is duplicated.</p>
                  }
                  <p className="mt-1 text-xs italic text-soft">No new stop is created — the route is not re-optimized.</p>
                </div>
              ) : (
                <>
                  <div>
                    <span className="font-semibold text-body-2">Return stop notes get:</span>
                    <div className="mt-1 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs text-body whitespace-pre-line break-words">
                      {`For: ${failedName}${returnDateTag(delivery?.delivery_date)}\n(RTN)`}
                    </div>
                  </div>
                  <div>
                    <span className="font-semibold text-body-2">Failed stop notes get:</span>
                    <div className="mt-1 space-y-1">
                      <div className="text-xs text-body">
                        <span className="inline-block min-w-[70px] font-semibold text-green-700 dark:text-green-400">Today:</span>
                        {returnedStamp(delivery?.delivery_date, todayDate())}
                      </div>
                      {!pastDate &&
                      <div className="text-xs text-body">
                        <span className="inline-block min-w-[70px] font-semibold text-blue-700 dark:text-blue-400">Tomorrow:</span>
                        {returnedStamp(delivery?.delivery_date, tomorrowDate())}
                      </div>
                      }
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={handleCancelReturn} disabled={isCreatingReturn}>
            Cancel
          </Button>
          {!pastDate && !isMerge &&
          <Button className="flex-1 bg-blue-600 hover:bg-blue-700 text-white" onClick={() => handleConfirmReturn(null, tomorrowDate())} disabled={isCreatingReturn}>
            Tomorrow
          </Button>
          }
          <Button className="flex-1 bg-green-600 hover:bg-green-700 text-white" onClick={() => handleConfirmReturn(null, todayDate())} disabled={isCreatingReturn}>
            {isMerge ? 'Add To Return' : pastDate ? 'Confirm' : 'Today'}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
