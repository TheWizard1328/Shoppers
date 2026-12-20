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
  // The whole stats container: the card AND the driver/store legend row live
  // inside this element (measured on the owner's device: container 8,3-392,178
  // with the legend occupying 115-178 of it), so one box covers both. The
  // legend selector is listed too so it is still watched if it ever moves out.
  '[data-dashboard-stats-container]',
  '[data-stats-legend]',
  '[data-map-banner-overlay]',
  '[data-map-cycle-fab]',
  // OWNER SPEC (Dec 20 2026): markers hidden behind ANY higher element count,
  // so the stop cards are obstacles too (a bottom correction pushes them up).
  // data-weather-bar and data-ai-fab were listed here but do not exist in the
  // markup, so they could never match.
  '[data-stop-cards-strip]',
  '[data-stop-cards-panel]',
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
 * Decide whether a second fit is needed, and which padding side to grow.
 *
 * OWNER SPEC (Dec 20 2026): "once we detect that a map marker is sitting under
 * any other element we need to determine if the Top, Bottom, Left and/or right
 * paddings need to be adjusted from the current base value then refit, pan and/or
 * zoom with added values."
 *
 * Leaflet padding is an ABSOLUTE inset from the map edge, so the value that
 * clears an overlay is fixed by where the overlay sits: a card whose bottom edge
 * is at y=178 needs a TOP padding of at least 178 + gap, whatever the current
 * padding happens to be. Adding a delta to the base would land the marker at
 * base + delta and leave it under the card. So this returns `requiredPx` (the
 * absolute padding the caller must apply on that side) and `extraPx` (how much
 * that changes the base), and the axis is chosen by the SMALLEST change so the
 * framing is disturbed as little as possible.
 *
 * An axis only counts when the obstacle leaves room on that side: a bottom bar
 * that already reaches the map's bottom edge cannot be escaped by pushing
 * content further down, and its raw requirement is often the smallest number.
 *
 * @returns {{coveredCount:number, axis:'top'|'bottom'|'left'|'right'|null,
 *            requiredPx:number, extraPx:number, coverNames:string[]}}
 */
export function planCorrection({
  mapSize,
  overlays,
  markers,
  basePadding = { top: 0, right: 0, bottom: 0, left: 0 },
  gap = OCCLUSION_GAP_PX,
  minPx = MIN_CORRECTION_PX,
  maxFrac = MAX_CORRECTION_FRAC,
}) {
  const none = { coveredCount: 0, axis: null, requiredPx: 0, extraPx: 0, coverNames: [] };
  if (!mapSize || !Array.isArray(overlays) || !Array.isArray(markers)) return none;

  const W = mapSize.x || 0;
  const H = mapSize.y || 0;
  const base = {
    top: Number(basePadding.top) || 0,
    right: Number(basePadding.right) || 0,
    bottom: Number(basePadding.bottom) || 0,
    left: Number(basePadding.left) || 0,
  };

  let reqTop = 0;
  let reqBottom = 0;
  let reqLeft = 0;
  let reqRight = 0;
  let coveredCount = 0;
  const coverNames = new Set();
  let feasTop = true;
  let feasBottom = true;
  let feasLeft = true;
  let feasRight = true;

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

    // Absolute inset each side needs so the marker sits clear of this box.
    reqTop = Math.max(reqTop, best.bottom + gap);
    reqBottom = Math.max(reqBottom, H - best.top + gap);
    reqLeft = Math.max(reqLeft, best.right + gap);
    reqRight = Math.max(reqRight, W - best.left + gap);

    const markerH = Math.max(1, m.bottom - m.top);
    const markerW = Math.max(1, m.right - m.left);
    if (best.bottom + gap + markerH > H) feasTop = false;
    if (H - best.top + gap + markerH > H) feasBottom = false;
    if (best.right + gap + markerW > W) feasLeft = false;
    if (W - best.left + gap + markerW > W) feasRight = false;
  }

  if (coveredCount === 0) return none;

  const candidates = [
    { axis: 'top', required: reqTop, delta: reqTop - base.top, cap: Math.round(H * maxFrac), ok: feasTop },
    { axis: 'bottom', required: reqBottom, delta: reqBottom - base.bottom, cap: Math.round(H * maxFrac), ok: feasBottom },
    { axis: 'left', required: reqLeft, delta: reqLeft - base.left, cap: Math.round(W * maxFrac), ok: feasLeft },
    { axis: 'right', required: reqRight, delta: reqRight - base.right, cap: Math.round(W * maxFrac), ok: feasRight },
  ].filter((c) => c.ok && c.delta > 0 && c.delta <= c.cap);

  // No side needs a BIGGER inset (the base padding already reserves that side,
  // e.g. a marker that ended up under the stop cards because the fit never
  // included it). coveredCount still reports it so the caller refits with the
  // base padding and the union bounds, which pulls the marker back inside.
  if (!candidates.length) return { ...none, coveredCount, coverNames: [...coverNames] };

  candidates.sort((a, b) => a.delta - b.delta);
  const winner = candidates[0];
  const extraPx = Math.round(winner.delta);
  if (extraPx < minPx) return { ...none, coveredCount, coverNames: [...coverNames] };

  return {
    coveredCount,
    axis: winner.axis,
    requiredPx: Math.round(winner.required),
    extraPx,
    coverNames: [...coverNames],
  };
}

/**
 * Turn a plan into Leaflet's two padding pairs.
 *
 * OWNER RULE (Dec 20 2026): "we do not need to adjust all paddings if markers get
 * hidden. if even 1 padding change helps then that's ok." So EXACTLY ONE side may
 * differ from the base values - the side the plan chose. Every other side is
 * passed through untouched. Kept here (rather than inline in DeliveryMap) so a
 * test can prove only one component ever moves.
 */
