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

export function StoreAbbrevBadge({ abbrev, color }) {
  return (
    <span
      className={`${PILL} justify-center font-bold text-white`}
      style={{ backgroundColor: color || '#64748b' }}>
      {abbrev || '—'}
    </span>
  );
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
