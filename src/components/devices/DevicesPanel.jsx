/**
 * DevicesPanel — shared device management UI.
 * Used by both pages/DeviceSettings (fullscreen) and pages/Settings (dialog).
 */
import React, { useState, useEffect, useRef } from 'react';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Smartphone, Tablet, Monitor, CheckCircle, Trash2, Edit2,
  Plus, MapPin, ShieldCheck, RefreshCw,
} from 'lucide-react';
import { toast } from 'sonner';
import { getLocationProvider } from '@/components/utils/locationProviders';
import DeviceForm from '@/components/devices/DeviceForm';
import { getAppShell, getAppShellLabel } from '@/components/utils/deviceUtils';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import {
  classifyDeviceHost, summarizeUserDevices, domainStatus,
} from '@/components/devices/deviceDomainStatus';
import { userHasRole, isAppOwner } from '@/components/utils/userRoles';
// InkbirdBleLog moved to Admin Utilities - BLE Diag tab

const DEVICE_ID_KEY = 'rxdeliver_device_identifier';
// Names the App Owner has seen on this panel. A device setting whose last
// device was renamed or deleted keeps its name here so it can be re-attached
// from the dropdown instead of retyped (owner spec Dec 25 2026: "no Color (No
// devices attached to it)").
const DEVICE_NAME_REGISTRY_KEY = 'rxdeliver_device_name_registry';

// Owner spec Oct 29 2026: a preview/sandbox host is shown simply as "Preview" —
// the full base44 sandbox URL is noise in the Devices panel.
export const formatDeviceHost = (host) => {
  const h = String(host || '').trim();
  if (!h) return '';
  if (/preview|sandbox/i.test(h)) return 'Preview';
  return h;
};

