import React, { useState, useEffect, useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { X, Calendar, Trash2 } from 'lucide-react';
import { MultiSelect } from '@/components/ui/multi-select';
import { PhoneInput } from '@/components/ui/phone-input';
import { useAppData } from '../utils/AppDataContext';
import { format } from 'date-fns';
import { toDateOnlyStr, parseDateOnlyLocal } from '@/components/utils/dateOnly';

const ROLE_LABELS = {
  admin: 'Admin',
  dispatcher: 'Dispatcher',
  driver: 'Driver',
  store_owner: 'Store Owner'
};

// User Status (driver_status) options, filtered by app role. Driver options
// take priority when a user has both driver + dispatcher roles. Falls back
// to the full set for admin/store_owner-only users (no duty concept for them).
const DRIVER_STATUS_OPTIONS = [
  { value: 'off_duty', label: 'Off Duty' },
  { value: 'on_duty', label: 'On Duty' },
  { value: 'on_break', label: 'On Break' }
];
const DISPATCHER_STATUS_OPTIONS = [
  { value: 'off_duty', label: 'Off Line' },
  { value: 'online', label: 'On Line' }
];
const DEFAULT_STATUS_OPTIONS = [
  { value: 'online', label: 'Online' },
  { value: 'on_duty', label: 'On Duty' },
  { value: 'on_break', label: 'On Break' },
  { value: 'off_duty', label: 'Off Duty' }
];

function getStatusOptionsForRoles(roles) {
  const list = roles || [];
  if (list.includes('driver')) return DRIVER_STATUS_OPTIONS;
  if (list.includes('dispatcher')) return DISPATCHER_STATUS_OPTIONS;
  return DEFAULT_STATUS_OPTIONS;
}

export default function AppUserForm({ appUser, authUsers, stores, cities, companies = [], onSave, onCancel }) {
  const { setIsFormOverlayOpen } = useAppData();

  const [formData, setFormData] = useState({
    user_id: '',
    app_roles: ['driver'],
    user_name: '',
    status: 'active',
    driver_status: 'off_duty',
    phone: '',
    city_id: '',
    city_ids: [],
    store_ids: [],
    company_id: '',
    company_ids: [],
    sort_order: 0,
    home_latitude: null,
    home_longitude: null,
    pay_rate_history: [],
    pay_cycle_type: 'monthly'
  });

  useEffect(() => {
    if (appUser) {
      // Handle migration from city_id to city_ids
      let cityIds = appUser.city_ids || [];
      if (cityIds.length === 0 && appUser.city_id) {
        cityIds = [appUser.city_id];
      }

      setFormData({
        user_id: appUser.user_id || '',
        app_roles: appUser.app_roles || ['driver'],
        user_name: appUser.user_name || '',
        status: appUser.status || 'active',
        driver_status: appUser.driver_status || 'off_duty',
        phone: appUser.phone || '',
        city_id: appUser.city_id || '',
        city_ids: cityIds,
        store_ids: appUser.store_ids || [],
        // OWNER REPORT (Dec 14 2026): the form had no company field at all, so a dispatcher's
        // company could never be changed here and the store dispatcher list kept reading the old one.
        // Owner follow-up same day: companies are a multi select like Assigned Stores, so a user can
        // belong to several. company_id stays the primary (the first one picked) for payroll.
        company_id: appUser.company_id || '',
        company_ids: (Array.isArray(appUser.company_ids) && appUser.company_ids.length
          ? appUser.company_ids
          : (appUser.company_id ? [appUser.company_id] : [])),
        sort_order: appUser.sort_order || 0,
        home_latitude: appUser.home_latitude || null,
        home_longitude: appUser.home_longitude || null,
        pay_rate_history: appUser.pay_rate_history || [],
        pay_cycle_type: appUser.pay_cycle_type || 'monthly'
      });
    } else {
      // Reset form data when appUser is null (adding new user)
      setFormData({
        user_id: '',
        app_roles: ['driver'],
        user_name: '',
        status: 'active',
        driver_status: 'off_duty',
        phone: '',
        city_id: '',
        city_ids: [],
        store_ids: [],
        company_id: '',
        company_ids: [],
        sort_order: 0,
        home_latitude: null,
        home_longitude: null,
        pay_rate_history: [],
        pay_cycle_type: 'monthly'
      });
    }
  }, [appUser]);

  // Prevent background scrolling when form is open
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = 'unset';
    };
  }, []);

  useEffect(() => {
    setIsFormOverlayOpen(true);
    return () => {
      setIsFormOverlayOpen(false);
    };
  }, [setIsFormOverlayOpen]);

  const handleSubmit = (e) => {
    e.preventDefault();
    e.stopPropagation();
    // Backfill pay_cycle_type on legacy history entries missing it.
    // Use the ORIGINAL appUser.pay_cycle_type (before any form edits) as the default —
    // NOT formData.pay_cycle_type which may be the NEW cycle being changed to.
    const originalCycleType = appUser?.pay_cycle_type || formData.pay_cycle_type || 'monthly';
    const normalizedHistory = (formData.pay_rate_history || []).map(entry => ({
      ...entry,
      pay_cycle_type: entry.pay_cycle_type || originalCycleType,
      gst_hst_enabled: entry.gst_hst_enabled ?? false
    }));
    const dataToSave = {
      ...formData,
      city_id: formData.city_ids?.[0] || '',
      company_id: formData.company_ids?.[0] || '',
      pay_rate_history: normalizedHistory
    };
    onSave(dataToSave);
  };

  const handleRoleToggle = (role) => {
    const currentRoles = formData.app_roles || [];
    const newRoles = currentRoles.includes(role) ?
    currentRoles.filter((r) => r !== role) :
    [...currentRoles, role];

    // Keep driver_status valid for the new role set — reset to the first
    // valid option if the current value no longer applies (e.g. switching
    // from driver to dispatcher-only while status was 'on_break').
    const validOptions = getStatusOptionsForRoles(newRoles);
    const nextDriverStatus = validOptions.some((o) => o.value === formData.driver_status) ?
    formData.driver_status :
    validOptions[0].value;

    setFormData({ ...formData, app_roles: newRoles, driver_status: nextDriverStatus });
  };

  // Stores narrowed by the companies and cities picked above (owner request
  // Dec 14 2026). A store carries a single company_id and one city_id, so a
  // company selection matches on company_id and a city selection on city_id.
  // Anything already assigned to this user is always kept in the list, even if
  // the filters no longer cover it, so an existing assignment can never be
  // silently hidden from the panel (it would look like it had been removed).
  const storeFilterActive = (formData.company_ids?.length || 0) > 0 || (formData.city_ids?.length || 0) > 0;
  const storeOptions = useMemo(() => {
    const all = [...(stores || [])].filter(Boolean);
    const citySet = new Set(formData.city_ids || []);
    const companySet = new Set(formData.company_ids || []);
    const assigned = new Set(formData.store_ids || []);
    const matches = (store) => {
      if (citySet.size > 0 && !citySet.has(store.city_id)) return false;
      if (companySet.size > 0 && !companySet.has(store.company_id)) return false;
      return true;
    };
    return all.
    filter((store) => matches(store) || assigned.has(store.id)).
    sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity) ||
      String(a.name || '').localeCompare(String(b.name || ''))).
    map((store) => ({ label: store.name, value: store.id }));
  }, [stores, formData.city_ids, formData.company_ids, formData.store_ids]);

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[10002] flex items-center justify-center p-4">
      <Card className="w-full max-w-md max-h-[90vh] overflow-y-auto">
        <CardHeader className="px-6 py-2 space-y-1.5 flex flex-row items-center justify-between">
          <CardTitle>{appUser ? 'Edit User' : 'Add New User'}</CardTitle>
          <Button variant="ghost" size="icon" onClick={onCancel}>
            <X className="w-4 h-4" />
          </Button>
        </CardHeader>
        <CardContent className="p-2 px-3 py-3">
          <form onSubmit={handleSubmit} className="space-y-1">
            {/* User Email Selection */}
            <div>
              <Label htmlFor="user_id">User Email *</Label>
              <Select
                value={formData.user_id}
                onValueChange={(value) => setFormData((prev) => ({ ...prev, user_id: value }))}
                required>

                <SelectTrigger id="user_id" className="border-slate-300 dark:border-slate-600">
                  <SelectValue placeholder="Select user by email..." />
                </SelectTrigger>
                <SelectContent className="z-[10003]">
                  {authUsers.map((user) =>
                  <SelectItem key={user.id} value={user.id}>
                      {user.email} - {user.full_name}
                    </SelectItem>
                  )}
                </SelectContent>
              </Select>
            </div>

            {/* Display Name, Status and Phone on one row */}
            <div className="grid grid-cols-3 gap-2">
              <div>
                <Label htmlFor="user_name">Display Name *</Label>
                <Input
                  id="user_name"
                  value={formData.user_name}
                  onChange={(e) => setFormData((prev) => ({ ...prev, user_name: e.target.value }))}
                  placeholder="Display name"
                  required
                  className="border-slate-300 dark:border-slate-600 h-9" />
              </div>

              <div>
                <Label>Status</Label>
                <Select value={formData.status} onValueChange={(value) => setFormData({ ...formData, status: value })}>
                  <SelectTrigger className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[10003]">
                    <SelectItem value="active">Active</SelectItem>
                    <SelectItem value="inactive">Inactive</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* Phone Input */}
              <div>
                <Label htmlFor="phone">Phone Number</Label>
                <PhoneInput
                  id="phone"
                  value={formData.phone}
                  onChange={(value) => setFormData((prev) => ({ ...prev, phone: value }))}
                  placeholder="Phone number"
                  className="h-9" />
              </div>
            </div>

            {/* App Roles on their own full-width row — bigger buttons */}
            <div>
              <Label>App Roles</Label>
              <div className="grid grid-cols-4 gap-2">
                {['admin', 'dispatcher', 'driver', 'store_owner'].map((role) =>
                <Button
                  key={role}
                  type="button"
                  size="sm"
                  variant={formData.app_roles?.includes(role) ? 'default' : 'outline'}
                  onClick={() => handleRoleToggle(role)}
                  className="text-xs sm:text-sm px-1 h-10 whitespace-nowrap">
                    {ROLE_LABELS[role]}
                  </Button>
                )}
              </div>
            </div>

            {/* ── Owner request (Dec 14 2026, 9:43 PM): "the App User - Edit User
                panel shows a multi select Stores list for the Store Owner + City +
                Company combo", with Companies, then Cities, then Stores all listed
                right below the App Roles buttons. So the three scoping selectors
                now sit together directly under App Roles, in that order, and the
                store list is narrowed by whichever companies and cities are
                picked above it. ── */}

            {/* Companies — first, because it decides which stores exist at all */}
            <div>
              <Label>Assigned Companies</Label>
              <MultiSelect
                options={[...companies].map((c) => ({ label: c.name, value: c.id }))}
                value={formData.company_ids || []}
                onChange={(values) => setFormData((prev) => ({ ...prev, company_ids: values }))}
                placeholder="Select companies..." />
              <p className="text-xs text-muted-foreground mt-1">
                The first one picked is the primary company. Drives payroll and which stores this user can dispatch for.
              </p>
            </div>

            {/* Cities — second, narrows the store list below */}
            <div>
              <Label>Assigned Cities</Label>
              <MultiSelect
                options={[...cities].
                sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity)).
                map((c) => ({ label: c.name, value: c.id }))}
                value={formData.city_ids || []}
                onChange={(values) => setFormData((prev) => ({ ...prev, city_ids: values }))}
                placeholder="Select cities..." />
            </div>

            {/* Stores — third. Store owners need this as much as dispatchers do:
                it is what scopes them to their stores (owner portals, invoices,
                metrics). Options follow the companies and cities picked above. */}
            {(formData.app_roles?.includes('store_owner') || formData.app_roles?.includes('dispatcher')) &&
            <div>
                <Label>Assigned Stores</Label>
                <MultiSelect
                options={storeOptions}
                value={formData.store_ids || []}
                onChange={(values) => setFormData((prev) => ({ ...prev, store_ids: values }))}
                placeholder={storeOptions.length === 0 ? 'No stores match those companies and cities' : 'Select stores...'} />
                <p className="text-xs text-muted-foreground mt-1">
                  {storeFilterActive
                    ? 'Narrowed to the stores that match the companies and cities picked above. A store that is already assigned stays listed even if the filters no longer cover it.'
                    : 'Every store is listed. Pick companies or cities above to narrow the list.'}
                </p>
              </div>
            }

            {/* Sort Order and User Status on same row */}
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Sort Order</Label>
                <Input
                  type="number"
                  value={formData.sort_order}
                  onChange={(e) => setFormData({ ...formData, sort_order: parseInt(e.target.value) || 0 })}
                  className="h-9" />
              </div>

              <div>
                <Label>User Status</Label>
                <Select 
                  value={formData.driver_status} 
                  onValueChange={(value) => setFormData({ ...formData, driver_status: value })}>
                  <SelectTrigger className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[10003]">
                    {getStatusOptionsForRoles(formData.app_roles).map((opt) =>
                    <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Home GPS Coordinates on same row */}
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Home Latitude</Label>
                <Input
                  type="number"
                  step="any"
                  value={formData.home_latitude || ''}
                  onChange={(e) => setFormData({ ...formData, home_latitude: e.target.value ? parseFloat(e.target.value) : null })}
                  placeholder="e.g. 53.5461" />

              </div>

              <div>
                <Label>Home Longitude</Label>
                <Input
                  type="number"
                  step="any"
                  value={formData.home_longitude || ''}
                  onChange={(e) => setFormData({ ...formData, home_longitude: e.target.value ? parseFloat(e.target.value) : null })}
                  placeholder="e.g. -113.4938" />

              </div>
            </div>

            {/* Pay Rate History */}
            {formData.pay_rate_history && formData.pay_rate_history.length > 0 && (
              <div className="pt-2 border-t">
                <Label className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2 block flex items-center gap-1">
                  <Calendar className="w-3 h-3" />
                  Pay Rate History
                </Label>
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {formData.pay_rate_history
                    .sort((a, b) => toDateOnlyStr(b.effective_date).localeCompare(toDateOnlyStr(a.effective_date)))
                    .map((entry, idx) => (
                      <div key={idx} className="text-xs p-2 bg-slate-50 dark:bg-slate-800 rounded flex justify-between items-center gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-medium text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {format(parseDateOnlyLocal(entry.effective_date) || new Date(), 'MMM dd, yyyy')}
                          </span>
                          <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 whitespace-nowrap font-medium">
                            {(() => {
                              const c = entry.pay_cycle_type || 'monthly';
                              return c === 'semimonthly' ? 'Semi-Mo' : c === 'biweekly' ? 'Bi-Wk' : c === 'weekly' ? 'Wkly' : c.charAt(0).toUpperCase() + c.slice(1);
                            })()}
                          </span>
                        </div>
                        <div className="text-slate-600 dark:text-slate-400 text-[10px]">
                          ${(entry.pay_rate_per_delivery || 0).toFixed(2)} / ${(entry.extra_km_rate || 0).toFixed(2)}/km / {(entry.extra_km_limit || 0).toFixed(2)}km / OS: ${(entry.oversized_item_rate || 0).toFixed(2)}
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-5 w-5 p-0 text-red-500 hover:text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:text-red-300 dark:hover:bg-red-950"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setFormData(prev => ({
                              ...prev,
                              pay_rate_history: prev.pay_rate_history.filter((_, i) => i !== idx)
                            }));
                          }}
                        >
                          <Trash2 className="w-3 h-3" />
                        </Button>
                      </div>
                    ))}
                </div>
              </div>
            )}

            <div className="py-2 flex justify-end gap-3">
              <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
              </Button>
              <Button type="submit" className="bg-emerald-500 hover:bg-emerald-600">
                {appUser ? 'Update' : 'Create'} User
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>);

}