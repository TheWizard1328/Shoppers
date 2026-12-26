import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { CircleMarker, Tooltip, useMap } from 'react-leaflet';
import { useRouteReplayState } from '@/components/simulator/useRouteReplayState';
import { replayFrame, setReplaySpeedScale, setReplayZoomProvider, REPLAY_GLIDE_MS, REPLAY_GLIDE_MAX_M, REPLAY_ZOOM_SLOW_FROM, REPLAY_ZOOMED_SPEED_SCALE } from '@/components/simulator/replayStore';
import { replayClock, stopsAt } from '@/components/simulator/routeReplayTrack';
import { isWaitAt } from '@/components/simulator/waitSpeed';
import { RAIL_CENTER_TOLERANCE_PX, railOffBy, railScrollLeftFor } from '@/components/simulator/cardRailCenter';

/**
 * The replay dot, the driver's home, and the camera for a Route Replay.
 *
 * OWNER SPEC (Dec 25 2026): "the map will also follow along based on the selected
 * MapCycleFAB phase setting too."
 * OWNER REPORT (Dec 26 2026), what each phase must actually show:
 *   "Phase 1 is not seeing the drivers replay marker or his home location.
 *    Phase 2 is not seeing the next stop along with the replay marker.
 *    Phase 3 is only seeing the driver replay marker and no other markers that
 *    are beyond the current replay time."
 *
 * So the phases frame exactly what the live phases frame, built from the replay
 * clock instead of live state:
 *   phase 1 - the whole day's stops, the replay dot and the driver's home;
 *   phase 2 - the replay dot together with the next stop ahead of the clock;
 *   phase 3 - the replay dot together with every stop still ahead of the clock,
 *             so the markers beyond the current replay time are on screen.
 * A live day gets these from the driver's GPS and the incomplete stops; a replayed
 * day is finished and has neither, which is why the live fit found nothing.
 */

// OWNER REPORT (Dec 26 2026): "the replay mode is not using any of the same top,
// bottom, left or right padding values that the app uses when in live mode." The
// window mirror could be missing or stale, so the replay now asks the Dashboard's own
// getMapPadding - the exact function every live fitBounds calls - at the moment it
// frames. That reserves the stats container on top, the stop cards at the bottom and
// the same 35px sides, immersive-aware, with no second copy of the numbers.
const buildPad = (getMapPadding, immersiveHidden) => {
  try {
    if (typeof getMapPadding === 'function') {
      const pad = getMapPadding(immersiveHidden === true);
      if (pad && Array.isArray(pad.paddingTopLeft) && Array.isArray(pad.paddingBottomRight)) return pad;
    }
  } catch { /* fall through to the live defaults */ }
  // Live defaults from buildMapPadding, only if the helper is unavailable.
  return { paddingTopLeft: [35, 120], paddingBottomRight: [35, 120] };
};

// Is the map-cycle FAB holding the map? Phases 2 and 3 lock it on purpose; the lock
// is released the moment the user pans or pinches, and that is the signal to stop
// following until the next FAB tap.
const fabHoldsMap = () => {
  try { return window.__fabIsLocked === true; } catch { return false; }
};

const readPhase = () => {
  try {
    const p = Number(window.__fabPhase);
    return Number.isFinite(p) && p >= 1 && p <= 3 ? p : 1;
  } catch { return 1; }
};

const readClock = (ms) => replayClock(ms) || '';

const pointOf = (p) => (p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))
  ? { lat: Number(p.lat), lng: Number(p.lng) }
  : null);

const uniquePoints = (list) => {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const p = pointOf(item);
    if (!p) continue;
    const key = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
};

/** How far the required zoom may drift before the replay camera zooms again. */
// OWNER DIAGNOSIS (Dec 26 2026): "the issue with the Auto zoom on every tick and the replay
// drivers marker was that the zoom & pan animation were slower then the replay markers
// animation was. It we make then update an animate at the same time it should be way more
// fluid on mapCycle Phase 2 updating the map pan and zoom on each move." Right: the camera
// eased over 0.3s while the dot glided in 0.2s, so the dot always arrived first and the map
// kept catching up. Both now run over ONE duration, REPLAY_CAMERA_MS, started in the same
// frame, so pan, zoom and dot move as one. The deadband only suppresses micro-churn below a
// 0.02 zoom step; anything bigger is followed smoothly rather than in 0.4 jumps.
export const REPLAY_ZOOM_DEADBAND = 0.02;
/** The zoom the replay camera stops zooming in at (live phase 2 parity). */
export const REPLAY_MAX_ZOOM = 17.5;
/**
 * OWNER DIAGNOSIS (Dec 26 2026): the camera was easing slower than the dot glided, so the
 * marker always arrived first. The follow move now lasts exactly as long as the dot's glide
 * (REPLAY_GLIDE_MS) and both are kicked off in the same animation frame, so a tick moves the
 * marker, the pan and the zoom as one motion.
 */
