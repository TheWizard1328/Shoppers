import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom";
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { AlertTriangle, X, Receipt, Pill } from "lucide-react";
import BarcodeThumb from "@/components/deliveries/BarcodeThumb";
import { loadFailedRefundMarksMap } from "@/components/square/useSquareBalancesSummary";

// OWNER RULE (Nov 29 2026): a failed COD delivery that has not been marked
// Refunded on the Square Balances page (and has no matching Return delivery
// recorded) puts a banner at the top of the assigned dispatcher's screen.
// Clicking it opens the patient details, the delivery date and the receipt /
// Rx barcode images so the refund can be sorted out.
const LOOKBACK_DAYS = 14;

function dayKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function DispatcherRefundBanner({ currentUser, isDispatcher, isAdmin }) {
  const [rows, setRows] = useState([]);
  const [open, setOpen] = useState(false);
  const allowed = Boolean(isDispatcher || isAdmin || currentUser?.role === 'admin');

  useEffect(() => {
    if (!allowed) return;
    let cancelled = false;
    const load = async () => {
      try {
        const [failed, marks] = await Promise.all([
          base44.entities.Delivery.filter({ status: 'failed' }, '-delivery_date', 200).catch(() => []),
          loadFailedRefundMarksMap().catch(() => ({})),
        ]);
        const floor = new Date();
        floor.setDate(floor.getDate() - LOOKBACK_DAYS);
        const floorKey = dayKey(floor);
        const needed = (failed || []).filter((d) => {
          if (!d || !d.id) return false;
          const amount = Number(d.cod_total_amount_required || 0) || Number(d.cod_retried_amount || 0);
          if (!(amount > 0)) return false;
          const dateKey = String(d.delivery_date || '').slice(0, 10);
          if (!dateKey || dateKey < floorKey) return false;
          if (marks?.[String(d.id)]) return false;          // already marked refunded
          if (String(d.cod_refunded_at || '')) return false;
          const notes = String(d.delivery_notes || '');
          if (/\[Returned\]/i.test(notes)) return false;     // return recorded
          if (String(d.cod_returned_at || '')) return false;
          return true;
        });
        if (!cancelled) setRows(needed);
      } catch { /* banner is advisory */ }
    };
    load();
    const id = setInterval(load, 120000);
    return () => { cancelled = true; clearInterval(id); };
  }, [allowed]);

  const sorted = useMemo(() => rows.slice().sort((a, b) => String(b.delivery_date || '').localeCompare(String(a.delivery_date || ''))), [rows]);

  if (!allowed || sorted.length === 0) return null;

  return (
    <>
      <div
        className="fixed top-0 left-0 right-0 z-[9000] flex items-center justify-center gap-2 px-3 py-2 text-sm font-semibold text-white bg-red-600 cursor-pointer shadow-lg"
        onClick={() => setOpen(true)}
        role="button"
        aria-label="Failed COD refunds needed"
      >
        <AlertTriangle className="w-4 h-4" />
        {sorted.length} failed COD{sorted.length === 1 ? '' : 's'} need a refund
        <span className="font-normal opacity-90">· tap for patient details</span>
      </div>

      {open && ReactDOM.createPortal(
        <div className="fixed inset-0 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.6)', zIndex: 999999 }}>
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="rounded-lg shadow-xl p-5 max-w-2xl w-full mx-4 max-h-[86vh] overflow-y-auto bg-surface"
          >
            <div className="flex items-start justify-between mb-3">
              <h3 className="text-lg font-semibold flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-red-600" />
                Failed CODs needing a refund
              </h3>
              <Button variant="ghost" size="sm" onClick={() => setOpen(false)}><X className="w-4 h-4" /></Button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
              Record the matching Return delivery, then mark the COD Refunded on the Square Balances page. The banner clears once it is refunded.
            </p>
            <div className="space-y-3">
              {sorted.map((d) => {
                const amount = Number(d.cod_total_amount_required || 0) || Number(d.cod_retried_amount || 0);
                const rx = Array.isArray(d.barcode_values) ? d.barcode_values.filter(Boolean) : [];
                const receipt = Array.isArray(d.receipt_barcode_values) ? d.receipt_barcode_values.filter(Boolean) : [];
                return (
                  <div key={d.id} className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold truncate">{d.patient_name || 'Patient'}</div>
                        <div className="text-xs text-slate-500 dark:text-slate-400">
                          Delivered {String(d.delivery_date || '').slice(0, 10)}{d.tracking_number ? ` · TR# ${d.tracking_number}` : ''}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-bold text-red-600">${amount.toFixed(2)}</div>
                        <div className="text-[11px] text-slate-500">COD to refund</div>
                      </div>
                    </div>
                    {rx.length > 0 && (
                      <div>
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"><Pill className="w-3 h-3" /> Rx barcodes</div>
                        <div className="flex flex-wrap gap-2">
                          {rx.map((v, i) => (
                            <div key={`rx-${i}`} className="rounded border border-slate-200 dark:border-slate-700 bg-white p-1">
                              <BarcodeThumb value={v} height={32} />
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {receipt.length > 0 && (
                      <div>
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"><Receipt className="w-3 h-3" /> Receipt barcodes</div>
                        <div className="flex flex-wrap gap-2">
                          {receipt.map((v, i) => (
                            <div key={`rc-${i}`} className="rounded border border-slate-200 dark:border-slate-700 bg-white p-1">
                              <BarcodeThumb value={v} height={32} />
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {rx.length === 0 && receipt.length === 0 && (
                      <div className="text-xs italic text-slate-400">No barcode images on this delivery.</div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="flex justify-end mt-4">
              <Button variant="outline" onClick={() => setOpen(false)}>Close</Button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
