// ─────────────────────────────────────────────────────────────────────────────
// rxProjectionLearner — fits the AI patient-projection model from THIS app's own
// delivery history.
//
// WHY (owner request Dec 22 2026): "could we do the same thing but for the patient
// projections on the add to Route form ... it will also take into account the
// actual patient recurring settings too as a starting point" and "there are many
// patients that I know of that have or supposed to have reoccurring patterns but
// dispatchers and drivers have not yet made the effort to Mark the reoccurrence
// pattern which is why we have the admin utilities section that also flags these
// kind of reoccurrence patterns as well which the AI model could technically
// piggyback off of because of the data it's already got."
//
// WHAT THIS DOES: reads the completed deliveries in the window and measures, per
// patient, the cadence the app has actually been running: how many deliveries, the
// median gap between them, how tight those gaps are, which weekday dominates and
// how strongly, and the last delivery date. Admin Utilities' pattern scan
// (scanPatientHistoryForStore) reads the same history for its suggestions; this is
// the same evidence, kept as numbers so projections can use it.
//
// WHAT IT DELIBERATELY DOES NOT DO: decide anything. Blending the patient's own
// recurrence flag with these measurements, and deciding whether a patient is due on
// a given date, lives in src/components/utils/aiProjectionModel.js on the client,
// so there is exactly ONE copy of that logic and the list works offline from the
// model this function saves. It calls no provider and spends no integration credits.
//
// Auth: App Owner only, same gate as userDevicesAdmin / rxRouteLearner.
//
// POST { days?: number, write?: boolean } -> { success, model, wrote }
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';
import { fitProjectionModel } from './projectionModelFit.js';

const MS_DAY = 86400000;
const PAGE_SIZE = 2000;
const MAX_DELIVERIES = 40000;

const edmontonDayKey = (deltaDays = 0) => {
  const now = new Date(Date.now() + deltaDays * MS_DAY);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Edmonton',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me().catch(() => null);
    if (!user) return Response.json({ error: 'Not authenticated' }, { status: 401 });

    // App Owner only — keep in sync with userRoles.jsx / userDevicesAdmin.
    const OWNER_EMAILS = [
      'tauberr1328@gmail.com',
      'the.wizard@live.ca',
      'wizardworxx@gmail.com',
    ];
    const OWNER_PLATFORM_USER_IDS = [
      '68570f3cd01bfa2d2408a9d7',
      '6858c6e23c5db36f32c5f278',
    ];
    const requesterEmail = String(user.email || '').toLowerCase();
    const isAppOwner =
      (requesterEmail && OWNER_EMAILS.includes(requesterEmail)) ||
      OWNER_PLATFORM_USER_IDS.includes(String(user.id || ''));
    if (!isAppOwner) return Response.json({ error: 'App Owner only' }, { status: 403 });

    const body = await req.json().catch(() => ({}));
    const days = Math.min(Math.max(Number(body?.days) || 365, 30), 730);
    const write = body?.write !== false;
    const fromDate = edmontonDayKey(-days);
    const toDate = edmontonDayKey(0);

    const db = base44.asServiceRole.entities;
    // Paged so a year of history is not silently truncated at one page.
    const deliveries: any[] = [];
    for (let skip = 0; skip < MAX_DELIVERIES; skip += PAGE_SIZE) {
      const page = await db.Delivery.filter(
        { delivery_date: { $gte: fromDate, $lte: toDate } },
        'delivery_date',
        PAGE_SIZE,
        skip,
      ).catch(() => []);
      if (!Array.isArray(page) || page.length === 0) break;
      deliveries.push(...page);
      if (page.length < PAGE_SIZE) break;
    }

    const model = fitProjectionModel({
      deliveries,
      windowDays: days,
      window: { from: fromDate, to: toDate },
    });

    if (!model.samples.patients) {
      return Response.json({
        success: false,
        reason: 'no_history',
        message: 'No patient had two or more completed deliveries in that window.',
        model,
      });
    }

    let wrote = false;
    if (write) {
      try {
        const rows = await db.AppSettings.filter({ setting_key: 'ai_projection_model' });
        const existing = (rows || []).slice().sort((a, b) => {
          const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
          const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
          return tb - ta;
        })[0];
        if (existing?.id) {
          await db.AppSettings.update(existing.id, { setting_value: model });
        } else {
          await db.AppSettings.create({
            setting_key: 'ai_projection_model',
            setting_value: model,
            description: 'AI patient-projection model, fitted from this app\'s own delivery history (rxProjectionLearner).',
          });
        }
        wrote = true;
      } catch (err) {
        console.warn('[rxProjectionLearner] model write failed:', err?.message || err);
      }
    }

    console.log(`[rxProjectionLearner] fitted ${model.samples.patients} patients from ${model.samples.deliveries} deliveries / ${model.samples.gaps} gaps over ${days} days (global median gap ${model.global.medianGap})`);

    return Response.json({ success: true, wrote, model, samples: model.samples });
  } catch (err) {
    console.error('[rxProjectionLearner] failed:', err?.message || err);
    return Response.json({ error: err?.message || 'fit failed' }, { status: 500 });
  }
});
