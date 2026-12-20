/**
 * Post-fit marker occlusion check (owner spec, Dec 20 2026).
 *
 * "it is still not checking to see if there are any markers hidden behind any
 *  other elements after the initial map set. If so then we adjust the top or
 *  left padding to move the markers out from under the element. This will end up
 *  doing a double pan/zoom."
 *
 * So the fit is no longer trusted to be correct on paper. After it settles the
 * REAL screen positions are measured — the DOM rect of every marker icon against
 * the DOM rect of every overlay that floats over the map — and if anything is
 * covered, one more padded fit is issued to push it clear. A double pan/zoom is
 * explicitly acceptable; a marker under the stats card is not.
 *
 * Geometry is kept pure and DOM-free (planCorrection) so it can be tested with
 * synthetic rects; the two collect* helpers are the only DOM touchpoints.
 */

/**
 * Overlays that float above the map and can hide a marker. Kept as selectors
 * rather than a ref because the ref path was silently null on desktop (owner
 * device log, Dec 20 2026: mode "no-panel-ref" on every fit), which is why two
 * earlier attempts changed nothing.
 */
export const OVERLAY_SELECTORS = [
  '[data-dashboard-stats-container]',
  '[data-map-banner-overlay]',
  '[data-map-cycle-fab]',
  '[data-weather-bar]',
  '[data-ai-fab]',
];

/** Gap kept between a marker edge and the overlay it was hiding under. */
export const OCCLUSION_GAP_PX = 10;

/** Below this a nudge is not worth a second animation. */
export const MIN_CORRECTION_PX = 12;

/** Never grow one side by more than this fraction of that axis. */
export const MAX_CORRECTION_FRAC = 0.45;

const rectOf = (el, containerRect) => {
  const r = el.getBoundingClientRect();
  if (!r || r.width < 2 || r.height < 2) return null;
  return {
    left: r.left - containerRect.left,
    top: r.top - containerRect.top,
    right: r.right - containerRect.left,
    bottom: r.bottom - containerRect.top,
  };
};

/** Visible overlay boxes inside the map container, in container pixels. */
export function collectOverlayRects(container, extraEls = []) {
  const out = [];
  const containerRect = container.getBoundingClientRect();
  const seen = new Set();
  const els = [];
  for (const sel of OVERLAY_SELECTORS) {
    container.querySelectorAll(sel).forEach((el) => els.push(el));
  }
  for (const el of extraEls) { if (el) els.push(el); }
  for (const el of els) {
    if (!el || seen.has(el)) continue;
    seen.add(el);
    // visibility:hidden still lays out, so skip only truly absent boxes.
    const style = window.getComputedStyle(el);
    if (style.display === 'none') continue;
    if (Number(style.opacity) === 0) continue;
    const rect = rectOf(el, containerRect);
    if (!rect) continue;
    // Only boxes that actually sit inside the map area.
    if (rect.right <= 0 || rect.bottom <= 0) continue;
    out.push({
      name: el.getAttribute('data-dashboard-stats-container') !== null
        ? 'stats'
        : (el.getAttribute('data-map-banner-overlay') !== null ? 'banner' : (el.id || el.className || 'overlay').toString().slice(0, 24)),
      ...rect,
    });
  }
  return out;
}

/** Visible marker icon centres, in container pixels. */
export function collectMarkerRects(container) {
  const containerRect = container.getBoundingClientRect();
  const out = [];
  container.querySelectorAll('.leaflet-marker-icon').forEach((el) => {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    if (Number(style.opacity) === 0) return;
    const rect = rectOf(el, containerRect);
    if (!rect) return;
    out.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
  });
  return out;
}

/**
 * Decide whether a second fit is needed, and on which side.
 *
 * A marker counts as hidden when its CENTRE falls inside an overlay box, which
 * matches what the eye sees (half a pin peeking out still reads as hidden).
 *
 * @returns {{coveredCount:number, axis:'top'|'left'|null, extraPx:number, coverNames:string[]}}
 */
export function planCorrection({
  mapSize,
  overlays,
  markers,
  gap = OCCLUSION_GAP_PX,
  minPx = MIN_CORRECTION_PX,
  maxFrac = MAX_CORRECTION_FRAC,
}) {
  const none = { coveredCount: 0, axis: null, extraPx: 0, coverNames: [] };
  if (!mapSize || !Array.isArray(overlays) || !Array.isArray(markers)) return none;

  let needTop = 0;
  let needLeft = 0;
  let coveredCount = 0;
  const coverNames = new Set();

  for (const m of markers) {
    const cx = (m.left + m.right) / 2;
    const cy = (m.top + m.bottom) / 2;
    // Pick the SMALLEST box that contains the centre, so a marker under the
    // legend is answered by the legend rather than the taller container.
    let best = null;
    let bestArea = Infinity;
    for (const o of overlays) {
      if (cx < o.left || cx > o.right || cy < o.top || cy > o.bottom) continue;
      const area = (o.right - o.left) * (o.bottom - o.top);
      if (area < bestArea) { bestArea = area; best = o; }
    }
    if (!best) continue;
    coveredCount += 1;
    coverNames.add(best.name);
    needTop = Math.max(needTop, best.bottom + gap - m.top);
    needLeft = Math.max(needLeft, best.right + gap - m.left);
  }

  if (coveredCount === 0) return none;

  const capTop = Math.round((mapSize.y || 0) * maxFrac);
  const capLeft = Math.round((mapSize.x || 0) * maxFrac);
  const topOk = needTop > 0 && needTop <= capTop;
  const leftOk = needLeft > 0 && needLeft <= capLeft;
  if (!topOk && !leftOk) return { ...none, coveredCount, coverNames: [...coverNames] };

  // The smaller nudge wins: it disturbs the framing least.
  const axis = topOk && (!leftOk || needTop <= needLeft) ? 'top' : 'left';
  const extraPx = Math.round(axis === 'top' ? needTop : needLeft);
  if (extraPx < minPx) return { ...none, coveredCount, coverNames: [...coverNames] };

  return { coveredCount, axis, extraPx, coverNames: [...coverNames] };
}
