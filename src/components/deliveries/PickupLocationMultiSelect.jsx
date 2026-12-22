import React, { useState, useRef, useEffect } from 'react';
import { Label } from '@/components/ui/label';
import { ChevronDown, Check } from 'lucide-react';
import { getPickupStopIdForDelivery } from '../utils/ampmUtils';
import { formatPickupTime } from '@/components/deliveries/pickupSelectionHelpers';
import { getStoreColor } from '../utils/colorGenerator';
import { userHasRole } from '../utils/userRoles';

export default function PickupLocationMultiSelect({
  currentUser,
  availableStores,
  selectedPickupStoreIds,
  setSelectedPickupStoreIds,
  selectedPickupOption,
  setSelectedPickupOption,
  formData,
  setFormData,
  allDeliveries,
  allDrivers,
  getDefaultDriverForStoreSlot,
  getDriverNameForStorage,
  setForceOpenDriverSelect,
  scheduledDriverMap = {},
  defaultSlotDrivers = null,
  isSaving,
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [open]);

  // Exclude inactive stores from the pickup list entirely.
  const activeStores = availableStores.filter((s) => s && s.status !== 'inactive');

  const toggleStore = (store) => {
    const storeId = store._originalStoreId || store.id;
    const requestedSlot = store._timeSlot || 'AM';
    const { driverId: defaultDriverId, resolvedSlot, hasAnyAssignedSlot, hasSlotDriver } = getDefaultDriverForStoreSlot(storeId, requestedSlot, formData.delivery_date);
    const effectiveSlot = resolvedSlot || requestedSlot;
    const newPuid = getPickupStopIdForDelivery(storeId, formData.delivery_date, effectiveSlot, allDeliveries, formData.driver_id);

    // Driver auto-selection when the requested slot has NO scheduled default driver:
    //   1. Admin/dispatcher → the other slot's default is used (resolved by
    //      getDefaultDriverForStoreSlot's fallback, hasSlotDriver: false).
    //   2. Driver user → the active driver is automatically the assigned driver.
    //   3. No defaults for ANY slot on this date + admin/dispatcher → prompt by
    //      opening (and highlighting) the driver select.
    const isDriverUser = !!(currentUser && userHasRole(currentUser, 'driver'));
    let autoDriverId = defaultDriverId || null;
    let forceDriverPrompt = false;
    if (!hasSlotDriver) {
      if (isDriverUser) {
        autoDriverId = currentUser.id || null;
      } else if (!hasAnyAssignedSlot) {
        forceDriverPrompt = true;
        autoDriverId = null;
      }
    }

    const defaultDriver = autoDriverId
      ? allDrivers.find((d) => String(d.id) === String(autoDriverId) || String(d.user_id) === String(autoDriverId))
      : null;
    // Driver users may not appear in allDrivers — fall back to their own identity.
    const effectiveDriver = defaultDriver || (isDriverUser && autoDriverId ? currentUser : null);

    setSelectedPickupOption(store.id);
    setFormData((prev) => ({
      ...prev,
      store_id: storeId,
      ampm_deliveries: effectiveSlot,
      puid: newPuid || '',
      driver_id: effectiveDriver ? autoDriverId : prev.driver_id,
      driver_name: effectiveDriver ? (getDriverNameForStorage(effectiveDriver) || prev.driver_name) : prev.driver_name,
    }));
    setSelectedPickupStoreIds((prev) => {
      const next = new Set(prev);
      if (next.has(store.id)) { next.delete(store.id); } else { next.add(store.id); }
      return next;
    });
    if (forceDriverPrompt && !formData.driver_id) {
      setTimeout(() => setForceOpenDriverSelect(true), 150);
    } else {
      setForceOpenDriverSelect(false);
    }
  };

  const selectAll = () => {
    const allIds = new Set(activeStores.map((s) => s.id));
    setSelectedPickupStoreIds(allIds);
    const first = activeStores[0];
    if (first) {
      const baseId = first._originalStoreId || first.id;
      const slot = first._timeSlot || 'AM';
      setSelectedPickupOption(first.id);
      setFormData((prev) => ({ ...prev, store_id: baseId, ampm_deliveries: slot }));
    }
  };

  const deselectAll = () => {
    setSelectedPickupStoreIds(new Set());
    setSelectedPickupOption('');
    setFormData((prev) => ({ ...prev, store_id: '', ampm_deliveries: '' }));
  };

  const selectedCount = selectedPickupStoreIds.size || (selectedPickupOption ? 1 : 0);

  // OWNER SPEC (Dec 22 2026): "when there are multiple stores selected in the filter
  // lets show the stores names bellow the filter with at least 4 on each row evenly
  // spaced across the row. ie: Hamptons(HS) - Callingwood(CW) - Beverly(BS) -
  // Londonderry(LD). all separated by the dots." Name plus abbreviation, four to a
  // row, a dot between each pair; a store with both slots ticked prints once.
  // OWNER SPEC (Dec 22 2026): "make sure these store names are color coded correctly and
  // sorted via their pickup times. and remove the store abreviations on each item bellow
  // the filter." Each name prints in that store's own colour (getStoreColor, the same colour
  // its stop cards use) and the (ABBR) suffix is gone. The slot tag keeps the form's own AM
  // (sky) / PM (indigo) colours so the pickup time is readable at a glance.
  //
  // OWNER BUG REPORT (Dec 22 2026): "I am seeing an issue with the sorting order of the
  // stores on the Add Pickup tab Bonnie Doon and Kingsway for Sharuk are in the wrong order
  // according to their pickup times." / "same with Sherwood Pk Mall and Lakeland AM
  // pickups." The first cut of this list sorted AM before PM and then ALPHABETICALLY, so
  // Bonnie Doon always beat Kingsway and Lakeland Ridge beat Sherwood Pk Mall no matter what
  // the schedule said. The order is now the real pickup time for the store's day-and-slot
  // window (weekday_am_start, saturday_pm_start, sunday_am_start, ...), which is the same
  // field the store card, the route engine and the pickup dropdown label all read.
  const pickupStartMinutesForSlot = (store, slot) => {
    if (!store) return null;
    const rawDate = String(formData?.delivery_date || '').slice(0, 10);
    let dayKey = 'weekday';
    if (rawDate) {
      const parsed = new Date(`${rawDate}T00:00:00`);
      if (!Number.isNaN(parsed.getTime())) {
        dayKey = parsed.getDay() === 0 ? 'sunday' : parsed.getDay() === 6 ? 'saturday' : 'weekday';
      }
    }
    const slotKey = String(slot || '').toLowerCase();
    // Slot-strict fallbacks only. An earlier pass also fell back to weekday_am_start for
    // every slot, which handed a store with no PM window its 09:15 AM time and shot its
    // [PM] entry to the top of the list (caught in the harness: Kingsway [PM] sat second).
    // A slot with no start time of its own now sorts last instead of borrowing the other
    // slot's clock.
    const candidates = [
      dayKey && slotKey ? store[`${dayKey}_${slotKey}_start`] : null,
      slotKey ? store[`weekday_${slotKey}_start`] : null,
      slotKey === 'am' ? store.am_start : null,
      store.delivery_time_start
    ];
    for (const value of candidates) {
      const label = formatPickupTime(value);
      if (!label) continue;
      const [hours, minutes] = label.split(':').map(Number);
      if (Number.isFinite(hours) && Number.isFinite(minutes)) return hours * 60 + minutes;
    }
    return null;
  };
  const selectedNameItems = (() => {
    if (selectedCount === 0) return [];
    const selectedIds = selectedPickupStoreIds.size > 0 ? selectedPickupStoreIds : new Set([selectedPickupOption]);
    const seenBase = new Set();
    const items = [];
    activeStores.forEach((s) => {
      if (!selectedIds.has(s.id)) return;
      const baseId = String(s._originalStoreId || s.id || '');
      if (!baseId) return;
      const slot = String(s._timeSlot || '').toUpperCase();
      // A store with both slots ticked prints once per slot instead of collapsing.
      if (seenBase.has(`${baseId}_${slot}`)) return;
      seenBase.add(`${baseId}_${slot}`);
      const baseName = String(s._originalStoreId ? s.name.replace(/ \[AM\]| \[PM\]/, '') : s.name || '').trim();
      items.push({
        key: `${baseId}_${slot}`,
        name: baseName,
        slot: slot === 'AM' || slot === 'PM' ? slot : '',
        startMinutes: pickupStartMinutesForSlot(s, slot),
        // Colour the STORE, not the slot variant: the generated palette keys off the store
        // name, and the variant's name carries a " [AM]" suffix.
        color: getStoreColor({ color: s.color, name: baseName, id: baseId })
      });
    });
    // Chronological by real pickup start. A store with no schedule at all sorts last rather
    // than jumping to the front, and AM before PM plus the name only break exact ties so the
    // order never jitters between renders.
    const slotRank = (slot) => (slot === 'AM' ? 0 : slot === 'PM' ? 1 : 2);
    items.sort((a, b) => {
      const aTime = a.startMinutes;
      const bTime = b.startMinutes;
      if (aTime !== null && bTime !== null && aTime !== bTime) return aTime - bTime;
      if (aTime === null && bTime !== null) return 1;
      if (aTime !== null && bTime === null) return -1;
      return (slotRank(a.slot) - slotRank(b.slot)) || a.name.localeCompare(b.name);
    });
    return items;
  })();
  const selectedNameRows = [];
  for (let i = 0; i < selectedNameItems.length; i += 4) {
    selectedNameRows.push(selectedNameItems.slice(i, i + 4));
  }
  // The trigger counts STORES, not slot rows: a store with both AM and PM ticked is
  // still one store in "N Stores selected".
  const selectedStoreCount = (() => {
    const ids = selectedPickupStoreIds.size > 0 ? selectedPickupStoreIds : new Set(selectedPickupOption ? [selectedPickupOption] : []);
    const base = new Set();
    activeStores.forEach((s) => {
      if (!ids.has(s.id)) return;
      base.add(String(s._originalStoreId || s.id || ''));
    });
    return base.size;
  })();
  const showSelectedNames = selectedStoreCount > 1 || selectedNameItems.length > 1;

  // Build display label for the trigger
  const getLabel = () => {
    if (selectedCount === 0) return 'Select store(s)';
    // OWNER SPEC (Dec 22 2026): with more than one store ticked the filter itself
    // just reads "N Stores selected."; the names live in the row underneath.
    if (selectedStoreCount > 1) return `${selectedStoreCount} Stores selected`;
    const selectedIds = selectedPickupStoreIds.size > 0 ? selectedPickupStoreIds : new Set([selectedPickupOption]);
    const names = activeStores
      .filter((s) => selectedIds.has(s.id))
      .map((s) => {
        const baseName = s._originalStoreId ? s.name.replace(/ \[AM\]| \[PM\]/, '') : s.name;
        return `${baseName}${s._timeSlot ? ` [${s._timeSlot}]` : ''}`;
      });
    if (names.length === 0) return 'Select store(s)';
    if (names.length <= 2) return names.join(', ');
    return `${names.slice(0, 2).join(', ')} +${names.length - 2} more`;
  };

  return (
    <div className="space-y-1 p-3 rounded-lg border border-surface" style={{ background: 'var(--bg-slate-50)' }}>
      <Label className="text-sm font-semibold text-body">Pickup Location *</Label>
      <div className="relative" ref={containerRef}>
        {/* Trigger */}
        <button
          type="button"
          disabled={isSaving}
          onClick={() => setOpen((v) => !v)}
          className="flex h-9 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50 bg-surface" style={{ borderColor: 'var(--border-slate-300)', color: selectedCount === 0 ? 'var(--text-slate-400)' : 'var(--text-slate-900)' }}
        >
          <span className="truncate">{getLabel()}</span>
          <ChevronDown className={`ml-2 h-4 w-4 flex-shrink-0 transition-transform ${open ? 'rotate-180' : ''} text-soft`} />
        </button>
        {showSelectedNames && (
          <div className="mt-1 space-y-0.5">
            {selectedNameRows.map((row, rowIndex) => (
              <div key={`sel-names-${rowIndex}`} className="grid gap-x-1" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
                {row.map((item, cellIndex) => (
                  // OWNER SPEC (Dec 22 2026): "left justify each of the 4 columns and
                  // truncate the store names to fit the [AM] and [PM] lables." Each cell is
                  // now a left-aligned flex row: the store name is the only part that
                  // truncates (min-w-0 + truncate) and the [AM] / [PM] tag is shrink-0, so a
                  // long name ellipsises instead of cutting the pickup-time label off.
                  <span
                    key={`sel-name-${rowIndex}-${cellIndex}`}
                    className="flex min-w-0 items-baseline justify-start text-left text-[11px] leading-tight font-medium"
                    style={{ color: item.color }}
                    title={`${item.name}${item.slot ? ` [${item.slot}]` : ''}`}
                  >
                    <span className="min-w-0 truncate">{item.name}</span>
                    {item.slot && (
                      <span
                        className={`ml-px shrink-0 font-semibold ${item.slot === 'AM' ? 'text-sky-700 dark:text-sky-300' : 'text-indigo-700 dark:text-indigo-300'}`}
                      >
                        [{item.slot}]
                      </span>
                    )}
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}

        {/* Dropdown */}
        {open && (
          <div
            className="absolute z-[999999] mt-1 w-full rounded-md border shadow-lg bg-surface border-surface"
          >
            {/* Select All / Deselect All */}
            {availableStores.length > 1 && (
              <div className="flex items-center gap-2 px-3 py-2 border-b" style={{ borderColor: 'var(--border-slate-100)' }}>
                <button
                  type="button"
                  onClick={selectedPickupStoreIds.size === availableStores.length ? deselectAll : selectAll}
                  className="text-xs font-medium text-blue-600 hover:underline"
                >
                  {selectedPickupStoreIds.size === availableStores.length ? 'Deselect All' : 'Select All'}
                </button>
                {selectedCount > 0 && (
                  <span className="ml-auto text-xs text-soft">
                    {selectedCount} selected
                  </span>
                )}
              </div>
            )}

            {/* Options */}
            <div className="max-h-48 overflow-y-auto py-1">
              {activeStores.length === 0 && (
                <div className="px-3 py-2 text-sm" style={{ color: 'var(--text-slate-400)' }}>No stores available</div>
              )}
              {activeStores.map((store) => {
                const isChecked = selectedPickupStoreIds.has(store.id) || (!selectedPickupStoreIds.size && selectedPickupOption === store.id);
                const baseName = store._originalStoreId ? store.name.replace(/ \[AM\]| \[PM\]/, '') : store.name;
                const label = `${baseName}${store._timeSlot ? ` [${store._timeSlot}]` : ''}`;
                // A store+slot is a "default time slot" for the selected date only when THAT
                // specific slot has a scheduled driver — a per-slot override (real driver) or
                // the store's enabled day-of-week default for that slot. A reschedule for one
                // slot does NOT flag the other slot. Scoped to the selected city via the
                // stores shown in this list; not tied to the selected driver.
                const defaultKey = store._originalStoreId && store._timeSlot ? `${store._originalStoreId}_${store._timeSlot}` : null;
                const defaultDriverMap = defaultSlotDrivers instanceof Map ? defaultSlotDrivers : (defaultSlotDrivers && typeof defaultSlotDrivers.entries === 'function' ? new Map(defaultSlotDrivers) : new Map());
                const defaultDriverName = defaultKey ? defaultDriverMap.get(defaultKey) : null;
                const isDefaultForDate = !!defaultDriverName;
                return (
                  <button
                    key={store.id}
                    type="button"
                    onClick={() => toggleStore(store)}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-sm transition-colors text-left text-body ${isDefaultForDate ? 'bg-blue-50 dark:bg-blue-950/40' : 'hover:bg-slate-50 dark:bg-slate-800 dark:hover:bg-slate-800'}`}
                    style={isDefaultForDate ? { background: 'var(--bg-slate-50)' } : undefined}
                  >
                    <div className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border transition-colors ${isChecked ? 'bg-emerald-600 border-emerald-600' : 'border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900'}`}>
                      {isChecked && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
                    </div>
                    <span className="flex-1">{label}</span>
                    {isDefaultForDate && (
                      <span
                        className="ml-auto flex-shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold leading-none whitespace-nowrap"
                        style={{ background: 'var(--accent-amber, #f59e0b)', color: '#1a1410' }}
                        title={`Scheduled default driver: ${defaultDriverName}`}
                      >
                        {defaultDriverName}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}