/**
 * voiceDataWrites.js — the value writes the VOICE assistant owns.
 *
 * OWNER SPLIT (10 Dec 2026): "the voice assistant gains phone, patient notes,
 * delivery notes, unit/buzzer, COD amount add/update/remove and collected type,
 * patient preference checkboxes and delivery checkboxes, while the AI only
 * reads those back." So this module is voice-only. The AI panel must never call
 * it; it reads the same fields and explains the taps.
 *
 * Two rules from the owner that shape everything here:
 *  1. TARGET: "if a request is made to change the settings of a delivery or a
 *     patient without the patient's name in the request it would be assumed it
 *     is the current stop the driver's on. Otherwise the driver will iterate
 *     which stop order number or which delivery by stop name whether it's a
 *     store, an interstore or patient."
 *  2. BUZZER: "the buzzer is part of the unit number... 101 Buzz 123, within the
 *     unit number field. We always put the word Buzz between the two."
 *
 * Writes take the same paths a hand edit takes: delivery fields go through
 * updateDeliveryLocal (offline queue, broadcast, sanitizer allowlist), patient
 * fields through the Patient entity. Nothing here bypasses those.
 */
import { base44 } from '@/api/base44Client';
import { updateDeliveryLocal } from '@/components/utils/offlineMutations';
import { COD_TYPE_OPTIONS_ACTIVE } from '@/components/utils/codPaymentTypes';
import { scoreNameMatch } from './heyDocParser';

const clean = (v) => String(v ?? '').trim();

// ── Buzzer / unit ───────────────────────────────────────────────────────────
// Canonical stored form: "101 Buzz 123" (capital B, single spaces). The two
// spoken forms the owner named both normalize to it.
export function composeUnitNumber({ unit = '', buzz = '', existingUnit = '' } = {}) {
  const u = clean(unit);
  const b = clean(buzz);
  if (!u && !b) return '';
  if (u && !b) return u;
  if (!u && b) {
    // A buzz alone keeps whatever unit the patient already has.
    const prior = clean(existingUnit).split(/\s+buzz\s+/i)[0].trim();
    return prior ? `${prior} Buzz ${b}` : `Buzz ${b}`;
  }
  return `${u} Buzz ${b}`;
}

