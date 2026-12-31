import React, { useRef, useEffect } from "react";
import { Label } from "@/components/ui/label";
import DistanceFromStoreBadge from '@/components/common/DistanceFromStoreBadge';
import DistanceRefreshBadge from '@/components/common/DistanceRefreshBadge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { format } from "date-fns";
import { edmontonNowHHmm, edmontonTodayKey } from '../utils/albertaTime';
import { X } from "lucide-react";
import { isAppOwner } from '../utils/userRoles';
import { getPickupStopIdForDelivery } from '../utils/ampmUtils';
import { clearDeliveryActionLock } from '../utils/deliveryActionLock';
import AddressActionBadges from '../common/AddressActionBadges';

const TimeField = React.forwardRef(function TimeField({ value, onChange, onClear, isSaving }, ref) {
  return (
    <div className="relative">
      <input
        ref={ref}
        type="time"
        step="60"
        value={value || ''}
        onChange={onChange}
        disabled={isSaving}
        data-hotkey-add="true"
        className="compact-time-input flex min-h-11 w-full rounded-md border border-input bg-transparent px-2 pr-10 py-2 text-sm shadow-sm ring-offset-background focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50" />
      
      {value && !isSaving &&
      <button
        type="button"
        onClick={onClear}
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1 text-slate-500 dark:text-slate-400 hover:text-slate-900"
        aria-label="Clear time">
        
          <X className="w-4 h-4" />
        </button>
      }
    </div>);

});

