import React, { useEffect, useState } from "react";
import { ScanLine, X } from "lucide-react";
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
// OWNER REQUEST (Dec 8 2026): the drawn barcode is the EIGHT-DIGIT code, not the
// whole stored value — "only barcodes for the eight digits not the entire stored
// barcode" — so both the mini tile and the enlarged view encode shortCode(value).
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
const BarcodeTile = ({ value, onOpen }) =>
  <button
    type="button"
    onClick={(e) => { e.stopPropagation(); onOpen?.(value); }}
    title="Tap to enlarge this barcode"
    className="flex flex-col items-center gap-0.5 min-w-0 w-full cursor-zoom-in">
    <div className="rounded border px-1.5 py-1 bg-white w-full flex justify-center" style={{ borderColor: "var(--border-slate-300)" }}>
      <BarcodeThumb value={shortCode(value)} height={34} className="w-full h-[34px]" />
    </div>
    <span className="text-[10px] font-mono leading-none text-label">{shortCode(value)}</span>
  </button>;

/** A titled group of barcodes, two per row. */
const BarcodeGroup = ({ title, values, onOpen }) => {
  if (!values.length) return null;
  return (
    <div className="space-y-1.5">
      <div className="text-[10px] font-semibold uppercase tracking-wide text-soft">{title} ({values.length})</div>
      <div className="grid grid-cols-2 gap-2">
        {values.map((v, i) => <BarcodeTile key={`${title}-${v}-${i}`} value={v} onOpen={onOpen} />)}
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
  // OWNER REQUEST (Dec 8 2026): "each barcode is clickable to enlarge it into the
  // center of the screen. On a mobile phone have it the screen width, on wider
  // screen devices make sure it's got a maximum width so it doesn't be too big."
  const [enlarged, setEnlarged] = useState(null);
  useEffect(() => {
    if (!enlarged) return;
    const onKey = (e) => { if (e.key === "Escape") setEnlarged(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enlarged]);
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
      <BarcodeGroup title="Receipts" values={receipts} onOpen={setEnlarged} />
      <BarcodeGroup title="RX barcodes" values={rx} onOpen={setEnlarged} />
      {enlarged ?
        <div
          className="fixed inset-0 z-[10060] flex items-center justify-center p-4"
          style={{ background: "rgba(15,23,42,0.72)" }}
          onClick={(e) => { e.stopPropagation(); setEnlarged(null); }}>
          <div
            className="relative w-full max-w-md rounded-xl bg-white shadow-2xl p-4"
            onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setEnlarged(null)}
              aria-label="Close barcode"
              className="absolute right-2 top-2 h-8 w-8 flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100">
              <X className="w-4 h-4" />
            </button>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 pt-1 pb-2">Scanned barcode</div>
            <div className="flex justify-center overflow-hidden">
              <BarcodeThumb value={shortCode(enlarged)} height={110} barWidth={3} className="w-full h-[110px]" />
            </div>
            <div className="mt-2 text-center text-xs font-mono text-slate-700 break-all">{shortCode(enlarged)}</div>
          </div>
        </div> : null}
    </div>);
}
