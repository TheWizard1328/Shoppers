import React, { useEffect, useState } from 'react';
import { X, UserRound } from 'lucide-react';
import { isTestModeActive, getTestModeConfig, exitTestMode } from '@/components/utils/testMode';

/**
 * Persistent banner shown while "Test as Dispatcher" mode is active.
 * Full dispatcher privileges are live — the banner is just a constant
 * reminder of who you're currently acting as, with a one-tap Exit.
 */
export default function TestModeBanner() {
  const [active, setActive] = useState(isTestModeActive());

  useEffect(() => {
    const onChanged = () => setActive(isTestModeActive());
    window.addEventListener('testModeChanged', onChanged);
    return () => window.removeEventListener('testModeChanged', onChanged);
  }, []);

  // OWNER REQUEST (Dec 15 2026): "lets also center this 'Acting as' badge on the
  // map area instead of on the entire app viewport width." Same measurement the
  // refund panel uses: the largest visible Leaflet container is the dashboard
  // map, and the pill centres on its horizontal middle. Pages with no map (and
  // any layout where the map is not on screen) keep the full-viewport centre.
  const [mapCenterX, setMapCenterX] = useState(null);
  const [mapWidth, setMapWidth] = useState(null);

  useEffect(() => {
    if (!active) { setMapCenterX(null); setMapWidth(null); return undefined; }
    const measure = () => {
      const rects = Array.from(document.querySelectorAll('.leaflet-container'))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 120 && r.height > 120)
        .sort((a, b) => (b.width * b.height) - (a.width * a.height));
      const r = rects[0];
      if (r) { setMapCenterX(r.left + r.width / 2); setMapWidth(r.width); }
      else { setMapCenterX(null); setMapWidth(null); }
    };
    measure();
    const timers = [setTimeout(measure, 150), setTimeout(measure, 800)];
    // the map mounts and resizes after route changes and sidebar toggles
    const interval = setInterval(measure, 1500);
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      timers.forEach(clearTimeout);
      clearInterval(interval);
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, [active]);

  if (!active) return null;
  const cfg = getTestModeConfig();

  return (
    <div
      className="test-mode-banner fixed top-0 -translate-x-1/2 z-[9998] flex items-center gap-2 bg-slate-800 pl-3 pr-1.5 py-1 rounded-b-lg shadow-lg text-xs font-medium"
      style={mapCenterX !== null
        ? { left: `${mapCenterX}px`, maxWidth: `${Math.max(160, mapWidth - 16)}px` }
        : { left: '50%', maxWidth: '92vw' }}
      role="status"
    >
      <UserRound className="w-3.5 h-3.5 flex-shrink-0" />
      <span className="truncate">
        {cfg?.mode === 'app_owner'
          ? `Acting as App Owner${cfg?.as_owner_name || cfg?.mirrored_from ? ` — ${cfg.as_owner_name || cfg.mirrored_from}` : ''}`
          : `Acting as Dispatcher${cfg?.mirrored_from ? ` — ${cfg.mirrored_from}` : ''}`}
      </span>
      <button
        type="button"
        className="test-mode-banner-exit flex-shrink-0 ml-1 bg-white/15 hover:bg-white/25 rounded-md px-2 py-0.5 flex items-center gap-1 font-semibold"
        onClick={() => exitTestMode()}
        title="Exit — back to App Owner"
      >
        <X className="w-3 h-3" />
        Exit
      </button>
    </div>
  );
}
