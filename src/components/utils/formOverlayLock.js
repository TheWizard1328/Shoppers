/**
 * formOverlayLock — one tiny store that says "a blocking form owns the screen".
 *
 * OWNER REPORT (Dec 3 2026): after w14 the map-cycle FAB disappeared while the
 * Add To Route form was open, but did not come back when the form closed until
 * he expanded and closed a stop card. The context flag (isFormOverlayOpen) was
 * the only signal, so the FAB's hidden state depended entirely on a context
 * re-render landing on that component. This module makes the signal direct and
 * self-healing:
 *   - Layout and Dashboard push the authoritative flag in here,
 *   - the FAB subscribes with useSyncExternalStore (a real subscription, not a
 *     context re-render),
 *   - and isFormOverlayInDom() is a cheap DOM read of the overlays themselves,
 *     so a stale flag can never leave the button hidden.
 */
import { useSyncExternalStore } from 'react';

let blocked = false;
const subscribers = new Set();

const notify = () => { subscribers.forEach((fn) => { try { fn(); } catch (_) { /* ignore */ } }); };

export const setFormOverlayBlocked = (value) => {
  const next = value === true;
  if (next === blocked) return;
  blocked = next;
  notify();
};

export const getFormOverlayBlocked = () => blocked;

export const subscribeFormOverlayBlocked = (fn) => {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
};

/** Overlay elements the app actually paints: delivery form, patient form, any open modal dialog. */
export const FORM_OVERLAY_SELECTOR = '[data-delivery-form-overlay="true"], .patient-form-overlay, [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

/**
 * True only while one of those overlays is actually ON SCREEN. A dialog that is
 * still mounted but closed (display:none, zero box, or aria-hidden) must never
 * keep the FAB hidden, which is exactly the failure mode this guard exists for.
 */
export const isFormOverlayInDom = () => {
  if (typeof document === 'undefined') return false;
  try {
    const nodes = document.querySelectorAll(FORM_OVERLAY_SELECTOR);
    for (const node of nodes) {
      if (!node || node.getAttribute('aria-hidden') === 'true') continue;
      const rect = node.getBoundingClientRect();
      if (rect.width > 1 && rect.height > 1) return true;
    }
    return false;
  } catch (_) {
    return false;
  }
};

export const useFormOverlayBlocked = () => useSyncExternalStore(
  subscribeFormOverlayBlocked,
  getFormOverlayBlocked,
  () => false
);
