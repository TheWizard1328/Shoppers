/**
 * aiProjectionModel.js — the learned half of patient projections.
 *
 * OWNER DIRECTION (Dec 22 2026): "could we do the same thing but for the patient
 * projections on the add to Route form. And use the update projections button with
 * a tap to hold the switch between our in-app hard coded projection manager and
 * this AI model" and then "it will also take into account the actual patient
 * recurring settings too as a starting point" plus "there are many patients that
 * I know of that have or supposed to have reoccurring patterns but dispatchers and
 * drivers have not yet made the effort to Mark the reoccurrence pattern which is
 * why we have the admin utilities section that also flags these kind of
 * reoccurrence patterns as well which the AI model could technically piggyback off
 * of because of the data it's already got".
 *
 * So the model is a PRIOR + EVIDENCE blend, never a replacement for the flags:
 *   prior    = the patient's own recurrence flag (daily / weekly <day> / bi-weekly
 *              / x4 / monthly / bi-monthly), which is what the hard-coded manager
 *              trusts outright today.
 *   evidence = the gaps actually observed between that patient's deliveries, the
 *              same history Admin Utilities' scanPatientHistoryForStore reads.
 * With few deliveries the flag wins (it is worth PRIOR_WEIGHT observations); with
 * many consistent ones the observed cadence wins, so a patient marked "weekly
 * Monday" who is really delivered every 9 days projects on the 9-day rhythm.
 *
 * A patient with NO flag but a consistent history is a candidate too — that is the
 * population the owner described as "supposed to have recurring patterns" that
 * nobody marked. Those rows are marked learned so the panel can label them.
 *
 * Pure module: no SDK, no DB, no React. Everything here is testable in Node.
 */

// A flag is worth this many observations against the measured gaps.
export const PRIOR_WEIGHT = 3;
// Learned-only patients (no flag at all) need this much history before they are
// allowed into the projections list at all.
export const LEARNED_MIN_SAMPLES = 4;
export const LEARNED_MIN_CONFIDENCE = 65;
// A cadence is only "real" when most gaps land within a couple of days of the median.
const MIN_HIT_SHARE = 0.7;
// A measured cadence only beats the flag once the history is this consistent.
const MAX_MAD_RATIO = 0.45;

const DOW_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DOW_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Read one patient's measurements out of the fitted model. Rows are stored compact
 * (see projectionModelFit.js) to keep the AppSettings value small; an older
 * object-shaped row is still understood.
 */
export function modelEntry(model, patientId) {
  const raw = model?.patients?.[patientId];
  if (!raw) return null;
  if (Array.isArray(raw)) {
    return { n: raw[0], g: raw[1], d: raw[2], h: raw[3], w: raw[4], s: raw[5], l: raw[6] };
  }
  return raw;
}

/** The patient's own recurrence flag, in the same precedence the hard-coded
 *  manager uses (weekly day flags beat bi-weekly/x4, exactly as before). */
export function flagPrior(patient) {
  if (!patient) return null;
  if (patient.recurring_daily) return { interval: 1, dow: null, key: 'recurring_daily', label: 'Daily' };
  const dowIdx = DOW_KEYS.findIndex((d) => patient[`recurring_weekly_${d}`]);
  if (dowIdx >= 0 && !patient.recurring_biweekly && !patient.recurring_weekly_x4) {
    return { interval: 7, dow: dowIdx, key: `recurring_weekly_${DOW_KEYS[dowIdx]}`, label: `Weekly (${DOW_LABELS[dowIdx]})` };
  }
  if (patient.recurring_biweekly) return { interval: 14, dow: dowIdx >= 0 ? dowIdx : null, key: 'recurring_biweekly', label: 'Bi-Weekly' };
  if (patient.recurring_weekly_x4) return { interval: 28, dow: dowIdx >= 0 ? dowIdx : null, key: 'recurring_weekly_x4', label: 'x4 Weeks' };
  if (patient.recurring_monthly) return { interval: 30, dow: null, key: 'recurring_monthly', label: 'Monthly' };
  if (patient.recurring_bimonthly) return { interval: 60, dow: null, key: 'recurring_bimonthly', label: 'Bi-Monthly' };
  // A bare 'recurring' patient has no cadence at all; history is the only signal.
  if (patient.recurring) return { interval: 7, dow: null, key: 'recurring', label: 'Recurring', weak: true };
  return null;
}