// ── Target resolution ───────────────────────────────────────────────────────
// No name in the request means the stop the driver is on. Otherwise a stop
// order number, or a name matched against patient, store and interstore labels.
export function resolveVoiceTarget({ deliveries = [], currentStop = null, targetText = null } = {}) {
  const t = clean(targetText);
  if (!t) {
    return currentStop ? { delivery: currentStop, label: describeStop(currentStop) } : { error: 'no_current_stop' };
  }
  const pool = (deliveries || []).filter(Boolean);

  // "stop 6" / "number 6" / a bare number
  const numMatch = t.match(/(?:stop\s*(?:number\s*)?)?(\d{1,3})\b/i);
  if (numMatch && /^\s*(?:stop|number)?\s*\d{1,3}\s*$/i.test(t.replace(/the\s+/i, ''))) {
    const want = Number(numMatch[1]);
    const hit = pool.find((d) => Number(d.stop_order) === want);
    if (hit) return { delivery: hit, label: describeStop(hit) };
    return { error: 'stop_number_not_found', number: want };
  }

  const scored = [];
  for (const d of pool) {
    const label = describeStop(d);
    const s = Math.max(
      scoreNameMatch(d.patient_name, t),
      scoreNameMatch(d.store_name, t),
      scoreNameMatch(d._interstore_dest_name, t),
      scoreNameMatch(label, t),
    );
    if (s > 0) scored.push({ delivery: d, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return { error: 'target_not_found', target: t };
  const top = scored[0];
  const next = scored[1];
  if (next && top.score - next.score < 10 && next.score >= 35) {
    return { error: 'ambiguous', target: t, candidates: [describeStop(top.delivery), describeStop(next.delivery)] };
  }
  return { delivery: top.delivery, label: describeStop(top.delivery) };
}

export function describeStop(d) {
  if (!d) return 'this stop';
  const who = clean(d.patient_name) || clean(d.store_name) || clean(d._interstore_dest_name) || 'this stop';
  const num = d.stop_order ? `Stop ${d.stop_order}` : '';
  return num ? `${num}, ${who}` : who;
}

// ── Field maps ──────────────────────────────────────────────────────────────
export const PATIENT_PREF_FIELDS = {
  call_upon_arrival: 'call on arrival',
  ring_bell: 'ring the bell',
  dont_ring_bell: "don't ring the bell",
  mailbox_ok: 'mailbox',
  back_door: 'back door',
};

export const DELIVERY_OPTION_FIELDS = {
  fridge_item: 'fridge item',
  oversized: 'oversized',
  signature_needed: 'signature required',
  first_delivery: 'first delivery',
  no_charge: 'no charge',
};

const findPatient = (delivery, patients = []) =>
  (patients || []).find((p) => p && p.id === delivery?.patient_id) || null;

const fmtMoney = (n) => `$${Number(n || 0).toFixed(2)}`;

/**
 * Apply one voice write.
 * @param {object} args
 * @param {object} args.delivery target Delivery row
 * @param {object} args.intent  {type, ...} from the parser
 * @param {array}  args.patients
 * @returns {Promise<{ok:boolean, before:string, after:string, message:string, speech:string}>}
 */
export async function applyVoiceDataWrite({ delivery, intent, patients = [] }) {
  if (!delivery) return { ok: false, message: 'No stop to change.', speech: 'I could not find that stop.' };
  const label = describeStop(delivery);
  const patient = findPatient(delivery, patients);

  const patientField = async (field, value, humanField, after, beforeText = null) => {
    if (!delivery.patient_id) {
      return { ok: false, message: `${label} has no patient record to change.`, speech: `${label} has no patient record, so I could not change the ${humanField}.` };
    }
    const before = beforeText !== null ? beforeText : clean(patient?.[field]);
    try {
      await base44.entities.Patient.update(delivery.patient_id, { [field]: value });
      return {
        ok: true,
        before,
        after: clean(after ?? value),
        message: `${humanField} on ${label}: "${before || '(blank)'}" -> "${clean(after ?? value) || '(blank)'}"`,
        speech: `Done. The ${humanField} for ${label} is now ${clean(after ?? value) || 'blank'}.`,
      };
    } catch (e) {
      return { ok: false, message: `Save failed: ${e?.message || e}`, speech: `I could not save that. The ${humanField} is unchanged.` };
    }
  };

  const deliveryField = async (patch, humanField, after, beforeText = null) => {
    const field = Object.keys(patch)[0];
    // Arrays (cod_payments) and booleans would read as "[object Object]" and
    // "false" in the audit line, so callers can hand in a readable before.
    const before = beforeText !== null ? beforeText : clean(delivery[field]);
    try {
      await updateDeliveryLocal(delivery.id, patch);
      return {
        ok: true,
        before,
        after: clean(after ?? patch[field]),
        message: `${humanField} on ${label}: "${before || '(blank)'}" -> "${clean(after ?? patch[field]) || '(blank)'}"`,
        speech: `Done. The ${humanField} for ${label} is now ${clean(after ?? patch[field]) || 'blank'}.`,
      };
    } catch (e) {
      return { ok: false, message: `Save failed: ${e?.message || e}`, speech: `I could not save that. The ${humanField} is unchanged.` };
    }
  };

  switch (intent.type) {
    case 'set_phone':
      return patientField('phone', clean(intent.value), 'phone number');

    case 'set_patient_notes':
      return patientField('notes', clean(intent.value), 'patient note');

    case 'set_delivery_notes':
      return deliveryField({ delivery_notes: clean(intent.value) }, 'delivery note');

    case 'set_unit': {
      const after = composeUnitNumber({
        unit: intent.unit,
        buzz: intent.buzz,
        existingUnit: patient?.unit_number || '',
      });
      if (!after) {
        return { ok: false, message: 'No unit or buzzer heard.', speech: 'I did not catch a unit number.' };
      }
      return patientField('unit_number', after, 'unit number', after);
    }

    case 'set_cod_amount': {
      const current = Number(delivery.cod_total_amount_required || 0);
      const amount = Number(intent.value || 0);
      let next = amount;
      if (intent.op === 'add') next = current + amount;
      else if (intent.op === 'remove') next = Math.max(0, current - amount);
      next = Math.round(next * 100) / 100;
      if (intent.op === 'clear') next = 0;
      if (!Number.isFinite(next)) {
        return { ok: false, message: 'No amount heard.', speech: 'I did not catch the amount.' };
      }
      return deliveryField({ cod_total_amount_required: next }, 'COD amount', fmtMoney(next));
    }

    case 'set_cod_type': {
      const wanted = clean(intent.value);
      const match = COD_TYPE_OPTIONS_ACTIVE.find((o) => o.value.toLowerCase() === wanted.toLowerCase());
      if (!match) {
        return {
          ok: false,
          message: `Unknown collection type "${wanted}".`,
          speech: `I do not know the type ${wanted}. Say cash, debit, credit, cheque or e-transfer.`,
        };
      }
      const payments = Array.isArray(delivery.cod_payments) ? delivery.cod_payments : [];
      if (!payments.length) {
        return {
          ok: false,
          message: `${label} has no collection recorded to retype.`,
          speech: `${label} has no COD collected yet, so there is no type to change.`,
        };
      }
      const before = clean(payments[0]?.type);
      const next = payments.map((p) => ({ ...p, type: match.value }));
      return deliveryField({ cod_payments: next }, 'collected COD type', match.value, before || '(none)');
    }

    case 'set_patient_pref': {
      const field = intent.field;
      if (!PATIENT_PREF_FIELDS[field]) {
        return { ok: false, message: 'Unknown preference.', speech: 'I do not know that preference.' };
      }
      return patientField(field, !!intent.on, PATIENT_PREF_FIELDS[field], intent.on ? 'on' : 'off', patient?.[field] ? 'on' : 'off');
    }

    case 'set_delivery_option': {
      const field = intent.field;
      if (!DELIVERY_OPTION_FIELDS[field]) {
        return { ok: false, message: 'Unknown delivery option.', speech: 'I do not know that option.' };
      }
      return deliveryField({ [field]: !!intent.on }, DELIVERY_OPTION_FIELDS[field], intent.on ? 'on' : 'off', delivery[field] ? 'on' : 'off');
    }

    default:
      return { ok: false, message: `Nothing to write for "${intent.type}".`, speech: 'I did not understand what to change.' };
  }
}

/**
 * Human sentence for the spoken read-back before the driver says yes.
 * The owner's rule is that a value is never written on a guess.
 */
export function describeVoiceWrite(intent, label) {
  switch (intent.type) {
    case 'set_phone':
      return `Set the phone number for ${label} to ${clean(intent.value)}?`;
    case 'set_patient_notes':
      return `Set the patient note for ${label} to "${clean(intent.value)}"?`;
    case 'set_delivery_notes':
      return `Set the delivery note for ${label} to "${clean(intent.value)}"?`;
    case 'set_unit':
      return intent.buzz
        ? `Set the unit number for ${label} to ${composeUnitNumber({ unit: intent.unit, buzz: intent.buzz, existingUnit: '' }).replace(' Buzz ', ' Buzz ')}?`
        : `Set the unit number for ${label} to ${clean(intent.unit)}?`;
    case 'set_cod_amount': {
      const amt = fmtMoney(intent.value);
      if (intent.op === 'add') return `Add ${amt} to the COD for ${label}?`;
      if (intent.op === 'remove') return `Remove ${amt} from the COD for ${label}?`;
      if (intent.op === 'clear') return `Clear the COD amount for ${label}?`;
      return `Set the COD for ${label} to ${amt}?`;
    }
    case 'set_cod_type':
      return `Change the collected COD type for ${label} to ${clean(intent.value)}?`;
    case 'set_patient_pref':
      return `Turn ${intent.on ? 'on' : 'off'} ${PATIENT_PREF_FIELDS[intent.field] || intent.field} for ${label}?`;
    case 'set_delivery_option':
      return `Turn ${intent.on ? 'on' : 'off'} ${DELIVERY_OPTION_FIELDS[intent.field] || intent.field} for ${label}?`;
    default:
      return 'Change that?';
  }
}
