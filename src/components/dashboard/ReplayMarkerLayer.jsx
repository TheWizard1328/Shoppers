import React, { useEffect, useState } from 'react';
import { CircleMarker, Tooltip, useMap } from 'react-leaflet';
import { useRouteReplayState } from '@/components/simulator/useRouteReplayState';
import { replayFrame } from '@/components/simulator/replayStore';
import { replayClock, stopsUpTo } from '@/components/simulator/routeReplayTrack';

/** The FAB phase the map-cycle button is currently in (1, 2 or 3). */
const readPhase = () => {
  try {
    const p = Number(window.__fabPhase);
    return Number.isFinite(p) && p >= 1 && p <= 3 ? p : 1;
  } catch {
    return 1;
  }
};

/**
 * The replay dot on the dashboard map, and the camera that goes with it.
 *
 * OWNER SPEC (Dec 25 2026): "Sliding or clicking this bar will show the selected
 * drivers location at that time of the day along his route ... The map will also
 * follow along based on the selected MapCycleFAB phase setting too" and, later
 * the same night, "when the Route replay is active I want the MapCycleFAB to be
 * able to switch through all 3 phases."
 *
 * So the FAB phase decides what the camera does while a replay is loaded:
 *   Phase 1 - overview. The Dashboard fits the day's whole route; this layer
 *             leaves the camera alone so the driver can pan around freely.
 *   Phase 2 - follow. The camera tracks the replay dot at the current zoom, on
 *             playback AND on a scrub, which is how the driver's position at a
 *             moment in the day is shown.
 *   Phase 3 - close follow. Same tracking, pulled in to street level, which is
 *             the replay's stand-in for the live 'incomplete stops' view (a
 *             replayed day has no incomplete stops left to fit).
 *
 * A deliberate pan always wins: while window._userMapControlUntil is in the
 * future, or a finger is on the map, the camera is not moved.
 */
export default function ReplayMarkerLayer() {
  const replay = useRouteReplayState();
  const map = useMap();
  const [phase, setPhase] = useState(readPhase);

  // The phase lives in Dashboard state; window.__fabPhase mirrors it and the FAB
  // announces every switch, so a phase change re-aims the camera immediately.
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

  // Keep the mirror honest even if something else changed the phase.
  useEffect(() => {
    const next = readPhase();
    if (next !== phase) setPhase(next);
  }, [replay.cursorMs, phase]);

  const frame = replay.active ? replayFrame() : null;
  const lat = frame?.position?.lat;
  const lng = frame?.position?.lng;

  useEffect(() => {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (phase === 1) return; // overview: the driver owns the camera
    // A pan or pinch the driver made in the last few seconds wins.
    try {
      if ((window._userMapControlUntil || 0) > Date.now()) return;
      if (window._isUserTouchingMap === true) return;
    } catch { /* treat as no user control */ }
    try {
      if (phase === 3) {
        const zoom = map.getZoom();
        if (!Number.isFinite(zoom) || zoom < 16.5) {
          map.setView([lat, lng], 16.5, { animate: true, duration: 0.35 });
          return;
        }
      }
      map.panTo([lat, lng], { animate: true, duration: 0.35, easeLinearity: 0.4 });
    } catch { /* a camera move is cosmetic; the dot is already correct */ }
  }, [map, lat, lng, phase, replay.playing, replay.cursorMs]);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const { next } = stopsUpTo(replay.track, frame?.cursorMs);
  const label = `${replayClock(frame?.cursorMs)}${next ? ` · next ${next.label}` : ' · route finished'}`;

  return (
    <CircleMarker
      center={[lat, lng]}
      radius={10}
      pathOptions={{ color: '#ffffff', weight: 3, fillColor: '#0284c7', fillOpacity: 1 }}
    >
      <Tooltip permanent direction="top" offset={[0, -10]} opacity={1}>
        <span style={{ fontSize: 11, fontWeight: 700 }}>{label}</span>
      </Tooltip>
    </CircleMarker>
  );
}
