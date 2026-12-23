import { getLastDeliveryDate } from '@/components/utils/patientHistoryUtils';
import { readAppUserFix, haversineKm } from '@/components/utils/defaultStoreResolver';
import {
  projectionVisibleInCycle,
  missedRotations,
  MISSED_ROTATION_LIMIT,
  readRestoredProjectionIds,
  readRetiredProjectionIds,
} from '@/components/utils/projectionCycleRule';
import { aiCandidate, decideAiProjection, modelEntry } from '@/components/utils/aiProjectionModel';

// Owner-set projection lists (restored / retired patients) are read once per
// 5 seconds instead of once per patient — this runs over thousands of rows.
let _projFlagsCache = { at: 0, restored: new Set(), retired: new Set() };
const getProjectionFlags = () => {
  if (Date.now() - _projFlagsCache.at > 5000) {
    _projFlagsCache = { at: Date.now(), restored: readRestoredProjectionIds(), retired: readRetiredProjectionIds() };
  }
  return _projFlagsCache;
};
export const invalidateProjectionFlagsCache = () => { _projFlagsCache = { at: 0, restored: new Set(), retired: new Set() }; };
const RECENT_DELIVERY_LOOKBACK_DAYS = 5; // Check past 5 days for recent deliveries

const userHasRole = (user, role) => {
  if (!user || !role) return false;
  if (Array.isArray(user.app_roles)) return user.app_roles.includes(role);
  if (user.app_role === role) return true;
  return false;
};

const diffDays = (leftDate, rightDate) => {
  return Math.floor((leftDate - rightDate) / (1000 * 60 * 60 * 24));
};

