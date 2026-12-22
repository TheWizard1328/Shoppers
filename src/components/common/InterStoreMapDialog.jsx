import React, { useEffect, useState } from 'react';
import { MapContainer, Marker, Popup, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CachedTileLayer } from '@/components/utils/hereTileCache';
import HereTileUsageTracker from '@/components/dashboard/HereTileUsageTracker';
import { getHereApiKey, getOrFetchHereApiKey } from '@/components/utils/hereApiKeyStore';
import '@/components/utils/leafletPatch';
import useVisibleSidebarWidth from '@/components/utils/useVisibleSidebarWidth';

/**
 * InterStore From / To / driver map (owner spec Dec 22 2026).
 *
 * "if the green map marker badge is clicked in the InterStore tab, the map should
 * open up and show the 2 selected store markers using the same 2 colors, green and
 * blue and if the driver is on duty then show the drivers marker too."
 *
 * Same HERE raster tiles and circular div-icons as the patient/store map, so the
 * From store keeps the green of its card and the To store the blue of its card.
 */

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

const buildTileUrl = (apiKey) =>
  `https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png?style=explore.day&size=512&apiKey=${apiKey}`;

const createCircleIcon = (color, size = 22, label = '') => {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${size + 8}" height="${size + 8}" viewBox="0 0 ${size + 8} ${size + 8}">
      <circle cx="${(size + 8) / 2}" cy="${(size + 8) / 2}" r="${size / 2}" fill="${color}" stroke="white" stroke-width="2.5"/>
      ${label ? `<text x="${(size + 8) / 2}" y="${(size + 8) / 2 + 4}" text-anchor="middle" font-size="11" font-weight="bold" fill="white">${label}</text>` : ''}
    </svg>`;
  return L.divIcon({
    html: svg,
    className: '',
    iconSize: [size + 8, size + 8],
    iconAnchor: [(size + 8) / 2, (size + 8) / 2],
    popupAnchor: [0, -(size + 8) / 2],
  });
};

// Green = Pickup (the From store), blue = Drop Off (the To store): the same two shades
// the selected store cards use. OWNER SPEC (Dec 22 2026): the letters read P and D, not F and T.
const FROM_ICON = createCircleIcon('#16a34a', 24, 'P');
const TO_ICON = createCircleIcon('#2563eb', 24, 'D');
const DRIVER_ICON = createCircleIcon('#f97316', 20, 'D');

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function FitBoundsEffect({ points }) {
  const map = useMap();
  useEffect(() => {
    const pts = (points || []).filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng));
    if (pts.length === 0) return;
    try {
      if (pts.length === 1) {
        map.setView(pts[0], 16, { animate: false });
        return;
      }
      const bounds = L.latLngBounds(pts);
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40], maxZoom: 17, animate: false });
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, JSON.stringify(points || [])]);
  return null;
}

export default function InterStoreMapDialog({ open, onClose, fromStore = null, toStore = null, driverPin = null }) {
  const [hereApiKey, setHereApiKey] = useState(() => getHereApiKey() || null);
  // Centre over the Add to Route form: in the space right of the sidebar when it is
  // visible, on the whole screen when it is not (owner spec Dec 22 2026).
  const sidebarPx = useVisibleSidebarWidth(open);
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    document.documentElement.style.setProperty('--interstore-map-sidebar', `${sidebarPx || 0}px`);
    return () => { document.documentElement.style.removeProperty('--interstore-map-sidebar'); };
  }, [open, sidebarPx]);

  useEffect(() => {
    if (!open || hereApiKey) return;
    getOrFetchHereApiKey().then((key) => { if (key) setHereApiKey(key); }).catch(() => {});
  }, [open, hereApiKey]);

  const fromLat = num(fromStore?.latitude);
  const fromLng = num(fromStore?.longitude);
  const toLat = num(toStore?.latitude);
  const toLng = num(toStore?.longitude);
  const driverLat = num(driverPin?.latitude);
  const driverLng = num(driverPin?.longitude);

  const points = [];
  if (fromLat !== null && fromLng !== null) points.push([fromLat, fromLng]);
  if (toLat !== null && toLng !== null) points.push([toLat, toLng]);
  if (driverLat !== null && driverLng !== null) points.push([driverLat, driverLng]);

  const center = points[0] || [53.5461, -113.4938];

  const legend = [
    fromLat !== null && fromLng !== null ?
    { key: 'from', color: '#16a34a', label: fromStore?.store_name || fromStore?.name || 'Pickup store', tag: 'Pickup' } : null,
    toLat !== null && toLng !== null ?
    { key: 'to', color: '#2563eb', label: toStore?.store_name || toStore?.name || 'Drop Off store', tag: 'Drop Off' } : null,
    driverLat !== null && driverLng !== null ?
    { key: 'driver', color: '#f97316', label: driverPin?.name || 'Driver', tag: driverPin?.statusLabel || 'Driver' } : null
  ].filter(Boolean);

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose?.(); }}>
      {/* The forms sit at z-[10020]..[60000], so the map layers are raised above
          them exactly like the patient/store map. */}
      <DialogContent
        overlayClassName={`z-[70500] bg-black/60 ${sidebarPx ? 'interstore-map-overlay-offset' : ''}`}
        style={sidebarPx ? { left: `calc(${sidebarPx}px + (100vw - ${sidebarPx}px) / 2)`, width: `min(620px, calc(100vw - ${sidebarPx}px - 32px))`, maxWidth: `min(620px, calc(100vw - ${sidebarPx}px - 32px))` } : undefined}
        className="p-0 overflow-hidden w-[92vw] max-w-[620px] rounded-xl z-[70600]">
        <DialogHeader className="px-3 pt-3 pb-1">
          <DialogTitle className="text-sm font-semibold text-body">
            InterStore transfer
            {fromStore?.store_name && toStore?.store_name ?
            <span className="font-normal text-soft"> · {fromStore.store_name} → {toStore.store_name}</span> : null}
          </DialogTitle>
        </DialogHeader>
        {legend.length > 0 &&
        <div className="px-3 pb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            {legend.map((item) =>
          <div key={item.key} className="flex items-center gap-1.5 min-w-0">
                <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: item.color }} />
                <span className="text-[11px] font-semibold text-body-2 shrink-0">{item.tag}</span>
                <span className="text-[11px] text-soft truncate">{item.label}</span>
              </div>
          )}
          </div>
        }
        <div className="relative w-full" style={{ height: 'min(78vw, 520px)' }}>
          {points.length === 0 ?
          <div className="h-full flex items-center justify-center text-sm text-soft px-6 text-center">
              No store coordinates to map yet. Pick a Pickup and Drop Off store, or refresh their addresses first.
            </div> :

          <MapContainer
            center={center}
            zoom={15}
            style={{ height: '100%', width: '100%' }}
            zoomControl={true}
            attributionControl={false}>

              {hereApiKey &&
            <CachedTileLayer
              key="interstore-map-base"
              attribution='&copy; <a href="https://www.here.com/">HERE</a>'
              url={buildTileUrl(hereApiKey)}
              tileSize={512}
              zoomOffset={-1}
              keepBuffer={0} />
            }
              <HereTileUsageTracker mapStyle="explore" apiKeyReady={!!hereApiKey} surface="interstore_map_dialog" />
              <FitBoundsEffect points={points} />

              {fromLat !== null && fromLng !== null &&
            <Marker position={[fromLat, fromLng]} icon={FROM_ICON}>
                  <Popup autoPan={false}>
                    <div className="text-xs">
                      <div className="font-bold text-emerald-700 mb-0.5">Pickup</div>
                      <div>{fromStore?.store_name || fromStore?.name || 'Pickup store'}</div>
                      {fromStore?.address && <div className="text-slate-500">{fromStore.address}</div>}
                    </div>
                  </Popup>
                </Marker>
            }

              {toLat !== null && toLng !== null &&
            <Marker position={[toLat, toLng]} icon={TO_ICON}>
                  <Popup autoPan={false}>
                    <div className="text-xs">
                      <div className="font-bold text-blue-700 mb-0.5">Drop Off</div>
                      <div>{toStore?.store_name || toStore?.name || 'Drop Off store'}</div>
                      {toStore?.address && <div className="text-slate-500">{toStore.address}</div>}
                    </div>
                  </Popup>
                </Marker>
            }

              {driverLat !== null && driverLng !== null &&
            <Marker position={[driverLat, driverLng]} icon={DRIVER_ICON}>
                  <Popup autoPan={false}>
                    <div className="text-xs">
                      <div className="font-bold text-orange-600 mb-0.5">Driver</div>
                      <div>{driverPin?.name || 'Driver'}</div>
                      {driverPin?.statusLabel && <div className="text-slate-500">{driverPin.statusLabel}</div>}
                    </div>
                  </Popup>
                </Marker>
            }
            </MapContainer>
          }
        </div>
      </DialogContent>
    </Dialog>);

}
