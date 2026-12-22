import { readAppUserFix, haversineKm } from '@/components/utils/defaultStoreResolver';

export function sortStagedDeliveries({ stagedDeliveries, stores, selectedDriverId }) {
  let filtered = [...stagedDeliveries];

  if (selectedDriverId) {
    filtered = filtered.filter((delivery) => delivery.driver_id === selectedDriverId);
  }

  // Precompute store sort-order lookups once (compared multiple times in the comparator)
  const storeSortOrder = new Map();
  (stores || []).forEach((store) => {
    if (store?.id) storeSortOrder.set(store.id, store.sort_order ?? Infinity);
  });

  // Sort: driver (primary) → store sort order → distance from store → patient name (tie-breaker)
  return filtered.sort((a, b) => {
    // 1. Driver — group by driver first
    const driverA = a.driver_id || '';
    const driverB = b.driver_id || '';
    if (driverA !== driverB) return driverA.localeCompare(driverB);

    // 2. Store sort order (within driver)
    const sortOrderA = storeSortOrder.get(a.store_id) ?? Infinity;
    const sortOrderB = storeSortOrder.get(b.store_id) ?? Infinity;
    if (sortOrderA !== sortOrderB) return sortOrderA - sortOrderB;

    // 3. Distance from parent store, ascending (within store)
    const distA = a.distanceFromStore ?? Infinity;
    const distB = b.distanceFromStore ?? Infinity;
    if (distA !== distB) return distA - distB;

    // Tie-breakers
    // Sort pickups (no patient_id) by delivery_time_start
    const aIsPickup = !a.patient_id;
    const bIsPickup = !b.patient_id;
    if (aIsPickup || bIsPickup) {
      const timeA = a.delivery_time_start || a.ampm_deliveries || 'ZZ';
      const timeB = b.delivery_time_start || b.ampm_deliveries || 'ZZ';
      if (timeA !== timeB) return timeA.localeCompare(timeB);
    }

    return (a.patient_name || '').localeCompare(b.patient_name || '');
  });
}

// Route Management sort: strictly by stop_order, with ACTIVE stops first and
// FINISHED stops (completed, failed, cancelled, returned) at the bottom.
// isNextDelivery is hoisted to the very top of the active group as a tie-breaker.
export function sortDeliveriesByTime(deliveries) {
  if (!Array.isArray(deliveries)) return [];

  const finishedStatuses = ['completed', 'failed', 'cancelled', 'returned'];
  const incomplete = deliveries.filter((d) => d && !finishedStatuses.includes(d.status));
  const completed = deliveries.filter((d) => d && finishedStatuses.includes(d.status));

  const byStopOrder = (a, b) => {
    if (!a || !b) return 0;
    // Active "next delivery" floats to the top of the active group
    if (a.isNextDelivery && !b.isNextDelivery) return -1;
    if (!a.isNextDelivery && b.isNextDelivery) return 1;
    return (a.stop_order ?? Infinity) - (b.stop_order ?? Infinity);
  };

  incomplete.sort(byStopOrder);
  completed.sort(byStopOrder);

  return [...incomplete, ...completed];
}

