import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';

const AUTO_HIDE_MS = 10000;
const RESHOW_MS = 3 * 60 * 1000; // repeat every 3 minutes until the update is done
const BALLOON_WIDTH = 250;

/**
 * UpdateInfoBalloon — animated info balloon pinned to an update-arrow button.
 *
 * Expands into view (scale + fade, transform-origin at the tail) the moment an
 * update flag turns true — in lockstep with the UpdateArrow badge on the same
 * button. Auto-hides after 10s (same rhythm as ShiftCoverageBalloon), then
 * RE-SHOWS every 3 minutes while the flag stays true, so the driver is
 * reminded until they actually run the update. Hides permanently the moment
 * the flag flips false (update done / page reloaded into the new build).
 *
 * Props:
 *   active:         update-available flag (balloon fires on the false→true
 *                   transition, or on mount if already true — once per mount)
 *   anchorSelector: CSS selector for the anchor button (must be visible)
 *   direction:      'up'     → balloon sits ABOVE the anchor (bottom nav, tail
 *                              points down at the button, expands upward)
 *                   'down'   → balloon sits BELOW the anchor (header menu
 *                              button, tail points up, expands downward)
 *                   'right'  → balloon sits to the RIGHT of the anchor
 *                              (sidebar app icon, tail points left, expands
 *                              rightward, vertically centered on the icon)
 *   persistent:     when true the balloon NEVER auto-hides — it stays on
 *                   screen (static) until the update flag clears or the
 *                   user taps it. No hide timer, no re-show cycle. Used by
 *                   the dispatcher desktop sidebar balloon.
 *   accent:         accent color (green #10b981 web / blue #2563EB apk)
 *   icon:           leading emoji/glyph for the title line
 *   title:           bold headline
 *   message:         explanation line
 *   cta:             short call-to-action hint (e.g. 'Tap to update')
 *   onClick:         action fired when the balloon is tapped
 *
 * Rendering uses createPortal to document.body with z-index 1000000 — outside
 * the nav/header stacking contexts, so nothing (stop cards included) covers it.
 */
