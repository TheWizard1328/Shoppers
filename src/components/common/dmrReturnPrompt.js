// src/components/common/dmrReturnPrompt.js
//
// Opens the DmrReturnDialog and returns a Promise that resolves when the driver
// answers. Sibling of interStoreDropoffPrompt.js and built the same way: the
// dialog is rendered inside StopCard.jsx, so this helper and the dialog talk
// through two window CustomEvents instead of being coupled:
//   • 'dmrReturnConfirmed' — detail: { targetDate, created, merged }
//   • 'dmrReturnSkipped'   — the driver chose No, or the prompt timed out.
//
// OWNER REQUEST (Dec 23 2026): completing a stop with 'DMR Pickup' ticked asks
// "create a DMR return for these prescriptions?". The prompt opens BEFORE the
// terminal action runs, exactly like the InterStore drop-off prompt, so the
// stop's own completion is never held hostage by the answer: a skip or a
// timeout simply completes the stop with no DMR return.

export function promptDmrReturn({ delivery, setShowDmrDialog }) {
  if (!delivery?.id || !setShowDmrDialog) return Promise.resolve({ confirmed: false });
  // A cancelled stop collected nothing, so there is nothing to return.
  if (String(delivery?.status || '') === 'cancelled') {
    return Promise.resolve({ confirmed: false, skippedBecauseCancelled: true });
  }

  setShowDmrDialog(true);

  return new Promise((resolve) => {
    // Same leak guard the InterStore prompt has: a dialog dismissed without
    // dispatching either event (navigation, unmount, crash) must not leave the
    // window listeners attached or the completion promise hanging.
    const SAFETY_MS = 120 * 1000;
    let safetyTimer = null;
    const cleanup = () => {
      window.removeEventListener('dmrReturnConfirmed', onConfirm);
      window.removeEventListener('dmrReturnSkipped', onSkip);
      if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null; }
    };
    const onConfirm = (event) => {
      cleanup();
      resolve({
        confirmed: true,
        targetDate: event?.detail?.targetDate || null,
        created: event?.detail?.created !== false,
        merged: event?.detail?.merged === true,
        returnDeliveryId: event?.detail?.returnDeliveryId || null,
      });
    };
    const onSkip = () => {
      cleanup();
      resolve({ confirmed: false });
    };
    window.addEventListener('dmrReturnConfirmed', onConfirm);
    window.addEventListener('dmrReturnSkipped', onSkip);
    safetyTimer = setTimeout(() => {
      console.warn('[DmrReturn] prompt never answered within 120s, releasing listeners (treated as skipped)');
      cleanup();
      setShowDmrDialog(false);
      resolve({ confirmed: false });
    }, SAFETY_MS);
  });
}
