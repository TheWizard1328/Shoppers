import React from "react";
import { ScanLine } from "lucide-react";

/**
 * OWNER REQUEST (Dec 8 2026): "when dispatchers click on a card for a specific
 * delivery it expands the card to show all scanned receipt and RX barcodes ...
 * the TX numbers under the barcodes ... and next to the view link on the left
 * side of it the number of receipt barcode scanned and the number of TX barcodes
 * scanned. R: 2 T:3".
 *
 * One shared source for both recent-deliveries lists (the patient database and
 * the dashboard slide-out) so the counts and the expanded detail can never drift
 * apart. Fields come straight off the Delivery record: receipt_barcode_values,
 * barcode_values (the RX scans) and tracking_number (the TX number).
 */
export const barcodeSets = (delivery) => {
  const norm = (value) => {
    const raw = Array.isArray(value)
      ? value
      : typeof value === "string"
        ? value.split(/[\n,]+/)
        : [];
    return raw.map((v) => String(v == null ? "" : v).trim()).filter(Boolean);
  };
  return {
    receipts: norm(delivery?.receipt_barcode_values),
    rx: norm(delivery?.barcode_values),
    tx: norm(delivery?.tracking_number)
  };
};

/** "R: 2  T: 3" — receipt scans, then RX scans, sitting left of the View link. */
export const BarcodeCounts = ({ delivery }) => {
  const { receipts, rx } = barcodeSets(delivery);
  return (
    <span
      className="text-xs font-medium tabular-nums shrink-0 text-label"
      title="R: receipt barcodes scanned · T: RX barcodes scanned">
      R: {receipts.length}  T: {rx.length}
    </span>);
};

/** The expanded body: receipt barcodes, RX barcodes, then the TX numbers. */
export default function DeliveryBarcodeDetails({ delivery }) {
  const { receipts, rx, tx } = barcodeSets(delivery);
  const empty = !receipts.length && !rx.length && !tx.length;

  const Column = ({ label, values }) =>
    <div className="min-w-0">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-soft">{label}</div>
      {values.length ?
        <ul className="mt-1 space-y-0.5">
          {values.map((v, i) =>
            <li key={`${v}-${i}`} className="text-xs font-mono break-all text-body">{v}</li>)}
        </ul> :
        <div className="text-xs mt-1 text-soft">none</div>}
    </div>;

  return (
    <div className="mt-2 pt-2 border-t space-y-2" style={{ borderColor: "var(--border-slate-300)" }}>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-body">
        <ScanLine className="w-3.5 h-3.5" />
        Scanned barcodes
      </div>
      {empty ?
        <div className="text-xs text-soft">No barcodes scanned on this delivery</div> :
        <>
          <div className="grid grid-cols-2 gap-3">
            <Column label={`Receipt (${receipts.length})`} values={receipts} />
            <Column label={`RX (${rx.length})`} values={rx} />
          </div>
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-soft">TX numbers</div>
            {tx.length ?
              tx.map((t, i) =>
                <div key={`${t}-${i}`} className="text-xs font-mono break-all text-body">{t}</div>) :
              <div className="text-xs text-soft">none</div>}
          </div>
        </>}
    </div>);
}
