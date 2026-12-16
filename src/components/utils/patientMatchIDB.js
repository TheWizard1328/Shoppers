/**
 * Client-side patient matching using IndexedDB.
 *
 * Replaces the server-side patient search in scanPrescriptionLabel.
 * The backend now ONLY does LLM extraction — all matching is done
 * against the offline patient database (rxdeliver_persistent_offline_v2).
 *
 * Matching strategy (mirrors the old server logic):
 *   1. Phone-first: last 7 digits against patient.phone
 *   2. Name fallback: fuzzy name match
 *   3. Address scoring to refine
 *   4. Scoping: dispatcher → their stores, driver → active pickup stores
 */

import { offlineDB } from './offlineDatabase';

// ── Normalizers ──────────────────────────────────────────────────────────────

const normalizePhone = (s) => (s || '').replace(/\D/g, '');

// Labels print the street type glued to its number ("87AVE", "199ST", "34RD");
// the type is split off first so it is dropped like any spelled-out one and the
// label's "15215 87AVE" equals the record's "15215 87 Avenue NW".
const splitGluedStreetType = (t) =>
  t.replace(/(\d)(avenue|ave|street|st|road|rd|drive|dr|boulevard|blvd|lane|ln)\b/gi, '$1 $2');

const normalizeAddress = (address) =>
  splitGluedStreetType((address || '').toLowerCase().trim())
    .replace(/\b(avenue|ave|street|st|road|rd|drive|dr|boulevard|blvd|lane|ln)\b/gi, '')
    .replace(/\b(nw|ne|sw|se|north|south|east|west)\b/gi, '')
    .replace(/[,\-\.]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

// ── Label-aware cleaning (owner report Dec 16 2026) ─────────────────────────
// A scanned Rx label prints things the patient record never holds: a route tag
// like *w-2*, a unit number glued to the street ("217-4635 199 Street" vs the
// stored "4635 199 Street NW"), and the reader can slip a letter or a digit.
// A patient who plainly exists was coming back "No matching patients found"
// because every one of those cost points at once.
const cleanName = (name) =>
  (name || '')
    .toLowerCase()
    .replace(/\*[^*]*\*/g, ' ')          // *w-2* route/tote tags
    .replace(/\([^)]*\)/g, ' ')          // (ISP) / (ISD) style tags
    .replace(/[^a-z\s'\-]/g, ' ')        // stray digits and punctuation
    .replace(/\s+/g, ' ')
    .trim();

// Street number = the house number, ignoring a leading unit ("217-4635" -> 4635).
const streetNumber = (address) => {
  const a = (address || '').toLowerCase();
  const unitted = a.match(/\b\d{1,5}\s*[-–]\s*(\d{1,6})\b/);
  if (unitted) return unitted[1];
  const plain = a.match(/\b(\d{1,6})\b/);
  return plain ? plain[1] : '';
};

// Edit distance, for one-letter slips (Adriana / Andriana).
const editDistance = (a, b) => {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
};

const similarity = (a, b) => {
  const x = (a || '').trim(), y = (b || '').trim();
  if (!x || !y) return 0;
  const longest = Math.max(x.length, y.length);
  return 1 - editDistance(x, y) / longest;
};

// Word-by-word name similarity so "Adriana Faria" ~ "Andriana Faria" and a
// reversed "Faria, Adriana" both score high. Returns 0..1.
const nameSimilarity = (a, b) => {
  const aw = cleanName(a).split(' ').filter(Boolean);
  const bw = cleanName(b).split(' ').filter(Boolean);
  if (!aw.length || !bw.length) return 0;
  const [short, long] = aw.length <= bw.length ? [aw, bw] : [bw, aw];
  const used = new Set();
  let total = 0;
  for (const w of short) {
    let best = 0, bestIdx = -1;
    long.forEach((lw, i) => {
      if (used.has(i)) return;
      const sim = similarity(w, lw);
      if (sim > best) { best = sim; bestIdx = i; }
    });
    if (bestIdx >= 0) used.add(bestIdx);
    total += best;
  }
  return total / short.length;
};

// ── Exact match check ────────────────────────────────────────────────────────

const isExactMatch = (patient, extracted) => {
  // Compare cleaned names so a printed *w-2* tag cannot block an exact match.
  const patientName = cleanName(patient.full_name);
  const extractedName = cleanName(extracted.patient_name);
  const nameMatch = !!patientName && patientName === extractedName;

  const patientPhone = normalizePhone(patient.phone);
  const extractedPhone = normalizePhone(extracted.phone_number || '');
  const phoneMatch = patientPhone && extractedPhone && patientPhone === extractedPhone;

  const patientAddressNorm = normalizeAddress(patient.address);
  const extractedAddressNorm = normalizeAddress(extracted.street_address || '');
  const addressMatch = patientAddressNorm && extractedAddressNorm && (
    patientAddressNorm === extractedAddressNorm ||
    (streetNumber(patient.address) && streetNumber(patient.address) === streetNumber(extracted.street_address || '') &&
      patientAddressNorm.endsWith(extractedAddressNorm.replace(/^\d+\s*/, '').trim()))
  );

  // OWNER REPORT (Dec 16 2026): one patient with four records (same name, same
  // phone, four different addresses) showed FOUR cards at 100%, although only
  // the record at the label's address was right. "Name and (address OR phone)"
  // let the shared phone alone prove an exact match. An address that is known
  // on both sides and does not agree now rules a record out of "exact": the
  // phone only carries the match when one side has no address to compare.
  const bothAddressesKnown = !!patientAddressNorm && !!extractedAddressNorm;
  if (bothAddressesKnown) return nameMatch && !!addressMatch;
  return nameMatch && !!phoneMatch;
};

// ── Fuzzy scoring ─────────────────────────────────────────────────────────────

const calculateMatchScore = (patient, extracted) => {
  if (isExactMatch(patient, extracted)) return 100;

  // ── Name (40) — tolerant of tags, reordering and one-letter slips ─────────
  const nameSim = nameSimilarity(patient.full_name, extracted.patient_name);
  const nameScore = nameSim * 40;

  // ── Address (35) — house number is the strongest part ────────────────────
  const patientAddressNorm = normalizeAddress(patient.address);
  const extractedAddressNorm = normalizeAddress(extracted.street_address || '');
  const pNum = streetNumber(patient.address);
  const eNum = streetNumber(extracted.street_address);
  let addressScore = 0;
  if (patientAddressNorm && extractedAddressNorm) {
    if (patientAddressNorm === extractedAddressNorm) {
      addressScore = 35;
    } else if (pNum && eNum && pNum === eNum) {
      // Same house number: the rest of the line only has to roughly agree.
      const strip = (t, n) => t.replace(new RegExp('\\b\\d*' + n + '\\b'), ' ').replace(/\s+/g, ' ').trim();
      const restSim = similarity(strip(patientAddressNorm, pNum), strip(extractedAddressNorm, eNum));
      addressScore = 22 + restSim * 13;
    } else {
      const addressWords = extractedAddressNorm.split(/\s+/).filter(w => w.length > 2);
      const patientWords = patientAddressNorm.split(/\s+/);
      const matched = addressWords.filter(w => patientWords.some(pw => pw.includes(w) || w.includes(pw)));
      if (addressWords.length > 0) addressScore = (matched.length / addressWords.length) * 25;
    }
  }

  // ── Phone (25) — whole number, or the last 7 digits ──────────────────────
  const patientPhone = normalizePhone(patient.phone);
  const extractedPhone = normalizePhone(extracted.phone_number || '');
  let phoneScore = 0;
  let phoneKnown = false;
  if (patientPhone && extractedPhone) {
    phoneKnown = true;
    if (patientPhone === extractedPhone) phoneScore = 25;
    else if (patientPhone.slice(-7) === extractedPhone.slice(-7)) phoneScore = 24;
    else if (patientPhone.includes(extractedPhone) || extractedPhone.includes(patientPhone)) phoneScore = 15;
    else if (editDistance(patientPhone.slice(-7), extractedPhone.slice(-7)) <= 1) phoneScore = 14; // one misread digit
  }

  // When the reader returned no phone, the other two fields are the whole
  // story: score them out of 75 and rescale, instead of treating a missing
  // phone as a mismatch.
  const total = phoneKnown || extractedPhone
    ? ((nameScore + addressScore + phoneScore) / 100) * 100
    : ((nameScore + addressScore) / 75) * 100;
  let score = total;

  // Corroboration: a near-identical name AND the same house number is a match
  // on its own, whatever the phone did.
  if (nameSim >= 0.85 && pNum && eNum && pNum === eNum) score = Math.max(score, 85);
  // An exact phone plus a close name is also a match, but only when the
  // address does not contradict it. A patient with several records shares one
  // phone across all of them; the address is what tells them apart, so a known
  // address that clearly disagrees (different house number) must not be lifted.
  const addressContradicts = !!patientAddressNorm && !!extractedAddressNorm && !!pNum && !!eNum && pNum !== eNum;
  if (phoneKnown && phoneScore >= 24 && nameSim >= 0.8 && !addressContradicts) score = Math.max(score, 88);

  return Math.min(score, 99); // 100 is reserved for the exact-match rule
};

// ── Scoping ──────────────────────────────────────────────────────────────────

const scopeStoreIds = (appUser, activePickupStoreIds = [], nearestStoreId = null) => {
  if (!appUser) return null;

  const isDispatcher = appUser.app_roles?.includes('dispatcher');
  const isDriver = appUser.app_roles?.includes('driver');
  const isAdmin = appUser.app_roles?.includes('admin');

  if (isAdmin) return null; // Admins search all

  if (isDriver) {
    if (nearestStoreId) {
      const others = (activePickupStoreIds?.length ? activePickupStoreIds : (appUser.store_ids || [])).filter(id => id !== nearestStoreId);
      return [nearestStoreId, ...others];
    }
    return activePickupStoreIds?.length > 0
      ? activePickupStoreIds
      : (appUser.store_ids || []);
  }

  if (isDispatcher) {
    return appUser.store_ids || [];
  }

  return null;
};

// ── Main matching function ───────────────────────────────────────────────────

// ── Decrypted patient cache (owner report Dec 16 2026) ──────────────────────
// Every scan called getAll('patients'), which decrypts the WHOLE patient store
// (AES-GCM, per record) under a 6 s timeout. The reader itself answers in about
// two seconds, so the rest of the wait was this decrypt running again on every
// scan, and when it overran the timeout getAll resolved [] — which surfaced as
// "No matching patients found" for a patient who plainly exists. The decrypted
// list is now kept in memory: the first scan of a session pays once, later scans
// match instantly, and a timeout falls back to the last good list instead of
// pretending the store is empty.
const PATIENT_CACHE_TTL_MS = 5 * 60 * 1000;
let patientCache = { rows: null, at: 0 };

export const invalidatePatientMatchCache = () => {
  patientCache = { rows: null, at: 0 };
};

const loadPatients = async () => {
  const now = Date.now();
  if (patientCache.rows && now - patientCache.at < PATIENT_CACHE_TTL_MS) {
    return patientCache.rows;
  }
  const startedAt = now;
  let rows = [];
  try {
    rows = await offlineDB.getAll(offlineDB.STORES.PATIENTS) || [];
  } catch (e) {
    console.warn('[patientMatchIDB] patient read failed:', e?.message);
  }
  // getAll resolves [] on a timeout, so an empty answer is retried strictly
  // before it is believed.
  if (!rows.length) {
    try {
      const strict = await offlineDB.getAllStrict?.(offlineDB.STORES.PATIENTS);
      if (Array.isArray(strict) && strict.length) rows = strict;
    } catch (e) {
      console.warn('[patientMatchIDB] strict patient read failed:', e?.message);
    }
  }
  if (rows.length) {
    patientCache = { rows, at: Date.now() };
    console.log(`[patientMatchIDB] cached ${rows.length} patients in ${Date.now() - startedAt}ms`);
  } else if (patientCache.rows) {
    console.warn('[patientMatchIDB] patient read empty — using the cached list');
    return patientCache.rows;
  }
  return rows;
};

export const matchPatientFromIDB = async (extractedData, options = {}) => {
  const { appUser, activePickupStoreIds = [], nearestStoreId = null } = options;

  if (!extractedData?.patient_name) {
    console.warn('[patientMatchIDB] No patient_name in extracted data');
    return { extractedData, exactMatches: [], matches: [] };
  }

  const allPatients = await loadPatients();
  if (!allPatients || allPatients.length === 0) {
    console.log('[patientMatchIDB] No patients in IDB');
    return { extractedData, exactMatches: [], matches: [] };
  }

  console.log('[patientMatchIDB] ' + allPatients.length + ' patients available');

  const scopedStoreIds = scopeStoreIds(appUser, activePickupStoreIds, nearestStoreId);
  let patients = allPatients;
  if (scopedStoreIds && scopedStoreIds.length > 0) {
    const idSet = new Set(scopedStoreIds);
    patients = allPatients.filter(p => p.store_id && idSet.has(p.store_id));
    console.log('[patientMatchIDB] Scoped to ' + patients.length + ' patients (' + scopedStoreIds.length + ' stores)');

    if (patients.length === 0) {
      console.log('[patientMatchIDB] Scoped search empty — falling back to all patients');
      patients = allPatients;
    }
  }

  // Phone-first narrowing
  const extractedDigits = normalizePhone(extractedData.phone_number || '');
  const last7 = extractedDigits.slice(-7);

  let candidates = patients;

  if (last7.length >= 7) {
    const phoneMatches = patients.filter(p => {
      const pd = normalizePhone(p.phone);
      return pd.includes(last7) || pd.endsWith(last7);
    });
    if (phoneMatches.length > 0) {
      console.log('[patientMatchIDB] Phone narrowing: ' + phoneMatches.length + ' candidates (last7=' + last7 + ')');
      candidates = phoneMatches;
    }
  }

  // Name narrowing (if phone yielded too many or none)
  if (candidates.length === patients.length && extractedData.patient_name) {
    const nameLower = extractedData.patient_name.toLowerCase().trim();
    const nameMatches = patients.filter(p =>
      (p.full_name || '').toLowerCase().includes(nameLower) ||
      nameLower.includes((p.full_name || '').toLowerCase())
    );
    if (nameMatches.length > 0 && nameMatches.length < candidates.length) {
      console.log('[patientMatchIDB] Name narrowing: ' + nameMatches.length + ' candidates');
      candidates = nameMatches;
    }
  }

  // Score all candidates
  const scored = candidates
    .map(patient => ({
      patient,
      matchScore: calculateMatchScore(patient, extractedData),
    }))
    .filter(item => item.matchScore >= 60)
    .sort((a, b) => b.matchScore - a.matchScore);

  console.log('[patientMatchIDB] ' + scored.length + ' matches >=60%');
  if (scored.length > 0) {
    console.log('[patientMatchIDB] Top:', scored.slice(0, 3).map(m => ({
      name: m.patient.full_name, score: Math.round(m.matchScore),
    })));
  }

  // OWNER REPORT (Dec 16 2026): when the label's address picks out one record
  // (exact or 85+), the other records of the same patient that sit at a
  // different house number are not candidates, they are just the patient's
  // other addresses. Listing them beside the right card only invites a wrong
  // tap, so they are dropped. With no strong address match nothing is hidden.
  const eNumLabel = streetNumber(extractedData.street_address);
  const hasStrongAddressMatch = scored.some(item => {
    if (item.matchScore < 85) return false;
    const pn = streetNumber(item.patient.address);
    return !!pn && !!eNumLabel && pn === eNumLabel;
  });
  const visible = hasStrongAddressMatch
    ? scored.filter(item => {
        const pn = streetNumber(item.patient.address);
        return !(pn && eNumLabel && pn !== eNumLabel);
      })
    : scored;

  const exactMatches = visible.filter(item => item.matchScore === 100);
  const partialMatches = visible.filter(item => item.matchScore < 100);

  return {
    extractedData,
    exactMatches: exactMatches.map(item => ({
      patient: item.patient,
      matchScore: 100,
    })),
    matches: partialMatches.map(item => ({
      patient: item.patient,
      matchScore: Math.round(item.matchScore),
    })),
  };
};
