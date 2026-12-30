import { ensureDeliveryIdentity } from './deliveryIdentity';
import { normalizeCodType } from './codPaymentTypes';
import { base44 } from '@/api/base44Client';
import { offlineDB } from './offlineDatabase';

const FALLBACK_ALLOWED_FIELDS = new Set([
  // ── Identity / assignment ──────────────────────────────────────────────────
  'company_id',
  'delivery_id',
  'patient_id',
  'driver_id',
  'driver_name',
  'created_by_app_user_id',
  'delivery_date',
  'status',
  'tracking_number',
  'stop_order',
  'stop_id',
  'puid',
  'prescription_number',
  'time_window_inferred', 'delivery_notes',
  'route_commit_at',
  'route_commit_count',
  'route_commit_ids',
  'delivery_instructions',
  'store_id',
  // ── Inter-store transfer metadata ──────────────────────────────────────────
  '_interstore_source_id',
  '_interstore_source_name',
  '_interstore_dest_id',
  '_interstore_dest_name',
  // ── Time windows ──────────────────────────────────────────────────────────
  'delivery_time_start',
  'delivery_time_end',
  'delivery_time_eta',
  'arrival_time',
  'actual_delivery_time',
  'ampm_deliveries',
  // ── Route / polyline ──────────────────────────────────────────────────────
  'encoded_polyline',
  'polyline_from_order',
  'deviation_waypoints',
  'transport_mode',
  'estimated_distance_km',
  'estimated_duration_minutes',
  'first_leg_origin_lat',
  'first_leg_origin_lng',
  'polyline_saved_at',
  'PolylineUpdated',
  'travel_dist',
  'extra_time',
  'paid_km_override',
  // ── Cycling markers ───────────────────────────────────────────────────────
  'is_cycling_marker',
  'cycling_latitude',
  'cycling_location_id',
  'cycling_location_name',
  'cycling_longitude',
  // ── Route sequencing ──────────────────────────────────────────────────────
  'isNextDelivery',
  // Which device set the flag (owner direction Nov 12 2026). Travels with the
  // flag so the guard knows who may repair it.
  'next_flag_owner',
  // ── COD / payments ────────────────────────────────────────────────────────
  'cod_total_amount_required',
  'cod_payments',
  'cod_card_spend_at',
  // Green/red Square card badge chosen on the Add to Route / Edit Delivery forms.
  'cod_card_spend_expected',
  'cod_returned_at',
  'cod_retried_at',
  'retried_at',
  'retry_delivery_id',
  'returned_at',
  'cod_retried_amount',
  'cod_retry_delivery_id',
  // Refund request (owner request Dec 18 2026): a driver picking the Refund
  // collection type flags the COD for the assigned dispatcher's red badge.
  'cod_refund_requested',
  'cod_refund_requested_at',
  'cod_refund_requested_by_name',
  // Marked Refunded on Square Balances (added w92, missing from this list).
  'cod_refunded_at',
  'cod_refunded_amount',
  'cod_refunded_tender',
  'cp_envelopes',
  // ── Delivery attributes ───────────────────────────────────────────────────
  'signature_needed',
  'signature_image_url',
  'proof_photo_urls',
  'barcode_values',
  'receipt_barcode_values',
  'fridge_item',
  'oversized',
  'dmr_pickup',
  'after_hours_pickup',
  'no_charge',
  'first_delivery',
]);

const INTERNAL_ONLY_FIELDS = new Set([
  'id',
  'created_date',
  'updated_date',
  'created_by',
  '_isLocal',
  '_tempId',
  '_isBatchSave',
  '_stagedDeliveries',
  '_wasEdited',
  'isNew',
  'store_name',
  'store_abbreviation',
  'distanceFromStore',
  'delivery_address',
  'latitude',
  'longitude',
  'patient_name',
  'patient_phone',
  'store_phone',
  'time_window_start',
  'time_window_end',
  'unit_number',
  'mailbox_ok',
  'call_upon_arrival',
  'ring_bell',
  'dont_ring_bell',
  'back_door',
  'recurring',
  'recurring_daily',
  'recurring_weekly_mon',
  'recurring_weekly_tue',
  'recurring_weekly_wed',
  'recurring_weekly_thu',
  'recurring_weekly_fri',
  'recurring_weekly_sat',
  'recurring_weekly_sun',
  'recurring_biweekly',
  'recurring_weekly_x4',
  'recurring_monthly',
  'recurring_bimonthly'
]);

