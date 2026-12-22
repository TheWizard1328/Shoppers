// OWNER REPORT (Dec 22 2026): "way too many toast notifications showing up at the
// top of the screen ... here is just an example of one that just keeps popping up
// whenever the app is doing something" (the screenshot showed "Reconciliation list
// updated" on the dashboard).
//
// Why it happened: background work - Square syncs, reconciles, catalog updates,
// watchers, offline flushes - calls toast() on EVERY pass. Sonner stacks each call
// as its own card, so a message repeated by a loop filled the screen faster than the
// cards could expire, and the same sentence kept re-appearing while the app worked.
//
// Fix: wrap sonner's toast methods ONCE, app-wide, with a per-message cooldown. An
// identical message inside the window is dropped (the first card is still on screen
// saying the same thing), while any different message always shows. Nothing about a
// toast's text, options, action buttons or dismissal changes - only exact repeats are
// collapsed. Errors use a shorter window so a genuine second failure is still seen.
//
// This is a single choke point on purpose: there are 360+ toast() call sites across
// the app, and rewiring them one by one would leave the next background loop free to
// flood the screen again.
import { toast } from 'sonner';

const COOLDOWN_MS = {
  success: 8000,
  info: 8000,
  warning: 8000,
  error: 4000,
};

const DEFAULT_COOLDOWN_MS = 8000;
const MAX_TRACKED = 250;

const lastShownAt = new Map();

const messageKey = (message) => {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    // toast({ title, description }) / toast(<JSX>) - key on whatever text we can read.
    if (typeof message.title === 'string') return message.title;
    if (typeof message.label === 'string') return message.label;
    if (typeof message.description === 'string') return message.description;
  }
  return '';
};

const prune = (now) => {
  if (lastShownAt.size <= MAX_TRACKED) return;
  for (const [key, at] of lastShownAt) {
    if (now - at > 60000) lastShownAt.delete(key);
  }
};

let installed = false;

export function installToastGuard() {
  if (installed) return;
  installed = true;
  ['success', 'error', 'info', 'warning'].forEach((method) => {
    const original = toast[method];
    if (typeof original !== 'function') return;
    const bound = original.bind(toast);
    toast[method] = function guardedToast(message, options) {
      // A caller that supplies its own id is deliberately UPDATING one card
      // (sonner replaces by id), so leave those calls alone.
      if (options && options.id) return bound(message, options);
      const text = messageKey(message);
      if (text) {
        const key = `${method}|${text}`;
        const now = Date.now();
        const last = lastShownAt.get(key) || 0;
        const cooldown = COOLDOWN_MS[method] ?? DEFAULT_COOLDOWN_MS;
        if (now - last < cooldown) return '';
        lastShownAt.set(key, now);
        prune(now);
      }
      return bound(message, options);
    };
  });
}

installToastGuard();

export default toast;
