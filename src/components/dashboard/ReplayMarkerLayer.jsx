import React, { useEffect } from 'react';
import { CircleMarker, Tooltip, useMap } from 'react-leaflet';
import { useRouteReplayState } from '@/components/simulator/useRouteReplayState';
import { replayFrame } from '@/components/simulator/replayStore';
import { replayClock, stopsUpTo } from '@/components/simulator/routeReplayTrack';

/**
 * The replay dot on the dashboard map.
 *
 * OWNER SPEC (Dec 25 2026): "Sliding or clicking this bar will show the selected
 * drivers location at that time of the day along his route ... The map will also
 * follow along based on the selected MapCycleFAB phase setting too."
 *
 * The dot is the interpolated breadcrumb position for the replay clock. Following
 * is a plain panTo that keeps the current zoom and rotation, so it behaves the
 * same in every MapCycleFAB phase; while the map-cycle FAB has the map locked
 * (window.__fabIsLocked, the same flag the FAB uses) the camera is left alone so
 * replay never fights a deliberate map view.
 */
export default function ReplayMarkerLayer() {
  const replay = useRouteReplayState();
  const map = useMap();
  const frame = replay.active ? replayFrame() : null;
  const lat = frame?.position?.lat;
  const lng = frame?.position?.lng;

  useEffect(() => {
    if (!map || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    if (!replay.playing) return; // scrubbing moves the dot, not the camera
    let locked = false;
    try { locked = window.__fabIsLocked === true; } catch { locked = false; }
    if (locked) return;
    try { map.panTo([lat, lng], { animate: true, duration: 0.35, easeLinearity: 0.4 }); } catch { /* a pan is cosmetic */ }
  }, [map, lat, lng, replay.playing]);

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
