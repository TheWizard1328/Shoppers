import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';

const isNotFoundError = (error) => error?.status === 404 || error?.response?.status === 404 || String(error?.message || '').toLowerCase().includes('not found');

// Day of week mapping
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Analyzes delivery dates to detect recurring patterns.
 * Returns an array of possible patterns sorted by confidence (highest first).
 */
function analyzeDeliveryPattern(deliveryDates) {
  if (!deliveryDates || deliveryDates.length < 3) return [];

  // Sort dates ascending
  const sorted = [...deliveryDates].sort((a, b) => new Date(a) - new Date(b));
  const timestamps = sorted.map(d => new Date(d).getTime());
  const msPerDay = 86400000;

  // Calculate intervals between consecutive deliveries (in days)
  const intervals = [];
  for (let i = 1; i < timestamps.length; i++) {
    intervals.push(Math.round((timestamps[i] - timestamps[i - 1]) / msPerDay));
  }

  const patterns = [];

  // --- DAILY (interval ~1 day, allow 1-2 day gaps) ---
  const nearDailyCount = intervals.filter(d => d <= 3).length;
  if (nearDailyCount / intervals.length >= 0.8) {
    patterns.push({
      pattern_key: 'recurring_daily',
      pattern_label: 'Daily',
      confidence: Math.round(80 + (nearDailyCount / intervals.length) * 20),
      supporting_data: `${nearDailyCount} of ${intervals.length} intervals were 1-3 days apart`
    });
  }

  // --- WEEKLY (interval ~7 days, allow ±3 days, tolerate occasional missed weeks up to ~14 days) ---
  const weeklyIntervalCount = intervals.filter(d => (d >= 4 && d <= 10) || (d >= 11 && d <= 17)).length;
  const strictWeekly = intervals.filter(d => d >= 4 && d <= 10).length;
  if (strictWeekly / intervals.length >= 0.5 || weeklyIntervalCount / intervals.length >= 0.65) {
    // Determine most common delivery day of week
    const dayCounts = {};
    sorted.forEach(d => {
      const day = new Date(d).getDay();
      dayCounts[day] = (dayCounts[day] || 0) + 1;
    });
    const dominantDay = Object.entries(dayCounts).sort((a, b) => b[1] - a[1])[0];
    const dayKey = `recurring_weekly_${DAY_NAMES[dominantDay[0]]}`;
    const dayLabel = `Weekly (${DAY_LABELS[dominantDay[0]]})`;
    const dayRatio = dominantDay[1] / sorted.length;

    patterns.push({
      pattern_key: dayKey,
      pattern_label: dayLabel,
      confidence: Math.round(60 + (weeklyIntervalCount / intervals.length) * 25 + dayRatio * 15),
      supporting_data: `${weeklyIntervalCount} of ${intervals.length} intervals suggest ~weekly cadence; most common day: ${DAY_LABELS[dominantDay[0]]} (${Math.round(dayRatio * 100)}% of deliveries)`
    });
  }

  // --- BIWEEKLY (interval ~14 days, allow ±4 days) ---
  const biweeklyCount = intervals.filter(d => d >= 10 && d <= 18).length;
  // biweekly should NOT also fit weekly
  const strictWeeklyRatio = intervals.filter(d => d >= 4 && d <= 10).length / intervals.length;
  if (biweeklyCount / intervals.length >= 0.5 && strictWeeklyRatio < 0.5) {
    patterns.push({
      pattern_key: 'recurring_biweekly',
      pattern_label: 'Bi-Weekly (every 2 weeks)',
      confidence: Math.round(55 + (biweeklyCount / intervals.length) * 30),
      supporting_data: `${biweeklyCount} of ${intervals.length} intervals were ~14 days apart`
    });
  }

  // --- WEEKLY x4 (4 times per month, ~7-8 days apart, very consistent) ---
  // Distinct from weekly: 4 deliveries per calendar month on a consistent day
  const monthDeliveryCounts = {};
  sorted.forEach(d => {
    const key = d.substring(0, 7); // YYYY-MM
    monthDeliveryCounts[key] = (monthDeliveryCounts[key] || 0) + 1;
  });
  const months = Object.values(monthDeliveryCounts);
  const avgPerMonth = months.reduce((a, b) => a + b, 0) / months.length;
  const x4Months = months.filter(c => c >= 3 && c <= 5).length;
  if (x4Months / months.length >= 0.6 && avgPerMonth >= 3.2 && avgPerMonth <= 4.8) {
    // Determine dominant day
    const dayCounts = {};
    sorted.forEach(d => {
      const day = new Date(d).getDay();
      dayCounts[day] = (dayCounts[day] || 0) + 1;
    });
    const dominantDay = Object.entries(dayCounts).sort((a, b) => b[1] - a[1])[0];
    const dayName = DAY_NAMES[dominantDay[0]];
    patterns.push({
      pattern_key: 'recurring_weekly_x4',
      pattern_label: `Weekly x4 (${DAY_LABELS[dominantDay[0]]}, ~4x/month)`,
      confidence: Math.round(50 + (x4Months / months.length) * 30),
      supporting_data: `Average ${avgPerMonth.toFixed(1)} deliveries/month; ${x4Months} of ${months.length} months had 3-5 deliveries`,
      x4_day: dayName
    });
  }

  // --- MONTHLY (interval ~28-35 days) ---
  const monthlyCount = intervals.filter(d => d >= 22 && d <= 42).length;
  if (monthlyCount / intervals.length >= 0.5) {
    patterns.push({
      pattern_key: 'recurring_monthly',
      pattern_label: 'Monthly',
      confidence: Math.round(55 + (monthlyCount / intervals.length) * 30),
      supporting_data: `${monthlyCount} of ${intervals.length} intervals were ~28-35 days apart`
    });
  }

  // --- BIMONTHLY (interval ~55-70 days) ---
  const bimonthlyCount = intervals.filter(d => d >= 50 && d <= 75).length;
  if (bimonthlyCount / intervals.length >= 0.5) {
    patterns.push({
      pattern_key: 'recurring_bimonthly',
      pattern_label: 'Bi-Monthly (every 2 months)',
      confidence: Math.round(50 + (bimonthlyCount / intervals.length) * 30),
      supporting_data: `${bimonthlyCount} of ${intervals.length} intervals were ~60 days apart`
    });
  }

  // Sort by confidence descending
  patterns.sort((a, b) => b.confidence - a.confidence);

  // Cap confidence at 99
  return patterns.map(p => ({ ...p, confidence: Math.min(p.confidence, 99) }));
}

