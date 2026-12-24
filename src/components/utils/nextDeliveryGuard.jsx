// ── Next-delivery flag self-heal (owner report Oct 30 2026) ──────────────────
//
// OWNER REPORT: "I had a yellow status marker for my next stop, a polyline drawn
// to it, map cycle FAB phase 2 locked to that stop. Then I switched to another
// driver's route, made some changes to THEIR route, came back to mine and the
// isNextDelivery flag was gone — it would not lock back to phase 2 and the FAB
// fell back to phase one."
//
// Root causes already fixed at the source (v15): a mid-route optimization with no
// current flag used to stamp isNextDelivery:false on EVERY stop, so the route lost
// its next stop and later runs reinforced the wipe. This module is the belt-and-
// braces guard: whatever path clears the flag (a bulk write from another driver's
// flow, a stale IDB mirror, a duty-toggle sweep, an unknown writer), the driver's
// own route is never left with ZERO next stops while it still has work on it.
//
// Rules (kept deliberately narrow so it can never fight real intent):
//   • only heals a route with NO isNextDelivery=true anywhere
//   • only when at least one stop is still active (not completed/failed/cancelled)
//   • never moves an existing flag, never touches a finished route
//   • promotes the same stop the engines would: accepted (non-pending) before
//     pending, non-interstore before ISP/ISD, lowest stop_order first
//   • local write + server write + deliveriesUpdated so every view converges

import { offlineDB } from './offlineDatabase';
import { updateDeliveryLocal } from './offlineMutations';
import { canThisDeviceRestoreNextFlag, stampNextFlagOwner, parseFlagOwner, getFlagOwnerDeviceId } from './nextFlagOwnership';
import { isEntityDead } from './deadEntityGuard';

const TERMINAL = ['completed', 'failed', 'cancelled'];
const isInterStoreId = (id) => String(id || '').startsWith('ISP') || String(id || '').startsWith('ISD');

const orderOf = (d) => {
  const n = Number(d?.stop_order);
  return Number.isFinite(n) ? n : 99999;
};

/**
 * A stop that holds a REAL route position. Route numbering starts at 1, so a
 * stop_order of 0 (or a missing one) means the stop has not been sequenced yet:
 * a cycling start marker mid-optimization, a temp row, a record the optimizer is
 * still rewriting. Such a stop cannot be judged "behind" anything.
 *
 * OWNER REPORT (Dec 17 2026): "it's correctly moved on to the cycling route start
 * marker as my next stop but then the next delivery flag unset until I clicked the
 * manual refresh spinner." His phone's log pinned it: at 17:47:27 the guard cleared
 * the START marker because "it sits behind finished work at order 10" - the marker
 * read order 0 in that snapshot and order 11 on the server.
 */
const hasRealRouteOrder = (d) => {
  const n = Number(d?.stop_order);
  return Number.isFinite(n) && n >= 1;
};


/**
 * Highest stop_order on this route that is already FINISHED, or -Infinity when
 * nothing is. The next stop can never sit behind this line (Dec 8 2026).
 */
const lastFinishedOrderOf = (routeDeliveries = []) =>
  (routeDeliveries || []).reduce((max, d) => {
    if (!d || isEntityDead(d.id)) return max;
    if (!TERMINAL.includes(String(d.status || '').toLowerCase())) return max;
    // An unsequenced row (order 0) cannot set the finished line either.
    if (!hasRealRouteOrder(d)) return max;
    const order = orderOf(d);
    return Number.isFinite(order) ? Math.max(max, order) : max;
  }, -Infinity);
