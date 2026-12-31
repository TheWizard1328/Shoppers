/**
 * filterChangeSync.js
 * 
 * Handles the 4-step UI-safe sync sequence when date or city changes:
 * 1. Snapshot current offline DB → send to UI immediately (no "Unknown" flash)
 * 2. Lock UI updates (block deliveriesUpdated / pullToSync events)
 * 3. Background: sync patients then deliveries for the new date/city
 * 4. Unlock UI + push fresh data in one atomic update
 */

import { offlineSyncDeps } from '@/components/services/offlineSyncDeps';
import { offlineSyncConfig } from '@/components/services/offlineSyncConfig';
import { createOfflineSyncPatientService } from '@/components/services/offlineSyncPatientService';
import { queueEntityRequest } from '@/components/utils/requestQueue';
import { fetchDeliveriesPaged } from '@/components/utils/datedDeliveryFetch';
import { ensureCompanyStoreScope, getEffectiveCompanyIds, filterDeliveriesByCompanyScope } from '@/components/utils/companyScope';

const { offlineDB, Patient, Delivery, Store, City, AppUser, fetchAppUsersDedup, invalidateEntityCache } = offlineSyncDeps;
const { BATCH_COOLDOWN } = offlineSyncConfig;

const patientService = createOfflineSyncPatientService({ offlineDB, Patient, invalidateEntityCache });
const { syncPatientsByIds } = patientService;

// UI lock flag — while true, Layout ignores intermediate sync events
let _uiLocked = false;

// Scope (date|city|company) of the cycle that last started, so the cooldown
// above can tell a repeat of the same scope from a real filter change.
let _lastSyncKey = null;

// Re-entrancy guard — prevents concurrent filter-sync cycles. Without this, the
// boot sequence fires syncOnFilterChange twice in ~2s (once from triggerFullDataLoad,
// once from the globalFilters driver change from 'all' → actual driver), and BOTH
// run concurrently making duplicate Delivery.filter + Patient.filter API calls that
// trigger 429s. The second call now no-ops if one is already in-flight or just finished.
let _syncInFlight = false;
let _lastSyncFinishedAt = 0;
const SYNC_COOLDOWN_MS = 5000; // skip re-entry within 5s of last completion

export const isUiLocked = () => _uiLocked;

/**
 * Main entry point — call this whenever date or city changes.
 *
 * @param {string} selectedDateStr  - New date (YYYY-MM-DD)
 * @param {string} selectedCityId   - New city ID (or null for all)
 * @param {function} applySnapshot  - (data: {deliveries, patients, appUsers, stores, cities}) => void  — updates UI
 * @param {function} applyFresh     - same signature — called after sync completes
 */
