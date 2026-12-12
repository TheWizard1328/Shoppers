import React, { useState, useEffect } from 'react';
import { base44 } from '@/api/base44Client';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

import { Smartphone, Tablet, Monitor, CheckCircle } from 'lucide-react';
import { getUserAgentInfo, getAppShell } from '../utils/deviceUtils';
import { invalidateDeviceIdentifierCache } from '../utils/userSettingsManager';

const DEVICE_ID_KEY = 'rxdeliver_device_identifier';

export default function DeviceRegistration({ currentUser, onDeviceRegistered }) {
  const [showDialog, setShowDialog] = useState(false);
  const [existingDevices, setExistingDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState(null);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [newDeviceName, setNewDeviceName] = useState('');
  const [isPrimaryTracker, setIsPrimaryTracker] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  // Complete registration in-place (no page reload) so the boot resumes with the
  // newly-selected device identifier even in environments where a reload would
  // wipe ephemeral storage (e.g. the preview browser). Invalidates the
  // device-identifier cache so the resumed boot reads the new id, notifies the
  // parent to hide the modal, and dispatches an event useLayoutInit listens for
  // to re-run the bootstrap sequence.
  const completeRegistration = (device) => {
    invalidateDeviceIdentifierCache();
    // Keep the IDB backup current so a future localStorage eviction restores
    // this identifier instead of re-prompting the chooser (owner fix Oct 8 2026).
    import('../utils/deviceManager.jsx').then(({ backupDeviceIdentifierToIdb }) => backupDeviceIdentifierToIdb()).catch(() => {});
    // DEVICE MEMORY (owner report Nov 3 2026): remember the device this browser
    // profile just linked, per user, in localStorage + IDB. The boot gate uses
    // it to re-link silently next time instead of showing this chooser again —
    // dispatchers were getting the "first login ever" chooser every morning.
    import('../utils/deviceSelfHeal.jsx')
      .then(({ rememberDeviceIdentity }) => rememberDeviceIdentity(currentUser?.id, device))
      .catch(() => {});
    setShowDialog(false);
    if (onDeviceRegistered) onDeviceRegistered(device);
    window.dispatchEvent(new CustomEvent('deviceRegistrationCompleted', {
      detail: { device_identifier: device?.device_identifier }
    }));
  };

  // DIALOG-SEQUENCING (owner Oct 26 2026): the chooser must announce itself so
  // DomainMigrationNotice holds off while it's up — the two modals opened
  // together on first login and the Radix modal's body pointer-events lock
  // killed the migration notice's Acknowledge button while the device list
  // behind it still worked.
  const notifyDialogOpened = () => {
    try { window.dispatchEvent(new CustomEvent('deviceDialogOpened')); } catch (_) {}
  };
  const notifyRegistrationDone = () => {
    try { window.dispatchEvent(new CustomEvent('deviceRegistrationCompleted', { detail: { skipped: true } })); } catch (_) {}
  };
  // FIRST-BOOT HANDOFF (owner report Dec 7 2026: the location prompt vanished
  // before he could pick a device). Two gaps closed here: the chooser now says
  // "I am taking the screen" the moment it mounts, so no other first-boot prompt
  // opens a heartbeat earlier and is then yanked away mid-tap, and it says "I am
  // gone" whenever it unmounts without a registration. Without that second
  // event the parent kept believing the chooser was still up, so the location
  // prompt stayed suppressed for the rest of the page's life.
  const notifyDialogPending = () => {
    try { window.dispatchEvent(new CustomEvent('deviceDialogPending')); } catch (_) {}
  };
  const notifyDialogClosed = () => {
    try { window.dispatchEvent(new CustomEvent('deviceDialogClosed')); } catch (_) {}
  };

  useEffect(() => () => { notifyDialogClosed(); }, []);

  // FIRST-BOOT TAP BLOCK (owner report Dec 6 2026, video): on a fresh open the
  // device list shows but taps do nothing on the phone, while the tablet works.
  // While the chooser is up, (a) clear any pointer-events lock that a second modal
  // left on <body> or the app root, and (b) sample what is actually on top of the
  // first device row so the blocker is named in the remote log instead of guessed.
  useEffect(() => {
    if (isLoading || !showDialog) return undefined;
    let stopped = false;
    const unlock = () => {
      try {
        if (document.body.style.pointerEvents === 'none') document.body.style.pointerEvents = 'auto';
        const root = document.getElementById('root');
        if (root && root.style.pointerEvents === 'none') root.style.pointerEvents = '';
      } catch (_) {}
    };
    const probe = (label) => {
      try {
        const row = document.querySelector('[role="dialog"] .cursor-pointer');
        if (!row) return;
        const r = row.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const blocked = el && !row.contains(el);
        if (blocked) {
          const cs = window.getComputedStyle(el);
          const desc = `${el.tagName.toLowerCase()}.${String(el.className || '').toString().slice(0, 120)} z=${cs.zIndex} pe=${cs.pointerEvents} bodyPE=${document.body.style.pointerEvents || 'unset'}`;
          console.warn(`[DeviceChooser] first row is covered (${label}) by ${desc}`);
        }
      } catch (_) {}
    };
    unlock();
    const timers = [1500, 4000, 8000, 15000].map((ms) => setTimeout(() => { if (!stopped) { unlock(); probe(`t+${ms}`); } }, ms));
    const iv = setInterval(() => { if (!stopped) unlock(); }, 1000);
    return () => { stopped = true; timers.forEach(clearTimeout); clearInterval(iv); };
  }, [isLoading, showDialog]);

  useEffect(() => {
    if (!currentUser) return;
    notifyDialogPending();
    let cancelled = false;

    const _withTimeout = (p, ms) =>
      Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

    // Safety net: if backend fetches hang on a degraded platform, force the
    // chooser dialog visible after 10s so the user is never trapped behind an
    // invisible modal (which previously let the 60s boot-reload loop).
    const safetyNet = setTimeout(() => {
      if (!cancelled) { setShowDialog(true); setIsLoading(false); notifyDialogOpened(); }
    }, 10000);

    const finish = (devices) => {
      if (cancelled) return;
      clearTimeout(safetyNet);
      const sortedDevices = (devices || []).sort((a, b) => {
        if (a.is_primary_tracker && !b.is_primary_tracker) return -1;
        if (!a.is_primary_tracker && b.is_primary_tracker) return 1;
        return 0;
      });
      setExistingDevices(sortedDevices);
      try {
        const { deviceType, os } = getUserAgentInfo();
        setNewDeviceName(`${os} ${deviceType}`);
      } catch (e) {}
      if (!devices || devices.length === 0) {
        setIsCreatingNew(true);
        setIsPrimaryTracker(true);
      } else {
        setIsCreatingNew(false);
      }
      setShowDialog(true);
      setIsLoading(false);
      notifyDialogOpened();
    };

    const checkDevice = async () => {
      try {
        const storedDeviceId = localStorage.getItem(DEVICE_ID_KEY);
        // CRITICAL: Do NOT trust the localStorage `rxdeliver_device_registered_*` flag
        // alone — the backend UserDevice record is the source of truth (the manifest
        // gate in useLayoutInit checks it). A stale local flag that says "registered"
        // while the backend has no matching UserDevice record previously caused the
        // boot to enter a limbo: this early-return called onDeviceRegistered without
        // dispatching the resume event, so init never re-ran and the app sat on the
        // loading spinner forever. Always validate against the backend instead.

        // 1) Validate the stored identifier against the backend (bounded — 8s)
        if (storedDeviceId) {
          // TRANSIENT-FAILURE GUARD (owner report Oct 8 2026): previously ANY
          // backend failure (timeout, bad cellular) fell through to the device
          // chooser, prompting drivers to re-select a device they already had.
          // Only a SUCCESSFUL empty lookup means the device is truly not
          // linked — on a fetch error/timeout, trust the local registered flag
          // and skip the prompt (the manifest gate in useLayoutInit remains
          // the backend source of truth once connectivity recovers).
          const registeredFlag = localStorage.getItem(`rxdeliver_device_registered_${storedDeviceId}`) === 'true';
          let matches = null;
          let fetchFailed = false;
          try {
            matches = await _withTimeout(base44.entities.UserDevice.filter({
              user_id: currentUser.id,
              device_identifier: storedDeviceId
            }), 8000);
          } catch (e) { matches = null; fetchFailed = true; }
          if (cancelled) return;
          if (matches && matches.length > 0 && (matches[0].status === 'active' || !matches[0].status)) {
            localStorage.setItem(`rxdeliver_device_registered_${storedDeviceId}`, 'true');
            await base44.entities.UserDevice.update(matches[0].id, { last_active_at: new Date().toISOString() }).catch(() => {});
            clearTimeout(safetyNet);
            setIsLoading(false);
            if (onDeviceRegistered) onDeviceRegistered(matches[0]);
            notifyRegistrationDone();
            return; // Already linked – no dialog needed
          }
          if (fetchFailed && registeredFlag) {
            console.warn('⚠️ [DeviceRegistration] Backend unreachable — trusting local registered flag for', storedDeviceId);
            clearTimeout(safetyNet);
            setIsLoading(false);
            if (onDeviceRegistered) onDeviceRegistered({ user_id: currentUser.id, device_identifier: storedDeviceId, status: 'active' });
            notifyRegistrationDone();
            return; // transient network failure — do NOT prompt the chooser
          }
        }

        // 3) Fetch the user's registered devices and show the chooser (bounded — 8s)
        let userDevices = [];
        try {
          userDevices = await _withTimeout(base44.entities.UserDevice.filter({ user_id: currentUser.id }), 8000);
        } catch (e) { userDevices = []; }
        if (cancelled) return;
        finish(userDevices);
      } catch (error) {
        console.error('Device check failed:', error);
        finish([]);
      }
    };

    checkDevice();
    return () => { cancelled = true; clearTimeout(safetyNet); };
  }, [currentUser?.id]);

  const handleSelectExistingDevice = async () => {
    if (!selectedDeviceId) return;

    setIsSaving(true);
    try {
      const device = existingDevices.find(d => d.id === selectedDeviceId);
      if (!device) return;

      // Save device identifier to localStorage
      localStorage.setItem(DEVICE_ID_KEY, device.device_identifier);
      localStorage.setItem(`rxdeliver_device_registered_${device.device_identifier}`, 'true');

      // Update last_active_at
      await base44.entities.UserDevice.update(device.id, {
        last_active_at: new Date().toISOString()
      });

      console.log('✅ Device selected:', device);
      completeRegistration(device);
    } catch (error) {
      console.error('Failed to select device:', error);
      alert('Failed to select device. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleCreateNewDevice = async () => {
    if (!newDeviceName.trim()) {
      alert('Please enter a device name');
      return;
    }

    setIsSaving(true);
    try {
      // Generate new UUID
      const deviceIdentifier = crypto.randomUUID();
      
      // Get device info
      const { deviceType, os, browser } = getUserAgentInfo();
      // Which shell this device runs the app in (owner request Dec 12 2026).
      const shell = getAppShell();

      // If this will be primary, unset any existing primary devices
      if (isPrimaryTracker) {
        const primaryDevices = existingDevices.filter(d => d.is_primary_tracker);
        await Promise.all(
          primaryDevices.map(d => 
            base44.entities.UserDevice.update(d.id, { is_primary_tracker: false })
          )
        );
      }

      // Create new device
      const newDevice = await base44.entities.UserDevice.create({
        user_id: currentUser.id,
        user_name: currentUser.user_name || currentUser.full_name || '',
        device_identifier: deviceIdentifier,
        device_name: newDeviceName.trim(),
        is_primary_tracker: isPrimaryTracker,
        last_active_at: new Date().toISOString(),
        shell,
        device_info: {
          os,
          browser,
          shell,
          device_type: deviceType,
          // Domain this device registered on (owner request Oct 29 2026) — shown
          // in the Devices panel so each device's server is identifiable.
          host: (() => { try { return window.location.hostname; } catch (_) { return null; } })()
        },
        status: 'active'
      });

      // Save to localStorage
      localStorage.setItem(DEVICE_ID_KEY, deviceIdentifier);
      localStorage.setItem(`rxdeliver_device_registered_${deviceIdentifier}`, 'true');

      console.log('✅ Device created:', newDevice);
      completeRegistration(newDevice);
    } catch (error) {
      console.error('Failed to create device:', error);
      alert('Failed to create device. Please try again.');
      setIsSaving(false);
    }
  };

  if (isLoading || !showDialog) return null;

  const getDeviceIcon = (deviceType) => {
    switch (deviceType) {
      case 'Mobile':
        return <Smartphone className="w-5 h-5" />;
      case 'Tablet':
        return <Tablet className="w-5 h-5" />;
      case 'Desktop':
        return <Monitor className="w-5 h-5" />;
      default:
        return <Smartphone className="w-5 h-5" />;
    }
  };

  return (
    <Dialog open={showDialog} onOpenChange={(next) => {
      // CLOSE MUST DO SOMETHING (owner report Dec 7 2026): this handler used to be a
      // deliberate no-op, so the X and the back gesture dismissed nothing and the owner
      // was trapped on the chooser. A close request now resolves to a real device: the
      // one this browser profile already remembers, otherwise the one marked primary,
      // otherwise the most recently active. A device-less account (nothing to pick) has
      // no safe default, so for that case the dialog stays open as before.
      if (next || isSaving) return;
      try {
        if (!existingDevices || existingDevices.length === 0) return;
        const remembered = (() => { try { return localStorage.getItem(DEVICE_ID_KEY); } catch (_) { return null; } })();
        const fallback =
          existingDevices.find((d) => d.device_identifier && d.device_identifier === remembered) ||
          existingDevices.find((d) => d.is_primary_tracker) ||
          [...existingDevices].sort((a, b) => new Date(b.last_active_at || 0) - new Date(a.last_active_at || 0))[0];
        if (!fallback?.device_identifier) return;
        setIsSaving(true);
        try {
          localStorage.setItem(DEVICE_ID_KEY, fallback.device_identifier);
          localStorage.setItem(`rxdeliver_device_registered_${fallback.device_identifier}`, 'true');
        } catch (_) { /* storage blocked */ }
        completeRegistration(fallback);
      } catch (err) {
        console.warn('[DeviceChooser] close fallback failed:', err?.message || err);
        setIsSaving(false);
      }
    }}>
      {/* OWNER RULE (Nov 30 2026): registration is the FIRST thing the owner
          must handle on a fresh device, so it sits above every other overlay —
          the AI assistant panel is z 10060 and the stock dialog is 10001, which
          is why the guide used to cover this form. 67000 is above the AI panel
          and the New Patient form, below the settings menu. */}
      <DialogContent
        className="max-w-md bg-surface z-[67000]"
        overlayClassName="z-[67000]"
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        onFocusOutside={(e) => e.preventDefault()}
        style={{ borderColor: 'var(--border-slate-300)', pointerEvents: 'auto', touchAction: 'manipulation' }}>
        <DialogHeader>
          <DialogTitle className="text-body">Device Registration</DialogTitle>
          <DialogDescription className="text-label">
            {existingDevices.length > 0 
              ? 'Select your device or register a new one'
              : 'Register this device to enable location tracking'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {existingDevices.length > 0 && !isCreatingNew && (
            <>
              <div className="space-y-2">
                <Label className="text-body-2">Your Registered Devices</Label>
                <div className="space-y-2">
                  {existingDevices.map((device) => {
                    const displayOS = device.device_info?.os === 'Linux' ? 'Android' : device.device_info?.os;
                    const lastActive = device.last_active_at ? new Date(device.last_active_at).toLocaleString() : 'Never';
                    
                    return (
                      <div
                        key={device.id}
                        className="flex items-center space-x-3 border rounded-lg p-3 cursor-pointer transition-all hover:shadow-md"
                        style={{ 
                          background: 'var(--bg-slate-50)', 
                          borderColor: 'var(--border-slate-300)'
                        }}
                        onClick={() => {
                          if (isSaving) return;
                          setIsSaving(true);
                          // TAP MUST NOT WAIT ON THE NETWORK (owner report Dec 7 2026, video:
                          // "I am still stuck on the device registration dialogue"). Choosing
                          // an existing device is a purely LOCAL decision: the identifier goes
                          // into storage and boot resumes. This handler used to await
                          // UserDevice.update before doing anything, and on a fresh sign-in
                          // that write has no settled auth yet or sits in the throttler queue,
                          // so the tap appeared dead, isSaving then swallowed every later tap,
                          // and onOpenChange is a deliberate no-op so the panel could not be
                          // closed either. last_active_at is bookkeeping, so it is written in
                          // the background and a failure only logs.
                          try {
                            localStorage.setItem(DEVICE_ID_KEY, device.device_identifier);
                            localStorage.setItem(`rxdeliver_device_registered_${device.device_identifier}`, 'true');
                          } catch (storageError) {
                            console.warn('[DeviceChooser] could not persist device id:', storageError?.message);
                          }
                          Promise.resolve()
                            .then(() => base44.entities.UserDevice.update(device.id, {
                              last_active_at: new Date().toISOString()
                            }))
                            .catch((error) => console.warn('[DeviceChooser] last_active_at write failed (non-blocking):', error?.message || error));
                          console.log('✅ Device selected:', device);
                          completeRegistration(device);
                        }}
                      >
                        <div className="flex items-center gap-2 flex-1">
                          {getDeviceIcon(device.device_info?.device_type)}
                          <div className="flex-1">
                            <div className="font-medium text-body">{device.device_name}</div>
                            <div className="text-xs text-soft">
                              {displayOS} • {lastActive}
                            </div>
                          </div>
                          {device.is_primary_tracker && (
                            <CheckCircle className="w-4 h-4 text-green-600" />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <Button
                variant="outline"
                onClick={() => setIsCreatingNew(true)}
                className="w-full"
                disabled={isSaving}
                style={{ borderColor: 'var(--border-slate-300)' }} className="text-body bg-surface"
              >
                Register New Device
              </Button>
            </>
          )}

          {(isCreatingNew || existingDevices.length === 0) && (
            <>
              <div className="space-y-2">
                <Label htmlFor="deviceName" className="text-body-2">Device Name</Label>
                <Input
                  id="deviceName"
                  value={newDeviceName}
                  onChange={(e) => setNewDeviceName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newDeviceName.trim() && !isSaving) {
                      e.preventDefault();
                      handleCreateNewDevice();
                    }
                  }}
                  placeholder="e.g., My iPhone 15 Pro"
                  className="placeholder:text-slate-500 dark:text-slate-400 text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}
                />
              </div>

              {/* Only show primary tracker option for drivers (not dispatchers) */}
              {currentUser?.app_roles?.includes('driver') && (
                <div className="flex items-center space-x-2 p-3 rounded-lg" style={{ background: 'var(--bg-slate-50)' }}>
                  <input
                    type="checkbox"
                    id="isPrimary"
                    checked={isPrimaryTracker}
                    onChange={(e) => setIsPrimaryTracker(e.target.checked)}
                    className="h-4 w-4"
                  />
                  <Label htmlFor="isPrimary" className="text-sm cursor-pointer text-body-2">
                    Set as primary tracker
                    <span className="block text-xs mt-1 text-soft">
                      Only the primary device updates your location on the map
                    </span>
                  </Label>
                </div>
              )}

              {existingDevices.length > 0 && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setIsCreatingNew(false);
                    setSelectedDeviceId(null);
                  }}
                  className="w-full text-body bg-surface" style={{ borderColor: 'var(--border-slate-300)' }}
                >
                  Back to Device List
                </Button>
              )}

              <Button
                onClick={handleCreateNewDevice}
                disabled={!newDeviceName.trim() || isSaving}
                className="w-full"
              >
                {isSaving ? 'Creating...' : 'Register Device'}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}