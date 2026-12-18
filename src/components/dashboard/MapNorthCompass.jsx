import React, { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { startDeviceCompass, requestCompassPermission, getCompassHeading, getCompassDebug, resetCompassBias } from '@/components/utils/deviceCompass';

/**
 * MapNorthCompass — the two-pointed Google-Maps-style north needle that rides
 * directly above the map-cycle FAB.
 *
 * OWNER REQUEST (Nov 25 2026): "add the two pointed compass style spinner above
 * the map cycle FAB that only appears when immersive mode is active and the map
 * cycle FAB is in Phase 2 … similar to the Google maps diamond shaped two pointed
 * compass icon with the red half pointing North and the non red half pointing
 * South so that when the map is North up this little pointer points the red
 * upward and once it zooms into the driver's next turn it points North still
 * based on the rotational direction of the map."
 *
 * The map applies its rotation through map.setBearing() (see DeliveryMap's
 * heads-up effect), which also publishes the live angle. A screen angle of
 * north is the negative of the map's bearing, so the needle simply rotates by
 * -bearing: 0° = red straight up (north-up map), and during a turn preview the
 * red tip swings to keep pointing at true north.
 *
 * The readout is polled at 100ms (the bearing is latched per turn, so this is
 * cheap) with a short CSS ease so a bearing change reads as a swing, not a jump.
 */
// OWNER REPORT (Nov 30 2026 20:02): the phone APK froze right at the phase-1
// auto zoom (10.4x badge) on 2.34.005 while the tablet, which has no
// magnetometer and so never changed this state, was fine. The needle called
// setRotation(-heading) every 100 ms with a fresh float, so a phone with a live
// sensor re-rendered this button ten times a second and restarted its 180 ms
// CSS transition each time, on top of the zoom animation and the marker rebuild
// at the zoom band. It now polls at 250 ms, ignores changes under 2 degrees,
// and stands still for the first seconds after mount and while the map is
// mid-animation.
const POLL_MS = 250;
const MIN_STEP_DEG = 2;
const BOOT_QUIET_MS = 6000;

function readBearing() {
  try {
    if (typeof window === 'undefined') return 0;
    if (typeof window.__getMapBearing === 'function') {
      const v = Number(window.__getMapBearing());
      if (Number.isFinite(v)) return v;
    }
    const fallback = Number(window.__mapBearing);
    return Number.isFinite(fallback) ? fallback : 0;
  } catch {
    return 0;
  }
}

export default function MapNorthCompass({ visible = false, alwaysShowWhenRotated = false, bottomPx = 0, rightPx = 12, leftPx = null }) {
  // OWNER REQUEST (Nov 26 2026): the needle is driven by the PHONE'S compass,
  // not the map's bearing, so it points at real north wherever the device is
  // facing. The map bearing is only a fallback for a device with no magnetometer
  // (or a refused iOS prompt), so the icon never freezes or lies.
  const [rotation, setRotation] = useState(0);
  const [source, setSource] = useState('map');

  useEffect(() => {
    // Android needs nothing; iOS needs one gesture, so the first touch anywhere
    // on the map page asks. A refusal simply leaves the map-bearing fallback.
    startDeviceCompass();
    const ask = () => { requestCompassPermission(); };
    try {
      window.addEventListener('pointerdown', ask, { once: true, capture: true });
      window.addEventListener('touchstart', ask, { once: true, capture: true, passive: true });
    } catch { /* no window */ }
    return () => {
      try {
        window.removeEventListener('pointerdown', ask, { capture: true });
        window.removeEventListener('touchstart', ask, { capture: true });
      } catch { /* no window */ }
    };
  }, []);

  useEffect(() => {
    const mountedAt = Date.now();
    const apply = (next) => {
      // Functional update returning the SAME value bails out of the render.
      setRotation((prev) => {
        let d = Math.abs(next - prev) % 360;
        if (d > 180) d = 360 - d;
        return d < MIN_STEP_DEG ? prev : next;
      });
    };
    const tick = () => {
      // Hold still while the map boots / auto-zooms (phase 1) so the needle
      // never competes with the zoom animation and the marker rebuild.
      if (Date.now() - mountedAt < BOOT_QUIET_MS) return;
      try {
        if (typeof document !== 'undefined' && document.hidden) return;
        const since = Date.now() - (window._lastProgrammaticMapMove || 0);
        if (since < 1500) return;
      } catch { /* no window */ }
      const heading = getCompassHeading();
      if (heading != null) {
        // Compass heading H = the device's top edge faces H. North therefore
        // sits at -H on screen, so the red tip swings to true north.
        apply(-heading);
        // A relative-only sensor (no magnetometer reference) is dimmed: the
        // needle still moves, but it cannot honestly claim true north.
        const dbg = getCompassDebug();
        setSource(dbg && dbg.source === 'relative' ? 'relative' : 'device');
      } else {
        // Fallback: screen angle of north = -mapBearing.
        apply(-readBearing());
        setSource('map');
      }
    };
    const timer = setInterval(tick, POLL_MS);
    return () => clearInterval(timer);
  }, []);

  // OWNER REQUEST (Nov 26 2026): the needle is ALWAYS visible above the map-cycle
  // FAB, in every phase and layout, so it reads as the driver's compass.
  // LONG-PRESS = forget the learned magnetometer bias (owner report Dec 18 2026:
  // his phone sits in a magnetic mount and its case holds magnets, so a bias
  // learned beside them is poison once the phone comes out of the mount). A tap
  // still means north-up; a half-second hold clears the calibration instead.
  const holdTimer = useRef(null);
  const heldRef = useRef(false);

  const startHold = () => {
    heldRef.current = false;
    clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => {
      heldRef.current = true;
      resetCompassBias();
      try { toast.success('Compass calibration cleared'); } catch { /* no toast host */ }
    }, 800);
  };
  const cancelHold = () => { clearTimeout(holdTimer.current); holdTimer.current = null; };

  const handleReset = () => {
    if (heldRef.current) { heldRef.current = false; return; }
    // Tapping still snaps the map north-up (and re-arms heads-up).
    try { requestCompassPermission(); } catch { /* ignore */ }
    try {
      if (typeof window !== 'undefined' && typeof window.__resetMapNorth === 'function') {
        window.__resetMapNorth();
      }
    } catch { /* no window */ }
  };

  return (
    <button
      type="button"
      onClick={handleReset}
      onPointerDown={startHold}
      onPointerUp={cancelHold}
      onPointerLeave={cancelHold}
      onPointerCancel={cancelHold}
      data-immersive-keep="true"
      aria-label={source === 'device' ? 'Device compass — tap to point the map north up' : source === 'relative' ? 'Compass needs calibration — tap for north up' : 'North up'}
      title={source === 'device' ? 'Compass — tap for north up, hold to clear calibration' : source === 'relative' ? 'Compass calibration needed — tap for north up' : 'North up'}
      /* OWNER REQUEST (Nov 26 2026, second try): the stop cards' z-[10090] is
         TRAPPED inside their own wrapper (DashboardView's absolute
         inset-x-0 bottom-0 z-[700]), so a sibling at z-[10069] painted OVER the
         whole card layer. The needle must sit BELOW that container instead:
         z-[120] clears every map FAB (z-[100]) and still loses to the cards
         (700), the map header (230) and the sidebar (250). */
      className="absolute z-[120] p-0 bg-transparent border-0 cursor-pointer"
      /* OWNER REQUEST (Nov 26 2026): the needle now lives on the LEFT, above the
         bulk edit checkbox row — pass leftPx to anchor there instead of right. */
      style={leftPx !== null && leftPx !== undefined
        ? { bottom: `${bottomPx}px`, left: `${leftPx}px` }
        : { bottom: `${bottomPx}px`, right: `${rightPx}px` }}>
      <div className="w-9 h-9 rounded-full bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-slate-700 shadow-lg flex items-center justify-center">
        <svg
          viewBox="0 0 36 36"
          className="w-6 h-6"
          style={{ transform: `rotate(${rotation}deg)`, transition: 'transform 180ms ease-out', opacity: source === 'device' ? 1 : 0.45 }}>
          {/* Diamond needle: red half = north, slate half = south. */}
          <polygon points="18,3 23,18 13,18" fill="#ef4444" />
          <polygon points="18,33 23,18 13,18" fill="#cbd5e1" />
          <circle cx="18" cy="18" r="1.6" fill="#0f172a" opacity="0.55" />
        </svg>
      </div>
    </button>
  );
}
