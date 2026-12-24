/**
 * planContiguousStopOrder — ONE numbering pass for a whole route.
 *
 * OWNER RULE (Dec 24 2026): "It's supposed to renumber all the stops as soon as
 * the optimization is completed and before the polylines are generated so that
 * everything is in their order with the right stop order numbers."
 *
 * OWNER REPORT (Dec 24 2026, the Hamptons 12-delivery accept): "my stop order
 * numbers went from one skipped two then three four and onward. Then it skips
 * 12, and 13. Then jumped from 14 to 20."
 *
 * The live route showed exactly what he was looking at: his accepted stops read
 * 1, 3-11, 14, 21, 23 while the PENDING Vsa and 3Nk stops held 2, 12, 13,
 * 15-19 and 22. Stops he had not collected yet were numbered inside his live
 * block, so his own sequence had holes in it. StopOrderManager already numbers
 * active stops first and pending stops after (owner rule Dec 23 2026), but the
 * optimizer's anchor stamped the engine's window-driven order straight back
 * over it.
 *
 * The plan is always: every stop that is actually on the route, in final order,
 * numbered 1..N with no holes, and every pending stop after them.
 */
export function planContiguousStopOrder({ lastFinished = 0, orderedIds = [] } = {}) {
  const finished = Math.floor(Number(lastFinished) || 0);
  const start = Math.max(0, finished) + 1;
  const seen = new Set();
  const plan = [];
  for (const rawId of orderedIds || []) {
    if (rawId === null || rawId === undefined) continue;
    const id = String(rawId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    plan.push({ id, target: start + plan.length });
  }
  return plan;
}

/** True when the numbers cover 1..N (or finished+1..N) with no holes and no repeats. */
export function isContiguousStopOrder(numbers = []) {
  const nums = (numbers || []).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (nums.length === 0) return true;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] !== nums[i - 1] + 1) return false;
  }
  return true;
}
