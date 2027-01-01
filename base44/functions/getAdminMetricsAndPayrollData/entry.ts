// Redeployed on 2026-03-28
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.23';

const isNotFoundError = (error) => error?.status === 404 || error?.response?.status === 404 || String(error?.message || '').toLowerCase().includes('not found');

const CACHE_VERSION = '11';
// Bumped with CACHE_VERSION for the inter-store split (Dec 10 2026): the summary
// row's version is what forces a rebuild, and the chunks are keyed by city/year/
// month rather than by CACHE_VERSION, so without this a fresh-looking summary
// would keep serving pre-split chunks that have no interstore counters.
// Bumped to 10 for the OVER SIZED counters (owner request Jan 1 2027): the engine
// version gate rebuilds any month still on an older version, so without this every
// stored chunk would keep serving store rows with no oversizedDeliveries /
// oversized_extra_km / oversized_fees and the new metric would read zero forever.
const SUMMARY_VERSION = '10';
// How stale the stored current-month summary may be before any load rebuilds it.
// Opening Admin Metrics or Payroll is the trigger; this floor only stops several
// devices opening together from each paying for the same month rebuild.
const CURRENT_MONTH_SUMMARY_MAX_AGE_MS = 60 * 1000;
const LIVE_SYNC_WINDOW_DAYS = 7;
const statsCache = new Map();
// Months already rebuilt once because their summary was written by an older
// engine. A month with no deliveries is skipped by the backfill, so it can never
// be rewritten; without this guard every request for that year would pay for a
// full-year fetch trying again. One attempt per month per warm instance.
const engineRebuildAttempted = new Set();
const CACHE_DISABLED = false;
// OWNER REPORT (Dec 24 2026): "Admin metrics seems to only be synced to Dec 16
// and it is Dec 24 today. After sitting on the Admin Metrics page for several
// minutes it still did not sync ... and even after the manual sync the new App
// Fees total still has not reached other devices." A THREE HOUR cache on the
// current month meant every device was served the same stale fee pool, so one
// page could say 426.25 while another said 587.25 and neither was current. The
// current month now stays fresh to 3 minutes; the 45s stampede floor below still
// stops a fleet of devices opening payroll together from each paying for a gather.
const CURRENT_MONTH_CACHE_TTL_MS = 3 * 60 * 1000;
// Durable payroll payload summary (PayrollSummary entity, Oct 4 2026).
// The payroll page renders its IDB cache instantly and resyncs quietly — this
// summary makes that quiet resync take seconds instead of ~30s of entity
// gathering, and the completion-driven slicer cycle keeps the current month
// record fresh after every stop finish. Version bump invalidates old records.
const PAYROLL_SUMMARY_VERSION = '1';
const PAYROLL_SUMMARY_REFS_TTL_MS = 60 * 60 * 1000; // refs (pay rates, stores, payrollRecords) rebuild ceiling
const BATCH_LIMIT = 1000;
const APP_USER_BATCH_LIMIT = 1000;
const PAYROLL_BATCH_LIMIT = 1000;
const DELIVERY_PAGE_MONTHS = [1, 2, 3, 4];

const pickFields = (record, fields) => {
  const picked = {};
  fields.forEach((field) => {
    picked[field] = record?.[field];
  });
  return picked;
};

const dedupeById = (records) => {
  const recordMap = new Map();
  (records || []).forEach((record) => {
    if (record?.id) recordMap.set(record.id, record);
  });
  return Array.from(recordMap.values());
};

const getMidpointDate = (startStr, endStr) => {
  const start = new Date(`${startStr}T00:00:00`);
  const end = new Date(`${endStr}T00:00:00`);
  const midpoint = new Date(start.getTime() + Math.floor((end.getTime() - start.getTime()) / 2));
  return midpoint.toISOString().split('T')[0];
};

const getNextDate = (dateStr) => {
  const date = new Date(`${dateStr}T00:00:00`);
  date.setDate(date.getDate() + 1);
  return date.toISOString().split('T')[0];
};

const fetchDateRangeRecords = async (entityApi, dateField, startStr, endStr, sort = '-created_date', extraFilter = {}, limit = BATCH_LIMIT) => {
  const records = await entityApi.filter({
    ...extraFilter,
    [dateField]: { $gte: startStr, $lte: endStr }
  }, sort, limit);

  if (!Array.isArray(records)) return [];
  if (records.length < limit || startStr === endStr) return records;

  const midpoint = getMidpointDate(startStr, endStr);
  if (midpoint <= startStr || midpoint >= endStr) return records;

  const leftRecords = await fetchDateRangeRecords(entityApi, dateField, startStr, midpoint, sort, extraFilter, limit);
  const rightRecords = await fetchDateRangeRecords(entityApi, dateField, getNextDate(midpoint), endStr, sort, extraFilter, limit);
  return dedupeById([...leftRecords, ...rightRecords]);
};

// CHUNKED $IN FILTER (Oct 3 2026): the entity API serializes $in id arrays
// into the request URL. A full payroll year accumulates thousands of unique
// patient ids (~24 chars each) -> the URL blew past the gateway's limit and
// the whole function 500'd with "Request failed with status code 414" (owner
// report: driver payroll page not loading). Fetch in bounded chunks and
// merge — 150 ids/chunk keeps the URL ~4KB.
const fetchByIdChunks = async (entityApi, ids, chunkSize = 150, limit = 5000) => {
  const out = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const rows = await entityApi.filter({ id: { $in: chunk } }, '', limit);
    out.push(...(rows || []));
  }
  return out;
};

const getChunkedMonths = (months, chunkSize = DELIVERY_PAGE_MONTHS.length) => {
  const chunks = [];
  for (let index = 0; index < months.length; index += chunkSize) {
    chunks.push(months.slice(index, index + chunkSize));
  }
  return chunks;
};

const DELIVERY_FIELDS = [
  'id',
  'delivery_date',
  'delivery_id',
  'driver_id',
  'store_id',
  'patient_id',
  'status',
  'after_hours_pickup',
  'paid_km_override',
  'travel_dist',
  'oversized',
  'no_charge',
  'delivery_notes',
  'actual_delivery_time'
];

const isCompletedStatus = (delivery) => delivery?.status === 'completed';
const isFailedStatus = (delivery) => delivery?.status === 'failed';
const isCancelledStatus = (delivery) => delivery?.status === 'cancelled';
const isAfterHoursPickupDelivery = (delivery) => delivery?.after_hours_pickup === true;
const isPatientOrTransferDelivery = (delivery) => !!delivery?.patient_id;
// Returns (owner rule Dec 9 2026): a real patient delivery whose patient name or
// notes carry the return marker. Notes are matched case-insensitively for "(RTN)"
// and for the word "return".
const isReturnDelivery = (delivery) => {
  if (!delivery?.patient_id) return false;
  const notes = String(delivery?.delivery_notes || '').toLowerCase();
  // "(RTN)" or the "[Returned]" tag. A bare "return" is NOT enough: COD notes read
  // "Collected as cash and returned to store" on ordinary deliveries (12 such rows
  // in 2026 for Sherwood Park alone), which would inflate returns.
  if (notes.includes('(rtn)') || notes.includes('[returned]')) return true;
  const name = String(delivery?.patient_name || delivery?._patient_name || '').toLowerCase();
  return name.includes('(rtn)');
};
// ISD/ISP inter-store deliveries: always counted as deliveries, never as pickups
const isInterStoreDelivery = (delivery) => {
  const id = String(delivery?.delivery_id || '').toUpperCase();
  if (id.startsWith('ISD-') || id.startsWith('ISP-')) return true;
  // Prefix alone is not reliable (owner report Nov 17 2026): the transfer flow can
  // rewrite delivery_id to a plain 'DID-...' value. Fall back to the record's own
  // inter-store markers, matching src/components/utils/deliveryTypeUtils.jsx.
  const notes = String(delivery?.delivery_notes || '').toLowerCase();
  if (notes.includes('interstore') || notes.includes('inter-store') || notes.includes('inter store')) return true;
  return !!(delivery?.interstore_dest_id || delivery?._interstore_dest_id || delivery?.interstore_source_id || delivery?._interstore_source_id);
};
const isStandardOrInterStoreDelivery = (delivery) => isPatientOrTransferDelivery(delivery) || isInterStoreDelivery(delivery);
const isRegularPickupDelivery = (delivery) => !isAfterHoursPickupDelivery(delivery) && !isStandardOrInterStoreDelivery(delivery);

// OWNER RULE (Dec 22 2026): "a canceled interstore pickup also counts as a paid
// delivery as though it was completed." Only the PICKUP leg pays — cancelling a
// transfer cancels its paired drop-off too, and paying both would bill two
// deliveries for a trip that never happened.
const isInterStorePickupLeg = (delivery) => {
  if (!isInterStoreDelivery(delivery)) return false;
  const id = String(delivery?.delivery_id || '').toUpperCase();
  if (id.startsWith('ISP-')) return true;
  if (id.startsWith('ISD-')) return false;
  const stopType = String(delivery?._interstore_stop_type || delivery?.interstore_stop_type || '').toLowerCase();
  if (stopType === 'pickup') return true;
  if (stopType === 'dropoff' || stopType === 'drop_off' || stopType === 'drop-off') return false;
  const hasSource = !!(delivery?.interstore_source_id || delivery?._interstore_source_id);
  const hasDest = !!(delivery?.interstore_dest_id || delivery?._interstore_dest_id);
  if (hasSource && !hasDest) return true;
  if (hasDest && !hasSource) return false;
  return /interstore\s*pick\s*-?\s*up|inter-store\s*pick\s*-?\s*up/.test(String(delivery?.delivery_notes || '').toLowerCase());
};

const isDriverPayableDelivery = (delivery) => {
  if (!delivery) return false;
  if (isAfterHoursPickupDelivery(delivery)) {
    return isCompletedStatus(delivery) || isCancelledStatus(delivery);
  }
  if (isStandardOrInterStoreDelivery(delivery)) {
    return isCompletedStatus(delivery) || isFailedStatus(delivery)
      || (isCancelledStatus(delivery) && isInterStorePickupLeg(delivery));
  }
  return false;
};

const isAdminBillableDelivery = (delivery, storePaysFees) => {
  if (!storePaysFees) return false;
  return isDriverPayableDelivery(delivery);
};

const isAdminNonBillableDelivery = (delivery, storePaysFees) => {
  if (storePaysFees) return false;
  return isDriverPayableDelivery(delivery);
};

const isAppFeePayableDelivery = (delivery) => isDriverPayableDelivery(delivery);

const STORE_FIELDS = [
  'id',
  'name',
  'abbreviation',
  'city_id',
  'sort_order',
  'color',
  'status',
  'pays_app_fees',
  'app_fee_history'
];

const DRIVER_FIELDS = [
  'id',
  'user_id',
  'user_name',
  'full_name',
  'app_roles',
  'status',
  'company_id',
  'city_id',
  'city_ids',
  'sort_order',
  'pay_cycle_type',
  'pay_rate_history',
  'pay_rate_per_delivery',
  'extra_km_rate',
  'extra_km_limit',
  'oversized_item_rate',
  'gst_hst_enabled',
  'deductions',
  'ETrans_Email'
];

const PATIENT_FIELDS = ['id', 'full_name', 'distance_from_store', 'address'];
const CITY_FIELDS = ['id', 'name', 'sort_order', 'province_state'];

const getMonthDateRange = (year, month) => {
  const paddedMonth = String(month).padStart(2, '0');
  const start = `${year}-${paddedMonth}-01`;
  const endDate = new Date(Date.UTC(year, month, 0));
  const end = `${year}-${paddedMonth}-${String(endDate.getUTCDate()).padStart(2, '0')}`;
  return { start, end };
};

const getMonthKey = (year, month) => `${year}-${String(month).padStart(2, '0')}`;

const normalizePageMonths = (pageMonths = []) => {
  const uniqueMonths = [...new Set((pageMonths || []).map((month) => Number(month)).filter((month) => month >= 1 && month <= 12))];
  return uniqueMonths.sort((a, b) => a - b);
};

const getPageDateRange = (year, pageMonths = []) => {
  const normalizedMonths = normalizePageMonths(pageMonths);
  if (!normalizedMonths.length) return null;
  const firstRange = getMonthDateRange(year, normalizedMonths[0]);
  const lastRange = getMonthDateRange(year, normalizedMonths[normalizedMonths.length - 1]);
  return { start: firstRange.start, end: lastRange.end, months: normalizedMonths };
};

const toDateOnly = (date) => date.toISOString().split('T')[0];

const getTodayDateString = () => toDateOnly(new Date());

const getLiveWindowStart = () => {
  const date = new Date();
  date.setDate(date.getDate() - (LIVE_SYNC_WINDOW_DAYS - 1));
  return toDateOnly(date);
};

const isCurrentMonth = (year, month) => {
  const now = new Date();
  return now.getFullYear() === year && now.getMonth() + 1 === month;
};

