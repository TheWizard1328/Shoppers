import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

// Breadcrumb polylines use 1e7 precision (client encoder in locationBreadcrumbService.jsx).
// Delivery route polylines use 1e5 precision (HERE API standard Google format) — unchanged.
const BREADCRUMB_PRECISION = 1e7;
const DELIVERY_PRECISION = 1e5;

function decodePolylineAt(encoded, precision) {
  const poly = [];
  let index = 0, len = encoded.length, lat = 0, lng = 0;
  while (index < len) {
    let b, result = 0, multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lat += ((result % 2 !== 0) ? -((result + 1) / 2) : (result / 2));
    result = 0; multiplier = 1;
    do { b = encoded.charCodeAt(index++) - 63; result += (b % 32) * multiplier; multiplier *= 32; } while (b >= 0x20);
    lng += ((result % 2 !== 0) ? -((result + 1) / 2) : (result / 2));
    poly.push([lat / precision, lng / precision]);
  }
  return poly;
}

// Precision auto-detect: 1e7 breadcrumb data decoded at 1e5 lands far outside
// valid latitude, which is how a 1e5 payload is told apart from 1e7.
function detectPrecision(encoded) {
  const probe = decodePolylineAt(encoded, 1e5);
  const lat = probe && probe[0] ? probe[0][0] : NaN;
  return Number.isFinite(lat) && Math.abs(lat) > 90 ? 1e7 : 1e5;
}

