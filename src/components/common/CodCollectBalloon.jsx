import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { loadPatientPaymentProfile } from '../utils/codPaymentHistory';

// w75: 236 was too narrow — the no-history line wrapped to two rows.
const BALLOON_WIDTH = 272;
// Owner requests Dec 7 2026: the balloon kept covering the address line on the
// card under it, first at 10 px, then 26 px, then 52 px, so the stand-off is 72 px
// now and the tail spans the whole of it, still landing a few px above the Square
// button. If the address ever sits lower than this, raise GAP again: the tail
// follows automatically.
const GAP = 72;
const TAIL_W = 7;          // half-width of the tail triangle
const TAIL_H = GAP - 4;    // tip stops 4 px above the button
// Cold-load placement guards (owner report Dec 14 2026). The stop card exists in
// the DOM before the carousel has centred it, so an early measure put the balloon
// at the bottom edge of the screen with nothing to point at. The anchor now has to
// be fully on screen, hold still for SETTLE_MS, and the balloon never runs off the
// top of the viewport.
const MIN_TOP = 96;
const SETTLE_MS = 140;
const RETRY_MS = 220;
const MAX_ATTEMPTS = 90;

/**
 * CodCollectBalloon — the info balloon that pops out of the Square COD button
 * the moment the driver arrives at a COD stop (owner request Dec 4 2026).
 *
 * Same visual language as UpdateInfoBalloon (dark #1f2937 card, small tail
 * pointing at the anchored button, scale+fade expansion out of the tail), so it
 * reads as the same family of prompt the drivers already know.
 *
 * It shows:
 *   1. the amount owing on this stop,
 *   2. how this patient usually pays, most frequent first, as ONE multicolored
 *      bar: each method owns a segment, and that method's percentage and payment
 *      count sit directly above its own colour (owner request Dec 7 2026).
 *
 * It is informational only: it never launches Square and never blocks the
 * button underneath. It stays up until the driver taps the balloon or taps
 * anywhere else on the screen (owner Dec 7 2026 replaced the old 45s auto-hide,
 * which could vanish while he was still reading it) and does not come back for
 * the same stop (session-scoped, keyed on the delivery and its date), so a
 * driver parked at a stop is not nagged.
 *
 * Two reliability rules (w74, owner report "not popping up reliably or it's
 * popping up and disappearing too soon"):
 *   1. LATCHED. Once shown for a stop it stays until dismissed, auto-hidden, or
 *      the COD is fully collected. It never disappears because live GPS drifted
 *      past the 100 m arrival radius.
 *   2. RETRIED. If the anchored button cannot be measured yet (card still
 *      expanding, layout not settled) it keeps retrying for up to 10s instead of
 *      silently giving up on the stop.
 *
 * Added in w69, hardened in w74 (latch, retry, 45s).
 * Rendering uses createPortal to document.body above the stop cards' stacking
 * context (cards are 10070/10090 inside a z-[700] wrapper), the same way the
 * update balloon does, so no card can cover it.
 */
/**
 * DARK-MODE LEGIBILITY (owner report Dec 17 2026 18:20: "some of the texts on the
 * info balloon for the cod upon arrival to the delivery is hard to read in dark
 * mode can we make the gray fonts White in dark mode").
 * The balloon panel is a fixed #1f2937 slab in every theme, so the old gray-500
 * hints (#6b7280) and gray-400 brackets (#9ca3af) sat at roughly 3:1 on it and
 * read as smudges. Dark mode now paints that secondary text pure white; light
 * mode uses near-white so the same slab stays readable there too.
 */
const isDarkThemeNow = () => {
  try {
    const cl = document.documentElement.classList;
    return cl.contains('dark') || cl.contains('dark-theme');
  } catch (_) { return false; }
};