const mergeMetrics = (baseMetrics, incomingMetrics) => {
  if (!baseMetrics) return incomingMetrics;
  if (!incomingMetrics) return baseMetrics;

  const merged = {
  ...baseMetrics,
  monthlyData: Array(12).fill(null).map((_, index) => {
  const billable = (baseMetrics.monthlyData?.[index]?.billable || 0) + (incomingMetrics.monthlyData?.[index]?.billable || 0);
  const nonBillable = (baseMetrics.monthlyData?.[index]?.nonBillable || 0) + (incomingMetrics.monthlyData?.[index]?.nonBillable || 0);
  return {
    month: baseMetrics.monthlyData?.[index]?.month || incomingMetrics.monthlyData?.[index]?.month || MONTH_NAMES[index],
    billable,
    nonBillable,
    total: billable + nonBillable
  };
  }),
    yearTotals: {
      billable: (baseMetrics.yearTotals?.billable || 0) + (incomingMetrics.yearTotals?.billable || 0),
      nonBillable: (baseMetrics.yearTotals?.nonBillable || 0) + (incomingMetrics.yearTotals?.nonBillable || 0),
      activeDrivers: Math.max(baseMetrics.yearTotals?.activeDrivers || 0, incomingMetrics.yearTotals?.activeDrivers || 0)
    },
    storeDataByMonth: {},
    driverDataByMonth: {},
    driverDataByStore: {},
    driverStoreByMonth: {},
    driverStoreDaily: {},
    dailyDriverData: {},
    storeData: [],
    driverData: [],
    dailyDeliveryData: {},
    dailyStoreData: {},
    monthlyStoreData: {},
    monthlyStoreExtraKm: {},
    storeFeeTotals: {
      total_fees_owed: (baseMetrics.storeFeeTotals?.total_fees_owed || 0) + (incomingMetrics.storeFeeTotals?.total_fees_owed || 0),
      app_fee_rate: incomingMetrics.storeFeeTotals?.app_fee_rate || baseMetrics.storeFeeTotals?.app_fee_rate || 0,
      stores_paying_fees: Math.max(baseMetrics.storeFeeTotals?.stores_paying_fees || 0, incomingMetrics.storeFeeTotals?.stores_paying_fees || 0),
      total_stores: Math.max(baseMetrics.storeFeeTotals?.total_stores || 0, incomingMetrics.storeFeeTotals?.total_stores || 0),
      active_stores: Math.max(baseMetrics.storeFeeTotals?.active_stores || 0, incomingMetrics.storeFeeTotals?.active_stores || 0),
      total_billable_while_paying: (baseMetrics.storeFeeTotals?.total_billable_while_paying || 0) + (incomingMetrics.storeFeeTotals?.total_billable_while_paying || 0),
      monthlyFees: Array(12).fill(0).map((_, index) => (baseMetrics.storeFeeTotals?.monthlyFees?.[index] || 0) + (incomingMetrics.storeFeeTotals?.monthlyFees?.[index] || 0)),
      monthlyBillable: Array(12).fill(0).map((_, index) => (baseMetrics.storeFeeTotals?.monthlyBillable?.[index] || 0) + (incomingMetrics.storeFeeTotals?.monthlyBillable?.[index] || 0))
    },
    entityCounts: incomingMetrics.entityCounts || baseMetrics.entityCounts || {}
  };

  const mergeArrayByKey = (first = [], second = [], key) => {
    const map = new Map();
    [...first, ...second].forEach((item) => {
      if (!item?.[key]) return;
      const existing = map.get(item[key]);
      if (!existing) {
        map.set(item[key], { ...item });
        return;
      }
      const mergedItem = { ...existing, ...item };
      // OWNER REPORT (Dec 10 2026, Sherwood Park Mall and Lakeland Ridge showing 0
      // ISP/ISD for November): the inter-store split was counted correctly per
      // month, but this merge is what composes the annual storeData and every
      // month served from stored chunks, and it only summed the fields listed
      // here. interstorePickups/interstoreDropoffs were absent, so the spread
      // below let the incoming chunk's value (usually 0) overwrite the base and
      // the counters vanished. Any new counter MUST be added to this list.
      ['completed', 'failed', 'afterHours', 'afterHoursPickups', 'afterHoursDeliveries', 'returned', 'cancelled', 'fees', 'billable', 'nonBillable', 'extra_km', 'interstorePickups', 'interstoreDropoffs', 'total', 'totalCompleted', 'totalFailed',
      // OWNER REQUEST (Jan 1 2027): the Admin Metrics OVER SIZED view counts these
      // three per store and month, so they must be summed by the same merge that
      // composes the annual storeData and every stored month chunk.
      'oversizedDeliveries', 'oversized_extra_km', 'oversized_fees'].forEach((field) => {
        if (existing[field] != null || item[field] != null) {
          mergedItem[field] = (existing[field] || 0) + (item[field] || 0);
        }
      });
      map.set(item[key], mergedItem);
    });
    return Array.from(map.values());
  };

  for (let month = 1; month <= 12; month++) {
    merged.storeDataByMonth[month] = mergeArrayByKey(baseMetrics.storeDataByMonth?.[month], incomingMetrics.storeDataByMonth?.[month], 'storeId');
    merged.driverDataByMonth[month] = mergeArrayByKey(baseMetrics.driverDataByMonth?.[month], incomingMetrics.driverDataByMonth?.[month], 'driverId');
    merged.monthlyStoreData[month] = mergeArrayByKey(baseMetrics.monthlyStoreData?.[month], incomingMetrics.monthlyStoreData?.[month], 'storeId');
    merged.monthlyStoreExtraKm[month] = mergeArrayByKey(baseMetrics.monthlyStoreExtraKm?.[month], incomingMetrics.monthlyStoreExtraKm?.[month], 'storeId');
    merged.dailyDeliveryData[month] = mergeArrayByKey(baseMetrics.dailyDeliveryData?.[month], incomingMetrics.dailyDeliveryData?.[month], 'day');

    const baseDailyStore = baseMetrics.dailyStoreData?.[month] || {};
    const incomingDailyStore = incomingMetrics.dailyStoreData?.[month] || {};
    const mergedDailyStore = {};
    [...new Set([...Object.keys(baseDailyStore), ...Object.keys(incomingDailyStore)])].forEach((storeId) => {
      mergedDailyStore[storeId] = mergeArrayByKey(baseDailyStore[storeId], incomingDailyStore[storeId], 'day');
    });
    merged.dailyStoreData[month] = mergedDailyStore;

    const baseDailyDriver = baseMetrics.dailyDriverData?.[month] || {};
    const incomingDailyDriver = incomingMetrics.dailyDriverData?.[month] || {};
    const mergedDailyDriver = {};
    [...new Set([...Object.keys(baseDailyDriver), ...Object.keys(incomingDailyDriver)])].forEach((driverId) => {
      mergedDailyDriver[driverId] = mergeArrayByKey(baseDailyDriver[driverId], incomingDailyDriver[driverId], 'day');
    });
    merged.dailyDriverData[month] = mergedDailyDriver;

    // Merge driverStoreByMonth: { [driverId]: { [storeId]: { completed, failed, afterHours } } }
    const baseDriverStore = baseMetrics.driverStoreByMonth?.[month] || {};
    const incomingDriverStore = incomingMetrics.driverStoreByMonth?.[month] || {};
    const mergedDriverStore = {};
    [...new Set([...Object.keys(baseDriverStore), ...Object.keys(incomingDriverStore)])].forEach((driverId) => {
      const baseStores = baseDriverStore[driverId] || {};
      const incomingStores = incomingDriverStore[driverId] || {};
      mergedDriverStore[driverId] = {};
      [...new Set([...Object.keys(baseStores), ...Object.keys(incomingStores)])].forEach((storeId) => {
        const b = baseStores[storeId] || {};
        const inc = incomingStores[storeId] || {};
        mergedDriverStore[driverId][storeId] = {
          storeId, abbreviation: b.abbreviation || inc.abbreviation, name: b.name || inc.name,
          color: b.color || inc.color, sortOrder: b.sortOrder ?? inc.sortOrder,
          completed: (b.completed || 0) + (inc.completed || 0),
          failed: (b.failed || 0) + (inc.failed || 0),
          afterHours: (b.afterHours || 0) + (inc.afterHours || 0)
        };
      });
    });
    merged.driverStoreByMonth[month] = mergedDriverStore;

    const baseDriverStoreDay = baseMetrics.driverStoreDaily?.[month] || {};
    const incomingDriverStoreDay = incomingMetrics.driverStoreDaily?.[month] || {};
    const mergedDriverStoreDay = {};
    [...new Set([...Object.keys(baseDriverStoreDay), ...Object.keys(incomingDriverStoreDay)])].forEach((driverId) => {
      const baseStores = baseDriverStoreDay[driverId] || {};
      const incomingStores = incomingDriverStoreDay[driverId] || {};
      mergedDriverStoreDay[driverId] = {};
      [...new Set([...Object.keys(baseStores), ...Object.keys(incomingStores)])].forEach((storeId) => {
        mergedDriverStoreDay[driverId][storeId] = mergeArrayByKey(baseStores[storeId], incomingStores[storeId], 'day');
      });
    });
    merged.driverStoreDaily[month] = mergedDriverStoreDay;
  }

  merged.storeData = mergeArrayByKey(baseMetrics.storeData, incomingMetrics.storeData, 'storeId');
  merged.driverData = mergeArrayByKey(baseMetrics.driverData, incomingMetrics.driverData, 'driverId');

  return merged;
};

const mergeEnvelopeMetrics = (baseEnvelopeMetrics, incomingEnvelopeMetrics) => {
  if (!baseEnvelopeMetrics) return incomingEnvelopeMetrics;
  if (!incomingEnvelopeMetrics) return baseEnvelopeMetrics;

  const merged = {
    byStoreAndMonth: {},
    yearTotals: {
      envelopeDeliveriesCount: (baseEnvelopeMetrics.yearTotals?.envelopeDeliveriesCount || 0) + (incomingEnvelopeMetrics.yearTotals?.envelopeDeliveriesCount || 0),
      totalEnvelopeValue: (baseEnvelopeMetrics.yearTotals?.totalEnvelopeValue || 0) + (incomingEnvelopeMetrics.yearTotals?.totalEnvelopeValue || 0),
      adjustedDeliveries: (baseEnvelopeMetrics.yearTotals?.adjustedDeliveries || 0) + (incomingEnvelopeMetrics.yearTotals?.adjustedDeliveries || 0),
      actualDeliveries: (baseEnvelopeMetrics.yearTotals?.actualDeliveries || 0) + (incomingEnvelopeMetrics.yearTotals?.actualDeliveries || 0)
    }
  };

  [...new Set([...Object.keys(baseEnvelopeMetrics.byStoreAndMonth || {}), ...Object.keys(incomingEnvelopeMetrics.byStoreAndMonth || {})])].forEach((storeId) => {
    merged.byStoreAndMonth[storeId] = {};
    [...new Set([...Object.keys(baseEnvelopeMetrics.byStoreAndMonth?.[storeId] || {}), ...Object.keys(incomingEnvelopeMetrics.byStoreAndMonth?.[storeId] || {})])].forEach((month) => {
      const baseMonth = baseEnvelopeMetrics.byStoreAndMonth?.[storeId]?.[month] || {};
      const incomingMonth = incomingEnvelopeMetrics.byStoreAndMonth?.[storeId]?.[month] || {};
      merged.byStoreAndMonth[storeId][month] = {
        envelopeDeliveriesCount: (baseMonth.envelopeDeliveriesCount || 0) + (incomingMonth.envelopeDeliveriesCount || 0),
        totalEnvelopeValue: (baseMonth.totalEnvelopeValue || 0) + (incomingMonth.totalEnvelopeValue || 0),
        actualDeliveries: (baseMonth.actualDeliveries || 0) + (incomingMonth.actualDeliveries || 0),
        adjustedDeliveries: (baseMonth.adjustedDeliveries || 0) + (incomingMonth.adjustedDeliveries || 0)
      };
    });
  });

  return merged;
};

const negateDailyMetricEntries = (entries = []) => {
  return (entries || []).map((entry) => ({
    ...entry,
    completed: -(entry?.completed || 0),
    failed: -(entry?.failed || 0),
    afterHours: -(entry?.afterHours || 0),
    returned: -(entry?.returned || 0),
    cancelled: -(entry?.cancelled || 0),
    billable: -(entry?.billable || 0),
    nonBillable: -(entry?.nonBillable || 0),
    extra_km: -(entry?.extra_km || 0),
    total: -(entry?.total || 0),
    totalCompleted: -(entry?.totalCompleted || 0),
    totalFailed: -(entry?.totalFailed || 0)
  }));
};

const subtractWindowFromMonthMetrics = (monthMetrics, windowMetrics, month) => {
  if (!monthMetrics) return monthMetrics;
  if (!windowMetrics) return monthMetrics;

  const negativeDailyStoreData = {};
  Object.entries(windowMetrics.dailyStoreData?.[month] || {}).forEach(([storeId, entries]) => {
    negativeDailyStoreData[storeId] = negateDailyMetricEntries(entries);
  });

  const negativeDailyDriverData = {};
  Object.entries(windowMetrics.dailyDriverData?.[month] || {}).forEach(([driverId, entries]) => {
    negativeDailyDriverData[driverId] = negateDailyMetricEntries(entries);
  });

  const mergedNegative = mergeMetrics(monthMetrics, {
    ...windowMetrics,
    monthlyData: Array(12).fill(null).map((_, index) => {
      const item = windowMetrics.monthlyData?.[index] || { month: MONTH_NAMES[index], billable: 0, nonBillable: 0, total: 0 };
      return {
        month: item.month,
        billable: index === month - 1 ? -(item.billable || 0) : 0,
        nonBillable: index === month - 1 ? -(item.nonBillable || 0) : 0,
        total: index === month - 1 ? -(item.total || 0) : 0
      };
    }),
    yearTotals: {
      billable: -(windowMetrics.yearTotals?.billable || 0),
      nonBillable: -(windowMetrics.yearTotals?.nonBillable || 0),
      activeDrivers: monthMetrics.yearTotals?.activeDrivers || 0
    },
    dailyStoreData: {
      [month]: negativeDailyStoreData
    },
    dailyDriverData: {
      [month]: negativeDailyDriverData
    },
    storeFeeTotals: {
      ...(windowMetrics.storeFeeTotals || {}),
      total_fees_owed: -(windowMetrics.storeFeeTotals?.total_fees_owed || 0),
      total_billable_while_paying: -(windowMetrics.storeFeeTotals?.total_billable_while_paying || 0),
      monthlyFees: Array(12).fill(0).map((_, index) => index === month - 1 ? -(windowMetrics.storeFeeTotals?.monthlyFees?.[index] || 0) : 0),
      monthlyBillable: Array(12).fill(0).map((_, index) => index === month - 1 ? -(windowMetrics.storeFeeTotals?.monthlyBillable?.[index] || 0) : 0)
    }
  });

  return mergedNegative;
};

