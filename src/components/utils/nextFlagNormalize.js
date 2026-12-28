// ── Exactly one next-delivery flag (owner report Dec 28 2026) ────────────────
// "When I created the return and it cleared the next delivery flag then
// re-optimize the route it's still not restarting the next delivery flag on the
// correct stop — sometimes there's two stops with the next delivery flag which
// is creating a really inconsistent optimization before the polylines are
// generated, and thus the polylines aren't generating properly after the return
// is created."
//
// The flagged stop is not just a badge. The shared ordering pipeline PINS it
// (pin-next-stop) and the polyline chain treats it as the current leg, so TWO
// flags anchor two legs off one origin and the drawn chain comes out wrong. And
// a live route with NO flag has no anchor at all, which is why a re-optimize
// after a return appeared to do nothing.
//
// So this normalizes the route to exactly one non-terminal next stop:
//   • more than one true  -> keep the EARLIEST open stop in the new order
//   • none at all         -> elect that same earliest open stop
// The winner is written as an explicit true and every loser an explicit false,
// so the DB, the other devices and the polyline pass all agree.
//
// Deliberate exemptions (never second-guessed):
//   • clearNextDeliveryLock — Return/Retry/ISD/ISP "contest mode" sweeps the
//     flags first and owns its own election afterwards.
//   • on_break / off_duty — a break and the end of a shift deliberately hold an
//     empty flag (owner rule, w701).

export const DEFAULT_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'];

const orderOf = (d) => {
  const n = Number(d?.stop_order);
  return Number.isFinite(n) ? n : 0;
};

const isTerminal = (d, terminalStatuses) =>
  terminalStatuses.includes(String(d?.status || '').toLowerCase());

/**
 * @returns {{deliveries: Array, keptId: string|null, cleared: number, elected: boolean, changed: boolean}}
 *   `deliveries` is a NEW array with the normalized flags (safe to feed the
 *   polyline chain); `changed` says whether anything was actually different.
 */
export function normalizeNextFlagExclusive({
  deliveries = [],
  writeBatch = [],
  terminalStatuses = DEFAULT_TERMINAL_STATUSES,
  clearNextDeliveryLock = false,
  electWhenEmpty = true,
} = {}) {
  const list = Array.isArray(deliveries) ? deliveries : [];
  const batch = Array.isArray(writeBatch) ? writeBatch : [];
  const out = { deliveries: list, keptId: null, cleared: 0, elected: false, changed: false };
  if (clearNextDeliveryLock || list.length === 0) return out;

  // Effective end state: the batch value where it writes one, else the stop's
  // current value. A duplicate can live inside the batch, or one flag can sit on
  // a stop the batch never touches, so both have to be counted together.
  const effective = new Map();
  for (const d of list) {
    if (!d?.id) continue;
    effective.set(String(d.id), {
      stop: d,
      isNext: d.isNextDelivery === true,
      order: orderOf(d),
      terminal: isTerminal(d, terminalStatuses),
    });
  }
  for (const w of batch) {
    const e = effective.get(String(w?.id));
    if (!e) continue;
    if (w?.data && Object.prototype.hasOwnProperty.call(w.data, 'isNextDelivery')) {
      e.isNext = w.data.isNextDelivery === true;
    }
    if (w?.data?.stop_order != null) {
      const n = Number(w.data.stop_order);
      if (Number.isFinite(n)) e.order = n;
    }
  }

  const open = [...effective.entries()]
    .filter(([, e]) => !e.terminal)
    .sort((a, b) => a[1].order - b[1].order);
  const trues = open.filter(([, e]) => e.isNext);

  if (trues.length === 1) {
    out.keptId = trues[0][0];
    return out;
  }
  if (trues.length === 0 && (!electWhenEmpty || open.length === 0)) return out;

  const winnerId = trues.length > 0 ? trues[0][0] : open[0][0];
  if (!winnerId) return out;
  const loserIds = trues.filter(([id]) => id !== winnerId).map(([id]) => id);

  const writeFlag = (id, value) => {
    const entry = batch.find((w) => String(w?.id) === String(id));
    if (entry) entry.data = { ...(entry.data || {}), isNextDelivery: value };
    else batch.push({ id, data: { isNextDelivery: value } });
  };
  writeFlag(winnerId, true);
  for (const id of loserIds) writeFlag(id, false);

  out.deliveries = list.map((d) => {
    if (!d?.id) return d;
    const id = String(d.id);
    const shouldBe = id === winnerId;
    if ((d.isNextDelivery === true) === shouldBe) return d;
    return { ...d, isNextDelivery: shouldBe };
  });
  out.keptId = winnerId;
  out.cleared = loserIds.length;
  out.elected = trues.length === 0;
  out.changed = true;
  return out;
}