/**
 * Check if a patient already has any recurring pattern set
 */
function patientHasRecurringPattern(patient) {
  return !!(
    patient.recurring_daily ||
    patient.recurring_weekly_mon || patient.recurring_weekly_tue ||
    patient.recurring_weekly_wed || patient.recurring_weekly_thu ||
    patient.recurring_weekly_fri || patient.recurring_weekly_sat ||
    patient.recurring_weekly_sun ||
    patient.recurring_biweekly ||
    patient.recurring_weekly_x4 ||
    patient.recurring_monthly ||
    patient.recurring_bimonthly
  );
}

/**
 * OWNER DIRECTIVE (Dec 14 2026): the weekly scan must REPAIR each patient's
 * last_delivery_date AND delivery_history, not just read them. Both drift (a
 * wrong newest date, missing or stale entries) and the projections manager reads
 * delivery_history[0] to decide whether a patient is due, so a bad history hides
 * a patient from the projections list entirely (owner's Evan Logan case: due on
 * the Friday, never appeared in the projections).
 *
 * The Delivery records are the source of truth; the embedded array is a cache.
 * Conventions match the app helpers in patientHistoryUtils.js: newest first by
 * delivery_date then actual_delivery_time, deduped by delivery id, hard capped at
 * 20 entries (the cap that keeps the Patient record under the realtime broadcast
 * size limit).
 */
const HISTORY_STATUSES = new Set(['completed', 'failed', 'returned']);
const MAX_HISTORY_ENTRIES = 20;
const RETURN_FIELDS = ['return_delivery_id', 'return_delivery_date', 'return_delivery_time', 'return_store_id', 'return_store_name'];

