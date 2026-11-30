import React from "react";
import ReactDOM from "react-dom";
import { Button } from "@/components/ui/button";
import { RotateCcw, Loader2 } from "lucide-react";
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

export default function StopCardRetryDialog({
  showRetryConfirm,
  delivery,
  patient,
  driver,
  store,
  isRetrying,
  handleCancelRetry,
  handleConfirmRetry,
}) {
  if (!showRetryConfirm || !delivery) return null;

  return ReactDOM.createPortal(
    <div
      className="fixed inset-0 flex items-center justify-center"
      style={{ background: 'rgba(0, 0, 0, 0.6)', zIndex: 999999, pointerEvents: 'auto' }}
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
          <RotateCcw className="w-5 h-5 text-blue-600" />
          Confirm Retry
        </h3>

        <div className="space-y-3 mb-6 text-sm">
          <p className="text-slate-600 dark:text-slate-400">
            A new delivery is created for this failed stop. Choose the day it goes out:
          </p>
          <div className="rounded-lg p-3 space-y-2" style={{ background: 'var(--bg-slate-50)' }}>
            <div><span className="font-semibold text-body-2">Patient: {patient?.full_name || delivery.patient_name || 'Unknown'}</span></div>
            <div><span className="font-semibold text-body-2">Address: {patient?.address || store?.address || 'N/A'}</span></div>
            <div><span className="font-semibold text-body-2">Phone: {formatPhoneNumber(patient?.phone || store?.phone || 'N/A')}</span></div>
            <div><span className="font-semibold text-body-2">Failed On: {delivery.delivery_date}</span></div>
            <div><span className="font-semibold text-body-2">Assigned Driver: {getDriverDisplayName(driver) || 'N/A'}</span></div>
            <div>
              <span className="font-semibold text-body-2">Driver Notes:</span>
              <p className="text-xs text-body">[Redelivery] {isoDay(0)} or the date chosen</p>
              <p className="text-xs text-body">Original notes get [Retried] [Today]</p>
            </div>
          </div>
        </div>

        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={handleCancelRetry} disabled={isRetrying}>
            Cancel
          </Button>
          <Button className="flex-1 bg-slate-600 hover:bg-slate-700" onClick={() => handleConfirmRetry('tomorrow')} disabled={isRetrying}>
            {isRetrying ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RotateCcw className="w-4 h-4 mr-2" />}
            Retry Tomorrow
          </Button>
          <Button className="flex-1 bg-blue-600 hover:bg-blue-700" onClick={() => handleConfirmRetry('today')} disabled={isRetrying}>
            Confirm Today
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
