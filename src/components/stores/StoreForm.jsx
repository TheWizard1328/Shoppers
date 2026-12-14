import React, { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { formatPhoneNumber } from '../utils/phoneFormatter';
import { Building, MapPin, X, CreditCard, Plus, Trash2, Mail } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { sortUsers } from '../utils/sorting';
import { PhoneInput } from "@/components/ui/phone-input";
import { motion } from 'framer-motion';
import { useAppData } from '../utils/AppDataContext';
import { base44 } from '@/api/base44Client';
import { edmontonTodayKey } from '@/components/utils/albertaTime';
import { resolveDeliveryCompanyId, LOGISTICS_COMPANY_ID } from '@/components/utils/deliveryIdentity';
import { offlineDB } from '@/components/utils/offlineDatabase';
import { useUser } from '../utils/UserContext';
import { isAppOwner } from '@/components/utils/userRoles';

export default function StoreForm({ store, cities = [], drivers = [], allUsers = [], onSave, onCancel }) {
  // OWNER RULE (Dec 13 2026): only the app owner may see or use company filters and
  // selectors anywhere in the app, so this company selector is owner-only.
  const { currentUser } = useUser();
  const canManageCompanies = isAppOwner(currentUser);
  // Safely get context - may not be available if rendered outside AppDataProvider
  const appDataContext = useAppData();
  const setIsFormOverlayOpen = appDataContext?.setIsFormOverlayOpen;

  const [squareLocationConfigs, setSquareLocationConfigs] = useState([]);
  // COMPANY PICKER (owner request Dec 13 2026): the store's company must be a
  // visible choice, not a silent stamp. Offline copy first, then the server list.
  const [companies, setCompanies] = useState([]);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const local = await offlineDB.getAll(offlineDB.STORES.COMPANIES).catch(() => []);
        const list = local && local.length ?
        local :
        await base44.entities.Company.list('-created_date', 50).catch(() => []);
        if (alive) setCompanies(Array.isArray(list) ? list.filter((c) => c && c.name) : []);
      } catch (_) {
        if (alive) setCompanies([]);
      }
    })();
    return () => {alive = false;};
  }, []);

  useEffect(() => {
    const loadSquareConfigs = async () => {
      try {
        const configs = await base44.entities.SquareLocationConfig.filter({ status: 'active' });
        setSquareLocationConfigs(configs || []);
      } catch (error) {
        console.error('Failed to load Square location configs:', error);
      }
    };
    loadSquareConfigs();
  }, []);

  // Helper to find driver ID based on name, for backward compatibility during initialization
  const findDriverIdFromName = (driverName, allDrivers) => {
    if (!driverName || !allDrivers || allDrivers.length === 0) return null;

    // Try to match by full name first
    let matchedDriver = allDrivers.find((d) => d && (d.user_name === driverName || d.full_name === driverName));
    if (matchedDriver) return matchedDriver.id;

    // If not found, try by first name
    const firstName = driverName.split(' ')[0].toLowerCase().trim();
    matchedDriver = allDrivers.find((d) => {
      if (!d || !d.user_name && !d.full_name) return false;
      const driverFirstName = (d.user_name || d.full_name).split(' ')[0].toLowerCase().trim();
      return driverFirstName === firstName;
    });
    return matchedDriver ? matchedDriver.id : null;
  };

  // Helper to find dispatcher by checking both User ID and AppUser ID
  const findDispatcherFromStore = (dispatcherId, users) => {
    if (!dispatcherId || !users || users.length === 0) return null;

    // First try to match by User ID (correct way)
    let dispatcher = users.find((u) => u && u.id === dispatcherId);

    // If not found, try to match by AppUser record ID (legacy/incorrect way)
    if (!dispatcher) {
      const appUser = users.find((u) => u && u._appUserId === dispatcherId);
      if (appUser) {
        console.warn('[StoreForm] Found dispatcher by AppUser ID (legacy). Store data needs migration.');
        dispatcher = appUser;
      }
    }

    return dispatcher;
  };

  // Helper to find dispatcher ID based on name, for backward compatibility
  const findDispatcherIdFromName = (dispatcherName, users) => {
    if (!dispatcherName || !users || users.length === 0) return null;
    let matchedUser = users.find((u) => u && (u.user_name === dispatcherName || u.full_name === dispatcherName));
    return matchedUser ? matchedUser.id : null;
  };

  const [formData, setFormData] = useState(() => {
    const defaultData = {
      id: '',
      name: "",
      abbreviation: "",
      address: "",
      phone: "",
      latitude: null,
      longitude: null,
      city_id: "",
      sort_order: null,
      color: "", // This field was removed from the outline, but keeping it in defaultData and `store` merge for robustness.
      dispatcher_name: "",
      dispatcher_id: null,
      square_location_config_id: null,
      status: "active",
      // OWNER REPORT (Dec 13 2026): every new store was silently stamped with the
      // default company (RGistics) by createGenericEntityLocal, with no way to pick
      // one. The form now carries the company explicitly so the value is visible and
      // editable, and it seeds the same default so nothing changes until you pick.
      company_id: "",
      pays_app_fees: false,
      app_fee_history: [],
      patient_scan_day: null,
      // Weekday fields
      weekday_am_start: "09:00",
      weekday_am_end: "12:00",
      weekday_am_enabled: true,
      weekday_am_driver: "", // Legacy name field
      weekday_am_driver_id: null,
      weekday_pm_start: "13:00",
      weekday_pm_end: "17:00",
      weekday_pm_enabled: true,
      weekday_pm_driver: "", // Legacy name field
      weekday_pm_driver_id: null,
      // Saturday fields
      saturday_am_start: "09:00",
      saturday_am_end: "12:00",
      saturday_am_enabled: true,
      saturday_am_driver: "", // Legacy name field
      saturday_am_driver_id: null,
      saturday_pm_start: "13:00",
      saturday_pm_end: "17:00",
      saturday_pm_enabled: true,
      saturday_pm_driver: "", // Legacy name field
      saturday_pm_driver_id: null,
      // Sunday fields
      sunday_am_start: "09:00",
      sunday_am_end: "12:00",
      sunday_am_enabled: true,
      sunday_am_driver: "", // Legacy name field
      sunday_am_driver_id: null,
      sunday_pm_start: "13:00",
      sunday_pm_end: "17:00",
      sunday_pm_enabled: true,
      sunday_pm_driver: "", // Legacy name field
      sunday_pm_driver_id: null
    };

    if (store) {
      const initialData = { ...defaultData, ...store };
      if (!String(initialData.company_id || '').trim()) initialData.company_id = '';

      // Ensure sort_order, latitude, longitude are null if not provided
      initialData.sort_order = store.sort_order ?? null;
      initialData.latitude = store.latitude ?? null;
      initialData.longitude = store.longitude ?? null;

      // Handle dispatcher ID resolution
      if (initialData.dispatcher_id) {
        const foundDispatcher = findDispatcherFromStore(initialData.dispatcher_id, allUsers);
        if (foundDispatcher) {
          initialData.dispatcher_id = foundDispatcher.id;
          initialData.dispatcher_name = foundDispatcher.user_name || foundDispatcher.full_name;
        } else if (initialData.dispatcher_name) {
          initialData.dispatcher_id = findDispatcherIdFromName(initialData.dispatcher_name, allUsers);
          if (!initialData.dispatcher_id) initialData.dispatcher_id = null;
        } else {
          initialData.dispatcher_id = null;
          initialData.dispatcher_name = "";
        }
      } else if (initialData.dispatcher_name) {
        initialData.dispatcher_id = findDispatcherIdFromName(initialData.dispatcher_name, allUsers);
      }

      // CRITICAL FIX: Load driver IDs from correct schema field names
      initialData.weekday_am_driver_id = store.weekday_am_driver_id ?? null;
      initialData.weekday_pm_driver_id = store.weekday_pm_driver_id ?? null;
      initialData.saturday_am_driver_id = store.saturday_am_driver_id ?? null;
      initialData.saturday_pm_driver_id = store.saturday_pm_driver_id ?? null;
      initialData.sunday_am_driver_id = store.sunday_am_driver_id ?? null;
      initialData.sunday_pm_driver_id = store.sunday_pm_driver_id ?? null;

      // Enabled flags should default to true if not explicitly set in store
      initialData.weekday_am_enabled = store.weekday_am_enabled ?? true;
      initialData.weekday_pm_enabled = store.weekday_pm_enabled ?? true;
      initialData.saturday_am_enabled = store.saturday_am_enabled ?? true;
      initialData.saturday_pm_enabled = store.saturday_pm_enabled ?? true;
      initialData.sunday_am_enabled = store.sunday_am_enabled ?? true;
      initialData.sunday_pm_enabled = store.sunday_pm_enabled ?? true;

      // Backward compatibility: if _id is still null but name exists, try to find ID
      const timeSlotMappings = [
      { slot: 'weekday_am', idField: 'weekday_am_driver_id', nameField: 'weekday_am_driver' },
      { slot: 'weekday_pm', idField: 'weekday_pm_driver_id', nameField: 'weekday_pm_driver' },
      { slot: 'saturday_am', idField: 'saturday_am_driver_id', nameField: 'saturday_am_driver' },
      { slot: 'saturday_pm', idField: 'saturday_pm_driver_id', nameField: 'saturday_pm_driver' },
      { slot: 'sunday_am', idField: 'sunday_am_driver_id', nameField: 'sunday_am_driver' },
      { slot: 'sunday_pm', idField: 'sunday_pm_driver_id', nameField: 'sunday_pm_driver' }];


      timeSlotMappings.forEach(({ idField, nameField }) => {
        if (!initialData[idField] && initialData[nameField]) {
          initialData[idField] = findDriverIdFromName(initialData[nameField], drivers);
        }
        if (initialData[idField] === '') {
          initialData[idField] = null;
        }
      });

      return initialData;
    }
    // New store: seed the SAME company the old silent stamp would have used, so the
    // choice is visible instead of applied behind the scenes.
    // OWNER REQUEST (Dec 13 2026): a brand new store must open with Driver Assignments
    // & Pickup Times completely blank — every shift toggled OFF, no driver and no
    // times — so nothing is pre-assigned before the store has a company and a schedule.
    const blankStore = { ...defaultData, company_id: resolveDeliveryCompanyId() };
    ['weekday', 'saturday', 'sunday'].forEach((day) => {
      ['am', 'pm'].forEach((half) => {
        blankStore[`${day}_${half}_enabled`] = false;
        blankStore[`${day}_${half}_driver_id`] = null;
        blankStore[`${day}_${half}_driver`] = '';
        blankStore[`${day}_${half}_start`] = '';
        blankStore[`${day}_${half}_end`] = '';
      });
    });
    return blankStore;
  });

  // Sort drivers, users and cities for display
  // Filter drivers to include all available users who can be assigned to slots (drivers, dispatchers, admins)
  const filteredDrivers = drivers.filter((d) => d && (d.app_roles?.includes('driver') || d.app_roles?.includes('dispatcher') || d.app_roles?.includes('admin')));
  const sortedDrivers = sortUsers(filteredDrivers.length > 0 ? filteredDrivers : drivers);

  // OWNER RULE (Dec 13 2026): no driver may cross over between companies unless that
  // driver is assigned to the company. A driver with no company_id of their own counts
  // as the logistics company (RGistics), the same fallback payroll and delivery identity
  // use, so an unset field never hides a legitimate driver.
  // A driver can now belong to SEVERAL companies (AppUser.company_ids), so membership
  // means "the store's company is in the driver's list", with company_id still counting
  // as their primary one and a driver with no company at all counting as RGistics.
  const storeCompanyId = String(formData.company_id || '').trim();
  const companyIdsOfDriver = (d) => {
    const list = (Array.isArray(d?.company_ids) ? d.company_ids : []).
    filter(Boolean).
    map((id) => String(id).trim()).
    filter(Boolean);
    const primary = String(d?.company_id || '').trim();
    if (primary && !list.includes(primary)) list.push(primary);
    return list.length ? list : [LOGISTICS_COMPANY_ID];
  };
  const driverBelongsToCompany = (d, companyId) => !companyId || companyIdsOfDriver(d).includes(companyId);
  const companyDrivers = storeCompanyId
    ? sortedDrivers.filter((d) => driverBelongsToCompany(d, storeCompanyId))
    : sortedDrivers;
  const sortedUsers = sortUsers(allUsers);
  // OWNER REQUEST (Dec 14 2026): the Assigned Dispatcher list only offers dispatchers who belong to
  // this store. A dispatcher with a store list belongs to exactly those stores; one with no store
  // list belongs to every store in their company. Company alone was not enough: most dispatcher
  // accounts are scoped to one store, and The Wizard sat in RGistics while being assigned to My
  // Store, so Hamptons kept offering him and My Store offered nobody.
  const storeIdForScope = String(formData.id || '').trim();
  const dispatcherBelongsToStore = (u, companyId, storeId) => {
    const storeIds = (Array.isArray(u?.store_ids) ? u.store_ids : []).map((id) => String(id).trim()).filter(Boolean);
    if (storeIds.length) return !!storeId && storeIds.includes(storeId);
    return driverBelongsToCompany(u, companyId);
  };
  const companyDispatchers = sortedUsers.filter((u) => u && u.app_roles && u.app_roles.includes('dispatcher')
    && (dispatcherBelongsToStore(u, storeCompanyId, storeIdForScope)
      || String(u.id) === String(formData.dispatcher_id || '')));
  const sortedCities = [...cities].sort((a, b) => a.name.localeCompare(b.name));

  useEffect(() => {
    if (setIsFormOverlayOpen) {
      setIsFormOverlayOpen(true);
      return () => {
        setIsFormOverlayOpen(false);
      };
    }
  }, [setIsFormOverlayOpen]);


  const handleSelectChange = (name, value) => {
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  // Enhanced handleDriverSelect with correct field mapping
  const handleDriverSelect = (driverId, timeSlot) => {
    const selectedDriver = sortedDrivers.find((d) => d && d.id === driverId);

    console.log('[StoreForm] Driver selected:', {
      timeSlot,
      driverId,
      driverName: selectedDriver?.user_name || selectedDriver?.full_name
    });

    // Map time slots to correct schema field names
    const fieldMappings = {
      'weekday_am': { idField: 'weekday_am_driver_id', nameField: 'weekday_am_driver' },
      'weekday_pm': { idField: 'weekday_pm_driver_id', nameField: 'weekday_pm_driver' },
      'saturday_am': { idField: 'saturday_am_driver_id', nameField: 'saturday_am_driver' },
      'saturday_pm': { idField: 'saturday_pm_driver_id', nameField: 'saturday_pm_driver' },
      'sunday_am': { idField: 'sunday_am_driver_id', nameField: 'sunday_am_driver' },
      'sunday_pm': { idField: 'sunday_pm_driver_id', nameField: 'sunday_pm_driver' }
    };

    const mapping = fieldMappings[timeSlot];
    if (!mapping) {
      console.error('[StoreForm] Unknown time slot:', timeSlot);
      return;
    }

    setFormData((prev) => {
      const updated = {
        ...prev,
        [mapping.idField]: driverId === "null" ? null : driverId,
        [mapping.nameField]: selectedDriver ? selectedDriver.user_name || selectedDriver.full_name : ""
      };

      console.log('[StoreForm] Updated formData:', {
        [mapping.idField]: updated[mapping.idField],
        [mapping.nameField]: updated[mapping.nameField]
      });

      return updated;
    });
  };

  // OWNER RULE (Dec 13 2026): switching a store to another company must not leave that
  // store's shifts pointing at drivers from the old company. Any shift whose driver is
  // not assigned to the newly chosen company is cleared here, before saving.
  const handleCompanySelect = (value) => {
    const nextCompanyId = value === 'none' ? '' : value;
    setFormData((prev) => {
      const next = { ...prev, company_id: nextCompanyId };
      ['weekday', 'saturday', 'sunday'].forEach((day) => {
        ['am', 'pm'].forEach((half) => {
          const idField = `${day}_${half}_driver_id`;
          const nameField = `${day}_${half}_driver`;
          const driverId = prev[idField];
          if (!driverId) return;
          const driver = sortedDrivers.find((d) => d && d.id === driverId);
          const stillAllowed = !nextCompanyId || (driver && driverBelongsToCompany(driver, nextCompanyId));
          if (!stillAllowed) {
            next[idField] = null;
            next[nameField] = '';
          }
        });
      });
      // the same rule for the assigned dispatcher: a store cannot keep a dispatcher who no longer
      // belongs to it once the company changes.
      if (prev.dispatcher_id) {
        const dispatcher = sortedUsers.find((u) => u && u.id === prev.dispatcher_id);
        if (!(dispatcher && dispatcherBelongsToStore(dispatcher, nextCompanyId, String(prev.id || '').trim()))) {
          next.dispatcher_id = null;
          next.dispatcher_name = '';
        }
      }
      return next;
    });
  };

  const handleDispatcherSelect = (dispatcherId) => {
    const selectedDispatcher = sortedUsers.find((u) => u && u.id === dispatcherId);

    console.log('[StoreForm] Dispatcher selected:', {
      userId: selectedDispatcher?.id,
      userName: selectedDispatcher?.user_name || selectedDispatcher?.full_name,
      dispatcherId: dispatcherId
    });

    setFormData((prev) => ({
      ...prev,
      dispatcher_id: dispatcherId === "null" ? null : dispatcherId,
      dispatcher_name: selectedDispatcher ? selectedDispatcher.user_name || selectedDispatcher.full_name : ""
    }));
  };

  // OWNER REQUEST (Dec 8 2026): the route-export email lists moved out of the
  // export panel and onto the store record itself, so each store carries its own
  // recipients beside its Square location. Stored on Store.route_export_emails.
  const [emailDraft, setEmailDraft] = useState('');
  const addExportEmail = () => {
    const email = String(emailDraft || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
    setFormData((prev) => {
      const list = Array.isArray(prev.route_export_emails) ? prev.route_export_emails : [];
      if (list.includes(email)) return prev;
      return { ...prev, route_export_emails: [...list, email] };
    });
    setEmailDraft('');
  };
  const removeExportEmail = (email) => setFormData((prev) => ({
    ...prev,
    route_export_emails: (Array.isArray(prev.route_export_emails) ? prev.route_export_emails : []).filter((e) => e !== email)
  }));

  const handleSubmit = (e) => {
    e.preventDefault();

    // Prepare data for saving
    const dataToSave = {
      ...formData,
      sort_order: formData.sort_order !== null && formData.sort_order !== '' ? parseInt(formData.sort_order, 10) : null,
      latitude: formData.latitude !== null && formData.latitude !== '' ? parseFloat(formData.latitude) : null,
      longitude: formData.longitude !== null && formData.longitude !== '' ? parseFloat(formData.longitude) : null
    };

    // Clear driver/time data when toggle is off
    const timeSlots = [
    { enabled: 'weekday_am_enabled', driverId: 'weekday_am_driver_id', driverName: 'weekday_am_driver', start: 'weekday_am_start', end: 'weekday_am_end' },
    { enabled: 'weekday_pm_enabled', driverId: 'weekday_pm_driver_id', driverName: 'weekday_pm_driver', start: 'weekday_pm_start', end: 'weekday_pm_end' },
    { enabled: 'saturday_am_enabled', driverId: 'saturday_am_driver_id', driverName: 'saturday_am_driver', start: 'saturday_am_start', end: 'saturday_am_end' },
    { enabled: 'saturday_pm_enabled', driverId: 'saturday_pm_driver_id', driverName: 'saturday_pm_driver', start: 'saturday_pm_start', end: 'saturday_pm_end' },
    { enabled: 'sunday_am_enabled', driverId: 'sunday_am_driver_id', driverName: 'sunday_am_driver', start: 'sunday_am_start', end: 'sunday_am_end' },
    { enabled: 'sunday_pm_enabled', driverId: 'sunday_pm_driver_id', driverName: 'sunday_pm_driver', start: 'sunday_pm_start', end: 'sunday_pm_end' }];



    timeSlots.forEach((slot) => {
      // Check if enabled is explicitly false or undefined (which means it's off or not set to true)
      // The defaultData initializes enabled flags to true, so if it's explicitly set to false by user, we clear.
      if (dataToSave[slot.enabled] === false) {
        // If toggle is off, clear the driver and times
        dataToSave[slot.driverId] = null;
        dataToSave[slot.driverName] = ''; // Or can set to null based on backend schema
        dataToSave[slot.start] = '';
        dataToSave[slot.end] = '';
      }
    });

    console.log('🏪 [StoreForm] Submitting form data:', dataToSave);
    onSave(dataToSave);
  };

  // Shared column template for the Driver Assignments table (owner request Dec 13
  // 2026): Day | driver picker | Start | End | driver picker | Start | End.
  const COL_TEMPLATE = '84px minmax(0, 1fr) 96px 96px';
  // OWNER REPORT (Dec 13 2026): toggling AM/PM changed the form's height because an
  // enabled shift rendered an h-9 picker and time inputs while a disabled shift left
  // only the small switch. Both shift rows are now a fixed 36px (the h-9 control
  // height), so switching a shift off leaves a gap of exactly the same height.
  const SHIFT_ROW_TEMPLATE = '36px 36px';
  const DAY_ROWS = [
  { key: 'weekday', label: 'Mon-Fri' },
  { key: 'saturday', label: 'Saturdays' },
  { key: 'sunday', label: 'Sundays' }];


  return (
    <div className="store-form-fit space-y-6 w-full max-w-full min-w-0 overflow-x-hidden">
            <form onSubmit={handleSubmit} className="space-y-8">
                {/* Basic Information Section */}
                <div className="space-y-4">
                    <h3 className="text-lg font-semibold pb-2 text-body" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>Basic Information</h3>
                    
                    {/* BASIC INFORMATION ROWS (owner request Dec 13 2026):
               1) Store Name, Abbreviation, Company, Status on one row
               2) Address (2 columns) with Latitude and Longitude
               3) City, Phone, Scan Day, Sort Order
               4) Assigned Dispatcher, Square Location, Emails */}
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 md:gap-4">
                        <div>
                            <Label htmlFor="name" className="text-body">Store Name *</Label>
                            <Input
                id="name"
                name="name"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                required
                style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface" />

                        </div>

                        <div>
                            <Label htmlFor="abbreviation" className="text-body">Abbr (2 chars) *</Label>
                            <Input
                id="abbreviation"
                name="abbreviation"
                value={formData.abbreviation || ''}
                onChange={(e) => setFormData({ ...formData, abbreviation: e.target.value.substring(0, 2).toUpperCase() })}
                maxLength={2}
                required
                style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface" />

                        </div>

                        {canManageCompanies &&
                        <div>
                            <Label htmlFor="company_id" className="text-body">Company</Label>
                            <Select
                value={String(formData.company_id || 'none')}
                onValueChange={handleCompanySelect}>
                                <SelectTrigger id="company_id" className="h-10 mt-1 text-body bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                                    <SelectValue placeholder="No company" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="none">No company</SelectItem>
                                    {companies.map((c) =>
                  <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>
                  )}
                                </SelectContent>
                            </Select>
                        </div>
                        }

                        <div>
                            <Label htmlFor="status" className="text-body">Store Status</Label>
                            <div className="flex items-center gap-3 h-10 mt-1">
                                <Switch
                  id="status"
                  checked={formData.status !== 'inactive'}
                  onCheckedChange={(checked) => setFormData({ ...formData, status: checked ? 'active' : 'inactive' })} />
                
                                <Label htmlFor="status" className={`font-medium ${formData.status === 'inactive' ? 'text-red-600' : 'text-green-600'}`}>
                                    {formData.status === 'inactive' ? 'Inactive' : 'Active'}
                                </Label>
                            </div>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 md:gap-4">
                        <div className="col-span-2">
                            <Label htmlFor="address" className="text-body">Address *</Label>
                            <Input
                id="address"
                name="address"
                value={formData.address}
                onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                required
                style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface" />

                        </div>
                        
                        <div>
                            <Label htmlFor="latitude" className="text-body">Latitude</Label>
                            <Input
                id="latitude"
                name="latitude"
                type="number"
                step="any"
                value={formData.latitude ?? ''}
                onChange={(e) => setFormData({ ...formData, latitude: e.target.value })}
                placeholder="e.g., 49.2827"
                style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface" />

                        </div>

                        <div>
                            <Label htmlFor="longitude" className="text-body">Longitude</Label>
                            <Input
                id="longitude"
                name="longitude"
                type="number"
                step="any"
                value={formData.longitude ?? ''}
                onChange={(e) => setFormData({ ...formData, longitude: e.target.value })}
                placeholder="e.g., -123.1207"
                style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface" />

                        </div>

                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 md:gap-4">
                        <div>
                            <Label htmlFor="city_id" className="text-body">City *</Label>
                            <Select
                value={formData.city_id || ''}
                onValueChange={(value) => setFormData({ ...formData, city_id: value })}
                required>

                                <SelectTrigger style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface">
                                    <SelectValue placeholder="Select city..." />
                                </SelectTrigger>
                                <SelectContent className="z-[10001] bg-surface border-surface" position="popper" sideOffset={4}>
                                    {sortedCities.map((city) =>
                  <SelectItem key={city.id} value={city.id} className="text-body">
                                            {city.name}
                                        </SelectItem>
                  )}
                                </SelectContent>
                            </Select>
                        </div>

                        <div>
                            <Label htmlFor="phone" className="text-body">Phone Number *</Label>
                            <PhoneInput
                id="phone"
                value={formData.phone}
                onChange={(value) => setFormData({ ...formData, phone: value })}
                required
                className="text-sm" />

                        </div>

                        <div>
                          <Label htmlFor="patient_scan_day" className="text-body">Patient Scan Day</Label>
                          <Select
                value={formData.patient_scan_day !== null && formData.patient_scan_day !== undefined ? String(formData.patient_scan_day) : 'null'}
                onValueChange={(v) => setFormData({ ...formData, patient_scan_day: v === 'null' ? null : Number(v) })}>
                            <SelectTrigger style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface">
                              <SelectValue placeholder="No scan day" />
                            </SelectTrigger>
                            <SelectContent className="z-[10001] bg-surface" position="popper" sideOffset={4}>
                              <SelectItem value="null">No Scan</SelectItem>
                              <SelectItem value="0">Sunday</SelectItem>
                              <SelectItem value="1">Monday</SelectItem>
                              <SelectItem value="2">Tuesday</SelectItem>
                              <SelectItem value="3">Wednesday</SelectItem>
                              <SelectItem value="4">Thursday</SelectItem>
                              <SelectItem value="5">Friday</SelectItem>
                              <SelectItem value="6">Saturday</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        <div>
                            <Label htmlFor="sort_order" className="text-body">Sort Order</Label>
                            <Input
                id="sort_order"
                name="sort_order"
                type="number"
                value={formData.sort_order ?? ''}
                onChange={(e) => setFormData({ ...formData, sort_order: e.target.value })}
                placeholder="Optional"
                style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface" />

                        </div>
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 md:gap-4">
                        <div>
                            <Label htmlFor="dispatcher_id" className="text-body">Assigned Dispatcher</Label>
                            <Select
                value={formData.dispatcher_id || 'null'}
                onValueChange={handleDispatcherSelect}>
                                <SelectTrigger style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface">
                                    <SelectValue placeholder="Select dispatcher...">
                                        {formData.dispatcher_id ?
                    sortedUsers.find((u) => u.id === formData.dispatcher_id)?.user_name || sortedUsers.find((u) => u.id === formData.dispatcher_id)?.full_name :
                    "Select dispatcher..."}
                                    </SelectValue>
                                </SelectTrigger>
                                <SelectContent className="z-[10001] bg-surface border-surface" position="popper" sideOffset={4}>
                                    <SelectItem value="null" className="text-body">No Dispatcher</SelectItem>
                                    {companyDispatchers.
                  map((dispatcher) =>
                  <SelectItem key={dispatcher.id} value={dispatcher.id} className="text-body">
                                                {dispatcher.user_name || dispatcher.full_name}
                                            </SelectItem>
                  )}
                                </SelectContent>
                            </Select>
                            {/* say why the list is empty instead of leaving a bare dropdown */}
                            {companyDispatchers.length === 0 &&
                            <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                                No dispatcher is available for this store yet. Give a dispatcher this store in their store list, or leave their store list empty to cover the whole company.
                            </p>
                            }
                        </div>

                        <div>
                          <Label htmlFor="square_location_config_id" className="text-body">
                            <span className="flex items-center gap-2">
                              <CreditCard className="w-4 h-4" />
                              Square Location
                            </span>
                          </Label>
                          <Select
                value={formData.square_location_config_id || 'null'}
                onValueChange={(value) => setFormData({ ...formData, square_location_config_id: value === 'null' ? null : value })}>
                            <SelectTrigger style={{ borderColor: 'var(--menu-border)' }} className="text-body bg-surface">
                              <SelectValue placeholder="Select Square location...">
                                {formData.square_location_config_id ?
                    squareLocationConfigs.find((c) => c.id === formData.square_location_config_id)?.name :
                    "None"}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent className="z-[10001] bg-surface border-surface" position="popper" sideOffset={4}>
                              <SelectItem value="null" className="text-body">No Square location</SelectItem>
                              {squareLocationConfigs.map((config) =>
                  <SelectItem key={config.id} value={config.id} className="text-body">
                                  {config.name}
                                </SelectItem>
                  )}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="col-span-2">
                          <Label className="text-body">
                            <span className="flex items-center gap-2">
                              <Mail className="w-4 h-4" />
                              Route Export Emails
                            </span>
                          </Label>
                          <div className="flex items-center gap-2 mt-1">
                            <Input
                  value={emailDraft}
                  onChange={(e) => setEmailDraft(e.target.value)}
                  onKeyDown={(e) => {if (e.key === 'Enter') {e.preventDefault();addExportEmail();}}}
                  placeholder="name@example.com"
                  className="text-body bg-surface min-w-0" />
                            <Button type="button" size="sm" variant="outline" onClick={addExportEmail} className="gap-1 shrink-0">
                              <Plus className="w-4 h-4" /> Add
                            </Button>
                          </div>
                          <div className="flex flex-wrap gap-2 mt-2">
                            {(formData.route_export_emails || []).length === 0 &&
                <span className="text-xs text-slate-500 dark:text-slate-400">No export emails yet.</span>}
                            {(formData.route_export_emails || []).map((email) =>
                <span key={email} className="inline-flex items-center gap-1 rounded-full border px-2 py-1 text-xs bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                                {email}
                                <button type="button" onClick={() => removeExportEmail(email)} className="text-red-600 hover:text-red-700" aria-label={`Remove ${email}`}>
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </span>)}
                          </div>
                        </div>
                    </div>

                    {/* App Fee History Manager */}
                    <div className="space-y-3">
                        <div className="flex items-center justify-between">
                            <Label className="text-body">App Fee Status & History</Label>
                            <div className="flex items-center gap-2">
                                <Switch
                  id="pays_app_fees"
                  checked={formData.pays_app_fees || false}
                  onCheckedChange={(checked) => setFormData({ ...formData, pays_app_fees: checked })} />
                
                                <Label htmlFor="pays_app_fees" className={`text-sm font-medium ${formData.pays_app_fees ? 'text-green-600' : 'text-slate-500 dark:text-slate-400'}`}>
                                    {formData.pays_app_fees ? 'Currently Paying Fees' : 'Not Paying Fees'}
                                </Label>
                            </div>
                        </div>

                        {/* App Fee History List */}
                        {formData.app_fee_history && formData.app_fee_history.length > 0 &&
            <div className="border rounded-lg p-3 space-y-2 border-surface" style={{ background: 'var(--bg-slate-50)' }}>
                                <p className="text-xs font-semibold text-slate-600 dark:text-slate-400 mb-2">Fee Payment History:</p>
                                {formData.app_fee_history.
              slice().
              sort((a, b) => new Date(b.effective_date) - new Date(a.effective_date)).
              map((entry, idx) =>
              <div key={idx} className="flex items-center justify-between bg-white dark:bg-slate-900 p-2 rounded border" style={{ borderColor: 'var(--border-slate-200 dark:border-slate-700)' }}>
                                            <div className="flex items-center gap-3">
                                                <Input
                    type="date"
                    value={entry.effective_date}
                    onChange={(e) => {
                      const updated = [...formData.app_fee_history];
                      updated[idx] = { ...entry, effective_date: e.target.value };
                      setFormData({ ...formData, app_fee_history: updated });
                    }}
                    className="w-36 h-8 text-xs bg-surface" style={{ borderColor: 'var(--menu-border)' }} />
                  
                                                <Select
                    value={entry.pays_app_fees ? 'true' : 'false'}
                    onValueChange={(value) => {
                      const updated = [...formData.app_fee_history];
                      updated[idx] = { ...entry, pays_app_fees: value === 'true' };
                      setFormData({ ...formData, app_fee_history: updated });
                    }}>
                                                    <SelectTrigger className="w-32 h-8 bg-surface" style={{ borderColor: 'var(--menu-border)' }}>
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent className="z-[10001]">
                                                        <SelectItem value="true">Paying</SelectItem>
                                                        <SelectItem value="false">Not Paying</SelectItem>
                                                    </SelectContent>
                                                </Select>
                                                {entry.changed_by &&
                  <span className="text-xs text-slate-500 dark:text-slate-400">by {entry.changed_by}</span>
                  }
                                            </div>
                                            <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const updated = formData.app_fee_history.filter((_, i) => i !== idx);
                    setFormData({ ...formData, app_fee_history: updated });
                  }}
                  className="h-7 w-7 p-0">
                                                <Trash2 className="w-4 h-4 text-red-500" />
                                            </Button>
                                        </div>
              )}
                            </div>
            }

                        {/* Add New History Entry */}
                        <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const newEntry = {
                  effective_date: edmontonTodayKey(),
                  pays_app_fees: formData.pays_app_fees || false,
                  changed_by: 'Admin'
                };
                setFormData({
                  ...formData,
                  app_fee_history: [...(formData.app_fee_history || []), newEntry]
                });
              }}
              className="gap-2">
                            <Plus className="w-4 h-4" />
                            Add History Entry
                        </Button>
                    </div>
                </div>

                {/* Driver Assignments & Pickup Times Section - NEW TABLE LAYOUT */}
                <div className="space-y-2 min-w-0 overflow-x-auto">
                    <h3 className="text-lg font-semibold pb-2 text-body" style={{ borderBottom: '1px solid var(--border-slate-200)' }}>
                        Driver Assignments & Pickup Times
                    </h3>

                    {/* TABLE (owner request Dec 13 2026, restacked same day): the PM shift
                        now sits BELOW the AM shift inside the same day block instead of
                        beside it, so the table needs four narrow columns rather than seven
                        wide ones and no longer scrolls sideways. The day label spans both
                        shift rows and each shift row carries a small AM/PM tag, which keeps
                        the stacked rows readable without the old spanning headers. */}
                    <div className="grid gap-x-2 gap-y-1 text-xs font-semibold pb-1 text-body-2"
                         style={{ gridTemplateColumns: COL_TEMPLATE, borderBottom: '1px solid var(--border-slate-200)' }}>
                        <div style={{ gridColumn: '1' }}>Day</div>
                        <div style={{ gridColumn: '2' }}>Driver</div>
                        <div style={{ gridColumn: '3' }}>Start</div>
                        <div style={{ gridColumn: '4' }}>End</div>
                    </div>

                    {storeCompanyId && companyDrivers.length === 0 &&
                    <div className="text-xs text-amber-600 dark:text-amber-400 pt-1">
                        No drivers are assigned to this store's company yet, so the shift pickers stay empty. Assign drivers to that company first.
                    </div>
                    }

                    {DAY_ROWS.map(({ key: dayKey, label }) =>
                    <div key={dayKey} className="grid gap-x-2 gap-y-1 items-center pt-1"
                    style={{ gridTemplateColumns: COL_TEMPLATE, gridTemplateRows: SHIFT_ROW_TEMPLATE, borderBottom: '1px solid var(--border-slate-100)' }}>
                            <div style={{ gridColumn: '1', gridRow: '1 / span 2' }} className="font-medium text-body-2">{label}</div>
                            {[0, 1].map((halfIdx) => {
                const half = halfIdx === 0 ? 'am' : 'pm';
                const slot = `${dayKey}_${half}`;
                const row = halfIdx === 0 ? 1 : 2;
                const enabled = formData[`${slot}_enabled`] !== false;
                const driverId = formData[`${slot}_driver_id`];
                const selected = driverId ? sortedDrivers.find((d) => d.id === driverId) : null;
                return (
                <React.Fragment key={slot}>
                                        <div style={{ gridColumn: '2', gridRow: `${row}` }} className="flex h-full items-center gap-1.5 min-w-0">
                                            <Switch
                      id={`${slot.replace('_', '-')}-enabled`}
                      checked={enabled}
                      onCheckedChange={(checked) => setFormData({ ...formData, [`${slot}_enabled`]: checked })} />
                                            <span className="text-[10px] font-semibold text-soft w-5 flex-shrink-0">{half.toUpperCase()}</span>
                                            {enabled &&
                    <Select
                      value={driverId || 'null'}
                      onValueChange={(value) => handleDriverSelect(value, slot)}>
                                                    <SelectTrigger className="h-9 flex-1 min-w-0 text-body bg-surface" style={{ borderColor: 'var(--menu-border)', height: '36px', minHeight: '36px' }}>
                                                        <SelectValue placeholder="Select driver...">
                                                            {selected ? selected.user_name || selected.full_name : 'Select driver...'}
                                                        </SelectValue>
                                                    </SelectTrigger>
                                                    <SelectContent className="z-[10001] bg-surface border-surface" position="popper" sideOffset={4}>
                                                        <SelectItem value="null" className="text-body">No Driver</SelectItem>
                                                        {companyDrivers.map((driver) =>
                        <SelectItem key={driver.id} value={driver.id} className="text-body">
                                                                {driver.user_name || driver.full_name}
                                                            </SelectItem>
                        )}
                                                    </SelectContent>
                                                </Select>
                    }
                                        </div>
                                        {enabled && <>
                                            <Input
                      type="time"
                      value={formData[`${slot}_start`] || ''}
                      onChange={(e) => setFormData({ ...formData, [`${slot}_start`]: e.target.value })}
                      placeholder="Start"
                      aria-label={`${label} ${half.toUpperCase()} start`}
                      className="h-9 px-1 text-xs text-body bg-surface"
                      style={{ gridColumn: '3', gridRow: `${row}`, borderColor: 'var(--menu-border)', height: '36px', minHeight: '36px' }} />
                                            <Input
                      type="time"
                      value={formData[`${slot}_end`] || ''}
                      onChange={(e) => setFormData({ ...formData, [`${slot}_end`]: e.target.value })}
                      placeholder="End"
                      aria-label={`${label} ${half.toUpperCase()} end`}
                      className="h-9 px-1 text-xs text-body bg-surface"
                      style={{ gridColumn: '4', gridRow: `${row}`, borderColor: 'var(--menu-border)', height: '36px', minHeight: '36px' }} />
                                        </>}
                                    </React.Fragment>);

            })}
                        </div>
          )}
                </div>

                {/* Form Actions */}
                <div className="flex flex-wrap justify-end gap-3 py-4" style={{ borderTop: '1px solid var(--border-slate-200)' }}>
                    <Button type="button" variant="outline" onClick={onCancel} style={{ borderColor: 'var(--border-slate-300)' }} className="text-body bg-surface">
                        Cancel
                    </Button>
                    <Button
            type="submit"
            disabled={!formData.name || !formData.address || !formData.phone || !formData.city_id}
            className="bg-emerald-600 hover:bg-emerald-700">

                        {store ? 'Update Store' : 'Create Store'}
                    </Button>
                </div>
            </form>
        </div>);

}