const buildMonthlyDeliveryCounts = (deliveries = []) => {
  const counts = {
    total_deliveries: deliveries.length,
    completed_or_failed_deliveries: 0,
    after_hours_pickups: 0,
    driver_payable_deliveries: 0,
    billable_deliveries: 0,
    non_billable_deliveries: 0,
    regular_pickups: 0,
    by_store: {},
    by_driver: {}
  };

  deliveries.forEach((delivery) => {
    if (!delivery) return;
    const storePaysFees = false;
    const isDriverPayable = isDriverPayableDelivery(delivery);
    const isBillable = isAdminBillableDelivery(delivery, storePaysFees);
    const isNonBillable = isAdminNonBillableDelivery(delivery, storePaysFees);
    const isRegularPickup = isRegularPickupDelivery(delivery);

    if ((delivery.patient_id || isInterStoreDelivery(delivery)) && (delivery.status === 'completed' || delivery.status === 'failed')) {
      counts.completed_or_failed_deliveries++;
    }
    if (delivery.after_hours_pickup && (delivery.status === 'completed' || delivery.status === 'cancelled')) {
      counts.after_hours_pickups++;
    }
    if (isDriverPayable) counts.driver_payable_deliveries++;
    if (isBillable) counts.billable_deliveries++;
    if (isNonBillable) counts.non_billable_deliveries++;
    if (isRegularPickup) counts.regular_pickups++;
    if (delivery.store_id) {
      counts.by_store[delivery.store_id] = (counts.by_store[delivery.store_id] || 0) + 1;
    }
    if (delivery.driver_id) {
      counts.by_driver[delivery.driver_id] = (counts.by_driver[delivery.driver_id] || 0) + 1;
    }
  });

  return counts;
};

const getNewestUpdatedAt = (records = []) => {
  let newest = null;
  records.forEach((record) => {
    const value = record?.updated_date || record?.created_date;
    if (value && (!newest || value > newest)) newest = value;
  });
  return newest;
};

