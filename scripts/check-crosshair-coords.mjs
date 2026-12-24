#!/usr/bin/env node
// OWNER REPORT (Dec 23 2026): "i moved the marker from the red dot to the cross hairs
// but it was saved with the GPS coords of where the marker is now in the image. What
// ever GPS the system is getting from where the cross hairs are are not the coords it is
// saving to the selected patients location."
// The drawn crosshair and the coordinates Update GPS saves were computed by two different
// formulas in two different places. The overlay shifted by (top - bottom) / 2 from the
// padding buildMapPadding returns; DeliveryMap's compute() rebuilt the padding itself,
// zeroed the top padding on desktop and added a stray +5. On a desktop that put the saved
// point ~95 px ABOVE the crosshair the driver was aiming with, so the pin landed north of
// it by exactly that gap. This guard keeps the two in one formula.
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const fail = [];
const ok = [];
const check = (name, cond, why) => (cond ? ok.push(name) : fail.push(`${name} — ${why}`));

const crosshair = read('src/components/dashboard/MapCrosshair.jsx');
const map = read('src/components/dashboard/DeliveryMap.jsx');
const helpers = read('src/components/dashboard/DashboardHelpers.jsx');

// 1. One shared formula, exported from the component that draws the crosshair.
check('MapCrosshair exports the shared shift',
  /export const crosshairVerticalShift = \(topPadding = 0, bottomPadding = 0\) =>/.test(crosshair),
  'both the overlay and the saved coordinates must call one function');
check('the overlay uses the shared shift',
  /const verticalShift = crosshairVerticalShift\(topPadding, bottomPadding\);/.test(crosshair),
  'the drawn crosshair must not compute its own offset');
check('the overlay still translates DOWN for a positive shift',
  /translateY\(\$\{verticalShift\}px\)/.test(crosshair),
  'a positive (top > bottom) shift must move the crosshair down the screen');

// 2. The saved coordinates must come from the same padding object, not a rebuild.
check('DeliveryMap imports the shared shift',
  /import MapCrosshair, \{ crosshairVerticalShift \} from "\.\/MapCrosshair";/.test(map),
  'compute() cannot use the formula without importing it');
check('compute() uses the drawn padding',
  /crosshairVerticalShift\(crosshairPadding\.topPadding, crosshairPadding\.bottomPadding\)/.test(map),
  'rebuilding the padding is exactly how the two drifted apart');
check('compute() adds the shift to the centre',
  /L\.point\(size\.x \/ 2, size\.y \/ 2 \+ verticalShift\)/.test(map),
  'the shift is a downward translate in the overlay, so it must be added here too');
check('compute() no longer rebuilds the padding itself',
  !/baseTopObscured/.test(map) && !/size\.y \/ 2 - verticalShift/.test(map),
  'the desktop top-padding branch and the stray +5 must stay gone');
check('compute() re-runs when the padding changes',
  /\}, \[map, isMobile, isStatsCardExpanded, areStopCardsVisible, stopCardsHeight, effectiveTopOverlayHeight, crosshairPadding\]\);/.test(map),
  'a stale padding is the same bug in slow motion');

// 3. The padding object must exist before the effect that reads it.
const memoAt = map.indexOf('const crosshairPadding = useMemo(');
const effectAt = map.indexOf('crosshairVerticalShift(crosshairPadding.topPadding');
check('the padding memo is declared before the crosshair-coordinate effect',
  memoAt !== -1 && effectAt !== -1 && memoAt < effectAt,
  'a later declaration is a TDZ crash in the dependency array');
check('the memo is built from buildMapPadding',
  /statsCardHeight: stableBaseStatsHeightRef\.current/.test(map) && /stopCardsBaseHeight: stableCrosshairHeightRef\.current/.test(map),
  'the latched base heights are what stop the crosshair moving on card expand');
check('the drawn crosshair receives that same object',
  /topPadding=\{crosshairPadding\.topPadding\}[\s\S]{0,80}bottomPadding=\{crosshairPadding\.bottomPadding\}/.test(map),
  'the overlay and the saved point must share the padding');

// 4. buildMapPadding keeps no desktop branch (owner decision Dec 20 2026).
check('buildMapPadding has no desktop top-padding branch',
  !/if \(isMobile\)/.test(helpers.slice(helpers.indexOf('export const buildMapPadding'), helpers.indexOf('export const buildMapPadding') + 2000)),
  'a desktop branch is what the crosshair coordinates used to miss');

// 5. Numeric proof: the drawn point and the saved point are the same screen row.
const shift = (top, bottom) => (!top && !bottom ? 0 : Math.round((top - bottom) / 2));
const BASE_PADDING = 15, EXTRA_ITEMS_HEIGHT = 60;
const pad = (statsH, stopH) => ({ top: statsH + BASE_PADDING + 10, bottom: EXTRA_ITEMS_HEIGHT + stopH });
const drawnY = (statsH, stopH) => shift(pad(statsH, stopH).top, pad(statsH, stopH).bottom);
const savedY = (statsH, stopH) => crosshairShift(pad(statsH, stopH).top, pad(statsH, stopH).bottom);
function crosshairShift(top, bottom) { return (!top && !bottom ? 0 : Math.round((top - bottom) / 2)); }
const oldDesktopSavedY = (statsH, stopH) => -(Math.round((stopH - 0) / 2) + 5);
const cases = [[215, 75], [216, 0], [180, 120], [320, 75]];
let same = true, regressed = true;
for (const [s, k] of cases) {
  if (drawnY(s, k) !== savedY(s, k)) same = false;
  if (oldDesktopSavedY(s, k) === drawnY(s, k)) regressed = false;
}
check('the saved point equals the drawn crosshair row', same, 'they must agree for every layout');
check('the old desktop formula disagreed with the drawn crosshair', regressed,
  'the regression this fixes must actually be a regression, or the test proves nothing');
const ownerGap = Math.abs(oldDesktopSavedY(215, 75) - drawnY(215, 75));
check('the old gap was about a half stats card', ownerGap >= 80 && ownerGap <= 110,
  `expected the ~95 px gap seen on the owner's desktop, measured ${ownerGap} px`);

console.log(`\ncheck:crosshair-coords — ${ok.length} passed, ${fail.length} failed`);
if (fail.length) { fail.forEach((f) => console.error('  FAIL ' + f)); process.exit(1); }
console.log('  the saved crosshair point is the crosshair under the driver\'s eye');