// ── OWNER REPORT (Nov 12 2026): "three devices keep fixing the same flag" ────
// The restore is a WRITE, and every device running a dashboard was willing to
// perform it. Robert's route was restored 12 times in one hour on the SAME stop
// from the editor desktop, The-Tablet and Londonderry - each one read a local
// copy that was a moment behind, saw no next stop and stamped its own pick.
//
// Two rules now bound it:
//   1. Only a PRIMARY device may restore. window.__isPrimaryDevice is set by
//      Dashboard.jsx from the device registry (is_primary_tracker plus status).
//      Secondary phones, the editor desktop and tablets all resolve false, so
//      they only ever DISPLAY the flag the primary wrote - they never write it.
//      `undefined` (very first boot, before the registry resolved) still heals,
//      so a genuine first-route restore is never lost.
//   2. One restore per stop per 5 minutes, per device. Even a primary device
//      cannot re-stamp the same stop in a loop while the write is in flight.
const RESTORE_COOLDOWN_MS = 5 * 60 * 1000;
const recentRestores = new Map();

const isPrimaryWriterDevice = () => {
  if (typeof window === 'undefined') return true;
  const flag = window.__isPrimaryDevice;
  if (flag === true) return true;
  if (flag === false) return false;
  return true; // not resolved yet - keep the original healing behaviour
};

/**
 * PUSH A GUARD FLAG CHANGE INTO THE LIVE UI (owner report Dec 17 2026 12:31).
 *
 * "there was no UI update until a refresh cycle happened or clicking the refresh
 * spinner ... it was still showing a yellow marker for the next delivery yet the
 * current leg polyline had correctly been cleared off the map."
 *
 * Every write below goes through updateDeliveryLocal({ skipSmartRefresh: true }),
 * which updates IndexedDB and the server but never touches React state: the stop
 * cards and map markers kept painting the flag the device had before the guard
 * corrected it. AppDataContext merges `pullToSyncDataReady` upserts through
 * applyDeliveryChangesLocally, which is the same path a pull-to-sync uses, so the
 * repaint lands without a server round trip or a full refresh cycle.
 */
const pushFlagChangesToUi = (rows, driverId, deliveryDate) => {
  if (typeof window === 'undefined' || !Array.isArray(rows) || rows.length === 0) return;
  try {
    window.dispatchEvent(new CustomEvent('pullToSyncDataReady', {
      detail: {
        deliveries: rows.filter(Boolean).map((d) => ({ ...d, isNextDelivery: d.isNextDelivery === true })),
        appUsers: [],
        patients: [],
        deliveryDate,
        preserveLocalState: true,
        triggeredBy: 'nextDeliveryGuard',
        driverId,
      },
    }));
  } catch (_) { /* repaint is best-effort; the next pull still converges */ }
};

const recentlyRestored = (key) => {
  const at = recentRestores.get(key);
  if (!at) return false;
  if (Date.now() - at < RESTORE_COOLDOWN_MS) return true;
  recentRestores.delete(key);
  return false;
};

