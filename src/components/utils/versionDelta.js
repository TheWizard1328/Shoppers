/**
 * versionDelta — the "(+N)" builds-ahead badge, measured from the two version
 * rows the owner actually reads.
 *
 * OWNER REPORT (Dec 19 2026): "we need to make sure that the (+2) allignes with
 * the actual difference between live and preview versions. Live: 2.55.419
 * Preview: 2.55.420".
 *
 * The badge sat next to the preview row with the live row in parentheses right
 * underneath it, so any disagreement between the two numbers is visible on the
 * same panel. It showed (+2) because it preferred the git PUSH count difference
 * (7587 - 7585), while the version rows differed by one: one of those two pushes
 * had shipped without moving the WEB_VERSION digit. A push count answers "how
 * many pushes since the publish", which is not the question the badge is sitting
 * next to.
 *
 * The rule now: when the two labels are comparable (same release major and same
 * APK digit), the badge IS their web-digit difference, by construction, so it
 * can never contradict the numbers beside it. When they are not comparable (an
 * APK build moves the middle digit and resets the web digit to 0), there is no
 * numeric difference to show, so the caller falls back to the push count, which
 * is the only monotonic counter across an APK reset.
 */

/** Parse "v2.55.420" / "2.55.420" / "v1.13.2" into digits. Null when unusable. */
export function parseVersionLabel(label) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(label || ''));
  if (!m) return null;
  const major = Number(m[1]);
  const apk = Number(m[2]);
  const web = Number(m[3]);
  if (![major, apk, web].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return { major, apk, web };
}

/**
 * The badge, derived from the two rendered rows.
 *
 * @param {object} o
 * @param {string} o.previewLabel the version on the row carrying the badge
 * @param {string} o.liveLabel    the live version in parentheses under it
 * @returns {number|null} the web-digit difference, or null when the two rows are
 *   not on the same release/APK digit (the caller then uses the push count)
 */
export function alignedBuildsAhead({ previewLabel, liveLabel } = {}) {
  const preview = parseVersionLabel(previewLabel);
  const live = parseVersionLabel(liveLabel);
  if (!preview || !live) return null;
  // Different release domain (v1 old domain vs v2 new domain) or a different
  // APK shell: the web digit was reset between them, so subtracting is a lie.
  if (preview.major !== live.major) return null;
  if (preview.apk !== live.apk) return null;
  // Never a negative badge: a lagging surface (a sandbox deploy behind live)
  // means nothing is ahead, so the badge hides.
  return Math.max(0, preview.web - live.web);
}