export function getLocalDeliveryPredictions({ currentUser, stores, patients, allDeliveries, selectedDate, scheduledDriverMap, excludeDeliveryIds = null, nearestStoreId = null, projectionEngine = 'heuristic', aiProjectionModel = null }) {
  if (!currentUser || !selectedDate) return [];
  // AI PROJECTION ENGINE (owner request Dec 22 2026): when the owner has flipped the
  // Refresh Projections button over to the model, the due decision comes from
  // aiProjectionModel instead of the hard-coded flag thresholds below. The flag is
  // still the prior and the candidate test still needs a cadence, so an empty or
  // missing model simply falls back to the hard-coded manager.
  const useAi = projectionEngine === 'ai' && !!aiProjectionModel?.patients;
  const aiEntryFor = (patient) => (useAi ? modelEntry(aiProjectionModel, patient?.id) : null);

  const dateObj = new Date(`${selectedDate}T00:00:00`);
  const dayOfWeek = dateObj.getDay();
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const selectedDayName = dayNames[dayOfWeek];

  let storeIdsToPredict = [];

  if (userHasRole(currentUser, 'admin')) {
    // Admins see ALL stores — projections cover every driver/store for the selected date/city.
    // The form's driver filter will narrow down from there.
    storeIdsToPredict = (stores || []).map((store) => store.id);
  } else if (userHasRole(currentUser, 'dispatcher')) {
    storeIdsToPredict = currentUser.store_ids || [];
  } else if (userHasRole(currentUser, 'driver')) {
    // Drivers see stores where they are the scheduled driver for this date.
    // Priority: scheduledDriverMap (override + fallback already resolved) → static store slot fields.
    const isSaturday = dayOfWeek === 6;
    const isSunday = dayOfWeek === 0;
    const prefix = isSunday ? 'sunday' : isSaturday ? 'saturday' : 'weekday';

    // 1. scheduledDriverMap: storeId -> resolvedDriverId (override-first, already computed in DeliveryForm)
    if (scheduledDriverMap && Object.keys(scheduledDriverMap).length > 0) {
      storeIdsToPredict = Object.entries(scheduledDriverMap)
        .filter(([, driverId]) => driverId === currentUser.id)
        .map(([storeId]) => storeId);
    }

    // 2. Fall back to static store slot fields if map is empty or didn't match
    if (storeIdsToPredict.length === 0) {
      storeIdsToPredict = (stores || []).filter((store) => {
        return store[`${prefix}_am_driver_id`] === currentUser.id ||
          store[`${prefix}_pm_driver_id`] === currentUser.id;
      }).map((store) => store.id);
    }

    // 3. Last resort: driver's assigned store_ids
    if (storeIdsToPredict.length === 0) {
      storeIdsToPredict = currentUser.store_ids || [];
    }
  }

  if (storeIdsToPredict.length === 0 && !userHasRole(currentUser, 'admin')) return [];

  // OWNER REPORT (Nov 3 2026): a projection patient added to the staged list and
  // then DELETED did not come back in the projections until the form was closed
  // and reopened, because the deleted delivery was still present in the
  // allDeliveries prop the form was given. The form registers every delivery id
  // it deleted, and those rows are ignored here exactly as if they were gone.
  const _excludedIds = excludeDeliveryIds instanceof Set
    ? excludeDeliveryIds
    : new Set(Array.isArray(excludeDeliveryIds) ? excludeDeliveryIds : []);
  const liveDeliveries = _excludedIds.size > 0
    ? (allDeliveries || []).filter((delivery) => !delivery || !_excludedIds.has(delivery.id))
    : (allDeliveries || []);

  const existingPatientIds = new Set(
    (liveDeliveries || [])
      .filter((delivery) => delivery && delivery.delivery_date === selectedDate && storeIdsToPredict.includes(delivery.store_id) && delivery.patient_id)
      .map((delivery) => delivery.patient_id)
  );

  const recentlyDeliveredPatientIds = new Set(
    (liveDeliveries || [])
      .filter((delivery) => {
        if (!delivery || !delivery.patient_id || !storeIdsToPredict.includes(delivery.store_id)) return false;
        if (delivery.status !== 'completed') return false;
        if (!delivery.delivery_date) return false;
        const deliveredDate = new Date(`${delivery.delivery_date}T00:00:00`);
        const daysAgo = diffDays(dateObj, deliveredDate);
        // Check if delivery was within past 5 days (0-5 days ago)
        return daysAgo >= 0 && daysAgo <= RECENT_DELIVERY_LOOKBACK_DAYS;
      })
      .map((delivery) => delivery.patient_id)
  );

  // Find most recent completed delivery date per patient from allDeliveries
  const lastDeliveryDateFromRecords = new Map();
  (liveDeliveries || [])
    .filter((delivery) => delivery && delivery.patient_id && delivery.delivery_date && delivery.status === 'completed')
    .forEach((delivery) => {
      const deliveredDate = new Date(`${delivery.delivery_date}T00:00:00`);
      const existingDate = lastDeliveryDateFromRecords.get(delivery.patient_id);
      if (!existingDate || deliveredDate > existingDate) {
        lastDeliveryDateFromRecords.set(delivery.patient_id, deliveredDate);
      }
    });

  // OWNER REQUEST (Dec 14 2026): the projections list is ordered by how close the
  // active user is to each patient's store, nearest store first, so a driver or an
  // administrator working one store sees that store's projections at the top instead
  // of an arbitrary patient order. Distance comes from the AppUser's last uploaded
  // GPS fix (readAppUserFix applies the 30 minute window and the bare-UTC timestamp
  // parse). With no usable fix the form's resolved nearest store still leads and the
  // rest keep their existing order, so nothing reorders on a cold or offline boot.
  const _storeDistance = (() => {
    // A parked phone stops getting fresh watchPosition fixes, so a stale-but-real
    // fix up to six hours old still ranks the stores sensibly for this list.
    const fix = readAppUserFix(currentUser) || readAppUserFix(currentUser, 6 * 60 * 60 * 1000);
    const map = new Map();
    (stores || []).forEach((store) => {
      if (!store || !store.id) return;
      const km = fix ? haversineKm(fix.lat, fix.lng, store.latitude, store.longitude) : null;
      map.set(store.id, Number.isFinite(km) ? km : Infinity);
    });
    return map;
  })();
  const _storeRank = (storeId) => {
    if (nearestStoreId && String(storeId) === String(nearestStoreId)) return -1;
    const km = _storeDistance.get(storeId);
    return Number.isFinite(km) ? km : Infinity;
  };

  const _isFlaggedPatient = (patient) => Boolean(
    patient.recurring ||
    patient.recurring_daily ||
    patient.recurring_weekly_mon || patient.recurring_weekly_tue || patient.recurring_weekly_wed ||
    patient.recurring_weekly_thu || patient.recurring_weekly_fri || patient.recurring_weekly_sat || patient.recurring_weekly_sun ||
    patient.recurring_biweekly || patient.recurring_weekly_x4 || patient.recurring_monthly || patient.recurring_bimonthly
  );

  const _rows = (patients || []).filter((patient) => {
    if (!patient || patient.status !== 'active') return false;
    if (!storeIdsToPredict.includes(patient.store_id)) return false;
    if (existingPatientIds.has(patient.id)) return false;
    // OWNER DIRECTION (Dec 22 2026): patients "supposed to have recurring patterns"
    // that dispatchers and drivers never marked still belong in the list, which is
    // exactly what Admin Utilities' pattern scan surfaces — the model reads the same
    // delivery history, so it can admit them here too.
    if (useAi) return aiCandidate(patient, aiEntryFor(patient));
    return _isFlaggedPatient(patient) || patient.recurring ||
      patient.recurring_daily ||
      patient.recurring_weekly_mon || patient.recurring_weekly_tue || patient.recurring_weekly_wed ||
      patient.recurring_weekly_thu || patient.recurring_weekly_fri || patient.recurring_weekly_sat || patient.recurring_weekly_sun ||
      patient.recurring_biweekly || patient.recurring_weekly_x4 || patient.recurring_monthly || patient.recurring_bimonthly;
  }).map((patient) => {
    const hasDaySelected = patient[`recurring_weekly_${selectedDayName}`];
    const lastDateStr = getLastDeliveryDate(patient); const lastDate = lastDateStr ? new Date(lastDateStr + 'T00:00:00') : null;
    const daysSinceLast = lastDate ? diffDays(dateObj, lastDate) : null;

    let shouldDeliver = false;
    let frequency = null;
    let _aiRow = null;

    if (useAi) {
      const decision = decideAiProjection({
        patient,
        entry: aiEntryFor(patient),
        lastDateStr,
        selectedDate,
      });
      if (decision?.due) {
        shouldDeliver = true;
        frequency = decision.frequency;
        _aiRow = decision;
      }
    } else if (patient.recurring_daily) {
      shouldDeliver = true;
      frequency = 'Daily';
    } else if (hasDaySelected && !patient.recurring_biweekly && !patient.recurring_weekly_x4) {
      shouldDeliver = true;
      frequency = 'Weekly';
    } else if (patient.recurring_biweekly && hasDaySelected) {
      // Bi-weekly: due 12+ days after the last delivery. The old 12-16 upper
      // bound (Oct 19 2026 owner report) made an OVERDUE bi-weekly patient
      // (e.g. 20 days) vanish from projections FOREVER while the Patient DB
      // page kept ranking them due — once the window closed it never reopened.
      // Overdue = still due: the dispatcher sees it and decides.
      const biweeklyOk = !lastDate || (daysSinceLast !== null && daysSinceLast >= 12);
      if (biweeklyOk) {
        shouldDeliver = true;
        frequency = 'Bi-Weekly';
      }
    } else if (patient.recurring_weekly_x4) {
      // Every 4 weeks (28 days): due 25+ days after the last delivery
      // (upper bound removed — overdue patients stay visible, see bi-weekly).
      const x4Ok = !lastDate || (daysSinceLast !== null && daysSinceLast >= 25);
      if (x4Ok) {
        shouldDeliver = true;
        frequency = 'x4 Weeks';
      }
    } else if (patient.recurring_monthly) {
      // Monthly (~30 days): due 27+ days after the last delivery
      // (upper bound removed — overdue patients stay visible, see bi-weekly).
      const monthlyOk = !lastDate || (daysSinceLast !== null && daysSinceLast >= 27);
      if (monthlyOk) {
        shouldDeliver = true;
        frequency = 'Monthly';
      }
    } else if (patient.recurring_bimonthly) {
      // Bi-monthly (~60 days): due 57+ days after the last delivery
      // (upper bound removed — overdue patients stay visible, see bi-weekly).
      const bimonthlyOk = !lastDate || (daysSinceLast !== null && daysSinceLast >= 57);
      if (bimonthlyOk) {
        shouldDeliver = true;
        frequency = 'Bi-Monthly';
      }
    } else if (patient.recurring && !lastDate) {
      shouldDeliver = true;
      frequency = 'Recurring';
    }

    // OWNER DIRECTIVE (Oct 19 2026 — "Care Pro's Cal Tr" case): a recent
    // delivery must NOT hide a patient whose due-ness comes from a DAY FLAG
    // (daily / weekly weekday). That patient is weekly-Monday and was
    // delivered Friday as an extra run — the blanket 5-day recency rule then
    // dropped them from Monday's projections while the Patient DB page (no
    // recency rule) correctly ranked them due. Day flags are absolute: the
    // dispatcher decides whether the scheduled run still happens. Windowed
    // patterns (bi-weekly/x4/monthly/bi-monthly) KEEP the suppression —
    // their daysSince window already encodes recency.
    const _isDayFlagDue = frequency === 'Daily' || frequency === 'Weekly';
    if (shouldDeliver && !_isDayFlagDue && recentlyDeliveredPatientIds.has(patient.id)) shouldDeliver = false;
    if (shouldDeliver && lastDate && lastDate > dateObj) shouldDeliver = false;

    // ── OWNER RULE (Nov 3 2026): OVERDUE PROJECTIONS GO WEEKLY ──────────────
    // A projection more than 2 days past due drops out of the list and returns
    // only inside its cycle window — the cycle weekday plus the 2 days after it
    // (Thu/Fri/Sat for a Thursday cycle) — then hides again and repeats weekly
    // until it is delivered. Owner example: Anne Kit Seto (Hamptons, Weekly x4,
    // 5 days late on a Thursday cycle) is hidden Tue Nov 3, listed Nov 5-7,
    // hidden Nov 8-11, listed again Nov 12-14.
    // ── OWNER RULE (Nov 6 2026): 2 ROTATIONS WITH NO DELIVERY ───────────────
    // "If a patient has not had a delivery on their projected date for at least
    // 2 rotations, then we will either remove the recurrence from the patient or
    // we will ignore the recurrence in the projection list."
    // Soft ignore: the row is flagged instead of dropped, so the panel can list
    // it in its own collapsed group with Restore / Retire. A restored patient
    // (dispatcher override) or a retired one (recurrence removed) is handled
    // here — retired never comes back, restored always shows normally.
    const _missed = shouldDeliver ? missedRotations({ daysSinceLast, frequency }) : 0;
    const _flags = shouldDeliver ? getProjectionFlags() : null;
    if (shouldDeliver && _flags && _flags.retired.has(String(patient.id))) return null;
    const _suppressed = Boolean(
      shouldDeliver
      && _missed >= MISSED_ROTATION_LIMIT
      && !(_flags && _flags.restored.has(String(patient.id)))
    );

    // The cycle-window rule (Nov 3 2026) hides overdue rows for most of the week.
    // A suppressed row is listed in its own section instead, so it skips this.
    if (shouldDeliver && !_suppressed && !projectionVisibleInCycle({
      daysSinceLast,
      frequency,
      patient,
      lastDate,
      todayDow: dayOfWeek,
    })) {
      return null;
    }

    if (!shouldDeliver) return null;

    return {
      patient_id: patient.id,
      patient_name: patient.full_name,
      store_id: patient.store_id,
      reason: `${frequency} delivery`,
      frequency,
      last_delivery_date: getLastDeliveryDate(patient) || null,
      cod_total_amount_required: 0,
      prescription_number: '',
      extra_time: 0,
      // Nov 6 2026 — shown in the "No delivery in 2 rotations" group when true.
      suppressed: _suppressed,
      missed_rotations: _missed,
      days_since_last: daysSinceLast,
      // AI engine extras (null/false under the hard-coded manager).
      projection_engine: useAi ? 'ai' : 'heuristic',
      learned: _aiRow?.learned === true,
      expected_next_date: _aiRow?.expectedNext || null,
      cadence_days: _aiRow?.cadence?.interval ?? null,
      cadence_confidence: _aiRow?.cadence?.confidence ?? null
    };
  }).filter(Boolean);

  return _rows
    .map((row, index) => ({ row, index, rank: _storeRank(row?.store_id) }))
    .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
    .map((entry) => entry.row);
}