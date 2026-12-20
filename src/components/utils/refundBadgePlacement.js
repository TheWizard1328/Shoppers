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
 * THE GEOMETRY THAT ACTUALLY MATTERS (this is what the first attempt got wrong):
 * on a wide screen the pill is NOT drawn in a corner. It is the third row of the
 * banner column, which is `left: 50%; transform: translateX(-50%); width: 385px`
 * (DashboardView, data-map-banner-overlay), so it always occupies the middle 385px
 * of the map. The stats card is pinned to the map's LEFT edge (`left-2`, 8px, 385
 * wide). The two therefore overlap whenever the map is narrower than
 *
 *     2 * (8 + 385 + 8) + 385 = 1187px
 *
 * and NOT the 663px a corner-placement calculation gives. That is why a dispatcher
 * on an ordinary ~1000px map still had the pill sitting over the stats card after
 * the first fix: 1000 cleared 663, so it stayed in the column.
 *
 * On a screen under twice the card width the card is CENTRED instead and the pill
 * rides an in-flow strip above the map, so there is nothing to overlap and the
 * placement is left alone.
 *
 * Three homes:
 *   'corner'  the existing rendering (centred banner column, or the in-flow strip
 *             on a centred-card screen) - enough room beside the stats card
 *   'sidebar' pinned in the sidebar above the Request A Driver slot (sidebar
 *             visible, map too narrow)
 *   'legend'  centred under the driver/store legend panel (sidebar hidden, map
 *             too narrow)
 */

// Stats card: fixed 385px wide (StatsPanel StatsCardMinWidth), pinned at left-2.
export const STATS_CARD_WIDTH = 385;
export const STATS_CARD_LEFT = 8;
// The banner column the pill renders inside (DashboardView overlay: width 385px,
// centred on the map).
export const BANNER_COLUMN_WIDTH = 385;
// The Show Polylines / Show Breadcrumbs panel plus the repolyline button, about
// 250px, pinned to the map's top right. Only the App Owner ever sees it, and only
// on a finished route of a single selected driver (CompletedRouteControls).
export const ROUTE_CONTROLS_WIDTH = 250;
const GAP = 8;

/**
 * Narrowest map, in px, on which the pill can sit beside the stats card without
 * overlapping it.
 *
 * @param {object} [o]
 * @param {boolean} [o.routeControlsShown] the polylines/breadcrumbs panel is up
 * @returns {number}
 */
export function requiredMapWidth({ routeControlsShown = false } = {}) {
  // Left side: the stats card occupies [8, 393]; the column must start clear of it.
  const fromStatsCard = 2 * (STATS_CARD_LEFT + STATS_CARD_WIDTH + GAP) + BANNER_COLUMN_WIDTH;
  if (!routeControlsShown) return fromStatsCard;
  // Right side: the column must also end clear of the route-controls panel, i.e.
  // mapWidth / 2 + column/2 <= mapWidth - panel - gap.
  const fromRouteControls = 2 * (BANNER_COLUMN_WIDTH / 2 + ROUTE_CONTROLS_WIDTH + GAP);
  // The stats card is the wider constraint, so in practice this never binds, but
  // the owner asked for the panel to be counted, and it is.
  return Math.max(fromStatsCard, fromRouteControls);
}

/**
 * @param {object} o
 * @param {number} o.mapWidth            measured width of the map area, px
 * @param {boolean} o.sidebarVisible     the desktop sidebar is on screen
 * @param {boolean} [o.overlayOnMap]     the pill renders in the centred banner
 *                                       column over the map (false = centred-card
 *                                       screen, where it rides the in-flow strip)
 * @param {boolean} [o.routeControlsShown] the polylines/breadcrumbs panel is up
 * @returns {'corner'|'sidebar'|'legend'}
 */
export function decideRefundBadgePlacement({ mapWidth, sidebarVisible, overlayOnMap = true, routeControlsShown = false }) {
  // Centred-card screens draw the pill in the strip ABOVE the map, so it cannot
  // overlap the card however narrow the map is.
  if (!overlayOnMap) return 'corner';
  const w = Number(mapWidth);
  // Unknown width (first paint, detached node): keep the current rendering so the
  // pill never flickers into the sidebar and back on load.
  if (!Number.isFinite(w) || w <= 0) return 'corner';
  if (w >= requiredMapWidth({ routeControlsShown })) return 'corner';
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