export const REPLAY_CAMERA_MS = REPLAY_GLIDE_MS;

export default function ReplayMarkerLayer({ getMapPadding = null, immersiveHidden = false } = {}) {
  const map = useMap();
  const replay = useRouteReplayState();
  const [phase, setPhase] = useState(readPhase);
  const lastApplyRef = useRef({ at: 0, key: '' });

  useEffect(() => {
    // The FAB dispatches on the click, before React has committed the new phase,
    // so window.__fabPhase still holds the old one. The event carries the phase.
    const onChange = (event) => {
      const fromEvent = Number(event?.detail?.phase);
      setPhase(Number.isFinite(fromEvent) && fromEvent >= 1 && fromEvent <= 3 ? fromEvent : readPhase());
    };
    window.addEventListener('fab-phase-changed', onChange);
    return () => window.removeEventListener('fab-phase-changed', onChange);
  }, []);

  const frame = replay.active ? replayFrame() : null;
  const cursorMs = Number.isFinite(frame?.cursorMs) ? frame.cursorMs : null;
  // Memoised on the COORDINATES, not the object: replayFrame() builds a new object every
  // render, and the dot now re-renders on every glide frame. Without this the phase
  // targets would look new each frame and the camera would re-fit 60 times a second.
  const dotLat = Number(frame?.position?.lat);
  const dotLng = Number(frame?.position?.lng);
  const dot = useMemo(() => pointOf({ lat: dotLat, lng: dotLng }), [dotLat, dotLng]);
  const home = pointOf(replay.home);

  // OWNER REQUEST (Dec 26 2026): "can we better animate between crumb jumps so the
  // marker slides along the path instead of jumping." The store advances the clock once
  // per tick, so the dot used to land on a new crumb in one step. It is now drawn from
  // its own eased position: every tick starts a short linear glide from where the dot is
  // to the new crumb, so it slides along the trail. The camera keeps framing the store's
  // own position (below), so the follow behaviour and its rate are unchanged.
  const [animDot, setAnimDot] = useState(null);
  const animRef = useRef(null);
  const glideRafRef = useRef(0);
  // OWNER REPORT (Dec 26 2026): "The marker is jumping still but only when the map zoomed
  // while it is animating each move." Every replay frame can zoom the map (0.3s), and a
  // zoom animation re-projects the dot's layer in one go at its end. Gliding the dot
  // through lat/lng DURING that zoom fights Leaflet's own transform, so the dot visibly
  // hopped back and forth. While Leaflet is zooming the glide stands down and the dot is
  // held at the store position; when the zoom ends it snaps once, already in the right
  // place on the new scale, and gliding resumes on the next tick.
  const zoomingRef = useRef(false);
  // The clock's speed follows the camera's zoom: full rate until the camera hits its
  // ceiling, then REPLAY_ZOOMED_SPEED_SCALE of it.
  const updateSpeedScale = useCallback(() => {
    let pulledIn = false;
    try {
      const z = map.getZoom();
      // OWNER REQUEST (Dec 26 2026): "Lets make it slow down at zoom 17 instead."
      pulledIn = Number.isFinite(z) && z >= REPLAY_ZOOM_SLOW_FROM - 0.001;
    } catch { /* the map may be mid-teardown */ }
    setReplaySpeedScale(pulledIn ? REPLAY_ZOOMED_SPEED_SCALE : 1);
  }, [map]);
  // The clock also reads the zoom itself on every tick, so it can never carry a stale rate
  // into a new leg after a stop (owner report, Dec 26 2026).
  useEffect(() => {
    if (!map) return undefined;
    // The clock needs both the zoom (its cap at 17+) and the metres-per-pixel of the current
    // view (how fast the dot crosses the screen), so the getter returns both.
    setReplayZoomProvider(() => {
      try {
        const zoom = map.getZoom();
        const centre = map.getCenter();
        const mpp = (156543.03392 * Math.cos((centre.lat * Math.PI) / 180)) / Math.pow(2, zoom);
        return { zoom, mpp };
      } catch { return null; }
    });
    updateSpeedScale();
    return () => setReplayZoomProvider(null);
  }, [map, updateSpeedScale]);
  useEffect(() => {
    if (!map) return undefined;
    const begin = () => { zoomingRef.current = true; };
    // OWNER REQUEST (Dec 26 2026): "Lets doubly the play back speed and slow it back down
    // once the map has reached it max zoom level." At the ceiling the camera is as close as
    // it goes and the dot crosses the screen quickly, so the clock halves back down; zoomed
    // out it runs at the doubled rate. moveend is included because a pan also changes what
    // is on screen, and the check is cheap.
    const end = () => { zoomingRef.current = false; updateSpeedScale(); };
    map.on('zoomstart', begin);
    map.on('zoomend', end);
    map.on('moveend', end);
    return () => {
      map.off('zoomstart', begin);
      map.off('zoomend', end);
      map.off('moveend', end);
      // A stopped or torn-down replay must never leave the clock damped.
      setReplaySpeedScale(1);
    };
  }, [map, updateSpeedScale]);
  useEffect(() => {
    if (!replay.active || !dot) {
      animRef.current = null;
      setAnimDot(null);
      return;
    }
    const from = animRef.current;
    const to = { lat: dot.lat, lng: dot.lng };
    // Only short hops glide: a leg boundary or a timeline jump is a different place, and
    // gliding across it would fly the dot over the map off the path.
    let metres = Infinity;
    if (from) {
      const dLat = (to.lat - from.lat) * 111320;
      const dLng = (to.lng - from.lng) * 111320 * Math.cos((to.lat * Math.PI) / 180);
      metres = Math.sqrt(dLat * dLat + dLng * dLng);
    }
    // A frame that zooms the map is drawn at the final position outright: the dot and the
    // zoom then move as one thing instead of two animations fighting.
    const mapIsZooming = zoomingRef.current === true || (map && map._animatingZoom === true);
    if (!from || mapIsZooming || !(metres <= REPLAY_GLIDE_MAX_M) || typeof requestAnimationFrame !== 'function') {
      animRef.current = to;
      setAnimDot(to);
      return;
    }
    const started = Date.now();
    const step = () => {
      if (zoomingRef.current === true || (map && map._animatingZoom === true)) {
        // The map began zooming mid-glide: finish at the target right now.
        animRef.current = to;
        setAnimDot(to);
        return;
      }
      const f = Math.min(1, (Date.now() - started) / REPLAY_GLIDE_MS);
      const next = { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
      animRef.current = next;
      setAnimDot(next);
      if (f < 1) glideRafRef.current = requestAnimationFrame(step);
    };
    glideRafRef.current = requestAnimationFrame(step);
    return () => { try { cancelAnimationFrame(glideRafRef.current); } catch { /* no window */ } };
  }, [replay.active, dotLat, dotLng, map]);

  const sets = useMemo(() => {
    const track = replay.track;
    if (!track || cursorMs == null) return { all: [], pending: [], next: null, current: null, last: null };
    return stopsAt(track, cursorMs);
  }, [replay.track, cursorMs]);

  const nextId = sets.next?.id || '';
  const currentId = sets.current?.id || '';
  const lastId = sets.last?.id || '';
  const pendingKey = sets.pending.map((s) => s.id).join(',');
  const allKey = sets.all.map((s) => s.id).join(',');

  // What this phase frames, in priority order.
  const targets = useMemo(() => {
    if (!replay.active || !dot) return [];
    // OWNER CORRECTION (Dec 26 2026): "You are actually using the the replay drivers marker
    // and the last stop marker instead of the current stops mark the driver is heading
    // towards in phase 2. So phase 2 should be the Replay drivers marker and the top marker
    // the driver is going to not from." So phase 2 frames exactly two things: the replay dot
    // and the stop he is heading to - the first stop the clock has not finished, which is
    // the one he is at while he is at it, and the next one ahead once he has completed it.
    // `next` is completion-based on purpose: an arrival-based test would jump to the
    // following stop while he is still standing at this one.
    if (phase === 2) return uniquePoints([dot, sets.next]);
    if (phase === 3) return uniquePoints([dot, ...sets.pending]);
    return uniquePoints([dot, home, ...sets.all]);
  }, [replay.active, dot, home, phase, sets, pendingKey, allKey]);

  // OWNER REQUEST (Dec 26 2026): "maybe we can also auto center the corrisponding stop card
  // too for each stop", then "it should be the card that the replay marker is heading to that
  // auto centers." So the card is sets.next - the first stop the clock has not finished, which
  // is the stop he is standing at while he is there and the next one ahead once it is
  // completed - never the stop behind him.
  //
  // The first version used scrollIntoView and only fired once per stop, which failed in the
  // app: the rail is its own horizontal scroller, and a touch anywhere (the Play button)
  // stamps __suppressCardAutoCenterUntil for 3.5s, so the one attempt was swallowed and the
  // stop was marked done anyway. Now the rail's own scroller is measured and moved directly,
  // the attempt is repeated on the next tick until the card really is centred, and a stop is
  // only remembered once it has actually been moved.
  const centredStopRef = useRef(null);
  const centreAskedAtRef = useRef(0);
  useEffect(() => {
    if (!replay.active) { centredStopRef.current = null; centreAskedAtRef.current = 0; return; }
    if (!frame?.track) return;
    const at = stopsAt(frame.track, frame.cursorMs);
    const heading = at.next || null;
    const id = heading?.id ? String(heading.id) : null;
    if (!id) return;
    // A real card swipe or a recent swipe lock wins over the replay, exactly like the map.
    try {
      if (window.__isUserCardSwipe === true) return;
      if ((window.__suppressCardAutoCenterUntil || 0) > Date.now()) return;
    } catch { /* no window */ }
    // OWNER REPORT (Dec 26 2026): "the stop cards are still not auto centering once the next
    // stop has started." The rail has its OWN working centring - the app dispatches
    // centerStopCard with a deliveryId and HorizontalStopCards scrolls its containerRef with
    // scrollToCenterCard. That is the path a marker tap already uses, so the replay asks for
    // the same thing instead of guessing at the scroller itself. fromMarkerClick skips the
    // map repositioning, because the replay camera owns the map.
    //
    // The dispatch must NOT wait for a `stop-card-<id>` element: most replay stops are patient
    // stops and the rail's cards are their pickup containers, so that element does not exist.
    // StopCardsSection maps the stop to its card (PUID) and fires centerStopCard itself.
    if (centredStopRef.current !== id) {
      centredStopRef.current = id;
      centreAskedAtRef.current = Date.now();
      try {
        // Ask for the stop first. If the stop IS a pickup it has a card of its own; if it is a
        // patient stop the rail resolves it through the PUID to the pickup card that owns it.
        window.dispatchEvent(new CustomEvent('replayFocusStop', {
          detail: { deliveryId: id, puid: heading?.puid || '', stopOrder: heading?.order ?? null }
        }));
        window.dispatchEvent(new CustomEvent('centerStopCard', { detail: { deliveryId: id, fromMarkerClick: true } }));
      } catch { /* no window */ }
      return;
    }

    // Fallback, only if the app's own centring did not take: after 600ms, measure the card
    // against the rail that really scrolls sideways and move it directly. The 8px tolerance
    // means a card that is already in the middle is never touched again.
    if (Date.now() - centreAskedAtRef.current < 600) return;
    const el = typeof document !== 'undefined' ? document.getElementById(`stop-card-${id}`) : null;
    if (!el) return; // a patient stop has no card of its own; the PUID mapping covers it
    let rail = el.parentElement;
    let scroller = null;
    while (rail && rail !== document.body) {
      const style = typeof window !== 'undefined' ? window.getComputedStyle(rail) : null;
      if (style && /(auto|scroll)/.test(style.overflowX) && rail.scrollWidth > rail.clientWidth + 4) { scroller = rail; break; }
      rail = rail.parentElement;
    }
    if (!scroller) return;
    const cardRect = el.getBoundingClientRect();
    const boxRect = scroller.getBoundingClientRect();
    const offBy = railOffBy(cardRect, boxRect);
    if (Math.abs(offBy) <= RAIL_CENTER_TOLERANCE_PX) return; // already centred - leave it alone
    const left = railScrollLeftFor({
      cardRect,
      boxRect,
      scrollLeft: scroller.scrollLeft,
      scrollWidth: scroller.scrollWidth,
      clientWidth: scroller.clientWidth
    });
    scroller.scrollTo({ left, behavior: 'auto' });
    centreAskedAtRef.current = Date.now();
  }, [replay.active, frame?.cursorMs, frame?.track]);

  useEffect(() => {
    if (!map || !replay.active || targets.length === 0) return;
    // A finger on the map wins over the camera, exactly like the live phases.
    try {
      if (window._isUserTouchingMap === true) return;
      if ((window._userMapControlUntil || 0) > Date.now()) return;
    } catch { /* no window */ }

    const key = `${phase}|${nextId}|${currentId}|${lastId}|${pendingKey.length}|${allKey.length}|${targets.length}`;
    const now = Date.now();
    const isPhaseChange = lastApplyRef.current.key !== key;
    // A replay tick is 200ms; re-framing every tick is seasick, so a moving dot
    // re-frames at most twice a second while a phase change or a new next stop
    // frames immediately.
    // OWNER REQUEST (Dec 26 2026): "I need the map to auto pan and zoom in replay mode
    // on mapCycleFAB phases 2 & 3 on every move or update of the drivers replay
    // marker." So phases 2 and 3 frame on every cursor change - every playback tick and
    // every step tap - with no throttle. Phase 1 frames only when its target set
    // changes: it frames the whole day, so re-framing while the dot moves inside that
    // view would only jiggle the map.
    if (!isPhaseChange && phase === 1) return;
    // OWNER REQUEST (Dec 26 2026): "We also need to make sure the map does not keep
    // auto snapping back to the mapcycleFAB's phase if the FAB is not locked." While
    // the FAB holds the map (phases 2 and 3), every marker move re-frames. The moment
    // the user pans or pinches, the FAB releases the lock, and from then on the camera
    // is the driver's until they tap the FAB again. A FAB tap always frames, even
    // though the lock only lands on the mirror a commit later.
    if (!isPhaseChange && !fabHoldsMap()) return;
    lastApplyRef.current = { at: now, key };

    const apply = () => {
      try {
        // OWNER REPORT (Dec 26 2026): the dot sat behind the stop cards and the next
        // stop behind the Stats card. Frame with the SAME padding every live fit uses
        // (stats container on top, stop cards at the bottom), published by Dashboard
        // by getMapPadding. fitBounds is used even for a single point:
        // Leaflet shifts the centre by half the padding difference, which is what
        // lifts a lone dot out from under the bottom panel. panTo cannot do that.
        // OWNER REPORT (Dec 26 2026): "the FAB keeps unlocking when in phase 2 or 3
        // and I manualy slide the timeline bar or the route is live replaying." Every
        // Leaflet move fires moveend/zoomend, and MapSection treats a move as a user
        // gesture unless a PROGRAMMATIC move was stamped within the last 1200ms. The
        // replay's own frames were never stamped, so each one unlocked the FAB - which
        // then (correctly) stopped the follow. Stamp it like every other programmatic
        // move in the app: a real drag or pinch still unlocks, because MapController
        // stamps window._lastUserGestureStart on touchstart/pointerdown and that takes
        // precedence in the same check.
        try { window._lastProgrammaticMapMove = Date.now(); } catch { /* no window */ }
        const pad = buildPad(getMapPadding, immersiveHidden);
        const pts = targets.map((t) => [t.lat, t.lng]);
        const bounds = L.latLngBounds(pts);
        const MAX_ZOOM = REPLAY_MAX_ZOOM;
        // OWNER REPORT (Dec 26 2026): "The map zoom is still fighting the replay drivers
        // markers updates." Phases 2 and 3 re-frame on EVERY replay move, and a fitBounds
        // re-zooms every time: as the dot moves, the dot+next-stop bounds change slightly,
        // so the map was zoom-animating five times a second and that animation was what the
        // dot appeared to fight. The camera now PANS on a moving dot and only ZOOMS when the
        // framing genuinely needs a different level - a phase change, a new next stop, or
        // the dot drifting far enough that the required zoom moved by more than
        // REPLAY_ZOOM_DEADBAND. A single target (phase 2 with nothing left ahead) never
        // re-zooms: fitting one point would slam it to the ceiling on every tick.
        const padPoint = L.point(
          (pad.paddingTopLeft[0] || 0) + (pad.paddingBottomRight[0] || 0),
          (pad.paddingTopLeft[1] || 0) + (pad.paddingBottomRight[1] || 0)
        );
        const wantZoom = pts.length >= 2 ? Math.min(MAX_ZOOM, map.getBoundsZoom(bounds, false, padPoint)) : null;
        const zoomOff = wantZoom == null ? 0 : Math.abs(wantZoom - map.getZoom());
        // Phase 1 is a one-time framing, so it keeps its slower eased fit. Every follow
        // frame in phases 2 and 3 animates pan AND zoom over REPLAY_CAMERA_MS, the same
        // duration the dot glides over, so the marker and the map arrive together.
        const followMs = phase === 1 ? 500 : REPLAY_CAMERA_MS;
        // OWNER REPORT (Dec 26 2026): "the replay marker and the pan and zoom are again making
        // the marker look like it is jumping. we need it smoother and together." A Leaflet zoom
        // animation scales the whole pane and re-projects every marker against the TARGET zoom
        // each frame, so a dot that is also gliding gets moved twice and hops. A pan is only a
        // translation, which never re-projects, so it stays glued to the glide. So: the zoom
        // level changes ONLY while the dot is standing still (a stop wait or a gap, where the
        // clock runs 8x), and while the dot is moving the camera pans at the level it has.
        const stationary = isWaitAt(frame?.track, cursorMs) === true;
        if (isPhaseChange) {
          map.fitBounds(bounds, {
            paddingTopLeft: pad.paddingTopLeft,
            paddingBottomRight: pad.paddingBottomRight,
            animate: true,
            duration: followMs / 1000,
            easeLinearity: phase === 1 ? 0.15 : 1,
            // Live phase 2 fits driver + next stop at 17.5; every replay phase uses the
            // same ceiling so the framing reads the same as a live route.
            maxZoom: MAX_ZOOM
          });
        } else {
          // One setView carries the pan AND the zoom for this frame. The target zoom is the
          // padded fit's zoom unless it is within the deadband of the current one, in which
          // case the map keeps its level and only pans; either way the centre is computed at
          // the TARGET zoom with the same padding offset, so the dot lands exactly where the
          // padded fit would have put it.
          const current = map.getZoom();
          const z = !stationary || wantZoom == null || Math.abs(wantZoom - current) <= REPLAY_ZOOM_DEADBAND
            ? current
            : wantZoom;
          const offX = ((pad.paddingTopLeft[0] || 0) - (pad.paddingBottomRight[0] || 0)) / 2;
          const offY = ((pad.paddingTopLeft[1] || 0) - (pad.paddingBottomRight[1] || 0)) / 2;
          const centre = map.unproject(map.project(bounds.getCenter(), z).subtract([offX, offY]), z);
          map.setView(centre, z, { animate: true, duration: REPLAY_CAMERA_MS / 1000, easeLinearity: 1 });
        }
      } catch { /* the map may be mid-teardown */ }
    };

    apply();
    updateSpeedScale();
    // The move's own moveend lands a few hundred ms later; keep the programmatic
    // stamp fresh so that end-of-animation event cannot be mistaken for a gesture.
    let stampTimer = null;
    try {
      stampTimer = setTimeout(() => { try { window._lastProgrammaticMapMove = Date.now(); } catch { /* no window */ } }, 420);
    } catch { /* no window */ }
    // OWNER REPORT (Dec 26 2026): "phase 1 has some kind of a bounce as it
    // activates. First the map centers without the replay driver marker or the
    // home location then it recenters with them." That was two fits: the
    // Dashboard's live phase-1 fit landed first (it knows nothing about the replay
    // dot or home) and this layer's frame landed second. Phase 1 now stands the
    // live fit down for the whole of a replay, so there is exactly one move.
    return () => { if (stampTimer) clearTimeout(stampTimer); };
  }, [map, replay.active, phase, targets, nextId, currentId, lastId, pendingKey, allKey, getMapPadding, immersiveHidden, updateSpeedScale]);

  if (!replay.active) return null;

  // The dot is drawn where the glide has reached; everything else (the camera, the
  // next-stop label, the timeline) keeps using the store's own position.
  const shown = animDot || dot;

  return (
    <>
      {home && (
        <CircleMarker
          center={[home.lat, home.lng]}
          radius={7}
          pathOptions={{ color: '#ffffff', weight: 2, fillColor: '#0f172a', fillOpacity: 1 }}
        >
          <Tooltip direction="top" offset={[0, -6]}>
            <span style={{ fontSize: 11, fontWeight: 700 }}>
              Home{replay.driverName ? ` · ${replay.driverName}` : ''}
            </span>
          </Tooltip>
        </CircleMarker>
      )}
      {shown && (
        <CircleMarker
          center={[shown.lat, shown.lng]}
          radius={9}
          pathOptions={{ color: '#ffffff', weight: 3, fillColor: '#0ea5e9', fillOpacity: 1 }}
        >
          <Tooltip permanent direction="top" offset={[0, -10]}>
            <span style={{ fontSize: 11, fontWeight: 700 }}>
              {readClock(cursorMs)}{sets.next ? ` · next ${sets.next.label || 'stop'}` : ' · route finished'}
            </span>
          </Tooltip>
        </CircleMarker>
      )}
    </>
  );
}