/** The label the rest of the projection pipeline keys off (cycle windows and the
 *  "2 rotations" rule both read these exact strings). */
export function frequencyLabelForInterval(interval) {
  if (!Number.isFinite(interval) || interval <= 0) return 'Recurring';
  if (interval < 2) return 'Daily';
  if (interval < 11) return 'Weekly';
  if (interval < 21) return 'Bi-Weekly';
  // x4 is 28 days and monthly is 30, so the split sits at 29 — otherwise a monthly
  // patient is read as x4 and the cycle-window rule hides them two days too early.
  if (interval < 29) return 'x4 Weeks';
  if (interval < 45) return 'Monthly';
  return 'Bi-Monthly';
}

/** How much the measured history can be trusted, 0-100. */
export function historyConfidence(entry) {
  const n = Number(entry?.n) || 0;
  if (n < 2) return 0;
  // Prefer the measured share of gaps near the median; fall back to 1 - mad/gap
  // for models fitted before that field existed.
  const gap = Number(entry?.g);
  const mad = Number(entry?.d);
  const hitShare = Number(entry?.h);
  const consistency = Number.isFinite(hitShare)
    ? Math.max(0, Math.min(1, hitShare))
    : (Number.isFinite(gap) && gap > 0 && Number.isFinite(mad)
      ? Math.max(0, 1 - Math.min(1, mad / gap))
      : 0);
  const volume = Math.min(1, n / 8);
  return Math.round((0.6 * consistency + 0.4 * volume) * 100);
}

/** Is the measured history tight enough to out-vote the flag? */
const historyIsUsable = (entry, measured) => {
  const hitShare = Number(entry?.h);
  if (Number.isFinite(hitShare)) return hitShare >= MIN_HIT_SHARE;
  const mad = Number(entry?.d);
  if (Number.isFinite(mad) && measured > 0) return mad <= measured * MAX_MAD_RATIO;
  return true;
};

/**
 * The projected cadence for one patient: flag prior shrunk toward the measured
 * median gap. Returns null when there is neither a flag nor usable history.
 */
export function projectedCadence(patient, entry) {
  const prior = flagPrior(patient);
  const n = Number(entry?.n) || 0;
  const measured = Number(entry?.g);
  const hasMeasured = n >= 2 && Number.isFinite(measured) && measured > 0;
  const confidence = historyConfidence(entry);

  if (!prior && !hasMeasured) return null;
  // History that is all over the place (mad more than 45% of the median) is not a
  // cadence; keep the flag's own interval and let confidence stay low.
  const measuredUsable = hasMeasured && historyIsUsable(entry, measured);

  let interval;
  if (prior && measuredUsable && !prior.weak) {
    interval = (prior.interval * PRIOR_WEIGHT + measured * n) / (PRIOR_WEIGHT + n);
  } else if (prior && !measuredUsable) {
    interval = prior.interval;
  } else if (measuredUsable) {
    interval = measured;
  } else if (prior) {
    interval = prior.interval;
  } else {
    return null;
  }

  // Weekday habit: the flag's own day first, else the day the history favours.
  const flagDow = prior && Number.isInteger(prior.dow) ? prior.dow : null;
  const histDow = Number.isInteger(entry?.w) ? entry.w : null;
  const histShare = Number(entry?.s) || 0;
  const dow = flagDow != null
    ? flagDow
    : (histDow != null && histShare >= 0.6 && n >= 3 ? histDow : null);

  return {
    prior,
    interval: Math.round(interval * 10) / 10,
    dow,
    confidence,
    samples: n,
    measuredGap: hasMeasured ? measured : null,
    measuredUsable,
    learnedOnly: !prior,
  };
}

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Decide one patient for one selected date.
 *
 * expectedNext = last delivery + projected cadence, nudged onto the patient's
 * weekday when there is one, then due once the selected date reaches it (minus a
 * small grace so a slightly-early day still surfaces). A confident cadence gets a
 * 1-day grace; a thin or noisy one gets 2, because being early costs nothing while
 * missing a genuinely due patient does.
 */
