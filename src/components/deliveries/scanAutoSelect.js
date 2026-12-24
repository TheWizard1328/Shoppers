/**
 * Which scanned-label match, if any, should be picked without asking.
 *
 * OWNER REPORT (Dec 24 2026): "when matching the cameras label scanner to the
 * in-app addresses and St is the same as Street it's finding a match but it's
 * only a 98% and there's no way for me to select that 98% option it always wants
 * me to create a new one."
 *
 * What was really happening: the saved record scored 98 and a second record
 * that shares only the phone and the address (a different person, Jacques
 * Romulus) scored 63. The overlay only auto-selected when the list held EXACTLY
 * ONE match, so a clear 98 beside a 63 fell through to a list headed "2 potential
 * matches" with the wrong person beside the right one, and the only prominent
 * button was Create New Patient. ("St" against "Street" was never the problem:
 * normalizeAddress drops both, and the 98 shows the address agreed.)
 *
 * A match is picked automatically when it is both CONFIDENT (at or above the
 * confidence threshold) and CLEARLY AHEAD (a real gap over the runner-up). A
 * tight race, such as two records at 92 and 88, still goes to the list so the
 * driver chooses; that is the case the list exists for.
 *
 * Pure on purpose: no React, so the rule can be tested directly.
 *
 * @param {Array<{matchScore:number}>} matches  exact matches first, then partial
 * @param {{threshold?:number, minGap?:number}} [opts]
 * @returns {object|null} the match to select, or null to show the list
 */
export const DEFAULT_CONFIDENCE_THRESHOLD = 80;
export const DEFAULT_MIN_GAP = 15;

export function pickAutoSelectMatch(matches, { threshold = DEFAULT_CONFIDENCE_THRESHOLD, minGap = DEFAULT_MIN_GAP } = {}) {
  const list = (Array.isArray(matches) ? matches : [])
    .filter((m) => m && m.patient)
    .map((m) => ({ m, score: Number(m.matchScore ?? m.score ?? 0) }))
    .sort((a, b) => b.score - a.score);
  if (list.length === 0) return null;
  const [best, runnerUp] = list;
  if (best.score < threshold) return null;
  if (!runnerUp) return best.m;
  // Two records at 100 (same patient, two addresses) is a genuine tie, never a win.
  return best.score - runnerUp.score >= minGap ? best.m : null;
}
