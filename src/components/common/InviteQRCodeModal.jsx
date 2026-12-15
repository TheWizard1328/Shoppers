import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { MultiSelect } from '@/components/ui/multi-select';
import { base44 } from '@/api/base44Client';
import { Copy, Download } from 'lucide-react';
import { userHasRole } from '@/components/utils/userRoles';
import { toast } from 'sonner';
import { useLatestApkBuildInfo } from '@/components/utils/useBuildInfo';

const PRODUCTION_DOMAIN = 'https://rxdeliver.wizardworxx.com';

// Sentinel "role" value for the Download Native App flow — not an actual user role,
// just a special entry in the same dropdown per the requested UX.
const DOWNLOAD_APP_VALUE = 'download_app';

export default function InviteQRCodeModal({ isOpen, onClose, currentUser, stores = [] }) {
  const [selectedRole, setSelectedRole] = useState('driver');
  const [selectedStores, setSelectedStores] = useState([]);
  const [selectedPlatform, setSelectedPlatform] = useState('android');
  const [qrUrl, setQrUrl] = useState(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [inviteUrl, setInviteUrl] = useState(null);

  // Latest Android APK build info (GitHub Releases) — used for the "Download Native App" QR.
  const { apkUrl, versionLabel, loaded: apkInfoLoaded } = useLatestApkBuildInfo();

  // Determine available roles and stores based on user role
  const isAdmin = userHasRole(currentUser, 'admin');
  const isDispatcher = userHasRole(currentUser, 'dispatcher');
  const isDriver = userHasRole(currentUser, 'driver');
  // OWNER DIRECTIVE (Dec 14 2026): store owners get the QR code generator button
  // on the mobile header. Their interface is dispatcher-like, so they get the
  // same QR a dispatcher gets: "log in on another device", not an invite generator
  // (an invite would mint accounts for a store they only operate).
  const isStoreOwner = userHasRole(currentUser, 'store_owner');

  // Drivers, dispatchers and store owners (non-admin) just get a "login on another device" QR — no invite needed
  const isExistingUserOnly = (isDriver || isDispatcher || isStoreOwner) && !isAdmin;

  // Set initial role based on user type
  useEffect(() => {
    if (!isOpen) return;

    setQrUrl(null);
    setInviteUrl(null);
    setSelectedPlatform('android');

    if (isDispatcher && !isAdmin) {
      setSelectedRole('dispatcher');
    } else if (isStoreOwner && !isAdmin) {
      // Store owner: dispatcher-style login QR.
      setSelectedRole('dispatcher');
    } else if (isDriver && !isAdmin && !isDispatcher) {
      setSelectedRole('driver');
    } else {
      setSelectedRole('driver');
    }
    setSelectedStores([]);
  }, [isOpen]);

  // Build store options - for drivers, expand stores with AM/PM slots
  const buildStoreOptions = (role) => {
    if (role !== 'driver') {
      // Dispatchers and others: simple store list
      return stores.map((store) => ({
        value: store.id,
        label: store.name
      }));
    }

    // Drivers: expand stores that have multiple time slots into AM/PM entries
    const options = [];
    stores.forEach((store) => {
      const hasAM = store.weekday_am_enabled || store.saturday_am_enabled || store.sunday_am_enabled;
      const hasPM = store.weekday_pm_enabled || store.saturday_pm_enabled || store.sunday_pm_enabled;

      if (hasAM && hasPM) {
        options.push({ value: `${store.id}__AM`, label: `${store.name} [AM]` });
        options.push({ value: `${store.id}__PM`, label: `${store.name} [PM]` });
      } else if (hasAM) {
        options.push({ value: store.id, label: `${store.name} [AM]` });
      } else if (hasPM) {
        options.push({ value: store.id, label: `${store.name} [PM]` });
      } else {
        options.push({ value: store.id, label: store.name });
      }
    });
    return options;
  };

  // Strip the __AM/__PM suffix to get actual store IDs for submission
  const getStoreIds = (selectedValues) => {
    return [...new Set(selectedValues.map((v) => v.replace(/__AM$|__PM$/, '')))];
  };

  const handleRoleChange = (role) => {
    setSelectedRole(role);
    setSelectedStores([]);
    setSelectedPlatform('android');
  };

  const availableRoles = isAdmin ?
  ['admin', 'dispatcher', 'driver', 'patient'] :
  isDriver && !isDispatcher ?
  ['driver', 'patient'] :
  isDispatcher ?
  ['dispatcher', 'driver', 'patient'] :
  ['driver', 'patient'];

  const roleLabels = {
    admin: 'Admin',
    dispatcher: 'Dispatcher',
    driver: 'Driver',
    patient: 'Patient',
    [DOWNLOAD_APP_VALUE]: 'Download Native App'
  };

  const isDownloadAppFlow = selectedRole === DOWNLOAD_APP_VALUE;

  const handleGenerateQR = async () => {
    if (!selectedRole) {
      toast.error('Please select a role');
      return;
    }

    // Download Native App flow — build a direct link to the APK (Android) or
    // show a "coming soon" message (iOS — no build exists yet).
    if (isDownloadAppFlow) {
      if (selectedPlatform === 'ios') {
        toast.error('The iOS app is coming soon — not available for download yet');
        return;
      }
      if (!apkUrl) {
        toast.error(apkInfoLoaded ? 'No APK build available yet' : 'Still loading the latest APK build — try again in a moment');
        return;
      }
      setInviteUrl(apkUrl);
      setQrUrl(apkUrl);
      return;
    }

    // For existing driver (non-admin) selecting "driver" role: show login QR
    if (isExistingUserOnly && selectedRole === 'driver') {
      const loginUrl = `${PRODUCTION_DOMAIN}`;
      setInviteUrl(loginUrl);
      setQrUrl(loginUrl);
      return;
    }

    // For dispatcher/driver (admin-generating), require at least one store
    if (!isExistingUserOnly && (selectedRole === 'dispatcher' || selectedRole === 'driver') && selectedStores.length === 0) {
      toast.error('Please select at least one store');
      return;
    }

    // Patient role: directly link to the patient portal login — no invite token needed
    if (selectedRole === 'patient') {
      const url = `${PRODUCTION_DOMAIN}/patient-login`;
      setInviteUrl(url);
      setQrUrl(url);
      return;
    }

    setIsGenerating(true);
    try {
      const response = await base44.functions.invoke('generateInviteQRCode', {
        role: selectedRole,
        store_ids: getStoreIds(selectedStores),
        app_origin: PRODUCTION_DOMAIN
      });

      if (response.data?.success || response.success) {
        const url = response.data?.inviteUrl || response.inviteUrl;
        setInviteUrl(url);
        setQrUrl(url);
        toast.success('QR code generated successfully');
      } else {
        toast.error('Failed to generate QR code');
      }
    } catch (error) {
      console.error('Error generating QR code:', error);
      toast.error('Failed to generate QR code');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopyURL = () => {
    if (inviteUrl) {
      navigator.clipboard.writeText(inviteUrl);
      toast.success('URL copied to clipboard');
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent
        className="w-full max-w-md pb-2 sm:pb-4"
        /* Panel edge matches the settings popup: 1px slate border plus a matching
           outline, which renders in light AND dark (owner request Nov 8 2026).
           Bottom padding is tighter on a phone (pb-2) where the dialog nearly fills
           the screen, and stays pb-4 from sm upward where there is room. */
        style={{
          borderWidth: '1px',
          borderStyle: 'solid',
          borderColor: 'rgba(148, 163, 184, 0.9)',
          outline: '1px solid rgba(148, 163, 184, 0.95)',
          outlineOffset: '-1px',
        }}>
        <DialogHeader>
          <DialogTitle>{'Generate QR Code'}</DialogTitle>
        </DialogHeader>

        {!qrUrl ?
        <div className="space-y-4">
            {/* Role Selection */}
            <div>
              <label className="text-sm font-medium mb-2 block">Role</label>
              <Select value={selectedRole} onValueChange={handleRoleChange}>
                <SelectTrigger className="border-slate-400 dark:border-slate-500">
                  <SelectValue placeholder="Select a role" />
                </SelectTrigger>
                <SelectContent className="z-[10010] border border-slate-400 dark:border-slate-500">
                  {availableRoles.map((role) =>
                <SelectItem key={role} value={role}>
                      {roleLabels[role] || role.charAt(0).toUpperCase() + role.slice(1)}
                    </SelectItem>
                )}
                  <SelectItem value={DOWNLOAD_APP_VALUE}>
                    {roleLabels[DOWNLOAD_APP_VALUE]}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Platform Selection — only for Download Native App */}
            {isDownloadAppFlow &&
          <div>
                <label className="text-sm font-medium mb-2 block">Platform</label>
                <Select value={selectedPlatform} onValueChange={setSelectedPlatform}>
                  <SelectTrigger className="border-slate-400 dark:border-slate-500">
                    <SelectValue placeholder="Select a platform" />
                  </SelectTrigger>
                  <SelectContent className="z-[10010] border border-slate-400 dark:border-slate-500">
                    <SelectItem value="android">
                      Android{apkInfoLoaded && versionLabel ? ` (${versionLabel})` : ''}
                    </SelectItem>
                    <SelectItem value="ios">iOS</SelectItem>
                  </SelectContent>
                </Select>
                {selectedPlatform === 'ios' &&
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">
                    The iOS app is coming soon — not available for download yet.
                  </p>
            }
                {selectedPlatform === 'android' && !apkUrl &&
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">
                    {apkInfoLoaded ? 'No APK build available yet.' : 'Loading latest APK build…'}
                  </p>
            }
              </div>
          }

            {/* Store Selection */}
            {!isDownloadAppFlow && (selectedRole === 'driver' || selectedRole === 'dispatcher') &&
          <div className="py-1">
                <label className="text-sm font-medium mb-2 block">
                  Assign Stores {isDispatcher && !isAdmin ? '(Your Stores)' : ''}
                </label>
                {isDispatcher && !isAdmin ?
            <div className="space-y-2">
                    {stores.
              filter((s) => currentUser.store_ids?.includes(s.id)).
              map((store) =>
              <div key={store.id} className="text-sm p-2 bg-slate-50 dark:bg-slate-800 rounded">
                          {store.name}
                        </div>
              )}
                  </div> :

            <MultiSelect
              options={buildStoreOptions(selectedRole)}
              value={selectedStores}
              onChange={setSelectedStores}
              placeholder="Select stores" />

            }
              </div>
          }

            <Button
            onClick={handleGenerateQR}
            disabled={isGenerating || isDownloadAppFlow && selectedPlatform === 'ios'}
            className="w-full bg-emerald-600 hover:bg-emerald-700 py-4">
            
              {isGenerating ? 'Generating...' : 'Generate QR Code'}
            </Button>
          </div> :

        <div className="space-y-4 flex flex-col items-center">
            <div className="p-4 bg-white dark:bg-slate-900 rounded-lg border">
              <img
              src={`https://api.qrserver.com/v1/create-qr-code/?size=256x256&data=${encodeURIComponent(qrUrl)}`}
              alt="Invite QR Code"
              className="w-64 h-64" />
            
            </div>

            <p className="text-xs text-slate-500 dark:text-slate-400 text-center">
              {isDownloadAppFlow ?
            <>Scan to download the <span className="font-semibold">Android APK{versionLabel ? ` (${versionLabel})` : ''}</span>.</> :
            selectedRole === 'patient' ?
            <>Scan to open the <span className="font-semibold">Patient Portal</span> login page.</> :
            isExistingUserOnly && selectedRole === 'driver' ?
            <>Scan to log in with your existing account on another device.</> :
            <>Invite role: <span className="font-semibold">{selectedRole}</span></>
            }
            </p>

            <div className="space-y-2 w-full">
              <Button
              onClick={handleCopyURL}
              variant="outline"
              className="w-full gap-2">
              
                <Copy className="w-4 h-4" />
                Copy URL
              </Button>
              <Button
              onClick={() => {
                const link = document.createElement('a');
                link.href = `https://api.qrserver.com/v1/create-qr-code/?size=512x512&data=${encodeURIComponent(qrUrl)}`;
                link.download = 'invite-qr-code.png';
                link.click();
              }}
              variant="outline"
              className="w-full gap-2">
              
                <Download className="w-4 h-4" />
                Download QR Code
              </Button>
              <Button
              onClick={() => {
                setQrUrl(null);
                setInviteUrl(null);
              }}
              className="w-full bg-slate-200 text-slate-900 dark:text-slate-100 hover:bg-slate-300">
              
                Generate Another
              </Button>
            </div>
          </div>
        }
      </DialogContent>
    </Dialog>);

}