function encodePolylineAt(points, precision) {
  const encodeValue = (val) => {
    let v = Math.round(val * precision);
    v = v < 0 ? (-v * 2 - 1) : (v * 2);
    let result = '';
    while (v >= 0x20) { result += String.fromCharCode((0x20 + (v % 0x20)) + 63); v = Math.floor(v / 0x20); }
    result += String.fromCharCode(v + 63);
    return result;
  };
  let prevLat = 0, prevLng = 0, encoded = '';
  for (const [lat, lng] of points) {
    encoded += encodeValue(lat - prevLat) + encodeValue(lng - prevLng);
    prevLat = lat; prevLng = lng;
  }
  return encoded;
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const { driverId, deliveryDate, stopOrder, cleanedEncodedPolyline } = await req.json();

    if (!driverId || !deliveryDate || stopOrder == null || !cleanedEncodedPolyline) {
      return Response.json({ error: 'Missing required fields: driverId, deliveryDate, stopOrder, cleanedEncodedPolyline' }, { status: 400 });
    }

    // 1. Find the matching Delivery record
    const deliveries = await base44.asServiceRole.entities.Delivery.filter({
      driver_id: driverId,
      delivery_date: deliveryDate,
      stop_order: stopOrder,
    });

    // If multiple deliveries share the same stop_order (e.g., from a previous
    // cycling marker stop_order bug), prefer the non-cycling-marker delivery —
    // cycling markers are waypoints, not stops that need polyline updates.
    // The delivery may also legitimately be GONE (stop deleted / renumbered
    // after the crumb leg was recorded). Previously that 404'd and the user's
    // cleaned polyline was lost entirely; now we persist the breadcrumb record
    // and report deliveryMissing so the client can say so (Sep 10 2026).
    const delivery = !deliveries || deliveries.length === 0
      ? null
      : (deliveries.length === 1
          ? deliveries[0]
          : deliveries.find(d => !d.is_cycling_marker) || deliveries[0]);

    // 2. Decode polyline at breadcrumb precision (1e5) and calculate Haversine distance
    const haversineKm = (lat1, lon1, lat2, lon2) => {
      const R = 6371;
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };
    const points = decodePolylineAt(cleanedEncodedPolyline, detectPrecision(cleanedEncodedPolyline));
    let travelDistKm = 0;
    for (let i = 1; i < points.length; i++) {
      travelDistKm += haversineKm(points[i-1][0], points[i-1][1], points[i][0], points[i][1]);
    }
    const travelDist = Math.round(travelDistKm * 100) / 100;

    // 3. OWNER DECISION (Nov 16 2026): copy the crumb polyline to the Delivery
    //    VERBATIM. The old decode-at-1e7 / re-encode-at-1e5 round trip threw away
    //    two decimal places on every save, so the saved route never matched the
    //    edited breadcrumb exactly. Every client decoder now auto-detects 1e5 vs
    //    1e7 (rescuePolylinePrecision), so the higher-precision string is safe.
    const deliveryEncodedPolyline = cleanedEncodedPolyline;

    // Update Delivery with re-encoded polyline + travel distance + timestamp in ONE write.
    // (Skipped when the delivery was deleted — breadcrumb-only save.)
    // OWNER REPORT (Nov 6 2026 00:30): every save 500'd. The write carried
    // `polyline_saved_at`, a field nothing in the app reads and that the
    // Delivery schema does not declare — one unknown field fails the whole
    // update, so the cleaned breadcrumb polyline was never applied. The
    // geometry + distance write is now its own attempt: if the extra field is
    // ever rejected again the polyline still lands, and anything else surfaces
    // with the real message instead of a bare 500.
    // OWNER RULE (Dec 15 2026): "when I edit and save breadcrumbs to encoded
    // polylines this should also clear the deviation points for that stop."
    // The saved crumb IS this stop's leg now, so the detour points that were
    // recorded against the old line have nothing left to describe. Leaving them
    // behind made the next repolyline / optimize bend the leg back through a
    // detour the saved path no longer contains, so every crumb save clears the
    // stop's deviation_waypoints in the SAME write as the geometry.
    const deviationCleared = Array.isArray(delivery?.deviation_waypoints)
      ? delivery.deviation_waypoints.length
      : 0;
    if (delivery) {
      const geometryOnly = {
        encoded_polyline: deliveryEncodedPolyline,
        travel_dist: travelDist,
        deviation_waypoints: [],
      };
      try {
        await base44.asServiceRole.entities.Delivery.update(delivery.id, {
          ...geometryOnly,
          polyline_saved_at: new Date().toISOString(),
        });
      } catch (updateErr) {
        console.warn('[saveCrumbPolylineToDelivery] full update rejected, retrying geometry only:', updateErr?.message || updateErr);
        await base44.asServiceRole.entities.Delivery.update(delivery.id, geometryOnly);
      }
    }

    // 4. Update DeliveryBreadcrumbs record — save cleaned polyline at breadcrumb precision (1e5)
    const crumbs = await base44.asServiceRole.entities.DeliveryBreadcrumbs.filter({
      driver_id: driverId,
      delivery_date: deliveryDate,
      stop_order: stopOrder,
    });

    let breadcrumbId = null;
    if (crumbs && crumbs.length > 0) {
      breadcrumbId = crumbs[0].id;
      await base44.asServiceRole.entities.DeliveryBreadcrumbs.update(crumbs[0].id, {
        encoded_polyline: cleanedEncodedPolyline,
        saved_to_route: true,
        // Stable link (Oct 2 2026) — stop_order drifts after any later
        // repairStopOrders renumber; this keeps the seal attached to the
        // RIGHT delivery regardless of what number it moves to.
        ...(delivery?.id ? { linked_delivery_id: delivery.id } : {}),
      });
    }

    return Response.json({
      success: true,
      deliveryId: delivery ? delivery.id : null,
      breadcrumbId,
      travelDistKm: travelDist,
      deliveryEncodedPolyline,
      deviationWaypointsCleared: deviationCleared,
      deliveryMissing: !delivery,
      message: delivery
        ? `Delivery stop #${stopOrder} polyline updated, travel_dist ${travelDist} km saved.`
        : `Stop #${stopOrder}: no matching delivery (deleted/renumbered) — breadcrumb saved only.`,
    });
  } catch (error) {
    console.error('[saveCrumbPolylineToDelivery] failed:', error?.message || error);
    return Response.json({ error: error?.message || String(error) }, { status: 500 });
  }
});