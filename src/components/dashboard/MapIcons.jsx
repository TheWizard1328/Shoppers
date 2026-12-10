import L from 'leaflet';
import { isMobileDevice } from '@/components/utils/deviceUtils';
import { getContrastColor, getStoreColor } from '../utils/colorGenerator';
import { getDriverColor } from '../utils/driverUtils';

const ZOOM_LEVELS = {
  HIDE_ROUTES: 10,
  SIMPLIFY_ROUTES: 12,
  HIDE_NUMBERS: 11,
  HIDE_CIRCLES: 11,
  FULL_DETAIL: 13
};

const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'];

const simpleCircleIconCache = new Map();
const storeIconCache = new Map();
const deliveryIconCache = new Map();
// Clear caches on hot reload
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    simpleCircleIconCache.clear();
    storeIconCache.clear();
    deliveryIconCache.clear();
  });
}

// Bucket zoom to band representatives so icon cache keys stay stable within a band.
// Markers/icons only change appearance when crossing one of the ZOOM_LEVELS thresholds;
// fractional zoom changes within a band produce identical icons, so Leaflet never re-mounts DOM.
export const bucketZoom = (zoomLevel) => {
  const z = Number(zoomLevel) || 0;
  if (z >= 13) return 13;       // FULL_DETAIL
  if (z >= 12) return 12;       // SIMPLIFY_ROUTES
  if (z >= 11) return 11;       // HIDE_NUMBERS / HIDE_CIRCLES
  if (z >= 10) return 10;       // HIDE_ROUTES
  return 0;
};

const getDriverTextColor = (driverColor) => {
  if (driverColor === '#00CED1' || driverColor === '#FF69B4') return 'black';
  return 'white';
};

const getInnerSymbolColor = (status, isPickup = false) => {
  if (isPickup) {
    if (status === 'completed') return '#10B981';
    if (status === 'cancelled') return '#EF4444';
    return '#FFFFFF';
  } else {
    if (status === 'completed' || status === 'delivered') return '#10B981';
    if (status === 'failed' || status === 'cancelled') return '#EF4444';
    if (status === 'pending') return '#94A3B8';
    return '#FFFFFF';
  }
};

