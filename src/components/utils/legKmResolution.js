// ── One leg, one decision ───────────────────────────────────────────────────
// The decision table for "how many km does this leg count", kept in its own
// module with NO imports so a plain Node guard can test it directly.
//
// OWNER RULE (Dec 30 2026): "the 0 km dist needs to make sure that the 0 dist is
// because the stop before it was at the same location and not an error in the
// polyline data." So a leg is never allowed to read 0 by accident:
//
//   same_location  the previous stop's end and this stop's own position are
//                  within SAME_LOCATION_KM, so nothing was driven. A REAL zero.
//   polyline       the stored leg polyline is usable and chains from where the
//                  previous leg ended. Road km.
//   chain_broken   the polyline exists but starts somewhere else, so it is
//                  replaced by the straight line between the real endpoints.
//   travel_dist    no usable polyline; the stamped leg km is the road distance
//                  the polyline measured when it was written.
//   estimate       no geometry at all; the planned leg estimate.
//   missing_geometry  NO usable polyline and NO stamp, but both positions are
//                  known and they are far apart: the polyline data is broken, so
//                  the leg is measured straight between the real endpoints
//                  instead of being reported as 0.
//   no_data        nothing to measure at all. Reported as 0 but FLAGGED, never
//                  treated as a co-located stop.
export const SAME_LOCATION_KM = 0.1;

export const LEG_GEOMETRY_ISSUE_REASONS = ['missing_geometry', 'no_data'];

/**
 * @param {{
 *   polylineKm?: number,      road km of the stored leg polyline (0 = none usable)
 *   chainBroken?: boolean,    polyline exists but does not start at the previous end
 *   straightKm?: number|null, straight line from the previous end to this leg's end
 *   travelDist?: number,      the stamped leg km
 *   estKm?: number,           the planned leg estimate
 *   gapFromPrevKm?: number|null, straight line from the previous end to this stop's
 *                             own known position (the polyline's last/first point)
 * }} leg
 * @returns {{km:number, reason:string}}
 */
export function resolveLegKm(leg = {}) {
  const polylineKm = Number(leg.polylineKm) || 0;
  const travelDist = Number(leg.travelDist) || 0;
  const estKm = Number(leg.estKm) || 0;
  const straightKm = (typeof leg.straightKm === 'number' && Number.isFinite(leg.straightKm)) ? leg.straightKm : null;
  const gap = (typeof leg.gapFromPrevKm === 'number' && Number.isFinite(leg.gapFromPrevKm)) ? leg.gapFromPrevKm : null;

  if (polylineKm > 0) {
    if (!leg.chainBroken) return { km: polylineKm, reason: 'polyline' };
    // The polyline was drawn from the wrong origin: count the straight line
    // between the real endpoints instead, and call a co-located pair a real 0.
    if (straightKm != null) {
      return straightKm <= SAME_LOCATION_KM
        ? { km: 0, reason: 'same_location' }
        : { km: straightKm, reason: 'chain_broken_straight' };
    }
  }

  // No usable polyline: a stamped road distance is still the best road number,
  // then the planned estimate, then a measured straight line.
  if (travelDist > 0) return { km: travelDist, reason: 'travel_dist' };
  if (estKm > 0) return { km: estKm, reason: 'estimate' };
  if (gap != null) {
    return gap <= SAME_LOCATION_KM
      ? { km: 0, reason: 'same_location' }
      : { km: gap, reason: 'missing_geometry' };
  }
  return { km: 0, reason: 'no_data' };
}

export const isGeometryIssue = (reason) => LEG_GEOMETRY_ISSUE_REASONS.includes(reason);
