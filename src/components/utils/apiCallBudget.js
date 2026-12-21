// ─── PER-OPTIMIZE API CALL BUDGET (owner spec Dec 21 2026) ───────────────────
// "a route with no cycling markers should only have one Google and one here API
// call with a cycling loop it should be two and two"
//
// One optimize used to be able to spend six HERE findsequence2 calls (the sway
// ladder plus three retries) and two Google Directions calls (the engine's own
// chain plus a forced repolyline repair on every Start). This counter exists so
// the budget is measurable from the device log instead of assumed: reset at the
// top of performRouteOptimization, bumped at every real network call, and
// reported once as [ApiBudget] when the polyline step finishes.
const _budget = { source: null, here: 0, google: 0, startedAt: 0 };

export const resetApiBudget = (source = null) => {
  _budget.source = source || null;
  _budget.here = 0;
  _budget.google = 0;
  _budget.startedAt = Date.now();
};

export const bumpApiCall = (kind, n = 1) => {
  if (kind === 'here') _budget.here += n;
  else if (kind === 'google') _budget.google += n;
};

export const getApiBudget = () => ({ ..._budget });
