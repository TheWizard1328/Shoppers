/**
 * Store scoping for Admin Metrics (owner request, Robert Dec 8 2026).
 *
 * Every figure in the metrics payload already arrives broken down per store, so
 * selecting a subset of stores is a filter plus a re-sum, not another backend
 * call. This narrows every per-store structure and rebuilds the city-wide
 * aggregates from the surviving rows using the same formulas
 * getAdminMetricsAndPayrollData uses, so a one-store selection reads exactly
 * like that store's own numbers instead of a proportion of the city.
 *
 * A null selection means "all stores" and the payload passes through untouched;
 * an empty array means the owner cleared every store and everything reads zero.
 *
 * Known limit: the payload has no per-store, per-driver fee or extra-km split.
 * driverStoreByMonth only carries completed / failed / afterHours, so with a
 * subset picked the driver chart is built from those counts (billable = finished
 * plus after-hours, non-billable = failed). Its fee and extra-km modes have
 * nothing to show for a subset.
 */

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const rowStoreId = (row) => row?.storeId || row?.store_id || null;
const rowAbbr = (row) => row?.abbreviation || row?.storeAbbr || null;
const rowUnits = (row) =>
  (row?.completed || 0) + (row?.failed || 0) + (row?.afterHours || 0) + (row?.returned || 0);

/** Keep rows whose store is selected. Rows normally carry storeId; the fee rows sometimes only carry an abbreviation. */
const filterRows = (rows, keep, abbrs) =>
  (rows || []).filter((row) => {
    const id = rowStoreId(row);
    if (id) return keep.has(id);
    const abbr = rowAbbr(row);
    return abbr ? abbrs.has(abbr) : false;
  });

/** { [month]: rows[] } -> same shape, filtered */
const filterMonthRows = (byMonth, keep, abbrs) => {
  const out = {};
  Object.entries(byMonth || {}).forEach(([month, rows]) => {
    out[month] = filterRows(rows, keep, abbrs);
  });
  return out;
};

/** { storeId: value } -> same shape, filtered */
const pickStoreKeys = (map, keep) => {
  const out = {};
  Object.entries(map || {}).forEach(([storeId, value]) => {
    if (keep.has(storeId)) out[storeId] = value;
  });
  return out;
};

/** { [month]: { [storeId]: value } } -> same shape, filtered */
const filterMonthStoreKeys = (byMonth, keep) => {
  const out = {};
  Object.entries(byMonth || {}).forEach(([month, storeMap]) => {
    out[month] = pickStoreKeys(storeMap, keep);
  });
  return out;
};

/** { [month]: { [driverId]: { [storeId]: row } } } -> same shape, filtered */
const filterDriverStoreByMonth = (byMonth, keep) => {
  const out = {};
  Object.entries(byMonth || {}).forEach(([month, driverMap]) => {
    const nextDrivers = {};
    Object.entries(driverMap || {}).forEach(([driverId, storeMap]) => {
      const nextStores = pickStoreKeys(storeMap, keep);
      if (Object.keys(nextStores).length) nextDrivers[driverId] = nextStores;
    });
    out[month] = nextDrivers;
  });
  return out;
};

