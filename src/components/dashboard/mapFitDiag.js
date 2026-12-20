/**
 * mapFitDiag — TEMPORARY measurement for the "markers behind the stats card"
 * report (owner, Dec 20 2026). Delete once the cause is confirmed and fixed.
 *
 * The owner has now reported this twice, and two fixes were made against
 * ASSUMED geometry. This ships the REAL geometry instead: after a phase fit
 * settles it measures every visible Leaflet marker icon, then reports which of
 * the known overlay boxes actually contain those markers, with their true pixel
 * rects. It answers "which element is covering them and how tall is it", which
 * no amount of reading the layout code can settle.
 *
 * Reports once per distinct signature (deduped) so it cannot spam the log.
 */
import { remoteLogger } from '@/components/utils/remoteLogger';

const OVERLAY_SELECTORS = [
  ['statsContainer', '[data-dashboard-stats-container]'],
  ['statsPanel', '[data-stats-panel]'],
  ['legend', '[data-stats-legend]'],
  ['bannerOverlay', '[data-map-banner-overlay]'],
  ['weather', '[data-weather-bar]'],
  ['mapControls', '.leaflet-control-container'],
];

const _seen = new Set();

const round = (n) => Math.round(n);

export function logMapFitDiag({ map, pads, mode, boundsCount }) {
  if (typeof window === 'undefined' || !map) return;
  // Let the pan/zoom animation finish so we measure where markers REALLY land.
  setTimeout(() => {
    try {
      const container = map.getContainer();
      const cr = container.getBoundingClientRect();
      const size = map.getSize();

      // Every marker icon currently on the map, in container pixels.
      const icons = Array.from(container.querySelectorAll('.leaflet-marker-icon'))
        .map((el) => {
          const r = el.getBoundingClientRect();
          if (!r.width && !r.height) return null;
          return {
            cx: r.left - cr.left + r.width / 2,
            cy: r.top - cr.top + r.height / 2,
            w: round(r.width),
          };
        })
        .filter(Boolean);

      const boxes = {};
      for (const [name, sel] of OVERLAY_SELECTORS) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const rect = {
          l: round(r.left - cr.left),
          t: round(r.top - cr.top),
          r: round(r.right - cr.left),
          b: round(r.bottom - cr.top),
        };
        const covered = icons.filter(
          (i) => i.cx >= rect.l && i.cx <= rect.r && i.cy >= rect.t && i.cy <= rect.b
        ).length;
        boxes[name] = { ...rect, covered };
      }

      const signature = JSON.stringify(boxes);
      if (_seen.has(signature)) return;
      _seen.add(signature);

      remoteLogger.warn(
        '[MapFitDiag] ' +
          JSON.stringify({
            map: { w: round(size.x), h: round(size.y) },
            zoom: Number(Number(map.getZoom()).toFixed(2)),
            markers: icons.length,
            boundsCount,
            mode,
            pads,
            boxes,
          })
      );
    } catch (e) {
      remoteLogger.warn('[MapFitDiag] failed: ' + String(e && e.message ? e.message : e));
    }
  }, 1500);
}
