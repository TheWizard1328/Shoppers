import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';

/**
 * patientPortalPing — public (no auth) presence heartbeat from the Patient Portal.
 *
 * The portal calls this every 30s while its tab is visible. Writes/upserts one
 * PatientPortalPresence record per patient (service-role, no WS broadcast —
 * dashboards poll patientPortalWatchers instead).
 *
 * GATE RETIRED (owner request Dec 12 2026): presence used to be written only when
 * the patient had a DELIVERY for that date. The app owner and administrators must
 * see EVERY patient who has the portal open, including one with nothing scheduled
 * for the selected date or no driver at all, so presence is now always recorded.
 * The store and city are taken from the watched delivery when there is one and
 * from the patient's own store otherwise, which is what lets an administrator
 * count viewers in the city he has selected.
 *
 * Body: { patient_id, delivery_date }
 * Returns: { ok, watching }
 */
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const { patient_id, delivery_date } = await req.json();

    if (!patient_id || !delivery_date) {
      return Response.json({ ok: false, error: 'patient_id and delivery_date are required' }, { status: 400 });
    }

    // Verify the patient exists (prevents spoofed presence rows for random ids).
    let patient = null;
    try {
      patient = await base44.asServiceRole.entities.Patient.get(patient_id);
    } catch (_) {
      return Response.json({ ok: false, error: 'Patient not found' }, { status: 404 });
    }

    // Context only — never a gate. The watched delivery fills driver/store; a
    // patient with nothing scheduled today still records presence (owner request
    // Dec 12 2026), falling back to the store on their own patient record so an
    // administrator can still place them in a city.
    const deliveries = await base44.asServiceRole.entities.Delivery.filter(
      { patient_id, delivery_date },
      '-created_date',
      20
    ).catch(() => []);

    const ACTIVE = ['in_transit', 'en_route', 'pending', 'staged'];
    const activeDelivery = (deliveries || []).find((d) => ACTIVE.includes(String(d?.status)));
    const delivery = activeDelivery || (deliveries || [])[0] || null;

    const storeId = delivery?.store_id || patient?.store_id || '';
    let storeName = delivery?.store_name || '';
    let cityId = '';
    let cityName = '';
    if (storeId) {
      try {
        const store = await base44.asServiceRole.entities.Store.get(storeId);
        storeName = storeName || store?.name || '';
        cityId = store?.city_id || '';
      } catch (_) { /* store lookup is best-effort */ }
    }
    if (cityId) {
      try {
        const city = await base44.asServiceRole.entities.City.get(cityId);
        cityName = city?.name || '';
      } catch (_) { /* city lookup is best-effort */ }
    }

    const now = new Date().toISOString();
    const record = {
      patient_id,
      patient_name: patient?.full_name || delivery?.patient_name || '',
      driver_id: delivery?.driver_id || '',
      driver_name: delivery?.driver_name || '',
      store_id: storeId,
      store_name: storeName,
      city_id: cityId,
      city_name: cityName,
      delivery_date,
      last_ping_at: now,
    };

    // Upsert: one presence row per patient.
    let existing = null;
    try {
      const rows = await base44.asServiceRole.entities.PatientPortalPresence.filter({ patient_id });
      existing = (rows || [])[0] || null;
    } catch (_) {}

    if (existing) {
      await base44.asServiceRole.entities.PatientPortalPresence.update(existing.id, record);
    } else {
      await base44.asServiceRole.entities.PatientPortalPresence.create(record);
    }

    return Response.json({ ok: true, watching: true });
  } catch (error) {
    return Response.json({ ok: false, error: error.message }, { status: 500 });
  }
});
