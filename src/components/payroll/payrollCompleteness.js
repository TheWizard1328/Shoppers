// ── A SAVE MAY NOT SHRINK A RECORD'S DELIVERY-BACKED TOTALS (owner, Jan 1 2027) ──
// "the Payroll Summary PDF generator is off by a full pay roll cycle ... there is
// some data on the PDF for Dec 16 to 31 2026 that does not correspond to anything
// I can see in the actual data."
//
// Proof from the live table: Robert's Dec 16-31 record first held 306 deliveries
// (gross 2,232.15, fee 543.15, payable 2,999.57). A later whole-record write left
// 228 deliveries (gross 1,617.87, fee 483.75, payable 1,845.37) - 78 short. His
// deliveries for those days, read in full, are 306 counted. The PDF was faithful;
// the record under it had been overwritten by a page whose delivery read was
// partial (the same thin-read failure w849 fixed for past dates).
//
// Every whole-record writer stamps counts, gross and tax from the page's live
// computation, so a partial read becomes permanent money. This helper decides
// whether the page's totals are trustworthy enough to replace what is stored.

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * True when the page's live totals cover LESS work than the stored record already
 * holds for the same cycle. A confirmed or finalized record is never allowed to
 * shrink silently; a draft may (a delivery can be cancelled), but only by a small
 * margin, so a partial read cannot wipe a third of a cycle out of a draft either.
 */
export function liveTotalsShrinkRecord(record, live, { tolerance = 0.02 } = {}) {
  if (!record || !live) return false;
  const storedDeliveries = num(record.total_deliveries);
  const liveDeliveries = num(live.totalDeliveries ?? live.total_deliveries);
  if (storedDeliveries <= 0) return false;
  const confirmed = ['driver_finalized', 'admin_finalized'].includes(String(record.status || ''));
  const allowedLoss = confirmed ? 0 : Math.max(1, Math.floor(storedDeliveries * tolerance));
  return liveDeliveries < storedDeliveries - allowedLoss;
}

/**
 * The fields a whole-record save must keep from the STORED record when the live
 * totals are short. Money and counts that come from deliveries stay as stored;
 * everything the user actually changed (notes, paid, bonus, deductions, status)
 * still goes through.
 */
export const DELIVERY_BACKED_FIELDS = [
  'total_deliveries', 'total_extra_km', 'total_oversized_deliveries', 'total_after_hours_deliveries',
  'net_pay', 'base_pay', 'tax_amount', 'gross_pay', 'payable_amount',
  'pay_rate_per_delivery', 'extra_km_rate', 'extra_km_limit', 'oversized_item_rate',
];

export function keepStoredDeliveryTotals(record, proposed) {
  const next = { ...proposed };
  DELIVERY_BACKED_FIELDS.forEach((key) => {
    if (record && record[key] !== undefined && record[key] !== null) next[key] = record[key];
  });
  return next;
}
