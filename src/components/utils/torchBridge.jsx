/**
 * torchBridge.jsx — thin wrapper over the device torch, Android AND iOS.
 *
 * ANDROID (owner spec Nov 10 2026): MainActivity registers window.RxTorch with
 *   isAvailable() -> boolean, isOn() -> boolean, set(enable) -> status string
 * and every call here is synchronous.
 *
 * iOS (owner request Dec 24 2026: "let's get it working on iOS"): a WKWebView
 * has no torch API at all, so the Capacitor shell registers a small native
 * plugin (`Torch`, SceneDelegate.swift) over AVFoundation. Capacitor's plugin
 * bridge is ASYNC, while TorchFAB's render gate and its tick need synchronous
 * answers, so this module keeps a tiny cache of the plugin's state:
 *   - primeTorchBridge() asks the plugin once and dispatches TORCH_STATE_EVENT
 *   - isTorchBridgeAvailable() / isNativeTorchOn() answer from that cache
 *   - setNativeTorch() returns optimistically and reconciles when the plugin
 *     resolves (a failed toggle reverts the cache and re-fires the event)
 *
 * Every function here is a no-op / false on web so callers stay branch-free.
 */

export const TORCH_STATE_EVENT = 'rxTorchStateChanged';

const bridge = () => {
  if (typeof window === 'undefined') return null;
  const b = window.RxTorch;
  return b && typeof b.set === 'function' ? b : null;
};

// ── iOS (Capacitor plugin) ──────────────────────────────────────────────────
const isIosNative = () => {
  if (typeof window === 'undefined') return false;
  const cap = window.Capacitor;
  if (!cap) return false;
  const native = typeof cap.isNativePlatform === 'function' ? cap.isNativePlatform() : !!cap.isNative;
  const platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : null;
  return native === true && (platform === 'ios' || platform === null);
};

const ios = { plugin: null, loading: false, ready: false, available: false, on: false };

const fireState = () => {
  try {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(TORCH_STATE_EVENT));
  } catch { /* never let a state ping break the toggle */ }
};

const mapIosStatus = (status) => {
  const s = String(status || '').toLowerCase();
  if (s === 'on' || s === 'off' || s === 'permission' || s === 'no_torch' || s === 'error') return s;
  return 'error';
};

/**
 * Ask the iOS shell whether this device has a torch and what state it is in.
 * Safe to call any number of times; the plugin is loaded once.
 * @returns {Promise<boolean>} availability
 */
export async function primeTorchBridge() {
  if (bridge()) return isTorchBridgeAvailable(); // Android: already synchronous
  if (!isIosNative()) { ios.ready = true; return false; }
  if (ios.loading) return ios.available;
  ios.loading = true;
  try {
    const { registerPlugin } = await import('@capacitor/core');
    ios.plugin = registerPlugin('Torch');
    const res = await ios.plugin.isAvailable();
    ios.available = res?.available === true;
    if (ios.available) {
      const state = await ios.plugin.isOn();
      ios.on = state?.on === true;
    }
  } catch {
    // Older iOS builds have no Torch plugin: behave exactly like the PWA did.
    ios.plugin = null;
    ios.available = false;
  } finally {
    ios.loading = false;
    ios.ready = true;
    fireState();
  }
  return ios.available;
}

export function isTorchBridgeAvailable() {
  const b = bridge();
  if (b) {
    try {
      return b.isAvailable() === true;
    } catch {
      return false;
    }
  }
  // iOS: answer from the cache, and prime it in the background the first time.
  if (!ios.ready && !ios.loading) void primeTorchBridge();
  return ios.available === true;
}

export function isNativeTorchOn() {
  const b = bridge();
  if (b) {
    try {
      return b.isOn() === true;
    } catch {
      return false;
    }
  }
  return ios.on === true;
}

/**
 * @returns {'on'|'off'|'permission'|'no_torch'|'error'|'unavailable'}
 * 'permission' means the OS just asked for the CAMERA grant; the native side
 * switches the torch on by itself once granted.
 */
export function setNativeTorch(enable) {
  const b = bridge();
  if (b) {
    try {
      return b.set(!!enable);
    } catch {
      return 'error';
    }
  }

  // iOS: no synchronous answer is possible, so flip the cache now and correct it
  // when the plugin resolves. A rejected toggle reverts the FAB instead of
  // leaving it lit over a torch that never came on.
  if (!ios.plugin || ios.available !== true) return 'unavailable';
  const want = !!enable;
  ios.on = want;
  ios.plugin.set({ enable: want }).then((res) => {
    const status = mapIosStatus(res?.status);
    if (status === 'permission' || status === 'no_torch' || status === 'error') {
      ios.on = false;
      if (status === 'no_torch') ios.available = false;
    } else {
      ios.on = status === 'on';
    }
    fireState();
  }).catch(() => {
    ios.on = false;
    fireState();
  });
  return want ? 'on' : 'off';
}

/** Test seam: reset the cached iOS state between assertions. */
export function __resetTorchBridgeCache() {
  ios.plugin = null;
  ios.loading = false;
  ios.ready = false;
  ios.available = false;
  ios.on = false;
}
