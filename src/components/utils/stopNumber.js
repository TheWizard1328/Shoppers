/**
 * The ONE number a stop is labelled with.
 *
 * OWNER REPORT (Dec 14 2026): "the polylines seem to look correct for those four
 * stops right from the get-go and yet I was seeing the stop order numbers
 * basically backtracking and then later seeing the stop order numbers in the
 * correct order following the polyline ... even after hitting the refresh spinner
 * or restarting the app didn't fix them."
 *
 * Root cause: every badge read `display_stop_order` FIRST, which is a RENDER-TIME
 * position assigned in Dashboard's deliveriesWithStopOrder memo (1..N across the
 * finished-first merge, and frozen outright while the route display-order lock
 * holds a pre-action snapshot). That position is a property of the client's list,
 * not of the route: a local renumber, a partial IDB slice, a held lock or a stale
 * sort could all print numbers that disagreed with the committed stop_order the
 * polylines were drawn against. The map drew 20 -> 21 -> 22 -> 23 while the cards
 * read 20 -> 22 -> 21 -> 23, and the badge kept lying until a background sync
 * rewrote the local rows.
 *
 * RULE: the stored stop_order is the route. It is what the optimizer stamped and
 * what every polyline leg was chained to, so it is what the driver must read.
 * display_stop_order is only a fallback for a stop that has no valid order yet
 * (a freshly created stop before its first optimization).
 */
export const stopNumber = (delivery, fallback = null) => {
  const stored = Number(delivery?.stop_order);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const display = Number(delivery?.display_stop_order);
  if (Number.isFinite(display) && display > 0) return display;
  return fallback;
};

export default stopNumber;