const countSummaryNeedsRefresh = (summaryRecord, deliveries) => {
  if (!summaryRecord) return true;
  if (summaryRecord.summary_version !== SUMMARY_VERSION) return true;

  const latestUpdatedAt = getNewestUpdatedAt(deliveries);
  const currentCounts = buildMonthlyDeliveryCounts(deliveries);
  const savedCounts = summaryRecord.delivery_counts || {};

  return JSON.stringify(savedCounts) !== JSON.stringify(currentCounts)
    || (summaryRecord.last_source_delivery_updated_at || null) !== (latestUpdatedAt || null);
};

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);

    let user;
    try {
      user = await base44.auth.me();
    } catch (authError) {
      return Response.json({ error: 'Authentication failed: ' + authError.message }, { status: 401 });
    }
    if (!user) return Response.json({ error: 'Forbidden: Authentication required' }, { status: 403 });

    const appUserList = await base44.asServiceRole.entities.AppUser.filter({ user_id: user.id }).catch((error) => {
      if (isNotFoundError(error)) return [];
      throw error;
    });
    const appUser = appUserList[0];
    const appRoles = appUser?.app_roles || [];
    if (user.role !== 'admin' && !appRoles.includes('admin') && !appRoles.includes('driver')) {
      return Response.json({ error: 'Forbidden: Access denied' }, { status: 403 });
    }

    let body = {};
    try {
      const text = await req.text();
      if (text) body = JSON.parse(text);
    } catch (_) {}

    const {
      adminMetricsYear, adminMetricsCityId,
      payrollYear, payrollCityId,
      payrollPageMonths = [],
      payrollPaginationMode = 'full_year',
      forceRefreshCurrentYear = false,
      // OWNER SPEC (Dec 14 2026): "I need there to be a current pay cycle sync
      // just moments after the page loads for any user". The payroll page sends
      // this on every load, quiet sync and manual refresh, so the paged gather
      // below skips the warm-instance payload cache instead of serving a copy
      // built up to 3 hours earlier (that cache is why Robert watched Sharuk's
      // day sit at 26, then 27, then 30 with the refresh button doing nothing).
      payrollForceFresh = false,
      refreshCurrentMonthSummary = false,
      payrollRefreshMonths = []
    } = body;

    const isInvalidCitySelection = (value) => value == null || value === '' || value === 'all';

    if (adminMetricsYear && isInvalidCitySelection(adminMetricsCityId)) {
      return Response.json({ error: 'City selection is required for admin metrics.' }, { status: 400 });
    }

    if (payrollYear && isInvalidCitySelection(payrollCityId)) {
      return Response.json({ error: 'City selection is required for payroll.' }, { status: 400 });
    }

    const normalizedCityId = adminMetricsCityId;

    const isCurrentMonthSelection = (year, month) => {
      const now = new Date();
      return Number(year) === now.getFullYear() && Number(month) === now.getMonth() + 1;
    };

    const summaryRecordIsFresh = (summaryRecord, year, month) => {
      if (!summaryRecord?.calculated_at) return false;
      if (!isCurrentMonthSelection(year, month)) return true;
      const calculatedAt = new Date(summaryRecord.calculated_at).getTime();
      if (Number.isNaN(calculatedAt)) return false;
      return Date.now() - calculatedAt < CURRENT_MONTH_CACHE_TTL_MS;
    };

    // ── NUMERIC SUMMARY MATCHING + DUPLICATE SELF-HEAL (owner report, Oct 29 2026) ─
    // The platform stores numeric schema fields as STRINGS with a float tail
    // ('2026.0', '12.0'), so filter({ year: 2026, month: 12 }) matched NOTHING.
    // upsertPayrollSummaryRecords therefore never found the existing snapshot and
    // created another copy on EVERY write cycle: PayrollSummary had grown to 131
    // records / 50.7MB of identical snapshots (60 sharing one timestamp), and the
    // entity editor died loading them. Rule from here on: filter only on keys that
    // are stored verbatim as strings (city_id, kind), then compare year/month
    // NUMERICALLY in code, and collapse any leftovers to a single newest record.
    const summaryNum = (v) => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    const summaryRecency = (rec) => `${rec?.calculated_at || ''}|${rec?.updated_date || ''}|${rec?.created_date || ''}`;

    const pickNewestSummary = (records) => {
      return (records || []).slice().sort((a, b) => summaryRecency(b).localeCompare(summaryRecency(a)))[0] || null;
    };

    // Keeps the newest match, rewrites it with `payload`, deletes the strays.
    const collapseSummaries = async (entity, matches, write) => {
      const ordered = (matches || []).slice().sort((a, b) => summaryRecency(b).localeCompare(summaryRecency(a)));
      const [keep, ...dupes] = ordered;
      if (keep?.id && write) await write(keep);
      for (const stray of dupes) {
        if (!stray?.id) continue;
        await entity.delete(stray.id).catch(() => null);
      }
      return keep || null;
    };

    const fetchMonthlySummaryRecords = async (year, month, cityId) => {
      const summaryRecords = await base44.asServiceRole.entities.AdminMetricsSummary.filter({ city_id: cityId }, '', 200).catch((error) => {
        if (isNotFoundError(error)) return [];
        throw error;
      });
      const wantYear = summaryNum(year);
      const wantMonth = summaryNum(month);
      return (summaryRecords || []).filter((rec) =>
        summaryNum(rec?.year) === wantYear && summaryNum(rec?.month) === wantMonth
      );
    };

    const fetchMonthlySummaryRecord = async (year, month, cityId) => {
      return pickNewestSummary(await fetchMonthlySummaryRecords(year, month, cityId));
    };

    const fetchYearSummaryRecords = async (year, cityId) => {
      const summaryRecords = await base44.asServiceRole.entities.AdminMetricsSummary.filter({ city_id: cityId }, '', 200).catch((error) => {
        if (isNotFoundError(error)) return [];
        throw error;
      });
      const wantYear = summaryNum(year);
      const deduped = dedupeById((summaryRecords || []).filter((rec) => summaryNum(rec?.year) === wantYear));
      // Heavy blobs live in AdminMetricsChunk now; legacy rows still carry them inline.
      const hydrated = await hydrateSummaries(deduped, cityId);
      await migrateLegacySummaries(deduped, hydrated, cityId);
      return hydrated;
    };

    // ── CHUNKED HEAVY PAYLOADS (owner report Nov 5 2026) ────────────────────────
    // "how can we fix this admin metrics summary real-time payload oversized
    // error that keeps popping up". One city-month lived in ONE row, and
    // admin_metrics carries day-level + driver-level maps plus the whole-year
    // shape, so every write broadcast a payload the realtime transport refused
    // ("Realtime broadcast for AdminMetricsSummary#... was oversize") on every
    // connected device. The two heavy blobs now live in AdminMetricsChunk rows of
    // 8000 chars (the same PART_SIZE the Square snapshot transport already
    // proved), and the summary row keeps only the header, the delivery_counts
    // fingerprint and the timestamps. Readers reassemble the identical object
    // shape, so composeMetricsFromSummaries and every consumer are unchanged.
    const CHUNK_PART_SIZE = 8000;
    const CHUNK_MAX_PARTS = 40;
    const CHUNK_KEYS = ['admin_metrics', 'payroll_metrics'];

    const splitChunkJson = (value) => {
      let json = 'null';
      try { json = JSON.stringify(value ?? null) || 'null'; } catch (_) { json = 'null'; }
      const parts = [];
      for (let i = 0; i < json.length; i += CHUNK_PART_SIZE) parts.push(json.slice(i, i + CHUNK_PART_SIZE));
      if (!parts.length) parts.push('null');
      return parts;
    };

    const fetchCityChunkRows = async (cityId) => {
      const rows = await base44.asServiceRole.entities.AdminMetricsChunk
        .filter({ city_id: cityId }, '', 4000)
        .catch(() => []);
      return rows || [];
    };

    const chunksFor = (rows, year, month) => {
      const wantYear = summaryNum(year);
      const wantMonth = summaryNum(month);
      return (rows || []).filter((r) => summaryNum(r?.year) === wantYear && summaryNum(r?.month) === wantMonth);
    };

    const reassemble = (rows, key) => {
      const parts = (rows || [])
        .filter((r) => String(r?.chunk_key || '') === key && r?.part_text != null)
        .sort((a, b) => Number(a.part_index || 0) - Number(b.part_index || 0));
      if (!parts.length) return null;
      try { return JSON.parse(parts.map((r) => String(r.part_text || '')).join('')); } catch (_) { return null; }
    };

    // ── DAMAGE DETECTION (owner report Nov 5 2026) ──────────────────────────────
    // "there are multiple missing months. We are missing June August September and
    // October." Cause: the header row was stubbed (`admin_metrics: {}`) while
    // AdminMetricsChunk did not exist in this app yet, so every chunk create
    // failed into a console.warn — the month's payload was replaced by an empty
    // stub with no slices to read it back from, and the freshness check still
    // called that row fresh, so it was never recomputed. A stub with NO chunk
    // rows is data loss, not a cache state: the month is dropped from the summary
    // list and rebuilt from Deliveries (the real source of truth).
    const damagedSummaryMonths = new Set();
    const _cityChunkCache = new Map();
    const fetchCityChunkRowsCached = async (cityId) => {
      if (_cityChunkCache.has(cityId)) return _cityChunkCache.get(cityId);
      const rows = await fetchCityChunkRows(cityId);
      _cityChunkCache.set(cityId, rows);
      return rows;
    };
    const hydrateSummaries = async (records, cityId) => {
      const list = records || [];
      if (!list.length) return list;
      const isEmptyBlob = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
      const needing = list.filter((rec) => rec && isEmptyBlob(rec.admin_metrics));
      if (!needing.length) return list;
      const chunkRows = await fetchCityChunkRowsCached(cityId);
      const out = [];
      for (const rec of list) {
        if (!rec) continue;
        if (!isEmptyBlob(rec.admin_metrics)) { out.push(rec); continue; }
        const rows = chunksFor(chunkRows, rec.year, rec.month);
        const adm = rows.length ? reassemble(rows, 'admin_metrics') : null;
        if (adm == null) {
          // Nothing to rehydrate — rebuild this month instead of serving blanks.
          damagedSummaryMonths.add(summaryNum(rec.month));
          console.warn(`[AdminMetricsSummary] ${rec.year}-${rec.month} has an empty payload and no chunk rows — dropping it from the summary set so it is recomputed`);
          continue;
        }
        const next = { ...rec, admin_metrics: adm };
        if (isEmptyBlob(next.payroll_metrics)) { const pm = reassemble(rows, 'payroll_metrics'); if (pm != null) next.payroll_metrics = pm; }
        out.push(next);
      }
      return out;
    };

    const writeSummaryChunks = async ({ cityId, year, month, summaryId, blobs }) => {
      const entity = base44.asServiceRole.entities.AdminMetricsChunk;
      let failed = 0;
      const existing = chunksFor(await fetchCityChunkRowsCached(cityId), year, month);
      const bySlot = new Map(existing.map((r) => [`${r.chunk_key}#${Number(r.part_index || 0)}`, r]));
      const wanted = new Set();
      const stamp = new Date().toISOString();
      for (const key of CHUNK_KEYS) {
        const parts = splitChunkJson(blobs[key]);
        if (parts.length > CHUNK_MAX_PARTS) console.warn(`[AdminMetricsChunk] ${key} ${year}-${month} needs ${parts.length} parts (cap ${CHUNK_MAX_PARTS})`);
        for (let i = 0; i < parts.length; i++) {
          const slot = `${key}#${i}`;
          wanted.add(slot);
          const found = bySlot.get(slot);
          const row = {
            city_id: cityId, year, month, chunk_key: key, part_index: i, part_count: parts.length,
            part_text: parts[i], summary_id: summaryId || null, calculated_at: stamp
          };
          try {
            if (found?.id) {
              const changed = String(found.part_text || '') !== parts[i]
                || Number(found.part_count || 0) !== parts.length
                || String(found.summary_id || '') !== String(summaryId || '');
              if (changed) await entity.update(found.id, row);
            } else {
              await entity.create(row);
            }
          } catch (e) {
            failed += 1;
            console.warn(`[AdminMetricsChunk] write ${key}#${i} failed:`, e?.message || e);
          }
        }
      }
      // A shorter payload must not leave stale tail slices behind.
      for (const [slot, row] of bySlot.entries()) {
        if (!wanted.has(slot) && row?.id) await entity.delete(row.id).catch(() => null);
      }
      // Callers must know whether every slice actually landed: stubbing the
      // header after a partial write is exactly how four months were emptied
      // (Nov 5 2026). A failed slice means 'keep the inline blob'.
      if (failed > 0) console.warn(`[AdminMetricsChunk] ${year}-${month}: ${failed} slice write(s) failed`);
      return { ok: failed === 0, failed };
    };

    // ── ONE-TIME LEGACY MIGRATION ───────────────────────────────────────────────
    // Rows written before Nov 5 2026 still carry the heavy blobs inline, so those
    // specific rows keep broadcasting oversize payloads until they are rewritten.
    // The backfill only rewrites months that actually changed, so migrate lazily:
    // a few rows per page load; a migrated row keeps empty {} stubs, which is the
    // marker that stops it being picked up again (summary_version stays equal to
    // SUMMARY_VERSION so the freshness check is untouched).
    const LEGACY_MIGRATION_PER_REQUEST = 3;
    const migrateLegacySummaries = async (rawRecords, hydratedRecords, cityId) => {
      try {
        // 'Has a non-empty inline blob' IS the legacy marker: a migrated row keeps
        // empty stubs, so it can never be picked up twice and summary_version stays
        // exactly SUMMARY_VERSION for the freshness check above.
        const hasBlob = (v) => v != null && typeof v === 'object' && Object.keys(v).length > 0;
        const legacy = (rawRecords || []).filter((r) => r && (hasBlob(r?.admin_metrics) || hasBlob(r?.payroll_metrics)));
        if (!legacy.length) return;
        const batch = legacy.slice(0, LEGACY_MIGRATION_PER_REQUEST);
        for (const raw of batch) {
          const hydrated = (hydratedRecords || []).find((h) => h && h.id === raw.id) || raw;
          const writeResult = await writeSummaryChunks({
            cityId,
            year: raw.year,
            month: raw.month,
            summaryId: raw.id,
            blobs: { admin_metrics: hydrated?.admin_metrics || null, payroll_metrics: hydrated?.payroll_metrics || null }
          });
          if (!writeResult?.ok) {
            // Slices did not all land: slimming this header would destroy the
            // only copy of the month. Leave it inline and retry next load.
            console.warn(`[AdminMetricsChunk] skipped slimming ${raw.year}-${raw.month}: ${writeResult?.failed ?? '?'} slice write(s) failed`);
            continue;
          }
          await base44.asServiceRole.entities.AdminMetricsSummary
            .update(raw.id, {
              admin_metrics: {},
              payroll_metrics: {},
              summary_version: SUMMARY_VERSION
            })
            .catch((e) => console.warn('[AdminMetricsChunk] header slim failed:', e?.message || e));
        }
        console.log(`[AdminMetricsChunk] migrated ${batch.length} of ${legacy.length} legacy summary rows (city ${cityId})`);
      } catch (e) {
        console.warn('[AdminMetricsChunk] legacy migration failed:', e?.message || e);
      }
    };

    // ── SLIM PAYROLL METRICS (perf audit item 6, Oct 22 2026) ────────────────────
    // buildPayrollData returns the RAW source arrays (an entire month/year of
    // deliveries, patients, appUsers, stores, cities, payrollRecords) alongside
    // the aggregates. Those arrays were being written verbatim into
    // AdminMetricsSummary.payroll_metrics — bloating the record to 10KB+ per
    // city-month, and every upsert broadcast the whole thing over WS to every
    // connected instance (the SDK oversize warnings from all devices). The
    // read side NEVER consumes payroll_metrics raw arrays: the response's
    // payrollData is built fresh from yearData, and composeMetricsFromSummaries
    // only uses admin_metrics. Keep the aggregates (driverStats/storeStats/
    // totals) — same shape the one-time patchAdminMetricsSummarySize trimmed
    // legacy records down to.
    const PAYROLL_RAW_ARRAY_KEYS = ['deliveries', 'patients', 'appUsers', 'drivers', 'stores', 'cities', 'payrollRecords'];
    const buildSlimPayrollMetrics = (pm) => {
      if (!pm || typeof pm !== 'object') return pm;
      const slim = {};
      for (const key of ['driverStats', 'storeStats', 'totals']) {
        if (pm[key] !== undefined) slim[key] = pm[key];
      }
      return Object.keys(slim).length > 0 ? slim : pm;
    };

    const upsertMonthlySummaryRecord = async ({ year, month, cityId, cityName, adminMetrics, payrollMetrics, deliveries }) => {
      const existingRecord = await fetchMonthlySummaryRecord(year, month, cityId);
      const { start, end } = getMonthDateRange(year, month);
      // The summary row carries NO heavy blobs any more (Nov 5 2026): writing
      // admin_metrics here is what made every update broadcast an oversize
      // payload. They go to AdminMetricsChunk, this row keeps the fingerprint.
      const slimPayroll = buildSlimPayrollMetrics(payrollMetrics);
      const payload = {
        city_id: cityId,
        city_name: cityName || '',
        year,
        month,
        period_start: start,
        period_end: end,
        summary_version: SUMMARY_VERSION,
        delivery_counts: buildMonthlyDeliveryCounts(deliveries),
        // Stubs, not nulls: an update leaves untouched fields alone, so a legacy
        // row would keep its giant inline blobs (and keep broadcasting them)
        // unless the write explicitly replaces them. Hydration treats an empty
        // object as 'read the chunks'.
        admin_metrics: {},
        payroll_metrics: {},
        last_source_delivery_updated_at: getNewestUpdatedAt(deliveries),
        calculated_at: new Date().toISOString()
      };
      const withBlobs = (rec) => ({
        ...(rec || {}),
        city_id: cityId,
        city_name: cityName || '',
        year,
        month,
        period_start: start,
        period_end: end,
        summary_version: SUMMARY_VERSION,
        delivery_counts: payload.delivery_counts,
        last_source_delivery_updated_at: payload.last_source_delivery_updated_at,
        calculated_at: payload.calculated_at,
        // In-request copy: this run composes metrics without re-reading chunks.
        admin_metrics: adminMetrics,
        payroll_metrics: slimPayroll
      });

      const entity = base44.asServiceRole.entities.AdminMetricsSummary;
      let saved = null;
      if (existingRecord?.id) {
        // Collapse any duplicates that a previous race left behind.
        const allMatches = await fetchMonthlySummaryRecords(year, month, cityId);
        saved = await collapseSummaries(entity, allMatches, (keep) => entity.update(keep.id, payload));
      } else {
        saved = await entity.create(payload);
        // Two devices computing the same key at the same time both used to create.
        // Re-read and collapse so the key converges to ONE record.
        const afterCreate = await fetchMonthlySummaryRecords(year, month, cityId).catch(() => []);
        if ((afterCreate || []).length > 1) {
          saved = await collapseSummaries(entity, afterCreate, (keep) => entity.update(keep.id, payload));
        }
      }
      // Chunks are written AFTER the header exists so a crash leaves a re-buildable
      // summary (missing blob = recompute) rather than orphans with no parent.
      const chunkResult = await writeSummaryChunks({
        cityId, year, month,
        summaryId: saved?.id || existingRecord?.id || null,
        blobs: { admin_metrics: adminMetrics, payroll_metrics: slimPayroll }
      });
      if (!chunkResult?.ok && saved?.id) {
        // NEVER stub a header the chunks cannot back (Nov 5 2026: four months
        // went blank this way). Re-inline the payload; an oversize broadcast
        // warning is far cheaper than an empty month.
        console.warn(`[AdminMetricsChunk] ${year}-${month}: keeping inline blobs, ${chunkResult?.failed ?? '?'} slice write(s) failed`);
        await entity.update(saved.id, { admin_metrics: adminMetrics, payroll_metrics: slimPayroll }).catch(() => null);
      }
      _cityChunkCache.delete(cityId);
      return withBlobs(saved);
    };

    // ── Durable payroll summary (PayrollSummary entity) ──────────────────────────
    // Parity rules: month deliveries use the SAME DELIVERY_FIELDS whitelist the
    // gather path uses; month patients = patients referenced by that month's
    // deliveries (union over months == gather's year patient set); refs holds
    // everything else the payload needs. Compose reproduces the exact
    // fetchYearData() output shape, so buildPayrollData() is unchanged.
    const matchPayrollSummary = (rec, query) => (
      String(rec?.city_id || '') === String(query.city_id || '')
      && String(rec?.kind || '') === String(query.kind || '')
      && summaryNum(rec?.year) === summaryNum(query.year)
      && summaryNum(rec?.month) === summaryNum(query.month)
    );

    const fetchPayrollSummaryMatches = async (query) => {
      const candidates = await base44.asServiceRole.entities.PayrollSummary
        .filter({ city_id: query.city_id, kind: query.kind }, '', 200)
        .catch(() => []);
      return (candidates || []).filter((rec) => matchPayrollSummary(rec, query));
    };

    const upsertPayrollSummaryRecords = async (filterQuery, payload) => {
      const entity = base44.asServiceRole.entities.PayrollSummary;
      const matches = await fetchPayrollSummaryMatches(filterQuery);
      if (matches.length === 0) {
        await entity.create(payload).catch(() => null);
        // Race guard: if a concurrent writer created the same snapshot, collapse.
        const afterCreate = await fetchPayrollSummaryMatches(filterQuery).catch(() => []);
        if ((afterCreate || []).length > 1) {
          await collapseSummaries(entity, afterCreate, (keep) => entity.update(keep.id, payload));
        }
        return;
      }
      await collapseSummaries(entity, matches, (keep) => entity.update(keep.id, payload));
    };

    const writePayrollSummary = async (year, cityId, yearData, { collectDebug = false } = {}) => {
      const now = new Date().toISOString();
      const writeLog = collectDebug ? [] : null;
      const patientsById = new Map((yearData.patients || []).map((p) => [p?.id, p]));
      const monthBuckets = new Map();
      (yearData.deliveries || []).forEach((d) => {
        const m = d?.delivery_date ? Number(String(d.delivery_date).slice(5, 7)) : 0;
        if (!m) return;
        if (!monthBuckets.has(m)) monthBuckets.set(m, []);
        monthBuckets.get(m).push(d);
      });
      for (let m = 1; m <= 12; m += 1) {
        if (writeLog && m > 1) await new Promise((res) => setTimeout(res, 150)); // gentle stagger
        const monthDeliveries = monthBuckets.get(m) || [];
        const seenPatient = new Set();
        const monthPatients = [];
        monthDeliveries.forEach((d) => {
          const pid = d?.patient_id;
          if (!pid || seenPatient.has(pid)) return;
          seenPatient.add(pid);
          const patient = patientsById.get(pid);
          if (patient) monthPatients.push(patient);
        });
        try {
          const payload = {
            city_id: cityId,
            year: Number(year),
            month: m,
            kind: 'month',
            deliveries: monthDeliveries,
            patients: monthPatients,
            delivery_count: monthDeliveries.length,
            calculated_at: now,
            summary_version: PAYROLL_SUMMARY_VERSION
          };
          await upsertPayrollSummaryRecords(
            { city_id: cityId, year: Number(year), month: m, kind: 'month' },
            payload
          );
          if (writeLog) writeLog.push({ month: m, ok: true, count: monthDeliveries.length, bytes: JSON.stringify(payload).length });
        } catch (e) {
          if (writeLog) writeLog.push({ month: m, ok: false, count: monthDeliveries.length, error: e?.message || String(e) });
        }
      }
      const refsPayload = {
        city_id: cityId,
        year: Number(year),
        kind: 'refs',
        refs: {
          stores: yearData.stores || [],
          appUsers: yearData.appUsers || [],
          cities: yearData.cities || [],
          cityName: yearData.cityName || '',
          appFeeRate: yearData.appFeeRate || 0,
          payrollRecords: yearData.payrollRecords || []
        },
        calculated_at: now,
        summary_version: PAYROLL_SUMMARY_VERSION
      };
      try {
        await upsertPayrollSummaryRecords({ city_id: cityId, year: Number(year), kind: 'refs' }, refsPayload);
        if (writeLog) writeLog.push({ kind: 'refs', ok: true, bytes: JSON.stringify(refsPayload).length });
      } catch (e) {
        if (writeLog) writeLog.push({ kind: 'refs', ok: false, error: e?.message || String(e) });
      }
      return writeLog || null;
    };

    // Returns a fetchYearData-shaped payload from the durable summary, or null
    // when the summary is absent/incomplete/stale (caller then gathers and
    // rewrites it). Past years are frozen — always served when complete.
    const readPayrollSummary = async (year, cityId, { forceFresh = false } = {}) => {
      if (forceFresh) return null;
      const nowMs = Date.now();
      const yearNum = Number(year);
      const yearIsCurrent = yearNum === new Date().getFullYear();
      const currentMonth = new Date().getMonth() + 1;
      try {
        const [refsRaw, monthsRaw] = await Promise.all([
          base44.asServiceRole.entities.PayrollSummary.filter({ city_id: cityId, year: yearNum, kind: 'refs' }, '', 10).catch(() => []),
          base44.asServiceRole.entities.PayrollSummary.filter({ city_id: cityId, year: yearNum, kind: 'month' }, '', 100).catch(() => [])
        ]);
        const refsRec = (refsRaw || []).filter((r) => r?.summary_version === PAYROLL_SUMMARY_VERSION)
          .sort((a, b) => new Date(b.calculated_at || 0) - new Date(a.calculated_at || 0))[0];
        if (!refsRec?.refs) return null;
        if (yearIsCurrent && nowMs - new Date(refsRec.calculated_at || 0).getTime() > PAYROLL_SUMMARY_REFS_TTL_MS) return null;

        // Latest record per month (transient duplicate records self-heal: later
        // writes update every match, and reads take the newest calculated_at).
        const monthMap = new Map();
        (monthsRaw || []).forEach((r) => {
          if (r?.summary_version !== PAYROLL_SUMMARY_VERSION || !r?.month) return;
          const prev = monthMap.get(r.month);
          if (!prev || new Date(r.calculated_at || 0) > new Date(prev.calculated_at || 0)) monthMap.set(r.month, r);
        });
        const lastMonthNeeded = yearIsCurrent ? currentMonth : 12;
        for (let m = 1; m <= lastMonthNeeded; m += 1) {
          if (!monthMap.has(m)) return null;
        }
        // Current-year freshness ceiling: current month must be recent OR the
        // year is past/frozen. (Real-time freshness comes from the slicer hook.)
        if (yearIsCurrent) {
          const curRec = monthMap.get(currentMonth);
          const monthAge = nowMs - new Date(curRec?.calculated_at || 0).getTime();
          if (monthAge > CURRENT_MONTH_CACHE_TTL_MS) return null;
        }

        const deliveries = [];
        const patientsById = new Map();
        for (let m = 1; m <= 12; m += 1) {
          const rec = monthMap.get(m);
          if (!rec) continue;
          (rec.deliveries || []).forEach((d) => d && deliveries.push(d));
          (rec.patients || []).forEach((p) => p?.id && patientsById.set(p.id, p));
        }
        const refs = refsRec.refs;
        return {
          deliveries,
          stores: refs.stores || [],
          appUsers: refs.appUsers || [],
          patients: Array.from(patientsById.values()),
          cities: refs.cities || [],
          cityName: refs.cityName || '',
          appFeeRate: refs.appFeeRate || 0,
          payrollRecords: refs.payrollRecords || []
        };
      } catch (e) {
        console.warn('⚠️ payroll summary read failed — falling back to gather:', e?.message || e);
        return null;
      }
    };

    const fetchYearData = async (year, cityId, options = {}) => {
      const cacheKey = `${CACHE_VERSION}_${year}_${cityId || 'all'}_${options.startDate || 'full'}_${options.endDate || 'full'}_${options.includePayroll ? 'payroll' : 'admin'}`;
      const cached = statsCache.get(cacheKey);
      const yearIsCurrent = Number(year) === new Date().getFullYear();
      const serverCacheTtl = yearIsCurrent ? CURRENT_MONTH_CACHE_TTL_MS : Number.POSITIVE_INFINITY;
      // STAMPEDE FLOOR: a forced gather still reuses a copy built in the last
      // 45 seconds, so several devices opening payroll together cannot each pay
      // for a full cycle read. Anything older is re-gathered and the fresh
      // payload overwrites this cache entry for everyone else.
      const FORCED_GATHER_FLOOR_MS = 45 * 1000;
      if (!CACHE_DISABLED && cached && (Date.now() - cached.timestamp < serverCacheTtl)) {
        const cachedAgeMs = Date.now() - cached.timestamp;
        if (!options.bypassCache || cachedAgeMs < FORCED_GATHER_FLOOR_MS) {
          return cached.data;
        }
      }

      let cityStoreIds = null;
      let cityStores = [];
      let deliveryFilter = {};
      if (cityId && cityId !== 'all') {
        cityStores = await base44.asServiceRole.entities.Store.filter({ city_id: cityId }, '', 5000);
        cityStoreIds = new Set((cityStores || []).map((store) => store.id));
        const cityStoreIdsArray = Array.from(cityStoreIds);
        if (!cityStoreIdsArray.length) {
          const [appSettingsForEmpty, allCitiesRaw] = await Promise.all([
            base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'refresh_intervals' }),
            base44.asServiceRole.entities.City.list('', 500).catch((error) => {
              if (isNotFoundError(error)) return [];
              throw error;
            })
          ]);
          const emptyData = {
            deliveries: [],
            stores: [],
            appUsers: [],
            patients: [],
            cities: (allCitiesRaw || []).map((city) => pickFields(city, CITY_FIELDS)),
            cityName: '',
            appFeeRate: parseFloat(appSettingsForEmpty?.[0]?.setting_value?.app_fees_per_delivery) || 0,
            payrollRecords: []
          };
          statsCache.set(cacheKey, { data: emptyData, timestamp: Date.now() });
          return emptyData;
        }
        deliveryFilter = { store_id: { $in: cityStoreIdsArray } };
      }

      const yearStart = options.startDate || `${year}-01-01`;
      const yearEnd = options.endDate || `${year}-12-31`;

      const monthNumbers = [];
      const startDateObj = new Date(`${yearStart}T00:00:00`);
      const endDateObj = new Date(`${yearEnd}T00:00:00`);
      for (let month = startDateObj.getMonth() + 1; month <= endDateObj.getMonth() + 1; month += 1) {
        monthNumbers.push(month);
      }

      const deliveryMonthChunks = getChunkedMonths(monthNumbers);
      const deliveryChunkResults = [];
      for (const monthChunk of deliveryMonthChunks) {
        const chunkRange = getPageDateRange(year, monthChunk);
        if (!chunkRange) continue;
        const chunkDeliveries = await fetchDateRangeRecords(
          base44.asServiceRole.entities.Delivery,
          'delivery_date',
          chunkRange.start,
          chunkRange.end,
          '-delivery_date',
          deliveryFilter,
          BATCH_LIMIT
        );
        deliveryChunkResults.push(...(chunkDeliveries || []));
      }

      const [appSettings, allYearPayrollRaw] = await Promise.all([
        base44.asServiceRole.entities.AppSettings.filter({ setting_key: 'refresh_intervals' }),
        options.includePayroll ? fetchDateRangeRecords(base44.asServiceRole.entities.Payroll, 'pay_period_start', yearStart, yearEnd, '-pay_period_start', {}, PAYROLL_BATCH_LIMIT) : Promise.resolve([])
      ]);

      const deliveries = dedupeById(deliveryChunkResults || []);

      const relevantStoreIds = Array.from(new Set(deliveries.map((delivery) => delivery.store_id).filter(Boolean)));
      const relevantDriverIds = Array.from(new Set(deliveries.map((delivery) => delivery.driver_id).filter(Boolean)));

      // CRITICAL: Filter out temp/invalid patient IDs (e.g. "temp_patient_...") before fetching.
      // These are offline-mutation temp IDs that were never replaced in Delivery records.
      // Passing them to the backend causes a 500 InvalidId error that crashes the whole function.
      const isValidObjectId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
      const relevantPatientIds = Array.from(new Set(
        deliveries.map((delivery) => delivery.patient_id).filter(Boolean).filter(isValidObjectId)
      ));

      // OWNER REPORT (Jan 1 2027): "on a payroll where there is no finished
      // deliveries there is usually no store columns being shown. We need to make
      // sure that the active store columns are still shown." The payload carried
      // only the stores that had stops in the cycle, so an empty or thin cycle
      // reached the grid with no store columns. Ship the whole store list for the
      // scope instead (every active store, plus any inactive one that has stops).
      const allStoresForPayload = cityStores.length
        ? cityStores
        : await base44.asServiceRole.entities.Store.list('', 5000).catch(() => []);
      const [storesRaw, appUsersRaw, inactiveAppUsersRaw, patientsRaw] = await Promise.all([
        allStoresForPayload.length
          ? allStoresForPayload.filter((store) => store.status !== 'inactive' || relevantStoreIds.includes(store.id))
          : (relevantStoreIds.length ? fetchByIdChunks(base44.asServiceRole.entities.Store, relevantStoreIds, 150, 5000) : []),
        // Fetch ALL AppUsers with NO city_ids filter.
        // The city_ids field may be stale/missing on inactive drivers, excluding them
        // from payroll even when they have deliveries in the selected city.
        // driverIdsToKeep (built from city-scoped deliveries + payroll records) is the
        // sole authority for which drivers appear in the output.
        base44.asServiceRole.entities.AppUser.filter({}, '', APP_USER_BATCH_LIMIT).catch((error) => {
          if (isNotFoundError(error)) return [];
          throw error;
        }),
        // Explicitly fetch inactive drivers too — the platform may default to active-only.
        base44.asServiceRole.entities.AppUser.filter({ status: 'inactive' }, '', APP_USER_BATCH_LIMIT).catch((error) => {
          if (isNotFoundError(error)) return [];
          throw error;
        }),
        relevantPatientIds.length
          ? fetchByIdChunks(base44.asServiceRole.entities.Patient, relevantPatientIds, 150, 5000)
          : Promise.resolve([])
      ]);

      const stores = (storesRaw || []).map((store) => pickFields(store, STORE_FIELDS));

      const payrollDriverIds = dedupeById(allYearPayrollRaw || []).map((record) => record?.driver_id).filter(Boolean);
      const driverIdsToKeep = new Set([...relevantDriverIds, ...payrollDriverIds]);
      const allAppUsersRaw = dedupeById([...(appUsersRaw || []), ...(inactiveAppUsersRaw || [])]);
      const appUsers = allAppUsersRaw
        .filter((appUserRecord) => driverIdsToKeep.size === 0 || driverIdsToKeep.has(appUserRecord.user_id) || driverIdsToKeep.has(appUserRecord.id))
        .map((appUserRecord) => pickFields(appUserRecord, DRIVER_FIELDS));

      const patients = (patientsRaw || []).map((patient) => pickFields(patient, PATIENT_FIELDS));

      const relevantCityIds = Array.from(new Set(stores.map((store) => store.city_id).filter(Boolean)));
      const citiesRaw = await base44.asServiceRole.entities.City.list('', 500).catch((error) => {
        if (isNotFoundError(error)) return [];
        throw error;
      });
      const cities = (citiesRaw || []).map((city) => pickFields(city, CITY_FIELDS));
      const cityName = cityId && cityId !== 'all'
        ? (cities.find((city) => city.id === cityId)?.name || '')
        : 'All Cities';

      const payrollRecords = dedupeById(allYearPayrollRaw || []);
      const appFeeRate = parseFloat(appSettings?.[0]?.setting_value?.app_fees_per_delivery) || 0;

      const data = {
        deliveries: deliveries.map((delivery) => pickFields(delivery, DELIVERY_FIELDS)),
        stores,
        appUsers,
        patients,
        cities,
        cityName,
        appFeeRate,
        payrollRecords
      };

      statsCache.set(cacheKey, { data, timestamp: Date.now() });
      return data;
    };

    const buildPayrollData = (yearData) => {
      const drivers = yearData.appUsers.filter((appUserRecord) => appUserRecord.app_roles && appUserRecord.app_roles.includes('driver'));

      const driverStats = {};
      drivers.forEach((driver) => {
        driverStats[driver.user_id] = {
          total_deliveries: 0,
          total_after_hours_pickups: 0
        };
      });

      const storeStats = {};
      yearData.stores.forEach((store) => {
        storeStats[store.id] = {
          total_deliveries: 0,
          total_after_hours_pickups: 0
        };
      });

      const patientMap = new Map((yearData.patients || []).map((patient) => [patient?.id, patient]));

      yearData.deliveries.forEach((delivery) => {
        if (!delivery || !delivery.delivery_date || !delivery.store_id) return;

        const isPayrollPayable = isDriverPayableDelivery(delivery);
        const isPayrollAfterHours = isAdminNonBillableDelivery(delivery);

        if (delivery.driver_id) {
          if (isPayrollPayable) {
            driverStats[delivery.driver_id] = driverStats[delivery.driver_id] || { total_deliveries: 0, total_after_hours_pickups: 0 };
            driverStats[delivery.driver_id].total_deliveries++;
          }
          if (isPayrollAfterHours) {
            driverStats[delivery.driver_id] = driverStats[delivery.driver_id] || { total_deliveries: 0, total_after_hours_pickups: 0 };
            driverStats[delivery.driver_id].total_after_hours_pickups++;
          }
        }

        if (storeStats[delivery.store_id]) {
          if (isPayrollPayable) {
            storeStats[delivery.store_id].total_deliveries++;
          }
          if (isPayrollAfterHours) {
            storeStats[delivery.store_id].total_after_hours_pickups++;
          }
        }
      });

      return {
        deliveries: yearData.deliveries,
        patients: yearData.patients,
        appUsers: yearData.appUsers,
        drivers,
        stores: yearData.stores,
        cities: yearData.cities,
        payrollRecords: yearData.payrollRecords,
        driverStats,
        storeStats,
        totals: {
          deliveries: yearData.deliveries.length,
          drivers: drivers.length,
          stores: yearData.stores.length
        }
      };
    };

    const buildSummaryBackfill = async (year, cityId, options = {}) => {
      const yearData = options.refreshCurrentMonthOnly
        ? null
        : await fetchYearData(year, cityId, {
            includePayroll: !!options.includePayroll,
            // A manual refresh must actually re-gather, otherwise the button
            // reports success while serving the cached copy (owner report Dec 24
            // 2026: "I had to do a manual sync" and the totals stayed put).
            bypassCache: options.forceFresh === true
          });
      const summaryRecords = [];
      const currentMonthNumber = new Date().getMonth() + 1;

      for (let month = 1; month <= 12; month++) {
        if (options.onlyMonths && !options.onlyMonths.includes(month)) continue;
        if (options.refreshCurrentMonthOnly && year === new Date().getFullYear() && month !== currentMonthNumber) continue;
        const { start, end } = getMonthDateRange(year, month);
        const monthData = options.refreshCurrentMonthOnly
          ? await fetchYearData(year, cityId, {
              includePayroll: !!options.includePayroll,
              startDate: start,
              endDate: end,
              bypassCache: options.forceFresh === true
            })
          : {
              ...yearData,
              deliveries: (yearData.deliveries || []).filter((delivery) => delivery?.delivery_date >= start && delivery?.delivery_date <= end),
              payrollRecords: (yearData.payrollRecords || []).filter((record) => record?.pay_period_start >= start && record?.pay_period_start <= end)
            };
        const monthDeliveries = monthData.deliveries || [];
        if (!monthDeliveries.length) continue;

        const existingSummary = await fetchMonthlySummaryRecord(year, month, cityId);
        const existingSummaryIsFresh = summaryRecordIsFresh(existingSummary, year, month);
        if (!options.force && existingSummaryIsFresh && !countSummaryNeedsRefresh(existingSummary, monthDeliveries)) {
          // A fresh-but-inline-less summary still needs its blobs for the compose
          // step below, so hydrate just this one record from its chunk rows.
          const [hydratedExisting] = await hydrateSummaries([existingSummary], cityId);
          summaryRecords.push(hydratedExisting || existingSummary);
          continue;
        }

        const adminMetricsForMonth = processAdminMetrics(
          monthData.deliveries,
          monthData.stores,
          monthData.appUsers,
          monthData.patients,
          year,
          monthData.appFeeRate
        );
        adminMetricsForMonth.envelopeMetrics = calculateEnvelopeMetrics(monthData.deliveries, monthData.stores);

        const payrollMetricsForMonth = buildPayrollData(monthData);

        const savedRecord = await upsertMonthlySummaryRecord({
          year,
          month,
          cityId,
          cityName: monthData.cityName,
          adminMetrics: adminMetricsForMonth,
          payrollMetrics: payrollMetricsForMonth,
          deliveries: monthDeliveries
        });
        summaryRecords.push(savedRecord);
      }

      return { yearData, summaryRecords };
    };

    const composeMetricsFromSummaries = (summaryRecords = []) => {
      let mergedAdminMetrics = null;
      let mergedPayrollMetrics = null;

      summaryRecords
        .slice()
        .sort((a, b) => (a.month || 0) - (b.month || 0))
        .forEach((record) => {
          mergedAdminMetrics = mergeMetrics(mergedAdminMetrics, record.admin_metrics || null);
          mergedPayrollMetrics = mergedPayrollMetrics ? mergeMetrics(mergedPayrollMetrics, record.payroll_metrics || null) : (record.payroll_metrics || mergedPayrollMetrics);
          if (mergedAdminMetrics) {
            mergedAdminMetrics.envelopeMetrics = mergeEnvelopeMetrics(mergedAdminMetrics.envelopeMetrics, record.admin_metrics?.envelopeMetrics || null);
          }
        });

      return { adminMetrics: mergedAdminMetrics, payrollData: mergedPayrollMetrics };
    };

    let adminMetrics = null;
    let adminMetricsMeta = null;
    if (adminMetricsYear) {
      const currentYear = new Date().getFullYear();
      let summaryRecords = await fetchYearSummaryRecords(adminMetricsYear, normalizedCityId);

      const shouldManualFullRefresh = forceRefreshCurrentYear === true && adminMetricsYear === currentYear;
      const needsInitialSummaryBuild = !summaryRecords.length;
      // ENGINE VERSION GATE (Dec 10 2026): a summary row written by an older
      // engine points at chunk rows that predate the current counters, and a plain
      // read composes those chunks without ever consulting
      // countSummaryNeedsRefresh, so bumping the version alone would keep serving
      // the old shape indefinitely (the inter-store split silently read as zero).
      // Any month on an older version is rebuilt on this request, exactly like a
      // damaged month, which rewrites its chunk rows.
      const staleVersionMonths = (summaryRecords || [])
        .filter((record) => record && summaryNum(record?.month) && record.summary_version !== SUMMARY_VERSION)
        .map((record) => summaryNum(record.month))
        .filter((month) => {
          const attemptKey = `${adminMetricsYear}_${normalizedCityId || 'all'}_${month}`;
          if (engineRebuildAttempted.has(attemptKey)) return false;
          engineRebuildAttempted.add(attemptKey);
          return true;
        });
      // Months whose payload was emptied (header stub with no chunk slices) are
      // rebuilt from their deliveries, not served as blanks.
      const rebuildMonths = Array.from(new Set([...damagedSummaryMonths, ...staleVersionMonths])).sort((a, b) => a - b);
      const damagedMonths = rebuildMonths.length ? rebuildMonths : null;
      const needsDamageRebuild = !!damagedMonths;
      if (needsDamageRebuild) {
        console.warn(`[AdminMetricsSummary] rebuilding month(s) ${damagedMonths.join(', ')} for ${adminMetricsYear} (damaged ${damagedSummaryMonths.size}, older engine ${staleVersionMonths.length})`);
      }
      // OWNER REPORT (Dec 24 2026): "the Admin metrics somehow stopped updating
      // at Dec 16 even after I opened the admin metrics. only took a manual click
      // of the refresh button ... Opening the Admin metrics or payroll should be
      // updating the admin metrics and payroll data for more accurate values on
      // both pages." The gate below only rebuilt the current month while fewer
      // than 12 summary rows existed, so once December's row was written on
      // Dec 16 every later open simply composed the stored rows and December
      // stayed frozen until someone forced a full refresh. The current month is
      // now rebuilt on any load whose stored row is older than a minute, so
      // opening either page updates both.
      const currentMonthNumber = new Date().getMonth() + 1;
      const currentMonthRow = (summaryRecords || []).find((record) => summaryNum(record?.month) === currentMonthNumber);
      const currentMonthRowAgeMs = currentMonthRow?.updated_date
        ? Date.now() - new Date(currentMonthRow.updated_date).getTime()
        : Number.POSITIVE_INFINITY;
      const needsCurrentMonthRefresh = adminMetricsYear === currentYear && (
        refreshCurrentMonthSummary === true
        || summaryRecords.length < 12
        || currentMonthRowAgeMs > CURRENT_MONTH_SUMMARY_MAX_AGE_MS
      );

      if (needsInitialSummaryBuild || shouldManualFullRefresh || needsCurrentMonthRefresh || needsDamageRebuild) {
        const backfill = await buildSummaryBackfill(adminMetricsYear, normalizedCityId, {
          force: shouldManualFullRefresh || needsDamageRebuild,
          // an explicit refresh re-gathers instead of re-reading the cache
          forceFresh: shouldManualFullRefresh === true,
          includePayroll: false,
          onlyMonths: needsDamageRebuild && !shouldManualFullRefresh ? damagedMonths : null,
          refreshCurrentMonthOnly: !shouldManualFullRefresh && !needsDamageRebuild && adminMetricsYear === currentYear
        });

        if (shouldManualFullRefresh || needsInitialSummaryBuild) {
          summaryRecords = backfill.summaryRecords;
        } else {
          const refreshedMap = new Map((summaryRecords || []).map((record) => [record?.month, record]));
          (backfill.summaryRecords || []).forEach((record) => {
            if (record?.month) refreshedMap.set(record.month, record);
          });
          summaryRecords = Array.from(refreshedMap.values());
        }
      }

      const composed = composeMetricsFromSummaries(summaryRecords);
      adminMetrics = composed.adminMetrics;
      adminMetricsMeta = {
        liveWindowApplied: false,
        liveWindowDays: LIVE_SYNC_WINDOW_DAYS,
        currentMonthSynced: summaryRecords.length > 0,
        source: 'summary',
        // Coverage report (owner request Nov 5 2026: "it's not checking the
        // months that actually have data to see if they're correct"). The client
        // can see exactly which months this response was composed from, and
        // which months were found damaged and rebuilt on this very request.
        engineVersion: 'wm212',
        monthCoverage: summaryRecords.map((r) => summaryNum(r?.month)).filter(Boolean).sort((a, b) => a - b),
        damagedMonths: Array.from(damagedSummaryMonths).sort((a, b) => a - b)
      };
    }

    let payrollData = null;
    let payrollPagination = null;
    let payrollSummaryDebug = null;
    if (payrollYear) {
      const normalizedPayrollCityId = payrollCityId;
      const shouldPaginatePayroll = payrollPaginationMode === 'paged';
      const pageRange = shouldPaginatePayroll ? getPageDateRange(payrollYear, payrollPageMonths) : null;
      const summaryEligible = !shouldPaginatePayroll; // full_year only — paged mode slices months itself
      let yearData = summaryEligible
        ? await readPayrollSummary(payrollYear, normalizedPayrollCityId, { forceFresh: forceRefreshCurrentYear })
        : null;
      if (!yearData) {
        yearData = await fetchYearData(payrollYear, normalizedPayrollCityId, {
          includePayroll: true,
          startDate: pageRange?.start,
          endDate: pageRange?.end,
          bypassCache: payrollForceFresh === true || forceRefreshCurrentYear === true
        });
        if (summaryEligible) {
          try {
            const wlog = await writePayrollSummary(payrollYear, normalizedPayrollCityId, yearData, { collectDebug: !!body?.debugSummary });
            if (wlog && body?.debugSummary) payrollSummaryDebug = wlog;
          } catch (e) {
            console.warn('⚠️ payroll summary write failed (non-fatal):', e?.message || e);
          }
        }
      } else {
        // Owner Oct 12: BACKGROUND LOAD FAST PATH — the summary serves the whole
        // year, but only the last few months actually change (deduction edits,
        // retro deliveries, record updates). Re-gather JUST those months, merge
        // them into the summary payload, and persist the refreshed summary —
        // a full-year regather on every page load was far too slow.
        const refreshMonths = (Array.isArray(payrollRefreshMonths) ? payrollRefreshMonths : [])
          .map((m) => Number(m)).filter((m) => m >= 1 && m <= 12);
        const yearIsNow = Number(payrollYear) === new Date().getFullYear();
        if (summaryEligible && yearIsNow && refreshMonths.length > 0) {
          const range = getPageDateRange(payrollYear, refreshMonths);
          if (range) {
            try {
              const refreshed = await fetchYearData(payrollYear, normalizedPayrollCityId, {
                includePayroll: true,
                startDate: range.start,
                endDate: range.end,
                bypassCache: payrollForceFresh === true || forceRefreshCurrentYear === true
              });
              const inRefreshedMonth = (dateStr) => refreshMonths.includes(Number(String(dateStr || '').slice(5, 7)));
              const mergedById = (existingArr, freshArr) => {
                const map = new Map();
                (existingArr || []).forEach((r) => r?.id && map.set(r.id, r));
                (freshArr || []).forEach((r) => r?.id && map.set(r.id, r));
                return Array.from(map.values());
              };
              yearData = {
                ...yearData,
                // replace the refreshed months' deliveries wholesale; keep older months from the summary
                deliveries: [
                  ...(yearData.deliveries || []).filter((d) => !inRefreshedMonth(d?.delivery_date)),
                  ...(refreshed.deliveries || [])
                ],
                patients: mergedById(yearData.patients, refreshed.patients),
                appUsers: mergedById(yearData.appUsers, refreshed.appUsers),
                stores: mergedById(yearData.stores, refreshed.stores),
                cities: mergedById(yearData.cities, refreshed.cities),
                cityName: refreshed.cityName || yearData.cityName,
                appFeeRate: refreshed.appFeeRate || yearData.appFeeRate,
                // refreshed records win per id; every summary record is kept as a
                // base so a gather miss can never silently drop a period's record.
                // A record deleted in the DB lingers in the summary cache until a
                // manual full sync rewrites it — benign vs. losing a live record.
                payrollRecords: mergedById(yearData.payrollRecords, refreshed.payrollRecords)
              };
              try {
                await writePayrollSummary(payrollYear, normalizedPayrollCityId, yearData, { collectDebug: !!body?.debugSummary });
              } catch (e) {
                console.warn('⚠️ payroll recent-months summary rewrite failed (non-fatal):', e?.message || e);
              }
              console.log(`⚡ [getAdminMetricsAndPayrollData] payroll summary + refreshed months [${refreshMonths.join(',')}] (city=${normalizedPayrollCityId}, year=${payrollYear})`);
            } catch (e) {
              console.warn('⚠️ payroll recent-months refresh failed (non-fatal, serving plain summary):', e?.message || e);
            }
          }
        } else {
          console.log(`⚡ [getAdminMetricsAndPayrollData] payroll served from PayrollSummary (city=${normalizedPayrollCityId}, year=${payrollYear})`);
        }
      }
      payrollData = buildPayrollData(yearData);
      payrollPagination = {
        mode: shouldPaginatePayroll ? 'paged' : 'full_year',
        requestedMonths: pageRange?.months || [],
        rangeStart: pageRange?.start || `${payrollYear}-01-01`,
        rangeEnd: pageRange?.end || `${payrollYear}-12-31`,
        hasMore: shouldPaginatePayroll ? (pageRange?.months?.[pageRange.months.length - 1] || 12) < 12 : false
      };
    }

    // Debug mode: response carries ONLY the summary write log (huge payrollData
    // payload would truncate the tool response before the debug field).
    if (payrollSummaryDebug) {
      return Response.json({ payrollSummaryDebug, delivered: payrollData?.deliveries?.length ?? 0 });
    }
    // ── DRIVER-ONLY SCOPING (owner plan Oct 18 2026, step 2) ────────────────────
    // Drivers sync ONLY their own payroll data to their devices — the city-wide
    // payload (every driver's deliveries, records, patients) was wasted bytes on
    // driver devices. Admins/owner keep the full city scope. The requester's role
    // is resolved server-side (never trusted from the request body).
    const isDriverOnly = user.role !== 'admin' && !appRoles.includes('admin') && appRoles.includes('driver');
    if (isDriverOnly && payrollData) {
      const myUserId = String(user.id);
      const myDeliveries = (payrollData.deliveries || []).filter((d) => d && String(d.driver_id) === myUserId);
      const patientIds = new Set(myDeliveries.map((d) => d?.patient_id).filter(Boolean));
      const myPatients = (payrollData.patients || []).filter((p) => p && patientIds.has(p.id));
      const myRecords = (payrollData.payrollRecords || []).filter((r) => r && String(r.driver_id) === myUserId);
      const myDrivers = (payrollData.drivers || []).filter((d) => d && String(d.user_id) === myUserId);
      payrollData = {
        ...payrollData,
        deliveries: myDeliveries,
        patients: myPatients,
        payrollRecords: myRecords,
        drivers: myDrivers,
        driverStats: payrollData.driverStats ? { [user.id]: payrollData.driverStats[user.id] } : payrollData.driverStats,
        totals: {
          ...(payrollData.totals || {}),
          deliveries: myDeliveries.length,
          drivers: myDrivers.length
        },
        __driverScoped: true
      };
      console.log(`[getAdminMetricsAndPayrollData] driver-scoped payroll for ${user.id}: ${myDeliveries.length} deliveries, ${myRecords.length} records`);
    }

    return Response.json({ adminMetrics, adminMetricsMeta, payrollData, payrollPagination });
  } catch (error) {
    console.error('❌ CRITICAL ERROR in getAdminMetricsAndPayrollData:', error);
    const isRateLimit = error?.status === 429 || error?.response?.status === 429 || String(error?.message || '').toLowerCase().includes('rate limit');
    return Response.json(
      { error: isRateLimit ? 'Too many requests right now. Please wait a moment and try again.' : error.message || 'Unknown error occurred' },
      { status: isRateLimit ? 429 : 500 }
    );
  }
});

