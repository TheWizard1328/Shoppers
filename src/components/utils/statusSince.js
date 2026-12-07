/**
 * When did the driver's current duty status begin?
 *
 * OWNER SPEC (Dec 7 2026): "if the driver toggles it too soon say under a minute
 * it ignores it and flips it back" and "if it's under 15 minutes ... there will be
 * a pop-up dialogue question". Both guards need the moment the CURRENT status was
 * set, and the automatic break from the idle detector must count too, so the
 * stamp is written by every writer and kept per user.
 *
 * at        = wall clock of the write (the 60 s accidental-tap guard uses this)
 * startedAt = the backdated mark the status really began at (break length uses it)
 */
const keyFor = (userId) => `rx_status_since_${userId}`;

export function writeStatusSince(userId, status, { at = Date.now(), startedAt = null } = {}) {
  if (!userId || !status) return;
  try {
    localStorage.setItem(keyFor(userId), JSON.stringify({ status, at, startedAt }));
  } catch { /* private mode — guards simply stay inactive */ }
}

export function readStatusSince(userId) {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(keyFor(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.status || !parsed.at) return null;
    return parsed;
  } catch {
    return null;
  }
}