export function pickNextStopCandidate(routeDeliveries = []) {
  // A stop whose server record 404'd can never be the next stop: promoting it
  // just re-queues a dead write (owner report Nov 22 2026).
  const active = routeDeliveries.filter(
    (d) => d && d.id && !TERMINAL.includes(String(d.status || '').toLowerCase()) && !isEntityDead(d.id)
  );
  if (active.length === 0) return null;
  const nonInterStore = active.filter((d) => !isInterStoreId(d.delivery_id));
  const pool = nonInterStore.length > 0 ? nonInterStore : active;
  // OWNER RULE (Dec 17 2026 12:40): "it should never mark a pending stop with the
  // next delivery flag". A pending stop has not been accepted, so it is not work the
  // driver is heading to: the flag belongs to an in_transit / en_route stop only.
  // With no accepted stop left the route simply has no next stop until something is
  // accepted (Start / Accept All flip the stop to in_transit first), which is the
  // state the duty flows expect.
  const candidates = pool.filter((d) => String(d.status || '').toLowerCase() !== 'pending');
  if (candidates.length === 0) return null;

  // OWNER REPORT (Dec 8 2026, Guy Gravel completion): "it bounced back to the
  // previous delivery, the center of the previous delivery's card ... then did not
  // bounce back to the correct one." His phone's log pinned it: at 16:03 the guard
  // decided route 6afa2c37d9eeb7fa09cec9c3 had NO next stop and "restored" the flag
  // on stop 6b1867c54b (order 15) — a stop the SERVER had already marked completed
  // at 13:50. The local row was stale, so it still looked open, and because it is
  // the lowest order in the route the picker chose it over the real next stop
  // (order 24). The dashboard then auto-centred that old card and stayed there
  // until the cycle FAB re-derived the route.
  //
  // The route's next stop can never sit BEHIND the last stop that is already
  // finished: the driver has physically passed it. Any candidate at or below that
  // order is a stale row, not work to do, so it is dropped here — the completion
  // path already picks the first open stop after the last finished one, and this
  // makes the heal agree with it instead of fighting it.
  const lastFinishedOrder = routeDeliveries.reduce((max, d) => {
    if (!d || isEntityDead(d.id)) return max;
    if (!TERMINAL.includes(String(d.status || '').toLowerCase())) return max;
    if (!hasRealRouteOrder(d)) return max;
    const order = orderOf(d);
    return Number.isFinite(order) ? Math.max(max, order) : max;
  }, -Infinity);
  // A stop that has not been sequenced yet (order 0, a temp row, a cycling start
  // marker mid-optimization) is NOT "behind" the finished line - its position is
  // unknown, not passed. Dropping it here left a route with finished work and one
  // unsequenced active stop with NO next stop at all, which is the state the owner
  // had to clear with the refresh spinner on Dec 17 2026. A real position still
  // beats an unknown one when both are available.
  const ahead = Number.isFinite(lastFinishedOrder)
    ? candidates.filter((d) => !hasRealRouteOrder(d) || orderOf(d) > lastFinishedOrder)
    : candidates;
  if (ahead.length === 0) return null;
  const sequenced = ahead.filter(hasRealRouteOrder);
  const pickPool = sequenced.length > 0 ? sequenced : ahead;
  return [...pickPool].sort((a, b) => orderOf(a) - orderOf(b))[0] || null;
}

/**
 * Ensure a driver's route has exactly one next stop.
 * Returns the promoted delivery id, or null when nothing needed doing.
 *
 * `deliveries` — optional pre-loaded list (skips the IDB read).
 * `skipServerWrite` — IDB + UI only (used by read-only/viewer surfaces).
 */
/**
 * Clear the next-delivery flag from any FINISHED stop on a driver's route.
 *
 * OWNER REPORT (Nov 2 2026): "two stops with the next delivery flag, including
 * my very first stop which has been completed already". A completed / failed /
 * cancelled stop can never be the next stop, but every refresh path (pull,
 * queued replay, snapshot, background sync) happily re-wrote a stale copy that
 * still carried the flag. offlineDatabase now refuses to store the flag on a
 * terminal record; this heals rows that are ALREADY wrong in IndexedDB and on
 * the server, and it runs on every route guard pass.
 *
 * Returns the ids it cleared.
 */
export async function clearTerminalNextFlags({
  driverId,
  deliveryDate,
  deliveries = null,
  skipServerWrite = false,
} = {}) {
  const cleared = [];
  try {
    if (!driverId || !deliveryDate) return cleared;
    let list = Array.isArray(deliveries) ? deliveries : null;
    if (!list) list = await offlineDB.getRecentDeliveries(30);
    const stale = (list || []).filter(
      (d) => d && d.id && d.isNextDelivery === true &&
        d.driver_id === driverId && d.delivery_date === deliveryDate &&
        TERMINAL.includes(String(d.status || '').toLowerCase())
    );
    for (const d of stale) {
      await updateDeliveryLocal(d.id, { isNextDelivery: false, next_flag_owner: null }, { skipSmartRefresh: true });
      cleared.push(d.id);
    }
    if (cleared.length > 0 && !skipServerWrite) {
      const { base44 } = await import('@/api/base44Client');
      for (const id of cleared) {
        base44.entities.Delivery.update(id, { isNextDelivery: false, next_flag_owner: null }).catch(() => {});
      }
    }
    if (cleared.length > 0) {
      console.warn(`[NextDeliveryGuard] cleared next-delivery flag from ${cleared.length} finished stop(s) on ${driverId}/${deliveryDate}`);
      pushFlagChangesToUi(stale, driverId, deliveryDate);
    }
  } catch (err) {
    console.warn('[NextDeliveryGuard] clearTerminalNextFlags failed:', err?.message || err);
  }
  return cleared;
}

