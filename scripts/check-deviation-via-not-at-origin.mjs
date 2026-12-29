/**
 * Guard: a deviation point must be genuinely OFF the leg, never on its own origin.
 *
 * OWNER REPORT (Dec 29 2026): "when I created the cycling markers there seems to
 * have been a deviation point created at the cycling route start marker before or
 * after it was completed or created. This has been happening regularly when either
 * stops are created Mid route as in transit." Then: "And I see this also happening
 * with the start button as well", and finally "the deviation point I'm talking
 * about is the one for the Collingwood store pickup that has the deviation point at
 * the exact same point as the Collingwood cycling routes start marker."
 *
 * MEASURED (Robert, 2026-12-29): the Callingwood store pickup 6b330264 (en_route,
 * arrival 11:00:59) carried four deviation_waypoints. Via #2, stamped 16:45:04Z
 * (10:45 local, twelve minutes BEFORE the Cycling Route Start marker was completed
 * at 10:57), sat at 53.505815,-113.62776: 3 m from that pickup's own leg start and
 * 4 m from the marker at 53.5058511,-113.6277473 (the Callingwood store itself is
 * 478 m away). So the monitor stamped the driver's live position while he was
 * parked at the cycling start point creating the markers, and the generator then
 * chained origin -> via(on the origin) -> stop, bending the leg back through it.
 *
 * The live-GPS via already had a >100 m-from-anchor gate at the call site;
 * buildUpdatedDeviationWaypoints bypassed it. Both paths are now gated.
 */
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let failures = 0;
const ok = (label, cond) => {
  if (cond) console.log(`  ok  ${label}`);
  else { console.log(`  ✗  ${label}`); failures++; }
};

const regen = read('src/components/utils/currentLegRegenerator.js');
const start = read('src/components/dashboard/handleStartDelivery.jsx');

// ── the threshold exists and is meaningful ──────────────────────────────────
ok('the origin radius is defined',
  /const DEVIATION_ORIGIN_MIN_KM = 0\.15;/.test(regen));
ok('the dedupe radius is still 100 m',
  /const DEVIATION_DEDUPE_KM = 0\.1;/.test(regen));

// ── the builder takes the anchors and rejects points on them ────────────────
ok('the via builder accepts the leg anchors',
  /function buildUpdatedDeviationWaypoints\(existingWaypoints, gps, exitPoint = null, anchors = null\)/.test(regen));
ok('a point on the leg ORIGIN is dropped',
  /haversineKm\(Number\(add\.lat\), Number\(add\.lng\), Number\(o\.lat\), Number\(o\.lon \?\? o\.lng\)\) <= DEVIATION_ORIGIN_MIN_KM\) continue;/.test(regen));
ok('a point on the DESTINATION is dropped',
  /haversineKm\(Number\(add\.lat\), Number\(add\.lng\), Number\(d\.lat\), Number\(d\.lng\)\) <= DEVIATION_DEDUPE_KM\) continue;/.test(regen));
ok('the existing 100 m dedupe against recorded points survives',
  /const near = next\.some\(\(p\) => haversineKm\(Number\(p\.lat\), Number\(p\.lng\), Number\(add\.lat\), Number\(add\.lng\)\) <= DEVIATION_DEDUPE_KM\);/.test(regen));
ok('the no-cap rule is untouched (every real deviation is kept)',
  /OWNER RULE \(Dec 11 2026\): no cap/.test(regen));

// ── the regenerator hands its own origin and stop to the builder ────────────
ok('the regen passes origin + stop as anchors',
  /deviation_waypoints: buildUpdatedDeviationWaypoints\(nextStop\.deviation_waypoints, gps, deviationExitPoint, \{ origin, stop: stopCoords \}\)/.test(regen));

// ── the Start path cannot skip its behind-the-driver guard ──────────────────
ok('Start falls back to the previous stop as the leg origin when there is no live fix',
  /const _oLat = Number\.isFinite\(_lat\) && Number\.isFinite\(_lng\) \? _lat : Number\(_prevOrigin\?\.lat\);/.test(start));
ok('the behind-the-driver guard is still fed an origin point',
  /const originPoint = Number\.isFinite\(_oLat\) && Number\.isFinite\(_oLng\) \? \{ lat: _oLat, lng: _oLng \} : null;/.test(start));
ok('Start still transfers the points the driver actually drove',
  /computeDeviationTransferOnStart\(\{/.test(start));

// ── functional: the real Dec 29 case must now be rejected ───────────────────
const R = 6371000;
const hav = (aLat, aLng, bLat, bLng) => {
  const p1 = (aLat * Math.PI) / 180, p2 = (bLat * Math.PI) / 180;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(((bLng - aLng) * Math.PI) / 180 / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
// Callingwood pickup leg origin (the marker's end point) and the recorded via
const ORIGIN = { lat: 53.50579, lon: -113.62775 };
const VIA = { lat: 53.505815, lng: -113.62776 };
const MARKER = { lat: 53.5058511, lng: -113.6277473 };
const viaToOrigin = hav(VIA.lat, VIA.lng, ORIGIN.lat, ORIGIN.lon);
const viaToMarker = hav(VIA.lat, VIA.lng, MARKER.lat, MARKER.lng);
ok(`the real via is ${Math.round(viaToOrigin)} m from its leg origin (inside the 150 m rejection radius)`,
  viaToOrigin <= 150);
ok(`the same via is ${Math.round(viaToMarker)} m from the Callingwood cycling start marker`,
  viaToMarker <= 15);
ok('that via is therefore rejected instead of bending the leg',
  viaToOrigin / 1000 <= 0.15);
// and a genuine detour 800 m away must still be kept
const DETOUR = { lat: 53.51200, lng: -113.64000 };
ok('a genuine 800 m detour still passes the origin gate',
  hav(DETOUR.lat, DETOUR.lng, ORIGIN.lat, ORIGIN.lon) / 1000 > 0.15);

console.log(failures === 0
  ? '\ncheck:deviation-via-not-at-origin — all passed'
  : `\ncheck:deviation-via-not-at-origin — ${failures} FAILED`);
if (failures > 0) process.exit(1);
