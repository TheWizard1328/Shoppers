import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";
import { RotateCcw } from "lucide-react";
import { redeliveryHead, redeliveryCarriedNotes, retriedStampText } from './stopCardActionHelpers';
import { formatPhoneNumber } from '../utils/phoneFormatter';
import { getDriverDisplayName } from '../utils/driverUtils';

// OWNER RULE (Nov 29 2026): the Retry button opens a confirm dialog so the
// driver picks the day — Retry for Tomorrow, Confirm for Today, or Cancel.
// Mirrors StopCardReturnDialog so both buttons behave the same way.
function isoDay(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// OWNER RULE (Nov 30 2026): once midnight has passed for the failed
// delivery's own date, "Tomorrow" no longer makes sense — the retry goes back
// on TODAY's route, so the dialog offers only Confirm / Cancel.
function isPastDeliveryDate(delivery) {
  const key = String(delivery?.delivery_date || '').slice(0, 10);
  if (!key) return false;
  return key < isoDay(0);
}

function isoDayLocal(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function StopCardRetryDialog({
  showRetryConfirm,
  delivery,
  patient,
  driver,
  store,
  isRetrying,
  handleCancelRetry,
  handleConfirmRetry
}) {
  if (!showRetryConfirm || !delivery) return null;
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
        className="rounded-lg shadow-xl p-6 max-w-md w-full mx-4 bg-surface">
        
        <h3 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <RotateCcw className="w-5 h-5 text-blue-600" />
          Confirm Retry
        </h3>

        <div className="space-y-3 mb-6 text-sm">
          <p className="text-slate-600 dark:text-slate-400">
            {pastDate
              ? 'This stop failed on an earlier day. Confirm puts the retry back on today\u2019s route:'
              : 'A new delivery is created for this failed stop. Choose the day it goes out:'}
          </p>
          <div className="rounded-lg p-3 space-y-2" style={{ background: 'var(--bg-slate-50)' }}>
            <div><span className="font-semibold text-body-2">Patient: {patient?.full_name || delivery.patient_name || 'Unknown'}</span></div>
            <div><span className="font-semibold text-body-2">Address: {patient?.address || store?.address || 'N/A'}</span></div>
            <div><span className="font-semibold text-body-2">Phone: {formatPhoneNumber(patient?.phone || store?.phone || 'N/A')}</span></div>
            <div><span className="font-semibold text-body-2">Failed On: {delivery.delivery_date}</span></div>
            <div><span className="font-semibold text-body-2">Assigned Driver: {getDriverDisplayName(driver) || 'N/A'}</span></div>
            <div className="space-y-2">
              <div>
                <span className="font-semibold text-body-2">Driver Notes get (new delivery):</span>
                <div className="mt-1 space-y-1">
                  <div className="text-xs text-body">
                    <span className="inline-block min-w-[70px] font-semibold text-green-700 dark:text-green-400">Today:</span>
                    {redeliveryHead(delivery, isoDay(0))}
                  </div>
                  {!pastDate &&
                  <div className="text-xs text-body">
                    <span className="inline-block min-w-[70px] font-semibold text-blue-700 dark:text-blue-400">Tomorrow:</span>
                    {redeliveryHead(delivery, isoDay(1))}
                  </div>
                  }
                </div>
                {redeliveryCarriedNotes(delivery) &&
                <div className="mt-1 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 px-2 py-1 text-xs text-body whitespace-pre-line break-words">
                  <span className="font-semibold">then the existing notes ([FAILED] lines stay on the failed stop):</span>{'\n'}{redeliveryCarriedNotes(delivery)}
                </div>
                }
                



                
              </div>
              <div>
                <span className="font-semibold text-body-2">Original notes get:</span>
                <div className="mt-1 space-y-1">
                  <div className="text-xs text-body">
                    <span className="inline-block min-w-[70px] font-semibold text-green-700 dark:text-green-400">Today:</span>
                    {retriedStampText(delivery.delivery_date, isoDayLocal(0))}
                  </div>
                  {!pastDate &&
                  <div className="text-xs text-body">
                    <span className="inline-block min-w-[70px] font-semibold text-blue-700 dark:text-blue-400">Tomorrow:</span>
                    {retriedStampText(delivery.delivery_date, isoDayLocal(1))}
                  </div>
                  }
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={handleCancelRetry} disabled={isRetrying}>
            Cancel
          </Button>
          {!pastDate &&
          <Button className="flex-1 bg-blue-600 hover:bg-blue-700 text-white" onClick={() => handleConfirmRetry('tomorrow')} disabled={isRetrying}>
            Tomorrow
          </Button>
          }
          <Button className="flex-1 bg-green-600 hover:bg-green-700 text-white" onClick={() => handleConfirmRetry('today')} disabled={isRetrying}>
            {pastDate ? 'Confirm' : 'Today'}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}