/**
 * ONE next stop, never two.
 *
 * OWNER REPORT (Nov 20 2026): "I click Start on another stop and the previous
 * stop that had the next-delivery flag doesn't get cleared — I end up with two
 * stops marked next, and it survives a refresh and a full restart."
 *
 * The Start path's server CLEAR of the previous holder could be dropped by the
 * route-commit guard (fixed in routeCommitMarker: a batch that promotes another
 * stop on the route is a real advance). This is the belt-and-braces sweep: if a
 * route ever holds TWO flags, keep the one that matches reality and clear the
 * rest. Winner order: a STARTED stop (en_route / in_transit) first, then the
 * newest next_flag_owner claim, then the lowest stop_order.
 *
 * Returns the ids it cleared.
 */
export async function clearDuplicateNextFlags({
  driverId,
  deliveryDate,
  deliveries = null,
  skipServerWrite = false,
} = {}) {
  const cleared = [];
  try {
    if (!driverId || !deliveryDate) return cleared;
    let list = Array.isArray(deliveries) ? deliveries : null;
    if (!list) list = await offlineDB.getRecentDeliveries(30);
    const flagged = (list || []).filter(
      (d) => d && d.id && d.isNextDelivery === true &&
        d.driver_id === driverId && d.delivery_date === deliveryDate
    );
    if (flagged.length < 2) return cleared;

    const rank = (d) => {
      const started = ['en_route', 'in_transit'].includes(String(d.status || '').toLowerCase()) ? 1 : 0;
      const claim = parseFlagOwner(d.next_flag_owner);
      return { started, at: claim?.at || 0, order: orderOf(d) };
    };
    const sorted = [...flagged].sort((a, b) => {
      const ra = rank(a); const rb = rank(b);
      if (ra.started !== rb.started) return rb.started - ra.started; // started stop wins
      if (ra.at !== rb.at) return rb.at - ra.at;                     // newest claim next
      return ra.order - rb.order;                                    // then route order
    });
    const keep = sorted[0];
    // ONLY THE OWNER MAY CLEAR (owner direction Nov 24 2026): the hourly digest
    // showed dashboards clearing and restoring the same next flag every 30-55
    // seconds across nine devices, with no 404s involved. Each device ranked the
    // duplicates from its own snapshot, so two devices with slightly different
    // copies picked different winners and undid each other forever. A loser whose
    // next_flag_owner belongs to ANOTHER device is now left alone: its owner
    // settles it. A loser with no claim at all, or one this device owns, is still
    // cleared here so a genuinely two-flagged route never survives.
    const myDeviceId = getFlagOwnerDeviceId();
    // A DEVICE THAT MAY NOT RESTORE MAY NOT CLEAR EITHER (owner report Dec 17 2026).
    // "Three times today I have seen mine just disappear or not get set at all ...
    // both came back after a manual click of the refresh spinner." Two of the three
    // were this sweep running on the EDITOR DESKTOP with a snapshot a few seconds
    // behind his phone: at 17:41:04 the desktop kept stop 6b240b0b (order 10) and
    // cleared 6b237a5e (order 13), his phone completed 6b240b0b seven seconds later
    // and promoted 6b237a5e, and the desktop's clear landed on top of the promotion.
    // At 18:18:33 the same two stops swapped roles (kept 6b2406294c, cleared
    // 6b242004d2) and the phone had to restore the flag at 18:19:26. The route's own
    // device settles its duplicates; a watcher leaves them alone.
    if (!canThisDeviceRestoreNextFlag(flagged)) {
      console.warn(`[NextDeliveryGuard] ${flagged.length} stops hold the next-delivery flag on ${driverId}/${deliveryDate} - this device does not own the flag, leaving the sweep to its owner`);
      return cleared;
    }
    // SERVER TRUTH BEFORE CLEARING (owner fix Dec 17 2026). The winner is only
    // trustworthy while it is still OPEN. A stale snapshot can hold a stop the
    // driver has already finished as the "winner", which is exactly how the clear
    // above landed on the stop that was about to become the next one. If the server
    // says the winner is finished, gone, or cannot be reached, this snapshot is not
    // good enough to delete another stop's flag: leave both and let the next pass,
    // with fresher rows, settle it.
    try {
      const { base44 } = await import('@/api/base44Client');
      const live = await base44.entities.Delivery.get(keep.id);
      if (!live) {
        console.warn(`[NextDeliveryGuard] duplicate sweep skipped - winner ${keep.id} is gone from the server`);
        return cleared;
      }
      if (TERMINAL.includes(String(live.status || '').toLowerCase())) {
        console.warn(`[NextDeliveryGuard] duplicate sweep skipped - winner ${keep.id} is already ${live.status} on the server, so this snapshot is stale`);
        return cleared;
      }
    } catch (_) {
      console.warn('[NextDeliveryGuard] duplicate sweep skipped - could not confirm the winner with the server');
      return cleared;
    }
    const clearedRows = [];
    for (const d of sorted.slice(1)) {
      const claim = parseFlagOwner(d.next_flag_owner);
      if (claim?.deviceId && claim.deviceId !== myDeviceId) {
        console.warn(`[NextDeliveryGuard] stop ${d.id} holds a claim from another device (${claim.deviceId}) — leaving the clear to its owner`);
        continue;
      }
      // RELEASE THE CLAIM TOO (owner report Nov 22 2026): clearing only the flag
      // left next_flag_owner on the record, so newestRouteFlagOwner kept seeing a
      // stale claim from a finished stop and every OTHER device refused to
      // restore - the route sat with no next stop and the guard churned.
      await updateDeliveryLocal(d.id, { isNextDelivery: false, next_flag_owner: null }, { skipSmartRefresh: true });
      cleared.push(d.id);
      clearedRows.push({ ...d, isNextDelivery: false, next_flag_owner: null });
      if (!skipServerWrite) {
        try {
          const { base44 } = await import('@/api/base44Client');
          await base44.entities.Delivery.update(d.id, { isNextDelivery: false, next_flag_owner: null }).catch(() => null);
        } catch (_) { /* offline — queued mutation carries it */ }
      }
    }
    if (cleared.length > 0) {
      console.warn(`[NextDeliveryGuard] ${flagged.length} stops held the next-delivery flag on ${driverId}/${deliveryDate} — kept ${keep.id}, cleared ${cleared.length}`);
      pushFlagChangesToUi(clearedRows, driverId, deliveryDate);
    }
  } catch (err) {
    console.warn('[NextDeliveryGuard] clearDuplicateNextFlags failed:', err?.message || err);
  }
  return cleared;
}

