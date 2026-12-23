import React, { useState, useEffect } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { getUserAgentInfo } from '../utils/deviceUtils';

export default function DeviceForm({
  device, existingDevices, onSubmit, onCancel,
  // Owner directive Oct 30 2026: primary tracking is a driver / App Owner
  // control. When false the checkbox is hidden AND a new device is never
  // silently created as primary (the old "first device defaults to primary"
  // rule would otherwise hand a dispatcher the flag the button no longer grants).
  canSetPrimary = true,
}) {
  const [deviceName, setDeviceName] = useState('');
  const [isPrimary, setIsPrimary] = useState(false);
  const [status, setStatus] = useState('active');
  const [deviceType, setDeviceType] = useState('Mobile');

  useEffect(() => {
    if (device) {
      setDeviceName(device.device_name || '');
      setIsPrimary(device.is_primary_tracker || false);
      setStatus(device.status || 'active');
      setDeviceType(device.device_info?.device_type || 'Mobile');
    } else {
      // New device - suggest default name
      const { deviceType: detectedType, os } = getUserAgentInfo();
      setDeviceName(`${os} ${detectedType}`);
      setDeviceType(detectedType);
      
      // If no existing devices, make this primary by default
      if (canSetPrimary && (!existingDevices || existingDevices.length === 0)) {
        setIsPrimary(true);
      }
    }
  }, [device, existingDevices]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    
    if (!deviceName.trim()) {
      alert('Please enter a device name');
      return;
    }

    const deviceData = {
      device_name: deviceName.trim(),
      // Never let a non-driver/non-owner change the primary flag: keep whatever
      // the record already has, and default a brand-new device to not primary.
      is_primary_tracker: canSetPrimary ? isPrimary : (device?.is_primary_tracker || false),
      status,
      device_info: {
        ...device?.device_info,
        device_type: deviceType
      }
    };

    // If setting as primary, include flag to unset others
    if (canSetPrimary && isPrimary && !device?.is_primary_tracker) {
      deviceData.unset_other_primary = true;
    }

    await onSubmit(deviceData, device?.id);
  };

  return (
    <Dialog open={true} onOpenChange={onCancel}>
      {/* OWNER REPORT (Dec 23 2026): "I just click the button and the form opened
          but it opened in behind the already open device settings panel."
          DevicesPanel is rendered INSIDE the Settings panel, and that panel is a
          Dialog pinned at z-[10200] on desktop and z-[10300] on phones (with its
          dimmer at z-[10299]). This form used the stock dialog layer, 10000/10001,
          so it always painted UNDERNEATH the settings panel it was opened from —
          the Add New Device click looked like nothing happened.
          The form now sits above that panel (10400/10401) and below the layers that
          must still cover it: the confirm dialogs at z-[60000] and Device
          Registration at z-[67000]. On the standalone Devices page there is no
          panel above it, so the same numbers are harmless there. */}
      <DialogContent
        className="max-w-md bg-surface border-slate-300 dark:border-slate-600 z-[10401]"
        overlayClassName="z-[10400]">
        <DialogHeader>
          <DialogTitle className="text-body">
            {device ? 'Edit Device' : 'Add New Device'}
          </DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="deviceName" className="text-body-2">Device Name</Label>
            <Input
              id="deviceName"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="e.g., My iPhone 15 Pro"
              className="text-body bg-surface border-slate-300 dark:border-slate-600"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="deviceType" className="text-body-2">Device Type</Label>
            <Select value={deviceType} onValueChange={setDeviceType}>
              <SelectTrigger id="deviceType" className="bg-surface border-slate-300 dark:border-slate-600 text-body">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[99999] pointerEvents-auto">
                <SelectItem value="Mobile">Mobile</SelectItem>
                <SelectItem value="Tablet">Tablet</SelectItem>
                <SelectItem value="Desktop">Desktop</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="status" className="text-body-2">Status</Label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger id="status" className="bg-surface border-slate-300 dark:border-slate-600 text-body">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="z-[99999] pointerEvents-auto">
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {canSetPrimary && (
          <div className="flex items-center space-x-2 p-3 rounded-lg" style={{ background: 'var(--bg-slate-50)' }}>
            <input
              type="checkbox"
              id="isPrimary"
              checked={isPrimary}
              onChange={(e) => setIsPrimary(e.target.checked)}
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

          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onCancel} className="flex-1 border-slate-300 dark:border-slate-600 bg-surface hover:bg-slate-100 dark:hover:bg-slate-700 text-body">
              Cancel
            </Button>
            <Button type="submit" className="flex-1 bg-blue-600 hover:bg-blue-700 text-white">
              {device ? 'Update' : 'Create'} Device
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}