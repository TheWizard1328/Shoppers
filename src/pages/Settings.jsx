import { AnimatePresence, motion } from 'framer-motion';
import React, { useState, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from 'react-dom';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { base44 } from '@/api/base44Client';
import { useAuth } from '@/lib/AuthContext';
import { isCapacitorNativeApp, getCapacitorPlatform, isPlayStoreBuild } from '@/components/utils/locationProviders/capacitorRuntime';
import { isNativePushAvailable, checkNativePushPermission, initNativePushNotifications, forceReRegisterNativePush, runPushDiagnostics, getRegistrationDiagnostics } from "@/components/utils/nativePushNotifications";
import { useLatestApkBuildInfo } from '@/components/utils/useBuildInfo';
import { useAndroidAppUpdateCheck } from '@/components/utils/nativeAppUpdateCheck';
import { getUserAgentInfo } from '@/components/utils/deviceUtils';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import { Bell, Check, ChevronRight, Download, Loader2, LogOut, MonitorSmartphone, Moon, RefreshCw, Ruler, Save, ShieldAlert, Smartphone, Sun, User, X } from 'lucide-react';
import { initPushNotifications, resetPushSubscription } from '@/components/utils/pushNotifications';
import { toast } from 'sonner';
import { useUser } from '@/components/utils/UserContext';
import AccountDeletionSection from '@/components/settings/AccountDeletionSection';
import { loadUserSettings, saveSetting, defaultThemePreference } from '@/components/utils/userSettingsManager';
import DevicesPanel from '@/components/devices/DevicesPanel';

const DEVICE_ID_KEY = 'rxdeliver_device_identifier';


// ── Profile Panel ─────────────────────────────────────────────────────────────
export function ProfilePanel({ currentUser, onClose }) {
  const [displayName, setDisplayName] = useState(currentUser?.user_name || currentUser?.full_name || '');
  const [phone, setPhone] = useState(currentUser?.phone || '');
  const [eTransEmail, setETransEmail] = useState('');
  const [saving, setSaving] = useState(false);

  const isDispatcherOnly = Array.isArray(currentUser?.app_roles) &&
    currentUser.app_roles.includes('dispatcher') &&
    !currentUser.app_roles.includes('admin') &&
    !currentUser.app_roles.includes('driver');

  useEffect(() => {
    if (!currentUser?.id || isDispatcherOnly) return;
    base44.entities.AppUser.filter({ user_id: currentUser.id }, null, null, null, 'id,user_id,user_name,app_roles,status,driver_status,driver_id,driver_name,store_ids,city_id,city_ids,home_latitude,home_longitude,current_latitude,current_longitude,location_tracking_enabled,location_updated_at,preferred_travel_mode,sort_order,role,full_name,created_date,updated_date,ETrans_Email').then((appUsers) => {
      if (appUsers?.length > 0) setETransEmail(appUsers[0].ETrans_Email || '');
    }).catch(() => {});
  }, [currentUser?.id]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const appUsers = await base44.entities.AppUser.filter({ user_id: currentUser.id }, null, null, null, 'id,user_id,user_name,app_roles,status,driver_status,driver_id,driver_name,store_ids,city_id,city_ids,home_latitude,home_longitude,current_latitude,current_longitude,location_tracking_enabled,location_updated_at,preferred_travel_mode,sort_order,role,full_name,created_date,updated_date,ETrans_Email');
      if (appUsers?.length > 0) {
        const update = { user_name: displayName, phone };
        if (!isDispatcherOnly) update.ETrans_Email = eTransEmail;
        await base44.entities.AppUser.update(appUsers[0].id, update);
      }
      toast.success('Profile updated');
      if (onClose) onClose();
    } catch {
      toast.error('Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 p-1">
      <div className="space-y-1">
        <Label htmlFor="displayName">Display Name</Label>
        <Input id="displayName" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Your name" />
      </div>
      <div className="space-y-1">
        <Label htmlFor="email">Email</Label>
        <Input id="email" value={currentUser?.email || ''} disabled className="opacity-60 cursor-not-allowed" />
        <p className="text-xs text-slate-400 dark:text-slate-400">Email cannot be changed here.</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="phone">Phone Number</Label>
        <Input id="phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+1 (555) 000-0000" type="tel" />
      </div>
      {!isDispatcherOnly && (
      <div className="space-y-1">
        <Label htmlFor="eTransEmail">e-Transfer Email</Label>
        <Input id="eTransEmail" value={eTransEmail} onChange={(e) => setETransEmail(e.target.value)} placeholder="your@email.com" type="email" />
        <p className="text-xs text-slate-400 dark:text-slate-400">Used for Interac e-Transfer payroll payments.</p>
      </div>
      )}
      <Button onClick={handleSave} disabled={saving} className="w-full gap-2 mt-2">
        {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
        {saving ? 'Saving…' : 'Save Changes'}
      </Button>
    </div>
  );
}

// ── Notifications Panel ───────────────────────────────────────────────────────
function NotificationsPanel({ currentUser, settings }) {
  const [notificationsEnabled, setNotificationsEnabled] = useState(settings.notifications_enabled ?? true);
  const [sound, setSound] = useState(settings.notifications_sound ?? true);
  const [vibration, setVibration] = useState(settings.notifications_vibration ?? true);
  const isNativePush = isNativePushAvailable();
  const [browserPermission, setBrowserPermission] = useState(
    isNativePush ? 'prompt' : (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported')
  );
  const [subscribing, setSubscribing] = useState(false);

  // Check native push permission on mount
  useEffect(() => {
    if (!isNativePush) return;
    let cancelled = false;
    (async () => {
      const perm = await checkNativePushPermission();
      if (!cancelled) setBrowserPermission(perm);
    })();
    return () => { cancelled = true; };
  }, [isNativePush]);

  const handleToggle = async (key, value, setter) => {
    setter(value);
    await saveSetting(currentUser.id, key, value);
    toast.success('Preference saved');
  };

  const handleEnableToggle = async (val) => {
    if (val && browserPermission !== 'granted') {
      // Ask for permission and subscribe
      setSubscribing(true);
      try {
        const result = await initPushNotifications(currentUser.id);
        // Check new permission
        let newPermission;
        if (isNativePush) {
          newPermission = await checkNativePushPermission();
        } else {
          newPermission = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
        }
        setBrowserPermission(newPermission);
        if (newPermission === 'granted' || result?.ok) {
          setNotificationsEnabled(true);
          await saveSetting(currentUser.id, 'notifications_enabled', true);
          toast.success('Push notifications enabled');
        } else {
          toast.error(isNativePush
            ? 'Permission not granted — please allow notifications in Android Settings → Apps → RxDeliver'
            : 'Permission not granted — please allow notifications in your browser settings');
        }
      } catch {
        toast.error('Could not enable notifications');
      } finally {
        setSubscribing(false);
      }
    } else {
      handleToggle('notifications_enabled', val, setNotificationsEnabled);
    }
  };

  const handleResubscribe = async () => {
    setSubscribing(true);
    try {
      await resetPushSubscription(currentUser.id);
      const newPermission = isNativePush ? await checkNativePushPermission() : (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported');
      setBrowserPermission(newPermission);
      toast.success('Push subscription refreshed');
    } catch {
      toast.error('Could not re-subscribe');
    } finally {
      setSubscribing(false);
    }
  };

  const rows = [
    { key: 'notifications_sound', label: 'Sound', description: 'Play a sound with notifications', value: sound, setter: setSound },
    { key: 'notifications_vibration', label: 'Vibration', description: 'Vibrate device with notifications', value: vibration, setter: setVibration },
  ];

  const permissionDenied = browserPermission === 'denied';

  return (
    <div className="divide-y divide-slate-100 dark:divide-slate-700 p-1">
      {/* Browser permission status banner */}
      {permissionDenied && (
        <div className="flex items-start gap-2 py-3 px-3 mb-1 bg-red-50 dark:bg-red-950 rounded-lg border border-red-200">
          <ShieldAlert className="w-4 h-4 text-red-500 mt-0.5 flex-shrink-0" />
          <p className="text-xs text-red-700">
            {isNativePush
              ? 'Notifications are blocked. Go to Android Settings → Apps → RxDeliver → Notifications and enable them, then reopen this panel.'
              : 'Notifications are blocked by your browser. Go to your browser\'s site settings and allow notifications for this site, then re-open this panel.'}
          </p>
        </div>
      )}

      {/* Enable push notifications toggle */}
      <div className="flex items-center justify-between py-4">
        <div>
          <p className="text-sm font-medium text-body">Enable Push Notifications</p>
          <p className="text-xs mt-0.5 text-soft">
            {browserPermission === 'granted' ? 'Permission granted ✓' : 'Receive alerts even when the app is in the background'}
          </p>
        </div>
        {subscribing
          ? <Loader2 className="w-4 h-4 animate-spin text-slate-400 dark:text-slate-400" />
          : <Switch
              checked={notificationsEnabled && browserPermission === 'granted'}
              disabled={permissionDenied}
              onCheckedChange={handleEnableToggle}
            />
        }
      </div>

      {/* Re-subscribe button — shown when granted but user wants to refresh */}
      {browserPermission === 'granted' && (
        <div className="flex items-center justify-between py-4">
          <div>
            <p className="text-sm font-medium text-body">Re-register Device</p>
            <p className="text-xs mt-0.5 text-soft">Force a fresh push subscription for this device</p>
          </div>
          <Button variant="outline" size="sm" onClick={handleResubscribe} disabled={subscribing}>
            {subscribing ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Refresh'}
          </Button>
        </div>
      )}

      {/* Sound & Vibration */}
      {rows.map((row) => (
        <div key={row.key} className="flex items-center justify-between py-4">
          <div>
            <p className="text-sm font-medium text-body">{row.label}</p>
            <p className="text-xs mt-0.5 text-soft">{row.description}</p>
          </div>
          <Switch checked={row.value} onCheckedChange={(val) => handleToggle(row.key, val, row.setter)} />
        </div>
      ))}

      {/* ── Push Diagnostics (native only) ───────────────────────────── */}
      {isNativePush && <PushDiagnosticsPanel userId={currentUser.id} />}

      {/* ── Send Test Push ───────────────────────────────────────────── */}
      {browserPermission === 'granted' && <SendTestPush userId={currentUser.id} />}
    </div>
  );
}

// ── Push Diagnostics Panel (native APK only) ──────────────────────────────────
function PushDiagnosticsPanel({ userId }) {
  const [show, setShow] = useState(false);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState(null);
  const [reRegistering, setReRegistering] = useState(false);

  const handleRun = async () => {
    setRunning(true);
    try {
      const r = await runPushDiagnostics(userId);
      setReport(r);
      setShow(true);
    } catch (e) {
      toast.error('Diagnostics failed: ' + (e?.message || e));
    } finally {
      setRunning(false);
    }
  };

  const handleForceReRegister = async () => {
    setReRegistering(true);
    try {
      const result = await forceReRegisterNativePush(userId);
      if (result?.ok) {
        toast.success('Re-registration requested. Tap "Run Diagnostics" in ~10s to see results.');
        // Wait a moment then auto-run diagnostics
        setTimeout(() => handleRun(), 10000);
      } else {
        toast.error('Re-register failed: ' + (result?.reason || 'unknown') + (result?.error ? ' — ' + result.error : ''));
        setReport({ registrationResult: result, ...report });
        setShow(true);
      }
    } catch (e) {
      toast.error('Re-register error: ' + (e?.message || e));
    } finally {
      setReRegistering(false);
    }
  };

  return (
    <div className="py-4 border-t border-slate-100 dark:border-slate-800 mt-2">
      <div className="flex items-center justify-between mb-2">
        <div>
          <p className="text-sm font-medium text-body">Push Diagnostics</p>
          <p className="text-xs mt-0.5 text-soft">
            Check FCM registration, token status, and subscriptions
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={handleRun} disabled={running}>
            {running ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Run'}
          </Button>
          <Button variant="outline" size="sm" onClick={handleForceReRegister} disabled={reRegistering}>
            {reRegistering ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Force Re-register'}
          </Button>
        </div>
      </div>

      {show && report && (
        <div className="mt-3 p-3 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-mono space-y-1">
          <div>Platform: <span className="font-bold">{report.platform || 'unknown'}</span></div>
          <div>Native push available: <span className={report.isNative ? 'text-green-600' : 'text-red-600'}>{String(report.isNative)}</span></div>
          <div>Permission: <span className={report.permission === 'granted' ? 'text-green-600' : 'text-red-600'}>{report.permission}</span></div>
          <div>Plugin loaded: <span className={report.pluginLoaded ? 'text-green-600' : 'text-red-600'}>{String(report.pluginLoaded)}</span></div>
          {report.hasRegisterMethod !== undefined && (
            <div>Has register(): <span className={report.hasRegisterMethod ? 'text-green-600' : 'text-red-600'}>{String(report.hasRegisterMethod)}</span></div>
          )}
          <div>Subscriptions: {report.subscriptions.total} total ({report.subscriptions.fcm} FCM, {report.subscriptions.web} Web Push)</div>
          {report.registrationResult && (
            <div className="pt-1 border-t border-slate-200 dark:border-slate-700 mt-1">
              <div>Last registration: <span className={report.registrationResult.ok === true ? 'text-green-600' : report.registrationResult.ok === null ? 'text-amber-600' : 'text-red-600'}>
                {report.registrationResult.reason || 'unknown'}
              </span></div>
              {report.registrationResult.error && (
                <div className="text-red-600">Error: {report.registrationResult.error}</div>
              )}
              {report.registrationResult.token && (
                <div>Token: {report.registrationResult.token}…</div>
              )}
            </div>
          )}
          {report.errors?.length > 0 && (
            <div className="pt-1 border-t border-slate-200 dark:border-slate-700 mt-1 text-red-600">
              {report.errors.map((e, i) => <div key={i}>⚠ {e}</div>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Send Test Push ────────────────────────────────────────────────────────────
function SendTestPush({ userId }) {
  const [sending, setSending] = useState(false);
  // OWNER REPORT (Dec 20 2026: "only my tablet is receiving the push
  // notifications for the user just signed in messages"): the counts alone
  // cannot say WHICH device took a push, so the test now prints one line per
  // registered device. A device marked "accepted" that shows no card is being
  // silenced by its own OS settings; a device with a reason is not being reached
  // at all, which is a registration problem we can fix.
  const [devices, setDevices] = useState(null);

  const reasonLabel = (reason) => ({
    token_dead: 'token dead — will re-register next open',
    disabled_on_device: 'notifications off on this device',
    empty_token: 'no token',
    no_fcm_access_token: 'FCM not configured',
    subscription_gone: 'subscription gone',
    fcm_request_failed: 'FCM request failed',
  }[reason] || String(reason || 'failed').replace(/_/g, ' '));

  const handleTest = async () => {
    setSending(true);
    setDevices(null);
    try {
      const res = await base44.functions.invoke('pushSendV2', {
        user_id: userId,
        title: '🧪 RxDeliver Test Push',
        body: 'If you can see this, push notifications are working!',
        url: '/',
        force: true,
      });
      // UNWRAP THE AXIOS BODY (owner screenshot Dec 21 2026: "No subscriptions
      // found — ensure you have registered and logged in" on every device, while
      // the server had in fact sent to all three FCM registrations). The SDK's
      // functions.invoke resolves to the WHOLE axios response, so the function's
      // JSON is on .data; reading result.sent was always undefined, so this panel
      // blamed a missing subscription every single time it was used.
      const result = res?.data ?? res;
      if (Array.isArray(result?.devices)) setDevices(result.devices);
      if (result?.sent > 0) {
        toast.success(`✅ ${result.sent} notification(s) sent (${result.fcmSent || 0} FCM, ${result.webSent || 0} Web Push)`);
      } else if (result?.errors?.length > 0) {
        toast.error('❌ No notifications sent. Errors: ' + result.errors.map(e => e.error).join('; '));
      } else {
        toast.warning('⚠️ No subscriptions found — ensure you have registered and logged in.');
      }
    } catch (e) {
      toast.error('Test push failed: ' + (e?.message || e));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="py-4 border-t border-slate-100 dark:border-slate-800">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium text-body">Send Test Push</p>
          <p className="text-xs mt-0.5 text-soft">
            Send a test notification to every device on this account
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={handleTest} disabled={sending}>
          {sending ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Test'}
        </Button>
      </div>
      {devices && devices.length > 0 && (
        <div className="mt-2 space-y-1">
          {devices.map((d, i) => (
            <div key={`${d.device}-${i}`} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="truncate text-soft" title={d.device}>
                {d.kind === 'fcm' ? 'APK' : 'Browser'} · {String(d.device).slice(0, 22)}
              </span>
              <span className={`shrink-0 font-medium ${d.ok ? 'text-emerald-600' : 'text-red-600'}`}>
                {d.ok ? 'accepted' : reasonLabel(d.reason)}
              </span>
            </div>
          ))}
          {devices.every((d) => d.ok) && (
            <p className="text-[10px] text-soft pt-1">
              Every device was accepted. A device with no card on screen has notifications blocked in its own OS settings.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ── Appearance Panel ──────────────────────────────────────────────────────────
function AppearancePanel({ currentUser, settings, onThemeChange }) {
  // No saved theme = DEVICE default (Auto on phones/tablets, Light on PC).
  const [theme, setTheme] = useState(settings.theme_preference || defaultThemePreference());
  const [units, setUnits] = useState(settings.units_of_measurement || 'kilometers');

  const handleTheme = async (val) => {
    setTheme(val);
    await saveSetting(currentUser.id, 'theme_preference', val);
    if (onThemeChange) onThemeChange(val);
    toast.success('Theme updated');
  };

  const handleUnits = async (val) => {
    setUnits(val);
    await saveSetting(currentUser.id, 'units_of_measurement', val);
    toast.success('Units updated');
  };

  return (
    <div className="space-y-6 p-1">
      <div>
        <p className="text-sm font-medium mb-3 text-body">Theme</p>
        <div className="grid grid-cols-3 gap-2">
          <button onClick={() => handleTheme('light')}
            className={`flex flex-col items-center gap-2 p-3 rounded-xl border-2 transition-all text-sm font-medium ${theme === 'light' ? 'border-blue-500' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:border-slate-600'}`}
            style={{ background: '#ffffff' }}>
            <Sun className="w-5 h-5" style={{ color: '#374151' }} />
            <span style={{ color: '#374151' }}>Light</span>
            {theme === 'light' && <Check className="w-3 h-3" style={{ color: '#16a34a' }} />}
          </button>
          <button onClick={() => handleTheme('dark')}
            className={`flex flex-col items-center gap-2 p-3 rounded-xl border-2 transition-all text-sm font-medium ${theme === 'dark' ? 'border-blue-400' : 'border-slate-700 hover:border-slate-500'}`}
            style={{ background: '#0f172a' }}>
            <Moon className="w-5 h-5" style={{ color: '#e2e8f0' }} />
            <span style={{ color: '#e2e8f0' }}>Dark</span>
            {theme === 'dark' && <Check className="w-3 h-3" style={{ color: '#4ade80' }} />}
          </button>
          <button onClick={() => handleTheme('auto')}
            className={`flex flex-col items-center gap-2 p-3 rounded-xl border-2 transition-all text-sm font-medium ${theme === 'auto' ? 'border-blue-500' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:border-slate-600'}`}
            style={{ background: 'linear-gradient(135deg, #ffffff 0%, #ffffff 49%, #0f172a 51%, #0f172a 100%)' }}>
            <MonitorSmartphone className="w-5 h-5" style={{ color: '#475569' }} />
            <span style={{ color: '#475569' }}>Auto</span>
            {theme === 'auto' && <Check className="w-3 h-3" style={{ color: '#16a34a' }} />}
          </button>
        </div>
      </div>
      <div className="pb-4">
        <p className="text-sm font-medium mb-3 text-body">Distance Units</p>
        <div className="grid grid-cols-2 gap-2">
          {['kilometers', 'miles'].map((val) => (
            <button key={val} onClick={() => handleUnits(val)}
              className={`flex items-center justify-center gap-2 p-3 rounded-xl border-2 transition-all text-sm font-medium capitalize ${units === val ? 'border-slate-900 bg-slate-50 dark:bg-slate-800' : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:border-slate-600'}`}>
              <Ruler className="w-4 h-4 text-body-2" />
              <span className="text-body-2">{val}</span>
              {units === val && <Check className="w-3 h-3 text-green-600" />}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Settings Dialog wrapper ───────────────────────────────────────────────────
export function SettingsDialog({
  open, onOpenChange, title, description, icon: Icon, children,
  // Owner request Oct 29 2026 (Devices panel): optional wider content and
  // centering over the MAIN area — i.e. from the right edge of the sidebar to
  // the right edge of the page — instead of centering on the whole viewport.
  contentClassName = 'max-w-md',
  contentStyle,
  mainAreaCentered = false,
  // OWNER REQUEST (Dec 23 2026, Devices panel): "On larger screen devices I want it
  // fully centered in the middle of the screen, not just centered on the main area
  // including the side bar. And for mobile devices it has some kind of odd initial
  // mini overlay that centers and then stretches it across the screen, but not
  // completely across ... on narrower screened mobile devices it should be full
  // screen." fullScreenOnMobile makes the phone layout a true full-screen sheet
  // (no width cap, no zoom/slide entrance, no late measurement) between the real
  // header and bottom nav; desktop centres on the WHOLE viewport.
  fullScreenOnMobile = false,
}) {
  const [leftInset, setLeftInset] = useState(0);

  // ── Mobile sheet (owner report Dec 21 2026, iOS AND Android) ───────────────
  // "I can not get to the x to close the dialogue because dialogue is still
  // behind the mobile header and mobile bottom nav bar. This is the same for
  // the dialogue on Android too. When the dialogue expands taller it is
  // partially hidden behind other elements. It needs its z level raised or
  // needs to be made full screen with a static header and footer between the
  // mobile header and bottom nav bar."
  // On a phone the panels are now a full-height sheet that lives EXACTLY in the
  // band between the real mobile header and the real bottom nav: static header
  // with the title and close X, scrolling body. Both edges are measured from
  // the live DOM (the bars are sticky/in-flow, so their heights change with the
  // safe-area insets and with the immersive header), which means the close X
  // can never end up under a bar again, and nothing can be cut off when the
  // panel grows taller - the body scrolls inside the band instead.
  const [isMobile, setIsMobile] = useState(() => {
    try { return window.matchMedia('(max-width: 767px)').matches; } catch { return false; }
  });
  const [band, setBand] = useState(null);

  useEffect(() => {
    let mq;
    try { mq = window.matchMedia('(max-width: 767px)'); } catch { return undefined; }
    const onChange = () => setIsMobile(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      else if (mq.removeListener) mq.removeListener(onChange);
    };
  }, []);

  // useLayoutEffect (not useEffect) so the band is known BEFORE the first paint of
  // the sheet. With useEffect the first frame used the fallback box and the real
  // band landed a frame later, which is the "mini overlay that then stretches".
  useLayoutEffect(() => {
    if (!open || !isMobile) { setBand(null); return undefined; }
    const measure = () => {
      try {
        const hdr = document.querySelector('.mobile-header');
        const nav = document.querySelector('[data-mobile-bottom-nav]');
        const hdrRect = hdr ? hdr.getBoundingClientRect() : null;
        const navRect = nav ? nav.getBoundingClientRect() : null;
        const vh = window.innerHeight || 0;
        const top = hdrRect && hdrRect.height > 10 ? Math.round(hdrRect.bottom) : 0;
        const bottom = navRect && navRect.height > 10 ? Math.round(navRect.top) : vh;
        setBand({ top, height: Math.max(220, bottom - top) });
      } catch { setBand(null); }
    };
    measure();
    window.addEventListener('resize', measure);
    // Radix's scroll lock and the bars' own settle can shift the layout, so
    // re-measure once the sheet is on screen.
    const t1 = setTimeout(measure, 250);
    const t2 = setTimeout(measure, 700);
    return () => {
      window.removeEventListener('resize', measure);
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [open, isMobile]);

  useEffect(() => {
    if (!open || !mainAreaCentered) { setLeftInset(0); return undefined; }
    const measure = () => {
      try {
        const el = document.querySelector('.app-sidebar');
        if (!el) { setLeftInset(0); return; }
        const rect = el.getBoundingClientRect();
        const styles = window.getComputedStyle(el);
        // Off-canvas / hidden sidebar (mobile drawer) must not shift the dialog.
        const offCanvas = (styles.transform && styles.transform !== 'none' && rect.right <= 1)
          || styles.display === 'none' || styles.visibility === 'hidden';
        setLeftInset(!offCanvas && rect.width > 40 && rect.right > 0 ? Math.round(rect.right) : 0);
      } catch { setLeftInset(0); }
    };
    measure();
    window.addEventListener('resize', measure);
    const settle = setTimeout(measure, 350); // after the sidebar finishes animating
    return () => { window.removeEventListener('resize', measure); clearTimeout(settle); };
  }, [open, mainAreaCentered]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        // OWNER REPORT (Dec 5 2026): "fix the devices panel for mobile devices,
        // many elements are not being rendered within the screens viewable area."
        // Two causes. (1) contentClassName lands AFTER the viewport cap in the
        // class string, so tailwind-merge kept max-w-[96rem] and the dialog could
        // grow past the screen; the cap is now the last class so it always wins.
        // (2) 85vh on a phone WebView leaves the bottom row (Delete) outside the
        // visible area, so the height is capped in dvh and the body scrolls.
        overlayClassName={isMobile ? 'z-[10299]' : undefined}
        className={isMobile
          ? `min-w-0 w-full max-w-none rounded-none p-0 flex flex-col overflow-hidden translate-x-0 translate-y-0 left-0 right-0 z-[10300] ${fullScreenOnMobile ? 'rx-sheet-fullscreen border-x-0' : ''} ${fullScreenOnMobile ? '' : contentClassName}`
          : `w-full min-w-0 max-h-[85dvh] overflow-y-auto overflow-x-hidden overscroll-contain px-3 sm:px-4 py-4 max-w-[calc(100vw-1rem)] z-[10200] ${contentClassName}`}
        style={isMobile ? {
          // Pinned to the measured band: top edge on the mobile header's bottom
          // edge, height down to the bottom nav's top edge. No translate, so the
          // header row (and its close X) is always on screen and reachable.
          //
          // OWNER REPORT (Dec 22 2026): "now the Update Android App Update
          // Available panel is full screen", then "yesterday this panel was
          // fully centered on the screen and now it is top aligned on mobile
          // and centered on tablets and with a huge padding top and bottom".
          // The panel is CENTERED in the band exactly like the tablet/desktop
          // dialog: `top` is the band's midpoint and the element is shifted up
          // by half its own height, hugging its content when short and capped at
          // the band with a scrolling body when tall, so it can never cover the
          // close X or slide under the bottom bar. The shift uses the standalone
          // `translate` property, not `transform`, so the dialog's own open and
          // close animation is untouched. (Setting `bottom` together with
          // `height: auto` did NOT centre it: both insets made the browser fill
          // the band, which is the "huge padding top and bottom" he saw.)
          ...(fullScreenOnMobile ? {
            // FULL-SCREEN SHEET: pinned to the band between the real mobile header
            // and bottom nav, edge to edge. The band is measured synchronously
            // before first paint (see the layout effect above), and until it is
            // known the sheet uses the safe-area fallback, so it never paints as
            // a small centred box and then grows. No maxWidth from the caller.
            top: band ? `${band.top}px` : 'var(--app-inset-top, 0px)',
            translate: '0 0',
            left: 0,
            right: 0,
            width: '100vw',
            maxWidth: '100vw',
            height: band ? `${band.height}px` : 'calc(100dvh - var(--app-inset-top, 0px) - var(--app-inset-bottom, 0px))',
            maxHeight: band ? `${band.height}px` : 'calc(100dvh - var(--app-inset-top, 0px) - var(--app-inset-bottom, 0px))',
            animation: 'none',
          } : {
          top: band
            ? `${band.top + Math.round(band.height / 2)}px`
            : 'calc(var(--app-inset-top, 0px) + (100dvh - var(--app-inset-top, 0px) - var(--app-inset-bottom, 0px) - 64px) / 2)',
          translate: '0 -50%',
          height: 'auto',
          maxHeight: band ? `${band.height}px` : 'calc(100dvh - var(--app-inset-top, 0px) - var(--app-inset-bottom, 0px) - 64px)',
          ...(contentStyle || {}),
          }),
        } : {
          // ── SAFE-AREA FIT (owner report Dec 21 2026, iOS: "the entire panel
          // for the notification settings is too low of a Z level. it is getting
          // hidden behind the apps mobile top bar and bottom nav bar") ──
          // Two things are true on the native iOS shell: the WebView's 100dvh is
          // TALLER than the painted screen (the same 848 vs 930 mismatch already
          // logged for the iPhone PWA), and the dialog was centred with
          // translate-y-[-50%] inside that taller box. So its top slid under the
          // mobile header and its bottom under the bottom nav, which reads as
          // "hidden behind the bars" no matter how high the z-index is. The
          // dialog is now centred on the VISIBLE band between the two safe-area
          // insets and can never be taller than that band. z-[10200] on top of
          // the primitive's z-[10001] keeps it above the header (z-50), the
          // bottom nav (z-150) and the 10000/10001 dialog layer.
          top: 'calc(var(--app-inset-top, 0px) + (100dvh - var(--app-inset-top, 0px) - var(--app-inset-bottom, 0px)) / 2)',
          maxHeight: 'calc(100dvh - var(--app-inset-top, 0px) - var(--app-inset-bottom, 0px) - 1rem)',
          ...(mainAreaCentered && leftInset > 0
            ? { left: `calc(${leftInset}px + (100vw - ${leftInset}px) / 2)` }
            : {}),
          ...(contentStyle || {}),
        }}
      >
        <DialogHeader className={isMobile
          ? 'flex-none px-4 pt-3 pb-2 space-y-0.5 text-left border-b border-slate-100 dark:border-slate-700'
          : 'pb-4 border-b border-slate-100 dark:border-slate-700 mb-2'}>
          <DialogTitle className={`flex items-center gap-2 text-base ${isMobile ? 'pr-10' : ''}`}>
            {Icon && <Icon className="w-4 h-4" />}
            {title}
          </DialogTitle>
          {description && <DialogDescription className="text-xs">{description}</DialogDescription>}
        </DialogHeader>
        {isMobile
          // OWNER REPORT (Dec 22 2026): "it is centered now but there is still a huge
          // dead space top and bottom of the dialogue panel". The body was `flex-1`
          // (flex: 1 1 0%). Under a column container whose height is `auto` with only a
          // max-height, a zero flex-basis makes the browser resolve the container to
          // its FULL max-height, so a short panel was still band-tall with the card
          // floating in the middle. `flex-initial` (0 1 auto) makes the body take its
          // own content height and only shrink, and scroll, when the band caps it.
          // A full-screen sheet has a fixed height, so its body takes the rest of it
          // (flex-1) and scrolls; the hugging flex-initial is only for the short,
          // content-height panels.
          ? <div className={`${fullScreenOnMobile ? 'flex-1' : 'flex-initial'} min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-2`}>{children}</div>
          : children}
      </DialogContent>
    </Dialog>
  );
}

// useAndroidAppUpdateCheck now lives in @/components/utils/nativeAppUpdateCheck
// (shared with the sidebar so both show the same "New" update badge).

// ── APK Download — state hook ───────────────────────────────────────────────
// Lives outside the SettingsDialog's transformed containing block so the
// status banner (rendered via portal below) survives the dialog closing and
// is never trapped by the dialog's CSS transform (translate-x/y creates a new
// containing block for `position: fixed` descendants — that's what caused the
// old banner to render pinned to a corner of the dialog instead of the
// viewport's top-center).
function useApkDownloadState(apkUrl) {
  const [downloadState, setDownloadState] = useState('idle'); // idle | starting | running | success | failed
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadError, setDownloadError] = useState('');
  const [downloadedUri, setDownloadedUri] = useState('');
  const pollRef = useRef(null);
  const downloadingRef = useRef(false);
  const pendingSinceRef = useRef(null); // timestamp when we first saw 'pending' status
  const [, forceTick] = useState(0); // forces re-render for showBrowserFallback computation

  // Register native callbacks (called from MainActivity.java via evaluateJavascript)
  useEffect(() => {
    window.__apkDownloadComplete = (uri) => {
      downloadingRef.current = false;
      setDownloadState('success');
      setDownloadedUri(uri);
      setDownloadProgress(100);
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    };
    window.__apkDownloadFailed = (reason) => {
      downloadingRef.current = false;
      setDownloadState('failed');
      setDownloadError(reason);
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    };
    return () => {
      delete window.__apkDownloadComplete;
      delete window.__apkDownloadFailed;
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    };
  }, []);

  // Poll native download status as a backup to the BroadcastReceiver
  const startPolling = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = setInterval(() => {
      try {
        if (window.AndroidNative && typeof window.AndroidNative.getDownloadStatus === 'function') {
          const result = JSON.parse(window.AndroidNative.getDownloadStatus());
          if (result.status === 'success') {
            downloadingRef.current = false;
            setDownloadState('success');
            setDownloadedUri(result.uri);
            setDownloadProgress(100);
            pendingSinceRef.current = null;
            if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
          } else if (result.status === 'failed') {
            downloadingRef.current = false;
            setDownloadState('failed');
            setDownloadError(result.reason || 'Unknown error');
            pendingSinceRef.current = null;
            if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
          } else if (result.status === 'running') {
            setDownloadState('running');
            setDownloadProgress(result.progress || 0);
            pendingSinceRef.current = null; // download started — clear pending
          } else if (result.status === 'pending') {
            // DownloadManager queued but not yet started — track how long
            if (!pendingSinceRef.current) pendingSinceRef.current = Date.now();
            setDownloadState('running');
            setDownloadProgress(0);
            forceTick(t => t + 1); // re-render to update showBrowserFallback
          }
        }
      } catch (e) {
        // ignore parse errors
      }
    }, 2000);
  };

  const handleNativeDownload = async (e) => {
    e?.preventDefault?.();
    if (downloadingRef.current || downloadState === 'starting' || downloadState === 'running') return;
    downloadingRef.current = true;
    setDownloadState('starting');
    setDownloadProgress(0);
    setDownloadError('');
    setDownloadedUri('');
    try {
      if (window.AndroidNative && typeof window.AndroidNative.downloadApk === 'function') {
        console.log('[APK Download] Using native JS interface (AndroidNative.downloadApk)');
        window.AndroidNative.downloadApk(apkUrl);
        setDownloadState('running');
        startPolling();
      } else {
        console.log('[APK Download] Falling back to WebView navigation — DownloadListener will intercept');
        toast.success('Starting download…');
        window.location.href = apkUrl;
        setDownloadState('running');
      }
    } catch (err) {
      console.error('[APK Download] Failed:', err);
      downloadingRef.current = false;
      setDownloadState('failed');
      setDownloadError(err.message || 'Unknown error');
      toast.error('Could not start download. Try visiting the link in your browser.');
    }
  };

  const handleOpenDownloadedApk = () => {
    if (downloadedUri && window.AndroidNative && typeof window.AndroidNative.openDownloadedApk === 'function') {
      window.AndroidNative.openDownloadedApk(downloadedUri);
    }
  };

  const handleDismissBanner = () => {
    downloadingRef.current = false;
    setDownloadState('idle');
    setDownloadProgress(0);
    setDownloadError('');
    setDownloadedUri('');
  };

  const showBrowserFallback = downloadState === 'running' && downloadProgress === 0
    && pendingSinceRef.current && (Date.now() - pendingSinceRef.current) > 15000;

  const isDownloading = downloadState === 'starting' || downloadState === 'running';

  return {
    downloadState, downloadProgress, downloadError, downloadedUri,
    pendingSinceRef, showBrowserFallback, isDownloading,
    handleNativeDownload, handleOpenDownloadedApk, handleDismissBanner,
  };
}

// ── APK Download Status Banner ──────────────────────────────────────────────
// Portaled directly to document.body so it always renders relative to the true
// viewport — never trapped inside a transformed ancestor (e.g. the Settings
// dialog's `translate-x/y` centering, which creates a new containing block for
// `position: fixed` descendants). This also means the banner survives the
// dialog being closed, since it's mounted at the Settings page level, not
// inside the (unmounting) dialog content.
function ApkDownloadBanner({ apkUrl, download }) {
  const { downloadState, downloadProgress, downloadError, pendingSinceRef, showBrowserFallback, handleOpenDownloadedApk, handleDismissBanner } = download;

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {downloadState !== 'idle' && (
        <motion.div
          initial={{ opacity: 0, x: "-50%", y: -50, scale: 0.95 }}
          animate={{ opacity: 1, x: "-50%", y: 0, scale: 1 }}
          exit={{ opacity: 0, x: "-50%", y: -20, scale: 0.95 }}
          className="fixed top-[calc(var(--app-inset-top)+1rem)] left-1/2 z-[62000] max-w-md w-[calc(100%-2rem)] rounded-xl border shadow-lg"
          style={{
            background: downloadState === 'success' ? '#f0fdf4'
              : downloadState === 'failed' ? '#fef2f2'
              : '#eff6ff',
            borderColor: downloadState === 'success' ? '#bbf7d0'
              : downloadState === 'failed' ? '#fecaca'
              : '#bfdbfe',
          }}
        >
          <div className="p-4">
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 mt-0.5">
                {downloadState === 'success' ? (
                  <Check className="w-5 h-5" style={{ color: '#16a34a' }} />
                ) : downloadState === 'failed' ? (
                  <ShieldAlert className="w-5 h-5" style={{ color: '#dc2626' }} />
                ) : (
                  <Loader2 className="w-5 h-5 animate-spin" style={{ color: '#2563eb' }} />
                )}
              </div>
              <div className="flex-1 min-w-0">
                <h4 className="font-semibold text-sm" style={{ color: downloadState === 'success' ? '#15803d' : downloadState === 'failed' ? '#b91c1c' : '#1e40af' }}>
                  {downloadState === 'success' ? 'Download Complete'
                    : downloadState === 'failed' ? 'Download Failed'
                    : downloadState === 'starting' ? 'Starting Download…'
                    : 'Downloading Update…'}
                </h4>
                <p className="text-sm mt-0.5" style={{ color: downloadState === 'success' ? '#16a34a' : downloadState === 'failed' ? '#dc2626' : '#2563eb' }}>
                  {downloadState === 'success' ? 'RxDeliver APK downloaded successfully. Tap "Open" to install.'
                    : downloadState === 'failed' ? `Error: ${downloadError}. Try downloading from your browser.`
                    : downloadState === 'starting' ? 'Contacting download server…'
                    : downloadProgress > 0 ? `${downloadProgress}% complete`
                  : (pendingSinceRef.current && (Date.now() - pendingSinceRef.current) > 5000) ? 'Queued by system — waiting…'
                  : 'Starting download…'}
                </p>
                {downloadState === 'running' && downloadProgress > 0 && (
                  <div className="mt-2 h-1.5 rounded-full overflow-hidden" style={{ background: '#dbeafe' }}>
                    <div className="h-full rounded-full transition-all duration-500" style={{ width: `${downloadProgress}%`, background: '#2563eb' }} />
                  </div>
                )}
              </div>
              <button onClick={handleDismissBanner} className="flex-shrink-0 p-1 rounded-lg hover:bg-black/5" style={{ color: 'var(--text-slate-400)' }}>
                <X className="w-4 h-4" />
              </button>
            </div>
            {showBrowserFallback && (
              <div className="mt-2 flex items-center gap-2 px-1">
                <p className="text-xs flex-1" style={{ color: '#92400e' }}>
                  Download seems stuck. Try opening the link directly:
                </p>
                <a href={apkUrl} target="_blank" rel="noopener" className="text-xs font-medium px-2 py-1 rounded-lg" style={{ background: '#fef3c7', color: '#92400e' }}>
                  Open in browser
                </a>
              </div>
            )}
            {downloadState === 'success' && (
              <div className="mt-3 flex gap-2">
                <Button onClick={handleOpenDownloadedApk} className="flex-1 gap-2" style={{ background: '#16a34a', borderColor: '#16a34a' }}>
                  <Check className="w-4 h-4" /> Open & Install
                </Button>
                <Button onClick={handleDismissBanner} variant="outline" className="px-4">
                  Later
                </Button>
              </div>
            )}
            {downloadState === 'failed' && (
              <div className="mt-3 flex gap-2">
                <a href={apkUrl} className="flex-1">
                  <Button className="w-full gap-2" style={{ background: '#2563eb', borderColor: '#2563eb' }}>
                    <Download className="w-4 h-4" /> Open in Browser
                  </Button>
                </a>
                <Button onClick={handleDismissBanner} variant="outline" className="px-4">
                  Dismiss
                </Button>
              </div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

// ── APK Download Panel ────────────────────────────────────────────────────────
// Presentational only — the actual download state lives in useApkDownloadState()
// at the Settings page level (see ApkDownloadBanner above) so it survives this
// panel's dialog being closed immediately when the download starts.
function ApkDownloadPanel({ updateAvailable = false, buildInfo = {}, onClose, download } = {}) {
  const { apkUrl, buildText, loaded } = buildInfo;
  const { isDownloading, handleNativeDownload } = download;

  if (!loaded) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--text-slate-400)' }} />
      </div>
    );
  }

  if (!apkUrl) {
    return (
      <div className="py-4 text-center">
        <ShieldAlert className="w-8 h-8 mx-auto mb-2" style={{ color: 'var(--text-slate-400)' }} />
        <p className="text-sm text-soft">No APK build available yet. The build runs automatically on code updates.</p>
      </div>
    );
  }

  const handleClick = (e) => {
    // Close the dialog immediately — the download status banner lives at the
    // Settings page level (portaled to document.body), so it stays visible
    // and keeps tracking progress independent of this dialog's open state.
    onClose?.();
    handleNativeDownload(e);
  };

  return (
    // OWNER REPORT (Dec 22 2026): "still a huge dead space top and bottom of the
    // dialogue panel". The panel added its own py-4 on top of the sheet body's py-3,
    // so the card sat ~28px in from the header and the same from the bottom edge.
    // On phones the sheet body already pads, so the panel adds none of its own;
    // desktop (where there is no sheet body) keeps the old py-4.
    <div className="py-0 md:py-4 space-y-3 md:space-y-4">
      <div className="flex items-center gap-3 p-3 rounded-lg" style={{ background: 'var(--bg-slate-10)' }}>
        <div className="w-12 h-12 rounded-xl overflow-hidden flex-shrink-0 flex items-center justify-center" style={{ background: 'rgba(0, 0, 0, 0.08)' }}>
          <img
            src="/icons/app-logo-192.png"
            alt="RxDeliver app icon"
            className="w-full h-full object-cover"
            style={{ filter: 'grayscale(1) brightness(0.95)' }}
          />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-body">RxDeliver Android App</p>
          <p className="text-xs text-soft">
            {updateAvailable ? 'Update available' : 'Grey icon · Background GPS'}
          </p>
          {buildText && (
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-slate-400)' }}>{buildText}</p>
          )}
        </div>
      </div>
      {isCapacitorNativeApp() ? (
        <button
          onClick={handleClick}
          disabled={isDownloading}
          className="w-full"
          style={{ background: 'transparent', border: 'none', padding: 0, margin: 0, cursor: isDownloading ? 'wait' : 'pointer' }}
        >
          <Button className="w-full gap-2" style={{ background: '#2563EB', borderColor: '#2563EB' }} disabled={isDownloading}>
            {isDownloading ? <Loader2 className="w-4 h-4 animate-spin" /> : updateAvailable ? <RefreshCw className="w-4 h-4" /> : <Download className="w-4 h-4" />}
            {isDownloading ? 'Downloading…' : updateAvailable ? 'Update APK' : 'Download APK'}
          </Button>
        </button>
      ) : (
        <a href={apkUrl} className="block">
          <Button className="w-full gap-2" style={{ background: '#2563EB', borderColor: '#2563EB' }}>
            {updateAvailable ? <RefreshCw className="w-4 h-4" /> : <Download className="w-4 h-4" />}
            {updateAvailable ? 'Update APK' : 'Download APK'}
          </Button>
        </a>
      )}
      <p className="text-xs text-center" style={{ color: 'var(--text-slate-400)' }}>
        {updateAvailable
          ? 'After download, tap "Open & Install" to update. You may need to allow installs from unknown sources.'
          : 'After download, tap "Open & Install" to install. You may need to allow installs from unknown sources.'}
      </p>
    </div>
  );
}

// ── Build Info Section ───────────────────────────────────────────────────────
// Renders the same shared buildText (from useLatestApkBuildInfo, fetched once
// in the main Settings component) at the bottom of the page.
function BuildInfoSection({ buildText }) {
  if (!buildText) return null;

  return (
    <div className="text-center pt-2 pb-4">
      <p className="text-xs" style={{ color: 'var(--text-slate-400)' }}>{buildText}</p>
    </div>
  );
}

// ── Main Settings Page ────────────────────────────────────────────────────────
export default function Settings() {
  const { logout: authLogout } = useAuth();
  const { currentUser } = useUser();
  const [openPanel, setOpenPanel] = useState(null);
  const [devicesLayout, setDevicesLayout] = useState({ columns: 1, widthPx: 576 });
  const [userSettings, setUserSettings] = useState(null);
  const [eTransEmail, setETransEmail] = useState('');

  // Grey out the Native App section on any non-Android device (iOS, Windows,
  // macOS, Linux, etc.) — the APK is Android-only.
  const { os: deviceOS } = getUserAgentInfo();
  const isNonAndroidDevice = deviceOS !== 'Android';
  // Play Store builds: updates are delivered by Google Play — the in-app
  // APK self-updater (download/update button + New badge) must never show.
  const isPlayStoreDevice = isPlayStoreBuild();

  // Single shared fetch for build number (GitHub Actions run_number) + build
  // date, used by the Native App row, the download dialog, and the bottom
  // build info line — so we don't triple-fetch the same GitHub API calls.
  // Now polls every 5 min so the build number/date and "New" badge update live.
  const apkBuildInfo = useLatestApkBuildInfo();
  // Check if a newer APK build is available on GitHub (only meaningful
  // when running inside the native Android app). Compares the latest build
  // number against the installed build number — re-evaluates whenever the
  // polled latest build number changes.
  const { updateAvailable } = useAndroidAppUpdateCheck(apkBuildInfo?.buildNumber ?? null);
  // Download state lives here (Settings page level) — NOT inside the dialog —
  // so the status banner survives the dialog being closed immediately when
  // the download starts, and so the banner portal always renders relative to
  // the true viewport (never trapped by the dialog's transform).
  const apkDownload = useApkDownloadState(apkBuildInfo?.apkUrl);

  useEffect(() => {
    if (currentUser?.id) loadUserSettings(currentUser.id).then(setUserSettings);
  }, [currentUser?.id]);

  useEffect(() => {
    if (!currentUser?.id) return;
    base44.entities.AppUser.filter({ user_id: currentUser.id }, null, null, null, 'id,user_id,user_name,app_roles,status,driver_status,driver_id,driver_name,store_ids,city_id,city_ids,home_latitude,home_longitude,current_latitude,current_longitude,location_tracking_enabled,location_updated_at,preferred_travel_mode,sort_order,role,full_name,created_date,updated_date,ETrans_Email').then((appUsers) => {
      if (appUsers?.length > 0) {
        const email = appUsers[0].ETrans_Email || '';
        setETransEmail(email);
        // Drivers without an e-Transfer email: auto-open profile to prompt them to add it
        const isDriverOnly = Array.isArray(appUsers[0].app_roles) &&
          appUsers[0].app_roles.includes('driver') &&
          !appUsers[0].app_roles.includes('admin');
        if (isDriverOnly && !email) {
          setOpenPanel('profile');
        }
      }
    }).catch(() => {});
  }, [currentUser?.id]);

  const handleThemeChange = (newTheme) => {
    window.dispatchEvent(new CustomEvent('themePreferenceChanged', { detail: { theme: newTheme } }));
  };

  const sections = [
    {
      key: 'account',
      title: 'Account',
      icon: User,
      items: [
        { label: 'Profile', description: currentUser?.user_name || currentUser?.full_name || 'Tap to edit', onClick: () => setOpenPanel('profile') },
        { label: 'Email', description: currentUser?.email || 'Not available', eTransEmail: eTransEmail || 'Not set', disabled: true, isEmailRow: true, hideETransfer: Array.isArray(currentUser?.app_roles) && currentUser.app_roles.includes('dispatcher') && !currentUser.app_roles.includes('admin') && !currentUser.app_roles.includes('driver') },
      ],
    },
    {
      key: 'notifications',
      title: 'Notifications',
      icon: Bell,
      items: [
        { label: 'Push Notifications', description: 'Manage notification preferences', onClick: () => setOpenPanel('notifications') },
      ],
    },
    {
      key: 'appearance',
      title: 'Appearance',
      icon: Moon,
      items: [
        {
          label: 'Theme & Units',
          description: userSettings
            ? `${userSettings.theme_preference || 'light'} · ${userSettings.units_of_measurement || 'kilometers'}`
            : 'Light or Dark',
          onClick: () => setOpenPanel('appearance'),
        },
      ],
    },
    {
      key: 'devices',
      title: 'Devices',
      icon: Smartphone,
      items: [
        { label: 'Manage Devices', description: 'View and manage connected devices', onClick: () => setOpenPanel('devices') },
      ],
    },
    {
      key: 'app',
      title: 'Native App',
      icon: Download,
      disabled: isNonAndroidDevice,
      items: [
        {
          label: isPlayStoreDevice ? 'Android App (Play Store)'
            : updateAvailable ? 'Update Android App' : 'Download Android App',
          description: isNonAndroidDevice
            ? 'Not available on this device'
            : isPlayStoreDevice
              ? 'Updates are delivered automatically by Google Play'
              : updateAvailable
                ? 'A newer build is available — tap to update'
                : 'Install the native APK (Grey Icon)',
          subDescription: isNonAndroidDevice ? undefined : apkBuildInfo.buildText,
          onClick: (isNonAndroidDevice || isPlayStoreDevice) ? undefined : () => setOpenPanel('apk'),
          disabled: isNonAndroidDevice || isPlayStoreDevice,
          showUpdateBadge: isPlayStoreDevice ? false : updateAvailable,
        },
      ],
    },
  ];

  return (
    <div className="h-full overflow-y-auto pb-20" style={{ background: 'var(--bg-slate-50)' }}>
      <div className="max-w-2xl mx-auto p-4 space-y-4">
        <div className="mb-6">
          <h1 className="text-2xl font-bold mb-1 text-body">Settings</h1>
          <p className="text-sm text-soft">Manage your account, devices, and preferences.</p>
        </div>

        {sections.map((section) => {
          const SectionIcon = section.icon;
          return (
            <Card key={section.key} className={section.disabled ? 'opacity-50 bg-surface border-surface' : 'bg-surface border-surface'}>
              <CardHeader className="pb-3">
                <CardTitle className="text-base font-semibold flex items-center gap-2 text-body-2">
                  <SectionIcon className="w-4 h-4" />
                  {section.title}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-1">
                {section.items.map((item, i) => {
                  if (item.isEmailRow) {
                    return (
                      <div key={i} className="flex items-center gap-2 px-3 py-3 opacity-60">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium text-soft">Email</p>
                          <p className="text-sm truncate text-body">{item.description}</p>
                        </div>
                        {!item.hideETransfer && (
                          <>
                            <div className="w-px self-stretch" style={{ background: 'var(--border-slate-200)' }} />
                            <div className="flex-1 min-w-0">
                              <p className="text-xs font-medium text-soft">e-Transfer Email</p>
                              <p className="text-sm truncate text-body">{item.eTransEmail}</p>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  }
                  return (
                    <button
                      key={i}
                      onClick={item.onClick}
                      disabled={item.disabled}
                      className={`w-full flex items-center justify-between px-3 py-3 rounded-lg transition-colors text-left select-none ${item.disabled ? 'opacity-50 cursor-not-allowed' : 'hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800 active:bg-slate-100'}`}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-medium text-body">{item.label}</p>
                          {item.showUpdateBadge && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold text-white" style={{ background: '#2563EB' }}>
                              <RefreshCw className="w-2.5 h-2.5" />
                              New
                            </span>
                          )}
                        </div>
                        {item.description && <p className="text-sm truncate text-soft">{item.description}</p>}
                        {item.subDescription && <p className="text-xs truncate" style={{ color: 'var(--text-slate-400)' }}>{item.subDescription}</p>}
                      </div>
                      {!item.disabled && <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-400 flex-shrink-0 ml-2" />}
                    </button>
                  );
                })}
              </CardContent>
            </Card>
          );
        })}

        {/* Sign Out */}
        <Card className="bg-surface border-surface">
          <CardContent className="p-4">
            <Button onClick={() => authLogout(true)} variant="outline" className="w-full justify-start gap-2 select-none">
              <LogOut className="w-4 h-4" /> Sign Out
            </Button>
          </CardContent>
        </Card>

        <AccountDeletionSection />

        {/* Build Info */}
        <BuildInfoSection buildText={apkBuildInfo.buildText} />
      </div>

      {/* ── Dialogs ── */}
      <SettingsDialog open={openPanel === 'profile'} onOpenChange={(o) => !o && setOpenPanel(null)} title="Account" description="Update your display name and phone number." icon={User}>
        <ProfilePanel currentUser={currentUser} onClose={() => { setOpenPanel(null); base44.entities.AppUser.filter({ user_id: currentUser.id }).then((au) => { if (au?.length > 0) setETransEmail(au[0].ETrans_Email || ''); }).catch(() => {}); }} />
      </SettingsDialog>

      <SettingsDialog open={openPanel === 'notifications'} onOpenChange={(o) => !o && setOpenPanel(null)} title="Notifications" description="Control how and when you receive alerts." icon={Bell}>
        {userSettings && <NotificationsPanel currentUser={currentUser} settings={userSettings} />}
      </SettingsDialog>

      <SettingsDialog open={openPanel === 'appearance'} onOpenChange={(o) => !o && setOpenPanel(null)} title="Appearance" description="Choose your theme and measurement units." icon={Moon}>
        {userSettings && <AppearancePanel currentUser={currentUser} settings={userSettings} onThemeChange={handleThemeChange} />}
      </SettingsDialog>

      <SettingsDialog
        open={openPanel === 'devices'}
        onOpenChange={(o) => !o && setOpenPanel(null)}
        title="Devices"
        description="View and manage your registered devices."
        icon={Smartphone}
        // OWNER REQUEST (Dec 23 2026): desktop is centred on the WHOLE screen (no
        // mainAreaCentered, which centred on the area right of the sidebar) and a
        // phone gets a true full-screen sheet.
        fullScreenOnMobile
        contentClassName="max-w-[96rem]"
        contentStyle={{ maxWidth: `min(${devicesLayout.widthPx || 576}px, calc(100vw - 1rem))` }}
      >
        {currentUser && (
          <DevicesPanel currentUser={currentUser} onColumnCountChange={setDevicesLayout} />
        )}
      </SettingsDialog>
      <SettingsDialog open={openPanel === 'apk'} onOpenChange={(o) => !o && setOpenPanel(null)} title={updateAvailable ? 'Update Android App' : 'Native App'} description={updateAvailable ? 'A newer build is available.' : 'Download the Android APK.'} icon={updateAvailable ? RefreshCw : Download}>
        <ApkDownloadPanel updateAvailable={updateAvailable} buildInfo={apkBuildInfo} onClose={() => setOpenPanel(null)} download={apkDownload} />
      </SettingsDialog>
      {/* Portaled to document.body — renders at true viewport top-center regardless
          of dialog open/closed state or any transformed ancestor. */}
      <ApkDownloadBanner apkUrl={apkBuildInfo?.apkUrl} download={apkDownload} />
    </div>
  );
}