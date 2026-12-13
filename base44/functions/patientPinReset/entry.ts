import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';
import { patientPayload, phoneMatches } from '../../shared/patientPin.ts';
import { sendPushToUser } from '../../shared/pushDelivery.ts';

/**
 * patientPinReset — the durable PIN reset queue for the patient portal.
 *
 * Actions (body.action):
 *   request → PUBLIC. A patient on the login page asks for a reset. The request
 *             is stored in PinResetRequest and the App Owner's devices are pushed.
 *   list    → OWNER ONLY. Pending requests, newest first (the in-app dialog).
 *   clear   → OWNER ONLY. Wipes the patient's stored PIN hash so the portal asks
 *             them to choose a brand-new PIN on their next sign-in, stamps
 *             pincode_last_updated, closes the request and pushes the patient.
 *
 * Patients are not Base44 users, so `request` runs unauthenticated but still
 * requires the phone on the record to match — nobody can queue a reset for a
 * patient whose number they do not already know.
 */

const OWNER_PLATFORM_USER_ID = '68570f3cd01bfa2d2408a9d7';

const isOwner = (user: any) =>
  !!user && (user.id === OWNER_PLATFORM_USER_ID || user.role === 'admin');

/** Every PushSubscription key the owner's own devices may sit under. */
async function ownerPushKeys(base44: any) {
  const keys = new Set<string>([OWNER_PLATFORM_USER_ID]);
  const appUsers = await base44.asServiceRole.entities.AppUser
    .filter({ user_id: OWNER_PLATFORM_USER_ID })
    .catch(() => []);
  for (const u of appUsers || []) if (u?.id) keys.add(String(u.id));
  return Array.from(keys);
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'request');

    // ── Patient requests a reset (public) ──────────────────────────────────
    if (action === 'request') {
      const { patient_id, phone } = body;
      if (!patient_id || !phone) {
        return Response.json({ ok: false, error: 'Patient and phone are required.' }, { status: 400 });
      }

      let patient: any = null;
      try { patient = await base44.asServiceRole.entities.Patient.get(patient_id); } catch (_) { patient = null; }
      if (!patient || patient.status !== 'active') {
        return Response.json({ ok: false, error: 'Patient not found.' }, { status: 404 });
      }
      if (!phoneMatches(patient, phone)) {
        return Response.json({ ok: false, error: 'Phone number does not match our records.' }, { status: 401 });
      }

      const store = patient.store_id
        ? await base44.asServiceRole.entities.Store.get(patient.store_id).catch(() => null)
        : null;

      // One open request per patient — asking twice must not stack the queue.
      const open = await base44.asServiceRole.entities.PinResetRequest
        .filter({ patient_id, status: 'pending' })
        .catch(() => []);
      const existing = (open || [])[0];
      if (existing) {
        return Response.json({ ok: true, request_id: existing.id, already_pending: true });
      }

      const request = await base44.asServiceRole.entities.PinResetRequest.create({
        patient_id,
        patient_name: patient.full_name || 'Patient',
        phone: patient.phone || phone,
        store_id: patient.store_id || '',
        store_name: store?.name || '',
        status: 'pending',
        requested_at: new Date().toISOString(),
      });

      // Owner push — the dialog catches up on next load/foreground anyway.
      let pushed = 0;
      for (const key of await ownerPushKeys(base44)) {
        const result = await sendPushToUser(base44, key, {
          title: 'PIN reset request',
          body: `${patient.full_name || 'A patient'} requested a PIN reset for the patient portal.`,
          url: '/',
          tag: 'patient-pin-reset',
          data: { pin_reset_request_id: request.id },
        }).catch(() => ({ sent: 0 }));
        pushed += result?.sent || 0;
      }

      return Response.json({ ok: true, request_id: request.id, pushed });
    }

    // ── Everything below is owner-only ─────────────────────────────────────
    const user = await base44.auth.me().catch(() => null);
    if (!isOwner(user)) {
      return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    if (action === 'list') {
      const rows = await base44.asServiceRole.entities.PinResetRequest
        .filter({ status: 'pending' }, '-requested_at', 20)
        .catch(() => []);
      return Response.json({ ok: true, requests: rows || [] });
    }

    if (action === 'clear') {
      const requestId = body.request_id ? String(body.request_id) : '';
      const patientId = body.patient_id ? String(body.patient_id) : '';

      let request: any = null;
      if (requestId) request = await base44.asServiceRole.entities.PinResetRequest.get(requestId).catch(() => null);
      const targetPatientId = request?.patient_id || patientId;
      if (!targetPatientId) {
        return Response.json({ ok: false, error: 'A request or patient is required.' }, { status: 400 });
      }

      const patient = await base44.asServiceRole.entities.Patient.get(targetPatientId).catch(() => null);
      if (!patient) return Response.json({ ok: false, error: 'Patient not found.' }, { status: 404 });

      // CLEAR, do not hand out a temporary PIN (owner request Dec 12 2026):
      // an empty hash is exactly what the portal treats as "no PIN yet", so the
      // next load of the login page asks the patient to create their own.
      await base44.asServiceRole.entities.Patient.update(patient.id, {
        patient_pin: '',
        patient_pin_temp: false,
        pincode_last_updated: new Date().toISOString(),
      });

      if (request?.id) {
        await base44.asServiceRole.entities.PinResetRequest.update(request.id, {
          status: 'completed',
          resolved_at: new Date().toISOString(),
          resolved_by_name: user.full_name || 'App Owner',
        }).catch(() => {});
      } else {
        // Clear pressed without an open request row — close any that exist.
        const open = await base44.asServiceRole.entities.PinResetRequest
          .filter({ patient_id: patient.id, status: 'pending' })
          .catch(() => []);
        for (const row of open || []) {
          await base44.asServiceRole.entities.PinResetRequest.update(row.id, {
            status: 'completed',
            resolved_at: new Date().toISOString(),
            resolved_by_name: user.full_name || 'App Owner',
          }).catch(() => {});
        }
      }

      const push = await sendPushToUser(base44, `patient:${patient.id}`, {
        title: 'Your PIN was cleared',
        body: 'Open the patient portal and create a new PIN.',
        url: '/patient-login',
        tag: 'patient-pin-reset-done',
        data: { patient_id: patient.id },
      }).catch(() => ({ sent: 0 }));

      return Response.json({ ok: true, patient: patientPayload(patient), pushed: push?.sent || 0 });
    }

    return Response.json({ ok: false, error: `Unknown action: ${action}` }, { status: 400 });
  } catch (error: any) {
    return Response.json({ ok: false, error: error?.message || 'Unknown error' }, { status: 500 });
  }
});