function buildCanonicalHistory(patient, terminalDeliveries) {
  const existingById = new Map();
  const existingList = Array.isArray(patient?.delivery_history) ? patient.delivery_history : [];
  for (const e of existingList) {
    if (!e) continue;
    const key = e.id || `${e.delivery_date || ''}|${e.actual_delivery_time || ''}|${e.status || ''}`;
    if (!existingById.has(key)) existingById.set(key, e);
  }

  const byId = new Map();
  for (const d of terminalDeliveries || []) {
    if (!d || !d.id || !d.delivery_date) continue;
    const status = String(d.status || '').toLowerCase();
    if (!HISTORY_STATUSES.has(status)) continue;
    const prev = existingById.get(d.id);
    // A Return run stamps the FAILED record's history entry as 'returned' with the
    // return metadata. The Delivery row itself stays 'failed', so never downgrade it.
    const keepReturned = prev?.status === 'returned' && status === 'failed';
    const entry = {
      id: d.id,
      delivery_date: d.delivery_date,
      actual_delivery_time: d.actual_delivery_time || null,
      status: keepReturned ? 'returned' : status,
    };
    if (keepReturned || prev?.status === 'returned') {
      for (const k of RETURN_FIELDS) {
        if (prev?.[k] != null) entry[k] = prev[k];
      }
    }
    byId.set(d.id, entry);
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      const ad = a.delivery_date || '';
      const bd = b.delivery_date || '';
      if (ad !== bd) return bd.localeCompare(ad);
      return String(b.actual_delivery_time || '').localeCompare(String(a.actual_delivery_time || ''));
    })
    .slice(0, MAX_HISTORY_ENTRIES);
}