let deliverySchemaPromise = null;

const getDeliverySchema = async () => {
  if (!deliverySchemaPromise) {
    const schemaLoader = base44?.entities?.Delivery?.schema;
    deliverySchemaPromise = typeof schemaLoader === 'function'
      ? schemaLoader().catch(() => null)
      : Promise.resolve(null);
  }
  return deliverySchemaPromise;
};

const normalizeValue = (key, value, fieldSchema) => {
  if (value === undefined) return undefined;
  if (value === null) {
    // Allow explicit null for clearable string fields (time windows, etc.)
    // so they can be cleared on the backend. Other string fields fall back to ''.
    const NULLABLE_STRING_FIELDS = new Set(['delivery_time_start', 'delivery_time_end', 'delivery_time_eta', 'driver_id', 'puid']);
    if (NULLABLE_STRING_FIELDS.has(key)) return null;
    if (fieldSchema?.type === 'string') return '';
    if (fieldSchema?.type === 'array') return [];
    return undefined;
  }
  if ((key === 'barcode_values' || key === 'receipt_barcode_values' || key === 'proof_photo_urls') && !Array.isArray(value)) {
    return [];
  }
  if (key === 'cod_payments' && !Array.isArray(value)) {
    return undefined;
  }
  // Normalize delivery_date: strip ISO timestamp suffix → plain YYYY-MM-DD
  if (key === 'delivery_date' && typeof value === 'string' && value.length > 10 && value.includes('T')) {
    return value.slice(0, 10);
  }
  return value;
};

// ▸ DRIVER NAME SAFETY NET (owner report Dec 5 2026): Sharuk's Add to Route
// stops created from 4:03 PM on landed with the platform login name "sharu
// harshan" while everything before carried the AppUser name "Sharuk", and the
// Square Balances badge showed both spellings for one driver. Rule (w39):
// Delivery.driver_name is ALWAYS the AppUser.user_name for that driver_id, no
// matter which path built the payload. Every create and update funnels through
// this sanitizer, so the name is resolved HERE from the AppUser the device
// already holds. It only ever REPLACES a name with the AppUser's; when no
// AppUser resolves the incoming value is left exactly as it was, so this can
// never blank a name. Cached per driver id so a batch of nine stops costs one
// lookup, and a miss is not cached so a late-loading AppUser still resolves.
const driverNameCache = new Map();
const canonicalDriverName = async (driverId) => {
  const id = driverId ? String(driverId) : '';
  if (!id || id === 'unassigned') return null;
  if (driverNameCache.has(id)) return driverNameCache.get(id);
  try {
    let rows = await offlineDB.getByIndex(offlineDB.STORES.APP_USERS, 'user_id', id).catch(() => []);
    let name = String(rows?.[0]?.user_name || '').trim();
    if (!name) {
      const byId = await offlineDB.getById?.(offlineDB.STORES.APP_USERS, id).catch(() => null);
      name = String(byId?.user_name || '').trim();
    }
    if (name) { driverNameCache.set(id, name); return name; }
  } catch { /* fall through: leave the incoming name alone */ }
  return null;
};

