// src/components/common/interStoreDropoffPrompt.js
//
// Opens the InterStoreDropoffDialog and returns a Promise that resolves when
// the driver confirms (creates a matching drop-off) or skips. Used by the
// Complete handler for ISP-prefixed pickups so the prompt appears BEFORE the
// terminal action flips the isNextDelivery flag — this keeps the ISP pickup
// anchored as the route optimizer's origin while the driver decides.
//
// The dialog itself is rendered inside StopCard.jsx. To stay decoupled from
// that parent, this helper and the dialog communicate through a pair of
// window CustomEvents:
//   • 'interStoreDropoffConfirmed' — fired by the dialog's onConfirm AFTER the
//     new drop-off delivery is created. detail: { createdDeliveryId }.
//   • 'interStoreDropoffSkipped'   — fired by the dialog's onSkip (or by
//     onConfirm when no match exists and the Yes button is tapped anyway).
//
// Opening the dialog immediately (match=null shows a "looking up…" state) and
// resolving the backend match lookup in parallel avoids blocking the prompt on
// a server round-trip — the dialog is interactive the moment Complete is tapped.

import { parseInterStoreDeliveryId } from '../utils/interStoreDisplayName';

export function promptInterStoreDropoff({
  delivery,
  setInterStoreMatch,
  setShowInterStoreDialog,
  base44,
}) {
  if (!delivery?.id || !setShowInterStoreDialog) {
    return Promise.resolve({ confirmed: false });
  }

  // OWNER RULE (Dec 22 2026): "a canceled interstore pickup does not show the
  // confirmation dialog for creating an interstore drop off." A cancelled
  // pickup has nothing to hand over, so the dialog must never open for it, no
  // matter which path reaches this helper (menu Complete, inline Complete, a
  // stale card that still had the stop mounted, or a retried action).
  if (String(delivery?.status || '') === 'cancelled') {
    return Promise.resolve({ confirmed: false, skippedBecauseCancelled: true });
  }

  // Open the dialog right away so the user sees a prompt (not a frozen spinner).
  // The "Yes, create" button stays disabled until a matching ISD patient is
  // resolved by the backend lookup below — the empty state already shows the
  // amber "no match found" notice in that case.
  setInterStoreMatch?.(null);
  setShowInterStoreDialog?.(true);

  // Resolve the matching ISD patient in the background. When it arrives, the
  // dialog's "Yes, create" button enables; the user can still dismiss via "No".
  // A dual-store ISP id already carries both store phone numbers, so its drop-off
  // needs no ISD patient lookup at all (owner rule Dec 4 2026).
  const _ispParts = parseInterStoreDeliveryId(delivery?.delivery_id);
  const _realInterStoreLeg = _ispParts?.type === 'ISP' && !!_ispParts.pickupLocationPhone && !!_ispParts.assignedStorePhone;
  if (base44?.functions?.invoke && !_realInterStoreLeg) {
    base44.functions
      .invoke('findInterStoreDropoff', { deliveryId: delivery.id })
      .then((interStoreResponse) => {
        const interStoreData = interStoreResponse?.data || interStoreResponse;
        if (interStoreData?.match) setInterStoreMatch?.(interStoreData.match);
      })
      .catch(() => {});
  }

  return new Promise((resolve) => {
    // LEAK FIX (Oct 22 2026, owner-approved perf fix 1): cleanup used to run
    // ONLY from the two dialog events. If the prompt was dismissed without
    // dispatching either (backdrop, navigation, unmount, crash), the two window
    // listeners stayed attached forever and the awaiting completion promise hung.
    // Repeated ISP pickup completions stacked listeners that all fired later.
    // The safety timeout tears the listeners down and unblocks the flow.
    const SAFETY_MS = 120 * 1000;
    let safetyTimer = null;
    const cleanup = () => {
      window.removeEventListener('interStoreDropoffConfirmed', onConfirm);
      window.removeEventListener('interStoreDropoffSkipped', onSkip);
      if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null; }
    };
    const onConfirm = (event) => {
      cleanup();
      resolve({
        confirmed: true,
        createdDeliveryId: event?.detail?.createdDeliveryId || null,
        // OWNER SPEC (Dec 15 2026): the dialog offers Today or Tomorrow, so the
        // completion flow must know which day the drop-off landed on. A tomorrow
        // drop-off must NOT keep today's route open.
        dropoffDayKey: event?.detail?.dropoffDayKey || null,
        pickupDayKey: event?.detail?.pickupDayKey || null,
        sameDay: event?.detail?.sameDay !== false,
      });
    };
    const onSkip = () => {
      cleanup();
      resolve({ confirmed: false });
    };
    window.addEventListener('interStoreDropoffConfirmed', onConfirm);
    window.addEventListener('interStoreDropoffSkipped', onSkip);
    safetyTimer = setTimeout(() => {
      console.warn('[InterStoreDropoff] prompt never answered within 120s — releasing listeners (treated as skipped)');
      cleanup();
      resolve({ confirmed: false });
    }, SAFETY_MS);
  });
}