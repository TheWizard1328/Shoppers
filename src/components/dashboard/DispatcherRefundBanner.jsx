import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom";
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { AlertTriangle, X, Receipt, Pill, User } from "lucide-react";
import BarcodeThumb from "@/components/deliveries/BarcodeThumb";
import { generateDriverColor, getContrastColor } from "@/components/utils/colorGenerator";
import { isAppOwner, userHasRole } from "@/components/utils/userRoles";
import { useAppData } from "@/components/utils/AppDataContext";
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

function fmtDate(value) {
  const key = String(value || '').slice(0, 10);
  const d = new Date(`${key}T12:00:00`);
  if (!Number.isFinite(d.getTime())) return key || '—';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
}

function fmtTime(value) {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{2}:\d{2}/.test(value)) {
    const [h, m] = value.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
}

// "Attempted on: Nov 29, 26 - 3:42 PM"
function attemptedAt(delivery) {
  const datePart = fmtDate(delivery?.delivery_date);
  const time = fmtTime(delivery?.actual_delivery_time) || fmtTime(delivery?.updated_date) || fmtTime(delivery?.created_date);
  return time ? `${datePart} - ${time}` : datePart;
}

export default function DispatcherRefundBanner({ currentUser, isDispatcher, isAdmin, inline = false, fluid = false }) {
  const appData = useAppData?.() || {};
  const patientsList = appData.patients || [];
  const driversList = appData.drivers || appData.appUsers || [];
  const [rows, setRows] = useState([]);
  const [open, setOpen] = useState(false);
  // OWNER RULE (Nov 29 2026): drivers never see this, the App Owner sees every
  // store, and a store dispatcher only sees failed deliveries for their stores.
  const owner = isAppOwner(currentUser);
  const admin = Boolean(isAdmin) || userHasRole(currentUser, 'admin');
  const driver = userHasRole(currentUser, 'driver');
  // OWNER REQUEST (Dec 14 2026): "i need the dispatchers to see this red COD
  // refund badge on the dashboard centered at the top of the map." Store owners
  // run the same store-scoped interface, so they get it too.
  const allowed = !driver && Boolean(
    owner || admin || isDispatcher ||
    userHasRole(currentUser, 'dispatcher') || userHasRole(currentUser, 'store_owner')
  );
  const myStoreIds = owner || admin ? null : (currentUser?.store_ids || []).map(String).filter(Boolean);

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
          // OWNER RULE (Nov 29 2026): a [Retried] failed delivery is handled by
          // the retry, so it must not appear as needing a refund.
          if (/\[Retried\]/i.test(notes)) return false;
          if (String(d.cod_returned_at || '')) return false;
          if (myStoreIds && !myStoreIds.includes(String(d.store_id || ''))) return false;
          return true;
        });
        // OWNER RULE (Nov 29 2026): never show "Patient" when a name exists.
        // Deliveries outside the loaded window have no patient record in app
        // data, so resolve any still-missing name straight from the server.
        const localName = (d) => {
          if (d.patient_name) return d.patient_name;
          const p = patientsList.find((x) => x && (x.id === d.patient_id || x.patient_id === d.patient_id));
          return p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || '';
        };
        const fetched = {};
        const missingIds = [...new Set(needed.filter((d) => !localName(d)).map((d) => d.patient_id).filter(Boolean))];
        await Promise.all(missingIds.slice(0, 40).map(async (pid) => {
          try {
            const p = await base44.entities.Patient.get(pid);
            fetched[pid] = p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || '';
          } catch { /* leave blank */ }
        }));
        if (!cancelled) {
          setRows(needed.map((d) => ({ ...d, _patientLabel: localName(d) || fetched[d.patient_id] || '' })));
        }
      } catch { /* banner is advisory */ }
    };
    load();
    const id = setInterval(load, 120000);
    // OWNER RULE (Nov 29 2026): the warning and its dialog stay live over the
    // websocket — any delivery change or a refund mark on Square Balances
    // (AppSettings write) reloads the list immediately.
    const onWs = () => { if (!cancelled) load(); };
    window.addEventListener('deliveriesUpdated', onWs);
    window.addEventListener('appSettingsUpdated', onWs);
    window.addEventListener('squareBalancesChanged', onWs);
    return () => {
      cancelled = true;
      clearInterval(id);
      window.removeEventListener('deliveriesUpdated', onWs);
      window.removeEventListener('appSettingsUpdated', onWs);
      window.removeEventListener('squareBalancesChanged', onWs);
    };
  }, [allowed, (myStoreIds || []).join(',')]);

  const nameOf = (d) => {
    if (d._patientLabel) return d._patientLabel;
    if (d.patient_name) return d.patient_name;
    const p = patientsList.find((x) => x && (x.id === d.patient_id || x.patient_id === d.patient_id));
    return p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'Patient';
  };
  const driverOf = (d) => {
    if (d.driver_name) return d.driver_name;
    const u = driversList.find((x) => x && (x.user_id === d.driver_id || x.id === d.driver_id));
    return u?.user_name || u?.full_name || 'Unassigned';
  };

  const sorted = useMemo(() => rows.slice().sort((a, b) => String(b.delivery_date || '').localeCompare(String(a.delivery_date || ''))), [rows]);

  if (!allowed || sorted.length === 0) return null;

  return (
    <>
      <div
        className={`${inline ? 'mx-auto w-fit my-2' : fluid ? 'mx-auto w-fit' : 'fixed top-2 left-1/2 -translate-x-1/2 z-[9000]'} flex items-center justify-center gap-2 px-4 py-1.5 text-sm font-semibold text-white bg-red-600 rounded-full cursor-pointer shadow-lg ${inline || fluid ? 'flex-wrap text-center max-w-[min(92vw,520px)]' : 'whitespace-nowrap'}`}
        onClick={() => setOpen(true)}
        role="button"
        aria-label="Failed COD refunds needed"
      >
        <AlertTriangle className="w-4 h-4" />
        {sorted.length} failed deliver{sorted.length === 1 ? 'y' : 'ies'} with COD's still require{sorted.length === 1 ? 's' : ''} a refund
        <span className="font-normal opacity-90">· Click for more info</span>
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
                        <div className="text-sm font-semibold text-body truncate max-w-[240px]">{nameOf(d)}</div>
                        <div className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                          Attempted on: {attemptedAt(d)}
                        </div>
                        {d.tracking_number ? (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">TR# {d.tracking_number}</div>
                        ) : null}
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-bold text-red-600">${amount.toFixed(2)}</div>
                        <div className="text-[11px] text-slate-500">COD to refund</div>
                        {(() => {
                          const dn = driverOf(d);
                          const bg = dn !== 'Unassigned' ? generateDriverColor(dn) : '#94a3b8';
                          return (
                            <div className="mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ background: bg, color: getContrastColor(bg) }}>
                              <User className="w-3 h-3" />
                              {dn}
                            </div>
                          );
                        })()}
                      </div>
                    </div>
                    {(() => {
                      // OWNER RULE (Nov 29 2026): keep the driver's carriage
                      // returns as separate lines, never joined with a dot.
                      const cleanNotes = String(d.delivery_notes || '')
                        .split(/\r?\n/)
                        .map((line) => line.replace(/\[(Retried|Returned|Redelivery)\]\s*\[[^\]]*\]/gi, '').trim())
                        .filter(Boolean)
                        .join('\n');
                      if (!cleanNotes) return null;
                      return (
                        <div className="rounded bg-slate-50 dark:bg-slate-800/60 px-2 py-1">
                          <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">Delivery notes</div>
                          <div className="text-xs text-body break-words whitespace-pre-line">{cleanNotes}</div>
                        </div>
                      );
                    })()}
                    {/* OWNER REQUEST (Dec 14 2026): "place the Receipt and Rx
                        barcodes side by side in 2 horizontal scrolling cards.
                        Receipts on left and Rx on right." Each side is its own
                        card with a header and a single-row strip that scrolls
                        sideways, so a stop with several scans never pushes the
                        panel taller. Rx barcodes encode only the first 8 digits
                        (BarcodeThumb isRx) because the raw label is a 36-digit
                        wall of bars; the printed code underneath is the same 8
                        digits. Receipts keep their full value. */}
                    <div className="grid grid-cols-2 gap-2 items-stretch">
                      {/* Receipts — left */}
                      <div className="flex h-full min-w-0 flex-col rounded border border-slate-200 dark:border-slate-700 p-1.5">
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"><Receipt className="w-3 h-3" /> Receipt barcodes</div>
                        {receipt.length > 0 ? (
                          <div className="flex gap-2 overflow-x-auto pb-1">
                            {receipt.map((v, i) => (
                              <div key={`rc-${i}`} className="shrink-0 rounded border border-slate-200 dark:border-slate-700 bg-white p-1">
                                <BarcodeThumb value={v} height={32} barWidth={1.2} className="h-8" />
                                <div className="mt-0.5 whitespace-nowrap text-center font-mono text-[10px] leading-tight text-slate-600">{String(v)}</div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="flex-1 text-[11px] italic leading-tight text-slate-400">No receipt barcode scanned on this delivery.</div>
                        )}
                      </div>
                      {/* Rx — right */}
                      <div className="flex h-full min-w-0 flex-col rounded border border-slate-200 dark:border-slate-700 p-1.5">
                        <div className="flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1"><Pill className="w-3 h-3" /> Rx barcodes</div>
                        {rx.length > 0 ? (
                          <div className="flex gap-2 overflow-x-auto pb-1">
                            {rx.map((v, i) => (
                              <div key={`rx-${i}`} className="shrink-0 rounded border border-slate-200 dark:border-slate-700 bg-white p-1">
                                <BarcodeThumb value={v} height={32} isRx barWidth={0.9} className="h-8" />
                                <div className="mt-0.5 whitespace-nowrap text-center font-mono text-[10px] leading-tight text-slate-600">{String(v).slice(0, 8)}</div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="flex-1 text-[11px] italic leading-tight text-slate-400">No Rx barcode scanned on this delivery.</div>
                        )}
                      </div>
                    </div>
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