function UpdateInfoBalloon({ active, anchorSelector, direction = 'up', accent = '#2563EB', icon = '⬆️', title, message, cta, onClick, persistent = false, offsetY = 0, timeLabel = null }) {
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState(null); // { left, main (top|bottom), tailLeft }
  const shownRef = useRef(false);

  const dismiss = useCallback((act = false) => {
    setVisible(false);
    if (act && onClick) onClick();
  }, [onClick]);

  // Placement + show/hide loop — repeats every RESHOW_MS while `active` stays true.
  // shownRef tracks whether this is the first appearance for this update flag
  // (first show is quick, ~400ms after the flag; repeats wait the full interval).
  useEffect(() => {
    if (!active) {
      shownRef.current = false; // next update flag starts fresh with a quick show
      setVisible(false); // safety: a persistent balloon must hide when the update is done
      return;
    }
    let cancelled = false;
    let attemptTimer = null;

    if (!visible) {
      // Hidden → schedule the next appearance. First one rides in lockstep
      // with the arrow's pulse-in; repeats come every RESHOW_MS.
      const delay = shownRef.current ? RESHOW_MS : 400;
      const showTimer = setTimeout(() => {
        if (cancelled) return;
        let attempts = 0;
        const place = () => {
          if (cancelled) return;
          const anchor = document.querySelector(anchorSelector);
          if (!anchor || !anchor.getBoundingClientRect) {
            // Anchor not rendered yet (sidebar open / mid transition) — keep
            // trying for up to ~6s, then give up quietly.
            if (attempts++ < 20) attemptTimer = setTimeout(place, 300);
            return;
          }
          const r = anchor.getBoundingClientRect();
          const anchorCenterX = r.left + r.width / 2;
          let left = anchorCenterX - BALLOON_WIDTH / 2;
          left = Math.max(8, Math.min(left, window.innerWidth - BALLOON_WIDTH - 8));
          // Tail: anchor center minus the (possibly clamped) box left, re-clamped
          // to stay inside the box — so the tail always points at the anchor.
          const TAIL_HALF = 6; // half of the 12px diamond
          let tailLeft = anchorCenterX - left - TAIL_HALF;
          tailLeft = Math.max(10, Math.min(tailLeft, BALLOON_WIDTH - 10 - TAIL_HALF * 2));
          let main;
          if (direction === 'up') main = { bottom: Math.max(window.innerHeight - r.top + 8, 8) };
          // OWNER REPORT (Nov 24 2026): the dispatcher sidebar balloon sat too high
          // against the top bar. offsetY nudges it down without moving the tail anchor.
          else if (direction === 'right') main = { left: r.right + 8, top: r.top + r.height / 2 + offsetY };
          else main = { top: r.bottom + 8 };
          setPos({ left, main, tailLeft });
          setVisible(true);
          shownRef.current = true;
        };
        place();
      }, delay);
      return () => {
        cancelled = true;
        clearTimeout(showTimer);
        if (attemptTimer) clearTimeout(attemptTimer);
      };
    }

    // Visible → auto-hide after 10s, which hands control back to the branch
    // above and re-arms the RESHOW_MS timer. Persistent balloons (dispatchers)
    // stay on screen until the update flag clears — no hide timer at all.
    if (persistent) return;
    const hideTimer = setTimeout(() => setVisible(false), AUTO_HIDE_MS);
    return () => {
      cancelled = true;
      clearTimeout(hideTimer);
    };
  }, [active, visible, anchorSelector, direction, persistent, offsetY]);

  if (!visible || !pos) return null;

  return createPortal(
    <div
      role="status"
      onClick={(e) => { e.stopPropagation(); dismiss(true); }}
      className="update-info-balloon fixed cursor-pointer"
      style={{
        ...(direction === 'right' ? { top: `${pos.main.top}px` } : { left: `${pos.left}px` }),
        ...pos.main,
        width: `${BALLOON_WIDTH}px`,
        // OWNER REQUEST (Nov 26 2026): the update balloon must sit ABOVE the
        // patient portal message balloons (PatientMessageBalloon is
        // z-[2147482000]) so an update prompt is never buried by a message.
        zIndex: 2147483000,
        background: '#1f2937',
        color: '#fff',
        borderRadius: '10px',
        padding: '10px 12px 11px',
        boxShadow: '0 6px 20px rgba(0,0,0,0.28)',
        fontSize: '13px',
        lineHeight: 1.35,
        // Expand from the tail side so the balloon grows out of the button
        transformOrigin: direction === 'up' ? 'center bottom' : direction === 'right' ? 'center left' : 'center top',
        animation: `update-balloon-expand-${direction} 0.45s cubic-bezier(0.16, 1, 0.3, 1) both`,
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 2, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ color: accent, fontSize: 14 }}>{icon}</span>
        <span>{title}</span>
        {/* OWNER REQUEST (Dec 5 2026): the Update installed balloon shows WHEN the
            update landed, in its top right corner. */}
        {timeLabel ? <span style={{ marginLeft: 'auto', color: '#9ca3af', fontSize: 11, fontWeight: 500, whiteSpace: 'nowrap' }}>{timeLabel}</span> : null}
      </div>
      <div style={{ color: '#d1d5db', fontSize: '12.5px' }}>{message}</div>
      <div style={{ marginTop: 6, color: accent, fontWeight: 600, fontSize: '12px', display: 'flex', alignItems: 'center', gap: 4 }}>
        {cta} <span style={{ fontSize: 13 }}>›</span>
      </div>

      {/* tail — points at the anchored button */}
      <div
        className="absolute"
        style={{
          // 'right': tail on the balloon's left edge, vertically centered.
          // 'up'/'down': tail pinned to the bottom/top edge at pos.tailLeft.
          ...(direction === 'right'
            ? { left: '-6px', top: `calc(50% - ${offsetY}px)`, transform: 'translateY(-50%) rotate(45deg)' }
            : {
              ...(direction === 'up' ? { bottom: '-6px' } : { top: '-6px' }),
              left: `${pos.tailLeft}px`,
              transform: 'rotate(45deg)',
            }),
          width: '12px',
          height: '12px',
          background: '#1f2937',
          borderRadius: '2px',
        }}
      />

      <style>{`
        @keyframes update-balloon-expand-up {
          0%   { opacity: 0; transform: translateY(6px) scale(0.7); }
          70%  { opacity: 1; transform: translateY(0) scale(1.04); }
          100% { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes update-balloon-expand-down {
          0%   { opacity: 0; transform: translateY(-6px) scale(0.7); }
          70%  { opacity: 1; transform: translateY(0) scale(1.04); }
          100% { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes update-balloon-expand-right {
          0%   { opacity: 0; transform: translate(-6px, -50%) scale(0.7); }
          70%  { opacity: 1; transform: translate(0, -50%) scale(1.04); }
          100% { opacity: 1; transform: translate(0, -50%) scale(1); }
        }
      `}</style>
    </div>,
    document.body,
  );
}

export default UpdateInfoBalloon;
