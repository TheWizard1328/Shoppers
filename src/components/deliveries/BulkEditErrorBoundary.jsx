import React from 'react';
import { remoteLogger } from '@/components/utils/remoteLogger';

/**
 * BulkEditErrorBoundary — scoped crash guard for the Bulk Edit stops panel.
 *
 * OWNER REPORT (Nov 24 2026): Erin's iPhone hit the app-wide error boundary while the
 * dashboard Bulk Edit panel was rendering, which blanked the whole Dashboard for her
 * (BulkEditStopsPanel chunk, component stack through DashboardBulkEditControls). The
 * logged error arrived as an EMPTY object, so nothing identifiable reached the logs.
 *
 * Two jobs:
 *   1. Contain the failure to the panel. A bad selection must never take the dashboard
 *      down; the user gets a short retry line instead.
 *   2. Log the error's real shape (name, message, stack, typeof, own keys) so the next
 *      occurrence is identifiable instead of printing "{}".
 *
 * Reset on `resetKey` (the panel's open state + selection) so a recovered panel works
 * again without a full page reload.
 */
export default class BulkEditErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false, detail: '' };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, errorInfo) {
    // CONTAINMENT FIX (owner report Dec 5 2026 — Sharuk, move to tomorrow):
    // this handler used to run describe()/logging OUTSIDE any try/catch and the
    // reset in componentDidUpdate re-rendered the crashing children on every
    // selection change. A panel crash could therefore escalate past this guard
    // into the app-wide boundary ("Something went wrong" + Clear Cache/Restart),
    // and the restart dropped the driver's chosen city. Nothing in here may
    // throw, and the panel is only re-tried a bounded number of times.
    this._crashCount = (this._crashCount || 0) + 1;
    let detail = 'unserialisable error';
    try {
      const describe = (value) => {
        if (value === null) return 'null';
        if (value === undefined) return 'undefined';
        if (typeof value !== 'object') return `${typeof value}: ${String(value)}`;
        let keys = [];
        try { keys = Object.keys(value); } catch (_) { keys = ['<unreadable>']; }
        return `object keys=[${keys.join(',')}] name=${value.name || ''} message=${value.message || ''}`;
      };
      detail = describe(error);
    } catch (_) { /* keep the fallback detail */ }
    this._lastDetail = detail;
    try {
      const stack = String((error && error.stack) || '').slice(0, 1200);
      const compStack = String((errorInfo && errorInfo.componentStack) || '').slice(0, 900);
      const msg = `❌ BULK EDIT PANEL CRASH #${this._crashCount} ${detail} stack=${stack} componentStack=${compStack}`;
      try { remoteLogger.error(msg); } catch (_) { /* logging must never throw */ }
      try { console.error('[BulkEditErrorBoundary]', msg); } catch (_) { /* ignore */ }
      try {
        localStorage.setItem('rxdeliver_last_bulk_edit_error', JSON.stringify({
          detail, stack, compStack, timestamp: new Date().toISOString(),
        }));
      } catch (_) { /* ignore */ }
    } catch (_) { /* the panel stays contained no matter what */ }
    try { this.setState({ detail }); } catch (_) { /* ignore */ }
  }

  componentDidUpdate(prevProps) {
    if (!this.state.failed) return;
    if (prevProps.resetKey === this.props.resetKey) return;
    // Re-try the panel at most twice. After that the same crash would only
    // loop (and each loop is a chance to escalate), so stay on the retry line
    // until the user taps Try again.
    if ((this._crashCount || 0) >= 3) return;
    try { this.setState({ failed: false, detail: '' }); } catch (_) { /* ignore */ }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="fixed inset-0 z-[10050] flex items-center justify-center bg-black/40 p-4">
        <div className="w-full max-w-sm rounded-xl bg-white dark:bg-slate-900 p-4 shadow-xl">
          <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">Bulk Edit hit a snag</p>
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">
            Nothing was saved. Close this and try again with fewer stops selected.
          </p>
          <button
            type="button"
            onClick={() => this.setState({ failed: false, detail: '' })}
            className="mt-3 h-9 w-full rounded-lg bg-slate-900 text-sm font-medium text-white dark:bg-slate-100 dark:text-slate-900"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }
}