export function decideAiProjection({ patient, entry, lastDateStr, selectedDate }) {
  const cadence = projectedCadence(patient, entry);
  if (!cadence) return null;

  const selected = selectedDate instanceof Date ? selectedDate : new Date(`${selectedDate}T00:00:00`);
  if (Number.isNaN(selected.getTime())) return null;

  const last = lastDateStr ? new Date(`${lastDateStr}T00:00:00`) : null;
  const daysSinceLast = last && !Number.isNaN(last.getTime())
    ? Math.floor((selected - last) / 86400000)
    : null;

  // No delivery on record: a flagged patient is due (same as the hard-coded
  // manager). A learned-only patient has nothing to project from.
  if (daysSinceLast === null) {
    if (cadence.learnedOnly) return null;
    return {
      due: true,
      cadence,
      expectedNext: null,
      daysSinceLast: null,
      slackDays: 2,
      frequency: canonicalFrequency(cadence),
      label: cadence.prior?.label || frequencyLabelForInterval(cadence.interval),
      learned: cadence.learnedOnly,
    };
  }

  if (daysSinceLast < 0) {
    return { due: false, cadence, expectedNext: null, daysSinceLast, slackDays: 0, frequency: canonicalFrequency(cadence), label: cadence.prior?.label || null, learned: cadence.learnedOnly };
  }

  let expected = new Date(last.getTime() + Math.round(cadence.interval) * 86400000);
  if (cadence.dow != null) {
    // Move onto the preferred weekday, but never more than 3 days away from the
    // pure interval, so a monthly cadence cannot drag a patient a week early.
    const shift = (cadence.dow - expected.getDay() + 7) % 7;
    const back = shift > 3 ? shift - 7 : shift;
    expected = new Date(expected.getTime() + back * 86400000);
  }

  // Early allowance. The hard-coded manager shows a patient a few days before the
  // date (monthly at 27 days, x4 at 25, bi-monthly at 57), and the owner is used to
  // that lead time, so the model keeps it: 10% of the cadence, 1-3 days, and 2 days
  // flat when the history is too thin to be sure.
  const slackDays = cadence.confidence >= 60
    ? Math.max(1, Math.min(3, Math.round(cadence.interval * 0.1)))
    : 2;
  const dueAt = new Date(expected.getTime() - slackDays * 86400000);

  return {
    due: selected >= dueAt,
    cadence,
    expectedNext: dayKey(expected),
    daysSinceLast,
    slackDays,
    frequency: canonicalFrequency(cadence),
    label: cadence.learnedOnly ? `${frequencyLabelForInterval(cadence.interval)} (learned)` : (cadence.prior?.label || frequencyLabelForInterval(cadence.interval)),
    learned: cadence.learnedOnly,
  };
}

/**
 * The frequency string the rest of the pipeline keys on. A bare 'recurring' flag
 * with no usable history stays 'Recurring' (no cadence to cycle on, exactly as the
 * hard-coded manager treats it today).
 */
export function canonicalFrequency(cadence) {
  if (!cadence) return 'Recurring';
  if (cadence.prior?.weak && !cadence.measuredUsable) return 'Recurring';
  return frequencyLabelForInterval(cadence.interval);
}

/** Is this patient allowed in the list at all under the AI engine? */
export function aiCandidate(patient, entry) {
  const cadence = projectedCadence(patient, entry);
  if (!cadence) return false;
  if (!cadence.learnedOnly) return true; // a flag always earns a place, as today
  // No flag: only a consistent, well-sampled history earns one — the patients the
  // owner says are "supposed to have recurring patterns" but were never marked.
  return cadence.samples >= LEARNED_MIN_SAMPLES && cadence.confidence >= LEARNED_MIN_CONFIDENCE;
}

/** Compact human summary for logs. */
export function describeAiModel(model) {
  if (!model) return 'no model';
  const count = Object.keys(model.patients || {}).length;
  return `${count} patients, fitted ${model.fitted_at || 'never'} over ${model.days || '?'} days`;
}
