/**
 * blankLegAudit — the last line of defence against a route with MISSING legs.
 *
 * OWNER REPORT (Dec 22 2026, 11:18): "I just added a cycling loop set of markers
 * and all my polylines got cleared to the fallback straight lines including stops
 * that already had polylines. Did the polyline generator fail? Cuz what I'm
 * seeing is from stop six to eight generated fine ... but everything else from
 * stop 8 onward failed to generate."
 *
 * What the records showed: every active stop after the cycling end marker had
 * `encoded_polyline: null`, `polyline_from_order: null`, `estimated_distance_km:
 * null` and `estimated_duration_minutes: null` — i.e. the leg had been CLEARED and
 * never redrawn, so the map painted its straight fallback. Three passes clear a
 * leg "so it will be redrawn" (the client engine's stale/pending clears, the
 * orphan-leg purge, and the server's stamp rule) and the redraw is a separate
 * pass that can cover fewer stops than were cleared: the active-set repolyline
 * silently drops any stop whose coordinates do not resolve (a patient/store
 * record missing from the local cache), and the coordinator's coverage gate
 * counts LEGS, so a partial chain still reads as "covered" and the repair is
 * skipped.
 *
 * This audit runs at the end of every optimization, after the engine and after
 * the repair, and asks one exact question: does every ACTIVE stop now have a leg?
 * A stop with no leg gets a straight stub from its real predecessor so the map is
 * never left with a missing line, and the log names the stops so the next report
 * comes with the culprit instead of a guess. The next successful optimize
 * replaces every stub with real road geometry.
 *
 * It never touches the pinned next stop (that is the chain ORIGIN: its inbound
 * leg is the current leg and is owned by the engine), pending stops (they never
 * carry a leg, owner rule Nov 24 2026) or finished stops.
 */
import { encodeGooglePolyline } from './routePolylineGenerator';
import { getDeliveryCoords } from './clientRouteEngine';

const ACTIVE = new Set(['en_route', 'in_transit']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

const statusOf = (d) => String(d?.status || '').toLowerCase();

/**
 * @returns {{ patches: Map<string, object>, blanks: string[], unresolved: string[] }}
 */
export function fillBlankActiveLegs({ deliveries = [], writeBatch = [], patients = [], stores = [], source = 'optimizer' } = {}) {
  const patches = new Map();
  const blanks = [];
  const unresolved = [];
  try {
    if (!Array.isArray(deliveries) || deliveries.length === 0) return { patches, blanks, unresolved };

    const patientMap = new Map((patients || []).filter((p) => p?.id).map((p) => [p.id, p]));
    const storeMap = new Map((stores || []).filter((s) => s?.id).map((s) => [s.id, s]));

    // Post-run view: this optimization's own writes win over the in-memory record.
    const patchById = new Map();
    (writeBatch || []).forEach((w) => { if (w?.id) patchById.set(String(w.id), w.data || {}); });
    const merged = deliveries.map((d) => ({ ...d, ...(patchById.get(String(d.id)) || {}) }));

    const active = merged
      .filter((d) => d && d.id && ACTIVE.has(statusOf(d)))
      .sort((a, b) => (Number(a.stop_order) || 99999) - (Number(b.stop_order) || 99999));
    if (active.length < 2) return { patches, blanks, unresolved };

    const coordsOf = (d) => {
      try {
        const c = getDeliveryCoords(d, patientMap, storeMap);
        if (c && Number.isFinite(Number(c.lat))) return { lat: Number(c.lat), lng: Number(c.lng ?? c.lon) };
      } catch (_) { /* fall through */ }
      const lat = Number(d?.latitude ?? d?.lat);
      const lng = Number(d?.longitude ?? d?.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) return { lat, lng };
      return null;
    };

    for (let i = 1; i < active.length; i += 1) {
      const stop = active[i];
      // The pinned next stop is the chain ORIGIN — its inbound leg is the current
      // leg, owned by the engine. Never stubbed here.
      if (stop.isNextDelivery === true) continue;
      const existing = typeof stop.encoded_polyline === 'string' ? stop.encoded_polyline : null;
      if (existing && existing.length > 10) continue;

      const stopCoords = coordsOf(stop);
      if (!stopCoords) { unresolved.push(String(stop.id)); continue; }

      // Walk back to the nearest earlier active stop with coordinates: that is
      // this stop's real predecessor, so the stub at least runs the right way.
      let prev = null;
      for (let j = i - 1; j >= 0; j -= 1) {
        const c = coordsOf(active[j]);
        if (c) { prev = c; break; }
      }
      if (!prev) { unresolved.push(String(stop.id)); continue; }

      const stub = encodeGooglePolyline([[prev.lat, prev.lng], [stopCoords.lat, stopCoords.lng]]);
      patches.set(String(stop.id), {
        encoded_polyline: stub,
        polyline_from_order: Number(stop.stop_order) || null,
        estimated_distance_km: null,
        estimated_duration_minutes: null,
      });
      blanks.push(`#${stop.stop_order ?? '?'} (${String(stop.id).slice(0, 8)})`);
    }

    if (blanks.length > 0) {
      console.warn(`[LegAudit] ${source} — ${blanks.length} active stop(s) had NO polyline after the run (cleared but never redrawn): ${blanks.join(', ')}. Drew a straight placeholder from each stop's real predecessor so the map is not left blank; the next optimize replaces them with road geometry.`);
    }
    if (unresolved.length > 0) {
      console.warn(`[LegAudit] ${source} — ${unresolved.length} active stop(s) have no resolvable coordinates (missing patient/store record in the local cache), so no leg could be drawn for them: ${unresolved.map((id) => String(id).slice(0, 8)).join(', ')}`);
    }
  } catch (err) {
    console.warn(`[LegAudit] ${source} — audit skipped:`, err?.message || err);
  }
  return { patches, blanks, unresolved };
}
