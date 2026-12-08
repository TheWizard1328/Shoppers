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
// OWNER REQUEST (Dec 8 2026): drop the "Receipt" / "RX" words under each code —
// the number alone sits under its barcode, and the section heading already says
// which kind of scan it is.
const BarcodeTile = ({ value }) =>
  <div className="flex flex-col items-center gap-0.5 min-w-0 w-full">
    <div className="rounded border px-1.5 py-1 bg-white w-full flex justify-center" style={{ borderColor: "var(--border-slate-300)" }}>
      <BarcodeThumb value={value} height={34} className="w-full h-[34px]" />
    </div>
    <span className="text-[10px] font-mono leading-none text-label">{shortCode(value)}</span>
  </div>;

/** A titled group of barcodes, two per row. */
const BarcodeGroup = ({ title, values }) => {
  if (!values.length) return null;
  return (
    <div className="space-y-1.5">
      <div className="text-[10px] font-semibold uppercase tracking-wide text-soft">{title} ({values.length})</div>
      <div className="grid grid-cols-2 gap-2">
        {values.map((v, i) => <BarcodeTile key={`${title}-${v}-${i}`} value={v} />)}
      </div>
    </div>);
};

/**
 * OWNER REQUEST (Dec 8 2026, second pass): "They should be sitting below the notes
 * section below the link for the view and below the total counts ... in an entire
 * section of their own below a divider below all these current items on the card
 * with receipts on the first section and all the RX barcodes two at a time per row
 * below the receipts."
 *
 * So this renders as a full-width block AFTER the notes / Edit / counts / View row,
 * under its own divider: receipts first, two per row, then RX barcodes, two per row.
 */
export default function DeliveryBarcodeDetails({ delivery }) {
  const { receipts, rx } = barcodeSets(delivery);
  if (!receipts.length && !rx.length) {
    return (
      <div className="w-full mt-2 pt-2 border-t" style={{ borderColor: "var(--border-slate-300)" }}>
        <div className="flex items-center gap-1.5 text-xs font-semibold text-body">
          <ScanLine className="w-3.5 h-3.5" />
          Scanned barcodes
        </div>
        <div className="text-xs mt-1 text-soft">No barcodes scanned on this delivery</div>
      </div>);
  }
  return (
    <div className="w-full mt-2 pt-2 border-t space-y-3" style={{ borderColor: "var(--border-slate-300)" }}>
      <div className="flex items-center gap-1.5 text-xs font-semibold text-body">
        <ScanLine className="w-3.5 h-3.5" />
        Scanned barcodes
      </div>
      <BarcodeGroup title="Receipts" values={receipts} />
      <BarcodeGroup title="RX barcodes" values={rx} />
    </div>);
}