function processAdminMetrics(deliveries, stores, appUsers, patients, year, appFeeRate) {
  const patientMap = new Map((patients || []).map((patient) => [patient?.id, patient]));

  const calculateExtraKm = (delivery) => {
    if (!delivery) return 0;
    // ISD/ISP: use paid_km_override only (no patient record)
    // Regular patient deliveries: use paid_km_override if set, else patient.distance_from_store
    if (!delivery.patient_id && !isInterStoreDelivery(delivery)) return 0;
    const driver = appUsers.find(au => au.user_id === delivery.driver_id);
    const extraKmLimit = Number(driver?.extra_km_limit || 0);
    const overrideDistance = Number(delivery.paid_km_override ?? 0);
    const patientDistance = delivery.patient_id ? Number(patientMap.get(delivery.patient_id)?.distance_from_store || 0) : 0;
    // Oct 31 2026: larger of the override and the patient distance (an override
    // may only add km) - a small stale override was swallowing real patient km.
    const baseDistance = overrideDistance > 0 ? overrideDistance : patientDistance;
    const extraKm = baseDistance - extraKmLimit;
    return extraKm > 0 ? extraKm : 0;
  };

  const metrics = {
    monthlyData: Array(12).fill(null).map((_, i) => ({
      month: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][i],
      billable: 0, nonBillable: 0, total: 0
    })),
    yearTotals: { billable: 0, nonBillable: 0, activeDrivers: 0 },
    storeDataByMonth: {},
    driverDataByMonth: {},
    driverDataByStore: {},
    driverStoreByMonth: {}, // { [month]: { [driverId]: { [storeId]: { completed, failed, afterHours } } } }
    // driverStoreDaily: { [month]: { [driverId]: { [storeId]: [{ day, completed, failed, afterHours }] } } }
    // Needed for the per-store per-day driver chart (owner request Dec 9 2026).
    driverStoreDaily: {},
    dailyDriverData: {},
    storeData: [],
    driverData: [],
    dailyDeliveryData: {},
    dailyStoreData: {},
    monthlyStoreData: {},
    monthlyStoreExtraKm: {},
    storeFeeTotals: {
      total_fees_owed: 0,
      app_fee_rate: appFeeRate,
      stores_paying_fees: 0,
      total_stores: stores.length,
      active_stores: stores.filter(s => s.status === 'active').length,
      total_billable_while_paying: 0,
      monthlyFees: Array(12).fill(0),
      // OWNER REPORT (Dec 24 2026): "888 * 0.45 does not calculate to the 290.25
      // I am seeing" — the pool bills only PAYABLE deliveries at stores that pay
      // fees, not every delivery, and nothing told him that. The monthly billable
      // count is returned beside the fee so fee / rate always equals the count.
      monthlyBillable: Array(12).fill(0)
    },
    entityCounts: {
      patients: patients.length,
      cities: (new Set(stores.map(s => s.city_id))).size,
      stores: stores.length,
      users: appUsers.length
    }
  };

  const storeMap = new Map(stores.map(s => [s.id, s]));
  const appUserMap = new Map(appUsers.map(au => [au.user_id, au]));

  const sortedHistoryCache = new Map();
  const wasPayingFeesOnDate = (store, dateStr) => {
    if (!store) return false;
    if (!store.app_fee_history || store.app_fee_history.length === 0) {
      return store.pays_app_fees || false;
    }
    if (!sortedHistoryCache.has(store.id)) {
      sortedHistoryCache.set(store.id, [...store.app_fee_history].sort((a, b) => a.effective_date.localeCompare(b.effective_date)));
    }
    const sortedHistory = sortedHistoryCache.get(store.id);
    let payingFees = false;
    for (const entry of sortedHistory) {
      if (entry.effective_date <= dateStr) payingFees = entry.pays_app_fees;
      else break;
    }
    return payingFees;
  };

  stores.forEach(s => {
    metrics.storeData.push({
      abbreviation: s.abbreviation, name: s.name, storeId: s.id,
      completed: 0, failed: 0, afterHours: 0, returned: 0, cancelled: 0, fees: 0,
      interstorePickups: 0, interstoreDropoffs: 0,
      color: s.color, sortOrder: s.sort_order
    });
  });

  const uniqueDriverMap = new Map();
  appUsers.filter(au => au.app_roles && au.app_roles.includes('driver')).forEach(driver => {
    if (!uniqueDriverMap.has(driver.user_id)) {
      uniqueDriverMap.set(driver.user_id, {
        name: driver.user_name || driver.full_name,
        driverId: driver.user_id, billable: 0, nonBillable: 0
      });
    }
  });
  metrics.driverData = Array.from(uniqueDriverMap.values());

  // N/C (no_charge) deliveries still count toward store/daily totals (and earn
  // oversized + extra km) — only driver BASE pay excludes N/C. The no_charge
  // filter is intentionally removed from these countable-delivery checks.
  const isCountableCompletedDelivery = (d) => isStandardOrInterStoreDelivery(d) && isCompletedStatus(d) && !isReturnDelivery(d);
  const isCountableReturnDelivery = (d) => isStandardOrInterStoreDelivery(d) && isCompletedStatus(d) && isReturnDelivery(d);
  const isCountableFailedDelivery = (d) => isStandardOrInterStoreDelivery(d) && isFailedStatus(d);
  const isCountableAfterHoursPickup = (d) => isAfterHoursPickupDelivery(d) && (isCompletedStatus(d) || isCancelledStatus(d));
  // OWNER REQUEST (Jan 1 2027): "add a new metric with the Deliveries, Extra KM &
  // App Fees for Over Sized items." One flag on the delivery drives all three, and
  // the delivery/extra-km gate matches the extra KM maths above so the three numbers
  // always describe the same set of oversized stops.
  const isOversizedDelivery = (d) => d?.oversized === true;
  const isOversizedCountable = (d) => isOversizedDelivery(d) && (isCountableCompletedDelivery(d) || isCountableFailedDelivery(d));

  // INTER-STORE TRANSFER SPLIT (owner rule Dec 10 2026): an ISP- delivery id is the
  // store-to-store PICKUP leg and an ISD- id is the DROP-OFF leg. Both are finished
  // transfers that used to sit inside Completed, so each gets its own counter and
  // the pack subtracts them from the completed figure and prints the P/D split.
  // The delivery ID prefix is the only marker the owner wants used here ("just the
  // isps and the isds on the delivery ID"). Returns are excluded so a returned
  // transfer is never subtracted twice (returns already come off Completed).
  const isInterStorePickupDelivery = (d) =>
    String(d?.delivery_id || '').toUpperCase().startsWith('ISP-') && isCompletedStatus(d) && !isReturnDelivery(d);
  const isInterStoreDropOffDelivery = (d) =>
    String(d?.delivery_id || '').toUpperCase().startsWith('ISD-') && isCompletedStatus(d) && !isReturnDelivery(d);

  const isBillableDelivery = (d, storePaysFees) => isAdminBillableDelivery(d, storePaysFees);

  const isNonBillableDelivery = (d, storePaysFees) => isAdminNonBillableDelivery(d, storePaysFees);

  const storeMonthlyFees = new Map();
  const storesPayingFeesSet = new Set();

  for (const delivery of deliveries.filter(d => d && d.delivery_date)) {
    const date = new Date(delivery.delivery_date);
    const monthIndex = date.getMonth();
    const dayOfMonth = date.getDate();
    const store = delivery.store_id ? storeMap.get(delivery.store_id) : null;
    const wasPayingOnDeliveryDate = store ? wasPayingFeesOnDate(store, delivery.delivery_date) : false;

    const isDriverPayable = isDriverPayableDelivery(delivery);
    const isBillable = isBillableDelivery(delivery, wasPayingOnDeliveryDate);
    const isNonBillable = isNonBillableDelivery(delivery, wasPayingOnDeliveryDate);
    const countsTowardMonthlySplit = isDriverPayable;

    // OWNER RULE Nov 3 2026 — DELIVERY UNITS: every payable delivery counts as
    // one, and an AFTER-HOURS DELIVERY adds one extra unit on top (it is paid at
    // 2x base, so it must read as 2 deliveries). An after-hours PICKUP is its own
    // single delivery. Applied to every driver/month/day total below; the store
    // tables keep expressing after-hours in their own afterHours column.
    const payableUnits = (isAfterHoursPickupDelivery(delivery) && isStandardOrInterStoreDelivery(delivery)) ? 2 : 1;

    if (countsTowardMonthlySplit) {
      metrics.monthlyData[monthIndex].total += payableUnits;
      if (isBillable) {
        metrics.monthlyData[monthIndex].billable += payableUnits;
        metrics.yearTotals.billable += payableUnits;
      } else if (isNonBillable) {
        metrics.monthlyData[monthIndex].nonBillable += payableUnits;
        metrics.yearTotals.nonBillable += payableUnits;
      }

      if (!metrics.dailyDeliveryData[monthIndex + 1]) metrics.dailyDeliveryData[monthIndex + 1] = [];
      let dailyEntry = metrics.dailyDeliveryData[monthIndex + 1].find(d => d.day === dayOfMonth);
      if (dailyEntry) {
        if (isBillable) dailyEntry.billable += payableUnits;
        else if (isNonBillable) dailyEntry.nonBillable += payableUnits;
      } else {
        metrics.dailyDeliveryData[monthIndex + 1].push({ day: dayOfMonth, billable: isBillable ? payableUnits : 0, nonBillable: isNonBillable ? payableUnits : 0 });
      }

      if (delivery.driver_id) {
        const driverAppUser = appUserMap.get(delivery.driver_id);
        // A driver whose AppUser record no longer exists (e.g. Jas, 469 payable rows
        // May-June 2026) must still be named from the delivery itself instead of
        // landing in a phantom "Unknown Driver" bucket (owner report Dec 9 2026).
        const driverName = driverAppUser?.user_name || driverAppUser?.full_name || delivery.driver_name || 'Unknown Driver';
        let annualDriverEntry = metrics.driverData.find(d => d.driverId === delivery.driver_id);
        if (!annualDriverEntry) {
          annualDriverEntry = { name: driverName, driverId: delivery.driver_id, billable: 0, nonBillable: 0 };
          metrics.driverData.push(annualDriverEntry);
        }
        if (isBillable) annualDriverEntry.billable += payableUnits;
        else annualDriverEntry.nonBillable += payableUnits;

        if (!metrics.driverDataByMonth[monthIndex + 1]) metrics.driverDataByMonth[monthIndex + 1] = [];
        let monthlyDriverEntry = metrics.driverDataByMonth[monthIndex + 1].find(d => d.driverId === delivery.driver_id);
        if (!monthlyDriverEntry) {
          monthlyDriverEntry = { name: driverName, driverId: delivery.driver_id, billable: 0, nonBillable: 0 };
          metrics.driverDataByMonth[monthIndex + 1].push(monthlyDriverEntry);
        }
        if (isBillable) monthlyDriverEntry.billable += payableUnits;
        else monthlyDriverEntry.nonBillable += payableUnits;
        if (isOversizedCountable(delivery)) monthlyDriverEntry.oversizedDeliveries = (monthlyDriverEntry.oversizedDeliveries || 0) + 1;

        if (!metrics.dailyDriverData[monthIndex + 1]) metrics.dailyDriverData[monthIndex + 1] = {};
        if (!metrics.dailyDriverData[monthIndex + 1][delivery.driver_id]) metrics.dailyDriverData[monthIndex + 1][delivery.driver_id] = [];
        let dailyDriverEntry = metrics.dailyDriverData[monthIndex + 1][delivery.driver_id].find(d => d.day === dayOfMonth);
        if (!dailyDriverEntry) {
          dailyDriverEntry = { day: dayOfMonth, billable: 0, nonBillable: 0 };
          metrics.dailyDriverData[monthIndex + 1][delivery.driver_id].push(dailyDriverEntry);
        }
        if (isBillable) dailyDriverEntry.billable += payableUnits;
        else dailyDriverEntry.nonBillable += payableUnits;
        if (isOversizedCountable(delivery)) dailyDriverEntry.oversizedDeliveries = (dailyDriverEntry.oversizedDeliveries || 0) + 1;

        if (delivery.store_id) {
          if (!metrics.driverDataByStore[delivery.store_id]) metrics.driverDataByStore[delivery.store_id] = [];
          let storeDriverEntry = metrics.driverDataByStore[delivery.store_id].find(d => d.driverId === delivery.driver_id);
          if (!storeDriverEntry) {
            storeDriverEntry = { name: driverName, driverId: delivery.driver_id, billable: 0, nonBillable: 0 };
            metrics.driverDataByStore[delivery.store_id].push(storeDriverEntry);
          }
          if (isBillable) storeDriverEntry.billable += payableUnits;
          else storeDriverEntry.nonBillable += payableUnits;

          // driverStoreByMonth: per-month per-driver per-store counts for accurate grid filtering
          const m = monthIndex + 1;
          if (!metrics.driverStoreByMonth[m]) metrics.driverStoreByMonth[m] = {};
          if (!metrics.driverStoreByMonth[m][delivery.driver_id]) metrics.driverStoreByMonth[m][delivery.driver_id] = {};
          if (!metrics.driverStoreByMonth[m][delivery.driver_id][delivery.store_id]) {
            const s = storeMap.get(delivery.store_id);
            metrics.driverStoreByMonth[m][delivery.driver_id][delivery.store_id] = {
              storeId: delivery.store_id, abbreviation: s?.abbreviation, name: s?.name,
              color: s?.color, sortOrder: s?.sort_order, completed: 0, failed: 0, afterHours: 0, returned: 0
            };
          }
          const dsEntry = metrics.driverStoreByMonth[m][delivery.driver_id][delivery.store_id];
          // RETURNS COUNT AS DELIVERIES (owner rule Nov 3 2026): a return is a
          // finished delivery that came back to the store, so it must land in the
          // driver grid's completed count. Previously returns were dropped here,
          // which made the per-driver monthly grid read short (Robert Oct 2026:
          // 565 shown vs 577 payable). Kept out of storeDataByMonth so store
          // invoicing maths is unchanged.
          if (isCountableCompletedDelivery(delivery) || isCountableReturnDelivery(delivery)) dsEntry.completed++;
          if (isCountableReturnDelivery(delivery)) dsEntry.returned++;
          if (isCountableFailedDelivery(delivery)) dsEntry.failed++;
          if (isCountableAfterHoursPickup(delivery)) dsEntry.afterHours++;

          // driverStoreDaily: the same counts split by day, so the Admin Metrics
          // driver chart can draw one bar per store per day with a segment per
          // driver (owner request Dec 9 2026).
          if (!metrics.driverStoreDaily[m]) metrics.driverStoreDaily[m] = {};
          if (!metrics.driverStoreDaily[m][delivery.driver_id]) metrics.driverStoreDaily[m][delivery.driver_id] = {};
          if (!metrics.driverStoreDaily[m][delivery.driver_id][delivery.store_id]) metrics.driverStoreDaily[m][delivery.driver_id][delivery.store_id] = [];
          const dsdList = metrics.driverStoreDaily[m][delivery.driver_id][delivery.store_id];
          let dsdEntry = dsdList.find(e => e.day === dayOfMonth);
          if (!dsdEntry) {
            dsdEntry = { day: dayOfMonth, completed: 0, failed: 0, afterHours: 0, returned: 0 };
            dsdList.push(dsdEntry);
          }
          if (isCountableCompletedDelivery(delivery) || isCountableReturnDelivery(delivery)) dsdEntry.completed++;
          if (isCountableReturnDelivery(delivery)) dsdEntry.returned++;
          if (isCountableFailedDelivery(delivery)) dsdEntry.failed++;
          if (isCountableAfterHoursPickup(delivery)) dsdEntry.afterHours++;
        }
      }
    }

    if (delivery.store_id && store?.abbreviation) {
      const annualStoreEntry = metrics.storeData.find(s => s.storeId === delivery.store_id);
      if (annualStoreEntry) {
        if (isCountableCompletedDelivery(delivery)) annualStoreEntry.completed++;
        if (isCountableReturnDelivery(delivery)) annualStoreEntry.returned++;
        if (isCountableFailedDelivery(delivery)) annualStoreEntry.failed++;
        if (isCountableAfterHoursPickup(delivery)) annualStoreEntry.afterHours++;
        if (isInterStorePickupDelivery(delivery)) annualStoreEntry.interstorePickups++;
        if (isInterStoreDropOffDelivery(delivery)) annualStoreEntry.interstoreDropoffs++;
        if (isOversizedCountable(delivery)) {
          annualStoreEntry.oversizedDeliveries = (annualStoreEntry.oversizedDeliveries || 0) + 1;
          annualStoreEntry.oversized_extra_km = (annualStoreEntry.oversized_extra_km || 0) + calculateExtraKm(delivery);
        }
        if (isOversizedDelivery(delivery) && appFeeRate > 0 && wasPayingOnDeliveryDate && isAppFeePayableDelivery(delivery)) {
          annualStoreEntry.oversized_fees = (annualStoreEntry.oversized_fees || 0) + appFeeRate;
        }
      }

      if (!metrics.storeDataByMonth[monthIndex + 1]) metrics.storeDataByMonth[monthIndex + 1] = [];
      let monthlyStoreEntry = metrics.storeDataByMonth[monthIndex + 1].find(s => s.storeId === delivery.store_id);
      if (!monthlyStoreEntry) {
        monthlyStoreEntry = { abbreviation: store.abbreviation, name: store.name, storeId: delivery.store_id, completed: 0, failed: 0, afterHours: 0, afterHoursPickups: 0, afterHoursDeliveries: 0, returned: 0, interstorePickups: 0, interstoreDropoffs: 0, extra_km: 0, color: store.color, sortOrder: store.sort_order };
        metrics.storeDataByMonth[monthIndex + 1].push(monthlyStoreEntry);
      }
      if (isCountableCompletedDelivery(delivery)) monthlyStoreEntry.completed++;
      if (isCountableReturnDelivery(delivery)) monthlyStoreEntry.returned++;
      if (isCountableFailedDelivery(delivery)) monthlyStoreEntry.failed++;
      if (isInterStorePickupDelivery(delivery)) monthlyStoreEntry.interstorePickups++;
      if (isInterStoreDropOffDelivery(delivery)) monthlyStoreEntry.interstoreDropoffs++;
      if (isCountableAfterHoursPickup(delivery)) {
        monthlyStoreEntry.afterHours++;
        if (delivery.patient_id) monthlyStoreEntry.afterHoursDeliveries++;
        else monthlyStoreEntry.afterHoursPickups++;
      }
      if ((delivery.patient_id || isInterStoreDelivery(delivery)) && (isCountableCompletedDelivery(delivery) || isCountableFailedDelivery(delivery))) monthlyStoreEntry.extra_km += calculateExtraKm(delivery);
      if (isOversizedCountable(delivery)) {
        monthlyStoreEntry.oversizedDeliveries = (monthlyStoreEntry.oversizedDeliveries || 0) + 1;
        monthlyStoreEntry.oversized_extra_km = (monthlyStoreEntry.oversized_extra_km || 0) + calculateExtraKm(delivery);
      }
      if (isOversizedDelivery(delivery) && appFeeRate > 0 && wasPayingOnDeliveryDate && isAppFeePayableDelivery(delivery)) {
        monthlyStoreEntry.oversized_fees = (monthlyStoreEntry.oversized_fees || 0) + appFeeRate;
      }

      if (!metrics.dailyStoreData[monthIndex + 1]) metrics.dailyStoreData[monthIndex + 1] = {};
      if (!metrics.dailyStoreData[monthIndex + 1][delivery.store_id]) metrics.dailyStoreData[monthIndex + 1][delivery.store_id] = [];
      let dailyStoreEntry = metrics.dailyStoreData[monthIndex + 1][delivery.store_id].find(d => d.day === dayOfMonth);
      if (!dailyStoreEntry) {
        dailyStoreEntry = { day: dayOfMonth, completed: 0, failed: 0, afterHours: 0, afterHoursPickups: 0, afterHoursDeliveries: 0, returned: 0, interstorePickups: 0, interstoreDropoffs: 0, extra_km: 0, fees: 0 };
        metrics.dailyStoreData[monthIndex + 1][delivery.store_id].push(dailyStoreEntry);
      }
      if (isCountableCompletedDelivery(delivery)) dailyStoreEntry.completed++;
      if (isCountableReturnDelivery(delivery)) dailyStoreEntry.returned++;
      if (isCountableFailedDelivery(delivery)) dailyStoreEntry.failed++;
      if (isInterStorePickupDelivery(delivery)) dailyStoreEntry.interstorePickups++;
      if (isInterStoreDropOffDelivery(delivery)) dailyStoreEntry.interstoreDropoffs++;
      if (isCountableAfterHoursPickup(delivery)) {
        dailyStoreEntry.afterHours++;
        if (delivery.patient_id) dailyStoreEntry.afterHoursDeliveries++;
        else dailyStoreEntry.afterHoursPickups++;
      }
      if ((delivery.patient_id || isInterStoreDelivery(delivery)) && (isCountableCompletedDelivery(delivery) || isCountableFailedDelivery(delivery))) dailyStoreEntry.extra_km += calculateExtraKm(delivery);
      if (isOversizedCountable(delivery)) {
        dailyStoreEntry.oversizedDeliveries = (dailyStoreEntry.oversizedDeliveries || 0) + 1;
        dailyStoreEntry.oversized_extra_km = (dailyStoreEntry.oversized_extra_km || 0) + calculateExtraKm(delivery);
      }
      if (isOversizedDelivery(delivery) && appFeeRate > 0 && wasPayingOnDeliveryDate && isAppFeePayableDelivery(delivery)) {
        dailyStoreEntry.oversized_fees = (dailyStoreEntry.oversized_fees || 0) + appFeeRate;
      }
      // Add per-delivery fee to daily store entry — respects app_fee_history effective_date
      if (appFeeRate > 0 && wasPayingOnDeliveryDate && isAppFeePayableDelivery(delivery)) dailyStoreEntry.fees += appFeeRate;

      if (appFeeRate > 0 && wasPayingOnDeliveryDate && isAppFeePayableDelivery(delivery)) {
        storesPayingFeesSet.add(store.id);
        if (!storeMonthlyFees.has(store.id)) storeMonthlyFees.set(store.id, Array(12).fill(0));
        storeMonthlyFees.get(store.id)[monthIndex] += appFeeRate;
        metrics.storeFeeTotals.monthlyFees[monthIndex] += appFeeRate;
        metrics.storeFeeTotals.monthlyBillable[monthIndex] += 1;
        metrics.storeFeeTotals.total_fees_owed += appFeeRate;
        metrics.storeFeeTotals.total_billable_while_paying++;
      }
    }
  }

  for (const [storeId, monthlyFeesArray] of storeMonthlyFees.entries()) {
    const store = storeMap.get(storeId);
    if (store) {
      for (let m = 0; m < 12; m++) {
        if (!metrics.monthlyStoreData[m + 1]) metrics.monthlyStoreData[m + 1] = [];
        const existingEntry = metrics.storeDataByMonth[m + 1]?.find(s => s.storeId === storeId);
        if (existingEntry) metrics.monthlyStoreData[m + 1].push({ ...existingEntry, fees: monthlyFeesArray[m] });
        else metrics.monthlyStoreData[m + 1].push({ abbreviation: store.abbreviation, name: store.name, storeId: store.id, fees: monthlyFeesArray[m], completed: 0, color: store.color, sortOrder: store.sort_order });
      }
    }
  }

  for (let m = 1; m <= 12; m++) {
    const existingStores = new Set(metrics.monthlyStoreData[m]?.map(s => s.storeId) || []);
    (metrics.storeDataByMonth[m] || []).forEach(storeData => {
      if (!existingStores.has(storeData.storeId)) {
        if (!metrics.monthlyStoreData[m]) metrics.monthlyStoreData[m] = [];
        metrics.monthlyStoreData[m].push({ ...storeData, fees: 0 });
      }
    });

    metrics.monthlyStoreExtraKm[m] = (metrics.storeDataByMonth[m] || []).map((storeData) => ({
      storeId: storeData.storeId,
      abbreviation: storeData.abbreviation,
      name: storeData.name,
      storeAbbr: storeData.abbreviation,
      extra_km: storeData.extra_km || 0,
      color: storeData.color,
      sortOrder: storeData.sortOrder
    }));
  }

  metrics.monthlyData = Array(12).fill(null).map((_, index) => {
    const monthStores = metrics.monthlyStoreData[index + 1] || [];
    const billable = monthStores
      .filter((storeEntry) => (storeEntry.fees || 0) > 0)
      .reduce((sum, storeEntry) => sum + (storeEntry.completed || 0) + (storeEntry.failed || 0) + (storeEntry.afterHours || 0) + (storeEntry.returned || 0), 0);
    const nonBillable = monthStores
      .filter((storeEntry) => (storeEntry.fees || 0) <= 0)
      .reduce((sum, storeEntry) => sum + (storeEntry.completed || 0) + (storeEntry.failed || 0) + (storeEntry.afterHours || 0) + (storeEntry.returned || 0), 0);

    return {
      month: MONTH_NAMES[index],
      billable,
      nonBillable,
      total: billable + nonBillable
    };
  });

  metrics.yearTotals.billable = metrics.monthlyData.reduce((sum, month) => sum + (month.billable || 0), 0);
  metrics.yearTotals.nonBillable = metrics.monthlyData.reduce((sum, month) => sum + (month.nonBillable || 0), 0);
  // Count stores currently paying fees based on pays_app_fees field, not just those with deliveries in the period
  metrics.storeFeeTotals.stores_paying_fees = stores.filter(s => s.pays_app_fees === true).length;
  metrics.yearTotals.activeDrivers = new Set(appUsers.filter(au => au.app_roles && au.app_roles.includes('driver') && au.status === 'active').map(au => au.user_id)).size;
  return metrics;
}

