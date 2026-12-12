import { lookupPatientPhoneMatches } from '@/functions/lookupPatientPhoneMatches';

/**
 * OWNER REQUEST Nov 4 2026
 * One login, every record. A patient can exist more than once with the same
 * name and phone number (different store, different address). Asking them to
 * pick "which one am I" is noise, so the portal treats every record sharing
 * that name + phone as ONE household and shows all of its deliveries.
 *
 * Returns [primaryId, ...siblingIds]. Never throws: on any failure the caller
 * keeps just the primary record and behaves exactly as before.
 */
// v2 (Dec 12 2026): the merge set changed shape when name identity learned to
// ignore record annotations, so a v1 cache would keep serving the old, smaller
// list of linked ids.
const CACHE_KEY = 'rxdeliver_linked_patient_ids_v2';

const normalizePhone = (p) => String(p || '').replace(/\D/g, '');

// OWNER REPORT Dec 12 2026 (Juanita Ferris, 587-936-3936): five records sat on
// one number, four named "Juanita Ferris" and one "Juanita Ferris(Old)". The
// strict name test failed on that annotation, so the portal asked her to pick
// herself out of a list of herself and the merge dropped the (Old) record.
// "(Old)" is an admin annotation on a record, never a different person, so the
// identity strips annotation suffixes before comparing. A real second person
// (a spouse, a Jr, a different first name) still reads as different.
const ANNOTATION_WORDS = new Set([
  'old', 'older', 'old record', 'duplicate', 'dup', 'copy', 'prev', 'previous',
  'deleted', 'inactive', 'wrong', 'test', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10',
]);

export function patientNameIdentity(name) {
  let s = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  for (let guard = 0; guard < 6; guard += 1) {
    const before = s;
    const paren = s.match(/^(.*?)\s*[\(\[]\s*([^\)\]]*?)\s*[\)\]]\s*$/);
    if (paren && ANNOTATION_WORDS.has(paren[2].trim())) {
      s = paren[1].trim();
    } else {
      const dash = s.match(/^(.*?)\s*[-\u2013\u2014:]\s*([a-z0-9 ]{1,20})$/);
      if (dash && ANNOTATION_WORDS.has(dash[2].trim())) s = dash[1].trim();
    }
    if (s === before) break;
  }
  return s.replace(/\s+/g, ' ').trim();
}

const normName = (n) => patientNameIdentity(n);

export async function resolveLinkedPatientIds(patient) {
  const primaryId = patient?.id || null;
  if (!primaryId) return [];

  const phone = normalizePhone(patient?.phone);
  if (phone.length < 7) return [primaryId];

  const cacheKey = `${CACHE_KEY}:${primaryId}:${phone}`;
  try {
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) {
      const ids = JSON.parse(cached);
      if (Array.isArray(ids) && ids.includes(primaryId)) return ids;
    }
  } catch { /* private mode — just refetch */ }

  let ids = [primaryId];
  try {
    const res = await lookupPatientPhoneMatches({ phone });
    const matches = res?.data?.matches || [];
    const name = normName(patient?.full_name);
    const sameHousehold = matches.filter((m) => m?.id && (!name || normName(m.full_name) === name));
    if (sameHousehold.length > 0) {
      ids = [...new Set([primaryId, ...sameHousehold.map((m) => m.id)])];
    }
  } catch { /* keep primary only */ }

  try { sessionStorage.setItem(cacheKey, JSON.stringify(ids)); } catch { /* ignore */ }
  return ids;
}
