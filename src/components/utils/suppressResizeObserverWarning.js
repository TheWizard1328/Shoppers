// ── ResizeObserver loop guard ───────────────────────────────────────────────
// "ResizeObserver loop completed with undelivered notifications" is a benign
// browser notice: it fires when a ResizeObserver callback changes layout and
// that change generates ANOTHER notification in the SAME frame. Chrome treats
// it as non-fatal, but it surfaces as a scary error in the app / preview and
// pollutes the error logs.
//
// The app has ~30 resize observers and several of them (payroll dividers,
// dashboard stop-card heights, the layout's header/nav measurement) write
// measured sizes straight back into layout — so the same-frame chain happens
// routinely.
//
// ROOT-CAUSE FIX: every observer callback is now delivered on the NEXT
// animation frame instead of inside the layout pass. The notification is
// therefore always delivered before the browser checks for leftovers, and a
// follow-up notification simply lands on the following frame. Measurements
// still happen after layout, so observed sizes stay accurate.
const NativeResizeObserver = typeof window !== 'undefined' ? window.ResizeObserver : undefined;

if (NativeResizeObserver) {
  class DeferredResizeObserver extends NativeResizeObserver {
    constructor(callback) {
      let frame = null;
      let pendingEntries = null;
      let pendingObserver = null;
      let disconnected = false;

      const release = () => {
        disconnected = true;
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
        pendingEntries = null;
        pendingObserver = null;
      };

      super((entries, observer) => {
        if (disconnected) return;
        // Keep only the newest batch — a later notification supersedes it.
        pendingEntries = entries;
        pendingObserver = observer;
        if (frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          const batch = pendingEntries;
          const owner = pendingObserver;
          pendingEntries = null;
          pendingObserver = null;
          if (!disconnected && batch && batch.length) callback(batch, owner);
        });
      });

      this._release = release;
    }

    disconnect() {
      // Drop a batch still waiting for its frame so an unmounted component
      // never receives a callback.
      if (this._release) this._release();
      return super.disconnect();
    }
  }

  try {
    window.ResizeObserver = DeferredResizeObserver;
  } catch (_) { /* non-writable in some hosts — the listeners below still cover it */ }
}

// Belt and braces: swallow the message if any observer still manages to raise
// it (older browsers, or an observer created before this module evaluated).
const RO_MESSAGES = [
  'ResizeObserver loop completed with undelivered notifications',
  'ResizeObserver loop limit exceeded',
];
const isResizeObserverMessage = (value) => {
  const msg = String(value || '');
  return RO_MESSAGES.some((needle) => msg.indexOf(needle) !== -1);
};

window.addEventListener('error', (event) => {
  if (isResizeObserverMessage(event?.message)) {
    event.stopImmediatePropagation();
    event.preventDefault();
  }
}, { capture: true });

window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason;
  if (isResizeObserverMessage(reason?.message || reason)) {
    event.stopImmediatePropagation();
    event.preventDefault();
  }
}, { capture: true });

// window.onerror assigned by a host/overlay is a plain property handler, so the
// listeners above cannot always stop it. Wrap it so the benign notice never
// reaches it.
const previousOnError = window.onerror;
window.onerror = function (message, ...rest) {
  if (isResizeObserverMessage(message)) return true;
  if (typeof previousOnError === 'function') return previousOnError.call(window, message, ...rest);
  return false;
};

export {};