import { UserRound } from "lucide-react";
import { generateDriverColor } from "@/components/utils/colorGenerator";
import { getDriverColor } from "@/components/utils/driverUtils";

/**
 * Shared COD card badges (owner request Nov 10 2026).
 *
 * The store-abbreviation badge and the assigned-driver badge must read as the
 * SAME pill: same height, same rounding, same text size. A fixed height keeps
 * them identical no matter what the content is (two letters vs. icon + name),
 * which is what the row layout aligns on.
 */
const PILL = "inline-flex items-center shrink-0 h-[18px] rounded-full px-1.5 text-[11px] leading-none";

/**
 * UNIFORM STORE BADGE (owner request Dec 22 2026: "to make things more
 * simetrical make all the Store badges the same size"). Every store abbreviation
 * in the app is two letters (MD, CW, SC, BD, LD, KW, HS, BS, LR, SM, SP, WP, RB,
 * RC, MS), so the pill is a fixed width instead of hugging its text: a missing or
 * one-character abbreviation can no longer make one row's badge narrower than its
 * neighbours.
 */
export function StoreAbbrevBadge({ abbrev, color }) {
  return (
    <span
      className={`${PILL} justify-center font-bold text-white w-[26px] px-0 tabular-nums`}
      style={{ backgroundColor: color || '#64748b' }}>
      {abbrev || '—'}
    </span>
  );
}

/**
 * DRIVER INITIALS BADGE (owner request Dec 22 2026): on a multi-item collected
 * transaction the driver badges before the patient names shrink to just the
 * driver's initials, so a row reads "MD (M) Inderjit Kaur $12.90". Same pill and
 * same dashboard colour as the full DriverBadge, with the full name on the
 * tooltip. Used only when the items' assigned drivers differ.
 */
export function DriverInitialsBadge({ name, driverId, initials }) {
  if (!name) return null;
  const key = String(name).trim().toLowerCase();
  const record =
    (driverId ? DRIVER_COLOR_REGISTRY.byId.get(String(driverId)) : null) ||
    DRIVER_COLOR_REGISTRY.byName.get(key) ||
    null;
  const bg = record ? getDriverColor(record) : generateDriverColor(name);
  const label = String(initials || '').trim().toUpperCase() ||
    String(name).trim().split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  // ONE letter is a fixed 18px pill so every initials badge in a transaction is
  // exactly the same size (owner request Dec 22 2026: symmetrical badges); a
  // widened two-to-four letter label is the rare clash case and grows instead of
  // clipping.
  const width = label.length <= 1 ? 'w-[18px] px-0' : 'min-w-[18px] px-1';
  return (
    <span
      title={`Assigned to ${name}`}
      className={`${PILL} justify-center font-bold ${width}`}
      style={{ backgroundColor: bg, color: readableTextColor(bg) }}>
      {label}
    </span>
  );
}

/**
 * One or two letters per driver for a group: the first letter is enough until two
 * drivers in the SAME transaction share it (two Matthews), then those fall back to
 * two letters so the rows stay distinguishable.
 */
export function driverInitialsByDriver(names) {
  const list = (names || []).map((n) => String(n || '').trim()).filter(Boolean);
  const out = new Map();
  list.forEach((n) => {
    const first = n[0].toUpperCase();
    const clash = list.filter((m) => m[0].toUpperCase() === first && m.toLowerCase() !== n.toLowerCase()).length > 0;
    const words = n.split(/\s+/).filter(Boolean);
    const label = !clash ? first
      : words.length > 1 ? (words[0][0] + words[words.length - 1][0]).toUpperCase()
      : n.slice(0, 2).toUpperCase();
    out.set(n.toLowerCase(), label);
  });
  // A clash that survives (Matt vs Mathew, both "MA") widens to three letters so
  // two rows in one transaction can never wear the same initials.
  const counts = new Map();
  for (const label of out.values()) counts.set(label, (counts.get(label) || 0) + 1);
  if ([...counts.values()].some((c) => c > 1)) {
    const clashing = list.filter((n) => (counts.get(out.get(n.toLowerCase())) || 0) > 1);
    const clean = (v) => v.replace(/\s+/g, '').toUpperCase();
    for (const n of clashing) {
      let len = 3;
      let label = clean(n).slice(0, len);
      while (len < clean(n).length && clashing.some((o) => o !== n && clean(o).slice(0, len) === label)) {
        len += 1;
        label = clean(n).slice(0, len);
      }
      out.set(n.toLowerCase(), label);
    }
  }
  return out;
}

/**
 * DASHBOARD DRIVER COLOURS (owner request Dec 3 2026): "I would like to update
 * the driver badges so that each one is a different color according to the
 * driver colors that we use for the dashboard."
 *
 * The dashboard colours come from getDriverColor(driver) in driverUtils, which
 * uses the driver's sort_order against a fixed six-colour palette (and falls
 * back to a hash of the driver id). The badge used to hash the driver NAME
 * through a different palette, so the same driver could be teal on the map and
 * pink on a COD row. The owning view registers the AppUser list here once it
 * loads, and the badge resolves the real driver record (by id first, then by
 * name) so both surfaces always agree.
 */
let DRIVER_COLOR_REGISTRY = { byId: new Map(), byName: new Map() };

export function registerDriverColors(users) {
  const byId = new Map();
  const byName = new Map();
  (users || []).forEach((u) => {
    if (!u?.id) return;
    byId.set(String(u.id), u);
    const n = String(u.user_name || u.full_name || '').trim().toLowerCase();
    if (n) byName.set(n, u);
  });
  DRIVER_COLOR_REGISTRY = { byId, byName };
}

// getDriverColor can return an hsl() string (drivers outside the fixed palette),
// so contrast has to understand both hex and hsl. getContrastColor only parses
// hex and would paint black text on a dark hsl pill.
function readableTextColor(bg) {
  if (!bg) return '#ffffff';
  let r;
  let g;
  let b;
  const hsl = /^hsl\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/i.exec(bg);
  if (hsl) {
    const h = Number(hsl[1]) / 360;
    const s = Number(hsl[2]) / 100;
    const l = Number(hsl[3]) / 100;
    const hue2rgb = (p, q, t) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    if (s === 0) {
      r = l; g = l; b = l;
    } else {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      r = hue2rgb(p, q, h + 1 / 3);
      g = hue2rgb(p, q, h);
      b = hue2rgb(p, q, h - 1 / 3);
    }
    r *= 255; g *= 255; b *= 255;
  } else {
    const hex = String(bg).replace('#', '');
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    r = parseInt(full.substr(0, 2), 16) || 0;
    g = parseInt(full.substr(2, 2), 16) || 0;
    b = parseInt(full.substr(4, 2), 16) || 0;
  }
  // Relative luminance — white text unless the pill is genuinely light.
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return L > 0.55 ? '#111827' : '#ffffff';
}

export function DriverBadge({ name, driverId }) {
  if (!name) return null;
  const key = String(name).trim().toLowerCase();
  const record =
    (driverId ? DRIVER_COLOR_REGISTRY.byId.get(String(driverId)) : null) ||
    DRIVER_COLOR_REGISTRY.byName.get(key) ||
    null;
  // Dashboard colour when the driver record is known, else the old name hash.
  const bg = record ? getDriverColor(record) : generateDriverColor(name);
  return (
    <span
      title={`Assigned to ${name}`}
      className={`${PILL} gap-0.5 min-w-0 font-medium`}
      style={{ backgroundColor: bg, color: readableTextColor(bg) }}>
      <UserRound className="w-3 h-3 shrink-0" />
      <span className="truncate max-w-[76px]">{name}</span>
    </span>
  );
}
