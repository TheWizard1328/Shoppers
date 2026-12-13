import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

/**
 * patientPortalWatchers — read side of the patient-portal presence system.
 *
 * Dashboards poll this once a minute. OWNER REQUEST (Dec 12 2026): the list is no
 * longer scoped to the polled date — the app owner must see EVERY patient with the
 * portal open (all cities, no delivery required) and an administrator must see the
 * ones in the city he has selected. Presence rows now exist for patients with
 * nothing scheduled that day, and they carry city_id, so the client scopes by role:
 *   • app owner  → everyone watching, every city
 *   • admin      → everyone watching in the admin's selected city
 *   • dispatcher → only their stores' patients (delivery intersection)
 *   • driver     → only their own route's patients (delivery intersection)
 *
 * Body: { delivery_date } — accepted for compatibility; it no longer filters.
 * Returns: { watchers: [{ patient_id, patient_name, driver_id, driver_name,
 *            store_id, store_name, city_id, city_name, last_ping_at }] }
 * A patient is "watching" when their last ping is within WATCH_WINDOW_MS (2.5x
 * the 30s ping cadence — survives one dropped ping).
 */
const WATCH_WINDOW_MS = 75000;

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const { delivery_date } = await req.json();

    // Every presence row, whatever date it was written for: the role scoping that
    // decides what a viewer may see now happens on the client (see the doc block).
    const rows = await base44.asServiceRole.entities.PatientPortalPresence
      .list('-last_ping_at', 300)
      .catch(() => []);

    const cutoff = Date.now() - WATCH_WINDOW_MS;
    const watchers = (rows || [])
      .filter((r) => {
        if (!r?.last_ping_at || !r?.patient_id) return false;
        const t = Date.parse(r.last_ping_at);
        return Number.isFinite(t) && t >= cutoff;
      })
      .map((r) => ({
        patient_id: r.patient_id,
        patient_name: r.patient_name || '',
        driver_id: r.driver_id || '',
        driver_name: r.driver_name || '',
        store_id: r.store_id || '',
        store_name: r.store_name || '',
        city_id: r.city_id || '',
        city_name: r.city_name || '',
        delivery_date: r.delivery_date || '',
        last_ping_at: r.last_ping_at,
      }));

    return Response.json({ watchers });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
});
