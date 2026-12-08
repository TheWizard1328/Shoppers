import { useEffect, useRef, useState } from 'react';

/**
 * useKeyboardOpen - is the soft keyboard up right now?
 *
 * WHY (owner report Dec 8 2026): "all the forms that overlay on top of the main area
 * of the app seem to reduce in size by the exact height of the bottom nav bar on
 * mobile devices as soon as the keyboard opens ... they seem to reduce in height not
 * just by the height of the keyboard but by the extra height of either the navigation
 * bar of the phone or the app's bottom navbar."
 *
 * THE CAUSE: these overlays are `fixed inset-0` and hold a constant
 * padding-bottom: var(--app-inset-bottom) (the phone's navigation bar / home
 * indicator reserve). The APK runs with setDecorFitsSystemWindows(true) and its inset
 * listener never looks at the keyboard, so Android shrinks the WINDOW by the keyboard
 * height while that padding stays put. The keyboard covers the bottom of the screen,
 * so the nav-bar padding underneath it is pure dead space: the form loses the
 * keyboard height PLUS one nav bar. Dropping the padding to 0 while the keyboard is
 * up gives that band back.
 *
 * HOW IT DETECTS: the OS's own resize of the window. adjustResize shrinks
 * window.innerHeight and visualViewport.height together, so the tallest height ever
 * seen is the true no-keyboard baseline and anything more than 15% below it is the
 * keyboard. Because it is driven by the OS resize, closing the keyboard by ANY method
 * (done key, back button, tap away) restores the height and fires resize, so the flag
 * can never get stuck the way a focus-only check does. A focusin on a text field is
 * used only to flip it on immediately, which saves a frame of jitter.
 *
 * Native picker inputs (time/date/etc.) open an OS dialog that never resizes the
 * viewport, so they are excluded from the focus signal.
 */

const KEYBOARD_DROP_RATIO = 0.15;
const NATIVE_PICKER_TYPES = new Set(['time', 'date', 'datetime-local', 'month', 'week']);

const isNativePickerInput = (el) =>
  !!el && el.tagName === 'INPUT' && NATIVE_PICKER_TYPES.has(String(el.type || '').toLowerCase());

export default function useKeyboardOpen(enabled = true) {
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const windowBaselineRef = useRef(typeof window !== 'undefined' ? window.innerHeight : 0);
  const vvBaselineRef = useRef(0);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;

    const readWindow = () => {
      const current = window.innerHeight;
      const baseline = windowBaselineRef.current;
      if (current > baseline) {
        windowBaselineRef.current = current;
        setKeyboardOpen(false);
        return;
      }
      setKeyboardOpen(baseline > 0 && (baseline - current) / baseline > KEYBOARD_DROP_RATIO);
    };

    const readVisualViewport = () => {
      const vv = window.visualViewport;
      if (!vv) return;
      if (vvBaselineRef.current === 0 || vv.height > vvBaselineRef.current) {
        vvBaselineRef.current = vv.height;
        setKeyboardOpen(false);
        return;
      }
      setKeyboardOpen((vvBaselineRef.current - vv.height) / vvBaselineRef.current > KEYBOARD_DROP_RATIO);
    };

    const onFocusIn = (e) => {
      if (isNativePickerInput(e.target)) return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') setKeyboardOpen(true);
    };

    const onFocusOut = () => {
      // Focus may be moving straight to the next field (keyboard stays up), so confirm
      // against the real viewport instead of trusting the blur alone.
      setTimeout(() => {
        const active = document.activeElement;
        const tag = active?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        const vv = window.visualViewport;
        if (vv && vvBaselineRef.current > 0) {
          const drop = (vvBaselineRef.current - vv.height) / vvBaselineRef.current;
          if (drop <= KEYBOARD_DROP_RATIO) setKeyboardOpen(false);
          return;
        }
        setKeyboardOpen(false);
      }, 150);
    };

    readWindow();
    if (window.visualViewport) {
      readVisualViewport();
      window.visualViewport.addEventListener('resize', readVisualViewport);
    }
    window.addEventListener('resize', readWindow);
    window.addEventListener('orientationchange', readWindow);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      window.removeEventListener('resize', readWindow);
      window.removeEventListener('orientationchange', readWindow);
      window.visualViewport?.removeEventListener('resize', readVisualViewport);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [enabled]);

  return keyboardOpen;
}