export default function DeliveryStatusAndTiming({
  formData,
  setFormData,
  delivery,
  isPickupMode,
  showStoreBadge = false, // Edit Pickup: GPS badge above the Pickup Store filter
  isSaving,
  isCompletionStatus,
  completionTime,
  setCompletionTime,
  availableStores,
  allDeliveries,
  currentUser,
  setSelectedPickupOption,
  isCyclingMarker = false,
  patientDistanceKm = null,
  mapPatient = null, // patient whose distance the refresh chip re-measures (owner request Dec 1 2026)
  showDistanceRefresh = false, // true when this form shows the refresh-distance chip on the Store row
  badgeStore = null, // the REAL Store record (with latitude/longitude) behind the selected store
  onDistanceUpdated
}) {
  const completionTimeRef = useRef(null);

  // Default Start Time to current time when cycling marker Add-to-Route form opens.
  // End Time defaults to 90 minutes after Start (1.5-hour cycling window).
  useEffect(() => {
    if (isCyclingMarker && !delivery && !formData.delivery_time_start) {
      const now = new Date();
      const start = format(now, 'HH:mm');
      const end = format(new Date(now.getTime() + 90 * 60 * 1000), 'HH:mm');
      setFormData((prev) => ({
        ...prev,
        delivery_time_start: start,
        delivery_time_end: prev.delivery_time_end || end,
      }));
    }
  }, [isCyclingMarker, delivery]); // eslint-disable-line react-hooks/exhaustive-deps

  // For cycling markers: treat legacy en_route as in_transit
  const effectiveStatus = (isCyclingMarker && formData.status === 'en_route') ? 'in_transit' : formData.status;

  const activeStatuses = ['Staged', 'pending', 'in_transit', 'en_route'];
  const completionStatuses = ['completed', 'failed', 'cancelled'];

  const isActive = activeStatuses.includes(effectiveStatus);
  const isCompletion = completionStatuses.includes(effectiveStatus);

  const handleStoreChange = (value) => {
    const selectedStore = availableStores.find((s) => s.id === value);
    const storeId = selectedStore?._originalStoreId || value;
    let timeSlot = selectedStore?._timeSlot || null;
    // If the clicked option IS a specific pickup record, attach to that pickup DIRECTLY —
    // never re-look-up by store/slot, which can snap to a different (e.g. cancelled) pickup.
    const directStopId = selectedStore?._pickupStopId || selectedStore?._pickupPuid || null;
    const newPuid = directStopId || getPickupStopIdForDelivery(storeId, formData.delivery_date, timeSlot || 'AM', allDeliveries, formData.driver_id);
    // OWNER REPORT (Nov 9 2026): picking a plain store option (no [AM]/[PM] suffix) left
    // timeSlot null, so the stop kept its old slot while its puid moved to the other
    // pickup - the store changed but AM/PM never did. Derive the slot from the pickup we
    // actually attached to, then from the current form value, and never leave it null.
    if (!timeSlot && newPuid) {
      const attachedPickup = [...(allDeliveries || [])].find((d) => d && !d.patient_id && d.stop_id === newPuid);
      timeSlot = attachedPickup?.ampm_deliveries || null;
    }
    if (!timeSlot) timeSlot = formData.ampm_deliveries || 'AM';
    // Store re-assignment (Sep 23 2026): update EVERY store-derived field together.
    // Previously a store change on the edit form updated store_id/puid but left
    // store_phone pointing at the old store — mixed store data on the saved record.
    // store_name/store_abbreviation are display-only (derived from store_id), so
    // store_id + puid + ampm + store_phone is the complete persisted store set.
    const newStorePhone = selectedStore?.phone || '';
    setFormData((prev) => ({
      ...prev,
      store_id: storeId,
      ampm_deliveries: timeSlot,
      puid: newPuid || '',
      store_phone: newStorePhone,
      stop_id: isPickupMode && !delivery ? newPuid || '' : prev.stop_id
    }));
    if (isPickupMode) setSelectedPickupOption(value);
  };

  const handleStatusChange = (value) => {
    const prevStatus = formData.status;
    setFormData((prev) => ({ ...prev, status: value }));

    const changingFromCompletionToActive = completionStatuses.includes(prevStatus) && activeStatuses.includes(value);
    if (changingFromCompletionToActive) {
      clearDeliveryActionLock();
    }

    const changingToCompletion = completionStatuses.includes(value) && activeStatuses.includes(prevStatus);
    if (changingToCompletion) {
      // Edmonton wall clock, NOT the device clock (Oct 29 2026: devices whose
      // tz data already dropped DST stamped 07:40 for an 08:40 completion).
      const defaultCompletionTime = delivery?.delivery_date && delivery.delivery_date < edmontonTodayKey() ?
      completionTime || '' :
      edmontonNowHHmm();
      setCompletionTime(defaultCompletionTime);
      // Auto-focus the completion time input after state update
      setTimeout(() => completionTimeRef.current?.focus(), 50);
    }
  };

  const storeSelectValue = (() => {
    if (!formData.store_id) return "";

    // Priority: if the delivery is attached to a specific pickup, show THAT pickup's
    // option (multiple pickups can share store + slot — only puid disambiguates them).
    const matchingByPuid = availableStores.find((store) =>
      store && formData.puid &&
      (store._pickupStopId === formData.puid || store._pickupPuid === formData.puid)
    );
    if (matchingByPuid?.id) return matchingByPuid.id;

    const matchingPickupOption = availableStores.find((store) => {
      if (!store) return false;
      const baseStoreId = store._originalStoreId || store.id;
      if (baseStoreId !== formData.store_id) return false;
      if (!formData.ampm_deliveries) return !store._timeSlot || !!store._pickupId;
      return store._timeSlot === formData.ampm_deliveries;
    });
    if (matchingPickupOption?.id) return matchingPickupOption.id;

    if (formData.ampm_deliveries) {
      const variantId = `${formData.store_id}_${formData.ampm_deliveries}`;
      if (availableStores.some((s) => s && s.id === variantId)) return variantId;
    }

    return formData.store_id;
  })();

  const storeOptions = availableStores.map((store) => {
    const baseStoreId = store._originalStoreId || store.id;
    const timeSlot = store._timeSlot || null;
    const baseStoreName = store._originalStoreId ? store.name.replace(/ \[AM\]| \[PM\]/, '') : store.name;
    // Pickup-record options already carry the full label ("Store [AM] (09:15)") —
    // keep it verbatim so the live pickup time stays visible in the dropdown.
    const displayName = store._pickupId
      ? store.name
      : `${baseStoreName}${store._timeSlot ? ` [${store._timeSlot}]` : ''}`;
    return <SelectItem key={store.id} value={store.id}>{displayName}</SelectItem>;
  });

  const statusSelect =
  <div className="flex-1 space-y-1">
      <Label className="text-sm font-semibold text-body">{isCyclingMarker ? 'Cycling Status' : isPickupMode ? 'Pickup Status' : 'Status'}</Label>
      <Select value={effectiveStatus} onValueChange={handleStatusChange} disabled={isSaving}>
        <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
        <SelectContent className="z-[10030]">
          {isCyclingMarker ?
          <><SelectItem value="in_transit">In Transit</SelectItem><SelectItem value="completed">Completed</SelectItem></> :
          delivery ?
          isPickupMode ?
          <><SelectItem value="en_route">En Route</SelectItem><SelectItem value="in_transit">In Transit</SelectItem><SelectItem value="completed">Completed</SelectItem><SelectItem value="cancelled">Cancelled</SelectItem></> :
          <><SelectItem value="pending">Pending</SelectItem><SelectItem value="in_transit">In Transit</SelectItem><SelectItem value="completed">Completed</SelectItem><SelectItem value="failed">Failed</SelectItem></> :
          <><SelectItem value="Staged">Staged</SelectItem><SelectItem value="pending">Pending</SelectItem><SelectItem value="in_transit">In Transit</SelectItem></>
          }
        </SelectContent>
      </Select>
    </div>;


  // The store behind the GPS pin badge (pickup row, and now the delivery store row).
  const badgeStoreForPickup = (availableStores || []).find((st) => String(st?.id) === String(formData?.store_id)) || null;

  const storeSelect =
  <div className="flex-1 space-y-1">
      {/* Store + the selected patient's distance from that store, right-justified
          on the same row (owner spec Nov 6 2026). OWNER SPEC Nov 17 2026: the
          GPS badge (breadcrumb / polyline map) sits INLINE on this row too, next
          to the Pickup Store label, so a pickup's crumb map opens and edits here. */}
      <div className="flex items-center justify-between gap-2">
        <Label className="text-sm font-semibold text-body">{isPickupMode ? 'Pickup Store *' : 'Store *'}</Label>
        <div className="flex items-center gap-1.5 shrink-0">
          {showStoreBadge &&
          <AddressActionBadges
            patient={null}
            store={badgeStoreForPickup}
            polylineDelivery={delivery || null}
            delivery={delivery ? { id: delivery.id, delivery_date: formData?.delivery_date || delivery.delivery_date, paid_km_override: formData?.paid_km_override } : null}
            currentUser={currentUser}
            disabled={isSaving}
            mapOnly />
          }
          {!showStoreBadge && showDistanceRefresh && mapPatient &&
          <DistanceRefreshBadge
            patient={mapPatient}
            store={badgeStore || badgeStoreForPickup}
            delivery={delivery ? { id: delivery.id, delivery_date: formData?.delivery_date || delivery.delivery_date, paid_km_override: formData?.paid_km_override, status: formData?.status || delivery.status, driver_id: formData?.driver_id || delivery.driver_id } : null}
            currentUser={currentUser}
            disabled={isSaving}
            onDistanceUpdated={onDistanceUpdated}
            onPaidKmOverrideCleared={() => setFormData((prev) => ({ ...prev, paid_km_override: null }))} />
          }
          <DistanceFromStoreBadge distanceKm={patientDistanceKm} />
        </div>
      </div>
      <Select value={storeSelectValue} onValueChange={handleStoreChange} disabled={isSaving || isPickupMode && !!delivery}>
        <SelectTrigger className="h-9"><SelectValue placeholder="Select store" /></SelectTrigger>
        <SelectContent className="z-[10030]">{storeOptions}</SelectContent>
      </Select>
    </div>;



  // For cycling markers with active (in_transit) status: Status + Start Time + End Time on one row
  if (isCyclingMarker && isActive) {
    return (
      <>
        <style>{`
          .compact-time-input::-webkit-calendar-picker-indicator { display: none; -webkit-appearance: none; }
          .compact-time-input::-webkit-clear-button, .compact-time-input::-webkit-inner-spin-button { display: none; }
          .compact-time-input::-moz-focus-inner { border: 0; }
        `}</style>
        <div className="flex gap-3 items-end">
          <div className="flex-1 space-y-1">
            {statusSelect}
          </div>
          <div className="flex-1 space-y-1">
            <Label className="text-sm font-semibold text-body">Start Time</Label>
            <TimeField
              value={formData.delivery_time_start}
              onChange={(e) => setFormData((prev) => ({ ...prev, delivery_time_start: e.target.value, ...(isPickupMode ? { _pickupTimesTouched: true } : {}) }))}
              onClear={() => setFormData((prev) => ({ ...prev, delivery_time_start: '' }))}
              isSaving={isSaving} />
          </div>
          <div className="flex-1 space-y-1">
            <Label className="text-sm font-semibold text-body">End Time</Label>
            <TimeField
              value={formData.delivery_time_end}
              onChange={(e) => setFormData((prev) => ({ ...prev, delivery_time_end: e.target.value, ...(isPickupMode ? { _pickupTimesTouched: true } : {}) }))}
              onClear={() => setFormData((prev) => ({ ...prev, delivery_time_end: '' }))}
              isSaving={isSaving} />
          </div>
        </div>
      </>
    );
  }

  // For cycling markers with completion status: show Status + Arrival + Completion on one row
  if (isCyclingMarker && isCompletion) {
    return (
      <>
        <style>{`
          .compact-time-input::-webkit-calendar-picker-indicator { display: none; -webkit-appearance: none; }
          .compact-time-input::-webkit-clear-button, .compact-time-input::-webkit-inner-spin-button { display: none; }
          .compact-time-input::-moz-focus-inner { border: 0; }
        `}</style>
        <div className="grid grid-cols-10 gap-2 items-end">
          <div className="col-span-4 space-y-1">
            <Label className="text-sm font-semibold text-body">Cycling Status</Label>
            <Select value={effectiveStatus} onValueChange={handleStatusChange} disabled={isSaving}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent className="z-[10030]">
                <SelectItem value="in_transit">In Transit</SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {isAppOwner(currentUser) &&
            <div className="col-span-3 space-y-1">
              <Label className="text-sm font-semibold text-body">Arrival Time</Label>
              <TimeField
                value={formData.arrival_time !== undefined ? formData.arrival_time : delivery?.arrival_time ? format(new Date(delivery.arrival_time), 'HH:mm') : ''}
                onChange={(e) => setFormData((prev) => ({ ...prev, arrival_time: e.target.value }))}
                onClear={() => setFormData((prev) => ({ ...prev, arrival_time: '' }))}
                isSaving={isSaving} />
            </div>
          }
          <div className={`${isAppOwner(currentUser) ? 'col-span-3' : 'col-span-6'} space-y-1`}>
            <Label className="text-sm font-semibold text-body">Completed At *</Label>
            <TimeField
              ref={completionTimeRef}
              value={completionTime}
              onChange={(e) => setCompletionTime(e.target.value)}
              onClear={() => setCompletionTime('')}
              isSaving={isSaving} />
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <style>{`
        .compact-time-input::-webkit-calendar-picker-indicator {
          display: none;
          -webkit-appearance: none;
        }
        .compact-time-input::-webkit-clear-button,
        .compact-time-input::-webkit-inner-spin-button {
          display: none;
        }
        .compact-time-input::-moz-focus-inner {
          border: 0;
        }
      `}</style>

      <div className="space-y-1">
        {/* Row 1: Store + Status */}
        <div className="flex gap-3">
          {!isCyclingMarker && storeSelect}
          {statusSelect}
        </div>

        {/* Row 2: Start/End Time — only for active statuses */}
        {isActive &&
        <div className="grid gap-2 grid-cols-2">
            <div className="space-y-1">
              <Label className="text-sm font-semibold text-body">
                {isPickupMode ? 'Start Time' : 'Delivery Start'}
              </Label>
              <TimeField
              value={formData.delivery_time_start}
              onChange={(e) => setFormData((prev) => ({ ...prev, delivery_time_start: e.target.value, ...(isPickupMode ? { _pickupTimesTouched: true } : {}) }))}
              onClear={() => setFormData((prev) => ({ ...prev, delivery_time_start: '' }))}
              isSaving={isSaving} />
            
            </div>

            <div className="space-y-1">
              <Label className="text-sm font-semibold text-body">
                {isPickupMode ? 'End Time' : 'Delivery End'}
              </Label>
              <TimeField
              value={formData.delivery_time_end}
              onChange={(e) => setFormData((prev) => ({ ...prev, delivery_time_end: e.target.value, ...(isPickupMode ? { _pickupTimesTouched: true } : {}) }))}
              onClear={() => setFormData((prev) => ({ ...prev, delivery_time_end: '' }))}
              isSaving={isSaving} />
            
            </div>

            {!isPickupMode &&
          <>
                <div className="space-y-1">
                  <Label className="text-sm font-semibold text-body">Patient Start</Label>
                  <TimeField
                value={formData.time_window_start}
                onChange={(e) => setFormData((prev) => ({ ...prev, time_window_start: e.target.value }))}
                onClear={() => setFormData((prev) => ({ ...prev, time_window_start: '' }))}
                isSaving={isSaving} />
              
                </div>

                <div className="space-y-1">
                  <Label className="text-sm font-semibold text-body">Patient End</Label>
                  <TimeField
                value={formData.time_window_end}
                onChange={(e) => setFormData((prev) => ({ ...prev, time_window_end: e.target.value }))}
                onClear={() => setFormData((prev) => ({ ...prev, time_window_end: '' }))}
                isSaving={isSaving} />
              
                </div>
              </>
          }
          </div>
        }

        {/* Row 2: Completion Time — only for completion statuses */}
        {isCompletion &&
        <div className="flex gap-3">
            {isAppOwner(currentUser) &&
          <div className="flex-1 space-y-1">
                <Label className="text-sm font-semibold text-body">
                  Arrival Time
                </Label>
                <TimeField
              value={formData.arrival_time !== undefined ? formData.arrival_time : delivery?.arrival_time ? format(new Date(delivery.arrival_time), 'HH:mm') : ''}
              onChange={(e) => setFormData((prev) => ({ ...prev, arrival_time: e.target.value }))}
              onClear={() => setFormData((prev) => ({ ...prev, arrival_time: '' }))}
              isSaving={isSaving} />
            
              </div>
          }
            <div className="flex-1 space-y-1">
              <Label className="text-sm font-semibold text-body">
                Completed At *
              </Label>
              <TimeField
              ref={completionTimeRef}
              value={completionTime}
              onChange={(e) => setCompletionTime(e.target.value)}
              onClear={() => setCompletionTime('')}
              isSaving={isSaving} />
            
            </div>
          </div>
        }
      </div>
    </>);

}