/**
 * DUTY-STATUS SUPPRESSION (owner report Nov 20 2026).
 *
 * "I just put myself on break and the next-delivery flag for my next stop
 * looked like it was cleared, but then after a refresh or switching pages and
 * coming back to the dashboard that stop is marked next again even though I'm
 * still on break."
 *
 * Going OFF DUTY clears the flag on purpose (DriverStatusToggle + setDriverStatus),
 * so while the driver is off_duty an empty next flag is CORRECT and the guard must
 * not put it back. The guard only ever looked at the route, so an empty flag read
 * as damage and it re-flagged a stop on the next refresh.
 *
 * OWNER RULE (Dec 24 2026): a BREAK no longer clears the flag, so on break the
 * route still has its next stop and this suppression simply never comes into play
 * (the guard returns early at "the route already has a next stop"). It is kept for
 * the off_duty case only.
 *
 * NOTE: this guard never CLEARS a flag, it only declines to restore a missing one,
 * which is why a preserved flag survives any number of refreshes during a break.
 */
async function routeIsDutySuppressed(driverId) {
  try {
    // OWNER CORRECTION (Dec 17 2026 12:40): "This had nothing to do with completing
    // a stop while on break. I completed the stop then went on break." The w311
    // 30-minute "demonstrably working" exception is REVERTED: on a break the flag
    // must stay cleared, so the guard never restores it, not even right after a
    // completion. Restoring on resume is the resume path's job, which now runs the
    // optimizer from the driver's live location.
    // ID MISMATCH FIX (owner report Nov 26 2026): callers pass the Delivery's
    // driver_id, which is AppUser.user_id — NOT AppUser.id. Looking the id up as
    // a primary key missed every time, so this break check never fired and the
    // guard re-flagged a stop while its driver was on break. Resolve by user_id
    // first, then fall back to the primary key.
    let rec = null;
    try {
      const rows = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', String(driverId));
      rec = (Array.isArray(rows) && rows[0]) || null;
    } catch (_) { rec = null; }
    if (!rec) rec = await offlineDB.getById(offlineDB.STORES.APP_USERS, driverId).catch(() => null);
    const status = String(rec?.driver_status || '').toLowerCase();
    if (status !== 'on_break' && status !== 'off_duty') return false;
    // Safety valve: a stale local copy must not disable the heal forever. A
    // real break is stamped by the toggle, so anything older than 12h is
    // treated as unknown rather than as a live break.
    const stamp = rec?.driver_status_updated_at || rec?.updated_date || '';
    const at = Date.parse(stamp);
    if (Number.isFinite(at) && Date.now() - at > 12 * 60 * 60 * 1000) return false;
    return true;
  } catch (_) {
    return false; // never block the heal on a read error
  }
}

