/**
 * projectionModelFit.js — the statistics behind the AI patient projections.
 *
 * Pure: no SDK, no Deno, no network. Given completed deliveries it returns, per
 * patient, the numbers the client needs to project a cadence: how many deliveries,
 * the median gap between them, how spread those gaps are (median absolute
 * deviation), which weekday dominates and how strongly, and the last delivery.
 *
 * The DECISIONS (blending the patient's recurrence flag with these numbers, and
 * deciding whether a patient is due) deliberately live on the client in
 * src/components/utils/aiProjectionModel.js so there is exactly one copy of that
 * logic. This file only measures.
 */

const MS_DAY = 86400000;

const median = (values) => {
  const arr = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
};

const medianAbsoluteDeviation = (values, med) => {
  if (!Number.isFinite(med)) return null;
  const devs = values.filter((v) => Number.isFinite(v)).map((v) => Math.abs(v - med));
  return median(devs);
};

const dayIndex = (dateStr) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d.getUTCDay();
};

const daysBetween = (a, b) => {
  const da = new Date(`${a}T00:00:00Z`);
  const dbb = new Date(`${b}T00:00:00Z`);
  if (Number.isNaN(da.getTime()) || Number.isNaN(dbb.getTime())) return null;
  return Math.round((dbb - da) / MS_DAY);
};

/**
 * @param {Array} deliveries — completed deliveries with patient_id + delivery_date
 * @param {number} windowDays
 * @param {{from:string,to:string}} window
 * @param {string} fittedAt — ISO timestamp
 */
export function fitProjectionModel({ deliveries, windowDays, window, fittedAt }) {
  const byPatient = new Map();
  let used = 0;
  for (const d of deliveries || []) {
    const pid = d?.patient_id;
    const date = d?.delivery_date;
    if (!pid || !date) continue;
    const status = String(d?.status || '').toLowerCase();
    // Only what actually happened at the door counts as a delivery in the
    // patient's rhythm; a failed or cancelled stop is not a cadence.
    if (status && status !== 'completed') continue;
    if (!byPatient.has(pid)) byPatient.set(pid, new Set());
    byPatient.get(pid).add(String(date).slice(0, 10));
    used += 1;
  }

  const patients = {};
  const allGaps = [];
  for (const [pid, dateSet] of byPatient.entries()) {
    const dates = [...dateSet].sort();
    if (dates.length < 2) continue; // one visit is not a cadence
    const gaps = [];
    for (let i = 1; i < dates.length; i += 1) {
      const gap = daysBetween(dates[i - 1], dates[i]);
      if (Number.isFinite(gap) && gap > 0) gaps.push(gap);
    }
    if (!gaps.length) continue;
    const g = median(gaps);
    const mad = medianAbsoluteDeviation(gaps, g);
    // Share of gaps that land within 2 days of the median. On 3-4 gaps the MAD is
    // a poor consistency signal (one wild gap barely moves the median), so this is
    // what the client trusts when deciding whether a cadence is real.
    const hits = gaps.filter((x) => Math.abs(x - g) <= 2).length;
    const h = Math.round((hits / gaps.length) * 100) / 100;
    const dowCounts = [0, 0, 0, 0, 0, 0, 0];
    for (const date of dates) {
      const idx = dayIndex(date);
      if (idx != null) dowCounts[idx] += 1;
    }
    const maxCount = Math.max(...dowCounts);
    const w = dowCounts.indexOf(maxCount);
    const s = Math.round((maxCount / dates.length) * 100) / 100;
    // Compact row, not an object: a year of history across thousands of patients
    // otherwise makes this AppSettings value several hundred KB of repeated keys.
    // Order: [deliveries, medianGap, mad, hitShare, dominantDow, dowShare, lastDate]
    patients[pid] = [
      dates.length,
      Math.round(g * 10) / 10,
      Number.isFinite(mad) ? Math.round(mad * 10) / 10 : null,
      h,
      w,
      s,
      dates[dates.length - 1],
    ];
    allGaps.push(...gaps);
  }

  return {
    version: 1,
    fitted_at: fittedAt || new Date().toISOString(),
    days: windowDays,
    window: window || null,
    patients,
    samples: {
      patients: Object.keys(patients).length,
      deliveries: used,
      gaps: allGaps.length,
    },
    global: {
      medianGap: median(allGaps),
      patientsWithHistory: Object.keys(patients).length,
    },
  };
}