export const syncOnFilterChange = async (selectedDateStr, selectedCityId, applySnapshot, applyFresh) => {
  // Re-entrancy / cooldown guard — the boot sequence triggers this twice in ~2s
  // (triggerFullDataLoad + the globalFilters driver change). Without this guard
  // both cycles run concurrently and the duplicate Delivery.filter + Patient.filter
  // calls are the #1 cause of the post-load 429 storm.
  if (_syncInFlight) {
    console.log('⏭️ [FilterSync] Skipping — sync already in flight');
    return;
  }
  // COMPANY SCOPE (owner report Dec 15 2026): "when I change the company
  // selection I need the dashboard to reflect the change." The cooldown used to
  // swallow a company-only change, because date and city were unchanged: the
  // pick saved, the refresh fired, and this guard returned before a single row
  // was re-read, so the dashboard kept the previous company's slice. The cooldown
  // now only applies to a REPEAT of the same scope; a change of date, city or
  // company always runs.
  const _companyScopeKey = (() => { const ids = getEffectiveCompanyIds(); return ids && ids.size ? [...ids].sort().join(',') : 'all'; })();
  const _scopeKey = `${selectedDateStr || ''}|${selectedCityId || 'all'}|${_companyScopeKey}`;
  if (Date.now() - _lastSyncFinishedAt < SYNC_COOLDOWN_MS && _lastSyncKey === _scopeKey) {
    console.log(`⏭️ [FilterSync] Skipping — within ${SYNC_COOLDOWN_MS}ms cooldown of the same scope`);
    return;
  }
  _syncInFlight = true;
  _lastSyncKey = _scopeKey;
  // Resolved once, up front, so the offline snapshot below is already company
  // scoped and the first paint after a company change is the right one.
  let _companyStoreIds = null;
  try {
    _companyStoreIds = await ensureCompanyStoreScope();
  } catch (_) {
    _companyStoreIds = null; // never break the sync over the filter
  }
  // OWNER REPORT Dec 15 2026: "when I change the company selection I need the
  // dashboard to reflect the change." Two paths feed the UI and BOTH used to hand
  // over every row: the offline snapshot pushed all of the date's rows, and the
  // fresh pass handed back the whole IDB date slice (the city keeps IDB narrow by
  // purging other cities, but nothing purges another company's rows). So the pick
  // repainted, then snapped back to everything. Both paths now go through these.
  // Same rule the map and the stop cards use: company_id first (cycling markers
  // carry it and no store), store second.
  const _scopeDeliveryRows = (rows) => filterDeliveriesByCompanyScope(rows || [], _companyStoreIds, getEffectiveCompanyIds());
  const _scopeStoreRows = (rows) => (_companyStoreIds && _companyStoreIds.size > 0
    ? (rows || []).filter((store) => store && _companyStoreIds.has(String(store.id)))
    : (rows || []));
  const _resetGuard = () => { _syncInFlight = false; _lastSyncFinishedAt = Date.now(); };

  // ── STEP 1: Read current offline DB and push to UI immediately ─────────────
  console.log(`🔄 [FilterSync] Step 1 — snapshot offline DB for ${selectedDateStr}`);
  try {
    const [offlineDeliveries, offlinePatients, offlineAppUsers, offlineStores, offlineCities] = await Promise.all([
      offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.CITIES).catch(() => []),
    ]);
    applySnapshot({
      deliveries: _scopeDeliveryRows(offlineDeliveries),
      patients: offlinePatients,
      appUsers: offlineAppUsers,
      stores: _scopeStoreRows(offlineStores),
      cities: offlineCities,
    });
  } catch (err) {
    console.warn('⚠️ [FilterSync] Snapshot read failed — continuing with sync anyway', err.message);
  }

  // ── STEP 2: Lock UI ────────────────────────────────────────────────────────
  _uiLocked = true;
  console.log('🔒 [FilterSync] Step 2 — UI updates locked');

  // Give the offline snapshot time to render before going online
  await new Promise(resolve => setTimeout(resolve, 800));

  try {
    // ── STEP 3a: Determine city store IDs ────────────────────────────────────
    const allStores = await offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []);
    // COMPANY SCOPE (owner request Dec 15 2026): with a company picked in the
    // sidebar/mobile-header menu, the slice narrows to that company's stores, so
    // the dashboard, map and stop cards never carry another company's work.
    // _companyStoreIds was resolved at the top of this cycle.
    const cityStoreIds = (allStores || [])
      .filter(s => (!selectedCityId || s?.city_id === selectedCityId) &&
        (!_companyStoreIds || _companyStoreIds.has(String(s?.id))))
      .map(s => s?.id)
      .filter(Boolean);

    // ── STEP 3a2: IDB-FIRST GATE (owner report Nov 6 2026) ──────────────────
    // "There is still something... reading massive amounts of data from the
    // online entities whenever I change dates." Step 3b pulled up to 1500
    // delivery rows plus every referenced patient on EVERY date change, even
    // when the offline DB already held that exact date from a sync seconds
    // earlier (Dashboard fires this more than once per selection). When the
    // date+city slice was synced inside the TTL, the offline rows ARE the
    // answer and the whole online pass is skipped.
    const FILTER_SYNC_STAMP_TTL = 3 * 60 * 1000;
    const _idbForDate = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
    let _stampMap = {};
    try { _stampMap = JSON.parse(localStorage.getItem('rxdeliver_filtersync_stamps') || '{}') || {}; } catch (_) { _stampMap = {}; }
    // The company is part of the key: switching company must never be served by a
    // slice cached under the previous (wider) scope.
    const _stampKey = `${selectedDateStr}|${selectedCityId || 'all'}|${_companyScopeKey}`;
    // PARTIAL-SLICE FIX (owner report Dec 13 2026): "when changing dates on the
    // dashboard only a few stops are loaded for the selected driver + date then a
    // few sec later the remaining stops are finally loaded". The gate used to trust
    // ANY non-empty offline slice stamped inside the TTL, so a date whose offline
    // copy held only a handful of rows (a rate-limited or partial earlier fetch, or
    // rows pruned since) skipped the server pass entirely and those few rows became
    // the whole route until some later refresh. The stamp now records HOW MANY rows
    // the last successful server fetch delivered, and the slice is only trusted when
    // the offline copy still holds at least that many. A legacy bare-timestamp stamp
    // has no count, so it is never trusted once (one server pass rewrites it).
    const _readStamp = (key) => {
      const raw = _stampMap[key];
      if (raw && typeof raw === 'object') {
        const count = Number(raw.count);
        return { at: Number(raw.at) || 0, count: Number.isFinite(count) ? count : null, complete: raw.complete === true };
      }
      return { at: Number(raw) || 0, count: null, complete: false };
    };
    const _stamp = _readStamp(_stampKey);
    // ONLY A STAMP WRITTEN FROM A COMPLETE SERVER READ MAY BE TRUSTED (owner
    // report Dec 30 2026). A stamp recorded from a short or partial pass made a
    // thin offline date look authoritative, so the server was skipped on every
    // visit and the missing stops never came back — his device log showed a
    // CalendarFlags heal writing 588 rows across 18 dates that the per-date
    // syncs had left out. `complete: true` is written only by this build; any
    // older stamp is untrusted once so that date gets one full server pass.
    const _idbSliceFresh = _stamp.count != null && _stamp.count > 0 && _stamp.complete === true
      && Date.now() - _stamp.at < FILTER_SYNC_STAMP_TTL
      && Array.isArray(_idbForDate) && _idbForDate.length >= _stamp.count;
    const _recordStamp = (count) => {
      try {
        _stampMap[_stampKey] = { at: Date.now(), count: Number.isFinite(Number(count)) ? Number(count) : 0, complete: true };
        localStorage.setItem('rxdeliver_filtersync_stamps', JSON.stringify(_stampMap));
      } catch (_) { /* non-critical */ }
    };

    // ── STEP 3b: Fetch deliveries for selected date + city ────────────────────
    console.log(`🔄 [FilterSync] Step 3b — fetch deliveries for ${selectedDateStr}`);
    let freshDeliveries = [];
    // Markers are only pruned in Step 3d when a fetch covering them positively
    // confirmed their absence. A failed marker fetch (429 / network) must never
    // be read as "markers gone from server" — that purged live markers from IDB
    // and stripped them from the UI until the next app refresh.
    let _markersConfirmed = false; // only a COMPLETE marker read proves absence
    // PAGED + COMPLETENESS (owner report Dec 30 2026). One filter call is one
    // page: a busy date overflowed it, the short list was then treated as the
    // whole date and its missing ids were purged out of IndexedDB, so those
    // stops never came back. A failed read looked like an empty date and purged
    // everything. Nothing may be deleted unless this read is COMPLETE.
    let _deliveriesConfirmed = false;
    let _sliceFromIdb = false;
    if (_idbSliceFresh) {
      _sliceFromIdb = true;
      _markersConfirmed = false; // no positive server confirmation -> never purge
      // Served rows are scoped like a server fetch would be: the city/company
      // store set, plus cycling markers (which carry no store_id).
      const _scopeSet = new Set(cityStoreIds);
      freshDeliveries = _scopeSet.size > 0 || _companyScopeKey !== 'all'
        ? filterDeliveriesByCompanyScope(_idbForDate, _scopeSet, getEffectiveCompanyIds())
        : _idbForDate;
      console.log(`⚡ [FilterSync] Step 3b skipped — offline DB holds ${_idbForDate.length}/${_stamp.count} rows for ${_stampKey} (synced ${Math.round((Date.now() - _stamp.at) / 1000)}s ago)`);
    } else if (cityStoreIds.length > 0) {
      // Fetch city-scoped deliveries AND cycling markers (no store_id) in parallel,
      // both paged to the last page so a busy date is never truncated.
      const [cityRes, markerRes] = await Promise.all([
        fetchDeliveriesPaged(
          (f, limit, skip) => queueEntityRequest(() => Delivery.filter(f, '-updated_date', limit, skip), 'Delivery.filterChangeSync.city'),
          { delivery_date: selectedDateStr, store_id: { $in: cityStoreIds } }
        ),
        fetchDeliveriesPaged(
          (f, limit, skip) => queueEntityRequest(() => Delivery.filter(f, '-updated_date', limit, skip), 'Delivery.filterChangeSync.cycling'),
          { delivery_date: selectedDateStr, is_cycling_marker: true },
          { pageSize: 500 }
        ),
      ]);
      _deliveriesConfirmed = cityRes.complete;
      _markersConfirmed = markerRes.complete;
      if (markerRes.complete) {
        const merged = new Map();
        [...(cityRes.rows || []), ...(markerRes.rows || [])].forEach(d => { if (d?.id) merged.set(d.id, d); });
        freshDeliveries = Array.from(merged.values());
      } else {
        console.warn('⚠️ [FilterSync] cycling marker fetch incomplete — keeping existing markers (purge skipped for markers)');
        freshDeliveries = cityRes.rows || [];
      }
      if (cityRes.failed) console.warn(`⚠️ [FilterSync] delivery fetch FAILED for ${selectedDateStr} — nothing will be purged`);
      else if (cityRes.capped) console.warn(`⚠️ [FilterSync] delivery fetch hit the page cap for ${selectedDateStr} — nothing will be purged`);
    } else {
      const allRes = await fetchDeliveriesPaged(
        (f, limit, skip) => queueEntityRequest(() => Delivery.filter(f, '-updated_date', limit, skip), 'Delivery.filterChangeSync.all'),
        { delivery_date: selectedDateStr }
      );
      freshDeliveries = allRes.rows || [];
      // An unscoped date read includes markers, so a complete one confirms them too.
      _deliveriesConfirmed = allRes.complete;
      _markersConfirmed = allRes.complete;
    }

    // The stamp records HOW MANY rows the server holds for this date, and it may
    // only be written from a complete read — a short read stamped as the truth
    // made the offline-slice gate trust a thin date for ever.
    if (!_sliceFromIdb && _deliveriesConfirmed) _recordStamp((freshDeliveries || []).length);

    // ── STEP 3c: Sync ONLY patients referenced by this date's deliveries ──────
    // Fast path — only what's needed for the current view
    const _allPatientIds = Array.from(new Set((freshDeliveries || []).filter(d => d?.patient_id).map(d => d.patient_id)));
    // MISSING-ONLY: patients already in the offline DB are not re-fetched on a
    // date change (they are refreshed by the periodic sync). This used to pull
    // every referenced patient in 50-id chunks on every date switch.
    const _idbPatientIds = new Set();
    if (_allPatientIds.length > 0) {
      const _idbPatients = await offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []);
      (_idbPatients || []).forEach((pt) => { if (pt?.id) _idbPatientIds.add(pt.id); });
    }
    const patientIds = _sliceFromIdb ? [] : _allPatientIds.filter((id) => !_idbPatientIds.has(id));
    if (_allPatientIds.length > 0 && patientIds.length === 0) {
      console.log(`⚡ [FilterSync] Step 3c skipped — all ${_allPatientIds.length} referenced patients are already offline`);
    }
    if (patientIds.length > 0) {
      console.log(`🔄 [FilterSync] Step 3c — syncing ${patientIds.length} of ${_allPatientIds.length} patients (rest offline)`);
      const { freshPatients = [] } = await syncPatientsByIds(patientIds).catch(() => ({ freshPatients: [] }));
      if (freshPatients.length > 0) {
        await offlineDB.bulkSave(offlineDB.STORES.PATIENTS, freshPatients).catch(() => {});
        invalidateEntityCache('Patient');
      }
    }

    // ── STEP 3d: Merge fresh deliveries into offline DB for this date ─────────
    // CRITICAL: Do NOT purge existing records first — only delete IDs that are confirmed
    // gone from the server (present locally but absent from fresh fetch for same city).
    // Purging-then-replacing causes deliveries from other drivers / stores to vanish
    // if the fresh fetch is incomplete or RLS-scoped.
    console.log('🔄 [FilterSync] Step 3d — merge deliveries (no purge)');
    const offlineForDate = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
    // Only purge records that belong to city stores AND are absent from the fresh server response
    const freshIds = new Set((freshDeliveries || []).map(d => d?.id).filter(Boolean));
    const staleIds = (offlineForDate || [])
      .filter(d => {
        if (!d?.id) return false;
        if (freshIds.has(d.id)) return false; // still present on server — keep
        if (selectedCityId && cityStoreIds.length > 0 && !cityStoreIds.includes(d?.store_id) && !d?.is_cycling_marker) return false; // different city — keep
        if (d?.is_cycling_marker && !_markersConfirmed) return false; // marker fetch incomplete — absence NOT confirmed, keep
        if (!_deliveriesConfirmed) return false; // short or failed read — absence NOT confirmed, keep
        return true; // city-scoped AND gone from server — safe to purge
      })
      .map(d => d?.id).filter(Boolean);
    if (staleIds.length > 0) {
      await Promise.all(staleIds.map(id => offlineDB.deleteRecord(offlineDB.STORES.DELIVERIES, id).catch(() => {})));
    }
    // CRITICAL: Filter out locally-deleted delivery IDs before saving to IDB.
    // If the server still returns a just-deleted delivery (propagation lag or another
    // device re-created it via pending mutations), bulkSave would resurrect it in IDB,
    // and the subsequent IDB read in Step 4 would merge it back into React state via
    // updateDeliveriesLocally — bypassing the getDeletedDeliveryIds() filter that
    // handleDeliveriesUpdated applies. This is the ghost-pickup resurrection path.
    let _deliveriesToSave = freshDeliveries;
    try {
      const _storedDeleted = JSON.parse(sessionStorage.getItem('__deletedDeliveryIds') || '[]');
      if (_storedDeleted.length > 0) {
        const _deletedSet = new Set(_storedDeleted);
        _deliveriesToSave = freshDeliveries.filter(d => d?.id && !_deletedSet.has(d.id));
        if (_deliveriesToSave.length < freshDeliveries.length) {
          console.log(`👻 [FilterSync] Filtered ${freshDeliveries.length - _deliveriesToSave.length} deleted deliveries from fresh server data before IDB save`);
        }
      }
    } catch (_) { /* non-critical */ }

    if (_deliveriesToSave.length > 0) {
      // WRITE VERIFICATION (owner report Dec 13 2026): "there's always been the
      // same two or three stops that load from the idb and then the rest would
      // load from the online database but not refresh it into the idb. So every
      // time I go back to view that date it's still only loads the ones from the
      // idb and then repulses again from the online database doing a double load."
      // The save result was discarded, so a failed or short write left the date
      // permanently thin and no later visit could heal it. The rows that did not
      // land are now read back and retried once, and a still-failing write is
      // reported instead of vanishing.
      const _saveRes = await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _deliveriesToSave).catch(() => ({ success: false }));
      if (_saveRes && _saveRes.success === false) {
        try {
          const _reread = await offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []);
          const _have = new Set((_reread || []).map(d => d?.id).filter(Boolean));
          const _missing = _deliveriesToSave.filter(d => d?.id && !_have.has(d.id));
          if (_missing.length > 0) {
            const _retry = await offlineDB.bulkSave(offlineDB.STORES.DELIVERIES, _missing).catch(() => null);
            console.warn(`[FilterSync] IDB write short for ${selectedDateStr}: ${_missing.length} of ${_deliveriesToSave.length} row(s) missing after the first pass — retried: ${_retry?.success ? 'recovered' : 'STILL FAILING'} (${_saveRes?.error || 'unknown'})`);
          }
        } catch (_) { /* verification is best-effort */ }
      }
    }
    invalidateEntityCache('Delivery');

    // ── STEP 4: Unlock UI and push fresh data immediately ─────────────────────
    // CRITICAL: Read ALL deliveries for the selected date from offline DB — not just
    // freshDeliveries (which is city-scoped). Other drivers/stores are already in
    // offline DB from prior syncs and must not disappear from Layout state.
    const [allDeliveriesForDate, allPatients, allAppUsers, allStoresFinal, allCitiesFinal] = await Promise.all([
      offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.CITIES).catch(() => []),
    ]);

    _uiLocked = false;
    console.log('🔓 [FilterSync] Step 4 — UI unlocked, applying fresh data');

    // CRITICAL: Update the cache snapshot so Dashboard's getCacheValidation check
    // (which gates performPrioritySyncBeforeRefresh) sees fresh data and SKIPS the
    // redundant priority sync. Without this, FilterSync syncs the deliveries but
    // doesn't stamp the cache, so Dashboard immediately fires PrioritySyncBeforeRefresh
    // for the same date — a duplicate sync cycle that causes 429s.
    try {
      await offlineDB.updateCacheSnapshot('Delivery', allDeliveriesForDate || [], {
        scopeKey: `date:${selectedDateStr}`,
        syncType: 'filter_change',
      });
    } catch (_) { /* non-critical — Dashboard will just run its own sync */ }

    applyFresh({
      deliveries: _scopeDeliveryRows(allDeliveriesForDate),
      patients: allPatients,
      appUsers: allAppUsers,
      stores: _scopeStoreRows(allStoresFinal),
      cities: allCitiesFinal,
    });

    // Notify any purged IDs (already correctly computed as city-scoped stale IDs above)
    if (staleIds.length > 0) {
      window.dispatchEvent(new CustomEvent('offlineDeliveriesDeleted', { detail: { deletedIds: staleIds } }));
    }

    // DISABLED: Background full patient sync removed to prevent 429 rate limits
    // Priority sync (step 3c) already loads patients needed for the current date/city view

  } catch (err) {
    console.warn('⚠️ [FilterSync] Sync failed — unlocking UI with offline data', err.message);
    _uiLocked = false;
    const [offlineDeliveries, offlinePatients, offlineAppUsers, offlineStores, offlineCities] = await Promise.all([
      offlineDB.getByDate(offlineDB.STORES.DELIVERIES, selectedDateStr).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.PATIENTS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.APP_USERS).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.STORES).catch(() => []),
      offlineDB.getAll(offlineDB.STORES.CITIES).catch(() => []),
    ]);
    applyFresh({
      deliveries: _scopeDeliveryRows(offlineDeliveries),
      patients: offlinePatients,
      appUsers: offlineAppUsers,
      stores: _scopeStoreRows(offlineStores),
      cities: offlineCities,
    });
  }
  _resetGuard();
};