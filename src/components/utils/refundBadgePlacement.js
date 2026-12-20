import { useSyncExternalStore } from 'react';

/**
 * Where the red "n refund requested" pill lives on the Dashboard.
 *
 * OWNER REQUEST (Dec 19 2026): "for where the side bar is visible still and the
 * dashboard map width is not wide enough to show the statscard container and the
 * refund request badge without overlapping, we should place the refund request
 * badge on the side bar above the Request a driver button, but if the side bar is
 * hidden then place the refund badge below the driver/store legend panel." Then:
 * "for the app owner this width requirement would include the Show/hide
 * polylines/breadcrumbs panel too."
 *
 * The old rule compared the WINDOW width to the stats card (screenWidth / 340 < 2)
 * and never subtracted the sidebar, so with the sidebar open the pill was drawn on
 * top of the stats card. This decides from the MAP's real width instead.
 *
 * Three homes:
 *   'corner'  the map's top right corner (enough room beside the stats card)
 *   'sidebar' pinned in the sidebar above the Request A Driver slot (sidebar
 *             visible, map too narrow)
 *   'legend'  centred under the driver/store legend panel (sidebar hidden, map
 *             too narrow)
 */

// The stats card is a fixed 385px wide (StatsPanel StatsCardMinWidth).
export const STATS_CARD_WIDTH = 385;
// Measured from the owner's screenshot: the full 'n refund requested · Click for
// more info' pill is about 250px; the compact pill is about 150px.
export const REFUND_PILL_WIDTH = 250;
export const REFUND_PILL_COMPACT_WIDTH = 150;
// The Show Polylines / Show Breadcrumbs panel plus the repolyline button, about
// 250px, pinned top right. Only the App Owner ever sees it, and only on a finished
// route of a single selected driver (CompletedRouteControls), so it only counts
// then.
export const ROUTE_CONTROLS_WIDTH = 250;
// Breathing room: left margin of the stats card, the gap between each block, and
// the right margin.
const GAPS = 8 + 8 + 8 + 4;

/**
 * Width the map needs so the stats card, the pill and (for the App Owner on a
 * finished route) the route-controls panel all fit side by side.
 */
export function requiredMapWidth({ compact = false, routeControlsShown = false } = {}) {
  const pill = compact ? REFUND_PILL_COMPACT_WIDTH : REFUND_PILL_WIDTH;
  return STATS_CARD_WIDTH + pill + (routeControlsShown ? ROUTE_CONTROLS_WIDTH + 8 : 0) + GAPS;
}

/**
 * @param {object} o
 * @param {number} o.mapWidth            measured width of the map area, px
 * @param {boolean} o.sidebarVisible     the desktop sidebar is on screen
 * @param {boolean} o.routeControlsShown the polylines/breadcrumbs panel is showing
 * @param {boolean} [o.compact]          the short pill is in use
 * @returns {'corner'|'sidebar'|'legend'}
 */
export function decideRefundBadgePlacement({ mapWidth, sidebarVisible, routeControlsShown = false, compact = false }) {
  const w = Number(mapWidth);
  // Unknown width (first paint, detached node): keep the corner so the pill never
  // flickers into the sidebar and back on load.
  if (!Number.isFinite(w) || w <= 0) return 'corner';
  if (w >= requiredMapWidth({ compact, routeControlsShown })) return 'corner';
  return sidebarVisible ? 'sidebar' : 'legend';
}

// ── Tiny shared store so the Dashboard (which measures the map) can tell the
// sidebar (mounted higher up, in Layout) whether it should host the pill. ──
let _sidebarHosts = false;
const _listeners = new Set();

export function setSidebarHostsRefundBadge(next) {
  const value = !!next;
  if (value === _sidebarHosts) return;
  _sidebarHosts = value;
  _listeners.forEach((fn) => { try { fn(); } catch { /* listener threw */ } });
}

function subscribe(fn) {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

export function useSidebarHostsRefundBadge() {
  return useSyncExternalStore(subscribe, () => _sidebarHosts, () => false);
}
