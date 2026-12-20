/**
 * Map fit padding that keeps markers OUT of the stats panel rectangle.
 *
 * OWNER REPORT (Dec 19 2026): "map markers are still fall behind the statscard
 * panel" after the map cycle FAB auto-pans and zooms.
 *
 * ROOT CAUSE (measured in the code, not guessed): `buildMapPadding` gives the
 * DESKTOP case a fixed 35px top padding and deliberately ignores the stats card
 * height — "plenty of screen space means the stats card doesn't obscure map
 * markers". That assumption is false with the current layout: the panel is a
 * 385px-wide card pinned at the map's top-left, so on a ~1000px-wide map it
 * covers a real rectangle of the map, and every fit that is not a locked phase
 * fit (the 3s phase lock expiring, a GPS follow, a data-driven refit) framed
 * markers underneath it.
 *
 * The previous mitigation was a post-fit nudge (`computeOverlayUnhide`) that
 * shifted the CENTRE without changing the zoom, capped at 30% of the map axis,
 * and only while the map was locked in a phase. A shift cannot fix a zoom that
 * was computed for the whole map: on a short window the needed shift exceeds the
 * cap, and the markers stay under the panel.
 *
 * THE FIX: Leaflet's fit padding is a rectangle inset, so express the panel as
 * one. The map has two ways to dodge a top-left panel:
 *
 *   A) keep full width, start below the panel   (top band)
 *   B) keep full height, start right of the panel (left band)
 *
 * Both are expressible as paddingTopLeft/paddingBottomRight, so the existing
 * zoom+centre math needs no change — it simply fits into whichever rectangle is
 * larger. Because the fit guarantees every point lands inside the inset
 * rectangle, no marker can land inside the panel. Choosing by area means the map
 * loses as little room as the panel allows.
 *
 * Pure math, no Leaflet and no DOM, so it is unit-testable in node.
 */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

/**
 * @param {object} args
 * @param {{x:number,y:number}} args.mapSize            map container size in px
 * @param {{left:number,top:number,right:number,bottom:number}|null} args.panelRect
 *        stats panel rect in MAP-CONTAINER pixel space
 * @param {[number,number]} args.basePaddingTopLeft
 * @param {[number,number]} args.basePaddingBottomRight
 * @param {number} [args.gap=8]    breathing room kept between markers and the panel
 * @param {number} [args.minUsable=64] below this a candidate is not worth taking
 * @returns {{paddingTopLeft:[number,number], paddingBottomRight:[number,number],
 *            mode:'none'|'top'|'left', usable:{top:number,left:number}}}
 */
export function fitPaddingAvoidingPanel({
  mapSize,
  panelRect,
  basePaddingTopLeft = [35, 35],
  basePaddingBottomRight = [35, 60],
  gap = 8,
  minUsable = 64,
} = {}) {
  const base = {
    paddingTopLeft: [basePaddingTopLeft[0], basePaddingTopLeft[1]],
    paddingBottomRight: [basePaddingBottomRight[0], basePaddingBottomRight[1]],
    mode: 'none',
    usable: { top: 0, left: 0 },
  };

  const W = Number(mapSize?.x);
  const H = Number(mapSize?.y);
  if (!Number.isFinite(W) || !Number.isFinite(H) || W <= 0 || H <= 0) return base;
  if (!panelRect) return base;

  const pL = Number(panelRect.left), pT = Number(panelRect.top);
  const pR = Number(panelRect.right), pB = Number(panelRect.bottom);
  if (![pL, pT, pR, pB].every(Number.isFinite)) return base;
  if (pR - pL < 4 || pB - pT < 4) return base; // collapsed / hidden panel

  const L = Number(basePaddingTopLeft[0]) || 0;
  const T = Number(basePaddingTopLeft[1]) || 0;
  const R = Number(basePaddingBottomRight[0]) || 0;
  const B = Number(basePaddingBottomRight[1]) || 0;

  // Only a panel that actually intrudes into the padded viewport matters.
  if (pR <= L || pB <= T || pL >= W - R || pT >= H - B) return base;

  // A) full width, below the panel.
  const topStart = clamp(pB + gap, T, H - B);
  const usableTopW = Math.max(0, W - L - R);
  const usableTopH = Math.max(0, H - topStart - B);
  const areaTop = usableTopW * usableTopH;

  // B) full height, right of the panel.
  const leftStart = clamp(pR + gap, L, W - R);
  const usableLeftW = Math.max(0, W - leftStart - R);
  const usableLeftH = Math.max(0, H - T - B);
  const areaLeft = usableLeftW * usableLeftH;

  const usable = { top: Math.round(areaTop), left: Math.round(areaLeft) };

  const topOk = usableTopW >= minUsable && usableTopH >= minUsable;
  const leftOk = usableLeftW >= minUsable && usableLeftH >= minUsable;

  if (!topOk && !leftOk) return { ...base, usable };

  // Prefer the band that leaves the more usable area; ties go to the top band so
  // the panel's own width (often narrower than the map) is not wasted.
  if (topOk && (!leftOk || areaTop >= areaLeft)) {
    return {
      paddingTopLeft: [L, Math.round(topStart)],
      paddingBottomRight: [R, B],
      mode: 'top',
      usable,
    };
  }
  return {
    paddingTopLeft: [Math.round(leftStart), T],
    paddingBottomRight: [R, B],
    mode: 'left',
    usable,
  };
}