export async function ensureRouteHasNextStop({
  driverId,
  deliveryDate,
  deliveries = null,
  source = 'nextDeliveryGuard',
  skipServerWrite = false,
} = {}) {
  try {
    if (!driverId || !deliveryDate) return null;
    // TODAY-ONLY (owner direction Nov 25 2026): "what should be getting checked
    // is just today's deliveries for the is next delivery — ignore any future or
    // past dates." A past route is finished business; a future route keeps
    // whatever first stop it already has. Neither may be healed, cleared or
    // re-flagged from here.
    try {
      const { edmontonTodayKey } = await import('./albertaTime');
      const _today = edmontonTodayKey();
      if (_today && String(deliveryDate).slice(0, 10) !== _today) return null;
    } catch (_) { /* helper unavailable — fall through to the old behaviour */ }
    // Heal first: finished stops must never hold the flag (owner report Nov 2 2026).
    await clearTerminalNextFlags({ driverId, deliveryDate, deliveries, skipServerWrite });
    // Then: a route may hold at most ONE next stop (owner report Nov 20 2026).
    const _dupCleared = await clearDuplicateNextFlags({ driverId, deliveryDate, deliveries, skipServerWrite });

    let list = Array.isArray(deliveries) ? deliveries : null;
    // A duplicate sweep just changed flags — always re-read so the check below
    // sees the healed route instead of the caller's stale snapshot.
    if (!list || _dupCleared.length > 0) {
      list = await offlineDB.getRecentDeliveries(30);
    }
    const route = (list || []).filter(
      (d) => d && d.driver_id === driverId && d.delivery_date === deliveryDate
    );
    if (route.length === 0) return null;
    // OWNER REPORT (Dec 8 2026): a stale local row can also leave the flag sitting on
    // a stop the driver already finished (order 15 flagged while order 23 was done).
    // That route "has" a next stop, so every check below bailed out and the dashboard
    // kept centring the old card. A flag behind the last finished stop is not a next
    // stop — drop it here so the heal below can promote the real one.
    const _lastFinished = lastFinishedOrderOf(route);
    if (Number.isFinite(_lastFinished)) {
      // STRICTLY BEHIND (owner report Dec 23 2026). "the new optimizer seems to
      // be clearing the next delivery flag and resetting it on the Accept all
      // path." A stop holding the SAME number as the finished line is not behind
      // it: duplicate numbering is normal (two rows can both read 1, a deleted
      // row can linger in IDB at the same number as the new first stop), and with
      // <= the guard cleared the flag on the stop the optimizer had just made
      // next, the route fell to "NO next stop", and the heal below then promoted
      // a different stop. Net effect was exactly what he saw: the flag cleared and
      // then reset, onto the wrong stop. The Dec 8 case this rule exists for
      // (flag at order 15 while order 23 was done) is still 15 < 23, so it holds.
      const _behind = route.filter((d) => d && d.isNextDelivery === true && hasRealRouteOrder(d) && orderOf(d) < _lastFinished);
      if (_behind.length > 0) {
        for (const stale of _behind) {
          await updateDeliveryLocal(stale.id, { isNextDelivery: false, next_flag_owner: null }, { skipSmartRefresh: true }).catch(() => {});
          if (!skipServerWrite) {
            try {
              const { base44 } = await import('@/api/base44Client');
              await base44.entities.Delivery.update(stale.id, { isNextDelivery: false, next_flag_owner: null }).catch(() => null);
            } catch (_) { /* offline — the queued mutation carries it */ }
          }
          console.warn(`[nextDeliveryGuard] cleared the next flag on stop ${stale.id} (order ${orderOf(stale)}) — it sits behind finished work at order ${_lastFinished}`);
        }
        pushFlagChangesToUi(_behind, driverId, deliveryDate);
        // The checks below read `route`, which holds the same objects, so the flag
        // must be cleared there too — a re-read alone would leave the stale copy in
        // the array and the "already flagged" bail-out would fire anyway.
        const _behindIds = new Set(_behind.map((d) => String(d.id)));
        route.forEach((row) => {
          if (row && _behindIds.has(String(row.id))) row.isNextDelivery = false;
        });
      }
    }

    // Already flagged (any stop, including one the optimizer just promoted).
    // A flag sitting on a record the server deleted is not a real next stop —
    // otherwise the route looks healthy while every write for it 404s.
    if (route.some((d) => d?.isNextDelivery === true && !isEntityDead(d.id))) return null;

    // On break / off duty an EMPTY flag is deliberate — never restore it
    // (owner report Nov 20 2026).
    if (await routeIsDutySuppressed(driverId)) return null;

    // OWNER DIRECTION (Nov 12 2026): the device that SET the flag owns it.
    // Dispatchers/admins take ownership the moment they change it themselves;
    // otherwise the driver's own device keeps it. Devices that are only watching
    // no longer get to repair, which is what ended the 12-restores-an-hour loop.
    if (!canThisDeviceRestoreNextFlag(route)) {
      return null;
    }

    const target = pickNextStopCandidate(route);
    if (!target) return null; // finished / nothing active — leave it alone

    const restoreKey = `${driverId}|${deliveryDate}|${target.id}`;
    if (recentlyRestored(restoreKey)) return null;

    // SERVER TRUTH BEFORE RESTORING (owner fix Nov 24 2026): the hourly digest
    // showed ~100 "blocked stale next-stop clear" rows an hour across 8 devices.
    // The loop was two devices disagreeing: one with a fresh copy clears the flag
    // on a stop the server already finished, another with a stale local copy puts
    // it straight back. Status alone cannot settle that, so the restore is only
    // allowed to happen after the server confirms the stop is still open. A 404
    // is terminal (drop the ghost row), a finished stop is never restored, and a
    // network failure falls through to the old local-only behaviour so an offline
    // driver still gets a next stop.
    // NOTE (Dec 8 2026): this check used to run only when the caller was allowed to
    // write, so a read-only guard pass trusted whatever the local row said — which is
    // how a stop completed at 13:50 got re-flagged at 16:03. It is a READ, so it now
    // runs on every pass; only the writes below stay behind skipServerWrite.
    {
      try {
        const { base44 } = await import('@/api/base44Client');
        const live = await base44.entities.Delivery.get(target.id);
        if (live) {
          const liveStatus = String(live.status || '').toLowerCase();
          if (['completed', 'failed', 'cancelled', 'returned'].includes(liveStatus)) {
            // The server says this stop is done: heal the local copy instead of
            // re-flagging it, so the next pass picks the real next stop.
            await updateDeliveryLocal(target.id, {
              status: live.status,
              isNextDelivery: false,
              next_flag_owner: null,
            }, { skipSmartRefresh: true }).catch(() => {});
            console.warn(`[nextDeliveryGuard] stop ${target.id} is ${liveStatus} on the server — not restoring the flag`);
            return null;
          }
        }
      } catch (err) {
        const { isEntityNotFoundError, dropDeadEntityMutation } = await import('./deadEntityGuard');
        if (isEntityNotFoundError(err)) {
          await dropDeadEntityMutation({ entity: 'Delivery', id: target.id }).catch(() => {});
          console.warn(`[nextDeliveryGuard] stop ${target.id} no longer exists — dropping it instead of restoring the flag`);
          return null;
        }
        // Offline / transient: keep the local-only behaviour below.
      }
    }

    // The restore itself transfers ownership to this device, so a following run
    // on the same route agrees with it instead of re-picking.
    const restorePayload = stampNextFlagOwner({ isNextDelivery: true });
    await updateDeliveryLocal(target.id, restorePayload, { skipSmartRefresh: true });
    pushFlagChangesToUi([{ ...target, ...restorePayload }], driverId, deliveryDate);
    recentRestores.set(restoreKey, Date.now());
    if (!skipServerWrite) {
      try {
        const { base44 } = await import('@/api/base44Client');
        await base44.entities.Delivery.update(target.id, restorePayload).catch(async (err) => {
          // 404 is terminal (owner fix Nov 24 2026): drop the ghost row and its
          // queued mutation, not just the in-memory marker, so the next guard
          // pass cannot pick it again and nothing retries a dead write.
          const { isEntityNotFoundError, dropDeadEntityMutation } = await import('./deadEntityGuard');
          if (isEntityNotFoundError(err)) {
            await dropDeadEntityMutation({ entity: 'Delivery', id: target.id });
          }
        });
      } catch (_) { /* offline — IDB + queued mutation carry it */ }
    }

    try {
      window.dispatchEvent(new CustomEvent('deliveriesUpdated', {
        detail: {
          triggeredBy: 'nextDeliveryGuard',
          driverId,
          deliveryDate,
          source,
          restoredStopId: target.id,
          preserveLocalState: true,
        },
      }));
    } catch (_) {}

    console.warn(
      `[nextDeliveryGuard] route ${driverId} ${deliveryDate} had NO next stop (source=${source}) — restored isNextDelivery on stop ${target.id} (order ${orderOf(target)})`
    );
    return target.id;
  } catch (err) {
    console.warn('[nextDeliveryGuard] self-heal skipped:', err?.message || err);
    return null;
  }
}
