import { createClientFromRequest } from 'npm:@base44/sdk@0.8.31';
import { hashPin, verifyPin, isValidPin, patientPayload, phoneMatches } from '../../shared/patientPin.ts';

/**
 * patientPinAuth — phone + PIN sign-in for the patient portal.
 *
 * The portal is a public page (patients are not Base44 users), so this runs on
 * the service role and does its own checks: the patient must be active AND the
 * phone must still match the record before a PIN is ever compared or set.
 *
 * Actions (body.action):
 *   login  → { patient_id, phone, pin }        verify the PIN and open the portal
 *   setPin → { patient_id, phone, pin, current_pin? }
 *            first login (no PIN yet) or a new PIN after a temporary one;
 *            when a real PIN already exists, current_pin must verify first.
 */
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'login');
    const { patient_id, phone } = body;

    if (!patient_id || !phone) {
      return Response.json({ success: false, error: 'Patient and phone are required.' }, { status: 400 });
    }

    let patient: any = null;
    try {
      patient = await base44.asServiceRole.entities.Patient.get(patient_id);
    } catch (_) {
      patient = null;
    }
    if (!patient || patient.status !== 'active') {
      return Response.json({ success: false, error: 'Patient not found.' }, { status: 404 });
    }
    if (!phoneMatches(patient, phone)) {
      return Response.json({ success: false, error: 'Phone number does not match our records.' }, { status: 401 });
    }

    if (action === 'setPin') {
      const pin = String(body.pin || '');
      if (!isValidPin(pin)) {
        return Response.json({ success: false, error: 'Choose a PIN of 4 to 8 digits.' });
      }
      if (patient.patient_pin) {
        const current = String(body.current_pin || '');
        if (!current) {
          return Response.json({ success: false, requires_current_pin: true, error: 'Enter your current PIN.' });
        }
        if (!(await verifyPin(current, patient.patient_pin))) {
          return Response.json({ success: false, error: 'Current PIN is incorrect.' }, { status: 401 });
        }
      }

      await base44.asServiceRole.entities.Patient.update(patient.id, {
        patient_pin: await hashPin(pin),
        patient_pin_temp: false,
        pincode_last_updated: new Date().toISOString(),
        last_login_date: new Date().toISOString(),
        portal_login_count: (patient.portal_login_count || 0) + 1,
      });

      return Response.json({ success: true, patient: patientPayload(patient) });
    }

    // ── login ──────────────────────────────────────────────────────────────
    const pin = String(body.pin || '');
    if (!patient.patient_pin) {
      return Response.json({ success: false, requires_setup: true, error: 'Set a PIN to continue.' });
    }
    if (!isValidPin(pin) || !(await verifyPin(pin, patient.patient_pin))) {
      return Response.json({ success: false, error: 'Incorrect PIN. Please try again.' }, { status: 401 });
    }

    const isTemp = patient.patient_pin_temp === true;

    // A temporary PIN only proves the reset happened; the patient must choose
    // their own PIN before the portal opens, so the login is not counted yet.
    if (isTemp) {
      return Response.json({ success: false, requires_pin_change: true, patient: patientPayload(patient) });
    }

    base44.asServiceRole.entities.Patient.update(patient.id, {
      last_login_date: new Date().toISOString(),
      portal_login_count: (patient.portal_login_count || 0) + 1,
    }).catch(() => {});

    return Response.json({ success: true, patient: patientPayload(patient) });
  } catch (error: any) {
    return Response.json({ success: false, error: error?.message || 'Unknown error' }, { status: 500 });
  }
});