export const sanitizeDeliveryPayload = async (delivery = {}, options = {}) => {
  // stampIdentity:false — for UPDATE payloads. An update is a partial object with
  // no delivery_id, so stamping here minted a brand-new DID- id and the caller
  // then wrote it over a real ISD-/ISP- id (owner report Nov 18 2026).
  const { stampIdentity = true } = options;
  const schema = await getDeliverySchema();
  const schemaProperties = schema?.properties || {};
  // OWNER REPORT (Dec 18 2026): "I just updated her COD to Request Refund and the
  // Square Balances page did not update on other devices when the WS came in."
  // The gate used the LIVE schema OR the fallback list, never both, so a field
  // that the client's schema copy did not know yet (cod_refund_requested was
  // added the same evening) was silently stripped from the payload — the note
  // landed, the flag never did, and every refund surface had nothing to read.
  // The fallback list is now a UNION with the schema, so a newly shipped field
  // can never be dropped again by a stale schema copy.
  const allowedFields = new Set([...Object.keys(schemaProperties), ...FALLBACK_ALLOWED_FIELDS]);


  const clean = Object.entries(delivery).reduce((acc, [key, rawValue]) => {
    if (INTERNAL_ONLY_FIELDS.has(key)) return acc;
    if (!allowedFields.has(key)) return acc;

    const value = normalizeValue(key, rawValue, schemaProperties[key]);
    if (value === undefined) return acc;

    acc[key] = value;
    return acc;
  }, {});

  // COLLECTION CONFLICT CLEARING (owner rule Dec 5 2026): "all data for her COD
  // that said her COD was collected should be cleared so there is no conflicts.
  // Even if I just edit and save without making any collection type changes."
  // Any write that asserts the COD tender is authoritative for the money. When
  // the asserted tender carries NO card type (Cash / E-Transfer / Cheque) the
  // money never came back on a card, so the collected-on-card stamps are stale
  // and are cleared here, and the correction note is added when the payload
  // carries the notes (so an existing note is never wiped by a partial patch).
  // The note is what stops a Square ledger row from speaking for this COD.
  if (Array.isArray(delivery?.cod_payments) && delivery.cod_payments.length > 0) {
    const types = delivery.cod_payments.map((pm) => normalizeCodType(pm?.type));
    const cardTender = types.includes('debit') || types.includes('credit');
    // REFUND IS NOT A TENDER CHANGE (owner report Dec 18 2026): "when I mark a
    // COD delivery as Request Refund the system is removing the Card Spend
    // status." A Refund row says the money is coming back, not that it never
    // landed on the card, so it is excluded from the stamp clearing — the swipe
    // still stands until the COD is marked Refunded on Square Balances. It still
    // gets its own "Refund Requested." note below.
    const nonCard = types.some((t) => t && t !== 'debit' && t !== 'credit' && t !== 'refund');
    const refundTender = types.includes('refund');
    if (!cardTender && nonCard) {
      clean.cod_confirmed_collected = false;
      clean.cod_confirmed_collected_at = '';
      clean.cod_card_spend_at = '';
    }
    if (!cardTender && (nonCard || refundTender)) {
      if (typeof clean.delivery_notes === 'string') {
        const lc = clean.delivery_notes.toLowerCase();
        // REFUND (owner report Dec 18 2026): "it is adding a Collected as cash to
        // the notes as well. Please take this out for refund requests." A Refund
        // row is NOT cash collected, so it gets its own marker and never the
        // cash one, and a note that already says Refund Requested. is treated as
        // marked.
        const hasRefundMarker = lc.includes('refund requested.');
        const hasMarker = hasRefundMarker
          || lc.includes('collected in cash.')
          || lc.includes('collected by cheque.')
          || lc.includes('collected by e-transfer.');
        if (!hasMarker) {
          const marker = types.includes('refund') ? 'Refund Requested.'
            : types.includes('cheque') ? 'Collected by cheque.'
            : types.includes('e-transfer') ? 'Collected by e-transfer.'
            : 'Collected in cash.';
          // A Refund marker sits on its own line (owner request Dec 18 2026).
          const isRefundMarker = marker === 'Refund Requested.';
          clean.delivery_notes = clean.delivery_notes
            ? (isRefundMarker ? `${clean.delivery_notes.replace(/\s+$/, '')}\n${marker}` : `${clean.delivery_notes} ${marker}`)
            : marker;
        }
      }
    }
  }



  // NOTE: Status is intentionally NOT coerced here. The caller (handleStatusUpdate,
  // handleFailureConfirm, etc.) is responsible for sending the correct status.
  // Coercing pickup status to en_route was causing failed/pending statuses to be
  // cleared, preventing pending stops from attaching to their assigned pickup.

  // ▸ IDENTITY SAFETY NET (owner report Nov 14 2026): every create goes through
  // this sanitizer, so stamping delivery_id + company_id HERE means no caller
  // can ship a stop with a blank company_id even if it never called
  // ensureDeliveryIdentity itself.
  // Only touch the name when the payload actually carries a driver_id and a
  // driver_name (a partial update with neither never gains one).
  if (clean.driver_id && Object.prototype.hasOwnProperty.call(clean, 'driver_name')) {
    const canonical = await canonicalDriverName(clean.driver_id);
    if (canonical && clean.driver_name !== canonical) clean.driver_name = canonical;
  }

  return stampIdentity ? ensureDeliveryIdentity(clean) : clean;
};

export const sanitizeDeliveryPayloads = async (deliveries = []) => Promise.all((deliveries || []).map((delivery) => sanitizeDeliveryPayload(delivery)));