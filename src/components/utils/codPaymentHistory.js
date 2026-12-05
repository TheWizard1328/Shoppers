import { base44 } from '@/api/base44Client';
import { edmontonTodayKey } from './albertaTime';

/**
 * COD payment-habit profile (owner request Dec 4 2026).
 *
 * When a driver arrives at a COD stop the Square button pops an info balloon
 * showing the amount owing plus how that patient usually pays, so the driver
 * knows whether to expect cash in hand or a card.
 *
 * OWNER'S CLASSIFICATION RULE (exact):
 *   cash or e-transfer            -> Cash
 *   debit or credit               -> Card
 *   anything else                 -> Other
 *
 * The recorded tender strings are not tidy: the live data holds 'Debit',
 * 'Credit', 'Cash', 'credit', 'debit', 'E-Transfer' and 'Cheque', so matching is
 * case-insensitive and ignores punctuation, which also catches 'eTransfer',
 * 'e_transfer' and 'Interac e-Transfer'.
 *
 * "Most frequent payment type listed first" — the profile is sorted by how many
 * times the patient paid that way, with amount breaking ties.
 */

export const TENDER_KEYS = { CASH: 'cash', CARD: 'card', OTHER: 'other' };

export const TENDER_LABELS = {
  [TENDER_KEYS.CASH]: 'Cash',
  [TENDER_KEYS.CARD]: 'Card',
  [TENDER_KEYS.OTHER]: 'Other',
};

// Short explanation shown under each row in the balloon.
export const TENDER_HINTS = {
  [TENDER_KEYS.CASH]: 'cash or e-transfer',
  [TENDER_KEYS.CARD]: 'debit or credit',
  [TENDER_KEYS.OTHER]: 'another method',
};

/** Normalise a raw tender string: lowercase, letters and digits only. */
const normaliseTender = (raw) => String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Map one recorded tender to the owner's three buckets.
 * Anything unrecognised (Cheque, blank, null) is 'other'.
 */
export const classifyTender = (raw) => {
  const t = normaliseTender(raw);
  if (!t) return TENDER_KEYS.OTHER;
  // CASH: cash, and every e-transfer spelling (eTransfer, e_transfer,
  // 'Interac e-Transfer'). Checked first because 'interac etransfer' also
  // contains a card word.
  if (t.includes('etransfer')) return TENDER_KEYS.CASH;
  if (t === 'emt' || t.startsWith('cash')) return TENDER_KEYS.CASH;
  // CARD: debit and credit, including 'Interac Debit' and 'Visa Debit'.
  if (t.includes('debit') || t.includes('credit')) return TENDER_KEYS.CARD;
  // OWNER'S RULE: anything else (Cheque, a bare 'Interac', blank) is Other.
  return TENDER_KEYS.OTHER;
};

/**
 * Build the profile from a list of delivery records.
 * Every COD payment entry on a past delivery counts as one payment.
 *
 * Returns null when there is no history to report, so the caller can render the
 * balloon without a statistics block rather than an empty one.
 */
export const buildPaymentProfile = (deliveries = []) => {
  const buckets = {
    [TENDER_KEYS.CASH]: { key: TENDER_KEYS.CASH, label: TENDER_LABELS[TENDER_KEYS.CASH], hint: TENDER_HINTS[TENDER_KEYS.CASH], count: 0, amount: 0 },
    [TENDER_KEYS.CARD]: { key: TENDER_KEYS.CARD, label: TENDER_LABELS[TENDER_KEYS.CARD], hint: TENDER_HINTS[TENDER_KEYS.CARD], count: 0, amount: 0 },
    [TENDER_KEYS.OTHER]: { key: TENDER_KEYS.OTHER, label: TENDER_LABELS[TENDER_KEYS.OTHER], hint: TENDER_HINTS[TENDER_KEYS.OTHER], count: 0, amount: 0 },
  };

  let total = 0;
  let totalAmount = 0;

  for (const delivery of deliveries || []) {
    const payments = Array.isArray(delivery?.cod_payments) ? delivery.cod_payments : [];
    for (const payment of payments) {
      const amount = parseFloat(payment?.amount);
      const bucket = buckets[classifyTender(payment?.type)];
      bucket.count += 1;
      if (Number.isFinite(amount) && amount > 0) {
        bucket.amount += amount;
        totalAmount += amount;
      }
      total += 1;
    }
  }

  if (total === 0) return null;

  const rows = Object.values(buckets)
    .filter((row) => row.count > 0)
    // Most frequent first; the amount paid that way breaks a tie.
    .sort((a, b) => b.count - a.count || b.amount - a.amount)
    .map((row) => ({
      ...row,
      amount: Math.round(row.amount * 100) / 100,
      share: Math.round((row.count / total) * 100),
    }));

  return {
    total,
    totalAmount: Math.round(totalAmount * 100) / 100,
    rows,
    top: rows[0] || null,
  };
};

