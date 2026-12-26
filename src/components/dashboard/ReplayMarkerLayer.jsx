import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CircleMarker, Tooltip, useMap } from 'react-leaflet';
import { useRouteReplayState } from '@/components/simulator/useRouteReplayState';
import { replayFrame } from '@/components/simulator/replayStore';
import { replayClock, stopsAt } from '@/components/simulator/routeReplayTrack';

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

// The Dashboard publishes the live fit padding (stats container top, stop cards
// bottom) so the replay frames exactly like a live phase. Fallback values are the
// live defaults from buildMapPadding: 35px sides, 120px top and bottom.
const readFitPadding = () => {
  try {
    // Ask the Dashboard to re-measure first: an expanded stop card changes the
    // bottom inset without changing anything the publisher depends on.
    if (typeof window.__publishMapFitPadding === 'function') window.__publishMapFitPadding();
    const p = window.__mapFitPadding;
    if (p && Array.isArray(p.paddingTopLeft) && Array.isArray(p.paddingBottomRight)) {
      return { paddingTopLeft: p.paddingTopLeft, paddingBottomRight: p.paddingBottomRight };
    }
  } catch { /* no window */ }
  return { paddingTopLeft: [35, 120], paddingBottomRight: [35, 120] };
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

export default function ReplayMarkerLayer() {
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
  const dot = pointOf(frame?.position);
  const home = pointOf(replay.home);

  const sets = useMemo(() => {
    const track = replay.track;
    if (!track || cursorMs == null) return { all: [], pending: [], next: null };
    return stopsAt(track, cursorMs);
  }, [replay.track, cursorMs]);

  const nextId = sets.next?.id || '';
  const pendingKey = sets.pending.map((s) => s.id).join(',');
  const allKey = sets.all.map((s) => s.id).join(',');

  // What this phase frames, in priority order.
  const targets = useMemo(() => {
    if (!replay.active || !dot) return [];
    if (phase === 2) return uniquePoints([dot, sets.next]);
    if (phase === 3) return uniquePoints([dot, ...sets.pending]);
    return uniquePoints([dot, home, ...sets.all]);
  }, [replay.active, dot, home, phase, sets, pendingKey, allKey]);

  useEffect(() => {
    if (!map || !replay.active || targets.length === 0) return;
    // A finger on the map wins over the camera, exactly like the live phases.
    try {
      if (window._isUserTouchingMap === true) return;
      if ((window._userMapControlUntil || 0) > Date.now()) return;
    } catch { /* no window */ }

    const key = `${phase}|${nextId}|${pendingKey.length}|${allKey.length}|${targets.length}`;
    const now = Date.now();
    const isPhaseChange = lastApplyRef.current.key !== key;
    // A replay tick is 200ms; re-framing every tick is seasick, so a moving dot
    // re-frames at most twice a second while a phase change or a new next stop
    // frames immediately.
    // Phase 1 frames a fixed set (the whole day + dot + home), so re-framing it on a
    // timer would just jiggle the map while the dot moves inside a view that has not
    // changed. Phases 2 and 3 follow the dot, so they re-frame at most twice a second.
    if (!isPhaseChange && (phase === 1 || now - lastApplyRef.current.at < 500)) return;
    lastApplyRef.current = { at: now, key };

    const apply = () => {
      try {
        // OWNER REPORT (Dec 26 2026): the dot sat behind the stop cards and the next
        // stop behind the Stats card. Frame with the SAME padding every live fit uses
        // (stats container on top, stop cards at the bottom), published by Dashboard
        // as window.__mapFitPadding. fitBounds is used even for a single point:
        // Leaflet shifts the centre by half the padding difference, which is what
        // lifts a lone dot out from under the bottom panel. panTo cannot do that.
        const pad = readFitPadding();
        map.fitBounds(targets.map((t) => [t.lat, t.lng]), {
          paddingTopLeft: pad.paddingTopLeft,
          paddingBottomRight: pad.paddingBottomRight,
          animate: true,
          duration: 0.5,
          maxZoom: 16
        });
      } catch { /* the map may be mid-teardown */ }
    };

    apply();
    // OWNER REPORT (Dec 26 2026): "phase 1 has some kind of a bounce as it
    // activates. First the map centers without the replay driver marker or the
    // home location then it recenters with them." That was two fits: the
    // Dashboard's live phase-1 fit landed first (it knows nothing about the replay
    // dot or home) and this layer's frame landed second. Phase 1 now stands the
    // live fit down for the whole of a replay, so there is exactly one move.
    return undefined;
  }, [map, replay.active, phase, targets, nextId, pendingKey, allKey]);

  if (!replay.active) return null;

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
      {dot && (
        <CircleMarker
          center={[dot.lat, dot.lng]}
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