export default function CodCollectBalloon({
  active = false,
  anchorRef = null,
  deliveryId = null,
  deliveryDate = null,
  patientId = null,
  amountOwing = 0,
  patientName = '',
  patientPhone = '',
  showDelayMs = 700,
}) {
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState(null);
  const [profile, setProfile] = useState(null);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const shownForRef = useRef(null);

  const dismissKey = deliveryId ? `rx_cod_balloon_seen:${deliveryId}:${deliveryDate || ''}` : null;

  const alreadySeen = useCallback(() => {
    if (!dismissKey) return false;
    try { return sessionStorage.getItem(dismissKey) === '1'; } catch { return false; }
  }, [dismissKey]);

  const markSeen = useCallback(() => {
    if (!dismissKey) return;
    try { sessionStorage.setItem(dismissKey, '1'); } catch { /* private mode */ }
  }, [dismissKey]);

  // Place the balloon above the anchor button, tail pointing down at it.
  const measure = useCallback(() => {
    const el = anchorRef?.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const viewportW = window.innerWidth || document.documentElement.clientWidth;
    const viewportH = window.innerHeight || document.documentElement.clientHeight;
    // The anchor has to be on screen before it counts as a target. On a cold load
    // the card is still below the fold while the carousel centres it, and pinning
    // to that rect is what dropped the tail at the bottom of the app with no Square
    // button under it. Judge by the button's CENTRE rather than requiring full
    // containment: a tall card can sit a few pixels past an edge once it is
    // centred, but a card still below the fold has its centre off screen.
    const anchorY = rect.top + rect.height / 2;
    if (anchorY < 40 || anchorY > viewportH - 40) return null;
    // Centre the balloon on the button, then keep it fully on screen.
    const anchorCenter = rect.left + rect.width / 2;
    let left = anchorCenter - BALLOON_WIDTH / 2;
    left = Math.max(8, Math.min(left, viewportW - BALLOON_WIDTH - 8));
    const tailLeft = Math.max(10, Math.min(anchorCenter - left - TAIL_W, BALLOON_WIDTH - TAIL_W * 2 - 10));
    // Above the button, but never off the top of the screen.
    const top = Math.max(MIN_TOP, rect.top - GAP);
    return { left, top, tailLeft, bottom: rect.bottom };
  }, [anchorRef]);

  // Reset ONLY when the stop changes. Hiding on `active` going false was the
  // flicker: `active` includes the live 100 m GPS check, so one drifting fix made
  // the balloon flash and vanish, and `alreadySeen()` then kept it away forever.
  useEffect(() => {
    shownForRef.current = null;
    setVisible(false);
    setPos(null);
  }, [deliveryId, deliveryDate]);

  // A card that only finishes centring after the retry budget is spent still gets
  // its balloon: any scroll or resize while the balloon is still pending restarts
  // the placement attempt (throttled, so a scroll fling cannot spin the loop).
  const [retryNonce, setRetryNonce] = useState(0);
  const rearmAtRef = useRef(0);
  useEffect(() => {
    if (!active || visible) return undefined;
    const rearm = () => {
      const now = Date.now();
      if (now - rearmAtRef.current < 400) return;
      rearmAtRef.current = now;
      setRetryNonce((n) => n + 1);
    };
    window.addEventListener('scroll', rearm, true);
    window.addEventListener('resize', rearm);
    return () => {
      window.removeEventListener('scroll', rearm, true);
      window.removeEventListener('resize', rearm);
    };
  }, [active, visible]);

  // Show lifecycle, latched per stop and retried until it can place itself.
  useEffect(() => {
    if (!active || !deliveryId) return undefined;
    if (shownForRef.current === deliveryId) return undefined;
    if (alreadySeen()) { shownForRef.current = deliveryId; return undefined; }

    let cancelled = false;
    let attempts = 0;
    let timer = null;

    const attempt = () => {
      if (cancelled) return;
      const first = measure();
      if (!first) {
        // The button is not measurable yet (or not on screen yet); try again rather
        // than skipping the stop.
        attempts += 1;
        if (attempts < MAX_ATTEMPTS) timer = setTimeout(attempt, RETRY_MS);
        return;
      }
      // Require the anchor to hold still. A card that is still sliding into place,
      // or a page still laying out, measures differently a moment later, and
      // pinning to that early rect is the "rendered before the card centred"
      // flicker the owner reported.
      timer = setTimeout(() => {
        if (cancelled) return;
        const second = measure();
        if (second && Math.abs(second.top - first.top) <= 2 && Math.abs(second.left - first.left) <= 2) {
          setPos(second);
          setVisible(true);
          shownForRef.current = deliveryId;
          markSeen();
          return;
        }
        attempts += 1;
        if (attempts < MAX_ATTEMPTS) timer = setTimeout(attempt, RETRY_MS);
      }, SETTLE_MS);
    };

    timer = setTimeout(attempt, showDelayMs);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, deliveryId, deliveryDate, showDelayMs, measure, alreadySeen, markSeen, retryNonce]);

  // Nothing left to collect: retire it even while it is on screen.
  useEffect(() => {
    if (!visible) return;
    if (Number(amountOwing) > 0) return;
    setVisible(false);
    setPos(null);
  }, [visible, amountOwing]);

  // Load the patient's habit the first time this stop's balloon is needed.
  useEffect(() => {
    if (!active || !patientId) return undefined;
    let cancelled = false;
    setProfileLoaded(false);
    // Name and phone are passed so a patient who moved (a second record with the
    // same name, or the same name and phone) still contributes their history.
    loadPatientPaymentProfile(patientId, { patientName, patientPhone })
      .then((result) => { if (!cancelled) { setProfile(result); setProfileLoaded(true); } })
      .catch(() => { if (!cancelled) setProfileLoaded(true); });
    return () => { cancelled = true; };
  }, [active, patientId, patientName, patientPhone]);

  // Dismiss on the driver's next tap, anywhere (owner Dec 7 2026). No timer: the
  // balloon now stays until it is tapped, so a driver reading the payment habit
  // at the door never loses it. Capture phase, because the stop card and the
  // Square button both stop propagation on their own taps.
  useEffect(() => {
    if (!visible) return undefined;
    const dismiss = () => { setVisible(false); setPos(null); };
    const onKey = (event) => { if (event.key === 'Escape') dismiss(); };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('touchstart', dismiss, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('touchstart', dismiss, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [visible]);

  // Keep the tail pinned just above the Square button: through a rotate, a
  // keyboard-driven resize, or the card scrolling under it. The balloon is
  // fixed-position, so without the capture-phase scroll listener the anchor
  // moved and the tail drifted off the button (owner report Dec 7 2026).
  useEffect(() => {
    if (!visible) return undefined;
    const onReflow = () => {
      const placement = measure();
      if (placement) setPos(placement);
      else { setVisible(false); setPos(null); }
    };
    window.addEventListener('resize', onReflow);
    window.addEventListener('orientationchange', onReflow);
    // capture: true catches scrolls inside the card list, not just the window.
    window.addEventListener('scroll', onReflow, true);
    return () => {
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('orientationchange', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [visible, measure]);

  if (!visible || !pos) return null;

  // Secondary text on the always-dark panel: white in dark mode (owner request).
  const secondaryText = isDarkThemeNow() ? '#ffffff' : '#e5e7eb';

  const amount = Number(amountOwing) || 0;
  const amountText = `$${amount.toFixed(2)}`;

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      onClick={(e) => { e.stopPropagation(); setVisible(false); setPos(null); }}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      className="cod-collect-balloon fixed cursor-pointer select-none"
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        transform: 'translateY(-100%)',
        width: `${BALLOON_WIDTH}px`,
        // BALLOON_WIDTH is the balloon's real on-screen width. Without border-box
        // the 24px of horizontal padding sat OUTSIDE it (260px rendered from a
        // 236px constant), so the placement clamp under-estimated and a widened
        // balloon could hang off a 360px screen.
        boxSizing: 'border-box',
        // Above the patient portal message balloons (z 2147482000) and the
        // update balloon (2147483000) is deliberately above both, so this one
        // sits just under it and still clears every stop card and dialog.
        zIndex: 2147482900,
        background: '#1f2937',
        color: '#fff',
        borderRadius: '10px',
        padding: '10px 12px 11px',
        boxShadow: '0 6px 20px rgba(0,0,0,0.28)',
        fontSize: '13px',
        lineHeight: 1.35,
        transformOrigin: 'center bottom',
        animation: 'cod-balloon-expand 0.42s cubic-bezier(0.16, 1, 0.3, 1) both',
      }}
    >
      {/* One top row (owner Dec 7 2026: "the patient's name and the amount of the
          COD are all in the top row"). Order swapped and restyled Dec 8 2026:
          "swap the order of the cod amount to collect and the patient's name ... 
          increase the font size of the patient's name and bold it and put the cod
          amount to collect right justified ... say it's COD: $[AMOUNT]".
          The name now leads, larger and bolder, and still truncates rather than
          wrapping so the balloon never grows a second header line. */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
        <span style={{ color: '#34d399', fontSize: 14 }}>💳</span>
        {patientName ? (
          <span style={{ color: '#f3f4f6', fontWeight: 700, fontSize: 15, flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {patientName}
          </span>
        ) : <span style={{ flex: '1 1 auto' }} />}
        {/* Right justified, and labelled so the number is unambiguous on its own. */}
        <span style={{ fontWeight: 600, whiteSpace: 'nowrap', marginLeft: 'auto', color: '#f3f4f6', fontSize: 13.5 }}>
          COD: {amountText}
        </span>
      </div>

      {profile && profile.rows.length > 0 ? (
        <div style={{ borderTop: '1px solid rgba(255,255,255,0.14)', paddingTop: 7 }}>
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            {profile.rows.map((row, index) => {
              const isTop = index === 0;
              const isLast = index === profile.rows.length - 1;
              const accent = row.key === 'cash' ? '#34d399' : row.key === 'card' ? '#60a5fa' : '#a78bfa';
              const narrow = row.share < 30;
              return (
                <div key={row.key} style={{ flex: `${Math.max(1, row.share)} 1 0%`, minWidth: 0 }}>
                  {/* Count sits in brackets beside the percentage, no words (owner
                      Dec 7 2026), so the old "N payments" line disappears and the
                      balloon gets shorter. */}
                  <div style={{ textAlign: 'center', whiteSpace: 'nowrap', fontSize: narrow ? 10 : 11.5, lineHeight: 1.25, marginBottom: 4, overflow: 'visible' }}>
                    <span style={{ color: accent, fontWeight: isTop ? 700 : 600 }}>{row.label}</span>
                    <span style={{ color: isTop ? '#f3f4f6' : '#d1d5db', fontWeight: isTop ? 700 : 600 }}> {row.share}%</span>
                    <span style={{ color: secondaryText, fontWeight: 500 }}> ({row.count})</span>
                  </div>
                  <div
                    style={{
                      height: 8,
                      background: accent,
                      borderRadius: `${index === 0 ? 4 : 0}px ${isLast ? 4 : 0}px ${isLast ? 4 : 0}px ${index === 0 ? 4 : 0}px`,
                    }}
                  />
                  {/* nowrap on purpose (owner Dec 7 2026): a narrow segment, e.g. a
                      20% Card share, must still print "debit or credit" on ONE line
                      even though it overflows its own colour's width. */}
                  <div style={{ textAlign: 'center', whiteSpace: 'nowrap', fontSize: 9.5, lineHeight: 1.2, color: secondaryText, marginTop: 3, overflow: 'visible' }}>
                    {row.hint}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : profileLoaded ? (
        <div style={{ color: secondaryText, fontSize: '11.5px', borderTop: '1px solid rgba(255,255,255,0.14)', paddingTop: 6 }}>
          No past COD payments on record.
        </div>
      ) : (
        <div style={{ color: secondaryText, fontSize: '11.5px', borderTop: '1px solid rgba(255,255,255,0.14)', paddingTop: 6 }}>
          Checking how they usually pay…
        </div>
      )}

      <div style={{ marginTop: 7, color: secondaryText, fontSize: '10.5px' }}>
        {profile && profile.total > 0
          ? `Based on ${profile.total} past ${profile.total === 1 ? 'payment' : 'payments'}`
          : 'Tap to dismiss'}
      </div>

      {/* tail — spans the stand-off and points down at the Square button, so the
          body can sit high enough to clear the address line below it */}
      <div
        className="absolute"
        style={{
          bottom: `${-TAIL_H}px`,
          left: `${pos.tailLeft}px`,
          width: 0,
          height: 0,
          borderLeft: `${TAIL_W}px solid transparent`,
          borderRight: `${TAIL_W}px solid transparent`,
          borderTop: `${TAIL_H}px solid #1f2937`,
        }}
      />

      <style>{`
        @keyframes cod-balloon-expand {
          0%   { opacity: 0; transform: translateY(calc(-100% + 6px)) scale(0.7); }
          70%  { opacity: 1; transform: translateY(-100%) scale(1.04); }
          100% { opacity: 1; transform: translateY(-100%) scale(1); }
        }
      `}</style>
    </div>,
    document.body,
  );
}