// ── Same-person matching (owner rule Dec 4 2026) ─────────────────────────────
// A patient can hold MORE THAN ONE RECORD because they moved, so the habit must
// not stop at the stop's own patient_id. The owner asked for the id lookup to be
// backed up by a name match, and by a name + phone match.
//
//   same patient id           always counts
//   same name AND same phone  strongest alias (the usual moved-patient case)
//   same name only            the owner's backup match
//   same phone only           also the same person, so it counts too
//
// Names compare case/space/punctuation insensitive; phones compare digits only
// and on the last 10 digits, so '(780) 555-1234' and '7805551234' agree.
const normalisePersonName = (raw) => String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const normalisePhone = (raw) => {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
};

const personPhones = (row) => [row?.phone, row?.phone_secondary]
  .map(normalisePhone)
  .filter((value) => value && value.length >= 7);

/**
 * Every patient id that belongs to this person: the stop's own id, plus any
 * record matching on name and/or phone.
 */
export const resolveSamePersonPatientIds = async ({ patientId, patientName = '', patientPhone = '' } = {}) => {
  const ids = new Set();
  const anchorId = String(patientId || '').trim();
  if (anchorId) ids.add(anchorId);

  let name = String(patientName || '').trim();
  let phone = String(patientPhone || '').trim();

  // The caller may only know the id (older call sites). Read the anchor record
  // once so the name/phone backup still works, and pick up its transfer source.
  if (!name && anchorId) {
    const rows = await base44.entities.Patient.filter({ id: anchorId }, 'id', 1).catch(() => []);
    const anchor = Array.isArray(rows) ? rows[0] : null;
    if (anchor) {
      name = String(anchor.full_name || '').trim();
      phone = phone || String(anchor.phone || '').trim();
      if (anchor.source_patient_id) ids.add(String(anchor.source_patient_id));
    }
  }

  const wantedName = normalisePersonName(name);
  const wantedPhones = new Set(personPhones({ phone, phone_secondary: '' }));
  if (!wantedName && wantedPhones.size === 0) return [...ids];

  // Two small filtered reads at most: exact name, exact primary phone. Each is
  // server-side and capped, so this never pages the patient table.
  const reads = [];
  if (name) reads.push(base44.entities.Patient.filter({ full_name: name }, '-updated_date', 50).catch(() => []));
  if (phone) reads.push(base44.entities.Patient.filter({ phone }, '-updated_date', 50).catch(() => []));
  if (reads.length === 0) return [...ids];

  const [byName = [], byPhone = []] = await Promise.all(reads);

  for (const row of [...byName, ...byPhone]) {
    if (!row?.id) continue;
    const sameName = wantedName && normalisePersonName(row.full_name) === wantedName;
    const samePhone = personPhones(row).some((value) => wantedPhones.has(value));
    if (sameName || samePhone) ids.add(String(row.id));
  }

  return [...ids];
};

// ── Cached loader (one entry per stop's own patient id) ─────────────────────
// A handful of small filtered reads per arrival, kept for the session. The
// balloon only fires when a driver actually arrives at a COD stop, so this is
// never a per-card or per-render query.
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_AGE_DAYS = 400;
const profileCache = new Map(); // patientId -> { at, profile }

const daysAgoIso = (days) => {
  // OWNER RULE (Dec 4 2026): every date the app derives uses the city's local day,
  // never the UTC day. Taking toISOString() here read as tomorrow after 5 PM MST.
  const d = new Date();
  d.setDate(d.getDate() - days);
  return edmontonTodayKey(d);
};

/**
 * Load one patient's COD payment habit.
 * Returns null when the patient has no recorded COD payments (or on failure —
 * the balloon still shows the amount owing).
 */
export const loadPatientPaymentProfile = async (
  patientId,
  { patientName = '', patientPhone = '', force = false } = {},
) => {
  const key = String(patientId || '');
  if (!key) return null;

  const cached = profileCache.get(key);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.profile;

  try {
    // OWNER RULE (Dec 4 2026): include every record that is the same person, so a
    // patient who moved keeps their habit instead of showing "no history".
    const ids = await resolveSamePersonPatientIds({ patientId: key, patientName, patientPhone });

    // A patient's own deliveries — a few dozen rows at most. The date floor keeps
    // the read small while still covering a couple of years of habit.
    const rows = await base44.entities.Delivery.filter(
      {
        patient_id: ids.length > 1 ? { $in: ids } : (ids[0] || key),
        delivery_date: { $gte: daysAgoIso(MAX_AGE_DAYS) },
      },
      '-delivery_date',
      200,
    ).catch(() => []);

    const profile = buildPaymentProfile(rows || []);
    if (profile) profile.matchedPatients = ids.length;
    profileCache.set(key, { at: Date.now(), profile });
    return profile;
  } catch {
    // Offline or a failed read: do not cache the miss, so the next arrival retries.
    return cached ? cached.profile : null;
  }
};

/** Test/teardown hook. */
export const clearPaymentProfileCache = () => profileCache.clear();
