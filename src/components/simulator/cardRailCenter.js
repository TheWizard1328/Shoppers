/**
 * OWNER REQUEST (Dec 26 2026): "it should be the card that the replay marker is heading to
 * that auto centers."
 *
 * Where a horizontal stop-card rail must scroll to put one card in the middle. Pure arithmetic
 * so it can be checked without a DOM: a card to the RIGHT of the rail's middle needs a LARGER
 * scrollLeft (the rail moves its content left), and the result never leaves the scrollable
 * range. `offBy` is the card's centre minus the rail's centre, both from
 * getBoundingClientRect, so a rail scrolled by an ancestor transform still measures correctly.
 */
export const railOffBy = (cardRect, boxRect) => {
  if (!cardRect || !boxRect) return 0;
  const cardMid = cardRect.left + cardRect.width / 2;
  const boxMid = boxRect.left + boxRect.width / 2;
  const off = cardMid - boxMid;
  return Number.isFinite(off) ? off : 0;
};

export const railScrollLeftFor = ({ cardRect, boxRect, scrollLeft = 0, scrollWidth = 0, clientWidth = 0 } = {}) => {
  const max = Math.max(0, (Number(scrollWidth) || 0) - (Number(clientWidth) || 0));
  const left = (Number(scrollLeft) || 0) + railOffBy(cardRect, boxRect);
  return Math.max(0, Math.min(max, left));
};

/** A card counts as centred once it is within this many pixels of the rail's middle. */
export const RAIL_CENTER_TOLERANCE_PX = 8;
