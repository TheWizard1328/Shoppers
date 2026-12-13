/**
 * patientPin — shared PIN hashing for the patient portal.
 *
 * A patient PIN is NEVER stored in plaintext. The Patient record keeps a
 * salted PBKDF2-SHA256 hash in `patient_pin` as `pbkdf2:<iterations>:<saltHex>:<hashHex>`.
 * `patient_pin_temp` marks the temporary PIN 1234 handed out by an owner reset,
 * which the portal forces the patient to replace on their next sign-in.
 */

export const PIN_RE = /^\d{4,8}$/;
export const TEMP_PIN = '1234';
// Deno's WebCrypto rejects PBKDF2 above 100,000 iterations.
const ITERATIONS = 100000;

export const isValidPin = (pin: string) => PIN_RE.test(String(pin || ''));

const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

const bytesOf = (hex: string) => {
  const out = new Uint8Array(Math.floor(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

async function derive(pin: string, salt: Uint8Array) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return hexOf(new Uint8Array(bits));
}

export async function hashPin(pin: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(pin, salt);
  return `pbkdf2:${ITERATIONS}:${hexOf(salt)}:${hash}`;
}

export async function verifyPin(pin: string, stored: string) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const hash = await derive(String(pin || ''), bytesOf(parts[2]));
  return hash === parts[3];
}

/** The shape the portal session stores — identical to what verifyPatient returned. */
export function patientPayload(match: any, emailOverride?: string | null) {
  return {
    id: match.id,
    full_name: match.full_name,
    phone: match.phone,
    email: (emailOverride || match.email || null),
    address: match.address,
    latitude: match.latitude,
    longitude: match.longitude,
    store_id: match.store_id,
    notes: match.notes,
  };
}

/** Phone must still match the record (primary or secondary). */
export function phoneMatches(match: any, phone: string) {
  const normalize = (p: string) => String(p || '').replace(/\D/g, '');
  const input = normalize(phone);
  if (!input) return false;
  return normalize(match?.phone) === input || normalize(match?.phone_secondary) === input;
}