export function scopeMetricsToStores(raw, selectedStoreIds) {
  if (!raw) return raw;
  // null / undefined = every store (payload passes through untouched).
  // An empty ARRAY is a deliberate "no stores selected", which yields empty figures.
  if (!Array.isArray(selectedStoreIds)) return raw;
  const ids = selectedStoreIds.filter(Boolean);
  const keep = new Set(ids);

  // Abbreviations of the selected stores, needed for rows that only carry one.
  const abbrs = new Set();
  const collectAbbrs = (rows) => {
    (rows || []).forEach((row) => {
      if (keep.has(rowStoreId(row)) && rowAbbr(row)) abbrs.add(rowAbbr(row));
    });
  };
  collectAbbrs(raw.storeData);
  Object.values(raw.storeDataByMonth || {}).forEach(collectAbbrs);
  Object.values(raw.monthlyStoreData || {}).forEach(collectAbbrs);
  Object.values(raw.monthlyStoreFees || {}).forEach(collectAbbrs);

  const storeData = filterRows(raw.storeData, keep, abbrs);
  const storeDataByMonth = filterMonthRows(raw.storeDataByMonth, keep, abbrs);
  const monthlyStoreData = filterMonthRows(raw.monthlyStoreData, keep, abbrs);
  const monthlyStoreFees = filterMonthRows(raw.monthlyStoreFees, keep, abbrs);
  const monthlyStoreExtraKm = filterMonthRows(raw.monthlyStoreExtraKm, keep, abbrs);
  const dailyStoreData = filterMonthStoreKeys(raw.dailyStoreData, keep);
  const driverDataByStore = pickStoreKeys(raw.driverDataByStore, keep);
  const driverStoreByMonth = filterDriverStoreByMonth(raw.driverStoreByMonth, keep);

  // Monthly billable / non-billable split: same rule as the backend, a store-month
  // counts as billable when it accrued app fees.
  const monthlyData = MONTH_NAMES.map((month, index) => {
    const rows = monthlyStoreData[index + 1] || [];
    let billable = 0;
    let nonBillable = 0;
    rows.forEach((row) => {
      const units = rowUnits(row);
      if ((row.fees || 0) > 0) billable += units;
      else nonBillable += units;
    });
    return { month, billable, nonBillable, total: billable + nonBillable };
  });

  // Per-day city totals rebuilt from the selected stores' daily rows.
  const dailyDeliveryData = {};
  for (let m = 1; m <= 12; m += 1) {
    const billableStoreIds = new Set(
      (monthlyStoreData[m] || []).filter((row) => (row.fees || 0) > 0).map((row) => rowStoreId(row))
    );
    const days = new Map();
    Object.entries(dailyStoreData[m] || {}).forEach(([storeId, storeDays]) => {
      const isBillable = billableStoreIds.has(storeId);
      (storeDays || []).forEach((entry) => {
        const units = rowUnits(entry);
        const current = days.get(entry.day) || { day: entry.day, billable: 0, nonBillable: 0, adjustedDeliveries: 0 };
        if (isBillable) current.billable += units;
        else current.nonBillable += units;
        current.adjustedDeliveries = current.billable + current.nonBillable;
        days.set(entry.day, current);
      });
    });
    dailyDeliveryData[m] = Array.from(days.values()).sort((a, b) => a.day - b.day);
  }

  // Real driver names. driverStoreByMonth rows carry the STORE's name in `name`
  // (the backend fills it from the store record), so the name must come from the
  // driver-keyed structures or the driver dropdown lists stores.
  const driverNames = new Map();
  const rememberName = (driverId, name) => {
    if (!driverId || !name || driverNames.has(driverId)) return;
    driverNames.set(driverId, name);
  };
  (raw.driverData || []).forEach((driver) => rememberName(driver?.driverId, driver?.name));
  Object.values(raw.driverDataByMonth || {}).forEach((rows) => {
    (rows || []).forEach((driver) => rememberName(driver?.driverId, driver?.name));
  });
  Object.values(raw.driverDataByStore || {}).forEach((rows) => {
    (rows || []).forEach((driver) => rememberName(driver?.driverId, driver?.name));
  });
  Object.values(raw.dailyDriverData || {}).forEach((byDriver) => {
    Object.entries(byDriver || {}).forEach(([driverId, entries]) => {
      const named = (entries || []).find((entry) => entry?.name);
      rememberName(driverId, named?.name);
    });
  });
  const driverName = (driverId) => driverNames.get(driverId) || driverId;

  // Per-driver figures rebuilt from driverStoreByMonth (the only structure that is
  // both per store and per driver, and the one the summary merge preserves).
  const driverTotals = new Map();
  const dailyDriverData = {};
  for (let m = 1; m <= 12; m += 1) {
    const perDriver = {};
    Object.entries(driverStoreByMonth[m] || {}).forEach(([driverId, storeMap]) => {
      Object.values(storeMap || {}).forEach((row) => {
        const billable = (row.completed || 0) + (row.afterHours || 0);
        const nonBillable = row.failed || 0;
        const year = driverTotals.get(driverId) || { driverId, name: driverName(driverId), billable: 0, nonBillable: 0 };
        year.billable += billable;
        year.nonBillable += nonBillable;
        driverTotals.set(driverId, year);
        const month = perDriver[driverId] || { driverId, name: driverName(driverId), billable: 0, nonBillable: 0 };
        month.billable += billable;
        month.nonBillable += nonBillable;
        perDriver[driverId] = month;
      });
    });
    dailyDriverData[m] = {};
    Object.entries(perDriver).forEach(([driverId, totals]) => {
      dailyDriverData[m][driverId] = [{ day: 0, billable: totals.billable, nonBillable: totals.nonBillable }];
    });
  }

  // Fee totals: fees are already per store-month, so the sum is exact.
  const monthlyFees = Array(12).fill(0);
  const payingStoreIds = new Set();
  for (let m = 1; m <= 12; m += 1) {
    (monthlyStoreData[m] || []).forEach((row) => {
      const fees = row.fees || 0;
      monthlyFees[m - 1] += fees;
      if (fees > 0) payingStoreIds.add(rowStoreId(row));
    });
  }
  const totalFees = monthlyFees.reduce((sum, value) => sum + value, 0);
  const feeRate = raw.storeFeeTotals?.app_fee_rate || 0;
  const storeFeeTotals = {
    ...(raw.storeFeeTotals || {}),
    total_fees_owed: totalFees,
    monthlyFees,
    monthly_fees: monthlyFees,
    stores_paying_fees: payingStoreIds.size,
    total_stores: keep.size,
    active_stores: keep.size,
    total_billable_while_paying: feeRate > 0 ? Math.round(totalFees / feeRate) : 0,
  };

  // Envelopes are per store and month too.
  const envelopeByStore = pickStoreKeys(raw.envelopeMetrics?.byStoreAndMonth, keep);
  const envelopeYearTotals = {
    envelopeDeliveriesCount: 0,
    totalEnvelopeValue: 0,
    adjustedDeliveries: 0,
    actualDeliveries: 0,
  };
  Object.values(envelopeByStore).forEach((months) => {
    Object.values(months || {}).forEach((row) => {
      envelopeYearTotals.envelopeDeliveriesCount += row?.envelopeDeliveriesCount || 0;
      envelopeYearTotals.totalEnvelopeValue += row?.totalEnvelopeValue || 0;
      envelopeYearTotals.adjustedDeliveries += row?.adjustedDeliveries || 0;
      envelopeYearTotals.actualDeliveries += row?.actualDeliveries || 0;
    });
  });

  const activeDriverIds = new Set();
  for (let m = 1; m <= 12; m += 1) {
    Object.keys(driverStoreByMonth[m] || {}).forEach((driverId) => activeDriverIds.add(driverId));
  }

  const yearTotals = {
    ...(raw.yearTotals || {}),
    billable: monthlyData.reduce((sum, month) => sum + month.billable, 0),
    nonBillable: monthlyData.reduce((sum, month) => sum + month.nonBillable, 0),
    activeDrivers: activeDriverIds.size,
  };

  return {
    ...raw,
    storeData,
    storeDataByMonth,
    monthlyStoreData,
    monthlyStoreFees,
    monthlyStoreExtraKm,
    dailyStoreData,
    dailyDeliveryData,
    dailyDriverData,
    driverData: Array.from(driverTotals.values()),
    driverDataByStore,
    driverStoreByMonth,
    monthlyData,
    yearTotals,
    storeFeeTotals,
    envelopeMetrics: {
      ...(raw.envelopeMetrics || {}),
      byStoreAndMonth: envelopeByStore,
      yearTotals: envelopeYearTotals,
    },
  };
}

export default scopeMetricsToStores;
