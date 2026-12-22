// ─────────────────────────────────────────────────────────────────────────────
// rxRouteLearner — fits the AI optimizer's model from THIS app's own history.
//
// WHY (owner request Dec 22 2026): "Is it possible to have a server side AI that
// can optimize a driver's route without touching a Google API or here API?" The
// answer we are building toward is a model learned from the app's own delivery
// history instead of a per-call provider. This function is the first half: it
// reads the history the app already records and fits the numbers that model
// needs. It calls NO provider, ever.
//
// WHAT THE REAL DATA SAYS (measured over 92 days, 6,000 deliveries, 4,654 driven
// legs, 5,344 stops with arrival + completion times, before this function was
// written):
//   * Drive legs run LONGER than the provider estimate: median actual 7.8 min
//     against 5.0 min estimated, a median ratio of 1.27, and only 65% of legs
//     land within 3 minutes of the estimate.
//   * Urban speed is 16.5-24.5 km/h by hour of day, worst 15:00-17:00.
//   * Service at the stop is a median 1.8 min, 90th percentile 9.4 min — a cost
//     the provider estimate does not carry at all.
//   * Road distance runs 1.42x crow-flies at the median (1.70x under 500 m,
//     falling to 1.30x past 5 km), which is the factor a matrix needs if it has
//     no routing provider behind it.
//   * THE ONE THAT MATTERS MOST: the ETAs the driver actually sees are EARLY,
//     not late. Across 5,587 stops the arrival came a median 4.0 min BEFORE the
//     promised ETA, and 31% of stops arrived more than 10 minutes early. The
//     first stop is the worst: a median 18.9 min early, because the ladder
//     assumes the route starts the moment it is planned.
//
// So the first useful thing an own-data model can do is not re-order anything:
// it is to stop promising times the driver beats by a quarter of an hour. That
// is `ladderOffset*` below, and rxServerRouteOptimizer applies it in AI mode.
//
// NOT A PROVIDER REPLACEMENT YET: per-leg drive time is one place the provider
// is already good (median 2.0 min error) and the crow-flies model measured WORSE
// (2.78 min), so nothing here re-times individual legs against the provider. The
// ordering matrix is the piece that still needs a real router (self-hosted OSRM
// over an Alberta OSM extract); until that exists the provider matrix stays and
// the model supplies the time calibration and the service/detour statistics.
//
// Auth: App Owner only, same gate as userDevicesAdmin. This is a calibration
// run, not a request path: it is invoked on demand, never on boot.
//
// POST { days?: number, write?: boolean } -> { success, model, wrote }
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.6';
import { fitRouteModel } from './routeModelFit.js';

const MS_DAY = 86400000;

/** 'YYYY-MM-DD' in Edmonton local time, offset by `deltaDays`. */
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
    const days = Math.min(Math.max(Number(body?.days) || 60, 7), 120);
    const write = body?.write !== false;
    const fromDate = edmontonDayKey(-days);
    const toDate = edmontonDayKey(0);

    const db = base44.asServiceRole.entities;
    const deliveries = await db.Delivery.filter(
      { delivery_date: { $gte: fromDate, $lte: toDate } },
      '-delivery_date',
      8000,
    ).catch(() => []);

    // Coordinates live on the patient/store, never on the delivery — only needed
    // for the detour factor, so a failure here never blocks the time model.
    const needPatientIds = [...new Set((deliveries || []).map((d) => d?.patient_id).filter(Boolean))];
    const needStoreIds = [...new Set((deliveries || []).map((d) => d?.store_id).filter(Boolean))];
    const patientMap = new Map();
    const storeMap = new Map();
    await Promise.all((needStoreIds || []).slice(0, 60).map(async (id) => {
      try {
        const rows = await db.Store.filter({ id });
        if (rows?.[0]) storeMap.set(id, rows[0]);
      } catch (_) {}
    }));
    for (let i = 0; i < needPatientIds.length; i += 40) {
      await Promise.all(needPatientIds.slice(i, i + 40).map(async (id) => {
        try {
          const rows = await db.Patient.filter({ id });
          if (rows?.[0]) patientMap.set(id, rows[0]);
        } catch (_) {}
      }));
    }

    const coordsFor = (d) => {
      const p = d?.patient_id ? patientMap.get(d.patient_id) : null;
      if (p && Number.isFinite(Number(p.latitude)) && Number.isFinite(Number(p.longitude))) {
        return { lat: Number(p.latitude), lon: Number(p.longitude) };
      }
      const s = d?.store_id ? storeMap.get(d.store_id) : null;
      if (s && Number.isFinite(Number(s.latitude)) && Number.isFinite(Number(s.longitude))) {
        return { lat: Number(s.latitude), lon: Number(s.longitude) };
      }
      return null;
    };

    const model = fitRouteModel({
      deliveries: deliveries || [],
      coordsFor,
      windowDays: days,
      window: { from: fromDate, to: toDate },
    });

    if (!model.samples.etaChecks && !model.samples.legs) {
      return Response.json({
        success: false,
        reason: 'no_history',
        message: 'No completed deliveries with arrival/completion times in that window.',
        model,
      });
    }

    let wrote = false;
    if (write) {
      try {
        const rows = await db.AppSettings.filter({ setting_key: 'ai_route_model' });
        const existing = (rows || []).slice().sort((a, b) => {
          const ta = Date.parse(a?.updated_date || a?.created_date || 0) || 0;
          const tb = Date.parse(b?.updated_date || b?.created_date || 0) || 0;
          return tb - ta;
        })[0];
        if (existing?.id) {
          await db.AppSettings.update(existing.id, { setting_value: model });
        } else {
          await db.AppSettings.create({
            setting_key: 'ai_route_model',
            setting_value: model,
            description: 'AI route optimizer model, fitted from this app\'s own delivery history (rxRouteLearner).',
          });
        }
        wrote = true;
      } catch (err) {
        console.warn('[rxRouteLearner] model write failed:', err?.message || err);
      }
    }

    console.log(`[rxRouteLearner] fitted from ${model.samples.legs} legs / ${model.samples.stops} stops / ${model.samples.etaChecks} ETA checks: ladder ${model.ladderOffsetMinutesGlobal} min, leg ${model.legOffsetMinutesGlobal} min, service ${model.serviceMinutesGlobal} min, speed ${model.speedKmhGlobal} km/h, detour x${model.detourFactorGlobal}`);

    return Response.json({ success: true, wrote, model });
  } catch (error) {
    console.error('[rxRouteLearner] failed:', error?.message || error);
    return Response.json({ error: error?.message || 'unknown' }, { status: 500 });
  }
});
