import { base44 } from '@/api/base44Client';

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

// ── Cached loader ───────────────────────────────────────────────────────────
// One small filtered read per patient, kept for the session. The balloon only
// fires when a driver actually arrives at a COD stop, so this is a handful of
// reads a day, never a per-card or per-render query.
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_AGE_DAYS = 400;
const profileCache = new Map(); // patientId -> { at, profile }

const daysAgoIso = (days) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
};

/**
 * Load one patient's COD payment habit.
 * Returns null when the patient has no recorded COD payments (or on failure —
 * the balloon still shows the amount owing).
 */
export const loadPatientPaymentProfile = async (patientId, { force = false } = {}) => {
  const key = String(patientId || '');
  if (!key) return null;

  const cached = profileCache.get(key);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.profile;

  try {
    // A patient's own deliveries only — a few dozen rows at most. The date floor
    // keeps the read small while still covering a couple of years of habit.
    const rows = await base44.entities.Delivery.filter(
      { patient_id: key, delivery_date: { $gte: daysAgoIso(MAX_AGE_DAYS) } },
      '-delivery_date',
      200,
    ).catch(() => []);

    const profile = buildPaymentProfile(rows || []);
    profileCache.set(key, { at: Date.now(), profile });
    return profile;
  } catch {
    // Offline or a failed read: do not cache the miss, so the next arrival retries.
    return cached ? cached.profile : null;
  }
};

/** Test/teardown hook. */
export const clearPaymentProfileCache = () => profileCache.clear();