const historySignature = (list) => JSON.stringify((Array.isArray(list) ? list : []).map((e) => [
  e?.id || '',
  e?.delivery_date || '',
  e?.actual_delivery_time || '',
  e?.status || '',
  e?.return_delivery_id || '',
  e?.return_delivery_date || '',
]));

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (user?.role !== 'admin') {
      return Response.json({ error: 'Forbidden: Admin access required' }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    // Optional: pass store_id to run for a specific store only (used by scheduler)
    const targetStoreId = body.store_id || null;
    const todayDow = new Date().getDay(); // 0=Sun ... 6=Sat
    const today = new Date().toISOString().split('T')[0];
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    const sixMonthsAgoStr = sixMonthsAgo.toISOString().split('T')[0];

    // Fetch all active stores
    const allStores = await base44.asServiceRole.entities.Store.filter({ status: 'active' });

    // Determine which stores to scan today
    let storesToScan = allStores.filter(store => {
      if (targetStoreId) return store.id === targetStoreId;
      // If store has a scan day configured, only scan on that day
      if (store.patient_scan_day !== undefined && store.patient_scan_day !== null) {
        return store.patient_scan_day === todayDow;
      }
      return false; // Skip stores without a configured scan day unless explicitly targeted
    });

    if (storesToScan.length === 0) {
      return Response.json({
        message: 'No stores scheduled for scanning today',
        today_dow: todayDow,
        stores_checked: allStores.length
      });
    }

    const results = {
      stores_scanned: [],
      patients_flagged_inactive: 0,
      patterns_ambiguous: 0,
      patterns_detected: 0,
      histories_repaired: 0,
      last_dates_repaired: 0,
      history_skipped_no_records: 0,
      errors: []
    };

    for (const store of storesToScan) {
      try {
        // Fetch all active patients for this store
        const patients = await base44.asServiceRole.entities.Patient.filter({
          store_id: store.id,
          status: 'active'
        });

        let storeResult = { store_id: store.id, store_name: store.name, patients_processed: 0 };

        for (const patient of patients) {
          try {
            // Every delivery for this patient: the completed ones feed the pattern
            // analysis, the terminal ones rebuild the history cache below.
            const allPatientDeliveries = await base44.asServiceRole.entities.Delivery.filter({
              patient_id: patient.id
            });

            const twelveMonthsAgo = new Date();
            twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);
            const twelveMonthsAgoStr = twelveMonthsAgo.toISOString().split('T')[0];

            const deliveries = (allPatientDeliveries || []).filter(d => d && String(d.status || '').toLowerCase() === 'completed');
            const terminalDeliveries = (allPatientDeliveries || []).filter(d => d && HISTORY_STATUSES.has(String(d.status || '').toLowerCase()));
            const recentDeliveries = deliveries.filter(d => d.delivery_date && d.delivery_date >= twelveMonthsAgoStr);

            // --- REPAIR last_delivery_date + delivery_history (owner directive Dec 14 2026) ---
            // Nothing is written when the history already matches the Delivery records.
            // A patient with no terminal deliveries but an existing history is left
            // alone: the records may have been purged, and wiping the cache would lose
            // the only copy of those dates.
            const existingHistory = Array.isArray(patient.delivery_history) ? patient.delivery_history : [];
            const canonicalHistory = buildCanonicalHistory(patient, terminalDeliveries);
            const canonicalLastDate = canonicalHistory[0]?.delivery_date || null;
            const historyChanged = historySignature(existingHistory) !== historySignature(canonicalHistory);
            const lastDateChanged = String(patient.last_delivery_date || '') !== String(canonicalLastDate || '');
            const canRepair = canonicalHistory.length > 0 || existingHistory.length === 0;

            if (canRepair && (historyChanged || lastDateChanged)) {
              const patch = {};
              if (historyChanged) patch.delivery_history = canonicalHistory;
              if (lastDateChanged) patch.last_delivery_date = canonicalLastDate;
              try {
                await base44.asServiceRole.entities.Patient.update(patient.id, patch);
                if (historyChanged) {
                  results.histories_repaired++;
                  storeResult.histories_repaired = (storeResult.histories_repaired || 0) + 1;
                }
                if (lastDateChanged) results.last_dates_repaired++;
              } catch (repairErr) {
                if (!isNotFoundError(repairErr)) {
                  results.errors.push(`Patient ${patient.id} (${patient.full_name}) history repair: ${repairErr.message}`);
                }
              }
            } else if (!canRepair) {
              results.history_skipped_no_records++;
            }

            const lastDeliveryDate = canonicalLastDate
              || existingHistory[0]?.delivery_date
              || patient.last_delivery_date
              || null;

            // --- CHECK INACTIVITY ---
            if (!lastDeliveryDate || lastDeliveryDate < sixMonthsAgoStr) {
              await base44.asServiceRole.entities.Patient.update(patient.id, { status: 'inactive' }).catch((error) => {
                if (isNotFoundError(error)) return null;
                throw error;
              });

              await base44.asServiceRole.entities.PatientAnalysisResult.create({
                patient_id: patient.id,
                patient_name: patient.full_name,
                store_id: store.id,
                store_name: store.name,
                analysis_date: today,
                result_type: 'inactivity_flagged',
                last_delivery_date: lastDeliveryDate,
                total_deliveries_analyzed: deliveries.length,
                suggested_patterns: [],
                status: 'applied'
              });

              results.patients_flagged_inactive++;
              storeResult.patients_processed++;
              continue;
            }

            // --- PATTERN ANALYSIS (only if patient has no existing pattern) ---
            if (!patientHasRecurringPattern(patient) && recentDeliveries.length >= 3) {
              const deliveryDates = recentDeliveries.map(d => d.delivery_date);
              const suggestedPatterns = analyzeDeliveryPattern(deliveryDates);

              if (suggestedPatterns.length === 0) {
                // No clear pattern found
                storeResult.patients_processed++;
                continue;
              }

              // Check if there's a clear winner (top pattern significantly more confident)
              const topPattern = suggestedPatterns[0];
              const isAmbiguous = suggestedPatterns.length > 1 &&
                (topPattern.confidence - suggestedPatterns[1].confidence) < 20;

              const resultType = isAmbiguous ? 'pattern_ambiguous' : 'pattern_detected';

              // Check if a result already exists for this patient today (avoid duplicates)
              const existingResults = await base44.asServiceRole.entities.PatientAnalysisResult.filter({
                patient_id: patient.id,
                analysis_date: today
              });
              if (existingResults.length > 0) {
                storeResult.patients_processed++;
                continue;
              }

              await base44.asServiceRole.entities.PatientAnalysisResult.create({
                patient_id: patient.id,
                patient_name: patient.full_name,
                store_id: store.id,
                store_name: store.name,
                analysis_date: today,
                result_type: resultType,
                last_delivery_date: lastDeliveryDate,
                total_deliveries_analyzed: recentDeliveries.length,
                suggested_patterns: suggestedPatterns,
                status: 'pending_review'
              });

              if (isAmbiguous) results.patterns_ambiguous++;
              else results.patterns_detected++;

              storeResult.patients_processed++;
            }
          } catch (patientErr) {
            results.errors.push(`Patient ${patient.id} (${patient.full_name}): ${patientErr.message}`);
          }
        }

        results.stores_scanned.push(storeResult);
      } catch (storeErr) {
        results.errors.push(`Store ${store.id} (${store.name}): ${storeErr.message}`);
      }
    }

    return Response.json({ success: true, ...results });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});