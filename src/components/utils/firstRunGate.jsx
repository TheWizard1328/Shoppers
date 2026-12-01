/**
 * firstRunGate — single source of truth for the FIRST-RUN ORDER.
 *
 * OWNER RULE (Nov 30 2026): on the first run of the app the Device Registration
 * form must be handled FIRST, then any first-boot notices / privileged grants
 * (city selection, push-notification permission, PWA install), and only then may
 * the AI assistant window open. The guide used to auto-open on an 800 ms timer,
 * so it painted over the registration dialog (its panel sits at z 10060, above
 * every dialog) and the owner had to fight it to register the device.
 *
 * Every surface publishes its state here; GuideAssistant waits for
 * isFirstRunSetupComplete() before it auto-opens.
 */

let deviceRegistered = null; // null = unknown yet, false = pending, true = done
let citySelectionOpen = false;
let pushPromptOpen = false;
let pwaPromptOpen = false;

export const FIRST_RUN_EVENT = 'rxFirstRunStep';

const broadcast = () => {
  try {
    window.dispatchEvent(new CustomEvent(FIRST_RUN_EVENT));
  } catch (_) { /* non-browser */ }
};

export function setGateDeviceRegistered(value) {
  deviceRegistered = value === true;
  broadcast();
}

export function setGateCitySelectionOpen(value) {
  citySelectionOpen = value === true;
  broadcast();
}

export function setGatePushPromptOpen(value) {
  pushPromptOpen = value === true;
  broadcast();
}

export function setGatePwaPromptOpen(value) {
  pwaPromptOpen = value === true;
  broadcast();
}

/** True only once every blocking first-run step has been handled. */
export function isFirstRunSetupComplete() {
  if (deviceRegistered !== true) return false;
  if (citySelectionOpen) return false;
  if (pushPromptOpen) return false;
  if (pwaPromptOpen) return false;
  return true;
}

/** Debug helper — the gate's current view of the world. */
export function getFirstRunGateState() {
  return { deviceRegistered, citySelectionOpen, pushPromptOpen, pwaPromptOpen };
}
