import React, { useEffect } from "react";
import { Badge } from "@/components/ui/badge";
import { Thermometer } from "lucide-react";
import SpecialSymbolsBadges from "../utils/SpecialSymbolsBadges";
import { getCurrentEtaForDelivery, primeEtaTrendBus } from "../utils/etaTrendBus";
import { stopNumber } from '@/components/utils/stopNumber';

function formatBatchTracking(delivery, store) {
  if (!delivery?.tracking_number || !store?.abbreviation) return null;
  const storeAbbr = store.abbreviation.slice(0, 2).toUpperCase();
  const trackingNum = parseInt(delivery.tracking_number, 10) || 0;
  const formattedNum = trackingNum > 99 ? trackingNum.toString().padStart(3, "0") : trackingNum.toString().padStart(2, "0");
  return `${storeAbbr}${formattedNum}`;
}

function formatStopOrder(value) {
  return `#${value || 0}`;
}

function formatDistance(value) {
  // null/undefined must read "--" — Number(null) is 0 (not NaN), so the old
  // check rendered cycling markers (no resolvable overlay coords → null
  // distance) as a constant "1 m" (owner report Oct 20 2026).
  if (value == null) return "--";
  const km = Number(value);
  if (!Number.isFinite(km)) return "--";
  if (km >= 1) return `${km.toFixed(1)} km`;
  return `${Math.max(1, Math.round(km * 1000))} m`;
}

function formatEta(value) {
  if (!value || typeof value !== "string") return "--";
  const match = value.match(/(\d{2}:\d{2})/);
  return match ? match[1] : value;
}

