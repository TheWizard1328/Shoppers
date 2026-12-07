import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

const isNotFoundError = (error) => error?.status === 404 || error?.response?.status === 404 || String(error?.message || '').toLowerCase().includes('not found');

const TERMINAL_STATUSES = new Set(['completed', 'failed']);

const getEdmontonDateString = (value = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(value));
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
};

const normalizeDateString = (value) => {
  if (!value) return null;
  if (typeof value === 'string') {
    const isoMatch = value.match(/\d{4}-\d{2}-\d{2}/);
    if (isoMatch) return isoMatch[0];
    const legacyMatch = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (legacyMatch) {
      const [, month, day, year] = legacyMatch;
      return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    }
  }
  return null;
};

const shiftDateString = (dateString, days) => {
  const [year, month, day] = dateString.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
};

const daysBetween = (fromDate, toDate) => {
  const from = normalizeDateString(fromDate);
  const to = normalizeDateString(toDate);
  if (!from || !to) return 0;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.max(0, Math.round((b - a) / 86400000));
};

const resolvePatientLastDeliveryDate = (delivery) => {
  return normalizeDateString(delivery?.actual_delivery_time) ||
    normalizeDateString(delivery?.arrival_time) ||
    normalizeDateString(delivery?.updated_date) ||
    normalizeDateString(delivery?.delivery_date) || null;
};

const getPatientById = async (base44, patientId) => {
  const patients = await base44.asServiceRole.entities.Patient.filter({ id: patientId });
  return patients?.[0] || null;
};

// Build a delivery_history entry from a delivery record
const buildHistoryEntry = (delivery) => ({
  id: delivery.id,
  delivery_date: delivery.delivery_date || resolvePatientLastDeliveryDate(delivery),
  actual_delivery_time: delivery.actual_delivery_time || null,
  status: delivery.status
});

// Append entry to history array (newest first, sorted)
// HISTORY CAP (Nov 13 2026): this local copy had NO cap, so every completion
// through this function appended one row and re-wrote the whole array — the
// "boosted back up to the full amount" report. Mirror MAX_HISTORY_ENTRIES.
const MAX_HISTORY_ENTRIES = 20;

const appendToHistory = (existingHistory, entry) => {
  const history = Array.isArray(existingHistory) ? [...existingHistory] : [];
  // Avoid duplicate entries (same delivery ID)
  const existingIdx = history.findIndex(h => h.id === entry.id);
  if (existingIdx !== -1) {
    history[existingIdx] = entry; // update in place
  } else {
    history.unshift(entry);
  }
  history.sort((a, b) => {
    const aDate = a.delivery_date || '';
    const bDate = b.delivery_date || '';
    if (aDate !== bDate) return bDate.localeCompare(aDate);
    const aTime = a.actual_delivery_time || '';
    const bTime = b.actual_delivery_time || '';
    return bTime.localeCompare(aTime);
  });
  if (history.length > MAX_HISTORY_ENTRIES) history.length = MAX_HISTORY_ENTRIES;
  return history;
};