export function paddingFromPlan(basePadding, plan) {
  const base = basePadding || {};
  const left = Number(base.left) || 0;
  const top = Number(base.top) || 0;
  const right = Number(base.right) || 0;
  const bottom = Number(base.bottom) || 0;
  const axis = plan && plan.axis;
  const value = plan && Number.isFinite(plan.requiredPx) ? plan.requiredPx : null;
  const pick = (side, baseValue) => (axis === side && value !== null ? value : baseValue);
  return {
    paddingTopLeft: [pick('left', left), pick('top', top)],
    paddingBottomRight: [pick('right', right), pick('bottom', bottom)],
    changedSides: axis ? [axis] : [],
  };
}

/**
 * Minimal pan correction (owner spec, Dec 20 2026).
 *
 * "we do not need to adjust the paddings so that ALL markers are clear. EI: a
 *  slight pan right and zoom or pan down and zoom would also suffice."
 *
 * A padding change re-centres the whole fit, so ONE side moving still drags the
 * content on both axes and reads as "top and left together". This instead
 * computes the smallest CONTENT SHIFT that moves every hidden marker just clear
 * of the box hiding it, in one direction only.
 *
 * Returns the shift in container pixels: dx/dy are how far the CONTENT should
 * move (dx>0 = right, dy>0 = down). The caller pans by the opposite amount.
 */
export function planPanShift({
  mapSize,
  overlays,
  markers,
  gap = OCCLUSION_GAP_PX,
  maxFrac = MAX_CORRECTION_FRAC,
}) {
  const none = { coveredCount: 0, dx: 0, dy: 0, axis: null, coverNames: [] };
  if (!mapSize || !Array.isArray(overlays) || !Array.isArray(markers)) return none;

  let needDown = 0;
  let needUp = 0;
  let needRight = 0;
  let needLeft = 0;
  let coveredCount = 0;
  const coverNames = new Set();
  // Extremes over the hidden markers, used to prove a shift keeps them on the map.
  let hiddenMaxBottom = 0;
  let hiddenMinTop = Infinity;
  let hiddenMaxRight = 0;
  let hiddenMinLeft = Infinity;

  for (const m of markers) {
    const cx = (m.left + m.right) / 2;
    const cy = (m.top + m.bottom) / 2;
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
    hiddenMaxBottom = Math.max(hiddenMaxBottom, m.bottom);
    hiddenMinTop = Math.min(hiddenMinTop, m.top);
    hiddenMaxRight = Math.max(hiddenMaxRight, m.right);
    hiddenMinLeft = Math.min(hiddenMinLeft, m.left);
    needDown = Math.max(needDown, best.bottom + gap - m.top);
    needUp = Math.max(needUp, m.bottom + gap - best.top);
    needRight = Math.max(needRight, best.right + gap - m.left);
    needLeft = Math.max(needLeft, m.right + gap - best.left);
  }

  if (!coveredCount) return none;

  const maxX = maxFrac * mapSize.x;
  const maxY = maxFrac * mapSize.y;
  // A shift only counts if it leaves every hidden marker ON the map: panning a
  // marker up past y=0 clears the card but hides it behind the top edge.
  const cands = [
    { axis: 'down', dx: 0, dy: Math.round(needDown), limit: maxY, fits: hiddenMaxBottom + Math.round(needDown) <= mapSize.y },
    { axis: 'up', dx: 0, dy: -Math.round(needUp), limit: maxY, fits: hiddenMinTop - Math.round(needUp) >= 0 },
    { axis: 'right', dx: Math.round(needRight), dy: 0, limit: maxX, fits: hiddenMaxRight + Math.round(needRight) <= mapSize.x },
    { axis: 'left', dx: -Math.round(needLeft), dy: 0, limit: maxX, fits: hiddenMinLeft - Math.round(needLeft) >= 0 },
  ].filter((c) => (c.dx || c.dy) && Math.abs(c.dx || c.dy) <= c.limit && c.fits);

  if (!cands.length) return { ...none, coveredCount, coverNames: [...coverNames] };

  cands.sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy));
  const best = cands[0];
  return {
    coveredCount,
    dx: best.dx,
    dy: best.dy,
    axis: best.axis,
    coverNames: [...coverNames],
  };
}

/**
 * Zoom needed after a pan so nothing that was visible leaves the safe area.
 *
 * Returns a zoom DELTA (<= 0). 0 means the pan alone was enough.
 */
export function zoomDeltaToKeepVisible({ markers, dx = 0, dy = 0, safeRect, mapSize }) {
  if (!Array.isArray(markers) || !markers.length || !safeRect || !mapSize) return 0;
  // Only markers that were inside the map before the shift.
  const vis = markers.filter(
    (m) => m.right > 0 && m.left < mapSize.x && m.bottom > 0 && m.top < mapSize.y
  );
  if (!vis.length) return 0;
  const minX = Math.min(...vis.map((m) => m.left)) + dx;
  const maxX = Math.max(...vis.map((m) => m.right)) + dx;
  const minY = Math.min(...vis.map((m) => m.top)) + dy;
  const maxY = Math.max(...vis.map((m) => m.bottom)) + dy;
  const availW = safeRect.right - safeRect.left;
  const availH = safeRect.bottom - safeRect.top;
  const w = maxX - minX;
  const h = maxY - minY;
  if (availW <= 0 || availH <= 0 || w <= 0 || h <= 0) return 0;
  const k = Math.min(availW / w, availH / h);
  if (k >= 1) return 0;
  return Math.log2(k);
}