export const createSimpleCircleIcon = (status, number, zoomLevel, borderColor = 'white', isOtherDriver = false, clusterCount = 0, isNextDelivery = false, isFaded = false, isHighlightedFinished = false, storeColor = null, isDriverOnDuty = true, isPatientWatching = false, isInterStore = false) => {
  const isMobile = isMobileDevice();
  const zBucket = bucketZoom(zoomLevel);
  const cacheKey = `${status}_${number}_${zBucket}_${isMobile}_${borderColor}_${isOtherDriver}_${clusterCount}_${isNextDelivery}_${isFaded}_${isHighlightedFinished}_${storeColor || ''}_${isDriverOnDuty}_${isInterStore}_${isPatientWatching}`;

  if (simpleCircleIconCache.has(cacheKey)) {
    return simpleCircleIconCache.get(cacheKey);
  }

  const statusColors = {
    'pending': '#3B82F6',
    'in_transit': '#0EA5E9',
    'en_route': '#0EA5E9',
    'completed': '#10B981',
    'failed': '#EF4444',
    'cancelled': '#EF4444'
  };

  // INTERSTORE IN-TRANSIT = PURPLE (owner Nov 22 2026): the pin variant already
  // forces #A78BFA for ISP/ISD in transit, but the simple-circle variant had no
  // InterStore slot at all, so an InterStore stop drawn as a circle kept its
  // regular status hue. Same rule here; next-delivery yellow still wins.
  const isInterStoreInTransit = isInterStore && (status === 'in_transit' || status === 'en_route') && !isNextDelivery;
  const statusColor = isInterStoreInTransit ? '#A78BFA' : (statusColors[status] || '#94A3B8');
  const driverColor = isNextDelivery ? '#ffff00ff' : borderColor;

  const outerRingColor = isOtherDriver ? '#FFFFFF' : statusColor;
  // For placeholder/other-driver circles: fill with store color if provided, else fall back to borderColor (driver color)
  const innerCircleColor = isOtherDriver
    ? (isNextDelivery && !FINISHED_STATUSES.includes(status) ? '#ffff00ff' : (storeColor || borderColor))
    : driverColor;

  let baseSize = 24 * 0.75;
  if (zBucket >= ZOOM_LEVELS.FULL_DETAIL) {
    baseSize = 28 * 0.75;
  } else if (zBucket >= ZOOM_LEVELS.SIMPLIFY_ROUTES) {
    baseSize = 24 * 0.75;
  } else if (zBucket >= ZOOM_LEVELS.HIDE_NUMBERS) {
    baseSize = 20 * 0.75;
  } else {
    // Zoomed out past HIDE_NUMBERS — stop-order numbers are gone here, so
    // shrink the pins a bit more (15px→12.75px base) so markers clustered
    // close together separate visually instead of fusing into a blob.
    baseSize = 17 * 0.75;
  }

  if (status === 'pending') baseSize *= 0.75;
  if (isOtherDriver) baseSize *= 0.86;
  if (isMobile) baseSize *= 1.25;

  const fontSize = 7;
  const textColor = isNextDelivery ? 'black' : getContrastColor(innerCircleColor);

  const finalBorderColor = isOtherDriver && FINISHED_STATUSES.includes(status)
    ? statusColor
    : outerRingColor;

  // CRITICAL: Placeholder markers (isOtherDriver) stay fully opaque when route is complete to remain visible
  const markerOpacity = isHighlightedFinished ? 0.85 : isFaded ? 0.5 : 1;

  // Yellow next-delivery marker grows/shrinks on a 2s loop — the WHOLE marker
  // pulses, like the shared driver-location marker does (owner Oct 5 2026).
  const showNextPulse = isNextDelivery && !FINISHED_STATUSES.includes(status) && !isFaded && isDriverOnDuty;
  const pulseAnim = showNextPulse ? 'animation: markerScalePulse 2s ease-in-out infinite;' : '';

  const icon = L.divIcon({
    html: `
      <div class="simple-circle-marker" style="
        width: ${baseSize}px;
        height: ${baseSize}px;
        background-color: ${innerCircleColor};
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        padding-top: 1px;
        font-size: ${fontSize}px;
        font-weight: bold;
        color: ${textColor};
        box-shadow: 0 2px 5px rgba(0,0,0,0.3);
        border: ${isOtherDriver ? '3px' : '2px'} solid ${finalBorderColor};
        opacity: ${markerOpacity};
        transition: opacity 0.2s ease-in-out;
        position: relative;
        cursor: pointer;
        overflow: visible;
        isolation: isolate;
        ${pulseAnim}
      ">
        ${isPatientWatching ? `
        <!-- Patient-portal watching halo (owner Oct 23 2026): tight ring
             hugging the marker edge — same visual as the map cycle FAB's
             watching halo (ring-blue-400 + bg-blue-500/20, pulsing). The
             marker body is opaque, so only the hugging ring shows. -->
        <span class="patient-watch-halo" style="
          position: absolute;
          inset: -4px;
          border-radius: 50%;
          box-shadow: 0 0 0 2px #60A5FA;
          background: rgba(59, 130, 246, 0.2);
          pointer-events: none;
          z-index: -1;
        "></span>` : ''}
        <span style="pointer-events: none;">${number || ''}</span>
        <!-- Tap pad (Oct 15 2026): extends the touch target ~8px beyond the
             badge — mobile taps land a few px off-center, below the visual. -->
        <div style="
          position: absolute;
          top: -8px;
          left: -8px;
          width: ${baseSize + 16}px;
          height: ${baseSize + 16}px;
          border-radius: 50%;
          pointer-events: auto;
        "></div>
        ${clusterCount > 1 ? `
          <div class="cluster-badge" style="
            position: absolute;
            top: -5px;
            right: -5px;
            background: #EF4444;
            border: 2px solid white;
            border-radius: 50%;
            width: 14px;
            height: 14px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 7px;
            font-weight: bold;
            color: white;
            box-shadow: 0 1px 3px rgba(0,0,0,0.5);
            z-index: 9999;
            pointer-events: none;
          ">${clusterCount}</div>
        ` : ''}
      </div>
    `,
    className: 'custom-simple-circle-icon',
    iconSize: [baseSize, baseSize],
    iconAnchor: [baseSize / 2, baseSize / 2]
  });

  simpleCircleIconCache.set(cacheKey, icon);
  return icon;
};

export const createStoreIcon = (status, storeColor = '#6B7280', isActive = false, number = null, zoomLevel = 12, duplicateCount = 0, isHighlighted = false, isNextDelivery = false, hasIncompleteStops = true, isOtherDriver = false, isFaded = false, isHighlightedFinished = false, isAfterHours = false, isDriverOnDuty = true) => {
  const isMobile = isMobileDevice();
  const zBucket = bucketZoom(zoomLevel);
  const storeCacheKey = `${status}_${storeColor}_${isActive}_${number}_${zBucket}_${duplicateCount}_${isHighlighted}_${isNextDelivery}_${hasIncompleteStops}_${isOtherDriver}_${isFaded}_${isHighlightedFinished}_${isAfterHours}_${isDriverOnDuty}`;
  if (storeIconCache.has(storeCacheKey)) return storeIconCache.get(storeCacheKey);

  const isFinished = FINISHED_STATUSES.includes(status);
  const shouldShowNextYellow = isNextDelivery && !isFinished && hasIncompleteStops;

  const innerColor = shouldShowNextYellow ? '#ffff00ff' : getInnerSymbolColor(status, true);
  const showNumber = zBucket >= ZOOM_LEVELS.HIDE_NUMBERS && number;
  const hasDuplicates = duplicateCount > 1;

  let baseSize = 24 * 0.75;
  if (zBucket >= ZOOM_LEVELS.FULL_DETAIL) {
    baseSize = 28 * 0.75;
  } else if (zBucket >= ZOOM_LEVELS.SIMPLIFY_ROUTES) {
    baseSize = 24 * 0.75;
  } else if (zBucket >= ZOOM_LEVELS.HIDE_NUMBERS) {
    baseSize = 20 * 0.75;
  } else {
    // Zoomed out past HIDE_NUMBERS — stop-order numbers are gone here, so
    // shrink the pins a bit more (15px→12.75px base) so markers clustered
    // close together separate visually instead of fusing into a blob.
    baseSize = 17 * 0.75;
  }

  if (status === 'pending') baseSize *= 0.75;
  if (isMobile) baseSize *= 1.25;

  let size = isActive ? baseSize * 1.15 : baseSize;
  const storeOpacity = isHighlightedFinished ? 0.85 : isFaded ? 0.5 : isOtherDriver ? 0.75 : 1;
  const pinHeadHStore = Math.round(size * 1.4 * 0.72);

  // Yellow next-delivery store pin: the WHOLE pin grows/shrinks on a 2s
  // loop, same pulse style as the shared driver-location marker (owner Oct 5).
  const showStorePulse = shouldShowNextYellow && !isFaded && isDriverOnDuty;
  const storePulseAnim = showStorePulse ? 'animation: markerScalePulse 2s ease-in-out infinite; transform-origin: 50% 50%;' : '';

  const icon = L.divIcon({
    html: `
      <div style="
        width: ${size}px;
        height: ${size * 1.4}px;
        position: relative;
        pointer-events: none;
        opacity: ${storeOpacity};
        transition: opacity 0.2s ease-in-out;
        overflow: visible;
        ${storePulseAnim}
      ">
        <svg width="${size}" height="${size * 1.4}" viewBox="0 0 24 34" xmlns="http://www.w3.org/2000/svg" style="pointer-events: none; display: block; overflow: visible; position: absolute; top: 0; left: 0;">
          <path d="M12 0C5.373 0 0 5.373 0 12c0 9 12 22 12 22s12-13 12-22C24 5.373 18.627 0 12 0z"
                fill="${storeColor}"
                stroke="#FFFFFF"
                stroke-width="1.2"
                style="filter: drop-shadow(0 2px 3px rgba(0,0,0,0.3));" />

          <g transform="translate(12, 9) ${isAfterHours ? 'rotate(45)' : ''}">
            <rect x="-2" y="-7" width="4" height="14" fill="${innerColor}" rx="1.5" />
            <rect x="-7" y="-2" width="14" height="4" fill="${innerColor}" rx="1.5" />
          </g>

          ${showNumber ? `
            <text x="12" y="24"
                  font-family="Arial, sans-serif"
                  font-size="9.5"
                  font-weight="bold"
                  fill="white"
                  text-anchor="middle">${number}</text>
          ` : ''}
        </svg>

        ${hasDuplicates && zBucket >= ZOOM_LEVELS.HIDE_NUMBERS ? `
          <div class="cluster-badge" style="
            position: absolute;
            top: -5px;
            right: -5px;
            background: #EF4444;
            border: 2px solid white;
            border-radius: 50%;
            width: 14px;
            height: 14px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 7px;
            font-weight: bold;
            color: white;
            box-shadow: 0 1px 3px rgba(0,0,0,0.5);
            z-index: 9999;
            pointer-events: none;
          ">${duplicateCount}</div>
        ` : ''}
        <!-- Hit area (Oct 15 2026): whole pin + a few px below the tip — mobile taps land a few px below the visual, which the old head-only hitbox rejected -->
        <div class="store-marker ${isHighlighted ? 'highlighted' : ''}" style="position: absolute; top: 0; left: -4px; width: ${size + 8}px; height: ${size * 1.4 + 8}px; cursor: pointer; border-radius: 50% 50% 40% 40%; pointer-events: auto;"></div>
      </div>
    `,
    className: 'custom-store-icon',
    iconSize: [size, size * 1.4],
    iconAnchor: [size / 2, size * 1.4]
  });
  storeIconCache.set(storeCacheKey, icon);
  return icon;
};

/**
 * Pin size for a delivery marker — ONE definition, shared by the pin builder and
 * the standalone COD "$" badge so the two can never drift apart.
 */
export const resolveDeliveryPinSize = (status, zoomLevel, isActive = false, isOtherDriver = false) => {
  const zBucket = bucketZoom(zoomLevel);
  const isMobile = isMobileDevice();
  let baseSize = 24 * 0.75;
  if (zBucket >= ZOOM_LEVELS.FULL_DETAIL) {
    baseSize = 28 * 0.75;
  } else if (zBucket >= ZOOM_LEVELS.SIMPLIFY_ROUTES) {
    baseSize = 24 * 0.75;
  } else if (zBucket >= ZOOM_LEVELS.HIDE_NUMBERS) {
    baseSize = 20 * 0.75;
  } else {
    baseSize = 17 * 0.75;
  }
  if (status === 'pending') baseSize *= 0.75;
  if (isOtherDriver) baseSize *= 0.86;
  if (isMobile) baseSize *= 1.25;
  return isActive ? baseSize * 1.15 : baseSize;
};

/**
 * COD "$" badge as its OWN marker (owner report Nov 7 2026: the badge lived
 * inside the pin's icon element, and Leaflet gives every marker its own z-index,
 * so any neighbouring pin in a higher tier painted over it — "slightly behind the
 * marker pins and partially hidden at different zoom levels"). It is now rendered
 * into a dedicated pane above every marker, so no pin can cover it.
 *
 * The icon anchor reproduces the old in-pin position exactly: inside the pin the
 * span sat at (-0.18·size, -0.24·size) from the pin box whose tip is at
 * (0.5·size, 1.4·size), i.e. (-0.68·size, -1.64·size) from the tip.
 */
export const createCodBadgeIcon = (color, size) => L.divIcon({
  html: `<div style="
    font-family: Arial, sans-serif;
    font-size: ${Math.max(10, size * 0.62)}px;
    font-weight: 900;
    line-height: 1;
    color: ${color};
    text-shadow: 0 0 2px #FFFFFF, 0 0 2px #FFFFFF, 0 0 3px #FFFFFF;
    white-space: nowrap;
    pointer-events: none;
  ">$</div>`,
  className: 'cod-badge-icon',
  iconSize: [16, 16],
  iconAnchor: [size * 0.68, size * 1.64],
});

export const createDeliveryIcon = (status, storeColor = '#6B7280', isActive = false, number = null, isFirstTime = false, duplicateCount = 0, zoomLevel = 12, isNextInLine = false, isHighlighted = false, hasIncompleteStops = true, isPM = false, isOtherDriver = false, isReturn = false, isFaded = false, isHighlightedFinished = false, isFridgeItem = false, isDriverOnDuty = true, isPatientWatching = false, isInterStore = false, cashBadgeColor = null) => {
  const isMobile = isMobileDevice();
  const zBucket = bucketZoom(zoomLevel);
  const deliveryCacheKey = `${status}_${storeColor}_${isActive}_${number}_${isFirstTime}_${zBucket}_${duplicateCount}_${isNextInLine}_${isHighlighted}_${hasIncompleteStops}_${isPM}_${isOtherDriver}_${isReturn}_${isFaded}_${isHighlightedFinished}_${isFridgeItem}_${isDriverOnDuty}_${isPatientWatching}_${isInterStore}_${cashBadgeColor || ''}`;
  if (deliveryIconCache.has(deliveryCacheKey)) return deliveryIconCache.get(deliveryCacheKey);

  const isFinished = FINISHED_STATUSES.includes(status);
  const shouldShowNextYellow = isNextInLine && !isFinished && hasIncompleteStops;
  const isPending = status === 'pending';
  const isInTransit = status === 'in_transit' || status === 'en_route';

  // Returns: orange only when completed; yellow when isNextInLine (not finished); teal for fridge in-transit;
  // purple for InterStore (ISP/ISD) in-transit (owner directive Oct 26 2026 — every other hue is reserved:
  // teal=fridge, yellow=next delivery, red=failed, orange=returns, green=complete, white=regular in-transit,
  // gray=pending, blue=store/simple variants). InterStore wins over the accidental teal it inherited since
  // Oct 5 (argument misalignment put isDriverOnDuty in the isFridgeItem slot).
  const baseStatusColor = (isReturn && status === 'completed')
    ? '#F97316'
    : (shouldShowNextYellow ? '#E1E100' : getInnerSymbolColor(status, false));
  const statusColor = (isInterStore && isInTransit && !shouldShowNextYellow) ? '#A78BFA'
    : (isFridgeItem && isInTransit && !shouldShowNextYellow) ? '#A5F3FC'
    : baseStatusColor;
  const hasYellowHalo = isFirstTime && zBucket >= ZOOM_LEVELS.SIMPLIFY_ROUTES;
  const hasDuplicates = duplicateCount > 1;
  const showNumber = zBucket >= ZOOM_LEVELS.HIDE_NUMBERS && number;

  const size = resolveDeliveryPinSize(status, zoomLevel, isActive, isOtherDriver);
  const numberColor = shouldShowNextYellow ? '#000000' : 'black';
  const deliveryOpacity = isHighlightedFinished ? 0.85 : isFaded ? 0.5 : isOtherDriver ? 0.75 : 1;

  const pinHeadHDel = Math.round(size * 1.4 * 0.72);
  // Yellow next-delivery pin: the WHOLE pin grows/shrinks on a 2s loop —
  // but only while its route's driver is on duty (owner Oct 5 2026).
  const showDeliveryPulse = shouldShowNextYellow && !isFaded && isDriverOnDuty;
  const deliveryPulseAnim = showDeliveryPulse ? 'animation: markerScalePulse 2s ease-in-out infinite; transform-origin: 50% 50%;' : '';
  const icon = L.divIcon({
    html: `
      <div style="
        width: ${size}px;
        height: ${size * 1.4}px;
        position: relative;
        pointer-events: none;
        opacity: ${deliveryOpacity};
        transition: opacity 0.2s ease-in-out;
        overflow: visible;
        ${deliveryPulseAnim}
      ">
        ${isPatientWatching ? `
        <!-- Patient-portal watching halo (owner Oct 24 2026 fix): the ORIGINAL
             ring was drawn INSIDE the SVG at r=11 — ~1.4px after scaling, in the
             pin's shoulder gap — visible in a pixel test but invisible in
             practice (owner report: FAB halo works, marker halo doesn't).
             Same treatment as the simple-circle variant: a DOM ring outlining
             the ENTIRE pin (head + tail) as an ellipse around the full marker
             box — owner Oct 24 2026: head-only ring was too easy to miss,
             especially under the active-stop scale pulse. Thicker 2.5px
             ring-blue-400 + soft glow + light blue tint, pulsing via
             .patient-watch-halo. First child + no z-index so the opaque pin
             paints over the translucent center; the ring outside the silhouette
             stays fully visible. -->
        <span class="patient-watch-halo" style="
          position: absolute;
          top: -4px;
          left: -4px;
          width: ${size + 8}px;
          height: ${size * 1.4 + 8}px;
          border-radius: 50%;
          box-shadow: 0 0 0 2.5px #60A5FA, 0 0 10px rgba(96, 165, 250, 0.65);
          background: rgba(59, 130, 246, 0.15);
          pointer-events: none;
        "></span>` : ''}
        <svg width="${size}" height="${size * 1.4}" viewBox="0 0 24 34" xmlns="http://www.w3.org/2000/svg" style="pointer-events: none; display: block; overflow: visible; position: absolute; top: 0; left: 0;">
          <path d="M12 0C5.373 0 0 5.373 0 12c0 9 12 22 12 22s12-13 12-22C24 5.373 18.627 0 12 0z"
                fill="${storeColor}"
                stroke="#FFFFFF"
                stroke-width="1.2"
                style="filter: drop-shadow(0 2px 3px rgba(0,0,0,0.3));" />

          ${hasYellowHalo ? (isPM ? `
            <rect x="4.5" y="4.5" width="15" height="15" fill="none" stroke="#FBBF24" stroke-width="5.5" opacity="1" />
          ` : `
            <circle cx="12" cy="12" r="7.5" fill="none" stroke="#FBBF24" stroke-width="5.5" opacity="1" />
          `) : ''}

          ${(isPM && !isPending) || (isPM && isPending) ? `
            <rect x="4" y="4" width="16" height="16" fill="${statusColor}" stroke="${storeColor}" stroke-width="1.2" />
          ` : `
            <circle cx="12" cy="12" r="8" fill="${statusColor}" stroke="${storeColor}" stroke-width="1.2" />
          `}


          ${showNumber ? `
            <text x="12" y="15.5" font-family="Arial, sans-serif" font-size="9.5" font-weight="bold" fill="${numberColor}" text-anchor="middle">${number}</text>
          ` : ''}
        </svg>

        ${cashBadgeColor ? `
          <!-- Cash collection badge (owner request Nov 5 2026): a "$" sits at
               the top/left of the status symbol on any stop that carries a COD
               amount, using the SAME colour rules as the stop card special
               symbols badge (getCodSymbolColor in SpecialSymbolsBadges.jsx,
               owner correction Nov 5 2026): GREEN = collected by card / direct
               payment (debit, credit, cheque), RED = collected as cash (complete
               but not a direct payment), BLUE = archived write-off, BLACK = not
               collected yet (pending / in transit). White text-shadow keeps it
               readable over every pin fill and map background, and the size
               scales with the pin (pending pins are 25% smaller, so their "$"
               shrinks with them: "similar relative size for the pending markers
               too"). -->
          <span class="cash-badge" style="
            position: absolute;
            top: ${-(size * 0.24)}px;
            left: ${-(size * 0.18)}px;
            font-family: Arial, sans-serif;
            font-size: ${Math.max(10, size * 0.62)}px;
            font-weight: 900;
            line-height: 1;
            color: ${cashBadgeColor};
            text-shadow: 0 0 2px #FFFFFF, 0 0 2px #FFFFFF, 0 0 3px #FFFFFF;
            pointer-events: none;
            z-index: 5;
          ">$</span>
        ` : ''}
        ${hasDuplicates && zBucket >= ZOOM_LEVELS.HIDE_NUMBERS ? `
          <div class="cluster-badge" style="
            position: absolute;
            top: -5px;
            right: -5px;
            background: #EF4444;
            border: 2px solid white;
            border-radius: 50%;
            width: 14px;
            height: 14px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 7px;
            font-weight: bold;
            color: white;
            box-shadow: 0 1px 3px rgba(0,0,0,0.5);
            z-index: 9999;
            pointer-events: none;
          ">${duplicateCount}</div>
        ` : ''}
        <!-- Hit area (Oct 15 2026): whole pin + a few px below the tip — mobile taps land a few px below the visual, which the old head-only hitbox rejected -->
        <div class="delivery-marker ${isHighlighted ? 'highlighted' : ''}" style="position: absolute; top: 0; left: -4px; width: ${size + 8}px; height: ${size * 1.4 + 8}px; cursor: pointer; border-radius: 50% 50% 40% 40%; pointer-events: auto;"></div>
      </div>
    `,
    className: 'custom-delivery-icon',
    iconSize: [size, size * 1.4],
    iconAnchor: [size / 2, size * 1.4]
  });
  deliveryIconCache.set(deliveryCacheKey, icon);
  return icon;
};

export const createLiveLocationDot = () => {
  const size = 16;
  return L.divIcon({
    html: `
      <div class="live-location-dot" style="
        width: ${size}px;
        height: ${size}px;
        position: relative;
        cursor: pointer;
      ">
        <div style="
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          width: ${size * 2}px;
          height: ${size * 2}px;
          background: rgba(59, 130, 246, 0.2);
          border-radius: 50%;
          animation: locationPulse 2s infinite;
        "></div>
        <div style="
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          width: ${size}px;
          height: ${size}px;
          background: #3B82F6;
          border: 3px solid white;
          border-radius: 50%;
          box-shadow: 0 2px 8px rgba(0,0,0,0.3);
        "></div>
        <!-- Tap pad (Oct 15 2026): the pulsing halo reads as part of the marker
             visually — taps there must register, not just dead-center on the dot. -->
        <div style="
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          width: ${size * 2}px;
          height: ${size * 2}px;
          border-radius: 50%;
          pointer-events: auto;
        "></div>
      </div>
    `,
    className: 'custom-live-location-icon',
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    zIndexOffset: -1000
  });
};

// angle in degrees: positive = CW, negative = CCW. Rotates the whole pin around its tip.
// Cycling pins shrink ~15% once the map is zoomed out past the
// number-hiding threshold — same band as the delivery/store/circle markers,
// so clustered markers stay distinguishable when zoomed way out.
const cyclingScaleForZoom = (zoomLevel) => (
  bucketZoom(zoomLevel) < ZOOM_LEVELS.HIDE_NUMBERS ? 0.85 : 1
);

const createCyclingPinIcon = (color, isMobile = false, angleDeg = 0, zoomLevel = null, number = null) => {
  const isMob = isMobile || isMobileDevice();
  let circleSize = 24 * 0.80 * 0.80;
  if (isMob) circleSize *= 1.25;
  if (zoomLevel != null) circleSize *= cyclingScaleForZoom(zoomLevel);
  const pinHeight = circleSize * 0.80;
  const totalH = circleSize + pinHeight;
  const cx = circleSize / 2;
  const cy = circleSize / 2;
  const borderWidth = 1.5;
  // Rotate around the anchor point (bottom-center = cx, totalH)
  const rotateStyle = angleDeg !== 0
    ? `transform: rotate(${angleDeg}deg); transform-origin: ${cx}px ${totalH}px;`
    : '';
  // OWNER REQUEST (Dec 10 2026): the cycling start/end pin heads carry the stop
  // number inside the coloured circle, at exactly the same zoom band as the
  // regular markers show theirs (bucketZoom >= HIDE_NUMBERS). Below that the
  // numbers are gone everywhere, so the pins stay plain circles.
  const numText = number != null && Number(number) > 0 ? String(Math.round(Number(number))) : '';
  const showNumber = !!numText && bucketZoom(zoomLevel ?? 0) >= ZOOM_LEVELS.HIDE_NUMBERS;
  const numFontSize = circleSize * (numText.length > 1 ? 0.46 : 0.56);
  // The whole pin is tilted for start/end; counter-rotate the digits so they
  // stay upright instead of leaning with the pin.
  const numRotateStyle = angleDeg !== 0
    ? `transform: rotate(${-angleDeg}deg); transform-origin: ${cx}px ${cy}px;`
    : '';

  return L.divIcon({
    html: `
      <div style="width:${circleSize}px; height:${totalH}px; position:relative; cursor:pointer; ${rotateStyle}">
        <svg width="${circleSize}" height="${totalH}" viewBox="0 0 ${circleSize} ${totalH}" xmlns="http://www.w3.org/2000/svg">
          <line x1="${cx}" y1="${circleSize - 1}" x2="${cx}" y2="${totalH}"
                stroke="${color}" stroke-width="1.5" stroke-linecap="round"
                style="filter:drop-shadow(0 1px 2px rgba(0,0,0,0.3));" />
          <circle cx="${cx}" cy="${cy}" r="${cy - borderWidth}"
                  fill="${color}" stroke="#FFFFFF" stroke-width="${borderWidth}"
                  style="filter:drop-shadow(0 2px 4px rgba(0,0,0,0.35));" />
          ${showNumber ? `<text x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="central"
                  font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif"
                  font-size="${numFontSize}" font-weight="700" fill="#FFFFFF"
                  style="${numRotateStyle} filter:drop-shadow(0 1px 1px rgba(0,0,0,0.55));">${numText}</text>` : ''}
        </svg>
      </div>
    `,
    className: 'custom-cycling-pin-icon',
    iconSize: [circleSize, totalH],
    iconAnchor: [cx, totalH]
  });
};

// Split half-green (left) / half-red (right) icon for when start and end share the same coords
const createCyclingSplitIconInternal = (isMobile = false, zoomLevel = null, startNumber = null, endNumber = null) => {
  const isMob = isMobile || isMobileDevice();
  let circleSize = 24 * 0.80 * 0.80;
  if (isMob) circleSize *= 1.25;
  if (zoomLevel != null) circleSize *= cyclingScaleForZoom(zoomLevel);
  const pinHeight = circleSize * 0.80;
  const totalH = circleSize + pinHeight;
  const cx = circleSize / 2;
  const cy = circleSize / 2;
  const r = cy - 1;
  const borderWidth = 1;
  // Same zoom band as every other marker's number. The head is split in two, so
  // each number sits in its own half: green/left = start, red/right = end.
  const _num = (v) => (v != null && Number(v) > 0 ? String(Math.round(Number(v))) : '');
  const _showNums = bucketZoom(zoomLevel ?? 0) >= ZOOM_LEVELS.HIDE_NUMBERS;
  const startText = _num(startNumber);
  const endText = _num(endNumber);
  const splitFont = r * (Math.max(startText.length, endText.length) > 1 ? 0.60 : 0.74);
  const halfOffset = r * 0.42;

  return L.divIcon({
    html: `
      <div style="width:${circleSize}px; height:${totalH}px; position:relative; cursor:pointer;">
        <svg width="${circleSize}" height="${totalH}" viewBox="0 0 ${circleSize} ${totalH}" xmlns="http://www.w3.org/2000/svg">
          <line x1="${cx}" y1="${circleSize - 1}" x2="${cx}" y2="${totalH}"
                stroke="#4b5563" stroke-width="1.5" stroke-linecap="round"
                style="filter:drop-shadow(0 1px 2px rgba(0,0,0,0.3));" />
          <path d="M ${cx} ${cy - r} A ${r} ${r} 0 0 0 ${cx} ${cy + r} L ${cx} ${cy} Z" fill="#16a34a" />
          <path d="M ${cx} ${cy - r} A ${r} ${r} 0 0 1 ${cx} ${cy + r} L ${cx} ${cy} Z" fill="#dc2626" />
          <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#FFFFFF" stroke-width="${borderWidth}"
                  style="filter:drop-shadow(0 2px 4px rgba(0,0,0,0.35));" />
          ${_showNums && startText ? `<text x="${cx - halfOffset}" y="${cy}" text-anchor="middle" dominant-baseline="central"
                  font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif"
                  font-size="${splitFont}" font-weight="700" fill="#FFFFFF"
                  style="filter:drop-shadow(0 1px 1px rgba(0,0,0,0.55));">${startText}</text>` : ''}
          ${_showNums && endText ? `<text x="${cx + halfOffset}" y="${cy}" text-anchor="middle" dominant-baseline="central"
                  font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif"
                  font-size="${splitFont}" font-weight="700" fill="#FFFFFF"
                  style="filter:drop-shadow(0 1px 1px rgba(0,0,0,0.55));">${endText}</text>` : ''}
        </svg>
      </div>
    `,
    className: 'custom-cycling-pin-icon',
    iconSize: [circleSize, totalH],
    iconAnchor: [cx, totalH]
  });
};

// Green start: tilted 30° counter-clockwise; Red end: tilted 30° clockwise
export const createCyclingStartIcon = (isMobile = false, _pairsAtLoc = 1, zoomLevel = null, number = null) => createCyclingPinIcon('#16a34a', isMobile, -30, zoomLevel, number);
export const createCyclingEndIcon = (isMobile = false, _pairsAtLoc = 1, zoomLevel = null, number = null) => createCyclingPinIcon('#dc2626', isMobile, 30, zoomLevel, number);
export const createCyclingSplitIcon = (isMobile = false, _pairsAtLoc = 1, zoomLevel = null, startNumber = null, endNumber = null) => createCyclingSplitIconInternal(isMobile, zoomLevel, startNumber, endNumber);

export const createHomeIcon = (color = '#10B981') => {
  const size = 24 * 0.75;
  const w = Math.round(size);
  const h = Math.round(size * 1.4);
  // pinHeadH: the round "ball" portion of the pin (approx 70% of total height)
  const pinHeadH = Math.round(h * 0.72);
  return L.divIcon({
    html: `
      <div style="width: ${w}px; height: ${h}px; position: relative; pointer-events: none; overflow: visible;">
        <svg width="${w}" height="${h}" viewBox="0 0 24 34" xmlns="http://www.w3.org/2000/svg" style="pointer-events: none; overflow: visible; display: block; position: absolute; top: 0; left: 0;">
          <path d="M12 0C5.373 0 0 5.373 0 12c0 9 12 22 12 22s12-13 12-22C24 5.373 18.627 0 12 0z"
                fill="${color}" stroke="#FFFFFF" stroke-width="1.2" style="filter: drop-shadow(0 2px 3px rgba(0,0,0,0.3));" />
          <g transform="translate(12, 12)">
            <path d="M-5,-3 L0,-7 L5,-3 Z" fill="white" stroke="white" stroke-width="0.5" stroke-linejoin="round" />
            <rect x="-4" y="-3" width="8" height="6" fill="white" stroke="white" stroke-width="0.5" />
            <rect x="-1.5" y="0" width="3" height="3" fill="${color}" stroke="${color}" stroke-width="0.3" />
          </g>
        </svg>
        <!-- Hit area (Oct 15 2026): whole pin + a few px below the tip — mobile taps land a few px below the visual, which the old head-only hitbox rejected -->
        <div class="home-marker" style="position: absolute; top: 0; left: -4px; width: ${w + 8}px; height: ${h + 8}px; cursor: pointer; border-radius: 50% 50% 40% 40%; pointer-events: auto;"></div>
      </div>
    `,
    className: 'custom-home-icon',
    iconSize: [w, h],
    iconAnchor: [w / 2, h]
  });
};

/**
 * Solid bright red circle marker for InterStore locations.
 * Red fill + red border, sized smaller than the regular delivery/store
 * markers but large enough to stay clickable. Low z-index keeps it under
 * stop markers but above polylines.
 */
export const createInterStoreIcon = (mode = 'off') => {
  const size = 14;
  // Match the toggle button: pickup = green, dropoff = red.
  const isPickup = mode === 'pickup';
  const fillColor = isPickup ? '#16A34A' : '#DC2626';
  const borderColor = isPickup ? '#14532D' : '#991B1B';
  return L.divIcon({
    html: `
      <div class="inter-store-marker" style="
        width: ${size}px;
        height: ${size}px;
        background-color: ${fillColor};
        border: 2px solid ${borderColor};
        border-radius: 50%;
        box-shadow: 0 1px 3px rgba(0,0,0,0.4);
        cursor: pointer;
        position: relative;
      ">
      </div>
    `,
    className: 'custom-inter-store-icon',
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2]
  });
};