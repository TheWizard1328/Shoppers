import { base44 } from '@/api/base44Client';

/**
 * familyScope — one family's data, separated from every other family's.
 *
 * OWNER REQUEST (Dec 6 2026): every entity row carries a family_id so all records
 * can be linked and filtered by family, and no family can reach another family's
 * data. A family is created with a name and a 4–8 digit PIN, and the PIN is only
 * asked for (a) the first time a device opens the app, or (b) when the app has not
 * been opened on that device for more than a week.
 *
 * HOW IT WORKS
 *  - The chosen family id + name live in localStorage on the device. Every write
 *    stamps family_id (stampFamily) and every read is narrowed by familyFilter, so
 *    a device can only ever ask for its own family's rows.
 *  - Legacy rows with no family_id are treated as the signed-in family's until the
 *    backfill function (familyBackfill) has stamped them, so the app keeps working
 *    mid-rollout.
 *  - The PIN is verified against a salted SHA-256 hash on the Family record. It is
 *    a lock on the device, not an API credential: see the note in FamilyGate.
 */

const LS_FAMILY_ID = 'rxdeliver_family_id';
const LS_FAMILY_NAME = 'rxdeliver_family_name';
const LS_VERIFIED_AT = 'rxdeliver_family_verified_at';

export const FAMILY_GATE_OPENED = 'familyGateOpened';
export const FAMILY_GATE_COMPLETED = 'familyGateCompleted';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const PIN_PATTERN = /^\d{4,8}$/;

const readLS = (key) => {
  try { return localStorage.getItem(key) || null; } catch { return null; }
};
const writeLS = (key, value) => {
  try { localStorage.setItem(key, value); } catch { /* private mode */ }
};
const removeLS = (key) => {
  try { localStorage.removeItem(key); } catch { /* private mode */ }
};

export function getFamilyId() {
  return readLS(LS_FAMILY_ID);
}

export function getFamilyName() {
  return readLS(LS_FAMILY_NAME) || '';
}

export function markFamilyVerified() {
  writeLS(LS_VERIFIED_AT, String(Date.now()));
}

export function familyVerifiedAt() {
  return Number(readLS(LS_VERIFIED_AT) || 0);
}

export function setFamilyContext(family) {
  if (!family?.id) return;
  writeLS(LS_FAMILY_ID, family.id);
  writeLS(LS_FAMILY_NAME, family.name || '');
  markFamilyVerified();
}

export function clearFamilyContext() {
  removeLS(LS_FAMILY_ID);
  removeLS(LS_FAMILY_NAME);
  removeLS(LS_VERIFIED_AT);
}

/**
 * Why the family gate should be shown, or null when the device is already unlocked.
 *  'first-access' — no family on this device yet (fresh install, or storage cleared)
 *  'week-idle'    — a family is known but the app has not been opened for over a week
 */
export function familyGateReason() {
  if (!getFamilyId()) return 'first-access';
  const last = familyVerifiedAt();
  if (!last) return 'first-access';
  if (Date.now() - last > WEEK_MS) return 'week-idle';
  return null;
}

export function needsFamilyGate() {
  return familyGateReason() !== null;
}

/** Stamp the signed-in family onto a record before it is written. */
export function stampFamily(record) {
  const familyId = getFamilyId();
  if (!familyId) return record;
  if (!record || record.family_id) return record;
  return { ...record, family_id: familyId };
}

/** Narrow a query to the signed-in family. */
export function familyFilter(query = {}) {
  const familyId = getFamilyId();
  return familyId ? { ...query, family_id: familyId } : query;
}

/**
 * True when a row belongs to the signed-in family. Rows with no family_id are
 * legacy records awaiting backfill and are treated as the owner's family.
 */
export function isFamilyRecord(record) {
  const familyId = getFamilyId();
  if (!familyId) return true;
  if (!record) return false;
  return !record.family_id || record.family_id === familyId;
}

export function filterFamilyRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter(isFamilyRecord);
}

/* ── PIN hashing ─────────────────────────────────────────────────────────── */

const toHex = (bytes) =>
  Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

export function randomSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

export async function hashPin(pin, salt) {
  const data = new TextEncoder().encode(`${salt}:${pin}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(new Uint8Array(digest));
}

export function validateFamilyInput(name, pin, confirmPin) {
  const cleanName = String(name || '').trim();
  if (cleanName.length < 2) return 'Enter a family name of at least 2 characters.';
  if (!PIN_PATTERN.test(String(pin || ''))) return 'The PIN must be 4 to 8 digits.';
  if (confirmPin !== undefined && String(pin) !== String(confirmPin)) return 'The two PINs do not match.';
  return null;
}

/* ── Family records ──────────────────────────────────────────────────────── */

export async function listFamilies() {
  try {
    return await base44.entities.Family.list('-created_date', 200);
  } catch {
    return [];
  }
}

export async function createFamily(name, pin, currentUser) {
  const error = validateFamilyInput(name, pin);
  if (error) throw new Error(error);

  const cleanName = String(name).trim();
  const salt = randomSalt();
  const pinHash = await hashPin(String(pin), salt);

  const family = await base44.entities.Family.create({
    name: cleanName,
    pin_salt: salt,
    pin_hash: pinHash,
    pin_length: String(pin).length,
    owner_user_id: currentUser?.id || '',
    owner_name: currentUser?.full_name || currentUser?.user_name || '',
    member_user_ids: currentUser?.id ? [currentUser.id] : [],
    last_activity_at: new Date().toISOString(),
  });

  setFamilyContext(family);
  return family;
}

export async function verifyFamilyPin(family, pin) {
  if (!family?.pin_hash || !family?.pin_salt) return false;
  const attempt = await hashPin(String(pin), family.pin_salt);
  return attempt === family.pin_hash;
}

/**
 * Join an existing family from a device that has none (fresh install, cleared
 * storage, or a second device). Matching is by name, case-insensitive.
 */
export async function joinFamily(name, pin) {
  const cleanName = String(name || '').trim().toLowerCase();
  if (!cleanName) throw new Error('Enter your family name.');
  if (!PIN_PATTERN.test(String(pin || ''))) throw new Error('The PIN must be 4 to 8 digits.');

  const families = await listFamilies();
  const match = families.find((f) => String(f.name || '').trim().toLowerCase() === cleanName);
  if (!match) throw new Error('No family with that name was found. Check the spelling, or create it.');
  const ok = await verifyFamilyPin(match, pin);
  if (!ok) throw new Error('That PIN does not match this family.');

  setFamilyContext(match);
  base44.entities.Family.update(match.id, { last_activity_at: new Date().toISOString() }).catch(() => {});
  return match;
}