export function sortProjectedDeliveries({ projectedDeliveries, allDeliveries, stores, patients, selectedDriverId, deliveryDate, isDispatcher = false, scheduledDriverMap = {}, calculateDistance, currentUser = null, selectedDriverStoreIds = [] }) {
  const scheduledPatientIds = new Set(
    (allDeliveries || [])
      .filter((delivery) => delivery && delivery.delivery_date === deliveryDate && delivery.patient_id)
      .map((delivery) => delivery.patient_id)
  );

  let filtered = projectedDeliveries.filter((projected) => !scheduledPatientIds.has(projected.patient_id));

  // Dispatchers see all projections for their store regardless of which driver is selected
  if (selectedDriverId && !isDispatcher) {
    // OWNER SPEC (Dec 22 2026): "the No Deliveries in 2 rotations section ... is part
    // of the projections data so it should be visible and accessible even for
    // individual driver selections and filtered for that drivers stores." The old
    // test only kept a store when the selected driver was that store's SCHEDULED
    // default, so a driver who is assigned to a store but is not its default lost
    // every projection from it, the suppressed group included. A projection now also
    // survives when the store is the driver's own: one of their AppUser store_ids,
    // or a store they already have a stop on for the selected date.
    const _driverOwnStoreIds = new Set((selectedDriverStoreIds || []).filter(Boolean).map(String));
    const _dateStoreIds = new Set(
      (allDeliveries || [])
        .filter((d) => d && String(d.driver_id || '') === String(selectedDriverId) && d.delivery_date === deliveryDate && d.store_id)
        .map((d) => String(d.store_id))
    );
    const _ownsStore = (storeId) => {
      if (!storeId) return false;
      const id = String(storeId);
      return _driverOwnStoreIds.has(id) || _dateStoreIds.has(id);
    };
    filtered = filtered.filter((projected) => {
      if (_ownsStore(projected.store_id)) return true;
      const store = stores?.find((item) => item && item.id === projected.store_id);
      if (!store) return false;

      // Check scheduledDriverMap first (override → store default already resolved)
      if (scheduledDriverMap && scheduledDriverMap[store.id]) {
        return scheduledDriverMap[store.id] === selectedDriverId;
      }

      // Fall back to store default driver fields
      const selectedDate = deliveryDate ? new Date(`${deliveryDate}T00:00:00`) : new Date();
      const dayOfWeek = selectedDate.getDay();
      const amDriverId = dayOfWeek === 6
        ? store.saturday_am_driver_id
        : dayOfWeek === 0
          ? store.sunday_am_driver_id
          : store.weekday_am_driver_id;
      const pmDriverId = dayOfWeek === 6
        ? store.saturday_pm_driver_id
        : dayOfWeek === 0
          ? store.sunday_pm_driver_id
          : store.weekday_pm_driver_id;

      return amDriverId === selectedDriverId || pmDriverId === selectedDriverId;
    });
  }

  // Precompute patient + store lookups and per-projection address+unit + distance
  // (projections are bare patient summaries with no address/distance, so derive
  // those here to honor store sort order → distance from store).
  const patientMap = new Map((patients || []).filter(Boolean).map((p) => [p.id, p]));
  const storeMap = new Map((stores || []).filter(Boolean).map((s) => [s.id, s]));

  // OWNER REQUEST (Dec 14 2026): the store the ACTIVE USER is closest to is listed
  // first, so a driver or an administrator working one store sees that store's
  // projections at the top instead of store sort_order deciding the order. Distance
  // is measured from the AppUser's last uploaded fix (the usual 30 minute window,
  // then a six hour fallback because a parked phone stops producing fixes). With no
  // usable fix every store ranks 0 and the previous store sort_order order is kept
  // exactly as before, so nothing reorders on a cold or offline boot.
  const _userFix = readAppUserFix(currentUser) || readAppUserFix(currentUser, 6 * 60 * 60 * 1000);
  const _storeUserDistance = (() => {
    if (!_userFix) return null;
    const map = new Map();
    (stores || []).forEach((store) => {
      if (!store || !store.id) return;
      const km = haversineKm(_userFix.lat, _userFix.lng, store.latitude, store.longitude);
      map.set(store.id, Number.isFinite(km) ? km : Infinity);
    });
    return map;
  })();
  const _userRank = (storeId) => {
    if (!_storeUserDistance) return 0;
    const km = _storeUserDistance.get(storeId);
    return Number.isFinite(km) ? km : Infinity;
  };

  const enriched = filtered.map((p) => {
    const patient = patientMap.get(p.patient_id);
    const store = storeMap.get(p.store_id);
    const address = (patient?.address || '').trim().toLowerCase();
    const unit = (patient?.unit_number || '').trim().toLowerCase();
    let distance = p.distanceFromStore;
    if (distance == null && patient?.latitude && patient?.longitude && store?.latitude && store?.longitude && typeof calculateDistance === 'function') {
      distance = calculateDistance(store.latitude, store.longitude, patient.latitude, patient.longitude);
    }
    return {
      p,
      addressKey: `${address}|${unit}`,
      distance: distance ?? Infinity,
      sortOrder: store?.sort_order ?? Infinity,
      userRank: _userRank(p.store_id)
    };
  });

  // Sort: store sort order (primary) → distance from store (within store) → patient name (tie-breaker)
  enriched.sort((a, b) => {
    if (a.userRank !== b.userRank) return a.userRank - b.userRank;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    if (a.distance !== b.distance) return a.distance - b.distance;
    return (a.p.patient_name || '').localeCompare(b.p.patient_name || '');
  });

  return enriched.map((e) => e.p);
}