export default function DevicesPanel({ currentUser, onColumnCountChange }) {
  const [devices, setDevices] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingDevice, setEditingDevice] = useState(null);
  const [currentDeviceId, setCurrentDeviceId] = useState(null);
  const [editingSettings, setEditingSettings] = useState({});
  const [deviceSettings, setDeviceSettings] = useState({});
  // OWNER REQUEST (Dec 20 2026): "as an admin I should still be able to see the
  // Copy From button when I view other users devices profiles." Copy From used to
  // key on currentDeviceId, which only ever matches the viewer's OWN device, so on
  // another user's profile the button was hidden and the panel would have refused
  // with "Current device not found". The target is now the card the button was
  // tapped on, which works identically for your own devices and for a user you are
  // inspecting as an admin.
  const [settingsTargetId, setSettingsTargetId] = useState(null);
  const [isRequestingLocationAccess, setIsRequestingLocationAccess] = useState(false);

  // ── Admin "manage another user's devices" (owner request Oct 29 2026) ──
  // An admin can pick any user and view/edit THAT user's devices without
  // logging in as them. Device rows key on UserDevice.user_id, which is the
  // auth user id, and AppUser.user_id carries the same value.
  const [targetUserId, setTargetUserId] = useState(null);
  const [users, setUsers] = useState([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const loadedUserRef = useRef(null);
  const lastSignatureRef = useRef('');
  const hostStampAttemptedRef = useRef('');
  // user_id -> { kind, count } for EVERY user, so the picker can be coloured
  // (green/yellow/red/blue) without switching to each user first.
  const [userDomainStatus, setUserDomainStatus] = useState({});
  // ── Device setting (name) census + one-device restart (owner spec Dec 25 2026) ──
  // APP OWNER ONLY. Every device row the panel knows about, system wide, so a
  // setting's device IDs are counted for real; plus the remembered names above.
  const [allDeviceRows, setAllDeviceRows] = useState([]);
  const [nameRegistry, setNameRegistry] = useState(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(DEVICE_NAME_REGISTRY_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((n) => typeof n === 'string' && n.trim()) : [];
    } catch { return []; }
  });
  const isAdminViewer = !!currentUser &&
    (currentUser.app_roles?.includes?.('admin') || currentUser.role === 'admin');

  // OWNER REQUEST (Dec 20 2026): "only the App Owner should have access to the
  // users list on the Devices editor." The roster of accounts used to open for
  // every admin; it is now App Owner only, using the same isAppOwner definition
  // as the rest of the app (platform admin PLUS the pinned owner account), so a
  // plain admin like Riyaz sees only their own devices. The backend function
  // userDevicesAdmin enforces the same rule, so this is not just a hidden
  // dropdown.
  const canPickUsers = isAppOwner(currentUser);

  // Owner directive Oct 30 2026: "Set Primary" / "Remove Primary" is a DRIVER
  // and App Owner control only — dispatchers (and store accounts) must not see
  // it. The same rule hides the primary checkbox on the device form, otherwise
  // the button could simply be re-created through Edit.
  const canSetPrimary = userHasRole(currentUser, 'driver') || isAppOwner(currentUser);

  const viewUserId = targetUserId || currentUser?.id || null;
  const isOwnDevices = !currentUser?.id || viewUserId === currentUser.id;
  const viewUser = !isOwnDevices ? users.find((u) => u.user_id === viewUserId) : null;
  const viewUserName = viewUser
    ? (viewUser.user_name || viewUser.full_name || viewUser.ETrans_Email || 'this user')
    : null;
  const devicesCacheKey = viewUserId ? `rxdeliver_devices_${viewUserId}` : null;

  // ── Device setting census (owner spec Dec 25 2026) ───────────────────────────
  // A "device setting" is the device NAME. Green = exactly one device ID is on
  // it, yellow = several device IDs share it, no colour = no device attached.
  // Counted across every device row the panel can see, so the card's "used by N"
  // line and the dropdown agree.
  const deviceSettingCensus = (() => {
    const byRowId = new Map();
    for (const r of [...allDeviceRows, ...devices]) {
      if (!r?.id) continue;
      byRowId.set(String(r.id), r);
    }
    const byName = new Map(); // name -> Set of device_identifier
    for (const r of byRowId.values()) {
      const name = String(r.device_name || '').trim();
      if (!name) continue;
      if (!byName.has(name)) byName.set(name, new Set());
      const id = String(r.device_identifier || '').trim();
      if (id) byName.get(name).add(id);
    }
    const known = new Set([...byName.keys(), ...nameRegistry.filter(Boolean)]);
    return [...known]
      .filter((n) => String(n || '').trim())
      .sort((a, b) => String(a).localeCompare(String(b)))
      .map((name) => {
        const ids = [...(byName.get(name) || [])];
        return {
          name,
          ids,
          count: ids.length,
          kind: ids.length === 0 ? 'none' : ids.length === 1 ? 'single' : 'shared'
        };
      });
  })();
  const censusForName = (name) => {
    const key = String(name || '').trim();
    return deviceSettingCensus.find((c) => c.name === key) || null;
  };

  // Remember every name that appears, so a setting with no device left still
  // shows in the dropdown (uncoloured) instead of vanishing.
  useEffect(() => {
    const names = new Set(nameRegistry);
    let changed = false;
    for (const r of [...allDeviceRows, ...devices]) {
      const n = String(r?.device_name || '').trim();
      if (n && !names.has(n)) { names.add(n); changed = true; }
    }
    if (!changed) return;
    const next = [...names];
    setNameRegistry(next);
    try { localStorage.setItem(DEVICE_NAME_REGISTRY_KEY, JSON.stringify(next)); } catch {/* best effort */}
  }, [allDeviceRows, devices, nameRegistry]);

  // Attach THIS device ID to the chosen device setting (its name).
  const handleAttachDeviceSetting = async (device, name) => {
    const target = String(name || '').trim();
    const current = String(device?.device_name || '').trim();
    if (!device?.id || !target || target === current) return;
    try {
      await updateDeviceRecord(device.id, { device_name: target });
      setDevices((prev) => prev.map((d) => (d.id === device.id ? { ...d, device_name: target } : d)));
      toast.success(`${current || 'Device'} is now on the ${target} setting`);
    } catch {
      toast.error('Failed to attach this device to that setting');
    }
  };

  // Ask ONE device to restart (owner spec Dec 25 2026, item 4). The request is a
  // stamp on the device's own row; DeviceReloadCommand on that device sees it and
  // reloads. Nothing is pushed to it, so a device that is asleep simply restarts
  // the next time it opens.
  const handleRequestDeviceReload = async (device) => {
    if (!device?.id) return;
    const stamp = new Date().toISOString();
    const who = currentUser?.email || currentUser?.id || 'owner';
    try {
      await updateDeviceRecord(device.id, { reload_requested_at: stamp, reload_requested_by: who });
      setDevices((prev) => prev.map((d) => (d.id === device.id ? { ...d, reload_requested_at: stamp, reload_requested_by: who } : d)));
      toast.success(`Restart requested for ${device.device_name}`);
    } catch {
      toast.error('Failed to request a restart for that device');
    }
  };

  // ── Data layer (owner report Oct 29 2026) ────────────────────────────────────
  // The UserDevice entity is RLS-scoped to created_by === {{user.email}}, so a
  // plain client read as an admin returns ONLY the rows that admin created —
  // which is why another user's device list came back empty. Viewing someone
  // else's devices therefore goes through the admin-only userDevicesAdmin
  // backend function (service role after an explicit app_roles check). Your own
  // devices keep the direct entity path they always had.
  const callAdminDevices = async (payload) => {
    const res = await base44.functions.invoke('userDevicesAdmin', payload);
    const data = res?.data ?? res;
    if (data?.error) throw new Error(data.error);
    return data;
  };
  const updateDeviceRecord = async (id, updates) => {
    if (isOwnDevices) return base44.entities.UserDevice.update(id, updates);
    const res = await callAdminDevices({ action: 'update', id, updates });
    return res?.device || null;
  };
  const deleteDeviceRecord = async (id) => {
    if (isOwnDevices) return base44.entities.UserDevice.delete(id);
    return callAdminDevices({ action: 'delete', id });
  };
  const createDeviceRecord = async (record) => {
    if (isOwnDevices) return base44.entities.UserDevice.create(record);
    const res = await callAdminDevices({ action: 'create', record });
    return res?.device || null;
  };

  const locationProvider = getLocationProvider();
  const isNativeBackgroundTrackingAvailable =
    locationProvider?.backgroundCapable === true && locationProvider?.isAvailable();

  // App Owner: user picker data (only fetched when the App Owner opens this panel)
  useEffect(() => {
    if (!canPickUsers) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const list = await base44.entities.AppUser.list('user_name', 200);
        if (cancelled) return;
        // Same ordering as the rest of the app's user lists: AppUser.sort_order
        // ascending (unset sorts last), name as a stable tie-break.
        setUsers((list || [])
          // Owner directive Oct 30 2026: inactive (archived/disabled) users are
          // not offered here — only active accounts appear in the roster.
          .filter((u) => u?.user_id && String(u.status || 'active').toLowerCase() !== 'inactive')
          .sort((a, b) => {
            const ao = typeof a.sort_order === 'number' && Number.isFinite(a.sort_order) ? a.sort_order : Infinity;
            const bo = typeof b.sort_order === 'number' && Number.isFinite(b.sort_order) ? b.sort_order : Infinity;
            if (ao !== bo) return ao - bo;
            return String(a.user_name || a.full_name || '').localeCompare(String(b.user_name || b.full_name || ''));
          }));
      } catch { /* picker stays limited to "me" */ }
    })();
    return () => { cancelled = true; };
  }, [canPickUsers]);

  // App-Owner-wide domain roll-up for the picker (owner request Oct 29 2026).
  useEffect(() => {
    if (!canPickUsers) { setUserDomainStatus({}); return undefined; }
    let cancelled = false;
    const loadAll = async () => {
      try {
        const res = await callAdminDevices({ action: 'listAll' });
        const all = Array.isArray(res?.devices) ? res.devices : [];
        const byUser = new Map();
        for (const d of all) {
          if (!d?.user_id) continue;
          if (!byUser.has(d.user_id)) byUser.set(d.user_id, []);
          byUser.get(d.user_id).push(d);
        }
        const next = {};
        for (const [uid, list] of byUser.entries()) {
          next[uid] = { kind: summarizeUserDevices(list), count: list.length };
        }
        if (!cancelled) {
          setUserDomainStatus(next);
          // The same rows feed the device-setting census below — no extra read.
          setAllDeviceRows(all);
        }
      } catch (_) { /* picker simply stays uncoloured */ }
    };
    loadAll();
    return () => { cancelled = true; };
  }, [canPickUsers, refreshTick]);

  // Live updates (owner request Oct 29 2026) — FLICKER FIX (owner report
  // Oct 29 2026, 23:11): the first version bumped a refresh tick, which re-ran
  // the whole load — spinner on, list cleared, refetched — so every WS event
  // blanked and rebuilt the panel. Now an event is PATCHED straight into the
  // list: one record replaced/inserted/removed, no fetch, no spinner, and a
  // no-op event (e.g. a last_active_at heartbeat that changed nothing visible)
  // returns the previous array so React skips the render entirely.
  useEffect(() => {
    if (!viewUserId) return undefined;
    let unsubscribe = null;
    try {
      unsubscribe = base44.entities.UserDevice.subscribe((event) => {
        const type = event?.type;
        const row = event?.data;
        if (!row?.id) return;
        if (row.user_id && String(row.user_id) !== String(viewUserId)) return;
        setDevices((prev) => {
          const idx = prev.findIndex((d) => d.id === row.id);
          if (type === 'delete') return idx < 0 ? prev : prev.filter((d) => d.id !== row.id);
          if (idx < 0) return [row, ...prev];
          const merged = { ...prev[idx], ...row };
          const before = prev[idx];
          const unchanged =
            merged.device_name === before.device_name &&
            merged.status === before.status &&
            merged.is_primary_tracker === before.is_primary_tracker &&
            (merged.host || merged.device_info?.host) === (before.host || before.device_info?.host) &&
            merged.device_info?.device_type === before.device_info?.device_type &&
            merged.last_active_minute_key === before.last_active_minute_key;
          // last_active_at alone still updates the "last active" label, so it is
          // compared at minute granularity instead of being ignored outright.
          const minuteKey = String(merged.last_active_at || '').slice(0, 16);
          if (unchanged && minuteKey === String(before.last_active_at || '').slice(0, 16)) return prev;
          const next = prev.slice();
          next[idx] = merged;
          return next;
        });
      });
    } catch (_) { /* WS unavailable → manual Refresh still works */ }
    return () => { try { unsubscribe?.(); } catch (_) {} };
  }, [viewUserId]);

  useEffect(() => {
    if (!viewUserId) return undefined;
    const cacheKey = `rxdeliver_devices_${viewUserId}`;
    let cancelled = false;
    // Fresh user switch → blank slate + spinner. Same user (manual Refresh) →
    // quiet in-place refresh: keep the list on screen the whole time.
    const isFreshView = loadedUserRef.current !== viewUserId;

    const load = async () => {
      if (isFreshView) {
        setIsLoading(true);
        setDevices([]);            // never show the previous user's devices
        setCurrentDeviceId(null);
        try {
          const cached = localStorage.getItem(cacheKey);
          if (cached) {
            const c = JSON.parse(cached);
            if (Array.isArray(c) && c.length) setDevices(c);
          }
        } catch {}
      }
      try {
        const list = isOwnDevices
          ? await base44.entities.UserDevice.filter({ user_id: viewUserId })
          : ((await callAdminDevices({ action: 'list', userId: viewUserId }))?.devices || []);
        if (cancelled) return;
        const next = list || [];
        // Only replace state when something actually changed — identical data
        // must not re-render the panel.
        const sig = next
          .map((d) => [d.id, d.device_name, d.status, d.is_primary_tracker, d.last_active_at, d.host || d.device_info?.host, d.device_info?.device_type, d.device_identifier].join('|'))
          .sort()
          .join('~');
        setDevices((prev) => (prev.length === next.length && sig === lastSignatureRef.current ? prev : next));
        lastSignatureRef.current = sig;
        try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch (_) {}
        // Own devices: the "Current" badge + Use Here depend on the local id.
        const storedId = localStorage.getItem(DEVICE_ID_KEY);
        if (storedId) {
          const cur = next.find((d) => d.device_identifier === storedId);
          if (cur) setCurrentDeviceId(cur.id);
        }
        // Domain self-stamp: if THIS device's record has no host yet, write it
        // now instead of waiting for the 5-minute up-sync. Attempted at most
        // once per device+host per panel session so it can never loop.
        if (storedId) {
          let host = null;
          try { host = window.location.hostname || null; } catch (_) {}
          const own = next.find((d) => d.device_identifier === storedId);
          // Shell stamp (owner request Dec 12 2026): the runtime shell this device
          // is running in, so existing devices pick it up without re-registering.
          let shell = null;
          try { shell = getAppShell(); } catch (_) {}
          const stampKey = `${storedId}:${host}:${shell}`;
          const ownHost = own?.host || own?.device_info?.host;
          const ownShell = own?.shell || own?.device_info?.shell;
          const hostNeeds = own?.id && host && ownHost !== host;
          const shellNeeds = own?.id && shell && ownShell !== shell;
          if (own?.id && (hostNeeds || shellNeeds) && hostStampAttemptedRef.current !== stampKey) {
            hostStampAttemptedRef.current = stampKey;
            // Backend stamp: works even when the device's record was created by
            // another account (RLS would silently reject a direct update).
            base44.functions.invoke('stampDeviceHost', {
              deviceIdentifier: storedId,
              ...(host ? { host } : {}),
              ...(shell ? { shell } : {}),
            }).then(() => {
              setDevices((prev) => prev.map((d) => d.id === own.id
                ? { ...d, ...(host ? { host } : {}), ...(shell ? { shell } : {}), device_info: { ...(d.device_info || {}), ...(host ? { host } : {}), ...(shell ? { shell } : {}) } }
                : d));
            }).catch(() => {});
          }
        }
      } catch { if (isFreshView) toast.error('Failed to load devices'); }
      finally { if (!cancelled) setIsLoading(false); loadedUserRef.current = viewUserId; }
    };
    load();
    return () => { cancelled = true; };
  }, [viewUserId, refreshTick]);

  const handleDeleteDevice = async (device) => {
    if (!confirm(`Delete "${device.device_name}"?`)) return;
    try {
      await deleteDeviceRecord(device.id);
      setDevices((prev) => {
        const u = prev.filter((d) => d.id !== device.id);
        if (devicesCacheKey) localStorage.setItem(devicesCacheKey, JSON.stringify(u));
        return u;
      });
      if (device.id === currentDeviceId) { localStorage.removeItem(DEVICE_ID_KEY); setCurrentDeviceId(null); }
      toast.success('Device deleted');
    } catch { toast.error('Failed to delete device'); }
  };

  const handleSetPrimary = async (device) => {
    try {
      await Promise.all(
        devices.filter((d) => d.is_primary_tracker && d.id !== device.id)
          .map((d) => updateDeviceRecord(d.id, { is_primary_tracker: false }))
      );
      await updateDeviceRecord(device.id, { is_primary_tracker: true, status: 'active' });
      setDevices((prev) => prev.map((d) => ({
        ...d,
        is_primary_tracker: d.id === device.id,
        status: d.id === device.id ? 'active' : d.status,
      })));
      toast.success('Primary tracker updated');
    } catch { toast.error('Failed to set primary tracker'); }
  };

  const handleClearPrimary = async (device) => {
    try {
      await updateDeviceRecord(device.id, { is_primary_tracker: false });
      setDevices((prev) => prev.map((d) => d.id === device.id ? { ...d, is_primary_tracker: false } : d));
      toast.success('Primary tracker removed');
    } catch { toast.error('Failed to remove primary tracker'); }
  };

  const handleToggleDeviceStatus = async (device) => {
    const nextStatus = device.status === 'inactive' ? 'active' : 'inactive';
    const updates = { status: nextStatus, ...(nextStatus === 'inactive' ? { is_primary_tracker: false } : {}) };
    try {
      await updateDeviceRecord(device.id, updates);
      setDevices((prev) => prev.map((d) => d.id === device.id ? { ...d, ...updates } : d));
      if (device.id === currentDeviceId && nextStatus === 'inactive') {
        localStorage.removeItem(DEVICE_ID_KEY); setCurrentDeviceId(null);
      }
      toast.success(nextStatus === 'active' ? 'Device enabled' : 'Device disabled');
    } catch { toast.error('Failed to update device status'); }
  };

  const handleApplySettings = async (device) => {
    try {
      const pending = deviceSettings[device.id] || {};
      if (!Object.keys(pending).length) { toast.info('No changes to save'); return; }
      if (pending.device_name !== undefined && !pending.device_name.trim()) {
        toast.error('Device name cannot be empty'); return;
      }
      const updates = { ...pending, ...(pending.status === 'inactive' ? { is_primary_tracker: false } : {}) };
      await updateDeviceRecord(device.id, updates);
      setDevices((prev) => prev.map((d) => d.id === device.id ? { ...d, ...updates } : d));
      if (device.id === currentDeviceId && updates.status === 'inactive') {
        localStorage.removeItem(DEVICE_ID_KEY); setCurrentDeviceId(null);
      }
      setEditingSettings((p) => ({ ...p, [device.id]: false }));
      setDeviceSettings((p) => ({ ...p, [device.id]: {} }));
      toast.success('Device settings saved');
    } catch { toast.error('Failed to save device settings'); }
  };

  const handleApplyDeviceSettings = async (sourceDevice) => {
    try {
      const target = devices.find((d) => d.id === settingsTargetId);
      if (!target) { toast.error('Device not found'); return; }
      const updates = {
        device_identifier: target.device_identifier,
        device_name: target.device_name,
        device_type: sourceDevice.device_info?.device_type,
        device_info: sourceDevice.device_info,
      };
      await updateDeviceRecord(settingsTargetId, updates);
      setDevices((prev) => prev.map((d) => d.id === settingsTargetId ? { ...d, ...updates } : d));
      setSettingsTargetId(null);
      toast.success(`Applied settings from ${sourceDevice.device_name}`);
    } catch { toast.error('Failed to apply device settings'); }
  };

  const handleSwitchToDeviceProfile = async (device) => {
    try {
      localStorage.setItem(DEVICE_ID_KEY, device.device_identifier);
      localStorage.setItem(`rxdeliver_device_registered_${device.device_identifier}`, 'true');
      await updateDeviceRecord(device.id, { last_active_at: new Date().toISOString() });
      setCurrentDeviceId(device.id);
      toast.success(`Now using ${device.device_name}`);
      window.location.reload();
    } catch { toast.error('Failed to switch device profile'); }
  };

  const handleFormSubmit = async (deviceData, deviceId) => {
    try {
      // BUGFIX (2026-08-17): DeviceForm sets `unset_other_primary: true` when
      // the user checks "Primary" on a device that wasn't already primary —
      // but this handler previously ignored that flag entirely, so the OLD
      // primary device's is_primary_tracker flag was NEVER cleared. Result:
      // multiple devices could simultaneously be flagged primary, each one
      // independently passing the isPrimaryDevice check in locationTracker.jsx
      // and firing GPS/heartbeat writes — exactly the "phantom location
      // update from a device that shouldn't be tracking" symptom.
      const { unset_other_primary, ...cleanDeviceData } = deviceData;

      if (unset_other_primary) {
        const othersToDemote = devices.filter((d) => d.is_primary_tracker && d.id !== deviceId);
        if (othersToDemote.length > 0) {
          await Promise.all(
            othersToDemote.map((d) => updateDeviceRecord(d.id, { is_primary_tracker: false }))
          );
        }
      }

      if (deviceId) {
        await updateDeviceRecord(deviceId, cleanDeviceData);
        setDevices((prev) => prev.map((d) => {
          if (d.id === deviceId) return { ...d, ...cleanDeviceData };
          if (unset_other_primary && d.is_primary_tracker) return { ...d, is_primary_tracker: false };
          return d;
        }));
        toast.success('Device updated');
      } else {
        const newDevice = await createDeviceRecord({
          ...cleanDeviceData,
          // Admin managing someone else's devices → the record belongs to THEM.
          user_id: viewUserId,
          user_name: isOwnDevices ? (currentUser?.user_name || currentUser?.full_name || '') : (viewUser?.user_name || viewUser?.full_name || ''),
          device_identifier: crypto.randomUUID(),
          last_active_at: new Date().toISOString(),
          status: 'active',
        });
        setDevices((prev) => {
          const next = unset_other_primary
            ? prev.map((d) => d.is_primary_tracker ? { ...d, is_primary_tracker: false } : d)
            : prev;
          return [...next, newDevice];
        });
        toast.success('Device created');
      }
      setShowForm(false); setEditingDevice(null);
    } catch { toast.error('Failed to save device'); }
  };

  const handleRequestLocationAccess = async () => {
    if (!isNativeBackgroundTrackingAvailable || isRequestingLocationAccess) return;
    setIsRequestingLocationAccess(true);
    try {
      await locationProvider.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000, maximumAge: 0, requestPermissions: true });
      toast.success('Location access requested. Choose "Allow all the time / Always Allow".');
    } catch (error) {
      toast.error(error?.message || 'Location permission request was not completed');
    } finally { setIsRequestingLocationAccess(false); }
  };

  const getDeviceIcon = (type) => {
    if (type === 'Tablet') return <Tablet className="w-5 h-5" />;
    if (type === 'Desktop') return <Monitor className="w-5 h-5" />;
    return <Smartphone className="w-5 h-5" />;
  };

  // ── Card columns (owner request Oct 30 2026) ────────────────────────────────
  // The dialog width follows how many cards actually fit on one row: one card
  // gives a single-card panel, three cards fill a triple-width panel. Columns
  // are capped by the main content area (viewport minus the live sidebar) and by
  // how many cards this user has, then reported up to Settings via
  // onColumnCountChange so the dialog can size itself.
  const CARD_MIN_PX = 352;        // 22rem — narrowest a card may get
  const CARD_TARGET_PX = 400;     // 25rem — card width the panel aims for
  const SINGLE_COLUMN_PANEL_PX = 560; // 35rem — same as the one-card panel before
  const layoutRef = useRef({ columns: 1, widthPx: 576 });
  const GRID_GAP_PX = 12;    // gap-3
  const [columns, setColumns] = useState(1);

  useEffect(() => {
    const measure = () => {
      let sidebar = 0;
      try {
        const el = document.querySelector('.app-sidebar');
        const r = el?.getBoundingClientRect();
        if (r && r.width > 40 && r.left > -2) sidebar = Math.round(r.right);
      } catch (_) { sidebar = 0; }
      const vw = window.innerWidth || 1280;
      // OWNER REPORT Nov 5 2026: the Devices dialog "does not quite fit on a
      // mobile device screen width for narrower screens". The panel width was
      // computed from a 352px card minimum and a 560px single-column panel, both
      // wider than a phone, so the dialog overflowed the viewport horizontally.
      // Narrow screens now get a smaller card minimum and every width is capped
      // to the viewport itself.
      // OWNER REPORT (Dec 5 2026): on a phone the panel still overflowed the
      // screen. The dialog adds 24px of its own padding, so a phone now gets ONE
      // column and a width that leaves that padding room instead of 48px of slack.
      const isPhone = vw < 640;
      const minCardPx = vw < 400 ? 220 : (vw < 480 ? 250 : CARD_MIN_PX);
      const viewportCapPx = Math.max(260, vw - 16);
      const avail = Math.max(240, Math.min(viewportCapPx, vw - sidebar - 48));
      const fit = Math.max(1, Math.floor((avail + GRID_GAP_PX) / (minCardPx + GRID_GAP_PX)));
      const wanted = isPhone ? 1 : Math.min(3, fit, Math.max(1, devices.length || 1));
      // Exact dialog width for those columns: one card keeps the old
      // single-card panel width, two and three get CARD_TARGET_PX cards plus the
      // gaps and panel padding, never wider than the main content area.
      const targetCardPx = vw < 480 ? Math.max(minCardPx, Math.min(CARD_TARGET_PX, avail - 40)) : CARD_TARGET_PX;
      const basePx = wanted === 1
        ? Math.min(SINGLE_COLUMN_PANEL_PX, targetCardPx + 40)
        : wanted * targetCardPx + (wanted - 1) * GRID_GAP_PX + 40;
      const widthPx = isPhone ? Math.max(280, vw - 32) : Math.min(avail, basePx, viewportCapPx);
      setColumns(wanted);
      layoutRef.current = { columns: wanted, widthPx: Math.round(widthPx) };
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [devices.length]);

  useEffect(() => {
    // grow the panel only when BOTH the column count and the width are settled,
    // so the dialog never jumps mid-measure
    if (typeof onColumnCountChange === 'function') {
      onColumnCountChange({ columns, widthPx: layoutRef.current.widthPx });
    }
  }, [columns, onColumnCountChange]);

  const sortedDevices = [...devices].sort((a, b) => {
    if (a.id === currentDeviceId) return -1;
    if (b.id === currentDeviceId) return 1;
    if (a.is_primary_tracker && !b.is_primary_tracker) return -1;
    if (!a.is_primary_tracker && b.is_primary_tracker) return 1;
    return new Date(b.last_active_at || 0) - new Date(a.last_active_at || 0);
  });

  if (isLoading) return (
    <div className="animate-pulse space-y-3 p-1">
      <div className="h-20 bg-slate-100 dark:bg-slate-800 rounded-xl" />
      <div className="h-20 bg-slate-100 dark:bg-slate-800 rounded-xl" />
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Toolbar: user picker (App Owner only) + Add Device + Refresh share one row
          (owner request Oct 29 2026 — the picker no longer spans the panel). */}
      <div className="flex flex-wrap items-center gap-2 w-full min-w-0 max-w-full">
        {canPickUsers && (() => {
          // Owner request Oct 29 2026: the "View devices for" list is colour
          // coded by domain migration — green (all devices on the new domain),
          // yellow (more than one device, at least one not migrated), red (none
          // migrated), blue (preview), neutral (no domain recorded yet). A
          // native <select> cannot colour its options, so this is a Radix
          // Select whose items render as real DOM.
          const selectedId = viewUserId || currentUser?.id || '';
          const selectedKind = userDomainStatus[selectedId]?.kind || 'unknown';
          const selectedStyle = domainStatus(selectedKind);
          const pickerUsers = [
            { user_id: currentUser?.id, name: `Me${currentUser?.user_name ? ` (${currentUser.user_name})` : ''}`, roles: currentUser?.app_roles },
            ...users
              .filter((u) => u.user_id !== currentUser?.id)
              .map((u) => ({
                user_id: u.user_id,
                name: u.user_name || u.full_name || u.ETrans_Email || 'Unnamed user',
                roles: u.app_roles,
              })),
          ].filter((u) => u.user_id);

          return (
            <Select
              value={selectedId}
              onValueChange={(value) => {
                const next = value === currentUser?.id ? null : value;
                setTargetUserId(next);
                setEditingSettings({});
                setDeviceSettings({});
                setShowForm(false);
                setEditingDevice(null);
              }}
            >
              <SelectTrigger
                aria-label="View devices for"
                className={`flex-1 basis-0 !min-w-0 overflow-hidden h-9 px-2 text-sm border rounded-md bg-surface border-slate-300 dark:border-slate-600 dark:bg-slate-800 ${selectedStyle.rowText}`}
              >
                <SelectValue placeholder="View devices for" />
              </SelectTrigger>
              <SelectContent className="max-h-[22rem]">
                {pickerUsers.map((u) => {
                  const info = userDomainStatus[u.user_id];
                  const style = domainStatus(info?.kind || 'unknown');
                  return (
                    <SelectItem
                      key={u.user_id}
                      value={u.user_id}
                      className={`${style.rowBg} focus:bg-accent/60`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${style.dot}`} aria-hidden="true" />
                        <span className={`truncate ${style.rowText}`}>
                          {u.name}
                          {u.roles?.length ? ` — ${u.roles.join(', ')}` : ''}
                        </span>
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          );
        })()}
        <Button
          size="sm"
          title={!isOwnDevices ? `Add a device to ${viewUserName}'s account` : 'Add a device to your account'}
          className="shrink-0 h-9 w-9 p-0 min-[380px]:w-auto min-[380px]:px-2.5 gap-1.5 bg-blue-600 hover:bg-blue-700 text-white"
          onClick={() => { setEditingDevice(null); setShowForm(true); }}
        >
          <Plus className="w-4 h-4 shrink-0" /> <span className="hidden min-[380px]:inline truncate">Add Device</span>
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="shrink-0 h-9 w-9 p-0 border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body"
          title="Refresh devices"
          aria-label="Refresh devices"
          disabled={isRefreshing}
          onClick={() => { setIsRefreshing(true); setRefreshTick((t) => t + 1); setTimeout(() => setIsRefreshing(false), 1200); }}
        >
          <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
        </Button>
      </div>

      {!isOwnDevices && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400 break-words min-w-0">
          Showing {viewUserName}'s devices. Edits, primary flags, disables and deletes apply to their account.
        </p>
      )}

      {/* Background GPS */}
      {isNativeBackgroundTrackingAvailable && (
        <Card className="bg-surface border-slate-300 dark:border-slate-600">
          <CardHeader className="pb-3 min-w-0">
            <CardTitle className="text-base font-semibold flex items-center gap-2 text-body-2">
              <ShieldCheck className="w-4 h-4" /> Background GPS Setup
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 min-w-0">
            <p className="text-sm text-soft">
              Tap below, then allow full background access when prompted.
            </p>
            <Button
              size="sm"
              className="gap-1.5 h-9 w-full sm:w-auto max-w-full px-2.5 bg-blue-600 hover:bg-blue-700 text-white !min-w-0"
              onClick={handleRequestLocationAccess}
              disabled={isRequestingLocationAccess}
            >
              <MapPin className="w-4 h-4 shrink-0" />
              <span className="truncate">{isRequestingLocationAccess ? 'Requesting...' : 'Request Background GPS Access'}</span>
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Device Form */}
      {showForm && (
        <DeviceForm
          device={editingDevice}
          existingDevices={devices}
          canSetPrimary={canSetPrimary}
          onSubmit={handleFormSubmit}
          onCancel={() => { setShowForm(false); setEditingDevice(null); }}
        />
      )}

      {/* Device cards — column count measured against the main content area */}
      <div
        className="grid gap-3 items-start justify-center w-full max-w-full min-w-0"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
      {sortedDevices.map((device) => {
        const displayOS = device.device_info?.os === 'Linux' ? 'Android' : device.device_info?.os;
        const lastActive = device.last_active_at ? new Date(device.last_active_at).toLocaleString() : 'Never';
        // "Current" only means something on your OWN device list.
        const isCurrent = isOwnDevices && device.id === currentDeviceId;
        // Which shell this device runs (owner request Dec 12 2026): APK, PWA or a
        // plain browser tab. A record written before this existed shows the live
        // value for the device you are on, and nothing for other devices until
        // their next boot stamps it. Declared AFTER isCurrent on purpose: reading
        // it first is a TDZ crash that the build does not catch.
        const recordedShell = device.shell || device.device_info?.shell || null;
        const shellLabel = recordedShell
          ? getAppShellLabel(recordedShell)
          : (isCurrent ? getAppShellLabel() : null);
        const deviceHost = device.host || device.device_info?.host
          || (isCurrent ? (() => { try { return window.location.hostname; } catch (_) { return ''; } })() : '')
          || '';

        // Owner request Oct 29 2026: cards use the SAME colour language as the
        // picker — green on the new domain, yellow partial, red not migrated,
        // blue preview, neutral when no domain is recorded yet.
        const deviceKind = classifyDeviceHost(deviceHost);
        const deviceStyle = domainStatus(deviceKind);

        return (
          <Card key={device.id} className={`border border-l-4 min-w-0 overflow-hidden ${deviceStyle.card}`}>
            <CardHeader className="pb-3">
              <div className="flex items-start justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 sm:gap-3 min-w-0">
                  <span className="shrink-0">{getDeviceIcon(device.device_info?.device_type)}</span>
                  <div className="min-w-0">
                    <p className="text-base font-semibold text-body break-words">
                      {device.device_name}
                      {isCurrent && <Badge className="ml-2 bg-blue-500 text-white text-xs">Current</Badge>}
                    </p>
                    <p className="text-sm text-soft break-words">
                      {displayOS} · <span className="font-semibold">{shellLabel || 'Shell not recorded'}</span> · {lastActive}
                    </p>
                    {/* Owner request Oct 30 2026: one line, "Domain: <badge>" —
                        the status badge lives here instead of beside the name.
                        The raw host stays available as a hover title. */}
                    <p className="text-xs text-soft flex items-center gap-1.5 flex-wrap">
                      <span>Domain:</span>
                      <Badge
                        title={deviceHost || 'No domain recorded yet'}
                        className={`text-[10px] ${deviceStyle.chip}`}>
                        {deviceStyle.shortLabel || deviceStyle.label}
                      </Badge>
                    </p>
                  </div>
                </div>
                {device.is_primary_tracker && (
                  <Badge className="shrink-0 bg-green-100 text-green-800 dark:bg-green-900/50 dark:text-green-200 dark:border dark:border-green-700/60 gap-1 text-xs">
                    <CheckCircle className="w-3 h-3" /> Primary
                  </Badge>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              {/* OWNER SPEC (Dec 25 2026), APP OWNER ONLY:
                  1) the individual device ID using this device setting, above the
                     Status section, plus the other IDs on the same setting;
                  2) a colour-coded picker of every other device setting —
                     green = one device ID on it, yellow = several, no colour = none;
                  3) picking one attaches THIS device ID to that setting;
                  4) restart just this device now, or leave it to restart on its own. */}
              {canPickUsers && (() => {
                const census = censusForName(device.device_name);
                const ownId = String(device.device_identifier || '');
                const otherIds = (census?.ids || []).filter((id) => id !== ownId);
                const reqMs = device.reload_requested_at ? new Date(device.reload_requested_at).getTime() : 0;
                const ackMs = device.reload_ack_at ? new Date(device.reload_ack_at).getTime() : 0;
                const waiting = reqMs > 0 && reqMs > ackMs;
                const ackLabel = (() => {
                  if (waiting) return 'Restart requested, waiting for the device';
                  if (ackMs) {
                    try { return `Restarted ${new Date(ackMs).toLocaleTimeString('en-US', { timeZone: 'America/Edmonton', hour: 'numeric', minute: '2-digit' })}`; } catch { return 'Restarted'; }
                  }
                  return 'No restart requested — it will restart on its own';
                })();
                return (
                  <div className="rounded-lg border p-2 space-y-1.5 border-slate-300 dark:border-slate-600" style={{ background: 'var(--bg-slate-50)' }}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wide text-soft">Device ID</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-1.5 text-[11px] text-body"
                        onClick={() => {
                          try { navigator.clipboard?.writeText(ownId); toast.success('Device ID copied'); } catch { toast.error('Could not copy the device ID'); }
                        }}>Copy</Button>
                    </div>
                    <p className="font-mono text-[11px] leading-4 break-all text-body">{ownId || 'no device ID recorded'}</p>
                    <p className="text-[11px] text-soft">
                      Setting <span className="font-semibold text-body">{device.device_name}</span>
                      {' · '}
                      {census ? (census.count === 1 ? 'used by 1 device ID' : `used by ${census.count} device IDs`) : 'used by 1 device ID'}
                      {otherIds.length > 0 && (
                        <span className="block font-mono text-[10px] break-all">{otherIds.join(', ')}</span>
                      )}
                    </p>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-soft shrink-0">Attach to:</span>
                      <Select value="" onValueChange={(name) => handleAttachDeviceSetting(device, name)}>
                        <SelectTrigger className="h-7 text-[11px] flex-1 min-w-0">
                          <SelectValue placeholder="Choose a device setting" />
                        </SelectTrigger>
                        <SelectContent>
                          {deviceSettingCensus
                            .filter((c) => c.name !== String(device.device_name || '').trim())
                            .map((c) => (
                              <SelectItem key={c.name} value={c.name}>
                                <span className="flex items-center gap-2">
                                  <span
                                    className="inline-block w-2 h-2 rounded-full shrink-0"
                                    style={{
                                      background: c.kind === 'single' ? '#16a34a' : c.kind === 'shared' ? '#eab308' : 'transparent',
                                      border: c.kind === 'none' ? '1px solid var(--border-slate-400)' : 'none'
                                    }} />
                                  <span className="truncate">{c.name}</span>
                                  <span className="text-[10px] text-soft shrink-0">
                                    {c.count === 0 ? 'no devices' : c.count === 1 ? '1 device' : `${c.count} devices`}
                                  </span>
                                </span>
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-soft">{ackLabel}</span>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-[11px] gap-1 shrink-0 border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body"
                        title="Ask this one device to restart and reload with fresh data"
                        onClick={() => handleRequestDeviceReload(device)}>
                        <RefreshCw className="w-3 h-3" /> Restart
                      </Button>
                    </div>
                  </div>
                );
              })()}
              {editingSettings[device.id] ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-3 p-2 rounded-lg" style={{ background: 'var(--bg-slate-50)' }}>
                    <label className="text-sm font-medium flex-shrink-0 text-body">Name</label>
                    <input
                      type="text"
                      value={deviceSettings[device.id]?.device_name ?? device.device_name}
                      onChange={(e) => setDeviceSettings((p) => ({ ...p, [device.id]: { ...p[device.id], device_name: e.target.value } }))}
                      placeholder={device.device_name}
                      className="flex-1 px-2 py-1 rounded text-sm border min-w-0 text-body bg-surface border-slate-300 dark:border-slate-600"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 p-2 rounded-lg" style={{ background: 'var(--bg-slate-50)' }}>
                    <label className="text-sm font-medium flex-shrink-0 text-body">Domain</label>
                    <span className="text-sm text-soft break-all text-right">{formatDeviceHost(deviceHost) || 'not recorded yet'}</span>
                  </div>
                  <div className="flex items-center justify-between p-2 rounded-lg" style={{ background: 'var(--bg-slate-50)' }}>
                    <label className="text-sm font-medium text-body">Status</label>
                    <select
                      value={deviceSettings[device.id]?.status ?? device.status}
                      onChange={(e) => setDeviceSettings((p) => ({ ...p, [device.id]: { ...p[device.id], status: e.target.value } }))}
                      className="px-2 py-1 rounded text-sm border bg-surface border-slate-300 dark:border-slate-600"
                    >
                      <option value="active">Active</option>
                      <option value="inactive">Inactive</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 text-sm px-2 py-1 rounded-lg text-label" style={{ background: 'var(--bg-slate-50)' }}>
                  <span>Status: <span className="font-semibold">{device.status === 'active' ? 'Active' : 'Inactive'}</span></span>
                  {/* OWNER REQUEST (Dec 20 2026): "Maybe we can strip it down to just
                      the Trashcan icon no text and place it far right on the same row
                      as the Status label." Delete used to sit in its own row under the
                      action grid, which pushed it onto a second line on desktop. It is
                      now an icon-only button at the right end of the Status row, so the
                      four action buttons keep one row on desktop and a 2x2 grid on
                      phones. Disabled when it is the only device on the account. */}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 shrink-0 p-0 text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-950/40 disabled:opacity-40"
                    title={devices.length === 1 ? 'The only device on this account cannot be deleted' : 'Delete device'}
                    aria-label="Delete device"
                    onClick={() => handleDeleteDevice(device)}
                    disabled={devices.length === 1}
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>
              )}

              <div className="flex gap-1.5 flex-wrap">
                {editingSettings[device.id] ? (
                  <>
                    <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700 gap-1" onClick={() => handleApplySettings(device)}>
                      <CheckCircle className="w-3 h-3" /> Apply
                    </Button>
                    <Button variant="outline" size="sm" className="h-8 border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => {
                      setEditingSettings((p) => ({ ...p, [device.id]: false }));
                      setDeviceSettings((p) => ({ ...p, [device.id]: {} }));
                    }}>Cancel</Button>
                  </>
                ) : (
                  <>
                    {/* Owner spec Oct 29 2026: the four action buttons share ONE row
                        and stretch evenly to fill the card. Owner Dec 20 2026 moved
                        Delete up into the Status row as an icon-only button, so this
                        grid is the whole action row: one row of four on desktop, a
                        2x2 block on phones. */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 w-full min-w-0">
                      <Button variant="outline" size="sm" className="gap-1 w-full !min-w-0 px-1.5 h-8 text-[11px] border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => setEditingSettings((p) => ({ ...p, [device.id]: true }))}>
                        <Edit2 className="w-3 h-3 shrink-0" /> <span className="truncate">Edit</span>
                      </Button>
                      {isOwnDevices && !isCurrent && device.status !== 'inactive' && (
                        <Button variant="outline" size="sm" className="gap-1 w-full !min-w-0 px-1.5 h-8 text-[11px] border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => handleSwitchToDeviceProfile(device)}>
                          <CheckCircle className="w-3 h-3 shrink-0" /> <span className="truncate">Use Here</span>
                        </Button>
                      )}
                      {devices.length > 1 && (isOwnDevices ? isCurrent : isAdminViewer) && (
                        <Button variant="outline" size="sm" className="gap-1 w-full !min-w-0 px-1.5 h-8 text-[11px] border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => setSettingsTargetId(device.id)}>
                          <Edit2 className="w-3 h-3 shrink-0" /> <span className="truncate">Copy From</span>
                        </Button>
                      )}
                      {canSetPrimary && (device.is_primary_tracker ? (
                        <Button variant="outline" size="sm" className="gap-1 w-full !min-w-0 px-1.5 h-8 text-[11px] border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => handleClearPrimary(device)}>
                          <span className="truncate">Unset Primary</span>
                        </Button>
                      ) : (
                        <Button variant="outline" size="sm" className="gap-1 w-full !min-w-0 px-1.5 h-8 text-[11px] border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => handleSetPrimary(device)}>
                          <span className="truncate">Set Primary</span>
                        </Button>
                      ))}
                      <Button variant="outline" size="sm" className="gap-1 w-full !min-w-0 px-1.5 h-8 text-[11px] border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => handleToggleDeviceStatus(device)}>
                        <span className="truncate">{device.status === 'inactive' ? 'Enable' : 'Disable'}</span>
                      </Button>
                    </div>
                  </>
                )}
              </div>

              {settingsTargetId === device.id && (
                <div className="rounded-lg border p-3 space-y-2 border-slate-300 dark:border-slate-600" style={{ background: 'var(--bg-slate-50)' }}>
                  <p className="text-sm font-semibold text-body">Apply settings from:</p>
                  {devices.filter((d) => d.id !== settingsTargetId).map((d) => (
                    <div key={d.id} className="flex items-center justify-between p-2 rounded border bg-surface border-slate-300 dark:border-slate-600">
                      <div>
                        <p className="text-sm font-medium text-body">{d.device_name}</p>
                        <p className="text-xs text-soft">{d.device_info?.device_type || 'Unknown'}</p>
                      </div>
                      <Button size="sm" className="bg-blue-600 hover:bg-blue-700" onClick={() => handleApplyDeviceSettings(d)}>Apply</Button>
                    </div>
                  ))}
                  <Button variant="outline" size="sm" className="w-full border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body" onClick={() => setSettingsTargetId(null)}>Cancel</Button>
                </div>
              )}
            </CardContent>
          </Card>
        );
      })}
      </div>

      {/* Empty state */}
      {devices.length === 0 && !showForm && (
        <div className="text-center py-10 border-2 border-dashed rounded-xl" style={{ borderColor: 'var(--border-slate-300)' }}>
          <Smartphone className="w-10 h-10 mx-auto mb-2" style={{ color: 'var(--text-slate-400)' }} />
          <p className="text-sm font-medium mb-1 text-body">No devices registered</p>
          <p className="text-xs mb-3 text-soft">Add your first device to enable location tracking</p>
          <Button size="sm" className="bg-blue-600 hover:bg-blue-700 text-white" onClick={() => setShowForm(true)}>Add Device</Button>
        </div>
      )}

      {/* BLE diagnostics log moved to Admin Utilities - BLE Diag tab */}
    </div>
  );
}