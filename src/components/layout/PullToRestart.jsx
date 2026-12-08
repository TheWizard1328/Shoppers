import { useEffect, useRef, useState } from 'react';
import { hardReload } from '@/components/utils/hardReload';
import { purgeStaleServiceWorkerAndCaches } from '@/components/utils/ChunkErrorBoundary';

/**
 * PullToRestart
 *
 * OWNER REQUEST (Dec 8 2026): "the one thing we are missing in the app is a full
 * pull to refresh feature. All my other apps have the ability that if I swipe down
 * from the top of the screen on any mobile device it restarts the app. Ours has
 * been taken out I think because of the pull to sync on the stats card. If we had
 * this there's a potential that it would still be useful on the loading screen if
 * something seems to stall it."
 *
 * WHY IT IS NOT FREE: the native pull-to-refresh other apps get is a platform
 * widget around the content view. This app is a WebView, and layoutStyles.jsx
 * additionally sets overscroll-behavior: none on the shell and
 * overscroll-behavior-y: contain on main, so neither the WebView nor Chrome will
 * ever hand us that gesture. It has to be built in JavaScript, at the root, so it
 * is live on EVERY screen including the loading screen and the error screen,
 * which is exactly where the owner wants it.
 *
 * RULES THAT KEEP IT OUT OF THE WAY:
 * - Only a touch that STARTS in the top strip of the screen arms it, so map pans,
 *   stop-card swipes and the stats card pull-to-sync all keep working untouched.
 * - It never arms when anything is scrolled down, so it cannot hijack a scroll.
 * - Any element can opt out with data-no-pull-restart.
 * - Releasing past the threshold purges the service worker and Cache Storage
 *   first, then reloads with a cache-busting param, so a restart actually lands
 *   on the current build instead of the cached shell. That is the same recovery
 *   path a stale chunk takes, which is what makes it useful when the loading
 *   screen stalls.
 */

const ARM_ZONE_PX = 96;      // the pull must start within this many px of the top
const TRIGGER_RAW_PX = 130;  // finger travel that arms a restart
const RESISTANCE = 0.55;     // how far the indicator follows the finger
const MAX_PULL_PX = 190;

const scrollTopOf = (el) => {
  let node = el;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node.scrollTop > 0) return node.scrollTop;
    node = node.parentElement;
  }
  return 0;
};

export default function PullToRestart() {
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const armedRef = useRef(false);
  const startYRef = useRef(0);
  const rawRef = useRef(0);
  const pullRef = useRef(0);
  const busyRef = useRef(false);

  useEffect(() => {
    const isTouchDevice =
      (typeof window !== 'undefined') &&
      (window.matchMedia?.('(pointer: coarse)')?.matches || 'ontouchstart' in window);
    if (!isTouchDevice) return;

    const reset = () => {
      armedRef.current = false;
      rawRef.current = 0;
      pullRef.current = 0;
      setPull(0);
    };

    const onStart = (e) => {
      if (busyRef.current || e.touches.length !== 1) return;
      if (window.scrollY > 0 || document.documentElement.scrollTop > 0) return;
      if (scrollTopOf(e.target) > 0) return;
      if (e.touches[0].clientY > ARM_ZONE_PX) return;
      if (e.target?.closest?.('[data-no-pull-restart]')) return;
      armedRef.current = true;
      startYRef.current = e.touches[0].clientY;
      rawRef.current = 0;
      pullRef.current = 0;
    };

    const onMove = (e) => {
      if (!armedRef.current || busyRef.current) return;
      const dy = e.touches[0].clientY - startYRef.current;
      if (dy <= 0) {
        rawRef.current = 0;
        pullRef.current = 0;
        setPull(0);
        return;
      }
      rawRef.current = dy;
      const shown = Math.min(dy * RESISTANCE, MAX_PULL_PX);
      pullRef.current = shown;
      setPull(shown);
      // Hold the page still while the finger is dragging the indicator down.
      if (e.cancelable) e.preventDefault();
    };

    const onEnd = () => {
      if (!armedRef.current || busyRef.current) return;
      const reached = rawRef.current >= TRIGGER_RAW_PX;
      armedRef.current = false;
      if (!reached) {
        reset();
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setPull(Math.min(TRIGGER_RAW_PX * RESISTANCE, MAX_PULL_PX));
      // A restart must not come back on the shell that just stalled.
      try { purgeStaleServiceWorkerAndCaches?.(); } catch (_) { /* ignore */ }
      setTimeout(() => {
        try { hardReload(0); } catch (_) { window.location.reload(); }
      }, 250);
    };

    document.addEventListener('touchstart', onStart, { passive: true });
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onEnd, { passive: true });
    document.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  if (pull <= 0) return null;

  const ready = busy || rawRef.current >= TRIGGER_RAW_PX;
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 2147483000,
        pointerEvents: 'none',
        display: 'flex',
        justifyContent: 'center',
        transform: `translateY(${Math.max(pull - 46, -46)}px)`,
        opacity: Math.min(pull / 40, 1),
        transition: 'transform 120ms ease-out, opacity 120ms ease-out',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '7px 14px',
          borderRadius: 999,
          background: 'rgba(17, 24, 39, 0.92)',
          color: '#fff',
          fontSize: 12,
          fontWeight: 600,
          boxShadow: '0 6px 18px rgba(0,0,0,0.35)',
          whiteSpace: 'nowrap',
        }}
      >
        <span
          style={{
            display: 'inline-block',
            width: 14,
            height: 14,
            borderRadius: '50%',
            border: '2px solid rgba(255,255,255,0.35)',
            borderTopColor: '#fff',
            transform: `rotate(${busy ? 0 : Math.min(pull * 3, 300)}deg)`,
            animation: busy ? 'rxptr-spin 700ms linear infinite' : 'none',
          }}
        />
        {busy ? 'Restarting…' : ready ? 'Release to restart' : 'Pull to restart'}
      </div>
      <style>{'@keyframes rxptr-spin { to { transform: rotate(360deg); } }'}</style>
    </div>
  );
}
