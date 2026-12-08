import React from "react";
import { ScanLine } from "lucide-react";
import BarcodeThumb from "@/components/deliveries/BarcodeThumb";

/**
 * OWNER REQUEST (Dec 8 2026): the collapsed card keeps the "R: 2  T: 3" counts
 * beside View, and expanding the card opens a SEPARATE section at the bottom,
 * below the notes and the View link, showing the PHYSICAL barcodes with the TX
 * numbers under them — only the first eight digits of each number printed.
 *
 * Fields come straight off the Delivery record: receipt_barcode_values,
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

/** First eight digits/characters of a scanned code, as the owner asked. */
const shortCode = (value) => String(value || "").replace(/\s+/g, "").slice(0, 8);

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

/** One physical barcode with its first eight characters printed beneath it. */
const BarcodeTile = ({ value, label }) =>
  <div className="flex flex-col items-center gap-0.5 min-w-0 w-full">
    <div className="rounded border px-1.5 py-1 bg-white w-full flex justify-center" style={{ borderColor: "var(--border-slate-300)" }}>
      <BarcodeThumb value={value} height={34} className="w-full h-[34px]" />
    </div>
    <span className="text-[10px] font-mono leading-none text-label">{shortCode(value)}</span>
    {label ? <span className="text-[9px] uppercase tracking-wide leading-none text-soft">{label}</span> : null}
  </div>;

/** The expanded body: physical receipt + RX barcodes, TX numbers beneath. */
export default function DeliveryBarcodeDetails({ delivery }) {
  const { receipts, rx } = barcodeSets(delivery);
  const empty = !receipts.length && !rx.length;

  return (
    <div className="mt-2 pt-2 border-t space-y-2" style={{ borderColor: "var(--border-slate-300)" }}>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-body">
        <ScanLine className="w-3.5 h-3.5" />
        Scanned barcodes
      </div>

      {empty ?
        <div className="text-xs text-soft">No barcodes scanned on this delivery</div> :
        <>
          {/* OWNER REQUEST (Dec 8 2026): the barcodes sit at the bottom of the
              expanded section in a two-per-row grid that wraps into as many rows
              as it needs — never pinned to the right where they covered the rest
              of the card. The separate TX numbers block is gone; each barcode
              still prints the first eight digits of its own code underneath. */}
          <div className="grid grid-cols-2 gap-2">
            {receipts.map((v, i) => <BarcodeTile key={`r-${v}-${i}`} value={v} label="Receipt" />)}
            {rx.map((v, i) => <BarcodeTile key={`x-${v}-${i}`} value={v} label="RX" />)}
          </div>
        </>}
    </div>);
}