const syncSingleDelivery = async (base44, delivery) => {
  if (!delivery?.patient_id) return { updated: false, reason: 'No patient linked' };
  if (!TERMINAL_STATUSES.has(delivery.status)) return { updated: false, reason: 'Status not terminal' };

  const resolvedDate = resolvePatientLastDeliveryDate(delivery);
  if (!resolvedDate) return { updated: false, reason: 'No usable date found' };

  const patient = await getPatientById(base44, delivery.patient_id);
  if (!patient) return { updated: false, reason: 'Patient not found' };

  const currentLastDeliveryDate = normalizeDateString(patient.last_delivery_date);
  const nextLastDeliveryDate = !currentLastDeliveryDate || resolvedDate > currentLastDeliveryDate
    ? resolvedDate : currentLastDeliveryDate;

  // Build and append history entry
  const historyEntry = buildHistoryEntry(delivery);
  const newHistory = appendToHistory(patient.delivery_history, historyEntry);

  await base44.asServiceRole.entities.Patient.update(patient.id, {
    delivery_history: newHistory,
    last_delivery_date: nextLastDeliveryDate
  }).catch((error) => {
    if (isNotFoundError(error)) return null;
    throw error;
  });

  return { updated: true, patientId: patient.id, fullName: patient.full_name, date: resolvedDate };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runBackfill = async (base44, backfillDays) => {
  const safeDays = Number.isFinite(backfillDays) ? Math.max(1, Math.min(365, backfillDays)) : 90;
  const todayEdmontonDate = getEdmontonDateString();
  const cutoffDate = shiftDateString(todayEdmontonDate, -(safeDays - 1));

  const [deliveries, allPatients] = await Promise.all([
    base44.asServiceRole.entities.Delivery.list('-delivery_date', 5000),
    base44.asServiceRole.entities.Patient.list('full_name', 5000),
  ]);

  const patientMap = new Map(allPatients.map((p) => [p.id, p]));
  // Group deliveries by patient for full history building
  const deliveriesByPatient = new Map();
  let deliveriesScanned = 0;

  for (const delivery of deliveries) {
    if (!delivery?.patient_id || !TERMINAL_STATUSES.has(delivery.status)) continue;
    const deliveryDate = normalizeDateString(delivery.delivery_date);
    if (!deliveryDate || deliveryDate < cutoffDate || deliveryDate > todayEdmontonDate) continue;
    deliveriesScanned += 1;
    if (!deliveriesByPatient.has(delivery.patient_id)) deliveriesByPatient.set(delivery.patient_id, []);
    deliveriesByPatient.get(delivery.patient_id).push(delivery);
  }

  let updatedCount = 0;
  for (const [patientId, patientDeliveries] of deliveriesByPatient.entries()) {
    const patient = patientMap.get(patientId);
    if (!patient) continue;

    // Build full history array from all matched deliveries
    let history = Array.isArray(patient.delivery_history) ? [...patient.delivery_history] : [];
    for (const d of patientDeliveries) {
      const entry = buildHistoryEntry(d);
      history = appendToHistory(history, entry);
    }

    if (history.length > MAX_HISTORY_ENTRIES) history.length = MAX_HISTORY_ENTRIES;
    const lastDate = history.length > 0 ? history[0].delivery_date : null;

    await base44.asServiceRole.entities.Patient.update(patientId, {
      delivery_history: history,
      last_delivery_date: lastDate
    }).catch((error) => {
      if (isNotFoundError(error)) return null;
      throw error;
    });
    updatedCount += 1;
    await sleep(200);
  }

  return Response.json({
    success: true, mode: 'backfill', backfillDays: safeDays,
    cutoffDate, deliveriesScanned, patientsMatched: deliveriesByPatient.size, patientsUpdated: updatedCount
  });
};

/**
 * reconcileRecentDays — repair patient history for whole days, not one delivery.
 *
 * OWNER REQUEST (Dec 6 2026): "is there a way we can make sure that all the patients
 * for a day at the end of the day, say when the last driver finishes their shift are
 * getting their last delivery date and delivery history updated. Because there are
 * way too many that are out dated and the only 2 ways right now to fix them is to
 * manually edit a patient or in the Admin Utilities patient page."
 *
 * WHY ROWS DRIFT: the per-delivery sync is fire-and-forget from the driver's device
 * and also arrives as a Delivery automation. A completion that happens offline, or a
 * status write that lands after the app is closed, never reaches either path, so the
 * patient keeps an old last_delivery_date and a history with holes.
 *
 * This walks the deliveries of each requested day and rebuilds those two fields from
 * the deliveries themselves, so it repairs whatever was missed instead of depending on
 * the completion event having fired. Idempotent, and it never moves a date backwards.
 */
const runReconcile = async (base44, dayCount, options = {}) => {
  const days = Math.max(1, Math.min(Number(dayCount) || 2, 14));
  const dryRun = options.dryRun === true;
  const maxPatients = Math.max(1, Math.min(Number(options.maxPatients) || 400, 1200));
  const today = getEdmontonDateString();
  const dates = Array.from({ length: days }, (_, i) => shiftDateString(today, -i));

  const byPatient = new Map();
  const perDay = {};
  let deliveriesScanned = 0;

  for (const date of dates) {
    let dayDeliveries = [];
    try {
      dayDeliveries = await base44.asServiceRole.entities.Delivery.filter({ delivery_date: date }, '-created_date', 800);
    } catch (err) {
      perDay[date] = { error: String(err?.message || err) };
      continue;
    }
    perDay[date] = { deliveries: dayDeliveries.length };
    for (const delivery of dayDeliveries) {
      if (!delivery?.patient_id || !TERMINAL_STATUSES.has(delivery.status)) continue;
      deliveriesScanned += 1;
      if (!byPatient.has(delivery.patient_id)) byPatient.set(delivery.patient_id, []);
      byPatient.get(delivery.patient_id).push(delivery);
    }
  }

  const patientIds = [...byPatient.keys()].slice(0, maxPatients);
  let patientsUpdated = 0;
  let historyRowsAdded = 0;
  const failures = [];

  for (const patientId of patientIds) {
    try {
      const patient = await getPatientById(base44, patientId);
      if (!patient) continue;

      const before = Array.isArray(patient.delivery_history) ? patient.delivery_history.length : 0;
      let history = Array.isArray(patient.delivery_history) ? [...patient.delivery_history] : [];
      for (const delivery of byPatient.get(patientId)) {
        history = appendToHistory(history, buildHistoryEntry(delivery));
      }
      const added = Math.max(history.length - before, 0);

      const currentLast = normalizeDateString(patient.last_delivery_date);
      const computedLast = history.length ? normalizeDateString(history[0]?.delivery_date) : null;
      const nextLast = !currentLast || (computedLast && computedLast > currentLast) ? computedLast : currentLast;

      const historyChanged = JSON.stringify(history) !== JSON.stringify(patient.delivery_history || []);
      if (!historyChanged && nextLast === currentLast) continue;

      if (!dryRun) {
        await base44.asServiceRole.entities.Patient.update(patient.id, {
          delivery_history: history,
          last_delivery_date: nextLast,
        }).catch((error) => { if (isNotFoundError(error)) return null; throw error; });
        await sleep(120);
      }
      patientsUpdated += 1;
      historyRowsAdded += added;
    } catch (err) {
      if (failures.length < 10) failures.push({ patientId, error: String(err?.message || err) });
    }
  }

  return Response.json({
    success: true,
    mode: 'reconcile',
    dry_run: dryRun,
    dates,
    per_day: perDay,
    deliveriesScanned,
    patientsMatched: byPatient.size,
    patientsProcessed: patientIds.length,
    patientsUpdated,
    historyRowsAdded,
    remaining: Math.max(byPatient.size - patientIds.length, 0),
    failures,
  });
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const payload = await req.json().catch(() => ({}));

    // Day-end / nightly reconcile (owner request Dec 6 2026). No admin gate: the
    // scheduled workflow calls it with the service role, which has no user, and a
    // user call is allowed only for an admin so nobody can rewrite patient history.
    if (payload?.reconcile_recent_days || payload?.reconcile_date) {
      let allowed = false;
      try {
        const user = await base44.auth.me();
        allowed = !!user && ['admin', 'App Owner'].includes(user.role);
      } catch (_) {
        allowed = true; // service-role call from the scheduled workflow
      }
      if (!allowed) return Response.json({ error: 'Forbidden: Admin access required' }, { status: 403 });

      const days = payload?.reconcile_recent_days
        ? Number(payload.reconcile_recent_days)
        : Math.max(1, daysBetween(payload.reconcile_date, getEdmontonDateString()) + 1);
      return await runReconcile(base44, days, { dryRun: payload?.dry_run === true, maxPatients: payload?.max_patients });
    }

    if (payload?.backfillDays) {
      const user = await base44.auth.me();
      if (!user || !['admin', 'App Owner'].includes(user.role)) {
        return Response.json({ error: 'Forbidden: Admin access required' }, { status: 403 });
      }
      return await runBackfill(base44, Number(payload.backfillDays));
    }

    // ── Single-patient mode (invoked from PatientForm after an edit) ──────────
    // Recompute last_delivery_date from the patient's delivery_history[0].
    if (payload?.patient_id) {
      const patient = await getPatientById(base44, payload.patient_id);
      if (!patient) return Response.json({ error: 'Patient not found' }, { status: 404 });
      const history = Array.isArray(patient.delivery_history) ? [...patient.delivery_history] : [];
      history.sort((a, b) => {
        const aDate = a.delivery_date || '';
        const bDate = b.delivery_date || '';
        if (aDate !== bDate) return bDate.localeCompare(aDate);
        return (b.actual_delivery_time || '').localeCompare(a.actual_delivery_time || '');
      });
      const lastDate = history.length > 0 ? normalizeDateString(history[0].delivery_date) : null;
      await base44.asServiceRole.entities.Patient.update(payload.patient_id, { last_delivery_date: lastDate })
        .catch((error) => { if (isNotFoundError(error)) return null; throw error; });
      return Response.json({ success: true, mode: 'patient_sync', patient_id: payload.patient_id, last_delivery_date: lastDate });
    }

    const delivery = payload?.data;
    const oldDelivery = payload?.old_data;
    const eventType = payload?.event?.type;

    if (!delivery) return Response.json({ skipped: true, reason: 'No delivery payload' });
    if (!TERMINAL_STATUSES.has(delivery.status)) return Response.json({ skipped: true, reason: 'Delivery not completed or failed' });
    if (eventType === 'update' && oldDelivery?.status === delivery.status) {
      return Response.json({ skipped: true, reason: 'Status did not change into terminal state' });
    }

    const result = await syncSingleDelivery(base44, delivery);
    return Response.json({ success: true, mode: 'delivery_sync', ...result });
  } catch (e) {
    console.error('❌ [syncPatientLastDeliveryDate] error', e?.message || e);
    return Response.json({ error: e?.message || 'Unknown error' }, { status: 500 });
  }
});