function calculateEnvelopeMetrics(deliveries, stores) {
  const envelopeMetrics = { byStoreAndMonth: {}, yearTotals: { envelopeDeliveriesCount: 0, totalEnvelopeValue: 0, adjustedDeliveries: 0, actualDeliveries: 0 } };
  const envelopeRegex = /(\d{1,2})\s*Envelope/i;

  for (const delivery of deliveries) {
    if (!delivery || !delivery.store_id || !delivery.delivery_date) continue;
    const month = new Date(delivery.delivery_date).getMonth() + 1;
    const storeId = delivery.store_id;
    if (!envelopeMetrics.byStoreAndMonth[storeId]) envelopeMetrics.byStoreAndMonth[storeId] = {};
    if (!envelopeMetrics.byStoreAndMonth[storeId][month]) {
      envelopeMetrics.byStoreAndMonth[storeId][month] = { envelopeDeliveriesCount: 0, totalEnvelopeValue: 0, actualDeliveries: 0, adjustedDeliveries: 0 };
    }
    envelopeMetrics.byStoreAndMonth[storeId][month].actualDeliveries++;
    envelopeMetrics.yearTotals.actualDeliveries++;
    const match = (delivery.delivery_notes || '').match(envelopeRegex);
    if (match) {
      const val = parseInt(match[1], 10);
      if (!isNaN(val)) {
        envelopeMetrics.byStoreAndMonth[storeId][month].envelopeDeliveriesCount++;
        envelopeMetrics.byStoreAndMonth[storeId][month].totalEnvelopeValue += val;
        envelopeMetrics.yearTotals.envelopeDeliveriesCount++;
        envelopeMetrics.yearTotals.totalEnvelopeValue += val;
      }
    }
  }

  for (const storeId in envelopeMetrics.byStoreAndMonth) {
    for (const month in envelopeMetrics.byStoreAndMonth[storeId]) {
      const d = envelopeMetrics.byStoreAndMonth[storeId][month];
      d.adjustedDeliveries = d.actualDeliveries - d.envelopeDeliveriesCount + d.totalEnvelopeValue;
    }
  }
  envelopeMetrics.yearTotals.adjustedDeliveries = envelopeMetrics.yearTotals.actualDeliveries - envelopeMetrics.yearTotals.envelopeDeliveriesCount + envelopeMetrics.yearTotals.totalEnvelopeValue;
  return envelopeMetrics;
}