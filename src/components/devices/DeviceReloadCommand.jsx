/**
 * DeviceReloadCommand — the receiving end of the Devices panel's Restart button.
 *
 * OWNER REQUEST (Dec 25 2026): "Upon changing we can either force a restart or
 * refresh of that selected Device or just wait till it restarts on it's own."
 * There is no way to push a command to ONE device (push is per user and can only
 * exclude a device, and the old Broadcast Update was a system message every
 * device picked up), so the request travels as a stamp on the device's own
 * UserDevice row: the App Owner taps Restart on that card, this component sees
 * the stamp and reloads THIS device only.
 *
 * Rules that keep it safe:
 *  - It only ever acts on the row whose device_identifier matches the one in this
 *    browser's localStorage, so a device can never be reloaded by another
 *    device's request.
 *  - The handled stamp is written to localStorage BEFORE the reload, so a failed
 *    ack write or a slow network can never cause a reload loop.
 *  - A device that is closed or asleep simply picks the request up the next time
 *    it opens; that is the "restarts on its own" half of the owner's spec.
 */
import { useEffect } from 'react';
import { base44 } from '@/api/base44Client';

const DEVICE_ID_KEY = 'rxdeliver_device_identifier';
const ackKey = (deviceId) => `rxdeliver_reload_ack_${deviceId}`;

const readOwnDeviceId = () => {
  try { return localStorage.getItem(DEVICE_ID_KEY) || null; } catch { return null; }
};

export default function DeviceReloadCommand() {
  useEffect(() => {
    let cancelled = false;
    let unsubscribe = null;
    const deviceId = readOwnDeviceId();
    if (!deviceId) return undefined;

    // The ack goes through the direct row when this device owns it, otherwise
    // through deviceReloadPing, which reads/writes the caller's own row under the
    // service role (a row the owner added from the panel is created by the service
    // account, so the device cannot touch it directly).
    const ackViaFunction = async () => {
      try {
        await base44.functions.invoke('deviceReloadPing', { action: 'ack', device_identifier: deviceId });
        return true;
      } catch { return false; }
    };

    const act = async (row, opts = {}) => {
      if (!row || String(row.device_identifier || '') !== String(deviceId)) return;
      const stamp = String(row.reload_requested_at || '');
      if (!stamp) return;
      const requestedMs = new Date(stamp).getTime();
      if (!Number.isFinite(requestedMs) || requestedMs <= 0) return;
      let ackedMs = 0;
      try {
        const raw = localStorage.getItem(ackKey(deviceId));
        ackedMs = raw ? new Date(raw).getTime() : 0;
        if (!Number.isFinite(ackedMs)) ackedMs = 0;
      } catch { ackedMs = 0; }
      if (requestedMs <= ackedMs) return;
      // Remember FIRST: even if the ack write or the reload throws, this stamp
      // can never fire twice.
      try { localStorage.setItem(ackKey(deviceId), stamp); } catch {/* best effort */}
      let acked = false;
      try {
        await base44.entities.UserDevice.update(row.id, { reload_ack_at: new Date().toISOString() });
        acked = true;
      } catch {/* fall through to the function */}
      if (!acked) await ackViaFunction();
      // Either way the device still restarts; a failed ack only leaves the owner
      // card reading "waiting".
      if (cancelled) return;
      window.location.reload();
    };

    (async () => {
      let row = null;
      try {
        const rows = await base44.entities.UserDevice.filter({ device_identifier: deviceId });
        row = Array.isArray(rows) ? rows[0] : null;
      } catch {/* offline: the next open tries again */}
      if (!row) {
        // Not readable directly (row created by the owner's admin path): ask the
        // self-scoped function instead.
        try {
          const res = await base44.functions.invoke('deviceReloadPing', { device_identifier: deviceId });
          const data = res?.data ?? res;
          row = data?.device || null;
        } catch {/* offline */}
      }
      if (!cancelled) await act(row);
    })();

    try {
      unsubscribe = base44.entities.UserDevice.subscribe((event) => {
        if (event?.type === 'delete') return;
        act(event?.data);
      });
    } catch {/* realtime unavailable: the boot check above is enough */}

    return () => {
      cancelled = true;
      try { unsubscribe?.(); } catch {/* ignore */}
    };
  }, []);

  return null;
}
