import { useEffect, useState } from 'react';

/**
 * Width in px of the sidebar while it is actually docked and visible, else 0.
 *
 * OWNER SPEC (Dec 22 2026): the map preview over the Add to Route form must be
 * centred in the space to the right of the sidebar when that sidebar is showing, and
 * centred on the whole screen when it is not (phones, a collapsed or hidden sidebar).
 * The --sidebar-width CSS variable is always set to the resizable width even when the
 * sidebar is hidden, so it cannot tell the two cases apart. This reads the real
 * .app-sidebar box instead and re-measures on resize, so dragging the sidebar wider or
 * rotating a tablet keeps the centring right.
 */
const measure = () => {
  if (typeof document === 'undefined') return 0;
  const el = document.querySelector('.app-sidebar');
  if (!el) return 0;
  const cs = window.getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return 0;
  const rect = el.getBoundingClientRect();
  // A docked sidebar starts at the left edge; an off-canvas mobile drawer sits at a
  // negative offset or overlays the page, and must not shift the map.
  if (rect.width <= 0 || rect.right <= 0 || rect.left < -1) return 0;
  const docked = cs.position === 'relative' || cs.position === 'static' || cs.position === 'sticky';
  if (!docked) return 0;
  return Math.round(rect.right);
};

export default function useVisibleSidebarWidth(active = true) {
  const [width, setWidth] = useState(() => (active ? measure() : 0));
  useEffect(() => {
    if (!active) { setWidth(0); return undefined; }
    const update = () => setWidth(measure());
    update();
    // The dialog can open in the same frame the layout settles (sidebar drag, rotation,
    // first paint), so measure again once the browser has laid everything out.
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : null;
    const t1 = setTimeout(update, 120);
    const t2 = setTimeout(update, 400);
    window.addEventListener('resize', update);
    let ro = null;
    const el = document.querySelector('.app-sidebar');
    if (el && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }
    return () => {
      window.removeEventListener('resize', update);
      if (raf != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      clearTimeout(t1);
      clearTimeout(t2);
      if (ro) ro.disconnect();
    };
  }, [active]);
  return width;
}
