import React from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { RotateCcw, Undo2 } from "lucide-react";
import { formatPhoneNumber } from "@/components/utils/phoneFormatter";

/**
 * OWNER REQUEST (Dec 29 2026): "yes I want the same retry and return confirm
 * panels for these too." Mirrors StopCardRetryDialog / StopCardReturnDialog:
 * the same info block, the same exact-notes preview and the same button colours
 * (blue for a retry, green for a return, Cancel on the left).
 *
 * One difference is deliberate. The stop card asks the driver to pick Today or
 * Tomorrow because both are usually legal at the moment they tap. In this panel
 * the day is not a free choice: the agreed rule is that Retry and Return act on
 * the date the admin has selected and step to the next date only when that
 * driver's route for the selected date is finished. So the panel states the date
 * it will land on and says why it stepped, instead of offering a choice that
 * could break that rule.
 */
function dayLabel(key) {
  const raw = String(key || '').slice(0, 10);
  if (!raw) return 'N/A';
  const [y, m, d] = raw.split('-').map(Number);
  const date = new Date(y, (m || 1) - 1, d || 1);
  const today = new Date();
  const isToday = date.toDateString() === today.toDateString();
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  const isTomorrow = date.toDateString() === tomorrow.toDateString();
  const text = date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  if (isToday) return `Today, ${text}`;
  if (isTomorrow) return `Tomorrow, ${text}`;
  return text;
}

export default function FailedDeliveryConfirmDialog({ plan, isWorking, onCancel, onConfirm }) {
  if (!plan) return null;
  const { action, item, driver, store, patient, targetKey, selectedKey, stepped, existingReturn, notesPreview, failedNotePreview } = plan;
  const isReturn = action === 'return';
  const title = isReturn ? 'Confirm Return' : 'Confirm Retry';

  // OWNER REPORT (Dec 29 2026): "I just tried a retry from the new panel and the
  // confirmation dialogue is opening within this dialogue. It needs to open
  // outside and on top of this dialogue both the retry and return dialogues."
  // This panel is mounted INSIDE the failed-deliveries Radix Dialog, whose
  // content is an animated (transformed) box, so a plain position:fixed child is
  // laid out against that box and clipped to it — it read as a dialog inside a
  // dialog. It now renders through a portal on document.body, exactly like
  // StopCardRetryDialog, with a z-index above every dialog layer and its own
  // pointer-events so Radix's modal lock on the body cannot swallow the clicks.
  // The press handlers stop React's portal bubbling from reaching the card list
  // behind and toggling anything there.
  return createPortal(
    <div className="fixed inset-0 flex items-center justify-center"
      style={{ background: 'rgba(0,0,0,0.45)', zIndex: 999999, pointerEvents: 'auto' }}
      onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onCancel?.(); }}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}>
      <div className="mx-4 w-full max-w-md rounded-lg bg-surface p-5 shadow-xl max-h-[90vh] overflow-y-auto">
        <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-body">
          {isReturn ? <Undo2 className="h-5 w-5 text-emerald-600" /> : <RotateCcw className="h-5 w-5 text-sky-600" />}
          {title}
        </h3>

        <div className="space-y-2 rounded-lg p-3 text-sm" style={{ background: 'var(--bg-slate-50)' }}>
          <div className="font-semibold text-body">{item.patient_label || item.patient_name || 'Patient'}</div>
          <div className="text-xs text-label">{patient?.address || store?.address || item.delivery?.address || 'Address N/A'}</div>
          <div className="text-xs text-label">{formatPhoneNumber(patient?.phone || store?.phone || 'N/A')}</div>
          <div className="text-xs text-label">TR#{item.tracking_number || item.delivery?.tracking_number || 'N/A'} · Failed {String(item.failure_date || item.delivery?.delivery_date || '').slice(0, 10)}</div>
          <div className="text-xs text-label">Driver: {driver?.full_name || item.driver_name || 'N/A'}</div>
          <div className="text-xs text-label">{isReturn ? `Return to: ${existingReturn ? 'existing return stop' : `${store?.name || 'Store'} Return`}` : `Store: ${store?.name || 'N/A'}`}</div>
          {existingReturn &&
            <div className="text-xs font-semibold text-amber-700 dark:text-amber-400">
              Existing Return Stop: Stop {existingReturn.stop_order ?? '—'} — this patient is added to it, no new stop.
            </div>}
        </div>

        <div className="mt-3 space-y-1">
          <div className="text-xs font-semibold text-body">Goes on: {dayLabel(targetKey)}</div>
          {stepped && String(selectedKey || '').slice(0, 10) !== String(targetKey || '').slice(0, 10) &&
            <p className="text-[11px] italic text-soft">
              {(driver?.full_name || item.driver_name || 'That driver')}&apos;s route for {dayLabel(selectedKey)} is finished, so it lands on the next date.
            </p>}
        </div>

        {notesPreview &&
          <div className="mt-3">
            <div className="text-xs font-semibold text-body">{isReturn ? 'Return stop notes get:' : 'Redelivery notes get:'}</div>
            <div className="mt-1 whitespace-pre-line break-words rounded border border-slate-200 bg-white px-2 py-1 text-xs text-body dark:border-slate-700 dark:bg-slate-900">
              {notesPreview}
            </div>
          </div>}

        {/* OWNER REQUEST (Dec 29 2026): the confirmations were missing the note
            the ORIGINAL failed delivery gains, "[Retried] [date]". */}
        {failedNotePreview &&
          <div className="mt-3">
            <div className="text-xs font-semibold text-body">Failed delivery notes get:</div>
            <div className="mt-1 whitespace-pre-line break-words rounded border border-slate-200 bg-white px-2 py-1 text-xs text-body dark:border-slate-700 dark:bg-slate-900">
              {failedNotePreview}
            </div>
          </div>}

        <div className="mt-4 flex gap-2">
          <Button variant="outline" className="flex-1" onClick={onCancel} disabled={isWorking}>Cancel</Button>
          <Button
            className={`flex-1 text-white ${isReturn ? 'bg-green-600 hover:bg-green-700' : 'bg-blue-600 hover:bg-blue-700'}`}
            onClick={onConfirm} disabled={isWorking}>
            {isWorking ? (isReturn ? 'Returning…' : 'Retrying…') : (isReturn ? 'Confirm Return' : 'Confirm Retry')}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