export default function ImmersiveMapTopOverlay({ delivery, store, patient, isPickup, storeColor, finalDisplayName, address = null, topOffset = 0, remainingDistanceKm = null }) {
  React.useEffect(() => {
    if (delivery) primeEtaTrendBus([delivery]);
  }, [delivery]);

  // OWNER (Dec 4 2026): the special-symbols pill grows with every symbol it
  // carries ($ N O signature, call, bell, mailbox, back door, notes), and because
  // it sits in the left cell of the address row it shoved the address off centre.
  // Its measured width is mirrored as an invisible spacer on the right of the same
  // row, so the address line stays centred however many symbols are present.
  const specialsRef = React.useRef(null);
  const [specialsWidth, setSpecialsWidth] = React.useState(0);
  React.useEffect(() => {
    const el = specialsRef.current;
    if (!el) return undefined;
    const measure = () => {
      const next = el.offsetWidth || 0;
      setSpecialsWidth((prev) => (Math.abs(prev - next) < 0.5 ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [delivery?.id, isPickup, patient]);

  if (!delivery) return null;

  // Detect special stop types
  const isCyclingMarker = !!delivery.is_cycling_marker;
  const isInterStore = !isCyclingMarker && !isPickup && !patient &&
    (String(delivery.delivery_id || '').toUpperCase().startsWith('ISP') ||
     String(delivery.delivery_id || '').toUpperCase().startsWith('ISD') ||
     String(delivery.delivery_notes || '').toLowerCase().includes('interstore'));

  // Resolve display address
  const resolvedAddress = (() => {
    if (address) return address;
    if (isCyclingMarker) {
      // OWNER REPORT (Dec 4 2026): the sub-line names the cycling marker's saved
      // location ("Callingwood Flo"), never its raw coordinates. DashboardView
      // resolves that name and passes it as `address`; the persisted
      // cycling_location_name is the next rung, and coordinates are the last
      // resort for a marker that sits on no saved spot.
      if (delivery?.cycling_location_name) return delivery.cycling_location_name;
      const lat = delivery?.cycling_latitude;
      const lng = delivery?.cycling_longitude;
      if (lat != null && lng != null) {
        const latStr = `${Math.abs(Number(lat)).toFixed(4)}°${Number(lat) >= 0 ? 'N' : 'S'}`;
        const lngStr = `${Math.abs(Number(lng)).toFixed(4)}°${Number(lng) >= 0 ? 'E' : 'W'}`;
        return `${latStr}, ${lngStr}`;
      }
      // Final fallback: show start/end label
      const notes = (delivery?.delivery_notes || '').trim().toLowerCase();
      return notes.includes('end') ? 'Cycling End' : 'Cycling Start';
    }
    if (patient?.address) return patient.address;
    if (store?.address) return store.address;
    return '--';
  })();

  // OWNER (Nov 5 2026): the unit number is NOT shown on the immersive panel —
  // it lives on the stop card only. The address row is the bare address.

  // Only show batch tracking for regular deliveries
  const batchTracking = (!isCyclingMarker && !isInterStore) ? formatBatchTracking(delivery, store) : null;

  const liveEta = getCurrentEtaForDelivery(
    delivery?.id,
    delivery?.delivery_time_eta || (isPickup ? delivery?.delivery_time_start : null) || delivery?.delivery_time_start || "00:00"
  );

  // OWNER (Dec 4 2026): the four info badges share one fixed box, 24px tall and
  // 56px wide with the text centred, so the left and right columns are exactly the
  // same width and the name and address stay centred between them. 56px clears the
  // widest content measured in the real font stack ("13.7 km" 44px, "CW108" 40px,
  // "20:18" 33px, "#38" 22px). Badge font sizes are unchanged: stop order and ETA
  // stay 13px, batch tracking and distance stay 12px.
  const infoBadgeClass = "h-6 w-[3.5rem] shrink-0 justify-center rounded-full border-0 px-0 font-bold text-white";

  // OWNER (Dec 4 2026): the panel sits 5px higher (topOffset + 3, floor 3), and the
  // name and address rows are one point larger (16px / 14px). The badge font sizes
  // are deliberately unchanged: stop order and ETA stay 13px, batch tracking and
  // distance stay 12px.
  // Both text rows are now sized by the same 24px badge box, so the larger type
  // stays inside the row height.
  return (
    <div data-immersive-top-panel="true" className="absolute left-2 right-2 z-[800] pointer-events-none" style={{ top: `${Math.max(3, topOffset + 3)}px` }}>
      <div className="rounded-2xl border border-white/60 bg-transparent px-2.5 py-1.5 shadow-md backdrop-blur-md dark:border-slate-800/70 dark:bg-transparent">
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-2 text-slate-900 dark:text-slate-100 dark:text-white">
          <Badge
            variant="secondary"
            className={`${infoBadgeClass} text-[13px]`}
            style={{ backgroundColor: storeColor || "#10B981", color: "white" }}
          >
            {formatStopOrder(stopNumber(delivery))}
          </Badge>

          <div className="min-w-0 truncate text-center text-[16px] font-semibold text-slate-900 dark:text-slate-100 dark:text-white">
            {finalDisplayName}
          </div>

          <Badge
            variant="secondary"
            className={`${infoBadgeClass} text-[13px]`}
            style={{ backgroundColor: `${storeColor}`, color: "white" }}
          >
            {formatEta(liveEta)}
          </Badge>
        </div>

        <div className="mt-1 grid grid-cols-[auto_1fr_auto] items-center gap-2 text-slate-800 dark:text-slate-200 dark:text-white">
          <div className="flex items-center gap-1.5 overflow-hidden">
            {/* The slot is always 56px: cycling and interstore stops carry no batch
                tracking number, and an empty slot would tilt the address line the
                same way a wider pill does. */}
            {batchTracking ? (
              <Badge
                variant="secondary"
                className={`${infoBadgeClass} text-[12px]`}
                style={{ backgroundColor: `${storeColor}`, color: "white" }}
              >
                {batchTracking}
              </Badge>
            ) : (
              <div aria-hidden="true" className="h-6 w-[3.5rem] shrink-0" />
            )}
            {/* OWNER REPORT (Dec 21 2026): "the special symbols badge for the
                thermometer for fridge items is missing off of the immersive mode top
                panel" / "it used to be the letter f for fridge items but we got rid of
                the f and we're just using the thermometer badge now". SpecialSymbolsBadges
                omits the fridge symbol at card size because the stop card draws its own
                cyan thermometer badge beside the stop number, and this panel never got
                that badge, so the indicator vanished here entirely. Same badge, same
                guard as StopCardHeader: fridge item, not a pickup, no temp kill switch
                (the icon is a static fridge marker, only the live temperature value is
                gated). It sits INSIDE specialsRef so the centring mirror measures it
                together with the special-symbols pill. */}
            <div ref={specialsRef} className="flex shrink-0 items-center gap-1.5">
              {delivery.fridge_item && !isPickup && (
                <Badge
                  className="px-1 py-0 h-6 rounded-full bg-cyan-100 text-cyan-700 border border-cyan-300 font-bold inline-flex items-center"
                  title="Fridge item"
                >
                  <Thermometer className="w-3 h-3.5 text-cyan-700 dark:text-slate-950" />
                </Badge>
              )}
              <SpecialSymbolsBadges delivery={delivery} patient={patient} isPickup={isPickup} size="card" />
            </div>
          </div>

          <div className="min-w-0 truncate text-center text-[14px] font-medium text-slate-800 dark:text-slate-200 dark:text-white">
            {resolvedAddress}
          </div>

          <div className="flex items-center justify-end gap-1.5">
            {/* Mirror of the special-symbols pill so the address stays centred. It
                sits INSIDE the distance badge, never outside it (owner correction
                Dec 4 2026), so the distance badge stays flush with the panel's right
                edge and lines up with the ETA badge above it while the extra space
                is absorbed between the address and the badge. It renders even at
                0px because the left cell always keeps an empty pill wrapper as a
                flex child: that gap is always present, so this side must carry the
                same gap or the row tilts 3px. */}
            <div aria-hidden="true" className="shrink-0" style={{ width: `${specialsWidth}px` }} />
            <Badge
              variant="secondary"
              className={`${infoBadgeClass} text-[12px]`}
              style={{ backgroundColor: `${storeColor}`, color: "white" }}
            >
              {formatDistance(remainingDistanceKm)}
            </Badge>
          </div>
        </div>
      </div>
    </div>
  );
}