// OWNER REQUEST (Dec 16 2026): refrigerated items carry a snowflake printed on
// the label (beside the price) and often a round blue FRIDGE sticker on the bag.
// When either scanner sees one, the delivery's Fridge Item box is ticked for
// the driver. Both scanners raise the same window event, so neither needs a
// prop path into the form, and the form ticks the box whichever order the
// patient, the barcodes and the hint arrive in. A hint only ever TICKS the box;
// it never unticks one the dispatcher set by hand.
export const FRIDGE_SCAN_EVENT = 'rxdeliverFridgeScanHint';

export const raiseFridgeScanHint = (source) => {
  try {
    window.dispatchEvent(new CustomEvent(FRIDGE_SCAN_EVENT, { detail: { source: source || 'scan' } }));
  } catch { /* cosmetic, never block a scan */ }
};
